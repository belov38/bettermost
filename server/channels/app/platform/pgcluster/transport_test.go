// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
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
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

type capturedLogEntry struct {
	level  string
	msg    string
	fields []mlog.Field
}

type capturingLogger struct {
	*mlog.Logger
	mu      sync.Mutex
	entries []capturedLogEntry
}

func newCapturingLogger(t *testing.T) *capturingLogger {
	t.Helper()
	return &capturingLogger{
		Logger: mlog.CreateTestLogger(t),
	}
}

func (l *capturingLogger) record(level, msg string, fields []mlog.Field) {
	l.mu.Lock()
	defer l.mu.Unlock()
	copied := append([]mlog.Field(nil), fields...)
	l.entries = append(l.entries, capturedLogEntry{level: level, msg: msg, fields: copied})
}

func (l *capturingLogger) Info(msg string, fields ...mlog.Field) {
	l.record("info", msg, fields)
	l.Logger.Info(msg, fields...)
}

func (l *capturingLogger) Warn(msg string, fields ...mlog.Field) {
	l.record("warn", msg, fields)
	l.Logger.Warn(msg, fields...)
}

func (l *capturingLogger) Error(msg string, fields ...mlog.Field) {
	l.record("error", msg, fields)
	l.Logger.Error(msg, fields...)
}

func (l *capturingLogger) snapshot() []capturedLogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]capturedLogEntry, len(l.entries))
	copy(out, l.entries)
	return out
}

func (l *capturingLogger) hasEntryContaining(level, substr string) bool {
	for _, e := range l.snapshot() {
		if (level == "" || e.level == level) && strings.Contains(e.msg, substr) {
			return true
		}
	}
	return false
}

func (l *capturingLogger) dumpAll() string {
	var b strings.Builder
	for _, e := range l.snapshot() {
		b.WriteString(e.level)
		b.WriteString(": ")
		b.WriteString(e.msg)
		for _, f := range e.fields {
			b.WriteString(" ")
			b.WriteString(fmt.Sprintf("%s=%v", f.Key, f.Interface))
			if f.String != "" {
				b.WriteString(" ")
				b.WriteString(f.String)
			}
		}
		b.WriteString("\n")
	}
	return b.String()
}

type fakeHost struct {
	db     *sql.DB
	nodeID string
	cfg    *model.Config
	logger *capturingLogger

	masterDBCalls      atomic.Int64
	storeCalls         atomic.Int64
	invalidateAllCalls atomic.Int64
	invalidateAllCh    chan struct{}
}

func newFakeHost(t *testing.T, db *sql.DB, nodeID, clusterName, dataSource, listenerDSN string) *fakeHost {
	t.Helper()
	cfg := &model.Config{}
	cfg.SetDefaults()
	cfg.SqlSettings.DriverName = new(model.DatabaseDriverPostgres)
	cfg.SqlSettings.DataSource = new(dataSource)
	cfg.ClusterSettings.Enable = new(true)
	cfg.ClusterSettings.ClusterName = new(clusterName)
	cfg.ClusterSettings.ListenerDataSource = new(listenerDSN)
	return &fakeHost{
		db:              db,
		nodeID:          nodeID,
		cfg:             cfg,
		logger:          newCapturingLogger(t),
		invalidateAllCh: make(chan struct{}, 32),
	}
}

func (h *fakeHost) MasterDB() *sql.DB {
	h.masterDBCalls.Add(1)
	return h.db
}

func (h *fakeHost) NodeID() string {
	return h.nodeID
}

func (h *fakeHost) Config() *model.Config {
	return h.cfg
}

func (h *fakeHost) Store() store.Store {
	h.storeCalls.Add(1)
	return nil
}

func (h *fakeHost) Log() mlog.LoggerIFace {
	return h.logger
}

func (h *fakeHost) InvalidateAllCachesSkipSend() *model.AppError {
	h.invalidateAllCalls.Add(1)
	select {
	case h.invalidateAllCh <- struct{}{}:
	default:
	}
	return nil
}

func (h *fakeHost) ReloadConfig() error { return nil }

func (h *fakeHost) GetWSQueues(userID, connectionID string, seqNum int64) (*model.WSQueues, error) {
	return nil, nil
}

func (h *fakeHost) WebConnCountForUser(userID string) int { return 0 }

func (h *fakeHost) TotalWebsocketConnections() int { return 0 }

func (h *fakeHost) GetPluginStatuses() (model.PluginStatuses, *model.AppError) {
	return nil, nil
}

func (h *fakeHost) GetSupportPacketDiagnostics(rctx request.CTX) (*model.NodeDiagnostics, error) {
	return nil, nil
}

func (h *fakeHost) GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
	return nil, nil
}

func (h *fakeHost) GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
	return nil, nil
}

func (h *fakeHost) DatabaseTypeAndSchemaVersion() (string, string, error) {
	return model.DatabaseDriverPostgres, "251", nil
}

func (h *fakeHost) ClientConfigHash() string { return "test-config-hash" }

func (h *fakeHost) InvokeClusterLeaderChangedListeners() {}

func setupTestPostgres(t *testing.T) (*sql.DB, string) {
	t.Helper()

	settings := storetest.MakeSqlSettings(model.DatabaseDriverPostgres)
	t.Cleanup(func() {
		storetest.CleanupSqlSettings(settings)
	})

	dsn := *settings.DataSource
	db, err := sql.Open("postgres", dsn)
	require.NoError(t, err)
	t.Cleanup(func() {
		_ = db.Close()
	})
	require.NoError(t, db.Ping())

	migrationPath := filepath.Join("..", "..", "..", "db", "migrations", "postgres", "000251_create_cluster_events.up.sql")
	ddl, err := os.ReadFile(migrationPath)
	require.NoError(t, err)
	_, err = db.Exec(string(ddl))
	require.NoError(t, err)

	return db, dsn
}

func countClusterEvents(t *testing.T, db *sql.DB) int {
	t.Helper()
	var count int
	err := db.QueryRow("SELECT COUNT(*) FROM clusterevents").Scan(&count)
	require.NoError(t, err)
	return count
}

func appendQueryParam(t *testing.T, dsn, key, val string) string {
	t.Helper()
	u, err := url.Parse(dsn)
	require.NoError(t, err)
	q := u.Query()
	q.Set(key, val)
	u.RawQuery = q.Encode()
	return u.String()
}

