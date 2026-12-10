// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	// ClusterEventAgentRunnerCommand carries encrypted point-to-point runner commands and sync RPC requests.
	ClusterEventAgentRunnerCommand = model.ClusterEvent("agent_runner_cmd")
	// ClusterEventAgentRunnerReply carries encrypted point-to-point sync RPC replies.
	ClusterEventAgentRunnerReply = model.ClusterEvent("agent_runner_reply")

	runnerRouterWireVersion           = 1
	runnerRouterEncKeyDomainPrefix    = "bettermost-agent-runner-router-enc-v1:"
	clusterCapAgentRunnerRouter       = "agent_router_v1"
	defaultRunnerCommandRPCTimeout    = 10 * time.Second
	defaultCloseEnvironmentRPCTimeout = 2 * time.Second
	defaultStreamSnapshotRPCTimeout   = 500 * time.Millisecond
	defaultRouterCommandConcurrency   = 64
	defaultRouterCloseWaitTimeout     = 2 * time.Second
	maxRemoteCommandBudget            = 30 * time.Second
	maxRouterWireErrBytes             = 512

	routerOpStartTurn            = "start_turn"
	routerOpRespondRequest       = "respond_request"
	routerOpInterruptTurnSync    = "interrupt_turn_sync"
	routerOpCancelRun            = "cancel_run"
	routerOpStartProviderAuth    = "provider_auth_start"
	routerOpSubmitProviderAuth   = "provider_auth_submit"
	routerOpCancelProviderAuth   = "provider_auth_cancel"
	routerOpGetRunStreamSnapshot = "get_run_stream_snapshot"

	routerOpSteerTurn              = "steer_turn"
	routerOpInterruptTurnAsync     = "interrupt_turn_async"
	routerOpProbeProviders         = "probe_providers"
	routerOpUnloadThread           = "unload_thread"
	routerOpGenerateTitle          = "generate_title"
	routerOpCloseEnvironment       = "close_environment"
	routerOpFetchDetachedSnapshots = "fetch_detached_snapshots"
	routerOpAckDetachedSnapshots   = "ack_detached_snapshots"
)

var (
	// ErrPeerUnavailable indicates the target cluster node is not currently present in local
	// cluster discovery (e.g. cold start before beacons arrive, or transient partition). It is
	// distinct from ErrRunnerNotConnected, which is confirmed by the socket-owning pod.
	ErrPeerUnavailable = errors.New("cluster peer is currently unreachable")

	// ErrPeerRoutingUnsupported indicates the target cluster node is live in discovery
	// (e.g. an older Slice 1A pod during a rolling upgrade) but does not advertise Slice 1B
	// cross-pod agent routing support.
	ErrPeerRoutingUnsupported = errors.New("cluster peer does not support cross-pod agent routing")
)

type contextNodeClusterTransport interface {
	SendClusterMessageToNodeContext(ctx context.Context, nodeID string, msg *model.ClusterMessage) error
}

type peerCapabilityTransport interface {
	PeerSupportsCapability(nodeID, capability string) bool
}

type livePeerPresenceTransport interface {
	HasLivePeer(nodeID string) bool
}

// RunnerClusterTransport is the narrow ClusterInterface subset required by ClusterRunnerRouter.
type RunnerClusterTransport interface {
	GetClusterId() string
	GetClusterInfos() ([]*model.ClusterInfo, error)
	SendClusterMessageToNode(nodeID string, msg *model.ClusterMessage) error
}

// RunnerCommandRouter routes AI Agent runner commands and live stream snapshot lookups
// to the cluster node currently holding an environment's runner WebSocket.
// When nil (e.g. ClusterSettings.Enable == false), Orchestrator executes local-only paths.
type RunnerCommandRouter interface {
	ProviderAuthCommandRouter

	// IsPeerPresent reports whether nodeID is a live non-self peer in cluster discovery,
	// regardless of whether it advertises Slice 1B agent routing support.
	IsPeerPresent(nodeID string) bool
	// IsPeerLive reports whether nodeID is a live non-self peer that supports Slice 1B agent routing.
	IsPeerLive(nodeID string) bool
	// ResolvePeerNodeIDByHash resolves a compact SHA-256 post-repair owner hash tag ("oh:<16-hex>")
	// against live cluster discovery node IDs (Major #2).
	ResolvePeerNodeIDByHash(hash string) string
	// StreamSnapshotBudget returns the end-to-end timeout budget for cross-pod snapshot lookups.
	StreamSnapshotBudget() time.Duration

	// Sync RPCs (bounded timeout, preserving connGen fencing and typed sentinel errors).
	StartTurn(ctx context.Context, targetNodeID, envID string, payload ServerStartTurnPayload) (uint64, error)
	StartTurnWithAdmission(ctx context.Context, targetNodeID, envID string, payload ServerStartTurnPayload, freshlyAdmitted bool, observedEnvRev int64) (uint64, error)
	SteerTurn(ctx context.Context, targetNodeID, envID string, payload ServerSteerTurnPayload) error
	RespondRequest(ctx context.Context, targetNodeID, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error)
	InterruptTurnSync(ctx context.Context, targetNodeID, envID string, payload ServerInterruptTurnPayload) error
	CancelRun(ctx context.Context, targetNodeID, envID, threadID, runID, reason string, skipDrain bool) error
	CloseEnvironment(ctx context.Context, targetNodeID, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64) (bool, error)
	CloseEnvironmentWithSnapshots(ctx context.Context, targetNodeID, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64, detachOnly bool, cancelAll bool, runIDs []string) (bool, []*DetachedRunSnapshot, error)
	FetchDetachedRunSnapshots(ctx context.Context, targetNodeID, envID string, runIDs []string) ([]*DetachedRunSnapshot, error)
	AckDetachedSnapshots(targetNodeID, envID string, runIDs []string) error
	StartProviderAuth(ctx context.Context, targetNodeID, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error)
	GetRunStreamSnapshot(ctx context.Context, targetNodeID, runID string) (*RunStreamSnapshot, bool, error)

	// Fire-and-forget commands (point-to-point via SendClusterMessageToNode).
	InterruptTurnAsync(targetNodeID, envID string, payload ServerInterruptTurnPayload) error
	ProbeProviders(targetNodeID, envID string, payload ServerProbeProvidersPayload) error
	UnloadThread(targetNodeID, envID string, payload ServerUnloadThreadPayload) error
	GenerateTitle(targetNodeID, envID string, payload ServerGenerateTitlePayload) error
}

