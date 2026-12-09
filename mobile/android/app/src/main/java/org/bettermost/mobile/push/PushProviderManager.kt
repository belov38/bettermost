package org.bettermost.mobile.push

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.mattermost.turbolog.TurboLog
import org.json.JSONObject

/**
 * Coordinates Android push provider selection, per-server confirmed device token
 * persistence, sequenced token caching/emission, and post-verification dedupe
 * without leaking raw push tokens to logs.
 */
object PushProviderManager {
    private const val TAG = "PushProviderManager"
    private const val PREFS_NAME = "bettermost_push_provider"
    private const val KEY_CONFIRMED_SERVER_TOKENS = "confirmed_server_tokens"
    private const val MAX_SEEN_NOTIFICATIONS = 256
    const val TOKEN_EVENT_NAME = "BettermostPushTokenRegistered"

    private val selector: PushProviderSelector by lazy {
        PushProviderSelector(listOf(FcmPushProvider()) + OptionalPushProviders.create())
    }

    private val lock = Any()
    private val deliveryLock = Any()
    private var reactContext: ReactApplicationContext? = null
    private var lastToken: PushTokenResult? = null
    private var tokenSequence: Long = 0L

    private var confirmedTokensLoaded = false
    private val confirmedServerTokens = LinkedHashMap<String, String>()

    // Bounded LRU of verified (serverUrl, ackId) pairs — populated ONLY after
    // signature verification succeeds so forged payloads cannot poison dedupe.
    private val seenTrustedNotifications = object : LinkedHashMap<String, Boolean>(MAX_SEEN_NOTIFICATIONS, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean {
            return size > MAX_SEEN_NOTIFICATIONS
        }
    }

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

