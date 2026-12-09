package org.bettermost.mobile.push

import com.mattermost.turbolog.TurboLog
import ru.rustore.sdk.pushclient.messaging.exception.RuStorePushClientException
import ru.rustore.sdk.pushclient.messaging.model.RemoteMessage
import ru.rustore.sdk.pushclient.messaging.service.RuStoreMessagingService

/**
 * Receives RuStore Push SDK callbacks and forwards incoming data payloads into
 * Bettermost's unified PushNotificationDispatcher -> CustomPushNotification pipeline
 * (process-local nonce protection, channel-bound ES256 signature verification,
 * ACK delivery receipts, ID-loaded message fetching, post-validation banner
 * deduplication, grouping, inline reply, and deep links).
 */
class RuStorePushMessagingService : RuStoreMessagingService() {
    companion object {
        private const val TAG = "RuStorePushService"
        const val ACK_PLATFORM = "rustore"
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
        if (!AndroidPushChannelManager.shouldAcceptIncomingMessage(applicationContext, PushChannelCoordinator.PROVIDER_RUSTORE)) {
            TurboLog.d(TAG, "Ignoring RuStore message because no active session uses rustore_rn")
            return
        }

        val bundle = PushPayloadConverter.toBundle(data, null)
        if (bundle.isEmpty) {
            TurboLog.d(TAG, "Ignoring RuStore message with empty converted bundle")
            return
        }

        PushNotificationDispatcher.dispatch(
            context = applicationContext,
            bundle = bundle,
            providerPrefix = PushChannelCoordinator.PROVIDER_RUSTORE,
            ackPlatform = ACK_PLATFORM,
        )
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
