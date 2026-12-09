package org.bettermost.mobile.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableMap
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.Network
import com.mattermost.helpers.ResolvePromise
import com.mattermost.helpers.database_extension.getActiveServerUrlsOrNull
import com.mattermost.helpers.database_extension.updateDeviceToken
import org.bettermost.mobile.BuildConfig
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

data class TokenSnapshot(
    val prefixedToken: String,
    val generation: Long,
)

enum class SyncHttpOutcome {
    SUCCESS,
    RETRYABLE_FAILURE,
    UNSUPPORTED_OR_REJECTED,
    AUTH_OR_PROXY_REQUIRED,
}

enum class BackgroundSyncResult {
    NO_TOKEN,
    SUCCESS,
    DEFERRED_TO_CLIENT_OR_CAPABILITY,
    RETRY,
}

data class ServerWriteLease(
    val serverUrl: String,
    val leaseId: String,
    val prefixedToken: String,
    val generation: Long,
)

data class LeaseCompletionResult(
    val superseded: Boolean,
    val latestPrefixedToken: String?,
    val latestGeneration: Long,
    val confirmedUpToLatest: Boolean,
)

interface PendingSyncStore {
    fun getLatestTokenSnapshot(): TokenSnapshot?
    fun getConfirmedGeneration(serverUrl: String): Long
    fun markServerConfirmed(serverUrl: String, generation: Long)
    fun getDeferredGeneration(serverUrl: String): Long
    fun markServerDeferred(serverUrl: String, generation: Long)
    fun clearDeferredForServer(serverUrl: String? = null)
    fun requiresClientSync(serverUrl: String): Boolean = false
    fun setRequiresClientSync(serverUrl: String, required: Boolean) = Unit
}

interface ServerListProvider {
    /**
     * Returns active server URLs from app.db, or `null` if reading the local
     * database failed or no active database exists (never conflated with an
     * empty server list).
     */
    fun getActiveServerUrls(): List<String>?
}

interface DeviceTokenUpdater {
    /**
     * Updates local app.db Global.deviceToken and returns true iff the write succeeded.
     */
    fun updateLocalDeviceToken(prefixedToken: String): Boolean
}

interface ServerSessionSyncClient {
    /**
     * Dispatches a device-token PUT for [prefixedToken] to [serverUrl] and invokes
     * [onSettled] exactly once when the underlying HTTP request has definitively
     * completed or failed (never early on a caller wait timeout or thread interruption).
     */
    fun dispatchDeviceTokenSync(
        serverUrl: String,
        prefixedToken: String,
        onSettled: (SyncHttpOutcome) -> Unit,
    )
}

/**
 * Single authoritative, completion-bound per-server write lease manager shared
 * across BOTH native WorkManager sync and JS client sync (`setExtraSessionProps`).
 *
 * Unlike a thread-bound ReentrantLock, leases are held until the underlying
 * network PUT definitively settles (resolved or rejected), so local latch
 * timeouts or worker cancellation NEVER release an older in-flight PUT while it
 * can still commit on the server.
 */
class ServerSyncLeaseManager {
    private class Slot {
        val semaphore = Semaphore(1, true)
        val activeLeaseId = AtomicReference<String?>(null)
    }

    private val slots = ConcurrentHashMap<String, Slot>()

    fun hasActiveLease(serverUrl: String): Boolean {
        return slots[serverUrl]?.activeLeaseId?.get() != null
    }

    fun acquire(serverUrl: String, store: PendingSyncStore): ServerWriteLease? {
        val slot = slots.computeIfAbsent(serverUrl) { Slot() }
        slot.semaphore.acquire()
        val snapshot = store.getLatestTokenSnapshot()
        if (snapshot == null) {
            slot.semaphore.release()
            return null
        }
        val leaseId = UUID.randomUUID().toString()
        slot.activeLeaseId.set(leaseId)
        return ServerWriteLease(
            serverUrl = serverUrl,
            leaseId = leaseId,
            prefixedToken = snapshot.prefixedToken,
            generation = snapshot.generation,
        )
    }

