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
	ErrRunnerNotConnected = errors.New("runner is not connected")
	ErrRunnerConnChanged  = errors.New("runner connection generation changed")
	ErrRunnerQueueFull    = errors.New("runner outbound queue is full")
	ErrRunnerWriteTimeout = errors.New("runner write timed out")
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

	OnRunnerReady          func(ctx context.Context, envID string, connGen uint64, activeRunIDs map[string]struct{}, activeRunsAuthoritative bool)
	OnRunnerDisconnect     func(ctx context.Context, envID string, connGen uint64)
	OnHeartbeat            func(ctx context.Context, envID string, hb *RunnerHeartbeatPayload)
	OnEvent                func(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error
	OnProviderAuthProgress func(ctx context.Context, envID string, connGen uint64, progress *RunnerProviderAuthProgressPayload)
	OnDisconnectExpired    func(ctx context.Context, envID string)
	OnOwnershipLost        func(envID string)
	OnRunCursorAdvanced    func(runID string)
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

func (t *seqTracker) clearEnvActive(envID string) {
	t.mu.Lock()
	defer t.mu.Unlock()

	for key := range t.active {
		if key.envID == envID {
			delete(t.active, key)
		}
	}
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
	data  []byte
	done  chan error    // nil for fire-and-forget; buffered(1) for SendCommandSync
	state *atomic.Int32 // non-nil for SendCommandSync: prevents writing canceled/timed-out items
}

type runnerConn struct {
	gen           uint64
	ownerEpoch    atomic.Int64
	authTokenHash string
	envID         string
	ownerUserID   string
	ws            *websocket.Conn
	sendCh        chan outboundMsg
	doneCh        chan struct{}
	closeOnce     sync.Once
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
	gen           uint64
	ownerEpoch    int64
	authTokenHash string
	timer         *time.Timer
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
	lastClaimedEpoch map[string]int64
	probedEnvs       map[string]bool
	graceTimers      map[string]graceEntry
	suspendingEnvs   map[string]struct{}
	envLocks         map[string]*sync.Mutex
	runLocks         map[envRunKey]*runLockEntry
	closed           bool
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
		seqs:             newSeqTracker(cfg.TerminalSeqTTL, cfg.TerminalSeqMaxEntries),
		conns:            make(map[string]*runnerConn),
		lastClaimedEpoch: make(map[string]int64),
		probedEnvs:       make(map[string]bool),
		graceTimers:      make(map[string]graceEntry),
		suspendingEnvs:   make(map[string]struct{}),
		envLocks:         make(map[string]*sync.Mutex),
		runLocks:         make(map[envRunKey]*runLockEntry),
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

// sanitizeProviderUsageLimits drops invalid optional UsageLimits telemetry per provider
// with a warning log so malformed or oversized usage telemetry can never block runner.hello
// registration or providers.probed persistence.
func sanitizeProviderUsageLimits(logger mlog.LoggerIFace, envID, source string, providers []*model.AgentProviderInstance) []*model.AgentProviderInstance {
	if providers == nil {
		return nil
	}
	sanitized := make([]*model.AgentProviderInstance, len(providers))
	for i, p := range providers {
		if p == nil || p.UsageLimits == nil {
			sanitized[i] = p
			continue
		}
		if appErr := p.UsageLimits.IsValid(); appErr != nil {
			if logger != nil {
				logger.Warn("Dropping invalid provider usage_limits telemetry",
					mlog.String("env_id", envID),
					mlog.String("source", source),
					mlog.String("driver_kind", string(p.DriverKind)),
					mlog.String("instance_key", p.InstanceKey),
					mlog.Err(appErr),
				)
			}
			cp := p.Clone()
			cp.UsageLimits = nil
			sanitized[i] = cp
			continue
		}
		sanitized[i] = p
	}
	return sanitized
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
		authTokenHash: env.AuthTokenHash,
		envID:         env.Id,
		ownerUserID:   env.OwnerUserId,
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

	nextStatus := currentStatus
	if !nextStatus.IsValid() || nextStatus == model.AgentEnvStatusDegraded || nextStatus == model.AgentEnvStatusSuspended {
		nextStatus = model.AgentEnvStatusWaking
	}
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	var (
		prev         *runnerConn
		claimedEpoch int64
	)
	releaseClaim := func() {
		if claimedEpoch > 0 && g.cfg.Store != nil {
			_, _ = g.cfg.Store.UpdateEnvironmentStatusIfOwnerMatches(
				rctx, conn.envID, g.cfg.NodeID, claimedEpoch, model.AgentEnvStatusDegraded, 0,
			)
		}
	}
	for {
		g.mu.Lock()
		if g.closed || (g.cfg.IsEnabled != nil && !g.cfg.IsEnabled()) {
			g.mu.Unlock()
			releaseClaim()
			return false
		}
		policyEpoch := g.accessSweepEpoch
		g.mu.Unlock()

		if g.cfg.IsUserAllowed != nil && !g.cfg.IsUserAllowed(rctx, conn.ownerUserID) {
			releaseClaim()
			return false
		}

		// Claim node ownership BEFORE publishing conn or retiring any predecessor,
		// fenced on the authenticated token hash so a rotated/stale token cannot claim ownership
		// and a DB claim failure never admits an unfenced epoch-0 connection.
		if claimedEpoch == 0 {
			epoch, err := g.cfg.Store.ClaimEnvironmentOwnership(rctx, conn.envID, g.cfg.NodeID, conn.authTokenHash, nextStatus, model.GetMillis())
			if err != nil {
				g.logger().Warn("Failed to claim environment node ownership on runner connect; rejecting connection",
					mlog.String("env_id", conn.envID),
					mlog.Err(err),
				)
				return false
			}
			claimedEpoch = epoch
			conn.ownerEpoch.Store(epoch)
		}

		g.mu.Lock()
		if g.closed || (g.cfg.IsEnabled != nil && !g.cfg.IsEnabled()) {
			g.mu.Unlock()
			releaseClaim()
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

		if entry, ok := g.graceTimers[conn.envID]; ok {
			entry.timer.Stop()
			delete(g.graceTimers, conn.envID)
		}
		delete(g.suspendingEnvs, conn.envID)
		prevEpoch := g.lastClaimedEpoch[conn.envID]
		ownershipGap := prevEpoch > 0 && claimedEpoch > prevEpoch+1
		if claimedEpoch > 0 {
			g.lastClaimedEpoch[conn.envID] = claimedEpoch
		}
		if ownershipGap {
			// Another pod owned envID in between (A -> B -> A ping-pong failover within grace):
			// retire any predecessor, clear stale active seq cursors, and evict retained local streams
			// BEFORE re-checking accessSweepEpoch/closed and publishing conn.
			stalePrev := g.conns[conn.envID]
			delete(g.conns, conn.envID)
			onLost := g.cfg.OnOwnershipLost
			g.mu.Unlock()

			if stalePrev != nil {
				if g.cfg.OnRunnerDisconnect != nil {
					g.cfg.OnRunnerDisconnect(context.Background(), stalePrev.envID, stalePrev.gen)
				}
				stalePrev.close()
			}
			g.seqs.clearEnvActive(conn.envID)
			if onLost != nil {
				onLost(conn.envID)
			}
			continue
		}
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

func (g *RunnerGateway) CurrentOwnerEpoch(envID string) int64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	if conn := g.conns[envID]; conn != nil {
		return conn.ownerEpoch.Load()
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
	return g.sendCommandSyncInternal(ctx, envID, 0, msgType, payload)
}

// SendCommandSyncForGen synchronously writes a Server -> Runner command ONLY if the environment's
// currently attached runner matches expectedGen (checked and enqueued atomically under g.mu).
func (g *RunnerGateway) SendCommandSyncForGen(ctx context.Context, envID string, expectedGen uint64, msgType MessageType, payload any) error {
	if expectedGen == 0 {
		return ErrRunnerConnChanged
	}
	_, err := g.sendCommandSyncInternal(ctx, envID, expectedGen, msgType, payload)
	return err
}

func (g *RunnerGateway) sendCommandSyncInternal(ctx context.Context, envID string, expectedGen uint64, msgType MessageType, payload any) (uint64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}

	envMsg, err := NewEnvelope(msgType, payload)
	if err != nil {
		return 0, err
	}
	data, err := json.Marshal(envMsg)
	if err != nil {
		return 0, fmt.Errorf("marshal envelope: %w", err)
	}

	g.mu.Lock()
	conn := g.conns[envID]
	if conn == nil {
		g.mu.Unlock()
		return 0, ErrRunnerNotConnected
	}
	if expectedGen != 0 && conn.gen != expectedGen {
		g.mu.Unlock()
		return 0, ErrRunnerConnChanged
	}
	state := &atomic.Int32{}
	done := make(chan error, 1)
	enqueueErr := conn.enqueue(outboundMsg{data: data, done: done, state: state})
	connGen := conn.gen
	g.mu.Unlock()

	if enqueueErr != nil {
		return 0, enqueueErr
	}

	timer := time.NewTimer(runnerWriteWait)
	defer timer.Stop()

	waitTrueResult := func() (uint64, error) {
		if writeErr := <-done; writeErr != nil {
			return 0, fmt.Errorf("%w: %v", ErrRunnerNotConnected, writeErr)
		}
		return connGen, nil
	}

	select {
	case writeErr := <-done:
		if writeErr != nil {
			return 0, fmt.Errorf("%w: %v", ErrRunnerNotConnected, writeErr)
		}
		return connGen, nil
	case <-ctx.Done():
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, ctx.Err()
		}
		// writePump already transitioned to outboundStateWriting -> await true write outcome.
		return waitTrueResult()
	case <-timer.C:
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, ErrRunnerWriteTimeout
		}
		return waitTrueResult()
	case <-conn.doneCh:
		if state.CompareAndSwap(outboundStatePending, outboundStateAborted) {
			return 0, ErrRunnerNotConnected
		}
		return waitTrueResult()
	}
}

// LocalOwnerEpoch returns the claimed owner_epoch for the active local runner connection
// of envID, along with whether a local connection is currently registered.
func (g *RunnerGateway) LocalOwnerEpoch(envID string) (int64, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	conn := g.conns[envID]
	if conn == nil {
		return 0, false
	}
	return conn.ownerEpoch.Load(), true
}

// MatchingConnGen returns the current local connection generation for envID if its
// credential hash and owner_epoch satisfy the caller's fence, or 0 if no connection
// exists or a newer connection / rotated token fenced it out.
func (g *RunnerGateway) MatchingConnGen(envID string, expectedTokenHash string, expectedMaxOwnerEpoch int64) uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	conn := g.conns[envID]
	if conn == nil {
		return 0
	}
	if expectedTokenHash != "" && conn.authTokenHash != "" && conn.authTokenHash != expectedTokenHash {
		return 0
	}
	if expectedMaxOwnerEpoch > 0 {
		if curEpoch := conn.ownerEpoch.Load(); curEpoch > expectedMaxOwnerEpoch {
			return 0
		}
	}
	return conn.gen
}

// CloseEnvironmentForGen closes the active local runner connection for envID only if its
// generation still matches expectedGen. Returns false if a replacement connection already took over
// or expectedGen is no longer active or in its grace window.
func (g *RunnerGateway) CloseEnvironmentForGen(envID string, expectedGen uint64, intentionalSuspend bool) bool {
	if expectedGen == 0 {
		return false
	}
	g.mu.Lock()
	conn := g.conns[envID]
	if conn != nil && conn.gen != expectedGen {
		g.mu.Unlock()
		return false
	}
	matchedGrace := false
	if entry, ok := g.graceTimers[envID]; ok {
		if entry.gen != expectedGen {
			g.mu.Unlock()
			return false
		}
		entry.timer.Stop()
		delete(g.graceTimers, envID)
		matchedGrace = true
	}
	if conn == nil && !matchedGrace {
		g.mu.Unlock()
		return false
	}
	if intentionalSuspend {
		g.suspendingEnvs[envID] = struct{}{}
	}
	if conn != nil {
		delete(g.conns, envID)
	}
	g.mu.Unlock()

	if conn != nil {
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
		}
		conn.close()
	}
	return true
}

