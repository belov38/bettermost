package org.bettermost.mobile.push

import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.core.notification.PushNotification
import ru.rustore.sdk.pushclient.messaging.exception.RuStorePushClientException
import ru.rustore.sdk.pushclient.messaging.model.RemoteMessage
import ru.rustore.sdk.pushclient.messaging.service.RuStoreMessagingService

/**
 * Receives RuStore Push SDK callbacks and forwards incoming data payloads into
 * Bettermost's existing CustomPushNotification pipeline (via PushNotification.get),
 * preserving channel-bound ES256 signature verification, ACK delivery receipts,
 * ID-loaded message fetching, post-validation banner deduplication, grouping,
 * inline reply, and deep links.
 */
class RuStorePushMessagingService : RuStoreMessagingService() {
    companion object {
        private const val TAG = "RuStorePushService"
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        if (!RuStorePushInitializer.isProjectConfigured()) {
            return
        }
        AndroidPushChannelManager.handleRuStoreNewToken(applicationContext, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        if (!RuStorePushInitializer.isProjectConfigured()) {
            return
        }
        val data = message.data
        if (data.isEmpty()) {
            TurboLog.d(TAG, "Ignoring RuStore message with empty data payload")
            return
        }
        if (!AndroidPushChannelManager.isRuStoreAllowedForIncoming(applicationContext)) {
            TurboLog.d(TAG, "Ignoring RuStore message because another push channel is active")
            return
        }

        try {
            val bundle = AndroidPushChannelManager.toNotificationBundle(
                data = data,
                deliveryProvider = PushChannelCoordinator.PROVIDER_RUSTORE,
            )
            val notification = PushNotification.get(applicationContext, bundle)
            notification?.onReceived()
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to process RuStore push notification: ${e.javaClass.simpleName}")
        }
    }

    override fun onDeletedMessages() {
        super.onDeletedMessages()
        TurboLog.d(TAG, "RuStore push messages deleted on server")
    }

    override fun onError(errors: List<RuStorePushClientException>) {
        super.onError(errors)
        if (errors.isEmpty()) {
            return
        }
        val summary = errors.joinToString(",") { "${it.javaClass.simpleName}(critical=${it.isCritical})" }
        TurboLog.w(TAG, "RuStore Push SDK reported errors: $summary")
    }
}
