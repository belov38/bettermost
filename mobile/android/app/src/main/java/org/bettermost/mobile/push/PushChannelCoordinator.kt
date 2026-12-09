package org.bettermost.mobile.push

import io.jsonwebtoken.Jwts
import java.security.KeyFactory
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

interface PushChannelAdapter {
    val providerId: String
    fun isConfigured(): Boolean
    fun isAvailable(): Boolean
    fun getToken(): String?
    fun deleteToken()
}

interface LegacyDeviceTokenProvider {
    /**
     * Returns (providerId, rawToken) parsed from legacy storage (e.g. app.db Global.deviceToken)
     * when upgrading from a released FCM-only build whose new channel preferences are empty.
     */
    fun getLegacyRegistration(): Pair<String, String>?
}

interface PushChannelStorage {
    fun getActiveProvider(): String?
    fun getActiveToken(): String?
    fun getTokenGeneration(): Long = 0L
    fun saveActiveRegistration(providerId: String, token: String): Long
    fun getPendingCleanupProvider(): String? = null
    fun getPendingCleanupToken(): String? = null
    fun setPendingCleanupRegistration(providerId: String?, token: String?) = Unit
}

interface PushChannelLogger {
    fun debug(message: String)
    fun warn(message: String)
}

interface BannerDedupeStore {
    fun loadAll(): Map<String, Long>
    fun saveAll(entries: Map<String, Long>)
}

class InMemoryBannerDedupeStore : BannerDedupeStore {
    private val map = LinkedHashMap<String, Long>()

    @Synchronized
    override fun loadAll(): Map<String, Long> = LinkedHashMap(map)

    @Synchronized
    override fun saveAll(entries: Map<String, Long>) {
        map.clear()
        map.putAll(entries)
    }
}

data class PushRegistration(
    val provider: String,
    val token: String,
    val changed: Boolean,
    val generation: Long = 0L,
)

/**
 * Parses a Mattermost/Bettermost prefixed device token such as
 * `"android_rn-v2:token"`, `android_rn-v2:token`, or `android_rn:token`
 * (including WatermelonDB JSON-quoted Global.value entries) into
 * `(providerId, rawToken)` with the optional `-v<N>` suffix stripped from providerId.
 */
fun parseLegacyPrefixedDeviceToken(raw: String?): Pair<String, String>? {
    if (raw.isNullOrBlank()) {
        return null
    }
    var trimmed = raw.trim()
    if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
        trimmed = trimmed.substring(1, trimmed.length - 1)
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
            .trim()
    }
    val colonIndex = trimmed.indexOf(':')
    if (colonIndex <= 0 || colonIndex >= trimmed.length - 1) {
        return null
    }
    val rawPlatform = trimmed.substring(0, colonIndex).trim()
    val providerId = rawPlatform.replace(Regex("-v\\d+$"), "")
    val token = trimmed.substring(colonIndex + 1).trim()
    if (providerId.isEmpty() || token.isEmpty()) {
        return null
    }
    return Pair(providerId, token)
}

/**
 * Verifies Bettermost/Mattermost ES256 push notification signatures strictly
 * against the allowed token(s) bound to the actual delivery channel.
 */
object PushSignatureVerifier {
    @JvmStatic
    fun verifyJwtForAllowedTokens(
        signature: String?,
        ackId: String?,
        signingKeyBase64: String?,
        allowedTokens: Set<String>,
    ): Boolean {
        if (signature.isNullOrBlank() || signingKeyBase64.isNullOrBlank() || allowedTokens.isEmpty()) {
            return false
        }
        return try {
            val encoded = Base64.getMimeDecoder().decode(signingKeyBase64.trim())
            val keyFactory = KeyFactory.getInstance("EC")
            val pubKey = keyFactory.generatePublic(X509EncodedKeySpec(encoded))

            val parsed = Jwts.parser()
                .require("ack_id", ackId)
                .verifyWith(pubKey)
                .build()
                .parseSignedClaims(signature)

            val claimDeviceId = parsed.payload.get("device_id", String::class.java)?.trim()
            !claimDeviceId.isNullOrEmpty() && claimDeviceId in allowedTokens
        } catch (_: Exception) {
            false
        }
    }
}

/**
 * Durable, TTL-bounded, channel-independent deduplicator for verified
 * user-visible message banners.
 *
 * Key properties:
 * - Invoked ONLY AFTER cryptographic signature verification succeeds so invalid
 *   or cross-channel forged payloads can never poison the cache and suppress a
 *   subsequent valid delivery.
 * - Keyed by (serverScope, userScope, postId) rather than ack_id so dual-channel
 *   or dual-session deliveries of the same post (which carry distinct ack_ids)
 *   produce at most one visible user notification.
 * - Persisted via [BannerDedupeStore] so duplicates arriving across process
 *   restarts are still suppressed.
 * - Never collapses non-message events (clear, session, badge-only, or delivery ACKs).
 */
