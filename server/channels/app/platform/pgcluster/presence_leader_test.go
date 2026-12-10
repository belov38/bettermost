// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"database/sql"
	"encoding/json"
	"net"
	"net/url"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lib/pq"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/sqlstore"
	"github.com/mattermost/mattermost/server/v8/channels/testlib"
	"github.com/mattermost/mattermost/server/v8/config"
)

type presenceTestHost struct {
	*fakeHost

	st                 store.Store
	leaderChangedCalls atomic.Int64
	leaderMu           sync.Mutex
	leaderObserved     []bool
	clusterRef         atomic.Pointer[Cluster]
}

func newPresenceTestHost(t *testing.T, db *sql.DB, st store.Store, nodeID, clusterName, dataSource, listenerDSN string) *presenceTestHost {
	t.Helper()
	return &presenceTestHost{
		fakeHost: newFakeHost(t, db, nodeID, clusterName, dataSource, listenerDSN),
		st:       st,
	}
}

func (h *presenceTestHost) Store() store.Store {
	h.storeCalls.Add(1)
	return h.st
}

func (h *presenceTestHost) InvokeClusterLeaderChangedListeners() {
	h.leaderChangedCalls.Add(1)
	if c := h.clusterRef.Load(); c != nil {
		state := c.IsLeader()
		h.leaderMu.Lock()
		h.leaderObserved = append(h.leaderObserved, state)
		h.leaderMu.Unlock()
	}
}

func (h *presenceTestHost) observedLeaderStates() []bool {
	h.leaderMu.Lock()
	defer h.leaderMu.Unlock()
	out := make([]bool, len(h.leaderObserved))
	copy(out, h.leaderObserved)
	return out
}

func setupTestSqlStore(t *testing.T) (store.Store, *sql.DB, string) {
	t.Helper()

	logger := mlog.CreateTestLogger(t)
	settings := makeTestPostgresSqlSettings(t)

	ss, err := sqlstore.New(*settings, logger, nil)
	require.NoError(t, err)
	t.Cleanup(func() {
		ss.Close()
	})

	return ss, ss.GetMaster().DB().DB, *settings.DataSource
}

func findAdvisoryLockPID(t *testing.T, db *sql.DB, lockKey int64) (int, bool) {
	t.Helper()

	classID := int64(uint32(uint64(lockKey) >> 32))
	objID := int64(uint32(uint64(lockKey)))

	var pid int
	err := db.QueryRow(`
		SELECT pid
		FROM pg_locks
		WHERE locktype = 'advisory'
		  AND objsubid = 1
		  AND granted = true
		  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
		  AND classid::bigint = $1
		  AND objid::bigint = $2
		LIMIT 1
	`, classID, objID).Scan(&pid)
	if err == sql.ErrNoRows {
		return 0, false
	}
	require.NoError(t, err)
	return pid, true
}

func TestResolveHostnameAndIPAddressFallbacks(t *testing.T) {
	cfg := &model.Config{}
	cfg.SetDefaults()

	// OverrideHostname wins over OS hostname and nodeID.
	cfg.ClusterSettings.OverrideHostname = new("custom-host.local")
	assert.Equal(t, "custom-host.local", resolveHostname(cfg, "node-1"))

	// Empty OverrideHostname falls back to OS hostname or nodeID (always non-empty).
	cfg.ClusterSettings.OverrideHostname = new("")
	assert.NotEmpty(t, resolveHostname(cfg, "node-1"))

	// AdvertiseAddress wins over POD_IP and interface lookup.
	t.Setenv("POD_IP", "10.20.30.40")
	cfg.ClusterSettings.AdvertiseAddress = new("192.168.10.20")
	assert.Equal(t, "192.168.10.20", resolveIPAddress(cfg))

	// Empty AdvertiseAddress falls back to POD_IP.
	cfg.ClusterSettings.AdvertiseAddress = new("")
	assert.Equal(t, "10.20.30.40", resolveIPAddress(cfg))

	// Empty AdvertiseAddress + empty POD_IP + non-existent interface falls back to "127.0.0.1".
	t.Setenv("POD_IP", "")
	cfg.ClusterSettings.NetworkInterface = new("nonexistent_iface_xyz0")
	assert.Equal(t, "127.0.0.1", resolveIPAddress(cfg))

	// Nil config still produces guaranteed non-empty IPAddress and hostname.
	assert.NotEmpty(t, resolveIPAddress(nil))
	assert.NotEmpty(t, resolveHostname(nil, "fallback-node"))
}

