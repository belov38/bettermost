package org.bettermost.mobile.push

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

internal data class BridgeLeaseRecord(
    val serverUrl: String,
    val leaseId: String,
    val generation: Long,
    val sessionEpoch: Long,
)

/**
 * Ties foreground RN bridge lease acquisition and delivered lease ownership to
 * [PushProviderModule] lifecycle:
 * - Queued acquisitions are interrupted and rejected on bridge invalidation.
 * - Leases acquired right after detach (never delivered to JS) are released
 *   without mutation because no JS PUT could have been dispatched.
 * - Leases already delivered to a detached JS instance are settled as
 *   ambiguous transport failures (preserving bounded reconciliation for a
 *   possibly dispatched PUT while releasing the per-server semaphore permit).
 */
internal class BridgeLeaseLifecycleTracker {
    private val lock = Any()
    @Volatile
    private var invalidated = false
    private val pendingAcquireThreads = ConcurrentHashMap.newKeySet<Thread>()
    private val ownedLeases = ConcurrentHashMap<String, BridgeLeaseRecord>()

    fun reset() {
        synchronized(lock) {
            invalidated = false
        }
    }

    fun isInvalidated(): Boolean = invalidated

    fun registerAcquireThread(thread: Thread): Boolean {
        synchronized(lock) {
            if (invalidated) {
                return false
            }
            pendingAcquireThreads.add(thread)
            return true
        }
    }

    fun unregisterAcquireThread(thread: Thread) {
        pendingAcquireThreads.remove(thread)
    }

    fun tryAcceptDeliveredLease(
        lease: ServerWriteLease,
        isBridgeActive: () -> Boolean,
    ): Boolean {
        synchronized(lock) {
            if (invalidated || !isBridgeActive()) {
                return false
            }
            ownedLeases[lease.leaseId] = BridgeLeaseRecord(
                serverUrl = lease.serverUrl,
                leaseId = lease.leaseId,
                generation = lease.generation,
                sessionEpoch = lease.sessionEpoch,
            )
            return true
        }
    }

    fun releaseOwnership(leaseId: String) {
        ownedLeases.remove(leaseId)
    }

    fun invalidate(settleOrphanedAsAmbiguous: (BridgeLeaseRecord) -> Unit) {
        val orphaned: List<BridgeLeaseRecord>
        synchronized(lock) {
            invalidated = true
            pendingAcquireThreads.forEach { it.interrupt() }
            orphaned = ArrayList(ownedLeases.values)
            ownedLeases.clear()
        }
        for (record in orphaned) {
            settleOrphanedAsAmbiguous(record)
        }
    }
}

/**
 * Unified React Native bridge for Android push providers (FCM `android_rn`,
 * Huawei Push Kit `huawei_rn`, RuStore Push `rustore_rn`), exposing provider
 * registration, per-server confirmed token/epoch tracking, and serialized
 * per-server write leases + background WorkManager coordination.
 */
class PushProviderModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

    // Cached pool so a blocked per-server lease acquisition on one server
    // never starves another server's lease or completeServerSyncLease().
    private val executor = Executors.newCachedThreadPool()
    private val leaseLifecycle = BridgeLeaseLifecycleTracker()

    companion object {
        const val NAME = "BettermostPushProvider"
    }

    override fun getName(): String = NAME

    override fun initialize() {
        super.initialize()
        leaseLifecycle.reset()
        PushProviderManager.attachReactContext(reactContext)
    }

    override fun invalidate() {
        leaseLifecycle.invalidate { record ->
            try {
                AndroidPushChannelManager.completeServerSyncLease(
                    context = reactContext,
                    serverUrl = record.serverUrl,
                    leaseId = record.leaseId,
                    sentGeneration = record.generation,
                    sentSessionEpoch = record.sessionEpoch,
                    succeeded = false,
                    ambiguousFailure = true,
                )
            } catch (_: Throwable) {
                // Best-effort cleanup on bridge teardown.
            }
        }
        executor.shutdownNow()
        PushProviderManager.detachReactContext(reactContext)
        super.invalidate()
    }

    @ReactMethod
    fun getActiveProvider(promise: Promise) {
        try {
            promise.resolve(AndroidPushChannelManager.getActiveProvider(reactContext))
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CHECK_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun register(promise: Promise) {
        executor.execute {
            try {
                val result = AndroidPushChannelManager.register(reactContext)
                if (result == null) {
                    promise.resolve(null)
                    return@execute
                }
                val map = Arguments.createMap().apply {
                    putString("provider", result.provider)
                    putString("deviceToken", result.token)
                    putDouble("sequence", result.sequence.toDouble())
                    putDouble("generation", result.generation.toDouble())
                }
                promise.resolve(map)
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_REGISTER_FAILED", t.javaClass.simpleName, t)
            }
        }
    }

    @ReactMethod
    fun getLastRegisteredToken(promise: Promise) {
        try {
            val token = AndroidPushChannelManager.getLastRegisteredToken(reactContext)
            if (token == null) {
                promise.resolve(null)
                return
            }
            val map = Arguments.createMap().apply {
                putString("provider", token.provider)
                putString("deviceToken", token.token)
                putDouble("sequence", token.sequence.toDouble())
                putDouble("generation", token.generation.toDouble())
            }
            promise.resolve(map)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_TOKEN_READ_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun getLatestTokenSnapshot(promise: Promise) {
        try {
            val snapshot = AndroidPushChannelManager.getLatestTokenSnapshot(reactContext)
            if (snapshot == null) {
                promise.resolve(null)
                return
            }
            val result = Arguments.createMap().apply {
                putString("prefixedToken", snapshot.prefixedToken)
                putDouble("generation", snapshot.generation.toDouble())
            }
            promise.resolve(result)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_SNAPSHOT_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun seedServerDeviceTokensIfAbsent(serverUserIds: ReadableMap, deviceToken: String, promise: Promise) {
        try {
            val map = LinkedHashMap<String, String>()
            val iterator = serverUserIds.keySetIterator()
            while (iterator.hasNextKey()) {
                val url = iterator.nextKey()
                if (url.isNotBlank()) {
                    val userId = if (serverUserIds.isNull(url)) "" else serverUserIds.getString(url).orEmpty()
                    map[url] = userId
                }
            }
            val persisted = PushProviderManager.seedServerDeviceTokensIfAbsent(reactContext, map, deviceToken)
            promise.resolve(persisted)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_SEED_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun getConfirmedServerDeviceTokens(promise: Promise) {
        try {
            val regs = PushProviderManager.getConfirmedServerRegistrations(reactContext)
            val map = Arguments.createMap()
            for ((serverUrl, reg) in regs) {
                val entry = Arguments.createMap().apply {
                    putString("token", reg.token)
                    putString("userId", reg.userId)
                }
                map.putMap(serverUrl, entry)
            }
            promise.resolve(map)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CONFIRMED_READ_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun confirmServerDeviceToken(
        serverUrl: String,
        deviceToken: String,
        userId: String?,
        lifecycleEpoch: Double,
        promise: Promise,
    ) {
        try {
            val persisted = if (serverUrl.isNotBlank() && deviceToken.isNotBlank()) {
                PushProviderManager.confirmServerDeviceToken(
                    context = reactContext,
                    serverUrl = serverUrl,
                    fullDeviceToken = deviceToken,
                    userId = userId.orEmpty(),
                    lifecycleEpoch = lifecycleEpoch.toLong(),
                )
            } else {
                false
            }
            promise.resolve(persisted)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CONFIRM_FAILED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun clearConfirmedServerDeviceToken(serverUrl: String, lifecycleEpoch: Double) {
        if (serverUrl.isNotBlank()) {
            PushProviderManager.clearConfirmedServerDeviceToken(
                context = reactContext,
                serverUrl = serverUrl,
                lifecycleEpoch = lifecycleEpoch.toLong(),
            )
            AndroidPushChannelManager.rotateServerSessionEpoch(reactContext, serverUrl)
        }
    }

    @ReactMethod
    fun acquireServerSyncLease(serverUrl: String, promise: Promise) {
        if (leaseLifecycle.isInvalidated() || !reactContext.hasActiveReactInstance()) {
            promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", "React context is no longer active")
            return
        }
        try {
            executor.execute {
                val currentThread = Thread.currentThread()
                if (!leaseLifecycle.registerAcquireThread(currentThread)) {
                    promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", "React context is no longer active")
                    return@execute
                }
                try {
                    if (leaseLifecycle.isInvalidated() || !reactContext.hasActiveReactInstance()) {
                        promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", "React context is no longer active")
                        return@execute
                    }
                    val lease = AndroidPushChannelManager.acquireServerSyncLease(reactContext, serverUrl)
                    if (lease == null) {
                        promise.resolve(null)
                        return@execute
                    }
                    val result = Arguments.createMap().apply {
                        putString("serverUrl", lease.serverUrl)
                        putString("leaseId", lease.leaseId)
                        putString("prefixedToken", lease.prefixedToken)
                        putDouble("generation", lease.generation.toDouble())
                        putDouble("sessionEpoch", lease.sessionEpoch.toDouble())
                    }
                    val shouldDeliver = leaseLifecycle.tryAcceptDeliveredLease(lease) {
                        reactContext.hasActiveReactInstance()
                    }
                    if (!shouldDeliver) {
                        // Lease was acquired after RN detached before delivery to JS;
                        // no JS PUT could have been dispatched, so reclaim cleanly.
                        AndroidPushChannelManager.releaseServerSyncLeaseWithoutMutation(
                            context = reactContext,
                            serverUrl = lease.serverUrl,
                            leaseId = lease.leaseId,
                        )
                        promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", "React context detached before lease delivery")
                        return@execute
                    }
                    promise.resolve(result)
                } catch (t: LeaseAcquireTimeoutException) {
                    promise.reject("PUSH_PROVIDER_ACQUIRE_LEASE_TIMEOUT", t.message, t)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", "Lease acquisition interrupted during bridge teardown")
                } catch (t: Throwable) {
                    promise.reject("PUSH_PROVIDER_ACQUIRE_LEASE", t.javaClass.simpleName, t)
                } finally {
                    leaseLifecycle.unregisterAcquireThread(currentThread)
                }
            }
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_BRIDGE_INVALIDATED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun releaseServerSyncLeaseWithoutMutation(serverUrl: String, leaseId: String, promise: Promise) {
        leaseLifecycle.releaseOwnership(leaseId)
        try {
            executor.execute {
                try {
                    val released = AndroidPushChannelManager.releaseServerSyncLeaseWithoutMutation(
                        context = reactContext,
                        serverUrl = serverUrl,
                        leaseId = leaseId,
                    )
                    promise.resolve(released)
                } catch (t: Throwable) {
                    promise.reject("PUSH_PROVIDER_RELEASE_LEASE", t.javaClass.simpleName, t)
                }
            }
        } catch (t: Throwable) {
            // Executor already shut down during invalidate(); settle directly so lease is not leaked.
            val released = AndroidPushChannelManager.releaseServerSyncLeaseWithoutMutation(reactContext, serverUrl, leaseId)
            promise.resolve(released)
        }
    }

    @ReactMethod
    fun completeServerSyncLease(
        serverUrl: String,
        leaseId: String,
        sentGeneration: Double,
        sentSessionEpoch: Double,
        succeeded: Boolean,
        ambiguousFailure: Boolean,
        promise: Promise,
    ) {
        leaseLifecycle.releaseOwnership(leaseId)
        val settle: () -> Unit = {
            try {
                val completion = AndroidPushChannelManager.completeServerSyncLease(
                    context = reactContext,
                    serverUrl = serverUrl,
                    leaseId = leaseId,
                    sentGeneration = sentGeneration.toLong(),
                    sentSessionEpoch = sentSessionEpoch.toLong(),
                    succeeded = succeeded,
                    ambiguousFailure = ambiguousFailure,
                )
                val result = Arguments.createMap().apply {
                    putBoolean("superseded", completion.superseded)
                    if (completion.latestPrefixedToken != null) {
                        putString("latestPrefixedToken", completion.latestPrefixedToken)
                    } else {
                        putNull("latestPrefixedToken")
                    }
                    putDouble("latestGeneration", completion.latestGeneration.toDouble())
                    putBoolean("confirmedUpToLatest", completion.confirmedUpToLatest)
                    putBoolean("needsDelayedReconciliation", completion.needsDelayedReconciliation)
                    putDouble("reconcileDelayMs", completion.reconcileDelayMs.toDouble())
                    putBoolean("foregroundReconciliationOnly", completion.foregroundReconciliationOnly)
                    putBoolean("sessionSuperseded", completion.sessionSuperseded)
                    putBoolean("persistenceFailed", completion.persistenceFailed)
                }
                promise.resolve(result)
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_COMPLETE_LEASE", t.javaClass.simpleName, t)
            }
        }
        try {
            executor.execute(settle)
        } catch (_: Throwable) {
            settle()
        }
    }

    @ReactMethod
    fun rotateServerSessionEpoch(serverUrl: String, promise: Promise) {
        try {
            val epoch = AndroidPushChannelManager.rotateServerSessionEpoch(reactContext, serverUrl)
            promise.resolve(epoch.toDouble())
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_SESSION_EPOCH", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun confirmTokenSynced(prefixedToken: String, promise: Promise) {
        executor.execute {
            try {
                val cleaned = AndroidPushChannelManager.confirmTokenSynced(reactContext, prefixedToken)
                promise.resolve(cleaned)
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_CONFIRM_SYNC", t.javaClass.simpleName, t)
            }
        }
    }

    @ReactMethod
    fun setServerRequiresClientSync(serverUrl: String, required: Boolean, promise: Promise) {
        try {
            val persisted = AndroidPushChannelManager.setServerRequiresClientSync(reactContext, serverUrl, required)
            promise.resolve(persisted)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CLIENT_SYNC_FLAG", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun clearDeferredSyncForServer(serverUrl: String?, promise: Promise) {
        try {
            AndroidPushChannelManager.clearDeferredSyncForServer(reactContext, serverUrl)
            promise.resolve(true)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CLEAR_DEFERRED", t.javaClass.simpleName, t)
        }
    }

    @ReactMethod
    fun hasPendingTokenSync(promise: Promise) {
        executor.execute {
            try {
                promise.resolve(AndroidPushChannelManager.hasPendingTokenSync(reactContext))
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_HAS_PENDING_SYNC", t.javaClass.simpleName, t)
            }
        }
    }

    @ReactMethod
    fun scheduleBackgroundTokenSync(promise: Promise) {
        executor.execute {
            try {
                promise.resolve(AndroidPushChannelManager.scheduleBackgroundTokenSyncIfEligible(reactContext))
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_SCHEDULE_BG_SYNC", t.javaClass.simpleName, t)
            }
        }
    }

    @ReactMethod
    fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {
        // Required for React Native NativeEventEmitter compatibility.
    }

    @ReactMethod
    fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) {
        // Required for React Native NativeEventEmitter compatibility.
    }
}