// LocalRunnerCommandHandler executes incoming routed commands strictly on the local node
// without re-routing (single-hop invariant).
type LocalRunnerCommandHandler interface {
	HandleRemoteStartTurn(ctx context.Context, envID string, payload ServerStartTurnPayload) (uint64, error)
	HandleRemoteStartTurnWithAdmission(ctx context.Context, envID string, payload ServerStartTurnPayload, freshlyAdmitted bool, observedEnvRev int64) (uint64, error)
	HandleRemoteSteerTurn(ctx context.Context, envID string, payload ServerSteerTurnPayload) error
	HandleRemoteRespondRequest(ctx context.Context, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error)
	HandleRemoteInterruptTurnSync(ctx context.Context, envID string, payload ServerInterruptTurnPayload) error
	HandleRemoteCancelRun(ctx context.Context, envID, threadID, runID, reason string, skipDrain bool) error
	HandleRemoteCloseEnvironment(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string) bool
	HandleRemoteCloseEnvironmentWithSnapshots(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64, detachOnly bool, cancelAll bool, runIDs []string) (bool, []*DetachedRunSnapshot)
	HandleRemoteFetchDetachedSnapshots(envID string, runIDs []string) []*DetachedRunSnapshot
	HandleRemoteAckDetachedSnapshots(envID string, runIDs []string)
	HandleRemoteStartProviderAuth(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error)
	HandleRemoteSubmitProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error
	HandleRemoteCancelProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID string) error
	HandleRemoteGetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool)

	HandleRemoteInterruptTurnAsync(envID string, payload ServerInterruptTurnPayload)
	HandleRemoteProbeProviders(envID string, payload ServerProbeProvidersPayload)
	HandleRemoteUnloadThread(envID string, payload ServerUnloadThreadPayload)
	HandleRemoteGenerateTitle(envID string, payload ServerGenerateTitlePayload)
}

// ClusterRunnerRouterConfig configures a ClusterRunnerRouter instance.
type ClusterRunnerRouterConfig struct {
	Transport             RunnerClusterTransport
	KeyFn                 func() []byte
	ClusterNameFn         func() string
	Logger                mlog.LoggerIFace
	CommandRPCTimeout     time.Duration
	StreamSnapshotTimeout time.Duration
	MaxConcurrentCommands int
	CloseWaitTimeout      time.Duration
}

type runnerClusterCommandWire struct {
	Version            int             `json:"v"`
	ReqID              string          `json:"req_id,omitempty"`
	SourceNodeID       string          `json:"src"`
	Op                 string          `json:"op"`
	EnvID              string          `json:"env_id,omitempty"`
	ThreadID           string          `json:"thread_id,omitempty"`
	RunID              string          `json:"run_id,omitempty"`
	ExpectedGen        uint64          `json:"expected_gen,omitempty"`
	IntentionalSuspend bool            `json:"intentional_suspend,omitempty"`
	DetachOnly         bool            `json:"detach_only,omitempty"`
	CancelAll          bool            `json:"cancel_all,omitempty"`
	FreshlyAdmitted    bool            `json:"freshly_admitted,omitempty"`
	ObservedEnvRev     int64           `json:"observed_env_rev,omitempty"`
	RunIDs             []string        `json:"run_ids,omitempty"`
	NoDrain            bool            `json:"no_drain,omitempty"`
	CancelReason       string          `json:"cancel_reason,omitempty"`
	ExpectedTokenHash  string          `json:"expected_token_hash,omitempty"`
	ExpectedMaxConnRev int64           `json:"expected_max_conn_rev,omitempty"`
	TimeoutMS          int64           `json:"timeout_ms,omitempty"`
	DeadlineUnixMS     int64           `json:"deadline_unix_ms,omitempty"`
	UserID             string          `json:"user_id,omitempty"`
	SessionID          string          `json:"session_id,omitempty"`
	ProviderID         string          `json:"provider_id,omitempty"`
	AttemptID          string          `json:"attempt_id,omitempty"`
	CallbackURL        string          `json:"callback_url,omitempty"`
	Payload            json.RawMessage `json:"payload,omitempty"`
}

type runnerClusterReplyWire struct {
	Version           int                        `json:"v"`
	ReqID             string                     `json:"req_id"`
	SourceNodeID      string                     `json:"src"`
	Op                string                     `json:"op"`
	ConnGen           uint64                     `json:"conn_gen,omitempty"`
	Found             bool                       `json:"found,omitempty"`
	AuthView          *ProviderAuthAttemptView   `json:"auth_view,omitempty"`
	StreamSnap        *RunStreamSnapshot         `json:"stream_snap,omitempty"`
	DetachedSnapshots []*DetachedRunSnapshot     `json:"detached_snapshots,omitempty"`
	RuntimeReq        *model.AgentRuntimeRequest `json:"runtime_req,omitempty"`
	ErrCode           string                     `json:"err_code,omitempty"`
	ErrMsg            string                     `json:"err_msg,omitempty"`
}

type pendingRunnerRPC struct {
	targetNodeID string
	op           string
	replyCh      chan runnerClusterReplyWire
}

// ClusterRunnerRouter implements RunnerCommandRouter over ClusterInterface point-to-point
// messages with AES-256-GCM payload confidentiality and non-blocking inbound dispatch.
type ClusterRunnerRouter struct {
	transport             RunnerClusterTransport
	keyFn                 func() []byte
	clusterNameFn         func() string
	logger                mlog.LoggerIFace
	commandRPCTimeout     time.Duration
	streamSnapshotTimeout time.Duration
	closeWaitTimeout      time.Duration

	handlerMu sync.RWMutex
	local     LocalRunnerCommandHandler

	pendingMu sync.Mutex
	pending   map[string]*pendingRunnerRPC

	closeMu sync.RWMutex
	closed  atomic.Bool
	runCtx  context.Context
	cancel  context.CancelFunc
	cmdSem  chan struct{}
	wg      sync.WaitGroup
}

var _ RunnerCommandRouter = (*ClusterRunnerRouter)(nil)

func NewClusterRunnerRouter(cfg ClusterRunnerRouterConfig) *ClusterRunnerRouter {
	cmdTimeout := cfg.CommandRPCTimeout
	if cmdTimeout <= 0 {
		cmdTimeout = defaultRunnerCommandRPCTimeout
	}
	snapTimeout := cfg.StreamSnapshotTimeout
	if snapTimeout <= 0 {
		snapTimeout = defaultStreamSnapshotRPCTimeout
	}
	maxConc := cfg.MaxConcurrentCommands
	if maxConc <= 0 {
		maxConc = defaultRouterCommandConcurrency
	}
	closeWait := cfg.CloseWaitTimeout
	if closeWait <= 0 {
		closeWait = defaultRouterCloseWaitTimeout
	}
	runCtx, cancel := context.WithCancel(context.Background())
	return &ClusterRunnerRouter{
		transport:             cfg.Transport,
		keyFn:                 cfg.KeyFn,
		clusterNameFn:         cfg.ClusterNameFn,
		logger:                cfg.Logger,
		commandRPCTimeout:     cmdTimeout,
		streamSnapshotTimeout: snapTimeout,
		closeWaitTimeout:      closeWait,
		pending:               make(map[string]*pendingRunnerRPC),
		runCtx:                runCtx,
		cancel:                cancel,
		cmdSem:                make(chan struct{}, maxConc),
	}
}