    private fun ensureConfirmedTokensLoadedLocked(context: Context) {
        if (confirmedTokensLoaded) {
            return
        }
        confirmedTokensLoaded = true
        val appContext = context.applicationContext ?: context
        try {
            val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) ?: return
            val raw = prefs.getString(KEY_CONFIRMED_SERVER_TOKENS, null) ?: return
            if (raw.isBlank()) {
                return
            }
            val json = JSONObject(raw)
            val keys = json.keys()
            while (keys.hasNext()) {
                val serverUrl = keys.next()
                val token = json.optString(serverUrl, "")
                if (serverUrl.isNotBlank() && PushTokenFormat.parse(token) != null) {
                    confirmedServerTokens[serverUrl] = token
                }
            }
        } catch (_: Throwable) {
            // SharedPreferences may be unavailable or stubbed in JVM unit tests.
        }
    }

    private fun persistConfirmedTokensLocked(context: Context) {
        val appContext = context.applicationContext ?: context
        try {
            val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) ?: return
            val json = JSONObject()
            for ((serverUrl, token) in confirmedServerTokens) {
                json.put(serverUrl, token)
            }
            prefs.edit()
                .putString(KEY_CONFIRMED_SERVER_TOKENS, json.toString())
                .apply()
        } catch (t: Throwable) {
            TurboLog.w(TAG, "Failed to persist confirmed server push tokens: ${t.javaClass.simpleName}")
        }
    }

    /**
     * Records a server session's confirmed device token ONLY after
     * `PUT /api/v4/users/sessions/device` succeeds for [serverUrl].
     */
    fun confirmServerDeviceToken(context: Context, serverUrl: String, fullDeviceToken: String) {
        if (serverUrl.isBlank() || PushTokenFormat.parse(fullDeviceToken) == null) {
            return
        }
        synchronized(lock) {
            ensureConfirmedTokensLoadedLocked(context)
            confirmedServerTokens[serverUrl] = fullDeviceToken
            persistConfirmedTokensLocked(context)
        }
    }

    /**
     * Removes a server session's confirmed device token when the server is logged
     * out or removed from this installation.
     */
    fun clearConfirmedServerDeviceToken(context: Context, serverUrl: String) {
        if (serverUrl.isBlank()) {
            return
        }
        synchronized(lock) {
            ensureConfirmedTokensLoadedLocked(context)
            if (confirmedServerTokens.remove(serverUrl) != null) {
                persistConfirmedTokensLocked(context)
            }
        }
    }

    fun getConfirmedServerTokens(context: Context): Map<String, String> {
        synchronized(lock) {
            ensureConfirmedTokensLoadedLocked(context)
            return LinkedHashMap(confirmedServerTokens)
        }
    }

    fun getConfirmedProviders(context: Context): Set<String> {
        val snapshot = getConfirmedServerTokens(context)
        val providers = LinkedHashSet<String>()
        for (token in snapshot.values) {
            PushTokenFormat.parse(token)?.provider?.let { providers.add(it) }
        }
        return providers
    }

    fun shouldAcceptIncomingMessage(context: Context, providerPrefix: String): Boolean {
        val appContext = context.applicationContext ?: context
        return selector.shouldAcceptIncomingMessage(
            context = appContext,
            providerPrefix = providerPrefix,
            confirmedProviders = getConfirmedProviders(appContext),
        )
    }

    /**
     * Computes the exact raw device tokens authorized to verify a signed push
     * for [serverUrl] arriving on [deliveryProvider]:
     * - If [serverUrl] has a confirmed registration, its raw token is allowed when
     *   its provider matches [deliveryProvider].
     * - If the global stored token differs from [serverUrl]'s confirmed token
     *   (pending migration or rotation) and matches [deliveryProvider], the new
     *   global raw token is also allowed so pushes sent right as the server
     *   processes the PUT are not rejected.
     * - Once [serverUrl] has confirmed the global token on another provider, old
     *   channels return an empty list and are rejected.
     */
    @JvmStatic
    fun getAllowedDeviceTokensForServer(
        context: Context,
        serverUrl: String,
        deliveryProvider: String,
        globalStoredDeviceToken: String?,
    ): List<String> {
        val confirmedToken = PushTokenFormat.parse(getConfirmedServerTokens(context)[serverUrl])
        val globalToken = PushTokenFormat.parse(globalStoredDeviceToken)
        val allowed = LinkedHashSet<String>()

        if (confirmedToken != null) {
            if (confirmedToken.provider == deliveryProvider) {
                allowed.add(confirmedToken.rawToken)
            }
            if (globalToken != null && globalToken != confirmedToken && globalToken.provider == deliveryProvider) {
                allowed.add(globalToken.rawToken)
            }
        } else if (globalToken != null && globalToken.provider == deliveryProvider) {
            allowed.add(globalToken.rawToken)
        }

        return ArrayList(allowed)
    }

    /**
     * Checks whether an unsigned legacy push (old server < 9.8.0) for [serverUrl]
     * is permitted on [deliveryProvider].
     */
    @JvmStatic
    fun isChannelAllowedForUnsignedServer(
        context: Context,
        serverUrl: String,
        deliveryProvider: String,
        globalStoredDeviceToken: String?,
    ): Boolean {
        val confirmedToken = PushTokenFormat.parse(getConfirmedServerTokens(context)[serverUrl])
        val globalToken = PushTokenFormat.parse(globalStoredDeviceToken)
        if (confirmedToken != null) {
            if (confirmedToken.provider == deliveryProvider) {
                return true
            }
            return globalToken != null && globalToken != confirmedToken && globalToken.provider == deliveryProvider
        }
        if (globalToken != null) {
            return globalToken.provider == deliveryProvider
        }
        return true
    }

    /**
     * Marks a verified `(serverUrl, ackId)` notification as processed.
     * Returns `true` if this is the first time this trusted event is seen, or
     * `false` if it is an identical duplicate within the same server session.
     * Must ONLY be called AFTER signature verification succeeds.
     */
    @JvmStatic
    fun markTrustedNotificationSeen(serverUrl: String?, ackId: String?): Boolean {
        if (serverUrl.isNullOrBlank() || ackId.isNullOrBlank()) {
            return true
        }
        val key = "$serverUrl\u0000$ackId"
        synchronized(lock) {
            if (seenTrustedNotifications.containsKey(key)) {
                return false
            }
            seenTrustedNotifications[key] = true
            return true
        }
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
                putDouble("sequence", result.sequence.toDouble())
            }
            ctx.emitDeviceEvent(TOKEN_EVENT_NAME, payload)
        }
    }

    /**
     * Records an asynchronous token update with a monotonic sequence number and
     * invokes [emitter] under [deliveryLock] so cache state and emitted events
     * strictly agree in order. Does NOT mark any server session confirmed.
     */
    internal fun recordAndEmitProviderToken(
        @Suppress("UNUSED_PARAMETER") context: Context,
        providerPrefix: String,
        token: String,
        emitter: (PushTokenResult) -> Unit,
    ): PushTokenResult {
        val result = synchronized(deliveryLock) {
            tokenSequence += 1
            val next = PushTokenResult(providerPrefix, token, tokenSequence)
            synchronized(lock) {
                lastToken = next
            }
            emitter(next)
            next
        }
        return result
    }

    /**
     * Resolves a token returned by `provider.register(...)` with a monotonic
     * sequence number so JS can reject an older promise resolution even if a
     * newer `onNewToken` event was emitted between lock release and JS callback.
     */
    internal fun resolveRegistrationToken(
        @Suppress("UNUSED_PARAMETER") context: Context,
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
                tokenSequence += 1
                val next = PushTokenResult(result.provider, result.token, tokenSequence)
                synchronized(lock) {
                    lastToken = next
                }
                return@synchronized next
            }
            current?.takeIf { it.provider == result.provider && it.token.isNotBlank() } ?: result
        }
    }

    internal fun resetForTesting() {
        synchronized(deliveryLock) {
            synchronized(lock) {
                lastToken = null
                reactContext = null
                confirmedTokensLoaded = false
                confirmedServerTokens.clear()
                seenTrustedNotifications.clear()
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
     * directly without emitting a duplicate `TOKEN_EVENT_NAME` event; includes
     * monotonic `sequence` so JS can ignore stale resolutions if a newer event
     * arrives before the promise callback runs.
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
