// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	defaultDisconnectGracePeriod = 15 * time.Second
	defaultTerminalSeqTTL        = 15 * time.Minute
	defaultTerminalSeqMaxEntries = 10000
	runnerWriteWait              = 10 * time.Second
	runnerPingPeriod             = 30 * time.Second
	runnerMaxMessageBytes        = 4 * 1024 * 1024 // 4 MiB
	runnerSendQueueSize          = 256
)

var (
	ErrRunnerNotConnected = errors.New("runner is not connected")
	ErrRunnerQueueFull    = errors.New("runner outbound queue is full")
)

// EventPublisher publishes Mattermost WebSocket events to connected UI clients.
type EventPublisher interface {
	Publish(evt *model.WebSocketEvent)
}

// RunnerGatewayConfig configures a RunnerGateway instance.
type RunnerGatewayConfig struct {
	Store                 store.AgentHarnessStore
	Publisher             EventPublisher
	Logger                mlog.LoggerIFace
	NodeID                string
	DisconnectGracePeriod time.Duration
	TerminalSeqTTL        time.Duration
	TerminalSeqMaxEntries int

	OnRunnerReady       func(ctx context.Context, envID string)
	OnHeartbeat         func(ctx context.Context, envID string, hb *RunnerHeartbeatPayload)
	OnEvent             func(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error
	OnDisconnectExpired func(ctx context.Context, envID string)
}

type envRunKey struct {
	envID string
	runID string
}

type terminalSeqEntry struct {
	lastAckedSeq int64
	recordedAt   time.Time
}

type seqTracker struct {
	mu         sync.Mutex
	active     map[envRunKey]int64
	terminal   map[envRunKey]terminalSeqEntry
	ttl        time.Duration
	maxEntries int
}

func newSeqTracker(ttl time.Duration, maxEntries int) *seqTracker {
	if ttl <= 0 {
		ttl = defaultTerminalSeqTTL
	}
	if maxEntries <= 0 {
		maxEntries = defaultTerminalSeqMaxEntries
	}
	return &seqTracker{
		active:     make(map[envRunKey]int64),
		terminal:   make(map[envRunKey]terminalSeqEntry),
		ttl:        ttl,
		maxEntries: maxEntries,
	}
}

func (t *seqTracker) get(envID, runID string, now time.Time) (lastAcked int64, found bool, isTerminal bool) {
	t.mu.Lock()
	defer t.mu.Unlock()

	key := envRunKey{envID: envID, runID: runID}
	if seq, ok := t.active[key]; ok {
		return seq, true, false
	}
	if entry, ok := t.terminal[key]; ok {
		if now.Sub(entry.recordedAt) <= t.ttl {
			return entry.lastAckedSeq, true, true
		}
		delete(t.terminal, key)
	}
	return 0, false, false
}

func (t *seqTracker) record(envID, runID string, seq int64, terminal bool, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()

	key := envRunKey{envID: envID, runID: runID}
	if terminal {
		if prev, ok := t.active[key]; ok && prev > seq {
			seq = prev
		}
		if prev, ok := t.terminal[key]; ok && prev.lastAckedSeq > seq {
			seq = prev.lastAckedSeq
		}
		delete(t.active, key)
		t.terminal[key] = terminalSeqEntry{lastAckedSeq: seq, recordedAt: now}
		t.evictLocked(now)
		return
	}

	if prev, ok := t.terminal[key]; ok {
		if seq > prev.lastAckedSeq {
			t.terminal[key] = terminalSeqEntry{lastAckedSeq: seq, recordedAt: now}
		}
		return
	}

	if prev, ok := t.active[key]; !ok || seq > prev {
		t.active[key] = seq
	}
}

func (t *seqTracker) markTerminal(envID, runID string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()

	key := envRunKey{envID: envID, runID: runID}
	seq := t.active[key]
	if prev, ok := t.terminal[key]; ok && prev.lastAckedSeq > seq {
		seq = prev.lastAckedSeq
	}
	delete(t.active, key)
	t.terminal[key] = terminalSeqEntry{lastAckedSeq: seq, recordedAt: now}
	t.evictLocked(now)
}

func (t *seqTracker) markEnvActiveTerminal(envID string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()

	for key, seq := range t.active {
		if key.envID != envID {
			continue
		}
		if prev, ok := t.terminal[key]; ok && prev.lastAckedSeq > seq {
			seq = prev.lastAckedSeq
		}
		delete(t.active, key)
		t.terminal[key] = terminalSeqEntry{lastAckedSeq: seq, recordedAt: now}
	}
	t.evictLocked(now)
}

func (t *seqTracker) evictLocked(now time.Time) {
	for id, entry := range t.terminal {
		if now.Sub(entry.recordedAt) > t.ttl {
			delete(t.terminal, id)
		}
	}
	for len(t.terminal) > t.maxEntries {
		var oldestID envRunKey
		var oldestTime time.Time
		first := true
		for id, entry := range t.terminal {
			if first || entry.recordedAt.Before(oldestTime) {
				oldestID = id
				oldestTime = entry.recordedAt
				first = false
			}
		}
		if first {
			break
		}
		delete(t.terminal, oldestID)
	}
}

type runnerConn struct {
	gen         uint64
	envID       string
	ownerUserID string
	ws          *websocket.Conn
	sendCh      chan []byte
	doneCh      chan struct{}
	closeOnce   sync.Once
}

func (c *runnerConn) close() {
	c.closeOnce.Do(func() {
		close(c.doneCh)
		_ = c.ws.Close()
	})
}

func (c *runnerConn) enqueue(data []byte) error {
	select {
	case <-c.doneCh:
		return ErrRunnerNotConnected
	default:
	}
	select {
	case c.sendCh <- data:
		return nil
	case <-c.doneCh:
		return ErrRunnerNotConnected
	default:
		return ErrRunnerQueueFull
	}
}

type graceEntry struct {
	gen   uint64
	timer *time.Timer
}

// RunnerGateway accepts authenticated runner WSS connections, enforces per-environment isolation,
// tracks contiguous per-run seq/ack state, and handles generation-fenced disconnect grace windows.
type RunnerGateway struct {
	cfg      RunnerGatewayConfig
	upgrader websocket.Upgrader
	seqs     *seqTracker

	mu             sync.Mutex
	nextConnGen    uint64
	conns          map[string]*runnerConn
	graceTimers    map[string]graceEntry
	suspendingEnvs map[string]struct{}
	runLocks       map[envRunKey]*sync.Mutex
	closed         bool
}

func NewRunnerGateway(cfg RunnerGatewayConfig) *RunnerGateway {
	if cfg.DisconnectGracePeriod <= 0 {
		cfg.DisconnectGracePeriod = defaultDisconnectGracePeriod
	}
	if cfg.NodeID == "" {
		cfg.NodeID = "local"
	}
	return &RunnerGateway{
		cfg: cfg,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  64 * 1024,
			WriteBufferSize: 64 * 1024,
			CheckOrigin:     func(_ *http.Request) bool { return true },
		},
		seqs:           newSeqTracker(cfg.TerminalSeqTTL, cfg.TerminalSeqMaxEntries),
		conns:          make(map[string]*runnerConn),
		graceTimers:    make(map[string]graceEntry),
		suspendingEnvs: make(map[string]struct{}),
		runLocks:       make(map[envRunKey]*sync.Mutex),
	}
}

