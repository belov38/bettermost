package org.bettermost.mobile.push

import io.jsonwebtoken.Jwts
import java.security.KeyFactory
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

interface PushChannelAdapter {
    val providerId: String
    val supportsAsyncEmptyToken: Boolean
        get() = false
    fun isConfigured(): Boolean
    fun isAvailable(): Boolean
    fun getToken(): String?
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

enum class PushSignatureStatus {
    /** Cryptographically verified ES256 JWT bound strictly to the delivery channel's token. */
    VERIFIED,

    /** Explicitly allowed legacy unsigned compatibility path (never trusted as verified). */
    LEGACY_UNSIGNED_COMPAT,

    /** Rejected due to invalid/missing signature, wrong channel token, or disallowed unsigned delivery. */
    REJECTED,
}

enum class PushDeliveryOutcome {
    DROPPED_INVALID_SIGNATURE,
    SUPPRESSED_DUPLICATE_VERIFIED_BANNER,
    SUPPRESSED_DUPLICATE_COMPAT_BANNER,
    DELIVERED_VERIFIED,
    DELIVERED_LEGACY_UNSIGNED_COMPAT,
}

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
 * Authoritative production signature policy shared by CustomPushNotificationHelper
 * and unit tests. Distinguishes cryptographically VERIFIED notifications from
 * explicitly allowed LEGACY_UNSIGNED_COMPAT compatibility paths and REJECTED
 * payloads so unsigned messages can never claim verified status or bypass
 * RuStore's required signature contract.
 */
object PushSignaturePolicy {
    private val SIGNING_CUTOFF_VERSIONS = arrayOf(
        intArrayOf(9, 8, 0),
        intArrayOf(9, 7, 3),
        intArrayOf(9, 6, 3),
        intArrayOf(9, 5, 5),
        intArrayOf(8, 1, 14),
    )

    @JvmStatic
    fun isLegacyUnsignedServerVersion(version: String?): Boolean {
        if (version.isNullOrBlank() || !version.matches(Regex("[0-9]+(\\.[0-9]+)*"))) {
            return false
        }
        val parts = version.split(".")
        val major = parts.getOrNull(0)?.toIntOrNull() ?: 0
        val minor = parts.getOrNull(1)?.toIntOrNull() ?: 0
        val patch = parts.getOrNull(2)?.toIntOrNull() ?: 0

        var rejected = false
        for (i in SIGNING_CUTOFF_VERSIONS.indices) {
            val first = i == 0
            val target = SIGNING_CUTOFF_VERSIONS[i]
            val majorTarget = target[0]
            val minorTarget = target[1]
            val patchTarget = target[2]

            if (major > majorTarget) {
                rejected = first
                break
            }
            if (major < majorTarget) {
                continue
            }
            if (minor > minorTarget) {
                rejected = first
                break
            }
            if (minor < minorTarget) {
                continue
            }
            if (patch >= patchTarget) {
                rejected = true
                break
            }
            return true
        }
        return !rejected
    }

