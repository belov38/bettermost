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

    /**
     * Accepts incoming messages on [providerPrefix] if ANY active server session
     * is still confirmed on [providerPrefix] (preserving delivery for offline /
     * partially migrated sessions) OR if [providerPrefix] is the current active
     * provider (accepting pushes for sessions mid-migration before HTTP 200).
     * Per-server and per-channel signature verification in
     * `CustomPushNotificationHelper` enforces exact session authorization.
     */
    fun shouldAcceptIncomingMessage(
        context: Context,
        providerPrefix: String,
        confirmedProviders: Collection<String>,
    ): Boolean {
        if (confirmedProviders.contains(providerPrefix)) {
            return true
        }
        return isActiveProvider(context, providerPrefix)
    }
}
