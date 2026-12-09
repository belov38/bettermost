package org.bettermost.mobile.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class BackgroundTokenSyncCoordinatorTest {
    private class InMemoryPendingSyncStore(
        initialProvider: String? = "rustore_rn",
        initialToken: String? = null,
    ) : PushChannelStorage, PendingSyncStore {
        private var provider: String? = if (initialToken != null) initialProvider else null
        private var rawToken: String? = initialToken?.substringAfter(":", initialToken)
        private var generation: Long = if (initialToken != null) 1L else 0L
        private var pendingCleanupProvider: String? = null
        private var pendingCleanupToken: String? = null
        private val confirmed = mutableMapOf<String, Long>()
        private val deferred = mutableMapOf<String, Long>()
        private val clientSyncRequired = mutableSetOf<String>()

        @Synchronized
        fun rotateTo(newPrefixedToken: String): Long {
            val parts = newPrefixedToken.split(":", limit = 2)
            provider = parts[0].removeSuffix("-v2")
            rawToken = parts.getOrElse(1) { newPrefixedToken }
            generation += 1L
            return generation
        }

        @Synchronized
        override fun getActiveProvider(): String? = provider

        @Synchronized
        override fun getActiveToken(): String? = rawToken

        @Synchronized
        override fun getTokenGeneration(): Long = generation

        @Synchronized
        override fun saveActiveRegistration(providerId: String, token: String): Long {
            if (provider == providerId && rawToken == token && generation > 0L) {
                return generation
            }
            provider = providerId
            rawToken = token
            generation += 1L
            return generation
        }

        @Synchronized
        override fun getPendingCleanupProvider(): String? = pendingCleanupProvider

        @Synchronized
        override fun getPendingCleanupToken(): String? = pendingCleanupToken

        @Synchronized
        override fun setPendingCleanupRegistration(providerId: String?, token: String?) {
            pendingCleanupProvider = providerId
            pendingCleanupToken = token
        }

        @Synchronized
        override fun getLatestTokenSnapshot(): TokenSnapshot? {
            val p = provider ?: return null
            val t = rawToken ?: return null
            return TokenSnapshot("$p-v2:$t", generation)
        }

        @Synchronized
        override fun getConfirmedGeneration(serverUrl: String): Long = confirmed[serverUrl] ?: 0L

        @Synchronized
        override fun markServerConfirmed(serverUrl: String, generation: Long) {
            val existing = confirmed[serverUrl] ?: 0L
            if (generation > existing) {
                confirmed[serverUrl] = generation
            }
            val existingDeferred = deferred[serverUrl] ?: 0L
            if (existingDeferred in 1L..generation) {
                deferred.remove(serverUrl)
            }
        }

        @Synchronized
        override fun getDeferredGeneration(serverUrl: String): Long = deferred[serverUrl] ?: 0L

        @Synchronized
        override fun markServerDeferred(serverUrl: String, generation: Long) {
            val existing = deferred[serverUrl] ?: 0L
            if (generation > existing) {
                deferred[serverUrl] = generation
            }
        }

        @Synchronized
        override fun clearDeferredForServer(serverUrl: String?) {
            if (serverUrl == null) {
                deferred.clear()
            } else {
                deferred.remove(serverUrl)
            }
        }

        @Synchronized
        override fun requiresClientSync(serverUrl: String): Boolean = serverUrl in clientSyncRequired

        @Synchronized
        override fun setRequiresClientSync(serverUrl: String, required: Boolean) {
            if (required) clientSyncRequired.add(serverUrl) else clientSyncRequired.remove(serverUrl)
        }
    }

    private class FakeAdapter(
        override val providerId: String,
        var currentToken: String? = null,
    ) : PushChannelAdapter {
        var deleteTokenCalls = 0
        override fun isConfigured(): Boolean = true
        override fun isAvailable(): Boolean = true
        override fun getToken(): String? = currentToken
        override fun deleteToken() {
            deleteTokenCalls++
        }
    }

    private object NoOpLogger : PushChannelLogger {
        override fun debug(message: String) = Unit
        override fun warn(message: String) = Unit
    }

    private fun syncClient(block: (String, String) -> SyncHttpOutcome): ServerSessionSyncClient {
        return object : ServerSessionSyncClient {
            override fun dispatchDeviceTokenSync(
                serverUrl: String,
                prefixedToken: String,
                onSettled: (SyncHttpOutcome) -> Unit,
            ) {
                onSettled(block(serverUrl, prefixedToken))
            }
        }
    }

    @Test
    fun syncsRotatedTokenToAllActiveServersAndUpdatesLocalDb() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val updatedLocal = mutableListOf<String>()
        val sent = mutableListOf<Pair<String, String>>()
        val completedHandovers = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://s1.example", "https://s2.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String): Boolean {
                    updatedLocal.add(prefixedToken)
                    return true
                }
            },
            client = syncClient { serverUrl, prefixedToken ->
                sent.add(serverUrl to prefixedToken)
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("rustore_rn-v2:tok-1"), updatedLocal)
        assertEquals(
            listOf("https://s1.example" to "rustore_rn-v2:tok-1", "https://s2.example" to "rustore_rn-v2:tok-1"),
            sent,
        )
        assertEquals(listOf("rustore_rn-v2:tok-1"), completedHandovers)

        sent.clear()
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(emptyList<Pair<String, String>>(), sent)
    }

    @Test
    fun retriesOnlyFailedServersAfterNetworkRecoveryWithoutRollingBackToken() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-rotated")
        var s2Online = false
        val sent = mutableListOf<Pair<String, String>>()
        val completedHandovers = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://s1.example", "https://s2.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = syncClient { serverUrl, prefixedToken ->
                sent.add(serverUrl to prefixedToken)
                if (serverUrl == "https://s2.example" && !s2Online) {
                    SyncHttpOutcome.RETRYABLE_FAILURE
                } else {
                    SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals("rustore_rn-v2:tok-rotated", store.getLatestTokenSnapshot()?.prefixedToken)
        assertEquals(emptyList<String>(), completedHandovers)

        sent.clear()
        s2Online = true
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("https://s2.example" to "rustore_rn-v2:tok-rotated"), sent)
        assertEquals(listOf("rustore_rn-v2:tok-rotated"), completedHandovers)
    }

    @Test
    fun unsupportedOldServer400DoesNotCloseHandoverOrSpinAndRetriesAfterCapabilityChange() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        var legacyUpgraded = false
        val sent = mutableListOf<String>()
        val completedHandovers = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://legacy.example", "https://modern.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = syncClient { serverUrl, _ ->
                sent.add(serverUrl)
                if (serverUrl == "https://legacy.example" && !legacyUpgraded) {
                    SyncHttpOutcome.UNSUPPORTED_OR_REJECTED
                } else {
                    SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(emptyList<String>(), completedHandovers)
        assertEquals(listOf("https://legacy.example", "https://modern.example"), sent)

        sent.clear()
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(emptyList<String>(), sent)
        assertEquals(emptyList<String>(), completedHandovers)

        legacyUpgraded = true
        store.clearDeferredForServer("https://legacy.example")
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("https://legacy.example"), sent)
        assertEquals(listOf("rustore_rn-v2:tok-1"), completedHandovers)
    }

    @Test
    fun authRequiredOrPreauthSecretServerDefersToClientSyncWithoutClosingHandover() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        store.setRequiresClientSync("https://preauth.example", true)
        val sent = mutableListOf<String>()
        val completedHandovers = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://preauth.example", "https://proxy401.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = syncClient { serverUrl, _ ->
                sent.add(serverUrl)
                SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(listOf("https://proxy401.example"), sent)
        assertEquals(emptyList<String>(), completedHandovers)

        assertEquals(SyncHttpOutcome.SUCCESS, NetworkSessionSyncClient.classifyHttpStatus(200))
        assertEquals(SyncHttpOutcome.UNSUPPORTED_OR_REJECTED, NetworkSessionSyncClient.classifyHttpStatus(400))
        assertEquals(SyncHttpOutcome.UNSUPPORTED_OR_REJECTED, NetworkSessionSyncClient.classifyHttpStatus(404))
        assertEquals(SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED, NetworkSessionSyncClient.classifyHttpStatus(401))
        assertEquals(SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED, NetworkSessionSyncClient.classifyHttpStatus(403))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(429))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(503))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(0))
    }

    @Test
    fun localDbWriteFailureOrServerListReadFailureRetriesWithoutClosingHandover() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val completedHandovers = mutableListOf<String>()
        var clientCalls = 0

        val writeFailCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = emptyList<String>()
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = false
            },
            client = syncClient { _, _ ->
                clientCalls++
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )
        assertEquals(BackgroundSyncResult.RETRY, writeFailCoordinator.syncPending())
        assertEquals(0, clientCalls)
        assertEquals(emptyList<String>(), completedHandovers)

        val readFailCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls(): List<String>? = null
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = syncClient { _, _ ->
                clientCalls++
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )
        assertEquals(BackgroundSyncResult.RETRY, readFailCoordinator.syncPending())
        assertEquals(0, clientCalls)
        assertEquals(emptyList<String>(), completedHandovers)
    }

    @Test
    fun crossOriginJsAndNativeShareSingleLeaseSoHeldJsPutANeverOverwritesNewB() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        val leaseManager = ServerSyncLeaseManager()
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)
        val serverList = object : ServerListProvider {
            override fun getActiveServerUrls() = listOf(serverUrl)
        }
        val localUpdater = object : DeviceTokenUpdater {
            override fun updateLocalDeviceToken(prefixedToken: String) = true
        }
        val handoverGate = AuthoritativeHandoverGate(store, serverList, localUpdater, leaseManager, channelCoordinator, NoOpLogger)

        val serverObservedTokens = mutableListOf<String>()
        val nativeStartedWaiting = CountDownLatch(1)

        val bgCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = serverList,
            localUpdater = localUpdater,
            client = syncClient { _, prefixedToken ->
                synchronized(serverObservedTokens) {
                    serverObservedTokens.add(prefixedToken)
                }
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
        )

        // 1. JS acquires the authoritative per-server lease for generation 1 (tok-A) and holds PUT A in flight.
        val jsLeaseA = leaseManager.acquire(serverUrl, store)
        assertNotNull(jsLeaseA)
        assertEquals("rustore_rn-v2:tok-A", jsLeaseA!!.prefixedToken)
        assertEquals(1L, jsLeaseA.generation)
        assertTrue(handoverGate.hasPendingSync())

        // 2. While JS PUT A is held in flight, rotation B arrives (gen 2) and Native Worker tries to sync B.
        store.rotateTo("rustore_rn-v2:tok-B")
        val pool = Executors.newSingleThreadExecutor()
        try {
            val nativeRun = pool.submit<BackgroundSyncResult> {
                nativeStartedWaiting.countDown()
                bgCoordinator.syncPending()
            }
            assertTrue(nativeStartedWaiting.await(5, TimeUnit.SECONDS))
            Thread.sleep(50)

            // Native worker MUST still be blocked waiting on JS's lease; server has NOT received B yet.
            assertFalse(nativeRun.isDone)
            synchronized(serverObservedTokens) {
                assertEquals(emptyList<String>(), serverObservedTokens)
            }

            // 3. Held JS PUT A finally finishes on the server and completes its lease (gen 1 ONLY).
            synchronized(serverObservedTokens) {
                serverObservedTokens.add(jsLeaseA.prefixedToken)
            }
            val jsCompletion = leaseManager.complete(serverUrl, jsLeaseA.leaseId, jsLeaseA.generation, SyncHttpOutcome.SUCCESS, store)
            assertTrue(jsCompletion.superseded)
            assertFalse(jsCompletion.confirmedUpToLatest)
            assertEquals(1L, store.getConfirmedGeneration(serverUrl))
            // Pending MUST remain true after stale gen 1 completion because gen 2 is unconfirmed!
            assertTrue(handoverGate.hasPendingSync())

            // 4. Native worker now acquires lease strictly AFTER A settled and writes tok-B.
            assertEquals(BackgroundSyncResult.SUCCESS, nativeRun.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        // Exact deterministic server state: [tok-A, tok-B], final token = tok-B, pending = false!
        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B"), serverObservedTokens)
        assertEquals(2L, store.getConfirmedGeneration(serverUrl))
        assertFalse(handoverGate.hasPendingSync())
    }

    @Test
    fun localLatchTimeoutDoesNotReleaseInFlightPutWhileItCanStillCommit() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        val leaseManager = ServerSyncLeaseManager()
        val serverObservedTokens = mutableListOf<String>()
        val heldPutCallback = AtomicReference<((SyncHttpOutcome) -> Unit)?>(null)
        val supersededSignals = AtomicInteger(0)

        val asyncClient = object : ServerSessionSyncClient {
            override fun dispatchDeviceTokenSync(
                serverUrl: String,
                prefixedToken: String,
                onSettled: (SyncHttpOutcome) -> Unit,
            ) {
                if (prefixedToken == "rustore_rn-v2:tok-A") {
                    // Hold PUT A in flight past waitTimeoutMs!
                    heldPutCallback.set { outcome ->
                        synchronized(serverObservedTokens) {
                            serverObservedTokens.add(prefixedToken)
                        }
                        onSettled(outcome)
                    }
                } else {
                    synchronized(serverObservedTokens) {
                        serverObservedTokens.add(prefixedToken)
                    }
                    onSettled(SyncHttpOutcome.SUCCESS)
                }
            }
        }

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf(serverUrl)
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = asyncClient,
            logger = NoOpLogger,
            leaseManager = leaseManager,
            waitTimeoutMs = 50L,
            onSupersededAfterSettled = { supersededSignals.incrementAndGet() },
        )

        // 1. Run 1 dispatches tok-A and hits local waitTimeoutMs BEFORE network settles -> RETRY, lease stays HELD!
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertTrue(leaseManager.hasActiveLease(serverUrl))
        assertNotNull(heldPutCallback.get())

        // 2. Rotation tok-B arrives; Run 2 starts on another thread and MUST wait until tok-A actually settles.
        store.rotateTo("rustore_rn-v2:tok-B")
        val pool = Executors.newSingleThreadExecutor()
        try {
            val run2 = pool.submit<BackgroundSyncResult> { coordinator.syncPending() }
            Thread.sleep(60)
            assertFalse("Run 2 must not bypass held lease while timed-out PUT A can still commit", run2.isDone)
            synchronized(serverObservedTokens) {
                assertEquals(emptyList<String>(), serverObservedTokens)
            }

            // 3. Stale PUT A finally commits on network and fires onSettled -> releases lease & signals superseded.
            heldPutCallback.get()!!.invoke(SyncHttpOutcome.SUCCESS)
            assertEquals(1, supersededSignals.get())

            // 4. Run 2 now acquires lease and sends tok-B strictly AFTER tok-A!
            assertEquals(BackgroundSyncResult.SUCCESS, run2.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B"), serverObservedTokens)
        assertEquals(2L, store.getConfirmedGeneration(serverUrl))
        assertFalse(leaseManager.hasActiveLease(serverUrl))
    }

    @Test
    fun authoritativeHandoverGateRefusesCleanupWhenAppDbHasUnconfirmedServerOrDbUnavailable() {
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM, currentToken = "old-fcm")
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE, currentToken = "rs-new")
        val store = InMemoryPendingSyncStore(initialProvider = PushChannelCoordinator.PROVIDER_FCM, initialToken = "android_rn-v2:old-fcm")
        val leaseManager = ServerSyncLeaseManager()
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)

        // Switch FCM -> RuStore (generation becomes 2, pendingCleanupProvider = android_rn).
        val reg = channelCoordinator.register(preferRuStore = true)
        assertNotNull(reg)
        assertEquals(2L, reg!!.generation)
        assertEquals(0, fcm.deleteTokenCalls)

        // app.db has TWO active servers (srv-a and srv-b), even if JS only loaded srv-a at startup!
        var dbServers: List<String>? = listOf("https://srv-a.example", "https://srv-b.example")
        val gate = AuthoritativeHandoverGate(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls(): List<String>? = dbServers
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            leaseManager = leaseManager,
            coordinator = channelCoordinator,
            logger = NoOpLogger,
        )

        // Only srv-a confirmed gen 2; JS attempts confirmTokenSynced -> native gate MUST REFUSE cleanup!
        store.markServerConfirmed("https://srv-a.example", 2L)
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(0, fcm.deleteTokenCalls)
        assertTrue(gate.hasPendingSync())

        // No active DB / DB error -> tolerates gracefully without throwing and REFUSES cleanup!
        dbServers = null
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(0, fcm.deleteTokenCalls)
        assertTrue(gate.hasPendingSync())

        // Once DB is readable and srv-b also confirms gen 2 -> handover closes and deletes old FCM token!
        dbServers = listOf("https://srv-a.example", "https://srv-b.example")
        store.markServerConfirmed("https://srv-b.example", 2L)
        assertTrue(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(1, fcm.deleteTokenCalls)
        assertFalse(gate.hasPendingSync())
    }
}