// BindLocalHandler attaches the local command executor (typically *Orchestrator).
func (r *ClusterRunnerRouter) BindLocalHandler(h LocalRunnerCommandHandler) {
	r.handlerMu.Lock()
	r.local = h
	r.handlerMu.Unlock()
}

func (r *ClusterRunnerRouter) localHandler() LocalRunnerCommandHandler {
	r.handlerMu.RLock()
	h := r.local
	r.handlerMu.RUnlock()
	return h
}

// Close cancels in-flight RPCs and waits up to CloseWaitTimeout for inbound handlers to finish.
func (r *ClusterRunnerRouter) Close() {
	r.closeMu.Lock()
	if r.closed.Swap(true) {
		r.closeMu.Unlock()
		return
	}
	r.cancel()
	r.closeMu.Unlock()

	done := make(chan struct{})
	go func() {
		r.wg.Wait()
		close(done)
	}()

	timer := time.NewTimer(r.closeWaitTimeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		r.logWarn("Timed out waiting for routed runner command handlers during shutdown",
			mlog.Duration("timeout", r.closeWaitTimeout),
		)
	}
}

func (r *ClusterRunnerRouter) logWarn(msg string, fields ...mlog.Field) {
	if r.logger != nil {
		r.logger.Warn(msg, fields...)
	}
}

func (r *ClusterRunnerRouter) clusterName() string {
	if r.clusterNameFn != nil {
		if name := strings.TrimSpace(r.clusterNameFn()); name != "" {
			return name
		}
	}
	return "default"
}

func (r *ClusterRunnerRouter) selfNodeID() string {
	if r.transport == nil {
		return ""
	}
	return strings.TrimSpace(r.transport.GetClusterId())
}

// StreamSnapshotBudget returns the configured end-to-end timeout budget for snapshot lookups.
func (r *ClusterRunnerRouter) StreamSnapshotBudget() time.Duration {
	if r == nil || r.streamSnapshotTimeout <= 0 {
		return defaultStreamSnapshotRPCTimeout
	}
	return r.streamSnapshotTimeout
}

// IsPeerPresent reports whether nodeID is a live non-self cluster member in discovery,
// regardless of whether it advertises Slice 1B agent routing capabilities.
// Prefers lock-free/in-memory HasLivePeer to avoid triggering DB schema-version queries.
func (r *ClusterRunnerRouter) IsPeerPresent(nodeID string) bool {
	nodeID = strings.TrimSpace(nodeID)
	if nodeID == "" || r.transport == nil || r.closed.Load() {
		return false
	}
	selfID := r.selfNodeID()
	if selfID == "" || nodeID == selfID {
		return false
	}
	if fastPresence, ok := r.transport.(livePeerPresenceTransport); ok {
		return fastPresence.HasLivePeer(nodeID)
	}
	infos, err := r.transport.GetClusterInfos()
	if err != nil {
		return false
	}
	for _, info := range infos {
		if info != nil && info.Id == nodeID && strings.TrimSpace(info.IPAddress) != "" {
			return true
		}
	}
	return false
}

// IsPeerLive reports whether nodeID is a live remote peer (excluding self) that
// supports Slice 1B agent runner routing (when the transport advertises capabilities).
func (r *ClusterRunnerRouter) IsPeerLive(nodeID string) bool {
	if !r.IsPeerPresent(nodeID) {
		return false
	}
	if capTransport, ok := r.transport.(peerCapabilityTransport); ok {
		return capTransport.PeerSupportsCapability(strings.TrimSpace(nodeID), clusterCapAgentRunnerRouter)
	}
	return true
}

// ResolvePeerNodeIDByHash resolves a compact 16-hex SHA-256 owner hash tag against all
// cluster peers returned by GetClusterInfos() so 128-rune node IDs always resolve cleanly (Major #2).
func (r *ClusterRunnerRouter) ResolvePeerNodeIDByHash(hash string) string {
	hash = strings.TrimSpace(hash)
	if hash == "" || r.transport == nil {
		return ""
	}
	infos, err := r.transport.GetClusterInfos()
	if err != nil {
		return ""
	}
	for _, info := range infos {
		if info == nil || strings.TrimSpace(info.Id) == "" {
			continue
		}
		if model.PostRepairOwnerHash(info.Id) == hash {
			return strings.TrimSpace(info.Id)
		}
	}
	return ""
}

// --- Encryption (AES-256-GCM with domain separation, fail-closed) ---

func deriveRunnerRouterEncKey(authKey []byte, clusterName string) []byte {
	if len(authKey) == 0 {
		return nil
	}
	h := sha256.New()
	h.Write([]byte(runnerRouterEncKeyDomainPrefix))
	h.Write(authKey)
	h.Write([]byte{0})
	h.Write([]byte(clusterName))
	return h.Sum(nil)
}

func runnerRouterAAD(clusterName string, event model.ClusterEvent, targetNodeID string) []byte {
	return []byte(clusterName + "\x00" + string(event) + "\x00" + targetNodeID)
}

func (r *ClusterRunnerRouter) sealEnvelope(event model.ClusterEvent, targetNodeID string, payload any) ([]byte, error) {
	if strings.TrimSpace(targetNodeID) == "" {
		return nil, errors.New("runner router target node ID is empty")
	}
	if r.keyFn == nil {
		return nil, errors.New("runner router encryption key provider is nil")
	}
	authKey := r.keyFn()
	clusterName := r.clusterName()
	encKey := deriveRunnerRouterEncKey(authKey, clusterName)
	if len(encKey) == 0 {
		return nil, errors.New("runner router encryption key is unavailable")
	}
	defer clear(encKey)

	plain, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal runner router envelope: %w", err)
	}
	defer clear(plain)

	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, fmt.Errorf("init runner router AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init runner router AES-GCM: %w", err)
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("generate runner router nonce: %w", err)
	}
	aad := runnerRouterAAD(clusterName, event, targetNodeID)
	return gcm.Seal(nonce, nonce, plain, aad), nil
}