func (g *RunnerGateway) runMutex(envID, runID string) *sync.Mutex {
	g.mu.Lock()
	defer g.mu.Unlock()
	key := envRunKey{envID: envID, runID: runID}
	mu := g.runLocks[key]
	if mu == nil {
		mu = &sync.Mutex{}
		g.runLocks[key] = mu
	}
	return mu
}

// MarkRunTerminal moves a server-terminated run's cursor into the terminal replay window.
func (g *RunnerGateway) MarkRunTerminal(envID, runID string) {
	g.seqs.markTerminal(envID, runID, time.Now())
}

func (g *RunnerGateway) logger() mlog.LoggerIFace {
	if g.cfg.Logger != nil {
		return g.cfg.Logger
	}
	l, _ := mlog.NewLogger()
	return l
}

func writeGatewayAppError(w http.ResponseWriter, where, id string, statusCode int) {
	appErr := model.NewAppError(where, id, nil, "", statusCode)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(statusCode)
	_, _ = w.Write([]byte(appErr.ToJSON()))
}

// ServeRunnerWS authenticates both Authorization: Bearer <token> and X-Bettermost-Environment-Id
// before upgrading the connection to WebSocket.
func (g *RunnerGateway) ServeRunnerWS(w http.ResponseWriter, r *http.Request) {
	rawToken := extractBearerToken(r.Header.Get("Authorization"))
	if rawToken == "" {
		writeGatewayAppError(w, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.missing_token.app_error", http.StatusUnauthorized)
		return
	}

	headerEnvID := strings.TrimSpace(r.Header.Get("X-Bettermost-Environment-Id"))
	if headerEnvID == "" {
		writeGatewayAppError(w, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.missing_env_id.app_error", http.StatusUnauthorized)
		return
	}

	rctx := request.EmptyContext(g.logger())
	env, err := g.cfg.Store.GetEnvironmentByTokenHash(rctx, HashToken(rawToken))
	if err != nil {
		var nf *store.ErrNotFound
		if errors.As(err, &nf) {
			writeGatewayAppError(w, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.invalid_token.app_error", http.StatusUnauthorized)
			return
		}
		g.logger().Error("Failed to authenticate runner token", mlog.Err(err))
		writeGatewayAppError(w, "RunnerGateway.ServeRunnerWS", "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		return
	}

	if headerEnvID != env.Id {
		writeGatewayAppError(w, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.env_mismatch.app_error", http.StatusForbidden)
		return
	}

	ws, err := g.upgrader.Upgrade(w, r, nil)
	if err != nil {
		g.logger().Warn("Failed to upgrade runner websocket", mlog.String("env_id", env.Id), mlog.Err(err))
		return
	}

	conn := &runnerConn{
		envID:       env.Id,
		ownerUserID: env.OwnerUserId,
		ws:          ws,
		sendCh:      make(chan []byte, runnerSendQueueSize),
		doneCh:      make(chan struct{}),
	}

	if !g.registerConn(conn) {
		conn.close()
		return
	}

	go g.writePump(conn)
	g.readPump(conn)
}

func (g *RunnerGateway) registerConn(conn *runnerConn) bool {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return false
	}
	g.nextConnGen++
	conn.gen = g.nextConnGen

	if entry, ok := g.graceTimers[conn.envID]; ok {
		entry.timer.Stop()
		delete(g.graceTimers, conn.envID)
	}
	delete(g.suspendingEnvs, conn.envID)
	prev := g.conns[conn.envID]
	g.conns[conn.envID] = conn
	g.mu.Unlock()

	if prev != nil {
		prev.close()
	}
	return true
}

func (g *RunnerGateway) isCurrentConn(conn *runnerConn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return false
	}
	cur := g.conns[conn.envID]
	return cur == conn && cur.gen == conn.gen
}

func (g *RunnerGateway) IsConnected(envID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, ok := g.conns[envID]
	return ok
}

// SendCommand encodes and sends a Server -> Runner protocol message to the connected runner.
func (g *RunnerGateway) SendCommand(envID string, msgType MessageType, payload any) error {
	envMsg, err := NewEnvelope(msgType, payload)
	if err != nil {
		return err
	}
	data, err := json.Marshal(envMsg)
	if err != nil {
		return fmt.Errorf("marshal envelope: %w", err)
	}

	g.mu.Lock()
	conn := g.conns[envID]
	g.mu.Unlock()

	if conn == nil {
		return ErrRunnerNotConnected
	}
	return conn.enqueue(data)
}

// CloseEnvironment closes any active runner connection for envID.
// When intentionalSuspend is true, the disconnect grace timer and degraded transition are skipped.
func (g *RunnerGateway) CloseEnvironment(envID string, intentionalSuspend bool) {
	g.mu.Lock()
	if intentionalSuspend {
		g.suspendingEnvs[envID] = struct{}{}
	}
	if entry, ok := g.graceTimers[envID]; ok {
		entry.timer.Stop()
		delete(g.graceTimers, envID)
	}
	conn := g.conns[envID]
	delete(g.conns, envID)
	g.mu.Unlock()

	if conn != nil {
		conn.close()
	}
}

// DisconnectAll closes all currently connected runners without permanently shutting down the gateway.
// Used when HarnessSettings.Enable is toggled off at runtime.
func (g *RunnerGateway) DisconnectAll() {
	g.mu.Lock()
	for id, entry := range g.graceTimers {
		entry.timer.Stop()
		delete(g.graceTimers, id)
	}
	conns := make([]*runnerConn, 0, len(g.conns))
	for id, conn := range g.conns {
		g.suspendingEnvs[id] = struct{}{}
		conns = append(conns, conn)
		delete(g.conns, id)
	}
	g.mu.Unlock()

	for _, conn := range conns {
		conn.close()
	}
}

// Shutdown permanently stops all grace timers and closes all runner connections cleanly.
func (g *RunnerGateway) Shutdown() {
	g.mu.Lock()
	g.closed = true
	for id, entry := range g.graceTimers {
		entry.timer.Stop()
		delete(g.graceTimers, id)
	}
	conns := make([]*runnerConn, 0, len(g.conns))
	for id, conn := range g.conns {
		conns = append(conns, conn)
		delete(g.conns, id)
	}
	g.mu.Unlock()

	for _, conn := range conns {
		conn.close()
	}
}

func (g *RunnerGateway) writePump(conn *runnerConn) {
	ticker := time.NewTicker(runnerPingPeriod)
	defer func() {
		ticker.Stop()
		conn.close()
	}()

	for {
		select {
		case msg := <-conn.sendCh:
			_ = conn.ws.SetWriteDeadline(time.Now().Add(runnerWriteWait))
			if err := conn.ws.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ticker.C:
			_ = conn.ws.SetWriteDeadline(time.Now().Add(runnerWriteWait))
			if err := conn.ws.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-conn.doneCh:
			return
		}
	}
}

func (g *RunnerGateway) readPump(conn *runnerConn) {
	defer g.handleDisconnect(conn)

	conn.ws.SetReadLimit(runnerMaxMessageBytes)
	for {
		_, data, err := conn.ws.ReadMessage()
		if err != nil {
			return
		}
		if !g.isCurrentConn(conn) {
			return
		}

		var envMsg Envelope
		if err := json.Unmarshal(data, &envMsg); err != nil {
			g.sendAck(conn, ServerAckPayload{Error: "invalid envelope json"})
			continue
		}

		switch envMsg.Type {
		case MsgRunnerHello:
			g.handleHello(conn, &envMsg)
		case MsgRunnerHeartbeat:
			g.handleHeartbeat(conn, &envMsg)
		case MsgRunnerEvent:
			g.handleEvent(conn, &envMsg)
		default:
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: fmt.Sprintf("unsupported message type: %s", envMsg.Type)})
		}
	}
}

func (g *RunnerGateway) sendAck(conn *runnerConn, ack ServerAckPayload) {
	envMsg, err := NewEnvelope(MsgServerAck, ack)
	if err != nil {
		return
	}
	data, err := json.Marshal(envMsg)
	if err != nil {
		return
	}
	_ = conn.enqueue(data)
}

func (g *RunnerGateway) verifyRunOwnedByEnv(rctx request.CTX, envID, runID, expectedThreadID string) (*model.AgentRun, *model.AgentThread, bool) {
	run, err := g.cfg.Store.GetRun(rctx, runID)
	if err != nil {
		return nil, nil, false
	}
	if expectedThreadID != "" && run.AgentThreadId != expectedThreadID {
		return nil, nil, false
	}
	thread, err := g.cfg.Store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return nil, nil, false
	}
	if thread.EnvironmentId != envID {
		return nil, nil, false
	}
	return run, thread, true
}

