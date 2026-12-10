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
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/i18n"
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
	ErrRunnerNotConnected   = errors.New("runner is not connected")
	ErrRunnerConnChanged    = errors.New("runner connection generation changed")
	ErrRunnerQueueFull      = errors.New("runner outbound queue is full")
	ErrRunnerWriteTimeout   = errors.New("runner write timed out")
	ErrTransientRunnerEvent = errors.New("transient runner event error")

	// errPreWriteClosed is an internal sentinel sent by writePump's defer drain when a queued
	// message was never written to the WebSocket (definite pre-write rejection).
	errPreWriteClosed = errors.New("runner connection closed before write")
)

// CommandDeliveryOutcome distinguishes definite pre-write rejection (zero bytes left the socket)
// from uncertain post-write I/O errors and confirmed writes.
type CommandDeliveryOutcome int

const (
	CommandDelivered CommandDeliveryOutcome = iota
	CommandRejectedPreWrite
	CommandWriteUncertain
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

	// IsEnabled is checked under g.mu during registerConn so handshakes racing with runtime disable cannot attach.
	IsEnabled func() bool

	// IsUserAllowed is checked on runner WebSocket handshake and admission so revoked/non-allowlisted users cannot connect.
	IsUserAllowed func(rctx request.CTX, userID string) bool

	// Optional Tailscale/Headscale WhoIs peer verification for runner WebSocket handshakes.
	IsTailscaleEnabled func() bool
	TailscaleVerifier  TailscalePeerVerifier

	OnRunnerReady           func(ctx context.Context, envID string, connGen uint64, activeRunIDs map[string]struct{})
	OnRunnerReadyWithInfo   func(ctx context.Context, envID string, connGen uint64, activeRunIDs map[string]struct{}, advertisedActiveRunsComplete bool, reconcileEligible bool)
	OnRunnerDisconnect      func(ctx context.Context, envID string, connGen uint64)
	OnHeartbeat             func(ctx context.Context, envID string, hb *RunnerHeartbeatPayload)
	OnHeartbeatWithGen      func(ctx context.Context, envID string, connGen uint64, hb *RunnerHeartbeatPayload)
	OnEvent                 func(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error
	OnEventWithGen          func(ctx context.Context, envID string, connGen uint64, evt *RunnerEventPayload, seq int64) error
	OnProviderAuthProgress  func(ctx context.Context, envID string, connGen uint64, progress *RunnerProviderAuthProgressPayload)
	OnDisconnectExpired     func(ctx context.Context, envID string)
	OnDisconnectExpiredGen  func(ctx context.Context, envID string, expiredGen uint64)
	OnDisconnectExpiredRuns func(ctx context.Context, envID string, expiredGen uint64, interruptedRuns []*model.AgentRun)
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

const (
	outboundStatePending int32 = 0
	outboundStateWriting int32 = 1
	outboundStateAborted int32 = 2
)

type outboundMsg struct {
	data          []byte
	done          chan error    // nil for fire-and-forget; buffered(1) for SendCommandSync
	state         *atomic.Int32 // non-nil for SendCommandSync: prevents writing canceled/timed-out items
	writeDeadline time.Time     // optional tighter write deadline for bounded fenced delivery writes
}

type runnerConn struct {
	gen              uint64
	envID            string
	ownerUserID      string
	authTokenHash    string
	ws               *websocket.Conn
	sendCh           chan outboundMsg
	doneCh           chan struct{}
	closeOnce        sync.Once
	connectStatusRev int64
	helloStatusRev   int64
}

// wsGoingAwayWriteDeadline bounds how long a 1001 close frame write may block.
const wsGoingAwayWriteDeadline = 250 * time.Millisecond

// closeGoingAway writes a 1001 Going Away close frame (best effort, safe
// alongside the write pump) and then closes the connection.
func (c *runnerConn) closeGoingAway() {
	_ = c.ws.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down"),
		time.Now().Add(wsGoingAwayWriteDeadline),
	)
	c.close()
}

func (c *runnerConn) close() {
	c.closeOnce.Do(func() {
		close(c.doneCh)
		_ = c.ws.Close()
	})
}

// closeWithCode closes doneCh synchronously (so readPump stops before reading any pipelined frame),
// sends a bounded WebSocket Close control frame with the specified RFC 6455 close code, and closes
// the underlying socket so the runner reconnects and replays unacknowledged frames in order.
func (c *runnerConn) closeWithCode(code int, reason string) {
	c.closeOnce.Do(func() {
		close(c.doneCh)
		_ = c.ws.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(wsGoingAwayWriteDeadline),
		)
		_ = c.ws.Close()
	})
}

func (c *runnerConn) enqueue(msg outboundMsg) error {
	select {
	case <-c.doneCh:
		return ErrRunnerNotConnected
	default:
	}
	select {
	case c.sendCh <- msg:
		return nil
	case <-c.doneCh:
		return ErrRunnerNotConnected
	default:
		return ErrRunnerQueueFull
	}
}

type graceEntry struct {
	gen              uint64
	authTokenHash    string
	connectStatusRev int64
	graceOpID        string
	timer            *time.Timer
}

type disconnectingEntry struct {
	gen           uint64
	authTokenHash string
	done          chan struct{}
}

// runLockEntry is a reference-counted per-(envID, runID) mutex evicted when refs reaches 0.
type runLockEntry struct {
	mu   sync.Mutex
	refs int
}

// RunnerGateway accepts authenticated runner WSS connections, enforces per-environment isolation,
// tracks contiguous per-run seq/ack state, and handles generation-fenced disconnect grace windows.
type RunnerGateway struct {
	cfg      RunnerGatewayConfig
	upgrader websocket.Upgrader
	seqs     *seqTracker

	mu               sync.Mutex
	nextConnGen      uint64
	accessSweepEpoch uint64
	conns            map[string]*runnerConn
	envMaxConnGen    map[string]uint64
	probedEnvs       map[string]bool
	graceTimers      map[string]graceEntry
	graceRecoveries  map[string]*time.Timer
	disconnecting      map[string]disconnectingEntry
	suspendingEnvs     map[string]struct{}
	suppressedGraceGen map[string]uint64
	envLocks           map[string]*sync.Mutex
	runLocks           map[envRunKey]*runLockEntry
	closed             bool

	// statusPubMu serializes generation-fenced environment status WS broadcasts (e.g. gen-1
	// degraded vs gen-2 ready) without holding envMu across orchestrator locks (Major #1).
	statusPubMu sync.Mutex

	// Test hook invoked after onGraceExpired releases envMu and before OnDisconnectExpiredRuns
	// and degraded status publication run (nil in production).
	onAfterGraceDBCleanup func(envID string, expiredGen uint64)

	// Test hook invoked in DisconnectAll right after clearing graceTimers and releasing g.mu
	// before acquiring per-env envMu (nil in production, Major #10).
	onAfterDisconnectAllSnapshot func()
}

func NewRunnerGateway(cfg RunnerGatewayConfig) *RunnerGateway {
	if cfg.DisconnectGracePeriod <= 0 {
		cfg.DisconnectGracePeriod = defaultDisconnectGracePeriod
	}
	if cfg.NodeID == "" {
		cfg.NodeID = "local"
	}
	// Seed nextConnGen from a monotonic wall-clock epoch (millisecond << 16, well within signed int64)
	// so connection generations after a pod restart cannot collide with pre-restart persisted attempts.
	initialGen := uint64(time.Now().UnixMilli()) << 16
	return &RunnerGateway{
		cfg:         cfg,
		nextConnGen: initialGen,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  64 * 1024,
			WriteBufferSize: 64 * 1024,
			CheckOrigin:     func(_ *http.Request) bool { return true },
			Error: func(w http.ResponseWriter, r *http.Request, status int, _ error) {
				WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.ws_upgrade.app_error", status)
			},
		},
		seqs:            newSeqTracker(cfg.TerminalSeqTTL, cfg.TerminalSeqMaxEntries),
		conns:           make(map[string]*runnerConn),
		envMaxConnGen:   make(map[string]uint64),
		probedEnvs:      make(map[string]bool),
		graceTimers:        make(map[string]graceEntry),
		graceRecoveries:    make(map[string]*time.Timer),
		disconnecting:      make(map[string]disconnectingEntry),
		suspendingEnvs:     make(map[string]struct{}),
		suppressedGraceGen: make(map[string]uint64),
		envLocks:           make(map[string]*sync.Mutex),
		runLocks:           make(map[envRunKey]*runLockEntry),
	}
}

func (g *RunnerGateway) envMutex(envID string) *sync.Mutex {
	g.mu.Lock()
	defer g.mu.Unlock()
	mu := g.envLocks[envID]
	if mu == nil {
		mu = &sync.Mutex{}
		g.envLocks[envID] = mu
	}
	return mu
}

func (g *RunnerGateway) MarkEnvInventoryProbed(envID string) {
	if envID == "" {
		return
	}
	g.mu.Lock()
	g.probedEnvs[envID] = true
	g.mu.Unlock()
}

