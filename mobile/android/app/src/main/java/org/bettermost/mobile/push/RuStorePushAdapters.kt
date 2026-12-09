package org.bettermost.mobile.push

import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.Observer
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.Operation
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
import com.mattermost.helpers.CustomPushNotificationHelper
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.database_extension.DeviceTokenReadResult
import com.mattermost.helpers.database_extension.getDeviceToken
import com.mattermost.helpers.database_extension.getDeviceTokenStrict
import com.mattermost.helpers.database_extension.updateDeviceToken
import com.mattermost.turbolog.TurboLog
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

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

    private fun sessionKey(serverUrl: String, sessionEpoch: Long): String = "$serverUrl#$sessionEpoch"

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
    fun getActiveRegistrationSnapshot(): PushTokenResult? {
        val provider = getActiveProvider()?.trim().orEmpty()
        val token = getActiveToken()?.trim().orEmpty()
        if (provider.isEmpty() || token.isEmpty()) {
            return null
        }
        val gen = getTokenGeneration().coerceAtLeast(1L)
        return PushTokenResult(
            provider = provider,
            token = token,
            sequence = gen,
            generation = gen,
        )
    }

    @Synchronized
    override fun getSessionEpoch(serverUrl: String): Long {
        return readLongMap(KEY_SESSION_EPOCHS)[serverUrl] ?: 0L
    }

    @Synchronized
    override fun rotateSessionEpoch(serverUrl: String): Long {
        val epochs = readLongMap(KEY_SESSION_EPOCHS)
        val nextEpoch = (epochs[serverUrl] ?: 0L) + 1L
        epochs[serverUrl] = nextEpoch
        writeLongMap(KEY_SESSION_EPOCHS, epochs)
        clearServerPrefixFromMap(KEY_DEFERRED_GENERATIONS, serverUrl)
        clearServerPrefixFromMap(KEY_AMBIGUOUS_WATERMARKS, serverUrl)
        clearServerPrefixFromMap(KEY_AMBIGUOUS_NOT_BEFORE_MS, serverUrl)
        // Conservatively revoke background-worker opt-in until the new session is reliably classified.
        setRequiresClientSync(serverUrl, true)
        return nextEpoch
    }

    @Synchronized
    override fun getConfirmedGeneration(serverUrl: String, sessionEpoch: Long): Long {
        return readLongMap(KEY_CONFIRMED_GENERATIONS)[sessionKey(serverUrl, sessionEpoch)] ?: 0L
    }

    @Synchronized
    override fun markServerConfirmed(serverUrl: String, sessionEpoch: Long, generation: Long) {
        val key = sessionKey(serverUrl, sessionEpoch)
        val confirmed = readLongMap(KEY_CONFIRMED_GENERATIONS)
        val existing = confirmed[key] ?: 0L
        if (generation > existing) {
            confirmed[key] = generation
            writeLongMap(KEY_CONFIRMED_GENERATIONS, confirmed)
        }
        val deferred = readLongMap(KEY_DEFERRED_GENERATIONS)
        val existingDeferred = deferred[key] ?: 0L
        if (existingDeferred in 1L..generation) {
            deferred.remove(key)
            writeLongMap(KEY_DEFERRED_GENERATIONS, deferred)
        }
    }

    @Synchronized
    override fun getDeferredGeneration(serverUrl: String, sessionEpoch: Long): Long {
        return readLongMap(KEY_DEFERRED_GENERATIONS)[sessionKey(serverUrl, sessionEpoch)] ?: 0L
    }

    @Synchronized
    override fun markServerDeferred(serverUrl: String, sessionEpoch: Long, generation: Long) {
        val key = sessionKey(serverUrl, sessionEpoch)
        val deferred = readLongMap(KEY_DEFERRED_GENERATIONS)
        val existing = deferred[key] ?: 0L
        if (generation > existing) {
            deferred[key] = generation
            writeLongMap(KEY_DEFERRED_GENERATIONS, deferred)
        }
    }

    @Synchronized
    override fun clearDeferredForServer(serverUrl: String?) {
        if (serverUrl.isNullOrBlank()) {
            prefs.edit().remove(KEY_DEFERRED_GENERATIONS).apply()
            return
        }
        clearServerPrefixFromMap(KEY_DEFERRED_GENERATIONS, serverUrl)
    }

    @Synchronized
    override fun getAmbiguousWatermark(serverUrl: String, sessionEpoch: Long): Long {
        return readLongMap(KEY_AMBIGUOUS_WATERMARKS)[sessionKey(serverUrl, sessionEpoch)] ?: 0L
    }

    @Synchronized
    override fun getAmbiguousReconcileNotBeforeMs(serverUrl: String, sessionEpoch: Long): Long {
        return readLongMap(KEY_AMBIGUOUS_NOT_BEFORE_MS)[sessionKey(serverUrl, sessionEpoch)] ?: 0L
    }

    @Synchronized
    override fun markServerAmbiguous(
        serverUrl: String,
        sessionEpoch: Long,
        generation: Long,
        reconcileNotBeforeMs: Long,
    ) {
        val key = sessionKey(serverUrl, sessionEpoch)
        val map = readLongMap(KEY_AMBIGUOUS_WATERMARKS)
        val existing = map[key] ?: 0L
        if (generation > existing) {
            map[key] = generation
            writeLongMap(KEY_AMBIGUOUS_WATERMARKS, map)
        }
        if (reconcileNotBeforeMs > 0L) {
            val deadlines = readLongMap(KEY_AMBIGUOUS_NOT_BEFORE_MS)
            val existingDeadline = deadlines[key] ?: 0L
            if (reconcileNotBeforeMs > existingDeadline) {
                deadlines[key] = reconcileNotBeforeMs
                writeLongMap(KEY_AMBIGUOUS_NOT_BEFORE_MS, deadlines)
            }
        }
    }

    @Synchronized
    override fun clearAmbiguousWatermark(serverUrl: String, sessionEpoch: Long, reconciledGeneration: Long) {
        val key = sessionKey(serverUrl, sessionEpoch)
        val map = readLongMap(KEY_AMBIGUOUS_WATERMARKS)
        val existing = map[key] ?: 0L
        if (existing in 1L..reconciledGeneration) {
            map.remove(key)
            writeLongMap(KEY_AMBIGUOUS_WATERMARKS, map)
            val deadlines = readLongMap(KEY_AMBIGUOUS_NOT_BEFORE_MS)
            if (deadlines.remove(key) != null) {
                writeLongMap(KEY_AMBIGUOUS_NOT_BEFORE_MS, deadlines)
            }
        }
    }

    @Synchronized
    override fun requiresClientSync(serverUrl: String): Boolean {
        if (!isHttpsServerUrl(serverUrl)) {
            return true
        }
        // Conservative allowlist: fresh/unknown servers default to requiring foreground
        // client sync until JS reliably classifies them as HTTPS without a preauth secret.
        val eligible = prefs.getStringSet(KEY_BACKGROUND_SYNC_ELIGIBLE, emptySet()) ?: emptySet()
        return serverUrl !in eligible
    }

    @Synchronized
    override fun setRequiresClientSync(serverUrl: String, required: Boolean): Boolean {
        val current = (prefs.getStringSet(KEY_BACKGROUND_SYNC_ELIGIBLE, emptySet()) ?: emptySet()).toMutableSet()
        val optIn = !required && isHttpsServerUrl(serverUrl)
        val changed = if (optIn) current.add(serverUrl) else current.remove(serverUrl)
        if (!changed) {
            return true
        }
        return prefs.edit().putStringSet(KEY_BACKGROUND_SYNC_ELIGIBLE, current).commit()
    }

    @Synchronized
    override fun isEnqueueRetryPending(): Boolean = prefs.getBoolean(KEY_ENQUEUE_RETRY_PENDING, false)

    @Synchronized
    override fun setEnqueueRetryPending(pending: Boolean) {
        prefs.edit().putBoolean(KEY_ENQUEUE_RETRY_PENDING, pending).apply()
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

    private fun clearServerPrefixFromMap(prefKey: String, serverUrl: String) {
        val map = readLongMap(prefKey)
        val prefix = "$serverUrl#"
        val toRemove = map.keys.filter { it == serverUrl || it.startsWith(prefix) }
        if (toRemove.isNotEmpty()) {
            toRemove.forEach { map.remove(it) }
            writeLongMap(prefKey, map)
        }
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
        private const val KEY_SESSION_EPOCHS = "session_epochs_json"
        private const val KEY_CONFIRMED_GENERATIONS = "confirmed_generations_v2_json"
        private const val KEY_DEFERRED_GENERATIONS = "deferred_generations_v2_json"
        private const val KEY_AMBIGUOUS_WATERMARKS = "ambiguous_watermarks_json"
        private const val KEY_AMBIGUOUS_NOT_BEFORE_MS = "ambiguous_not_before_ms_json"
        private const val KEY_BACKGROUND_SYNC_ELIGIBLE = "background_sync_eligible_servers"
        private const val KEY_ENQUEUE_RETRY_PENDING = "enqueue_retry_pending"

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
    private const val UNIQUE_RECONCILE_WORK_NAME = "bettermost_push_token_reconcile"
    private const val FOREGROUND_JS_GRACE_DELAY_SECONDS = 5L
    private const val AMBIGUOUS_RECONCILE_DELAY_SECONDS = 35L
    private const val ENQUEUE_RESULT_TIMEOUT_SECONDS = 5L

    private val leaseManager = ServerSyncLeaseManager()
    private val localDbWriteLock = Any()
    private val enqueueExecutor = Executors.newSingleThreadScheduledExecutor()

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
                adapters = listOf(FcmChannelAdapter(appContext)) +
                    OptionalPushProviders.createChannelAdapters(appContext) +
                    listOf(RuStoreChannelAdapter()),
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

    fun getInstallerPackageName(context: Context): String? = try {
        val appContext = context.applicationContext
        appContext.packageManager.getInstallSourceInfo(appContext.packageName).installingPackageName
    } catch (_: Exception) {
        null
    }

    fun isInstalledFromRuStore(context: Context): Boolean =
        getInstallerPackageName(context) == PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE

    /**
     * Resolves store-based provider preference from the app's actual installer
     * package (distinct from merely installed store apps and distinct from
     * vendor service availability, which is still checked per candidate):
     * - RuStore installer (`ru.vk.store`) + RuStore configured -> `rustore_rn`
     * - AppGallery installer (`com.huawei.appmarket`) + Huawei configured -> `huawei_rn`
     * - Google Play (`com.android.vending`), sideload, or unknown -> null (Play/GMS default)
     */
    internal fun resolvePreferredProviderForInstaller(
        installerPackage: String?,
        rustoreConfigured: Boolean,
        huaweiConfigured: Boolean,
    ): String? {
        return when (installerPackage) {
            PushChannelCoordinator.RUSTORE_INSTALLER_PACKAGE ->
                if (rustoreConfigured) PushChannelCoordinator.PROVIDER_RUSTORE else null
            PushChannelCoordinator.APPGALLERY_INSTALLER_PACKAGE ->
                if (huaweiConfigured) PushChannelCoordinator.PROVIDER_HUAWEI else null
            else -> null
        }
    }

    /**
     * Durably seeds pre-existing active servers in [PushProviderManager] with
     * [previousPrefixedToken] BEFORE overwriting app.db Global.deviceToken, so
     * offline/secondary servers preserve signed handover on their old token and
     * newly added servers are never authorized on the old provider.
     *
     * Uses a strict read that distinguishes genuinely absent rows from DB
     * unavailability/SQL errors, failing closed (`false`) on any DB error so
     * Global.deviceToken is never overwritten while legacy tokens remain unseeded.
     */
    internal fun seedLegacyConfirmedServersIfNeeded(
        context: Context,
        newPrefixedToken: String,
        readPreviousTokenStrict: () -> DeviceTokenReadResult = {
            try {
                val helper = DatabaseHelper.instance
                if (helper == null) {
                    DeviceTokenReadResult.Error
                } else {
                    helper.init(context.applicationContext)
                    helper.getDeviceTokenStrict()
                }
            } catch (_: Exception) {
                DeviceTokenReadResult.Error
            }
        },
        readActiveServers: () -> List<String>? = {
            DatabaseServerListProvider(context.applicationContext).getActiveServerUrls()
        },
        queryUserId: (String) -> String = { serverUrl ->
            CustomPushNotificationHelper.queryCurrentActiveUserId(context.applicationContext, serverUrl).orEmpty()
        },
    ): Boolean {
        val appContext = context.applicationContext
        val previousToken = when (val read = readPreviousTokenStrict()) {
            is DeviceTokenReadResult.Error -> return false
            is DeviceTokenReadResult.Absent -> return true
            is DeviceTokenReadResult.Found -> read.value.trim().trim('"')
        }
        if (previousToken.isEmpty() || previousToken == newPrefixedToken) {
            return true
        }
        val activeServers = readActiveServers() ?: return false
        if (activeServers.isEmpty()) {
            return true
        }
        val serverUserIds = LinkedHashMap<String, String>(activeServers.size)
        for (serverUrl in activeServers) {
            serverUserIds[serverUrl] = queryUserId(serverUrl)
        }
        return PushProviderManager.seedServerDeviceTokensIfAbsent(appContext, serverUserIds, previousToken)
    }

    /**
     * Conditionally persists [prefixedToken] to app.db Global.deviceToken ONLY if
     * [expectedGeneration] is still the current generation at commit time and
     * pre-existing servers have been durably seeded for handover, preventing
     * delayed registration/rotation writes from overwriting a newer token or
     * breaking offline secondary server verification.
     */
    fun persistLocalDeviceTokenIfCurrent(
        context: Context,
        expectedGeneration: Long,
        prefixedToken: String,
    ): Boolean = synchronized(localDbWriteLock) {
        val appContext = context.applicationContext
        val latest = getStorage(appContext).getLatestTokenSnapshot() ?: return false
        if (latest.generation != expectedGeneration || latest.prefixedToken != prefixedToken) {
            TurboLog.d(TAG, "Skipping stale app.db token write (expectedGen=$expectedGeneration currentGen=${latest.generation})")
            return false
        }
        if (!seedLegacyConfirmedServersIfNeeded(appContext, prefixedToken)) {
            TurboLog.w(TAG, "Deferring app.db token write because legacy server handover seeding did not persist")
            return false
        }
        try {
            val helper = DatabaseHelper.instance ?: return false
            helper.init(appContext)
            helper.updateDeviceToken(prefixedToken)
        } catch (e: Exception) {
            TurboLog.w(TAG, "Failed to persist device token to app.db: ${e.javaClass.simpleName}")
            false
        }
    }

    fun getLatestTokenSnapshot(context: Context): TokenSnapshot? =
        getStorage(context.applicationContext).getLatestTokenSnapshot()

    fun getLastRegisteredToken(context: Context): PushTokenResult? {
        val appContext = context.applicationContext
        val activeProvider = getActiveProvider(appContext)
        val cached = PushProviderManager.getLastCachedToken(activeProvider)
        if (cached != null) {
            return cached
        }
        return getStorage(appContext).getActiveRegistrationSnapshot()
    }

    fun register(context: Context): PushTokenResult? {
        val appContext = context.applicationContext
        val preferredProvider = resolvePreferredProviderForInstaller(
            installerPackage = getInstallerPackageName(appContext),
            rustoreConfigured = RuStorePushInitializer.isProjectConfigured(),
            huaweiConfigured = OptionalPushProviders.isHuaweiConfigured(appContext),
        )
        val registration = getCoordinator(appContext).register(preferredProvider = preferredProvider) ?: return null

        val prefixedToken = SharedPreferencesPushChannelStorage.formatPrefixedToken(
            registration.provider,
            registration.token,
        )
        persistLocalDeviceTokenIfCurrent(appContext, registration.generation, prefixedToken)

        if (registration.changed || hasPendingTokenSync(appContext)) {
            enqueueBackgroundTokenSyncAsync(appContext, initialDelaySeconds = FOREGROUND_JS_GRACE_DELAY_SECONDS)
        }
        return PushProviderManager.recordUnifiedToken(
            providerPrefix = registration.provider,
            token = registration.token,
            generation = registration.generation,
            emitEvent = false,
        )
    }

    fun getActiveProvider(context: Context): String? =
        getCoordinator(context).getActiveProvider()

    fun shouldAcceptIncomingMessage(context: Context, providerId: String): Boolean {
        val appContext = context.applicationContext
        if (PushProviderManager.getConfirmedProviders(appContext).contains(providerId)) {
            return true
        }
        return getCoordinator(appContext).isProviderAllowedForIncoming(providerId)
    }

    fun isRuStoreAllowedForIncoming(context: Context): Boolean =
        shouldAcceptIncomingMessage(context, PushChannelCoordinator.PROVIDER_RUSTORE)

    fun isFcmAllowedForIncoming(context: Context): Boolean =
        shouldAcceptIncomingMessage(context, PushChannelCoordinator.PROVIDER_FCM)

    fun getExpectedTokensForProvider(context: Context, providerId: String): Set<String> =
        getCoordinator(context).getExpectedTokensForProvider(providerId)

    fun acquireServerSyncLease(
        context: Context,
        serverUrl: String,
        timeoutMs: Long = ServerSyncLeaseManager.DEFAULT_LEASE_ACQUIRE_TIMEOUT_MS,
    ): ServerWriteLease? {
        return leaseManager.acquire(serverUrl, getStorage(context.applicationContext), timeoutMs)
    }

    fun releaseServerSyncLeaseWithoutMutation(context: Context, serverUrl: String, leaseId: String): Boolean {
        return leaseManager.releaseWithoutMutation(serverUrl, leaseId)
    }

    fun completeServerSyncLease(
        context: Context,
        serverUrl: String,
        leaseId: String,
        sentGeneration: Long,
        sentSessionEpoch: Long,
        succeeded: Boolean,
        ambiguousFailure: Boolean = false,
    ): LeaseCompletionResult {
        val appContext = context.applicationContext
        val outcome = when {
            succeeded -> SyncHttpOutcome.SUCCESS
            ambiguousFailure -> SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE
            else -> SyncHttpOutcome.RETRYABLE_FAILURE
        }
        val result = leaseManager.complete(
            serverUrl = serverUrl,
            leaseId = leaseId,
            sentGeneration = sentGeneration,
            sentSessionEpoch = sentSessionEpoch,
            outcome = outcome,
            store = getStorage(appContext),
        )
        if (result.needsDelayedReconciliation && !result.foregroundReconciliationOnly) {
            enqueueDelayedReconciliationAsync(appContext, result.reconcileDelayMs)
        }
        return result
    }

    fun rotateServerSessionEpoch(context: Context, serverUrl: String): Long =
        getStorage(context.applicationContext).rotateSessionEpoch(serverUrl)

    fun confirmTokenSynced(context: Context, prefixedToken: String): Boolean =
        getHandoverGate(context).tryCompleteHandover(prefixedToken)

    fun setServerRequiresClientSync(context: Context, serverUrl: String, required: Boolean): Boolean =
        getStorage(context.applicationContext).setRequiresClientSync(serverUrl, required)

    fun scheduleBackgroundTokenSyncIfEligible(context: Context): Boolean {
        val appContext = context.applicationContext
        val store = getStorage(appContext)
        val activeServers = DatabaseServerListProvider(appContext).getActiveServerUrls()
        if (!hasBackgroundEligiblePendingServer(store, activeServers)) {
            TurboLog.d(TAG, "Skipping background push token sync enqueue: no background-eligible pending HTTPS server")
            return false
        }
        return enqueueBackgroundTokenSync(appContext, initialDelaySeconds = 0L)
    }

    fun clearDeferredSyncForServer(context: Context, serverUrl: String?) {
        getStorage(context.applicationContext).clearDeferredForServer(serverUrl)
    }

    fun hasPendingTokenSync(context: Context): Boolean =
        getHandoverGate(context).hasPendingSync()

    fun handleRuStoreNewToken(context: Context, token: String): Boolean =
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_RUSTORE, token)

    fun handleHuaweiNewToken(context: Context, token: String): Boolean =
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_HUAWEI, token)

    fun handleFcmNewToken(context: Context, token: String): Boolean =
        handleProviderTokenRotation(context, PushChannelCoordinator.PROVIDER_FCM, token)

    private fun handleProviderTokenRotation(context: Context, providerId: String, token: String): Boolean {
        val appContext = context.applicationContext
        // 1. Persist latest provider/token/generation BEFORE emitting any JS event or enqueuing work.
        //    Returns false (no publish/side effects) when ignored for an inactive provider OR when
        //    buffered for an in-flight registration candidate awaiting availability/getToken.
        val registration = getCoordinator(appContext).onProviderTokenRotated(
            providerId = providerId,
            rawToken = token,
        ) ?: return false

        val prefixedToken = SharedPreferencesPushChannelStorage.formatPrefixedToken(
            registration.provider,
            registration.token,
        )
        persistLocalDeviceTokenIfCurrent(appContext, registration.generation, prefixedToken)

        // 2. Schedule durable WorkManager fallback off the service thread, observing
        //    enqueue result and retaining a retry flag if enqueue fails.
        val hasActiveReact = hasActiveReactInstance(appContext)
        if (registration.changed || hasPendingTokenSync(appContext)) {
            val delaySeconds = if (hasActiveReact) FOREGROUND_JS_GRACE_DELAY_SECONDS else 0L
            enqueueBackgroundTokenSyncAsync(appContext, initialDelaySeconds = delaySeconds)
        }

        // 3. Emit unified JS event (`BettermostPushTokenRegistered`) as a fast-path hint
        //    with monotonic sequence + authoritative generation, NEVER as confirmation.
        PushProviderManager.recordUnifiedToken(
            providerPrefix = registration.provider,
            token = registration.token,
            generation = registration.generation,
            emitEvent = true,
        )
        return true
    }

    /**
     * Synchronously enqueues unique WorkManager sync and awaits the Operation result,
     * returning `true` ONLY when WorkManager confirms enqueue succeeded.
     * Must be called off the main/service thread.
     */
    fun enqueueBackgroundTokenSync(
        context: Context,
        initialDelaySeconds: Long = 0L,
        workName: String = UNIQUE_SYNC_WORK_NAME,
        existingWorkPolicy: ExistingWorkPolicy = ExistingWorkPolicy.APPEND_OR_REPLACE,
    ): Boolean {
        val appContext = context.applicationContext
        val store = getStorage(appContext)
        return try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val builder = OneTimeWorkRequestBuilder<PushTokenSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            if (initialDelaySeconds > 0L) {
                builder.setInitialDelay(initialDelaySeconds, TimeUnit.SECONDS)
            }
            val operation = WorkManager.getInstance(appContext).enqueueUniqueWork(
                workName,
                existingWorkPolicy,
                builder.build(),
            )
            val confirmed = awaitOperationResult(operation, ENQUEUE_RESULT_TIMEOUT_SECONDS)
            if (!confirmed) {
                store.setEnqueueRetryPending(true)
                TurboLog.w(TAG, "Timed out confirming background push token sync work enqueue")
                return false
            }
            store.setEnqueueRetryPending(false)
            TurboLog.d(TAG, "Confirmed background push token sync work enqueue (work=$workName delay=${initialDelaySeconds}s)")
            true
        } catch (e: Exception) {
            store.setEnqueueRetryPending(true)
            TurboLog.w(TAG, "Failed to enqueue background push token sync: ${e.javaClass.simpleName}")
            false
        }
    }

    private fun awaitOperationResult(operation: Operation, timeoutSeconds: Long): Boolean {
        val stateLiveData = operation.state
        val current = stateLiveData.value
        if (current is Operation.State.SUCCESS) {
            return true
        }
        if (current is Operation.State.FAILURE) {
            throw current.throwable
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            // Avoid blocking the main looper while waiting on main-thread LiveData delivery.
            return false
        }
        val latch = CountDownLatch(1)
        val terminalState = AtomicReference<Operation.State?>(null)
        val mainHandler = Handler(Looper.getMainLooper())
        lateinit var observer: Observer<Operation.State>
        observer = Observer { state ->
            if (state is Operation.State.SUCCESS || state is Operation.State.FAILURE) {
                terminalState.compareAndSet(null, state)
                stateLiveData.removeObserver(observer)
                latch.countDown()
            }
        }
        mainHandler.post {
            stateLiveData.observeForever(observer)
        }
        val completed = try {
            latch.await(timeoutSeconds, TimeUnit.SECONDS)
        } finally {
            mainHandler.post {
                stateLiveData.removeObserver(observer)
            }
        }
        if (!completed) {
            return false
        }
        return when (val finalState = terminalState.get()) {
            is Operation.State.SUCCESS -> true
            is Operation.State.FAILURE -> throw finalState.throwable
            else -> false
        }
    }

    private fun enqueueBackgroundTokenSyncAsync(context: Context, initialDelaySeconds: Long) {
        val appContext = context.applicationContext
        getStorage(appContext).setEnqueueRetryPending(true)
        enqueueExecutor.execute {
            val enqueued = enqueueBackgroundTokenSync(appContext, initialDelaySeconds)
            if (!enqueued) {
                // Keep enqueueRetryPending=true and schedule one bounded retry off-thread.
                enqueueExecutor.schedule({
                    enqueueBackgroundTokenSync(appContext, initialDelaySeconds = 0L)
                }, 10L, TimeUnit.SECONDS)
            }
        }
    }

    private fun enqueueDelayedReconciliationAsync(context: Context, delayMs: Long) {
        val appContext = context.applicationContext
        val delaySeconds = ((delayMs + 999L) / 1000L).coerceIn(1L, AMBIGUOUS_RECONCILE_DELAY_SECONDS)
        getStorage(appContext).setEnqueueRetryPending(true)
        enqueueExecutor.execute {
            val enqueued = enqueueBackgroundTokenSync(
                context = appContext,
                initialDelaySeconds = delaySeconds,
                workName = UNIQUE_RECONCILE_WORK_NAME,
                existingWorkPolicy = ExistingWorkPolicy.REPLACE,
            )
            if (!enqueued) {
                enqueueExecutor.schedule({
                    enqueueBackgroundTokenSync(
                        context = appContext,
                        initialDelaySeconds = delaySeconds,
                        workName = UNIQUE_RECONCILE_WORK_NAME,
                        existingWorkPolicy = ExistingWorkPolicy.REPLACE,
                    )
                }, 10L, TimeUnit.SECONDS)
            }
        }
    }

    internal fun captureAuthenticatedServerIdentity(
        context: Context,
        store: PendingSyncStore,
        serverUrl: String,
        sessionEpoch: Long,
        prefixedToken: String,
        queryActiveUserId: (String) -> String? = { url -> CustomPushNotificationHelper.queryCurrentActiveUserId(context, url) },
    ): CapturedServerSessionIdentity? {
        val clearEpochBefore = PushProviderManager.getServerClearEpoch(serverUrl)
        if (store.getSessionEpoch(serverUrl) != sessionEpoch) {
            return null
        }
        val activeUserId = queryActiveUserId(serverUrl)
            ?: PushProviderManager.getConfirmedServerRegistrations(context)[serverUrl]?.userId
            ?: ""
        if (PushProviderManager.getServerClearEpoch(serverUrl) != clearEpochBefore ||
            store.getSessionEpoch(serverUrl) != sessionEpoch
        ) {
            return null
        }
        return CapturedServerSessionIdentity(
            serverUrl = serverUrl,
            userId = activeUserId,
            clearEpoch = clearEpochBefore,
            sessionEpoch = sessionEpoch,
            prefixedToken = prefixedToken,
        )
    }

    internal fun persistCapturedServerConfirmation(
        context: Context,
        store: PendingSyncStore,
        captured: CapturedServerSessionIdentity,
    ): Boolean {
        if (store.getSessionEpoch(captured.serverUrl) != captured.sessionEpoch) {
            return false
        }
        if (PushProviderManager.getServerClearEpoch(captured.serverUrl) != captured.clearEpoch) {
            return false
        }
        return PushProviderManager.confirmServerDeviceToken(
            context = context,
            serverUrl = captured.serverUrl,
            fullDeviceToken = captured.prefixedToken,
            userId = captured.userId,
            lifecycleEpoch = captured.clearEpoch,
        )
    }

    fun runBackgroundTokenSync(context: Context): BackgroundSyncResult {
        val appContext = context.applicationContext
        val storage = getStorage(appContext)
        val handoverGate = getHandoverGate(appContext)
        val syncCoordinator = BackgroundTokenSyncCoordinator(
            store = storage,
            serverListProvider = DatabaseServerListProvider(appContext),
            localUpdater = DatabaseDeviceTokenUpdater(appContext),
            client = NetworkSessionSyncClient(appContext),
            logger = TurboLogPushChannelLogger,
            leaseManager = leaseManager,
            onSupersededAfterSettled = {
                enqueueBackgroundTokenSyncAsync(appContext, initialDelaySeconds = 0L)
            },
            onNeedsDelayedReconciliation = { delayMs ->
                enqueueDelayedReconciliationAsync(appContext, delayMs)
            },
            captureServerIdentity = { serverUrl, sessionEpoch, prefixedToken ->
                captureAuthenticatedServerIdentity(
                    context = appContext,
                    store = storage,
                    serverUrl = serverUrl,
                    sessionEpoch = sessionEpoch,
                    prefixedToken = prefixedToken,
                )
            },
            persistServerConfirmation = { captured ->
                persistCapturedServerConfirmation(
                    context = appContext,
                    store = storage,
                    captured = captured,
                )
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
                putDouble("generation", registration.generation.toDouble())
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