func (g *RunnerGateway) handleHello(conn *runnerConn, envMsg *Envelope) {
	if !g.isCurrentConn(conn) {
		return
	}
	var hello RunnerHelloPayload
	if err := json.Unmarshal(envMsg.Payload, &hello); err != nil {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "invalid runner.hello payload"})
		return
	}
	if hello.EnvironmentID != "" && hello.EnvironmentID != conn.envID {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "environment_id mismatch"})
		return
	}

	now := model.GetMillis()
	rctx := request.EmptyContext(g.logger())

	if !g.isCurrentConn(conn) {
		return
	}
	if err := g.cfg.Store.UpdateEnvironmentStatus(rctx, conn.envID, model.AgentEnvStatusReady, g.cfg.NodeID, now); err != nil {
		g.logger().Error("Failed to mark environment ready on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to update environment status"})
		return
	}

	if hello.Providers != nil {
		if err := g.cfg.Store.UpsertProviderInstancesForEnv(rctx, conn.envID, hello.Providers); err != nil {
			g.logger().Error("Failed to upsert provider instances on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to persist providers"})
			return
		}
	}

	// Build acked_runs replay cursors strictly after verifying environment ownership of each run.
	nowTime := time.Now()
	ackedRuns := make([]AckedRunCursor, 0, len(hello.ActiveRuns))
	for _, ar := range hello.ActiveRuns {
		if ar.RunID == "" {
			continue
		}
		run, _, owned := g.verifyRunOwnedByEnv(rctx, conn.envID, ar.RunID, "")
		if !owned {
			g.logger().Warn("Rejected unauthorized run in runner.hello.active_runs",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", ar.RunID),
			)
			continue
		}
		if lastAcked, ok, _ := g.seqs.get(conn.envID, ar.RunID, nowTime); ok {
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: lastAcked})
			continue
		}
		if run.Status.IsTerminal() {
			g.seqs.record(conn.envID, ar.RunID, ar.LastSeq, true, nowTime)
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: ar.LastSeq})
			continue
		}
		ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: 0})
	}

	if !g.isCurrentConn(conn) {
		return
	}

	g.sendAck(conn, ServerAckPayload{
		RefID:     envMsg.ID,
		AckedRuns: ackedRuns,
	})

	providers, _ := g.cfg.Store.ListProviderInstancesByEnv(rctx, conn.envID)
	g.publishEnvironmentStatus(conn.ownerUserID, conn.envID, model.AgentEnvStatusReady, now, providers)

	g.mu.Lock()
	onReady := g.cfg.OnRunnerReady
	g.mu.Unlock()
	if onReady != nil && g.isCurrentConn(conn) {
		onReady(context.Background(), conn.envID)
	}
}

