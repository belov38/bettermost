// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/lib/pq"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type testStatsStore struct {
	store.Store
	masterConns int
	readConns   int
}

func (s *testStatsStore) ClusterDiscovery() store.ClusterDiscoveryStore { return nil }
func (s *testStatsStore) TotalMasterDbConnections() int                 { return s.masterConns }
func (s *testStatsStore) TotalReadDbConnections() int                   { return s.readConns }

type rpcTestHost struct {
	*fakeHost

	mu                        sync.RWMutex
	st                        store.Store
	reloadConfigFn            func() error
	reloadConfigCalls         atomic.Int64
	getWSQueuesFn             func(userID, connectionID string, seqNum int64) (*model.WSQueues, error)
	webConnCountForUserFn     func(userID string) int
	totalWebsocketConnections int
	getPluginStatusesFn       func() (model.PluginStatuses, *model.AppError)
	getDiagnosticsFn          func(rctx request.CTX) (*model.NodeDiagnostics, error)
	getLogsSkipSendFn         func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError)
	generateSupportPacketFn   func(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error)
}

func newRPCTestHost(t *testing.T, db *sql.DB, nodeID, hostname, clusterName, dsn string) *rpcTestHost {
	t.Helper()
	fh := newFakeHost(t, db, nodeID, clusterName, dsn, "")
	fh.cfg.ClusterSettings.OverrideHostname = new(hostname)
	fh.cfg.ClusterSettings.AdvertiseAddress = new("10.0.0.1")
	return &rpcTestHost{
		fakeHost: fh,
	}
}

func (h *rpcTestHost) Store() store.Store {
	h.mu.RLock()
	st := h.st
	h.mu.RUnlock()
	return st
}

func (h *rpcTestHost) ReloadConfig() error {
	h.reloadConfigCalls.Add(1)
	h.mu.RLock()
	fn := h.reloadConfigFn
	h.mu.RUnlock()
	if fn != nil {
		return fn()
	}
	return nil
}

func (h *rpcTestHost) GetWSQueues(userID, connectionID string, seqNum int64) (*model.WSQueues, error) {
	h.mu.RLock()
	fn := h.getWSQueuesFn
	h.mu.RUnlock()
	if fn != nil {
		return fn(userID, connectionID, seqNum)
	}
	return nil, nil
}

func (h *rpcTestHost) WebConnCountForUser(userID string) int {
	h.mu.RLock()
	fn := h.webConnCountForUserFn
	h.mu.RUnlock()
	if fn != nil {
		return fn(userID)
	}
	return 0
}

func (h *rpcTestHost) TotalWebsocketConnections() int {
	h.mu.RLock()
	n := h.totalWebsocketConnections
	h.mu.RUnlock()
	return n
}

func (h *rpcTestHost) GetPluginStatuses() (model.PluginStatuses, *model.AppError) {
	h.mu.RLock()
	fn := h.getPluginStatusesFn
	h.mu.RUnlock()
	if fn != nil {
		return fn()
	}
	return nil, nil
}

func (h *rpcTestHost) GetSupportPacketDiagnostics(rctx request.CTX) (*model.NodeDiagnostics, error) {
	h.mu.RLock()
	fn := h.getDiagnosticsFn
	h.mu.RUnlock()
	if fn != nil {
		return fn(rctx)
	}
	return nil, nil
}

func (h *rpcTestHost) GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
	h.mu.RLock()
	fn := h.getLogsSkipSendFn
	h.mu.RUnlock()
	if fn != nil {
		return fn(rctx, page, perPage, logFilter)
	}
	return nil, nil
}

func (h *rpcTestHost) GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
	h.mu.RLock()
	fn := h.generateSupportPacketFn
	h.mu.RUnlock()
	if fn != nil {
		return fn(rctx, options)
	}
	return nil, nil
}

func waitForPeerCount(t *testing.T, c *Cluster, wantPeers int) {
	t.Helper()
	require.Eventually(t, func() bool {
		return len(c.livePeersSnapshot()) == wantPeers
	}, 5*time.Second, 25*time.Millisecond, "node %s did not discover %d peer(s)", c.GetClusterId(), wantPeers)
}

func TestSendClusterMessageToNode(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)
	hostC := newRPCTestHost(t, db, "node-c-"+model.NewId(), "host-c", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeC := NewWithHost(hostC, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	gotA := make(chan *model.ClusterMessage, 8)
	gotB := make(chan *model.ClusterMessage, 8)
	gotC := make(chan *model.ClusterMessage, 8)

	nodeA.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) { gotA <- msg })
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) { gotB <- msg })
	nodeC.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) { gotC <- msg })

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	nodeC.StartInterNodeCommunication()
	t.Cleanup(nodeC.StopInterNodeCommunication)

	waitForPeerCount(t, nodeA, 2)
	waitForPeerCount(t, nodeB, 2)
	waitForPeerCount(t, nodeC, 2)

	// Small inline point-to-point message A -> B.
	smallMsg := &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"plugin_id": "com.example.p2p"},
		Data:  []byte("hello-direct-b"),
	}
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), smallMsg))

	select {
	case recv := <-gotB:
		assert.Equal(t, smallMsg.Event, recv.Event)
		assert.Equal(t, smallMsg.Props, recv.Props)
		assert.Equal(t, smallMsg.Data, recv.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for small point-to-point message on node B")
	}

	// Large (>10 KB overflow) point-to-point message A -> B.
	largeData := bytes.Repeat([]byte("P2P-OVERFLOW-"), 1024) // > 13 KB
	largeMsg := &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"kind": "overflow"},
		Data:  largeData,
	}
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), largeMsg))

	select {
	case recv := <-gotB:
		assert.Equal(t, largeMsg.Event, recv.Event)
		assert.Equal(t, largeMsg.Props, recv.Props)
		assert.Equal(t, largeMsg.Data, recv.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for large overflow point-to-point message on node B")
	}

	// Neither A (echo) nor C (untargeted peer) should have received either message.
	select {
	case msg := <-gotC:
		t.Fatalf("node C unexpectedly received point-to-point message meant for B: %+v", msg)
	case msg := <-gotA:
		t.Fatalf("node A unexpectedly echoed point-to-point message to itself: %+v", msg)
	case <-time.After(150 * time.Millisecond):
	}

	// Reject empty ID, self ID, unknown ID.
	assert.Error(t, nodeA.SendClusterMessageToNode("", smallMsg))
	assert.Error(t, nodeA.SendClusterMessageToNode(nodeA.GetClusterId(), smallMsg))
	assert.Error(t, nodeA.SendClusterMessageToNode("unknown-node-id", smallMsg))

	// Stopping C removes C from A's live peers; targeting C afterward must error.
	nodeC.StopInterNodeCommunication()
	waitForPeerCount(t, nodeA, 1)
	assert.Error(t, nodeA.SendClusterMessageToNode(nodeC.GetClusterId(), smallMsg))
}

