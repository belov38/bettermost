package org.bettermost.mobile.push

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.mattermost.turbolog.TurboLog
import org.json.JSONObject

data class ConfirmedServerRegistration(
    val token: String,
    val userId: String = "",
)

/**
 * Coordinates Android push provider selection, per-server/account confirmed
 * device token persistence, sequenced token caching/emission, and
 * post-verification dedupe without leaking raw push tokens to logs.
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
    private val confirmedServerRegistrations = LinkedHashMap<String, ConfirmedServerRegistration>()
    private val serverClearEpochs = LinkedHashMap<String, Long>()

    // Bounded LRU of verified (serverUrl, userId, ackId) keys — populated ONLY
    // after cryptographic signature verification succeeds so unsigned/forged
    // payloads can never poison dedupe.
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
                if (serverUrl.isBlank()) {
                    continue
                }
                val entry = json.opt(serverUrl)
                when (entry) {
                    is JSONObject -> {
                        val token = entry.optString("token", "")
                        val userId = entry.optString("userId", "")
                        if (PushTokenFormat.parse(token) != null) {
                            confirmedServerRegistrations[serverUrl] = ConfirmedServerRegistration(token, userId)
                        }
                    }
                    is String -> {
                        if (PushTokenFormat.parse(entry) != null) {
                            confirmedServerRegistrations[serverUrl] = ConfirmedServerRegistration(entry, "")
                        }
                    }
                }
            }
        } catch (_: Throwable) {
            // SharedPreferences may be unavailable or stubbed in JVM unit tests.
        }
    }

    private fun persistConfirmedTokensLocked(context: Context, synchronous: Boolean = false): Boolean {
        val appContext = context.applicationContext ?: context
        return try {
            val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) ?: return false
            val json = JSONObject()
            for ((serverUrl, reg) in confirmedServerRegistrations) {
                val obj = JSONObject()
                obj.put("token", reg.token)
                if (reg.userId.isNotBlank()) {
                    obj.put("userId", reg.userId)
                }
                json.put(serverUrl, obj)
            }
            val editor = prefs.edit().putString(KEY_CONFIRMED_SERVER_TOKENS, json.toString())
            if (synchronous) {
                editor.commit()
            } else {
                editor.apply()
                true
            }
        } catch (t: Throwable) {
            TurboLog.w(TAG, "Failed to persist confirmed server push tokens: ${t.javaClass.simpleName}")
            false
        }
    }

    /**
     * Conservatively seeds legacy confirmed server tokens from an existing
     * global device token for authoritative pre-existing servers ONLY when a
     * server has no entry yet. Uses synchronous `commit()` and returns whether
     * persistence succeeded so JS never overwrites the global device token
     * before legacy routes are durable. Already-persisted confirmations count
     * as success.
     */
    fun seedServerDeviceTokensIfAbsent(
        context: Context,
        serverUserIds: Map<String, String>,
        legacyDeviceToken: String,
    ): Boolean {
        if (serverUserIds.isEmpty()) {
            return true
        }
        if (PushTokenFormat.parse(legacyDeviceToken) == null) {
            return false
        }
        synchronized(lock) {
            ensureConfirmedTokensLoadedLocked(context)
            val addedUrls = ArrayList<String>()
            for ((serverUrl, userId) in serverUserIds) {
                if (serverUrl.isNotBlank() && !confirmedServerRegistrations.containsKey(serverUrl)) {
                    confirmedServerRegistrations[serverUrl] = ConfirmedServerRegistration(
                        token = legacyDeviceToken,
                        userId = userId.trim(),
                    )
                    addedUrls.add(serverUrl)
                }
            }
            if (addedUrls.isEmpty()) {
                return true
            }
            val committed = persistConfirmedTokensLocked(context, synchronous = true)
            if (!committed) {
                for (url in addedUrls) {
                    confirmedServerRegistrations.remove(url)
                }
            }
            return committed
        }
    }

    /**
     * Records a server session's confirmed device token and account ID ONLY
     * after `PUT /api/v4/users/sessions/device` succeeds for [serverUrl].
     * Uses synchronous `commit()` and returns whether persistence succeeded;
     * rolls back in-memory state on `commit() == false` so eligible prior
     * tokens/routes remain verifiable until durable persistence succeeds.
     * When [lifecycleEpoch] >= 0, rejects any confirmation older than the
     * latest logout/clear epoch recorded for [serverUrl].
     */
    fun confirmServerDeviceToken(
        context: Context,
        serverUrl: String,
        fullDeviceToken: String,
        userId: String = "",
        lifecycleEpoch: Long = -1L,
    ): Boolean {
        if (serverUrl.isBlank() || PushTokenFormat.parse(fullDeviceToken) == null) {
            return false
        }
        synchronized(lock) {
            val minEpoch = serverClearEpochs[serverUrl] ?: 0L
            if (lifecycleEpoch >= 0L && lifecycleEpoch < minEpoch) {
                return false
            }
            ensureConfirmedTokensLoadedLocked(context)
            val previous = confirmedServerRegistrations[serverUrl]
            val next = ConfirmedServerRegistration(
                token = fullDeviceToken,
                userId = userId.trim(),
            )
            if (previous == next) {
                return true
            }
            confirmedServerRegistrations[serverUrl] = next
            val committed = persistConfirmedTokensLocked(context, synchronous = true)
            if (!committed) {
                if (previous != null) {
                    confirmedServerRegistrations[serverUrl] = previous
                } else {
                    confirmedServerRegistrations.remove(serverUrl)
                }
            }
            return committed
        }
    }

    /**
     * Removes a single server session's confirmed device token and dedupe entries
     * on logout or server removal without affecting other servers. Advances the
     * per-server clear epoch so any stale queued confirmation from before logout
     * is rejected, and commits synchronously to disk.
     */
    fun clearConfirmedServerDeviceToken(context: Context, serverUrl: String, lifecycleEpoch: Long = -1L) {
        if (serverUrl.isBlank()) {
            return
        }
        synchronized(lock) {
            val prevEpoch = serverClearEpochs[serverUrl] ?: 0L
            serverClearEpochs[serverUrl] = if (lifecycleEpoch > prevEpoch) lifecycleEpoch else prevEpoch + 1L
            ensureConfirmedTokensLoadedLocked(context)
            if (confirmedServerRegistrations.remove(serverUrl) != null) {
                persistConfirmedTokensLocked(context, synchronous = true)
            }
            val prefix = "$serverUrl\u0000"
            val it = seenTrustedNotifications.keys.iterator()
            while (it.hasNext()) {
                if (it.next().startsWith(prefix)) {
                    it.remove()
                }
            }
        }
    }

    @JvmStatic
    fun getServerClearEpoch(serverUrl: String?): Long {
        if (serverUrl.isNullOrBlank()) {
            return 0L
        }
        return synchronized(lock) {
            serverClearEpochs[serverUrl] ?: 0L
        }
    }

    fun getConfirmedServerRegistrations(context: Context): Map<String, ConfirmedServerRegistration> {
        synchronized(lock) {
            ensureConfirmedTokensLoadedLocked(context)
            return LinkedHashMap(confirmedServerRegistrations)
        }
    }

    fun getConfirmedServerTokens(context: Context): Map<String, String> {
        val regs = getConfirmedServerRegistrations(context)
        val out = LinkedHashMap<String, String>(regs.size)
        for ((url, reg) in regs) {
            out[url] = reg.token
        }
        return out
    }

    fun getConfirmedProviders(context: Context): Set<String> {
        val snapshot = getConfirmedServerRegistrations(context)
        val providers = LinkedHashSet<String>()
        for (reg in snapshot.values) {
            PushTokenFormat.parse(reg.token)?.provider?.let { providers.add(it) }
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

    private fun resolveMatchingConfirmedToken(
        context: Context,
        serverUrl: String,
        currentUserId: String?,
    ): ParsedPushToken? {
        val reg = getConfirmedServerRegistrations(context)[serverUrl] ?: return null
        // Account isolation: if the stored confirmed registration was bound to a
        // different userId on this URL, never authorize that previous account's
        // token for the new user session.
        if (reg.userId.isNotBlank() && !currentUserId.isNullOrBlank() && reg.userId != currentUserId) {
            return null
        }
        return PushTokenFormat.parse(reg.token)
    }

    /**
     * Computes the exact raw device tokens authorized to verify a signed push
     * for [serverUrl] / [currentUserId] arriving on [deliveryProvider]:
     * - If [serverUrl] has a confirmed registration matching [currentUserId],
     *   its raw token is allowed when its provider matches [deliveryProvider].
     * - If the global stored token differs from [serverUrl]'s confirmed token
     *   (pending migration/rotation or fresh session before first PUT) and
     *   matches [deliveryProvider], the global raw token is allowed.
     * - Once [serverUrl] has confirmed the global token on another provider, old
     *   channels return an empty list and are rejected.
     * - A confirmed registration belonging to a different [currentUserId] on the
     *   same URL is never authorized.
     */
    @JvmStatic
    @JvmOverloads
    fun getAllowedDeviceTokensForServer(
        context: Context,
        serverUrl: String,
        deliveryProvider: String,
        globalStoredDeviceToken: String?,
        currentUserId: String? = null,
    ): List<String> {
        val confirmedToken = resolveMatchingConfirmedToken(context, serverUrl, currentUserId)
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
    @JvmOverloads
    fun isChannelAllowedForUnsignedServer(
        context: Context,
        serverUrl: String,
        deliveryProvider: String,
        globalStoredDeviceToken: String?,
        currentUserId: String? = null,
    ): Boolean {
        val confirmedToken = resolveMatchingConfirmedToken(context, serverUrl, currentUserId)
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
     * Marks a cryptographically verified `(serverUrl, userId, ackId)` notification
     * as processed. Returns `true` on first occurrence, `false` on identical
     * duplicate within the same server/user session.
     * Must ONLY be called AFTER cryptographic signature verification succeeds.
     */
    @JvmStatic
    @JvmOverloads
    fun markTrustedNotificationSeen(
        serverUrl: String?,
        ackId: String?,
        userId: String? = null,
    ): Boolean {
        if (serverUrl.isNullOrBlank() || ackId.isNullOrBlank()) {
            return true
        }
        val key = "$serverUrl\u0000${userId.orEmpty()}\u0000$ackId"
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
                if (result.generation > 0L) {
                    putDouble("generation", result.generation.toDouble())
                }
            }
            ctx.emitDeviceEvent(TOKEN_EVENT_NAME, payload)
        }
    }

    /**
     * Records a token produced by the unified [PushChannelCoordinator] with a
     * monotonic sequence number and generation, caching [lastToken] and
     * optionally emitting [TOKEN_EVENT_NAME] to JS under [deliveryLock].
     *
     * Never assigns a newer sequence number to an older [generation] if a fresher
     * rotation already recorded a higher generation, preventing stale `register()`
     * resolutions from overwriting the cache or causing JS to discard newer events.
     */
    fun recordUnifiedToken(
        providerPrefix: String,
        token: String,
        generation: Long,
        emitEvent: Boolean,
    ): PushTokenResult {
        return synchronized(deliveryLock) {
            val existing = synchronized(lock) { lastToken }
            if (generation > 0L && existing != null && existing.generation > generation) {
                return@synchronized existing
            }
            tokenSequence += 1
            val next = PushTokenResult(
                provider = providerPrefix,
                token = token,
                sequence = tokenSequence,
                generation = generation,
            )
            synchronized(lock) {
                lastToken = next
            }
            if (emitEvent) {
                emitTokenEvent(next)
            }
            next
        }
    }

    fun getLastCachedToken(expectedProvider: String? = null): PushTokenResult? {
        return synchronized(lock) {
            val current = lastToken ?: return@synchronized null
            if (current.token.isEmpty()) {
                return@synchronized null
            }
            if (expectedProvider != null && current.provider != expectedProvider) {
                return@synchronized null
            }
            current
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
                confirmedServerRegistrations.clear()
                serverClearEpochs.clear()
                seenTrustedNotifications.clear()
            }
            tokenSequence = 0L
        }
    }

    /**
     * Simulates a process restart in tests: clears all in-memory caches while
     * leaving the underlying SharedPreferences intact so the next read reloads
     * persisted server registrations from disk.
     */
    internal fun simulateProcessRestartForTesting() {
        synchronized(deliveryLock) {
            synchronized(lock) {
                lastToken = null
                confirmedTokensLoaded = false
                confirmedServerRegistrations.clear()
                serverClearEpochs.clear()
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