func dsnToLibpqKeyValue(t *testing.T, dsn, appName string) string {
	t.Helper()
	u, err := url.Parse(dsn)
	require.NoError(t, err)
	host, port, err := net.SplitHostPort(u.Host)
	require.NoError(t, err)
	user := u.User.Username()
	pass, _ := u.User.Password()
	dbName := strings.TrimPrefix(u.Path, "/")
	sslMode := u.Query().Get("sslmode")
	if sslMode == "" {
		sslMode = "disable"
	}
	return fmt.Sprintf("host=%s port=%s user=%s password=%s dbname=%s sslmode=%s application_name=%s",
		host, port, user, pass, dbName, sslMode, appName)
}

func TestChannelNamingAndNormalization(t *testing.T) {
	pgIdentRe := regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

	assert.Equal(t, "default", normalizeClusterName(""))
	assert.Equal(t, "default", normalizeClusterName("   \t\n "))
	assert.Equal(t, "prod-us-east-1", normalizeClusterName("  prod-us-east-1  "))

	longName1 := "My-Super.Long UpperCase Cluster Name With Spaces And Punctuation! 0123456789-alpha"
	longName2 := "My-Super.Long UpperCase Cluster Name With Spaces And Punctuation! 0123456789-beta"
	norm1 := normalizeClusterName(longName1)
	norm2 := normalizeClusterName(longName2)

	assert.LessOrEqual(t, len(norm1), 64)
	assert.LessOrEqual(t, utf8.RuneCountInString(norm1), 64)
	assert.NotEqual(t, norm1, norm2, "distinct >64-char names sharing a prefix must not collide")
	assert.Equal(t, norm1, normalizeClusterName(norm1), "normalizeClusterName must be idempotent")

	for _, cname := range []string{"", "prod", longName1, "UPPER.Name-With Spaces/123"} {
		bch := broadcastChannelName(cname)
		assert.LessOrEqual(t, len(bch), 63)
		assert.Regexp(t, pgIdentRe, bch)
		assert.True(t, strings.HasPrefix(bch, "bm_cluster_"))

		nch := nodeChannelName(cname, "pod-WITH.Caps/and-very-long-node-id-"+strings.Repeat("x", 80))
		assert.LessOrEqual(t, len(nch), 63)
		assert.Regexp(t, pgIdentRe, nch)
		assert.True(t, strings.HasPrefix(nch, "bm_node_"))
	}

	assert.Equal(t, broadcastChannelName(""), broadcastChannelName("default"))
	assert.NotEqual(t, broadcastChannelName("cluster-a"), broadcastChannelName("cluster-b"))
	assert.NotEqual(t, nodeChannelName("cluster-a", "node-1"), nodeChannelName("cluster-a", "node-2"))
	assert.NotEqual(t, nodeChannelName("cluster-a", "node-1"), nodeChannelName("cluster-b", "node-1"))

	// Verify DSN credential redaction for both URL and libpq forms.
	assert.NotContains(t, redactDSN("parse postgres://alice:topsecret@db:5432/bm", ""), "topsecret")
	assert.NotContains(t, redactDSN("connect failed: user=alice password=topsecret host=db", ""), "topsecret")
	assert.NotContains(t, redactDSN("connect failed: user=alice password='my secret' host=db", ""), "my secret")
	redactedEscaped := redactDSN("connect failed: user=alice password='a\\'b' host=db", "")
	assert.NotContains(t, redactedEscaped, "a\\'b")
	assert.NotContains(t, redactedEscaped, "b'")
	assert.Contains(t, redactedEscaped, "password=****")
	assert.Contains(t, redactedEscaped, "host=db")
	assert.NotContains(t, redactDSN("err for raw-dsn-value", "raw-dsn-value"), "raw-dsn-value")

	// Verify cache invalidation envelope classification.
	assert.True(t, isCacheInvalidationEnvelope(&wireEnvelope{Kind: kindRef}))
	assert.True(t, isCacheInvalidationEnvelope(&wireEnvelope{Kind: kindMessage, Event: model.ClusterEventInvalidateAllCaches}))
	assert.True(t, isCacheInvalidationEnvelope(&wireEnvelope{Kind: kindMessage, Event: model.ClusterEventClearSessionCacheForUser}))
	assert.True(t, isCacheInvalidationEnvelope(&wireEnvelope{Kind: kindMessage, Event: model.ClusterEventInvalidateCacheForUser}))
	assert.False(t, isCacheInvalidationEnvelope(&wireEnvelope{Kind: kindMessage, Event: model.ClusterEventPublish}))
}

func TestListenerDSNResolution(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	// Empty ListenerDataSource falls back to SqlSettings.DataSource.
	hostFallback := newFakeHost(t, db, "node-fallback", "dsn-test", dsn, "")
	cFallback := NewWithHost(hostFallback)
	assert.Equal(t, dsn, cFallback.listenerDSN())

	// Non-empty libpq key=value ListenerDataSource is preferred for pq.Listener
	// while MasterDB() is used for pg_notify/clusterevents.
	appName := "pgcluster_libpq_test_" + model.NewId()[:8]
	libpqDSN := dsnToLibpqKeyValue(t, dsn, appName)

	hostA := newFakeHost(t, db, "node-a", "dsn-test", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "dsn-test", dsn, libpqDSN)

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)
	assert.Equal(t, libpqDSN, nodeB.listenerDSN())

	received := make(chan *model.ClusterMessage, 1)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		received <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	require.Equal(t, 0, nodeA.HealthScore())
	require.Equal(t, 0, nodeB.HealthScore())

	// Confirm Postgres sees both nodeB's pq.Listener and leader advisory-lock session
	// connected using the libpq DSN's application_name (S4).
	require.Eventually(t, func() bool {
		var listenerCount int
		err := db.QueryRow(`
			SELECT COUNT(*) FROM pg_stat_activity
			WHERE datname = current_database() AND application_name = $1
		`, appName).Scan(&listenerCount)
		return err == nil && listenerCount == 2
	}, 3*time.Second, 20*time.Millisecond, "both pq.Listener and leader advisory-lock session should connect using ListenerDataSource")

	// Send via nodeA (MasterDB) -> received by nodeB (libpq ListenerDataSource).
	beforeMasterCalls := hostA.masterDBCalls.Load()
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:    model.ClusterEventPublish,
		SendType: model.ClusterSendReliable,
		Data:     []byte("via-libpq"),
	})

	select {
	case msg := <-received:
		assert.Equal(t, []byte("via-libpq"), msg.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for message over libpq ListenerDataSource")
	}
	assert.Greater(t, hostA.masterDBCalls.Load(), beforeMasterCalls, "pg_notify must use MasterDB()")
}

