package org.bettermost.mobile.push

import android.app.Application

/**
 * Default no-op RuStore bridge compiled when RUSTORE_PROJECT_ID is unset.
 * Ensures default builds contain zero RuStore/VK SDK classes or manifest entries.
 */
object RuStorePushInitializer {
    fun isProjectConfigured(): Boolean = false

    fun initIfConfigured(@Suppress("UNUSED_PARAMETER") application: Application): Boolean = false
}

class RuStoreChannelAdapter : PushChannelAdapter {
    override val providerId: String = PushChannelCoordinator.PROVIDER_RUSTORE

    override fun isConfigured(): Boolean = false

    override fun isAvailable(): Boolean = false

    override fun getToken(): String? = null

    override fun deleteToken() = Unit
}
