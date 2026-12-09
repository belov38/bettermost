package org.bettermost.mobile.push

interface PushChannelAdapter {
    val providerId: String
    fun isConfigured(): Boolean
    fun isAvailable(): Boolean
    fun getToken(): String?
    fun deleteToken()
}

interface PushChannelStorage {
    fun getActiveProvider(): String?
    fun getActiveToken(): String?
    fun saveActiveRegistration(providerId: String, token: String)
    fun getPendingCleanupProvider(): String? = null
    fun setPendingCleanupProvider(providerId: String?) = Unit
}

interface PushChannelLogger {
    fun debug(message: String)
    fun warn(message: String)
}

data class PushRegistration(
    val provider: String,
    val token: String,
    val changed: Boolean,
)

/**
 * Bounded, TTL-based deduplicator for incoming remote push notifications so
 * dual-channel handover windows (while servers finish migrating to a new push
 * provider token) never produce duplicate user alerts or duplicate ACKs.
 */
class IncomingPushDeduplicator(
    private val maxEntries: Int = 256,
    private val ttlMs: Long = 5 * 60 * 1000L,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    private val seen = LinkedHashMap<String, Long>(maxEntries, 0.75f, true)

    /**
     * Returns true if this notification should be processed, or false if an
     * identical notification key was already accepted within [ttlMs].
     * Notifications with no dedupe key (no ack_id and no post_id) are always
     * allowed through.
     */
    @Synchronized
    fun shouldProcess(dedupeKey: String?): Boolean {
        if (dedupeKey.isNullOrBlank()) {
            return true
        }
        val now = clock()
        pruneExpired(now)

        val previous = seen[dedupeKey]
        if (previous != null && now - previous <= ttlMs) {
            return false
        }

        seen[dedupeKey] = now
        while (seen.size > maxEntries) {
            val eldest = seen.entries.iterator().next().key
            seen.remove(eldest)
        }
        return true
    }

    private fun pruneExpired(now: Long) {
        val it = seen.entries.iterator()
        while (it.hasNext()) {
            if (now - it.next().value > ttlMs) {
                it.remove()
            }
        }
    }

    companion object {
        fun buildKey(ackId: String?, postId: String?, type: String?): String? {
            val cleanAck = ackId?.trim().orEmpty()
            if (cleanAck.isNotEmpty()) {
                return "ack:$cleanAck"
            }
            val cleanPost = postId?.trim().orEmpty()
            if (cleanPost.isNotEmpty()) {
                val cleanType = type?.trim().orEmpty()
                return "post:$cleanType:$cleanPost"
            }
            return null
        }
    }
}

/**
 * Selects a single working Android push delivery channel per installation and
 * manages token registration, rotation, and zero-drop provider handover.
 *
 * During a provider switch, the previous provider is retained in
 * [PushChannelStorage.getPendingCleanupProvider] until all connected servers
 * confirm the new token (via [completePendingCleanup]); incoming messages from
 * both channels are accepted during handover and deduplicated by notification
 * ID so partially-migrated servers neither lose delivery nor trigger duplicate
 * alerts/ACKs.
 */