func (r *ClusterRunnerRouter) openEnvelope(event model.ClusterEvent, ciphertext []byte, out any) error {
	selfID := r.selfNodeID()
	if selfID == "" {
		return errors.New("runner router local node ID is empty")
	}
	if r.keyFn == nil {
		return errors.New("runner router encryption key provider is nil")
	}
	authKey := r.keyFn()
	clusterName := r.clusterName()
	encKey := deriveRunnerRouterEncKey(authKey, clusterName)
	if len(encKey) == 0 {
		return errors.New("runner router encryption key is unavailable")
	}
	defer clear(encKey)

	block, err := aes.NewCipher(encKey)
	if err != nil {
		return fmt.Errorf("init runner router AES cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return fmt.Errorf("init runner router AES-GCM: %w", err)
	}
	nonceSize := gcm.NonceSize()
	if len(ciphertext) < nonceSize+gcm.Overhead() {
		return errors.New("encrypted runner router payload too short")
	}
	aad := runnerRouterAAD(clusterName, event, selfID)
	plain, err := gcm.Open(nil, ciphertext[:nonceSize], ciphertext[nonceSize:], aad)
	if err != nil {
		return fmt.Errorf("decrypt runner router envelope: %w", err)
	}
	defer clear(plain)

	if err := json.Unmarshal(plain, out); err != nil {
		return fmt.Errorf("unmarshal runner router envelope: %w", err)
	}
	return nil
}

// --- Typed error codec ---

const (
	errCodeRunnerNotConnected       = "runner_not_connected"
	errCodeRunnerConnChanged        = "runner_conn_changed"
	errCodeRunnerQueueFull          = "runner_queue_full"
	errCodeRunnerWriteTimeout       = "runner_write_timeout"
	errCodeProviderAuthNotFound     = "provider_auth_not_found"
	errCodeProviderAuthBusy         = "provider_auth_busy"
	errCodeProviderAuthUnsupported  = "provider_auth_unsupported"
	errCodeProviderAuthDisabled     = "provider_auth_disabled"
	errCodeProviderAuthInvalidReq   = "provider_auth_invalid_req"
	errCodeProviderAuthSessionEnd   = "provider_auth_session_end"
	errCodeProviderAuthCancelFailed = "provider_auth_cancel_failed"
	errCodeProviderAuthNodeMismatch = "provider_auth_node_mismatch"
	errCodeContextCanceled          = "context_canceled"
	errCodeContextDeadlineExceeded  = "context_deadline_exceeded"
	errCodeInvalidRuntimeStatus     = "invalid_runtime_status"
	errCodeNoActiveRun              = "no_active_run"
	errCodePeerUnavailable          = "peer_unavailable"
	errCodePeerRoutingUnsupported   = "peer_routing_unsupported"
	errCodeStoreConflict            = "store_conflict"
	errCodeStoreNotFound            = "store_not_found"
	errCodeInternal                 = "internal"
)

func encodeRouterError(err error) (string, string) {
	if err == nil {
		return "", ""
	}
	msg := err.Error()
	if len(msg) > maxRouterWireErrBytes {
		msg = truncateRunes(msg, maxRouterWireErrBytes)
	}
	var conflictErr *store.ErrConflict
	var notFoundErr *store.ErrNotFound
	switch {
	case errors.Is(err, ErrRunnerNotConnected):
		return errCodeRunnerNotConnected, msg
	case errors.Is(err, ErrRunnerConnChanged):
		return errCodeRunnerConnChanged, msg
	case errors.Is(err, ErrRunnerQueueFull):
		return errCodeRunnerQueueFull, msg
	case errors.Is(err, ErrRunnerWriteTimeout):
		return errCodeRunnerWriteTimeout, msg
	case errors.Is(err, ErrProviderAuthNotFound):
		return errCodeProviderAuthNotFound, msg
	case errors.Is(err, ErrProviderAuthBusy):
		return errCodeProviderAuthBusy, msg
	case errors.Is(err, ErrProviderAuthUnsupported):
		return errCodeProviderAuthUnsupported, msg
	case errors.Is(err, ErrProviderAuthDisabled):
		return errCodeProviderAuthDisabled, msg
	case errors.Is(err, ErrProviderAuthInvalidReq):
		return errCodeProviderAuthInvalidReq, msg
	case errors.Is(err, ErrProviderAuthSessionEnd):
		return errCodeProviderAuthSessionEnd, msg
	case errors.Is(err, ErrProviderAuthCancelFailed):
		return errCodeProviderAuthCancelFailed, msg
	case errors.Is(err, ErrProviderAuthNodeMismatch):
		return errCodeProviderAuthNodeMismatch, msg
	case errors.Is(err, ErrInvalidRuntimeStatus):
		return errCodeInvalidRuntimeStatus, msg
	case errors.Is(err, ErrNoActiveRun):
		return errCodeNoActiveRun, msg
	case errors.Is(err, ErrPeerUnavailable):
		return errCodePeerUnavailable, msg
	case errors.Is(err, ErrPeerRoutingUnsupported):
		return errCodePeerRoutingUnsupported, msg
	case errors.As(err, &conflictErr):
		return errCodeStoreConflict, msg
	case errors.As(err, &notFoundErr):
		return errCodeStoreNotFound, msg
	case errors.Is(err, context.Canceled):
		return errCodeContextCanceled, msg
	case errors.Is(err, context.DeadlineExceeded):
		return errCodeContextDeadlineExceeded, msg
	default:
		return errCodeInternal, msg
	}
}

func decodeRouterError(code, msg string) error {
	if code == "" && msg == "" {
		return nil
	}
	wrap := func(sentinel error) error {
		if msg == "" || msg == sentinel.Error() {
			return sentinel
		}
		return fmt.Errorf("%w: %s", sentinel, msg)
	}
	switch code {
	case errCodeRunnerNotConnected:
		return wrap(ErrRunnerNotConnected)
	case errCodeRunnerConnChanged:
		return wrap(ErrRunnerConnChanged)
	case errCodeRunnerQueueFull:
		return wrap(ErrRunnerQueueFull)
	case errCodeRunnerWriteTimeout:
		return wrap(ErrRunnerWriteTimeout)
	case errCodeProviderAuthNotFound:
		return wrap(ErrProviderAuthNotFound)
	case errCodeProviderAuthBusy:
		return wrap(ErrProviderAuthBusy)
	case errCodeProviderAuthUnsupported:
		return wrap(ErrProviderAuthUnsupported)
	case errCodeProviderAuthDisabled:
		return wrap(ErrProviderAuthDisabled)
	case errCodeProviderAuthInvalidReq:
		return wrap(ErrProviderAuthInvalidReq)
	case errCodeProviderAuthSessionEnd:
		return wrap(ErrProviderAuthSessionEnd)
	case errCodeProviderAuthCancelFailed:
		return wrap(ErrProviderAuthCancelFailed)
	case errCodeProviderAuthNodeMismatch:
		return wrap(ErrProviderAuthNodeMismatch)
	case errCodeInvalidRuntimeStatus:
		return wrap(ErrInvalidRuntimeStatus)
	case errCodeNoActiveRun:
		return wrap(ErrNoActiveRun)
	case errCodePeerUnavailable:
		return wrap(ErrPeerUnavailable)
	case errCodePeerRoutingUnsupported:
		return wrap(ErrPeerRoutingUnsupported)
	case errCodeStoreConflict:
		return store.NewErrConflict("AgentHarness", errors.New(msg), msg)
	case errCodeStoreNotFound:
		return store.NewErrNotFound("AgentHarness", msg)
	case errCodeContextCanceled:
		return wrap(context.Canceled)
	case errCodeContextDeadlineExceeded:
		return wrap(context.DeadlineExceeded)
	default:
		if msg != "" {
			return errors.New(msg)
		}
		return errors.New("remote runner command failed")
	}
}

// --- Core RPC & fire-and-forget transport ---

func (r *ClusterRunnerRouter) sendEncrypted(ctx context.Context, event model.ClusterEvent, targetNodeID string, payload any) error {
	if r.transport == nil || r.closed.Load() {
		return ErrRunnerNotConnected
	}
	ct, err := r.sealEnvelope(event, targetNodeID, payload)
	if err != nil {
		return err
	}
	msg := &model.ClusterMessage{
		Event:    event,
		SendType: model.ClusterSendReliable,
		Data:     ct,
	}
	if ctxSender, ok := r.transport.(contextNodeClusterTransport); ok {
		return ctxSender.SendClusterMessageToNodeContext(ctx, targetNodeID, msg)
	}
	return r.transport.SendClusterMessageToNode(targetNodeID, msg)
}

func (r *ClusterRunnerRouter) callSync(ctx context.Context, targetNodeID string, defaultTimeout time.Duration, cmd runnerClusterCommandWire) (runnerClusterReplyWire, error) {
	var zero runnerClusterReplyWire
	if r.closed.Load() || r.runCtx.Err() != nil {
		return zero, context.Canceled
	}
	if r.transport == nil {
		return zero, ErrRunnerNotConnected
	}
	targetNodeID = strings.TrimSpace(targetNodeID)
	if !r.IsPeerLive(targetNodeID) {
		if r.IsPeerPresent(targetNodeID) {
			return zero, ErrPeerRoutingUnsupported
		}
		return zero, ErrPeerUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return zero, err
	}

	rpcCtx, cancel := context.WithTimeout(ctx, defaultTimeout)
	defer cancel()

	reqID := model.NewId()
	cmd.Version = runnerRouterWireVersion
	cmd.ReqID = reqID
	cmd.SourceNodeID = r.selfNodeID()
	if dl, ok := rpcCtx.Deadline(); ok {
		cmd.TimeoutMS = max(time.Until(dl).Milliseconds(), 1)
		cmd.DeadlineUnixMS = dl.UnixMilli()
	}

	p := &pendingRunnerRPC{
		targetNodeID: targetNodeID,
		op:           cmd.Op,
		replyCh:      make(chan runnerClusterReplyWire, 1),
	}
	r.pendingMu.Lock()
	r.pending[reqID] = p
	r.pendingMu.Unlock()

	defer func() {
		r.pendingMu.Lock()
		delete(r.pending, reqID)
		r.pendingMu.Unlock()
	}()

	if err := r.sendEncrypted(rpcCtx, ClusterEventAgentRunnerCommand, targetNodeID, &cmd); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(rpcCtx.Err(), context.DeadlineExceeded) {
			return zero, fmt.Errorf("%w: %w", ErrRunnerWriteTimeout, context.DeadlineExceeded)
		}
		if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return zero, context.Canceled
		}
		if !errors.Is(err, ErrRunnerNotConnected) && !r.IsPeerLive(targetNodeID) {
			if r.IsPeerPresent(targetNodeID) {
				return zero, fmt.Errorf("%w: %v", ErrPeerRoutingUnsupported, err)
			}
			return zero, fmt.Errorf("%w: %v", ErrPeerUnavailable, err)
		}
		return zero, err
	}

	select {
	case reply := <-p.replyCh:
		return reply, nil
	case <-rpcCtx.Done():
		if errors.Is(ctx.Err(), context.Canceled) {
			return zero, context.Canceled
		}
		return zero, fmt.Errorf("%w: %w", ErrRunnerWriteTimeout, context.DeadlineExceeded)
	case <-r.runCtx.Done():
		return zero, context.Canceled
	}
}

