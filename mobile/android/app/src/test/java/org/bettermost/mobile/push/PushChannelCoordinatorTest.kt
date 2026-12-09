package org.bettermost.mobile.push

import io.jsonwebtoken.Jwts
import kotlinx.coroutines.runBlocking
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
            PushSignatureStatus.LEGACY_UNSIGNED_COMPAT,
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
}