func (g *RunnerGateway) handleHeartbeat(conn *runnerConn, envMsg *Envelope) {
	if !g.isCurrentConn(conn) {
		return
	}
	var hb RunnerHeartbeatPayload
	if err := json.Unmarshal(envMsg.Payload, &hb); err != nil {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "invalid runner.heartbeat payload"})
		return
	}
	if hb.EnvironmentID != "" && hb.EnvironmentID != conn.envID {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "environment_id mismatch"})
		return
	}

	now := model.GetMillis()
	rctx := request.EmptyContext(g.logger())
	if !g.isCurrentConn(conn) {
		return
	}
	if err := g.cfg.Store.UpdateEnvironmentStatus(rctx, conn.envID, model.AgentEnvStatusReady, g.cfg.NodeID, now); err != nil {
		g.logger().Warn("Failed to update environment heartbeat", mlog.String("env_id", conn.envID), mlog.Err(err))
	}

	g.mu.Lock()
	onHB := g.cfg.OnHeartbeat
	g.mu.Unlock()
	if onHB != nil && g.isCurrentConn(conn) {
		onHB(context.Background(), conn.envID, &hb)
	}
}

func (g *RunnerGateway) handleEvent(conn *runnerConn, envMsg *Envelope) {
	if !g.isCurrentConn(conn) {
		return
	}
	var evt RunnerEventPayload
	if err := json.Unmarshal(envMsg.Payload, &evt); err != nil {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "invalid runner.event payload"})
		return
	}

	rctx := request.EmptyContext(g.logger())
	nowTime := time.Now()
	isRunScoped := evt.RunID != ""

	if isRunScoped {
		if envMsg.Seq <= 0 {
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "seq must be positive for run-scoped events"})
			return
		}

		// Serialize per-(envID, runID) event processing and enforce ownership BEFORE touching cursors.
		runMu := g.runMutex(conn.envID, evt.RunID)
		runMu.Lock()
		defer runMu.Unlock()

		run, _, owned := g.verifyRunOwnedByEnv(rctx, conn.envID, evt.RunID, evt.ThreadID)
		if !owned {
			g.logger().Warn("Rejected unauthorized run-scoped runner.event",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.String("thread_id", evt.ThreadID),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "unauthorized run"})
			return
		}

		// Check active + terminal replay window first.
		lastAcked, found, isTerminal := g.seqs.get(conn.envID, evt.RunID, nowTime)
		if found {
			if envMsg.Seq <= lastAcked || (isTerminal && evt.Kind.IsTerminal()) {
				g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, AckSeq: envMsg.Seq, RefID: envMsg.ID})
				return
			}
		}

		// Fallback to Postgres for evicted or server-terminated runs.
		if run.Status.IsTerminal() {
			g.seqs.record(conn.envID, evt.RunID, envMsg.Seq, true, nowTime)
			g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, AckSeq: envMsg.Seq, RefID: envMsg.ID})
			return
		}

		// Enforce strict contiguous seq progression so a later frame cannot skip a failed earlier seq.
		if envMsg.Seq != lastAcked+1 {
			g.logger().Warn("Rejected out-of-order runner.event seq",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.Int("expected_seq", int(lastAcked+1)),
				mlog.Int("got_seq", int(envMsg.Seq)),
			)
			g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, RefID: envMsg.ID, Error: "out_of_order_seq"})
			return
		}
	} else if evt.ThreadID != "" {
		// Thread-scoped runless events (e.g., title.generated) must belong to conn.envID.
		thread, err := g.cfg.Store.GetThread(rctx, evt.ThreadID)
		if err != nil || thread.EnvironmentId != conn.envID {
			g.logger().Warn("Rejected unauthorized thread-scoped runner.event",
				mlog.String("env_id", conn.envID),
				mlog.String("thread_id", evt.ThreadID),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "unauthorized thread"})
			return
		}
	}

	g.mu.Lock()
	onEvent := g.cfg.OnEvent
	g.mu.Unlock()

	if onEvent != nil {
		if err := onEvent(context.Background(), conn.envID, &evt, envMsg.Seq); err != nil {
			g.logger().Warn("Runner event handler failed; withholding positive ACK",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.String("kind", string(evt.Kind)),
				mlog.Err(err),
			)
			g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, RefID: envMsg.ID, Error: "event processing failed"})
			return
		}
	}

	if isRunScoped {
		g.seqs.record(conn.envID, evt.RunID, envMsg.Seq, evt.Kind.IsTerminal(), nowTime)
		g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, AckSeq: envMsg.Seq, RefID: envMsg.ID})
	} else {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID})
	}
}

