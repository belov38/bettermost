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
import com.mattermost.helpers.database_extension.getDeviceToken
import com.mattermost.helpers.database_extension.updateDeviceToken
import com.mattermost.turbolog.TurboLog
import org.json.JSONObject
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

class DatabaseLegacyDeviceTokenProvider(
    private val context: Context,
) : LegacyDeviceTokenProvider {
    override fun getLegacyRegistration(): Pair<String, String>? {
        return try {
            val helper = DatabaseHelper.instance ?: return null
            helper.init(context)
            parseLegacyPrefixedDeviceToken(helper.getDeviceToken())
        } catch (_: Exception) {
            null
        }
    }
}

class SharedPreferencesBannerDedupeStore(
    context: Context,
) : BannerDedupeStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Synchronized
    override fun loadAll(): Map<String, Long> {
        val raw = prefs.getString(KEY_ENTRIES, null) ?: return emptyMap()
        val result = LinkedHashMap<String, Long>()
        try {
            val json = JSONObject(raw)
            val keys = json.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                result[key] = json.optLong(key, 0L)
            }
        } catch (_: Exception) {
            return emptyMap()
        }
        return result
    }

    @Synchronized
    override fun saveAll(entries: Map<String, Long>) {
        val json = JSONObject()
        for ((key, ts) in entries) {
            json.put(key, ts)
        }
        prefs.edit().putString(KEY_ENTRIES, json.toString()).apply()
    }

    companion object {
        private const val PREFS_NAME = "bettermost_push_banner_dedupe"
        private const val KEY_ENTRIES = "seen_banners_json"
    }
}

