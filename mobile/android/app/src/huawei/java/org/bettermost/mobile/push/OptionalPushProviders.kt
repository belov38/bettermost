package org.bettermost.mobile.push

import android.content.Context
import com.huawei.hms.aaid.HmsInstanceId
import com.huawei.hms.push.HmsMessaging

class HuaweiChannelAdapter(
    private val context: Context,
) : PushChannelAdapter {
    private val delegate = HuaweiPushProvider()

    override val providerId: String = HuaweiPushProvider.PROVIDER_PREFIX
    override val supportsAsyncEmptyToken: Boolean = true

    override fun isConfigured(): Boolean =
        HuaweiPushProvider.resolveAppId(context.applicationContext ?: context) != null

    override fun isAvailable(): Boolean =
        delegate.isAvailable(context.applicationContext ?: context)

    override fun getToken(): String? {
        val appContext = context.applicationContext ?: context
        val appId = HuaweiPushProvider.resolveAppId(appContext) ?: return null
        return HmsInstanceId.getInstance(appContext)
            .getToken(appId, HmsMessaging.DEFAULT_TOKEN_SCOPE)
            .orEmpty()
    }
}

object OptionalPushProviders {
    fun create(): List<PushProvider> = listOf(HuaweiPushProvider())

    fun createChannelAdapters(context: Context): List<PushChannelAdapter> =
        listOf(HuaweiChannelAdapter(context))

    fun isHuaweiConfigured(context: Context): Boolean =
        HuaweiPushProvider.resolveAppId(context.applicationContext ?: context) != null
}
