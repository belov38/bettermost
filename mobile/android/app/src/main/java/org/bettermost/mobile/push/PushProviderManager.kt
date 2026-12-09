package org.bettermost.mobile.push

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.mattermost.turbolog.TurboLog

/**
 * Coordinates Android push provider selection, confirmed delivery provider
 * persistence, token caching, and React Native token update events without
 * leaking raw push tokens to logs.
 */
object PushProviderManager {
    private const val TAG = "PushProviderManager"
    private const val PREFS_NAME = "bettermost_push_provider"
    private const val KEY_CONFIRMED_PROVIDER = "confirmed_provider"
    const val TOKEN_EVENT_NAME = "BettermostPushTokenRegistered"

    private val selector: PushProviderSelector by lazy {
        PushProviderSelector(listOf(FcmPushProvider()) + OptionalPushProviders.create())
    }

    private val lock = Any()
    private val deliveryLock = Any()
    private var reactContext: ReactApplicationContext? = null
    private var lastToken: PushTokenResult? = null
    private var tokenSequence: Long = 0L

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
        return selector.selectProvider(context.applicationContext ?: context)?.providerPrefix
    }

    fun isActiveProvider(context: Context, providerPrefix: String): Boolean {
        return selector.isActiveProvider(context.applicationContext ?: context, providerPrefix)
    }

    fun getConfirmedProvider(context: Context): String? {
        val appContext = context.applicationContext ?: context
        return try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getString(KEY_CONFIRMED_PROVIDER, null)
                ?.takeIf { it.isNotBlank() }
        } catch (_: Throwable) {
            null
        }
    }

    fun markProviderConfirmed(context: Context, providerPrefix: String) {
        if (providerPrefix.isBlank()) {
            return
        }
        val appContext = context.applicationContext ?: context
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_CONFIRMED_PROVIDER, providerPrefix)
                .apply()
        } catch (t: Throwable) {
            TurboLog.w(TAG, "Failed to persist confirmed push provider: ${t.javaClass.simpleName}")
        }
    }

    fun shouldAcceptIncomingMessage(context: Context, providerPrefix: String): Boolean {
        val appContext = context.applicationContext ?: context
        return selector.shouldAcceptIncomingMessage(
            context = appContext,
            providerPrefix = providerPrefix,
            confirmedProvider = getConfirmedProvider(appContext),
        )
    }

    fun getLastRegisteredToken(context: Context): PushTokenResult? {
        val activePrefix = getActiveProviderPrefix(context) ?: return null
        return synchronized(lock) {
            lastToken?.takeIf { it.provider == activePrefix && it.token.isNotEmpty() }
        }
    }

    private fun emitTokenEvent(result: PushTokenResult) {
        val ctx = synchronized(lock) { reactContext }
        if (ctx?.hasActiveReactInstance() == true) {
            val payload = Arguments.createMap().apply {
                putString("provider", result.provider)
                putString("deviceToken", result.token)
            }
            ctx.emitDeviceEvent(TOKEN_EVENT_NAME, payload)
        }
    }

    /**
     * Records an asynchronous token update and invokes [emitter] under the same
     * delivery lock so `lastToken` cache updates and emitted events always observe
     * identical ordering across concurrent threads.
     */
    internal fun recordAndEmitProviderToken(
        context: Context,
        providerPrefix: String,
        token: String,
        emitter: (PushTokenResult) -> Unit,
    ): PushTokenResult {
        val result = PushTokenResult(providerPrefix, token)
        synchronized(deliveryLock) {
            synchronized(lock) {
                lastToken = result
            }
            tokenSequence += 1
            markProviderConfirmed(context, providerPrefix)
            emitter(result)
        }
        return result
    }

    /**
     * Resolves a token returned by `provider.register(...)` without letting an
     * older registration overwrite a newer token delivered concurrently via
     * `onProviderToken` (e.g. `HmsMessageService.onNewToken`).
     */
    internal fun resolveRegistrationToken(
        context: Context,
        registerStartSequence: Long,
        result: PushTokenResult,
    ): PushTokenResult {
        return synchronized(deliveryLock) {
            val current = synchronized(lock) { lastToken }
            if (
                tokenSequence > registerStartSequence &&
                current != null &&
                current.provider == result.provider &&
                current.token.isNotBlank()
            ) {
                return@synchronized current
            }
            if (result.token.isNotBlank()) {
                synchronized(lock) {
                    lastToken = result
                }
                tokenSequence += 1
                markProviderConfirmed(context, result.provider)
                return@synchronized result
            }
            current?.takeIf { it.provider == result.provider && it.token.isNotBlank() } ?: result
        }
    }

    internal fun resetForTesting() {
        synchronized(deliveryLock) {
            synchronized(lock) {
                lastToken = null
                reactContext = null
            }
            tokenSequence = 0L
        }
    }

    internal fun peekLastTokenForTesting(): PushTokenResult? = synchronized(lock) { lastToken }

    /**
     * Called by asynchronous native messaging services (e.g. `HmsMessageService.onNewToken`).
     */
    fun onProviderToken(context: Context, providerPrefix: String, token: String?) {
        if (token.isNullOrBlank()) {
            return
        }
        val appContext = context.applicationContext ?: context
        if (!isActiveProvider(appContext, providerPrefix)) {
            TurboLog.i(TAG, "Ignoring push token from inactive provider=$providerPrefix")
            return
        }

        recordAndEmitProviderToken(appContext, providerPrefix, token, ::emitTokenEvent)
    }

    /**
     * Called by explicit JS `register()` invocations. Resolves the caller callback
     * directly without emitting a duplicate `TOKEN_EVENT_NAME` event so JS does not
     * race on parallel event + promise resolution for the same registration.
     */
    fun registerActiveProvider(
        context: Context,
        onToken: (PushTokenResult) -> Unit,
        onError: (Throwable) -> Unit,
    ) {
        val appContext = context.applicationContext ?: context
        val provider = selector.selectProvider(appContext)
        if (provider == null) {
            onError(IllegalStateException("No push provider available on this device"))
            return
        }

        val registerStartSequence = synchronized(deliveryLock) { tokenSequence }
        provider.register(
            context = appContext,
            onToken = { result ->
                val resolved = resolveRegistrationToken(appContext, registerStartSequence, result)
                onToken(resolved)
            },
            onError = onError,
        )
    }
}