class PushChannelCoordinator(
    private val adapters: List<PushChannelAdapter>,
    private val storage: PushChannelStorage,
    private val logger: PushChannelLogger,
    private val deduplicator: IncomingPushDeduplicator = IncomingPushDeduplicator(),
) {
    companion object {
        const val PROVIDER_FCM = "android_rn"
        const val PROVIDER_RUSTORE = "rustore_rn"
        const val RUSTORE_INSTALLER_PACKAGE = "ru.vk.store"
    }

    private val lock = Any()

    fun getActiveProvider(): String? = synchronized(lock) {
        storage.getActiveProvider()
    }

    fun getPendingCleanupProvider(): String? = synchronized(lock) {
        storage.getPendingCleanupProvider()
    }

    /**
     * Resolves a single working delivery channel in priority order:
     * - When installed from RuStore ([preferRuStore] == true), RuStore is tried first
     *   with fallback to FCM.
     * - Otherwise FCM is tried first (preserving existing GMS behavior) with fallback
     *   to RuStore when GMS is absent or FCM token acquisition fails.
     *
     * When switching away from a previously active provider, records the old
     * provider for deferred cleanup instead of deleting its token immediately,
     * preserving delivery for servers that have not yet synced the new token.
     */
    fun register(preferRuStore: Boolean): PushRegistration? = synchronized(lock) {
        val ordered = orderAdapters(preferRuStore)
        for (adapter in ordered) {
            if (!adapter.isConfigured()) {
                logger.debug("PushChannelCoordinator: skipping unconfigured provider=${adapter.providerId}")
                continue
            }
            val available = try {
                adapter.isAvailable()
            } catch (e: Exception) {
                logger.warn("PushChannelCoordinator: availability check failed for provider=${adapter.providerId}: ${e.javaClass.simpleName}")
                false
            }
            if (!available) {
                logger.debug("PushChannelCoordinator: provider unavailable provider=${adapter.providerId}")
                continue
            }

            val token = try {
                adapter.getToken()?.trim()
            } catch (e: Exception) {
                logger.warn("PushChannelCoordinator: token fetch failed for provider=${adapter.providerId}: ${e.javaClass.simpleName}")
                null
            }
            if (token.isNullOrEmpty()) {
                logger.warn("PushChannelCoordinator: empty token returned by provider=${adapter.providerId}")
                continue
            }

            val previousProvider = storage.getActiveProvider()
            val previousToken = storage.getActiveToken()

            if (previousProvider != null && previousProvider != adapter.providerId) {
                storage.setPendingCleanupProvider(previousProvider)
                logger.debug("PushChannelCoordinator: deferred cleanup for previous provider=$previousProvider until servers sync")
            } else if (storage.getPendingCleanupProvider() == adapter.providerId) {
                // Switched back to the pending-cleanup provider before cleanup ran; cancel cleanup.
                storage.setPendingCleanupProvider(null)
            }

            storage.saveActiveRegistration(adapter.providerId, token)
            val changed = previousProvider != adapter.providerId || previousToken != token
            logger.debug("PushChannelCoordinator: selected provider=${adapter.providerId} changed=$changed")
            return PushRegistration(
                provider = adapter.providerId,
                token = token,
                changed = changed,
            )
        }

        logger.warn("PushChannelCoordinator: no working push delivery channel available")
        return null
    }

    /**
     * Completes deferred provider handover after all connected servers have
     * synced [syncedPrefixedToken]. Deletes the old provider's token (best-effort)
     * and closes the handover window so only the active channel remains open.
     */
    fun completePendingCleanup(syncedPrefixedToken: String): Boolean = synchronized(lock) {
        val pendingProvider = storage.getPendingCleanupProvider() ?: return false
        val activeProvider = storage.getActiveProvider() ?: return false
        val activeToken = storage.getActiveToken() ?: return false
        val currentPrefixed = "$activeProvider-v2:$activeToken"
        if (syncedPrefixedToken != currentPrefixed) {
            logger.debug("PushChannelCoordinator: skipping cleanup for stale synced token")
            return false
        }

        if (pendingProvider != activeProvider) {
            cleanupPreviousProvider(pendingProvider)
        }
        storage.setPendingCleanupProvider(null)
        return true
    }

    /**
     * Handles an asynchronous token rotation event emitted by a push SDK.
     * Ignores events from unconfigured or non-active providers so a secondary
     * SDK cannot hijack an installation owned by another channel.
     */
    fun onProviderTokenRotated(providerId: String, rawToken: String): PushRegistration? = synchronized(lock) {
        val token = rawToken.trim()
        if (token.isEmpty()) {
            logger.debug("PushChannelCoordinator: ignoring empty rotated token for provider=$providerId")
            return null
        }

        val adapter = adapters.find { it.providerId == providerId }
        if (adapter == null || !adapter.isConfigured()) {
            logger.debug("PushChannelCoordinator: ignoring rotated token from unconfigured provider=$providerId")
            return null
        }

        val activeProvider = storage.getActiveProvider()
        if (activeProvider != null && activeProvider != providerId) {
            logger.debug("PushChannelCoordinator: ignoring rotated token from inactive provider=$providerId active=$activeProvider")
            return null
        }

        val previousToken = storage.getActiveToken()
        storage.saveActiveRegistration(providerId, token)
        val changed = activeProvider != providerId || previousToken != token
        logger.debug("PushChannelCoordinator: rotated token for provider=$providerId changed=$changed")
        return PushRegistration(
            provider = providerId,
            token = token,
            changed = changed,
        )
    }

    /**
     * Determines whether incoming push messages from [providerId] should be
     * processed by this installation. Accepts messages from the active channel,
     * from a channel in deferred handover cleanup, or from a configured channel
     * before initial registration completes; also deduplicates by notification
     * ID ([ackId] / [postId] + [type]) so dual deliveries during handover never
     * produce duplicate notifications or duplicate ACKs.
     */
    fun shouldAcceptIncomingMessage(
        providerId: String,
        ackId: String? = null,
        postId: String? = null,
        type: String? = null,
    ): Boolean = synchronized(lock) {
        val adapter = adapters.find { it.providerId == providerId } ?: return false
        if (!adapter.isConfigured()) {
            return false
        }
        val activeProvider = storage.getActiveProvider()
        val pendingCleanup = storage.getPendingCleanupProvider()
        val providerAllowed = activeProvider == null ||
            activeProvider == providerId ||
            pendingCleanup == providerId
        if (!providerAllowed) {
            return false
        }
        val key = IncomingPushDeduplicator.buildKey(ackId, postId, type)
        return deduplicator.shouldProcess(key)
    }

    private fun orderAdapters(preferRuStore: Boolean): List<PushChannelAdapter> {
        if (!preferRuStore) {
            return adapters
        }
        val ruStore = adapters.filter { it.providerId == PROVIDER_RUSTORE }
        val others = adapters.filter { it.providerId != PROVIDER_RUSTORE }
        return ruStore + others
    }

    private fun cleanupPreviousProvider(previousProvider: String) {
        val previousAdapter = adapters.find { it.providerId == previousProvider } ?: return
        if (!previousAdapter.isConfigured()) {
            return
        }
        try {
            previousAdapter.deleteToken()
            logger.debug("PushChannelCoordinator: deleted token for previous provider=$previousProvider")
        } catch (e: Exception) {
            logger.warn("PushChannelCoordinator: failed to delete token for previous provider=$previousProvider: ${e.javaClass.simpleName}")
        }
    }
}
