package org.bettermost.mobile.push

import android.content.Context
import android.content.SharedPreferences
import android.os.Bundle
import com.mattermost.helpers.CustomPushNotificationHelper
import io.jsonwebtoken.Jwts
import org.bettermost.mobile.CustomPushNotification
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

    /**
     * In-memory SharedPreferences backing store that persists across
     * `PushProviderManager.simulateProcessRestartForTesting()` calls.
     */
    private class InMemorySharedPreferences : SharedPreferences {
        private val store = LinkedHashMap<String, Any?>()

        override fun getAll(): MutableMap<String, *> = LinkedHashMap(store)
        override fun getString(key: String?, defValue: String?): String? = (store[key] as? String) ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = (store[key] as? MutableSet<String>) ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = (store[key] as? Int) ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = (store[key] as? Long) ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = (store[key] as? Float) ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = (store[key] as? Boolean) ?: defValue
        override fun contains(key: String?): Boolean = store.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val staged = LinkedHashMap<String, Any?>()
            private val removals = LinkedHashSet<String>()
            private var clearAll = false

            override fun putString(key: String?, value: String?): SharedPreferences.Editor = apply { if (key != null) staged[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?): SharedPreferences.Editor = apply { if (key != null) staged[key] = values }
            override fun putInt(key: String?, value: Int): SharedPreferences.Editor = apply { if (key != null) staged[key] = value }
            override fun putLong(key: String?, value: Long): SharedPreferences.Editor = apply { if (key != null) staged[key] = value }
            override fun putFloat(key: String?, value: Float): SharedPreferences.Editor = apply { if (key != null) staged[key] = value }
            override fun putBoolean(key: String?, value: Boolean): SharedPreferences.Editor = apply { if (key != null) staged[key] = value }
            override fun remove(key: String?): SharedPreferences.Editor = apply { if (key != null) removals.add(key) }
            override fun clear(): SharedPreferences.Editor = apply { clearAll = true }

            override fun commit(): Boolean {
                if (clearAll) store.clear()
                removals.forEach { store.remove(it) }
                store.putAll(staged)
                return true
            }

            override fun apply() {
                commit()
            }
        }
    }

    private class PersistentFakeContext : android.content.ContextWrapper(null) {
        private val prefs = LinkedHashMap<String, InMemorySharedPreferences>()
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences {
            return prefs.getOrPut(name ?: "default") { InMemorySharedPreferences() }
        }
    }

    private fun generateEcKeyPair() = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    private fun signPushJwt(
        privateKey: java.security.PrivateKey,
        ackId: String,
        deviceId: String,
        userId: String? = null,
    ): String {
        val builder = Jwts.builder()
            .claim("ack_id", ackId)
            .claim("device_id", deviceId)
        if (!userId.isNullOrEmpty()) {
            builder.claim("user_id", userId)
        }
        return builder
            .signWith(privateKey)
            .compact()
    }

    @Test
    fun selectsFcmWhenBothGmsAndHmsAreAvailable() {
        val ctx = PersistentFakeContext()
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = true),
                FakeProvider("huawei_rn", available = true),
            ),
        )

        val selected = selector.selectProvider(ctx)
        assertEquals("android_rn", selected?.providerPrefix)
        assertTrue(selector.isActiveProvider(ctx, "android_rn"))
        assertFalse(selector.isActiveProvider(ctx, "huawei_rn"))
    }

    @Test
    fun selectsHuaweiWhenGmsIsUnavailableAndHmsIsAvailable() {
        val ctx = PersistentFakeContext()
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = false),
                FakeProvider("huawei_rn", available = true),
            ),
        )

        val selected = selector.selectProvider(ctx)
        assertEquals("huawei_rn", selected?.providerPrefix)
        assertTrue(selector.isActiveProvider(ctx, "huawei_rn"))
        assertFalse(selector.isActiveProvider(ctx, "android_rn"))
    }

    @Test
    fun returnsNullWhenNoProviderIsAvailable() {
        val ctx = PersistentFakeContext()
        val selector = PushProviderSelector(
            listOf(
                FakeProvider("android_rn", available = false),
                FakeProvider("huawei_rn", available = false),
            ),
        )

        assertNull(selector.selectProvider(ctx))
        assertFalse(selector.isActiveProvider(ctx, "android_rn"))
        assertFalse(selector.isActiveProvider(ctx, "huawei_rn"))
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
    fun legacyUpgradeSeedsEmptyNativePrefsAndSurvivesProcessRestartWithoutAuthorizingNewServers() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val serverA = "https://server-a.example.com"
            val serverB = "https://server-b.example.com"
            val serverC = "https://server-c-new.example.com"
            val keyA = generateEcKeyPair()
            val keyB = generateEcKeyPair()
            val keyC = generateEcKeyPair()
            val pubA = Base64.getEncoder().encodeToString(keyA.public.encoded)
            val pubB = Base64.getEncoder().encodeToString(keyB.public.encoded)
            val pubC = Base64.getEncoder().encodeToString(keyC.public.encoded)

            // Start from a legacy released install: native SharedPreferences is completely EMPTY,
            // only old global FCM token existed before upgrade.
            assertTrue(PushProviderManager.getConfirmedServerRegistrations(ctx).isEmpty())

            // Before overwriting global deviceToken with new Huawei token, JS seeds authoritative
            // pre-existing servers (Server A online, Server B offline/unconnected) with old token.
            PushProviderManager.seedServerDeviceTokensIfAbsent(
                context = ctx,
                serverUserIds = mapOf(serverA to "user-a", serverB to "user-b"),
                legacyDeviceToken = "android_rn-v2:legacy-fcm-old",
            )

            // Global token is overwritten to Huawei; Server A migrates & confirms, Server B is offline.
            val newGlobalHuaweiToken = "\"huawei_rn-v2:IQAAA:hms-new\""
            PushProviderManager.confirmServerDeviceToken(ctx, serverA, "huawei_rn-v2:IQAAA:hms-new", "user-a")

            // Simulate full process kill + restart (clears all in-memory state, keeps SharedPreferences).
            PushProviderManager.simulateProcessRestartForTesting()

            // Offline Server B's genuine signed push on old legacy FCM token MUST still verify after restart.
            val sigB = signPushJwt(keyB.private, "ack-b-legacy", "legacy-fcm-old")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, sigB, serverB, "ack-b-legacy", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", pubB, newGlobalHuaweiToken, "user-b",
                ),
            )

            // Migrated Server A MUST reject old legacy FCM token.
            val staleSigA = signPushJwt(keyA.private, "ack-a-stale", "legacy-fcm-old")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, staleSigA, serverA, "ack-a-stale", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", pubA, newGlobalHuaweiToken, "user-a",
                ),
            )

            // Newly added Server C (never seeded) MUST NOT be authorized for the old legacy token.
            val sigCOld = signPushJwt(keyC.private, "ack-c-old", "legacy-fcm-old")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, sigCOld, serverC, "ack-c-old", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", pubC, newGlobalHuaweiToken, "user-c",
                ),
            )

            // Newly added Server C DOES accept signed pushes on the new global Huawei token.
            val sigCNew = signPushJwt(keyC.private, "ack-c-new", "IQAAA:hms-new")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, sigCNew, serverC, "ack-c-new", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", pubC, newGlobalHuaweiToken, "user-c",
                ),
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun enforcesSignaturePolicyAndSeparatesVerifiedFromLegacyUnsignedCompatBoundary() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val serverUrl = "https://chat.example.com"
            val keyPair = generateEcKeyPair()
            val pubKey = Base64.getEncoder().encodeToString(keyPair.public.encoded)
            val huaweiToken = "\"huawei_rn-v2:IQAAA:hms-tok\""
            val fcmToken = "\"android_rn-v2:fcm-tok\""

            // 1. Modern Huawei server (10.5.0 + signingKey): null, empty, and NO_SIGNATURE MUST ALL BE REJECTED.
            for (badSig in listOf<String?>(null, "", "NO_SIGNATURE")) {
                val res = CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, badSig, serverUrl, "ack-mod-1", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", pubKey, huaweiToken, "user-1",
                )
                assertEquals("Modern Huawei must reject signature=$badSig", CustomPushNotificationHelper.SignatureVerificationResult.REJECTED, res)
                val gate = CustomPushNotification.applyVerificationBoundary(
                    CustomPushNotificationHelper.VerificationOutcome(res, "user-1"),
                    serverUrl, "ack-mod-1", false,
                )
                assertFalse(gate.shouldProceed)
                assertFalse(gate.shouldSendReceiptAck)
            }

            // 2. Modern FCM server (9.11.0+ / 10.5.0 + signingKey): null/NO_SIGNATURE REJECTED; signed FCM VERIFIED.
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, null, serverUrl, "ack-mod-fcm", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "9.11.0", pubKey, fcmToken, "user-1",
                ),
            )
            val validFcmSig = signPushJwt(keyPair.private, "ack-mod-fcm-signed", "fcm-tok")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, validFcmSig, serverUrl, "ack-mod-fcm-signed", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "9.11.0", pubKey, fcmToken, "user-1",
                ),
            )

            // 3. Zero-persistence server: null and NO_SIGNATURE MUST BE REJECTED.
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, null, serverUrl, "ack-zp", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    false, true, null, pubKey, fcmToken, null,
                ),
            )
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, "NO_SIGNATURE", serverUrl, "ack-zp", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    false, true, null, pubKey, huaweiToken, null,
                ),
            )

            // 4. Legacy 9.4.0 FCM server (which exposed AsymmetricSigningPublicKey while still sending
            //    unsigned pushes): non-destructive message returns LEGACY_UNSIGNED_COMPAT (NEVER VERIFIED),
            //    never poisons trusted dedupe, and only calls ReceiptDelivery when ID-loaded.
            for (legacySig in listOf<String?>(null, "NO_SIGNATURE")) {
                val res = CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, legacySig, serverUrl, "ack-legacy-1", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "9.4.0", pubKey, fcmToken, "user-1",
                )
                assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.LEGACY_UNSIGNED_COMPAT, res)

                val nonIdLoadedGate = CustomPushNotification.applyVerificationBoundary(
                    CustomPushNotificationHelper.VerificationOutcome(res, "user-1"),
                    serverUrl, "ack-legacy-1", false,
                )
                assertTrue(nonIdLoadedGate.shouldProceed)
                assertFalse("Legacy unsigned non-ID-loaded must not send trusted ACK", nonIdLoadedGate.shouldSendReceiptAck)

                val idLoadedGate = CustomPushNotification.applyVerificationBoundary(
                    CustomPushNotificationHelper.VerificationOutcome(res, "user-1"),
                    serverUrl, "ack-legacy-1", true,
                )
                assertTrue(idLoadedGate.shouldProceed)
                assertTrue("Legacy unsigned ID-loaded must still hydrate via authenticated ReceiptDelivery", idLoadedGate.shouldSendReceiptAck)

                // Destructive session push MUST NEVER get LEGACY_UNSIGNED_COMPAT even on 9.4.0.
                assertEquals(
                    CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                    CustomPushNotificationHelper.evaluatePushSignature(
                        ctx, legacySig, serverUrl, "ack-legacy-sess", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_SESSION,
                        true, false, "9.4.0", pubKey, fcmToken, "user-1",
                    ),
                )

                // Non-FCM provider (huawei_rn) MUST NEVER get LEGACY_UNSIGNED_COMPAT.
                assertEquals(
                    CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                    CustomPushNotificationHelper.evaluatePushSignature(
                        ctx, legacySig, serverUrl, "ack-hms-unsigned", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                        true, false, "9.4.0", pubKey, huaweiToken, "user-1",
                    ),
                )
            }

            // 5. Real signed push with the SAME ackId ("ack-legacy-1") MUST NOT have been poisoned by legacy unsigned!
            val validSig = signPushJwt(keyPair.private, "ack-legacy-1", "IQAAA:hms-tok")
            val verifiedRes = CustomPushNotificationHelper.evaluatePushSignature(
                ctx, validSig, serverUrl, "ack-legacy-1", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                true, false, "10.5.0", pubKey, huaweiToken, "user-1",
            )
            assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, verifiedRes)

            val firstGate = CustomPushNotification.applyVerificationBoundary(
                CustomPushNotificationHelper.VerificationOutcome(verifiedRes, "user-1"),
                serverUrl, "ack-legacy-1", false,
            )
            assertTrue(firstGate.shouldProceed)
            assertTrue(firstGate.shouldSendReceiptAck)

            // Exact duplicate of the verified event IS deduped.
            val dupGate = CustomPushNotification.applyVerificationBoundary(
                CustomPushNotificationHelper.VerificationOutcome(verifiedRes, "user-1"),
                serverUrl, "ack-legacy-1", false,
            )
            assertFalse(dupGate.shouldProceed)
            assertFalse(dupGate.shouldSendReceiptAck)
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun sameInstallTokenWipeUsesSignedUserIdAndRejectsStalePreviousUserWipe() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val sharedUrl = "https://chat.example.com"
            val serverKey = generateEcKeyPair()
            val serverPub = Base64.getEncoder().encodeToString(serverKey.public.encoded)

            // Same install device token is kept across logout -> relogin as a different user on the same URL.
            val sharedInstallToken = "huawei_rn-v2:IQAAA:shared-install-tok"
            val sharedInstallStoredInDb = "\"$sharedInstallToken\""

            // User A logs in, confirms token, then logs out; User B logs in on the SAME URL with the SAME install token.
            PushProviderManager.confirmServerDeviceToken(ctx, sharedUrl, sharedInstallToken, "user-A", lifecycleEpoch = 0L)
            PushProviderManager.clearConfirmedServerDeviceToken(ctx, sharedUrl, lifecycleEpoch = 1L)
            PushProviderManager.confirmServerDeviceToken(ctx, sharedUrl, sharedInstallToken, "user-B", lifecycleEpoch = 1L)

            // Queued stale session wipe for User A (validly signed by server key + SAME device_id, signed user_id="user-A")
            // MUST BE REJECTED while User B is active!
            val staleWipeForUserA = signPushJwt(
                privateKey = serverKey.private,
                ackId = "ack-wipe-userA",
                deviceId = "IQAAA:shared-install-tok",
                userId = "user-A",
            )
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, staleWipeForUserA, sharedUrl, "ack-wipe-userA", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_SESSION,
                    true, false, "10.5.0", serverPub, sharedInstallStoredInDb, "user-B",
                ),
            )

            // Valid session wipe for active User B (same install token, signed user_id="user-B") MUST BE VERIFIED.
            val validWipeForUserB = signPushJwt(
                privateKey = serverKey.private,
                ackId = "ack-wipe-userB",
                deviceId = "IQAAA:shared-install-tok",
                userId = "user-B",
            )
            val outcomeB = CustomPushNotificationHelper.evaluatePushSignatureOutcome(
                ctx, validWipeForUserB, sharedUrl, "ack-wipe-userB", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_SESSION,
                true, false, "10.5.0", serverPub, sharedInstallStoredInDb, "user-B",
            )
            assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, outcomeB.result)
            assertEquals("user-B", outcomeB.signedUserId)
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun rechecksDestructiveSessionRecipientAfterBlockingAckAndAbortsOnAccountSwitch() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val sharedUrl = "https://chat.example.com"
            val serverKey = generateEcKeyPair()
            val serverPub = Base64.getEncoder().encodeToString(serverKey.public.encoded)
            val sharedInstallToken = "huawei_rn-v2:IQAAA:shared-install-tok"
            val sharedInstallStoredInDb = "\"$sharedInstallToken\""

            // User A is active when the signed wipe arrives and passes initial verification.
            PushProviderManager.confirmServerDeviceToken(ctx, sharedUrl, sharedInstallToken, "user-A", lifecycleEpoch = 0L)
            val epochAtVerify = PushProviderManager.getServerClearEpoch(sharedUrl)
            val wipeForUserA = signPushJwt(
                privateKey = serverKey.private,
                ackId = "ack-wipe-delayed",
                deviceId = "IQAAA:shared-install-tok",
                userId = "user-A",
            )
            val outcome = CustomPushNotificationHelper.evaluatePushSignatureOutcome(
                ctx, wipeForUserA, sharedUrl, "ack-wipe-delayed", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_SESSION,
                true, false, "10.5.0", serverPub, sharedInstallStoredInDb, "user-A",
            )
            assertEquals(CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED, outcome.result)
            assertEquals("user-A", outcome.signedUserId)

            // Valid case: while User A is still active after ReceiptDelivery.send completes, dispatch proceeds.
            assertTrue(
                CustomPushNotification.isDestructiveSessionStillTarget(
                    serverUrl = sharedUrl,
                    verifiedTargetUserId = outcome.signedUserId,
                    verifiedClearEpoch = epochAtVerify,
                    currentClearEpoch = PushProviderManager.getServerClearEpoch(sharedUrl),
                    currentActiveUserId = "user-A",
                ),
            )

            // Race case 1: User A switches to User B while ReceiptDelivery.send is blocked (same epoch, user changed).
            assertFalse(
                CustomPushNotification.isDestructiveSessionStillTarget(
                    serverUrl = sharedUrl,
                    verifiedTargetUserId = outcome.signedUserId,
                    verifiedClearEpoch = epochAtVerify,
                    currentClearEpoch = epochAtVerify,
                    currentActiveUserId = "user-B",
                ),
            )

            // Race case 2: User A logs out during ReceiptDelivery.send (clear epoch advances) and User B logs in.
            PushProviderManager.clearConfirmedServerDeviceToken(ctx, sharedUrl, lifecycleEpoch = 1L)
            PushProviderManager.confirmServerDeviceToken(ctx, sharedUrl, sharedInstallToken, "user-B", lifecycleEpoch = 1L)
            assertFalse(
                CustomPushNotification.isDestructiveSessionStillTarget(
                    serverUrl = sharedUrl,
                    verifiedTargetUserId = outcome.signedUserId,
                    verifiedClearEpoch = epochAtVerify,
                    currentClearEpoch = PushProviderManager.getServerClearEpoch(sharedUrl),
                    currentActiveUserId = "user-B",
                ),
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun nativeEpochRejectsStaleQueuedConfirmAfterLogoutClear() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val url = "https://chat.example.com"

            PushProviderManager.confirmServerDeviceToken(ctx, url, "huawei_rn-v2:IQAAA:tok-1", "user-1", lifecycleEpoch = 0L)
            PushProviderManager.clearConfirmedServerDeviceToken(ctx, url, lifecycleEpoch = 1L)

            // Stale queued confirm from pre-logout epoch 0 MUST be ignored by native manager.
            PushProviderManager.confirmServerDeviceToken(ctx, url, "huawei_rn-v2:IQAAA:tok-1", "user-1", lifecycleEpoch = 0L)
            assertNull(PushProviderManager.getConfirmedServerRegistrations(ctx)[url])

            // Fresh post-logout epoch 1 confirm succeeds.
            PushProviderManager.confirmServerDeviceToken(ctx, url, "huawei_rn-v2:IQAAA:tok-2", "user-2", lifecycleEpoch = 1L)
            assertEquals(
                ConfirmedServerRegistration("huawei_rn-v2:IQAAA:tok-2", "user-2"),
                PushProviderManager.getConfirmedServerRegistrations(ctx)[url],
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun logoutAndReloginAsDifferentUserOnSameUrlRejectsPreviousAccountTokenWithoutAffectingOtherServers() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val sharedUrl = "https://chat.example.com"
            val otherUrl = "https://other.example.com"
            val sharedKey = generateEcKeyPair()
            val otherKey = generateEcKeyPair()
            val sharedPub = Base64.getEncoder().encodeToString(sharedKey.public.encoded)
            val otherPub = Base64.getEncoder().encodeToString(otherKey.public.encoded)

            // User 1 on sharedUrl and user-other on otherUrl both confirmed on Huawei.
            PushProviderManager.confirmServerDeviceToken(ctx, sharedUrl, "huawei_rn-v2:IQAAA:hms-user1", "user-1")
            PushProviderManager.confirmServerDeviceToken(ctx, otherUrl, "huawei_rn-v2:IQAAA:hms-other", "user-other")

            val newGlobalFcm = "\"android_rn-v2:fcm-user2\""

            // Case A: Defense-in-depth — even BEFORE logout cleanup runs (e.g. crash),
            // User 2 on sharedUrl MUST NOT accept User 1's signed clear/session push on hms-user1.
            val user1StaleClearSig = signPushJwt(sharedKey.private, "ack-clear-user1", "IQAAA:hms-user1")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, user1StaleClearSig, sharedUrl, "ack-clear-user1", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_CLEAR,
                    true, false, "10.5.0", sharedPub, newGlobalFcm, "user-2",
                ),
            )

            // Case B: Standard logout clears sharedUrl from SharedPreferences without touching otherUrl.
            PushProviderManager.clearConfirmedServerDeviceToken(ctx, sharedUrl)
            PushProviderManager.simulateProcessRestartForTesting()

            assertNull(PushProviderManager.getConfirmedServerRegistrations(ctx)[sharedUrl])
            assertEquals("huawei_rn-v2:IQAAA:hms-other", PushProviderManager.getConfirmedServerTokens(ctx)[otherUrl])

            // After logout + restart + User 2 relogin on sharedUrl, User 1's old push stays REJECTED.
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.REJECTED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, user1StaleClearSig, sharedUrl, "ack-clear-user1", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_CLEAR,
                    true, false, "10.5.0", sharedPub, newGlobalFcm, "user-2",
                ),
            )

            // User 2's own signed clear/badge push on fcm-user2 IS VERIFIED.
            val user2ClearSig = signPushJwt(sharedKey.private, "ack-clear-user2", "fcm-user2")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, user2ClearSig, sharedUrl, "ack-clear-user2", "android_rn", CustomPushNotificationHelper.PUSH_TYPE_CLEAR,
                    true, false, "10.5.0", sharedPub, newGlobalFcm, "user-2",
                ),
            )

            // Other server (otherUrl) was NOT cleared and still verifies its signed Huawei pushes.
            val otherSig = signPushJwt(otherKey.private, "ack-other-1", "IQAAA:hms-other")
            assertEquals(
                CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED,
                CustomPushNotificationHelper.evaluatePushSignature(
                    ctx, otherSig, otherUrl, "ack-other-1", "huawei_rn", CustomPushNotificationHelper.PUSH_TYPE_MESSAGE,
                    true, false, "10.5.0", otherPub, newGlobalFcm, "user-other",
                ),
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun tokenAcquisitionDoesNotPrematurelyConfirmAnyServerSession() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            PushProviderManager.recordAndEmitProviderToken(
                context = ctx,
                providerPrefix = "huawei_rn",
                token = "hms-token-unconfirmed",
            ) {}
            assertTrue(PushProviderManager.getConfirmedServerTokens(ctx).isEmpty())
            assertTrue(PushProviderManager.getConfirmedProviders(ctx).isEmpty())
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun serializesConcurrentTokenUpdatesSoLastEmittedMatchesCachedTokenAndMonotonicSequence() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val emitted = java.util.Collections.synchronizedList(mutableListOf<PushTokenResult>())
            val startLatch = java.util.concurrent.CountDownLatch(1)
            val threads = (1..8).map { i ->
                Thread {
                    startLatch.await()
                    repeat(20) { j ->
                        PushProviderManager.recordAndEmitProviderToken(
                            context = ctx,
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
                assertTrue(emitted[idx].sequence > emitted[idx - 1].sequence)
            }
            assertEquals(emitted.last(), PushProviderManager.peekLastTokenForTesting())
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun newerOnNewTokenAfterRegistrationReconciliationCarriesHigherSequenceThanStaleResolution() {
        PushProviderManager.resetForTesting()
        try {
            val ctx = PersistentFakeContext()
            val resolvedA = PushProviderManager.resolveRegistrationToken(
                context = ctx,
                registerStartSequence = 0L,
                result = PushTokenResult("huawei_rn", "token-A"),
            )
            val emittedC = PushProviderManager.recordAndEmitProviderToken(
                context = ctx,
                providerPrefix = "huawei_rn",
                token = "token-C",
            ) {}

            assertTrue(emittedC.sequence > resolvedA.sequence)
            assertEquals("token-C", PushProviderManager.peekLastTokenForTesting()?.token)
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun ignoresSpoofedWireDeliveryMetadataWithoutProcessNonce() {
        val spoofed = Bundle()
        val meta = PushNotificationDispatcher.consumeDeliveryMetadata(spoofed)
        assertEquals("android_rn", meta.providerPrefix)
        assertEquals("android", meta.ackPlatform)
    }
}
