package org.bettermost.mobile.push

import android.content.Context
import android.os.Bundle
import com.mattermost.helpers.CustomPushNotificationHelper
import io.jsonwebtoken.Jwts
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.spec.ECGenParameterSpec
import java.util.Base64

class PushProviderSelectorTest {

    private class FakeProvider(
        override val providerPrefix: String,
        private val available: Boolean,
    ) : PushProvider {
        override fun isAvailable(context: Context): Boolean = available

        override fun register(
            context: Context,
            onToken: (PushTokenResult) -> Unit,
            onError: (Throwable) -> Unit,
        ) {
            onToken(PushTokenResult(providerPrefix, "fake-token"))
        }
    }

    private val dummyContext: Context = FakeContext()

    private fun generateEcKeyPair() = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun signPushJwt(
        privateKey: java.security.PrivateKey,
        ackId: String,
        deviceId: String,
    ): String {
        return Jwts.builder()
            .claim("ack_id", ackId)
            .claim("device_id", deviceId)
            .signWith(privateKey)
            .compact()
    }

    @Test
    fun selectsFcmWhenBothGmsAndHmsAreAvailable() {
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = true),
                FakeProvider("huawei_rn", available = true),
            ),
        )

        val selected = selector.selectProvider(dummyContext)
        assertEquals("android_rn", selected?.providerPrefix)
        assertTrue(selector.isActiveProvider(dummyContext, "android_rn"))
        assertFalse(selector.isActiveProvider(dummyContext, "huawei_rn"))
    }

    @Test
    fun selectsHuaweiWhenGmsIsUnavailableAndHmsIsAvailable() {
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = false),
                FakeProvider("huawei_rn", available = true),
            ),
        )

        val selected = selector.selectProvider(dummyContext)
        assertEquals("huawei_rn", selected?.providerPrefix)
        assertTrue(selector.isActiveProvider(dummyContext, "huawei_rn"))
        assertFalse(selector.isActiveProvider(dummyContext, "android_rn"))
    }

    @Test
    fun returnsNullWhenNoProviderIsAvailable() {
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = false),
                FakeProvider("huawei_rn", available = false),
            ),
        )

        assertNull(selector.selectProvider(dummyContext))
        assertFalse(selector.isActiveProvider(dummyContext, "android_rn"))
        assertFalse(selector.isActiveProvider(dummyContext, "huawei_rn"))
    }

    @Test
    fun parsesPlainAndJsonQuotedDeviceTokensPreservingColons() {
        val huawei = PushTokenFormat.parse("\"huawei_rn-v2:IQAAAACy0:hms-tok\"")
        assertEquals(ParsedPushToken("huawei_rn", "IQAAAACy0:hms-tok"), huawei)

        val fcm = PushTokenFormat.parse("android_rn-v2:fcm-tok")
        assertEquals(ParsedPushToken("android_rn", "fcm-tok"), fcm)

        val unversioned = PushTokenFormat.parse("huawei_rn:raw-tok")
        assertEquals(ParsedPushToken("huawei_rn", "raw-tok"), unversioned)

        assertNull(PushTokenFormat.parse(""))
        assertNull(PushTokenFormat.parse("invalid-without-colon"))
    }

    @Test
    fun acceptsOfflineSecondSessionSignedHuaweiPushUntilMigrationConfirmsAndEnforcesChannelAndDedupe() {
        PushProviderManager.resetForTesting()
        try {
            val serverA = "https://server-a.example.com"
            val serverB = "https://server-b.example.com"
            val keyA = generateEcKeyPair()
            val keyB = generateEcKeyPair()
            val pubKeyABase64 = Base64.getEncoder().encodeToString(keyA.public.encoded)
            val pubKeyBBase64 = Base64.getEncoder().encodeToString(keyB.public.encoded)

            // Both Server A and Server B initially confirmed on Huawei Push Kit.
            PushProviderManager.confirmServerDeviceToken(dummyContext, serverA, "huawei_rn-v2:IQAAA:hms-old")
            PushProviderManager.confirmServerDeviceToken(dummyContext, serverB, "huawei_rn-v2:IQAAA:hms-old")

            // GMS becomes available: global deviceToken moves to FCM, Server A confirms PUT(FCM),
            // while Server B is OFFLINE and has NOT confirmed migration yet.
            val globalFcmStoredInDb = "\"android_rn-v2:fcm-new\""
            PushProviderManager.confirmServerDeviceToken(dummyContext, serverA, "android_rn-v2:fcm-new")

            val selector = PushProviderSelector(
                listOf(
                    FakeProvider("android_rn", available = true),
                    FakeProvider("huawei_rn", available = true),
                ),
            )
            assertEquals("android_rn", selector.selectProvider(dummyContext)?.providerPrefix)
            assertTrue(
                "HMS receiver must stay open while offline Server B is still confirmed on huawei_rn",
                selector.shouldAcceptIncomingMessage(
                    dummyContext,
                    "huawei_rn",
                    PushProviderManager.getConfirmedProviders(dummyContext),
                ),
            )

            // 1. Valid signed HMS push from offline Server B (signed with old hms-old) MUST verify.
            val allowedForServerBOnHuawei = PushProviderManager.getAllowedDeviceTokensForServer(
                context = dummyContext,
                serverUrl = serverB,
                deliveryProvider = "huawei_rn",
                globalStoredDeviceToken = globalFcmStoredInDb,
            )
            assertEquals(listOf("IQAAA:hms-old"), allowedForServerBOnHuawei)
            val validSigB = signPushJwt(keyB.private, "ack-b-1", "IQAAA:hms-old")
            assertTrue(
                "Offline Server B's signed HMS push must pass verification before migration confirms",
                CustomPushNotificationHelper.verifyJwtForAllowedTokens(
                    validSigB,
                    "ack-b-1",
                    pubKeyBBase64,
                    allowedForServerBOnHuawei,
                ),
            )

            // 2. Forged HMS push for Server B (wrong key or wrong device_id) MUST fail without poisoning dedupe.
            val forgedWrongKey = signPushJwt(keyA.private, "ack-b-1", "IQAAA:hms-old")
            assertFalse(
                CustomPushNotificationHelper.verifyJwtForAllowedTokens(
                    forgedWrongKey,
                    "ack-b-1",
                    pubKeyBBase64,
                    allowedForServerBOnHuawei,
                ),
            )
            val forgedWrongDevice = signPushJwt(keyB.private, "ack-b-1", "fcm-new")
            assertFalse(
                CustomPushNotificationHelper.verifyJwtForAllowedTokens(
                    forgedWrongDevice,
                    "ack-b-1",
                    pubKeyBBase64,
                    allowedForServerBOnHuawei,
                ),
            )

            // 3. Dedupe runs only after trusted verification and is scoped to (serverUrl, ackId).
            assertTrue(PushProviderManager.markTrustedNotificationSeen(serverB, "ack-b-1"))
            assertFalse("Duplicate trusted (serverB, ack-b-1) must be skipped", PushProviderManager.markTrustedNotificationSeen(serverB, "ack-b-1"))
            assertTrue("Same ackId on a different server must not collide", PushProviderManager.markTrustedNotificationSeen(serverA, "ack-b-1"))

            // 4. Migrated Server A MUST reject old HMS pushes even if validly signed with hms-old.
            val allowedForServerAOnHuawei = PushProviderManager.getAllowedDeviceTokensForServer(
                context = dummyContext,
                serverUrl = serverA,
                deliveryProvider = "huawei_rn",
                globalStoredDeviceToken = globalFcmStoredInDb,
            )
            assertTrue(allowedForServerAOnHuawei.isEmpty())
            val staleSigA = signPushJwt(keyA.private, "ack-a-1", "IQAAA:hms-old")
            assertFalse(
                CustomPushNotificationHelper.verifyJwtForAllowedTokens(
                    staleSigA,
                    "ack-a-1",
                    pubKeyABase64,
                    allowedForServerAOnHuawei,
                ),
            )

            // 5. Migrated Server A MUST accept signed FCM pushes with fcm-new.
            val allowedForServerAOnFcm = PushProviderManager.getAllowedDeviceTokensForServer(
                context = dummyContext,
                serverUrl = serverA,
                deliveryProvider = "android_rn",
                globalStoredDeviceToken = globalFcmStoredInDb,
            )
            assertEquals(listOf("fcm-new"), allowedForServerAOnFcm)
            val validSigA = signPushJwt(keyA.private, "ack-a-2", "fcm-new")
            assertTrue(
                CustomPushNotificationHelper.verifyJwtForAllowedTokens(
                    validSigA,
                    "ack-a-2",
                    pubKeyABase64,
                    allowedForServerAOnFcm,
                ),
            )

            // 6. Once Server B reconnects and confirms FCM, HMS is closed for both sessions.
            PushProviderManager.confirmServerDeviceToken(dummyContext, serverB, "android_rn-v2:fcm-new")
            assertFalse(
                selector.shouldAcceptIncomingMessage(
                    dummyContext,
                    "huawei_rn",
                    PushProviderManager.getConfirmedProviders(dummyContext),
                ),
            )
            assertTrue(
                PushProviderManager.getAllowedDeviceTokensForServer(
                    context = dummyContext,
                    serverUrl = serverB,
                    deliveryProvider = "huawei_rn",
                    globalStoredDeviceToken = globalFcmStoredInDb,
                ).isEmpty(),
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun tokenAcquisitionDoesNotPrematurelyConfirmAnyServerSession() {
        PushProviderManager.resetForTesting()
        try {
            PushProviderManager.recordAndEmitProviderToken(
                context = dummyContext,
                providerPrefix = "huawei_rn",
                token = "hms-token-unconfirmed",
            ) {}
            assertTrue(PushProviderManager.getConfirmedServerTokens(dummyContext).isEmpty())
            assertTrue(PushProviderManager.getConfirmedProviders(dummyContext).isEmpty())
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun serializesConcurrentTokenUpdatesSoLastEmittedMatchesCachedTokenAndMonotonicSequence() {
        PushProviderManager.resetForTesting()
        try {
            val emitted = java.util.Collections.synchronizedList(mutableListOf<PushTokenResult>())
            val startLatch = java.util.concurrent.CountDownLatch(1)
            val threads = (1..8).map { i ->
                Thread {
                    startLatch.await()
                    repeat(20) { j ->
                        PushProviderManager.recordAndEmitProviderToken(
                            context = dummyContext,
                            providerPrefix = "huawei_rn",
                            token = "tok-$i-$j",
                        ) { res ->
                            emitted.add(res)
                        }
                    }
                }
            }
            threads.forEach { it.start() }
            startLatch.countDown()
            threads.forEach { it.join() }

            assertEquals(160, emitted.size)
            for (idx in 1 until emitted.size) {
                assertTrue(
                    "Emitted token sequences must be strictly increasing",
                    emitted[idx].sequence > emitted[idx - 1].sequence,
                )
            }
            assertEquals(
                "Cached lastToken must always match the final emitted event",
                emitted.last(),
                PushProviderManager.peekLastTokenForTesting(),
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun newerOnNewTokenAfterRegistrationReconciliationCarriesHigherSequenceThanStaleResolution() {
        PushProviderManager.resetForTesting()
        try {
            // Case 1: onNewToken(B) arrives BEFORE resolveRegistrationToken -> returns B directly.
            val registerStartSeq = 0L
            val emittedBefore = mutableListOf<PushTokenResult>()
            PushProviderManager.recordAndEmitProviderToken(
                context = dummyContext,
                providerPrefix = "huawei_rn",
                token = "token-B",
            ) { emittedBefore.add(it) }
            val resolvedAfterB = PushProviderManager.resolveRegistrationToken(
                context = dummyContext,
                registerStartSequence = registerStartSeq,
                result = PushTokenResult("huawei_rn", "token-A"),
            )
            assertEquals("token-B", resolvedAfterB.token)
            assertEquals(emittedBefore.single().sequence, resolvedAfterB.sequence)

            // Case 2: resolveRegistrationToken returns A first, THEN onNewToken(C) fires
            // BEFORE A's promise callback reaches JS -> C has strictly higher sequence so JS drops A.
            PushProviderManager.resetForTesting()
            val resolvedA = PushProviderManager.resolveRegistrationToken(
                context = dummyContext,
                registerStartSequence = 0L,
                result = PushTokenResult("huawei_rn", "token-A"),
            )
            val emittedC = PushProviderManager.recordAndEmitProviderToken(
                context = dummyContext,
                providerPrefix = "huawei_rn",
                token = "token-C",
            ) {}

            assertTrue(
                "Newer onNewToken emitted before stale promise callback must carry strictly higher sequence",
                emittedC.sequence > resolvedA.sequence,
            )
            assertEquals("token-C", PushProviderManager.peekLastTokenForTesting()?.token)
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun ignoresSpoofedWireDeliveryMetadataWithoutProcessNonce() {
        // Without PushNotificationDispatcher's process-local nonce (e.g. forged wire
        // extras over FCM), consumeDeliveryMetadata always defaults to FCM/android.
        val spoofed = Bundle()
        val meta = PushNotificationDispatcher.consumeDeliveryMetadata(spoofed)
        assertEquals("android_rn", meta.providerPrefix)
        assertEquals("android", meta.ackPlatform)
    }

    private class FakeContext : android.content.ContextWrapper(null)
}
