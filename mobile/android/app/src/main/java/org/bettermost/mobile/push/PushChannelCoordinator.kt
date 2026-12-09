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
 * Selects a single working Android push delivery channel per installation and
 * manages token registration, rotation, and provider switching.
 *
 * Pure Kotlin with injected adapters so every selection/fallback/rotation path
 * is deterministic and unit-testable without an Android runtime or live accounts.
 */
class PushChannelCoordinator(
    private val adapters: List<PushChannelAdapter>,
    private val storage: PushChannelStorage,
    private val logger: PushChannelLogger,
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

    /**
     * Resolves a single working delivery channel in priority order:
     * - When installed from RuStore ([preferRuStore] == true), RuStore is tried first
     *   with fallback to FCM.
     * - Otherwise FCM is tried first (preserving existing GMS behavior) with fallback
     *   to RuStore when GMS is absent or FCM token acquisition fails.
     *
     * When switching away from a previously active provider, attempts best-effort
     * token deletion on the old provider so only one channel remains active.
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
                cleanupPreviousProvider(previousProvider)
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
     * processed by this installation. Allows messages when the provider is
     * configured and either is the active channel or no channel has been
     * persisted yet.
     */
    fun shouldAcceptIncomingMessage(providerId: String): Boolean = synchronized(lock) {
        val adapter = adapters.find { it.providerId == providerId } ?: return false
        if (!adapter.isConfigured()) {
            return false
        }
        val activeProvider = storage.getActiveProvider()
        return activeProvider == null || activeProvider == providerId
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
