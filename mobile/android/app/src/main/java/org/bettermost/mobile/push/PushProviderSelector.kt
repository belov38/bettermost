package org.bettermost.mobile.push

import android.content.Context

/**
 * Selects a single active push delivery channel per installation from an
 * ordered list of candidate providers and decides whether incoming push
 * messages for a provider should be accepted (preserving delivery during
 * delayed provider handover until the new provider confirms registration).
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

    fun shouldAcceptIncomingMessage(
        context: Context,
        providerPrefix: String,
        confirmedProvider: String?,
    ): Boolean {
        if (!confirmedProvider.isNullOrBlank()) {
            return confirmedProvider == providerPrefix
        }
        return isActiveProvider(context, providerPrefix)
    }
}