class PersistentBannerDeduplicator(
    private val store: BannerDedupeStore,
    private val maxEntries: Int = 256,
    private val ttlMs: Long = 15 * 60 * 1000L,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    @Synchronized
    fun shouldDisplayBanner(
        type: String?,
        serverScope: String?,
        userScope: String?,
        postId: String?,
    ): Boolean {
        val key = buildBannerKey(type, serverScope, userScope, postId) ?: return true
        val now = clock()
        val entries = LinkedHashMap<String, Long>()
        for ((k, ts) in store.loadAll()) {
            if (now - ts <= ttlMs) {
                entries[k] = ts
            }
        }

        val previous = entries[key]
        if (previous != null && now - previous <= ttlMs) {
            // Refresh pruned map if needed without re-allowing duplicate.
            store.saveAll(entries)
            return false
        }

        entries[key] = now
        while (entries.size > maxEntries) {
            val eldest = entries.entries.iterator().next().key
            entries.remove(eldest)
        }
        store.saveAll(entries)
        return true
    }

    companion object {
        const val PUSH_TYPE_MESSAGE = "message"

        fun buildBannerKey(
            type: String?,
            serverScope: String?,
            userScope: String?,
            postId: String?,
        ): String? {
            if (type?.trim() != PUSH_TYPE_MESSAGE) {
                return null
            }
            val cleanPost = postId?.trim().orEmpty()
            if (cleanPost.isEmpty()) {
                return null
            }
            val cleanServer = serverScope?.trim().orEmpty()
            val cleanUser = userScope?.trim().orEmpty()
            return "banner:$cleanServer:$cleanUser:$cleanPost"
        }
    }
}

enum class VerifiedDeliveryOutcome {
    DROPPED_INACTIVE_CHANNEL,
    DROPPED_INVALID_SIGNATURE,
    SUPPRESSED_DUPLICATE_BANNER,
    DELIVERED,
}

/**
 * Pure Kotlin representation of the incoming push verification & post-validation
 * deduplication pipeline used by CustomPushNotification:
 *   1. Enforce channel allowance (without mutating dedupe state).
 *   2. Verify ES256 signature bound strictly to the delivery channel's expected token(s).
 *   3. Send independent delivery ACK (and optionally resolve id_loaded post_id).
 *   4. Apply persistent, channel-independent banner deduplication only after
 *      validation succeeds, without collapsing clear/session/badge/ack events.
 */
class VerifiedPushDeliveryProcessor(
    private val coordinator: PushChannelCoordinator,
    private val bannerDeduplicator: PersistentBannerDeduplicator,
) {
    fun process(
        deliveryProvider: String,
        type: String?,
        serverScope: String?,
        userScope: String?,
        postId: String?,
        ackId: String?,
        signature: String?,
        signingKeyBase64: String,
        sendAck: (ackId: String) -> String? = { null },
        onDisplayOrApply: () -> Unit,
    ): VerifiedDeliveryOutcome {
        if (!coordinator.isProviderAllowedForIncoming(deliveryProvider)) {
            return VerifiedDeliveryOutcome.DROPPED_INACTIVE_CHANNEL
        }

        val allowedTokens = coordinator.getExpectedTokensForProvider(deliveryProvider)
        if (!PushSignatureVerifier.verifyJwtForAllowedTokens(signature, ackId, signingKeyBase64, allowedTokens)) {
            return VerifiedDeliveryOutcome.DROPPED_INVALID_SIGNATURE
        }

        var resolvedPostId = postId
        if (!ackId.isNullOrBlank()) {
            val ackResolvedPostId = sendAck(ackId)
            if (resolvedPostId.isNullOrBlank() && !ackResolvedPostId.isNullOrBlank()) {
                resolvedPostId = ackResolvedPostId
            }
        }

        if (!bannerDeduplicator.shouldDisplayBanner(type, serverScope, userScope, resolvedPostId)) {
            return VerifiedDeliveryOutcome.SUPPRESSED_DUPLICATE_BANNER
        }

        onDisplayOrApply()
        return VerifiedDeliveryOutcome.DELIVERED
    }
}

/**
 * Selects a single working Android push delivery channel per installation and
 * manages token registration, rotation, legacy FCM upgrade migration, and
 * zero-drop dual-channel handover.
 */