func TestScatterGatherRPCsHappyPath(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-happy-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.cluster", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.cluster", clusterName, dsn)
	hostC := newRPCTestHost(t, db, "node-c-"+model.NewId(), "host-c.cluster", clusterName, dsn)

	// Configure host B responses.
	hostB.st = &testStatsStore{masterConns: 9, readConns: 4}
	hostB.totalWebsocketConnections = 23

	wantQueues := &model.WSQueues{
		ActiveQ: []model.ActiveQueueItem{
			{Type: model.WebSocketMsgTypeEvent, Buf: []byte(`{"event":"posted"}`)},
		},
		DeadQ:      []json.RawMessage{json.RawMessage(`{"event":"typing"}`)},
		ReuseCount: 2,
		Status:     model.WSQueuesStatusOldConnStillOpen,
	}
	hostB.getWSQueuesFn = func(userID, connectionID string, seqNum int64) (*model.WSQueues, error) {
		if userID == "user-hit" && connectionID == "conn-1" && seqNum == 42 {
			return wantQueues, nil
		}
		return nil, nil
	}
	hostB.webConnCountForUserFn = func(userID string) int {
		if userID == "user-active" {
			return 3
		}
		return 0
	}
	hostB.getPluginStatusesFn = func() (model.PluginStatuses, *model.AppError) {
		return model.PluginStatuses{
			{
				PluginId:  "com.example.plugin",
				ClusterId: hostB.nodeID,
				State:     model.PluginStateRunning,
				Version:   "1.2.3",
			},
		}, nil
	}
	hostB.getDiagnosticsFn = func(rctx request.CTX) (*model.NodeDiagnostics, error) {
		diag := &model.SupportPacketDiagnostics{Version: model.CurrentSupportPacketVersion}
		diag.Server.OS = "linux"
		diag.Server.Architecture = "amd64"
		diag.Server.CPUCores = 8
		return &model.NodeDiagnostics{
			Diagnostics: diag,
			Errors: model.SectionErrors{
				"server":   nil,
				"database": errors.New("partial section err"),
			},
		}, nil
	}

	largeLogLine := "log-entry-" + string(bytes.Repeat([]byte("L"), 12*1024))
	hostB.getLogsSkipSendFn = func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
		return []string{"line-1", largeLogLine}, nil
	}

	largeFileBody := bytes.Repeat([]byte("SUPPORT-PACKET-DATA-"), 800) // > 16 KB
	hostB.generateSupportPacketFn = func(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
		return []model.FileData{
			{Filename: "diagnostics.yaml", Body: []byte("ok: true\n")},
			{Filename: "mattermost.log", Body: largeFileBody},
		}, nil
	}

	// Configure host C: returns empty WSQueues, 2 WS connections, disabled plugins (Review Focus #5),
	// small logs, and small support packet.
	hostC.st = &testStatsStore{masterConns: 5, readConns: 2}
	hostC.totalWebsocketConnections = 10
	hostC.getWSQueuesFn = func(string, string, int64) (*model.WSQueues, error) {
		return nil, nil
	}
	hostC.webConnCountForUserFn = func(userID string) int {
		if userID == "user-active" {
			return 2
		}
		return 0
	}
	hostC.getPluginStatusesFn = func() (model.PluginStatuses, *model.AppError) {
		return nil, model.NewAppError("GetPluginStatuses", "app.plugin.disabled.app_error", nil, "", http.StatusNotImplemented)
	}
	hostC.getDiagnosticsFn = func(rctx request.CTX) (*model.NodeDiagnostics, error) {
		diag := &model.SupportPacketDiagnostics{Version: model.CurrentSupportPacketVersion}
		diag.Server.OS = "linux"
		diag.Server.Architecture = "arm64"
		diag.Server.CPUCores = 4
		return &model.NodeDiagnostics{
			Diagnostics: diag,
			Errors:      model.SectionErrors{"server": nil},
		}, nil
	}
	hostC.getLogsSkipSendFn = func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
		return []string{"c-line-1"}, nil
	}
	hostC.generateSupportPacketFn = func(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
		return []model.FileData{
			{Filename: "config.json", Body: []byte(`{}`)},
		}, nil
	}

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeC := NewWithHost(hostC, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	nodeC.StartInterNodeCommunication()
	t.Cleanup(nodeC.StopInterNodeCommunication)

	waitForPeerCount(t, nodeA, 2)
	rctx := request.EmptyContext(hostA.Log())

	// 1. GetWSQueues: hit on B, nil on C -> only B present, fast completion.
	queues, err := nodeA.GetWSQueues("user-hit", "conn-1", 42)
	require.NoError(t, err)
	require.Len(t, queues, 1)
	require.Contains(t, queues, nodeB.GetClusterId())
	assert.Equal(t, wantQueues.ReuseCount, queues[nodeB.GetClusterId()].ReuseCount)
	assert.Equal(t, wantQueues.Status, queues[nodeB.GetClusterId()].Status)
	assert.Equal(t, wantQueues.ActiveQ, queues[nodeB.GetClusterId()].ActiveQ)

	// GetWSQueues nil-result fast completion (both B and C return nil -> returns immediately, well under 2s).
	startNil := time.Now()
	emptyQueues, err := nodeA.GetWSQueues("user-miss", "conn-none", 1)
	require.NoError(t, err)
	assert.Empty(t, emptyQueues)
	assert.Less(t, time.Since(startNil), 1*time.Second, "nil-result GetWSQueues should complete early without waiting for timeout")

	// 2. WebConnCountForUser: sums B (3) + C (2) = 5; idle user = 0.
	cnt, appErr := nodeA.WebConnCountForUser("user-active")
	require.Nil(t, appErr)
	assert.Equal(t, 5, cnt)

	zeroCnt, appErr := nodeA.WebConnCountForUser("user-idle")
	require.Nil(t, appErr)
	assert.Equal(t, 0, zeroCnt)

	// 3. GetClusterStats: returns both B and C stats.
	stats, appErr := nodeA.GetClusterStats(rctx)
	require.Nil(t, appErr)
	require.Len(t, stats, 2)
	statsByID := make(map[string]*model.ClusterStats, len(stats))
	for _, st := range stats {
		statsByID[st.Id] = st
	}
	require.Contains(t, statsByID, nodeB.GetClusterId())
	assert.Equal(t, 23, statsByID[nodeB.GetClusterId()].TotalWebsocketConnections)
	assert.Equal(t, 9, statsByID[nodeB.GetClusterId()].TotalMasterDbConnections)
	assert.Equal(t, 4, statsByID[nodeB.GetClusterId()].TotalReadDbConnections)
	require.Contains(t, statsByID, nodeC.GetClusterId())
	assert.Equal(t, 10, statsByID[nodeC.GetClusterId()].TotalWebsocketConnections)
	assert.Equal(t, 5, statsByID[nodeC.GetClusterId()].TotalMasterDbConnections)
	assert.Equal(t, 2, statsByID[nodeC.GetClusterId()].TotalReadDbConnections)

	// 4. GetPluginStatuses: B returns status, C returns app.plugin.disabled.app_error -> treated as empty slice, no error.
	statuses, appErr := nodeA.GetPluginStatuses()
	require.Nil(t, appErr)
	require.Len(t, statuses, 1)
	assert.Equal(t, "com.example.plugin", statuses[0].PluginId)
	assert.Equal(t, nodeB.GetClusterId(), statuses[0].ClusterId)

	// 5. CollectHealthDiagnostics: returns both B and C keyed by nodeID.
	diag := nodeA.CollectHealthDiagnostics(rctx)
	require.Len(t, diag, 2)
	require.Contains(t, diag, nodeB.GetClusterId())
	assert.Equal(t, "amd64", diag[nodeB.GetClusterId()].Diagnostics.Server.Architecture)
	assert.Equal(t, 8, diag[nodeB.GetClusterId()].Diagnostics.Server.CPUCores)
	require.Error(t, diag[nodeB.GetClusterId()].Errors["database"])
	assert.Equal(t, "partial section err", diag[nodeB.GetClusterId()].Errors["database"].Error())
	require.Contains(t, diag, nodeC.GetClusterId())
	assert.Equal(t, "arm64", diag[nodeC.GetClusterId()].Diagnostics.Server.Architecture)
	assert.Equal(t, 4, diag[nodeC.GetClusterId()].Diagnostics.Server.CPUCores)

	// 6. QueryLogs: keyed by Hostname, including >10 KB overflow from B; reply overflow row cleaned up.
	logsMap, appErr := nodeA.QueryLogs(rctx, 0, 50, &model.LogFilter{})
	require.Nil(t, appErr)
	require.Len(t, logsMap, 2)
	require.Contains(t, logsMap, "host-b.cluster")
	assert.Nil(t, logsMap["host-b.cluster"].Err)
	assert.Equal(t, []string{"line-1", largeLogLine}, logsMap["host-b.cluster"].Lines)
	require.Contains(t, logsMap, "host-c.cluster")
	assert.Nil(t, logsMap["host-c.cluster"].Err)
	assert.Equal(t, []string{"c-line-1"}, logsMap["host-c.cluster"].Lines)
	require.Eventually(t, func() bool {
		return countClusterEvents(t, db) == 0
	}, 3*time.Second, 15*time.Millisecond, "point-to-point overflow RPC reply row should be deleted asynchronously after reading")

	// 7. GenerateSupportPacket: keyed by nodeID, filenames prefixed by filepath.Join(hostname, name), >10 KB overflow cleaned up.
	zeroDur := time.Duration(0)
	packets, err := nodeA.GenerateSupportPacket(rctx, &model.SupportPacketOptions{
		IncludeLogs:        true,
		CPUProfileDuration: &zeroDur,
	})
	require.NoError(t, err)
	require.Len(t, packets, 2)
	require.Contains(t, packets, nodeB.GetClusterId())
	bFiles := make(map[string][]byte, len(packets[nodeB.GetClusterId()]))
	for _, f := range packets[nodeB.GetClusterId()] {
		bFiles[f.Filename] = f.Body
	}
	assert.Equal(t, []byte("ok: true\n"), bFiles[filepath.Join("host-b.cluster", "diagnostics.yaml")])
	assert.Equal(t, largeFileBody, bFiles[filepath.Join("host-b.cluster", "mattermost.log")])

	require.Contains(t, packets, nodeC.GetClusterId())
	require.Len(t, packets[nodeC.GetClusterId()], 1)
	assert.Equal(t, filepath.Join("host-c.cluster", "config.json"), packets[nodeC.GetClusterId()][0].Filename)
	require.Eventually(t, func() bool {
		return countClusterEvents(t, db) == 0
	}, 3*time.Second, 15*time.Millisecond, "point-to-point overflow support packet reply row should be deleted asynchronously after reading")
}