func (g *RunnerGateway) handleDisconnect(conn *runnerConn) {
	conn.close()

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	// Generation fencing: if superseded by a newer connection, do nothing.
	if cur := g.conns[conn.envID]; cur != conn || cur.gen != conn.gen {
		g.mu.Unlock()
		return
	}
	delete(g.conns, conn.envID)

	if _, intentional := g.suspendingEnvs[conn.envID]; intentional {
		delete(g.suspendingEnvs, conn.envID)
		g.mu.Unlock()
		return
	}

	envID := conn.envID
	ownerUserID := conn.ownerUserID
	expectedGen := conn.gen
	grace := g.cfg.DisconnectGracePeriod
	timer := time.AfterFunc(grace, func() {
		g.onGraceExpired(envID, ownerUserID, expectedGen)
	})
	g.graceTimers[envID] = graceEntry{gen: expectedGen, timer: timer}
	g.mu.Unlock()

	// Verify no newer connection arrived before updating status to degraded.
	g.mu.Lock()
	_, reconnected := g.conns[envID]
	g.mu.Unlock()
	if reconnected {
		return
	}

	rctx := request.EmptyContext(g.logger())
	if err := g.cfg.Store.UpdateEnvironmentStatus(rctx, envID, model.AgentEnvStatusDegraded, "", 0); err != nil {
		g.logger().Warn("Failed to transition disconnected environment to degraded", mlog.String("env_id", envID), mlog.Err(err))
	}
	g.publishEnvironmentStatus(ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil)
}

