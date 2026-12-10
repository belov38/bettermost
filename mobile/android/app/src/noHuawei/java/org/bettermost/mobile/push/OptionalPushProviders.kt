package org.bettermost.mobile.push

import android.content.Context

/**
 * Default builds omit optional non-GMS push SDKs unless explicitly configured.
 */
object OptionalPushProviders {
    fun create(): List<PushProvider> = emptyList()

    fun createChannelAdapters(@Suppress("UNUSED_PARAMETER") context: Context): List<PushChannelAdapter> = emptyList()

    fun isHuaweiConfigured(@Suppress("UNUSED_PARAMETER") context: Context): Boolean = false
}
