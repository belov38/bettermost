package org.bettermost.mobile

import android.app.PendingIntent
import android.content.Context
import android.os.Bundle
import androidx.core.app.NotificationCompat
import com.mattermost.helpers.CustomPushNotificationHelper
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.Network
import com.mattermost.helpers.PushNotificationDataHelper
import com.mattermost.helpers.database_extension.getServerUrlForIdentifier
import com.mattermost.rnutils.helpers.NotificationHelper
import com.mattermost.turbolog.TurboLog
import com.wix.reactnativenotifications.Defs.NOTIFICATION_RECEIVED_EVENT_NAME
import com.wix.reactnativenotifications.core.AppLaunchHelper
import com.wix.reactnativenotifications.core.AppLifecycleFacade
import com.wix.reactnativenotifications.core.JsIOHelper
import com.wix.reactnativenotifications.core.NotificationIntentAdapter
import com.wix.reactnativenotifications.core.notification.PushNotification
import kotlinx.coroutines.DelicateCoroutinesApi
import kotlinx.coroutines.GlobalScope
import kotlinx.coroutines.launch
import org.bettermost.mobile.push.AndroidPushChannelManager
import org.bettermost.mobile.push.PushNotificationDispatcher
import org.bettermost.mobile.push.PushProviderManager

class CustomPushNotification(
        context: Context,
        bundle: Bundle,
        appLifecycleFacade: AppLifecycleFacade,
        appLaunchHelper: AppLaunchHelper,
        jsIoHelper: JsIOHelper
) : PushNotification(context, bundle, appLifecycleFacade, appLaunchHelper, jsIoHelper) {
    private val dataHelper = PushNotificationDataHelper(context)

    init {
        try {
            DatabaseHelper.instance?.init(context)
            NotificationHelper.cleanNotificationPreferencesIfNeeded(context)
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    @OptIn(DelicateCoroutinesApi::class)
    override fun onReceived() {
        val initialData = mNotificationProps.asBundle()
        val delivery = PushNotificationDispatcher.consumeDeliveryMetadata(initialData)
        // Always strip any untrusted wire value before verification so remote
        // payloads can never forge the locally verified session recipient.
        initialData.remove(EXTRA_VERIFIED_SESSION_USER_ID)
        mNotificationProps = createProps(initialData)

        val type = initialData.getString("type")
        val ackId = initialData.getString("ack_id")
        val postId = initialData.getString("post_id")
        val channelId = initialData.getString("channel_id")
        val signature = initialData.getString("signature")
        val isIdLoaded = initialData.getString("id_loaded") == "true"
        val notificationId = NotificationHelper.getNotificationId(initialData)
        val serverUrl = addServerUrlToBundle(initialData)
        Network.init(mContext)

        GlobalScope.launch {
            try {
                handlePushNotificationInCoroutine(
                    serverUrl,
                    type,
                    channelId,
                    ackId,
                    isIdLoaded,
                    notificationId,
                    postId,
                    signature,
                    delivery.providerPrefix,
                    delivery.ackPlatform,
                )
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    companion object {
        const val EXTRA_VERIFIED_SESSION_USER_ID = "bettermost_verified_session_user_id"

        internal data class DeliveryGateDecision(
            val shouldProceed: Boolean,
            val shouldSendReceiptAck: Boolean,
        )

        /**
         * Exact production boundary between signature verification, trusted
         * dedupe, and receipt ACK:
         * - REJECTED -> drop immediately (no dedupe, no ACK, no display).
         * - VERIFIED -> dedupe by (serverUrl, userId, ackId); send ACK + display.
         * - LEGACY_UNSIGNED_COMPAT -> never poison trusted dedupe; only call
         *   ReceiptDelivery when ID-loaded hydration is needed.
         */
        internal fun applyVerificationBoundary(
            outcome: CustomPushNotificationHelper.VerificationOutcome,
            serverUrl: String?,
            ackId: String?,
            isIdLoaded: Boolean,
        ): DeliveryGateDecision {
            if (outcome.result == CustomPushNotificationHelper.SignatureVerificationResult.REJECTED) {
                return DeliveryGateDecision(shouldProceed = false, shouldSendReceiptAck = false)
            }
            val isVerified = outcome.result == CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED
            if (isVerified && !PushProviderManager.markTrustedNotificationSeen(serverUrl, ackId, outcome.currentUserId)) {
                return DeliveryGateDecision(shouldProceed = false, shouldSendReceiptAck = false)
            }
            val shouldAck = ackId != null && serverUrl != null && (isVerified || isIdLoaded)
            return DeliveryGateDecision(shouldProceed = true, shouldSendReceiptAck = shouldAck)
        }

        /**
         * Re-validates after blocking network work (e.g. ReceiptDelivery.send)
         * that a destructive session/wipe notification still targets the active
         * session on [serverUrl] and that no logout/account switch occurred in
         * between verification and dispatch.
         */
        internal fun isDestructiveSessionStillTarget(
            serverUrl: String?,
            verifiedTargetUserId: String?,
            verifiedClearEpoch: Long,
            currentClearEpoch: Long,
            currentActiveUserId: String?,
        ): Boolean {
            if (serverUrl.isNullOrBlank() || verifiedTargetUserId.isNullOrBlank()) {
                return false
            }
            if (currentClearEpoch != verifiedClearEpoch) {
                return false
            }
            return !currentActiveUserId.isNullOrBlank() && currentActiveUserId == verifiedTargetUserId
        }

        /**
         * Production verification -> receipt ACK -> post-ACK session recipient
         * revalidation -> dispatch pipeline. Extracted so unit tests exercise
         * the exact ACK-to-dispatch control flow with injectable callbacks.
         */
        internal suspend fun executeVerifiedDeliveryPipeline(
            outcome: CustomPushNotificationHelper.VerificationOutcome,
            serverUrl: String?,
            type: String?,
            ackId: String?,
            isIdLoaded: Boolean,
            verifiedClearEpoch: Long,
            onSendReceiptAck: suspend () -> Bundle?,
            onMergeIdLoadedBundle: (Bundle) -> Unit,
            queryActiveUserId: () -> String?,
            onStampVerifiedSessionUserId: (String) -> Unit,
            onDispatch: suspend () -> Unit,
            shouldSuppressVerifiedBanner: (() -> Boolean)? = null,
        ): Boolean {
            val decision = applyVerificationBoundary(outcome, serverUrl, ackId, isIdLoaded)
            if (!decision.shouldProceed) {
                return false
            }

            if (decision.shouldSendReceiptAck && ackId != null && serverUrl != null) {
                val response = onSendReceiptAck()
                if (isIdLoaded && response != null) {
                    onMergeIdLoadedBundle(response)
                }
            }

            // Cross-channel persistent banner dedupe (by serverUrl + verifiedUserId + postId)
            // runs strictly AFTER cryptographic signature verification and ID-loaded hydration,
            // ONLY for user-visible message banners, so the same post delivered across two
            // temporarily accepted handover channels with different ack_ids renders once,
            // while clear/session pushes and unsigned compat are never collapsed or poisoned.
            if (
                outcome.result == CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED &&
                type == CustomPushNotificationHelper.PUSH_TYPE_MESSAGE &&
                shouldSuppressVerifiedBanner?.invoke() == true
            ) {
                return false
            }

            if (type == CustomPushNotificationHelper.PUSH_TYPE_SESSION) {
                // Only trust the cryptographically signed JWT `user_id` claim;
                // never fall back to the local active user ID.
                val verifiedTargetUserId = outcome.signedUserId?.takeIf { it.isNotBlank() }
                val currentClearEpoch = PushProviderManager.getServerClearEpoch(serverUrl)
                val currentActiveUserId = queryActiveUserId()
                if (!isDestructiveSessionStillTarget(serverUrl, verifiedTargetUserId, verifiedClearEpoch, currentClearEpoch, currentActiveUserId)) {
                    return false
                }
                onStampVerifiedSessionUserId(verifiedTargetUserId!!)
            }

            onDispatch()
            return true
        }
    }

    private suspend fun handlePushNotificationInCoroutine(
            serverUrl: String?,
            type: String?,
            channelId: String?,
            ackId: String?,
            isIdLoaded: Boolean,
            notificationId: Int,
            postId: String?,
            signature: String?,
            deliveryProvider: String,
            ackPlatform: String
    ) {
        val verifiedClearEpoch = PushProviderManager.getServerClearEpoch(serverUrl)
        val outcome = CustomPushNotificationHelper.verifySignatureWithOutcome(mContext, signature, serverUrl, ackId, deliveryProvider, type)
        val delivered = executeVerifiedDeliveryPipeline(
            outcome = outcome,
            serverUrl = serverUrl,
            type = type,
            ackId = ackId,
            isIdLoaded = isIdLoaded,
            verifiedClearEpoch = verifiedClearEpoch,
            onSendReceiptAck = {
                ReceiptDelivery.send(ackId!!, serverUrl!!, postId, type, isIdLoaded, ackPlatform)
            },
            onMergeIdLoadedBundle = { response ->
                val current = mNotificationProps.asBundle()
                if (!current.containsKey("server_url") && serverUrl != null) {
                    response.putString("server_url", serverUrl)
                }
                current.putAll(response)
                mNotificationProps = createProps(current)
            },
            queryActiveUserId = {
                CustomPushNotificationHelper.queryCurrentActiveUserId(mContext, serverUrl)
            },
            onStampVerifiedSessionUserId = { verifiedTargetUserId ->
                val current = mNotificationProps.asBundle()
                current.putString(EXTRA_VERIFIED_SESSION_USER_ID, verifiedTargetUserId)
                mNotificationProps = createProps(current)
            },
            onDispatch = {
                finishProcessingNotification(
                    serverUrl = serverUrl,
                    type = type,
                    channelId = channelId,
                    notificationId = notificationId,
                    shouldPostVerifiedNativeBanner = if (outcome.result == CustomPushNotificationHelper.SignatureVerificationResult.VERIFIED) {
                        {
                            val resolvedPostId = mNotificationProps.asBundle().getString("post_id") ?: postId
                            val userScope = outcome.signedUserId?.takeIf { it.isNotBlank() }
                                ?: outcome.currentUserId?.takeIf { it.isNotBlank() }
                            AndroidPushChannelManager.getVerifiedBannerDeduplicator(mContext).shouldDisplayBanner(
                                type = type,
                                serverScope = serverUrl,
                                userScope = userScope,
                                postId = resolvedPostId,
                            )
                        }
                    } else {
                        null
                    },
                )
            },
            shouldSuppressVerifiedBanner = { false },
        )
        if (!delivered) {
            TurboLog.i(
                "Mattermost Notifications Signature verification",
                "Notification skipped (result=${outcome.result}, type=$type)",
            )
        }
    }

    override fun onOpened() {
        mNotificationProps?.let {
            digestNotification()
            NotificationHelper.clearChannelOrThreadNotifications(mContext, it.asBundle())
        }
    }

    private suspend fun finishProcessingNotification(
        serverUrl: String?,
        type: String?,
        channelId: String?,
        notificationId: Int,
        shouldPostVerifiedNativeBanner: (() -> Boolean)? = null,
    ) {
        val isReactInit = mAppLifecycleFacade.isReactInitialized()
        val bundle = mNotificationProps.asBundle()
        val currentActivityName = mAppLifecycleFacade.runningReactContext?.currentActivity?.componentName?.className ?: ""
        val isAppVisible = mAppLifecycleFacade.isAppVisible()
        val isMainActivity = currentActivityName.contains("MainActivity")
        TurboLog.i("CustomPushNotification", currentActivityName)

        when (type) {
            CustomPushNotificationHelper.PUSH_TYPE_MESSAGE -> {
                if (!isAppVisible || !isMainActivity) {
                    // Reserve the verified cross-channel banner dedupe key ONLY on the native
                    // banner posting path (never when MainActivity is visible and skips posting).
                    if (shouldPostVerifiedNativeBanner != null && !shouldPostVerifiedNativeBanner()) {
                        TurboLog.i("CustomPushNotification", "Suppressed duplicate verified native banner")
                        return
                    }
                    val createSummary = channelId?.let {
                        serverUrl?.let {
                            val notificationResult = dataHelper.fetchAndStoreDataForPushNotification(bundle, isReactInit)
                            notificationResult?.let { result ->
                                bundle.putBundle("data", result)
                                mNotificationProps = createProps(bundle)
                            }
                        }

                        NotificationHelper.addNotificationToPreferences(mContext, notificationId, bundle)
                    } ?: true
                    
                    buildNotification(notificationId, createSummary)
                }
            }
            CustomPushNotificationHelper.PUSH_TYPE_SESSION -> {
                val message = bundle.getString("message") ?: bundle.getString("body")
                if (!message.isNullOrEmpty() && (!isAppVisible || !isMainActivity)) {
                    buildNotification(notificationId, false)
                }
            }
            CustomPushNotificationHelper.PUSH_TYPE_CLEAR -> NotificationHelper.clearChannelOrThreadNotifications(mContext, bundle)
        }

        if (isReactInit) {
            notifyReceivedToJS()
        }
    }

    private fun buildNotification(notificationId: Int, createSummary: Boolean) {
        val pendingIntent = NotificationIntentAdapter.createPendingNotificationIntent(mContext, mNotificationProps)
        val notification = buildNotification(pendingIntent)
        if (createSummary) {
            val summary = getNotificationSummaryBuilder(pendingIntent).build()
            super.postNotification(summary, notificationId + 1)
        }
        super.postNotification(notification, notificationId)
    }

    override fun getNotificationBuilder(intent: PendingIntent): NotificationCompat.Builder {
        val bundle = mNotificationProps.asBundle()
        return CustomPushNotificationHelper.createNotificationBuilder(mContext, intent, bundle, false)
    }

    private fun getNotificationSummaryBuilder(intent: PendingIntent): NotificationCompat.Builder {
        val bundle = mNotificationProps.asBundle()
        return CustomPushNotificationHelper.createNotificationBuilder(mContext, intent, bundle, true)
    }

    private fun notifyReceivedToJS() {
        mJsIOHelper.sendEventToJS(NOTIFICATION_RECEIVED_EVENT_NAME, mNotificationProps.asBundle(), mAppLifecycleFacade.runningReactContext)
    }

    private fun addServerUrlToBundle(bundle: Bundle): String? {
        val dbHelper = DatabaseHelper.instance
        val serverId = bundle.getString("server_id")
        var serverUrl: String? = null

        dbHelper?.let {
            serverUrl = if (serverId == null) {
                it.onlyServerUrl
            } else {
                it.getServerUrlForIdentifier(serverId)
            }

            if (!serverUrl.isNullOrEmpty()) {
                bundle.putString("server_url", serverUrl)
                mNotificationProps = createProps(bundle)
            }
        }
        return serverUrl
    }
}
