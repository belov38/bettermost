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

        // Accept incoming HMS messages while any active server session is still
        // confirmed on huawei_rn or while huawei_rn is the active provider.
        // Per-server + per-channel signature verification runs in CustomPushNotification.
        if (!PushProviderManager.shouldAcceptIncomingMessage(applicationContext, HuaweiPushProvider.PROVIDER_PREFIX)) {
            TurboLog.i(TAG, "Ignoring Huawei data message because no active session uses huawei_rn")
            return
        }

        val bundle = PushPayloadConverter.toBundle(remoteMessage.dataOfMap, remoteMessage.data)
        if (bundle.isEmpty) {
            TurboLog.w(TAG, "Ignoring Huawei push message with empty data payload")
            return
        }

        PushNotificationDispatcher.dispatch(
            context = applicationContext,
            bundle = bundle,
            providerPrefix = HuaweiPushProvider.PROVIDER_PREFIX,
            ackPlatform = HuaweiPushProvider.ACK_PLATFORM,
        )
    }
}
