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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock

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
     * Returns active server URLs, or `null` if reading the local database failed
     * (never conflated with an empty server list).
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
    fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome
}

/**
 * Serializes device-token PUT writes per server URL within the process so an
 * in-flight write for an older generation always finishes before a newer
 * generation's write is dispatched, preventing out-of-order stale overwrites.
 */
class ServerSyncSerializer {
    private val locks = ConcurrentHashMap<String, ReentrantLock>()

    fun <T> withServerLock(serverUrl: String, block: () -> T): T {
        val lock = locks.computeIfAbsent(serverUrl) { ReentrantLock() }
        lock.lock()
        return try {
            block()
        } finally {
            lock.unlock()
        }
    }
}

/**
 * Pure Kotlin coordinator for syncing a rotated or switched device token to
 * active servers from a background process without ReactContext.
 *
 * Guarantees:
 * - Tracks monotonic token generations persisted before any event dispatch.
 * - Serializes writes per serverUrl and re-sends the latest generation strictly
 *   after an in-flight stale generation completes (never rolls back a server to
 *   an older token).
 * - Never treats local DB read/write errors as empty/success and never closes
 *   handover while local DB update or server list read fails.
 * - Distinguishes confirmed HTTP 2xx (`SUCCESS`), transient failures
 *   (`RETRYABLE_FAILURE`), older-server/client rejections (`UNSUPPORTED_OR_REJECTED`),
 *   and proxy/auth requirements such as `X-Mattermost-Preauth-Secret`
 *   (`AUTH_OR_PROXY_REQUIRED`). Only `SUCCESS` across all active servers closes
 *   provider handover; rejected/auth-deferred servers stop spinning WorkManager
 *   while preserving the previous working push channel for client/capability retry.
 */
class BackgroundTokenSyncCoordinator(
    private val store: PendingSyncStore,
    private val serverListProvider: ServerListProvider,
    private val localUpdater: DeviceTokenUpdater,
    private val client: ServerSessionSyncClient,
    private val logger: PushChannelLogger,
    private val serializer: ServerSyncSerializer = ServerSyncSerializer(),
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
            val serverOutcome = serializer.withServerLock(serverUrl) {
                syncSingleServerLocked(serverUrl, lastLocalUpdatedGen) { updatedGen ->
                    lastLocalUpdatedGen = updatedGen
                }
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

        val allConfirmed = servers.all { store.getConfirmedGeneration(it) >= finalSnapshot.generation }
        val anyUnconfirmedDeferred = servers.any {
            store.getConfirmedGeneration(it) < finalSnapshot.generation &&
                store.getDeferredGeneration(it) >= finalSnapshot.generation
        }

        if (needsRetry || (!allConfirmed && !anyUnconfirmedDeferred && !hasDeferredServer)) {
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

    private fun syncSingleServerLocked(
        serverUrl: String,
        lastLocalUpdatedGen: Long,
        onLocalUpdated: (Long) -> Unit,
    ): SingleServerOutcome {
        var currentLocalGen = lastLocalUpdatedGen
        var attempts = 0

        while (attempts < MAX_GENERATION_REPLAYS_PER_SERVER) {
            attempts++
            val snapshot = store.getLatestTokenSnapshot() ?: return SingleServerOutcome.NO_TOKEN

            if (store.getConfirmedGeneration(serverUrl) >= snapshot.generation) {
                return SingleServerOutcome.CONFIRMED
            }

            if (store.requiresClientSync(serverUrl)) {
                logger.debug("BackgroundTokenSync: deferring server that requires client-managed auth headers (e.g. preauth secret)")
                store.markServerDeferred(serverUrl, snapshot.generation)
                return SingleServerOutcome.DEFERRED
            }

            if (store.getDeferredGeneration(serverUrl) >= snapshot.generation) {
                return SingleServerOutcome.DEFERRED
            }

            if (snapshot.generation != currentLocalGen) {
                if (!localUpdater.updateLocalDeviceToken(snapshot.prefixedToken)) {
                    logger.warn("BackgroundTokenSync: local DB update failed before syncing newer generation")
                    return SingleServerOutcome.RETRY
                }
                currentLocalGen = snapshot.generation
                onLocalUpdated(currentLocalGen)
            }

            val outcome = try {
                client.syncDeviceToken(serverUrl, snapshot.prefixedToken)
            } catch (e: Exception) {
                logger.warn("BackgroundTokenSync: request threw ${e.javaClass.simpleName}")
                SyncHttpOutcome.RETRYABLE_FAILURE
            }

            if (outcome == SyncHttpOutcome.SUCCESS) {
                store.markServerConfirmed(serverUrl, snapshot.generation)
            }

            val afterSnapshot = store.getLatestTokenSnapshot() ?: return SingleServerOutcome.NO_TOKEN
            if (afterSnapshot.generation > snapshot.generation) {
                // A newer generation arrived while the previous HTTP PUT was in flight.
                // Because we waited for the stale call to finish under the per-server lock,
                // immediately replay the latest generation so the server never retains the stale token.
                logger.debug("BackgroundTokenSync: in-flight PUT completed for stale gen=${snapshot.generation}; replaying latest gen=${afterSnapshot.generation}")
                continue
            }

            return when (outcome) {
                SyncHttpOutcome.SUCCESS -> SingleServerOutcome.CONFIRMED
                SyncHttpOutcome.UNSUPPORTED_OR_REJECTED -> {
                    logger.warn("BackgroundTokenSync: server rejected device token (unsupported/invalid); keeping previous channel open until capability/session changes")
                    store.markServerDeferred(serverUrl, snapshot.generation)
                    SingleServerOutcome.DEFERRED
                }
                SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED -> {
                    logger.warn("BackgroundTokenSync: server requires client auth/proxy headers (e.g. X-Mattermost-Preauth-Secret); deferring to client sync and keeping previous channel open")
                    store.markServerDeferred(serverUrl, snapshot.generation)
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
    override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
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

        val latch = CountDownLatch(1)
        val outcome = AtomicReference(SyncHttpOutcome.RETRYABLE_FAILURE)

        val promise = object : ResolvePromise() {
            private fun fail() {
                outcome.set(SyncHttpOutcome.RETRYABLE_FAILURE)
                latch.countDown()
            }

            override fun resolve(value: Any?) {
                val map = value as? ReadableMap
                val statusCode = if (map != null && map.hasKey("code")) map.getInt("code") else 0
                outcome.set(classifyHttpStatus(statusCode))
                latch.countDown()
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

        val completed = latch.await(30, TimeUnit.SECONDS)
        if (!completed) {
            return SyncHttpOutcome.RETRYABLE_FAILURE
        }
        return outcome.get()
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
