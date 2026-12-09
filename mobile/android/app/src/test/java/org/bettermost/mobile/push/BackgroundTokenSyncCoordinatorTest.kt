package org.bettermost.mobile.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class BackgroundTokenSyncCoordinatorTest {
    private class InMemoryPendingSyncStore(
        initialToken: String? = null,
    ) : PendingSyncStore {
        private var token: String? = initialToken
        private var generation: Long = if (initialToken != null) 1L else 0L
        private val confirmed = mutableMapOf<String, Long>()
        private val deferred = mutableMapOf<String, Long>()
        private val clientSyncRequired = mutableSetOf<String>()

        @Synchronized
        fun rotateTo(newToken: String): Long {
            token = newToken
            generation += 1L
            return generation
        }

        @Synchronized
        override fun getLatestTokenSnapshot(): TokenSnapshot? {
            val t = token ?: return null
            return TokenSnapshot(t, generation)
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

    private object NoOpLogger : PushChannelLogger {
        override fun debug(message: String) = Unit
        override fun warn(message: String) = Unit
    }

    @Test
    fun syncsRotatedTokenToAllActiveServersAndUpdatesLocalDb() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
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
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl to prefixedToken)
                    return SyncHttpOutcome.SUCCESS
                }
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

        // Subsequent run for same generation is a no-op for already-confirmed servers.
        sent.clear()
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(emptyList<Pair<String, String>>(), sent)
    }

    @Test
    fun retriesOnlyFailedServersAfterNetworkRecoveryWithoutRollingBackToken() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-rotated")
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
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl to prefixedToken)
                    return if (serverUrl == "https://s2.example" && !s2Online) {
                        SyncHttpOutcome.RETRYABLE_FAILURE
                    } else {
                        SyncHttpOutcome.SUCCESS
                    }
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        // First attempt: s1 succeeds, s2 fails transiently -> requests retry, handover NOT closed.
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals("rustore_rn-v2:tok-rotated", store.getLatestTokenSnapshot()?.prefixedToken)
        assertEquals(emptyList<String>(), completedHandovers)

        // Retry after network recovers: only s2 is contacted, and handover closes once all servers confirm.
        sent.clear()
        s2Online = true
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("https://s2.example" to "rustore_rn-v2:tok-rotated"), sent)
        assertEquals(listOf("rustore_rn-v2:tok-rotated"), completedHandovers)
    }

    @Test
    fun unsupportedOldServer400DoesNotCloseHandoverOrSpinAndRetriesAfterCapabilityChange() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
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
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl)
                    return if (serverUrl == "https://legacy.example" && !legacyUpgraded) {
                        SyncHttpOutcome.UNSUPPORTED_OR_REJECTED
                    } else {
                        SyncHttpOutcome.SUCCESS
                    }
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        // Legacy server returns HTTP 400 -> deferred (no WorkManager spin), handover MUST stay open!
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(emptyList<String>(), completedHandovers)
        assertEquals(listOf("https://legacy.example", "https://modern.example"), sent)

        // Re-running without capability/session change does NOT spin hitting legacy server and keeps handover open.
        sent.clear()
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(emptyList<String>(), sent)
        assertEquals(emptyList<String>(), completedHandovers)

        // Once legacy server upgrades / session refreshes and deferred flag is cleared, ONLY legacy is retried and handover closes.
        legacyUpgraded = true
        store.clearDeferredForServer("https://legacy.example")
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("https://legacy.example"), sent)
        assertEquals(listOf("rustore_rn-v2:tok-1"), completedHandovers)
    }

    @Test
    fun authRequiredOrPreauthSecretServerDefersToClientSyncWithoutClosingHandover() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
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
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl)
                    return SyncHttpOutcome.AUTH_OR_PROXY_REQUIRED
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        // preauth.example is skipped without sending unauthenticated native PUT; proxy401 returns 401 -> deferred, handover stays open.
        assertEquals(BackgroundSyncResult.DEFERRED_TO_CLIENT_OR_CAPABILITY, coordinator.syncPending())
        assertEquals(listOf("https://proxy401.example"), sent)
        assertEquals(emptyList<String>(), completedHandovers)

        // Verify HTTP status classification keeps 401/403 distinct from 400/404 and 2xx.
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
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
        val completedHandovers = mutableListOf<String>()
        var clientCalls = 0

        // Case 1: updateLocalDeviceToken returns false -> RETRY, never contact servers or close handover.
        val writeFailCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = emptyList<String>()
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = false
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    clientCalls++
                    return SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )
        assertEquals(BackgroundSyncResult.RETRY, writeFailCoordinator.syncPending())
        assertEquals(0, clientCalls)
        assertEquals(emptyList<String>(), completedHandovers)

        // Case 2: getActiveServerUrls returns null (DB error) -> RETRY, never treat as empty list or close handover.
        val readFailCoordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls(): List<String>? = null
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    clientCalls++
                    return SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )
        assertEquals(BackgroundSyncResult.RETRY, readFailCoordinator.syncPending())
        assertEquals(0, clientCalls)
        assertEquals(emptyList<String>(), completedHandovers)
    }

    @Test
    fun serializesPerServerWritesAndReplaysLatestGenerationStrictlyAfterInFlightStalePut() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
        val serializer = ServerSyncSerializer()
        val serverObservedTokens = mutableListOf<String>()
        val inFlightCount = AtomicInteger(0)
        val maxConcurrent = AtomicInteger(0)
        val firstPutStarted = CountDownLatch(1)
        val releaseFirstPut = CountDownLatch(1)
        val completedHandovers = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://s1.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = true
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    val active = inFlightCount.incrementAndGet()
                    maxConcurrent.updateAndGet { prev -> maxOf(prev, active) }
                    try {
                        if (prefixedToken == "rustore_rn-v2:tok-1") {
                            firstPutStarted.countDown()
                            releaseFirstPut.await(5, TimeUnit.SECONDS)
                        }
                        synchronized(serverObservedTokens) {
                            serverObservedTokens.add(prefixedToken)
                        }
                        return SyncHttpOutcome.SUCCESS
                    } finally {
                        inFlightCount.decrementAndGet()
                    }
                }
            },
            logger = NoOpLogger,
            serializer = serializer,
            onAllServersConfirmed = { completedHandovers.add(it) },
        )

        val pool = Executors.newFixedThreadPool(2)
        try {
            val run1 = pool.submit<BackgroundSyncResult> { coordinator.syncPending() }
            assertTrue(firstPutStarted.await(5, TimeUnit.SECONDS))

            // While tok-1 PUT is in-flight, rotate to tok-2 AND kick off a second concurrent sync run.
            store.rotateTo("rustore_rn-v2:tok-2")
            val run2 = pool.submit<BackgroundSyncResult> { coordinator.syncPending() }

            // Release the in-flight tok-1 PUT; tok-2 must run strictly AFTER tok-1 completes.
            releaseFirstPut.countDown()

            assertEquals(BackgroundSyncResult.SUCCESS, run1.get(5, TimeUnit.SECONDS))
            assertEquals(BackgroundSyncResult.SUCCESS, run2.get(5, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }

        // Strict serialization: never more than 1 concurrent PUT for the same server,
        // and final token written to server is guaranteed to be tok-2 (never rolled back to tok-1).
        assertEquals(1, maxConcurrent.get())
        assertEquals(listOf("rustore_rn-v2:tok-1", "rustore_rn-v2:tok-2"), serverObservedTokens)
        assertTrue(completedHandovers.all { it == "rustore_rn-v2:tok-2" })
    }
}
