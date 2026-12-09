package org.bettermost.mobile.push

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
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
            promise.reject("PUSH_PROVIDER_SEED_FAILED", t.message, t)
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
            promise.reject("PUSH_PROVIDER_CONFIRMED_READ_FAILED", t.message, t)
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
            promise.reject("PUSH_PROVIDER_CONFIRM_FAILED", t.message, t)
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