func (g *RunnerGateway) HasProbedInventory(envID string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.probedEnvs[envID]
}

// acquireRunLock acquires a reference-counted mutex for an already-authorized (envID, runID)
// and deletes the map entry automatically when the last waiter unlocks.
func (g *RunnerGateway) acquireRunLock(envID, runID string) func() {
	key := envRunKey{envID: envID, runID: runID}
	g.mu.Lock()
	entry := g.runLocks[key]
	if entry == nil {
		entry = &runLockEntry{}
		g.runLocks[key] = entry
	}
	entry.refs++
	g.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		g.mu.Lock()
		entry.refs--
		if entry.refs == 0 && g.runLocks[key] == entry {
			delete(g.runLocks, key)
		}
		g.mu.Unlock()
	}
}

// WithDisconnectedEnv runs fn under the per-environment lifecycle lock ONLY if envID is not currently connected.
// Prevents startup crash recovery from racing with a runner connecting concurrently.
func (g *RunnerGateway) WithDisconnectedEnv(envID string, fn func() error) error {
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	g.mu.Lock()
	_, connected := g.conns[envID]
	g.mu.Unlock()
	if connected {
		return nil
	}
	return fn()
}

// WithCurrentConnGen runs fn under the per-environment lifecycle lock ONLY if envID's current
// connection generation is still expectedGen. Serializes generation-fenced SQL transitions (such
// as orphan run reconciliation) with registerConn on the same pod so a replacement runner cannot
// register and advertise a resumed run between the generation check and the SQL commit.
func (g *RunnerGateway) WithCurrentConnGen(envID string, expectedGen uint64, fn func() (bool, error)) (bool, error) {
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	g.mu.Lock()
	cur := g.conns[envID]
	matches := !g.closed && cur != nil && cur.gen == expectedGen
	g.mu.Unlock()
	if !matches {
		return false, nil
	}
	return fn()
}

// WithEnvConnGen runs fn under the per-environment lifecycle lock passing envID's current
// connection generation (0 if disconnected). Serializes disconnected/connected checks,
// hello/event dispatch registration, and SQL CAS transitions with registerConn on the same pod (Major #5).
func (g *RunnerGateway) WithEnvConnGen(envID string, fn func(curGen uint64) (bool, error)) (bool, error) {
	return g.WithEnvConnGenAndRev(envID, func(curGen uint64, _ int64) (bool, error) {
		return fn(curGen)
	})
}

// WithEnvConnGenAndRev runs fn under the per-environment lifecycle lock passing envID's current
// connection generation (0 if disconnected) and the monotonic PostgreSQL AgentEnvironments.UpdateAt
// revision committed by that connection's runner.hello (Major #3).
func (g *RunnerGateway) WithEnvConnGenAndRev(envID string, fn func(curGen uint64, helloRev int64) (bool, error)) (bool, error) {
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	g.mu.Lock()
	var curGen uint64
	var helloRev int64
	if !g.closed {
		if cur := g.conns[envID]; cur != nil {
			curGen = cur.gen
			helloRev = cur.helloStatusRev
		}
	}
	g.mu.Unlock()
	return fn(curGen, helloRev)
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

// WriteLocalizedAppError writes a standard localized JSON model.AppError using the request locale.
func WriteLocalizedAppError(w http.ResponseWriter, r *http.Request, where, id string, statusCode int) {
	appErr := model.NewAppError(where, id, nil, "", statusCode)
	if r != nil {
		T, _ := i18n.GetTranslationsAndLocaleFromRequest(r)
		if T != nil {
			appErr.Translate(T)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(statusCode)
	_, _ = w.Write([]byte(appErr.ToJSON()))
}

// ServeRunnerWS authenticates both Authorization: Bearer <token> and X-Bettermost-Environment-Id
// before upgrading the connection to WebSocket.
func (g *RunnerGateway) ServeRunnerWS(w http.ResponseWriter, r *http.Request) {
	if g.cfg.IsEnabled != nil && !g.cfg.IsEnabled() {
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.disabled.app_error", http.StatusNotFound)
		return
	}

	rawToken := ExtractBearerToken(r.Header.Get("Authorization"))
	if rawToken == "" {
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.missing_token.app_error", http.StatusUnauthorized)
		return
	}

	headerEnvID := strings.TrimSpace(r.Header.Get("X-Bettermost-Environment-Id"))
	if headerEnvID == "" {
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.missing_env_id.app_error", http.StatusUnauthorized)
		return
	}

	rctx := request.EmptyContext(g.logger())
	env, err := g.cfg.Store.GetEnvironmentByTokenHash(rctx, HashToken(rawToken))
	if err != nil {
		var nf *store.ErrNotFound
		if errors.As(err, &nf) {
			WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.invalid_token.app_error", http.StatusUnauthorized)
			return
		}
		g.logger().Error("Failed to authenticate runner token", mlog.Err(err))
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		return
	}

	if headerEnvID != env.Id {
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.runner_auth.env_mismatch.app_error", http.StatusForbidden)
		return
	}

	if g.cfg.IsUserAllowed != nil && !g.cfg.IsUserAllowed(rctx, env.OwnerUserId) {
		WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.user_access_disabled.app_error", http.StatusForbidden)
		return
	}

	if g.cfg.IsTailscaleEnabled != nil && g.cfg.IsTailscaleEnabled() {
		if g.cfg.TailscaleVerifier == nil {
			g.logger().Error("Tailscale runner transport is enabled but no TailscalePeerVerifier is configured; failing closed")
			WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.tailscale_unavailable.app_error", http.StatusServiceUnavailable)
			return
		}
		peer, tsErr := g.cfg.TailscaleVerifier.VerifyPeer(r.Context(), r.RemoteAddr, env)
		if tsErr != nil {
			g.logger().Warn("Tailscale WhoIs verification rejected runner WebSocket handshake",
				mlog.String("env_id", env.Id),
				mlog.String("remote_addr", r.RemoteAddr),
				mlog.Err(tsErr),
			)
			if errors.Is(tsErr, ErrTailscaleWhoIsUnavailable) {
				WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.tailscale_unavailable.app_error", http.StatusServiceUnavailable)
				return
			}
			WriteLocalizedAppError(w, r, "RunnerGateway.ServeRunnerWS", "api.agent_harness.tailscale_peer_forbidden.app_error", http.StatusForbidden)
			return
		}
		g.logger().Debug("Tailscale WhoIs verified runner peer",
			mlog.String("env_id", env.Id),
			mlog.String("tailscale_node", peer.ComputedName),
		)
	}

	ws, err := g.upgrader.Upgrade(w, r, nil)
	if err != nil {
		g.logger().Warn("Failed to upgrade runner websocket", mlog.String("env_id", env.Id), mlog.Err(err))
		return
	}

	conn := &runnerConn{
		envID:         env.Id,
		ownerUserID:   env.OwnerUserId,
		authTokenHash: env.AuthTokenHash,
		ws:            ws,
		sendCh:        make(chan outboundMsg, runnerSendQueueSize),
		doneCh:        make(chan struct{}),
	}

	if !g.registerConn(conn, env.Status) {
		conn.close()
		return
	}

	go g.writePump(conn)
	g.readPump(conn)
}

func (g *RunnerGateway) registerConn(conn *runnerConn, currentStatus model.AgentEnvironmentStatus) bool {
	// Serialize against onGraceExpired / startup recovery for the same environment.
	emu := g.envMutex(conn.envID)
	emu.Lock()
	defer emu.Unlock()

	var prev *runnerConn
	for {
		g.mu.Lock()
		if g.closed || (g.cfg.IsEnabled != nil && !g.cfg.IsEnabled()) {
			g.mu.Unlock()
			return false
		}
		policyEpoch := g.accessSweepEpoch
		g.mu.Unlock()

		if g.cfg.IsUserAllowed != nil && !g.cfg.IsUserAllowed(store.RequestContextWithMaster(request.EmptyContext(g.logger())), conn.ownerUserID) {
			return false
		}

		g.mu.Lock()
		if g.closed || (g.cfg.IsEnabled != nil && !g.cfg.IsEnabled()) {
			g.mu.Unlock()
			return false
		}
		// If an access policy change or revocation sweep began while we checked IsUserAllowed
		// outside g.mu, re-evaluate IsUserAllowed so no runner can slip past a concurrent sweep.
		if g.accessSweepEpoch != policyEpoch {
			g.mu.Unlock()
			continue
		}
		g.nextConnGen++
		conn.gen = g.nextConnGen
		if conn.gen > g.envMaxConnGen[conn.envID] {
			g.envMaxConnGen[conn.envID] = conn.gen
		}

		if entry, ok := g.graceTimers[conn.envID]; ok {
			entry.timer.Stop()
			delete(g.graceTimers, conn.envID)
		}
		delete(g.suspendingEnvs, conn.envID)
		delete(g.suppressedGraceGen, conn.envID)
		prev = g.conns[conn.envID]
		g.conns[conn.envID] = conn
		g.mu.Unlock()
		break
	}

	if prev != nil {
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), prev.envID, prev.gen)
		}
		prev.close()
	}

	// Claim node ownership immediately on WebSocket registration so a stale disconnect or grace
	// timer on another HA node is fenced right away (before runner.hello even arrives). The claim
	// also stamps the heartbeat so other pods' stale-owner sweeps see the runner as live.
	nextStatus := currentStatus
	if !nextStatus.IsValid() || nextStatus == model.AgentEnvStatusDegraded || nextStatus == model.AgentEnvStatusSuspended {
		nextStatus = model.AgentEnvStatusWaking
	}
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))
	connectRev, err := g.cfg.Store.UpdateEnvironmentStatusReturning(rctx, conn.envID, nextStatus, g.cfg.NodeID, model.GetMillis())
	if err != nil {
		g.logger().Warn("Failed to claim environment node ownership on runner connect", mlog.String("env_id", conn.envID), mlog.Err(err))
	} else if connectRev > 0 {
		g.mu.Lock()
		conn.connectStatusRev = connectRev
		g.mu.Unlock()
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

// NotifyUserAccessChanged bumps the admission epoch under g.mu so any concurrent
// registerConn that checked IsUserAllowed before this point must re-check before inserting.
func (g *RunnerGateway) NotifyUserAccessChanged() {
	g.mu.Lock()
	g.accessSweepEpoch++
	g.mu.Unlock()
}

// BeginAccessSweep atomically bumps the admission epoch and returns a snapshot of connected
// envID -> ownerUserID pairs, providing a linearizable barrier between admission and revocation sweeps.
func (g *RunnerGateway) BeginAccessSweep() map[string]string {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.accessSweepEpoch++
	out := make(map[string]string, len(g.conns))
	for envID, conn := range g.conns {
		out[envID] = conn.ownerUserID
	}
	return out
}

// ConnectedEnvironments returns a snapshot of connected envID -> ownerUserID pairs.
func (g *RunnerGateway) ConnectedEnvironments() map[string]string {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := make(map[string]string, len(g.conns))
	for envID, conn := range g.conns {
		out[envID] = conn.ownerUserID
	}
	return out
}

func (g *RunnerGateway) CurrentConnGen(envID string) uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	if conn := g.conns[envID]; conn != nil {
		return conn.gen
	}
	return 0
}

