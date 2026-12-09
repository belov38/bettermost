package org.bettermost.mobile.push

import com.google.firebase.messaging.RemoteMessage
import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.fcm.FcmInstanceIdListenerService

/**
 * Replaces react-native-notifications' default FcmInstanceIdListenerService so
 * incoming FCM data messages and token rotations are gated against the single
 * active Android push channel.
 *
 * - In default builds (without RUSTORE_PROJECT_ID) or when FCM is active, all
 *   FCM messages and token rotations flow unchanged to the parent handler.
 * - When RuStore (or another non-FCM provider) is active, stray FCM messages
 *   are dropped before PushNotification.get(...).onReceived(), preventing
 *   duplicate notifications and premature delivery ACKs.
 */
class BettermostFcmMessagingService : FcmInstanceIdListenerService() {
    companion object {
        private const val TAG = "BettermostFcmService"
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val data = message.data
        if (!AndroidPushChannelManager.shouldAcceptFcmMessage(
                context = applicationContext,
                ackId = data["ack_id"],
                postId = data["post_id"],
                type = data["type"],
            )
        ) {
            TurboLog.d(TAG, "Ignoring FCM message (inactive provider or duplicate during handover)")
            return
        }
        super.onMessageReceived(message)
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
