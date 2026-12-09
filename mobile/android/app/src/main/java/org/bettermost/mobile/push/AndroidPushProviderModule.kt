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
    private val executor = Executors.newSingleThreadExecutor()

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
    fun confirmServerTokenSynced(prefixedToken: String, serverUrl: String, promise: Promise) {
        executor.execute {
            try {
                val confirmed = AndroidPushChannelManager.confirmServerTokenSynced(
                    reactApplicationContext,
                    prefixedToken,
                    serverUrl,
                )
                promise.resolve(confirmed)
            } catch (e: Exception) {
                promise.reject("E_PUSH_CONFIRM_SERVER_SYNC", e.javaClass.simpleName, e)
            }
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
        try {
            AndroidPushChannelManager.enqueueBackgroundTokenSync(reactApplicationContext)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("E_PUSH_SCHEDULE_SYNC", e.javaClass.simpleName, e)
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