    @JvmStatic
    fun evaluate(
        deliveryProvider: String?,
        signature: String?,
        ackId: String?,
        serverUrl: String?,
        isZeroPersistenceServer: Boolean,
        serverVersion: String?,
        signingKeyBase64: String?,
        allowedTokens: Set<String>,
    ): PushSignatureStatus {
        val cleanProvider = deliveryProvider?.trim().takeIf { !it.isNullOrEmpty() }

        if (signature == null) {
            // Vendor providers (RuStore, Huawei) always require a verified ES256 signature.
            // Never accept missing/null signatures on non-FCM deliveries.
            if (cleanProvider != null && cleanProvider != PushChannelCoordinator.PROVIDER_FCM) {
                return PushSignatureStatus.REJECTED
            }
            // Legacy FCM compatibility with ancient unsigned push proxies: never trusted as VERIFIED.
            return PushSignatureStatus.LEGACY_UNSIGNED_COMPAT
        }

        if (serverUrl.isNullOrBlank()) {
            return PushSignatureStatus.REJECTED
        }

        if (signature == "NO_SIGNATURE") {
            // Align with CustomPushNotificationHelper: unsigned compatibility is strictly FCM-only.
            if (isZeroPersistenceServer || (cleanProvider != null && cleanProvider != PushChannelCoordinator.PROVIDER_FCM)) {
                return PushSignatureStatus.REJECTED
            }
            return if (isLegacyUnsignedServerVersion(serverVersion)) {
                PushSignatureStatus.LEGACY_UNSIGNED_COMPAT
            } else {
                PushSignatureStatus.REJECTED
            }
        }

        val verified = PushSignatureVerifier.verifyJwtForAllowedTokens(
            signature = signature,
            ackId = ackId,
            signingKeyBase64 = signingKeyBase64,
            allowedTokens = allowedTokens,
        )
        return if (verified) PushSignatureStatus.VERIFIED else PushSignatureStatus.REJECTED
    }
}

/**
 * Durable, TTL-bounded, channel-independent deduplicator for user-visible
 * message banners.
 *
 * Key properties:
 * - Keyed by (serverScope, userScope, postId) rather than ack_id so dual-channel
 *   or dual-session deliveries of the same post (carrying distinct ack_ids)
 *   produce at most one visible notification.
 * - Requires BOTH non-empty serverScope AND non-empty userScope; when reliable
 *   user/server identity is unavailable (e.g. zero-persistence servers without
 *   a local server DB), cross-channel banner dedupe is skipped rather than
 *   sharing an empty global placeholder across accounts.
 * - Persisted via [BannerDedupeStore] across process restarts.
 * - Never collapses non-message events (clear, session, badge-only, or ACKs).
 */
class PersistentBannerDeduplicator(
    private val store: BannerDedupeStore,
    private val maxEntries: Int = 256,
    private val ttlMs: Long = 15 * 60 * 1000L,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    @Synchronized
    fun hasSeenBanner(
        type: String?,
        serverScope: String?,
        userScope: String?,
        postId: String?,
    ): Boolean {
        val key = buildBannerKey(type, serverScope, userScope, postId) ?: return false
        val now = clock()
        val previous = store.loadAll()[key] ?: return false
        return now - previous <= ttlMs
    }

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
            val cleanServer = serverScope?.trim().orEmpty()
            val cleanUser = userScope?.trim().orEmpty()
            val cleanPost = postId?.trim().orEmpty()
            if (cleanServer.isEmpty() || cleanUser.isEmpty() || cleanPost.isEmpty()) {
                return null
            }
            return "banner:$cleanServer:$cleanUser:$cleanPost"
        }
    }
}

/**
 * Authoritative production delivery pipeline executed by CustomPushNotification:
 *   1. Evaluates signature status (VERIFIED / LEGACY_UNSIGNED_COMPAT / REJECTED)
 *      BEFORE sending ACK and BEFORE mutating any deduplication store.
 *   2. Sends independent delivery ACK (and resolves id_loaded payload if needed).
 *   3. Separates trusted VERIFIED banner deduplication from LEGACY_UNSIGNED_COMPAT
 *      so an unsigned/compatibility message can NEVER poison deduplication of a
 *      subsequent cryptographically verified copy.
 */
object PushDeliveryPipeline {
    suspend fun execute(
        type: String?,
        serverScope: String?,
        userScope: String?,
        initialPostId: String?,
        evaluateSignature: () -> PushSignatureStatus,
        sendAckAndResolvePostId: suspend () -> String?,
        verifiedBannerDeduplicator: PersistentBannerDeduplicator,
        compatBannerDeduplicator: PersistentBannerDeduplicator,
        finishProcessing: suspend () -> Unit,
    ): PushDeliveryOutcome {
        val status = evaluateSignature()
        if (status == PushSignatureStatus.REJECTED) {
            return PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE
        }

        val resolvedPostId = sendAckAndResolvePostId() ?: initialPostId

        return when (status) {
            PushSignatureStatus.VERIFIED -> {
                if (!verifiedBannerDeduplicator.shouldDisplayBanner(type, serverScope, userScope, resolvedPostId)) {
                    PushDeliveryOutcome.SUPPRESSED_DUPLICATE_VERIFIED_BANNER
                } else {
                    finishProcessing()
                    PushDeliveryOutcome.DELIVERED_VERIFIED
                }
            }
            PushSignatureStatus.LEGACY_UNSIGNED_COMPAT -> {
                // Read-only check against verified store: never write unsigned deliveries into it.
                if (verifiedBannerDeduplicator.hasSeenBanner(type, serverScope, userScope, resolvedPostId)) {
                    PushDeliveryOutcome.SUPPRESSED_DUPLICATE_COMPAT_BANNER
                } else if (!compatBannerDeduplicator.shouldDisplayBanner(type, serverScope, userScope, resolvedPostId)) {
                    PushDeliveryOutcome.SUPPRESSED_DUPLICATE_COMPAT_BANNER
                } else {
                    finishProcessing()
                    PushDeliveryOutcome.DELIVERED_LEGACY_UNSIGNED_COMPAT
                }
            }
            PushSignatureStatus.REJECTED -> PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE
        }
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
        const val PROVIDER_HUAWEI = "huawei_rn"
        const val PROVIDER_RUSTORE = "rustore_rn"
        const val RUSTORE_INSTALLER_PACKAGE = "ru.vk.store"
        const val APPGALLERY_INSTALLER_PACKAGE = "com.huawei.appmarket"
        const val PLAY_INSTALLER_PACKAGE = "com.android.vending"
    }