func TestDiscoveryAndHelloConvergence(t *testing.T) {
	st, db, dsn := setupTestSqlStore(t)

	// Punctuation-heavy >64-char ClusterName and a >64-char NodeID (Review Focus #3).
	rawClusterName := "Prod.Cluster/US-East (Primary) With Spaces & Punctuation! 0123456789-alpha"
	nodeIDA := "node-a-short"
	nodeIDB := "pod-b-very-long-node-identifier-exceeding-sixty-four-characters-0123456789abcdef"
	require.Greater(t, len(rawClusterName), 64)
	require.Greater(t, len(nodeIDB), 64)

	hostA := newPresenceTestHost(t, db, st, nodeIDA, rawClusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, st, nodeIDB, rawClusterName, dsn, "")
	hostA.cfg.ClusterSettings.OverrideHostname = new("host-a.example")
	hostA.cfg.ClusterSettings.AdvertiseAddress = new("10.0.0.1")
	hostB.cfg.ClusterSettings.OverrideHostname = new("host-b.example")
	hostB.cfg.ClusterSettings.AdvertiseAddress = new("10.0.0.2")

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(30*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(30*time.Second))

	// Start A first, then B joins afterwards.
	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)

	joinStart := time.Now()
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	expectedIDs := []string{nodeIDA, nodeIDB}
	sort.Strings(expectedIDs)

	require.Eventually(t, func() bool {
		infosA, errA := nodeA.GetClusterInfos()
		infosB, errB := nodeB.GetClusterInfos()
		return errA == nil && errB == nil && len(infosA) == 2 && len(infosB) == 2
	}, 1*time.Second, 20*time.Millisecond, "both nodes must converge via hello/ping within <1s")
	assert.Less(t, time.Since(joinStart), 1500*time.Millisecond)

	for _, pair := range []struct {
		name string
		node *Cluster
	}{
		{"nodeA", nodeA},
		{"nodeB", nodeB},
	} {
		infos, err := pair.node.GetClusterInfos()
		require.NoError(t, err, pair.name)
		require.Len(t, infos, 2, pair.name)
		assert.Equal(t, expectedIDs, []string{infos[0].Id, infos[1].Id}, "%s: GetClusterInfos must be sorted by Id", pair.name)

		for _, info := range infos {
			assert.NotEmpty(t, info.Id)
			assert.Equal(t, model.CurrentVersion, info.Version)
			assert.Equal(t, "251", info.SchemaVersion)
			assert.Equal(t, "test-config-hash", info.ConfigHash)
			assert.NotEmpty(t, info.Hostname)
			assert.NotEmpty(t, info.IPAddress)
		}
	}

	assert.Equal(t, []string{nodeIDB}, nodeA.livePeerIDs())
	assert.Equal(t, []string{nodeIDA}, nodeB.livePeerIDs())

	snapA := nodeA.livePeersSnapshot()
	require.Len(t, snapA, 1)
	require.Contains(t, snapA, nodeIDB)
	assert.Equal(t, "host-b.example", snapA[nodeIDB].Hostname)
	assert.Equal(t, "10.0.0.2", snapA[nodeIDB].IPAddress)

	// Verify clusterdiscovery rows for both nodes using normalizedClusterName.
	normName := nodeA.normalizedClusterName()
	require.LessOrEqual(t, len(normName), 64)
	require.Eventually(t, func() bool {
		rows, err := st.ClusterDiscovery().GetAll(model.CDSTypeApp, normName)
		if err != nil || len(rows) != 2 {
			return false
		}
		got := map[string]bool{}
		for _, r := range rows {
			got[r.Hostname] = true
		}
		return got[nodeIDA] && got[nodeIDB]
	}, 2*time.Second, 25*time.Millisecond, "clusterdiscovery must contain active rows for both nodes")
}

func TestReconnectReannouncesHello(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	appNameB := "pgcluster_rehello_b_" + model.NewId()[:8]
	dsnB := appendQueryParam(t, dsn, "application_name", appNameB)

	hostA := newPresenceTestHost(t, db, nil, "node-a", "rehello-test", dsn, "")
	hostB := newPresenceTestHost(t, db, nil, "node-b", "rehello-test", dsn, dsnB)

	// Long heartbeat interval so re-discovery after reconnect can ONLY come from hello.
	nodeA := NewWithHost(hostA, WithHeartbeatInterval(30*time.Second))
	nodeB := NewWithHost(
		hostB,
		WithHeartbeatInterval(30*time.Second),
		WithListenerReconnectBounds(150*time.Millisecond, 300*time.Millisecond),
	)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return len(nodeA.livePeerIDs()) == 1 && nodeA.livePeerIDs()[0] == "node-b"
	}, 2*time.Second, 20*time.Millisecond)

	// Simulate A having evicted B before B reconnects.
	nodeA.removePeer("node-b")
	require.Empty(t, nodeA.livePeerIDs())

	// Terminate B's pq.Listener backend -> B reconnects and re-announces hello.
	var terminated int
	err := db.QueryRow(`
		SELECT COUNT(*) FROM (
			SELECT pg_terminate_backend(pid)
			FROM pg_stat_activity
			WHERE datname = current_database()
			  AND application_name = $1
			  AND query LIKE 'LISTEN %'
			  AND pid <> pg_backend_pid()
		) t
	`, appNameB).Scan(&terminated)
	require.NoError(t, err)
	require.Equal(t, 1, terminated)

	require.Eventually(t, func() bool {
		return len(nodeA.livePeerIDs()) == 1 && nodeA.livePeerIDs()[0] == "node-b"
	}, 3*time.Second, 20*time.Millisecond, "node B must re-announce hello on reconnect")
}