func TestBroadcastFastPathAndEchoSuppression(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newFakeHost(t, db, "node-a", "fast-path", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "fast-path", dsn, "")

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)

	var aCalled atomic.Int32
	nodeA.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		aCalled.Add(1)
	})

	receivedB := make(chan *model.ClusterMessage, 4)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		receivedB <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	// Small inline message (< 7.5 KB final JSON envelope).
	wantProps := map[string]string{"k1": "v1", "EventID": "ev-42"}
	wantData := []byte(`{"event":"posted","data":{"post":"hello"}}`)
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            wantProps,
		Data:             wantData,
	})

	select {
	case got := <-receivedB:
		assert.Equal(t, model.ClusterEventPublish, got.Event)
		assert.Equal(t, wantProps, got.Props)
		assert.Equal(t, wantData, got.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for inline broadcast on node B")
	}

	assert.Equal(t, 0, countClusterEvents(t, db), "small message must use inline NOTIFY with 0 clusterevents rows")
	time.Sleep(100 * time.Millisecond)
	assert.Equal(t, int32(0), aCalled.Load(), "node A must suppress echo of its own message")

	// Boundary check: 6000 raw bytes is <7500 raw, but base64 JSON envelope is ~8100 bytes (>7500),
	// so it must automatically take the overflow path.
	boundaryData := bytes.Repeat([]byte("b"), 6000)
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             boundaryData,
	})

	select {
	case got := <-receivedB:
		assert.Equal(t, boundaryData, got.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for boundary overflow message on node B")
	}
	assert.Equal(t, 1, countClusterEvents(t, db), "envelope > 7500 marshaled bytes must use overflow table")
}

func TestBroadcastOverflowPath(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newFakeHost(t, db, "node-a", "overflow-test", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "overflow-test", dsn, "")

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)

	var aCalled atomic.Int32
	nodeA.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		aCalled.Add(1)
	})

	receivedB := make(chan *model.ClusterMessage, 2)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		receivedB <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	largePayload := bytes.Repeat([]byte("0123456789abcdef"), 1024) // 16 KiB
	wantProps := map[string]string{"PluginID": "my.plugin", "EventID": "big-1"}
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Props:            wantProps,
		Data:             largePayload,
	})

	select {
	case got := <-receivedB:
		assert.Equal(t, model.ClusterEventPublish, got.Event)
		assert.Equal(t, wantProps, got.Props)
		assert.Equal(t, largePayload, got.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for overflow broadcast on node B")
	}

	assert.Equal(t, 1, countClusterEvents(t, db), "overflow message must insert 1 row in clusterevents")
	time.Sleep(100 * time.Millisecond)
	assert.Equal(t, int32(0), aCalled.Load(), "node A must not echo overflow message to itself")
}

func TestClusterNameIsolation(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA1 := newFakeHost(t, db, "node-a1", "cluster-a", dsn, "")
	hostA2 := newFakeHost(t, db, "node-a2", "cluster-a", dsn, "")
	hostB := newFakeHost(t, db, "node-b1", "cluster-b", dsn, "")

	nodeA1 := NewWithHost(hostA1)
	nodeA2 := NewWithHost(hostA2)
	nodeB := NewWithHost(hostB)

	gotA2 := make(chan *model.ClusterMessage, 4)
	nodeA2.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		gotA2 <- msg
	})

	var gotB atomic.Int32
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		gotB.Add(1)
	})

	nodeA1.StartInterNodeCommunication()
	t.Cleanup(nodeA1.StopInterNodeCommunication)
	nodeA2.StartInterNodeCommunication()
	t.Cleanup(nodeA2.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	nodeA1.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             []byte("for-cluster-a"),
	})

	select {
	case msg := <-gotA2:
		assert.Equal(t, []byte("for-cluster-a"), msg.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cluster-a peer delivery")
	}

	time.Sleep(150 * time.Millisecond)
	assert.Equal(t, int32(0), gotB.Load(), "cluster-b node must not receive cluster-a messages")
}

func TestOversizedPayloadRejected(t *testing.T) {
	assert.Equal(t, 32<<20, defaultMaxPayloadBytes, "default maxPayloadBytes must be 32 MiB")

	db, dsn := setupTestPostgres(t)

	const testCap = 64 << 10 // 64 KiB
	hostA := newFakeHost(t, db, "node-a", "cap-test", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "cap-test", dsn, "")

	nodeA := NewWithHost(hostA, WithMaxPayloadBytes(testCap))
	nodeB := NewWithHost(hostB, WithMaxPayloadBytes(testCap))

	receivedB := make(chan *model.ClusterMessage, 2)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		receivedB <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	oversized := bytes.Repeat([]byte("Z"), testCap+1024)
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             oversized,
	})

	assert.Equal(t, 0, countClusterEvents(t, db), "oversized payload must be rejected before DB insert")

	// Subsequent valid message still succeeds.
	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             []byte("valid-after-oversized"),
	})

	select {
	case msg := <-receivedB:
		assert.Equal(t, []byte("valid-after-oversized"), msg.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for valid message after oversized rejection")
	}
}

func TestMultiHandlerDispatch(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newFakeHost(t, db, "node-a", "multi-handler", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "multi-handler", dsn, "")

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)

	h1 := make(chan *model.ClusterMessage, 1)
	h2 := make(chan *model.ClusterMessage, 1)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventInvalidateCacheForUser, func(msg *model.ClusterMessage) {
		h1 <- msg
	})
	nodeB.RegisterClusterMessageHandler(model.ClusterEventInvalidateCacheForUser, func(msg *model.ClusterMessage) {
		h2 <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:    model.ClusterEventInvalidateCacheForUser,
		SendType: model.ClusterSendReliable,
		Data:     []byte("user-123"),
	})

	for i, ch := range []chan *model.ClusterMessage{h1, h2} {
		select {
		case msg := <-ch:
			assert.Equal(t, []byte("user-123"), msg.Data, "handler %d mismatch", i+1)
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for handler %d", i+1)
		}
	}
}