    fun releaseWithoutMutation(serverUrl: String, leaseId: String) {
        val slot = slots[serverUrl] ?: return
        if (slot.activeLeaseId.compareAndSet(leaseId, null)) {
            slot.semaphore.release()
        }
    }

    fun complete(
        serverUrl: String,
        leaseId: String,
        sentGeneration: Long,
        outcome: SyncHttpOutcome,
        store: PendingSyncStore,
    ): LeaseCompletionResult {
        val slot = slots[serverUrl]
        if (slot == null || !slot.activeLeaseId.compareAndSet(leaseId, null)) {
            val latest = store.getLatestTokenSnapshot()
            val latestGen = latest?.generation ?: 0L
            return LeaseCompletionResult(
                superseded = latestGen > sentGeneration,
                latestPrefixedToken = latest?.prefixedToken,
                latestGeneration = latestGen,
                confirmedUpToLatest = latest != null && store.getConfirmedGeneration(serverUrl) >= latestGen,
            )
        }
        try {
            // Strictly tie confirmation/deferral ONLY to the exact sentGeneration!
            when (outcome) {
                SyncHttpOutcome.SUCCESS -> store.markServerConfirmed(serverUrl, sentGeneration)
                SyncHttpOutcome.UNSUPPORTED_OR_REJECTED,
                SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED,
                -> store.markServerDeferred(serverUrl, sentGeneration)
                SyncHttpOutcome.RETRYABLE_FAILURE -> Unit
            }
            val latest = store.getLatestTokenSnapshot()
            val latestGen = latest?.generation ?: 0L
            return LeaseCompletionResult(
                superseded = latestGen > sentGeneration,
                latestPrefixedToken = latest?.prefixedToken,
                latestGeneration = latestGen,
                confirmedUpToLatest = latest != null && store.getConfirmedGeneration(serverUrl) >= latestGen,
            )
        } finally {
            slot.semaphore.release()
        }
    }
}

/**
 * Authoritative native handover gate: verifies EVERY active server recorded in
 * app.db has confirmed the current token generation, no per-server write lease
 * is in flight, and local app.db Global.deviceToken is updated before deleting
 * the previous provider's token. Tolerates missing/unready DB or missing
 * credentials without prematurely cutting off the old channel.
 */
class AuthoritativeHandoverGate(
    private val store: PendingSyncStore,
    private val serverListProvider: ServerListProvider,
    private val localUpdater: DeviceTokenUpdater,
    private val leaseManager: ServerSyncLeaseManager,
    private val coordinator: PushChannelCoordinator,
    private val logger: PushChannelLogger,
) {
    fun tryCompleteHandover(expectedPrefixedToken: String): Boolean {
        val snapshot = store.getLatestTokenSnapshot() ?: return false
        if (snapshot.prefixedToken != expectedPrefixedToken) {
            logger.debug("AuthoritativeHandoverGate: refusing cleanup for stale token")
            return false
        }
        if (coordinator.getPendingCleanupProvider() == null) {
            return false
        }

        val activeServers = serverListProvider.getActiveServerUrls()
        if (activeServers == null) {
            logger.warn("AuthoritativeHandoverGate: app.db active servers unavailable; refusing handover cleanup")
            return false
        }

        if (!localUpdater.updateLocalDeviceToken(snapshot.prefixedToken)) {
            logger.warn("AuthoritativeHandoverGate: local DB deviceToken update failed; refusing handover cleanup")
            return false
        }

        for (serverUrl in activeServers) {
            if (leaseManager.hasActiveLease(serverUrl)) {
                logger.debug("AuthoritativeHandoverGate: write lease still in flight; deferring handover cleanup")
                return false
            }
            if (store.getConfirmedGeneration(serverUrl) < snapshot.generation) {
                logger.debug("AuthoritativeHandoverGate: active server in app.db not yet confirmed for latest generation; keeping previous channel alive")
                return false
            }
        }

        val latestAfter = store.getLatestTokenSnapshot() ?: return false
        if (latestAfter.generation != snapshot.generation || latestAfter.prefixedToken != expectedPrefixedToken) {
            return false
        }

        return coordinator.completePendingCleanup(expectedPrefixedToken)
    }

    fun hasPendingSync(): Boolean {
        val snapshot = store.getLatestTokenSnapshot() ?: return false
        val activeServers = serverListProvider.getActiveServerUrls() ?: return true
        if (coordinator.getPendingCleanupProvider() != null) {
            return true
        }
        return activeServers.any { serverUrl ->
            leaseManager.hasActiveLease(serverUrl) ||
                store.getConfirmedGeneration(serverUrl) < snapshot.generation
        }
    }
}