// SendCommand encodes and enqueues a Server -> Runner protocol message asynchronously.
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
	return conn.enqueue(outboundMsg{data: data})
}

// SendCommandSync encodes a Server -> Runner protocol message and waits for the underlying
// WebSocket WriteMessage result so callers (e.g. approvals and start_turn) know if delivery failed.
func (g *RunnerGateway) SendCommandSync(ctx context.Context, envID string, msgType MessageType, payload any) error {
	_, err := g.SendCommandSyncWithGen(ctx, envID, msgType, payload)
	return err
}

// SendCommandSyncWithGen synchronously writes a Server -> Runner command and returns the connection
// generation that received it. Uses an atomic state machine on outboundMsg so canceled/timed-out
// callers NEVER leave a ghost frame in sendCh that writePump later delivers to the socket.
func (g *RunnerGateway) SendCommandSyncWithGen(ctx context.Context, envID string, msgType MessageType, payload any) (uint64, error) {
	gen, _, err := g.sendCommandSyncInternal(ctx, envID, 0, msgType, payload)
	return gen, err
}

// SendCommandSyncWithGenOutcome synchronously writes a Server -> Runner command and returns both
// the receiving connection generation and structured delivery outcome (pre-write vs uncertain).
func (g *RunnerGateway) SendCommandSyncWithGenOutcome(ctx context.Context, envID string, msgType MessageType, payload any) (uint64, CommandDeliveryOutcome, error) {
	return g.sendCommandSyncInternal(ctx, envID, 0, msgType, payload)
}

// SendCommandSyncForGen synchronously writes a Server -> Runner command ONLY if the environment's
// currently attached runner matches expectedGen (checked and enqueued atomically under g.mu).
func (g *RunnerGateway) SendCommandSyncForGen(ctx context.Context, envID string, expectedGen uint64, msgType MessageType, payload any) error {
	_, err := g.SendCommandSyncForGenWithOutcome(ctx, envID, expectedGen, msgType, payload)
	return err
}

// SendCommandSyncForGenWithOutcome writes a Server -> Runner command fenced to expectedGen and
// returns a structured CommandDeliveryOutcome so callers can safely distinguish definite pre-write
// rejections from uncertain post-write I/O errors.
func (g *RunnerGateway) SendCommandSyncForGenWithOutcome(ctx context.Context, envID string, expectedGen uint64, msgType MessageType, payload any) (CommandDeliveryOutcome, error) {
	if expectedGen == 0 {
		return CommandRejectedPreWrite, ErrRunnerConnChanged
	}
	_, outcome, err := g.sendCommandSyncInternal(ctx, envID, expectedGen, msgType, payload)
	return outcome, err
}

func (g *RunnerGateway) sendCommandSyncInternal(ctx context.Context, envID string, expectedGen uint64, msgType MessageType, payload any) (uint64, CommandDeliveryOutcome, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, CommandRejectedPreWrite, err
	}

	envMsg, err := NewEnvelope(msgType, payload)
	if err != nil {
		return 0, CommandRejectedPreWrite, err
	}
	data, err := json.Marshal(envMsg)
	if err != nil {
		return 0, CommandRejectedPreWrite, fmt.Errorf("marshal envelope: %w", err)
	}

	g.mu.Lock()
	conn := g.conns[envID]
	if conn == nil {
		g.mu.Unlock()
		return 0, CommandRejectedPreWrite, ErrRunnerNotConnected
	}
	if expectedGen != 0 && conn.gen != expectedGen {
		g.mu.Unlock()
		return 0, CommandRejectedPreWrite, ErrRunnerConnChanged
	}
	state := &atomic.Int32{}
	done := make(chan error, 1)
	var writeDeadline time.Time
	if dl, ok := ctx.Deadline(); ok {
		writeDeadline = dl
	}
	enqueueErr := conn.enqueue(outboundMsg{data: data, done: done, state: state, writeDeadline: writeDeadline})
	connGen := conn.gen
	g.mu.Unlock()

	if enqueueErr != nil {
		return 0, CommandRejectedPreWrite, enqueueErr
	}

	timer := time.NewTimer(runnerWriteWait)
	defer timer.Stop()

	waitTrueResult := func() (uint64, CommandDeliveryOutcome, error) {
		writeErr := <-done
		if writeErr == nil {
			return connGen, CommandDelivered, nil
		}
		if errors.Is(writeErr, errPreWriteClosed) {
			return 0, CommandRejectedPreWrite, ErrRunnerNotConnected
		}
		return 0, CommandWriteUncertain, fmt.Errorf("%w: %v", ErrRunnerNotConnected, writeErr)
	}

	select {
	case writeErr := <-done:
		if writeErr == nil {
			return connGen, CommandDelivered, nil
		}
		if errors.Is(writeErr, errPreWriteClosed) {
			return 0, CommandRejectedPreWrite, ErrRunnerNotConnected
		}
		return 0, CommandWriteUncertain, fmt.Errorf("%w: %v", ErrRunnerNotConnected, writeErr)
	case <-ctx.Done():
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, CommandRejectedPreWrite, ctx.Err()
		}
		// writePump already transitioned to outboundStateWriting -> await true write outcome.
		return waitTrueResult()
	case <-timer.C:
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, CommandRejectedPreWrite, ErrRunnerWriteTimeout
		}
		return waitTrueResult()
	case <-conn.doneCh:
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, CommandRejectedPreWrite, ErrRunnerNotConnected
		}
		return waitTrueResult()
	}
}

// CurrentConnGenAndRev returns the active runner connection's generation and helloStatusRev
// under g.mu ONLY (never acquiring envMu) so callers holding a bounded SQL row lock can inspect
// generation/revision strictly in canonical lock order (SQL -> g.mu -> o.mu) (Major #1).
func (g *RunnerGateway) CurrentConnGenAndRev(envID string) (uint64, int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	conn := g.conns[envID]
	if conn == nil {
		return 0, 0
	}
	return conn.gen, conn.helloStatusRev
}

// CloseEnvironment closes any active runner connection for envID (unfenced local helper).
func (g *RunnerGateway) CloseEnvironment(envID string, intentionalSuspend bool) {
	g.closeEnvironmentInternal(envID, intentionalSuspend, "", 0, false)
}

// CloseEnvironmentFenced closes the active runner connection (and any pending disconnect grace timer)
// for envID only if it matches expectedTokenHash (or expectedTokenHash == "" for an unfenced close).
func (g *RunnerGateway) CloseEnvironmentFenced(envID string, intentionalSuspend bool, expectedTokenHash string) bool {
	return g.closeEnvironmentInternal(envID, intentionalSuspend, expectedTokenHash, 0, false)
}