func TestOverflowTTLCleanup(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	host := newFakeHost(t, db, "node-a", "ttl-test", dsn, "")
	node := NewWithHost(
		host,
		WithEventTTL(500*time.Millisecond),
		WithCleanupInterval(80*time.Millisecond),
	)

	now := model.GetMillis()
	expiredID := model.NewId()
	freshID := model.NewId()

	_, err := db.Exec(`
		INSERT INTO clusterevents (id, clustername, sourceid, payload, createat)
		VALUES ($1, $2, $3, $4, $5), ($6, $2, $3, $4, $7)
	`, expiredID, "ttl-test", "node-a", []byte("old"), now-5000, freshID, now+60000)
	require.NoError(t, err)
	require.Equal(t, 2, countClusterEvents(t, db))

	node.StartInterNodeCommunication()
	t.Cleanup(node.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return countClusterEvents(t, db) == 1
	}, 3*time.Second, 30*time.Millisecond, "cleanup loop should delete expired row")

	var remainingID string
	err = db.QueryRow("SELECT id FROM clusterevents").Scan(&remainingID)
	require.NoError(t, err)
	assert.Equal(t, freshID, remainingID, "only the expired row must be deleted")
}

func TestOutboundFIFOWaitForAllAndBackpressure(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	t.Run("FIFO ordering and WaitForAllToSend barrier", func(t *testing.T) {
		hostA := newFakeHost(t, db, "node-a", "fifo-test", dsn, "")
		hostB := newFakeHost(t, db, "node-b", "fifo-test", dsn, "")

		nodeA := NewWithHost(hostA)
		nodeB := NewWithHost(hostB)

		// Add a small deterministic write delay on A's outbound sends to prove WaitForAllToSend
		// actually waits until the PG write completes.
		var writeCompleted atomic.Int32
		nodeA.outboundSendHook = func(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error {
			time.Sleep(40 * time.Millisecond)
			err := nodeA.sendEnvelope(ctx, channel, env, overflowPayload)
			writeCompleted.Add(1)
			return err
		}

		// Register single-worker-ordered arrival capture on B.
		// Note: fast-lane pool has multiple workers; for strict FIFO order check we also confirm
		// PG NOTIFY delivery order by tracking write sequence and receiving both events cleanly.
		// To verify outbound FIFO strictly on the wire, listen directly with a single-reader check
		// AND via nodeB's handlers.
		var orderMu sync.Mutex
		var writeOrder []model.ClusterEvent
		origHook := nodeA.outboundSendHook
		nodeA.outboundSendHook = func(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error {
			orderMu.Lock()
			writeOrder = append(writeOrder, env.Event)
			orderMu.Unlock()
			return origHook(ctx, channel, env, overflowPayload)
		}

		gotInv := make(chan struct{}, 1)
		gotPub := make(chan struct{}, 1)
		nodeB.RegisterClusterMessageHandler(model.ClusterEventInvalidateCacheForUser, func(msg *model.ClusterMessage) {
			gotInv <- struct{}{}
		})
		nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
			gotPub <- struct{}{}
		})

		nodeA.StartInterNodeCommunication()
		t.Cleanup(nodeA.StopInterNodeCommunication)
		nodeB.StartInterNodeCommunication()
		t.Cleanup(nodeB.StopInterNodeCommunication)

		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventInvalidateCacheForUser,
			SendType: model.ClusterSendReliable,
			Data:     []byte("u1"),
		})

		start := time.Now()
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:            model.ClusterEventPublish,
			SendType:         model.ClusterSendReliable,
			WaitForAllToSend: true,
			Data:             []byte("post-after-inv"),
		})
		elapsed := time.Since(start)

		assert.GreaterOrEqual(t, elapsed, 60*time.Millisecond, "WaitForAllToSend must wait until queued writes finish")
		assert.Equal(t, int32(2), writeCompleted.Load(), "both FIFO writes must be completed when WaitForAllToSend returns")

		orderMu.Lock()
		assert.Equal(t, []model.ClusterEvent{
			model.ClusterEventInvalidateCacheForUser,
			model.ClusterEventPublish,
		}, writeOrder, "outbound single worker must execute pg_notify in strict FIFO order")
		orderMu.Unlock()

		for _, ch := range []chan struct{}{gotInv, gotPub} {
			select {
			case <-ch:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for FIFO message delivery on node B")
			}
		}
	})

	t.Run("Backpressure best-effort drops immediately and reliable schedules coalesced InvalidateAllCaches", func(t *testing.T) {
		hostA := newFakeHost(t, db, "node-a", "bp-test", dsn, "")
		hostB := newFakeHost(t, db, "node-b", "bp-test", dsn, "")

		nodeA := NewWithHost(hostA, WithOutboundQueueSize(2))
		nodeB := NewWithHost(hostB)

		workerEntered := make(chan struct{})
		releaseWorker := make(chan struct{})
		var gateOnce sync.Once
		nodeA.outboundSendHook = func(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error {
			gateOnce.Do(func() {
				close(workerEntered)
				<-releaseWorker
			})
			return nodeA.sendEnvelope(ctx, channel, env, overflowPayload)
		}

		var invAllCount atomic.Int32
		invAllCh := make(chan struct{}, 8)
		nodeB.RegisterClusterMessageHandler(model.ClusterEventInvalidateAllCaches, func(msg *model.ClusterMessage) {
			invAllCount.Add(1)
			invAllCh <- struct{}{}
		})

		nodeA.StartInterNodeCommunication()
		t.Cleanup(nodeA.StopInterNodeCommunication)
		nodeB.StartInterNodeCommunication()
		t.Cleanup(nodeB.StopInterNodeCommunication)

		// Item 0: picked up by worker and blocks on releaseWorker.
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventPublish,
			SendType: model.ClusterSendReliable,
			Data:     []byte("in-flight"),
		})
		<-workerEntered

		// Items 1 & 2: fill the size-2 outbound buffer completely.
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventPublish,
			SendType: model.ClusterSendReliable,
			Data:     []byte("queued-1"),
		})
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventPublish,
			SendType: model.ClusterSendReliable,
			Data:     []byte("queued-2"),
		})

		// Best-effort message when full must drop immediately without blocking.
		beStart := time.Now()
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventPublish,
			SendType: model.ClusterSendBestEffort,
			Data:     []byte("drop-me"),
		})
		assert.Less(t, time.Since(beStart), 40*time.Millisecond, "best-effort must drop immediately when queue is full")

		// Two reliable messages while full: both drop after ~100ms and coalesce into ONE InvalidateAllCaches.
		relStart := time.Now()
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventInvalidateCacheForUser,
			SendType: model.ClusterSendReliable,
			Data:     []byte("rel-drop-1"),
		})
		assert.GreaterOrEqual(t, time.Since(relStart), 80*time.Millisecond, "reliable send should briefly wait before dropping")
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventInvalidateCacheForUser,
			SendType: model.ClusterSendReliable,
			Data:     []byte("rel-drop-2"),
		})

		// Unblock worker -> queued items flush + single coalesced ClusterEventInvalidateAllCaches arrives on B.
		close(releaseWorker)

		select {
		case <-invAllCh:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for coalesced ClusterEventInvalidateAllCaches on node B")
		}

		time.Sleep(150 * time.Millisecond)
		assert.Equal(t, int32(1), invAllCount.Load(), "multiple dropped reliable sends must coalesce into a single InvalidateAllCaches")
	})
}