/**
 * Pure Kotlin coordinator for syncing a rotated or switched device token to
 * active servers from a background process without ReactContext.
 */
class BackgroundTokenSyncCoordinator(
    private val store: PendingSyncStore,
    private val serverListProvider: ServerListProvider,
    private val localUpdater: DeviceTokenUpdater,
    private val client: ServerSessionSyncClient,
    private val logger: PushChannelLogger,
    private val leaseManager: ServerSyncLeaseManager = ServerSyncLeaseManager(),
    private val waitTimeoutMs: Long = 35_000L,
    private val onSupersededAfterSettled: (() -> Unit)? = null,
    private val onAllServersConfirmed: ((String) -> Unit)? = null,
) {
    companion object {
        private const val MAX_GENERATION_REPLAYS_PER_SERVER = 8
    }

    fun syncPending(): BackgroundSyncResult {
        val initialSnapshot = store.getLatestTokenSnapshot() ?: run {
            logger.debug("BackgroundTokenSync: no active push token to sync")
            return BackgroundSyncResult.NO_TOKEN
        }

        if (!localUpdater.updateLocalDeviceToken(initialSnapshot.prefixedToken)) {
            logger.warn("BackgroundTokenSync: failed to persist device token to local DB; retrying without closing handover")
            return BackgroundSyncResult.RETRY
        }
        var lastLocalUpdatedGen = initialSnapshot.generation

        val servers = serverListProvider.getActiveServerUrls()
        if (servers == null) {
            logger.warn("BackgroundTokenSync: failed to read active servers from local DB; retrying without closing handover")
            return BackgroundSyncResult.RETRY
        }

        if (servers.isEmpty()) {
            val latest = store.getLatestTokenSnapshot() ?: return BackgroundSyncResult.NO_TOKEN
            if (latest.generation != initialSnapshot.generation) {
                return BackgroundSyncResult.RETRY
            }
            logger.debug("BackgroundTokenSync: no active servers to sync")
            onAllServersConfirmed?.invoke(latest.prefixedToken)
            return BackgroundSyncResult.SUCCESS
        }

        var needsRetry = false
        var hasDeferredServer = false

        for (serverUrl in servers) {
            val serverOutcome = syncSingleServer(serverUrl, lastLocalUpdatedGen) { updatedGen ->
                lastLocalUpdatedGen = updatedGen
            }
            when (serverOutcome) {
                SingleServerOutcome.CONFIRMED -> Unit
                SingleServerOutcome.DEFERRED -> hasDeferredServer = true
                SingleServerOutcome.RETRY -> needsRetry = true
                SingleServerOutcome.NO_TOKEN -> return BackgroundSyncResult.NO_TOKEN
            }
        }

        val finalSnapshot = store.getLatestTokenSnapshot() ?: return BackgroundSyncResult.NO_TOKEN
        if (finalSnapshot.generation != lastLocalUpdatedGen) {
            if (!localUpdater.updateLocalDeviceToken(finalSnapshot.prefixedToken)) {
                logger.warn("BackgroundTokenSync: failed to update local DB for latest generation; retrying")
                return BackgroundSyncResult.RETRY
            }
        }

        val anyLeaseInFlight = servers.any { leaseManager.hasActiveLease(it) }
        val allConfirmed = !anyLeaseInFlight && servers.all { store.getConfirmedGeneration(it) >= finalSnapshot.generation }
        val anyUnconfirmedDeferred = servers.any {
            store.getConfirmedGeneration(it) < finalSnapshot.generation &&
                store.getDeferredGeneration(it) >= finalSnapshot.generation
        }

        if (needsRetry || anyLeaseInFlight || (!allConfirmed && !anyUnconfirmedDeferred && !hasDeferredServer)) {
            return BackgroundSyncResult.RETRY
        }

        if (!allConfirmed) {
            logger.debug("BackgroundTokenSync: keeping previous channel alive because one or more servers deferred/rejected sync")
            return BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY
        }

        onAllServersConfirmed?.invoke(finalSnapshot.prefixedToken)
        return BackgroundSyncResult.SUCCESS
    }

    private enum class SingleServerOutcome {
        CONFIRMED,
        DEFERRED,
        RETRY,
        NO_TOKEN,
    }

    private fun syncSingleServer(
        serverUrl: String,
        lastLocalUpdatedGen: Long,
        onLocalUpdated: (Long) -> Unit,
    ): SingleServerOutcome {
        var currentLocalGen = lastLocalUpdatedGen
        var attempts = 0

        while (attempts < MAX_GENERATION_REPLAYS_PER_SERVER) {
            attempts++
            val lease = try {
                leaseManager.acquire(serverUrl, store)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return SingleServerOutcome.RETRY
            } ?: return SingleServerOutcome.NO_TOKEN

            if (store.getConfirmedGeneration(serverUrl) >= lease.generation) {
                leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                return SingleServerOutcome.CONFIRMED
            }

            if (store.requiresClientSync(serverUrl)) {
                logger.debug("BackgroundTokenSync: deferring server that requires client-managed auth headers (e.g. preauth secret)")
                leaseManager.complete(serverUrl, lease.leaseId, lease.generation, SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED, store)
                return SingleServerOutcome.DEFERRED
            }

            if (store.getDeferredGeneration(serverUrl) >= lease.generation) {
                leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                return SingleServerOutcome.DEFERRED
            }

            if (lease.generation != currentLocalGen) {
                if (!localUpdater.updateLocalDeviceToken(lease.prefixedToken)) {
                    logger.warn("BackgroundTokenSync: local DB update failed before syncing newer generation")
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                    return SingleServerOutcome.RETRY
                }
                currentLocalGen = lease.generation
                onLocalUpdated(currentLocalGen)
            }

            val settledLatch = CountDownLatch(1)
            val settledOutcome = AtomicReference(SyncHttpOutcome.RETRYABLE_FAILURE)
            val settledCompletion = AtomicReference<LeaseCompletionResult?>()
            val settledOnce = AtomicBoolean(false)

            val onSettled: (SyncHttpOutcome) -> Unit = { outcome ->
                if (settledOnce.compareAndSet(false, true)) {
                    val completion = leaseManager.complete(
                        serverUrl = serverUrl,
                        leaseId = lease.leaseId,
                        sentGeneration = lease.generation,
                        outcome = outcome,
                        store = store,
                    )
                    settledOutcome.set(outcome)
                    settledCompletion.set(completion)
                    settledLatch.countDown()
                    if (completion.superseded) {
                        onSupersededAfterSettled?.invoke()
                    }
                }
            }

            try {
                client.dispatchDeviceTokenSync(serverUrl, lease.prefixedToken, onSettled)
            } catch (e: Exception) {
                logger.warn("BackgroundTokenSync: dispatch threw ${e.javaClass.simpleName}")
                onSettled(SyncHttpOutcome.RETRYABLE_FAILURE)
            }

            val completed = try {
                settledLatch.await(waitTimeoutMs, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                false
            }

            if (!completed) {
                // Intentionally do NOT release the lease here: the underlying network PUT
                // may still commit on the server. The lease will be released exclusively
                // inside `onSettled` once the HTTP call definitively settles.
                logger.warn("BackgroundTokenSync: wait timed out or interrupted while PUT is still in flight; keeping per-server lease held until network settles")
                return SingleServerOutcome.RETRY
            }

            val completion = settledCompletion.get()
            if (completion != null && completion.superseded) {
                logger.debug("BackgroundTokenSync: in-flight PUT completed for stale gen=${lease.generation}; replaying latest gen=${completion.latestGeneration}")
                continue
            }

            return when (settledOutcome.get()) {
                SyncHttpOutcome.SUCCESS -> SingleServerOutcome.CONFIRMED
                SyncHttpOutcome.UNSUPPORTED_OR_REJECTED -> {
                    logger.warn("BackgroundTokenSync: server rejected device token (unsupported/invalid); keeping previous channel open until capability/session changes")
                    SingleServerOutcome.DEFERRED
                }
                SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED -> {
                    logger.warn("BackgroundTokenSync: server requires client auth/proxy headers (e.g. X-Mattermost-Preauth-Secret); deferring to client sync and keeping previous channel open")
                    SingleServerOutcome.DEFERRED
                }
                SyncHttpOutcome.RETRYABLE_FAILURE -> SingleServerOutcome.RETRY
            }
        }

        return SingleServerOutcome.RETRY
    }
}

class DatabaseServerListProvider(
    private val context: Context,
) : ServerListProvider {
    override fun getActiveServerUrls(): List<String>? {
        return try {
            val helper = DatabaseHelper.instance ?: return null
            helper.init(context)
            helper.getActiveServerUrlsOrNull()
        } catch (_: Exception) {
            null
        }
    }
}

class DatabaseDeviceTokenUpdater(
    private val context: Context,
) : DeviceTokenUpdater {
    override fun updateLocalDeviceToken(prefixedToken: String): Boolean {
        return try {
            val helper = DatabaseHelper.instance ?: return false
            helper.init(context)
            helper.updateDeviceToken(prefixedToken)
        } catch (_: Exception) {
            false
        }
    }
}

class NetworkSessionSyncClient(
    private val context: Context,
) : ServerSessionSyncClient {
    override fun dispatchDeviceTokenSync(
        serverUrl: String,
        prefixedToken: String,
        onSettled: (SyncHttpOutcome) -> Unit,
    ) {
        Network.init(context)

        val notificationsDisabled = try {
            !NotificationManagerCompat.from(context).areNotificationsEnabled()
        } catch (_: Exception) {
            false
        }

        val headers = Arguments.createMap().apply {
            putString("Content-Type", "application/json")
        }
        val body = Arguments.createMap().apply {
            putString("device_id", prefixedToken)
            putString("device_notification_disabled", notificationsDisabled.toString())
            putString("mobile_version", BuildConfig.VERSION_NAME)
        }
        val options = Arguments.createMap().apply {
            putMap("headers", headers)
            putMap("body", body)
        }

        val promise = object : ResolvePromise() {
            private fun fail() {
                onSettled(SyncHttpOutcome.RETRYABLE_FAILURE)
            }

            override fun resolve(value: Any?) {
                val map = value as? ReadableMap
                val statusCode = if (map != null && map.hasKey("code")) map.getInt("code") else 0
                onSettled(classifyHttpStatus(statusCode))
            }

            override fun reject(code: String) = fail()
            override fun reject(code: String, message: String?) = fail()
            override fun reject(code: String, throwable: Throwable?) = fail()
            override fun reject(code: String, message: String?, throwable: Throwable?) = fail()
            override fun reject(throwable: Throwable) = fail()
            override fun reject(throwable: Throwable, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, throwable: Throwable?, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, message: String?, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String?, message: String?, throwable: Throwable?, userInfo: com.facebook.react.bridge.WritableMap?) = fail()
        }

        Network.put(serverUrl, "/api/v4/users/sessions/device", options, promise)
    }

    companion object {
        fun classifyHttpStatus(statusCode: Int): SyncHttpOutcome = when {
            statusCode in 200..299 -> SyncHttpOutcome.SUCCESS
            statusCode == 401 || statusCode == 403 -> SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED
            statusCode == 400 || statusCode == 404 -> SyncHttpOutcome.UNSUPPORTED_OR_REJECTED
            else -> SyncHttpOutcome.RETRYABLE_FAILURE
        }
    }
}

class PushTokenSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : Worker(appContext, params) {
    override fun doWork(): Result {
        return when (AndroidPushChannelManager.runBackgroundTokenSync(applicationContext)) {
            BackgroundSyncResult.RETRY -> Result.retry()
            BackgroundSyncResult.SUCCESS,
            BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY,
            BackgroundSyncResult.NO_TOKEN,
            -> Result.success()
        }
    }
}