func TestGracefulByeRemovesPeerImmediately(t *testing.T) {
	st, db, dsn := setupTestSqlStore(t)

	clusterName := "bye-test"
	hostA := newPresenceTestHost(t, db, st, "node-a", clusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, st, "node-b", clusterName, dsn, "")

	// Long peerTTL so eviction can ONLY happen via graceful bye.
	nodeA := NewWithHost(hostA, WithPeerTTL(30*time.Second), WithHeartbeatInterval(10*time.Second))
	nodeB := NewWithHost(hostB, WithPeerTTL(30*time.Second), WithHeartbeatInterval(10*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		infos, err := nodeA.GetClusterInfos()
		return err == nil && len(infos) == 2
	}, 2*time.Second, 20*time.Millisecond)

	require.Eventually(t, func() bool {
		rows, err := st.ClusterDiscovery().GetAll(model.CDSTypeApp, clusterName)
		return err == nil && len(rows) == 2
	}, 2*time.Second, 20*time.Millisecond)

	// Gracefully stop B -> deletes clusterdiscovery row and broadcasts bye.
	stopStart := time.Now()
	nodeB.StopInterNodeCommunication()

	// B's clusterdiscovery row must be deleted immediately upon stop.
	rows, err := st.ClusterDiscovery().GetAll(model.CDSTypeApp, clusterName)
	require.NoError(t, err)
	require.Len(t, rows, 1, "stopped node B's clusterdiscovery row must be deleted")
	assert.Equal(t, "node-a", rows[0].Hostname)

	// A must remove B from GetClusterInfos() promptly (well before 30s peerTTL).
	require.Eventually(t, func() bool {
		infos, err := nodeA.GetClusterInfos()
		return err == nil && len(infos) == 1 && infos[0].Id == "node-a" && len(nodeA.livePeerIDs()) == 0
	}, 2*time.Second, 20*time.Millisecond, "node A must evict node B promptly upon bye")
	assert.Less(t, time.Since(stopStart), 3*time.Second)
}

func TestDeadPeerEvictedAfterPeerTTL(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newPresenceTestHost(t, db, nil, "node-a", "ttl-evict-test", dsn, "")
	nodeA := NewWithHost(
		hostA,
		WithPeerTTL(300*time.Millisecond),
		WithHeartbeatInterval(10*time.Second),
	)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)

	// Simulate peer B announcing via ping then crashing silently without sending bye.
	crashedInfo := &model.ClusterInfo{
		Id:            "crashed-node-b",
		Version:       model.CurrentVersion,
		SchemaVersion: "251",
		ConfigHash:    "hash-b",
		Hostname:      "host-b",
		IPAddress:     "10.0.0.99",
	}
	infoBytes, err := json.Marshal(crashedInfo)
	require.NoError(t, err)

	pingEnv := signTestEnvelope(t, nodeA, nodeA.broadcastChannel(), &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindPing,
		SourceID: crashedInfo.Id,
		Data:     infoBytes,
	})
	_, err = db.Exec("SELECT pg_notify($1, $2)", nodeA.broadcastChannel(), string(pingEnv))
	require.NoError(t, err)

	// Node A initially sees crashed-node-b.
	require.Eventually(t, func() bool {
		return len(nodeA.livePeerIDs()) == 1 && nodeA.livePeerIDs()[0] == "crashed-node-b"
	}, 2*time.Second, 20*time.Millisecond)

	infos, err := nodeA.GetClusterInfos()
	require.NoError(t, err)
	require.Len(t, infos, 2)

	// After peerTTL (300ms) elapses with no further heartbeats, A evicts crashed-node-b.
	require.Eventually(t, func() bool {
		infos, err := nodeA.GetClusterInfos()
		return err == nil &&
			len(infos) == 1 &&
			infos[0].Id == "node-a" &&
			len(nodeA.livePeerIDs()) == 0 &&
			len(nodeA.livePeersSnapshot()) == 0
	}, 2*time.Second, 30*time.Millisecond, "silent peer must be evicted after peerTTL")
}

