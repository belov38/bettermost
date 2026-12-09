package org.bettermost.mobile.push

import org.junit.Assert.assertEquals
import org.junit.Test

class BackgroundTokenSyncCoordinatorTest {
    private class InMemoryPendingSyncStore(
        var latestToken: String? = null,
    ) : PendingSyncStore {
        private var syncedToken: String? = null
        private val syncedServers = mutableSetOf<String>()

        override fun getLatestPrefixedToken(): String? = latestToken

        override fun getSyncedServersForToken(prefixedToken: String): Set<String> {
            return if (syncedToken == prefixedToken) syncedServers.toSet() else emptySet()
        }

        override fun markServerSyncedForToken(prefixedToken: String, serverUrl: String) {
            if (latestToken != prefixedToken) {
                return
            }
            if (syncedToken != prefixedToken) {
                syncedToken = prefixedToken
                syncedServers.clear()
            }
            syncedServers.add(serverUrl)
        }

        override fun clearSyncedServersIfTokenChanged(prefixedToken: String) {
            if (syncedToken != prefixedToken) {
                syncedToken = prefixedToken
                syncedServers.clear()
            }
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

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://s1.example", "https://s2.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) {
                    updatedLocal.add(prefixedToken)
                }
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl to prefixedToken)
                    return SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
        )

        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("rustore_rn-v2:tok-1"), updatedLocal)
        assertEquals(
            listOf("https://s1.example" to "rustore_rn-v2:tok-1", "https://s2.example" to "rustore_rn-v2:tok-1"),
            sent,
        )

        // Subsequent run for same token is a no-op for already-synced servers.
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
                override fun updateLocalDeviceToken(prefixedToken: String) = Unit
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
            onAllServersSynced = { completedHandovers.add(it) },
        )

        // First attempt: s1 succeeds, s2 fails transiently -> requests retry, handover NOT closed, token stays tok-rotated.
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals("rustore_rn-v2:tok-rotated", store.latestToken)
        assertEquals(emptyList<String>(), completedHandovers)

        // Retry after network recovers: only s2 is contacted, and handover cleanup completes once all servers sync.
        sent.clear()
        s2Online = true
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(listOf("https://s2.example" to "rustore_rn-v2:tok-rotated"), sent)
        assertEquals(listOf("rustore_rn-v2:tok-rotated"), completedHandovers)
    }

    @Test
    fun newerRotationMidFlightAbortsStaleSyncAndNeverRollsBack() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
        val sent = mutableListOf<Pair<String, String>>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://s1.example", "https://s2.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = Unit
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl to prefixedToken)
                    if (serverUrl == "https://s1.example" && prefixedToken == "rustore_rn-v2:tok-1") {
                        // A newer rotation arrives while tok-1 is mid-sync.
                        store.latestToken = "rustore_rn-v2:tok-2"
                    }
                    return SyncHttpOutcome.SUCCESS
                }
            },
            logger = NoOpLogger,
        )

        // Run 1 stops before sending tok-1 to s2 and schedules retry for tok-2.
        assertEquals(BackgroundSyncResult.RETRY, coordinator.syncPending())
        assertEquals(listOf("https://s1.example" to "rustore_rn-v2:tok-1"), sent)
        assertEquals("rustore_rn-v2:tok-2", store.latestToken)

        // Run 2 syncs tok-2 to both s1 and s2.
        sent.clear()
        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals(
            listOf("https://s1.example" to "rustore_rn-v2:tok-2", "https://s2.example" to "rustore_rn-v2:tok-2"),
            sent,
        )
    }

    @Test
    fun permanentRejectionDoesNotSpinRetriesOrRevertToken() {
        val store = InMemoryPendingSyncStore("rustore_rn-v2:tok-1")
        val sent = mutableListOf<String>()

        val coordinator = BackgroundTokenSyncCoordinator(
            store = store,
            serverListProvider = object : ServerListProvider {
                override fun getActiveServerUrls() = listOf("https://legacy.example", "https://modern.example")
            },
            localUpdater = object : DeviceTokenUpdater {
                override fun updateLocalDeviceToken(prefixedToken: String) = Unit
            },
            client = object : ServerSessionSyncClient {
                override fun syncDeviceToken(serverUrl: String, prefixedToken: String): SyncHttpOutcome {
                    sent.add(serverUrl)
                    return if (serverUrl == "https://legacy.example") {
                        SyncHttpOutcome.PERMANENT_FAILURE
                    } else {
                        SyncHttpOutcome.SUCCESS
                    }
                }
            },
            logger = NoOpLogger,
        )

        assertEquals(BackgroundSyncResult.SUCCESS, coordinator.syncPending())
        assertEquals("rustore_rn-v2:tok-1", store.latestToken)
        assertEquals(listOf("https://legacy.example", "https://modern.example"), sent)

        // Classify HTTP helper matches expected retry vs permanent semantics.
        assertEquals(SyncHttpOutcome.SUCCESS, NetworkSessionSyncClient.classifyHttpStatus(200))
        assertEquals(SyncHttpOutcome.PERMANENT_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(400))
        assertEquals(SyncHttpOutcome.PERMANENT_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(401))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(429))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(503))
        assertEquals(SyncHttpOutcome.RETRYABLE_FAILURE, NetworkSessionSyncClient.classifyHttpStatus(0))
    }
}
