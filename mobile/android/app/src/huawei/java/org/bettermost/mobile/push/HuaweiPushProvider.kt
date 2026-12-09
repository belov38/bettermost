package org.bettermost.mobile.push

import android.content.Context
import android.content.pm.PackageManager
import com.huawei.agconnect.AGConnectInstance
import com.huawei.agconnect.AGConnectOptionsBuilder
import com.huawei.hms.aaid.HmsInstanceId
import com.huawei.hms.api.ConnectionResult
import com.huawei.hms.api.HuaweiApiAvailability
import com.huawei.hms.common.ApiException
import com.huawei.hms.push.HmsMessaging
import com.mattermost.turbolog.TurboLog
import java.util.concurrent.Executors

/**
 * Huawei Push Kit provider for Android devices running HMS Core without Google
 * Play Services.
 *
 * Uses `AGConnectOptionsBuilder` with `assets/agconnect-services.json` so
 * Huawei Push Kit can be opted in without requiring the legacy `agcp` Gradle
 * buildscript plugin.
 */
class HuaweiPushProvider : PushProvider {
    companion object {
        const val PROVIDER_PREFIX = "huawei_rn"
        private const val TAG = "HuaweiPushProvider"
        private const val AGC_ASSET_FILE = "agconnect-services.json"
        private const val MANIFEST_APP_ID_KEY = "com.huawei.hms.client.appid"
        private const val PLACEHOLDER_APP_ID = "YOUR_HUAWEI_APP_ID"

        private val initLock = Any()
        private val executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "bettermost-hms-push").apply { isDaemon = true }
        }

        private fun ensureAgcInitialized(context: Context): AGConnectInstance? {
            AGConnectInstance.getInstance()?.let { return it }
            synchronized(initLock) {
                AGConnectInstance.getInstance()?.let { return it }
                return try {
                    context.assets.open(AGC_ASSET_FILE).use { input ->
                        val builder = AGConnectOptionsBuilder().setInputStream(input)
                        AGConnectInstance.initialize(context.applicationContext, builder)
                    }
                    AGConnectInstance.getInstance()
                } catch (_: Throwable) {
                    null
                }
            }
        }

        internal fun resolveAppId(context: Context): String? {
            val instance = ensureAgcInitialized(context)
            val fromAgc = instance?.options?.let { opts ->
                opts.getString("client/app_id")?.takeIf { it.isNotBlank() }
                    ?: opts.getString("app_info/app_id")?.takeIf { it.isNotBlank() }
            }
            val candidate = fromAgc ?: readManifestAppId(context)
            return candidate
                ?.trim()
                ?.removePrefix("appid=")
                ?.takeIf { it.isNotBlank() && it != PLACEHOLDER_APP_ID }
        }

        private fun readManifestAppId(context: Context): String? {
            return try {
                val appInfo = context.packageManager.getApplicationInfo(
                    context.packageName,
                    PackageManager.GET_META_DATA,
                )
                appInfo.metaData?.getString(MANIFEST_APP_ID_KEY)
            } catch (_: Throwable) {
                null
            }
        }
    }

    override val providerPrefix: String = PROVIDER_PREFIX

    override fun isAvailable(context: Context): Boolean {
        return try {
            if (resolveAppId(context) == null) {
                return false
            }
            HuaweiApiAvailability.getInstance().isHuaweiMobileServicesAvailable(context) == ConnectionResult.SUCCESS
        } catch (_: Throwable) {
            false
        }
    }

    override fun register(
        context: Context,
        onToken: (PushTokenResult) -> Unit,
        onError: (Throwable) -> Unit,
    ) {
        val appContext = context.applicationContext
        val appId = resolveAppId(appContext)
        if (appId == null) {
            onError(IllegalStateException("Huawei Push Kit app_id is not configured in agconnect-services.json"))
            return
        }

        executor.execute {
            try {
                // HmsInstanceId.getToken is blocking and must run off the main thread.
                // On some EMUI versions it returns "" and delivers the token asynchronously
                // via HuaweiPushMessagingService.onNewToken.
                val token = HmsInstanceId.getInstance(appContext)
                    .getToken(appId, HmsMessaging.DEFAULT_TOKEN_SCOPE)
                    .orEmpty()
                onToken(PushTokenResult(PROVIDER_PREFIX, token))
            } catch (e: ApiException) {
                TurboLog.e(TAG, "Huawei Push Kit getToken failed with statusCode=${e.statusCode}")
                onError(e)
            } catch (t: Throwable) {
                TurboLog.e(TAG, "Huawei Push Kit getToken failed: ${t.javaClass.simpleName}")
                onError(t)
            }
        }
    }
}
