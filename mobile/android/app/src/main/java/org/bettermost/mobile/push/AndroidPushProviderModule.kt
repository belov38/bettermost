package org.bettermost.mobile.push

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.concurrent.Executors

class AndroidPushProviderModule(
    reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
    // Cached pool so a blocked per-server lease acquisition on one server
    // never starves another server's lease or completeServerSyncLease().
    private val executor = Executors.newCachedThreadPool()

    override fun getName(): String = MODULE_NAME

    @ReactMethod
    fun register(promise: Promise) {
        executor.execute {
            try {
                val registration = AndroidPushChannelManager.register(reactApplicationContext)
                if (registration == null) {
                    promise.resolve(null)
                    return@execute
                }
                val result = Arguments.createMap().apply {
                    putString("provider", registration.provider)
                    putString("deviceToken", registration.token)
                    putDouble("generation", registration.generation.toDouble())
                }
                promise.resolve(result)
            } catch (e: Exception) {
                promise.reject("E_PUSH_REGISTER", e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun getActiveProvider(promise: Promise) {
        try {
            promise.resolve(AndroidPushChannelManager.getActiveProvider(reactApplicationContext))
        } catch (e: Exception) {
            promise.reject("E_PUSH_PROVIDER", e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun getLatestTokenSnapshot(promise: Promise) {
        try {
            val snapshot = AndroidPushChannelManager.getLatestTokenSnapshot(reactApplicationContext)
            if (snapshot == null) {
                promise.resolve(null)
                return
            }
            val result = Arguments.createMap().apply {
                putString("prefixedToken", snapshot.prefixedToken)
                putDouble("generation", snapshot.generation.toDouble())
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("E_PUSH_SNAPSHOT", e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun acquireServerSyncLease(serverUrl: String, promise: Promise) {
        executor.execute {
            try {
                val lease = AndroidPushChannelManager.acquireServerSyncLease(reactApplicationContext, serverUrl)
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
            } catch (e: Exception) {
                promise.reject("E_PUSH_ACQUIRE_LEASE", e.javaClass.simpleName, e)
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
                    context = reactApplicationContext,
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
                }
                promise.resolve(result)
            } catch (e: Exception) {
                promise.reject("E_PUSH_COMPLETE_LEASE", e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun rotateServerSessionEpoch(serverUrl: String, promise: Promise) {
        try {
            val epoch = AndroidPushChannelManager.rotateServerSessionEpoch(reactApplicationContext, serverUrl)
            promise.resolve(epoch.toDouble())
        } catch (e: Exception) {
            promise.reject("E_PUSH_SESSION_EPOCH", e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun confirmTokenSynced(prefixedToken: String, promise: Promise) {
        executor.execute {
            try {
                val cleaned = AndroidPushChannelManager.confirmTokenSynced(reactApplicationContext, prefixedToken)
                promise.resolve(cleaned)
            } catch (e: Exception) {
                promise.reject("E_PUSH_CONFIRM_SYNC", e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun setServerRequiresClientSync(serverUrl: String, required: Boolean, promise: Promise) {
        try {
            AndroidPushChannelManager.setServerRequiresClientSync(reactApplicationContext, serverUrl, required)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("E_PUSH_CLIENT_SYNC_FLAG", e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun clearDeferredSyncForServer(serverUrl: String?, promise: Promise) {
        try {
            AndroidPushChannelManager.clearDeferredSyncForServer(reactApplicationContext, serverUrl)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("E_PUSH_CLEAR_DEFERRED", e.javaClass.simpleName, e)
        }
    }

    @ReactMethod
    fun hasPendingTokenSync(promise: Promise) {
        executor.execute {
            try {
                promise.resolve(AndroidPushChannelManager.hasPendingTokenSync(reactApplicationContext))
            } catch (e: Exception) {
                promise.reject("E_PUSH_HAS_PENDING_SYNC", e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun scheduleBackgroundTokenSync(promise: Promise) {
        executor.execute {
            try {
                val enqueued = AndroidPushChannelManager.enqueueBackgroundTokenSync(reactApplicationContext)
                promise.resolve(enqueued)
            } catch (e: Exception) {
                promise.reject("E_PUSH_SCHEDULE_SYNC", e.javaClass.simpleName, e)
            }
        }
    }

    @ReactMethod
    fun addListener(@Suppress("UNUSED_PARAMETER") eventName: String) {
        // Required for React Native NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) {
        // Required for React Native NativeEventEmitter
    }

    companion object {
        const val MODULE_NAME = "AndroidPushProvider"
    }
}
