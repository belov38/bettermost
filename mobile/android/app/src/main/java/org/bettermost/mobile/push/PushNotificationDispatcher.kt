package org.bettermost.mobile.push

import android.content.Context
import android.os.Bundle
import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.core.notification.PushNotification

/**
 * Feeds provider-agnostic data-message bundles into Bettermost's existing
 * `CustomPushNotification` pipeline (ACK, ID-loaded hydration, signature
 * verification, notification rendering, and deep-link intents).
 */
object PushNotificationDispatcher {
    private const val TAG = "PushNotificationDispatcher"
    const val EXTRA_ACK_PLATFORM = "bettermost_ack_platform"

    fun dispatch(context: Context, bundle: Bundle, ackPlatform: String? = null) {
        if (bundle.isEmpty) {
            TurboLog.w(TAG, "Ignoring empty push payload")
            return
        }
        // Always set or strip the internal ack platform key locally so remote
        // payloads cannot spoof it.
        if (!ackPlatform.isNullOrBlank()) {
            bundle.putString(EXTRA_ACK_PLATFORM, ackPlatform)
        } else {
            bundle.remove(EXTRA_ACK_PLATFORM)
        }
        try {
            val notification = PushNotification.get(context.applicationContext, bundle)
            notification.onReceived()
        } catch (e: Exception) {
            TurboLog.e(TAG, "Failed to dispatch push notification: ${e.message}")
        }
    }
}
