package org.bettermost.mobile.push

import android.content.Context
import android.os.Bundle
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.database_extension.updateDeviceToken
import com.mattermost.turbolog.TurboLog
import java.util.concurrent.TimeUnit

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

class SharedPreferencesPushChannelStorage(
    context: Context,
) : PushChannelStorage, PendingSyncStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun getActiveProvider(): String? = prefs.getString(KEY_ACTIVE_PROVIDER, null)

    override fun getActiveToken(): String? = prefs.getString(KEY_ACTIVE_TOKEN, null)

    override fun saveActiveRegistration(providerId: String, token: String) {
        val prefixed = formatPrefixedToken(providerId, token)
        val editor = prefs.edit()
            .putString(KEY_ACTIVE_PROVIDER, providerId)
            .putString(KEY_ACTIVE_TOKEN, token)
        if (prefs.getString(KEY_SYNCED_TOKEN, null) != prefixed) {
            editor
                .putString(KEY_SYNCED_TOKEN, prefixed)
                .putStringSet(KEY_SYNCED_SERVERS, emptySet())
        }
        editor.apply()
    }

    override fun getLatestPrefixedToken(): String? {
        val provider = getActiveProvider()?.trim().orEmpty()
        val token = getActiveToken()?.trim().orEmpty()
        if (provider.isEmpty() || token.isEmpty()) {
            return null
        }
        return formatPrefixedToken(provider, token)
    }

    override fun getSyncedServersForToken(prefixedToken: String): Set<String> {
        if (prefs.getString(KEY_SYNCED_TOKEN, null) != prefixedToken) {
            return emptySet()
        }
        return prefs.getStringSet(KEY_SYNCED_SERVERS, emptySet())?.toSet() ?: emptySet()
    }

    override fun markServerSyncedForToken(prefixedToken: String, serverUrl: String) {
        if (getLatestPrefixedToken() != prefixedToken) {
            return
        }
        val current = getSyncedServersForToken(prefixedToken).toMutableSet()
        current.add(serverUrl)
        prefs.edit()
            .putString(KEY_SYNCED_TOKEN, prefixedToken)
            .putStringSet(KEY_SYNCED_SERVERS, current)
            .apply()
    }

    override fun clearSyncedServersIfTokenChanged(prefixedToken: String) {
        if (prefs.getString(KEY_SYNCED_TOKEN, null) != prefixedToken) {
            prefs.edit()
                .putString(KEY_SYNCED_TOKEN, prefixedToken)
                .putStringSet(KEY_SYNCED_SERVERS, emptySet())
                .apply()
        }
    }

    override fun getPendingCleanupProvider(): String? = prefs.getString(KEY_PENDING_CLEANUP_PROVIDER, null)

    override fun setPendingCleanupProvider(providerId: String?) {
        val editor = prefs.edit()
        if (providerId.isNullOrBlank()) {
            editor.remove(KEY_PENDING_CLEANUP_PROVIDER)
        } else {
            editor.putString(KEY_PENDING_CLEANUP_PROVIDER, providerId)
        }
        editor.apply()
    }

    companion object {
        private const val PREFS_NAME = "bettermost_push_channel"
        private const val KEY_ACTIVE_PROVIDER = "active_provider"
        private const val KEY_ACTIVE_TOKEN = "active_token"
        private const val KEY_PENDING_CLEANUP_PROVIDER = "pending_cleanup_provider"
        private const val KEY_SYNCED_TOKEN = "synced_token"
        private const val KEY_SYNCED_SERVERS = "synced_servers"

        fun formatPrefixedToken(providerId: String, token: String): String = "$providerId-v2:$token"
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
    private const val UNIQUE_SYNC_WORK_NAME = "bettermost_push_token_sync"

    @Volatile
    private var coordinator: PushChannelCoordinator? = null

    @Volatile
    private var storage: SharedPreferencesPushChannelStorage? = null

    private fun getStorage(context: Context): SharedPreferencesPushChannelStorage {
        val existing = storage
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val current = storage
            if (current != null) {
                return current
            }
            val created = SharedPreferencesPushChannelStorage(context.applicationContext)
            storage = created
            return created
        }
    }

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
                storage = getStorage(appContext),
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

    fun shouldAcceptRuStoreMessage(
        context: Context,
        ackId: String? = null,
        postId: String? = null,
        type: String? = null,
    ): Boolean =
        getCoordinator(context).shouldAcceptIncomingMessage(
            providerId = PushChannelCoordinator.PROVIDER_RUSTORE,
            ackId = ackId,
            postId = postId,
            type = type,
        )

    fun shouldAcceptFcmMessage(
        context: Context,
        ackId: String? = null,
        postId: String? = null,
        type: String? = null,
    ): Boolean =
        getCoordinator(context).shouldAcceptIncomingMessage(
            providerId = PushChannelCoordinator.PROVIDER_FCM,
            ackId = ackId,
            postId = postId,
            type = type,
        )

    fun confirmTokenSynced(context: Context, prefixedToken: String): Boolean =
        getCoordinator(context).completePendingCleanup(prefixedToken)

    fun handleRuStoreNewToken(context: Context, token: String) {
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_RUSTORE, token)
    }

    fun handleFcmNewToken(context: Context, token: String) {
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_FCM, token)
    }

    private fun handleProviderTokenRotation(context: Context, providerId: String, token: String) {
        val appContext = context.applicationContext
        val registration = getCoordinator(appContext).onProviderTokenRotated(
            providerId = providerId,
            rawToken = token,
        ) ?: return

        val prefixedToken = SharedPreferencesPushChannelStorage.formatPrefixedToken(
            registration.provider,
            registration.token,
        )
        try {
            DatabaseHelper.instance?.init(appContext)
            DatabaseHelper.instance?.updateDeviceToken(prefixedToken)
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to persist rotated device token to app.db: ${e.javaClass.simpleName}")
        }

        val deliveredToJs = emitTokenUpdatedToJS(appContext, registration)
        if (!deliveredToJs && registration.changed) {
            enqueueBackgroundTokenSync(appContext)
        }
    }

    fun enqueueBackgroundTokenSync(context: Context) {
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = OneTimeWorkRequestBuilder<PushTokenSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_SYNC_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
            TurboLog.d(TAG, "Enqueued background push token sync work")
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to enqueue background push token sync: ${e.javaClass.simpleName}")
        }
    }

    fun runBackgroundTokenSync(context: Context): BackgroundSyncResult {
        val appContext = context.applicationContext
        val syncCoordinator = BackgroundTokenSyncCoordinator(
            store = getStorage(appContext),
            serverListProvider = DatabaseServerListProvider(appContext),
            localUpdater = DatabaseDeviceTokenUpdater(appContext),
            client = NetworkSessionSyncClient(appContext),
            logger = TurboLogPushChannelLogger,
            onAllServersSynced = { syncedToken ->
                getCoordinator(appContext).completePendingCleanup(syncedToken)
            },
        )
        return syncCoordinator.syncPending()
    }

    fun toNotificationBundle(data: Map<String, String>): Bundle {
        val bundle = Bundle(data.size)
        for ((key, value) in data) {
            bundle.putString(key, value)
        }
        return bundle
    }

    private fun emitTokenUpdatedToJS(context: Context, registration: PushRegistration): Boolean {
        return try {
            val reactApp = context.applicationContext as? ReactApplication ?: return false
            val reactContext: ReactContext = reactApp.reactHost?.currentReactContext ?: return false
            if (!reactContext.hasActiveReactInstance()) {
                return false
            }
            val payload = Arguments.createMap().apply {
                putString("provider", registration.provider)
                putString("deviceToken", registration.token)
            }
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_TOKEN_UPDATED, payload)
            true
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to emit AndroidPushTokenUpdated to JS: ${e.javaClass.simpleName}")
            false
        }
    }
}