// CloseEnvironmentFenced closes an active local runner connection for envID only if its
// credential hash and owner_epoch satisfy the caller's fence. Returns false if a newer
// connection or rotated token fenced out the close.
func (g *RunnerGateway) CloseEnvironmentFenced(envID string, intentionalSuspend bool, expectedTokenHash string, expectedMaxOwnerEpoch int64) bool {
	g.mu.Lock()
	conn := g.conns[envID]
	if conn != nil {
		if expectedTokenHash != "" && conn.authTokenHash != "" && conn.authTokenHash != expectedTokenHash {
			g.mu.Unlock()
			return false
		}
		if expectedMaxOwnerEpoch > 0 {
			if curEpoch := conn.ownerEpoch.Load(); curEpoch > expectedMaxOwnerEpoch {
				g.mu.Unlock()
				return false
			}
		}
	}
	matchedGrace := false
	if entry, ok := g.graceTimers[envID]; ok {
		tokenOK := expectedTokenHash == "" || entry.authTokenHash == "" || entry.authTokenHash == expectedTokenHash
		epochOK := expectedMaxOwnerEpoch <= 0 || entry.ownerEpoch <= expectedMaxOwnerEpoch
		if !tokenOK || !epochOK {
			g.mu.Unlock()
			return false
		}
		entry.timer.Stop()
		delete(g.graceTimers, envID)
		matchedGrace = true
	}
	if intentionalSuspend && (conn != nil || matchedGrace) {
		g.suspendingEnvs[envID] = struct{}{}
	}
	if conn != nil {
		delete(g.conns, envID)
	}
	g.mu.Unlock()

	if conn != nil {
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
		}
		conn.close()
	}
	return true
}

