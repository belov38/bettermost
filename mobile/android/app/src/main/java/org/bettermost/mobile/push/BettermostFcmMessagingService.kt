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
    }

    override fun onMessageReceived(message: RemoteMessage) {
        if (!AndroidPushChannelManager.isFcmAllowedForIncoming(applicationContext)) {
            TurboLog.d(TAG, "Ignoring FCM message because another push channel is active")
            return
        }

        val bundle = message.toIntent().extras ?: Bundle()
        // Overwrite any remote-supplied internal delivery marker so signature
        // verification always binds to the actual transport that delivered it.
        bundle.putString(
            AndroidPushChannelManager.EXTRA_DELIVERY_PROVIDER,
            PushChannelCoordinator.PROVIDER_FCM,
        )

        try {
            val notification = PushNotification.get(applicationContext, bundle)
            notification?.onReceived()
        } catch (e: IPushNotification.InvalidNotificationException) {
            TurboLog.d(TAG, "FCM message handling aborted: ${e.javaClass.simpleName}")
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to process FCM push notification: ${e.javaClass.simpleName}")
        }
    }

    override fun onNewToken(token: String) {
        if (AndroidPushChannelManager.getActiveProvider(applicationContext).let {
                it != null && it != PushChannelCoordinator.PROVIDER_FCM
            }
        ) {
            TurboLog.d(TAG, "Ignoring FCM token rotation because another push channel is active")
            return
        }
        AndroidPushChannelManager.handleFcmNewToken(applicationContext, token)
        super.onNewToken(token)
    }
}
