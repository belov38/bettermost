package org.bettermost.mobile.push

import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
    fun keepsAcceptingHuaweiMessagesDuringDelayedGmsHandoverUntilFcmConfirms() {
        var gmsAvailable = false
        val dynamicFcm = object : PushProvider {
            override val providerPrefix = "android_rn"
            override fun isAvailable(context: Context) = gmsAvailable
            override fun register(context: Context, onToken: (PushTokenResult) -> Unit, onError: (Throwable) -> Unit) = Unit
        }
        val selector = PushProviderSelector(
            listOf(
                dynamicFcm,
                FakeProvider("huawei_rn", available = true),
            ),
        )

        // Initially HMS-only: confirmed provider is huawei_rn.
        var confirmedProvider: String? = "huawei_rn"
        assertTrue(selector.shouldAcceptIncomingMessage(dummyContext, "huawei_rn", confirmedProvider))

        // GMS becomes available while the app is asleep, so priority switches to android_rn,
        // but FCM has not registered/confirmed yet — live server still sends over HMS.
        gmsAvailable = true
        assertEquals("android_rn", selector.selectProvider(dummyContext)?.providerPrefix)
        assertTrue(
            "In-flight HMS messages must still be accepted until FCM confirms handover",
            selector.shouldAcceptIncomingMessage(dummyContext, "huawei_rn", confirmedProvider),
        )

        // Once FCM actually registers and confirms, HMS messages are no longer accepted.
        confirmedProvider = "android_rn"
        assertFalse(selector.shouldAcceptIncomingMessage(dummyContext, "huawei_rn", confirmedProvider))
        assertTrue(selector.shouldAcceptIncomingMessage(dummyContext, "android_rn", confirmedProvider))
    }

    @Test
    fun serializesConcurrentTokenUpdatesSoLastEmittedMatchesCachedToken() {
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
    fun registrationCompletionDoesNotOverwriteNewerConcurrentOnNewToken() {
        PushProviderManager.resetForTesting()
        try {
            val registerStartSeq = 0L

            // Simulate HmsMessageService.onNewToken delivering token B while getToken() is in flight.
            val emitted = mutableListOf<PushTokenResult>()
            PushProviderManager.recordAndEmitProviderToken(
                context = dummyContext,
                providerPrefix = "huawei_rn",
                token = "token-B",
            ) { emitted.add(it) }

            // Stale getToken() completes later with older token A.
            val resolved = PushProviderManager.resolveRegistrationToken(
                context = dummyContext,
                registerStartSequence = registerStartSeq,
                result = PushTokenResult("huawei_rn", "token-A"),
            )

            assertEquals("token-B", resolved.token)
            assertEquals("token-B", PushProviderManager.peekLastTokenForTesting()?.token)
            assertEquals(listOf(PushTokenResult("huawei_rn", "token-B")), emitted)
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    private class FakeContext : android.content.ContextWrapper(null)
}
