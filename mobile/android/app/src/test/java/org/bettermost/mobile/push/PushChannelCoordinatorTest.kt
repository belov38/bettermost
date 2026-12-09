package org.bettermost.mobile.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushChannelCoordinatorTest {
    private class FakeAdapter(
        override val providerId: String,
        var configured: Boolean = true,
        var available: Boolean = true,
        var currentToken: String? = null,
        var getTokenError: Exception? = null,
        var deleteTokenError: Exception? = null,
    ) : PushChannelAdapter {
        var getTokenCalls = 0
        var deleteTokenCalls = 0

        override fun isConfigured(): Boolean = configured
        override fun isAvailable(): Boolean = available
        override fun getToken(): String? {
            getTokenCalls++
            getTokenError?.let { throw it }
            return currentToken
        }

        override fun deleteToken() {
            deleteTokenCalls++
            deleteTokenError?.let { throw it }
        }
    }

    private class InMemoryStorage(
        private var provider: String? = null,
        private var token: String? = null,
    ) : PushChannelStorage {
        override fun getActiveProvider(): String? = provider
        override fun getActiveToken(): String? = token
        override fun saveActiveRegistration(providerId: String, token: String) {
            this.provider = providerId
            this.token = token
        }
    }

    private object NoOpLogger : PushChannelLogger {
        override fun debug(message: String) = Unit
        override fun warn(message: String) = Unit
    }

    @Test
    fun selectsFcmFirstByDefaultWithoutCallingRuStore() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, reg!!.provider)
        assertEquals("fcm-tok-1", reg.token)
        assertTrue(reg.changed)
        assertEquals(1, fcm.getTokenCalls)
        assertEquals(0, rustore.getTokenCalls)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, storage.getActiveProvider())
    }

    @Test
    fun fallsBackToRuStoreWhenGmsUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals("rs-tok-1", reg.token)
        assertTrue(reg.changed)
        assertEquals(0, fcm.getTokenCalls)
        assertEquals(1, rustore.getTokenCalls)
    }

    @Test
    fun fallsBackToRuStoreWhenFcmTokenFetchThrows() {
        val fcm = FakeAdapter(
            PushChannelCoordinator.PROVIDER_FCM,
            getTokenError = RuntimeException("SERVICE_NOT_AVAILABLE"),
        )
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-fallback")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals("rs-tok-fallback", reg.token)
    }

    @Test
    fun prefersRuStoreWhenInstalledFromRuStoreAndFallsBackToFcmIfUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok-1")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val first = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, first?.provider)
        assertEquals(0, fcm.getTokenCalls)

        // If user signs out of RuStore / removes distributor, fall back cleanly to FCM and clean up RuStore token.
        rustore.available = false
        val second = coordinator.register(preferRuStore = true)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, second?.provider)
        assertEquals("fcm-tok-1", second?.token)
        assertTrue(second?.changed == true)
        assertEquals(1, rustore.deleteTokenCalls)
    }

    @Test
    fun unconfiguredRuStoreIsNeverUsedEvenWhenFcmUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, configured = false, currentToken = "rs-tok")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = true)

        assertNull(reg)
        assertEquals(0, rustore.getTokenCalls)
        assertFalse(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_RUSTORE))
    }

    @Test
    fun switchingFromFcmToRuStoreDeletesOldFcmTokenBestEffort() {
        val fcm = FakeAdapter(
            PushChannelCoordinator.PROVIDER_FCM,
            available = false,
            deleteTokenError = RuntimeException("offline"),
        )
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-new")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_FCM,
            token = "old-fcm-token",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, reg!!.provider)
        assertEquals("rs-tok-new", reg.token)
        assertTrue(reg.changed)
        assertEquals(1, fcm.deleteTokenCalls)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
    }

    @Test
    fun reRegisteringSameTokenReportsUnchanged() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, available = false)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-tok-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        val reg = coordinator.register(preferRuStore = false)

        assertNotNull(reg)
        assertFalse(reg!!.changed)
        assertEquals(0, fcm.deleteTokenCalls)
        assertEquals(0, rustore.deleteTokenCalls)
    }

    @Test
    fun tokenRotationUpdatesActiveProviderAndIgnoresInactiveProvider() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok-1")
        val storage = InMemoryStorage(
            provider = PushChannelCoordinator.PROVIDER_RUSTORE,
            token = "rs-tok-1",
        )
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        // Active provider rotates -> accepted & marked changed.
        val rotated = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(rotated)
        assertEquals("rs-tok-2", rotated!!.token)
        assertTrue(rotated.changed)
        assertEquals("rs-tok-2", storage.getActiveToken())

        // Duplicate token -> changed = false.
        val same = coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        assertNotNull(same)
        assertFalse(same!!.changed)

        // Blank token -> ignored.
        assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_RUSTORE, "   "))

        // Inactive provider cannot hijack active RuStore channel.
        assertNull(coordinator.onProviderTokenRotated(PushChannelCoordinator.PROVIDER_FCM, "hijack-token"))
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, storage.getActiveProvider())
        assertEquals("rs-tok-2", storage.getActiveToken())
    }

    @Test
    fun incomingMessageAcceptanceEnforcesSingleActiveChannel() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "fcm-tok")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-tok")
        val storage = InMemoryStorage()
        val coordinator = PushChannelCoordinator(listOf(fcm, rustore), storage, NoOpLogger)

        // Before initial registration, configured provider is allowed.
        assertTrue(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_RUSTORE))

        // Once FCM is active, RuStore messages are ignored.
        storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_FCM, "fcm-tok")
        assertFalse(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertTrue(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_FCM))

        // Once switched to RuStore, RuStore messages are accepted.
        storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok")
        assertTrue(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_RUSTORE))
        assertFalse(coordinator.shouldAcceptIncomingMessage(PushChannelCoordinator.PROVIDER_FCM))
    }
}