func TestScatterGatherTimeoutOnFrozenPeer(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-frozen-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.frozen", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.frozen", clusterName, dsn)

	unfreezeB := make(chan struct{})
	defer close(unfreezeB)

	// Freeze B's RPC handlers until test cleanup (exceeds A's 300ms RPC timeout).
	hostB.getWSQueuesFn = func(string, string, int64) (*model.WSQueues, error) {
		<-unfreezeB
		return nil, nil
	}
	hostB.webConnCountForUserFn = func(string) int {
		<-unfreezeB
		return 0
	}
	hostB.getPluginStatusesFn = func() (model.PluginStatuses, *model.AppError) {
		<-unfreezeB
		return nil, nil
	}
	hostB.getDiagnosticsFn = func(rctx request.CTX) (*model.NodeDiagnostics, error) {
		select {
		case <-unfreezeB:
		case <-rctx.Context().Done():
		}
		return nil, rctx.Context().Err()
	}
	hostB.getLogsSkipSendFn = func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
		<-unfreezeB
		return nil, nil
	}
	hostB.generateSupportPacketFn = func(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
		<-unfreezeB
		return nil, nil
	}

	const rpcTimeout = 300 * time.Millisecond
	nodeA := NewWithHost(hostA, WithRPCTimeout(rpcTimeout), WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	// Also simulate B dropping GetClusterStats rpc_req via rpcRequestHook when op == rpcOpGetClusterStats.
	nodeB.rpcRequestHook = func(_ context.Context, env wireEnvelope) bool {
		return env.Op != "get_cluster_stats"
	}

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	waitForPeerCount(t, nodeA, 1)
	rctx := request.EmptyContext(hostA.Log())

	// CollectHealthDiagnostics omits frozen B and returns promptly.
	start := time.Now()
	diag := nodeA.CollectHealthDiagnostics(rctx)
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.NotContains(t, diag, nodeB.GetClusterId())

	// QueryLogs includes frozen B with non-nil NodeLogs.Err.
	start = time.Now()
	logsMap, appErr := nodeA.QueryLogs(rctx, 0, 20, &model.LogFilter{})
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	require.Nil(t, appErr)
	require.Contains(t, logsMap, "host-b.frozen")
	assert.NotNil(t, logsMap["host-b.frozen"].Err)

	// WebConnCountForUser returns conservative AppError when sum == 0 and B timed out.
	start = time.Now()
	cnt, appErr := nodeA.WebConnCountForUser("user-maybe-online")
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.Equal(t, 0, cnt)
	assert.NotNil(t, appErr, "WebConnCountForUser must return conservative AppError when sum==0 and a peer timed out")

	// GetWSQueues returns promptly without hanging.
	start = time.Now()
	queues, err := nodeA.GetWSQueues("u1", "c1", 1)
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.NoError(t, err)
	assert.Empty(t, queues)

	// GetClusterStats returns promptly without hanging.
	start = time.Now()
	stats, appErr := nodeA.GetClusterStats(rctx)
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.Nil(t, appErr)
	assert.Empty(t, stats)

	// GetPluginStatuses returns promptly without hanging.
	start = time.Now()
	statuses, appErr := nodeA.GetPluginStatuses()
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.Nil(t, appErr)
	assert.Empty(t, statuses)

	// GenerateSupportPacket returns promptly with an aggregated error for B's timeout.
	start = time.Now()
	_, err = nodeA.GenerateSupportPacket(rctx, &model.SupportPacketOptions{})
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.Error(t, err)

	// Now bring up responsive peer C reporting > 0 connections: WebConnCountForUser must return (count, nil) even though B is still frozen.
	hostC := newRPCTestHost(t, db, "node-c-"+model.NewId(), "host-c.live", clusterName, dsn)
	hostC.webConnCountForUserFn = func(userID string) int {
		if userID == "user-maybe-online" {
			return 4
		}
		return 0
	}
	nodeC := NewWithHost(hostC, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeC.StartInterNodeCommunication()
	t.Cleanup(nodeC.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 2)

	start = time.Now()
	cnt, appErr = nodeA.WebConnCountForUser("user-maybe-online")
	assert.Less(t, time.Since(start), 1500*time.Millisecond)
	assert.Nil(t, appErr, "WebConnCountForUser must return (sum, nil) when a responsive peer reports > 0")
	assert.Equal(t, 4, cnt)

	// Also verify rctx deadline is respected directly even without WithRPCTimeout override.
	hostD := newRPCTestHost(t, db, "node-d-"+model.NewId(), "host-d.deadline", clusterName, dsn)
	nodeD := NewWithHost(hostD, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeD.StartInterNodeCommunication()
	t.Cleanup(nodeD.StopInterNodeCommunication)
	waitForPeerCount(t, nodeD, 3)

	deadCtx, deadCancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer deadCancel()
	deadlineRctx := request.EmptyContext(hostD.Log()).WithContext(deadCtx)

	start = time.Now()
	diagD := nodeD.CollectHealthDiagnostics(deadlineRctx)
	assert.Less(t, time.Since(start), 1500*time.Millisecond, "CollectHealthDiagnostics must respect rctx deadline")
	assert.NotContains(t, diagD, nodeB.GetClusterId())
}

func TestScatterGatherZeroPeersImmediateReturn(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-solo-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-solo-"+model.NewId(), "host-solo", clusterName, dsn)
	nodeA := NewWithHost(hostA, WithRPCTimeout(5*time.Second))
	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)

	rctx := request.EmptyContext(hostA.Log())
	start := time.Now()

	queues, err := nodeA.GetWSQueues("u1", "c1", 1)
	require.NoError(t, err)
	assert.Empty(t, queues)

	cnt, appErr := nodeA.WebConnCountForUser("u1")
	require.Nil(t, appErr)
	assert.Equal(t, 0, cnt)

	stats, appErr := nodeA.GetClusterStats(rctx)
	require.Nil(t, appErr)
	assert.Empty(t, stats)

	statuses, appErr := nodeA.GetPluginStatuses()
	require.Nil(t, appErr)
	assert.Empty(t, statuses)

	diag := nodeA.CollectHealthDiagnostics(rctx)
	assert.Empty(t, diag)

	logsMap, appErr := nodeA.QueryLogs(rctx, 0, 20, &model.LogFilter{})
	require.Nil(t, appErr)
	assert.Empty(t, logsMap)

	packets, err := nodeA.GenerateSupportPacket(rctx, &model.SupportPacketOptions{})
	require.NoError(t, err)
	assert.Empty(t, packets)

	assert.Less(t, time.Since(start), 50*time.Millisecond, "zero-peer scatter-gather RPCs must return immediately without timeout wait")
}

func TestSlowRPCNeverBlocksFastLanePublish(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-lane-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.lane", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.lane", clusterName, dsn)

	rpcEntered := make(chan struct{})
	var enteredOnce sync.Once
	hostB.generateSupportPacketFn = func(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
		enteredOnce.Do(func() { close(rpcEntered) })
		time.Sleep(600 * time.Millisecond)
		return []model.FileData{{Filename: "slow.txt", Body: []byte("done")}}, nil
	}

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	publishReceived := make(chan time.Time, 1)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		if string(msg.Data) == "fast-lane-ping" {
			select {
			case publishReceived <- time.Now():
			default:
			}
		}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	rpcDone := make(chan error, 1)
	go func() {
		_, err := nodeA.GenerateSupportPacket(request.EmptyContext(hostA.Log()), &model.SupportPacketOptions{})
		rpcDone <- err
	}()

	select {
	case <-rpcEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow RPC handler to start on node B")
	}

	sentAt := time.Now()
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:    model.ClusterEventPublish,
		SendType: model.ClusterSendReliable,
		Data:     []byte("fast-lane-ping"),
	})

	select {
	case recvAt := <-publishReceived:
		elapsed := recvAt.Sub(sentAt)
		assert.Less(t, elapsed, 150*time.Millisecond, "ClusterEventPublish was delayed by slow RPC handler (took %v)", elapsed)
	case <-time.After(500 * time.Millisecond):
		t.Fatal("ClusterEventPublish did not arrive on fast lane while slow RPC was running")
	}

	// Ensure slow RPC completes cleanly too.
	select {
	case err := <-rpcDone:
		require.NoError(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("slow RPC did not complete")
	}
}

func TestConfigChangedNoLoop(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-cfg-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.cfg", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.cfg", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	prevCfg := hostA.Config()
	nextCfg := hostA.Config()

	// sendToOtherServer == false: broadcasts nothing, B does not reload.
	require.Nil(t, nodeA.ConfigChanged(prevCfg, nextCfg, false))
	time.Sleep(150 * time.Millisecond)
	assert.Equal(t, int64(0), hostB.reloadConfigCalls.Load())
	assert.Equal(t, int64(0), hostA.reloadConfigCalls.Load())

	// sendToOtherServer == true: B calls ReloadConfig exactly once, A never reloads (zero loop).
	require.Nil(t, nodeA.ConfigChanged(prevCfg, nextCfg, true))
	require.Eventually(t, func() bool {
		return hostB.reloadConfigCalls.Load() == 1
	}, 3*time.Second, 20*time.Millisecond, "node B did not invoke ReloadConfig")

	time.Sleep(200 * time.Millisecond)
	assert.Equal(t, int64(1), hostB.reloadConfigCalls.Load(), "node B must invoke ReloadConfig exactly once")
	assert.Equal(t, int64(0), hostA.reloadConfigCalls.Load(), "node A must not receive a looped cfg reload")
}

