package org.bettermost.mobile.push

import android.app.Application
import com.mattermost.turbolog.TurboLog
import org.bettermost.mobile.BuildConfig
import ru.rustore.sdk.core.feature.model.FeatureAvailabilityResult
import ru.rustore.sdk.pushclient.RuStorePushClient
import java.util.concurrent.TimeUnit

object RuStorePushInitializer {
    private const val TAG = "RuStorePush"

    fun isProjectConfigured(): Boolean = BuildConfig.RUSTORE_PROJECT_ID.isNotBlank()

    /**
     * Initializes RuStorePushClient only when RUSTORE_PROJECT_ID was supplied at
     * build time. Uses the SDK's default logcat logger rather than TurboLog so
     * SDK internals cannot leak push tokens into exportable logs or Sentry.
     */
    fun initIfConfigured(application: Application): Boolean {
        val projectId = BuildConfig.RUSTORE_PROJECT_ID.trim()
        if (projectId.isEmpty()) {
            return false
        }
        if (!RuStorePushClient.isInitialized) {
            try {
                RuStorePushClient.init(application, projectId)
                TurboLog.i(TAG, "RuStorePushClient initialized")
            } catch (e: Exception) {
                TurboLog.w(TAG, "Failed to initialize RuStorePushClient: ${e.javaClass.simpleName}")
                return false
            }
        }
        return true
    }
}

class RuStoreChannelAdapter : PushChannelAdapter {
    override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE

    override fun isConfigured(): Boolean =
        RuStorePushInitializer.isProjectConfigured() && RuStorePushClient.isInitialized

    override fun isAvailable(): Boolean {
        if (!isConfigured()) {
            return false
        }
        val result = RuStorePushClient.checkPushAvailability().await(10, TimeUnit.SECONDS)
        return result is FeatureAvailabilityResult.Available
    }

    override fun getToken(): String? {
        if (!isConfigured()) {
            return null
        }
        return RuStorePushClient.getToken().await(15, TimeUnit.SECONDS)
    }

    override fun deleteToken() {
        if (!isConfigured()) {
            return
        }
        RuStorePushClient.deleteToken().await(10, TimeUnit.SECONDS)
    }
}
