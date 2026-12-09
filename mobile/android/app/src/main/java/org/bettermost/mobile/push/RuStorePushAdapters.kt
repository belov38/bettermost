package org.bettermost.mobile.push

import android.app.Application
import android.content.Context
import android.os.Bundle
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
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

class FcmChannelAdapter(
    private val context: Context,
) : PushChannelAdapter {
    override val providerId: String = PushChannelCoordinator.PROVIDER_FCM

    override fun isConfigured(): Boolean = try {
        FirebaseApp.getApps(context).isNotEmpty()
    } catch (_: Exception) {
        false
    }

    override fun isAvailable(): Boolean = try {
        GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS
    } catch (_: Exception) {
        false
    }

    override fun getToken(): String? {
        return Tasks.await(FirebaseMessaging.getInstance().token, 15, TimeUnit.SECONDS)
    }

    override fun deleteToken() {
        Tasks.await(FirebaseMessaging.getInstance().deleteToken(), 10, TimeUnit.SECONDS)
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

class SharedPreferencesPushChannelStorage(
    context: Context,
) : PushChannelStorage {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun getActiveProvider(): String? = prefs.getString(KEY_ACTIVE_PROVIDER, null)

    override fun getActiveToken(): String? = prefs.getString(KEY_ACTIVE_TOKEN, null)

    override fun saveActiveRegistration(providerId: String, token: String) {
        prefs.edit()
            .putString(KEY_ACTIVE_PROVIDER, providerId)
            .putString(KEY_ACTIVE_TOKEN, token)
            .apply()
    }

    companion object {
        private const val PREFS_NAME = "bettermost_push_channel"
        private const val KEY_ACTIVE_PROVIDER = "active_provider"
        private const val KEY_ACTIVE_TOKEN = "active_token"
    }
}

private object TurboLogPushChannelLogger : PushChannelLogger {
    private const val TAG = "AndroidPushChannel"

    override fun debug(message: String) {
        TurboLog.d(TAG, message)
    }

    override fun warn(message: String) {
        TurboLog.w(TAG, message)
    }
}

object AndroidPushChannelManager {
    const val EVENT_TOKEN_UPDATED = "AndroidPushTokenUpdated"
    private const val TAG = "AndroidPushChannel"

    @Volatile
    private var coordinator: PushChannelCoordinator? = null

    private fun getCoordinator(context: Context): PushChannelCoordinator {
        val existing = coordinator
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val current = coordinator
            if (current != null) {
                return current
            }
            val appContext = context.applicationContext
            val created = PushChannelCoordinator(
                adapters = listOf(
                    FcmChannelAdapter(appContext),
                    RuStoreChannelAdapter(),
                ),
                storage = SharedPreferencesPushChannelStorage(appContext),
                logger = TurboLogPushChannelLogger,
            )
            coordinator = created
            return created
        }
    }

    fun isInstalledFromRuStore(context: Context): Boolean = try {
        val appContext = context.applicationContext
        val installSource = appContext.packageManager.getInstallSourceInfo(appContext.packageName)
        installSource.installingPackageName == PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE
    } catch (_: Exception) {
        false
    }

    fun register(context: Context): PushRegistration? {
        val preferRuStore = RuStorePushInitializer.isProjectConfigured() && isInstalledFromRuStore(context)
        return getCoordinator(context).register(preferRuStore = preferRuStore)
    }

    fun getActiveProvider(context: Context): String? =
        getCoordinator(context).getActiveProvider()

    fun shouldAcceptRuStoreMessage(context: Context): Boolean =
        getCoordinator(context).shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_RUSTORE)

    fun handleRuStoreNewToken(context: Context, token: String) {
        val registration = getCoordinator(context).onProviderTokenRotated(
            providerId = PushChannelCoordinator.PROVIDER_RUSTORE,
            rawToken = token,
        ) ?: return

        emitTokenUpdatedToJS(context, registration)
    }

    fun toNotificationBundle(data: Map<String, String>): Bundle {
        val bundle = Bundle(data.size)
        for ((key, value) in data) {
            bundle.putString(key, value)
        }
        return bundle
    }

    private fun emitTokenUpdatedToJS(context: Context, registration: PushRegistration) {
        try {
            val reactApp = context.applicationContext as? ReactApplication ?: return
            val reactContext: ReactContext = reactApp.reactHost?.currentReactContext ?: return
            if (!reactContext.hasActiveReactInstance()) {
                return
            }
            val payload = Arguments.createMap().apply {
                putString("provider", registration.provider)
                putString("deviceToken", registration.token)
            }
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_TOKEN_UPDATED, payload)
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to emit AndroidPushTokenUpdated to JS: ${e.javaClass.simpleName}")
        }
    }
}