func TestLateAndMismatchedRPCReplySafety(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-late-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.late", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.late", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithRPCTimeout(150*time.Millisecond), WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	// 1. Send an inline rpc_res for an unknown ReqID directly to node A's node channel.
	unknownEnv := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRPCResult,
		SourceID: nodeB.GetClusterId(),
		ReqID:    "unknown-req-" + model.NewId(),
		Op:       "web_conn_count_for_user",
		Data:     []byte(`{"count":7}`),
	}
	require.NoError(t, nodeB.sendEnvelope(context.Background(), nodeB.nodeChannel(nodeA.GetClusterId()), unknownEnv, nil))

	// 2. Insert an unrelated clusterevents row and send an overflow rpc_res referencing that
	//    row for an unknown ReqID; A must check pending ownership BEFORE fetching or deleting,
	//    so the unrelated clusterevents row must remain intact.
	unrelatedID := model.NewId()
	_, err := db.Exec(`
		INSERT INTO clusterevents (id, clustername, sourceid, payload, createat)
		VALUES ($1, $2, $3, $4, $5)
	`, unrelatedID, nodeA.currentClusterName(), "other-node", []byte("do-not-delete"), model.GetMillis())
	require.NoError(t, err)

	unknownOverflowRaw := signTestEnvelope(t, nodeA, nodeA.nodeChannel(nodeA.GetClusterId()), &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRPCResult,
		SourceID: nodeB.GetClusterId(),
		ReqID:    "unknown-ovf-req-" + model.NewId(),
		Op:       "query_logs",
		RefID:    unrelatedID,
		Overflow: true,
	})
	_, err = db.Exec("SELECT pg_notify($1, $2)", nodeA.nodeChannel(nodeA.GetClusterId()), string(unknownOverflowRaw))
	require.NoError(t, err)

	// Send an authentic fence broadcast so we know nodeA processed the rpc_res notification.
	fenceCh := make(chan struct{}, 1)
	nodeA.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		if string(msg.Data) == "late-rpc-fence" {
			select {
			case fenceCh <- struct{}{}:
			default:
			}
		}
	})
	nodeB.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             []byte("late-rpc-fence"),
	})
	select {
	case <-fenceCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for fence message on node A")
	}

	assert.Equal(t, 1, countClusterEvents(t, db), "late/unknown overflow rpc_res must NOT delete unrelated clusterevents rows")

	// 3. Trigger a real RPC timeout on A, then let B reply late after A has timed out.
	allowReply := make(chan struct{})
	hostB.webConnCountForUserFn = func(string) int {
		<-allowReply
		return 1
	}
	_, appErr := nodeA.WebConnCountForUser("late-user")
	require.NotNil(t, appErr, "expected timeout AppError before B replied")

	// Unblock B so it sends a late reply for the now-expired ReqID.
	close(allowReply)
	time.Sleep(200 * time.Millisecond)

	nodeA.pendingMu.Lock()
	pendingLen := len(nodeA.pending)
	nodeA.pendingMu.Unlock()
	assert.Equal(t, 0, pendingLen, "pending RPC map must be empty after late/mismatched replies")
}

func TestTruncateWireErrUTF8AndMaxInlineBudget(t *testing.T) {
	require.Equal(t, 1024, maxWireErrBytes)

	// Short strings pass through unchanged.
	short := "short error 世 😀"
	assert.Equal(t, short, truncateWireErr(short))

	// Multi-byte UTF-8 runes straddling the 1024-byte boundary must never be split mid-rune.
	cases := []struct {
		name  string
		input string
	}{
		{"3-byte CJK at 1023", strings.Repeat("a", 1023) + "世" + "tail"},
		{"3-byte CJK at 1022", strings.Repeat("a", 1022) + "世" + "tail"},
		{"3-byte CJK exact end 1024", strings.Repeat("a", 1021) + "世" + "tail"},
		{"4-byte emoji at 1023", strings.Repeat("a", 1023) + "😀" + "tail"},
		{"4-byte emoji at 1022", strings.Repeat("a", 1022) + "😀" + "tail"},
		{"4-byte emoji at 1021", strings.Repeat("a", 1021) + "😀" + "tail"},
		{"4-byte emoji exact end 1024", strings.Repeat("a", 1020) + "😀" + "tail"},
		{"all 3-byte CJK", strings.Repeat("世", 500)},
		{"all 4-byte emoji", strings.Repeat("😀", 400)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := truncateWireErr(tc.input)
			assert.LessOrEqual(t, len(got), maxWireErrBytes)
			assert.True(t, utf8.ValidString(got), "truncated wire error must remain valid UTF-8")
			assert.True(t, strings.HasPrefix(tc.input, got), "truncated string must be a valid prefix of the input")
			// Ensure we kept as many complete runes as fit (within 3 bytes of maxWireErrBytes).
			assert.Greater(t, len(got), maxWireErrBytes-4)
		})
	}

	// Worst-case 6x JSON escaping (<, >, &, NUL/control bytes) must marshal cleanly within maxInlineNotifyBytes.
	worstCases := []string{
		strings.Repeat("<", 2000),
		strings.Repeat(">", 2000),
		strings.Repeat("&", 2000),
		strings.Repeat("\x00\x01\x1f<>&", 500),
	}
	for _, raw := range worstCases {
		truncated := truncateWireErr(raw)
		assert.True(t, utf8.ValidString(truncated))
		assert.LessOrEqual(t, len(truncated), maxWireErrBytes)

		env := &wireEnvelope{
			Version:  wireVersion,
			Kind:     kindRPCResult,
			SourceID: model.NewId(),
			ReqID:    model.NewId(),
			Op:       rpcOpGenerateSupportPacket,
			Err:      truncated,
		}
		macKey := deriveClusterMACKey(defaultTestAuthKey(), "default")
		env.MAC = computeEnvelopeMAC(macKey, "bm_node_0123456789abcdef", "default", env)
		encoded, err := encodeWireEnvelope(env)
		require.NoError(t, err)
		assert.LessOrEqual(t, len(encoded), maxInlineNotifyBytes,
			"worst-case escaped wire error envelope must fit within maxInlineNotifyBytes (%d)", maxInlineNotifyBytes)

		decoded, err := decodeWireEnvelope(string(encoded))
		require.NoError(t, err)
		assert.Equal(t, truncated, decoded.Err)
	}
}

func TestRPCEncryptionHidesPlaintextLogsOnWireAndOverflow(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-enc-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.enc", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.enc", clusterName, dsn)

	const inlineSecret = "TOP_SECRET_INLINE_LOG_TOKEN_84729"
	const overflowSecret = "TOP_SECRET_OVERFLOW_LOG_TOKEN_99182"

	var sendLarge atomic.Bool
	hostB.getLogsSkipSendFn = func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
		if sendLarge.Load() {
			return []string{overflowSecret + "-" + strings.Repeat("X", 12*1024)}, nil
		}
		return []string{inlineSecret}, nil
	}

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	// Snoop nodeA's direct nodeChannel with a raw pq.Listener.
	snooper := pq.NewListener(dsn, 100*time.Millisecond, time.Second, nil)
	t.Cleanup(func() { _ = snooper.Close() })
	require.NoError(t, snooper.Listen(nodeA.nodeChannel(nodeA.GetClusterId())))

	var snoopMu sync.Mutex
	var snoopedRaw []string
	var snoopedData [][]byte
	stopSnoop := make(chan struct{})
	snoopDone := make(chan struct{})
	go func() {
		defer close(snoopDone)
		for {
			select {
			case <-stopSnoop:
				return
			case n, ok := <-snooper.NotificationChannel():
				if !ok {
					return
				}
				if n == nil {
					continue
				}
				snoopMu.Lock()
				snoopedRaw = append(snoopedRaw, n.Extra)
				if env, err := decodeWireEnvelope(n.Extra); err == nil && env.Kind == kindRPCResult {
					snoopedData = append(snoopedData, append([]byte(nil), env.Data...))
				}
				snoopMu.Unlock()
			}
		}
	}()
	t.Cleanup(func() {
		close(stopSnoop)
		<-snoopDone
	})

	rctx := request.EmptyContext(hostA.Log())

	// 1. Inline QueryLogs reply must be encrypted on the wire and decrypted for caller.
	logsMap, appErr := nodeA.QueryLogs(rctx, 0, 10, &model.LogFilter{})
	require.Nil(t, appErr)
	require.Contains(t, logsMap, "host-b.enc")
	assert.Equal(t, []string{inlineSecret}, logsMap["host-b.enc"].Lines)

	require.Eventually(t, func() bool {
		snoopMu.Lock()
		defer snoopMu.Unlock()
		return len(snoopedData) >= 1
	}, 2*time.Second, 15*time.Millisecond, "snooper should observe the inline rpc_res notification")

	snoopMu.Lock()
	for _, raw := range snoopedRaw {
		assert.NotContains(t, raw, inlineSecret, "raw pg_notify payload must not contain plaintext log string")
	}
	for _, d := range snoopedData {
		assert.NotContains(t, string(d), inlineSecret, "decoded envelope Data bytes must be AES-GCM ciphertext, not plaintext")
	}
	snoopMu.Unlock()

	// 2. Overflow QueryLogs reply must ALSO store encrypted bytes in clusterevents.payload.
	deleteGate := make(chan struct{})
	var releaseOnce sync.Once
	releaseDelete := func() { releaseOnce.Do(func() { close(deleteGate) }) }
	t.Cleanup(releaseDelete)
	var observedRefID atomic.Value
	nodeA.overflowDeleteHook = func(ctx context.Context, refID string) {
		observedRefID.Store(refID)
		select {
		case <-deleteGate:
		case <-ctx.Done():
		}
	}

	sendLarge.Store(true)
	ovfLogs, appErr := nodeA.QueryLogs(rctx, 0, 10, &model.LogFilter{})
	require.Nil(t, appErr)
	require.Contains(t, ovfLogs, "host-b.enc")
	require.Len(t, ovfLogs["host-b.enc"].Lines, 1)
	assert.True(t, strings.HasPrefix(ovfLogs["host-b.enc"].Lines[0], overflowSecret))

	require.Eventually(t, func() bool {
		return observedRefID.Load() != nil
	}, 2*time.Second, 10*time.Millisecond)
	refID := observedRefID.Load().(string)

	var storedPayload []byte
	err := db.QueryRow("SELECT payload FROM clusterevents WHERE id = $1", refID).Scan(&storedPayload)
	require.NoError(t, err)
	assert.NotContains(t, string(storedPayload), overflowSecret, "overflow clusterevents payload must be encrypted ciphertext, not plaintext")
	releaseDelete()
}

