package org.bettermost.mobile.push

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import java.util.concurrent.Executors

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

    companion object {
        const val NAME = "BettermostPushProvider"
    }

    override fun getName(): String = NAME

    override fun initialize() {
        super.initialize()
        PushProviderManager.attachReactContext(reactContext)
    }

    override fun invalidate() {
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
        executor.execute {
            try {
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
                promise.resolve(result)
            } catch (t: Throwable) {
                promise.reject("PUSH_PROVIDER_ACQUIRE_LEASE", t.javaClass.simpleName, t)
            }
        }
    }

    @ReactMethod
    fun releaseServerSyncLeaseWithoutMutation(serverUrl: String, leaseId: String, promise: Promise) {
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
        executor.execute {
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