func TestSoftLeaderExclusiveAcquisition(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	// Lock key must be deterministic and distinct per cluster name.
	assert.Equal(t, leaderLockKey("cluster-alpha"), leaderLockKey("cluster-alpha"))
	assert.NotEqual(t, leaderLockKey("cluster-alpha"), leaderLockKey("cluster-beta"))

	clusterName := "leader-excl-test"
	hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, nil, "node-b", clusterName, dsn, "")
	hostOther := newPresenceTestHost(t, db, nil, "node-other", "leader-other-cluster", dsn, "")

	nodeA := NewWithHost(hostA, WithLeaderPollInterval(150*time.Millisecond))
	nodeB := NewWithHost(hostB, WithLeaderPollInterval(150*time.Millisecond))
	nodeOther := NewWithHost(hostOther, WithLeaderPollInterval(150*time.Millisecond))
	hostA.clusterRef.Store(nodeA)
	hostB.clusterRef.Store(nodeB)
	hostOther.clusterRef.Store(nodeOther)

	// Pre-start IsLeader must be false.
	assert.False(t, nodeA.IsLeader())
	assert.False(t, nodeB.IsLeader())

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	nodeOther.StartInterNodeCommunication()
	t.Cleanup(nodeOther.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return nodeA.IsLeader() != nodeB.IsLeader()
	}, 3*time.Second, 20*time.Millisecond, "exactly one node in the same cluster must become leader")

	// A different cluster name on the same Postgres DB acquires its own independent lock.
	require.Eventually(t, func() bool {
		return nodeOther.IsLeader()
	}, 3*time.Second, 20*time.Millisecond, "different cluster name must acquire its own leader lock")

	// Wait across multiple leaderPollInterval keepalive cycles to verify stability and no re-entry bugs.
	time.Sleep(400 * time.Millisecond)

	aLeader := nodeA.IsLeader()
	bLeader := nodeB.IsLeader()
	require.True(t, aLeader != bLeader, "exclusivity must hold across keepalive cycles")

	leaderHost, standbyHost := hostA, hostB
	if bLeader {
		leaderHost, standbyHost = hostB, hostA
	}
	assert.Equal(t, int64(1), leaderHost.leaderChangedCalls.Load(), "leader listener must fire once on acquisition")
	assert.Equal(t, []bool{true}, leaderHost.observedLeaderStates())
	assert.Equal(t, int64(0), standbyHost.leaderChangedCalls.Load(), "standby listener must not fire")

	// Verify the advisory lock backend's keepalive query is SELECT 1 (not re-calling pg_try_advisory_lock).
	pid, found := findAdvisoryLockPID(t, db, leaderLockKey(clusterName))
	require.True(t, found, "advisory lock must be held in pg_locks")
	var lastQuery string
	err := db.QueryRow("SELECT query FROM pg_stat_activity WHERE pid = $1", pid).Scan(&lastQuery)
	require.NoError(t, err)
	assert.NotContains(t, strings.ToLower(lastQuery), "pg_try_advisory_lock",
		"while leader, keepalive must not re-call pg_try_advisory_lock; last query was %q", lastQuery)
}

func TestSoftLeaderGracefulFailover(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	clusterName := "leader-graceful-test"
	hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, nil, "node-b", clusterName, dsn, "")

	nodeA := NewWithHost(hostA, WithLeaderPollInterval(150*time.Millisecond))
	nodeB := NewWithHost(hostB, WithLeaderPollInterval(150*time.Millisecond))
	hostA.clusterRef.Store(nodeA)
	hostB.clusterRef.Store(nodeB)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return nodeA.IsLeader() != nodeB.IsLeader()
	}, 3*time.Second, 20*time.Millisecond)

	leader, standby := nodeA, nodeB
	leaderHost, standbyHost := hostA, hostB
	if nodeB.IsLeader() {
		leader, standby = nodeB, nodeA
		leaderHost, standbyHost = hostB, hostA
	}

	// Stop the current leader gracefully.
	leader.StopInterNodeCommunication()

	assert.False(t, leader.IsLeader(), "stopped leader must immediately report IsLeader() == false")
	assert.Equal(t, int64(2), leaderHost.leaderChangedCalls.Load(), "leader listener must fire on acquire and release")
	assert.Equal(t, []bool{true, false}, leaderHost.observedLeaderStates())

	// Standby must acquire leadership promptly and fire its listener.
	require.Eventually(t, func() bool {
		return standby.IsLeader()
	}, 3*time.Second, 20*time.Millisecond, "standby must acquire leadership after leader stops")
	assert.Equal(t, int64(1), standbyHost.leaderChangedCalls.Load())
	assert.Equal(t, []bool{true}, standbyHost.observedLeaderStates())
}

