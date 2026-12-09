package org.bettermost.mobile.push

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.concurrent.atomic.AtomicBoolean

class PushProviderModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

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
            promise.resolve(PushProviderManager.getActiveProviderPrefix(reactContext))
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_CHECK_FAILED", t.message, t)
        }
    }

    @ReactMethod
    fun register(promise: Promise) {
        val settled = AtomicBoolean(false)
        PushProviderManager.registerActiveProvider(
            context = reactContext,
            onToken = { result ->
                if (settled.compareAndSet(false, true)) {
                    val map = Arguments.createMap().apply {
                        putString("provider", result.provider)
                        putString("deviceToken", result.token)
                        putDouble("sequence", result.sequence.toDouble())
                    }
                    promise.resolve(map)
                }
            },
            onError = { error ->
                if (settled.compareAndSet(false, true)) {
                    promise.reject("PUSH_PROVIDER_REGISTER_FAILED", error.message, error)
                }
            },
        )
    }

    @ReactMethod
    fun getLastRegisteredToken(promise: Promise) {
        try {
            val token = PushProviderManager.getLastRegisteredToken(reactContext)
            if (token == null) {
                promise.resolve(null)
                return
            }
            val map = Arguments.createMap().apply {
                putString("provider", token.provider)
                putString("deviceToken", token.token)
                putDouble("sequence", token.sequence.toDouble())
            }
            promise.resolve(map)
        } catch (t: Throwable) {
            promise.reject("PUSH_PROVIDER_TOKEN_READ_FAILED", t.message, t)
        }
    }

    @ReactMethod
    fun confirmServerDeviceToken(serverUrl: String, deviceToken: String) {
        if (serverUrl.isNotBlank() && deviceToken.isNotBlank()) {
            PushProviderManager.confirmServerDeviceToken(reactContext, serverUrl, deviceToken)
        }
    }

    @ReactMethod
    fun clearConfirmedServerDeviceToken(serverUrl: String) {
        if (serverUrl.isNotBlank()) {
            PushProviderManager.clearConfirmedServerDeviceToken(reactContext, serverUrl)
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