    private val stateLock = Any()
    private val sdkLock = Any()
    private var registrationCandidateProvider: String? = null
    private var candidateRotatedToken: String? = null
    private var asyncCandidateProvider: String? = null
    private var asyncCandidateToken: String? = null
    private var asyncPendingProvider: String? = null

    fun getActiveProvider(): String? = synchronized(stateLock) {
        storage.getActiveProvider() ?: legacyTokenProvider?.getLegacyRegistration()?.first
    }

    fun getPendingCleanupProvider(): String? = synchronized(stateLock) {
        storage.getPendingCleanupProvider()
    }

    fun getPendingCleanupToken(): String? = synchronized(stateLock) {
        storage.getPendingCleanupToken()
    }

    /**
     * Resolves a working push delivery channel WITHOUT holding [stateLock] across
     * slow SDK IPC (availability check / token fetch), so incoming push callbacks
     * never block behind SDK registration timeouts. Serialized via [sdkLock].
     */
    fun register(preferRuStore: Boolean): PushRegistration? =
        register(preferredProvider = if (preferRuStore) PROVIDER_RUSTORE else null)

    fun register(preferredProvider: String? = null): PushRegistration? = synchronized(sdkLock) {
        val ordered = orderAdapters(preferredProvider)
        synchronized(stateLock) {
            asyncCandidateProvider = null
            asyncCandidateToken = null
            asyncPendingProvider = null
        }
        try {
            for (adapter in ordered) {
                if (!adapter.isConfigured()) {
                    logger.debug("PushChannelCoordinator: skipping unconfigured provider=${adapter.providerId}")
                    continue
                }

                // Establish the current registration candidate BEFORE the first vendor IPC
                // (availability check can await SDK IPC), so valid onNewToken callbacks
                // arriving during availability or getToken are preserved for this candidate.
                val (generationBeforeFetch, providerBeforeFetch, tokenBeforeFetch) = synchronized(stateLock) {
                    registrationCandidateProvider = adapter.providerId
                    candidateRotatedToken = null
                    asyncPendingProvider = null
                    Triple(
                        storage.getTokenGeneration(),
                        storage.getActiveProvider(),
                        storage.getActiveToken(),
                    )
                }

                var clearCandidateInFinally = true
                try {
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

                    var fetchThrew = false
                    val fetchedToken = try {
                        adapter.getToken()?.trim()
                    } catch (e: Exception) {
                        fetchThrew = true
                        logger.warn("PushChannelCoordinator: token fetch failed for provider=${adapter.providerId}: ${e.javaClass.simpleName}")
                        null
                    }
                    if (fetchThrew) {
                        continue
                    }
                    var effectiveFetched = if (fetchedToken.isNullOrEmpty()) {
                        null
                    } else {
                        fetchedToken
                    }
                    if (effectiveFetched.isNullOrEmpty()) {
                        if (adapter.supportsAsyncEmptyToken) {
                            // Atomically check if a callback already arrived during availability/getToken,
                            // or promote this provider to asyncCandidateProvider under stateLock so a
                            // callback arriving during subsequent fallback probes is retained instead of lost.
                            val immediateBuffered = synchronized(stateLock) {
                                val justArrived = candidateRotatedToken?.takeIf { it.isNotEmpty() }
                                if (justArrived != null) {
                                    justArrived
                                } else {
                                    if (asyncCandidateProvider == null) {
                                        asyncCandidateProvider = adapter.providerId
                                        asyncCandidateToken = null
                                    }
                                    registrationCandidateProvider = null
                                    candidateRotatedToken = null
                                    clearCandidateInFinally = false
                                    null
                                }
                            }
                            if (immediateBuffered == null) {
                                logger.debug("PushChannelCoordinator: provider=${adapter.providerId} returned empty token asynchronously; retaining async candidate while probing remaining channels")
                                continue
                            }
                            effectiveFetched = immediateBuffered
                        } else {
                            logger.warn("PushChannelCoordinator: empty token returned by provider=${adapter.providerId}")
                            continue
                        }
                    }

                    return@synchronized synchronized(stateLock) {
                        val rotatedCandidateToken = candidateRotatedToken
                        registrationCandidateProvider = null
                        candidateRotatedToken = null
                        asyncCandidateProvider = null
                        asyncCandidateToken = null
                        asyncPendingProvider = null
                        clearCandidateInFinally = false

                        val currentGeneration = storage.getTokenGeneration()
                        val currentProvider = storage.getActiveProvider()
                        val currentToken = storage.getActiveToken()
                        if (currentGeneration > generationBeforeFetch &&
                            currentProvider == adapter.providerId &&
                            !currentToken.isNullOrEmpty()
                        ) {
                            // A fresher onNewToken rotation callback arrived for this already-active
                            // provider while availability/getToken was awaiting IPC; preserve the
                            // rotated token instead of overwriting it with the stale fetched token.
                            if (storage.getPendingCleanupProvider() == adapter.providerId) {
                                storage.setPendingCleanupRegistration(null, null)
                            }
                            val changed = providerBeforeFetch != currentProvider || tokenBeforeFetch != currentToken
                            logger.debug("PushChannelCoordinator: preserved concurrent rotation for provider=${adapter.providerId} gen=$currentGeneration")
                            return@synchronized PushRegistration(
                                provider = currentProvider,
                                token = currentToken,
                                changed = changed,
                                generation = currentGeneration,
                            )
                        }

                        // Prefer a fresher rotation delivered via onNewToken while this provider was
                        // the active registration candidate (during availability or getToken).
                        val effectiveToken = rotatedCandidateToken?.takeIf { it.isNotEmpty() } ?: effectiveFetched!!

                        commitSelectedRegistrationLocked(adapter.providerId, effectiveToken)
                    }
                } finally {
                    if (clearCandidateInFinally) {
                        synchronized(stateLock) {
                            if (registrationCandidateProvider == adapter.providerId) {
                                registrationCandidateProvider = null
                                candidateRotatedToken = null
                            }
                        }
                    }
                }
            }

            // All fallback probes failed or were unavailable. If an async empty-token candidate
            // (e.g. Huawei EMUI < 10) was encountered, commit any token received mid-probe now,
            // or arm asyncPendingProvider to accept its later onNewToken callback.
            return@synchronized synchronized(stateLock) {
                val candidateProvider = asyncCandidateProvider
                val bufferedAsyncToken = asyncCandidateToken?.takeIf { it.isNotEmpty() }
                asyncCandidateProvider = null
                asyncCandidateToken = null

                if (candidateProvider != null) {
                    if (bufferedAsyncToken != null) {
                        logger.debug("PushChannelCoordinator: committing mid-probe async token for provider=$candidateProvider after fallback probes failed")
                        commitSelectedRegistrationLocked(candidateProvider, bufferedAsyncToken)
                    } else {
                        asyncPendingProvider = candidateProvider
                        logger.debug("PushChannelCoordinator: awaiting asynchronous token callback from provider=$candidateProvider")
                        null
                    }
                } else {
                    logger.warn("PushChannelCoordinator: no working push delivery channel available")
                    null
                }
            }
        } finally {
            synchronized(stateLock) {
                asyncCandidateProvider = null
                asyncCandidateToken = null
            }
        }
    }