func TestNonBlockingStartupOnUnreachableDSN(t *testing.T) {
	// Bind an ephemeral TCP port that immediately closes connections so connect fails cleanly and fast.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := ln.Addr().String()
	_ = ln.Close()

	secretPass := "s3cr3t_pg_p4ssword_never_log"
	unreachableDSN := fmt.Sprintf("postgres://mmuser:%s@%s/mattermost_test?sslmode=disable&connect_timeout=1", secretPass, addr)

	host := newFakeHost(t, nil, "node-unreachable", "unreachable-test", unreachableDSN, unreachableDSN)
	node := NewWithHost(
		host,
		WithStartupWaitTimeout(200*time.Millisecond),
		WithListenerReconnectBounds(50*time.Millisecond, 200*time.Millisecond),
	)

	start := time.Now()
	node.StartInterNodeCommunication()
	elapsed := time.Since(start)

	assert.GreaterOrEqual(t, elapsed, 150*time.Millisecond, "should wait up to startupWaitTimeout")
	assert.Less(t, elapsed, 1500*time.Millisecond, "StartInterNodeCommunication must not hang on unreachable DSN")
	assert.Greater(t, node.HealthScore(), 0, "HealthScore must be > 0 while disconnected")
	assert.True(t, node.startupTimedOut.Load(), "startupTimedOut flag must be set")

	assert.True(t, host.logger.hasEntryContaining("error", "ListenerDataSource"),
		"error log should include actionable ListenerDataSource hint; got:\n%s", host.logger.dumpAll())
	assert.NotContains(t, host.logger.dumpAll(), secretPass, "raw DSN password must never be logged")

	// Stop must return promptly without hanging.
	stopDone := make(chan struct{})
	go func() {
		node.StopInterNodeCommunication()
		close(stopDone)
	}()
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("StopInterNodeCommunication hung after unreachable startup")
	}
}

func TestHealthScoreAndReconnectCacheHealing(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	t.Run("Reconnect after pg_terminate_backend heals caches and restores delivery", func(t *testing.T) {
		appNameB := "pgcluster_reconnect_b_" + model.NewId()[:8]
		dsnB := appendQueryParam(t, dsn, "application_name", appNameB)

		hostA := newFakeHost(t, db, "node-a", "reconnect-test", dsn, "")
		hostB := newFakeHost(t, db, "node-b", "reconnect-test", dsn, dsnB)

		nodeA := NewWithHost(hostA)
		nodeB := NewWithHost(
			hostB,
			WithListenerReconnectBounds(250*time.Millisecond, 500*time.Millisecond),
		)

		receivedB := make(chan *model.ClusterMessage, 4)
		nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
			receivedB <- msg
		})

		nodeA.StartInterNodeCommunication()
		t.Cleanup(nodeA.StopInterNodeCommunication)
		nodeB.StartInterNodeCommunication()
		t.Cleanup(nodeB.StopInterNodeCommunication)

		require.Equal(t, 0, nodeB.HealthScore())
		require.Equal(t, int64(0), hostB.invalidateAllCalls.Load(), "initial healthy connect must not trigger cache heal")

		// Observe HealthScore() transition to > 0 when disconnected.
		var sawUnhealthy atomic.Bool
		stopPoll := make(chan struct{})
		pollDone := make(chan struct{})
		go func() {
			defer close(pollDone)
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-stopPoll:
					return
				case <-ticker.C:
					if nodeB.HealthScore() > 0 {
						sawUnhealthy.Store(true)
					}
				}
			}
		}()

		// Terminate ONLY B's dedicated pq.Listener backend (not its leader advisory-lock session).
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
		require.Equal(t, 1, terminated, "must terminate exactly 1 pq.Listener backend for node B")

		// Wait for cache healing after reconnect.
		select {
		case <-hostB.invalidateAllCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for InvalidateAllCachesSkipSend after listener reconnect")
		}

		close(stopPoll)
		<-pollDone
		assert.True(t, sawUnhealthy.Load(), "HealthScore() should become > 0 while disconnected")

		require.Eventually(t, func() bool {
			return nodeB.HealthScore() == 0
		}, 3*time.Second, 20*time.Millisecond, "HealthScore() must return to 0 after reconnect")

		// Subsequent broadcast from A arrives on B.
		nodeA.SendClusterMessage(&model.ClusterMessage{
			Event:    model.ClusterEventPublish,
			SendType: model.ClusterSendReliable,
			Data:     []byte("after-reconnect"),
		})

		select {
		case msg := <-receivedB:
			assert.Equal(t, []byte("after-reconnect"), msg.Data)
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for message after reconnect")
		}
	})

	t.Run("Late connect after startupTimedOut triggers cache healing", func(t *testing.T) {
		u, err := url.Parse(dsn)
		require.NoError(t, err)
		pgAddr := u.Host

		// Local TCP proxy gate: initially closes accepted sockets so startup times out,
		// then forwards traffic to Postgres so pq.Listener connects late (ListenerEventConnected).
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		require.NoError(t, err)
		t.Cleanup(func() { _ = ln.Close() })

		var gateOpen atomic.Bool
		go func() {
			for {
				clientConn, acceptErr := ln.Accept()
				if acceptErr != nil {
					return
				}
				if !gateOpen.Load() {
					_ = clientConn.Close()
					continue
				}
				go func(c net.Conn) {
					defer c.Close()
					up, dialErr := net.DialTimeout("tcp", pgAddr, 2*time.Second)
					if dialErr != nil {
						return
					}
					defer up.Close()
					done := make(chan struct{}, 2)
					go func() { _, _ = io.Copy(up, c); done <- struct{}{} }()
					go func() { _, _ = io.Copy(c, up); done <- struct{}{} }()
					<-done
				}(clientConn)
			}
		}()

		proxyURL := *u
		proxyURL.Host = ln.Addr().String()
		proxyDSN := proxyURL.String()

		hostA := newFakeHost(t, db, "node-a", "late-connect-test", dsn, "")
		hostB := newFakeHost(t, db, "node-b", "late-connect-test", dsn, proxyDSN)

		nodeA := NewWithHost(hostA)
		nodeB := NewWithHost(
			hostB,
			WithStartupWaitTimeout(150*time.Millisecond),
			WithListenerReconnectBounds(50*time.Millisecond, 100*time.Millisecond),
		)

		receivedB := make(chan *model.ClusterMessage, 2)
		nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
			receivedB <- msg
		})

		nodeA.StartInterNodeCommunication()
		t.Cleanup(nodeA.StopInterNodeCommunication)

		nodeB.StartInterNodeCommunication()
		t.Cleanup(nodeB.StopInterNodeCommunication)

		require.True(t, nodeB.startupTimedOut.Load(), "node B should have hit startup timeout")
		require.Greater(t, nodeB.HealthScore(), 0)

		// Open proxy gate so node B's pq.Listener completes initial ListenerEventConnected late.
		gateOpen.Store(true)

		select {
		case <-hostB.invalidateAllCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for InvalidateAllCachesSkipSend on late connect")
		}
		assert.True(t, nodeB.subscribed.Load(), "late-connect cache heal must run only after LISTEN subscription completes")

		require.Eventually(t, func() bool {
			return nodeB.HealthScore() == 0
		}, 3*time.Second, 20*time.Millisecond)
		assert.Equal(t, int64(1), hostB.invalidateAllCalls.Load(), "late connect must heal caches exactly once")

		// Wait briefly for Listen(broadcastCh) + Listen(nodeCh) to finish after late connect,
		// then verify message delivery from A to B.
		require.Eventually(t, func() bool {
			nodeA.SendClusterMessage(&model.ClusterMessage{
				Event:    model.ClusterEventPublish,
				SendType: model.ClusterSendReliable,
				Data:     []byte("after-late-connect"),
			})
			select {
			case msg := <-receivedB:
				return string(msg.Data) == "after-late-connect"
			case <-time.After(150 * time.Millisecond):
				return false
			}
		}, 3*time.Second, 50*time.Millisecond, "node B must receive messages after late connect")
	})
}