func (r *ClusterRunnerRouter) sendAsync(targetNodeID string, cmd runnerClusterCommandWire) error {
	if r.closed.Load() || r.runCtx.Err() != nil || r.transport == nil {
		return ErrRunnerNotConnected
	}
	targetNodeID = strings.TrimSpace(targetNodeID)
	if !r.IsPeerLive(targetNodeID) {
		return ErrRunnerNotConnected
	}
	cmd.Version = runnerRouterWireVersion
	cmd.SourceNodeID = r.selfNodeID()
	if err := r.sendEncrypted(r.runCtx, ClusterEventAgentRunnerCommand, targetNodeID, &cmd); err != nil {
		if !errors.Is(err, ErrRunnerNotConnected) && !r.IsPeerLive(targetNodeID) {
			return fmt.Errorf("%w: %v", ErrRunnerNotConnected, err)
		}
		return err
	}
	return nil
}

// --- RunnerCommandRouter outbound methods ---

func (r *ClusterRunnerRouter) StartTurn(ctx context.Context, targetNodeID, envID string, payload ServerStartTurnPayload) (uint64, error) {
	return r.StartTurnWithAdmission(ctx, targetNodeID, envID, payload, false, 0)
}

func (r *ClusterRunnerRouter) StartTurnWithAdmission(ctx context.Context, targetNodeID, envID string, payload ServerStartTurnPayload, freshlyAdmitted bool, observedEnvRev int64) (uint64, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return 0, fmt.Errorf("marshal start_turn payload: %w", err)
	}
	defer clear(raw)
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:              routerOpStartTurn,
		EnvID:           envID,
		FreshlyAdmitted: freshlyAdmitted,
		ObservedEnvRev:  observedEnvRev,
		Payload:         raw,
	})
	if err != nil {
		return 0, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return 0, replyErr
	}
	return reply.ConnGen, nil
}

