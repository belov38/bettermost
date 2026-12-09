package org.bettermost.mobile.push

import android.content.Context

/**
 * Selects a single active push delivery channel per installation from an
 * ordered list of candidate providers.
 */
class PushProviderSelector(
    private val providers: List<PushProvider>,
) {
    fun selectProvider(context: Context): PushProvider? {
        for (provider in providers) {
            if (provider.isAvailable(context)) {
                return provider
            }
        }
        return null
    }

    fun isActiveProvider(context: Context, providerPrefix: String): Boolean {
        return selectProvider(context)?.providerPrefix == providerPrefix
    }
}