func TestMissingOverflowRowAndMalformedNotify(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newFakeHost(t, db, "node-a", "malformed-test", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "malformed-test", dsn, "")

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)

	receivedB := make(chan *model.ClusterMessage, 2)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		receivedB <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	ch := nodeB.broadcastChannel()

	// 1. Corrupt JSON.
	_, err := db.Exec("SELECT pg_notify($1, $2)", ch, "{not-valid-json")
	require.NoError(t, err)

	// 2. Unsupported wire version.
	badVer, err := json.Marshal(&wireEnvelope{Version: 99, Kind: kindMessage, SourceID: "node-a"})
	require.NoError(t, err)
	_, err = db.Exec("SELECT pg_notify($1, $2)", ch, string(badVer))
	require.NoError(t, err)

	// 3. Unknown kind.
	badKind, err := json.Marshal(&wireEnvelope{Version: wireVersion, Kind: "unknown_kind", SourceID: "node-a"})
	require.NoError(t, err)
	_, err = db.Exec("SELECT pg_notify($1, $2)", ch, string(badKind))
	require.NoError(t, err)

	// 4. Ref pointing to a missing clusterevents row (simulating UNLOGGED truncation on failover).
	missingRef, err := json.Marshal(&wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRef,
		SourceID: "node-a",
		RefID:    model.NewId(),
	})
	require.NoError(t, err)
	_, err = db.Exec("SELECT pg_notify($1, $2)", ch, string(missingRef))
	require.NoError(t, err)

	// Wait for warnings to be logged, then send a valid message to confirm node B is still healthy.
	require.Eventually(t, func() bool {
		return hostB.logger.hasEntryContaining("warn", "decode") &&
			hostB.logger.hasEntryContaining("warn", "overflow")
	}, 3*time.Second, 20*time.Millisecond, "node B should log warnings for corrupt JSON and missing overflow row; logs:\n%s", hostB.logger.dumpAll())

	nodeA.SendClusterMessage(&model.ClusterMessage{
		Event:    model.ClusterEventPublish,
		SendType: model.ClusterSendReliable,
		Data:     []byte("healthy-after-bad-notifies"),
	})

	select {
	case msg := <-receivedB:
		assert.Equal(t, []byte("healthy-after-bad-notifies"), msg.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("node B failed to deliver valid message after malformed/missing notifications")
	}
}

func TestLifecycleIdempotencyAndPreStartSafety(t *testing.T) {
	db, dsn := setupTestPostgres(t)
	host := newFakeHost(t, db, "node-life", "lifecycle-test", dsn, "")

	// NewWithHost must never touch MasterDB() or Store() (F1).
	node := NewWithHost(host)
	assert.Equal(t, int64(0), host.masterDBCalls.Load(), "NewWithHost must not touch MasterDB()")
	assert.Equal(t, int64(0), host.storeCalls.Load(), "NewWithHost must not touch Store()")

	// Compile-time interface check.
	var _ einterfaces.ClusterInterface = node

	// Pre-start safety: HealthScore > 0, SendClusterMessage, NotifyMsg, Stop/Shutdown do not panic or deadlock.
	assert.Greater(t, node.HealthScore(), 0)
	node.NotifyMsg([]byte("ignored"))
	node.SendClusterMessage(nil)
	node.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             []byte("before-start"),
	})
	node.StopInterNodeCommunication()
	node.Shutdown()

	// Start, call Start again (idempotent), then concurrently stop/shutdown/send from multiple goroutines.
	node.StartInterNodeCommunication()
	node.StartInterNodeCommunication()
	require.Equal(t, 0, node.HealthScore())

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			node.SendClusterMessage(&model.ClusterMessage{
				Event:    model.ClusterEventPublish,
				SendType: model.ClusterSendBestEffort,
				Data:     []byte(fmt.Sprintf("concurrent-%d", idx)),
			})
			if idx%2 == 0 {
				node.StopInterNodeCommunication()
			} else {
				node.Shutdown()
			}
		}(i)
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("concurrent StopInterNodeCommunication/Shutdown deadlocked")
	}

	assert.Greater(t, node.HealthScore(), 0)

	// Post-stop safety.
	node.SendClusterMessage(&model.ClusterMessage{
		Event:            model.ClusterEventPublish,
		SendType:         model.ClusterSendReliable,
		WaitForAllToSend: true,
		Data:             []byte("after-stop"),
	})
	node.StopInterNodeCommunication()
	node.Shutdown()
}