func TestCollectHealthDiagnosticsPreservesPartialOnSectionError(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-partial-diag-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.diag", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.diag", clusterName, dsn)
	hostC := newRPCTestHost(t, db, "node-c-"+model.NewId(), "host-c.diag", clusterName, dsn)

	// Peer B returns non-nil partial diagnostics alongside a section failure error.
	hostB.getDiagnosticsFn = func(rctx request.CTX) (*model.NodeDiagnostics, error) {
		diag := &model.SupportPacketDiagnostics{Version: model.CurrentSupportPacketVersion}
		diag.Server.OS = "linux"
		diag.Server.Architecture = "amd64"
		diag.Server.CPUCores = 16
		return &model.NodeDiagnostics{
			Diagnostics: diag,
			Errors: model.SectionErrors{
				"server":   nil,
				"database": errors.New("section failed"),
			},
		}, errors.New("section failed")
	}
	// Peer C returns nil diagnostics with a fatal error -> omitted cleanly.
	hostC.getDiagnosticsFn = func(rctx request.CTX) (*model.NodeDiagnostics, error) {
		return nil, errors.New("fatal diagnostics failure")
	}

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeC := NewWithHost(hostC, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	nodeC.StartInterNodeCommunication()
	t.Cleanup(nodeC.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 2)

	res := nodeA.CollectHealthDiagnostics(request.EmptyContext(hostA.Log()))
	require.Contains(t, res, nodeB.GetClusterId(), "partial diagnostics must be preserved when peer returns (nonNilDiag, err)")
	require.NotNil(t, res[nodeB.GetClusterId()].Diagnostics)
	assert.Equal(t, 16, res[nodeB.GetClusterId()].Diagnostics.Server.CPUCores)
	require.Error(t, res[nodeB.GetClusterId()].Errors["database"])
	assert.Equal(t, "section failed", res[nodeB.GetClusterId()].Errors["database"].Error())
	assert.NotContains(t, res, nodeC.GetClusterId(), "nil diagnostics with error should be omitted")
}

func TestOverflowRPCReplyDeliveredBeforeAsyncDelete(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-del-order-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.del", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.del", clusterName, dsn)

	largeLine := "OVF_LINE_" + strings.Repeat("Q", 12*1024)
	hostB.getLogsSkipSendFn = func(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
		return []string{largeLine}, nil
	}

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	var startOnce sync.Once
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseDelete) }) }
	t.Cleanup(release)

	nodeA.overflowDeleteHook = func(ctx context.Context, refID string) {
		startOnce.Do(func() { close(deleteStarted) })
		select {
		case <-releaseDelete:
		case <-ctx.Done():
		}
	}

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	// QueryLogs must return immediately with the decrypted overflow reply BEFORE
	// the blocked async deleteOverflowPayload completes.
	start := time.Now()
	logsMap, appErr := nodeA.QueryLogs(request.EmptyContext(hostA.Log()), 0, 10, &model.LogFilter{})
	elapsed := time.Since(start)

	require.Nil(t, appErr)
	assert.Less(t, elapsed, 1*time.Second, "overflow RPC reply delivery must not wait on async DELETE")
	require.Contains(t, logsMap, "host-b.del")
	assert.Equal(t, []string{largeLine}, logsMap["host-b.del"].Lines)

	// Wait until the async cleanup goroutine is entered; row must still exist while blocked.
	select {
	case <-deleteStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async overflow delete to start after delivery")
	}
	assert.Equal(t, 1, countClusterEvents(t, db), "overflow row should still be present while async delete is gated")

	// Unblock async delete -> row is cleaned up.
	release()
	require.Eventually(t, func() bool {
		return countClusterEvents(t, db) == 0
	}, 2*time.Second, 15*time.Millisecond, "overflow row must be deleted once async cleanup unblocks")
}

func TestWebConnCountForUserDisconnectedReturnsError(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-disc-wc-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.wc", clusterName, dsn)
	nodeA := NewWithHost(hostA)

	// 1. Pre-start (disconnected): must NOT return (0, nil).
	cnt, appErr := nodeA.WebConnCountForUser("user-1")
	assert.Equal(t, 0, cnt)
	require.NotNil(t, appErr, "disconnected node must return conservative AppError from WebConnCountForUser")

	// 2. Healthy connected solo node (0 peers): returns (0, nil) immediately.
	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	require.True(t, nodeA.connected.Load())

	cnt, appErr = nodeA.WebConnCountForUser("user-1")
	assert.Nil(t, appErr, "healthy connected solo node must return (0, nil)")
	assert.Equal(t, 0, cnt)

	// 3. Listener disconnected mid-run with 0 peers: must return conservative AppError.
	nodeA.connected.Store(false)
	cnt, appErr = nodeA.WebConnCountForUser("user-1")
	assert.Equal(t, 0, cnt)
	require.NotNil(t, appErr, "WebConnCountForUser must return conservative AppError when listener is disconnected")

	// Restore connected before stop and verify post-stop also returns error.
	nodeA.connected.Store(true)
	nodeA.StopInterNodeCommunication()
	cnt, appErr = nodeA.WebConnCountForUser("user-1")
	assert.Equal(t, 0, cnt)
	require.NotNil(t, appErr, "stopped node must return conservative AppError from WebConnCountForUser")
}

func TestConfigChangedTransientNotifyFailureReturnsNilAndRetries(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-cfg-retry-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.cfg", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.cfg", clusterName, dsn)

	var reloadsB atomic.Int32
	hostB.reloadConfigFn = func() error {
		reloadsB.Add(1)
		return nil
	}

	nodeA := NewWithHost(hostA, WithInvAllRetryInterval(50*time.Millisecond))
	nodeB := NewWithHost(hostB)

	var failOnce atomic.Bool
	failOnce.Store(true)
	nodeA.outboundSendHook = func(ctx context.Context, ch string, env *wireEnvelope, overflow []byte) error {
		if env.Kind == kindConfig && failOnce.CompareAndSwap(true, false) {
			return errors.New("simulated transient pg_notify error")
		}
		return nodeA.sendEnvelope(ctx, ch, env, overflow)
	}

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	// ConfigChanged must NOT return an error (which would turn a committed SaveConfig into HTTP 500)
	// and must schedule a retry so node B still receives the reload once DB recovers.
	appErr := nodeA.ConfigChanged(nil, nil, true)
	require.Nil(t, appErr, "ConfigChanged must not fail an already-committed SaveConfig on transient notify error")

	require.Eventually(t, func() bool {
		return reloadsB.Load() >= 1
	}, 3*time.Second, 20*time.Millisecond, "node B must receive retried config reload signal")
}

func TestGenerateSupportPacketPreservesEssentialFilesWhenLogExceedsBudget(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-sp-budget-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.sp", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b.sp", clusterName, dsn)

	diagBytes := []byte("version: 12.2.0\nstatus: ok\n")
	hugeLogBytes := bytes.Repeat([]byte("L"), 200*1024) // exceeds 128 KiB test maxPayloadBytes

	hostB.generateSupportPacketFn = func(_ request.CTX, _ *model.SupportPacketOptions) ([]model.FileData, error) {
		return []model.FileData{
			{Filename: "mattermost.log", Body: hugeLogBytes},
			{Filename: "diagnostics.yaml", Body: diagBytes},
			{Filename: "sanitized_config.json", Body: []byte(`{"ok":true}`)},
		}, nil
	}

	// Small maxPayloadBytes (128 KiB) to exercise wire budget without allocating 32 MiB in tests.
	nodeA := NewWithHost(hostA, WithMaxPayloadBytes(128*1024))
	nodeB := NewWithHost(hostB, WithMaxPayloadBytes(128*1024))

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	filesByNode, err := nodeA.GenerateSupportPacket(request.EmptyContext(hostA.Log()), &model.SupportPacketOptions{IncludeLogs: true})
	require.NoError(t, err)
	require.Contains(t, filesByNode, hostB.nodeID)

	byName := make(map[string][]byte)
	for _, f := range filesByNode[hostB.nodeID] {
		byName[f.Filename] = f.Body
	}
	assert.Equal(t, diagBytes, byName[filepath.Join("host-b.sp", "diagnostics.yaml")], "diagnostics must be preserved")
	assert.Equal(t, []byte(`{"ok":true}`), byName[filepath.Join("host-b.sp", "sanitized_config.json")], "config must be preserved")
	assert.NotContains(t, byName, filepath.Join("host-b.sp", "mattermost.log"), "oversized log must be omitted")
	warnBody, hasWarn := byName[filepath.Join("host-b.sp", "cluster_wire_budget_warning.txt")]
	require.True(t, hasWarn, "warning file must explain omitted oversized log")
	assert.Contains(t, string(warnBody), "mattermost.log")
}

func TestQueryLogsDisambiguatesDuplicateHostnames(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-dup-host-" + model.NewId()

	const sharedHost = "shared-override-host"
	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a.uniq", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), sharedHost, clusterName, dsn)
	hostC := newRPCTestHost(t, db, "node-c-"+model.NewId(), sharedHost, clusterName, dsn)

	hostB.getLogsSkipSendFn = func(_ request.CTX, _, _ int, _ *model.LogFilter) ([]string, *model.AppError) {
		return []string{"log-from-b"}, nil
	}
	hostC.getLogsSkipSendFn = func(_ request.CTX, _, _ int, _ *model.LogFilter) ([]string, *model.AppError) {
		return []string{"log-from-c"}, nil
	}

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)
	nodeC := NewWithHost(hostC)

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	nodeC.StartInterNodeCommunication()
	t.Cleanup(nodeC.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 2)

	logsMap, appErr := nodeA.QueryLogs(request.EmptyContext(hostA.Log()), 0, 10, &model.LogFilter{})
	require.Nil(t, appErr)
	require.Len(t, logsMap, 2, "both peers sharing a hostname must keep distinct entries")

	keyB := fmt.Sprintf("%s (%s)", sharedHost, hostB.nodeID)
	keyC := fmt.Sprintf("%s (%s)", sharedHost, hostC.nodeID)
	require.Contains(t, logsMap, keyB)
	require.Contains(t, logsMap, keyC)
	assert.Equal(t, []string{"log-from-b"}, logsMap[keyB].Lines)
	assert.Equal(t, []string{"log-from-c"}, logsMap[keyC].Lines)
}