func (r *ClusterRunnerRouter) RespondRequest(ctx context.Context, targetNodeID, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal respond_request payload: %w", err)
	}
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:      routerOpRespondRequest,
		EnvID:   envID,
		Payload: raw,
	})
	if err != nil {
		return nil, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return nil, replyErr
	}
	return reply.RuntimeReq, nil
}

func (r *ClusterRunnerRouter) InterruptTurnSync(ctx context.Context, targetNodeID, envID string, payload ServerInterruptTurnPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal interrupt_turn payload: %w", err)
	}
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:      routerOpInterruptTurnSync,
		EnvID:   envID,
		Payload: raw,
	})
	if err != nil {
		return err
	}
	return decodeRouterError(reply.ErrCode, reply.ErrMsg)
}

func (r *ClusterRunnerRouter) CancelRun(ctx context.Context, targetNodeID, envID, threadID, runID, reason string, skipDrain bool) error {
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:           routerOpCancelRun,
		EnvID:        envID,
		ThreadID:     threadID,
		RunID:        runID,
		CancelReason: reason,
		NoDrain:      skipDrain,
	})
	if err != nil {
		return err
	}
	return decodeRouterError(reply.ErrCode, reply.ErrMsg)
}

func (r *ClusterRunnerRouter) StartProviderAuth(ctx context.Context, targetNodeID, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
	raw, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("marshal provider_auth_start request: %w", err)
	}
	defer clear(raw)

	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:         routerOpStartProviderAuth,
		EnvID:      envID,
		UserID:     userID,
		SessionID:  sessionID,
		ProviderID: providerID,
		Payload:    raw,
	})
	if err != nil {
		return nil, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return nil, replyErr
	}
	if reply.AuthView == nil {
		return nil, ErrProviderAuthSessionEnd
	}
	return reply.AuthView, nil
}

func (r *ClusterRunnerRouter) SubmitProviderAuth(ctx context.Context, targetNodeID, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	if !r.IsPeerLive(targetNodeID) {
		if r.IsPeerPresent(targetNodeID) {
			// Target is a live pre-Slice-1B peer during a rolling upgrade; return ErrPeerRoutingUnsupported
			// so the caller checks authoritative DB ownership (reconciling moved runners while preserving
			// live attempts still bound to the legacy peer).
			return ErrPeerRoutingUnsupported
		}
		// Peer is not in local discovery yet (e.g. cold start or partition); return retryable ErrPeerUnavailable
		// so the caller checks authoritative DB ownership instead of blindly expiring a live attempt.
		return ErrPeerUnavailable
	}
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:          routerOpSubmitProviderAuth,
		EnvID:       envID,
		ExpectedGen: expectedGen,
		AttemptID:   attemptID,
		CallbackURL: callbackURL,
	})
	if err != nil {
		return err
	}
	return decodeRouterError(reply.ErrCode, reply.ErrMsg)
}

func (r *ClusterRunnerRouter) CancelProviderAuth(ctx context.Context, targetNodeID, envID string, expectedGen uint64, attemptID string) error {
	if !r.IsPeerLive(targetNodeID) {
		if r.IsPeerPresent(targetNodeID) {
			// Target is a live pre-Slice-1B peer during a rolling upgrade; return ErrPeerRoutingUnsupported
			// so the caller checks authoritative DB ownership before deciding whether to cancel.
			return ErrPeerRoutingUnsupported
		}
		return ErrPeerUnavailable
	}
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:          routerOpCancelProviderAuth,
		EnvID:       envID,
		ExpectedGen: expectedGen,
		AttemptID:   attemptID,
	})
	if err != nil {
		return err
	}
	return decodeRouterError(reply.ErrCode, reply.ErrMsg)
}

func (r *ClusterRunnerRouter) GetRunStreamSnapshot(ctx context.Context, targetNodeID, runID string) (*RunStreamSnapshot, bool, error) {
	reply, err := r.callSync(ctx, targetNodeID, r.streamSnapshotTimeout, runnerClusterCommandWire{
		Op:    routerOpGetRunStreamSnapshot,
		RunID: runID,
	})
	if err != nil {
		return nil, false, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return nil, false, replyErr
	}
	if !reply.Found || reply.StreamSnap == nil {
		return nil, false, nil
	}
	return reply.StreamSnap, true, nil
}

func (r *ClusterRunnerRouter) SteerTurn(ctx context.Context, targetNodeID, envID string, payload ServerSteerTurnPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal steer_turn payload: %w", err)
	}
	defer clear(raw)
	reply, err := r.callSync(ctx, targetNodeID, r.commandRPCTimeout, runnerClusterCommandWire{
		Op:      routerOpSteerTurn,
		EnvID:   envID,
		Payload: raw,
	})
	if err != nil {
		return err
	}
	return decodeRouterError(reply.ErrCode, reply.ErrMsg)
}

func (r *ClusterRunnerRouter) InterruptTurnAsync(targetNodeID, envID string, payload ServerInterruptTurnPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal interrupt_turn payload: %w", err)
	}
	return r.sendAsync(targetNodeID, runnerClusterCommandWire{
		Op:      routerOpInterruptTurnAsync,
		EnvID:   envID,
		Payload: raw,
	})
}

func (r *ClusterRunnerRouter) ProbeProviders(targetNodeID, envID string, payload ServerProbeProvidersPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal probe_providers payload: %w", err)
	}
	return r.sendAsync(targetNodeID, runnerClusterCommandWire{
		Op:      routerOpProbeProviders,
		EnvID:   envID,
		Payload: raw,
	})
}

func (r *ClusterRunnerRouter) UnloadThread(targetNodeID, envID string, payload ServerUnloadThreadPayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal unload_thread payload: %w", err)
	}
	return r.sendAsync(targetNodeID, runnerClusterCommandWire{
		Op:      routerOpUnloadThread,
		EnvID:   envID,
		Payload: raw,
	})
}

func (r *ClusterRunnerRouter) GenerateTitle(targetNodeID, envID string, payload ServerGenerateTitlePayload) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal generate_title payload: %w", err)
	}
	return r.sendAsync(targetNodeID, runnerClusterCommandWire{
		Op:      routerOpGenerateTitle,
		EnvID:   envID,
		Payload: raw,
	})
}

func (r *ClusterRunnerRouter) CloseEnvironment(ctx context.Context, targetNodeID, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64) (bool, error) {
	applied, _, err := r.CloseEnvironmentWithSnapshots(ctx, targetNodeID, envID, intentionalSuspend, cancelReason, expectedTokenHash, expectedMaxConnRev, false, false, nil)
	return applied, err
}

