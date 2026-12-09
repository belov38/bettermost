package org.bettermost.mobile.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableMap
import com.mattermost.helpers.DatabaseHelper
import com.mattermost.helpers.Network
import com.mattermost.helpers.ResolvePromise
import com.mattermost.helpers.database_extension.getActiveServerUrls
import com.mattermost.helpers.database_extension.updateDeviceToken
import org.bettermost.mobile.BuildConfig
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

enum class SyncHttpOutcome {
    SUCCESS,
    RETRYABLE_FAILURE,
    PERMANENT_FAILURE,
}

enum class BackgroundSyncResult {
    NO_TOKEN,
    SUCCESS,
    RETRY,
}

interface PendingSyncStore {
    fun getLatestPrefixedToken(): String?
    fun getSyncedServersForToken(prefixedToken: String): Set<String>
    fun markServerSyncedForToken(prefixedToken: String, serverUrl: String)
    fun clearSyncedServersIfTokenChanged(prefixedToken: String)
}

interface ServerListProvider {
    fun getActiveServerUrls(): List<String>
}

interface DeviceTokenUpdater {
    fun updateLocalDeviceToken(prefixedToken: String)
}

interface ServerSessionSyncClient {
    fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome
}

/**
 * Pure Kotlin coordinator for syncing a rotated device token to active servers
 * from a background process without ReactContext.
 *
 * Guarantees:
 * - Always syncs the latest persisted token (never rolls back to an older token).
 * - Updates local app.db Global.deviceToken so background ES256 signature
 *   verification matches the rotated token before the app is opened.
 * - Retries transient network/5xx/429 errors per-server while marking permanent
 *   4xx client/auth rejections done so WorkManager does not spin indefinitely.
 */
class BackgroundTokenSyncCoordinator(
    private val store: PendingSyncStore,
    private val serverListProvider: ServerListProvider,
    private val localUpdater: DeviceTokenUpdater,
    private val client: ServerSessionSyncClient,
    private val logger: PushChannelLogger,
    private val onAllServersSynced: ((String) -> Unit)? = null,
) {
    fun syncPending(): BackgroundSyncResult {
        val latestToken = store.getLatestPrefixedToken()?.trim()
        if (latestToken.isNullOrEmpty()) {
            logger.debug("BackgroundTokenSync: no active push token to sync")
            return BackgroundSyncResult.NO_TOKEN
        }

        store.clearSyncedServersIfTokenChanged(latestToken)
        localUpdater.updateLocalDeviceToken(latestToken)

        val servers = serverListProvider.getActiveServerUrls()
        if (servers.isEmpty()) {
            logger.debug("BackgroundTokenSync: no active servers to sync")
            onAllServersSynced?.invoke(latestToken)
            return BackgroundSyncResult.SUCCESS
        }

        val alreadySynced = store.getSyncedServersForToken(latestToken)
        var needsRetry = false

        for (serverUrl in servers) {
            if (serverUrl in alreadySynced) {
                continue
            }

            // If a newer rotation superseded this token mid-run, abort sending the
            // stale token and let the next run sync the newer one.
            val currentLatest = store.getLatestPrefixedToken()?.trim()
            if (currentLatest != latestToken) {
                logger.debug("BackgroundTokenSync: superseded by newer token; deferring to next run")
                return BackgroundSyncResult.RETRY
            }

            val outcome = try {
                client.syncDeviceToken(serverUrl, latestToken)
            } catch (e: Exception) {
                logger.warn("BackgroundTokenSync: request threw ${e.javaClass.simpleName}")
                SyncHttpOutcome.RETRYABLE_FAILURE
            }

            when (outcome) {
                SyncHttpOutcome.SUCCESS -> {
                    store.markServerSyncedForToken(latestToken, serverUrl)
                }
                SyncHttpOutcome.PERMANENT_FAILURE -> {
                    logger.warn("BackgroundTokenSync: server rejected device token permanently; skipping retries for this token")
                    store.markServerSyncedForToken(latestToken, serverUrl)
                }
                SyncHttpOutcome.RETRYABLE_FAILURE -> {
                    needsRetry = true
                }
            }
        }

        if (!needsRetry) {
            onAllServersSynced?.invoke(latestToken)
            return BackgroundSyncResult.SUCCESS
        }
        return BackgroundSyncResult.RETRY
    }
}

