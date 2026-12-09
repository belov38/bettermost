package org.bettermost.mobile.push

object OptionalPushProviders {
    fun create(): List<PushProvider> = listOf(HuaweiPushProvider())
}