func (r *ClusterRunnerRouter) CloseEnvironmentWithSnapshots(ctx context.Context, targetNodeID, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64, detachOnly bool, cancelAll bool, runIDs []string) (bool, []*DetachedRunSnapshot, error) {
	timeout := min(r.commandRPCTimeout, defaultCloseEnvironmentRPCTimeout)
	reply, err := r.callSync(ctx, targetNodeID, timeout, runnerClusterCommandWire{
		Op:                 routerOpCloseEnvironment,
		EnvID:              envID,
		IntentionalSuspend: intentionalSuspend,
		DetachOnly:         detachOnly,
		CancelAll:          cancelAll,
		RunIDs:             runIDs,
		CancelReason:       cancelReason,
		ExpectedTokenHash:  expectedTokenHash,
		ExpectedMaxConnRev: expectedMaxConnRev,
	})
	if err != nil {
		return false, nil, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return false, nil, replyErr
	}
	return reply.Found, reply.DetachedSnapshots, nil
}

func (r *ClusterRunnerRouter) FetchDetachedRunSnapshots(ctx context.Context, targetNodeID, envID string, runIDs []string) ([]*DetachedRunSnapshot, error) {
	if len(runIDs) == 0 {
		return nil, nil
	}
	timeout := min(r.commandRPCTimeout, defaultCloseEnvironmentRPCTimeout)
	reply, err := r.callSync(ctx, targetNodeID, timeout, runnerClusterCommandWire{
		Op:     routerOpFetchDetachedSnapshots,
		EnvID:  envID,
		RunIDs: runIDs,
	})
	if err != nil {
		return nil, err
	}
	if replyErr := decodeRouterError(reply.ErrCode, reply.ErrMsg); replyErr != nil {
		return nil, replyErr
	}
	return reply.DetachedSnapshots, nil
}

func (r *ClusterRunnerRouter) AckDetachedSnapshots(targetNodeID, envID string, runIDs []string) error {
	if len(runIDs) == 0 {
		return nil
	}
	return r.sendAsync(targetNodeID, runnerClusterCommandWire{
		Op:     routerOpAckDetachedSnapshots,
		EnvID:  envID,
		RunIDs: runIDs,
	})
}

// --- Inbound cluster message handlers (non-blocking on cluster fast lane) ---

// HandleClusterCommand processes an incoming ClusterEventAgentRunnerCommand message.
// Execution is offloaded onto a bounded goroutine pool so the cluster fast-lane worker never blocks.
func (r *ClusterRunnerRouter) HandleClusterCommand(msg *model.ClusterMessage) {
	if msg == nil || len(msg.Data) == 0 || r.closed.Load() {
		return
	}

	var cmd runnerClusterCommandWire
	if err := r.openEnvelope(ClusterEventAgentRunnerCommand, msg.Data, &cmd); err != nil {
		r.logWarn("Rejected invalid or undecryptable routed runner command", mlog.Err(err))
		return
	}
	if cmd.Version != runnerRouterWireVersion || cmd.SourceNodeID == "" || cmd.SourceNodeID == r.selfNodeID() {
		return
	}

	r.closeMu.RLock()
	if r.closed.Load() {
		r.closeMu.RUnlock()
		return
	}
	select {
	case r.cmdSem <- struct{}{}:
		r.wg.Add(1)
		r.closeMu.RUnlock()
	default:
		r.closeMu.RUnlock()
		r.logWarn("Routed runner command lane saturated; dropping incoming command",
			mlog.String("op", cmd.Op),
			mlog.String("req_id", cmd.ReqID),
			mlog.String("source_node_id", cmd.SourceNodeID),
		)
		return
	}

	go func() {
		defer r.wg.Done()
		defer func() { <-r.cmdSem }()
		r.executeInboundCommand(cmd)
	}()
}

// HandleClusterReply processes an incoming ClusterEventAgentRunnerReply message in O(1) non-blocking time.
func (r *ClusterRunnerRouter) HandleClusterReply(msg *model.ClusterMessage) {
	if msg == nil || len(msg.Data) == 0 || r.closed.Load() {
		return
	}

	var reply runnerClusterReplyWire
	if err := r.openEnvelope(ClusterEventAgentRunnerReply, msg.Data, &reply); err != nil {
		r.logWarn("Rejected invalid or undecryptable routed runner reply", mlog.Err(err))
		return
	}
	if reply.Version != runnerRouterWireVersion || reply.ReqID == "" || reply.SourceNodeID == "" {
		return
	}

	r.pendingMu.Lock()
	p := r.pending[reply.ReqID]
	r.pendingMu.Unlock()
	if p == nil || p.targetNodeID != reply.SourceNodeID || p.op != reply.Op {
		return
	}

	select {
	case p.replyCh <- reply:
	default:
	}
}

