package org.bettermost.mobile.push

import android.content.Context

data class PushTokenResult(
    val provider: String,
    val token: String,
    val sequence: Long = 0L,
    val generation: Long = 0L,
)

data class ParsedPushToken(
    val provider: String,
    val rawToken: String,
)

object PushTokenFormat {
    /**
     * Parses a Bettermost/Mattermost device ID such as `huawei_rn-v2:IQAAA:tok`
     * or WatermelonDB's JSON-quoted `"android_rn-v2:fcm-tok"` into its base
     * provider prefix (without `-vN`) and raw provider token (preserving colons).
     */
    @JvmStatic
    fun parse(stored: String?): ParsedPushToken? {
        if (stored.isNullOrBlank()) {
            return null
        }
        var normalized = stored.trim()
        if (normalized.length >= 2 && normalized.startsWith("\"") && normalized.endsWith("\"")) {
            normalized = normalized.substring(1, normalized.length - 1)
        }
        val colonIdx = normalized.indexOf(':')
        if (colonIdx <= 0 || colonIdx >= normalized.length - 1) {
            return null
        }
        var platform = normalized.substring(0, colonIdx)
        val rawToken = normalized.substring(colonIdx + 1)
        if (rawToken.isBlank()) {
            return null
        }
        val versionIdx = platform.lastIndexOf("-v")
        if (versionIdx > 0 && platform.substring(versionIdx + 2).all { it.isDigit() }) {
            platform = platform.substring(0, versionIdx)
        }
        if (platform.isBlank()) {
            return null
        }
        return ParsedPushToken(provider = platform, rawToken = rawToken)
    }
}

/**
 * Extension point for Android push notification delivery providers
 * (e.g. FCM `android_rn`, Huawei Push Kit `huawei_rn`).
 */
interface PushProvider {
    /** Provider prefix encoded into Mattermost session device IDs (without `-v2`). */
    val providerPrefix: String

    /** Returns true when this provider is configured and usable on the current device. */
    fun isAvailable(context: Context): Boolean

    /**
     * Requests a push registration token asynchronously.
     * Passing an empty token to [onToken] indicates the provider will deliver
     * the token asynchronously via its messaging service callback (e.g. `onNewToken`).
     */
    fun register(
        context: Context,
        onToken: (PushTokenResult) -> Unit,
        onError: (Throwable) -> Unit,
    )
}
