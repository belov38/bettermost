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
        private val backgroundEligibleByDefault: Boolean = true,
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
        private val ambiguousNotBeforeMs = mutableMapOf<String, Long>()
        private val clientSyncRequired = mutableSetOf<String>()
        private val backgroundEligible = mutableSetOf<String>()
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
            val prefix = "$serverUrl#"
            ambiguous.keys.removeAll { it == serverUrl || it.startsWith(prefix) }
            ambiguousNotBeforeMs.keys.removeAll { it == serverUrl || it.startsWith(prefix) }
            if (!backgroundEligibleByDefault) {
                backgroundEligible.remove(serverUrl)
            }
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
        override fun getAmbiguousReconcileNotBeforeMs(serverUrl: String, sessionEpoch: Long): Long =
            ambiguousNotBeforeMs[key(serverUrl, sessionEpoch)] ?: 0L

        @Synchronized
        override fun markServerAmbiguous(
            serverUrl: String,
            sessionEpoch: Long,
            generation: Long,
            reconcileNotBeforeMs: Long,
        ) {
            val k = key(serverUrl, sessionEpoch)
            val existing = ambiguous[k] ?: 0L
            if (generation > existing) {
                ambiguous[k] = generation
            }
            if (reconcileNotBeforeMs > 0L) {
                val existingDeadline = ambiguousNotBeforeMs[k] ?: 0L
                if (reconcileNotBeforeMs > existingDeadline) {
                    ambiguousNotBeforeMs[k] = reconcileNotBeforeMs
                }
            }
        }

        @Synchronized
        override fun clearAmbiguousWatermark(serverUrl: String, sessionEpoch: Long, reconciledGeneration: Long) {
            val k = key(serverUrl, sessionEpoch)
            val existing = ambiguous[k] ?: 0L
            if (existing in 1L..reconciledGeneration) {
                ambiguous.remove(k)
                ambiguousNotBeforeMs.remove(k)
            }
        }

        @Synchronized
        override fun requiresClientSync(serverUrl: String): Boolean {
            if (!isHttpsServerUrl(serverUrl)) {
                return true
            }
            return if (backgroundEligibleByDefault) {
                serverUrl in clientSyncRequired
            } else {
                serverUrl !in backgroundEligible
            }
        }

        @Synchronized
        override fun setRequiresClientSync(serverUrl: String, required: Boolean): Boolean {
            if (backgroundEligibleByDefault) {
                if (required) clientSyncRequired.add(serverUrl) else clientSyncRequired.remove(serverUrl)
            } else {
                if (!required && isHttpsServerUrl(serverUrl)) {
                    backgroundEligible.add(serverUrl)
                } else {
                    backgroundEligible.remove(serverUrl)
                }
            }
            return true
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
        override fun isConfigured(): Boolean = true
        override fun isAvailable(): Boolean = true
        override fun getToken(): String? = currentToken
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
        var nowMs = 1_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)
        val sent = mutableListOf<String>()
        val reconcileDelays = mutableListOf<Long>()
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
            clockMs = clock,
            onNeedsDelayedReconciliation = { delayMs -> reconcileDelays.add(delayMs) },
            onAllServersConfirmed = { handovers.add(it) },
        )

        // 1. tok-A suffers ambiguous transport drop at t=1000 -> durable deadline set at t=36000.
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(36_000L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))
        assertEquals(emptyList<String>(), handovers)

        // 2. Rotation to tok-B (gen 2) succeeds at t=2000 (before deadline) -> schedules delayed reconciliation.
        nowMs = 2_000L
        failAmbiguously = false
        store.rotateTo("rustore_rn-v2:tok-B")
        assertEquals(BackgroundSyncResult.RECONCILE_DELAYED, coordinator.syncPending())
        assertEquals(listOf(34_000L), reconcileDelays)
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(emptyList<String>(), handovers)
        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B"), sent)

        // 3. An early immediate Worker fires at t=5000 (before t=36000): MUST NOT dispatch a PUT,
        //    MUST NOT consume the watermark, and MUST NOT close handover!
        nowMs = 5_000L
        assertEquals(BackgroundSyncResult.RECONCILE_DELAYED, coordinator.syncPending())
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(emptyList<String>(), handovers)
        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B"), sent)
        assertEquals(31_000L, reconcileDelays.last())

        // 4. Once durable deadline elapses (t=36000), delayed reconciliation pass re-sends tok-B once,
        //    clears watermark, and closes handover.
        nowMs = 36_000L
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(0L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))
        assertEquals(listOf("rustore_rn-v2:tok-B"), handovers)
        assertEquals(listOf("rustore_rn-v2:tok-A", "rustore_rn-v2:tok-B", "rustore_rn-v2:tok-B"), sent)

        // 5. Further runs are a no-op (strictly bounded, zero infinite retries).
        sent.clear()
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(emptyList<String>(), sent)
    }

    @Test
    fun preauthAndHttpServersCompleteDelayedReconciliationInForegroundAfterDeadlineWithoutBackgroundChurn() {
        val preauthServer = "https://preauth.example"
        val httpServer = "http://lan.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        store.setRequiresClientSync(preauthServer, true)
        store.setPendingCleanupRegistration(PushChannelCoordinator.PROVIDER_FCM, "old-fcm-tok")

        var nowMs = 10_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)
        val serverList = object : ServerListProvider {
            override fun getActiveServerUrls() = listOf(preauthServer, httpServer)
        }
        val localUpdater = alwaysOkLocalUpdater(store)
        val handoverGate = AuthoritativeHandoverGate(store, serverList, localUpdater, leaseManager, channelCoordinator, NoOpLogger)

        val bgDispatches = AtomicInteger(0)
        val bgReconcileEnqueues = AtomicInteger(0)
        val bgCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = serverList,
            localUpdater = localUpdater,
            client = syncClient { _, _ ->
                bgDispatches.incrementAndGet()
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
            clockMs = clock,
            onNeedsDelayedReconciliation = { bgReconcileEnqueues.incrementAndGet() },
        )

        // 1. JS foreground PUT A fails ambiguously on both preauth and HTTP servers at t=10000.
        for (url in listOf(preauthServer, httpServer)) {
            val leaseA = leaseManager.acquire(url, store)!!
            leaseManager.complete(url, leaseA.leaseId, leaseA.generation, leaseA.sessionEpoch, SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE, store)
            assertEquals(1L, store.getAmbiguousWatermark(url))
            assertEquals(45_000L, store.getAmbiguousReconcileNotBeforeMs(url))
        }

        // 2. Token rotates to B (gen 2) and JS foreground PUT B succeeds at t=12000 (before t=45000).
        nowMs = 12_000L
        store.rotateTo("rustore_rn-v2:tok-B")
        for (url in listOf(preauthServer, httpServer)) {
            val leaseB = leaseManager.acquire(url, store)!!
            val compB = leaseManager.complete(url, leaseB.leaseId, leaseB.generation, leaseB.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
            assertTrue(compB.needsDelayedReconciliation)
            assertTrue(compB.foregroundReconciliationOnly)
            assertEquals(33_000L, compB.reconcileDelayMs)
            assertFalse(compB.confirmedUpToLatest)
        }
        assertFalse(handoverGate.tryCompleteHandover("rustore_rn-v2:tok-B"))
        assertTrue(handoverGate.hasPendingSync())
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, store.getPendingCleanupProvider())

        // 3. Background worker running for these servers MUST defer without dispatching credentials
        //    and without uselessly enqueueing a delayed background Worker.
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, bgCoordinator.syncPending())
        assertEquals(0, bgDispatches.get())
        assertEquals(0, bgReconcileEnqueues.get())

        // 4. Early foreground retry at t=20000 MUST NOT clear the watermark yet.
        nowMs = 20_000L
        for (url in listOf(preauthServer, httpServer)) {
            val earlyLease = leaseManager.acquire(url, store)!!
            val earlyComp = leaseManager.complete(url, earlyLease.leaseId, earlyLease.generation, earlyLease.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
            assertTrue(earlyComp.needsDelayedReconciliation)
            assertTrue(earlyComp.foregroundReconciliationOnly)
            assertEquals(25_000L, earlyComp.reconcileDelayMs)
            assertEquals(1L, store.getAmbiguousWatermark(url))
        }
        assertFalse(handoverGate.tryCompleteHandover("rustore_rn-v2:tok-B"))

        // 5. Once durable deadline elapses (t=45000), foreground JS reconciliation clears watermark
        //    and handover closes cleanly (no permanent old-channel lockup!).
        nowMs = 45_000L
        for (url in listOf(preauthServer, httpServer)) {
            val dueLease = leaseManager.acquire(url, store)!!
            val dueComp = leaseManager.complete(url, dueLease.leaseId, dueLease.generation, dueLease.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
            assertFalse(dueComp.needsDelayedReconciliation)
            assertTrue(dueComp.confirmedUpToLatest)
            assertEquals(0L, store.getAmbiguousWatermark(url))
        }
        assertTrue(handoverGate.tryCompleteHandover("rustore_rn-v2:tok-B"))
        assertEquals(null, store.getPendingCleanupProvider())
        assertFalse(channelCoordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(handoverGate.hasPendingSync())
    }

    @Test
    fun requestStartedBeforeDueTimeThatCompletesAfterDueTimeDoesNotClearAmbiguousWatermark() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        store.setPendingCleanupRegistration(PushChannelCoordinator.PROVIDER_FCM, "old-fcm")
        var nowMs = 1_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)
        val gate = AuthoritativeHandoverGate(
            store,
            object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) },
            alwaysOkLocalUpdater(store),
            leaseManager,
            channelCoordinator,
            NoOpLogger,
        )

        // 1. PUT A fails ambiguously at t=1000 -> due time = t=36000.
        val leaseA = leaseManager.acquire(serverUrl, store)!!
        leaseManager.complete(serverUrl, leaseA.leaseId, leaseA.generation, leaseA.sessionEpoch, SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE, store)
        assertEquals(36_000L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))

        // 2. Rotate to B. PUT B acquires lease at t=2000 (< 36000), hangs in flight,
        //    and its response arrives at t=40000 (>= 36000).
        store.rotateTo("rustore_rn-v2:tok-B")
        nowMs = 2_000L
        val leaseB = leaseManager.acquire(serverUrl, store)!!
        assertEquals(2_000L, leaseB.acquiredAtMs)
        nowMs = 40_000L
        val compB = leaseManager.complete(serverUrl, leaseB.leaseId, leaseB.generation, leaseB.sessionEpoch, SyncHttpOutcome.SUCCESS, store)

        // Response wall time >= due time MUST NOT clear watermark because dispatch started at t=2000 < 36000!
        assertTrue(compB.needsDelayedReconciliation)
        assertFalse(compB.confirmedUpToLatest)
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:tok-B"))

        // 3. A new reconciliation request whose lease starts at t=40000 (>= 36000) settles cleanly.
        val leaseReconcile = leaseManager.acquire(serverUrl, store)!!
        assertEquals(40_000L, leaseReconcile.acquiredAtMs)
        val compReconcile = leaseManager.complete(serverUrl, leaseReconcile.leaseId, leaseReconcile.generation, leaseReconcile.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
        assertFalse(compReconcile.needsDelayedReconciliation)
        assertTrue(compReconcile.confirmedUpToLatest)
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
        assertTrue(gate.tryCompleteHandover("rustore_rn-v2:tok-B"))
    }

    @Test
    fun repeatedAmbiguityOnCurrentGenerationRemainsArmedUntilPostDueDispatch() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-A")
        store.setPendingCleanupRegistration(PushChannelCoordinator.PROVIDER_FCM, "old-fcm")
        var nowMs = 1_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)
        val serverList = object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) }
        val localUpdater = alwaysOkLocalUpdater(store)
        val gate = AuthoritativeHandoverGate(store, serverList, localUpdater, leaseManager, channelCoordinator, NoOpLogger)

        // 1. Gen 1 ambiguous at t=1000 -> due=36000.
        val lease1 = leaseManager.acquire(serverUrl, store)!!
        leaseManager.complete(serverUrl, lease1.leaseId, lease1.generation, lease1.sessionEpoch, SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE, store)

        // 2. Rotate to Gen 2, Gen 2 ALSO suffers ambiguous transport failure at t=5000 -> watermark=2, due=40000.
        nowMs = 5_000L
        store.rotateTo("rustore_rn-v2:tok-B")
        val lease2a = leaseManager.acquire(serverUrl, store)!!
        leaseManager.complete(serverUrl, lease2a.leaseId, lease2a.generation, lease2a.sessionEpoch, SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE, store)
        assertEquals(2L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(40_000L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))

        // 3. Gen 2 retries early at t=6000 (< 40000) and succeeds -> MUST keep ambiguity armed!
        nowMs = 6_000L
        val lease2b = leaseManager.acquire(serverUrl, store)!!
        val compEarly = leaseManager.complete(serverUrl, lease2b.leaseId, lease2b.generation, lease2b.sessionEpoch, SyncHttpOutcome.SUCCESS, store)
        assertTrue(compEarly.needsDelayedReconciliation)
        assertFalse(compEarly.confirmedUpToLatest)
        assertEquals(2L, store.getAmbiguousWatermark(serverUrl))
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:tok-B"))
        assertTrue(gate.hasPendingSync())

        // 4. Early background worker at t=10000 returns RECONCILE_DELAYED with 0 dispatches.
        nowMs = 10_000L
        val dispatches = mutableListOf<String>()
        val bgCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = serverList,
            localUpdater = localUpdater,
            client = syncClient { _, tok ->
                dispatches.add(tok)
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
            clockMs = clock,
            onAllServersConfirmed = { gate.tryCompleteHandover(it) },
        )
        assertEquals(BackgroundSyncResult.RECONCILE_DELAYED, bgCoordinator.syncPending())
        assertEquals(emptyList<String>(), dispatches)
        assertEquals(2L, store.getAmbiguousWatermark(serverUrl))

        // 5. Post-due-time dispatch at t=40000 settles cleanly and closes handover.
        nowMs = 40_000L
        assertEquals(BackgroundSyncResult.SUCCESS, bgCoordinator.syncPending())
        assertEquals(listOf("rustore_rn-v2:tok-B"), dispatches)
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(null, store.getPendingCleanupProvider())
        assertFalse(gate.hasPendingSync())
    }

    @Test
    fun conservativeBackgroundEligibilityDefersFreshUnknownServersUntilVerifiedOptIn() {
        val serverUrl = "https://fresh-server.example"
        val store = InMemoryPendingSyncStore(
            initialToken = "rustore_rn-v2:tok-1",
            backgroundEligibleByDefault = false,
        )
        val sent = mutableListOf<String>()
        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf(serverUrl)
            },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { _, tok ->
                sent.add(tok)
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
        )

        // Fresh/unclassified HTTPS server must conservatively defer (0 background dispatches).
        assertTrue(store.requiresClientSync(serverUrl))
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(emptyList<String>(), sent)

        // Once reliably classified as HTTPS without preauth secret, background worker opts in.
        store.setRequiresClientSync(serverUrl, false)
        store.clearDeferredForServer(serverUrl)
        assertFalse(store.requiresClientSync(serverUrl))
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("rustore_rn-v2:tok-1"), sent)

        // Rotating session epoch conservatively revokes opt-in until new session is classified.
        store.rotateSessionEpoch(serverUrl)
        assertTrue(store.requiresClientSync(serverUrl))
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
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, store.getPendingCleanupProvider())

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
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, store.getPendingCleanupProvider())
        assertTrue(gate.hasPendingSync())

        dbServers = null
        assertFalse(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, store.getPendingCleanupProvider())
        assertTrue(gate.hasPendingSync())

        dbServers = listOf("https://srv-a.example", "https://srv-b.example")
        store.markServerConfirmed("https://srv-b.example", 0L, 2L)
        assertTrue(gate.tryCompleteHandover("rustore_rn-v2:rs-new"))
        assertEquals(null, store.getPendingCleanupProvider())
        assertFalse(channelCoordinator.isProviderAllowedForIncoming(PushChannelCoordinator.PROVIDER_FCM))
        assertFalse(gate.hasPendingSync())
    }

    @Test
    fun leaseRemainsActiveUntilAmbiguousOutcomeIsDurablyStoredPreventingPrematureHandover() {
        val serverUrl = "https://preauth.example"
        val enteredAmbiguousWrite = CountDownLatch(1)
        val releaseAmbiguousWrite = CountDownLatch(1)
        val delegate = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-2")
        delegate.setRequiresClientSync(serverUrl, true)
        delegate.setPendingCleanupRegistration(PushChannelCoordinator.PROVIDER_FCM, "old-fcm")
        // Simulate server already confirmed at gen 2, then a reconciliation/re-sync lease suffers ambiguity.
        delegate.markServerConfirmed(serverUrl, 0L, 1L)

        val blockingStore = object : PendingSyncStore by delegate {
            override fun markServerAmbiguous(
                serverUrl: String,
                sessionEpoch: Long,
                generation: Long,
                reconcileNotBeforeMs: Long,
            ) {
                enteredAmbiguousWrite.countDown()
                releaseAmbiguousWrite.await(5, TimeUnit.SECONDS)
                delegate.markServerAmbiguous(serverUrl, sessionEpoch, generation, reconcileNotBeforeMs)
            }
        }

        var nowMs = 5_000L
        val leaseManager = ServerSyncLeaseManager(clockMs = { nowMs }, ambiguousReconcileDelayMs = 35_000L)
        val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
        val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
        val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), delegate, NoOpLogger)
        val gate = AuthoritativeHandoverGate(
            store = blockingStore,
            serverListProvider = object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) },
            localUpdater = alwaysOkLocalUpdater(delegate),
            leaseManager = leaseManager,
            coordinator = channelCoordinator,
            logger = NoOpLogger,
        )

        val lease = leaseManager.acquire(serverUrl, blockingStore)!!
        val pool = Executors.newSingleThreadExecutor()
        try {
            val completeFuture = pool.submit<LeaseCompletionResult> {
                leaseManager.complete(
                    serverUrl = serverUrl,
                    leaseId = lease.leaseId,
                    sentGeneration = lease.generation,
                    sentSessionEpoch = lease.sessionEpoch,
                    outcome = SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE,
                    store = blockingStore,
                )
            }
            assertTrue(enteredAmbiguousWrite.await(5, TimeUnit.SECONDS))

            // While markServerAmbiguous is still in flight, lease MUST remain active so handover
            // cannot observe a torn confirmed state, and duplicate completion cannot steal ownership.
            assertTrue(leaseManager.hasActiveLease(serverUrl))
            assertFalse(gate.tryCompleteHandover("rustore_rn-v2:tok-2"))

            releaseAmbiguousWrite.countDown()
            val completion = completeFuture.get(5, TimeUnit.SECONDS)
            assertFalse(leaseManager.hasActiveLease(serverUrl))
            // Foreground-only ambiguous failure MUST surface due-time scheduling metadata.
            assertTrue(completion.needsDelayedReconciliation)
            assertTrue(completion.foregroundReconciliationOnly)
            assertEquals(35_000L, completion.reconcileDelayMs)
            assertEquals(1L, delegate.getAmbiguousWatermark(serverUrl))
            assertFalse(gate.tryCompleteHandover("rustore_rn-v2:tok-2"))
        } finally {
            releaseAmbiguousWrite.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun deferredServerWithAmbiguousWatermarkDoesNotSpinBackgroundWorker() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-2")
        var nowMs = 1_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)
        val dispatches = AtomicInteger(0)

        // Server was confirmed at gen 1, marked ambiguous (due 36000), and then deferred at gen 1 (e.g. HTTP 403 on reconcile).
        store.markServerConfirmed(serverUrl, 0L, 1L)
        store.markServerAmbiguous(serverUrl, 0L, 1L, 36_000L)
        store.markServerDeferred(serverUrl, 0L, 1L)

        nowMs = 40_000L
        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { _, _ ->
                dispatches.incrementAndGet()
                SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
            clockMs = clock,
        )

        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(0, dispatches.get())
    }

    @Test
    fun separatelyAllocatedEqualLeaseIdStringsWorkForCompleteAndReleaseWhileRejectingWrongIdAndSettling() {
        val serverUrl = "https://s1.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val leaseManager = ServerSyncLeaseManager(clockMs = { 10_000L })

        // 1. releaseWithoutMutation with wrong ID is rejected; fresh equal String succeeds and releases semaphore.
        val lease1 = leaseManager.acquire(serverUrl, store)!!
        val copiedId1 = String(lease1.leaseId.toCharArray())
        assertTrue(lease1.leaseId !== copiedId1)
        assertEquals(lease1.leaseId, copiedId1)

        assertFalse(leaseManager.releaseWithoutMutation(serverUrl, "wrong-lease-id"))
        assertFalse(leaseManager.releaseWithoutMutation(serverUrl, "settling:${lease1.leaseId}"))
        assertTrue(leaseManager.hasActiveLease(serverUrl))

        assertTrue(leaseManager.releaseWithoutMutation(serverUrl, copiedId1))
        assertFalse(leaseManager.hasActiveLease(serverUrl))
        // Second release on already-released lease is a no-op and must not double-release semaphore.
        assertFalse(leaseManager.releaseWithoutMutation(serverUrl, copiedId1))

        // 2. complete with wrong ID is rejected; fresh equal String succeeds, records confirmation, and releases semaphore.
        val lease2 = leaseManager.acquire(serverUrl, store)!!
        val copiedId2 = String(lease2.leaseId.toCharArray())
        assertTrue(lease2.leaseId !== copiedId2)

        val wrongComp = leaseManager.complete(
            serverUrl = serverUrl,
            leaseId = "wrong-lease-id",
            sentGeneration = lease2.generation,
            sentSessionEpoch = lease2.sessionEpoch,
            outcome = SyncHttpOutcome.SUCCESS,
            store = store,
        )
        assertFalse(wrongComp.confirmedUpToLatest)
        assertEquals(0L, store.getConfirmedGeneration(serverUrl))
        assertTrue(leaseManager.hasActiveLease(serverUrl))

        val okComp = leaseManager.complete(
            serverUrl = serverUrl,
            leaseId = copiedId2,
            sentGeneration = lease2.generation,
            sentSessionEpoch = lease2.sessionEpoch,
            outcome = SyncHttpOutcome.SUCCESS,
            store = store,
        )
        assertTrue(okComp.confirmedUpToLatest)
        assertEquals(1L, store.getConfirmedGeneration(serverUrl))
        assertFalse(leaseManager.hasActiveLease(serverUrl))

        // 3. While settling on a fresh equal String ID, both releaseWithoutMutation and concurrent complete
        //    (even with equal String ID or "settling:<id>") must be rejected without premature release.
        val enteredConfirm = CountDownLatch(1)
        val releaseConfirm = CountDownLatch(1)
        val blockingStore = object : PendingSyncStore by store {
            override fun markServerConfirmed(serverUrl: String, sessionEpoch: Long, generation: Long) {
                enteredConfirm.countDown()
                releaseConfirm.await(5, TimeUnit.SECONDS)
                store.markServerConfirmed(serverUrl, sessionEpoch, generation)
            }
        }
        store.rotateTo("rustore_rn-v2:tok-2")

        val lease3 = leaseManager.acquire(serverUrl, blockingStore)!!
        val copiedId3a = String(lease3.leaseId.toCharArray())
        val copiedId3b = String(lease3.leaseId.toCharArray())
        assertTrue(lease3.leaseId !== copiedId3a)
        assertTrue(copiedId3a !== copiedId3b)

        val pool = Executors.newSingleThreadExecutor()
        try {
            val settlingFuture = pool.submit<LeaseCompletionResult> {
                leaseManager.complete(
                    serverUrl = serverUrl,
                    leaseId = copiedId3a,
                    sentGeneration = lease3.generation,
                    sentSessionEpoch = lease3.sessionEpoch,
                    outcome = SyncHttpOutcome.SUCCESS,
                    store = blockingStore,
                )
            }
            assertTrue(enteredConfirm.await(5, TimeUnit.SECONDS))
            assertTrue(leaseManager.hasActiveLease(serverUrl))

            // Both release and duplicate complete must be rejected while settling.
            assertFalse(leaseManager.releaseWithoutMutation(serverUrl, copiedId3b))
            assertFalse(leaseManager.releaseWithoutMutation(serverUrl, "settling:${lease3.leaseId}"))
            val dupComp = leaseManager.complete(
                serverUrl = serverUrl,
                leaseId = copiedId3b,
                sentGeneration = lease3.generation,
                sentSessionEpoch = lease3.sessionEpoch,
                outcome = SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE,
                store = store,
            )
            assertFalse(dupComp.confirmedUpToLatest)
            assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
            assertTrue(leaseManager.hasActiveLease(serverUrl))

            releaseConfirm.countDown()
            val finalComp = settlingFuture.get(5, TimeUnit.SECONDS)
            assertTrue(finalComp.confirmedUpToLatest)
            assertEquals(2L, store.getConfirmedGeneration(serverUrl))
            assertFalse(leaseManager.hasActiveLease(serverUrl))

            // Verify semaphore permit count remained strictly 1 (acquire succeeds and holds single permit).
            val lease4 = leaseManager.acquire(serverUrl, store)!!
            assertTrue(leaseManager.hasActiveLease(serverUrl))
            assertTrue(leaseManager.releaseWithoutMutation(serverUrl, String(lease4.leaseId.toCharArray())))
            assertFalse(leaseManager.hasActiveLease(serverUrl))
        } finally {
            releaseConfirm.countDown()
            pool.shutdownNow()
        }
    }

    private fun createInMemoryContext(
        failCommit: () -> Boolean = { false },
    ): android.content.Context {
        val values = LinkedHashMap<String, Any?>()
        val memPrefs = object : android.content.SharedPreferences {
            override fun getAll(): MutableMap<String, *> = LinkedHashMap(values)
            override fun getString(key: String?, defValue: String?): String? = (values[key] as? String) ?: defValue
            @Suppress("UNCHECKED_CAST")
            override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = (values[key] as? MutableSet<String>) ?: defValues
            override fun getInt(key: String?, defValue: Int): Int = (values[key] as? Int) ?: defValue
            override fun getLong(key: String?, defValue: Long): Long = (values[key] as? Long) ?: defValue
            override fun getFloat(key: String?, defValue: Float): Float = (values[key] as? Float) ?: defValue
            override fun getBoolean(key: String?, defValue: Boolean): Boolean = (values[key] as? Boolean) ?: defValue
            override fun contains(key: String?): Boolean = values.containsKey(key)
            override fun registerOnSharedPreferenceChangeListener(l: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
            override fun unregisterOnSharedPreferenceChangeListener(l: android.content.SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
            override fun edit(): android.content.SharedPreferences.Editor = object : android.content.SharedPreferences.Editor {
                private val staged = LinkedHashMap<String, Any?>()
                private val removed = LinkedHashSet<String>()
                private var cleared = false
                override fun putString(k: String?, v: String?) = apply { if (k != null) staged[k] = v }
                override fun putStringSet(k: String?, v: MutableSet<String>?) = apply { if (k != null) staged[k] = v }
                override fun putInt(k: String?, v: Int) = apply { if (k != null) staged[k] = v }
                override fun putLong(k: String?, v: Long) = apply { if (k != null) staged[k] = v }
                override fun putFloat(k: String?, v: Float) = apply { if (k != null) staged[k] = v }
                override fun putBoolean(k: String?, v: Boolean) = apply { if (k != null) staged[k] = v }
                override fun remove(k: String?) = apply { if (k != null) removed.add(k) }
                override fun clear() = apply { cleared = true }
                override fun commit(): Boolean {
                    if (failCommit()) {
                        return false
                    }
                    if (cleared) values.clear()
                    removed.forEach { values.remove(it) }
                    values.putAll(staged)
                    return true
                }
                override fun apply() { commit() }
            }
        }
        return object : android.content.ContextWrapper(null) {
            override fun getApplicationContext(): android.content.Context = this
            override fun getSharedPreferences(name: String?, mode: Int): android.content.SharedPreferences = memPrefs
        }
    }

    @Test
    fun backgroundSyncPersistsInboundRoutingWhileLeaseHeldAndRetriesOnCommitFailureOrSameUrlRelogin() {
        PushProviderManager.resetForTesting()
        try {
            val serverUrl = "https://bg-unified.example"
            var shouldFailCommit = false
            val fakeCtx = createInMemoryContext(failCommit = { shouldFailCommit })

            // Seed old confirmed FCM route for user-A before RuStore handover.
            assertTrue(PushProviderManager.confirmServerDeviceToken(fakeCtx, serverUrl, "android_rn-v2:fcm-old", "user-a", 0L))

            val store = InMemoryPendingSyncStore(initialProvider = PushChannelCoordinator.PROVIDER_RUSTORE, initialToken = "rustore_rn-v2:rs-tok-1")
            store.setPendingCleanupRegistration(PushChannelCoordinator.PROVIDER_FCM, "fcm-old")
            val leaseManager = ServerSyncLeaseManager()
            val fcm = FakeAdapter(PushChannelCoordinator.PROVIDER_FCM)
            val rustore = FakeAdapter(PushChannelCoordinator.PROVIDER_RUSTORE)
            val channelCoordinator = PushChannelCoordinator(listOf(fcm, rustore), store, NoOpLogger)
            val serverList = object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) }
            val localUpdater = alwaysOkLocalUpdater(store)
            val handoverGate = AuthoritativeHandoverGate(store, serverList, localUpdater, leaseManager, channelCoordinator, NoOpLogger)

            var activeDbUserId = "user-a"
            var observedLeaseHeldDuringPersist = false
            val handovers = mutableListOf<String>()

            // 1. commit() returns false -> MUST retain prior FCM route, NOT advance confirmed generation,
            //    NOT close handover, and return RETRY (while lease is held during persist check).
            shouldFailCommit = true
            val failingPersistCoord = BackgroundTokenSyncCoordinator(
                store = store,
                serverListProvider = serverList,
                localUpdater = localUpdater,
                client = syncClient { _, _ -> SyncHttpOutcome.SUCCESS },
                logger = NoOpLogger,
                leaseManager = leaseManager,
                captureServerIdentity = { url, epoch, tok ->
                    AndroidPushChannelManager.captureAuthenticatedServerIdentity(
                        context = fakeCtx,
                        store = store,
                        serverUrl = url,
                        sessionEpoch = epoch,
                        prefixedToken = tok,
                        queryActiveUserId = { activeDbUserId },
                    )
                },
                persistServerConfirmation = { captured ->
                    observedLeaseHeldDuringPersist = leaseManager.hasActiveLease(captured.serverUrl)
                    AndroidPushChannelManager.persistCapturedServerConfirmation(fakeCtx, store, captured)
                },
                onAllServersConfirmed = {
                    handovers.add(it)
                    handoverGate.tryCompleteHandover(it)
                },
            )
            assertEquals(BackgroundSyncResult.RETRY, failingPersistCoord.syncPending())
            assertTrue("Lease must remain held while inbound routing persists", observedLeaseHeldDuringPersist)
            assertEquals(0L, store.getConfirmedGeneration(serverUrl))
            assertEquals("android_rn-v2:fcm-old", PushProviderManager.getConfirmedServerRegistrations(fakeCtx)[serverUrl]?.token)
            assertEquals(PushChannelCoordinator.PROVIDER_FCM, store.getPendingCleanupProvider())
            assertEquals(emptyList<String>(), handovers)
            assertFalse(leaseManager.hasActiveLease(serverUrl))

            // 2. Same-URL logout + relogin as user-B while user-A's PUT is in flight ->
            //    user-A's completion MUST NOT confirm user-B in PushProviderManager or PendingSyncStore!
            shouldFailCommit = false
            val putDispatched = CountDownLatch(1)
            val releasePut = CountDownLatch(1)
            val sentForSession = mutableListOf<Pair<String, String>>()
            val reloginClient = object : ServerSessionSyncClient {
                override fun dispatchDeviceTokenSync(
                    serverUrl: String,
                    prefixedToken: String,
                    onSettled: (SyncHttpOutcome) -> Unit,
                ) {
                    val userAtDispatch = activeDbUserId
                    sentForSession.add(userAtDispatch to prefixedToken)
                    if (userAtDispatch == "user-a") {
                        putDispatched.countDown()
                        Executors.newSingleThreadExecutor().execute {
                            releasePut.await(5, TimeUnit.SECONDS)
                            onSettled(SyncHttpOutcome.SUCCESS)
                        }
                    } else {
                        onSettled(SyncHttpOutcome.SUCCESS)
                    }
                }
            }
            val reloginCoord = BackgroundTokenSyncCoordinator(
                store = store,
                serverListProvider = serverList,
                localUpdater = localUpdater,
                client = reloginClient,
                logger = NoOpLogger,
                leaseManager = leaseManager,
                captureServerIdentity = { url, epoch, tok ->
                    AndroidPushChannelManager.captureAuthenticatedServerIdentity(
                        context = fakeCtx,
                        store = store,
                        serverUrl = url,
                        sessionEpoch = epoch,
                        prefixedToken = tok,
                        queryActiveUserId = { activeDbUserId },
                    )
                },
                persistServerConfirmation = { captured ->
                    AndroidPushChannelManager.persistCapturedServerConfirmation(fakeCtx, store, captured)
                },
                onAllServersConfirmed = {
                    handovers.add(it)
                    handoverGate.tryCompleteHandover(it)
                },
            )

            val pool = Executors.newSingleThreadExecutor()
            try {
                val runFuture = pool.submit<BackgroundSyncResult> { reloginCoord.syncPending() }
                assertTrue(putDispatched.await(5, TimeUnit.SECONDS))

                // User A logs out and User B logs in at the SAME URL while User A's PUT is still in flight.
                PushProviderManager.clearConfirmedServerDeviceToken(fakeCtx, serverUrl)
                val epochB = store.rotateSessionEpoch(serverUrl)
                activeDbUserId = "user-b"

                // Release User A's in-flight PUT: superseded by relogin, so worker replays for User B cleanly.
                releasePut.countDown()
                assertEquals(BackgroundSyncResult.SUCCESS, runFuture.get(5, TimeUnit.SECONDS))

                assertEquals(listOf("user-a" to "rustore_rn-v2:rs-tok-1", "user-b" to "rustore_rn-v2:rs-tok-1"), sentForSession)
                assertEquals(0L, store.getConfirmedGeneration(serverUrl, 0L))
                assertEquals(1L, store.getConfirmedGeneration(serverUrl, epochB))
                val confirmedReg = PushProviderManager.getConfirmedServerRegistrations(fakeCtx)[serverUrl]
                assertEquals("rustore_rn-v2:rs-tok-1", confirmedReg?.token)
                assertEquals("user-b", confirmedReg?.userId)
                assertEquals(null, store.getPendingCleanupProvider())
            } finally {
                releasePut.countDown()
                pool.shutdownNow()
            }
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun scheduleBackgroundSyncEligibilityGuardAndBridgeMethodContract() {
        val store = InMemoryPendingSyncStore(
            initialToken = "rustore_rn-v2:tok-1",
            backgroundEligibleByDefault = false,
        )
        // Fresh/unknown HTTPS, HTTP, and preauth servers are NOT eligible for background worker scheduling.
        assertFalse(hasBackgroundEligiblePendingServer(store, listOf("https://fresh.example", "http://lan.example")))

        // Opting in an HTTPS non-preauth server makes it eligible while unconfirmed.
        store.setRequiresClientSync("https://fresh.example", false)
        assertTrue(hasBackgroundEligiblePendingServer(store, listOf("https://fresh.example", "http://lan.example")))

        // Once confirmed with no ambiguity watermark, no background sync needed.
        store.markServerConfirmed("https://fresh.example", 0L, 1L)
        assertFalse(hasBackgroundEligiblePendingServer(store, listOf("https://fresh.example")))

        // Verify PushProviderModule exports the exact @ReactMethod JS calls on foreground network failure.
        val method = PushProviderModule::class.java.getMethod(
            "scheduleBackgroundTokenSync",
            com.facebook.react.bridge.Promise::class.java,
        )
        assertTrue(method.isAnnotationPresent(com.facebook.react.bridge.ReactMethod::class.java))
    }

    @Test
    fun boundedLeaseAcquireTimesOutWithoutDeadlockAndUnconfirmedAmbiguityHoldsDeadline() {
        val serverUrl = "https://bounded-unconfirmed.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        var nowMs = 1_000L
        val clock = { nowMs }
        val leaseManager = ServerSyncLeaseManager(clockMs = clock, ambiguousReconcileDelayMs = 35_000L)

        // 1. Bounded acquire times out cleanly while another lease is held instead of blocking forever.
        val heldLease = leaseManager.acquire(serverUrl, store, timeoutMs = 100L)!!
        var timedOut = false
        try {
            leaseManager.acquire(serverUrl, store, timeoutMs = 40L)
        } catch (_: LeaseAcquireTimeoutException) {
            timedOut = true
        }
        assertTrue("Expected LeaseAcquireTimeoutException while lease is held", timedOut)
        assertTrue(leaseManager.releaseWithoutMutation(serverUrl, heldLease.leaseId))

        // 2. First unconfirmed attach fails ambiguously at t=1000 -> due=36000, confirmedGen=0.
        val dispatches = mutableListOf<String>()
        val reconcileDelays = mutableListOf<Long>()
        var failAmbiguously = true
        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider { override fun getActiveServerUrls() = listOf(serverUrl) },
            localUpdater = alwaysOkLocalUpdater(store),
            client = syncClient { _, tok ->
                dispatches.add(tok)
                if (failAmbiguously) SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE else SyncHttpOutcome.SUCCESS
            },
            logger = NoOpLogger,
            leaseManager = leaseManager,
            clockMs = clock,
            onNeedsDelayedReconciliation = { reconcileDelays.add(it) },
        )

        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals(0L, store.getConfirmedGeneration(serverUrl))
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(36_000L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))
        assertEquals(1, dispatches.size)

        // Early worker at t=5000 BEFORE due time MUST hold deadline even though gen 1 is unconfirmed!
        nowMs = 5_000L
        failAmbiguously = false
        assertEquals(BackgroundSyncResult.RECONCILE_DELAYED, coordinator.syncPending())
        assertEquals(1, dispatches.size)
        assertEquals(31_000L, reconcileDelays.last())

        // Once due time arrives (t=36000), worker dispatches, confirms gen 1, and clears watermark.
        nowMs = 36_000L
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(2, dispatches.size)
        assertEquals(1L, store.getConfirmedGeneration(serverUrl))
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))
    }

    @Test
    fun nativeLegacySeedingFailsClosedOnDbErrorAndAllowsWriteOnlyOnGenuineAbsence() {
        PushProviderManager.resetForTesting()
        try {
            val fakeCtx = createInMemoryContext()
            // Strict read error (e.g. missing DB helper or SQL error) MUST fail closed (false).
            assertFalse(
                AndroidPushChannelManager.seedLegacyConfirmedServersIfNeeded(
                    context = fakeCtx,
                    newPrefixedToken = "rustore_rn-v2:rs-new",
                    readPreviousTokenStrict = { com.mattermost.helpers.database_extension.DeviceTokenReadResult.Error },
                    readActiveServers = { listOf("https://offline.example") },
                    queryUserId = { "user-1" },
                ),
            )
            assertTrue(PushProviderManager.getConfirmedServerRegistrations(fakeCtx).isEmpty())

            // Genuine absence allows overwrite without seeding.
            assertTrue(
                AndroidPushChannelManager.seedLegacyConfirmedServersIfNeeded(
                    context = fakeCtx,
                    newPrefixedToken = "rustore_rn-v2:rs-new",
                    readPreviousTokenStrict = { com.mattermost.helpers.database_extension.DeviceTokenReadResult.Absent },
                    readActiveServers = { listOf("https://offline.example") },
                    queryUserId = { "user-1" },
                ),
            )

            // Found legacy FCM token durably seeds offline server before overwrite.
            assertTrue(
                AndroidPushChannelManager.seedLegacyConfirmedServersIfNeeded(
                    context = fakeCtx,
                    newPrefixedToken = "rustore_rn-v2:rs-new",
                    readPreviousTokenStrict = { com.mattermost.helpers.database_extension.DeviceTokenReadResult.Found("\"android_rn-v2:legacy-fcm\"") },
                    readActiveServers = { listOf("https://offline.example") },
                    queryUserId = { "user-1" },
                ),
            )
            assertEquals(
                "android_rn-v2:legacy-fcm",
                PushProviderManager.getConfirmedServerRegistrations(fakeCtx)["https://offline.example"]?.token,
            )
        } finally {
            PushProviderManager.resetForTesting()
        }
    }

    @Test
    fun storageActiveRegistrationSnapshotReturnsAtomicProviderTokenAndGeneration() {
        val fakeCtx = createInMemoryContext()
        val storage = SharedPreferencesPushChannelStorage(fakeCtx)
        assertEquals(null, storage.getActiveRegistrationSnapshot())

        val gen1 = storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_FCM, "fcm-tok-1")
        val snap1 = storage.getActiveRegistrationSnapshot()
        assertNotNull(snap1)
        assertEquals(PushChannelCoordinator.PROVIDER_FCM, snap1!!.provider)
        assertEquals("fcm-tok-1", snap1.token)
        assertEquals(gen1, snap1.generation)
        assertEquals(gen1, snap1.sequence)

        val gen2 = storage.saveActiveRegistration(PushChannelCoordinator.PROVIDER_RUSTORE, "rs-tok-2")
        val snap2 = storage.getActiveRegistrationSnapshot()
        assertNotNull(snap2)
        assertEquals(PushChannelCoordinator.PROVIDER_RUSTORE, snap2!!.provider)
        assertEquals("rs-tok-2", snap2.token)
        assertEquals(gen2, snap2.generation)
    }

    @Test
    fun bridgeLifecycleInvalidationReclaimsUndeliveredLeaseCleanlyAndPreservesAmbiguityForDeliveredLease() {
        val serverUrl = "https://rn-detach.example"
        val store = InMemoryPendingSyncStore(initialToken = "rustore_rn-v2:tok-1")
        val leaseManager = ServerSyncLeaseManager(clockMs = { 5_000L }, ambiguousReconcileDelayMs = 35_000L)
        val tracker = BridgeLeaseLifecycleTracker()

        // 1. Lease acquired right after RN detaches (never delivered to JS) ->
        //    released without mutation (no ambiguity watermark, permit immediately free).
        val undelivered = leaseManager.acquire(serverUrl, store, timeoutMs = 100L)!!
        assertFalse(tracker.tryAcceptDeliveredLease(undelivered) { false })
        assertTrue(leaseManager.releaseWithoutMutation(serverUrl, undelivered.leaseId))
        assertFalse(leaseManager.hasActiveLease(serverUrl))
        assertEquals(0L, store.getAmbiguousWatermark(serverUrl))

        // 2. Lease delivered to active JS (PUT may already be in flight), then RN bridge invalidates ->
        //    settled as AMBIGUOUS_TRANSPORT_FAILURE (arms reconciliation watermark AND frees semaphore!).
        val delivered = leaseManager.acquire(serverUrl, store, timeoutMs = 100L)!!
        assertTrue(tracker.tryAcceptDeliveredLease(delivered) { true })
        assertTrue(leaseManager.hasActiveLease(serverUrl))

        tracker.invalidate { rec ->
            leaseManager.complete(
                serverUrl = rec.serverUrl,
                leaseId = rec.leaseId,
                sentGeneration = rec.generation,
                sentSessionEpoch = rec.sessionEpoch,
                outcome = SyncHttpOutcome.AMBIGUOUS_TRANSPORT_FAILURE,
                store = store,
            )
        }

        assertFalse("Semaphore permit must be freed on bridge invalidation", leaseManager.hasActiveLease(serverUrl))
        assertEquals(1L, store.getAmbiguousWatermark(serverUrl))
        assertEquals(40_000L, store.getAmbiguousReconcileNotBeforeMs(serverUrl))

        // Next acquisition after bridge reload succeeds immediately (URL is NOT wedged).
        val nextLease = leaseManager.acquire(serverUrl, store, timeoutMs = 100L)
        assertNotNull(nextLease)
        assertTrue(leaseManager.releaseWithoutMutation(serverUrl, nextLease!!.leaseId))
    }
}