func (g *RunnerGateway) onGraceExpired(envID, ownerUserID string, expectedGen uint64) {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	entry, ok := g.graceTimers[envID]
	if !ok || entry.gen != expectedGen {
		g.mu.Unlock()
		return
	}
	delete(g.graceTimers, envID)
	if _, reconnected := g.conns[envID]; reconnected {
		g.mu.Unlock()
		return
	}
	onExpired := g.cfg.OnDisconnectExpired
	g.mu.Unlock()

	now := model.GetMillis()
	rctx := request.EmptyContext(g.logger())

	if _, err := g.cfg.Store.InterruptAllActiveRuns(rctx, envID, "runner_disconnected", "The agent runner disconnected before completing the turn.", now); err != nil {
		g.logger().Warn("Failed to interrupt active runs on disconnect timeout", mlog.String("env_id", envID), mlog.Err(err))
	}
	if _, err := g.cfg.Store.ExpireAllPendingRequests(rctx, envID, now); err != nil {
		g.logger().Warn("Failed to expire pending requests on disconnect timeout", mlog.String("env_id", envID), mlog.Err(err))
	}
	g.seqs.markEnvActiveTerminal(envID, time.Now())

	if onExpired != nil {
		onExpired(context.Background(), envID)
	}

	// Re-check before publishing degraded status in case runner reconnected during DB cleanup.
	g.mu.Lock()
	_, reconnected := g.conns[envID]
	g.mu.Unlock()
	if !reconnected {
		g.publishEnvironmentStatus(ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil)
	}
}

func (g *RunnerGateway) publishEnvironmentStatus(
	ownerUserID string,
	envID string,
	status model.AgentEnvironmentStatus,
	lastHeartbeatAt int64,
	providers []*model.AgentProviderInstance,
) {
	if g.cfg.Publisher == nil || ownerUserID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentEnvironmentStatusUpdated, "", "", ownerUserID, nil, "")
	evt.Add("environment_id", envID)
	evt.Add("status", string(status))
	evt.Add("last_heartbeat_at", lastHeartbeatAt)
	if providers != nil {
		evt.Add("providers", providers)
	}
	g.cfg.Publisher.Publish(evt)
}

func extractBearerToken(header string) string {
	header = strings.TrimSpace(header)
	if len(header) < len("Bearer ") {
		return ""
	}
	if !strings.EqualFold(header[:len("Bearer ")], "Bearer ") {
		return ""
	}
	return strings.TrimSpace(header[len("Bearer "):])
}