class PushChannelCoordinator(
    private val adapters: List<PushChannelAdapter>,
    private val storage: PushChannelStorage,
    private val logger: PushChannelLogger,
    private val legacyTokenProvider: LegacyDeviceTokenProvider? = null,
) {
    companion object {
        const val PROVIDER_FCM = "android_rn"
        const val PROVIDER_RUSTORE = "rustore_rn"
        const val RUSTORE_INSTALLER_PACKAGE = "ru.vk.store"
    }

    private val lock = Any()

    fun getActiveProvider(): String? = synchronized(lock) {
        storage.getActiveProvider() ?: legacyTokenProvider?.getLegacyRegistration()?.first
    }

    fun getPendingCleanupProvider(): String? = synchronized(lock) {
        storage.getPendingCleanupProvider()
    }

    fun getPendingCleanupToken(): String? = synchronized(lock) {
        storage.getPendingCleanupToken()
    }

    /**
     * Resolves a single working delivery channel in priority order:
     * - When installed from RuStore ([preferRuStore] == true), RuStore is tried first
     *   with fallback to FCM.
     * - Otherwise FCM is tried first (preserving existing GMS behavior) with fallback
     *   to RuStore when GMS is absent or FCM token acquisition fails.
     *
     * When switching away from a previously active provider (including upgrading from
     * a released FCM-only build whose token exists only in legacy Global.deviceToken),
     * records both the previous provider and previous token for deferred cleanup so
     * signed pushes arriving on the old channel continue verifying and delivering until
     * all active servers confirm the new token.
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

            var previousProvider = storage.getActiveProvider()
            var previousToken = storage.getActiveToken()
            if (previousProvider == null) {
                val legacy = legacyTokenProvider?.getLegacyRegistration()
                if (legacy != null) {
                    previousProvider = legacy.first
                    previousToken = legacy.second
                    logger.debug("PushChannelCoordinator: detected legacy registration provider=$previousProvider for conservative handover")
                }
            }

            if (previousProvider != null && previousProvider != adapter.providerId) {
                storage.setPendingCleanupRegistration(previousProvider, previousToken)
                logger.debug("PushChannelCoordinator: deferred cleanup for previous provider=$previousProvider until servers sync")
            } else if (storage.getPendingCleanupProvider() == adapter.providerId) {
                // Switched back to the pending-cleanup provider before cleanup ran; cancel cleanup.
                storage.setPendingCleanupRegistration(null, null)
            }

            val generation = storage.saveActiveRegistration(adapter.providerId, token)
            val changed = previousProvider != adapter.providerId || previousToken != token
            logger.debug("PushChannelCoordinator: selected provider=${adapter.providerId} changed=$changed gen=$generation")
            return PushRegistration(
                provider = adapter.providerId,
                token = token,
                changed = changed,
                generation = generation,
            )
        }

        logger.warn("PushChannelCoordinator: no working push delivery channel available")
        return null
    }

    /**
     * Completes deferred provider handover after all active servers have
     * confirmed [syncedPrefixedToken]. Deletes the old provider's token (best-effort)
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
        storage.setPendingCleanupRegistration(null, null)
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

        val activeProvider = storage.getActiveProvider() ?: legacyTokenProvider?.getLegacyRegistration()?.first
        if (activeProvider != null && activeProvider != providerId) {
            logger.debug("PushChannelCoordinator: ignoring rotated token from inactive provider=$providerId active=$activeProvider")
            return null
        }

        val previousProvider = storage.getActiveProvider()
        val previousToken = storage.getActiveToken() ?: legacyTokenProvider?.getLegacyRegistration()?.second
        val generation = storage.saveActiveRegistration(providerId, token)
        val changed = previousProvider != providerId || previousToken != token
        logger.debug("PushChannelCoordinator: rotated token for provider=$providerId changed=$changed gen=$generation")
        return PushRegistration(
            provider = providerId,
            token = token,
            changed = changed,
            generation = generation,
        )
    }

    /**
     * Channel-only ingress gate (does not mutate deduplication state).
     * Accepts incoming messages from the active channel, from a channel in
     * deferred handover cleanup, or from a configured channel before initial
     * registration completes.
     */
    fun isProviderAllowedForIncoming(providerId: String): Boolean = synchronized(lock) {
        val adapter = adapters.find { it.providerId == providerId } ?: return false
        if (!adapter.isConfigured()) {
            return false
        }
        val activeProvider = storage.getActiveProvider() ?: legacyTokenProvider?.getLegacyRegistration()?.first
        val pendingCleanup = storage.getPendingCleanupProvider()
        return activeProvider == null ||
            activeProvider == providerId ||
            pendingCleanup == providerId
    }

    /**
     * Returns the exact raw push token(s) strictly bound to [providerId] for ES256
     * JWT `device_id` claim verification. Never returns another provider's token,
     * ensuring an FCM-signed payload cannot pass on RuStore or vice-versa.
     */
    fun getExpectedTokensForProvider(providerId: String): Set<String> = synchronized(lock) {
        val adapter = adapters.find { it.providerId == providerId } ?: return emptySet()
        if (!adapter.isConfigured()) {
            return emptySet()
        }
        val tokens = LinkedHashSet<String>()
        val activeProvider = storage.getActiveProvider()
        val activeToken = storage.getActiveToken()?.trim()
        if (activeProvider == providerId && !activeToken.isNullOrEmpty()) {
            tokens.add(activeToken)
        }

        val pendingProvider = storage.getPendingCleanupProvider()
        val pendingToken = storage.getPendingCleanupToken()?.trim()
        if (pendingProvider == providerId && !pendingToken.isNullOrEmpty()) {
            tokens.add(pendingToken)
        }

        if (activeProvider == null) {
            val legacy = legacyTokenProvider?.getLegacyRegistration()
            if (legacy != null && legacy.first == providerId && legacy.second.isNotBlank()) {
                tokens.add(legacy.second.trim())
            }
        }
        return tokens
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