func TestSendClusterMessageToNodeEncryptsInlineAndOverflowAndDeletesOverflowRow(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-enc-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	deletedRefCh := make(chan string, 4)
	sawEncryptedInDB := make(chan bool, 4)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB.overflowDeleteHook = func(ctx context.Context, refID string) {
		var raw []byte
		if err := db.QueryRowContext(ctx, "SELECT payload FROM clusterevents WHERE id = $1", refID).Scan(&raw); err == nil {
			noPlain := !bytes.Contains(raw, []byte("oauth-callback-secret-overflow")) &&
				!bytes.Contains(raw, []byte("super-secret-prompt-overflow")) &&
				!bytes.Contains(raw, []byte("agent_p2p_secret_event"))
			sawEncryptedInDB <- noPlain
		}
		deletedRefCh <- refID
	}

	const secretEvent = model.ClusterEvent("agent_p2p_secret_event")
	gotB := make(chan *model.ClusterMessage, 8)
	nodeB.RegisterClusterMessageHandler(secretEvent, func(msg *model.ClusterMessage) { gotB <- msg })

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	// Eavesdrop directly on nodeB's NOTIFY channel to verify wire confidentiality.
	spy := pq.NewListener(dsn, 100*time.Millisecond, time.Second, nil)
	t.Cleanup(func() { _ = spy.Close() })
	require.NoError(t, spy.Listen(nodeB.nodeChannel(nodeB.GetClusterId())))

	drainSpy := func() []string {
		var out []string
		deadline := time.After(500 * time.Millisecond)
		for {
			select {
			case n := <-spy.NotificationChannel():
				if n != nil {
					out = append(out, n.Extra)
				}
			case <-deadline:
				return out
			}
		}
	}

	// 1. Inline sensitive P2P message.
	inlineMsg := &model.ClusterMessage{
		Event: secretEvent,
		Props: map[string]string{"callback": "oauth-callback-secret-inline"},
		Data:  []byte("super-secret-prompt-inline"),
	}
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), inlineMsg))

	select {
	case recv := <-gotB:
		assert.Equal(t, inlineMsg.Event, recv.Event)
		assert.Equal(t, inlineMsg.Props, recv.Props)
		assert.Equal(t, inlineMsg.Data, recv.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for encrypted inline P2P message on node B")
	}

	inlineNotifies := drainSpy()
	require.NotEmpty(t, inlineNotifies)
	sawInlineP2P := false
	for _, raw := range inlineNotifies {
		assert.NotContains(t, raw, "oauth-callback-secret-inline")
		assert.NotContains(t, raw, "super-secret-prompt-inline")
		assert.NotContains(t, raw, string(secretEvent))
		env, err := decodeWireEnvelope(raw)
		if err == nil && env.Kind == kindP2P && !env.Overflow {
			sawInlineP2P = true
		}
	}
	assert.True(t, sawInlineP2P, "expected inline kind=p2p encrypted envelope on nodeB channel")

	// 2. Large (>10 KB) overflow sensitive P2P message.
	overflowData := append([]byte("super-secret-prompt-overflow:"), bytes.Repeat([]byte("S"), 12*1024)...)
	overflowMsg := &model.ClusterMessage{
		Event: secretEvent,
		Props: map[string]string{"callback": "oauth-callback-secret-overflow"},
		Data:  overflowData,
	}
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), overflowMsg))

	select {
	case recv := <-gotB:
		assert.Equal(t, overflowMsg.Event, recv.Event)
		assert.Equal(t, overflowMsg.Props, recv.Props)
		assert.Equal(t, overflowMsg.Data, recv.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for encrypted overflow P2P message on node B")
	}

	var deletedRefID string
	select {
	case deletedRefID = <-deletedRefCh:
		require.NotEmpty(t, deletedRefID)
	case <-time.After(3 * time.Second):
		t.Fatal("expected P2P overflow row to be deleted after fetch")
	}

	select {
	case encryptedInDB := <-sawEncryptedInDB:
		assert.True(t, encryptedInDB, "clusterevents.payload must contain ciphertext, never plaintext secrets")
	case <-time.After(time.Second):
		t.Fatal("expected overflow payload inspection before delete")
	}

	require.Eventually(t, func() bool {
		var count int
		err := db.QueryRow("SELECT COUNT(*) FROM clusterevents WHERE id = $1", deletedRefID).Scan(&count)
		return err == nil && count == 0
	}, 3*time.Second, 25*time.Millisecond, "P2P overflow row must be deleted from clusterevents after fetch")

	overflowNotifies := drainSpy()
	sawOverflowP2P := false
	for _, raw := range overflowNotifies {
		assert.NotContains(t, raw, "oauth-callback-secret-overflow")
		assert.NotContains(t, raw, "super-secret-prompt-overflow")
		assert.NotContains(t, raw, string(secretEvent))
		env, err := decodeWireEnvelope(raw)
		if err == nil && env.Kind == kindP2P && env.Overflow && env.RefID == deletedRefID {
			sawOverflowP2P = true
		}
	}
	assert.True(t, sawOverflowP2P, "expected overflow kind=p2p envelope referencing deletedRefID")
}

func TestP2PRejectsBroadcastChannelAndTamperedCiphertext(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-reject-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	const secretEvent = model.ClusterEvent("agent_p2p_reject_event")
	gotB := make(chan *model.ClusterMessage, 4)
	nodeB.RegisterClusterMessageHandler(secretEvent, func(msg *model.ClusterMessage) { gotB <- msg })

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	plain, err := encodeStoredClusterMessage(&storedClusterMessage{
		Event: secretEvent,
		Data:  []byte("should-not-deliver"),
	})
	require.NoError(t, err)

	// 1. Send kindP2P on broadcast channel (must be rejected).
	bcastCh := nodeA.broadcastChannel()
	msgID1 := model.NewId()
	ctBroadcast, err := encryptP2PPayload(nodeA.clusterP2PEncKey(), nodeA.currentFullClusterName(), bcastCh, nodeA.GetClusterId(), msgID1, plain)
	require.NoError(t, err)
	require.NoError(t, nodeA.sendEnvelope(context.Background(), bcastCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindP2P,
		SourceID: nodeA.GetClusterId(),
		ReqID:    msgID1,
		Data:     ctBroadcast,
	}, nil))

	// 2. Send kindP2P on nodeB channel with tampered ciphertext (must fail GCM auth).
	nodeBCh := nodeA.nodeChannel(nodeB.GetClusterId())
	msgID2 := model.NewId()
	ctNodeB, err := encryptP2PPayload(nodeA.clusterP2PEncKey(), nodeA.currentFullClusterName(), nodeBCh, nodeA.GetClusterId(), msgID2, plain)
	require.NoError(t, err)
	ctNodeB[len(ctNodeB)-1] ^= 0xff
	require.NoError(t, nodeA.sendEnvelope(context.Background(), nodeBCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindP2P,
		SourceID: nodeA.GetClusterId(),
		ReqID:    msgID2,
		Data:     ctNodeB,
	}, nil))

	// 3. Send kindP2P on nodeB channel with mismatched ReqID (simulating cross-message overflow ciphertext replay).
	msgID3 := model.NewId()
	ctReplayed, err := encryptP2PPayload(nodeA.clusterP2PEncKey(), nodeA.currentFullClusterName(), nodeBCh, nodeA.GetClusterId(), msgID3, plain)
	require.NoError(t, err)
	require.NoError(t, nodeA.sendEnvelope(context.Background(), nodeBCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindP2P,
		SourceID: nodeA.GetClusterId(),
		ReqID:    model.NewId(), // distinct from msgID3 bound in AAD
		Data:     ctReplayed,
	}, nil))

	select {
	case msg := <-gotB:
		t.Fatalf("unexpectedly dispatched rejected P2P message: %+v", msg)
	case <-time.After(300 * time.Millisecond):
	}
}

func TestSendClusterMessageToNodeRollingUpgradeFallbackAndAgentFailClosed(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-roll-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	// Long heartbeat interval on nodeB so clearing its simulated legacy caps on nodeA stays stable during the test.
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(30*time.Second), WithPeerTTL(60*time.Second))

	pluginCh := make(chan *model.ClusterMessage, 4)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) {
		pluginCh <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)

	// Simulate an older pre-Slice-1B peer by clearing its advertised capabilities on nodeA.
	nodeA.peersMu.Lock()
	entry := nodeA.peers[nodeB.GetClusterId()]
	entry.caps = nil
	nodeA.peers[nodeB.GetClusterId()] = entry
	nodeA.peersMu.Unlock()

	assert.False(t, nodeA.PeerSupportsCapability(nodeB.GetClusterId(), CapP2PEncryption))

	// 1. Targeted plugin events fall back to legacy authenticated kindMessage and still deliver.
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Data:  []byte("rolling-upgrade-plugin-event"),
	}))
	select {
	case recv := <-pluginCh:
		assert.Equal(t, []byte("rolling-upgrade-plugin-event"), recv.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("expected legacy fallback plugin message to reach peer without p2p_enc capability")
	}

	// 2. Sensitive agent runner commands fail closed and never fall back to plaintext.
	err := nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: agentRunnerCmdEvent,
		Data:  []byte("must-not-send-plaintext"),
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "does not support encrypted")
}

