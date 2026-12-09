package org.bettermost.mobile.push

import android.content.Context
import android.content.ContextWrapper
import android.content.res.Resources
import com.huawei.agconnect.AGConnectInstance
import com.huawei.agconnect.config.AGConnectServicesConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.nio.charset.StandardCharsets

/**
 * Verifies the cold-start behavior of `HuaweiPushProvider` against the real
 * `agconnect-core` AAR when `AGConnectInitializeProvider` has already created
 * an empty default `AGConnectInstance` before `Application.onCreate()`.
 */
class HuaweiPushProviderColdStartTest {

    @Suppress("DEPRECATION")
    private class EmptyResources : Resources(null, null, null) {
        override fun getIdentifier(name: String?, defType: String?, defPackage: String?): Int = 0
    }

    private class MinimalContext : ContextWrapper(null) {
        private val emptyResources = EmptyResources()
        override fun getApplicationContext(): Context = this
        override fun getPackageName(): String = "org.bettermost.mobile"
        override fun getResources(): Resources = emptyResources
    }

    @Test
    @Suppress("DEPRECATION")
    fun overlaysDefaultAgcInstanceCreatedBeforeAppStartAndExposesAppIdWithoutSecrets() {
        val context = MinimalContext()

        // Step 1: Simulate AGConnectInitializeProvider running before Application.onCreate().
        AGConnectInstance.initialize(context)
        val initialInstance = AGConnectInstance.getInstance()
        assertNotNull("AGConnectInitializeProvider initializes a default instance", initialInstance)
        assertNull(
            "Default SecurityResourcesReader has no agcp-generated client/app_id",
            HuaweiPushProvider.readAppIdFromInstance(initialInstance),
        )

        // Step 2: Overlay from a sanitized agconnect-services.json payload (no client_secret / api_key).
        val sanitizedJson = """
            {
              "configuration_version": "3.0",
              "region": "DE",
              "agcgw": {
                "url": "connect-dre.hispace.hicloud.com",
                "backurl": "connect-dre.dbankcloud.cn"
              },
              "client": {
                "app_id": "109876543",
                "cp_id": "260000001",
                "client_id": "109876543",
                "project_id": "700000001",
                "package_name": "org.bettermost.mobile"
              },
              "app_info": {
                "app_id": "109876543",
                "package_name": "org.bettermost.mobile"
              }
            }
        """.trimIndent().toByteArray(StandardCharsets.UTF_8)

        val configured = HuaweiPushProvider.configureAgcFromBytes(context, sanitizedJson)
        assertNotNull(configured)

        // Both AGConnectInstance.getInstance() and AGConnectServicesConfig.fromContext()
        // must now resolve client/app_id and metadata, while secrets remain absent.
        assertEquals("109876543", HuaweiPushProvider.resolveAppId(context))
        assertEquals("109876543", AGConnectInstance.getInstance().options.getString("client/app_id"))
        assertEquals("260000001", AGConnectInstance.getInstance().options.getString("client/cp_id"))
        assertEquals("109876543", AGConnectServicesConfig.fromContext(context).getString("client/app_id"))
        assertEquals("260000001", AGConnectServicesConfig.fromContext(context).getString("client/cp_id"))
        assertEquals("connect-dre.hispace.hicloud.com", AGConnectServicesConfig.fromContext(context).getString("agcgw/url"))
        assertEquals("", AGConnectInstance.getInstance().options.getString("client/client_secret", ""))
        assertEquals("", AGConnectInstance.getInstance().options.getString("client/api_key", ""))
    }
}