// CloseEnvironmentFencedWithRev closes the active runner connection (and any pending disconnect
// grace timer) for envID only if it matches expectedTokenHash AND its monotonic connection-
// establishment revision (connectStatusRev, or helloStatusRev fallback) is positive and <=
// expectedMaxConnRev. Rejects nonpositive expectedMaxConnRev (<= 0) so revisionless fenced closes
// can never kill a replacement runner (Major #5 & Major #7).
func (g *RunnerGateway) CloseEnvironmentFencedWithRev(envID string, intentionalSuspend bool, expectedTokenHash string, expectedMaxConnRev int64) bool {
	if expectedMaxConnRev <= 0 {
		return false
	}
	return g.closeEnvironmentInternal(envID, intentionalSuspend, expectedTokenHash, expectedMaxConnRev, true)
}

func (g *RunnerGateway) closeEnvironmentInternal(envID string, intentionalSuspend bool, expectedTokenHash string, expectedMaxConnRev int64, requirePositiveRev bool) bool {
	var waitDisconnectCh chan struct{}
	emu := g.envMutex(envID)
	emu.Lock()
	g.mu.Lock()
	conn := g.conns[envID]
	if conn != nil {
		if expectedTokenHash != "" && conn.authTokenHash != "" && conn.authTokenHash != expectedTokenHash {
			g.mu.Unlock()
			emu.Unlock()
			return false
		}
		connRev := conn.connectStatusRev
		if connRev == 0 {
			connRev = conn.helloStatusRev
		}
		if requirePositiveRev && (expectedMaxConnRev <= 0 || connRev <= 0 || connRev > expectedMaxConnRev) {
			g.mu.Unlock()
			emu.Unlock()
			return false
		}
		if !intentionalSuspend {
			// Token rotation (non-suspend close): leave conn in g.conns and hand off synchronously
			// to generation-checked handleDisconnect(conn) so the environment transitions to Degraded
			// in Postgres and arms disconnect grace recovery instead of remaining falsely Ready.
			g.mu.Unlock()
			emu.Unlock()
			g.handleDisconnect(conn)
			return true
		}
		delete(g.conns, envID)
	} else if !intentionalSuspend {
		if disc, ok := g.disconnecting[envID]; ok {
			if expectedTokenHash == "" || disc.authTokenHash == "" || disc.authTokenHash == expectedTokenHash {
				waitDisconnectCh = disc.done
			}
		}
	}
	if entry, ok := g.graceTimers[envID]; ok {
		if expectedTokenHash != "" && entry.authTokenHash != "" && entry.authTokenHash != expectedTokenHash {
			g.mu.Unlock()
			emu.Unlock()
			return false
		}
		if requirePositiveRev && (expectedMaxConnRev <= 0 || entry.connectStatusRev <= 0 || entry.connectStatusRev > expectedMaxConnRev) {
			g.mu.Unlock()
			emu.Unlock()
			return false
		}
		if intentionalSuspend {
			entry.timer.Stop()
			delete(g.graceTimers, envID)
		}
		// For !intentionalSuspend (token rotation), preserve matching disconnect grace recovery
		// already underway so active runs/requests still clean up on grace expiry.
	}
	if intentionalSuspend {
		g.suspendingEnvs[envID] = struct{}{}
	}
	g.mu.Unlock()
	emu.Unlock()

	if waitDisconnectCh != nil {
		// Wait for an already-running disconnect on this env to finish persisting Degraded
		// so a concurrent token rotation never reloads stale pre-disconnect Ready metadata.
		<-waitDisconnectCh
	}

	if conn != nil {
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
		}
		conn.close()
	}
	return true
}

// DisconnectAll closes all currently connected runners without permanently shutting down the gateway.
// Serializes connection removal under each environment's envMu (after snapshotting under g.mu) so
// DisconnectAll never races with WithCurrentConnGen during bounded approval publication (Major #6),
// AND marks every snapshotted generation as grace-suppressed before releasing g.mu so a concurrent
// natural disconnect can NEVER arm a surviving grace timer after timers are cleared (Major #10).
func (g *RunnerGateway) DisconnectAll() {
	type targetConn struct {
		envID string
		gen   uint64
	}
	g.mu.Lock()
	for id, entry := range g.graceTimers {
		entry.timer.Stop()
		delete(g.graceTimers, id)
	}
	targets := make([]targetConn, 0, len(g.conns))
	for id, conn := range g.conns {
		targets = append(targets, targetConn{envID: id, gen: conn.gen})
		if conn.gen > g.suppressedGraceGen[id] {
			g.suppressedGraceGen[id] = conn.gen
		}
	}
	hook := g.onAfterDisconnectAllSnapshot
	g.mu.Unlock()

	if hook != nil {
		hook()
	}

	removed := make([]*runnerConn, 0, len(targets))
	for _, target := range targets {
		emu := g.envMutex(target.envID)
		emu.Lock()
		g.mu.Lock()
		cur := g.conns[target.envID]
		if cur != nil && cur.gen == target.gen {
			g.suspendingEnvs[target.envID] = struct{}{}
			delete(g.conns, target.envID)
			removed = append(removed, cur)
		}
		// Always stop any grace timer belonging to target.gen (or older) even if cur already disconnected.
		if entry, ok := g.graceTimers[target.envID]; ok && entry.gen <= target.gen {
			entry.timer.Stop()
			delete(g.graceTimers, target.envID)
		}
		if g.suppressedGraceGen[target.envID] == target.gen {
			delete(g.suppressedGraceGen, target.envID)
		}
		g.mu.Unlock()
		emu.Unlock()
	}

	for _, conn := range removed {
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
		}
		conn.close()
	}
}

// Shutdown permanently stops all grace timers, committed-op recoveries, and runner connections cleanly.
// Serializes connection removal under each environment's envMu (after snapshotting under g.mu) so
// Shutdown never races with WithCurrentConnGen during bounded approval publication (Major #6).
func (g *RunnerGateway) Shutdown() {
	type targetConn struct {
		envID string
		gen   uint64
	}
	g.mu.Lock()
	g.closed = true
	for id, entry := range g.graceTimers {
		entry.timer.Stop()
		delete(g.graceTimers, id)
	}
	for opID, timer := range g.graceRecoveries {
		if timer != nil {
			timer.Stop()
		}
		delete(g.graceRecoveries, opID)
	}
	targets := make([]targetConn, 0, len(g.conns))
	for id, conn := range g.conns {
		targets = append(targets, targetConn{envID: id, gen: conn.gen})
		if conn.gen > g.suppressedGraceGen[id] {
			g.suppressedGraceGen[id] = conn.gen
		}
	}
	g.mu.Unlock()

	removed := make([]*runnerConn, 0, len(targets))
	for _, target := range targets {
		emu := g.envMutex(target.envID)
		emu.Lock()
		g.mu.Lock()
		cur := g.conns[target.envID]
		if cur != nil && cur.gen == target.gen {
			delete(g.conns, target.envID)
			removed = append(removed, cur)
		}
		if entry, ok := g.graceTimers[target.envID]; ok && entry.gen <= target.gen {
			entry.timer.Stop()
			delete(g.graceTimers, target.envID)
		}
		g.mu.Unlock()
		emu.Unlock()
	}

	// Send 1001 close frames concurrently so slow/blocked runner sockets share one 250 ms
	// deadline budget instead of serializing during pod teardown.
	var wg sync.WaitGroup
	for _, conn := range removed {
		wg.Go(conn.closeGoingAway)
	}
	wg.Wait()
}

