package org.bettermost.mobile.push

import io.jsonwebtoken.Jwts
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

class PushChannelCoordinatorTest {
    private class FakeAdapter(
        override val providerId: String,
        var configured: Boolean = true,
        var available: Boolean = true,
        var currentToken: String? = null,
        var getTokenError: Exception? = null,
        var deleteTokenError: Exception? = null,
    ) : PushChannelAdapter {
        var getTokenCalls = 0
        var deleteTokenCalls = 0

        override fun isConfigured(): Boolean = configured
        override fun isAvailable(): Boolean = available
        override fun getToken(): String? {
            getTokenCalls++
            getTokenError?.let { throw it }
            return currentToken
        }

        override fun deleteToken() {
            deleteTokenCalls++
            deleteTokenError?.let { throw it }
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

        // If user signs out of RuStore / removes distributor, fall back cleanly to FCM and defer RuStore cleanup until servers confirm.
        rustore.available = false
        val second = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, second?.provider)
        assertEquals("fcm-tok-1", second?.token)
        assertTrue(second?.changed == true)
        assertEquals(0, rustore.deleteTokenCalls)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getPendingCleanupProvider())
        assertEquals("rs-tok-1", storage.getPendingCleanupToken())

        // Once servers confirm the new FCM token, deferred cleanup deletes the old RuStore token.
        assertTrue(coordinator.completePendingCleanup("android_rn-v2:fcm-tok-1"))
        assertEquals(1, rustore.deleteTokenCalls)
        assertNull(storage.getPendingCleanupProvider())
        assertNull(storage.getPendingCleanupToken())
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
        // Fresh preferences (empty) on upgrade from a released FCM-only build whose token lives only in Global.deviceToken.
        val storage = InMemoryStorage()
        val legacyProvider = object : LegacyDeviceTokenProvider {
            override fun getLegacyRegistration(): Pair<String, String>? =
                parseLegacyPrefixedDeviceToken("\"android_rn-v2:legacy-fcm-1\"")
        }
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger, legacyProvider)

        // Before register() runs, legacy FCM is recognized and verifiable.
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, coordinator.getActiveProvider())
        assertEquals(setOf("legacy-fcm-1"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))

        // First RuStore opt-in registration keeps FCM alive in handover with its exact legacy token.
        val reg = coordinator.register(preferRuStore = true)
        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals(0, fcm.deleteTokenCalls)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getPendingCleanupProvider())
        assertEquals("legacy-fcm-1", storage.getPendingCleanupToken())
        assertEquals(setOf("legacy-fcm-1"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))
        assertEquals(setOf("rs-tok-new"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_RUSTORE))
    }

    @Test
    fun signedDualChannelHandoverVerifiesPerChannelAndDeduplicatesBannersOnlyAfterValidationAcrossRestarts() {
        val (privateKey, publicKeyBase64) = generateEcKeyPair()
        val (otherKey, _) = generateEcKeyPair()

        val fcm = FakeAdapter(
            PushChannelCoordinator.PROVIDER_FCM,
            available = false,
            deleteTokenError = RuntimeException("offline"),
        )
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-new")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "old-fcm-token",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        // Switch FCM -> RuStore; handover stays open with both channel-bound tokens.
        val reg = coordinator.register(preferRuStore = false)
        assertNotNull(reg)
        assertEquals(0, fcm.deleteTokenCalls)
        assertEquals(setOf("old-fcm-token"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_FCM))
        assertEquals(setOf("rs-tok-new"), coordinator.getExpectedTokensForProvider(PushChannelCoordinator.PROVIDER_RUSTORE))

        val persistentStore = InMemoryBannerDedupeStore()
        var processor = VerifiedPushDeliveryProcessor(coordinator, PersistentBannerDeduplicator(persistentStore))

        val acksSent = mutableListOf<String>()
        var visibleBanners = 0
        var clearEventsApplied = 0

        // 1. Invalid signature MUST be rejected BEFORE ACK and MUST NOT poison dedupe for post-42.
        val badSig = signPushJwt(otherKey, ackId = "ack-forged", deviceId = "old-fcm-token")
        assertEquals(
            VerifiedDeliveryOutcome.DROPPED_INVALID_SIGNATURE,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-forged",
                signature = badSig,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
        assertEquals(0, acksSent.size)
        assertEquals(0, visibleBanners)

        // 2. Cross-channel replay (JWT signed for old-fcm-token sent over RuStore) MUST fail verification & not poison dedupe.
        val fcmJwtForPost42 = signPushJwt(privateKey, ackId = "ack-fcm-1", deviceId = "old-fcm-token")
        assertEquals(
            VerifiedDeliveryOutcome.DROPPED_INVALID_SIGNATURE,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-fcm-1",
                signature = fcmJwtForPost42,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
        assertEquals(0, acksSent.size)
        assertEquals(0, visibleBanners)

        // 3. Valid signed push on legacy FCM channel verifies against old-fcm-token, ACKs, and shows 1 banner.
        assertEquals(
            VerifiedDeliveryOutcome.DELIVERED,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-fcm-1",
                signature = fcmJwtForPost42,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
        assertEquals(listOf("ack-fcm-1"), acksSent)
        assertEquals(1, visibleBanners)

        // 4. Simulate process restart: new deduplicator & processor reading the same persisted store.
        processor = VerifiedPushDeliveryProcessor(coordinator, PersistentBannerDeduplicator(persistentStore))

        // 5. Second valid signed push for the SAME post_id arrives on RuStore with a DIFFERENT ack_id.
        //    Signature verifies against rs-tok-new, independent ACK is sent, duplicate visible banner is suppressed -> still 1 banner!
        val rsJwtForPost42 = signPushJwt(privateKey, ackId = "ack-rs-2", deviceId = "rs-tok-new")
        assertEquals(
            VerifiedDeliveryOutcome.SUPPRESSED_DUPLICATE_BANNER,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-rs-2",
                signature = rsJwtForPost42,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
        assertEquals(listOf("ack-fcm-1", "ack-rs-2"), acksSent)
        assertEquals(1, visibleBanners)

        // 6. Same post_id on a DIFFERENT server or DIFFERENT user is NOT collapsed.
        val rsJwtOtherServer = signPushJwt(privateKey, ackId = "ack-rs-3", deviceId = "rs-tok-new")
        assertEquals(
            VerifiedDeliveryOutcome.DELIVERED,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "message",
                serverScope = "https://srv2.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-rs-3",
                signature = rsJwtOtherServer,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
        assertEquals(2, visibleBanners)

        // 7. Independent clear notifications are NEVER collapsed with message banners or with each other.
        val clearJwt1 = signPushJwt(privateKey, ackId = "ack-clear-1", deviceId = "rs-tok-new")
        val clearJwt2 = signPushJwt(privateKey, ackId = "ack-clear-2", deviceId = "rs-tok-new")
        assertEquals(
            VerifiedDeliveryOutcome.DELIVERED,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "clear",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-clear-1",
                signature = clearJwt1,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { clearEventsApplied++ },
            ),
        )
        assertEquals(
            VerifiedDeliveryOutcome.DELIVERED,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
                type = "clear",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-42",
                ackId = "ack-clear-2",
                signature = clearJwt2,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { clearEventsApplied++ },
            ),
        )
        assertEquals(2, clearEventsApplied)

        // 8. Once handover completes, old FCM channel is deleted and blocked from further deliveries.
        assertFalse(coordinator.completePendingCleanup("rustore_rn-v2:wrong-token"))
        assertEquals(0, fcm.deleteTokenCalls)

        assertTrue(coordinator.completePendingCleanup("rustore_rn-v2:rs-tok-new"))
        assertEquals(1, fcm.deleteTokenCalls)
        assertNull(storage.getPendingCleanupProvider())
        assertNull(storage.getPendingCleanupToken())

        val lateFcmJwt = signPushJwt(privateKey, ackId = "ack-fcm-late", deviceId = "old-fcm-token")
        assertEquals(
            VerifiedDeliveryOutcome.DROPPED_INACTIVE_CHANNEL,
            processor.process(
                deliveryProvider = PushChannelCoordinator.PROVIDER_FCM,
                type = "message",
                serverScope = "https://srv1.example",
                userScope = "user-a",
                postId = "post-99",
                ackId = "ack-fcm-late",
                signature = lateFcmJwt,
                signingKeyBase64 = publicKeyBase64,
                sendAck = { acksSent.add(it); null },
                onDisplayOrApply = { visibleBanners++ },
            ),
        )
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
        assertEquals(0, fcm.deleteTokenCalls)
        assertEquals(0, rustore.deleteTokenCalls)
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

        // Active provider rotates -> accepted, marked changed, generation increments.
        val rotated = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(rotated)
        assertEquals("rs-tok-2", rotated!!.token)
        assertTrue(rotated.changed)
        assertEquals(2L, rotated.generation)
        assertEquals("rs-tok-2", storage.getActiveToken())

        // Duplicate token -> changed = false, generation unchanged.
        val same = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(same)
        assertFalse(same!!.changed)
        assertEquals(2L, same.generation)

        // Blank token -> ignored.
        assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "   "))

        // Inactive provider cannot hijack active RuStore channel.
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

        // Before initial registration, configured provider is allowed.
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        // Once FCM is active, RuStore messages are ignored.
        storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_FCM, "fcm-tok")
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))

        // Once switched to RuStore, RuStore messages are accepted and stray FCM messages are rejected.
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

        // Fresh default install (no persisted provider yet) accepts FCM and rejects RuStore.
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))

        // After FCM registration, FCM continues to be accepted.
        coordinator.register(preferRuStore = false)
        assertTrue(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(coordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE))
    }
}
