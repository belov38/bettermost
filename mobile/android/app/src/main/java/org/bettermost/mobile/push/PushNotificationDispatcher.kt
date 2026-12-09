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

    fun dispatch(context: Context, bundle: Bundle) {
        if (bundle.isEmpty) {
            TurboLog.w(TAG, "Ignoring empty push payload")
            return
        }
        try {
            val notification = PushNotification.get(context.applicationContext, bundle)
            notification.onReceived()
        } catch (e: Exception) {
            TurboLog.e(TAG, "Failed to dispatch push notification: ${e.message}")
        }
    }
}
