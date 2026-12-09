package org.bettermost.mobile.push

import android.content.Context
import android.content.pm.PackageManager
import com.huawei.agconnect.AGConnectInstance
import com.huawei.agconnect.AGConnectOptionsBuilder
import com.huawei.agconnect.config.AGConnectServicesConfig
import com.huawei.hms.aaid.HmsInstanceId
import com.huawei.hms.api.ConnectionResult
import com.huawei.hms.api.HuaweiApiAvailability
import com.huawei.hms.common.ApiException
import com.huawei.hms.push.HmsMessaging
import com.mattermost.turbolog.TurboLog
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors

/**
 * Huawei Push Kit provider for Android devices running HMS Core without Google
 * Play Services.
 *
 * `agconnect-core`'s `AGConnectInitializeProvider` initializes an empty default
 * `AGConnectInstance` before `Application.onCreate()`. Therefore we explicitly
 * check whether the active `AGConnectInstance` has a valid `client/app_id` and,
 * if not, re-initialize it with a resettable `ByteArrayInputStream` loaded from
 * the sanitized `assets/agconnect-services.json` artifact (which overlays both
 * `AGConnectServicesConfig` and the default `AGConnectInstance`).
 */
class HuaweiPushProvider : PushProvider {
    companion object {
        const val PROVIDER_PREFIX = "huawei_rn"
        const val ACK_PLATFORM = "huawei"
        private const val TAG = "HuaweiPushProvider"
        private const val AGC_ASSET_FILE = "agconnect-services.json"
        private const val MANIFEST_APP_ID_KEY = "com.huawei.hms.client.appid"
        private const val PLACEHOLDER_APP_ID = "YOUR_HUAWEI_APP_ID"

        private val initLock = Any()
        private val executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "bettermost-hms-push").apply { isDaemon = true }
        }

        private fun normalizeAppId(raw: String?): String? {
            return raw
                ?.trim()
                ?.removePrefix("appid=")
                ?.takeIf { it.isNotBlank() && it != PLACEHOLDER_APP_ID }
        }

        internal fun readAppIdFromInstance(instance: AGConnectInstance?): String? {
            val opts = instance?.options ?: return null
            return try {
                normalizeAppId(opts.getString("client/app_id"))
                    ?: normalizeAppId(opts.getString("app_info/app_id"))
            } catch (_: Throwable) {
                null
            }
        }

        @Suppress("DEPRECATION")
        private fun applyJsonParamsToConfig(config: AGConnectServicesConfig, prefix: String, json: JSONObject) {
            val keys = json.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val path = if (prefix.isEmpty()) key else "$prefix/$key"
                when (val value = json.opt(key)) {
                    is JSONObject -> applyJsonParamsToConfig(config, path, value)
                    is String -> if (value.isNotBlank()) {
                        config.setParam(path, value)
                    }
                }
            }
        }

        /**
         * Overlays the default `AGConnectInstance` and `AGConnectServicesConfig`
         * from raw JSON bytes using a resettable `ByteArrayInputStream`, even if
         * `AGConnectInitializeProvider` already initialized an empty default instance
         * and its legacy `AGConnectServicesConfig` already created an empty
         * `SecurityResourcesReader`.
         */
        @Suppress("DEPRECATION")
        internal fun configureAgcFromBytes(context: Context, jsonBytes: ByteArray): AGConnectInstance? {
            synchronized(initLock) {
                return try {
                    val appContext = context.applicationContext ?: context
                    val builder = AGConnectOptionsBuilder()
                        .setInputStream(ByteArrayInputStream(jsonBytes))
                    AGConnectInstance.initialize(appContext, builder)
                    val instance = AGConnectInstance.getInstance()

                    // AGConnectServicesConfig.overlayWith() is ignored if its lazy
                    // ConfigReader was already created by an earlier read; setParam()
                    // populates the in-memory override map checked before ConfigReader.
                    val legacyConfig = AGConnectServicesConfig.fromContext(appContext)
                    val parsed = JSONObject(String(jsonBytes, StandardCharsets.UTF_8))
                    applyJsonParamsToConfig(legacyConfig, "", parsed)
                    instance?.options?.routePolicy?.let { legacyConfig.setRoutePolicy(it) }

                    instance
                } catch (_: Throwable) {
                    null
                }
            }
        }

        internal fun ensureAgcConfigured(context: Context): AGConnectInstance? {
            val current = AGConnectInstance.getInstance()
            if (readAppIdFromInstance(current) != null) {
                return current
            }

            synchronized(initLock) {
                val rechecked = AGConnectInstance.getInstance()
                if (readAppIdFromInstance(rechecked) != null) {
                    return rechecked
                }

                val jsonBytes = try {
                    context.assets.open(AGC_ASSET_FILE).use { it.readBytes() }
                } catch (_: Throwable) {
                    return rechecked
                }

                return configureAgcFromBytes(context, jsonBytes)
            }
        }

        internal fun resolveAppId(context: Context): String? {
            val instance = ensureAgcConfigured(context)
            return readAppIdFromInstance(instance) ?: normalizeAppId(readManifestAppId(context))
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
        val appContext = context.applicationContext ?: context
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
