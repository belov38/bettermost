package org.bettermost.mobile.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.react.bridge.Arguments
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.Network
import com.mattermost.helpers.database_extension.getActiveServerUrlsOrNull
import com.mattermost.helpers.database_extension.updateDeviceToken
import org.bettermost.mobile.BuildConfig
import java.io.IOException
import java.net.URI
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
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
    PRE_DISPATCH_FAILURE,
    AMBIGUOUS_TRANSPORT_FAILURE,
    RETRYABLE_FAILURE,
    UNSUPPORTED_OR_REJECTED,
    AUTH_OR_PROXY_REQUIRED,
}

enum class BackgroundSyncResult {
    NO_TOKEN,
    SUCCESS,
    DEFERRED_TO_CLIENT_OR_CAPABILITY,
    RECONCILE_DELAYED,
    RETRY,
}

data class ServerWriteLease(
    val serverUrl: String,
    val leaseId: String,
    val prefixedToken: String,
    val generation: Long,
    val sessionEpoch: Long,
    val acquiredAtMs: Long = 0L,
)

data class CapturedServerSessionIdentity(
    val serverUrl: String,
    val userId: String,
    val clearEpoch: Long,
    val sessionEpoch: Long,
    val prefixedToken: String,
)

data class LeaseCompletionResult(
    val superseded: Boolean,
    val latestPrefixedToken: String?,
    val latestGeneration: Long,
    val confirmedUpToLatest: Boolean,
    val needsDelayedReconciliation: Boolean = false,
    val reconcileDelayMs: Long = 0L,
    val foregroundReconciliationOnly: Boolean = false,
    val sessionSuperseded: Boolean = false,
    val persistenceFailed: Boolean = false,
)

fun isHttpsServerUrl(serverUrl: String?): Boolean {
    if (serverUrl.isNullOrBlank()) {
        return false
    }
    return try {
        val uri = URI(serverUrl.trim())
        uri.scheme?.equals("https", ignoreCase = true) == true && !uri.host.isNullOrBlank()
    } catch (_: Exception) {
        false
    }
}