func (r *ClusterRunnerRouter) executeInboundCommand(cmd runnerClusterCommandWire) {
	defer clear(cmd.Payload)

	handler := r.localHandler()
	if handler == nil {
		if cmd.ReqID != "" {
			r.sendReply(r.runCtx, cmd.SourceNodeID, runnerClusterReplyWire{
				Version:      runnerRouterWireVersion,
				ReqID:        cmd.ReqID,
				SourceNodeID: r.selfNodeID(),
				Op:           cmd.Op,
				ErrCode:      errCodeRunnerNotConnected,
				ErrMsg:       ErrRunnerNotConnected.Error(),
			})
		}
		return
	}

	// Fire-and-forget commands (no reply, no timer needed).
	if cmd.ReqID == "" {
		switch cmd.Op {
		case routerOpSteerTurn:
			var p ServerSteerTurnPayload
			if json.Unmarshal(cmd.Payload, &p) == nil {
				_ = handler.HandleRemoteSteerTurn(r.runCtx, cmd.EnvID, p)
			}
		case routerOpInterruptTurnAsync:
			var p ServerInterruptTurnPayload
			if json.Unmarshal(cmd.Payload, &p) == nil {
				handler.HandleRemoteInterruptTurnAsync(cmd.EnvID, p)
			}
		case routerOpProbeProviders:
			var p ServerProbeProvidersPayload
			if json.Unmarshal(cmd.Payload, &p) == nil {
				handler.HandleRemoteProbeProviders(cmd.EnvID, p)
			}
		case routerOpUnloadThread:
			var p ServerUnloadThreadPayload
			if json.Unmarshal(cmd.Payload, &p) == nil {
				handler.HandleRemoteUnloadThread(cmd.EnvID, p)
			}
		case routerOpGenerateTitle:
			var p ServerGenerateTitlePayload
			if json.Unmarshal(cmd.Payload, &p) == nil {
				handler.HandleRemoteGenerateTitle(cmd.EnvID, p)
			}
		case routerOpCloseEnvironment:
			_, _ = handler.HandleRemoteCloseEnvironmentWithSnapshots(cmd.EnvID, cmd.IntentionalSuspend, cmd.CancelReason, cmd.ExpectedTokenHash, cmd.ExpectedMaxConnRev, cmd.DetachOnly, cmd.CancelAll, cmd.RunIDs)
		case routerOpAckDetachedSnapshots:
			handler.HandleRemoteAckDetachedSnapshots(cmd.EnvID, cmd.RunIDs)
		}
		return
	}

	budget := r.commandRPCTimeout
	if cmd.TimeoutMS > 0 {
		maxMS := maxRemoteCommandBudget.Milliseconds()
		if cmd.TimeoutMS >= maxMS {
			budget = maxRemoteCommandBudget
		} else {
			budget = time.Duration(cmd.TimeoutMS) * time.Millisecond
		}
	}
	if cmd.DeadlineUnixMS > 0 {
		remaining := time.Until(time.UnixMilli(cmd.DeadlineUnixMS))
		if remaining <= 0 {
			// Command already expired in transit; reject before executing side effects.
			r.sendReply(r.runCtx, cmd.SourceNodeID, runnerClusterReplyWire{
				Version:      runnerRouterWireVersion,
				ReqID:        cmd.ReqID,
				SourceNodeID: r.selfNodeID(),
				Op:           cmd.Op,
				ErrCode:      errCodeContextDeadlineExceeded,
				ErrMsg:       context.DeadlineExceeded.Error(),
			})
			return
		}
		if remaining < budget {
			budget = remaining
		}
	}
	execCtx, cancel := context.WithTimeout(r.runCtx, budget)
	defer cancel()

	// Sync RPC commands (strictly single-hop local execution + encrypted reply).
	reply := runnerClusterReplyWire{
		Version:      runnerRouterWireVersion,
		ReqID:        cmd.ReqID,
		SourceNodeID: r.selfNodeID(),
		Op:           cmd.Op,
	}

	var execErr error
	switch cmd.Op {
	case routerOpStartTurn:
		var p ServerStartTurnPayload
		if err := json.Unmarshal(cmd.Payload, &p); err != nil {
			execErr = fmt.Errorf("invalid start_turn payload: %w", err)
		} else {
			reply.ConnGen, execErr = handler.HandleRemoteStartTurnWithAdmission(execCtx, cmd.EnvID, p, cmd.FreshlyAdmitted, cmd.ObservedEnvRev)
		}

	case routerOpSteerTurn:
		var p ServerSteerTurnPayload
		if err := json.Unmarshal(cmd.Payload, &p); err != nil {
			execErr = fmt.Errorf("invalid steer_turn payload: %w", err)
		} else {
			execErr = handler.HandleRemoteSteerTurn(execCtx, cmd.EnvID, p)
		}

	case routerOpRespondRequest:
		var p ServerRespondRequestPayload
		if err := json.Unmarshal(cmd.Payload, &p); err != nil {
			execErr = fmt.Errorf("invalid respond_request payload: %w", err)
		} else {
			reply.RuntimeReq, execErr = handler.HandleRemoteRespondRequest(execCtx, cmd.EnvID, p)
		}

	case routerOpInterruptTurnSync:
		var p ServerInterruptTurnPayload
		if err := json.Unmarshal(cmd.Payload, &p); err != nil {
			execErr = fmt.Errorf("invalid interrupt_turn payload: %w", err)
		} else {
			execErr = handler.HandleRemoteInterruptTurnSync(execCtx, cmd.EnvID, p)
		}

	case routerOpCancelRun:
		execErr = handler.HandleRemoteCancelRun(execCtx, cmd.EnvID, cmd.ThreadID, cmd.RunID, cmd.CancelReason, cmd.NoDrain)

	case routerOpCloseEnvironment:
		reply.Found, reply.DetachedSnapshots = handler.HandleRemoteCloseEnvironmentWithSnapshots(cmd.EnvID, cmd.IntentionalSuspend, cmd.CancelReason, cmd.ExpectedTokenHash, cmd.ExpectedMaxConnRev, cmd.DetachOnly, cmd.CancelAll, cmd.RunIDs)

	case routerOpFetchDetachedSnapshots:
		reply.DetachedSnapshots = handler.HandleRemoteFetchDetachedSnapshots(cmd.EnvID, cmd.RunIDs)
		reply.Found = len(reply.DetachedSnapshots) > 0

	case routerOpStartProviderAuth:
		var req StartProviderAuthRequest
		if err := json.Unmarshal(cmd.Payload, &req); err != nil {
			execErr = ErrProviderAuthInvalidReq
		} else {
			reply.AuthView, execErr = handler.HandleRemoteStartProviderAuth(execCtx, cmd.UserID, cmd.SessionID, cmd.EnvID, cmd.ProviderID, req)
		}

	case routerOpSubmitProviderAuth:
		execErr = handler.HandleRemoteSubmitProviderAuth(execCtx, cmd.EnvID, cmd.ExpectedGen, cmd.AttemptID, cmd.CallbackURL)

	case routerOpCancelProviderAuth:
		execErr = handler.HandleRemoteCancelProviderAuth(execCtx, cmd.EnvID, cmd.ExpectedGen, cmd.AttemptID)

	case routerOpGetRunStreamSnapshot:
		snap, ok := handler.HandleRemoteGetRunStreamSnapshot(cmd.RunID)
		reply.Found = ok && snap != nil
		reply.StreamSnap = snap

	default:
		execErr = fmt.Errorf("unknown routed runner command %q", cmd.Op)
	}

	if execErr != nil {
		reply.ErrCode, reply.ErrMsg = encodeRouterError(execErr)
	}

	if r.runCtx.Err() != nil {
		return
	}
	r.sendReply(execCtx, cmd.SourceNodeID, reply)
}

func (r *ClusterRunnerRouter) sendReply(ctx context.Context, targetNodeID string, reply runnerClusterReplyWire) {
	if err := r.sendEncrypted(ctx, ClusterEventAgentRunnerReply, targetNodeID, &reply); err != nil && !r.closed.Load() {
		r.logWarn("Failed to send routed runner command reply",
			mlog.String("op", reply.Op),
			mlog.String("req_id", reply.ReqID),
			mlog.String("target_node_id", targetNodeID),
			mlog.Err(err),
		)
	}
}