class SharedPreferencesPushChannelStorage(
    context: Context,
) : PushChannelStorage, PendingSyncStore {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Synchronized
    override fun getActiveProvider(): String? = prefs.getString(KEY_ACTIVE_PROVIDER, null)

    @Synchronized
    override fun getActiveToken(): String? = prefs.getString(KEY_ACTIVE_TOKEN, null)

    @Synchronized
    override fun getTokenGeneration(): Long = prefs.getLong(KEY_TOKEN_GENERATION, 0L)

    @Synchronized
    override fun saveActiveRegistration(providerId: String, token: String): Long {
        val existingProvider = prefs.getString(KEY_ACTIVE_PROVIDER, null)
        val existingToken = prefs.getString(KEY_ACTIVE_TOKEN, null)
        val existingGen = prefs.getLong(KEY_TOKEN_GENERATION, 0L)
        if (existingProvider == providerId && existingToken == token && existingGen > 0L) {
            return existingGen
        }
        val nextGen = existingGen + 1L
        prefs.edit()
            .putString(KEY_ACTIVE_PROVIDER, providerId)
            .putString(KEY_ACTIVE_TOKEN, token)
            .putLong(KEY_TOKEN_GENERATION, nextGen)
            .apply()
        return nextGen
    }

    @Synchronized
    override fun getLatestTokenSnapshot(): TokenSnapshot? {
        val provider = getActiveProvider()?.trim().orEmpty()
        val token = getActiveToken()?.trim().orEmpty()
        if (provider.isEmpty() || token.isEmpty()) {
            return null
        }
        val gen = getTokenGeneration().coerceAtLeast(1L)
        return TokenSnapshot(
            prefixedToken = formatPrefixedToken(provider, token),
            generation = gen,
        )
    }

    @Synchronized
    override fun getConfirmedGeneration(serverUrl: String): Long {
        return readLongMap(KEY_CONFIRMED_GENERATIONS)[serverUrl] ?: 0L
    }

    @Synchronized
    override fun markServerConfirmed(serverUrl: String, generation: Long) {
        val confirmed = readLongMap(KEY_CONFIRMED_GENERATIONS)
        val existing = confirmed[serverUrl] ?: 0L
        if (generation > existing) {
            confirmed[serverUrl] = generation
            writeLongMap(KEY_CONFIRMED_GENERATIONS, confirmed)
        }
        val deferred = readLongMap(KEY_DEFERRED_GENERATIONS)
        val existingDeferred = deferred[serverUrl] ?: 0L
        if (existingDeferred in 1L..generation) {
            deferred.remove(serverUrl)
            writeLongMap(KEY_DEFERRED_GENERATIONS, deferred)
        }
    }

    @Synchronized
    override fun getDeferredGeneration(serverUrl: String): Long {
        return readLongMap(KEY_DEFERRED_GENERATIONS)[serverUrl] ?: 0L
    }

    @Synchronized
    override fun markServerDeferred(serverUrl: String, generation: Long) {
        val deferred = readLongMap(KEY_DEFERRED_GENERATIONS)
        val existing = deferred[serverUrl] ?: 0L
        if (generation > existing) {
            deferred[serverUrl] = generation
            writeLongMap(KEY_DEFERRED_GENERATIONS, deferred)
        }
    }

    @Synchronized
    override fun clearDeferredForServer(serverUrl: String?) {
        if (serverUrl.isNullOrBlank()) {
            prefs.edit().remove(KEY_DEFERRED_GENERATIONS).apply()
            return
        }
        val deferred = readLongMap(KEY_DEFERRED_GENERATIONS)
        if (deferred.remove(serverUrl) != null) {
            writeLongMap(KEY_DEFERRED_GENERATIONS, deferred)
        }
    }

    @Synchronized
    override fun requiresClientSync(serverUrl: String): Boolean {
        val set = prefs.getStringSet(KEY_CLIENT_SYNC_REQUIRED, emptySet()) ?: emptySet()
        return serverUrl in set
    }

    @Synchronized
    override fun setRequiresClientSync(serverUrl: String, required: Boolean) {
        val current = (prefs.getStringSet(KEY_CLIENT_SYNC_REQUIRED, emptySet()) ?: emptySet()).toMutableSet()
        val changed = if (required) current.add(serverUrl) else current.remove(serverUrl)
        if (changed) {
            prefs.edit().putStringSet(KEY_CLIENT_SYNC_REQUIRED, current).apply()
        }
    }

    @Synchronized
    override fun getPendingCleanupProvider(): String? = prefs.getString(KEY_PENDING_CLEANUP_PROVIDER, null)

    @Synchronized
    override fun getPendingCleanupToken(): String? = prefs.getString(KEY_PENDING_CLEANUP_TOKEN, null)

    @Synchronized
    override fun setPendingCleanupRegistration(providerId: String?, token: String?) {
        val editor = prefs.edit()
        if (providerId.isNullOrBlank()) {
            editor.remove(KEY_PENDING_CLEANUP_PROVIDER)
            editor.remove(KEY_PENDING_CLEANUP_TOKEN)
        } else {
            editor.putString(KEY_PENDING_CLEANUP_PROVIDER, providerId)
            if (token.isNullOrBlank()) {
                editor.remove(KEY_PENDING_CLEANUP_TOKEN)
            } else {
                editor.putString(KEY_PENDING_CLEANUP_TOKEN, token)
            }
        }
        editor.apply()
    }

    @Synchronized
    fun hasPendingSync(activeServers: List<String>?): Boolean {
        val snapshot = getLatestTokenSnapshot() ?: return false
        if (activeServers == null) {
            return true
        }
        if (getPendingCleanupProvider() != null) {
            return true
        }
        return activeServers.any { getConfirmedGeneration(it) < snapshot.generation }
    }

    private fun readLongMap(key: String): MutableMap<String, Long> {
        val raw = prefs.getString(key, null) ?: return LinkedHashMap()
        val result = LinkedHashMap<String, Long>()
        try {
            val json = JSONObject(raw)
            val keys = json.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                result[k] = json.optLong(k, 0L)
            }
        } catch (_: Exception) {
            return LinkedHashMap()
        }
        return result
    }

    private fun writeLongMap(key: String, map: Map<String, Long>) {
        val json = JSONObject()
        for ((k, v) in map) {
            json.put(k, v)
        }
        prefs.edit().putString(key, json.toString()).apply()
    }

    companion object {
        private const val PREFS_NAME = "bettermost_push_channel"
        private const val KEY_ACTIVE_PROVIDER = "active_provider"
        private const val KEY_ACTIVE_TOKEN = "active_token"
        private const val KEY_TOKEN_GENERATION = "token_generation"
        private const val KEY_PENDING_CLEANUP_PROVIDER = "pending_cleanup_provider"
        private const val KEY_PENDING_CLEANUP_TOKEN = "pending_cleanup_token"
        private const val KEY_CONFIRMED_GENERATIONS = "confirmed_generations_json"
        private const val KEY_DEFERRED_GENERATIONS = "deferred_generations_json"
        private const val KEY_CLIENT_SYNC_REQUIRED = "client_sync_required_servers"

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
    const val EXTRA_DELIVERY_PROVIDER = "__bettermost_delivery_provider"
    private const val TAG = "AndroidPushChannel"
    private const val UNIQUE_SYNC_WORK_NAME = "bettermost_push_token_sync"
    private const val FOREGROUND_JS_GRACE_DELAY_SECONDS = 5L

    private val syncSerializer = ServerSyncSerializer()

    @Volatile
    private var coordinator: PushChannelCoordinator? = null

    @Volatile
    private var storage: SharedPreferencesPushChannelStorage? = null

    @Volatile
    private var bannerDeduplicator: PersistentBannerDeduplicator? = null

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
                legacyTokenProvider = DatabaseLegacyDeviceTokenProvider(appContext),
            )
            coordinator = created
            return created
        }
    }

    private fun getBannerDeduplicator(context: Context): PersistentBannerDeduplicator {
        val existing = bannerDeduplicator
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val current = bannerDeduplicator
            if (current != null) {
                return current
            }
            val created = PersistentBannerDeduplicator(
                store = SharedPreferencesBannerDedupeStore(context.applicationContext),
            )
            bannerDeduplicator = created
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

    fun isRuStoreAllowedForIncoming(context: Context): Boolean =
        getCoordinator(context).isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE)

    fun isFcmAllowedForIncoming(context: Context): Boolean =
        getCoordinator(context).isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM)

    fun getExpectedTokensForProvider(context: Context, providerId: String): Set<String> =
        getCoordinator(context).getExpectedTokensForProvider(providerId)

    fun shouldDisplayVerifiedBanner(
        context: Context,
        type: String?,
        serverScope: String?,
        userScope: String?,
        postId: String?,
    ): Boolean = getBannerDeduplicator(context).shouldDisplayBanner(
        type = type,
        serverScope = serverScope,
        userScope = userScope,
        postId = postId,
    )

    fun confirmServerTokenSynced(context: Context, prefixedToken: String, serverUrl: String): Boolean {
        val store = getStorage(context.applicationContext)
        val snapshot = store.getLatestTokenSnapshot() ?: return false
        if (snapshot.prefixedToken != prefixedToken) {
            return false
        }
        store.markServerConfirmed(serverUrl, snapshot.generation)
        return true
    }

    fun confirmTokenSynced(context: Context, prefixedToken: String): Boolean =
        getCoordinator(context).completePendingCleanup(prefixedToken)

    fun setServerRequiresClientSync(context: Context, serverUrl: String, required: Boolean) {
        getStorage(context.applicationContext).setRequiresClientSync(serverUrl, required)
    }

    fun clearDeferredSyncForServer(context: Context, serverUrl: String?) {
        getStorage(context.applicationContext).clearDeferredForServer(serverUrl)
    }

    fun hasPendingTokenSync(context: Context): Boolean {
        val appContext = context.applicationContext
        val servers = DatabaseServerListProvider(appContext).getActiveServerUrls()
        return getStorage(appContext).hasPendingSync(servers)
    }

    fun handleRuStoreNewToken(context: Context, token: String) {
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_RUSTORE, token)
    }

    fun handleFcmNewToken(context: Context, token: String) {
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_FCM, token)
    }

    private fun handleProviderTokenRotation(context: Context, providerId: String, token: String) {
        val appContext = context.applicationContext
        // 1. Persist latest provider/token/generation BEFORE emitting any JS event or enqueuing work.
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

        // 2. Emit JS event as a fast-path hint, NEVER treating emission as confirmation.
        val emittedToJs = emitTokenUpdatedToJS(appContext, registration)

        // 3. Always ensure durable WorkManager fallback exists using APPEND_OR_REPLACE
        //    (never REPLACE, so an in-flight HTTP PUT is never orphaned mid-flight).
        //    When ReactContext is active, apply a short grace delay so foreground JS
        //    (with full NetworkManager headers / X-Mattermost-Preauth-Secret) syncs first
        //    and confirms each server, making the worker a no-op if JS succeeded.
        if (registration.changed || hasPendingTokenSync(appContext)) {
            val delaySeconds = if (emittedToJs) FOREGROUND_JS_GRACE_DELAY_SECONDS else 0L
            enqueueBackgroundTokenSync(appContext, initialDelaySeconds = delaySeconds)
        }
    }

    fun enqueueBackgroundTokenSync(context: Context, initialDelaySeconds: Long = 0L) {
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val builder = OneTimeWorkRequestBuilder<PushTokenSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            if (initialDelaySeconds > 0L) {
                builder.setInitialDelay(initialDelaySeconds, TimeUnit.SECONDS)
            }
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_SYNC_WORK_NAME,
                ExistingWorkPolicy.APPEND_OR_REPLACE,
                builder.build(),
            )
            TurboLog.d(TAG, "Enqueued background push token sync work (delay=${initialDelaySeconds}s)")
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
            serializer = syncSerializer,
            onAllServersConfirmed = { syncedToken ->
                getCoordinator(appContext).completePendingCleanup(syncedToken)
            },
        )
        return syncCoordinator.syncPending()
    }

    fun toNotificationBundle(data: Map<String, String>, deliveryProvider: String? = null): Bundle {
        val bundle = Bundle(data.size + 1)
        for ((key, value) in data) {
            if (key == EXTRA_DELIVERY_PROVIDER) {
                continue
            }
            bundle.putString(key, value)
        }
        if (!deliveryProvider.isNullOrBlank()) {
            bundle.putString(EXTRA_DELIVERY_PROVIDER, deliveryProvider)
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