// retireConnIfCurrent drops a connection that has lost DB ownership (reclaimed or taken over by
// another pod) without clearing DB ownership or starting a grace timer. Closing the socket makes
// the runner reconnect and re-acquire ownership cleanly through registerConn.
func (g *RunnerGateway) retireConnIfCurrent(conn *runnerConn) {
	emu := g.envMutex(conn.envID)
	emu.Lock()
	g.mu.Lock()
	cur := g.conns[conn.envID]
	if cur != conn || cur.gen != conn.gen {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	delete(g.conns, conn.envID)
	g.mu.Unlock()
	emu.Unlock()

	if g.cfg.OnRunnerDisconnect != nil {
		g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
	}
	conn.close()
}

func (g *RunnerGateway) writePump(conn *runnerConn) {
	ticker := time.NewTicker(runnerPingPeriod)
	defer func() {
		ticker.Stop()
		conn.close()
		// Fail any remaining non-aborted synchronous waiters still sitting in sendCh (never written).
		for {
			select {
			case msg := <-conn.sendCh:
				if msg.state != nil && !msg.state.CompareAndSwap(outboundStatePending, outboundStateWriting) {
					continue
				}
				if msg.done != nil {
					msg.done <- errPreWriteClosed
				}
			default:
				return
			}
		}
	}()

	for {
		select {
		case msg := <-conn.sendCh:
			if msg.state != nil && !msg.state.CompareAndSwap(outboundStatePending, outboundStateWriting) {
				continue // Caller canceled/timed out before write started; never write to socket.
			}
			deadline := time.Now().Add(runnerWriteWait)
			if !msg.writeDeadline.IsZero() && msg.writeDeadline.Before(deadline) {
				deadline = msg.writeDeadline
			}
			_ = conn.ws.SetWriteDeadline(deadline)
			err := conn.ws.WriteMessage(websocket.TextMessage, msg.data)
			if msg.done != nil {
				msg.done <- err
			}
			if err != nil {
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
		select {
		case <-conn.doneCh:
			return
		default:
		}
		_, data, err := conn.ws.ReadMessage()
		if err != nil {
			return
		}
		select {
		case <-conn.doneCh:
			return
		default:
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
		case MsgRunnerProviderAuthProgress:
			g.handleProviderAuthProgress(conn, &envMsg)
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
	_ = conn.enqueue(outboundMsg{data: data})
}

func (g *RunnerGateway) verifyRunOwnedByEnv(rctx request.CTX, envID, runID, expectedThreadID string) (*model.AgentRun, *model.AgentThread, bool, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	run, err := g.cfg.Store.GetRun(masterCtx, runID)
	if err != nil {
		if _, ok := errors.AsType[*store.ErrNotFound](err); ok {
			return nil, nil, false, nil
		}
		return nil, nil, false, err
	}
	if expectedThreadID != "" && run.AgentThreadId != expectedThreadID {
		return nil, nil, false, nil
	}
	thread, err := g.cfg.Store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil {
		if _, ok := errors.AsType[*store.ErrNotFound](err); ok {
			return nil, nil, false, nil
		}
		return nil, nil, false, err
	}
	if thread.EnvironmentId != envID {
		return nil, nil, false, nil
	}
	return run, thread, true, nil
}

func (g *RunnerGateway) handleProviderAuthProgress(conn *runnerConn, envMsg *Envelope) {
	if !g.isCurrentConn(conn) {
		return
	}
	var payload RunnerProviderAuthProgressPayload
	if err := json.Unmarshal(envMsg.Payload, &payload); err != nil {
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "invalid provider_auth.progress payload"})
		return
	}
	if g.cfg.OnProviderAuthProgress != nil {
		g.cfg.OnProviderAuthProgress(context.Background(), conn.envID, conn.gen, &payload)
	}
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
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	// Serialize runner.hello status write with disconnect/close under the per-environment lifecycle
	// mutex AND fence the SQL update on both connectednodeid and auth_token_hash so an in-flight
	// hello can NEVER overwrite a token-rotated degraded environment back to ready.
	emu := g.envMutex(conn.envID)
	emu.Lock()
	if !g.isCurrentConn(conn) {
		emu.Unlock()
		return
	}
	prevEnv, prevEnvErr := g.cfg.Store.GetEnvironment(rctx, conn.envID)
	if prevEnvErr == nil && prevEnv != nil && conn.authTokenHash != "" &&
		prevEnv.AuthTokenHash != "" && prevEnv.AuthTokenHash != conn.authTokenHash {
		emu.Unlock()
		g.logger().Warn("Runner auth token rotated before runner.hello; closing revoked runner connection",
			mlog.String("env_id", conn.envID),
			mlog.String("node_id", g.cfg.NodeID),
		)
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "auth token rotated"})
		conn.close()
		return
	}
	updated, readyRev, err := g.cfg.Store.UpdateEnvironmentStatusIfNodeAndTokenMatch(
		rctx,
		conn.envID,
		g.cfg.NodeID,
		conn.authTokenHash,
		model.AgentEnvStatusReady,
		now,
	)
	if err == nil && updated {
		g.mu.Lock()
		if cur := g.conns[conn.envID]; cur == conn && cur.gen == conn.gen {
			conn.helloStatusRev = readyRev
		}
		g.mu.Unlock()
	}
	emu.Unlock()
	if err != nil {
		g.logger().Error("Failed to mark environment ready on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to update environment status"})
		return
	}
	if !updated {
		if conn.authTokenHash != "" {
			if curEnv, gErr := g.cfg.Store.GetEnvironment(rctx, conn.envID); gErr == nil && curEnv != nil &&
				curEnv.ConnectedNodeId == g.cfg.NodeID && curEnv.AuthTokenHash != "" && curEnv.AuthTokenHash != conn.authTokenHash {
				g.logger().Warn("Runner auth token rotated during runner.hello; closing revoked runner connection",
					mlog.String("env_id", conn.envID),
					mlog.String("node_id", g.cfg.NodeID),
				)
				g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "auth token rotated"})
				conn.close()
				return
			}
		}
		g.logger().Warn("Environment ownership lost before runner.hello; retiring stale runner connection",
			mlog.String("env_id", conn.envID),
			mlog.String("node_id", g.cfg.NodeID),
		)
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "environment ownership lost"})
		g.retireConnIfCurrent(conn)
		return
	}
	// Reset idle timer when an environment first connects or transitions into ready from a non-ready state
	// (e.g. provisioning/waking/suspended) so IdleReaper does not immediately suspend a freshly started runner.
	if prevEnvErr == nil && prevEnv != nil && (prevEnv.LastActivityAt == 0 || prevEnv.Status != model.AgentEnvStatusReady) {
		if touchErr := g.cfg.Store.TouchEnvironmentActivity(rctx, conn.envID, now); touchErr != nil {
			g.logger().Warn("Failed to touch environment activity on runner.hello",
				mlog.String("env_id", conn.envID),
				mlog.Err(touchErr),
			)
		}
	}

	effectiveWorkspaceRoot := ""
	if env := prevEnv; prevEnvErr == nil && env != nil {
		effectiveWorkspaceRoot = strings.TrimSpace(env.WorkspaceRoot)
		if !isManagedProvisionerKind(env.ProvisionerKind) {
			if reportedRoot, ok := validateReportedExternalWorkspaceRoot(hello.WorkspaceRoot); ok {
				if shouldAdoptReportedWorkspaceRoot(effectiveWorkspaceRoot, reportedRoot) {
					if wsErr := g.cfg.Store.UpdateEnvironmentWorkspaceRoot(rctx, conn.envID, reportedRoot, now); wsErr != nil {
						g.logger().Warn("Failed to persist reported external workspace_root on runner.hello",
							mlog.String("env_id", conn.envID),
							mlog.Err(wsErr),
						)
					} else {
						effectiveWorkspaceRoot = reportedRoot
					}
				}
			}
		}
	}

	if hello.Providers != nil {
		if err := g.cfg.Store.UpsertProviderInstancesForEnv(rctx, conn.envID, hello.Providers); err != nil {
			g.logger().Error("Failed to upsert provider instances on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to persist providers"})
			return
		}
		g.MarkEnvInventoryProbed(conn.envID)
	}

	// Build acked_runs replay cursors strictly after verifying environment ownership of each run.
	// Track advertisedActiveRunsComplete (runner capability) separately from reconcileEligible
	// (downgraded to false on any transient DB lookup error) so a transient GetRun error suppresses
	// orphan reconciliation WITHOUT granting a modern replacement runner the legacy approval exception.
	nowTime := time.Now()
	ackedRuns := make([]AckedRunCursor, 0, len(hello.ActiveRuns))
	activeRunSet := make(map[string]struct{}, len(hello.ActiveRuns))
	advertisedActiveRunsComplete := hello.ActiveRunsComplete
	reconcileEligible := hello.ActiveRunsComplete
	for _, ar := range hello.ActiveRuns {
		if ar.RunID == "" {
			continue
		}
		run, _, owned, verifyErr := g.verifyRunOwnedByEnv(rctx, conn.envID, ar.RunID, "")
		if verifyErr != nil {
			g.logger().Warn("Transient error verifying run in runner.hello.active_runs; suppressing orphan reconciliation",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", ar.RunID),
				mlog.Err(verifyErr),
			)
			reconcileEligible = false
			continue
		}
		if !owned {
			g.logger().Warn("Rejected unauthorized run in runner.hello.active_runs",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", ar.RunID),
			)
			continue
		}
		activeRunSet[ar.RunID] = struct{}{}
		cachedSeq, hasCached, _ := g.seqs.get(conn.envID, ar.RunID, nowTime)
		if run.Status.IsTerminal() {
			termSeq := max(cachedSeq, ar.LastSeq)
			g.seqs.record(conn.envID, ar.RunID, termSeq, true, nowTime)
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: termSeq})
			continue
		}
		// Merge cached local cursor and runner-reported acknowledged cursor monotonically so both
		// cold-pod failover (A->B) and return-to-prior-pod failover (A->B->A) advance cleanly
		// without stalling on an older cached seq.
		seedSeq := cachedSeq
		if ar.LastAckedSeq > 0 {
			runnerAcked := ar.LastAckedSeq
			if ar.LastSeq > 0 && runnerAcked > ar.LastSeq {
				runnerAcked = ar.LastSeq
			}
			if runnerAcked > seedSeq {
				seedSeq = runnerAcked
			}
		}
		if hasCached || seedSeq > 0 {
			g.seqs.record(conn.envID, ar.RunID, seedSeq, false, nowTime)
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: seedSeq})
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
	// Attach the exact status revision committed by THIS runner.hello UPDATE ... RETURNING updateat
	// (NEVER re-read GetEnvironment separately, which could borrow a later pod's revision, Major #2).
	g.publishEnvStatusForGen(conn.gen, conn.ownerUserID, conn.envID, model.AgentEnvStatusReady, now, providers, effectiveWorkspaceRoot, readyRev)

	g.mu.Lock()
	onReadyInfo := g.cfg.OnRunnerReadyWithInfo
	onReady := g.cfg.OnRunnerReady
	g.mu.Unlock()
	if g.isCurrentConn(conn) {
		if onReadyInfo != nil {
			onReadyInfo(context.Background(), conn.envID, conn.gen, activeRunSet, advertisedActiveRunsComplete, reconcileEligible)
		} else if onReady != nil {
			onReady(context.Background(), conn.envID, conn.gen, activeRunSet)
		}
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
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	// Serialize heartbeat DB status writes with disconnect/close under the per-environment lifecycle
	// mutex AND fence the SQL update on both connectednodeid and auth_token_hash so an in-flight
	// heartbeat can NEVER flip a token-rotated/degraded environment back to ready.
	emu := g.envMutex(conn.envID)
	emu.Lock()
	if !g.isCurrentConn(conn) {
		emu.Unlock()
		return
	}
	if conn.authTokenHash != "" {
		if env, getErr := g.cfg.Store.GetEnvironment(rctx, conn.envID); getErr == nil && env != nil {
			if env.AuthTokenHash != "" && env.AuthTokenHash != conn.authTokenHash {
				emu.Unlock()
				g.logger().Warn("Runner auth token rotated; closing revoked runner connection for disconnect recovery",
					mlog.String("env_id", conn.envID),
					mlog.String("node_id", g.cfg.NodeID),
				)
				// Close without deleting g.conns first so readPump's deferred handleDisconnect(conn)
				// runs its generation-checked disconnect recovery (degrading env + grace timer) without
				// ever touching a newer replacement connection.
				conn.close()
				return
			}
		}
	}
	updated, _, err := g.cfg.Store.UpdateEnvironmentStatusIfNodeAndTokenMatch(
		rctx,
		conn.envID,
		g.cfg.NodeID,
		conn.authTokenHash,
		model.AgentEnvStatusReady,
		now,
	)
	emu.Unlock()

	if err != nil {
		g.logger().Warn("Failed to update environment heartbeat", mlog.String("env_id", conn.envID), mlog.Err(err))
		return
	}
	if !updated {
		// Distinguish token rotation (close socket so handleDisconnect marks degraded) from
		// cross-pod ownership takeover (retire connection without degrading the new owner).
		if conn.authTokenHash != "" {
			if env, getErr := g.cfg.Store.GetEnvironment(rctx, conn.envID); getErr == nil && env != nil &&
				env.ConnectedNodeId == g.cfg.NodeID && env.AuthTokenHash != "" && env.AuthTokenHash != conn.authTokenHash {
				g.logger().Warn("Runner auth token rotated during heartbeat; closing revoked runner connection for disconnect recovery",
					mlog.String("env_id", conn.envID),
					mlog.String("node_id", g.cfg.NodeID),
				)
				conn.close()
				return
			}
		}
		g.logger().Warn("Environment ownership lost before runner.heartbeat; retiring stale runner connection",
			mlog.String("env_id", conn.envID),
			mlog.String("node_id", g.cfg.NodeID),
		)
		g.retireConnIfCurrent(conn)
		return
	}

	g.mu.Lock()
	onHBWithGen := g.cfg.OnHeartbeatWithGen
	onHB := g.cfg.OnHeartbeat
	g.mu.Unlock()
	if g.isCurrentConn(conn) {
		if onHBWithGen != nil {
			onHBWithGen(context.Background(), conn.envID, conn.gen, &hb)
		} else if onHB != nil {
			onHB(context.Background(), conn.envID, &hb)
		}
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

		// Verify run/thread ownership BEFORE allocating any per-run lock entry!
		// On a transient DB lookup error, close the connection so the runner reconnects and
		// replays unacknowledged frames in strict order via hello instead of stalling on this
		// socket or skipping ahead to a pipelined seq+1.
		if _, _, owned, verifyErr := g.verifyRunOwnedByEnv(rctx, conn.envID, evt.RunID, evt.ThreadID); verifyErr != nil {
			g.logger().Warn("Transient error verifying run-scoped runner.event ownership; closing connection for ordered reconnect replay",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.Err(verifyErr),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "temporary lookup error"})
			conn.closeWithCode(websocket.CloseTryAgainLater, "temporary lookup error")
			return
		} else if !owned {
			g.logger().Warn("Rejected unauthorized run-scoped runner.event",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.String("thread_id", evt.ThreadID),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "unauthorized run"})
			return
		}

		unlockRun := g.acquireRunLock(conn.envID, evt.RunID)
		defer unlockRun()

		// Re-check connection generation AFTER acquiring run lock so superseded sockets cannot project or ACK!
		if !g.isCurrentConn(conn) {
			return
		}

		// Re-read fresh run under run lock.
		run, _, owned, verifyErr := g.verifyRunOwnedByEnv(rctx, conn.envID, evt.RunID, evt.ThreadID)
		if verifyErr != nil {
			g.logger().Warn("Transient error re-verifying run-scoped runner.event ownership; closing connection for ordered reconnect replay",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.Err(verifyErr),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "temporary lookup error"})
			conn.closeWithCode(websocket.CloseTryAgainLater, "temporary lookup error")
			return
		}
		if !owned {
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

		// Fallback to Postgres (master read from verifyRunOwnedByEnv): a run is only marked terminal
		// after all post/turn-item/thread persistence has succeeded, so any terminal run is complete.
		if run.Status.IsTerminal() {
			g.seqs.record(conn.envID, evt.RunID, envMsg.Seq, true, nowTime)
			g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, AckSeq: envMsg.Seq, RefID: envMsg.ID})
			return
		}

		// Enforce strict contiguous seq progression so a later frame cannot skip a failed earlier seq.
		// On a cold HA pod that has never seen any event for an already-started run (e.g., an older
		// runner that did not report last_acked_seq in hello.active_runs after failover), adopt and
		// persist the first resumed event's predecessor baseline ONCE before invoking the handler so
		// if that event fails processing, a subsequent seq+1 is rejected rather than silently skipping it.
		if !found && run.Status != model.AgentRunStatusQueued {
			if envMsg.Seq > 1 {
				lastAcked = envMsg.Seq - 1
			}
			g.seqs.record(conn.envID, evt.RunID, lastAcked, false, nowTime)
		}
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
		thread, err := g.cfg.Store.GetThread(store.RequestContextWithMaster(rctx), evt.ThreadID)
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
	onEventWithGen := g.cfg.OnEventWithGen
	onEvent := g.cfg.OnEvent
	g.mu.Unlock()

	if onEventWithGen != nil || onEvent != nil {
		var eventErr error
		if onEventWithGen != nil {
			eventErr = onEventWithGen(context.Background(), conn.envID, conn.gen, &evt, envMsg.Seq)
		} else {
			eventErr = onEvent(context.Background(), conn.envID, &evt, envMsg.Seq)
		}
		if eventErr != nil {
			if errors.Is(eventErr, ErrTransientRunnerEvent) {
				g.logger().Warn("Transient runner event lookup failure; closing connection for ordered reconnect replay",
					mlog.String("env_id", conn.envID),
					mlog.String("run_id", evt.RunID),
					mlog.String("kind", string(evt.Kind)),
					mlog.Err(eventErr),
				)
				g.sendAck(conn, ServerAckPayload{RunID: evt.RunID, RefID: envMsg.ID, Error: "temporary lookup error"})
				conn.closeWithCode(websocket.CloseTryAgainLater, "temporary event lookup error")
				return
			}
			g.logger().Warn("Runner event handler failed; withholding positive ACK",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.String("kind", string(evt.Kind)),
				mlog.Err(eventErr),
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

	// Serialize connection removal with WithCurrentConnGen / registerConn under the per-environment
	// lifecycle mutex (envMu -> g.mu), releasing envMu BEFORE invoking any disconnect callback so
	// WithCurrentConnGen keeps its selected generation stable throughout bounded publication (Major #6).
	emu := g.envMutex(conn.envID)
	emu.Lock()
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	if cur := g.conns[conn.envID]; cur != conn || cur.gen != conn.gen {
		// If another goroutine (e.g. readPump) already won disconnect ownership for this exact
		// connection generation, await its Degraded transition so synchronous callers (token
		// rotation) never observe stale Ready metadata.
		var waitCh chan struct{}
		if disc, ok := g.disconnecting[conn.envID]; ok && disc.gen == conn.gen {
			waitCh = disc.done
		}
		g.mu.Unlock()
		emu.Unlock()
		if waitCh != nil {
			<-waitCh
		}
		return
	}
	delete(g.conns, conn.envID)

	_, intentional := g.suspendingEnvs[conn.envID]
	suppressed := g.closed || g.suppressedGraceGen[conn.envID] >= conn.gen
	if intentional || suppressed {
		delete(g.suspendingEnvs, conn.envID)
		if g.suppressedGraceGen[conn.envID] == conn.gen {
			delete(g.suppressedGraceGen, conn.envID)
		}
		wasClosed := g.closed
		onDisconnect := g.cfg.OnRunnerDisconnect
		envID := conn.envID
		removedGen := conn.gen
		g.mu.Unlock()
		emu.Unlock()
		// Whichever path actually removes the connection under envMu owns invoking
		// OnRunnerDisconnect once (skipping only during permanent Shutdown) (Minor #12).
		if !wasClosed && onDisconnect != nil {
			onDisconnect(context.Background(), envID, removedGen)
		}
		return
	}

	envID := conn.envID
	ownerUserID := conn.ownerUserID
	expectedGen := conn.gen
	connRev := conn.connectStatusRev
	if connRev == 0 {
		connRev = conn.helloStatusRev
	}
	grace := g.cfg.DisconnectGracePeriod
	onDisconnect := g.cfg.OnRunnerDisconnect
	doneCh := make(chan struct{})
	g.disconnecting[envID] = disconnectingEntry{
		gen:           expectedGen,
		authTokenHash: conn.authTokenHash,
		done:          doneCh,
	}
	graceOpID := model.NewId()
	timer := time.AfterFunc(grace, func() {
		g.onGraceExpired(envID, ownerUserID, expectedGen)
	})
	g.graceTimers[envID] = graceEntry{
		gen:              expectedGen,
		authTokenHash:    conn.authTokenHash,
		connectStatusRev: connRev,
		graceOpID:        graceOpID,
		timer:            timer,
	}
	g.mu.Unlock()
	emu.Unlock()

	defer func() {
		g.mu.Lock()
		if cur, ok := g.disconnecting[envID]; ok && cur.gen == expectedGen {
			delete(g.disconnecting, envID)
		}
		g.mu.Unlock()
		close(doneCh)
	}()

	if onDisconnect != nil {
		onDisconnect(context.Background(), envID, expectedGen)
	}

	// Verify under env lifecycle lock that no newer connection arrived before marking degraded.
	// Keep connectednodeid == g.cfg.NodeID during the grace window so if this server crashes before
	// grace expires, startup recovery still finds and cleans up orphaned active runs!
	emu.Lock()
	g.mu.Lock()
	_, reconnected := g.conns[envID]
	g.mu.Unlock()
	if reconnected {
		emu.Unlock()
		return
	}

	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))
	// SQL-fenced by connectednodeid == g.cfg.NodeID so a stale disconnect on node A can NEVER
	// overwrite node B's ownership after node B already accepted the runner!
	updated, degradedRev, err := g.cfg.Store.UpdateEnvironmentStatusIfNodeMatches(rctx, envID, g.cfg.NodeID, model.AgentEnvStatusDegraded, 0)
	if err != nil {
		emu.Unlock()
		g.logger().Warn("Failed to transition disconnected environment to degraded", mlog.String("env_id", envID), mlog.Err(err))
		return
	}
	if !updated {
		// Another HA node already owns this environment: cancel our grace timer and do not emit stale degraded status.
		g.mu.Lock()
		if entry, ok := g.graceTimers[envID]; ok && entry.gen == expectedGen {
			entry.timer.Stop()
			delete(g.graceTimers, envID)
		}
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	emu.Unlock()
	g.publishEnvStatusForGen(expectedGen, ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil, "", degradedRev)
}

func (g *RunnerGateway) rescheduleGraceRetry(envID, ownerUserID string, expectedGen uint64, authTokenHash, graceOpID string) {
	retryDelay := g.cfg.DisconnectGracePeriod
	if retryDelay <= 0 || retryDelay > 5*time.Second {
		retryDelay = 5 * time.Second
	}
	if retryDelay < 25*time.Millisecond {
		retryDelay = 25 * time.Millisecond
	}

	// Schedule committed-operation recovery on an independent map (g.graceRecoveries) keyed by
	// graceOpID so a subsequent reconnect on this pod (which cancels g.graceTimers[envID]) NEVER
	// kills recovery of an already-committed grace expiry whose COMMIT reply was lost (Major #1).
	g.scheduleGraceRecovery(envID, ownerUserID, expectedGen, graceOpID, retryDelay)
}

func (g *RunnerGateway) scheduleGraceRecovery(envID, ownerUserID string, expectedGen uint64, graceOpID string, delay time.Duration) {
	if graceOpID == "" {
		return
	}
	if delay <= 0 {
		delay = 25 * time.Millisecond
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return
	}
	if prev, ok := g.graceRecoveries[graceOpID]; ok && prev != nil {
		prev.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		g.runGraceRecovery(envID, ownerUserID, expectedGen, graceOpID, delay, func() *time.Timer { return timer })
	})
	g.graceRecoveries[graceOpID] = timer
}

