package org.bettermost.mobile.push

import android.content.Context
import android.os.Bundle
import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.core.notification.PushNotification
import java.util.UUID

data class PushDeliveryMetadata(
    val providerPrefix: String,
    val ackPlatform: String,
)

/**
 * Feeds provider-agnostic data-message bundles into Bettermost's existing
 * `CustomPushNotification` pipeline (signature verification, dedupe, ACK,
 * ID-loaded hydration, notification rendering, and deep-link intents).
 */
object PushNotificationDispatcher {
    private const val TAG = "PushNotificationDispatcher"
    private const val EXTRA_DELIVERY_NONCE = "bettermost_delivery_nonce"
    private const val EXTRA_DELIVERY_PROVIDER = "bettermost_delivery_provider"
    const val EXTRA_ACK_PLATFORM = "bettermost_ack_platform"

    private val processNonce: String = UUID.randomUUID().toString()

    fun dispatch(
        context: Context,
        bundle: Bundle,
        providerPrefix: String,
        ackPlatform: String? = null,
    ) {
        if (bundle.isEmpty) {
            TurboLog.w(TAG, "Ignoring empty push payload")
            return
        }
        // Attach a process-local nonce alongside the local delivery channel and
        // ACK platform so wire payloads (e.g. over FCM) cannot spoof them.
        bundle.putString(EXTRA_DELIVERY_NONCE, processNonce)
        bundle.putString(EXTRA_DELIVERY_PROVIDER, providerPrefix)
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

    /**
     * Extracts and strips internal local delivery metadata from [bundle].
     * Any bundle without the valid process-local nonce is treated as a standard
     * FCM (`android_rn` / `android`) delivery.
     */
    fun consumeDeliveryMetadata(bundle: Bundle): PushDeliveryMetadata {
        val nonceMatches = bundle.getString(EXTRA_DELIVERY_NONCE) == processNonce
        val provider = if (nonceMatches) {
            bundle.getString(EXTRA_DELIVERY_PROVIDER)?.takeIf { it.isNotBlank() }
                ?: FcmPushProvider.PROVIDER_PREFIX
        } else {
            FcmPushProvider.PROVIDER_PREFIX
        }
        val ackPlatform = if (nonceMatches) {
            bundle.getString(EXTRA_ACK_PLATFORM)?.takeIf { it.isNotBlank() } ?: "android"
        } else {
            "android"
        }

        bundle.remove(EXTRA_DELIVERY_NONCE)
        bundle.remove(EXTRA_DELIVERY_PROVIDER)
        bundle.remove(EXTRA_ACK_PLATFORM)

        return PushDeliveryMetadata(providerPrefix = provider, ackPlatform = ackPlatform)
    }
}
