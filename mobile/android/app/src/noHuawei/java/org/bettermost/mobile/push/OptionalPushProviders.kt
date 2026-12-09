package org.bettermost.mobile.push

/**
 * Default builds omit optional non-GMS push SDKs unless explicitly configured.
 */
object OptionalPushProviders {
    fun create(): List<PushProvider> = emptyList()
}