class DatabaseServerListProvider(
    private val context: Context,
) : ServerListProvider {
    override fun getActiveServerUrls(): List<String> {
        DatabaseHelper.instance?.init(context)
        return DatabaseHelper.instance?.getActiveServerUrls() ?: emptyList()
    }
}

class DatabaseDeviceTokenUpdater(
    private val context: Context,
) : DeviceTokenUpdater {
    override fun updateLocalDeviceToken(prefixedToken: String) {
        DatabaseHelper.instance?.init(context)
        DatabaseHelper.instance?.updateDeviceToken(prefixedToken)
    }
}

class NetworkSessionSyncClient(
    private val context: Context,
) : ServerSessionSyncClient {
    override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
        Network.init(context)

        val notificationsDisabled = try {
            !NotificationManagerCompat.from(context).areNotificationsEnabled()
        } catch (_: Exception) {
            false
        }

        val headers = Arguments.createMap().apply {
            putString("Content-Type", "application/json")
        }
        val body = Arguments.createMap().apply {
            putString("device_id", prefixedToken)
            putString("device_notification_disabled", notificationsDisabled.toString())
            putString("mobile_version", BuildConfig.VERSION_NAME)
        }
        val options = Arguments.createMap().apply {
            putMap("headers", headers)
            putMap("body", body)
        }

        val latch = CountDownLatch(1)
        val outcome = AtomicReference(SyncHttpOutcome.RETRYABLE_FAILURE)

        val promise = object : ResolvePromise() {
            private fun fail() {
                outcome.set(SyncHttpOutcome.RETRYABLE_FAILURE)
                latch.countDown()
            }

            override fun resolve(value: Any?) {
                val map = value as? ReadableMap
                val statusCode = if (map != null && map.hasKey("code")) map.getInt("code") else 0
                outcome.set(classifyHttpStatus(statusCode))
                latch.countDown()
            }

            override fun reject(code: String) = fail()
            override fun reject(code: String, message: String?) = fail()
            override fun reject(code: String, throwable: Throwable?) = fail()
            override fun reject(code: String, message: String?, throwable: Throwable?) = fail()
            override fun reject(throwable: Throwable) = fail()
            override fun reject(throwable: Throwable, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, throwable: Throwable?, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String, message: String?, userInfo: com.facebook.react.bridge.WritableMap) = fail()
            override fun reject(code: String?, message: String?, throwable: Throwable?, userInfo: com.facebook.react.bridge.WritableMap?) = fail()
        }

        Network.put(serverUrl, "/api/v4/users/sessions/device", options, promise)

        val completed = latch.await(30, TimeUnit.SECONDS)
        if (!completed) {
            return SyncHttpOutcome.RETRYABLE_FAILURE
        }
        return outcome.get()
    }

    companion object {
        fun classifyHttpStatus(statusCode: Int): SyncHttpOutcome = when {
            statusCode in 200..299 -> SyncHttpOutcome.SUCCESS
            statusCode == 400 || statusCode == 401 || statusCode == 403 || statusCode == 404 -> SyncHttpOutcome.PERMANENT_FAILURE
            else -> SyncHttpOutcome.RETRYABLE_FAILURE
        }
    }
}

class PushTokenSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : Worker(appContext, params) {
    override fun doWork(): Result {
        return when (AndroidPushChannelManager.runBackgroundTokenSync(applicationContext)) {
            BackgroundSyncResult.RETRY -> Result.retry()
            BackgroundSyncResult.SUCCESS, BackgroundSyncResult.NO_TOKEN -> Result.success()
        }
    }
}