    private fun commitSelectedRegistrationLocked(providerId: String, effectiveToken: String): PushRegistration {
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

        if (previousProvider != null && previousProvider != providerId) {
            storage.setPendingCleanupRegistration(previousProvider, previousToken)
            logger.debug("PushChannelCoordinator: deferred handover revocation for previous provider=$previousProvider until servers sync")
        } else if (storage.getPendingCleanupProvider() == providerId) {
            storage.setPendingCleanupRegistration(null, null)
        }

        val generation = storage.saveActiveRegistration(providerId, effectiveToken)
        val changed = previousProvider != providerId || previousToken != effectiveToken
        logger.debug("PushChannelCoordinator: selected provider=$providerId changed=$changed gen=$generation")
        return PushRegistration(
            provider = providerId,
            token = effectiveToken,
            changed = changed,
            generation = generation,
        )
    }

    /**
     * Completes deferred provider handover ONLY if BOTH [syncedPrefixedToken] AND
     * [expectedGeneration] match the current active registration under [stateLock]
     * (preventing premature revocation when a token string repeats across RuStore ->
     * FCM -> RuStore switches).
     *
     * Revokes only the local handover registration (paired with server-side device ID
     * replacement already confirmed by [AuthoritativeHandoverGate]) rather than issuing
     * uncancellable asynchronous SDK `deleteToken()` calls that cannot be reliably fenced
     * past timeout and could destroy a re-selected active token. Once revoked, incoming
     * messages on the inactive provider are rejected before ACK/display.
     */
    fun completePendingCleanup(
        syncedPrefixedToken: String,
        expectedGeneration: Long? = null,
    ): Boolean = synchronized(stateLock) {
        val pendingProvider = storage.getPendingCleanupProvider() ?: return false
        val activeProvider = storage.getActiveProvider() ?: return false
        val activeToken = storage.getActiveToken() ?: return false
        val currentGeneration = storage.getTokenGeneration()
        val currentPrefixed = "$activeProvider-v2:$activeToken"
        if (syncedPrefixedToken != currentPrefixed) {
            logger.debug("PushChannelCoordinator: skipping handover revocation for stale synced token")
            return false
        }
        if (expectedGeneration != null && currentGeneration != expectedGeneration) {
            logger.debug("PushChannelCoordinator: skipping handover revocation for stale generation=$expectedGeneration current=$currentGeneration")
            return false
        }

        storage.setPendingCleanupRegistration(null, null)
        logger.debug("PushChannelCoordinator: revoked local handover registration for previous provider=$pendingProvider")
        true
    }

