package org.bettermost.mobile.push

import android.os.Bundle
import com.huawei.hms.push.HmsMessageService
import com.huawei.hms.push.RemoteMessage
import com.mattermost.turbolog.TurboLog

/**
 * Receives Huawei Push Kit token updates and downlink data messages,
 * forwarding payloads into Bettermost's existing `CustomPushNotification` flow.
 */
class HuaweiPushMessagingService : HmsMessageService() {
    companion object {
        private const val TAG = "HuaweiPushMessagingService"
    }

    override fun onNewToken(token: String?) {
        super.onNewToken(token)
        handleTokenUpdate(token)
    }

    override fun onNewToken(token: String?, bundle: Bundle?) {
        super.onNewToken(token, bundle)
        handleTokenUpdate(token)
    }

    private fun handleTokenUpdate(token: String?) {
        if (token.isNullOrBlank()) {
            return
        }
        PushProviderManager.onProviderToken(
            context = applicationContext,
            providerPrefix = HuaweiPushProvider.PROVIDER_PREFIX,
            token = token,
        )
    }

    override fun onMessageReceived(remoteMessage: RemoteMessage?) {
        super.onMessageReceived(remoteMessage)
        if (remoteMessage == null) {
            return
        }

        // Accept incoming HMS messages based on the last confirmed active provider
        // so in-flight server pushes during a delayed GMS recovery handover are not
        // dropped before FCM actually registers and confirms the switch.
        if (!PushProviderManager.shouldAcceptIncomingMessage(applicationContext, HuaweiPushProvider.PROVIDER_PREFIX)) {
            TurboLog.i(TAG, "Ignoring Huawei data message because huawei_rn is not the confirmed delivery provider")
            return
        }

        val bundle = PushPayloadConverter.toBundle(remoteMessage.dataOfMap, remoteMessage.data)
        if (bundle.isEmpty) {
            TurboLog.w(TAG, "Ignoring Huawei push message with empty data payload")
            return
        }

        PushNotificationDispatcher.dispatch(applicationContext, bundle, HuaweiPushProvider.ACK_PLATFORM)
    }
}