func TestSoftLeaderConnectionTerminationFailover(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	clusterName := "leader-term-test"
	hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, nil, "node-b", clusterName, dsn, "")

	nodeA := NewWithHost(hostA, WithLeaderPollInterval(150*time.Millisecond))
	nodeB := NewWithHost(hostB, WithLeaderPollInterval(150*time.Millisecond))
	hostA.clusterRef.Store(nodeA)
	hostB.clusterRef.Store(nodeB)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return nodeA.IsLeader() != nodeB.IsLeader()
	}, 3*time.Second, 20*time.Millisecond)

	oldLeader, standby := nodeA, nodeB
	oldLeaderHost, standbyHost := hostA, hostB
	if nodeB.IsLeader() {
		oldLeader, standby = nodeB, nodeA
		oldLeaderHost, standbyHost = hostB, hostA
	}

	// Terminate ONLY the leader's dedicated advisory-lock PG backend.
	lockKey := leaderLockKey(clusterName)
	var leaderPID int
	require.Eventually(t, func() bool {
		var ok bool
		leaderPID, ok = findAdvisoryLockPID(t, db, lockKey)
		return ok
	}, 2*time.Second, 20*time.Millisecond)

	var terminated bool
	err := db.QueryRow("SELECT pg_terminate_backend($1)", leaderPID).Scan(&terminated)
	require.NoError(t, err)
	require.True(t, terminated, "pg_terminate_backend must terminate leader advisory-lock backend")

	// Old leader must drop IsLeader() to false on its next keepalive check and fire its listener.
	require.Eventually(t, func() bool {
		return !oldLeader.IsLeader() && oldLeaderHost.leaderChangedCalls.Load() >= 2
	}, 3*time.Second, 20*time.Millisecond, "old leader must drop leadership after backend termination")

	observedOld := oldLeaderHost.observedLeaderStates()
	require.GreaterOrEqual(t, len(observedOld), 2)
	assert.Equal(t, []bool{true, false}, observedOld[:2])

	// Standby must acquire leadership and fire its listener.
	require.Eventually(t, func() bool {
		return standby.IsLeader() && standbyHost.leaderChangedCalls.Load() >= 1
	}, 3*time.Second, 20*time.Millisecond, "standby must acquire leadership after old leader backend terminates")
	assert.Equal(t, []bool{true}, standbyHost.observedLeaderStates())

	// Old leader's LISTEN/NOTIFY bus stays healthy (separate connection from advisory-lock session).
	assert.Equal(t, 0, oldLeader.HealthScore())
	assert.False(t, oldLeader.IsLeader())
}

func TestSoftLeaderKeepaliveTimeoutPhysicallyClosesSession(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	t.Run("Failover to standby after non-TCP keepalive context.DeadlineExceeded", func(t *testing.T) {
		clusterName := "leader-timeout-failover"
		hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, "")
		hostB := newPresenceTestHost(t, db, nil, "node-b", clusterName, dsn, "")

		var failKeepalive atomic.Bool
		nodeA := NewWithHost(hostA, WithLeaderPollInterval(120*time.Millisecond))
		nodeA.leaderQueryTimeout = 80 * time.Millisecond
		nodeA.leaderKeepaliveQueryFn = func() string {
			if failKeepalive.Load() {
				// Real PostgreSQL query that outlives leaderQueryTimeout (80ms), causing lib/pq
				// to cancel the statement without closing TCP (non-ErrBadConn error).
				return "SELECT CASE WHEN pg_sleep(1) IS NULL THEN 1 ELSE 1 END"
			}
			return "SELECT 1"
		}
		nodeB := NewWithHost(hostB, WithLeaderPollInterval(120*time.Millisecond))
		hostA.clusterRef.Store(nodeA)
		hostB.clusterRef.Store(nodeB)

		// Start A first so A deterministically acquires initial leadership.
		nodeA.StartInterNodeCommunication()
		t.Cleanup(nodeA.StopInterNodeCommunication)

		require.Eventually(t, func() bool {
			return nodeA.IsLeader()
		}, 3*time.Second, 20*time.Millisecond)

		lockKey := leaderLockKey(clusterName)
		oldPID, found := findAdvisoryLockPID(t, db, lockKey)
		require.True(t, found, "node A must hold advisory lock in pg_locks")

		// Start standby B.
		nodeB.StartInterNodeCommunication()
		t.Cleanup(nodeB.StopInterNodeCommunication)
		require.False(t, nodeB.IsLeader())

		// Trigger non-TCP keepalive timeout on A.
		failKeepalive.Store(true)

		// A must drop leadership, fire listener, and physically close oldPID so PG releases the lock.
		require.Eventually(t, func() bool {
			return !nodeA.IsLeader() && hostA.leaderChangedCalls.Load() >= 2
		}, 3*time.Second, 20*time.Millisecond, "node A must drop leadership on keepalive timeout")
		assert.Equal(t, []bool{true, false}, hostA.observedLeaderStates()[:2])

		// The old PG backend must be physically closed (gone from pg_stat_activity), not pooled idle.
		require.Eventually(t, func() bool {
			var count int
			err := db.QueryRow("SELECT COUNT(*) FROM pg_stat_activity WHERE pid = $1", oldPID).Scan(&count)
			return err == nil && count == 0
		}, 2*time.Second, 20*time.Millisecond, "old leader PG backend PID %d must be physically closed, not returned to idle pool", oldPID)

		// Standby B must acquire leadership on a fresh backend PID.
		require.Eventually(t, func() bool {
			return nodeB.IsLeader() && hostB.leaderChangedCalls.Load() >= 1
		}, 3*time.Second, 20*time.Millisecond, "standby B must acquire leadership after A's keepalive timeout")
		assert.Equal(t, []bool{true}, hostB.observedLeaderStates())

		newPID, found := findAdvisoryLockPID(t, db, lockKey)
		require.True(t, found)
		assert.NotEqual(t, oldPID, newPID, "new leader must hold advisory lock on a distinct PG backend PID")
	})

	t.Run("Solo reconnect after keepalive timeout uses new backend PID with no lock re-entrancy", func(t *testing.T) {
		clusterName := "leader-timeout-solo"
		hostSolo := newPresenceTestHost(t, db, nil, "node-solo", clusterName, dsn, "")

		var failOnce atomic.Bool
		nodeSolo := NewWithHost(hostSolo, WithLeaderPollInterval(120*time.Millisecond))
		nodeSolo.leaderQueryTimeout = 80 * time.Millisecond
		nodeSolo.leaderKeepaliveQueryFn = func() string {
			if failOnce.Swap(false) {
				return "SELECT CASE WHEN pg_sleep(1) IS NULL THEN 1 ELSE 1 END"
			}
			return "SELECT 1"
		}
		hostSolo.clusterRef.Store(nodeSolo)

		nodeSolo.StartInterNodeCommunication()
		t.Cleanup(nodeSolo.StopInterNodeCommunication)

		require.Eventually(t, func() bool {
			return nodeSolo.IsLeader()
		}, 3*time.Second, 20*time.Millisecond)

		lockKey := leaderLockKey(clusterName)
		pidBefore, found := findAdvisoryLockPID(t, db, lockKey)
		require.True(t, found)

		// Inject a single keepalive timeout.
		failOnce.Store(true)

		// Wait for loss and subsequent re-acquisition on a brand-new PG backend PID.
		require.Eventually(t, func() bool {
			return hostSolo.leaderChangedCalls.Load() >= 3 && nodeSolo.IsLeader()
		}, 4*time.Second, 20*time.Millisecond, "solo node must drop leadership on timeout and re-acquire cleanly")
		assert.Equal(t, []bool{true, false, true}, hostSolo.observedLeaderStates())

		pidAfter, found := findAdvisoryLockPID(t, db, lockKey)
		require.True(t, found)
		assert.NotEqual(t, pidBefore, pidAfter, "reconnected leader must open a new PG backend PID, never reuse old session")

		// Verify lock count is 1 (cleanly released on stop).
		nodeSolo.StopInterNodeCommunication()
		_, stillLocked := findAdvisoryLockPID(t, db, lockKey)
		assert.False(t, stillLocked, "advisory lock must be fully released on stop")
	})
}

