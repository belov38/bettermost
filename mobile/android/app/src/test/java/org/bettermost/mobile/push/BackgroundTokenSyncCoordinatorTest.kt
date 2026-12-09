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
        private val epochs = mutableMapOf<String, Long>()
        private val confirmed = mutableMapOf<String, Long>()
        private val deferred = mutableMapOf<String, Long>()
        private val ambiguous = mutableMapOf<String, Long>()
        private val clientSyncRequired = mutableSetOf<String>()
        private var enqueueRetryPending = false

        private fun key(serverUrl: String, epoch: Long) = "$serverUrl#$epoch"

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
        override fun getSessionEpoch(serverUrl: String): Long = epochs[serverUrl] ?: 0L

        @Synchronized
        override fun rotateSessionEpoch(serverUrl: String): Long {
            val next = (epochs[serverUrl] ?: 0L) + 1L
            epochs[serverUrl] = next
            clearDeferredForServer(serverUrl)
            return next
        }

        @Synchronized
        override fun getConfirmedGeneration(serverUrl: String, sessionEpoch: Long): Long =
            confirmed[key(serverUrl, sessionEpoch)] ?: 0L

        @Synchronized
        override fun markServerConfirmed(serverUrl: String, sessionEpoch: Long, generation: Long) {
            val k = key(serverUrl, sessionEpoch)
            val existing = confirmed[k] ?: 0L
            if (generation > existing) {
                confirmed[k] = generation
            }
            val existingDeferred = deferred[k] ?: 0L
            if (existingDeferred in 1L..generation) {
                deferred.remove(k)
            }
        }

        @Synchronized
        override fun getDeferredGeneration(serverUrl: String, sessionEpoch: Long): Long =
            deferred[key(serverUrl, sessionEpoch)] ?: 0L

        @Synchronized
        override fun markServerDeferred(serverUrl: String, sessionEpoch: Long, generation: Long) {
            val k = key(serverUrl, sessionEpoch)
            val existing = deferred[k] ?: 0L
            if (generation > existing) {
                deferred[k] = generation
            }
        }

        @Synchronized
        override fun clearDeferredForServer(serverUrl: String?) {
            if (serverUrl == null) {
                deferred.clear()
            } else {
                val prefix = "$serverUrl#"
                deferred.keys.removeAll { it == serverUrl || it.startsWith(prefix) }
            }
        }

        @Synchronized
        override fun getAmbiguousWatermark(serverUrl: String, sessionEpoch: Long): Long =
            ambiguous[key(serverUrl, sessionEpoch)] ?: 0L

        @Synchronized
        override fun markServerAmbiguous(serverUrl: String, sessionEpoch: Long, generation: Long) {
            val k = key(serverUrl, sessionEpoch)
            val existing = ambiguous[k] ?: 0L
            if (generation > existing) {
                ambiguous[k] = generation
            }
        }

        @Synchronized
        override fun clearAmbiguousWatermark(serverUrl: String, sessionEpoch: Long, reconciledGeneration: Long) {
            val k = key(serverUrl, sessionEpoch)
            val existing = ambiguous[k] ?: 0L
            if (existing in 1L..reconciledGeneration) {
                ambiguous.remove(k)
            }
        }

        @Synchronized
        override fun requiresClientSync(serverUrl: String): Boolean = serverUrl in clientSyncRequired

        @Synchronized
        override fun setRequiresClientSync(serverUrl: String, required: Boolean) {
            if (required) clientSyncRequired.add(serverUrl) else clientSyncRequired.remove(serverUrl)
        }

        @Synchronized
        override fun isEnqueueRetryPending(): Boolean = enqueueRetryPending

        @Synchronized
        override fun setEnqueueRetryPending(pending: Boolean) {
            enqueueRetryPending = pending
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

    private fun alwaysOkLocalUpdater(store: PendingSyncStore, recorded: MutableList<String>? = null) =
        object : DeviceTokenUpdater {
            override fun updateLocalDeviceTokenIfCurrent(expectedGeneration: Long, prefixedToken: String): Boolean {
                val latest = store.getLatestTokenSnapshot() ?: return false
                if (latest.generation != expectedGeneration || latest.prefixedToken != prefixedToken) {
                    return false
                }
                recorded?.add(prefixedToken)
                return true
            }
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
            localUpdater = alwaysOkLocalUpdater(store, updatedLocal),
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
            localUpdater = alwaysOkLocalUpdater(store),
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
            localUpdater = alwaysOkLocalUpdater(store),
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
    fun refusesCleartextHttpInBackgroundSyncWithoutSendingCredentialsOrConfirming() {
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val sent = mutableListOf<String>()
        val completedHandovers = mutableListOf<String>()

        assertTrue(isHttpsServerUrl("https://secure.example"))
        assertFalse(isHttpsServerUrl("http://cleartext.example"))
        assertFalse(isHttpsServerUrl("ftp://invalid.example"))
        assertFalse(isHttpsServerUrl(""))

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("http://cleartext.example", "https://secure.example")
            },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { serverUrl, _ ->
                sent.add(serverUrl)
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(listOf("https://secure.example"), sent)
        assertEquals(0L, store.getConfirmedGeneration("http://cleartext.example"))
        assertEquals(1L, store.getConfirmedGeneration("https://secure.example"))
        assertEquals(emptyList<String>(), completedHandovers)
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
            localUpdater = alwaysOkLocalUpdater(store),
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
    fun sessionEpochDistinguishesLogoutReloginAtSameUrlAndRejectsOldSessionConfirmation() {
        val serverUrl = "https://shared.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val leaseManager = ServerSyncLeaseManager()
        val sent = mutableListOf<Pair<Long, String>>()

        // Account A logs in (epoch 1) and confirms gen 1.
        val epochA = store.rotateSessionEpoch(serverUrl)
        val leaseA = leaseManager.acquire(serverUrl, store)!!
        assertEquals(epochA, leaseA.sessionEpoch)
        val compA = leaseManager.complete(serverUrl, leaseA.leaseId, leaseA.generation, leaseA.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
        assertTrue(compA.confirmedUpToLatest)

        // Account A starts an in-flight PUT for gen 2, then logs out & Account B logs in at SAME URL (epoch 2 -> 3).
        store.rotateTo("rustore_rn-v2:tok-2")
        val staleInFlightLeaseA = leaseManager.acquire(serverUrl, store)!!
        assertEquals(epochA, staleInFlightLeaseA.sessionEpoch)

        store.rotateSessionEpoch(serverUrl) // logout A
        val epochB = store.rotateSessionEpoch(serverUrl) // login B

        // Old in-flight completion from Account A MUST be rejected and NOT confirm Account B!
        val staleComp = leaseManager.complete(
            serverUrl,
            staleInFlightLeaseA.leaseId,
            staleInFlightLeaseA.generation,
            staleInFlightLeaseA.sessionEpoch,
            SyncHttpOutcome.SUCCESS,
            store,
        )
        assertTrue(staleComp.superseded)
        assertFalse(staleComp.confirmedUpToLatest)
        assertEquals(0L, store.getConfirmedGeneration(serverUrl, epochB))

        // Background worker MUST sync Account B (cannot reuse Account A's confirmation).
        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf(serverUrl)
            },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { url, token ->
                sent.add(store.getSessionEpoch(url) to token)
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
        )
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf(epochB to "rustore_rn-v2:tok-2"), sent)
        assertEquals(2L, store.getConfirmedGeneration(serverUrl, epochB))
    }

    @Test
    fun ambiguousTransportFailureTriggersSingleBoundedReconciliationPassForLatestToken() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        val leaseManager = ServerSyncLeaseManager()
        val sent = mutableListOf<String>()
        val reconcileSignals = AtomicInteger(0)
        val handovers = mutableListOf<String>()

        var failAmbiguously = true
        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf(serverUrl)
            },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { _, token ->
                sent.add(token)
                if (failAmbiguously && token == "rustore_rn-v2:tok-A") {
                    SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE
                } else {
                    SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
            onNeedsDelayedReconciliation = { reconcileSignals.incrementAndGet() },
            onAllServersConfirmed = { handovers.add(it) },
        )

        // 1. tok-A suffers ambiguous transport drop (server might still commit A late).
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(emptyList<String>(), handovers)

        // 2. Rotation to tok-B (gen 2) succeeds -> triggers ONE bounded delayed reconciliation pass!
        failAmbiguously = false
        store.rotateTo("rustore_rn-v2:tok-B")
        assertEquals(BackgroundSyncResult.RECONCILE_DELAYED, coordinator.syncPending())
        assertTrue(reconcileSignals.get() >= 1)
        assertEquals(emptyList<String>(), handovers)

        // 3. Delayed reconciliation pass re-sends tok-B once, clears watermark, closes handover.
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(listOf("rustore_rn-v2:tok-B"), handovers)
        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B", "rustore_rn-v2:tok-B"), sent)

        // 4. Further runs are a no-op (strictly bounded, zero infinite retries).
        sent.clear()
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(emptyList<String>(), sent)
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
                override fun updateLocalDeviceTokenIfCurrent(expectedGeneration: Long, prefixedToken: String) = false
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
            localUpdater = alwaysOkLocalUpdater(store),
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
        val localUpdater = alwaysOkLocalUpdater(store)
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

        val jsLeaseA = leaseManager.acquire(serverUrl, store)
        assertNotNull(jsLeaseA)
        assertEquals("rustore_rn-v2:tok-A", jsLeaseA!!.prefixedToken)
        assertEquals(1L, jsLeaseA.generation)
        assertTrue(handoverGate.hasPendingSync())

        store.rotateTo("rustore_rn-v2:tok-B")
        val pool = Executors.newSingleThreadExecutor()
        try {
            val nativeRun = pool.submit<BackgroundSyncResult> {
                nativeStartedWaiting.countDown()
                bgCoordinator.syncPending()
            }
            assertTrue(nativeStartedWaiting.await(5, TimeUnit.SECONDS))
            Thread.sleep(50)

            assertFalse(nativeRun.isDone)
            synchronized(serverObservedTokens) {
                assertEquals(emptyList<String>(), serverObservedTokens)
            }

            synchronized(serverObservedTokens) {
                serverObservedTokens.add(jsLeaseA.prefixedToken)
            }
            val jsCompletion = leaseManager.complete(
                serverUrl,
                jsLeaseA.leaseId,
                jsLeaseA.generation,
                jsLeaseA.sessionEpoch,
                SyncHttpOutcome.SUCCESS,
                store,
            )
            assertTrue(jsCompletion.superseded)
            assertFalse(jsCompletion.confirmedUpToLatest)
            assertEquals(1L, store.getConfirmedGeneration(serverUrl))
            assertTrue(handoverGate.hasPendingSync())

            assertEquals(BackgroundSyncResult.SUCCESS, nativeRun.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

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
            localUpdater = alwaysOkLocalUpdater(store),
            client = asyncClient,
            logger = NoOpLogger,
            leaseManager = leaseManager,
            waitTimeoutMs = 50L,
            onSupersededAfterSettled = { supersededSignals.incrementAndGet() },
        )

        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertTrue(leaseManager.hasActiveLease(serverUrl))
        assertNotNull(heldPutCallback.get())

        store.rotateTo("rustore_rn-v2:tok-B")
        val pool = Executors.newSingleThreadExecutor()
        try {
            val run2 = pool.submit<BackgroundSyncResult> { coordinator.syncPending() }
            Thread.sleep(60)
            assertFalse("Run 2 must not bypass held lease while timed-out PUT A can still commit", run2.isDone)
            synchronized(serverObservedTokens) {
                assertEquals(emptyList<String>(), serverObservedTokens)
            }

            heldPutCallback.get()!!.invoke(SyncHttpOutcome.SUCCESS)
            assertEquals(1, supersededSignals.get())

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

        val reg = channelCoordinator.register(preferRuStore = true)
        assertNotNull(reg)
        assertEquals(2L, reg!!.generation)
        assertEquals(0, fcm.deleteTokenCalls)

        var dbServers: List<String>? = listOf("https://srv-a.example", "https://srv-b.example")
        val gate = AuthoritativeHandoverGate(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls(): List<String>? = dbServers
            },
            localUpdater = alwaysOkLocalUpdater(store),
            leaseManager = leaseManager,
            coordinator = channelCoordinator,
            logger = NoOpLogger,
        )

        store.markServerConfirmed("https://srv-a.example", 0L, 2L)
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(0, fcm.deleteTokenCalls)
        assertTrue(gate.hasPendingSync())

        dbServers = null
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(0, fcm.deleteTokenCalls)
        assertTrue(gate.hasPendingSync())

        dbServers = listOf("https://srv-a.example", "https://srv-b.example")
        store.markServerConfirmed("https://srv-b.example", 0L, 2L)
        assertTrue(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(1, fcm.deleteTokenCalls)
        assertFalse(gate.hasPendingSync())
    }
}