func (g *RunnerGateway) runGraceRecovery(envID, ownerUserID string, expectedGen uint64, graceOpID string, prevDelay time.Duration, selfFn func() *time.Timer) {
	emu := g.envMutex(envID)
	emu.Lock()

	g.mu.Lock()
	if g.graceRecoveries[graceOpID] == selfFn() {
		delete(g.graceRecoveries, graceOpID)
	}
	if g.closed {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	reconnected := g.conns[envID] != nil || g.envMaxConnGen[envID] > expectedGen
	onExpiredRuns := g.cfg.OnDisconnectExpiredRuns
	onExpiredGen := g.cfg.OnDisconnectExpiredGen
	onExpired := g.cfg.OnDisconnectExpired
	afterDBHook := g.onAfterGraceDBCleanup
	g.mu.Unlock()

	marker := model.EncodePostRepairMarkerWithOpAndOwner("runner_disconnected", graceOpID, g.cfg.NodeID)
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	if reconnected {
		// The runner already reconnected on a newer generation (cancelling g.graceTimers[envID]).
		// Release envMu immediately so we NEVER interfere with the live connection or its runs,
		// and perform a read-only recovery lookup strictly for runs already committed with this
		// exact graceOpID marker so warm streams for those interrupted runs are still flushed (Major #1).
		emu.Unlock()
		matched, err := g.findCommittedGraceRunsByMarker(rctx, marker)
		if err != nil {
			g.logger().Warn("Failed read-only grace recovery lookup after reconnect; retrying",
				mlog.String("env_id", envID),
				mlog.String("grace_op_id", graceOpID),
				mlog.Err(err),
			)
			nextDelay := min(prevDelay*2, 2*time.Second)
			g.scheduleGraceRecovery(envID, ownerUserID, expectedGen, graceOpID, nextDelay)
			return
		}
		if len(matched) == 0 {
			return
		}
		if onExpiredRuns != nil {
			onExpiredRuns(context.Background(), envID, expectedGen, matched)
		} else if onExpiredGen != nil {
			onExpiredGen(context.Background(), envID, expectedGen)
		} else if onExpired != nil {
			onExpired(context.Background(), envID)
		}
		return
	}

	now := model.GetMillis()
	res, err := g.cfg.Store.ExpireDisconnectedEnvironmentForNode(
		rctx,
		envID,
		g.cfg.NodeID,
		marker,
		sanitizeRunErrorMessage("runner_disconnected"),
		now,
	)
	if err != nil {
		g.logger().Warn("Failed atomic disconnect-timeout recovery retry; rescheduling",
			mlog.String("env_id", envID),
			mlog.String("grace_op_id", graceOpID),
			mlog.Err(err),
		)
		nextDelay := min(prevDelay*2, 2*time.Second)
		g.scheduleGraceRecovery(envID, ownerUserID, expectedGen, graceOpID, nextDelay)
		emu.Unlock()
		return
	}
	if res == nil || !res.Cleared {
		emu.Unlock()
		return
	}

	g.seqs.markEnvActiveTerminal(envID, time.Now())
	emu.Unlock()

	if afterDBHook != nil {
		afterDBHook(envID, expectedGen)
	}

	if onExpiredRuns != nil {
		onExpiredRuns(context.Background(), envID, expectedGen, res.InterruptedRuns)
	} else if onExpiredGen != nil {
		onExpiredGen(context.Background(), envID, expectedGen)
	} else if onExpired != nil {
		onExpired(context.Background(), envID)
	}

	g.publishEnvStatusForGen(expectedGen, ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil, "", res.StatusRevision)
}

func (g *RunnerGateway) findCommittedGraceRunsByMarker(rctx request.CTX, exactMarker string) ([]*model.AgentRun, error) {
	if g.cfg.Store == nil || exactMarker == "" {
		return nil, nil
	}
	const batchSize = 200
	var (
		matched          []*model.AgentRun
		afterCompletedAt int64
		afterID          string
	)
	for range 20 {
		runs, err := g.cfg.Store.ListRunsPendingPostFinalization(rctx, model.AgentRunPostRepairMarkerPrefix, afterCompletedAt, afterID, batchSize)
		if err != nil {
			return nil, err
		}
		for _, r := range runs {
			if r == nil {
				continue
			}
			afterCompletedAt = r.CompletedAt
			afterID = r.Id
			if r.PostRepairRawCode == exactMarker {
				matched = append(matched, r)
			}
		}
		if len(runs) < batchSize {
			break
		}
	}
	return matched, nil
}

func (g *RunnerGateway) onGraceExpired(envID, ownerUserID string, expectedGen uint64) {
	// Hold per-environment lifecycle lock across DB cleanup ONLY so registerConn cannot race
	// and start new runs while old grace cleanup runs SQL-fenced InterruptAllActiveRunsForNode.
	// Release emu BEFORE invoking OnDisconnectExpired (which acquires o.lockRun) to eliminate
	// any ABBA lock-order inversion with cancelRunLocallyLocked (lockRun -> envMu, Major #1).
	emu := g.envMutex(envID)
	emu.Lock()

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	entry, ok := g.graceTimers[envID]
	if !ok || entry.gen != expectedGen {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	delete(g.graceTimers, envID)
	if _, reconnected := g.conns[envID]; reconnected {
		g.mu.Unlock()
		emu.Unlock()
		return
	}
	onExpiredRuns := g.cfg.OnDisconnectExpiredRuns
	onExpiredGen := g.cfg.OnDisconnectExpiredGen
	onExpired := g.cfg.OnDisconnectExpired
	afterDBHook := g.onAfterGraceDBCleanup
	g.mu.Unlock()

	now := model.GetMillis()
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	// Single atomic, bounded PostgreSQL transaction: locks AgentEnvironments FOR UPDATE, verifies
	// ConnectedNodeId == g.cfg.NodeID, interrupts ONLY still-active runs via UPDATE ... RETURNING,
	// expires pending/undelivered requests, and clears ConnectedNodeId + sets status='degraded'
	// with a monotonic UpdateAt status_revision. Because all 4 steps commit or roll back atomically,
	// a run that completed just before cleanup is NEVER returned in InterruptedRuns and retry after
	// rollback never loses interrupted run IDs (Majors #1, #2, #4).
	graceOpID := entry.graceOpID
	if graceOpID == "" {
		graceOpID = model.NewId()
	}
	res, err := g.cfg.Store.ExpireDisconnectedEnvironmentForNode(
		rctx,
		envID,
		g.cfg.NodeID,
		model.EncodePostRepairMarkerWithOpAndOwner("runner_disconnected", graceOpID, g.cfg.NodeID),
		sanitizeRunErrorMessage("runner_disconnected"),
		now,
	)
	if err != nil {
		g.logger().Warn("Failed atomic disconnect-timeout cleanup; retrying", mlog.String("env_id", envID), mlog.Err(err))
		g.rescheduleGraceRetry(envID, ownerUserID, expectedGen, entry.authTokenHash, graceOpID)
		emu.Unlock()
		return
	}
	if res == nil || !res.Cleared {
		// Another HA node already claimed this environment; do not mark cursors terminal or emit stale events.
		emu.Unlock()
		return
	}

	g.seqs.markEnvActiveTerminal(envID, time.Now())
	// Release envMu BEFORE invoking orchestrator callbacks (which acquire o.lockRun) or publishing!
	emu.Unlock()

	if afterDBHook != nil {
		afterDBHook(envID, expectedGen)
	}

	if onExpiredRuns != nil {
		onExpiredRuns(context.Background(), envID, expectedGen, res.InterruptedRuns)
	} else if onExpiredGen != nil {
		onExpiredGen(context.Background(), envID, expectedGen)
	} else if onExpired != nil {
		onExpired(context.Background(), envID)
	}

	g.publishEnvStatusForGen(expectedGen, ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil, "", res.StatusRevision)
}

// publishEnvStatusForGen orders generation-scoped environment status publications under a
// dedicated leaf lock (statusPubMu), checks authoritative master DB status across pods before
// broadcasting degraded (so a delayed Pod A grace expiry after Pod B accepted the runner NEVER
// broadcasts stale degraded), and attaches the monotonic status_revision so clients also drop
// any out-of-order stale events delivered asynchronously across cluster nodes (Major #2).
func (g *RunnerGateway) publishEnvStatusForGen(
	connGen uint64,
	ownerUserID string,
	envID string,
	status model.AgentEnvironmentStatus,
	lastHeartbeatAt int64,
	providers []*model.AgentProviderInstance,
	workspaceRoot string,
	statusRevision int64,
) {
	g.statusPubMu.Lock()
	defer g.statusPubMu.Unlock()

	g.mu.Lock()
	cur := g.conns[envID]
	maxGen := g.envMaxConnGen[envID]
	g.mu.Unlock()

	if status == model.AgentEnvStatusDegraded {
		if maxGen > connGen || (cur != nil && cur.gen >= connGen) {
			return
		}
		if g.cfg.Store != nil {
			rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))
			if freshEnv, err := g.cfg.Store.GetEnvironment(rctx, envID); err == nil && freshEnv != nil {
				// Ordinary disconnect intentionally retains ConnectedNodeId == g.cfg.NodeID during
				// the grace window; suppress degraded ONLY if a DIFFERENT pod owns the environment,
				// status is already Ready, or a newer revision committed after our transition (Major #2).
				owner := strings.TrimSpace(freshEnv.ConnectedNodeId)
				if (owner != "" && owner != g.cfg.NodeID) ||
					freshEnv.Status == model.AgentEnvStatusReady ||
					(statusRevision > 0 && freshEnv.UpdateAt > statusRevision) {
					return
				}
			}
		}
	} else if status == model.AgentEnvStatusReady {
		if cur == nil || cur.gen != connGen || maxGen > connGen {
			return
		}
	}
	g.publishEnvironmentStatusWithRevision(ownerUserID, envID, status, lastHeartbeatAt, providers, workspaceRoot, statusRevision)
}

