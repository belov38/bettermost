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

    private class FakeContext : android.content.ContextWrapper(null)
}