func TestGracefulByeIsStrictlyFinalBeacon(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	clusterName := "bye-final-beacon-test"
	hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, "")
	hostB := newPresenceTestHost(t, db, nil, "node-b", clusterName, dsn, "")

	// Very frequent heartbeats on B + long peerTTL on A so any post-bye ping/hello would re-add B.
	nodeA := NewWithHost(hostA, WithPeerTTL(30*time.Second), WithHeartbeatInterval(10*time.Second))
	nodeB := NewWithHost(hostB, WithPeerTTL(30*time.Second), WithHeartbeatInterval(15*time.Millisecond))

	// Tap the raw broadcast channel to verify wire ordering of B's presence beacons.
	rawListener := pq.NewListener(dsn, 100*time.Millisecond, time.Second, nil)
	t.Cleanup(func() { _ = rawListener.Close() })
	require.NoError(t, rawListener.Listen(nodeA.broadcastChannel()))

	var wireMu sync.Mutex
	var bKinds []string
	stopTap := make(chan struct{})
	tapDone := make(chan struct{})
	go func() {
		defer close(tapDone)
		for {
			select {
			case <-stopTap:
				return
			case n, ok := <-rawListener.NotificationChannel():
				if !ok {
					return
				}
				if n == nil {
					continue
				}
				env, err := decodeWireEnvelope(n.Extra)
				if err != nil || env.SourceID != "node-b" {
					continue
				}
				if env.Kind == kindHello || env.Kind == kindPing || env.Kind == kindBye {
					wireMu.Lock()
					bKinds = append(bKinds, env.Kind)
					wireMu.Unlock()
				}
			}
		}
	}()
	t.Cleanup(func() {
		close(stopTap)
		<-tapDone
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	// Wait until A knows B and B has actively emitted multiple periodic pings.
	require.Eventually(t, func() bool {
		wireMu.Lock()
		n := len(bKinds)
		wireMu.Unlock()
		return n >= 3 && len(nodeA.livePeerIDs()) == 1 && nodeA.livePeerIDs()[0] == "node-b"
	}, 2*time.Second, 15*time.Millisecond)

	// Stop B gracefully under active heartbeat traffic.
	nodeB.StopInterNodeCommunication()

	// Wait for bye to be observed on the raw wire and on A, plus a settling window
	// to prove no stray hello/ping arrives after bye.
	require.Eventually(t, func() bool {
		wireMu.Lock()
		defer wireMu.Unlock()
		return slices.Contains(bKinds, kindBye)
	}, 2*time.Second, 15*time.Millisecond, "node B must emit bye on stop")

	time.Sleep(150 * time.Millisecond)

	wireMu.Lock()
	snapshotKinds := append([]string(nil), bKinds...)
	wireMu.Unlock()
	require.NotEmpty(t, snapshotKinds)
	assert.Equal(t, kindBye, snapshotKinds[len(snapshotKinds)-1],
		"bye must be the strictly final presence beacon emitted by node B; saw sequence %v", snapshotKinds)

	// Node A must have removed B and kept it removed.
	infos, err := nodeA.GetClusterInfos()
	require.NoError(t, err)
	require.Len(t, infos, 1)
	assert.Equal(t, "node-a", infos[0].Id)
	assert.Empty(t, nodeA.livePeerIDs())
}

func TestPlatformHostNilStoreNoPanic(t *testing.T) {
	// 1. Direct DatabaseTypeAndSchemaVersion on a bare PlatformService with Store == nil.
	bareHost := newPlatformHost(&platform.PlatformService{Store: nil})
	dbType, schemaVer, err := bareHost.DatabaseTypeAndSchemaVersion()
	require.NoError(t, err)
	assert.Empty(t, dbType)
	assert.Empty(t, schemaVer)

	// 2. Full PlatformService whose Store is nil (simulating early startup before Store init):
	// both DatabaseTypeAndSchemaVersion() and GetMyClusterInfo() must not panic.
	tmpDir := t.TempDir()
	cfgStore := config.NewTestMemoryStore()
	cfg := cfgStore.Get()
	*cfg.FileSettings.Directory = filepath.Join(tmpDir, "data")
	*cfg.PluginSettings.Directory = filepath.Join(tmpDir, "plugins")
	*cfg.PluginSettings.ClientDirectory = filepath.Join(tmpDir, "webapp")
	*cfg.PluginSettings.AutomaticPrepackagedPlugins = false
	*cfg.LogSettings.EnableSentry = false
	*cfg.LogSettings.EnableConsole = false
	*cfg.LogSettings.EnableFile = false
	*cfg.ServiceSettings.ListenAddress = "localhost:0"
	*cfg.EmailSettings.EnableEmailBatching = false

	mockStore := testlib.GetMockStoreForSetupFunctions()
	ps, err := platform.New(
		platform.ServiceConfig{},
		platform.ConfigStore(cfgStore),
		platform.StoreOverride(mockStore),
		platform.DisableGlobalLogger(),
	)
	require.NoError(t, err)
	require.NoError(t, ps.Start(nil))
	t.Cleanup(func() {
		assert.NoError(t, ps.Shutdown())
		assert.NoError(t, ps.ShutdownConfig())
	})

	// Clear ps.Store to exercise the nil-store guard end-to-end through New(ps).
	origStore := ps.Store
	ps.Store = nil
	t.Cleanup(func() {
		ps.Store = origStore
	})

	cluster := New(ps)
	require.NotPanics(t, func() {
		gotType, gotVer, gotErr := cluster.host.DatabaseTypeAndSchemaVersion()
		assert.NoError(t, gotErr)
		assert.Empty(t, gotType)
		assert.Empty(t, gotVer)

		info := cluster.GetMyClusterInfo()
		require.NotNil(t, info)
		assert.Equal(t, ps.NodeID(), info.Id)
		assert.Empty(t, info.SchemaVersion)
		assert.NotEmpty(t, info.Hostname)
		assert.NotEmpty(t, info.IPAddress)
	})
}

type countingSchemaHost struct {
	*fakeHost
	calls         atomic.Int64
	schemaVersion atomic.Pointer[string]
}

func (h *countingSchemaHost) DatabaseTypeAndSchemaVersion() (string, string, error) {
	h.calls.Add(1)
	if p := h.schemaVersion.Load(); p != nil {
		return model.DatabaseDriverPostgres, *p, nil
	}
	return model.DatabaseDriverPostgres, "", nil
}

func TestGetMyClusterInfoCachesSchemaVersion(t *testing.T) {
	base := newFakeHost(t, nil, "node-cache", "schema-cache-test", "", "")
	host := &countingSchemaHost{fakeHost: base}
	cluster := NewWithHost(host)

	// Empty schemaVersion (e.g. before Store init) must not be cached.
	info0 := cluster.GetMyClusterInfo()
	assert.Empty(t, info0.SchemaVersion)
	assert.Equal(t, int64(1), host.calls.Load())

	v251 := "251"
	host.schemaVersion.Store(&v251)

	// First non-empty read populates cache; subsequent reads within TTL must not re-query.
	for range 5 {
		info := cluster.GetMyClusterInfo()
		assert.Equal(t, "251", info.SchemaVersion)
	}
	assert.Equal(t, int64(2), host.calls.Load(), "schemaVersion must be cached across repeated GetMyClusterInfo calls")

	// After TTL expiry, next call refreshes schemaVersion.
	v252 := "252"
	host.schemaVersion.Store(&v252)
	cluster.schemaVersionMu.Lock()
	cluster.cachedSchemaVersionExp = time.Now().Add(-time.Second)
	cluster.schemaVersionMu.Unlock()

	infoRefreshed := cluster.GetMyClusterInfo()
	assert.Equal(t, "252", infoRefreshed.SchemaVersion)
	assert.Equal(t, int64(3), host.calls.Load(), "expired schemaVersion cache must refresh from host")
}

func TestSoftLeaderBlackholedSocketDropsLeadershipAndBoundsShutdown(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	u, err := url.Parse(dsn)
	require.NoError(t, err)
	pgAddr := u.Host

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	var blackhole atomic.Bool
	proxyStop := make(chan struct{})
	var connMu sync.Mutex
	var openConns []net.Conn
	trackConn := func(c net.Conn) {
		connMu.Lock()
		openConns = append(openConns, c)
		connMu.Unlock()
	}

	var closeProxyOnce sync.Once
	closeProxy := func() {
		closeProxyOnce.Do(func() {
			close(proxyStop)
			_ = ln.Close()
			connMu.Lock()
			for _, c := range openConns {
				_ = c.Close()
			}
			connMu.Unlock()
		})
	}
	t.Cleanup(closeProxy)

	forwardUntilBlackhole := func(dst, src net.Conn) {
		buf := make([]byte, 4096)
		for {
			_ = src.SetReadDeadline(time.Now().Add(30 * time.Millisecond))
			n, rerr := src.Read(buf)
			if n > 0 {
				if blackhole.Load() {
					// Hold the socket open silently without forwarding or closing.
					<-proxyStop
					return
				}
				if _, werr := dst.Write(buf[:n]); werr != nil {
					return
				}
			}
			if rerr != nil {
				if ne, ok := rerr.(net.Error); ok && ne.Timeout() {
					if blackhole.Load() {
						<-proxyStop
						return
					}
					select {
					case <-proxyStop:
						return
					default:
						continue
					}
				}
				return
			}
		}
	}

	go func() {
		for {
			clientConn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			trackConn(clientConn)
			if blackhole.Load() {
				// Accept and hold open silently to simulate a blackholed reconnect too.
				continue
			}
			go func(c net.Conn) {
				up, dialErr := net.DialTimeout("tcp", pgAddr, 2*time.Second)
				if dialErr != nil {
					_ = c.Close()
					return
				}
				trackConn(up)
				done := make(chan struct{}, 2)
				go func() { forwardUntilBlackhole(up, c); done <- struct{}{} }()
				go func() { forwardUntilBlackhole(c, up); done <- struct{}{} }()
				<-done
				if !blackhole.Load() {
					_ = c.Close()
					_ = up.Close()
				}
			}(clientConn)
		}
	}()

	proxyURL := *u
	proxyURL.Host = ln.Addr().String()
	proxyDSN := proxyURL.String()

	clusterName := "leader-blackhole-test"
	hostA := newPresenceTestHost(t, db, nil, "node-a", clusterName, dsn, proxyDSN)
	nodeA := NewWithHost(
		hostA,
		WithLeaderPollInterval(60*time.Millisecond),
		WithListenerReconnectBounds(50*time.Millisecond, 100*time.Millisecond),
	)
	nodeA.leaderQueryTimeout = 150 * time.Millisecond
	nodeA.listenerCloseWaitTimeout = 250 * time.Millisecond
	hostA.clusterRef.Store(nodeA)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return nodeA.IsLeader()
	}, 3*time.Second, 20*time.Millisecond, "node A must acquire leadership through proxy before blackhole")

	// Blackhole all proxy traffic without closing TCP sockets.
	blackhole.Store(true)

	// Node A must detect the blackholed keepalive query, reset its socket/DB, and drop leadership.
	require.Eventually(t, func() bool {
		return !nodeA.IsLeader() && len(hostA.observedLeaderStates()) >= 2
	}, 3*time.Second, 20*time.Millisecond, "blackholed leader keepalive must drop leadership promptly")
	assert.Equal(t, []bool{true, false}, hostA.observedLeaderStates()[:2])

	// Shutdown while blackholed must remain strictly bounded.
	stopStart := time.Now()
	stopDone := make(chan struct{})
	go func() {
		defer close(stopDone)
		nodeA.StopInterNodeCommunication()
	}()
	select {
	case <-stopDone:
	case <-time.After(1500 * time.Millisecond):
		blackhole.Store(false)
		closeProxy()
		t.Fatal("StopInterNodeCommunication hung past 1500ms deadline while leader socket was blackholed")
	}
	stopElapsed := time.Since(stopStart)
	assert.Less(t, stopElapsed, 1500*time.Millisecond, "StopInterNodeCommunication must remain bounded when leader socket is blackholed")
	assert.False(t, nodeA.IsLeader())
}
