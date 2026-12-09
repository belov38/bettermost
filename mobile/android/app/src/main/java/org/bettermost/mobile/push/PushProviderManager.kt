package org.bettermost.mobile.push

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.mattermost.turbolog.TurboLog

/**
 * Coordinates Android push provider selection, token caching, and React Native
 * token update events without leaking raw push tokens to logs.
 */
object PushProviderManager {
    private const val TAG = "PushProviderManager"
    const val TOKEN_EVENT_NAME = "BettermostPushTokenRegistered"

    private val selector: PushProviderSelector by lazy {
        PushProviderSelector(listOf(FcmPushProvider()) + OptionalPushProviders.create())
    }

    private val lock = Any()
    private var reactContext: ReactApplicationContext? = null
    private var lastToken: PushTokenResult? = null

    fun attachReactContext(context: ReactApplicationContext) {
        synchronized(lock) {
            reactContext = context
        }
    }

    fun detachReactContext(context: ReactApplicationContext) {
        synchronized(lock) {
            if (reactContext === context) {
                reactContext = null
            }
        }
    }

    fun getActiveProviderPrefix(context: Context): String? {
        return selector.selectProvider(context.applicationContext)?.providerPrefix
    }

    fun isActiveProvider(context: Context, providerPrefix: String): Boolean {
        return selector.isActiveProvider(context.applicationContext, providerPrefix)
    }

    fun getLastRegisteredToken(context: Context): PushTokenResult? {
        val activePrefix = getActiveProviderPrefix(context) ?: return null
        return synchronized(lock) {
            lastToken?.takeIf { it.provider == activePrefix && it.token.isNotEmpty() }
        }
    }

    fun onProviderToken(context: Context, providerPrefix: String, token: String?) {
        if (token.isNullOrBlank()) {
            return
        }
        if (!isActiveProvider(context, providerPrefix)) {
            TurboLog.i(TAG, "Ignoring push token from inactive provider=$providerPrefix")
            return
        }

        val result = PushTokenResult(providerPrefix, token)
        val ctx: ReactApplicationContext?
        synchronized(lock) {
            lastToken = result
            ctx = reactContext
        }

        if (ctx?.hasActiveReactInstance() == true) {
            val payload = Arguments.createMap().apply {
                putString("provider", result.provider)
                putString("deviceToken", result.token)
            }
            ctx.emitDeviceEvent(TOKEN_EVENT_NAME, payload)
        }
    }

    fun registerActiveProvider(
        context: Context,
        onToken: (PushTokenResult) -> Unit,
        onError: (Throwable) -> Unit,
    ) {
        val appContext = context.applicationContext
        val provider = selector.selectProvider(appContext)
        if (provider == null) {
            onError(IllegalStateException("No push provider available on this device"))
            return
        }

        provider.register(
            context = appContext,
            onToken = { result ->
                if (result.token.isNotBlank()) {
                    onProviderToken(appContext, result.provider, result.token)
                }
                onToken(result)
            },
            onError = onError,
        )
    }
}