// CloseEnvironment closes any active runner connection for envID.
func (g *RunnerGateway) CloseEnvironment(envID string, intentionalSuspend bool) {
	_ = g.CloseEnvironmentFenced(envID, intentionalSuspend, "", 0)
}

// DisconnectAll closes all currently connected runners without permanently shutting down the gateway.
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
		if g.cfg.OnRunnerDisconnect != nil {
			g.cfg.OnRunnerDisconnect(context.Background(), conn.envID, conn.gen)
		}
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

	// Send 1001 close frames concurrently so slow/blocked runner sockets share one 250 ms
	// deadline budget instead of serializing during pod teardown.
	var wg sync.WaitGroup
	for _, conn := range conns {
		wg.Go(conn.closeGoingAway)
	}
	wg.Wait()
}

// retireConnIfCurrent drops a connection that has lost DB ownership (reclaimed or taken over by
// another pod) without clearing DB ownership or starting a grace timer. Closing the socket makes
// the runner reconnect and re-acquire ownership cleanly through registerConn.
func (g *RunnerGateway) retireConnIfCurrent(conn *runnerConn) {
	g.mu.Lock()
	cur := g.conns[conn.envID]
	if cur != conn || cur.gen != conn.gen {
		g.mu.Unlock()
		return
	}
	delete(g.conns, conn.envID)
	g.mu.Unlock()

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
		// Fail any remaining non-aborted synchronous waiters still sitting in sendCh.
		for {
			select {
			case msg := <-conn.sendCh:
				if msg.state != nil && !msg.state.CompareAndSwap(outboundStatePending, outboundStateWriting) {
					continue
				}
				if msg.done != nil {
					msg.done <- ErrRunnerNotConnected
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
			_ = conn.ws.SetWriteDeadline(time.Now().Add(runnerWriteWait))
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
		if isStoreNotFound(err) {
			return nil, nil, false, nil
		}
		return nil, nil, false, err
	}
	if expectedThreadID != "" && run.AgentThreadId != expectedThreadID {
		return nil, nil, false, nil
	}
	thread, err := g.cfg.Store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil {
		if isStoreNotFound(err) {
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
	rctx := request.EmptyContext(g.logger())

	if !g.isCurrentConn(conn) {
		return
	}
	prevEnv, prevEnvErr := g.cfg.Store.GetEnvironment(rctx, conn.envID)
	var (
		updated bool
		err     error
	)
	if epoch := conn.ownerEpoch.Load(); epoch > 0 {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfOwnerMatches(rctx, conn.envID, g.cfg.NodeID, epoch, model.AgentEnvStatusReady, now)
	} else {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfNodeMatches(rctx, conn.envID, g.cfg.NodeID, model.AgentEnvStatusReady, now)
	}
	if err != nil {
		g.logger().Error("Failed to mark environment ready on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to update environment status"})
		return
	}
	if !updated {
		g.logger().Warn("Environment ownership lost before runner.hello; retiring stale runner connection",
			mlog.String("env_id", conn.envID),
			mlog.String("node_id", g.cfg.NodeID),
		)
		g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "environment ownership lost"})
		g.retireConnIfCurrent(conn)
		g.notifyOwnershipLost(conn.envID, conn.ownerEpoch.Load())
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
		sanitizedProviders := sanitizeProviderUsageLimits(g.logger(), conn.envID, "runner.hello", hello.Providers)
		if err := g.cfg.Store.UpsertProviderInstancesForEnv(rctx, conn.envID, sanitizedProviders); err != nil {
			g.logger().Error("Failed to upsert provider instances on runner.hello", mlog.String("env_id", conn.envID), mlog.Err(err))
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to persist providers"})
			return
		}
		g.MarkEnvInventoryProbed(conn.envID)
	}

	// Build acked_runs replay cursors strictly after verifying environment ownership of each run.
	// Always retain every verified reported run ID in activeRunSet so legacy duplicate-dispatch
	// protection works for non-authoritative runners too; pass hello.ActiveRunsAuthoritative
	// separately so absence-based orphan interruption runs only when the runner advertises it.
	nowTime := time.Now()
	ackedRuns := make([]AckedRunCursor, 0, len(hello.ActiveRuns))
	activeRunSet := make(map[string]struct{}, len(hello.ActiveRuns))
	for _, ar := range hello.ActiveRuns {
		if ar.RunID == "" {
			continue
		}
		run, _, owned, verifyErr := g.verifyRunOwnedByEnv(rctx, conn.envID, ar.RunID, "")
		if verifyErr != nil {
			g.logger().Warn("Transient store failure verifying runner.hello active_run; rejecting hello for clean reconnect",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", ar.RunID),
				mlog.Err(verifyErr),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "failed to verify active runs"})
			return
		}
		if !owned {
			g.logger().Warn("Rejected unauthorized run in runner.hello.active_runs",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", ar.RunID),
			)
			continue
		}
		activeRunSet[ar.RunID] = struct{}{}
		// Serialize cursor read/rebase and stale-stream eviction against any in-flight
		// runner.event for ar.RunID from a prior connection on this pod.
		unlockRun := g.acquireRunLock(conn.envID, ar.RunID)
		if !g.isCurrentConn(conn) {
			unlockRun()
			return
		}
		if lastAcked, ok, isTerminal := g.seqs.get(conn.envID, ar.RunID, nowTime); ok {
			// On A -> B -> A ping-pong failover, Pod A may hold a stale non-terminal cursor
			// behind what Pod B already acknowledged. Advance monotonically to validated
			// last_acked_seq while preserving terminal state and the queued-run restriction.
			if !isTerminal && !run.Status.IsTerminal() && run.Status != model.AgentRunStatusQueued && ar.LastAckedSeq > lastAcked {
				seedSeq := ar.LastAckedSeq
				if ar.LastSeq > 0 && seedSeq > ar.LastSeq {
					seedSeq = ar.LastSeq
				}
				if seedSeq > lastAcked {
					g.mu.Lock()
					onRebased := g.cfg.OnRunCursorAdvanced
					g.mu.Unlock()
					if onRebased != nil {
						// Invalidate any stale retained projector stream on this pod before accepting
						// progress acknowledged by another owner so the next event refreshes from Postgres.
						onRebased(ar.RunID)
					}
					g.seqs.record(conn.envID, ar.RunID, seedSeq, false, nowTime)
					lastAcked = seedSeq
				}
			}
			unlockRun()
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: lastAcked})
			continue
		}
		if run.Status.IsTerminal() {
			g.seqs.record(conn.envID, ar.RunID, ar.LastSeq, true, nowTime)
			unlockRun()
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: ar.LastSeq})
			continue
		}
		// On cross-pod failover, the new pod has no local seqTracker history for an already-started run.
		// Seed seqTracker from the runner's last server-acknowledged seq so subsequent frames continue
		// seamlessly instead of failing with out_of_order_seq.
		if ar.LastAckedSeq > 0 && run.Status != model.AgentRunStatusQueued {
			seedSeq := ar.LastAckedSeq
			if ar.LastSeq > 0 && seedSeq > ar.LastSeq {
				seedSeq = ar.LastSeq
			}
			g.seqs.record(conn.envID, ar.RunID, seedSeq, false, nowTime)
			unlockRun()
			ackedRuns = append(ackedRuns, AckedRunCursor{RunID: ar.RunID, LastAckedSeq: seedSeq})
			continue
		}
		unlockRun()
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
	g.publishEnvironmentStatusWithWorkspaceRoot(conn.ownerUserID, conn.envID, model.AgentEnvStatusReady, now, providers, effectiveWorkspaceRoot)

	g.mu.Lock()
	onReady := g.cfg.OnRunnerReady
	g.mu.Unlock()
	if onReady != nil && g.isCurrentConn(conn) {
		onReady(context.Background(), conn.envID, conn.gen, activeRunSet, hello.ActiveRunsAuthoritative)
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
	var (
		updated bool
		err     error
	)
	if epoch := conn.ownerEpoch.Load(); epoch > 0 {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfOwnerMatches(rctx, conn.envID, g.cfg.NodeID, epoch, model.AgentEnvStatusReady, now)
	} else {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfNodeMatches(rctx, conn.envID, g.cfg.NodeID, model.AgentEnvStatusReady, now)
	}
	if err != nil {
		g.logger().Warn("Failed to update environment heartbeat", mlog.String("env_id", conn.envID), mlog.Err(err))
		return
	}
	if !updated {
		g.logger().Warn("Environment ownership lost before runner.heartbeat; retiring stale runner connection",
			mlog.String("env_id", conn.envID),
			mlog.String("node_id", g.cfg.NodeID),
		)
		g.retireConnIfCurrent(conn)
		g.notifyOwnershipLost(conn.envID, conn.ownerEpoch.Load())
		return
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
	if !g.verifyConnOwnership(rctx, conn) {
		return
	}
	nowTime := time.Now()
	isRunScoped := evt.RunID != ""

	if isRunScoped {
		if envMsg.Seq <= 0 {
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, RunID: evt.RunID, Error: "seq must be positive for run-scoped events"})
			return
		}

		// Verify run/thread ownership BEFORE allocating any per-run lock entry!
		_, _, owned, verifyErr := g.verifyRunOwnedByEnv(rctx, conn.envID, evt.RunID, evt.ThreadID)
		if verifyErr != nil {
			g.logger().Warn("Transient store failure verifying runner.event ownership; closing socket for clean replay",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.Err(verifyErr),
			)
			conn.close()
			return
		}
		if !owned {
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
			g.logger().Warn("Transient store failure reloading runner.event run; closing socket for clean replay",
				mlog.String("env_id", conn.envID),
				mlog.String("run_id", evt.RunID),
				mlog.Err(verifyErr),
			)
			conn.close()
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

		// Backwards-compatible cross-pod failover fallback: if this pod has never seen runID before
		// (e.g. an older runner that did not send last_acked_seq in runner.hello reconnected after
		// another pod died), and Postgres already shows the run out of queued state, accept this first
		// event as the continuation cursor while enforcing strict contiguous seq for every frame after.
		if !found && envMsg.Seq > 1 && run.Status != model.AgentRunStatusQueued {
			lastAcked = envMsg.Seq - 1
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

		// Record the initial baseline cursor BEFORE calling OnEvent so a failure on this first frame
		// (including seq=1 or the first failover continuation seq=N+1) cannot be bypassed by a later
		// frame advancing the cumulative ACK, while still permitting retries of envMsg.Seq.
		if !found {
			g.seqs.record(conn.envID, evt.RunID, lastAcked, false, nowTime)
		}
	} else if evt.ThreadID != "" {
		thread, err := g.cfg.Store.GetThread(store.RequestContextWithMaster(rctx), evt.ThreadID)
		if err != nil && !isStoreNotFound(err) {
			g.logger().Warn("Failed to load the thread of a runner.event; withholding positive ACK",
				mlog.String("env_id", conn.envID),
				mlog.String("thread_id", evt.ThreadID),
				mlog.Err(err),
			)
			g.sendAck(conn, ServerAckPayload{RefID: envMsg.ID, Error: "event processing failed"})
			return
		}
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
	expectedEpoch := conn.ownerEpoch.Load()
	expectedTokenHash := conn.authTokenHash
	grace := g.cfg.DisconnectGracePeriod
	onDisconnect := g.cfg.OnRunnerDisconnect
	timer := time.AfterFunc(grace, func() {
		g.onGraceExpired(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
	})
	g.graceTimers[envID] = graceEntry{gen: expectedGen, ownerEpoch: expectedEpoch, authTokenHash: expectedTokenHash, timer: timer}
	g.mu.Unlock()

	if onDisconnect != nil {
		onDisconnect(context.Background(), envID, expectedGen)
	}

	// Verify under env lifecycle lock that no newer connection arrived before marking degraded.
	// Keep connectednodeid == g.cfg.NodeID during the grace window so if this server crashes before
	// grace expires, startup recovery still finds and cleans up orphaned active runs!
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	g.mu.Lock()
	_, reconnected := g.conns[envID]
	g.mu.Unlock()
	if reconnected {
		return
	}

	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))
	// SQL-fenced by (connectednodeid, ownerepoch) so a stale disconnect on node A can NEVER
	// overwrite node B's ownership (or a newer reconnect on node A).
	var (
		updated bool
		err     error
	)
	if expectedEpoch > 0 {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfOwnerMatches(rctx, envID, g.cfg.NodeID, expectedEpoch, model.AgentEnvStatusDegraded, 0)
	} else {
		updated, err = g.cfg.Store.UpdateEnvironmentStatusIfNodeMatches(rctx, envID, g.cfg.NodeID, model.AgentEnvStatusDegraded, 0)
	}
	if err != nil {
		g.logger().Warn("Failed to transition disconnected environment to degraded", mlog.String("env_id", envID), mlog.Err(err))
	} else if !updated {
		// Another HA node already owns this environment: cancel our grace timer, evict stale local streams,
		// and do not emit stale degraded status.
		g.mu.Lock()
		if entry, ok := g.graceTimers[envID]; ok && entry.gen == expectedGen {
			entry.timer.Stop()
			delete(g.graceTimers, envID)
		}
		g.mu.Unlock()
		g.notifyOwnershipLostLocked(envID, expectedEpoch)
		return
	}
	g.publishEnvironmentStatus(ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil)
}

func (g *RunnerGateway) rescheduleGraceRetry(envID, ownerUserID string, expectedGen uint64, expectedEpoch int64, expectedTokenHash string) {
	retryDelay := g.cfg.DisconnectGracePeriod
	if retryDelay <= 0 || retryDelay > 5*time.Second {
		retryDelay = 5 * time.Second
	}
	if retryDelay < 25*time.Millisecond {
		retryDelay = 25 * time.Millisecond
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		return
	}
	if _, reconnected := g.conns[envID]; reconnected {
		return
	}
	if _, exists := g.graceTimers[envID]; exists {
		return
	}
	timer := time.AfterFunc(retryDelay, func() {
		g.onGraceExpired(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
	})
	g.graceTimers[envID] = graceEntry{gen: expectedGen, ownerEpoch: expectedEpoch, authTokenHash: expectedTokenHash, timer: timer}
}

func (g *RunnerGateway) onGraceExpired(envID, ownerUserID string, expectedGen uint64, expectedEpoch int64, expectedTokenHash string) {
	// Hold per-environment lifecycle lock across DB cleanup so registerConn cannot race
	// with grace expiry cleanup on the same pod.
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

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
	rctx := store.RequestContextWithMaster(request.EmptyContext(g.logger()))

	var (
		cleared bool
		err     error
	)
	if expectedEpoch > 0 {
		// Single short, I/O-free SQL transaction fenced on (connectednodeid, ownerepoch):
		// atomically interrupts active runs, expires pending requests, invalidates auth attempts,
		// clears ownership, and bumps ownerepoch.
		cleared, err = g.cfg.Store.ExpireEnvironmentGraceIfOwnerMatches(
			rctx, envID, g.cfg.NodeID, expectedEpoch,
			"runner_disconnected", sanitizeRunErrorMessage("runner_disconnected"), now,
		)
		if err != nil {
			g.logger().Warn("Failed to expire disconnected environment grace; retrying", mlog.String("env_id", envID), mlog.Err(err))
			g.rescheduleGraceRetry(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
			return
		}
	} else {
		if _, err = g.cfg.Store.InterruptAllActiveRunsForNode(rctx, envID, g.cfg.NodeID, "runner_disconnected", sanitizeRunErrorMessage("runner_disconnected"), now); err != nil {
			g.logger().Warn("Failed to interrupt active runs on disconnect timeout; retrying", mlog.String("env_id", envID), mlog.Err(err))
			g.rescheduleGraceRetry(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
			return
		}
		if _, err = g.cfg.Store.ExpireAllPendingRequestsForNode(rctx, envID, g.cfg.NodeID, now); err != nil {
			g.logger().Warn("Failed to expire pending requests on disconnect timeout; retrying", mlog.String("env_id", envID), mlog.Err(err))
			g.rescheduleGraceRetry(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
			return
		}
		cleared, err = g.cfg.Store.ClearEnvironmentConnectedNodeIfMatches(rctx, envID, g.cfg.NodeID, model.AgentEnvStatusDegraded, now)
		if err != nil {
			g.logger().Warn("Failed to clear connected node on disconnect timeout; retrying", mlog.String("env_id", envID), mlog.Err(err))
			g.rescheduleGraceRetry(envID, ownerUserID, expectedGen, expectedEpoch, expectedTokenHash)
			return
		}
	}
	if !cleared {
		// Another HA node or newer reconnect already claimed this environment: evict stale local streams.
		g.notifyOwnershipLostLocked(envID, expectedEpoch)
		return
	}

	g.seqs.markEnvActiveTerminal(envID, time.Now())

	if onExpired != nil {
		onExpired(context.Background(), envID)
	}

	g.publishEnvironmentStatus(ownerUserID, envID, model.AgentEnvStatusDegraded, 0, nil)
}

// WithEnvOwnership serializes fn against connection registration and grace-expiry cleanup for envID,
// verifies that connGen is still the active connection on this pod AND still owns envID in PostgreSQL,
// and executes fn while holding the per-environment lifecycle mutex.
func (g *RunnerGateway) WithEnvOwnership(rctx request.CTX, envID string, connGen uint64, fn func() error) (bool, error) {
	if envID == "" || connGen == 0 {
		return false, nil
	}
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return false, nil
	}
	conn := g.conns[envID]
	g.mu.Unlock()
	if conn == nil || conn.gen != connGen {
		return false, nil
	}

	if epoch := conn.ownerEpoch.Load(); epoch > 0 && g.cfg.Store != nil {
		env, err := g.cfg.Store.GetEnvironment(store.RequestContextWithMaster(rctx), envID)
		if err != nil {
			return true, err
		}
		if env == nil || strings.TrimSpace(env.ConnectedNodeId) != g.cfg.NodeID || env.OwnerEpoch != epoch ||
			(conn.authTokenHash != "" && env.AuthTokenHash != "" && env.AuthTokenHash != conn.authTokenHash) {
			g.retireConnIfCurrent(conn)
			g.notifyOwnershipLostLocked(envID, epoch)
			return false, nil
		}
	}

	return true, fn()
}

// verifyConnOwnership confirms conn still holds authoritative PostgreSQL ownership
// (node, owner_epoch, and credential hash) before projecting runner events.
// If ownership was superseded or the token was rotated, it retires conn and evicts stale local streams.
func (g *RunnerGateway) verifyConnOwnership(rctx request.CTX, conn *runnerConn) bool {
	epoch := conn.ownerEpoch.Load()
	if epoch <= 0 || g.cfg.Store == nil {
		return true
	}
	env, err := g.cfg.Store.GetEnvironment(store.RequestContextWithMaster(rctx), conn.envID)
	if err != nil {
		// Close the transport on transient DB lookup failure without evicting ownership state
		// so the runner reconnects and replays from its last acknowledged sequence instead of
		// stalling subsequent frames on out_of_order_seq.
		g.logger().Warn("Transient environment ownership lookup failed during runner.event; closing socket for clean replay",
			mlog.String("env_id", conn.envID),
			mlog.Err(err),
		)
		conn.close()
		return false
	}
	if env == nil || strings.TrimSpace(env.ConnectedNodeId) != g.cfg.NodeID || env.OwnerEpoch != epoch ||
		(conn.authTokenHash != "" && env.AuthTokenHash != "" && env.AuthTokenHash != conn.authTokenHash) {
		g.retireConnIfCurrent(conn)
		g.notifyOwnershipLost(conn.envID, epoch)
		return false
	}
	return true
}

func (g *RunnerGateway) notifyOwnershipLost(envID string, lostEpoch int64) {
	emu := g.envMutex(envID)
	emu.Lock()
	defer emu.Unlock()
	g.notifyOwnershipLostLocked(envID, lostEpoch)
}

// notifyOwnershipLostLocked MUST be called while holding g.envMutex(envID).
// Fences eviction against newer connections, newer claimed epochs, and newer grace timers
// so a delayed disconnect/ownership check from an older connection never wipes a returned owner.
func (g *RunnerGateway) notifyOwnershipLostLocked(envID string, lostEpoch int64) {
	g.mu.Lock()
	if g.conns[envID] != nil {
		g.mu.Unlock()
		return
	}
	if lostEpoch > 0 && g.lastClaimedEpoch[envID] > lostEpoch {
		g.mu.Unlock()
		return
	}
	if ge, hasGrace := g.graceTimers[envID]; hasGrace && (lostEpoch == 0 || ge.ownerEpoch > lostEpoch) {
		g.mu.Unlock()
		return
	}
	cb := g.cfg.OnOwnershipLost
	g.mu.Unlock()
	// Drop stale active seq cursors so a future A -> B -> A failover (including from older runners
	// omitting last_acked_seq) is never trapped behind an obsolete pre-failover cursor on this pod.
	g.seqs.clearEnvActive(envID)
	if cb != nil {
		cb(envID)
	}
}

func (g *RunnerGateway) publishEnvironmentStatus(
	ownerUserID string,
	envID string,
	status model.AgentEnvironmentStatus,
	lastHeartbeatAt int64,
	providers []*model.AgentProviderInstance,
) {
	g.publishEnvironmentStatusWithWorkspaceRoot(ownerUserID, envID, status, lastHeartbeatAt, providers, "")
}

func (g *RunnerGateway) publishEnvironmentStatusWithWorkspaceRoot(
	ownerUserID string,
	envID string,
	status model.AgentEnvironmentStatus,
	lastHeartbeatAt int64,
	providers []*model.AgentProviderInstance,
	workspaceRoot string,
) {
	if g.cfg.Publisher == nil || ownerUserID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentEnvironmentStatusUpdated, "", "", ownerUserID, nil, "")
	evt.Add("environment_id", envID)
	evt.Add("status", string(status))
	evt.Add("last_heartbeat_at", lastHeartbeatAt)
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
