package org.bettermost.mobile.push

import com.mattermost.helpers.CustomPushNotificationHelper
import io.jsonwebtoken.Jwts
import kotlinx.coroutines.runBlocking
import org.bettermost.mobile.CustomPushNotification
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class PushChannelCoordinatorTest {
    private class FakeAdapter(
        override val providerId: String,
        var configured: Boolean = true,
        var available: Boolean = true,
        var currentToken: String? = null,
        var getTokenError: Exception? = null,
        override val supportsAsyncEmptyToken: Boolean = false,
    ) : PushChannelAdapter {
        var getTokenCalls = 0

        override fun isConfigured(): Boolean = configured
        override fun isAvailable(): Boolean = available
        override fun getToken(): String? {
            getTokenCalls++
            getTokenError?.let { throw it }
            return currentToken
        }
    }

    private class InMemoryStorage(
        private var provider: String? = null,
        private var token: String? = null,
        private var pendingCleanupProvider: String? = null,
        private var pendingCleanupToken: String? = null,
        private var generation: Long = if (provider != null && token != null) 1L else 0L,
    ) : PushChannelStorage {
        override fun getActiveProvider(): String? = provider
        override fun getActiveToken(): String? = token
        override fun getTokenGeneration(): Long = generation
        override fun saveActiveRegistration(providerId: String, token: String): Long {
            if (this.provider == providerId && this.token == token && generation > 0L) {
                return generation
            }
            this.provider = providerId
            this.token = token
            generation += 1L
            return generation
        }

        override fun getPendingCleanupProvider(): String? = pendingCleanupProvider
        override fun getPendingCleanupToken(): String? = pendingCleanupToken
        override fun setPendingCleanupRegistration(providerId: String?, token: String?) {
            this.pendingCleanupProvider = providerId
            this.pendingCleanupToken = token
        }
    }

    private object NoOpLogger : PushChannelLogger {
        override fun debug(message: String) = Unit
        override fun warn(message: String) = Unit
    }

    private fun generateEcKeyPair(): Pair<PrivateKey, String> {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val kp = kpg.generateKeyPair()
        val pubBase64 = Base64.getEncoder().encodeToString(kp.public.encoded)
        return Pair(kp.private, pubBase64)
    }

    private fun signPushJwt(privateKey: PrivateKey, ackId: String, deviceId: String): String {
        return Jwts.builder()
            .claim("ack_id", ackId)
            .claim("device_id", deviceId)
            .signWith(privateKey, Jwts.SIG.ES256)
            .compact()
    }

    @Test
    fun parsesLegacyWatermelonDbQuotedAndRawDeviceTokens() {
        assertEquals(
            Pair("android_rn", "fcm-tok-1"),
            parseLegacyPrefixedDeviceToken("\"android_rn-v2:fcm-tok-1\""),
        )
        assertEquals(
            Pair("android_rn", "fcm-tok-legacy"),
            parseLegacyPrefixedDeviceToken("android_rn:fcm-tok-legacy"),
        )
        assertEquals(
            Pair("rustore_rn", "rs:tok:with:colons"),
            parseLegacyPrefixedDeviceToken("\"rustore_rn-v2:rs:tok:with:colons\""),
        )
        assertNull(parseLegacyPrefixedDeviceToken(""))
        assertNull(parseLegacyPrefixedDeviceToken("no-colon-token"))
    }

    @Test
    fun selectsFcmFirstByDefaultWithoutCallingRuStore() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, reg!!.provider)
        assertEquals("fcm-tok-1", reg.token)
        assertTrue(reg.changed)
        assertEquals(1, fcm.getTokenCalls)
        assertEquals(0, rustore.getTokenCalls)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getActiveProvider())
    }

    @Test
    fun fallsBackToRuStoreWhenGmsUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals("rs-tok-1", reg.token)
        assertTrue(reg.changed)
        assertEquals(0, fcm.getTokenCalls)
        assertEquals(1, rustore.getTokenCalls)
    }

    @Test
    fun fallsBackToRuStoreWhenFcmTokenFetchThrows() {
        val fcm = FakeAdapter(
            PushChannelCoordinator.PROVIDER_FCM,
            getTokenError = RuntimeException("SERVICE_NOT_AVAILABLE"),
        )
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-fallback")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals("rs-tok-fallback", reg.token)
    }

    @Test
    fun prefersRuStoreWhenInstalledFromRuStoreAndFallsBackToFcmIfUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val first = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, first?.provider)
        assertEquals(0, fcm.getTokenCalls)

        rustore.available = false
        val second = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, second?.provider)
        assertEquals("fcm-tok-1", second?.token)
        assertTrue(second?.changed == true)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getPendingCleanupProvider())
        assertEquals("rs-tok-1", storage.getPendingCleanupToken())
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        assertTrue(coordinator.completePendingCleanup("android_rn-v2:fcm-tok-1"))
        assertNull(storage.getPendingCleanupProvider())
        assertNull(storage.getPendingCleanupToken())
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertTrue(coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_RUSTORE).isEmpty())
    }

    @Test
    fun unconfiguredRuStoreIsNeverUsedEvenWhenFcmUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, configured = false, currentToken = "rs-tok")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = true)

        assertNull(reg)
        assertEquals(0, rustore.getTokenCalls)
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertTrue(coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_RUSTORE).isEmpty())
    }

    @Test
    fun upgradingFromLegacyFcmOnlyBuildConservativelyInitiatesHandover() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "legacy-fcm-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-new")
        val storage = InMemoryStorage()
        val legacyProvider = object : LegacyDeviceTokenProvider {
            override fun getLegacyRegistration(): Pair<String, String>? =
                parseLegacyPrefixedDeviceToken("\"android_rn-v2:legacy-fcm-1\"")
        }
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger, legacyProvider)

        assertEquals(PushChannelCoordinator.PROVIDER_FCM, coordinator.getActiveProvider())
        assertEquals(setOf("legacy-fcm-1"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))

        val reg = coordinator.register(preferRuStore = true)
        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getPendingCleanupProvider())
        assertEquals("legacy-fcm-1", storage.getPendingCleanupToken())
        assertEquals(setOf("legacy-fcm-1"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))
        assertEquals(setOf("rs-tok-new"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_RUSTORE))
    }

    @Test
    fun productionSignaturePolicyRejectsNullOnRuStoreAndSeparatesLegacyCompatFromVerified() {
        val (privateKey, publicKeyBase64) = generateEcKeyPair()

        // RuStore MUST NOT accept null signature (vendor push-proxy always emits signature or NO_SIGNATURE).
        assertEquals(
            PushSignatureStatus.REJECTED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                signature = null,
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "10.2.0",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("rs-tok"),
            ),
        )

        // Legacy FCM null signature is explicitly compatibility-only, NEVER VERIFIED.
        assertEquals(
            PushSignatureStatus.LEGACY_UNSIGNED_COMPAT,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                signature = null,
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "8.1.10",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("fcm-tok"),
            ),
        )

        // NO_SIGNATURE on modern server or zero-persistence server is REJECTED; on old server is LEGACY_UNSIGNED_COMPAT.
        assertEquals(
            PushSignatureStatus.REJECTED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                signature = "NO_SIGNATURE",
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "10.2.0",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("rs-tok"),
            ),
        )
        assertEquals(
            PushSignatureStatus.REJECTED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                signature = "NO_SIGNATURE",
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = true,
                serverVersion = "8.1.10",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("fcm-tok"),
            ),
        )
        assertEquals(
            PushSignatureStatus.REJECTED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                signature = "NO_SIGNATURE",
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "8.1.10",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("rs-tok"),
            ),
        )
        assertEquals(
            PushSignatureStatus.REJECTED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_HUAWEI,
                signature = "NO_SIGNATURE",
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "8.1.10",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("hw-tok"),
            ),
        )
        assertEquals(
            PushSignatureStatus.LEGACY_UNSIGNED_COMPAT,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                signature = "NO_SIGNATURE",
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "8.1.10",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("fcm-tok"),
            ),
        )

        // Signed ES256 JWT matching channel token is VERIFIED.
        val validJwt = signPushJwt(privateKey, ackId = "ack-1", deviceId = "rs-tok")
        assertEquals(
            PushSignatureStatus.VERIFIED,
            PushSignaturePolicy.evaluate(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                signature = validJwt,
                ackId = "ack-1",
                serverUrl = "https://srv1.example",
                isZeroPersistenceServer = false,
                serverVersion = "10.2.0",
                signingKeyBase64 = publicKeyBase64,
                allowedTokens = setOf("rs-tok"),
            ),
        )
    }

    @Test
    fun productionDeliveryPipelineHandoverVerifiesPerChannelPreventsUnsignedPoisoningAndSkipsEmptyUserScope() = runBlocking {
        val (privateKey, publicKeyBase64) = generateEcKeyPair()
        val (otherKey, _) = generateEcKeyPair()

        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-new")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "old-fcm-token",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)
        assertNotNull(coordinator.register(preferRuStore = false))

        val verifiedStore = InMemoryBannerDedupeStore()
        val compatStore = InMemoryBannerDedupeStore()
        var verifiedDedupe = PersistentBannerDeduplicator(verifiedStore)
        var compatDedupe = PersistentBannerDeduplicator(compatStore)

        val acksSent = mutableListOf<String>()
        var visibleBanners = 0
        var clearEventsApplied = 0

        suspend fun deliver(
            provider: String,
            type: String,
            serverScope: String?,
            userScope: String?,
            postId: String?,
            ackId: String,
            signature: String?,
            serverVersion: String = "10.2.0",
            isZeroPersistence: Boolean = false,
            onApplied: () -> Unit = { visibleBanners++ },
        ): PushDeliveryOutcome {
            if (!coordinator.isProviderAllowedForIncoming(provider)) {
                return PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE
            }
            return PushDeliveryPipeline.execute(
                type = type,
                serverScope = serverScope,
                userScope = userScope,
                initialPostId = postId,
                evaluateSignature = {
                    PushSignaturePolicy.evaluate(
                        deliveryProvider = provider,
                        signature = signature,
                        ackId = ackId,
                        serverUrl = serverScope,
                        isZeroPersistenceServer = isZeroPersistence,
                        serverVersion = serverVersion,
                        signingKeyBase64 = publicKeyBase64,
                        allowedTokens = coordinator.getExpectedTokensForProvider(provider),
                    )
                },
                sendAckAndResolvePostId = {
                    acksSent.add(ackId)
                    postId
                },
                verifiedBannerDeduplicator = verifiedDedupe,
                compatBannerDeduplicator = compatDedupe,
                finishProcessing = { onApplied() },
            )
        }

        // 1. Unsigned legacy FCM payload (signature == null) arrives FIRST:
        //    delivered ONLY as compat, MUST NOT poison verified dedupe for post-42!
        assertEquals(
            PushDeliveryOutcome.DELIVERED_LEGACY_UNSIGNED_COMPAT,
            deliver(
                provider = PushChannelCoordinator.PROVIDER_FCM,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-unsigned",
                signature = null,
            ),
        )
        assertEquals(1, visibleBanners)
        assertTrue(verifiedStore.loadAll().isEmpty())

        // 2. Null signature on RuStore is strictly REJECTED before ACK.
        assertEquals(
            PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE,
            deliver(
                provider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-rs-null",
                signature = null,
            ),
        )
        assertFalse("ack-rs-null" in acksSent)

        // 3. Invalid signature & cross-channel replay are REJECTED before ACK and never touch verified dedupe.
        val forgedJwt = signPushJwt(otherKey, ackId = "ack-forged", deviceId = "old-fcm-token")
        assertEquals(
            PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE,
            deliver(PushChannelCoordinator.PROVIDER_FCM, "message", "https://srv1.example", "user-a", "post-42", "ack-forged", forgedJwt),
        )
        val fcmJwtForPost42 = signPushJwt(privateKey, ackId = "ack-fcm-1", deviceId = "old-fcm-token")
        assertEquals(
            PushDeliveryOutcome.DROPPED_INVALID_SIGNATURE,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "message", "https://srv1.example", "user-a", "post-42", "ack-fcm-1", fcmJwtForPost42),
        )
        assertEquals(listOf("ack-unsigned"), acksSent)

        // 4. Subsequent cryptographically VERIFIED FCM push for post-42 is NOT poisoned by step 1 -> DELIVERED_VERIFIED!
        assertEquals(
            PushDeliveryOutcome.DELIVERED_VERIFIED,
            deliver(PushChannelCoordinator.PROVIDER_FCM, "message", "https://srv1.example", "user-a", "post-42", "ack-fcm-1", fcmJwtForPost42),
        )
        assertEquals(2, visibleBanners)

        // 5. Simulate process restart: new deduplicators backed by the same persisted stores.
        verifiedDedupe = PersistentBannerDeduplicator(verifiedStore)
        compatDedupe = PersistentBannerDeduplicator(compatStore)

        // 6. Second VERIFIED copy of post-42 arrives on RuStore with different ack_id -> suppressed (1 verified banner total).
        val rsJwtForPost42 = signPushJwt(privateKey, ackId = "ack-rs-2", deviceId = "rs-tok-new")
        assertEquals(
            PushDeliveryOutcome.SUPPRESSED_DUPLICATE_VERIFIED_BANNER,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "message", "https://srv1.example", "user-a", "post-42", "ack-rs-2", rsJwtForPost42),
        )
        assertEquals(2, visibleBanners)
        assertTrue("ack-rs-2" in acksSent)

        // 7. Late unsigned copy arriving AFTER verified copy is suppressed via read-only verified check.
        assertEquals(
            PushDeliveryOutcome.SUPPRESSED_DUPLICATE_COMPAT_BANNER,
            deliver(PushChannelCoordinator.PROVIDER_FCM, "message", "https://srv1.example", "user-a", "post-42", "ack-unsigned-late", null),
        )
        assertEquals(2, visibleBanners)

        // 8. Zero-persistence / missing userScope MUST skip cross-channel banner dedupe (no shared empty global key!).
        val zpJwt1 = signPushJwt(privateKey, ackId = "ack-zp-1", deviceId = "rs-tok-new")
        val zpJwt2 = signPushJwt(privateKey, ackId = "ack-zp-2", deviceId = "rs-tok-new")
        assertEquals(
            PushDeliveryOutcome.DELIVERED_VERIFIED,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "message", "https://zp.example", null, "post-zp", "ack-zp-1", zpJwt1, isZeroPersistence = true),
        )
        assertEquals(
            PushDeliveryOutcome.DELIVERED_VERIFIED,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "message", "https://zp.example", "", "post-zp", "ack-zp-2", zpJwt2, isZeroPersistence = true),
        )
        assertEquals(4, visibleBanners)

        // 9. Independent clear notifications are NEVER collapsed.
        val clearJwt1 = signPushJwt(privateKey, ackId = "ack-clear-1", deviceId = "rs-tok-new")
        val clearJwt2 = signPushJwt(privateKey, ackId = "ack-clear-2", deviceId = "rs-tok-new")
        assertEquals(
            PushDeliveryOutcome.DELIVERED_VERIFIED,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "clear", "https://srv1.example", "user-a", "post-42", "ack-clear-1", clearJwt1) { clearEventsApplied++ },
        )
        assertEquals(
            PushDeliveryOutcome.DELIVERED_VERIFIED,
            deliver(PushChannelCoordinator.PROVIDER_RUSTORE, "clear", "https://srv1.example", "user-a", "post-42", "ack-clear-2", clearJwt2) { clearEventsApplied++ },
        )
        assertEquals(2, clearEventsApplied)
    }

    @Test
    fun reRegisteringSameTokenReportsUnchanged() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-tok-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertFalse(reg!!.changed)
        assertNull(storage.getPendingCleanupProvider())
    }

    @Test
    fun tokenRotationUpdatesActiveProviderAndIgnoresInactiveProvider() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-tok-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val rotated = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(rotated)
        assertEquals("rs-tok-2", rotated!!.token)
        assertTrue(rotated.changed)
        assertEquals(2L, rotated.generation)
        assertEquals("rs-tok-2", storage.getActiveToken())

        val same = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(same)
        assertFalse(same!!.changed)
        assertEquals(2L, same.generation)

        assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "   "))
        assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "hijack-token"))
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
        assertEquals("rs-tok-2", storage.getActiveToken())
    }

    @Test
    fun incomingMessageAcceptanceEnforcesSingleActiveChannel() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_FCM, "fcm-tok")
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))

        storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok")
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
    }

    @Test
    fun defaultBuildWithUnconfiguredRuStoreAlwaysAcceptsFcmMessages() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, configured = true, currentToken = "fcm-tok")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, configured = false)
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        coordinator.register(preferRuStore = false)
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
    }

    @Test
    fun slowSdkRegistrationDoesNotBlockIncomingMessageEligibilityCheck() {
        val sdkEntered = CountDownLatch(1)
        val releaseSdk = CountDownLatch(1)
        val slowRuStore = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean {
                sdkEntered.countDown()
                releaseSdk.await(5, TimeUnit.SECONDS)
                return true
            }
            override fun getToken(): String = "rs-slow-tok"
        }
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "fcm-tok-existing",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, slowRuStore), storage, NoOpLogger)

        val pool = Executors.newSingleThreadExecutor()
        try {
            val regFuture = pool.submit<PushRegistration?> { coordinator.register(preferRuStore = true) }
            assertTrue(sdkEntered.await(5, TimeUnit.SECONDS))

            // Incoming callback must read active/pending eligibility without blocking on slow SDK IPC.
            val startNanos = System.nanoTime()
            assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
            assertEquals(setOf("fcm-tok-existing"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos)
            assertTrue("Expected non-blocking read, took ${elapsedMs}ms", elapsedMs < 500L)

            releaseSdk.countDown()
            val reg = regFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(reg)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        } finally {
            releaseSdk.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun completePendingCleanupRejectsStaleGenerationEvenWhenTokenStringRepeats() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-same-tok")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        // Gen 1: RuStore ("rs-same-tok")
        val gen1 = coordinator.register(preferRuStore = true)
        assertEquals(1L, gen1?.generation)

        // Gen 2: Switch to FCM ("fcm-tok-1")
        rustore.available = false
        val gen2 = coordinator.register(preferRuStore = true)
        assertEquals(2L, gen2?.generation)

        // Gen 3: Switch back to RuStore with the EXACT SAME token string ("rs-same-tok")
        rustore.available = true
        val gen3 = coordinator.register(preferRuStore = true)
        assertEquals(3L, gen3?.generation)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getPendingCleanupProvider())

        // Stale confirmation from gen 1 MUST NOT revoke FCM even though token string matches!
        assertFalse(coordinator.completePendingCleanup("rustore_rn-v2:rs-same-tok", expectedGeneration = 1L))
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getPendingCleanupProvider())
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))

        // Confirmation matching gen 3 revokes local FCM handover registration immediately.
        assertTrue(coordinator.completePendingCleanup("rustore_rn-v2:rs-same-tok", expectedGeneration = 3L))
        assertNull(storage.getPendingCleanupProvider())
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertTrue(coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM).isEmpty())
    }

    @Test
    fun handoverRevocationDisablesOldChannelWithoutDestructiveSdkDeletionAndPreservesImmediateReselection() {
        var fcmTokenCounter = 0
        val fcm = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_FCM
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean = true
            override fun getToken(): String = "fcm-tok-${++fcmTokenCounter}"
        }
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        // Start on FCM (gen 1), switch to RuStore (gen 2) so FCM is pending handover revocation.
        val reg1 = coordinator.register(preferRuStore = false)
        assertEquals("fcm-tok-1", reg1?.token)
        val reg2 = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg2?.provider)
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))

        // Completing handover revokes local FCM eligibility atomically (no uncancellable SDK deleteToken).
        assertTrue(coordinator.completePendingCleanup("rustore_rn-v2:rs-tok-1", expectedGeneration = reg2!!.generation))
        assertNull(storage.getPendingCleanupProvider())
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertTrue(coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM).isEmpty())
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        // Re-selecting FCM immediately afterwards cleanly registers a live FCM token with zero async deletion hazard.
        val reg3 = coordinator.register(preferRuStore = false)
        assertNotNull(reg3)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, reg3!!.provider)
        assertEquals("fcm-tok-2", reg3.token)
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertEquals(setOf("fcm-tok-2"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))
    }

    @Test
    fun concurrentTokenRotationDuringGetTokenIsPreservedByRegister() {
        val getTokenEntered = CountDownLatch(1)
        val releaseGetToken = CountDownLatch(1)

        val slowRuStore = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean = true
            override fun getToken(): String {
                getTokenEntered.countDown()
                releaseGetToken.await(5, TimeUnit.SECONDS)
                // Returns stale token A captured before concurrent rotation callback B arrived.
                return "rs-token-A"
            }
        }
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-token-A",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, slowRuStore), storage, NoOpLogger)

        val pool = Executors.newSingleThreadExecutor()
        try {
            val registerFuture = pool.submit<PushRegistration?> {
                coordinator.register(preferRuStore = true)
            }
            assertTrue(getTokenEntered.await(5, TimeUnit.SECONDS))

            // While register() is awaiting getToken(), SDK delivers fresher rotation callback B.
            val rotated = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-token-B")
            assertNotNull(rotated)
            assertEquals("rs-token-B", rotated!!.token)
            assertEquals(2L, rotated.generation)

            // Release getToken() returning stale token A -> register() MUST preserve B at gen 2.
            releaseGetToken.countDown()
            val reg = registerFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(reg)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
            assertEquals("rs-token-B", reg.token)
            assertEquals(2L, reg.generation)
            assertTrue(reg.changed)

            assertEquals("rs-token-B", storage.getActiveToken())
            assertEquals(2L, storage.getTokenGeneration())
        } finally {
            releaseGetToken.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun candidateProviderRotationDuringGetTokenIsPreservedBeforeBecomingActiveWhileUnrelatedInactiveIgnored() {
        val getTokenEntered = CountDownLatch(1)
        val releaseGetToken = CountDownLatch(1)

        val slowRuStore = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean = true
            override fun getToken(): String {
                getTokenEntered.countDown()
                releaseGetToken.await(5, TimeUnit.SECONDS)
                return "rs-stale-A"
            }
        }
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-active-1")
        val unrelated = FakeAdapter("unrelated_provider", currentToken = "rogue-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "fcm-active-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, slowRuStore, unrelated), storage, NoOpLogger)

        val pool = Executors.newSingleThreadExecutor()
        try {
            // FCM is currently active; register(preferRuStore = true) selects RuStore as candidate.
            val registerFuture = pool.submit<PushRegistration?> {
                coordinator.register(preferRuStore = true)
            }
            assertTrue(getTokenEntered.await(5, TimeUnit.SECONDS))

            // 1. Unrelated inactive provider rotation MUST still be rejected.
            assertNull(coordinator.onProviderTokenRotated("unrelated_provider", "rogue-rotated"))

            // 2. Same-provider rotation for current candidate RuStore (before it becomes active!)
            //    is buffered and preserved instead of being rejected.
            assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-fresh-B"))
            // Active provider has NOT been prematurely mutated before atomic handover commit.
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getActiveProvider())

            // 3. Release getToken() returning stale rs-stale-A -> register() commits rs-fresh-B
            //    atomically with FCM recorded in pendingCleanupProvider for handover!
            releaseGetToken.countDown()
            val reg = registerFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(reg)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
            assertEquals("rs-fresh-B", reg.token)
            assertTrue(reg.changed)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
            assertEquals("rs-fresh-B", storage.getActiveToken())
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getPendingCleanupProvider())
            assertEquals("fcm-active-1", storage.getPendingCleanupToken())

            // 4. After RuStore is active, stray FCM rotation is rejected.
            assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "fcm-stray"))
            assertEquals("rs-fresh-B", storage.getActiveToken())
        } finally {
            releaseGetToken.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun candidateCallbackDuringAvailabilityIsPreservedAndCandidateStateDiscardedOnGetTokenFallback() {
        // Part A: Callback arrives during slow RuStore isAvailable() BEFORE getToken() is reached -> preserved!
        val availEnteredA = CountDownLatch(1)
        val releaseAvailA = CountDownLatch(1)
        val ruStoreA = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean {
                availEnteredA.countDown()
                releaseAvailA.await(5, TimeUnit.SECONDS)
                return true
            }
            override fun getToken(): String = "rs-stale-from-getToken"
        }
        val fcmA = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-active-A")
        val storageA = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "fcm-active-A",
        )
        val coordinatorA = PushChannelCoordinator(listOf(fcmA, ruStoreA), storageA, NoOpLogger)

        val poolA = Executors.newSingleThreadExecutor()
        try {
            val regFutureA = poolA.submit<PushRegistration?> {
                coordinatorA.register(preferRuStore = true)
            }
            assertTrue(availEnteredA.await(5, TimeUnit.SECONDS))

            // Callback arrives while isAvailable() is still awaiting vendor IPC (before getToken).
            assertNull(coordinatorA.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-from-avail"))
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storageA.getActiveProvider())

            releaseAvailA.countDown()
            val regA = regFutureA.get(5, TimeUnit.SECONDS)
            assertNotNull(regA)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, regA!!.provider)
            assertEquals("rs-from-avail", regA.token)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storageA.getPendingCleanupProvider())
        } finally {
            releaseAvailA.countDown()
            poolA.shutdownNow()
        }

        // Part B: Callback arrives during isAvailable(), then getToken() FAILS -> candidate state is
        // discarded and register() cleanly falls back to FCM without leaking RuStore candidate state.
        val availEnteredB = CountDownLatch(1)
        val releaseAvailB = CountDownLatch(1)
        val ruStoreFailingGetToken = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean {
                availEnteredB.countDown()
                releaseAvailB.await(5, TimeUnit.SECONDS)
                return true
            }
            override fun getToken(): String? {
                throw IllegalStateException("RuStore getToken failed")
            }
        }
        val fcmFallback = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-fallback-1")
        val storageB = InMemoryStorage()
        val coordinatorB = PushChannelCoordinator(listOf(fcmFallback, ruStoreFailingGetToken), storageB, NoOpLogger)

        val poolB = Executors.newSingleThreadExecutor()
        try {
            val regFutureB = poolB.submit<PushRegistration?> {
                coordinatorB.register(preferRuStore = true)
            }
            assertTrue(availEnteredB.await(5, TimeUnit.SECONDS))

            // Candidate callback arrives during isAvailable(), but getToken() will subsequently throw.
            coordinatorB.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-aborted-candidate")

            releaseAvailB.countDown()
            val regB = regFutureB.get(5, TimeUnit.SECONDS)
            assertNotNull(regB)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, regB!!.provider)
            assertEquals("fcm-fallback-1", regB.token)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storageB.getActiveProvider())
            assertEquals("fcm-fallback-1", storageB.getActiveToken())

            // Candidate state was discarded on fallback: late RuStore callback MUST be ignored.
            assertNull(coordinatorB.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-late-stray"))
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, storageB.getActiveProvider())
            assertEquals("fcm-fallback-1", storageB.getActiveToken())
        } finally {
            releaseAvailB.countDown()
            poolB.shutdownNow()
        }
    }

    @Test
    fun freshInstallNoPlayServicesCandidateCallbackDoesNotPublishSnapshotWhenUnavailable() {
        val availEntered = CountDownLatch(1)
        val releaseAvail = CountDownLatch(1)
        val noPlayFcm = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_FCM
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean {
                availEntered.countDown()
                releaseAvail.await(5, TimeUnit.SECONDS)
                return false
            }
            override fun getToken(): String = "fcm-should-never-fetch"
        }
        val unconfiguredRuStore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, configured = false)
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(noPlayFcm, unconfiguredRuStore), storage, NoOpLogger)

        val pool = Executors.newSingleThreadExecutor()
        try {
            val regFuture = pool.submit<PushRegistration?> {
                coordinator.register(preferRuStore = false)
            }
            assertTrue(availEntered.await(5, TimeUnit.SECONDS))

            // Fresh install (activeProvider == null): callback matching in-flight FCM candidate
            // MUST be buffered and NOT publish an active snapshot before availability succeeds.
            assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "fcm-premature-tok"))
            assertNull(storage.getActiveProvider())
            assertNull(storage.getActiveToken())
            assertEquals(0L, storage.getTokenGeneration())

            // Play Services check returns false and there is no fallback -> no registration published.
            releaseAvail.countDown()
            assertNull(regFuture.get(5, TimeUnit.SECONDS))
            assertNull(storage.getActiveProvider())
            assertNull(storage.getActiveToken())
            assertEquals(0L, storage.getTokenGeneration())
        } finally {
            releaseAvail.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun bettermostFcmServiceForwardsTokenDuringRuStoreToFcmSwitchWhileSuppressingLegacySideEffects() {
        val fcmAvailEntered = CountDownLatch(1)
        val releaseFcmAvail = CountDownLatch(1)
        val fcm = object : PushChannelAdapter {
            override val providerId: String = PushChannelCoordinator.PROVIDER_FCM
            override fun isConfigured(): Boolean = true
            override fun isAvailable(): Boolean {
                fcmAvailEntered.countDown()
                releaseFcmAvail.await(5, TimeUnit.SECONDS)
                return true
            }
            override fun getToken(): String = "fcm-stale-from-getToken"
        }
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = true, currentToken = "rs-active-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-active-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)
        val legacySuperTokens = mutableListOf<String>()

        // 1. While RuStore is active and NOT switching, stray FCM callback is suppressed (no legacy side effect).
        val handledInactive = BettermostFcmMessagingService.dispatchFcmNewToken(
            token = "fcm-stray-inactive",
            forwardToCoordinator = { coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, it) != null },
            forwardToLegacySuper = { legacySuperTokens.add(it) },
        )
        assertFalse(handledInactive)
        assertEquals(emptyList<String>(), legacySuperTokens)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())

        // 2. RuStore becomes unavailable; register() initiates RuStore -> FCM fallback.
        //    FCM onNewToken arrives while RuStore is still activeProvider and FCM is the candidate.
        rustore.available = false
        val pool = Executors.newSingleThreadExecutor()
        try {
            val regFuture = pool.submit<PushRegistration?> {
                coordinator.register(preferRuStore = true)
            }
            assertTrue(fcmAvailEntered.await(5, TimeUnit.SECONDS))

            val handledDuringSwitch = BettermostFcmMessagingService.dispatchFcmNewToken(
                token = "fcm-fresh-during-switch",
                forwardToCoordinator = { coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, it) != null },
                forwardToLegacySuper = { legacySuperTokens.add(it) },
            )
            // Buffered for candidate without triggering premature legacy superclass side effects.
            assertFalse(handledDuringSwitch)
            assertEquals(emptyList<String>(), legacySuperTokens)

            releaseFcmAvail.countDown()
            val reg = regFuture.get(5, TimeUnit.SECONDS)
            assertNotNull(reg)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, reg!!.provider)
            assertEquals("fcm-fresh-during-switch", reg.token)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getPendingCleanupProvider())

            // 3. Once FCM is active, subsequent FCM rotation commits AND forwards to legacy superclass.
            val handledActive = BettermostFcmMessagingService.dispatchFcmNewToken(
                token = "fcm-active-rotated",
                forwardToCoordinator = { coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, it) != null },
                forwardToLegacySuper = { legacySuperTokens.add(it) },
            )
            assertTrue(handledActive)
            assertEquals(listOf("fcm-active-rotated"), legacySuperTokens)
            assertEquals("fcm-active-rotated", storage.getActiveToken())
        } finally {
            releaseFcmAvail.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun combinedInstallerPreferenceAndDeterministicFallbackAcrossFcmHuaweiAndRuStore() {
        // Verify installer -> preferred provider mapping (distinguishes installer vs mere store presence).
        assertNull(
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = PushChannelCoordinator.PLAY_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            ),
        )
        assertNull(
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = null,
                rustoreConfigured = true,
                huaweiConfigured = true,
            ),
        )
        assertEquals(
            PushChannelCoordinator.PROVIDER_RUSTORE,
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            ),
        )
        assertNull(
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE,
                rustoreConfigured = false,
                huaweiConfigured = true,
            ),
        )
        assertEquals(
            PushChannelCoordinator.PROVIDER_HUAWEI,
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = PushChannelCoordinator.APPGALLERY_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            ),
        )
        assertNull(
            AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                installerPackage = PushChannelCoordinator.APPGALLERY_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = false,
            ),
        )

        // 1. All 3 providers available, Play/unknown installer -> FCM chosen once; Huawei & RuStore not called.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = true, currentToken = "fcm-1")
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "hms-1", supportsAsyncEmptyToken = true)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = true, currentToken = "rs-1")
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), InMemoryStorage(), NoOpLogger)
            val pref = AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                PushChannelCoordinator.PLAY_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            )
            val reg = coordinator.register(preferredProvider = pref)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, reg?.provider)
            assertEquals("fcm-1", reg?.token)
            assertEquals(1, fcm.getTokenCalls)
            assertEquals(0, huawei.getTokenCalls)
            assertEquals(0, rustore.getTokenCalls)
        }

        // 2. All 3 providers available, RuStore installer -> RuStore chosen once; FCM & Huawei not called.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = true, currentToken = "fcm-1")
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "hms-1", supportsAsyncEmptyToken = true)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = true, currentToken = "rs-1")
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), InMemoryStorage(), NoOpLogger)
            val pref = AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            )
            val reg = coordinator.register(preferredProvider = pref)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg?.provider)
            assertEquals("rs-1", reg?.token)
            assertEquals(1, rustore.getTokenCalls)
            assertEquals(0, fcm.getTokenCalls)
            assertEquals(0, huawei.getTokenCalls)
        }

        // 3. All 3 providers available, AppGallery installer -> Huawei chosen once; FCM & RuStore not called.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = true, currentToken = "fcm-1")
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "hms-1", supportsAsyncEmptyToken = true)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = true, currentToken = "rs-1")
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), InMemoryStorage(), NoOpLogger)
            val pref = AndroidPushChannelManager.resolvePreferredProviderForInstaller(
                PushChannelCoordinator.APPGALLERY_INSTALLER_PACKAGE,
                rustoreConfigured = true,
                huaweiConfigured = true,
            )
            val reg = coordinator.register(preferredProvider = pref)
            assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, reg?.provider)
            assertEquals("hms-1", reg?.token)
            assertEquals(1, huawei.getTokenCalls)
            assertEquals(0, fcm.getTokenCalls)
            assertEquals(0, rustore.getTokenCalls)
        }

        // 4. RuStore installer, but RuStore vendor service unavailable -> falls back to FCM (or Huawei when no GMS).
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false, currentToken = "fcm-1")
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "hms-fallback", supportsAsyncEmptyToken = true)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = false, currentToken = "rs-1")
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), InMemoryStorage(), NoOpLogger)
            val reg = coordinator.register(preferredProvider = PushChannelCoordinator.PROVIDER_RUSTORE)
            assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, reg?.provider)
            assertEquals("hms-fallback", reg?.token)
            assertEquals(0, rustore.getTokenCalls)
            assertEquals(0, fcm.getTokenCalls)
            assertEquals(1, huawei.getTokenCalls)
        }

        // 5. No GMS + HMS token fetch throws -> deterministic fallback to RuStore.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false, currentToken = "fcm-1")
            val huawei = FakeAdapter(
                PushChannelCoordinator.PROVIDER_HUAWEI,
                available = true,
                getTokenError = IllegalStateException("HMS IPC failed"),
                supportsAsyncEmptyToken = true,
            )
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = true, currentToken = "rs-fallback")
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), InMemoryStorage(), NoOpLogger)
            val reg = coordinator.register(preferredProvider = null)
            assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg?.provider)
            assertEquals("rs-fallback", reg?.token)
            assertEquals(1, huawei.getTokenCalls)
            assertEquals(1, rustore.getTokenCalls)
        }

        // 6. No GMS + no RuStore + EMUI async empty Huawei token -> arms async callback and commits on onNewToken.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "", supportsAsyncEmptyToken = true)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = false)
            val storage = InMemoryStorage()
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), storage, NoOpLogger)

            assertNull(coordinator.register(preferredProvider = PushChannelCoordinator.PROVIDER_HUAWEI))
            assertNull(storage.getActiveProvider())
            assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_HUAWEI))

            val asyncReg = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_HUAWEI, "hms-emui-async")
            assertNotNull(asyncReg)
            assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, asyncReg?.provider)
            assertEquals("hms-emui-async", asyncReg?.token)
            assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, storage.getActiveProvider())
        }

        // 7. No GMS + no HMS + no RuStore available -> returns null, no active provider.
        run {
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = false)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, available = false)
            val storage = InMemoryStorage()
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), storage, NoOpLogger)
            assertNull(coordinator.register(preferredProvider = null))
            assertNull(storage.getActiveProvider())
        }
    }

    @Test
    fun signedMultiServerHandoverAcrossRuStoreAndHuaweiDeduplicatesVerifiedBannersWithoutCollapsingClear() {
        PushProviderManager.resetForTesting()
        val (privateKey, pubKeyBase64) = generateEcKeyPair()
        val serverA = "https://server-a.example"
        val serverB = "https://server-b.example"
        val memPrefs = object : android.content.SharedPreferences {
            private val values = LinkedHashMap<String, Any?>()
            override fun getAll(): MutableMap<String, *> = LinkedHashMap(values)
            override fun getString(key: String?, defValue: String?): String? = (values[key] as? String) ?: defValue
            @Suppress("UNCHECKED_CAST")
            override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = (values[key] as? MutableSet<String>) ?: defValues
            override fun getInt(key: String?, defValue: Int): Int = (values[key] as? Int) ?: defValue
            override fun getLong(key: String?, defValue: Long): Long = (values[key] as? Long) ?: defValue
            override fun getFloat(key: String?, defValue: Float): Float = (values[key] as? Float) ?: defValue
            override fun getBoolean(key: String?, defValue: Boolean): Boolean = (values[key] as? Boolean) ?: defValue
            override fun contains(key: String?): Boolean = values.containsKey(key)
            override fun registerOnSharedPreferenceChangeListener(l: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
            override fun unregisterOnSharedPreferenceChangeListener(l: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
            override fun edit(): android.content.SharedPreferences.Editor = object : android.content.SharedPreferences.Editor {
                private val staged = LinkedHashMap<String, Any?>()
                private val removed = LinkedHashSet<String>()
                private var cleared = false
                override fun putString(k: String?, v: String?) = apply { if (k != null) staged[k] = v }
                override fun putStringSet(k: String?, v: MutableSet<String>?) = apply { if (k != null) staged[k] = v }
                override fun putInt(k: String?, v: Int) = apply { if (k != null) staged[k] = v }
                override fun putLong(k: String?, v: Long) = apply { if (k != null) staged[k] = v }
                override fun putFloat(k: String?, v: Float) = apply { if (k != null) staged[k] = v }
                override fun putBoolean(k: String?, v: Boolean) = apply { if (k != null) staged[k] = v }
                override fun remove(k: String?) = apply { if (k != null) removed.add(k) }
                override fun clear() = apply { cleared = true }
                override fun commit(): Boolean {
                    if (cleared) values.clear()
                    removed.forEach { values.remove(it) }
                    values.putAll(staged)
                    return true
                }
                override fun apply() { commit() }
            }
        }
        val fakeCtx = object : android.content.ContextWrapper(null) {
            override fun getApplicationContext(): android.content.Context = this
            override fun getSharedPreferences(name: String?, mode: Int): android.content.SharedPreferences = memPrefs
        }

        // Server A already migrated to rustore_rn; Server B is still confirmed on huawei_rn (offline secondary).
        val globalToken = "rustore_rn-v2:rs-tok-1"
        assertTrue(PushProviderManager.confirmServerDeviceToken(fakeCtx, serverA, "rustore_rn-v2:rs-tok-1", "user-a", 0L))
        assertTrue(PushProviderManager.confirmServerDeviceToken(fakeCtx, serverB, "huawei_rn-v2:hw-tok-1", "user-b", 0L))

        // Unsigned RuStore and unsigned Huawei pushes are both strictly REJECTED.
        assertEquals(
            CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
            CustomPushNotificationHelper.evaluatePushSignature(
                fakeCtx, null, serverA, "ack-rs-null", PushChannelCoordinator.PROVIDER_RUSTORE,
                "message", true, false, "9.4.0", pubKeyBase64, globalToken, "user-a",
            ),
        )
        assertEquals(
            CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
            CustomPushNotificationHelper.evaluatePushSignature(
                fakeCtx, "NO_SIGNATURE", serverB, "ack-hw-nosig", PushChannelCoordinator.PROVIDER_HUAWEI,
                "message", true, false, "9.4.0", pubKeyBase64, globalToken, "user-b",
            ),
        )

        // Server A already confirmed RuStore -> old Huawei push for Server A is REJECTED.
        val hwSigForServerA = signPushJwt(privateKey, "ack-a-old-hw", "hw-tok-1")
        assertEquals(
            CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
            CustomPushNotificationHelper.evaluatePushSignature(
                fakeCtx, hwSigForServerA, serverA, "ack-a-old-hw", PushChannelCoordinator.PROVIDER_HUAWEI,
                "message", true, false, "10.5.0", pubKeyBase64, globalToken, "user-a",
            ),
        )

        // Server B still migrating Huawei -> RuStore: BOTH Huawei (confirmed) and RuStore (global)
        // verify for Server B, while cross-channel persistent banner dedupe displays post-1 ONCE
        // even with distinct ack_ids, and never collapses clear pushes.
        val bannerStore = InMemoryBannerDedupeStore()
        val dedupe = PersistentBannerDeduplicator(bannerStore)
        val dispatched = mutableListOf<String>()
        val acks = mutableListOf<String>()

        val hwOutcomeB = CustomPushNotificationHelper.evaluatePushSignatureOutcome(
            fakeCtx,
            signPushJwt(privateKey, "ack-b-hw-1", "hw-tok-1"),
            serverB,
            "ack-b-hw-1",
            PushChannelCoordinator.PROVIDER_HUAWEI,
            "message",
            true,
            false,
            "10.5.0",
            pubKeyBase64,
            globalToken,
            "user-b",
        )
        assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, hwOutcomeB.result)

        val rsOutcomeB = CustomPushNotificationHelper.evaluatePushSignatureOutcome(
            fakeCtx,
            signPushJwt(privateKey, "ack-b-rs-2", "rs-tok-1"),
            serverB,
            "ack-b-rs-2",
            PushChannelCoordinator.PROVIDER_RUSTORE,
            "message",
            true,
            false,
            "10.5.0",
            pubKeyBase64,
            globalToken,
            "user-b",
        )
        assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, rsOutcomeB.result)

        val clearOutcomeB = CustomPushNotificationHelper.evaluatePushSignatureOutcome(
            fakeCtx,
            signPushJwt(privateKey, "ack-b-clear", "rs-tok-1"),
            serverB,
            "ack-b-clear",
            PushChannelCoordinator.PROVIDER_RUSTORE,
            "clear",
            true,
            false,
            "10.5.0",
            pubKeyBase64,
            globalToken,
            "user-b",
        )
        assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, clearOutcomeB.result)

        runBlocking {
            val d1 = CustomPushNotification.executeVerifiedDeliveryPipeline(
                outcome = hwOutcomeB,
                serverUrl = serverB,
                type = "message",
                ackId = "ack-b-hw-1",
                isIdLoaded = false,
                verifiedClearEpoch = 0L,
                onSendReceiptAck = { acks.add("ack-b-hw-1"); null },
                onMergeIdLoadedBundle = {},
                queryActiveUserId = { "user-b" },
                onStampVerifiedSessionUserId = {},
                onDispatch = { dispatched.add("msg-hw") },
                shouldSuppressVerifiedBanner = { !dedupe.shouldDisplayBanner("message", serverB, "user-b", "post-42") },
            )
            assertTrue(d1)

            // Same post-42 arrives on RuStore with a different ack_id -> verified + ACKed, duplicate banner suppressed.
            val d2 = CustomPushNotification.executeVerifiedDeliveryPipeline(
                outcome = rsOutcomeB,
                serverUrl = serverB,
                type = "message",
                ackId = "ack-b-rs-2",
                isIdLoaded = false,
                verifiedClearEpoch = 0L,
                onSendReceiptAck = { acks.add("ack-b-rs-2"); null },
                onMergeIdLoadedBundle = {},
                queryActiveUserId = { "user-b" },
                onStampVerifiedSessionUserId = {},
                onDispatch = { dispatched.add("msg-rs-dup") },
                shouldSuppressVerifiedBanner = { !dedupe.shouldDisplayBanner("message", serverB, "user-b", "post-42") },
            )
            assertFalse(d2)

            // Clear push is NEVER collapsed by banner dedupe.
            val d3 = CustomPushNotification.executeVerifiedDeliveryPipeline(
                outcome = clearOutcomeB,
                serverUrl = serverB,
                type = "clear",
                ackId = "ack-b-clear",
                isIdLoaded = false,
                verifiedClearEpoch = 0L,
                onSendReceiptAck = { acks.add("ack-b-clear"); null },
                onMergeIdLoadedBundle = {},
                queryActiveUserId = { "user-b" },
                onStampVerifiedSessionUserId = {},
                onDispatch = { dispatched.add("clear") },
                shouldSuppressVerifiedBanner = { !dedupe.shouldDisplayBanner("clear", serverB, "user-b", "post-42") },
            )
            assertTrue(d3)
        }

        assertEquals(listOf("ack-b-hw-1", "ack-b-rs-2", "ack-b-clear"), acks)
        assertEquals(listOf("msg-hw", "clear"), dispatched)
        PushProviderManager.resetForTesting()
    }

    @Test
    fun freshUnsolicitedTokenCallbackIsIgnoredUntilRegisterSelectsWhileLegacyRotationStillCommits() {
        // 1. Fresh install (activeProvider == null, no register() in flight):
        //    unsolicited onNewToken from any provider MUST NOT prematurely commit or hijack channel selection.
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-1")
        val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, currentToken = "hms-1", supportsAsyncEmptyToken = true)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-1")
        val freshStorage = InMemoryStorage()
        val freshCoordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), freshStorage, NoOpLogger)

        assertNull(freshCoordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "fcm-unsolicited"))
        assertNull(freshCoordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_HUAWEI, "hms-unsolicited"))
        assertNull(freshCoordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-unsolicited"))
        assertNull(freshStorage.getActiveProvider())
        assertNull(freshStorage.getActiveToken())
        assertEquals(0L, freshStorage.getTokenGeneration())

        // 2. Existing legacy FCM install (activeProvider resolved via legacyTokenProvider):
        //    FCM rotation MUST still commit cleanly while other providers remain ignored.
        val legacyStorage = InMemoryStorage()
        val legacyProvider = object : LegacyDeviceTokenProvider {
            override fun getLegacyRegistration(): Pair<String, String> =
                Pair(PushChannelCoordinator.PROVIDER_FCM, "fcm-legacy-old")
        }
        val legacyCoordinator = PushChannelCoordinator(listOf(fcm, huawei, rustore), legacyStorage, NoOpLogger, legacyProvider)

        assertNull(legacyCoordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-stray"))
        val rotated = legacyCoordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "fcm-legacy-rotated")
        assertNotNull(rotated)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, rotated!!.provider)
        assertEquals("fcm-legacy-rotated", rotated.token)
        assertTrue(rotated.changed)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, legacyStorage.getActiveProvider())
    }

    @Test
    fun hmsMidProbeAsyncCallbackIsRetainedWhenFallbackFailsAndDiscardedWhenFallbackSucceeds() {
        // Part A: HMS returns empty token asynchronously; while RuStore fallback is probing,
        // HMS onNewToken fires mid-probe; RuStore is unavailable -> HMS token is committed (not lost!).
        run {
            val ruStoreProbeEntered = CountDownLatch(1)
            val releaseRuStoreProbe = CountDownLatch(1)
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "", supportsAsyncEmptyToken = true)
            val slowUnavailableRuStore = object : PushChannelAdapter {
                override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
                override fun isConfigured(): Boolean = true
                override fun isAvailable(): Boolean {
                    ruStoreProbeEntered.countDown()
                    releaseRuStoreProbe.await(5, TimeUnit.SECONDS)
                    return false
                }
                override fun getToken(): String = "rs-should-not-be-used"
            }
            val storage = InMemoryStorage()
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, slowUnavailableRuStore), storage, NoOpLogger)

            val pool = Executors.newSingleThreadExecutor()
            try {
                val regFuture = pool.submit<PushRegistration?> {
                    coordinator.register(preferredProvider = PushChannelCoordinator.PROVIDER_HUAWEI)
                }
                assertTrue(ruStoreProbeEntered.await(5, TimeUnit.SECONDS))

                // HMS callback arrives mid-probe while RuStore availability is being checked.
                assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_HUAWEI, "hms-mid-probe-tok"))
                // Must not prematurely publish while fallback probe is still running.
                assertNull(storage.getActiveProvider())

                // RuStore fallback fails -> register() commits the retained HMS token!
                releaseRuStoreProbe.countDown()
                val reg = regFuture.get(5, TimeUnit.SECONDS)
                assertNotNull(reg)
                assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, reg!!.provider)
                assertEquals("hms-mid-probe-tok", reg.token)
                assertEquals(PushChannelCoordinator.PROVIDER_HUAWEI, storage.getActiveProvider())
                assertEquals("hms-mid-probe-tok", storage.getActiveToken())
            } finally {
                releaseRuStoreProbe.countDown()
                pool.shutdownNow()
            }
        }

        // Part B: Same mid-probe HMS callback, but RuStore fallback SUCCEEDS ->
        // confirmed available RuStore channel wins and buffered HMS token is discarded.
        run {
            val ruStoreProbeEntered = CountDownLatch(1)
            val releaseRuStoreProbe = CountDownLatch(1)
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
            val huawei = FakeAdapter(PushChannelCoordinator.PROVIDER_HUAWEI, available = true, currentToken = "", supportsAsyncEmptyToken = true)
            val slowAvailableRuStore = object : PushChannelAdapter {
                override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE
                override fun isConfigured(): Boolean = true
                override fun isAvailable(): Boolean {
                    ruStoreProbeEntered.countDown()
                    releaseRuStoreProbe.await(5, TimeUnit.SECONDS)
                    return true
                }
                override fun getToken(): String = "rs-confirmed-fallback"
            }
            val storage = InMemoryStorage()
            val coordinator = PushChannelCoordinator(listOf(fcm, huawei, slowAvailableRuStore), storage, NoOpLogger)

            val pool = Executors.newSingleThreadExecutor()
            try {
                val regFuture = pool.submit<PushRegistration?> {
                    coordinator.register(preferredProvider = PushChannelCoordinator.PROVIDER_HUAWEI)
                }
                assertTrue(ruStoreProbeEntered.await(5, TimeUnit.SECONDS))

                assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_HUAWEI, "hms-mid-probe-discarded"))

                releaseRuStoreProbe.countDown()
                val reg = regFuture.get(5, TimeUnit.SECONDS)
                assertNotNull(reg)
                assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
                assertEquals("rs-confirmed-fallback", reg.token)
                assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
                assertEquals("rs-confirmed-fallback", storage.getActiveToken())

                // Subsequent stray HMS callback after RuStore won MUST be ignored.
                assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_HUAWEI, "hms-late-stray"))
                assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
            } finally {
                releaseRuStoreProbe.countDown()
                pool.shutdownNow()
            }
        }
    }

    @Test
    fun mainApplicationDisablesWixAutomaticFcmRegistrationWhilePreservingNotificationApis() {
        // MainApplication implements INotificationsFcmApplication and returns null from getFcmToken()
        // so Wix RNNotificationsModule.initialize()/refreshToken() and FcmInstanceIdRefreshHandlerService
        // never kick FirebaseMessaging.getInstance().getToken() behind PushChannelCoordinator's back.
        assertTrue(
            com.wix.reactnativenotifications.fcm.INotificationsFcmApplication::class.java
                .isAssignableFrom(org.bettermost.mobile.MainApplication::class.java),
        )
        assertTrue(
            com.wix.reactnativenotifications.core.notification.INotificationsApplication::class.java
                .isAssignableFrom(org.bettermost.mobile.MainApplication::class.java),
        )

        val app = org.bettermost.mobile.MainApplication()
        assertNull(app.getFcmToken(null))

        val hostCtx = object : android.content.ContextWrapper(null) {
            override fun getApplicationContext(): android.content.Context = app
        }
        assertNull(com.wix.reactnativenotifications.fcm.FcmToken.get(hostCtx))

        // Exercise production RNNotificationsModule.startFcmIntentService() and refreshToken()
        // directly with MainApplication: if the INotificationsFcmApplication guard were absent,
        // Android's unmocked Intent/JobIntentService.enqueueWork would throw in pure JVM unit tests.
        val reactCtx = object : com.facebook.react.bridge.BridgeReactContext(hostCtx) {
            override fun getApplicationContext(): android.content.Context = app
            override fun addActivityEventListener(listener: com.facebook.react.bridge.ActivityEventListener) = Unit
        }
        val module = object : com.wix.reactnativenotifications.RNNotificationsModule(app, reactCtx) {
            fun triggerAppInitFcmStart() {
                startFcmIntentService(com.wix.reactnativenotifications.fcm.FcmInstanceIdRefreshHandlerService.EXTRA_IS_APP_INIT)
            }
        }
        module.triggerAppInitFcmStart()
        module.refreshToken()
    }

    @Test
    fun recordUnifiedTokenNeverAssignsNewerSequenceToOlderGeneration() {
        PushProviderManager.resetForTesting()
        try {
            val gen2 = PushProviderManager.recordUnifiedToken(
                providerPrefix = PushChannelCoordinator.PROVIDER_RUSTORE,
                token = "rs-gen2-fresh",
                generation = 2L,
                emitEvent = false,
            )
            assertEquals(1L, gen2.sequence)
            assertEquals(2L, gen2.generation)

            // Delayed gen 1 registration resumes after gen 2 rotation already published:
            // MUST return gen 2 without advancing sequence or overwriting cached lastToken!
            val staleReturn = PushProviderManager.recordUnifiedToken(
                providerPrefix = PushChannelCoordinator.PROVIDER_FCM,
                token = "fcm-gen1-stale",
                generation = 1L,
                emitEvent = false,
            )
            assertEquals(gen2, staleReturn)
            assertEquals(gen2, PushProviderManager.getLastCachedToken())
        } finally {
            PushProviderManager.resetForTesting()
        }
    }
}
