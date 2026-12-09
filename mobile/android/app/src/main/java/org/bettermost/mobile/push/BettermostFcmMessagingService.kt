package org.bettermost.mobile.push

import android.os.Bundle
import com.google.firebase.messaging.RemoteMessage
import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.core.notification.IPushNotification
import com.wix.reactnativenotifications.core.notification.PushNotification
import com.wix.reactnativenotifications.fcm.FcmInstanceIdListenerService

/**
 * Replaces react-native-notifications' default FcmInstanceIdListenerService so
 * incoming FCM data messages and token rotations are gated against the active
 * Android push channel and tagged with their delivery provider for strict
 * channel-bound ES256 signature verification.
 *
 * Deduplication is intentionally NOT performed here before signature
 * verification; CustomPushNotification deduplicates verified user banners only
 * after verifying the signature bound to this channel.
 */
class BettermostFcmMessagingService : FcmInstanceIdListenerService() {
    companion object {
        private const val TAG = "BettermostFcmService"

        /**
         * Always forwards incoming FCM token callbacks to the coordinator so in-flight
         * RuStore -> FCM candidate selection never loses a valid rotation callback, while
         * only forwarding to the legacy react-native-notifications superclass when the
         * coordinator confirmed FCM accepted the rotation as active (suppressing legacy
         * side effects for inactive or not-yet-committed candidate callbacks).
         */
        internal fun dispatchFcmNewToken(
            token: String,
            forwardToCoordinator: (String) -> Boolean,
            forwardToLegacySuper: (String) -> Unit,
        ): Boolean {
            val handledAsActive = forwardToCoordinator(token)
            if (handledAsActive) {
                forwardToLegacySuper(token)
            }
            return handledAsActive
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        if (!AndroidPushChannelManager.shouldAcceptIncomingMessage(applicationContext, PushChannelCoordinator.PROVIDER_FCM)) {
            TurboLog.d(TAG, "Ignoring FCM message because no active session uses android_rn")
            return
        }

        val bundle = message.toIntent().extras ?: Bundle()
        PushNotificationDispatcher.dispatch(
            context = applicationContext,
            bundle = bundle,
            providerPrefix = PushChannelCoordinator.PROVIDER_FCM,
            ackPlatform = "android",
        )
    }

    override fun onNewToken(token: String) {
        val handledAsActive = dispatchFcmNewToken(
            token = token,
            forwardToCoordinator = { AndroidPushChannelManager.handleFcmNewToken(applicationContext, it) },
            forwardToLegacySuper = { super.onNewToken(it) },
        )
        if (!handledAsActive) {
            TurboLog.d(TAG, "Suppressed legacy FCM onNewToken side effects (buffered for candidate or inactive provider)")
        }
    }
}