func (g *RunnerGateway) publishEnvironmentStatusWithRevision(
	ownerUserID string,
	envID string,
	status model.AgentEnvironmentStatus,
	lastHeartbeatAt int64,
	providers []*model.AgentProviderInstance,
	workspaceRoot string,
	statusRevision int64,
) {
	if g.cfg.Publisher == nil || ownerUserID == "" {
		return
	}
	// Never emit an unversioned environment status event (which could bypass client revision
	// fencing) and never perform a separate GetEnvironment reread (which could attach a later
	// peer's revision to an earlier status, Major #2).
	if statusRevision <= 0 {
		g.logger().Debug("Skipping environment status publish without committed status_revision",
			mlog.String("env_id", envID),
			mlog.String("status", string(status)),
		)
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentEnvironmentStatusUpdated, "", "", ownerUserID, nil, "")
	evt.Add("environment_id", envID)
	evt.Add("status", string(status))
	evt.Add("last_heartbeat_at", lastHeartbeatAt)
	evt.Add("status_revision", statusRevision)
	if workspaceRoot != "" {
		evt.Add("workspace_root", workspaceRoot)
	}
	if providers != nil {
		evt.Add("providers", providers)
	}
	g.cfg.Publisher.Publish(evt)
}

func validateReportedExternalWorkspaceRoot(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > model.AgentEnvWorkspaceRootMaxRunes {
		return "", false
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", false
		}
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	isAbsUnix := strings.HasPrefix(normalized, "/")
	isAbsWin := len(normalized) >= 3 &&
		((normalized[0] >= 'A' && normalized[0] <= 'Z') || (normalized[0] >= 'a' && normalized[0] <= 'z')) &&
		normalized[1] == ':' && normalized[2] == '/'
	if !isAbsUnix && !isAbsWin {
		return "", false
	}
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return "", false
		}
	}
	if len(trimmed) > 1 {
		trimmed = strings.TrimRight(trimmed, "/\\")
		if isAbsWin && len(trimmed) == 2 && trimmed[1] == ':' {
			trimmed += "/"
		}
	}
	return trimmed, true
}

func shouldAdoptReportedWorkspaceRoot(current, reported string) bool {
	cur := strings.TrimSpace(current)
	if cur == "" || cur == "/workspace" {
		return cur != reported
	}
	// Preserve an explicit user-configured subfolder beneath the reported runner boundary.
	curNorm := strings.TrimRight(strings.ReplaceAll(cur, "\\", "/"), "/")
	repNorm := strings.TrimRight(strings.ReplaceAll(reported, "\\", "/"), "/")
	if curNorm == repNorm || strings.HasPrefix(curNorm, repNorm+"/") {
		return false
	}
	return true
}

// ExtractBearerToken parses an HTTP Authorization Bearer header.
func ExtractBearerToken(header string) string {
	header = strings.TrimSpace(header)
	if len(header) < len("Bearer ") {
		return ""
	}
	if !strings.EqualFold(header[:len("Bearer ")], "Bearer ") {
		return ""
	}
	return strings.TrimSpace(header[len("Bearer "):])
}