func TestP2PEncryptedOverflowPreservesPerSenderFIFOOrderAndHasLivePeer(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-fifo-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	var (
		mu          sync.Mutex
		orderEvents []string
		inHandler   atomic.Int32
		overlap     atomic.Bool
		firstStart  = make(chan struct{})
		releaseOne  = make(chan struct{})
		doneSecond  = make(chan struct{})
	)

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) {
		if inHandler.Add(1) > 1 {
			overlap.Store(true)
		}
		defer inHandler.Add(-1)

		seq := msg.Props["seq"]
		mu.Lock()
		orderEvents = append(orderEvents, "start:"+seq)
		mu.Unlock()

		if seq == "1" {
			close(firstStart)
			<-releaseOne
		}

		mu.Lock()
		orderEvents = append(orderEvents, "end:"+seq)
		mu.Unlock()

		if seq == "2" {
			close(doneSecond)
		}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	var releaseOnce sync.Once
	releaseFirst := func() { releaseOnce.Do(func() { close(releaseOne) }) }
	t.Cleanup(releaseFirst)
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	// Verify in-memory HasLivePeer checks (zero DB queries required).
	assert.True(t, nodeA.HasLivePeer(nodeB.GetClusterId()))
	assert.False(t, nodeA.HasLivePeer(nodeA.GetClusterId()))
	assert.False(t, nodeA.HasLivePeer("non-existent-peer"))

	// Send message 1 (>10 KB encrypted overflow) followed immediately by message 2 (small inline)
	// from the same sender. Message 2 MUST wait for message 1's handler to finish!
	largePayload := bytes.Repeat([]byte("OVERFLOW-FIFO-"), 1024) // >14 KB -> encrypted overflow row
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "1"},
		Data:  largePayload,
	}))
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "2"},
		Data:  []byte("small-inline-second"),
	}))

	select {
	case <-firstStart:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for overflow message 1 handler to start")
	}

	// Hold message 1 open long enough that message 2's inline NOTIFY has already arrived on nodeB.
	time.Sleep(150 * time.Millisecond)
	releaseFirst()

	select {
	case <-doneSecond:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for inline message 2 handler to complete")
	}

	assert.False(t, overlap.Load(), "handlers for messages from the same sender must never overlap concurrently")
	mu.Lock()
	gotOrder := append([]string(nil), orderEvents...)
	mu.Unlock()
	assert.Equal(t, []string{"start:1", "end:1", "start:2", "end:2"}, gotOrder,
		"encrypted overflow message 1 must complete before subsequent inline message 2 from the same sender executes")
}

// Regression test for Finding 6: a stalled overflow plugin callback on a P2P/plugin worker must
// not hang Cluster.Shutdown() beyond the configured bounded shutdown timeout.
func TestP2PStalledPluginHandlerDoesNotHangClusterShutdown(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-stall-stop-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB.listenerCloseWaitTimeout = 250 * time.Millisecond

	entered := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(_ *model.ClusterMessage) {
		select {
		case <-entered:
		default:
			close(entered)
		}
		<-release
	})

	agentDelivered := make(chan struct{}, 1)
	nodeB.RegisterClusterMessageHandler(agentRunnerCmdEvent, func(_ *model.ClusterMessage) {
		select {
		case agentDelivered <- struct{}{}:
		default:
		}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	largePayload := bytes.Repeat([]byte("STALLED-PLUGIN-"), 1024) // >15 KB overflow
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "stalled"},
		Data:  largePayload,
	}))

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stalled plugin handler to start on nodeB")
	}

	// While the plugin callback from nodeA is stalled on p2pQueues, an encrypted agent runner
	// command from the same sender must still be delivered promptly on the independent agent lane.
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: agentRunnerCmdEvent,
		Props: map[string]string{"seq": "agent-1"},
		Data:  []byte(`{"op":"ping"}`),
	}))
	select {
	case <-agentDelivered:
	case <-time.After(2 * time.Second):
		t.Fatal("encrypted agent runner command was blocked behind a stalled plugin callback from the same sender")
	}

	// Shutdown MUST complete cleanly within the bounded shutdown timeout while handler is still blocked.
	start := time.Now()
	shutdownDone := make(chan struct{})
	go func() {
		nodeB.Shutdown()
		close(shutdownDone)
	}()
	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown hung beyond bounded timeout while a plugin handler was stalled")
	}
	elapsed := time.Since(start)
	assert.Less(t, elapsed, 2*time.Second, "Shutdown must stay bounded when a plugin handler is stalled (took %v)", elapsed)
}

// Regression test for Finding 7: targeted overflow plugin events and subsequent inline/overflow
// broadcast plugin events from the same sender must execute in strict per-sender FIFO order,
// while independent cache invalidation / publish traffic continues on the fast lane.
func TestP2PTargetedOverflowAndBroadcastPluginEventsPreservePerSenderFIFO(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-p2p-bcast-fifo-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	var (
		mu         sync.Mutex
		order      []string
		inHandler  atomic.Int32
		overlap    atomic.Bool
		firstStart = make(chan struct{})
		releaseOne = make(chan struct{})
		doneThird  = make(chan struct{})
		cacheHit   = make(chan struct{}, 1)
	)

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) {
		if inHandler.Add(1) > 1 {
			overlap.Store(true)
		}
		defer inHandler.Add(-1)

		seq := msg.Props["seq"]
		mu.Lock()
		order = append(order, "start:"+seq)
		mu.Unlock()

		if seq == "1" {
			close(firstStart)
			<-releaseOne
		}

		mu.Lock()
		order = append(order, "end:"+seq)
		mu.Unlock()

		if seq == "3" {
			close(doneThird)
		}
	})
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(_ *model.ClusterMessage) {
		select {
		case cacheHit <- struct{}{}:
		default:
		}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	var releaseOnce sync.Once
	releaseFirst := func() { releaseOnce.Do(func() { close(releaseOne) }) }
	t.Cleanup(releaseFirst)
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	largePayload := bytes.Repeat([]byte("MIXED-PLUGIN-FIFO-"), 1024) // >18 KB overflow
	// 1. Targeted encrypted overflow plugin event (A -> B).
	require.NoError(t, nodeA.SendClusterMessageToNode(nodeB.GetClusterId(), &model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "1"},
		Data:  largePayload,
	}))
	// 2. Inline broadcast plugin event (A -> all).
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "2"},
		Data:  []byte("inline-broadcast-second"),
	})
	// 3. Overflow broadcast plugin event (A -> all).
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "3"},
		Data:  largePayload,
	})

	select {
	case <-firstStart:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for targeted overflow plugin event 1 to start")
	}

	// Verify fast-lane publish traffic still flows independently while plugin event 1 is blocked.
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event: model.ClusterEventPublish,
		Data:  []byte(`{"event":"fast_lane_ok"}`),
	})
	select {
	case <-cacheHit:
	case <-time.After(2 * time.Second):
		t.Fatal("fast-lane publish message was blocked by stalled plugin worker")
	}

	time.Sleep(150 * time.Millisecond)
	releaseFirst()

	select {
	case <-doneThird:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for broadcast plugin event 3 to complete")
	}

	assert.False(t, overlap.Load(), "targeted and broadcast plugin events from the same sender must never overlap")
	mu.Lock()
	gotOrder := append([]string(nil), order...)
	mu.Unlock()
	assert.Equal(t, []string{"start:1", "end:1", "start:2", "end:2", "start:3", "end:3"}, gotOrder,
		"broadcast plugin events must never overtake an earlier targeted overflow plugin event from the same sender")
}

// Regression test for Finding 6(a): an untagged legacy Slice 1A kindRef overflow payload carrying
// ClusterEventPluginEvent (Event == "" on the outer wireEnvelope) must still execute in strict
// per-sender FIFO order before a subsequent inline ClusterEventPluginEvent from the same sender.
func TestP2PLegacyUntaggedKindRefPluginEventPreservesPerSenderFIFO(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-legacy-ref-fifo-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))

	var (
		mu         sync.Mutex
		order      []string
		inHandler  atomic.Int32
		overlap    atomic.Bool
		firstStart = make(chan struct{})
		releaseOne = make(chan struct{})
		doneSecond = make(chan struct{})
	)

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(msg *model.ClusterMessage) {
		if inHandler.Add(1) > 1 {
			overlap.Store(true)
		}
		defer inHandler.Add(-1)

		seq := msg.Props["seq"]
		mu.Lock()
		order = append(order, "start:"+seq)
		mu.Unlock()

		if seq == "1" {
			close(firstStart)
			<-releaseOne
		}

		mu.Lock()
		order = append(order, "end:"+seq)
		mu.Unlock()

		if seq == "2" {
			close(doneSecond)
		}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	var releaseOnce sync.Once
	releaseFirst := func() { releaseOnce.Do(func() { close(releaseOne) }) }
	t.Cleanup(releaseFirst)
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	// Persist a real overflow row in clusterevents and emit a legacy Slice 1A untagged kindRef
	// (Event == "") signed with the cluster wire key, immediately followed by an inline plugin event.
	refID := model.NewId()
	storedBytes, err := encodeStoredClusterMessage(&storedClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "1"},
		Data:  bytes.Repeat([]byte("LEGACY-REF-"), 1024),
	})
	require.NoError(t, err)
	_, err = db.Exec(
		"INSERT INTO clusterevents (id, clustername, sourceid, payload, createat) VALUES ($1, $2, $3, $4, $5)",
		refID, nodeA.currentClusterName(), nodeA.GetClusterId(), storedBytes, model.GetMillis(),
	)
	require.NoError(t, err)

	legacyRefEnv := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRef,
		SourceID: nodeA.GetClusterId(),
		// Event intentionally empty to simulate a Slice 1A sender!
		RefID: refID,
	}
	broadcastCh := nodeA.activeBroadcastCh
	signedLegacy := signTestEnvelope(t, nodeB, broadcastCh, legacyRefEnv)
	_, err = db.Exec("SELECT pg_notify($1, $2)", broadcastCh, string(signedLegacy))
	require.NoError(t, err)

	// Immediately follow with an inline broadcast plugin event from the same sender.
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "2"},
		Data:  []byte("inline-after-legacy-ref"),
	})

	select {
	case <-firstStart:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for legacy untagged kindRef plugin event 1 to start")
	}

	time.Sleep(150 * time.Millisecond)
	releaseFirst()

	select {
	case <-doneSecond:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for inline plugin event 2 to complete")
	}

	assert.False(t, overlap.Load(), "legacy untagged kindRef and inline plugin event from the same sender must never overlap")
	mu.Lock()
	gotOrder := append([]string(nil), order...)
	mu.Unlock()
	assert.Equal(t, []string{"start:1", "end:1", "start:2", "end:2"}, gotOrder,
		"inline plugin event must not overtake an earlier legacy untagged kindRef plugin event from the same sender")
}