func TestSendEnvelopeExplicitOverflowPayload(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostA := newFakeHost(t, db, "node-a", "explicit-ovf", dsn, "")
	hostB := newFakeHost(t, db, "node-b", "explicit-ovf", dsn, "")

	nodeA := NewWithHost(hostA)
	nodeB := NewWithHost(hostB)

	receivedB := make(chan *model.ClusterMessage, 2)
	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		receivedB <- msg
	})

	nodeA.StartInterNodeCommunication()
	t.Cleanup(nodeA.StopInterNodeCommunication)
	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)

	// Case 1: kindMessage with empty env.Data and explicit small overflowPayload must still
	// persist to clusterevents and deliver via ref notification.
	storedBytes, err := encodeStoredClusterMessage(&storedClusterMessage{
		Event: model.ClusterEventPublish,
		Props: map[string]string{"mode": "explicit"},
		Data:  []byte("small-explicit-overflow"),
	})
	require.NoError(t, err)

	err = nodeA.sendEnvelope(context.Background(), nodeA.broadcastChannel(), &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindMessage,
		SourceID: nodeA.GetClusterId(),
		Event:    model.ClusterEventPublish,
	}, storedBytes)
	require.NoError(t, err)
	assert.Equal(t, 1, countClusterEvents(t, db), "explicit overflowPayload must insert a row in clusterevents")

	select {
	case msg := <-receivedB:
		assert.Equal(t, model.ClusterEventPublish, msg.Event)
		assert.Equal(t, map[string]string{"mode": "explicit"}, msg.Props)
		assert.Equal(t, []byte("small-explicit-overflow"), msg.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for explicit overflow ClusterMessage on node B")
	}

	// Case 2: kindRPCRequest with small env.Data (<= maxInlineNotifyBytes) and explicit overflowPayload
	// must store overflowPayload in clusterevents and emit a compact ovf=true ref envelope.
	rawListener := pq.NewListener(dsn, 100*time.Millisecond, time.Second, nil)
	t.Cleanup(func() { _ = rawListener.Close() })
	targetCh := nodeA.nodeChannel("node-b")
	require.NoError(t, rawListener.Listen(targetCh))

	rpcBody := []byte(`{"logs":["line1","line2"]}`)
	err = nodeA.sendEnvelope(context.Background(), targetCh, &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRPCRequest,
		SourceID: nodeA.GetClusterId(),
		ReqID:    "req-42",
		Op:       "query_logs",
		Data:     []byte("ignored-small-inline"),
	}, rpcBody)
	require.NoError(t, err)
	assert.Equal(t, 2, countClusterEvents(t, db), "explicit RPC overflowPayload must insert a row in clusterevents")

	select {
	case n := <-rawListener.NotificationChannel():
		require.NotNil(t, n)
		gotEnv, decodeErr := decodeWireEnvelope(n.Extra)
		require.NoError(t, decodeErr)
		assert.Equal(t, kindRPCRequest, gotEnv.Kind)
		assert.True(t, gotEnv.Overflow, "RPC overflow notification must set Overflow=true")
		assert.Equal(t, "req-42", gotEnv.ReqID)
		assert.Equal(t, "query_logs", gotEnv.Op)
		assert.Empty(t, gotEnv.Data, "compact ref envelope must not carry inline Data")
		require.NotEmpty(t, gotEnv.RefID)

		fetched, fetchErr := nodeB.fetchOverflowPayload(context.Background(), gotEnv.RefID)
		require.NoError(t, fetchErr)
		assert.Equal(t, rpcBody, fetched, "stored clusterevents row must match explicit overflowPayload")
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for raw RPC overflow notification")
	}
}

func TestStartupReadinessHealthScoreNoRace(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	// Repeated fresh StartInterNodeCommunication calls must guarantee HealthScore() == 0
	// immediately upon return without polling or sleeping.
	for i := range 10 {
		host := newFakeHost(t, db, fmt.Sprintf("node-ready-%d", i), "ready-race-test", dsn, "")
		node := NewWithHost(host)
		node.StartInterNodeCommunication()
		require.Equal(t, 0, node.HealthScore(), "iteration %d: HealthScore() must be 0 immediately after healthy StartInterNodeCommunication", i)
		require.True(t, node.connected.Load(), "iteration %d: connected must be true immediately after healthy StartInterNodeCommunication", i)
		node.StopInterNodeCommunication()
	}

	// Synchronous ListenerEventConnected firing inside listener construction (before NewListener
	// returns) must observe startedAtomic == true, mark connected, and not wedge startupWaitTimeout.
	t.Run("Synchronous connect callback inside listener factory does not wedge startup", func(t *testing.T) {
		hostSync := newFakeHost(t, db, "node-sync-cb", "sync-cb-test", dsn, "")
		nodeSync := NewWithHost(hostSync, WithStartupWaitTimeout(2*time.Second))
		var observedStarted atomic.Bool
		nodeSync.newListenerFn = func(dsn string, minReconnect, maxReconnect time.Duration, cb pq.EventCallbackType) *pq.Listener {
			observedStarted.Store(nodeSync.startedAtomic.Load())
			// Invoke cb synchronously BEFORE returning (and pass nil to pq.NewListener so
			// startup can ONLY complete if this early synchronous callback was honored).
			cb(pq.ListenerEventConnected, nil)
			return pq.NewListener(dsn, minReconnect, maxReconnect, nil)
		}

		start := time.Now()
		nodeSync.StartInterNodeCommunication()
		elapsed := time.Since(start)
		t.Cleanup(nodeSync.StopInterNodeCommunication)

		assert.True(t, observedStarted.Load(), "startedAtomic must already be true before pq.NewListener runs")
		assert.Less(t, elapsed, 1*time.Second, "synchronous ListenerEventConnected must not wedge startupWaitTimeout")
		assert.False(t, nodeSync.startupTimedOut.Load(), "startup must not time out when connect fires early")
		assert.Equal(t, 0, nodeSync.HealthScore(), "HealthScore must be 0 after early synchronous connect")
	})

	// StopInterNodeCommunication called while StartInterNodeCommunication is waiting on an
	// unreachable DSN must unblock both promptly without deadlock.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := ln.Addr().String()
	_ = ln.Close()

	badDSN := fmt.Sprintf("postgres://mmuser:mostest_password@%s/mattermost_test?sslmode=disable&connect_timeout=1", addr)
	hostBad := newFakeHost(t, nil, "node-cancel-startup", "cancel-startup-test", badDSN, badDSN)
	nodeBad := NewWithHost(
		hostBad,
		WithStartupWaitTimeout(5*time.Second),
		WithListenerReconnectBounds(50*time.Millisecond, 100*time.Millisecond),
	)

	startDone := make(chan struct{})
	go func() {
		nodeBad.StartInterNodeCommunication()
		close(startDone)
	}()

	require.Eventually(t, func() bool {
		return nodeBad.startedAtomic.Load()
	}, 2*time.Second, 5*time.Millisecond)

	stopStart := time.Now()
	nodeBad.StopInterNodeCommunication()
	assert.Less(t, time.Since(stopStart), 2*time.Second, "StopInterNodeCommunication during startup wait must not hang")

	select {
	case <-startDone:
	case <-time.After(2 * time.Second):
		t.Fatal("StartInterNodeCommunication did not unblock when stopped concurrently")
	}
}

