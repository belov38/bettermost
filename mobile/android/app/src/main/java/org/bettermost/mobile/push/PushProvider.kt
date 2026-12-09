package org.bettermost.mobile.push

import android.content.Context

data class PushTokenResult(
    val provider: String,
    val token: String,
)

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
