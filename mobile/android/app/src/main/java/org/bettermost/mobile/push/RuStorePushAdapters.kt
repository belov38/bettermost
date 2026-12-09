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
    prefsName: String = DEFAULT_PREFS_NAME,
) : BannerDedupeStore {
    private val prefs = context.applicationContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)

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
        const val DEFAULT_PREFS_NAME = "bettermost_push_banner_dedupe"
        const val COMPAT_PREFS_NAME = "bettermost_push_compat_banner_dedupe"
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

    private val leaseManager = ServerSyncLeaseManager()

    @Volatile
    private var coordinator: PushChannelCoordinator? = null

    @Volatile
    private var storage: SharedPreferencesPushChannelStorage? = null

    @Volatile
    private var verifiedBannerDeduplicator: PersistentBannerDeduplicator? = null

    @Volatile
    private var compatBannerDeduplicator: PersistentBannerDeduplicator? = null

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

    private fun getHandoverGate(context: Context): AuthoritativeHandoverGate {
        val appContext = context.applicationContext
        return AuthoritativeHandoverGate(
            store = getStorage(appContext),
            serverListProvider = DatabaseServerListProvider(appContext),
            localUpdater = DatabaseDeviceTokenUpdater(appContext),
            leaseManager = leaseManager,
            coordinator = getCoordinator(appContext),
            logger = TurboLogPushChannelLogger,
        )
    }

    fun getVerifiedBannerDeduplicator(context: Context): PersistentBannerDeduplicator {
        val existing = verifiedBannerDeduplicator
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val current = verifiedBannerDeduplicator
            if (current != null) {
                return current
            }
            val created = PersistentBannerDeduplicator(
                store = SharedPreferencesBannerDedupeStore(
                    context.applicationContext,
                    SharedPreferencesBannerDedupeStore.DEFAULT_PREFS_NAME,
                ),
            )
            verifiedBannerDeduplicator = created
            return created
        }
    }

    fun getCompatBannerDeduplicator(context: Context): PersistentBannerDeduplicator {
        val existing = compatBannerDeduplicator
        if (existing != null) {
            return existing
        }
        synchronized(this) {
            val current = compatBannerDeduplicator
            if (current != null) {
                return current
            }
            val created = PersistentBannerDeduplicator(
                store = SharedPreferencesBannerDedupeStore(
                    context.applicationContext,
                    SharedPreferencesBannerDedupeStore.COMPAT_PREFS_NAME,
                ),
            )
            compatBannerDeduplicator = created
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
        val appContext = context.applicationContext
        val preferRuStore = RuStorePushInitializer.isProjectConfigured() && isInstalledFromRuStore(appContext)
        val registration = getCoordinator(appContext).register(preferRuStore = preferRuStore) ?: return null

        // Persist local DB token best-effort and schedule durable WorkManager sync BEFORE
        // returning to React so a process crash between register() and JS sync never loses pending work.
        val prefixedToken = SharedPreferencesPushChannelStorage.formatPrefixedToken(
            registration.provider,
            registration.token,
        )
        try {
            DatabaseHelper.instance?.init(appContext)
            DatabaseHelper.instance?.updateDeviceToken(prefixedToken)
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to persist registered device token to app.db: ${e.javaClass.simpleName}")
        }
        if (registration.changed || hasPendingTokenSync(appContext)) {
            enqueueBackgroundTokenSync(appContext, initialDelaySeconds = FOREGROUND_JS_GRACE_DELAY_SECONDS)
        }
        return registration
    }

    fun getActiveProvider(context: Context): String? =
        getCoordinator(context).getActiveProvider()

    fun isRuStoreAllowedForIncoming(context: Context): Boolean =
        getCoordinator(context).isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_RUSTORE)

    fun isFcmAllowedForIncoming(context: Context): Boolean =
        getCoordinator(context).isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM)

    fun getExpectedTokensForProvider(context: Context, providerId: String): Set<String> =
        getCoordinator(context).getExpectedTokensForProvider(providerId)

    fun acquireServerSyncLease(context: Context, serverUrl: String): ServerWriteLease? {
        return leaseManager.acquire(serverUrl, getStorage(context.applicationContext))
    }

    fun completeServerSyncLease(
        context: Context,
        serverUrl: String,
        leaseId: String,
        sentGeneration: Long,
        succeeded: Boolean,
    ): LeaseCompletionResult {
        val outcome = if (succeeded) SyncHttpOutcome.SUCCESS else SyncHttpOutcome.RETRYABLE_FAILURE
        return leaseManager.complete(
            serverUrl = serverUrl,
            leaseId = leaseId,
            sentGeneration = sentGeneration,
            outcome = outcome,
            store = getStorage(context.applicationContext),
        )
    }

    fun confirmTokenSynced(context: Context, prefixedToken: String): Boolean =
        getHandoverGate(context).tryCompleteHandover(prefixedToken)

    fun setServerRequiresClientSync(context: Context, serverUrl: String, required: Boolean) {
        getStorage(context.applicationContext).setRequiresClientSync(serverUrl, required)
    }

    fun clearDeferredSyncForServer(context: Context, serverUrl: String?) {
        getStorage(context.applicationContext).clearDeferredForServer(serverUrl)
    }

    fun hasPendingTokenSync(context: Context): Boolean =
        getHandoverGate(context).hasPendingSync()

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

        // 2. Always enqueue durable WorkManager fallback BEFORE emitting JS event so
        //    a process crash or missing JS listener never loses the pending generation.
        val hasActiveReact = hasActiveReactInstance(appContext)
        if (registration.changed || hasPendingTokenSync(appContext)) {
            val delaySeconds = if (hasActiveReact) FOREGROUND_JS_GRACE_DELAY_SECONDS else 0L
            enqueueBackgroundTokenSync(appContext, initialDelaySeconds = delaySeconds)
        }

        // 3. Emit JS event as a fast-path hint, NEVER treating emission as confirmation.
        emitTokenUpdatedToJS(appContext, registration)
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
        val handoverGate = getHandoverGate(appContext)
        val syncCoordinator = BackgroundTokenSyncCoordinator(
            store = getStorage(appContext),
            serverListProvider = DatabaseServerListProvider(appContext),
            localUpdater = DatabaseDeviceTokenUpdater(appContext),
            client = NetworkSessionSyncClient(appContext),
            logger = TurboLogPushChannelLogger,
            leaseManager = leaseManager,
            onSupersededAfterSettled = {
                enqueueBackgroundTokenSync(appContext, initialDelaySeconds = 0L)
            },
            onAllServersConfirmed = { syncedToken ->
                handoverGate.tryCompleteHandover(syncedToken)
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

    private fun hasActiveReactInstance(context: Context): Boolean {
        return try {
            val reactApp = context.applicationContext as? ReactApplication ?: return false
            val reactContext: ReactContext = reactApp.reactHost?.currentReactContext ?: return false
            reactContext.hasActiveReactInstance()
        } catch (_: Exception) {
            false
        }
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