    fun onProviderTokenRotated(providerId: String, rawToken: String): PushRegistration? = synchronized(stateLock) {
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
        if (activeProvider != providerId) {
            if (registrationCandidateProvider == providerId) {
                // Provider is currently being selected by register() (either on a fresh install
                // with activeProvider == null or while switching from another active provider).
                // Buffer the token so register() commits it ONLY if availability and getToken()
                // succeed; if unavailable or failed, register() discards it without publishing.
                candidateRotatedToken = token
                logger.debug("PushChannelCoordinator: buffered rotated token for in-flight candidate provider=$providerId")
                return null
            }
            if (asyncCandidateProvider == providerId) {
                // Provider returned an async empty token earlier in this register() scan and
                // register() is still probing remaining fallback channels. Retain this token so
                // a confirmed fallback still wins if available, while HMS is not lost if all
                // fallback probes fail.
                asyncCandidateToken = token
                logger.debug("PushChannelCoordinator: buffered mid-probe async token for candidate provider=$providerId")
                return null
            }
            if (asyncPendingProvider == providerId) {
                asyncPendingProvider = null
                val legacy = legacyTokenProvider?.getLegacyRegistration()
                val previousProvider = storage.getActiveProvider() ?: legacy?.first
                val previousToken = storage.getActiveToken() ?: legacy?.second
                if (previousProvider != null && previousProvider != providerId) {
                    storage.setPendingCleanupRegistration(previousProvider, previousToken)
                }
            } else {
                // Reject unsolicited callbacks from unselected/inactive providers — including on a
                // fresh install where activeProvider == null — so first channel selection is owned
                // exclusively by register() (while rotations for already-active/legacy providers
                // enter the path below).
                logger.debug("PushChannelCoordinator: ignoring unsolicited token from unselected/inactive provider=$providerId active=$activeProvider")
                return null
            }
        }

        if (registrationCandidateProvider == providerId) {
            candidateRotatedToken = token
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

    fun isProviderAllowedForIncoming(providerId: String): Boolean = synchronized(stateLock) {
        val adapter = adapters.find { it.providerId == providerId } ?: return false
        if (!adapter.isConfigured()) {
            return false
        }
        val activeProvider = storage.getActiveProvider() ?: legacyTokenProvider?.getLegacyRegistration()?.first
        val pendingCleanup = storage.getPendingCleanupProvider()
        return activeProvider == null ||
            activeProvider == providerId ||
            pendingCleanup == providerId ||
            asyncPendingProvider == providerId
    }

    fun getExpectedTokensForProvider(providerId: String): Set<String> = synchronized(stateLock) {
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

    private fun orderAdapters(preferredProvider: String?): List<PushChannelAdapter> {
        if (preferredProvider.isNullOrBlank()) {
            return adapters
        }
        val preferred = adapters.filter { it.providerId == preferredProvider }
        val others = adapters.filter { it.providerId != preferredProvider }
        return preferred + others
    }
}