interface PendingSyncStore {
    fun getLatestTokenSnapshot(): TokenSnapshot?
    fun getSessionEpoch(serverUrl: String): Long = 0L
    fun rotateSessionEpoch(serverUrl: String): Long = 0L
    fun getConfirmedGeneration(serverUrl: String, sessionEpoch: Long = getSessionEpoch(serverUrl)): Long
    fun markServerConfirmed(serverUrl: String, sessionEpoch: Long, generation: Long)
    fun getDeferredGeneration(serverUrl: String, sessionEpoch: Long = getSessionEpoch(serverUrl)): Long
    fun markServerDeferred(serverUrl: String, sessionEpoch: Long, generation: Long)
    fun clearDeferredForServer(serverUrl: String? = null)
    fun getAmbiguousWatermark(serverUrl: String, sessionEpoch: Long = getSessionEpoch(serverUrl)): Long = 0L
    fun getAmbiguousReconcileNotBeforeMs(serverUrl: String, sessionEpoch: Long = getSessionEpoch(serverUrl)): Long = 0L
    fun markServerAmbiguous(
        serverUrl: String,
        sessionEpoch: Long,
        generation: Long,
        reconcileNotBeforeMs: Long = 0L,
    ) = Unit
    fun clearAmbiguousWatermark(serverUrl: String, sessionEpoch: Long, reconciledGeneration: Long) = Unit
    fun requiresClientSync(serverUrl: String): Boolean = false
    fun setRequiresClientSync(serverUrl: String, required: Boolean): Boolean = true
    fun isEnqueueRetryPending(): Boolean = false
    fun setEnqueueRetryPending(pending: Boolean) = Unit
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
     * Conditionally updates local app.db Global.deviceToken ONLY if [expectedGeneration]
     * is still the latest active generation at commit time. Returns true iff the local
     * DB is up to date for [expectedGeneration], or false if the write failed or was stale.
     */
    fun updateLocalDeviceTokenIfCurrent(expectedGeneration: Long, prefixedToken: String): Boolean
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

class LeaseAcquireTimeoutException(serverUrl: String) :
    RuntimeException("Timed out waiting for push token sync lease for $serverUrl")

/**
 * Single authoritative, completion-bound per-server write lease manager shared
 * across BOTH native WorkManager sync and JS client sync (`setExtraSessionProps`).
 *
 * Leases bind both `generation` AND `sessionEpoch` so:
 * - Local wait timeouts or thread cancellation never release an in-flight PUT.
 * - A stale in-flight completion from a previous logged-out session at the same
 *   URL cannot confirm the newly authenticated session.
 */
class ServerSyncLeaseManager(
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val ambiguousReconcileDelayMs: Long = DEFAULT_AMBIGUOUS_RECONCILE_DELAY_MS,
) {
    companion object {
        const val DEFAULT_AMBIGUOUS_RECONCILE_DELAY_MS = 35_000L
        const val DEFAULT_LEASE_ACQUIRE_TIMEOUT_MS = 30_000L

        fun canUseBackgroundSync(serverUrl: String, store: PendingSyncStore): Boolean =
            isHttpsServerUrl(serverUrl) && !store.requiresClientSync(serverUrl)
    }

    private class ActiveLease(
        val leaseId: String,
        val settling: Boolean = false,
    )

    private class Slot {
        val semaphore = Semaphore(1, true)
        val activeLease = AtomicReference<ActiveLease?>(null)
        @Volatile
        var activeLeaseAcquiredAtMs: Long = 0L
    }

    private val slots = ConcurrentHashMap<String, Slot>()

    fun hasActiveLease(serverUrl: String): Boolean {
        return slots[serverUrl]?.activeLease?.get() != null
    }

    fun acquire(
        serverUrl: String,
        store: PendingSyncStore,
        timeoutMs: Long = DEFAULT_LEASE_ACQUIRE_TIMEOUT_MS,
    ): ServerWriteLease? {
        val slot = slots.computeIfAbsent(serverUrl) { Slot() }
        val acquired = if (timeoutMs > 0L) {
            slot.semaphore.tryAcquire(timeoutMs, TimeUnit.MILLISECONDS)
        } else {
            slot.semaphore.tryAcquire()
        }
        if (!acquired) {
            throw LeaseAcquireTimeoutException(serverUrl)
        }
        val snapshot = try {
            store.getLatestTokenSnapshot()
        } catch (t: Throwable) {
            slot.semaphore.release()
            throw t
        }
        if (snapshot == null) {
            slot.semaphore.release()
            return null
        }
        val sessionEpoch = try {
            store.getSessionEpoch(serverUrl)
        } catch (t: Throwable) {
            slot.semaphore.release()
            throw t
        }
        val leaseId = UUID.randomUUID().toString()
        val acquiredAtMs = clockMs()
        slot.activeLeaseAcquiredAtMs = acquiredAtMs
        slot.activeLease.set(ActiveLease(leaseId = leaseId, settling = false))
        return ServerWriteLease(
            serverUrl = serverUrl,
            leaseId = leaseId,
            prefixedToken = snapshot.prefixedToken,
            generation = snapshot.generation,
            sessionEpoch = sessionEpoch,
            acquiredAtMs = acquiredAtMs,
        )
    }

    fun releaseWithoutMutation(serverUrl: String, leaseId: String): Boolean {
        val slot = slots[serverUrl] ?: return false
        val current = slot.activeLease.get() ?: return false
        // Compare by value because RN JS bridge returns a freshly allocated equal String,
        // then CAS on the exact loaded ActiveLease reference to preserve unique ownership.
        if (current.settling || current.leaseId != leaseId) {
            return false
        }
        if (slot.activeLease.compareAndSet(current, null)) {
            slot.activeLeaseAcquiredAtMs = 0L
            slot.semaphore.release()
            return true
        }
        return false
    }

    fun complete(
        serverUrl: String,
        leaseId: String,
        sentGeneration: Long,
        sentSessionEpoch: Long,
        outcome: SyncHttpOutcome,
        store: PendingSyncStore,
        beforeConfirmSuccess: (() -> Boolean)? = null,
    ): LeaseCompletionResult {
        val slot = slots[serverUrl]
        // Load the current ActiveLease reference, verify non-settling + value-equal leaseId
        // (JS bridge round-trips allocate a fresh String instance), and CAS on the exact loaded
        // reference to a non-null settling ActiveLease so:
        // 1) ownership of completing this leaseId is strictly unique, and
        // 2) hasActiveLease(serverUrl) stays true until store mutations (durable inbound routing,
        //    ambiguity, and confirmation) have landed, preventing handover from observing a torn state.
        val current = slot?.activeLease?.get()
        val settlingLease = if (current != null && !current.settling && current.leaseId == leaseId) {
            ActiveLease(leaseId = current.leaseId, settling = true)
        } else {
            null
        }
        if (slot == null || current == null || settlingLease == null || !slot.activeLease.compareAndSet(current, settlingLease)) {
            val latest = store.getLatestTokenSnapshot()
            val latestGen = latest?.generation ?: 0L
            val currentEpoch = store.getSessionEpoch(serverUrl)
            val sessionChanged = currentEpoch != sentSessionEpoch
            return LeaseCompletionResult(
                superseded = latestGen > sentGeneration || sessionChanged,
                latestPrefixedToken = latest?.prefixedToken,
                latestGeneration = latestGen,
                confirmedUpToLatest = latest != null &&
                    store.getConfirmedGeneration(serverUrl, currentEpoch) >= latestGen &&
                    store.getAmbiguousWatermark(serverUrl, currentEpoch) == 0L,
                sessionSuperseded = sessionChanged,
            )
        }
        val leaseStartedAtMs = slot.activeLeaseAcquiredAtMs
        slot.activeLeaseAcquiredAtMs = 0L
        try {
            val currentEpoch = store.getSessionEpoch(serverUrl)
            if (currentEpoch != sentSessionEpoch) {
                // In-flight PUT belonged to an older logged-out session at this URL;
                // never apply its confirmation or deferral to the current session.
                val latest = store.getLatestTokenSnapshot()
                val latestGen = latest?.generation ?: 0L
                return LeaseCompletionResult(
                    superseded = true,
                    latestPrefixedToken = latest?.prefixedToken,
                    latestGeneration = latestGen,
                    confirmedUpToLatest = latest != null &&
                        store.getConfirmedGeneration(serverUrl, currentEpoch) >= latestGen &&
                        store.getAmbiguousWatermark(serverUrl, currentEpoch) == 0L,
                    sessionSuperseded = true,
                )
            }

            val nowMs = clockMs()
            var needsDelayedReconciliation = false
            var reconcileDelayMs = 0L
            var foregroundReconciliationOnly = false
            var persistenceFailed = false
            when (outcome) {
                SyncHttpOutcome.SUCCESS -> {
                    // Persist durable inbound routing (e.g. PushProviderManager.confirmServerDeviceToken)
                    // WHILE this lease is held in settling state and BEFORE advancing confirmed
                    // generation or closing handover.
                    val durablePersisted = if (beforeConfirmSuccess != null) {
                        try {
                            beforeConfirmSuccess.invoke()
                        } catch (_: Throwable) {
                            false
                        }
                    } else {
                        true
                    }
                    val epochAfterPersist = store.getSessionEpoch(serverUrl)
                    if (epochAfterPersist != sentSessionEpoch) {
                        val latest = store.getLatestTokenSnapshot()
                        val latestGen = latest?.generation ?: 0L
                        return LeaseCompletionResult(
                            superseded = true,
                            latestPrefixedToken = latest?.prefixedToken,
                            latestGeneration = latestGen,
                            confirmedUpToLatest = latest != null &&
                                store.getConfirmedGeneration(serverUrl, epochAfterPersist) >= latestGen &&
                                store.getAmbiguousWatermark(serverUrl, epochAfterPersist) == 0L,
                            sessionSuperseded = true,
                        )
                    }
                    if (!durablePersisted) {
                        // Durable inbound routing commit failed (or clearEpoch raced ahead):
                        // do NOT advance confirmed generation and do NOT clear ambiguity watermark
                        // so handover stays open and the prior route remains intact for retry.
                        persistenceFailed = true
                    } else {
                        val ambiguous = store.getAmbiguousWatermark(serverUrl, sentSessionEpoch)
                        store.markServerConfirmed(serverUrl, sentSessionEpoch, sentGeneration)
                        if (ambiguous > 0L) {
                            val notBeforeMs = store.getAmbiguousReconcileNotBeforeMs(serverUrl, sentSessionEpoch)
                            if (leaseStartedAtMs >= notBeforeMs) {
                                // THIS request's lease/dispatch actually started at or after the durable
                                // reconciliation due time (response completion time alone does not prove
                                // ordering, and repeated ambiguity on the current generation must remain
                                // unresolved until a legitimately post-due-time dispatch settles it).
                                store.clearAmbiguousWatermark(serverUrl, sentSessionEpoch, sentGeneration)
                            } else {
                                // An unresolved ambiguity window has not elapsed yet when this request
                                // started; keep the watermark armed so a bounded post-due-time request
                                // reconciles it.
                                needsDelayedReconciliation = true
                                reconcileDelayMs = (notBeforeMs - nowMs).coerceAtLeast(1L)
                                foregroundReconciliationOnly = !canUseBackgroundSync(serverUrl, store)
                            }
                        }
                    }
                }
                SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE -> {
                    val targetNotBeforeMs = nowMs + ambiguousReconcileDelayMs
                    store.markServerAmbiguous(
                        serverUrl = serverUrl,
                        sessionEpoch = sentSessionEpoch,
                        generation = sentGeneration,
                        reconcileNotBeforeMs = targetNotBeforeMs,
                    )
                    val actualNotBeforeMs = store.getAmbiguousReconcileNotBeforeMs(serverUrl, sentSessionEpoch)
                        .coerceAtLeast(targetNotBeforeMs)
                    needsDelayedReconciliation = true
                    reconcileDelayMs = (actualNotBeforeMs - nowMs).coerceAtLeast(1L)
                    foregroundReconciliationOnly = !canUseBackgroundSync(serverUrl, store)
                }
                SyncHttpOutcome.UNSUPPORTED_OR_REJECTED,
                SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED,
                -> store.markServerDeferred(serverUrl, sentSessionEpoch, sentGeneration)
                SyncHttpOutcome.PRE_DISPATCH_FAILURE,
                SyncHttpOutcome.RETRYABLE_FAILURE,
                -> {
                    if (store.getAmbiguousWatermark(serverUrl, sentSessionEpoch) > 0L &&
                        !canUseBackgroundSync(serverUrl, store)
                    ) {
                        val notBeforeMs = store.getAmbiguousReconcileNotBeforeMs(serverUrl, sentSessionEpoch)
                        needsDelayedReconciliation = true
                        reconcileDelayMs = (notBeforeMs - nowMs).coerceAtLeast(1L)
                        foregroundReconciliationOnly = true
                    }
                }
            }

            val latest = store.getLatestTokenSnapshot()
            val latestGen = latest?.generation ?: 0L
            val finalEpoch = store.getSessionEpoch(serverUrl)
            val sessionChanged = finalEpoch != sentSessionEpoch
            return LeaseCompletionResult(
                superseded = latestGen > sentGeneration || sessionChanged,
                latestPrefixedToken = latest?.prefixedToken,
                latestGeneration = latestGen,
                confirmedUpToLatest = !persistenceFailed &&
                    latest != null &&
                    store.getConfirmedGeneration(serverUrl, finalEpoch) >= latestGen &&
                    store.getAmbiguousWatermark(serverUrl, finalEpoch) == 0L,
                needsDelayedReconciliation = needsDelayedReconciliation,
                reconcileDelayMs = reconcileDelayMs,
                foregroundReconciliationOnly = foregroundReconciliationOnly,
                sessionSuperseded = sessionChanged,
                persistenceFailed = persistenceFailed,
            )
        } finally {
            slot.activeLease.compareAndSet(settlingLease, null)
            slot.semaphore.release()
        }
    }
}

/**
 * Authoritative native handover gate: verifies EVERY active server recorded in
 * app.db has confirmed the current token generation for its current session epoch,
 * has no pending ambiguous reconciliation, has no active write lease, and local
 * app.db Global.deviceToken is updated for the exact generation before deleting
 * the previous provider's token (rechecked under coordinator stateLock).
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

        if (!localUpdater.updateLocalDeviceTokenIfCurrent(snapshot.generation, snapshot.prefixedToken)) {
            logger.warn("AuthoritativeHandoverGate: local DB deviceToken update failed or superseded; refusing handover cleanup")
            return false
        }

        for (serverUrl in activeServers) {
            if (leaseManager.hasActiveLease(serverUrl)) {
                logger.debug("AuthoritativeHandoverGate: write lease still in flight; deferring handover cleanup")
                return false
            }
            val epoch = store.getSessionEpoch(serverUrl)
            if (store.getConfirmedGeneration(serverUrl, epoch) < snapshot.generation) {
                logger.debug("AuthoritativeHandoverGate: active server in app.db not yet confirmed for latest generation; keeping previous channel alive")
                return false
            }
            if (store.getAmbiguousWatermark(serverUrl, epoch) > 0L) {
                logger.debug("AuthoritativeHandoverGate: ambiguous transport reconciliation still pending; deferring handover cleanup")
                return false
            }
        }

        val latestAfter = store.getLatestTokenSnapshot() ?: return false
        if (latestAfter.generation != snapshot.generation || latestAfter.prefixedToken != expectedPrefixedToken) {
            return false
        }

        // Pass exact confirmed generation so PushChannelCoordinator rechecks it under stateLock
        // even if a token string repeats across RuStore -> FCM -> RuStore switches.
        return coordinator.completePendingCleanup(expectedPrefixedToken, snapshot.generation)
    }

    fun hasPendingSync(): Boolean {
        if (store.isEnqueueRetryPending()) {
            return true
        }
        val snapshot = store.getLatestTokenSnapshot() ?: return false
        val activeServers = serverListProvider.getActiveServerUrls() ?: return true
        if (coordinator.getPendingCleanupProvider() != null) {
            return true
        }
        return activeServers.any { serverUrl ->
            val epoch = store.getSessionEpoch(serverUrl)
            leaseManager.hasActiveLease(serverUrl) ||
                store.getConfirmedGeneration(serverUrl, epoch) < snapshot.generation ||
                store.getAmbiguousWatermark(serverUrl, epoch) > 0L
        }
    }
}

fun hasBackgroundEligiblePendingServer(
    store: PendingSyncStore,
    activeServers: List<String>?,
): Boolean {
    val snapshot = store.getLatestTokenSnapshot() ?: return false
    if (activeServers.isNullOrEmpty()) {
        return false
    }
    return activeServers.any { serverUrl ->
        if (!ServerSyncLeaseManager.canUseBackgroundSync(serverUrl, store)) {
            return@any false
        }
        val epoch = store.getSessionEpoch(serverUrl)
        store.getConfirmedGeneration(serverUrl, epoch) < snapshot.generation ||
            store.getAmbiguousWatermark(serverUrl, epoch) > 0L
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
    private val leaseAcquireTimeoutMs: Long = ServerSyncLeaseManager.DEFAULT_LEASE_ACQUIRE_TIMEOUT_MS,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val onSupersededAfterSettled: (() -> Unit)? = null,
    private val onNeedsDelayedReconciliation: ((Long) -> Unit)? = null,
    private val captureServerIdentity: ((serverUrl: String, sessionEpoch: Long, prefixedToken: String) -> CapturedServerSessionIdentity?)? = null,
    private val persistServerConfirmation: ((CapturedServerSessionIdentity) -> Boolean)? = null,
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

        if (!localUpdater.updateLocalDeviceTokenIfCurrent(initialSnapshot.generation, initialSnapshot.prefixedToken)) {
            logger.warn("BackgroundTokenSync: failed to persist device token to local DB (or superseded); retrying without closing handover")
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
        var needsDelayedReconciliation = false
        var minReconcileDelayMs = Long.MAX_VALUE

        for (serverUrl in servers) {
            val serverOutcome = syncSingleServer(
                serverUrl = serverUrl,
                lastLocalUpdatedGen = lastLocalUpdatedGen,
                onLocalUpdated = { updatedGen -> lastLocalUpdatedGen = updatedGen },
                onReconcileDelayNeeded = { delayMs ->
                    if (delayMs < minReconcileDelayMs) {
                        minReconcileDelayMs = delayMs
                    }
                },
            )
            when (serverOutcome) {
                SingleServerOutcome.CONFIRMED -> Unit
                SingleServerOutcome.DEFERRED -> hasDeferredServer = true
                SingleServerOutcome.NEEDS_DELAYED_RECONCILIATION -> needsDelayedReconciliation = true
                SingleServerOutcome.RETRY -> needsRetry = true
                SingleServerOutcome.NO_TOKEN -> return BackgroundSyncResult.NO_TOKEN
            }
        }

        val finalSnapshot = store.getLatestTokenSnapshot() ?: return BackgroundSyncResult.NO_TOKEN
        if (finalSnapshot.generation != lastLocalUpdatedGen) {
            if (!localUpdater.updateLocalDeviceTokenIfCurrent(finalSnapshot.generation, finalSnapshot.prefixedToken)) {
                logger.warn("BackgroundTokenSync: failed to update local DB for latest generation; retrying")
                return BackgroundSyncResult.RETRY
            }
        }

        val anyLeaseInFlight = servers.any { leaseManager.hasActiveLease(it) }
        val allConfirmed = !anyLeaseInFlight && servers.all { serverUrl ->
            val epoch = store.getSessionEpoch(serverUrl)
            store.getConfirmedGeneration(serverUrl, epoch) >= finalSnapshot.generation &&
                store.getAmbiguousWatermark(serverUrl, epoch) == 0L
        }
        val anyUnconfirmedDeferred = servers.any { serverUrl ->
            val epoch = store.getSessionEpoch(serverUrl)
            store.getConfirmedGeneration(serverUrl, epoch) < finalSnapshot.generation &&
                store.getDeferredGeneration(serverUrl, epoch) >= finalSnapshot.generation
        }

        if (needsRetry || anyLeaseInFlight || (!allConfirmed && !anyUnconfirmedDeferred && !hasDeferredServer && !needsDelayedReconciliation)) {
            return BackgroundSyncResult.RETRY
        }

        if (needsDelayedReconciliation) {
            val scheduledDelayMs = if (minReconcileDelayMs == Long.MAX_VALUE) {
                ServerSyncLeaseManager.DEFAULT_AMBIGUOUS_RECONCILE_DELAY_MS
            } else {
                minReconcileDelayMs
            }
            onNeedsDelayedReconciliation?.invoke(scheduledDelayMs)
            return BackgroundSyncResult.RECONCILE_DELAYED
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
        NEEDS_DELAYED_RECONCILIATION,
        RETRY,
        NO_TOKEN,
    }

    private fun syncSingleServer(
        serverUrl: String,
        lastLocalUpdatedGen: Long,
        onLocalUpdated: (Long) -> Unit,
        onReconcileDelayNeeded: (Long) -> Unit,
    ): SingleServerOutcome {
        var currentLocalGen = lastLocalUpdatedGen
        var attempts = 0

        while (attempts < MAX_GENERATION_REPLAYS_PER_SERVER) {
            attempts++
            val lease = try {
                leaseManager.acquire(serverUrl, store, timeoutMs = leaseAcquireTimeoutMs)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return SingleServerOutcome.RETRY
            } catch (_: LeaseAcquireTimeoutException) {
                logger.warn("BackgroundTokenSync: timed out waiting for per-server lease; retrying later")
                return SingleServerOutcome.RETRY
            } ?: return SingleServerOutcome.NO_TOKEN

            val epoch = lease.sessionEpoch
            val alreadyConfirmed = store.getConfirmedGeneration(serverUrl, epoch) >= lease.generation
            val ambiguousWatermark = store.getAmbiguousWatermark(serverUrl, epoch)
            val pendingReconciliation = ambiguousWatermark > 0L && (alreadyConfirmed || lease.generation <= ambiguousWatermark)

            if (alreadyConfirmed && !pendingReconciliation) {
                leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                return SingleServerOutcome.CONFIRMED
            }

            if (!isHttpsServerUrl(serverUrl)) {
                // Never transmit background bearer credentials over cleartext HTTP (CWE-319).
                // Defer to foreground client policy without marking this generation confirmed
                // or consuming any pending foreground reconciliation watermark.
                logger.warn("BackgroundTokenSync: deferring non-HTTPS server URL in background sync")
                if (alreadyConfirmed) {
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                } else {
                    leaseManager.complete(
                        serverUrl = serverUrl,
                        leaseId = lease.leaseId,
                        sentGeneration = lease.generation,
                        sentSessionEpoch = epoch,
                        outcome = SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED,
                        store = store,
                    )
                }
                return SingleServerOutcome.DEFERRED
            }

            if (store.requiresClientSync(serverUrl)) {
                logger.debug("BackgroundTokenSync: deferring server that requires client-managed auth headers (e.g. preauth secret)")
                if (alreadyConfirmed) {
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                } else {
                    leaseManager.complete(
                        serverUrl = serverUrl,
                        leaseId = lease.leaseId,
                        sentGeneration = lease.generation,
                        sentSessionEpoch = epoch,
                        outcome = SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED,
                        store = store,
                    )
                }
                return SingleServerOutcome.DEFERRED
            }

            if (store.getDeferredGeneration(serverUrl, epoch) >= lease.generation) {
                leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                return SingleServerOutcome.DEFERRED
            }

            if (pendingReconciliation) {
                val notBeforeMs = store.getAmbiguousReconcileNotBeforeMs(serverUrl, epoch)
                val nowMs = clockMs()
                if (nowMs < notBeforeMs) {
                    // An immediate or early Worker fired before the durable delayed reconciliation
                    // deadline; do NOT dispatch an early PUT and do NOT consume the watermark.
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                    onReconcileDelayNeeded((notBeforeMs - nowMs).coerceAtLeast(1L))
                    return SingleServerOutcome.NEEDS_DELAYED_RECONCILIATION
                }
            }

            if (lease.generation != currentLocalGen) {
                if (!localUpdater.updateLocalDeviceTokenIfCurrent(lease.generation, lease.prefixedToken)) {
                    logger.warn("BackgroundTokenSync: local DB update failed or superseded before syncing newer generation")
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                    return SingleServerOutcome.RETRY
                }
                currentLocalGen = lease.generation
                onLocalUpdated(currentLocalGen)
            }

            val capturedIdentity = if (captureServerIdentity != null) {
                val captured = captureServerIdentity.invoke(serverUrl, epoch, lease.prefixedToken)
                if (captured == null) {
                    logger.debug("BackgroundTokenSync: session identity changed before dispatch; releasing lease without mutation")
                    leaseManager.releaseWithoutMutation(serverUrl, lease.leaseId)
                    return SingleServerOutcome.RETRY
                }
                captured
            } else {
                null
            }

            val settledLatch = CountDownLatch(1)
            val settledOutcome = AtomicReference(SyncHttpOutcome.RETRYABLE_FAILURE)
            val settledCompletion = AtomicReference<LeaseCompletionResult?>()
            val settledOnce = AtomicBoolean(false)
            val waiterTimedOut = AtomicBoolean(false)

            val onSettled: (SyncHttpOutcome) -> Unit = { outcome ->
                if (settledOnce.compareAndSet(false, true)) {
                    val beforeConfirm: (() -> Boolean)? =
                        if (outcome == SyncHttpOutcome.SUCCESS && persistServerConfirmation != null && capturedIdentity != null) {
                            { persistServerConfirmation.invoke(capturedIdentity) }
                        } else {
                            null
                        }
                    val completion = leaseManager.complete(
                        serverUrl = serverUrl,
                        leaseId = lease.leaseId,
                        sentGeneration = lease.generation,
                        sentSessionEpoch = epoch,
                        outcome = outcome,
                        store = store,
                        beforeConfirmSuccess = beforeConfirm,
                    )
                    settledOutcome.set(outcome)
                    settledCompletion.set(completion)
                    settledLatch.countDown()
                    if (completion.superseded || (waiterTimedOut.get() && completion.persistenceFailed)) {
                        onSupersededAfterSettled?.invoke()
                    } else if (waiterTimedOut.get() && completion.needsDelayedReconciliation && !completion.foregroundReconciliationOnly) {
                        onNeedsDelayedReconciliation?.invoke(completion.reconcileDelayMs)
                    }
                }
            }

            try {
                client.dispatchDeviceTokenSync(serverUrl, lease.prefixedToken, onSettled)
            } catch (e: Exception) {
                logger.warn("BackgroundTokenSync: dispatch threw ${e.javaClass.simpleName}")
                onSettled(SyncHttpOutcome.PRE_DISPATCH_FAILURE)
            }

            val completed = try {
                settledLatch.await(waitTimeoutMs, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                false
            }

            if (!completed) {
                waiterTimedOut.set(true)
                logger.warn("BackgroundTokenSync: wait timed out or interrupted while PUT is still in flight; keeping per-server lease held until network settles")
                return SingleServerOutcome.RETRY
            }

            val completion = settledCompletion.get()
            if (completion != null && completion.persistenceFailed) {
                logger.warn("BackgroundTokenSync: durable inbound routing confirmation failed for gen=${lease.generation}/epoch=$epoch; retaining route and retrying")
                return SingleServerOutcome.RETRY
            }

            if (completion != null && completion.superseded) {
                logger.debug("BackgroundTokenSync: in-flight PUT completed for stale gen=${lease.generation}/epoch=$epoch; replaying latest")
                continue
            }

            if (completion != null && completion.needsDelayedReconciliation) {
                if (completion.foregroundReconciliationOnly) {
                    return SingleServerOutcome.DEFERRED
                }
                if (settledOutcome.get() == SyncHttpOutcome.SUCCESS) {
                    onReconcileDelayNeeded(completion.reconcileDelayMs)
                    return SingleServerOutcome.NEEDS_DELAYED_RECONCILIATION
                }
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
                SyncHttpOutcome.PRE_DISPATCH_FAILURE,
                SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE,
                SyncHttpOutcome.RETRYABLE_FAILURE,
                -> SingleServerOutcome.RETRY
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
    override fun updateLocalDeviceTokenIfCurrent(expectedGeneration: Long, prefixedToken: String): Boolean {
        return AndroidPushChannelManager.persistLocalDeviceTokenIfCurrent(
            context = context,
            expectedGeneration = expectedGeneration,
            prefixedToken = prefixedToken,
        )
    }
}

/**
 * Status-only synchronous OkHttp PUT transport executed on a background thread.
 *
 * Guarantees reliable lease settlement:
 * - Refuses non-HTTPS URLs before dispatch (CWE-319).
 * - Returns PRE_DISPATCH_FAILURE immediately if the API client disappeared (e.g. logout).
 * - Reads only `response.code` inside `response.use {}` without parsing/converting the
 *   response body, eliminating dropped promises on mid-body IOExceptions.
 * - Classifies post-dispatch IOExceptions as AMBIGUOUS_TRANSPORT_FAILURE so bounded
 *   reconciliation can reconcile the latest token if a stalled server write commits late.
 */
class NetworkSessionSyncClient(
    private val context: Context,
    private val executor: ExecutorService = networkExecutor,
) : ServerSessionSyncClient {
    override fun dispatchDeviceTokenSync(
        serverUrl: String,
        prefixedToken: String,
        onSettled: (SyncHttpOutcome) -> Unit,
    ) {
        if (!isHttpsServerUrl(serverUrl)) {
            onSettled(SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED)
            return
        }

        executor.execute {
            var outcome = SyncHttpOutcome.PRE_DISPATCH_FAILURE
            try {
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

                val response = Network.putSync(serverUrl, "/api/v4/users/sessions/device", options)
                outcome = if (response == null) {
                    // Client disappeared (e.g. concurrent logout) before dispatch.
                    SyncHttpOutcome.PRE_DISPATCH_FAILURE
                } else {
                    val statusCode = response.use { it.code }
                    classifyHttpStatus(statusCode)
                }
            } catch (_: IOException) {
                outcome = SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE
            } catch (_: Exception) {
                outcome = SyncHttpOutcome.PRE_DISPATCH_FAILURE
            } finally {
                onSettled(outcome)
            }
        }
    }

    companion object {
        private val networkExecutor: ExecutorService = Executors.newCachedThreadPool()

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
            BackgroundSyncResult.RECONCILE_DELAYED,
            BackgroundSyncResult.NO_TOKEN,
            -> Result.success()
        }
    }
}