func TestListenerPingConcurrentWithNotifyBurstNoDeadlock(t *testing.T) {
	db, dsn := setupTestPostgres(t)

	hostB := newFakeHost(t, db, "node-b", "ping-burst-test", dsn, "")
	nodeB := NewWithHost(hostB)
	// Fast ping ticker exercises listenerPingLoop continuously during the burst.
	nodeB.listenerPingInterval = 10 * time.Millisecond

	const totalMessages = 150
	var recvMu sync.Mutex
	received := make(map[string]struct{}, totalMessages)
	allReceived := make(chan struct{})
	var allOnce sync.Once

	nodeB.RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		recvMu.Lock()
		received[string(msg.Data)] = struct{}{}
		done := len(received) == totalMessages
		recvMu.Unlock()
		if done {
			allOnce.Do(func() { close(allReceived) })
		}
	})

	nodeB.StartInterNodeCommunication()
	t.Cleanup(nodeB.StopInterNodeCommunication)
	require.Equal(t, 0, nodeB.HealthScore())

	// Concurrently fire explicit listener.Ping() calls alongside listenerPingLoop while
	// a >100-message pg_notify burst lands in a single PostgreSQL transaction (far exceeding
	// pq.Listener's 32+32=64 notification buffer).
	pingStop := make(chan struct{})
	pingDone := make(chan struct{})
	var pingSuccesses atomic.Int32
	listener := nodeB.listener
	require.NotNil(t, listener)
	go func() {
		defer close(pingDone)
		for {
			select {
			case <-pingStop:
				return
			default:
				if err := listener.Ping(); err == nil {
					pingSuccesses.Add(1)
				}
				time.Sleep(2 * time.Millisecond)
			}
		}
	}()

	// Emit all 150 notifications in a single transaction so PostgreSQL writes them
	// back-to-back onto the listener's TCP socket ahead of ReadyForQuery.
	tx, err := db.Begin()
	require.NoError(t, err)
	ch := nodeB.broadcastChannel()
	for i := range totalMessages {
		env := &wireEnvelope{
			Version:  wireVersion,
			Kind:     kindMessage,
			SourceID: "node-a",
			Event:    model.ClusterEventPublish,
			Data:     []byte(fmt.Sprintf("burst-%03d", i)),
		}
		encoded, encErr := encodeWireEnvelope(env)
		require.NoError(t, encErr)
		_, execErr := tx.Exec("SELECT pg_notify($1, $2)", ch, string(encoded))
		require.NoError(t, execErr)
	}
	require.NoError(t, tx.Commit())

	select {
	case <-allReceived:
	case <-time.After(5 * time.Second):
		recvMu.Lock()
		gotCount := len(received)
		recvMu.Unlock()
		close(pingStop)
		t.Fatalf("deadlock or incomplete delivery during concurrent Ping + %d-message burst: received %d/%d", totalMessages, gotCount, totalMessages)
	}

	close(pingStop)
	select {
	case <-pingDone:
	case <-time.After(3 * time.Second):
		t.Fatal("concurrent listener.Ping() goroutine deadlocked")
	}
	assert.Greater(t, pingSuccesses.Load(), int32(0), "at least one concurrent listener.Ping() must succeed")

	recvMu.Lock()
	assert.Len(t, received, totalMessages, "must deliver 100%% of burst notifications")
	recvMu.Unlock()
}

func TestStopInterNodeCommunicationBoundedOnBlackholedSocket(t *testing.T) {
	// Silent TCP server that accepts connections and never sends any bytes, simulating
	// a blackholed socket while pq.Listener.connect() holds l.lock during startup handshake.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	var connMu sync.Mutex
	var accepted []net.Conn
	t.Cleanup(func() {
		_ = ln.Close()
		connMu.Lock()
		for _, c := range accepted {
			_ = c.Close()
		}
		connMu.Unlock()
	})

	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			connMu.Lock()
			accepted = append(accepted, conn)
			connMu.Unlock()
		}
	}()

	blackholeDSN := fmt.Sprintf("postgres://mmuser:mostest_password@%s/mattermost_test?sslmode=disable", ln.Addr().String())
	host := newFakeHost(t, nil, "node-blackhole", "blackhole-test", blackholeDSN, blackholeDSN)
	node := NewWithHost(
		host,
		WithStartupWaitTimeout(100*time.Millisecond),
		WithListenerReconnectBounds(50*time.Millisecond, 100*time.Millisecond),
	)
	node.listenerCloseWaitTimeout = 150 * time.Millisecond

	node.StartInterNodeCommunication()
	require.True(t, node.startupTimedOut.Load(), "startup must time out on blackholed TCP socket")

	stopStart := time.Now()
	node.StopInterNodeCommunication()
	stopElapsed := time.Since(stopStart)

	assert.Less(t, stopElapsed, 1500*time.Millisecond, "StopInterNodeCommunication must remain bounded on a blackholed pq.Listener socket")
	assert.True(t, host.logger.hasEntryContaining("warn", "Timed out waiting for PostgreSQL cluster listener shutdown"),
		"expected bounded listener shutdown timeout warning; logs:\n%s", host.logger.dumpAll())
}