// Regression test for Finding 6(b): Shutdown() must complete within the bounded shutdown timeout
// even when a legacy untagged kindRef plugin callback is permanently blocked.
func TestP2PLegacyUntaggedKindRefStalledPluginDoesNotHangShutdown(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-legacy-ref-stall-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB.listenerCloseWaitTimeout = 250 * time.Millisecond

	entered := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(_ *model.ClusterMessage) {
		select {
		case <-entered:
		default:
			close(entered)
		}
		<-release
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	refID := model.NewId()
	storedBytes, err := encodeStoredClusterMessage(&storedClusterMessage{
		Event: model.ClusterEventPluginEvent,
		Props: map[string]string{"seq": "stalled-legacy"},
		Data:  bytes.Repeat([]byte("STALL-LEGACY-"), 1024),
	})
	require.NoError(t, err)
	_, err = db.Exec(
		"INSERT INTO clusterevents (id, clustername, sourceid, payload, createat) VALUES ($1, $2, $3, $4, $5)",
		refID, nodeA.currentClusterName(), nodeA.GetClusterId(), storedBytes, model.GetMillis(),
	)
	require.NoError(t, err)

	signedLegacy := signTestEnvelope(t, nodeB, nodeA.activeBroadcastCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRef,
		SourceID: nodeA.GetClusterId(),
		RefID:    refID,
	})
	_, err = db.Exec("SELECT pg_notify($1, $2)", nodeA.activeBroadcastCh, string(signedLegacy))
	require.NoError(t, err)

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for legacy untagged kindRef plugin handler to start")
	}

	start := time.Now()
	shutdownDone := make(chan struct{})
	go func() {
		nodeB.Shutdown()
		close(shutdownDone)
	}()
	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown hung beyond bounded timeout while a legacy untagged kindRef plugin callback was stalled")
	}
	assert.Less(t, time.Since(start), 2*time.Second,
		"Shutdown must stay bounded when a legacy untagged kindRef plugin callback is stalled")
}

// Regression test for Finding 7: a blocked plugin callback must NOT stall oversized (overflow)
// WebSocket publishes (or legacy untagged overflow publishes) from the same sender, and tagged
// overflow publishes + inline publishes must execute in strict per-sender FIFO order.
func TestP2PBlockedPluginDoesNotStallOverflowWebSocketPublishAndPreservesFIFO(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	clusterName := "rpc-ovf-publish-fifo-" + model.NewId()

	hostA := newRPCTestHost(t, db, "node-a-"+model.NewId(), "host-a", clusterName, dsn)
	hostB := newRPCTestHost(t, db, "node-b-"+model.NewId(), "host-b", clusterName, dsn)

	nodeA := NewWithHost(hostA, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB := NewWithHost(hostB, WithHeartbeatInterval(100*time.Millisecond), WithPeerTTL(5*time.Second))
	nodeB.listenerCloseWaitTimeout = 250 * time.Millisecond

	pluginEntered := make(chan struct{})
	releasePlugin := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-releasePlugin:
		default:
			close(releasePlugin)
		}
	})

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPluginEvent, func(_ *model.ClusterMessage) {
		select {
		case <-pluginEntered:
		default:
			close(pluginEntered)
		}
		<-releasePlugin
	})

	var (
		pubMu        sync.Mutex
		pubOrder     []string
		pubDone      = make(chan struct{}, 4)
		legacyPubGot = make(chan struct{}, 1)
	)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		seq := msg.Props["seq"]
		if seq == "legacy-ovf" {
			select {
			case legacyPubGot <- struct{}{}:
			default:
			}
			return
		}
		pubMu.Lock()
		pubOrder = append(pubOrder, seq)
		pubMu.Unlock()
		pubDone <- struct{}{}
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	waitForPeerCount(t, nodeA, 1)
	waitForPeerCount(t, nodeB, 1)

	// 1. Stall nodeB's plugin worker for sender nodeA.
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPluginEvent,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            map[string]string{"seq": "stall-plugin"},
		Data:             []byte("stall"),
	})
	select {
	case <-pluginEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for plugin callback to stall on nodeB")
	}

	// 2. While the plugin callback from nodeA is blocked, send an oversized (>15 KB overflow)
	// WebSocket publish followed immediately by an inline WebSocket publish from nodeA.
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            map[string]string{"seq": "overflow-1"},
		Data:             bytes.Repeat([]byte("WS-OVERFLOW-"), 1500),
	})
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            map[string]string{"seq": "inline-2"},
		Data:             []byte(`{"small":true}`),
	})

	for i := range 2 {
		select {
		case <-pubDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for WebSocket publish #%d while plugin callback was stalled", i+1)
		}
	}
	pubMu.Lock()
	gotOrder := append([]string(nil), pubOrder...)
	pubMu.Unlock()
	assert.Equal(t, []string{"overflow-1", "inline-2"}, gotOrder,
		"overflow WebSocket publish must execute immediately and strictly before subsequent inline publish")

	// 3. Finding 8: verify a legacy untagged Slice 1A kindRef carrying ClusterEventPublish is NOT
	// blocked behind the stalled plugin callback AND a subsequent inline ClusterEventPublish from
	// the same sender NEVER overtakes it even while PostgreSQL holds the legacy overflow fetch!
	refID := model.NewId()
	storedBytes, err := encodeStoredClusterMessage(&storedClusterMessage{
		Event: model.ClusterEventPublish,
		Props: map[string]string{"seq": "legacy-ovf-1"},
		Data:  bytes.Repeat([]byte("LEGACY-WS-"), 1500),
	})
	require.NoError(t, err)
	_, err = db.Exec(
		"INSERT INTO clusterevents (id, clustername, sourceid, payload, createat) VALUES ($1, $2, $3, $4, $5)",
		refID, nodeA.currentClusterName(), nodeA.GetClusterId(), storedBytes, model.GetMillis(),
	)
	require.NoError(t, err)

	legacyFetchEntered := make(chan struct{})
	releaseLegacyFetch := make(chan struct{})
	var fetchOnce sync.Once
	nodeB.overflowFetchHook = func(_ context.Context, id string) {
		if id == refID {
			fetchOnce.Do(func() { close(legacyFetchEntered) })
			<-releaseLegacyFetch
		}
	}
	t.Cleanup(func() {
		select {
		case <-releaseLegacyFetch:
		default:
			close(releaseLegacyFetch)
		}
	})

	pubMu.Lock()
	pubOrder = nil
	pubMu.Unlock()

	signedLegacy := signTestEnvelope(t, nodeB, nodeA.activeBroadcastCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRef,
		SourceID: nodeA.GetClusterId(),
		RefID:    refID,
	})
	_, err = db.Exec("SELECT pg_notify($1, $2)", nodeA.activeBroadcastCh, string(signedLegacy))
	require.NoError(t, err)

	select {
	case <-legacyFetchEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("legacy untagged kindRef carrying ClusterEventPublish was blocked behind stalled plugin callback")
	}

	// Emit a subsequent inline ClusterEventPublish while the legacy untagged overflow fetch is held!
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            map[string]string{"seq": "inline-after-legacy"},
		Data:             []byte(`{"after_legacy":true}`),
	})
	// Give the inline NOTIFY time to arrive at nodeB while legacy fetch is still held.
	time.Sleep(150 * time.Millisecond)
	pubMu.Lock()
	premature := append([]string(nil), pubOrder...)
	pubMu.Unlock()
	assert.Empty(t, premature, "inline publish must NOT overtake an earlier legacy untagged overflow publish from the same sender")

	close(releaseLegacyFetch)
	for i := range 2 {
		select {
		case <-pubDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for legacy+inline publish #%d", i+1)
		}
	}
	pubMu.Lock()
	gotLegacyOrder := append([]string(nil), pubOrder...)
	pubMu.Unlock()
	assert.Equal(t, []string{"legacy-ovf-1", "inline-after-legacy"}, gotLegacyOrder,
		"legacy untagged overflow publish must execute strictly before subsequent inline publish while plugin callback stays stalled")

	_ = legacyPubGot
	close(releasePlugin)
}
