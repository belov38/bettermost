// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/pluginapi/cluster"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

var (
	ErrActiveRunsExist      = errors.New("environment has active runs")
	ErrNoActiveRun          = errors.New("no active run on thread")
	ErrSteerNotSupported    = errors.New("active provider does not support steering")
	ErrThreadArchived       = errors.New("agent thread is archived")
	ErrThreadCwdImmutable   = errors.New("working directory cannot be changed after thread creation")
	ErrInvalidRuntimeStatus = errors.New("invalid runtime request resolution status")
	ErrSystemBotCollision   = errors.New("agent system bot username collision")
	ErrProvisionerMismatch  = errors.New("environment provisioner kind does not match active provisioner")
)

// ProviderEligibilityError describes why a provider instance cannot currently be selected or run.
type ProviderEligibilityError struct {
	Reason     string
	ProviderID string
	DriverKind model.AgentDriverKind
	Message    string
}

func (e *ProviderEligibilityError) Error() string {
	return e.Message
}

func checkProviderEligibility(p *model.AgentProviderInstance) *ProviderEligibilityError {
	if p == nil {
		return &ProviderEligibilityError{
			Reason:  "missing",
			Message: "This provider is no longer available in your workspace.",
		}
	}
	name := p.DisplayName
	if name == "" {
		name = string(p.DriverKind)
	}
	if !p.Enabled {
		return &ProviderEligibilityError{
			Reason:     "disabled",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("%s is disabled by administrator.", name),
		}
	}
	if p.Status == "unavailable" {
		return &ProviderEligibilityError{
			Reason:     "unavailable",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("%s is unavailable in this workspace.", name),
		}
	}
	if p.Status == "error" {
		return &ProviderEligibilityError{
			Reason:     "error",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("%s reported an error in this workspace.", name),
		}
	}
	if p.AuthStatus == model.AgentAuthStatusError {
		return &ProviderEligibilityError{
			Reason:     "auth_error",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("Couldn't verify authentication for %s.", name),
		}
	}
	if p.AuthStatus == model.AgentAuthStatusUnknown {
		authNotRequired := p.Capabilities.AuthRequired != nil && !*p.Capabilities.AuthRequired
		if !authNotRequired {
			return &ProviderEligibilityError{
				Reason:     "unknown",
				ProviderID: p.Id,
				DriverKind: p.DriverKind,
				Message:    fmt.Sprintf("We couldn't verify %s in this workspace.", name),
			}
		}
		if p.DriverKind == model.AgentDriverOpenCode && len(p.Models) == 0 {
			return &ProviderEligibilityError{
				Reason:     "no_models",
				ProviderID: p.Id,
				DriverKind: p.DriverKind,
				Message:    fmt.Sprintf("%s has no connected models in this workspace.", name),
			}
		}
		return nil
	}
	if p.DriverKind == model.AgentDriverOpenCode && len(p.Models) == 0 {
		return &ProviderEligibilityError{
			Reason:     "no_models",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("%s has no connected models in this workspace.", name),
		}
	}
	if p.AuthStatus == model.AgentAuthStatusUnauthenticated {
		return &ProviderEligibilityError{
			Reason:     "unauthenticated",
			ProviderID: p.Id,
			DriverKind: p.DriverKind,
			Message:    fmt.Sprintf("Sign in to %s to continue.", name),
		}
	}
	return nil
}

func envMetadataHasProvidersProbed(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return false
	}
	v, ok := m["providers_probed"].(bool)
	return ok && v
}

func (o *Orchestrator) validateProviderForSelection(
	rctx request.CTX,
	envID string,
	providerInstanceID string,
	driverKind model.AgentDriverKind,
	requireExactLegacyMatch bool,
) (*model.AgentProviderInstance, error) {
	if envID == "" {
		return nil, nil
	}
	providers, err := o.store.ListProviderInstancesByEnv(rctx, envID)
	if err != nil {
		return nil, err
	}
	if len(providers) == 0 {
		if providerInstanceID != "" {
			return nil, &ProviderEligibilityError{
				Reason:     "missing",
				ProviderID: providerInstanceID,
				DriverKind: driverKind,
				Message:    "Selected provider is no longer available in this workspace.",
			}
		}
		probed := o.gateway != nil && o.gateway.HasProbedInventory(envID)
		if !probed {
			env, envErr := o.store.GetEnvironment(store.RequestContextWithMaster(rctx), envID)
			if envErr != nil {
				return nil, envErr
			}
			if env != nil && envMetadataHasProvidersProbed(env.Metadata) {
				probed = true
			}
		}
		if probed {
			return nil, &ProviderEligibilityError{
				Reason:     "missing",
				DriverKind: driverKind,
				Message:    fmt.Sprintf("%s is unavailable in this workspace.", string(driverKind)),
			}
		}
		return nil, nil
	}
	if providerInstanceID != "" {
		for _, p := range providers {
			if p.Id == providerInstanceID {
				if eligErr := checkProviderEligibility(p); eligErr != nil {
					return nil, eligErr
				}
				return p, nil
			}
		}
		return nil, &ProviderEligibilityError{
			Reason:     "missing",
			ProviderID: providerInstanceID,
			DriverKind: driverKind,
			Message:    "Selected provider is no longer available in this workspace.",
		}
	}

	var matches []*model.AgentProviderInstance
	for _, p := range providers {
		if p.DriverKind == driverKind {
			matches = append(matches, p)
		}
	}
	if len(matches) == 0 {
		return nil, &ProviderEligibilityError{
			Reason:     "missing",
			DriverKind: driverKind,
			Message:    fmt.Sprintf("%s is unavailable in this workspace.", string(driverKind)),
		}
	}
	if requireExactLegacyMatch && len(matches) > 1 {
		return nil, &ProviderEligibilityError{
			Reason:     "unavailable",
			DriverKind: driverKind,
			Message:    fmt.Sprintf("Multiple %s instances exist; choose a specific provider to continue.", string(driverKind)),
		}
	}
	for _, p := range matches {
		if checkProviderEligibility(p) == nil {
			return p, nil
		}
	}
	return nil, checkProviderEligibility(matches[0])
}

type runnerTokenRotator interface {
	RotateRunnerToken(ctx context.Context, env *model.AgentEnvironment, rawToken string) (secretUpdated bool, err error)
}

const (
	defaultSystemBotUsername    = "bettermost-agent"
	defaultSystemBotDisplayName = "Bettermost Agent"
	fallbackTitleMaxRunes       = 60
	titleExcerptMaxRunes        = 500
	defaultHeartbeatTimeoutSecs = 90

	MaxAttachmentsPerRun      = 20
	MaxAttachmentBytesPerRun  = 200 * 1024 * 1024 // 200 MiB
	maxTrackedUploadQuotaRuns = 10000

	// orphanPostPendingErrorCode is the legacy bare post-repair marker; new writes encode the
	// exact machine interrupt reason via model.EncodePostRepairMarker(reason).
	orphanPostPendingErrorCode = model.LegacyOrphanPostPendingErrorCode
)

// PostDeleter is optionally implemented by AppHost to delete orphaned placeholder response posts
// when run admission is definitively rejected (e.g. thread archived or deleted concurrently).
type PostDeleter interface {
	DeletePost(rctx request.CTX, postID string, deleteByID string) error
}

// ScopedTokenChannelChecker is optionally implemented by AppHost to enforce live
// channel read-access checks during VerifyScopedRunToken.
type ScopedTokenChannelChecker interface {
	VerifyOwnerChannelReadAccess(rctx request.CTX, ownerUserID, channelID string) error
}

// AppHost abstracts the Mattermost server capabilities required by the agents package
// without introducing an import cycle with channels/app.
type AppHost interface {
	EventPublisher
	PostUpdater

	Config() *model.Config
	Logger() mlog.LoggerIFace
	EnsureSystemAgentBot(rctx request.CTX, username, displayName string) (*model.Bot, error)
	GetOrCreateDirectChannel(rctx request.CTX, userID, botUserID string) (*model.Channel, error)
	GetChannel(rctx request.CTX, channelID string) (*model.Channel, error)
	GetUser(rctx request.CTX, userID string) (*model.User, error)
	CreatePost(rctx request.CTX, post *model.Post) (*model.Post, error)
	GetPost(rctx request.CTX, postID string) (*model.Post, error)
	GetReplyCount(rctx request.CTX, rootPostID string) (int64, error)
	GetFileInfo(rctx request.CTX, fileID string) (*model.FileInfo, error)
	CanUserInvokeChannelAgent(rctx request.CTX, userID, channelID string) (bool, error)
}

// UserHarnessAccessChecker is an optional AppHost extension that returns the
// authoritative local per-user AI Agents access override ("inherit", "enabled", or "disabled")
// from trusted server storage (Systems table), never from user-writable User.Props.
type UserHarnessAccessChecker interface {
	GetUserAgentHarnessAccessOverride(rctx request.CTX, userID string) (string, error)
}

type OrchestratorConfig struct {
	Store                 store.AgentHarnessStore
	SystemStore           ScopedTokenKeyStore
	TokenSigner           *ScopedTokenSigner
	Host                  AppHost
	Provisioner           EnvironmentProvisioner
	TailscaleVerifier     TailscalePeerVerifier
	RunnerRouter          RunnerCommandRouter
	ProviderAuthRouter    ProviderAuthCommandRouter
	NodeID                string
	DisconnectGracePeriod time.Duration
	PostCheckpointEvery   time.Duration
	// SweepMutexAPI backs the cluster.Mutex that lets at most one pod run the periodic
	// stale-owner sweep at a time. Nil runs the sweep without a mutex.
	SweepMutexAPI cluster.MutexPluginAPI
}

// Request/Response DTOs used by Orchestrator & API4 handlers.

type EnvironmentPatch struct {
	Name               *string          `json:"name,omitempty"`
	IdleSuspendMinutes *int             `json:"idle_suspend_minutes,omitempty"`
	WorkspaceRoot      *string          `json:"workspace_root,omitempty"`
	Metadata           *json.RawMessage `json:"metadata,omitempty"`
}

type CreateThreadRequest struct {
	Title              string                     `json:"title,omitempty"`
	DriverKind         model.AgentDriverKind      `json:"driver_kind,omitempty"`
	ProviderInstanceID string                     `json:"provider_instance_id,omitempty"`
	Model              string                     `json:"model,omitempty"`
	ReasoningEffort    string                     `json:"reasoning_effort,omitempty"`
	RuntimeMode        model.AgentRuntimeMode     `json:"runtime_mode,omitempty"`
	InteractionMode    model.AgentInteractionMode `json:"interaction_mode,omitempty"`
	Cwd                string                     `json:"cwd,omitempty"`
	InitialPrompt      string                     `json:"initial_prompt,omitempty"`
	FileIDs            []string                   `json:"file_ids,omitempty"`
}

type UpdateThreadRequest struct {
	Title              *string                     `json:"title,omitempty"`
	DriverKind         *model.AgentDriverKind      `json:"driver_kind,omitempty"`
	ProviderInstanceID *string                     `json:"provider_instance_id,omitempty"`
	Model              *string                     `json:"model,omitempty"`
	ReasoningEffort    *string                     `json:"reasoning_effort,omitempty"`
	RuntimeMode        *model.AgentRuntimeMode     `json:"runtime_mode,omitempty"`
	InteractionMode    *model.AgentInteractionMode `json:"interaction_mode,omitempty"`
	Cwd                *string                     `json:"cwd,omitempty"`
}

type StartTurnRequest struct {
	Prompt                string                     `json:"prompt"`
	FileIDs               []string                   `json:"file_ids,omitempty"`
	DriverKind            model.AgentDriverKind      `json:"driver_kind,omitempty"`
	Model                 string                     `json:"model,omitempty"`
	ReasoningEffort       string                     `json:"reasoning_effort,omitempty"`
	RuntimeMode           model.AgentRuntimeMode     `json:"runtime_mode,omitempty"`
	InteractionMode       model.AgentInteractionMode `json:"interaction_mode,omitempty"`
	TriggerPostID         string                     `json:"-"`
	AllowDuplicateTrigger bool                       `json:"-"`
	PreallocatedRunID     string                     `json:"-"`
	ScheduleID            string                     `json:"-"`
	ScheduleClaimToken    string                     `json:"-"`
}

type ThreadDetail struct {
	Thread          *model.AgentThread           `json:"thread"`
	Runs            []*model.AgentRun            `json:"runs"`
	PendingRequests []*model.AgentRuntimeRequest `json:"pending_requests"`
}

type RunDetail struct {
	Run      *model.AgentRun              `json:"run"`
	Items    []*model.AgentTurnItem       `json:"items"`
	Requests []*model.AgentRuntimeRequest `json:"requests"`
	Thread   *model.AgentThread           `json:"-"`
}

type ToolAnswerInput struct {
	Selected []string `json:"selected"`
	Custom   string   `json:"custom,omitempty"`
}

// Agents 2.x compatibility DTOs.

type LLMBotDTO struct {
	ID                 string   `json:"id"`
	DisplayName        string   `json:"displayName"`
	Username           string   `json:"username"`
	LastIconUpdate     int64    `json:"lastIconUpdate"`
	DMChannelID        string   `json:"dmChannelID"`
	ChannelAccessLevel int      `json:"channelAccessLevel"`
	ChannelIDs         []string `json:"channelIDs"`
	UserAccessLevel    int      `json:"userAccessLevel"`
	UserIDs            []string `json:"userIDs"`
	TeamIDs            []string `json:"teamIDs"`
	IsDefault          bool     `json:"is_default"`
}

type AIBotsResponse struct {
	Bots             []LLMBotDTO `json:"bots"`
	SearchEnabled    bool        `json:"searchEnabled"`
	AllowUnsafeLinks bool        `json:"allowUnsafeLinks"`
}

type RawAIThread struct {
	ID         string `json:"id"`
	RootPostID string `json:"root_post_id"`
	ChannelID  string `json:"channel_id"`
	BotID      string `json:"bot_id"`
	Title      string `json:"title"`
	Message    string `json:"message"`
	ReplyCount int64  `json:"reply_count"`
	UpdateAt   int64  `json:"update_at"`
}

// lockEntry is a reference-counted keyed mutex evicted from its map when refs reaches 0.
type lockEntry struct {
	mu   sync.Mutex
	refs int
}

type pendingHandoff struct {
	envID        string
	reason       string
	targetDriver model.AgentDriverKind
	seq          uint64
}

type envResetState struct {
	gen    uint64
	reason string
}

type threadResetEntry struct {
	envID string
	gen   uint64
}

type runUploadQuota struct {
	files     int
	bytes     int64
	updatedAt time.Time
}

type dispatchedHandoffInfo struct {
	threadSeq   uint64
	envResetGen uint64
	driverKind  model.AgentDriverKind
}

type pendingRemoteAdmissionEntry struct {
	threadID       string
	envID          string
	ownerNodeID    string
	observedEnvRev int64
	attempts       int
}

type conversationResyncEntry struct {
	ownerUserID    string
	conversationID string
	inFlight       bool
	dirty          bool
}

const (
	defaultRemoteAdmissionMaxBackoff    = 5 * time.Second
	defaultDetachedSnapshotReconcileAge = 30 * time.Second
	detachedSnapshotPressureThreshold   = 256
	detachedSnapshotReconcileBatchLimit = 64
	conversationResyncMaxBudget         = 30 * time.Second
	conversationResyncAttemptTimeout    = 500 * time.Millisecond
)

// Orchestrator coordinates the native AI agent control plane: environments, threads, runs,
// turn queuing/steering, approvals, auto-titling, crash recovery, and Agents 2.x projections.
// Strict lock ordering: lockThread -> lockEnv -> lockRun -> lockRequest -> o.mu.
type Orchestrator struct {
	store              store.AgentHarnessStore
	host               AppHost
	provisioner        EnvironmentProvisioner
	gateway            *RunnerGateway
	projector          *Projector
	tokenSigner        *ScopedTokenSigner
	providerAuth       *providerAuthManager
	runnerRouter       RunnerCommandRouter
	providerAuthRouter ProviderAuthCommandRouter
	nodeID             string
	sweepMutexAPI      cluster.MutexPluginAPI

	mu                      sync.Mutex
	closed                  bool
	threadLocks             map[string]*lockEntry
	envLocks                map[string]*lockEntry
	runLocks                map[string]*lockEntry
	requestLocks            map[string]*lockEntry
	activeRunMeta           map[string]RunProjectionMeta // runID -> projection meta
	activeEnvRuns           map[string]map[string]struct{}
	dispatchedRuns          map[string]uint64                       // runID -> connection generation on which server.start_turn was sent or verified via hello/event
	admittedOnGen           map[string]uint64                       // runID -> local connection generation (post-hello) on which StartTurn freshly admitted this run
	admittedEnvRevByRun     map[string]int64                        // runID -> parent environment revision captured atomically inside SaveRun for cross-pod admission fencing (Major #3)
	admittedOwnerByRun      map[string]string                       // runID -> parent environment owner node ID captured atomically inside SaveRun; preserved through scheduled drain retries (Major #2)
	pendingRemoteAdmission  map[string]pendingRemoteAdmissionEntry  // runID -> unacknowledged queued-admission RPC awaiting bounded retry against original observedEnvRev (Major #3)
	nextReplaySeq           atomic.Uint64                           // orchestrator-wide monotonic sequence for pendingReplayVersion (prevents version-1 ABA)
	pendingReplayVersion    map[string]uint64                       // runID -> monotonic retry version for undelivered runtime request replay
	incompleteHelloGen      map[string]uint64                       // envID -> connGen whose runner.hello did not assert active_runs_complete
	helloCompletedGen       map[string]uint64                       // envID -> connGen whose runner.hello finished registering verified active/resumed runs
	helloAcceptedGen        map[string]uint64                       // envID -> latest connGen whose runner.hello handshake completed (allows freshly admitted turns without enabling legacy behavior)
	pendingFinalTextByRun   map[string]string                       // runID -> warm un-checkpointed local streamed text captured before local offline cancel
	pendingRepairSnapshots  map[string]*DetachedRunSnapshot         // runID -> full detached warm snapshot (text + hydration/flush origin + reasoning/toolCalls/annotations) for retry repair
	detachedSnapshots       map[string]detachedSnapshotEntry        // runID -> idempotently cached detached warm snapshot on socket owner awaiting remote acknowledgement (Major #8)
	queuedRunPrompt         map[string]StartTurnRequest             // runID -> prompt metadata for queued dispatch
	handoffSeq              uint64                                  // monotonic sequence for thread/env handoff triggers
	handoffReason           map[string]pendingHandoff               // threadID -> pending handoff reason + target driver + seq
	envReset                map[string]envResetState                // envID -> latest pod_recreated / environment_reset generation
	threadResetGen          map[string]threadResetEntry             // threadID -> latest envReset gen already synchronized on runner
	dispatchedHandoff       map[string]dispatchedHandoffInfo        // runID -> handoff state dispatched with server.start_turn
	remoteDispatchedHandoff map[string]remoteDispatchedHandoffEntry // threadID -> last remote-dispatched handoff awaiting confirmed run start
	drainTimers             map[string]*time.Timer                  // threadID -> scheduled queued-run retry drain timer
	runUploadQuotas         map[string]*runUploadQuota              // runID -> per-run attachment upload file count & byte total (enforced per node in HA)
	onRunUntracked          func(runID string)                      // optional hook invoked when a run finishes (e.g., to clear MCP per-run counters)

	staleSweepInterval            time.Duration              // test override of the periodic stale-owner sweep period; zero computes it
	staleSweepStop                chan struct{}              // closed to stop the periodic stale-owner sweep; guarded by mu
	staleSweepDone                chan struct{}              // closed when the periodic stale-owner sweep goroutine exits; guarded by mu
	staleSweepCancel              context.CancelFunc         // cancels any in-flight DB statement during shutdown; guarded by mu
	orphanRepairCursorCompletedAt int64                      // persisted keyset cursor across bounded orphan repair sweeps; guarded by mu
	orphanRepairCursorID          string                     // persisted keyset cursor run ID across bounded orphan repair sweeps; guarded by mu
	orphanRepairMaxBatches        int                        // test override for max batches per sweep; 0 defaults to 50
	orphanRepairBatchSize            int                                 // test override for batch size; 0 defaults to staleOwnerSweepBatch
	remoteAdmissionMaxBackoff        time.Duration                       // test override for queued-admission retry max backoff; 0 defaults to 5s (Major #5)
	detachedSnapshotReconcileAge     time.Duration                       // test override for aged detached snapshot reconciliation; 0 defaults to 30s (Major #9)
	detachedSnapshotReconcileRunning bool                                // single-flight guard for on-pressure detached snapshot reconciliation (Major #9)
	conversationResyncs              map[string]*conversationResyncEntry // coalesced bounded async approval resyncs outside SQL locks & HTTP handlers (Major #6)
	conversationResyncRetryDelay     time.Duration                       // test override for initial resync retry delay; 0 defaults to 25ms
	onOrphanRetryComplete            func(runID string)                  // optional test hook invoked when an orphan post-retry timer callback exits; guarded by mu
	onReplayRunComplete              func(nodeID, runID string)          // optional test hook invoked after replayUndeliveredRequestsForRun exits; guarded by mu
	onOrphanReconcileComplete        func(nodeID, runID string)          // optional test hook invoked after reconcileOrphanedRun exits; guarded by mu
}

func NewOrchestrator(cfg OrchestratorConfig) *Orchestrator {
	prov := cfg.Provisioner
	if prov == nil {
		prov = NewBYOProvisioner()
	}
	nodeID := cfg.NodeID
	if nodeID == "" {
		nodeID = "local"
	}

	proj := NewProjector(ProjectorConfig{
		Publisher:          cfg.Host,
		PostUpdater:        cfg.Host,
		PostReader:         cfg.Host,
		CheckpointInterval: cfg.PostCheckpointEvery,
	})

	tokenSigner := cfg.TokenSigner
	if tokenSigner == nil {
		if cfg.SystemStore != nil {
			tokenSigner = NewScopedTokenSigner(cfg.SystemStore, DefaultScopedRunTokenTTL)
		} else {
			tokenSigner = newEphemeralScopedTokenSigner(DefaultScopedRunTokenTTL)
		}
	}
	providerAuthRouter := cfg.ProviderAuthRouter
	if providerAuthRouter == nil && cfg.RunnerRouter != nil {
		providerAuthRouter = cfg.RunnerRouter
	}
	orch := &Orchestrator{
		store:                   cfg.Store,
		host:                    cfg.Host,
		provisioner:             prov,
		projector:               proj,
		tokenSigner:             tokenSigner,
		providerAuth:            newPersistentProviderAuthManager(cfg.Store, tokenSigner, nodeID, cfg.Host.Logger()),
		runnerRouter:            cfg.RunnerRouter,
		providerAuthRouter:      providerAuthRouter,
		nodeID:                  nodeID,
		sweepMutexAPI:           cfg.SweepMutexAPI,
		threadLocks:             make(map[string]*lockEntry),
		envLocks:                make(map[string]*lockEntry),
		runLocks:                make(map[string]*lockEntry),
		requestLocks:            make(map[string]*lockEntry),
		activeRunMeta:           make(map[string]RunProjectionMeta),
		activeEnvRuns:           make(map[string]map[string]struct{}),
		dispatchedRuns:          make(map[string]uint64),
		admittedOnGen:           make(map[string]uint64),
		admittedEnvRevByRun:     make(map[string]int64),
		admittedOwnerByRun:      make(map[string]string),
		pendingRemoteAdmission:  make(map[string]pendingRemoteAdmissionEntry),
		pendingReplayVersion:    make(map[string]uint64),
		incompleteHelloGen:      make(map[string]uint64),
		helloCompletedGen:       make(map[string]uint64),
		helloAcceptedGen:        make(map[string]uint64),
		pendingFinalTextByRun:   make(map[string]string),
		pendingRepairSnapshots:  make(map[string]*DetachedRunSnapshot),
		detachedSnapshots:       make(map[string]detachedSnapshotEntry),
		queuedRunPrompt:         make(map[string]StartTurnRequest),
		handoffReason:           make(map[string]pendingHandoff),
		envReset:                make(map[string]envResetState),
		threadResetGen:          make(map[string]threadResetEntry),
		dispatchedHandoff:       make(map[string]dispatchedHandoffInfo),
		remoteDispatchedHandoff: make(map[string]remoteDispatchedHandoffEntry),
		drainTimers:             make(map[string]*time.Timer),
		runUploadQuotas:         make(map[string]*runUploadQuota),
		conversationResyncs:     make(map[string]*conversationResyncEntry),
	}

	if cfg.Host != nil {
		host := cfg.Host
		tokenSigner.SetOwnerAccessChecker(func(rctx request.CTX, ownerUserID, channelID string) error {
			owner, err := host.GetUser(rctx, ownerUserID)
			if err != nil {
				if isStoreNotFound(err) {
					return ErrScopedTokenRevoked
				}
				var appErr *model.AppError
				if errors.As(err, &appErr) && appErr.StatusCode == 404 {
					return ErrScopedTokenRevoked
				}
				return fmt.Errorf("verify scoped run token load owner: %w", err)
			}
			if owner == nil || owner.DeleteAt != 0 || owner.IsBot {
				return ErrScopedTokenRevoked
			}
			if !orch.isUserAllowed(rctx, ownerUserID) {
				return ErrScopedTokenRevoked
			}
			if chChecker, ok := host.(ScopedTokenChannelChecker); ok {
				if err := chChecker.VerifyOwnerChannelReadAccess(rctx, ownerUserID, channelID); err != nil {
					return err
				}
			}
			return nil
		})
	}

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                   cfg.Store,
		Publisher:               cfg.Host,
		Logger:                  cfg.Host.Logger(),
		NodeID:                  nodeID,
		DisconnectGracePeriod:   cfg.DisconnectGracePeriod,
		IsEnabled:               orch.isEnabled,
		IsUserAllowed:           orch.isUserAllowed,
		IsTailscaleEnabled:      orch.isTailscaleEnabled,
		TailscaleVerifier:       cfg.TailscaleVerifier,
		OnRunnerReady:           orch.onRunnerReady,
		OnRunnerReadyWithInfo:   orch.onRunnerReadyWithInfo,
		OnRunnerDisconnect:      orch.onRunnerDisconnect,
		OnHeartbeat:             orch.onRunnerHeartbeat,
		OnHeartbeatWithGen:      orch.onRunnerHeartbeatWithGen,
		OnEvent:                 orch.onRunnerEvent,
		OnEventWithGen:          orch.onRunnerEventWithGen,
		OnProviderAuthProgress:  orch.onRunnerProviderAuthProgress,
		OnDisconnectExpired:     orch.onDisconnectExpired,
		OnDisconnectExpiredGen:  orch.onDisconnectExpiredForGen,
		OnDisconnectExpiredRuns: orch.onDisconnectExpiredRuns,
	})
	orch.gateway = gw

	return orch
}

func (o *Orchestrator) Gateway() *RunnerGateway         { return o.gateway }
func (o *Orchestrator) Projector() *Projector           { return o.projector }
func (o *Orchestrator) TokenSigner() *ScopedTokenSigner { return o.tokenSigner }

// IssueScopedRunToken mints a short-lived HMAC-signed per-run token scoped to thread/run/allowedFileIDs.
func (o *Orchestrator) IssueScopedRunToken(thread *model.AgentThread, run *model.AgentRun, allowedFileIDs []string, scopes []string) (string, error) {
	if thread == nil || run == nil {
		return "", ErrScopedTokenInvalid
	}
	if len(scopes) == 0 {
		scopes = DefaultScopedRunTokenScopes
	}
	return o.tokenSigner.Sign(ScopedRunTokenClaims{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		EnvironmentID:  thread.EnvironmentId,
		OwnerUserID:    thread.OwnerUserId,
		ChannelID:      thread.ChannelId,
		RuntimeMode:    thread.RuntimeMode,
		AllowedFileIDs: allowedFileIDs,
		Scopes:         scopes,
	})
}

// VerifyScopedRunToken verifies signature, TTL, required scope, and live master-DB run/thread/owner status.
func (o *Orchestrator) VerifyScopedRunToken(rctx request.CTX, rawToken string, requiredScope string) (*VerifiedRunToken, error) {
	return o.tokenSigner.VerifyScopedRunToken(rctx, o.store, rawToken, requiredScope)
}

// SetOnRunUntracked registers a callback invoked whenever a run is untracked on this node
// (used e.g. to clear per-run MCP reply rate-limit state).
func (o *Orchestrator) SetOnRunUntracked(fn func(runID string)) {
	o.mu.Lock()
	o.onRunUntracked = fn
	o.mu.Unlock()
}

// ReserveAttachmentUploadQuota atomically enforces per-run attachment upload limits
// (MaxAttachmentsPerRun files and MaxAttachmentBytesPerRun total bytes).
// Note: quotas are enforced in-memory per server node in HA deployments.
// Callers must invoke the returned release callback if the subsequent upload fails.
func (o *Orchestrator) ReserveAttachmentUploadQuota(runID string, fileBytes int64) (release func(), ok bool) {
	if runID == "" || fileBytes < 0 {
		return nil, false
	}
	o.mu.Lock()
	defer o.mu.Unlock()

	now := time.Now()
	if len(o.runUploadQuotas) >= maxTrackedUploadQuotaRuns {
		// Evict only entries that are both inactive locally and older than the scoped token TTL
		// so active runs handled on other HA nodes are never reset.
		cutoff := now.Add(-DefaultScopedRunTokenTTL)
		for id, entry := range o.runUploadQuotas {
			if id == runID {
				continue
			}
			if _, active := o.activeRunMeta[id]; !active && entry.updatedAt.Before(cutoff) {
				delete(o.runUploadQuotas, id)
			}
		}
	}

	q := o.runUploadQuotas[runID]
	if q == nil {
		q = &runUploadQuota{updatedAt: now}
		o.runUploadQuotas[runID] = q
	}
	if q.files+1 > MaxAttachmentsPerRun || q.bytes+fileBytes > MaxAttachmentBytesPerRun {
		return nil, false
	}
	q.files++
	q.bytes += fileBytes
	q.updatedAt = now

	var once sync.Once
	return func() {
		once.Do(func() {
			o.mu.Lock()
			defer o.mu.Unlock()
			if cur := o.runUploadQuotas[runID]; cur != nil {
				if cur.files > 0 {
					cur.files--
				}
				cur.bytes -= fileBytes
				if cur.bytes < 0 {
					cur.bytes = 0
				}
				if cur.files == 0 && cur.bytes == 0 {
					delete(o.runUploadQuotas, runID)
				}
			}
		})
	}, true
}

func (o *Orchestrator) acquireKeyedLock(m map[string]*lockEntry, key string) func() {
	o.mu.Lock()
	entry := m[key]
	if entry == nil {
		entry = &lockEntry{}
		m[key] = entry
	}
	entry.refs++
	o.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		o.mu.Lock()
		entry.refs--
		if entry.refs == 0 && m[key] == entry {
			delete(m, key)
		}
		o.mu.Unlock()
	}
}

func (o *Orchestrator) lockThread(threadID string) func() {
	return o.acquireKeyedLock(o.threadLocks, threadID)
}

func (o *Orchestrator) lockEnv(envID string) func() {
	return o.acquireKeyedLock(o.envLocks, envID)
}

func (o *Orchestrator) lockRun(runID string) func() {
	return o.acquireKeyedLock(o.runLocks, runID)
}

func (o *Orchestrator) lockRequest(reqID string) func() {
	return o.acquireKeyedLock(o.requestLocks, reqID)
}

// Start runs cluster-safe, SQL-fenced crash recovery: first for environments previously attached
// to this node (unconditionally: they belong to an earlier process with the same node ID), then
// for other nodes' environments whose heartbeat is stale (dead pods and legacy "local" rows).
// Finally it starts the periodic stale-owner sweep, which Shutdown stops. Recovery is a no-op
// when HarnessSettings.Enable is false.
func (o *Orchestrator) Start(rctx request.CTX) error {
	// Started on every return path so enabling the harness at runtime is covered too; each tick
	// is a no-op (no DB or mutex access) while HarnessSettings.Enable is false.
	defer o.startStaleOwnerSweeper()
	if !o.isEnabled() {
		return nil
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	now := model.GetMillis()
	envs, err := o.store.ListEnvironmentsByNode(masterCtx, o.nodeID, 0)
	if err != nil {
		return fmt.Errorf("crash recovery list node environments: %w", err)
	}

	var totalInterrupted, totalExpired int64
	for _, env := range envs {
		envCopy := env
		if err := o.gateway.WithDisconnectedEnv(envCopy.Id, func() error {
			// SQL-fenced by connectednodeid == o.nodeID so if another HA node already claimed
			// this environment, zero live runs or pending requests on that node are touched.
			// Interrupt ONLY executing runs (running/waiting_approval/waiting_input/provisioning) so
			// persisted queued turns remain intact and are dispatched automatically on reconnect!
			n, err := o.store.InterruptExecutingRunsForNode(masterCtx, envCopy.Id, o.nodeID, "server_restarted", sanitizeRunErrorMessage("server_restarted"), now)
			if err != nil {
				return fmt.Errorf("crash recovery interrupt runs env=%s: %w", envCopy.Id, err)
			}
			totalInterrupted += n

			m, err := o.store.ExpireAllPendingRequestsForNode(masterCtx, envCopy.Id, o.nodeID, now)
			if err != nil {
				return fmt.Errorf("crash recovery expire requests env=%s: %w", envCopy.Id, err)
			}
			totalExpired += m

			if _, err := o.store.ClearEnvironmentConnectedNodeIfMatches(masterCtx, envCopy.Id, o.nodeID, model.AgentEnvStatusDegraded, now); err != nil {
				return fmt.Errorf("crash recovery clear node env=%s: %w", envCopy.Id, err)
			}
			o.providerAuth.invalidateEnv(envCopy.Id, 0)
			o.MarkEnvironmentReset(envCopy.Id, HandoffTriggerEnvironmentReset)
			return nil
		}); err != nil {
			return err
		}
	}

	if totalInterrupted > 0 || totalExpired > 0 {
		o.host.Logger().Info("Agent harness crash recovery finalized stale state for node",
			mlog.String("node_id", o.nodeID),
			mlog.Int("interrupted_runs", int(totalInterrupted)),
			mlog.Int("expired_requests", int(totalExpired)),
		)
	}

	if _, err := o.sweepStaleOwners(rctx, o.nodeID); err != nil {
		return fmt.Errorf("crash recovery stale owner sweep: %w", err)
	}
	return nil
}

// DisconnectAllRunners closes all live runner WebSocket connections without shutting down the gateway.
// Called when HarnessSettings.Enable transitions from true to false at runtime.
func (o *Orchestrator) DisconnectAllRunners() {
	o.gateway.DisconnectAll()
}

// Shutdown permanently closes all runner connections and stops timers.
func (o *Orchestrator) Shutdown() {
	o.mu.Lock()
	o.closed = true
	for threadID, t := range o.drainTimers {
		t.Stop()
		delete(o.drainTimers, threadID)
	}
	o.mu.Unlock()
	o.stopStaleOwnerSweeper()
	o.gateway.Shutdown()
}

func (o *Orchestrator) isEnabled() bool {
	cfg := o.host.Config()
	if cfg == nil {
		return false
	}
	return model.SafeDereference(cfg.HarnessSettings.Enable)
}

func (o *Orchestrator) isChannelMentionsEnabled() bool {
	cfg := o.host.Config()
	if cfg == nil {
		return false
	}
	return model.SafeDereference(cfg.HarnessSettings.Enable) &&
		model.SafeDereference(cfg.HarnessSettings.EnableChannelMentions)
}

func (o *Orchestrator) isTailscaleEnabled() bool {
	cfg := o.host.Config()
	if cfg == nil || cfg.HarnessSettings.Tailscale == nil {
		return false
	}
	return model.SafeDereference(cfg.HarnessSettings.Tailscale.Enable)
}

func (o *Orchestrator) heartbeatTimeoutSeconds() int {
	if cfg := o.host.Config(); cfg != nil && cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds != nil && *cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds > 0 {
		return *cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds
	}
	return defaultHeartbeatTimeoutSecs
}

func (o *Orchestrator) defaultDriver() model.AgentDriverKind {
	if cfg := o.host.Config(); cfg != nil && cfg.HarnessSettings.DefaultDriver != nil {
		d := model.AgentDriverKind(*cfg.HarnessSettings.DefaultDriver)
		if d.IsValid() {
			return d
		}
	}
	return model.AgentDriverCodex
}

func (o *Orchestrator) defaultRuntimeMode() model.AgentRuntimeMode {
	if cfg := o.host.Config(); cfg != nil && cfg.HarnessSettings.DefaultRuntimeMode != nil {
		m := model.AgentRuntimeMode(*cfg.HarnessSettings.DefaultRuntimeMode)
		if m.IsValid() {
			return m
		}
	}
	return model.AgentRuntimeModeFullAccess
}

func (o *Orchestrator) defaultIdleSuspendMinutes() int {
	if cfg := o.host.Config(); cfg != nil && cfg.HarnessSettings.DefaultIdleSuspendMinutes != nil && *cfg.HarnessSettings.DefaultIdleSuspendMinutes > 0 {
		return *cfg.HarnessSettings.DefaultIdleSuspendMinutes
	}
	return model.AgentEnvDefaultIdleSuspendMinutes
}

// EnsureSystemAgentBot creates or retrieves the trusted system-managed native AI agent bot (IsAgent = true).
func (o *Orchestrator) EnsureSystemAgentBot(rctx request.CTX) (*model.Bot, error) {
	username := defaultSystemBotUsername
	displayName := defaultSystemBotDisplayName
	if cfg := o.host.Config(); cfg != nil {
		if u := strings.TrimSpace(model.SafeDereference(cfg.HarnessSettings.SystemBotUsername)); u != "" {
			username = u
		}
		if d := strings.TrimSpace(model.SafeDereference(cfg.HarnessSettings.SystemBotDisplayName)); d != "" {
			displayName = d
		}
	}
	return o.host.EnsureSystemAgentBot(rctx, username, displayName)
}

// --- Environments & Providers ---

// EnsureUserEnvironment returns the user's personal environment, lazily creating one if missing.
// If an existing environment row is stuck in status=error from a previous failed provision,
// EnsureUserEnvironment retries provisioning with a fresh runner token.
// rawToken is only non-empty when a new environment was created or re-provisioned from error.
func (o *Orchestrator) EnsureUserEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, string, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	existing, err := o.store.GetEnvironmentByOwner(masterCtx, ownerUserID)
	if err == nil {
		if existing.Status == model.AgentEnvStatusError {
			return o.retryFailedEnvironmentProvision(masterCtx, existing.Id)
		}
		return existing, "", nil
	}
	var nf *store.ErrNotFound
	if !errors.As(err, &nf) {
		return nil, "", err
	}

	rawToken, tokenHash, err := GenerateToken()
	if err != nil {
		return nil, "", err
	}

	env := &model.AgentEnvironment{
		OwnerUserId:        ownerUserID,
		Name:               "Personal Workspace",
		ProvisionerKind:    o.provisioner.Kind(),
		Status:             model.AgentEnvStatusProvisioning,
		AuthTokenHash:      tokenHash,
		WorkspaceRoot:      "/workspace",
		IdleSuspendMinutes: o.defaultIdleSuspendMinutes(),
	}

	saved, err := o.store.SaveEnvironment(masterCtx, env)
	if err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			if existing, getErr := o.store.GetEnvironmentByOwner(masterCtx, ownerUserID); getErr == nil {
				if existing.Status == model.AgentEnvStatusError {
					return o.retryFailedEnvironmentProvision(masterCtx, existing.Id)
				}
				return existing, "", nil
			}
		}
		return nil, "", err
	}

	unlockEnv := o.lockEnv(saved.Id)
	defer unlockEnv()

	prevSts, prevSec, prevPVC := saved.K8sStatefulSetName, saved.K8sSecretName, saved.K8sPVCName
	if err := o.provisioner.EnsureEnvironment(masterCtx.Context(), saved, rawToken); err != nil {
		o.host.Logger().Warn("Provisioner EnsureEnvironment failed", mlog.String("env_id", saved.Id), mlog.Err(err))
		_ = o.store.UpdateEnvironmentStatus(masterCtx, saved.Id, model.AgentEnvStatusError, "", 0)
		return nil, "", err
	}
	if saved.K8sStatefulSetName != prevSts || saved.K8sSecretName != prevSec || saved.K8sPVCName != prevPVC {
		if updated, updErr := o.store.UpdateEnvironment(masterCtx, saved); updErr == nil && updated != nil {
			saved = updated
		}
	}

	return saved, rawToken, nil
}

func (o *Orchestrator) retryFailedEnvironmentProvision(masterCtx request.CTX, envID string) (*model.AgentEnvironment, string, error) {
	unlockEnv := o.lockEnv(envID)
	defer unlockEnv()

	env, err := o.store.GetEnvironment(masterCtx, envID)
	if err != nil {
		return nil, "", err
	}
	if env.Status != model.AgentEnvStatusError {
		return env, "", nil
	}
	if env.ProvisionerKind != o.provisioner.Kind() {
		return nil, "", ErrProvisionerMismatch
	}

	rawToken, tokenHash, err := GenerateToken()
	if err != nil {
		return nil, "", err
	}

	prevSts, prevSec, prevPVC := env.K8sStatefulSetName, env.K8sSecretName, env.K8sPVCName
	if err := o.provisioner.EnsureEnvironment(masterCtx.Context(), env, rawToken); err != nil {
		o.host.Logger().Warn("Provisioner EnsureEnvironment retry failed", mlog.String("env_id", env.Id), mlog.Err(err))
		_ = o.store.UpdateEnvironmentStatus(masterCtx, env.Id, model.AgentEnvStatusError, "", env.LastHeartbeatAt)
		return nil, "", err
	}

	now := model.GetMillis()
	if err := o.store.RotateEnvironmentTokenHash(masterCtx, env.Id, tokenHash, now); err != nil {
		return nil, "", err
	}
	env.AuthTokenHash = tokenHash

	if env.K8sStatefulSetName != prevSts || env.K8sSecretName != prevSec || env.K8sPVCName != prevPVC {
		if updated, updErr := o.store.UpdateEnvironment(masterCtx, env); updErr == nil && updated != nil {
			env = updated
		}
	}

	if err := o.store.UpdateEnvironmentStatus(masterCtx, env.Id, model.AgentEnvStatusProvisioning, "", env.LastHeartbeatAt); err != nil {
		return nil, "", err
	}
	env.Status = model.AgentEnvStatusProvisioning
	env.ConnectedNodeId = ""
	return env, rawToken, nil
}

func (o *Orchestrator) GetUserEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	env, _, err := o.EnsureUserEnvironment(rctx, ownerUserID)
	return env, err
}

func (o *Orchestrator) UpdateUserEnvironment(rctx request.CTX, ownerUserID string, patch EnvironmentPatch) (*model.AgentEnvironment, error) {
	// Validate patch fields BEFORE calling GetUserEnvironment so an invalid patch NEVER
	// triggers environment creation, provisioning retries, or Kubernetes side effects!
	if patch.Name != nil && utf8.RuneCountInString(strings.TrimSpace(*patch.Name)) > model.AgentEnvNameMaxRunes {
		return nil, store.NewErrInvalidInput("AgentEnvironment", "Name", *patch.Name)
	}
	if patch.IdleSuspendMinutes != nil && *patch.IdleSuspendMinutes < 0 {
		return nil, store.NewErrInvalidInput("AgentEnvironment", "IdleSuspendMinutes", *patch.IdleSuspendMinutes)
	}
	if patch.WorkspaceRoot != nil {
		trimmed := strings.TrimSpace(*patch.WorkspaceRoot)
		if isManagedProvisionerKind(o.provisioner.Kind()) {
			if _, valErr := ValidateWorkspaceRoot(trimmed); valErr != nil {
				return nil, valErr
			}
		} else if trimmed == "" || strings.ContainsRune(trimmed, 0) {
			return nil, store.NewErrInvalidInput("AgentEnvironment", "WorkspaceRoot", trimmed)
		}
	}
	if patch.Metadata != nil {
		trimmedMeta := strings.TrimSpace(string(*patch.Metadata))
		if trimmedMeta != "" && trimmedMeta != "null" {
			var metaMap map[string]any
			if err := json.Unmarshal(*patch.Metadata, &metaMap); err != nil {
				return nil, store.NewErrInvalidInput("AgentEnvironment", "Metadata", "must be a JSON object")
			}
			for k := range metaMap {
				if isReservedTailscaleMetadataKey(k) {
					return nil, store.NewErrInvalidInput("AgentEnvironment", "Metadata", "tailscale_* keys cannot be modified by users")
				}
			}
		}
	}

	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.GetUserEnvironment(masterCtx, ownerUserID)
	if err != nil {
		return nil, err
	}

	unlockEnv := o.lockEnv(env.Id)
	defer unlockEnv()

	env, err = o.store.GetEnvironment(masterCtx, env.Id)
	if err != nil {
		return nil, err
	}

	workspaceChanged := false
	if patch.Name != nil {
		env.Name = strings.TrimSpace(*patch.Name)
	}
	if patch.IdleSuspendMinutes != nil {
		env.IdleSuspendMinutes = *patch.IdleSuspendMinutes
	}
	if patch.WorkspaceRoot != nil {
		trimmed := strings.TrimSpace(*patch.WorkspaceRoot)
		if isManagedProvisionerKind(env.ProvisionerKind) {
			validated, valErr := ValidateWorkspaceRoot(trimmed)
			if valErr != nil {
				return nil, valErr
			}
			trimmed = validated
		}
		if env.WorkspaceRoot != trimmed {
			workspaceChanged = true
		}
		env.WorkspaceRoot = trimmed
	}
	if patch.Metadata != nil {
		merged, mergeErr := preserveAdminTailscaleMetadata(env.Metadata, *patch.Metadata)
		if mergeErr != nil {
			return nil, store.NewErrInvalidInput("AgentEnvironment", "Metadata", "must be a JSON object")
		}
		env.Metadata = merged
	}

	env.PreUpdate()
	if appErr := env.IsValid(); appErr != nil {
		return nil, appErr
	}

	updated, err := o.store.UpdateEnvironment(masterCtx, env)
	if err != nil {
		return nil, err
	}
	// If an older K8s StatefulSet still has a narrower BETTERMOST_WORKSPACE_ROOT (e.g. /workspace/project-a),
	// normalize it to the fixed /workspace PVC mount root (no-op if already /workspace) without changing replicas!
	if workspaceChanged && updated.ProvisionerKind == model.AgentProvisionerK8s {
		if norm, ok := o.provisioner.(interface {
			NormalizeWorkspaceMountRoot(ctx context.Context, env *model.AgentEnvironment) error
		}); ok {
			if nErr := norm.NormalizeWorkspaceMountRoot(masterCtx.Context(), updated); nErr != nil {
				o.host.Logger().Warn("Failed to normalize legacy K8s workspace mount root",
					mlog.String("env_id", updated.Id),
					mlog.Err(nErr),
				)
			}
		}
	}
	return updated, nil
}

func isManagedProvisionerKind(kind model.AgentProvisionerKind) bool {
	return kind == model.AgentProvisionerK8s || kind == model.AgentProvisionerDocker
}

// isReservedTailscaleMetadataKey reports whether k targets any reserved tailscale_* key,
// including Unicode case-folded lookalikes (e.g. "tailſcale_node_name" using U+017F)
// that encoding/json would match case-insensitively.
func isReservedTailscaleMetadataKey(k string) bool {
	trimmed := strings.TrimSpace(k)
	if strings.HasPrefix(strings.ToLower(trimmed), "tailscale_") {
		return true
	}
	runes := []rune(trimmed)
	const prefixLen = len("tailscale_")
	if len(runes) >= prefixLen && strings.EqualFold(string(runes[:prefixLen]), "tailscale_") {
		return true
	}
	return false
}

func preserveAdminTailscaleMetadata(existing, incoming json.RawMessage) (json.RawMessage, error) {
	trimmedIn := strings.TrimSpace(string(incoming))
	inMap := make(map[string]any)
	if trimmedIn != "" && trimmedIn != "null" {
		if err := json.Unmarshal(incoming, &inMap); err != nil {
			return nil, err
		}
		for k := range inMap {
			if isReservedTailscaleMetadataKey(k) || k == "providers_probed" {
				delete(inMap, k)
			}
		}
	}
	trimmedExisting := strings.TrimSpace(string(existing))
	if trimmedExisting != "" && trimmedExisting != "null" && trimmedExisting != "{}" {
		var existingMap map[string]any
		if err := json.Unmarshal(existing, &existingMap); err == nil {
			for k, v := range existingMap {
				if isReservedTailscaleMetadataKey(k) || k == "providers_probed" {
					inMap[k] = v
				}
			}
		}
	}
	if len(inMap) == 0 {
		return json.RawMessage("{}"), nil
	}
	raw, err := json.Marshal(inMap)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

func (o *Orchestrator) RotateEnvironmentToken(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, string, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.GetUserEnvironment(masterCtx, ownerUserID)
	if err != nil {
		return nil, "", err
	}

	unlockEnv := o.lockEnv(env.Id)
	defer unlockEnv()

	env, err = o.store.GetEnvironment(masterCtx, env.Id)
	if err != nil {
		return nil, "", err
	}
	if isManagedProvisionerKind(env.ProvisionerKind) && o.provisioner.Kind() != env.ProvisionerKind {
		return nil, "", ErrProvisionerMismatch
	}

	rawToken, tokenHash, err := GenerateToken()
	if err != nil {
		return nil, "", err
	}

	oldHash := env.AuthTokenHash

	// Persist new hash in Postgres FIRST so a DB failure never mutates the K8s Secret or Docker container.
	if err := o.store.RotateEnvironmentTokenHash(masterCtx, env.Id, tokenHash, model.GetMillis()); err != nil {
		return nil, "", err
	}

	if isManagedProvisionerKind(env.ProvisionerKind) {
		stillCurrent := func() (bool, error) {
			cur, curErr := o.store.GetEnvironment(masterCtx, env.Id)
			if curErr != nil {
				return false, curErr
			}
			return cur.AuthTokenHash == tokenHash, nil
		}
		if checkedRotator, ok := o.provisioner.(interface {
			RotateRunnerTokenIfCurrent(ctx context.Context, env *model.AgentEnvironment, rawToken string, stillCurrent func() (bool, error)) (bool, error)
		}); ok {
			secretUpdated, rotErr := checkedRotator.RotateRunnerTokenIfCurrent(masterCtx.Context(), env, rawToken, stillCurrent)
			if rotErr != nil {
				// Only roll back Postgres if the K8s Secret was confirmed NOT modified AND our
				// rotation is still the current hash in Postgres (never overwrite a concurrent HA node's hash!).
				if !secretUpdated && oldHash != "" {
					if current, cErr := stillCurrent(); cErr == nil && current {
						if rbErr := o.store.RotateEnvironmentTokenHash(masterCtx, env.Id, oldHash, model.GetMillis()); rbErr != nil {
							o.host.Logger().Error("Failed to roll back environment auth token hash after K8s secret update failure",
								mlog.String("env_id", env.Id),
								mlog.Err(rbErr),
							)
						}
					}
				}
				return nil, "", rotErr
			}
		} else if rotator, ok := o.provisioner.(runnerTokenRotator); ok {
			secretUpdated, rotErr := rotator.RotateRunnerToken(masterCtx.Context(), env, rawToken)
			if rotErr != nil {
				if !secretUpdated && oldHash != "" {
					if current, cErr := stillCurrent(); cErr == nil && current {
						if rbErr := o.store.RotateEnvironmentTokenHash(masterCtx, env.Id, oldHash, model.GetMillis()); rbErr != nil {
							o.host.Logger().Error("Failed to roll back environment auth token hash after K8s secret update failure",
								mlog.String("env_id", env.Id),
								mlog.Err(rbErr),
							)
						}
					}
				}
				return nil, "", rotErr
			}
		}
	}

	// RotateEnvironmentToken preserves the newly issued rawToken once persisted in Postgres
	// (because the plaintext token is never retrievable again). If the remote peer close RPC
	// timed out or could not be confirmed while Postgres still reports Ready, return conservative
	// Degraded metadata rather than falsely reporting the unconfirmed Ready state.
	closeConfirmed, closeErr := o.closeEnvironmentAcrossCluster(masterCtx, env, false, "")
	reloaded, reloadErr := o.store.GetEnvironment(masterCtx, env.Id)
	if reloadErr == nil && reloaded != nil {
		if !closeConfirmed && reloaded.Status == model.AgentEnvStatusReady {
			o.host.Logger().Warn("Remote runner close after token rotation was not confirmed; returning conservative degraded status",
				mlog.String("env_id", env.Id),
				mlog.Err(closeErr),
			)
			outEnv := reloaded.Clone()
			outEnv.Status = model.AgentEnvStatusDegraded
			return outEnv, rawToken, nil
		}
		return reloaded, rawToken, nil
	}
	if reloadErr != nil {
		o.host.Logger().Warn("Failed to reload environment after token rotation; returning conservative degraded metadata",
			mlog.String("env_id", env.Id),
			mlog.Err(reloadErr),
		)
	}
	fallbackEnv := env.Clone()
	fallbackEnv.AuthTokenHash = tokenHash
	if fallbackEnv.Status == model.AgentEnvStatusReady {
		fallbackEnv.Status = model.AgentEnvStatusDegraded
	}
	return fallbackEnv, rawToken, nil
}

func (o *Orchestrator) DeleteUserEnvironment(rctx request.CTX, ownerUserID string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.store.GetEnvironmentByOwner(masterCtx, ownerUserID)
	if err != nil {
		return err
	}

	unlockEnv := o.lockEnv(env.Id)
	defer unlockEnv()

	env, err = o.store.GetEnvironment(masterCtx, env.Id)
	if err != nil {
		return err
	}
	if o.provisioner.Kind() != env.ProvisionerKind {
		return ErrProvisionerMismatch
	}

	now := model.GetMillis()
	deleteErrCode := o.encodePostRepairMarkerForEnv("environment_deleted", env)
	interruptedRuns, interruptErr := o.store.InterruptAllActiveRunsReturning(masterCtx, env.Id, deleteErrCode, sanitizeRunErrorMessage("environment_deleted"), now)
	if interruptErr != nil {
		// Never expire requests, publish cancel, finalize posts, or destroy the environment if
		// the bulk-interrupt transaction rolled back or timed out (Major #9).
		return interruptErr
	}
	_, _ = o.store.ExpireAllPendingRequests(masterCtx, env.Id, now)
	confirmedIDs := runIDsFromRuns(interruptedRuns)
	// Close and detach ONLY confirmed interrupted runs' warm buffers from any remote socket owner
	// BEFORE finalizing posts and clearing durable repair markers; retain repair markers if transfer fails (Major #8).
	_, remoteSnaps, remoteOwner, transferErr := o.closeEnvironmentAcrossClusterWithSnapshots(masterCtx, env, true, "environment_deleted", true, confirmedIDs)
	o.cancelEnvStreamsWithRepair(masterCtx, env.Id, interruptedRuns, remoteSnaps, remoteOwner, transferErr != nil, "environment_deleted", deleteErrCode, sanitizeRunErrorMessage("environment_deleted"))
	// Collect thread IDs owned by this environment before deletion so in-memory handoff maps
	// (including entries added via MarkThreadHandoff without envID) are fully purged.
	var envThreadIDs []string
	const pageSize = 200
	for page := 0; ; page++ {
		threads, listErr := o.store.ListThreadsByOwner(masterCtx, ownerUserID, model.AgentThreadListOptions{
			Page:    page,
			PerPage: pageSize,
		})
		if listErr != nil {
			return listErr
		}
		for _, th := range threads {
			if th.EnvironmentId == env.Id {
				envThreadIDs = append(envThreadIDs, th.Id)
			}
		}
		if len(threads) < pageSize {
			break
		}
	}

	// Never soft-delete the Postgres row if backing resource cleanup failed, so a retry can
	// finish tearing down K8s resources without leaking StatefulSets/Secrets/PVCs.
	if err := o.provisioner.Destroy(masterCtx.Context(), env); err != nil {
		o.host.Logger().Warn("Provisioner Destroy failed; retaining environment record for retry",
			mlog.String("env_id", env.Id),
			mlog.Err(err),
		)
		return err
	}
	if err := o.store.DeleteEnvironment(masterCtx, env.Id, now); err != nil {
		return err
	}
	o.purgeEnvironmentHandoffState(env.Id, envThreadIDs)
	return nil
}

func (o *Orchestrator) SyncEnvironmentSecrets(rctx request.CTX, ownerUserID string, set map[string]string, del []string) ([]string, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	unlockEnv := o.lockEnv(env.Id)
	defer unlockEnv()
	return o.provisioner.SyncSecrets(rctx.Context(), env, set, del)
}

// CanApplySecretsDuringRun reports whether live non-disruptive secret persistence is supported
// for the owner's environment during an active turn. External runners do not support secret sync,
// Docker recreates the active container, and K8s patches the StatefulSet secrets-hash annotation
// which rolls (terminates) the running pod. Only a provisioner that explicitly implements
// NonDisruptiveSecretSyncProvisioner and reports true can apply secrets safely mid-turn.
func (o *Orchestrator) CanApplySecretsDuringRun(rctx request.CTX, ownerUserID string) (bool, string) {
	if o == nil || o.provisioner == nil {
		return false, "workspace secret persistence is unavailable"
	}
	nonDisruptive, ok := o.provisioner.(NonDisruptiveSecretSyncProvisioner)
	if !ok || !nonDisruptive.SupportsNonDisruptiveSecretSync() {
		return false, fmt.Sprintf("live secret persistence during an active turn is unavailable on %s workspaces because updating secrets restarts the workspace runner; add the secret in Workspace Settings instead", o.provisioner.Kind())
	}
	if ownerUserID != "" {
		env, err := o.GetUserEnvironment(rctx, ownerUserID)
		if err != nil || env == nil {
			return false, "workspace environment is unavailable"
		}
		if env.ProvisionerKind != o.provisioner.Kind() {
			return false, fmt.Sprintf("live secret persistence is unavailable on %s workspaces", env.ProvisionerKind)
		}
	}
	return true, ""
}

func (o *Orchestrator) WakeEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.GetUserEnvironment(masterCtx, ownerUserID)
	if err != nil {
		return nil, err
	}
	return o.wakeEnvironmentByID(masterCtx, env.Id)
}

func (o *Orchestrator) wakeEnvironmentByID(masterCtx request.CTX, envID string) (*model.AgentEnvironment, error) {
	unlockEnv := o.lockEnv(envID)
	defer unlockEnv()

	var env *model.AgentEnvironment
	var err error
	const maxFastPathAttempts = 3
	for range maxFastPathAttempts {
		env, err = o.store.GetEnvironment(masterCtx, envID)
		if err != nil {
			return nil, err
		}
		if o.provisioner.Kind() != env.ProvisionerKind {
			return nil, ErrProvisionerMismatch
		}

		now := model.GetMillis()
		if env.Status == model.AgentEnvStatusReady && o.isEnvConnected(env) {
			// Atomically update activity ONLY while status='ready' and return the exact
			// (status, lastactivityat, updateat) from ONE UPDATE ... RETURNING row version so
			// a concurrent suspend on another pod can NEVER cause Wake to return stale ready/rev (Major #3).
			status, lastAct, rev, updated, touchErr := o.store.TouchReadyEnvironmentActivity(masterCtx, env.Id, now)
			if touchErr != nil {
				return nil, touchErr
			}
			if !updated {
				// Another pod transitioned env away from ready (e.g. suspended) concurrently; re-read and wake.
				continue
			}
			env.Status = status
			env.LastActivityAt = lastAct
			env.UpdateAt = rev
			return env, nil
		}
		break
	}
	now := model.GetMillis()
	if err := o.provisioner.Wake(masterCtx.Context(), env); err != nil {
		return nil, err
	}
	if err := o.store.TouchEnvironmentActivity(masterCtx, env.Id, now); err != nil {
		o.host.Logger().Warn("Failed to touch environment activity on wake", mlog.String("env_id", env.Id), mlog.Err(err))
	} else {
		env.LastActivityAt = now
	}
	wakeRev, err := o.store.UpdateEnvironmentStatusReturning(masterCtx, env.Id, model.AgentEnvStatusWaking, env.ConnectedNodeId, env.LastHeartbeatAt)
	if err != nil {
		return nil, err
	}
	env.Status = model.AgentEnvStatusWaking
	env.UpdateAt = wakeRev
	o.MarkEnvironmentReset(env.Id, HandoffTriggerPodRecreated)
	o.gateway.publishEnvironmentStatusWithRevision(env.OwnerUserId, env.Id, env.Status, env.LastHeartbeatAt, nil, "", wakeRev)
	return env, nil
}

func (o *Orchestrator) autoWakeManagedEnv(masterCtx request.CTX, envID string) bool {
	if o.provisioner.Kind() == model.AgentProvisionerExternal {
		return true
	}
	if _, err := o.wakeEnvironmentByID(masterCtx, envID); err != nil {
		o.host.Logger().Warn("Failed to auto-wake managed environment for queued turn",
			mlog.String("env_id", envID),
			mlog.Err(err),
		)
		return false
	}
	return true
}

func (o *Orchestrator) SuspendEnvironment(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.GetUserEnvironment(masterCtx, ownerUserID)
	if err != nil {
		return nil, err
	}
	return o.suspendEnvironmentByID(masterCtx, env.Id, 0, false, force, false)
}

// interruptConnectedRunsForEnv sends server.interrupt_turn to a connected runner for
// every locally tracked, active, or pending-revoked run before closing the WebSocket.
// It returns ONLY the run IDs whose socket write succeeded plus any lookup or delivery errors
// so callers never finalize undelivered runs.
func (o *Orchestrator) interruptConnectedRunsForEnv(masterCtx request.CTX, env *model.AgentEnvironment, reason string, extraRuns ...*model.AgentRun) ([]string, error) {
	if o.gateway == nil || env == nil {
		return nil, nil
	}
	type target struct {
		threadID string
		runID    string
	}
	seen := make(map[string]struct{})
	targets := make([]target, 0)

	o.mu.Lock()
	for runID := range o.activeEnvRuns[env.Id] {
		if meta, ok := o.activeRunMeta[runID]; ok {
			seen[runID] = struct{}{}
			targets = append(targets, target{threadID: meta.ThreadID, runID: meta.RunID})
		}
	}
	o.mu.Unlock()

	for _, r := range extraRuns {
		if r == nil {
			continue
		}
		if _, dup := seen[r.Id]; !dup {
			seen[r.Id] = struct{}{}
			targets = append(targets, target{threadID: r.AgentThreadId, runID: r.Id})
		}
	}

	// Always combine locally tracked runs with all active DB runs for this environment
	// plus any runs marked "access_revoked_pending" by a non-owner cluster node (with no time cutoff),
	// so delayed cluster delivery never misses an untracked active turn.
	includePendingRevoked := reason == "access_revoked"
	var lookupErr error
	dbActiveRuns, rErr := o.store.ListActiveRunsByEnvironment(masterCtx, env.Id, includePendingRevoked)
	if rErr != nil {
		lookupErr = rErr
	} else {
		for _, r := range dbActiveRuns {
			if r == nil {
				continue
			}
			if _, dup := seen[r.Id]; !dup {
				seen[r.Id] = struct{}{}
				targets = append(targets, target{threadID: r.AgentThreadId, runID: r.Id})
			}
		}
	}

	if len(targets) == 0 {
		return nil, lookupErr
	}

	interruptCtx, cancel := context.WithTimeout(masterCtx.Context(), 1500*time.Millisecond)
	defer cancel()
	delivered := make([]string, 0, len(targets))
	var deliveryErr error
	for _, tgt := range targets {
		if err := o.sendInterruptTurnSyncToRunner(interruptCtx, masterCtx, env, ServerInterruptTurnPayload{
			ThreadID: tgt.threadID,
			RunID:    tgt.runID,
			Reason:   reason,
		}); err != nil {
			deliveryErr = errors.Join(deliveryErr, fmt.Errorf("interrupt run %s: %w", tgt.runID, err))
			if !errors.Is(err, ErrRunnerNotConnected) {
				o.host.Logger().Debug("Interrupt_turn before runner disconnect did not complete",
					mlog.String("env_id", env.Id),
					mlog.String("run_id", tgt.runID),
					mlog.Err(err),
				)
			}
			continue
		}
		delivered = append(delivered, tgt.runID)
	}
	return delivered, errors.Join(lookupErr, deliveryErr)
}

// resolveConfirmedRevokedRuns loads ONLY already-interrupted access_revoked_pending rows from
// Postgres BEFORE delivering interrupts or transitioning their errorcode (NEVER selecting newly
// admitted active runs) and unions strictly with the exact interruptedRuns confirmed by
// InterruptAllActiveRunsReturning (Majors #8 & #11).
func (o *Orchestrator) resolveConfirmedRevokedRuns(masterCtx request.CTX, envID string, interruptedRuns []*model.AgentRun) ([]*model.AgentRun, []*model.AgentRun, error) {
	byID := make(map[string]*model.AgentRun, len(interruptedRuns))
	ordered := make([]*model.AgentRun, 0, len(interruptedRuns))
	for _, r := range interruptedRuns {
		if r == nil || r.Id == "" {
			continue
		}
		if _, dup := byID[r.Id]; !dup {
			byID[r.Id] = r
			ordered = append(ordered, r)
		}
	}
	if o.store == nil {
		return ordered, ordered, nil
	}
	dbRows, lookupErr := o.store.ListPendingRevokedRunsByEnvironment(masterCtx, envID)
	if lookupErr != nil {
		o.mu.Lock()
		envSet := o.activeEnvRuns[envID]
		trackedConfirmed := make([]*model.AgentRun, 0, len(ordered))
		for _, r := range ordered {
			if _, ok := envSet[r.Id]; ok {
				trackedConfirmed = append(trackedConfirmed, r)
			}
		}
		o.mu.Unlock()
		return trackedConfirmed, ordered, lookupErr
	}
	for _, r := range dbRows {
		if r == nil || r.Id == "" {
			continue
		}
		if r.Status == model.AgentRunStatusInterrupted && r.ErrorCode == "access_revoked_pending" {
			if _, dup := byID[r.Id]; !dup {
				byID[r.Id] = r
				ordered = append(ordered, r)
			}
		}
	}
	return ordered, ordered, nil
}

// interruptSpecificRunsForEnv sends server.interrupt_turn STRICTLY to the confirmed target runs
// (never enumerating arbitrary unverified entries from activeEnvRuns, Major #11).
func (o *Orchestrator) interruptSpecificRunsForEnv(masterCtx request.CTX, env *model.AgentEnvironment, reason string, targets []*model.AgentRun) ([]string, error) {
	if o.gateway == nil || env == nil || len(targets) == 0 {
		return nil, nil
	}
	interruptCtx, cancel := context.WithTimeout(masterCtx.Context(), 1500*time.Millisecond)
	defer cancel()
	delivered := make([]string, 0, len(targets))
	var deliveryErr error
	seen := make(map[string]struct{}, len(targets))
	for _, tgt := range targets {
		if tgt == nil || tgt.Id == "" {
			continue
		}
		if _, dup := seen[tgt.Id]; dup {
			continue
		}
		seen[tgt.Id] = struct{}{}
		if err := o.sendInterruptTurnSyncToRunner(interruptCtx, masterCtx, env, ServerInterruptTurnPayload{
			ThreadID: tgt.AgentThreadId,
			RunID:    tgt.Id,
			Reason:   reason,
		}); err != nil {
			deliveryErr = errors.Join(deliveryErr, fmt.Errorf("interrupt run %s: %w", tgt.Id, err))
			if !errors.Is(err, ErrRunnerNotConnected) {
				o.host.Logger().Debug("Interrupt_turn before runner disconnect did not complete",
					mlog.String("env_id", env.Id),
					mlog.String("run_id", tgt.Id),
					mlog.Err(err),
				)
			}
			continue
		}
		delivered = append(delivered, tgt.Id)
	}
	return delivered, deliveryErr
}

// SuspendExistingEnvironmentIfDisallowed revokes active runs and suspends an existing environment
// ONLY if the user is still disallowed when holding the environment lock. Unlike SuspendEnvironment,
// it looks up the environment row directly and NEVER provisions or creates a new environment.
func (o *Orchestrator) SuspendExistingEnvironmentIfDisallowed(rctx request.CTX, ownerUserID string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	if o.gateway != nil {
		o.gateway.NotifyUserAccessChanged()
	}
	allowed, allowErr := o.checkUserAllowed(masterCtx, ownerUserID)
	if allowErr != nil {
		return allowErr
	}
	if allowed {
		return nil
	}
	env, err := o.store.GetEnvironmentByOwner(masterCtx, ownerUserID)
	if err != nil {
		if isStoreNotFound(err) {
			return nil
		}
		return err
	}
	if _, err := o.suspendEnvironmentByID(masterCtx, env.Id, 0, false, true, true); err != nil {
		return err
	}
	return nil
}

// EnforceAccessPolicyForConnectedRunners disconnects and suspends every currently connected
// runner or environment with tracked active runs whose owner is no longer allowed under the
// current HarnessSettings.AccessMode / per-user overrides.
func (o *Orchestrator) EnforceAccessPolicyForConnectedRunners(rctx request.CTX) {
	masterCtx := store.RequestContextWithMaster(rctx)
	owners := make(map[string]struct{})
	if o.gateway != nil {
		for _, ownerUserID := range o.gateway.BeginAccessSweep() {
			if ownerUserID != "" {
				owners[ownerUserID] = struct{}{}
			}
		}
	}
	o.mu.Lock()
	for _, meta := range o.activeRunMeta {
		if meta.OwnerUserID != "" {
			owners[meta.OwnerUserID] = struct{}{}
		}
	}
	o.mu.Unlock()

	for ownerUserID := range owners {
		allowed, allowErr := o.checkUserAllowed(masterCtx, ownerUserID)
		if allowErr != nil {
			o.host.Logger().Warn("Skipping access policy enforcement due to lookup error",
				mlog.String("user_id", ownerUserID),
				mlog.Err(allowErr),
			)
			continue
		}
		if !allowed {
			if err := o.SuspendExistingEnvironmentIfDisallowed(masterCtx, ownerUserID); err != nil {
				o.host.Logger().Warn("Failed to enforce access policy for disallowed user environment",
					mlog.String("user_id", ownerUserID),
					mlog.Err(err),
				)
			}
		}
	}
}

// SuspendEnvironmentByID suspends a specific environment row under lockEnv using master DB reads.
// When force is false, it atomically claims the idle environment in Postgres via
// ClaimIdleEnvironmentForSuspend (HA-safe against concurrent SaveRun on another node,
// LastActivityAt updates including from 0, and IdleSuspendMinutes changes).
func (o *Orchestrator) SuspendEnvironmentByID(rctx request.CTX, envID string, expectedLastActivityAt int64, force bool) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	_, err := o.suspendEnvironmentByID(masterCtx, envID, expectedLastActivityAt, !force, force, false)
	return err
}

func (o *Orchestrator) suspendEnvironmentByID(masterCtx request.CTX, envID string, expectedLastActivityAt int64, useIdleClaim bool, force bool, onlyIfDisallowed bool) (*model.AgentEnvironment, error) {
	unlockEnv := o.lockEnv(envID)
	defer unlockEnv()

	env, err := o.store.GetEnvironment(masterCtx, envID)
	if err != nil {
		return nil, err
	}
	// Re-validate revocation under lockEnv so a delayed revocation task never interrupts a re-enabled user.
	if onlyIfDisallowed {
		allowed, allowErr := o.checkUserAllowed(masterCtx, env.OwnerUserId)
		if allowErr != nil {
			return nil, allowErr
		}
		if allowed {
			return env, nil
		}
	}
	if o.provisioner.Kind() != env.ProvisionerKind {
		if onlyIfDisallowed {
			now := model.GetMillis()
			isSocketOwner := o.isEnvConnected(env)
			prevOwnerNodeID := strings.TrimSpace(env.ConnectedNodeId)
			postRepairCode := o.encodePostRepairMarkerForEnv("access_revoked", env)
			// Record active runs as pending BEFORE delivery; abort immediately if interrupt tx fails
			// (NEVER expire requests, cancel streams, or close runner after rollback, Major #10).
			interruptedRuns, interruptDBErr := o.store.InterruptAllActiveRunsReturning(masterCtx, env.Id, "access_revoked_pending", sanitizeRunErrorMessage("access_revoked"), now)
			if interruptDBErr != nil {
				return nil, interruptDBErr
			}
			// Load ONLY already-interrupted access_revoked_pending rows (NEVER newly admitted active rows)
			// BEFORE delivering interrupts & transitioning to durable post-repair marker (Major #8).
			interruptTargets, cancelRuns, lookupErr := o.resolveConfirmedRevokedRuns(masterCtx, env.Id, interruptedRuns)
			var deliverErr, finalizeErr error
			if isSocketOwner {
				var deliveredIDs []string
				deliveredIDs, deliverErr = o.interruptSpecificRunsForEnv(masterCtx, env, "access_revoked", interruptTargets)
				if len(deliveredIDs) > 0 {
					// Transition to durable post-repair marker (NOT bare access_revoked yet) so a
					// transient response-post write failure stays repairable by retries/sweeper (Major #8).
					finalizeErr = o.store.TransitionPendingRevokedRunsToCode(masterCtx, env.Id, deliveredIDs, postRepairCode)
				}
			}
			_, _ = o.store.ExpireAllPendingRequests(masterCtx, env.Id, now)
			confirmedIDs := runIDsFromRuns(cancelRuns)
			_, remoteSnaps, remoteOwner, transferErr := o.closeEnvironmentAcrossClusterWithSnapshots(masterCtx, env, true, "access_revoked", true, confirmedIDs)
			if !isSocketOwner && len(confirmedIDs) > 0 && ((remoteOwner != "" && transferErr == nil) || prevOwnerNodeID == "") {
				finalizeErr = errors.Join(finalizeErr, o.store.TransitionPendingRevokedRunsToCode(masterCtx, env.Id, confirmedIDs, postRepairCode))
			}
			if len(cancelRuns) > 0 {
				o.cancelEnvStreamsWithRepair(masterCtx, env.Id, cancelRuns, remoteSnaps, remoteOwner, transferErr != nil, "access_revoked", postRepairCode, sanitizeRunErrorMessage("access_revoked"))
			}
			if combinedErr := errors.Join(lookupErr, deliverErr, finalizeErr); combinedErr != nil {
				return env, combinedErr
			}
			return env, nil
		}
		return nil, ErrProvisionerMismatch
	}

	now := model.GetMillis()
	if useIdleClaim && !force {
		// HA-safe atomic claim in Postgres: verifies status IN (ready, degraded),
		// lastactivityat == expectedLastActivityAt (even when 0), idle threshold elapsed,
		// and NOT EXISTS active runs under row lock coordinated with SaveRun's FOR SHARE.
		claimed, claimRev, claimErr := o.store.ClaimIdleEnvironmentForSuspendReturning(masterCtx, env.Id, expectedLastActivityAt, now)
		if claimErr != nil {
			return nil, claimErr
		}
		if !claimed {
			return nil, ErrActiveRunsExist
		}

		_, _ = o.closeEnvironmentAcrossCluster(masterCtx, env, true, "")
		if err := o.provisioner.Suspend(masterCtx.Context(), env); err != nil {
			// Roll back DB status so the idle reaper can retry on a subsequent sweep.
			_ = o.store.UpdateEnvironmentStatus(masterCtx, env.Id, model.AgentEnvStatusDegraded, "", env.LastHeartbeatAt)
			return nil, err
		}
		// HA post-suspend reconciliation: if another node admitted a turn or woke this environment
		// between our Postgres claim and our K8s scale-down, immediately restore replicas=1 so the
		// queued turn is never stranded by out-of-order scale calls!
		freshEnv, fErr := o.store.GetEnvironment(masterCtx, env.Id)
		activeNow, cErr := o.store.CountActiveRunsByEnv(masterCtx, env.Id)
		if (fErr == nil && freshEnv != nil && freshEnv.Status != model.AgentEnvStatusSuspended) || (cErr == nil && activeNow > 0) {
			wakeTarget := env
			if freshEnv != nil {
				wakeTarget = freshEnv
			}
			_ = o.provisioner.Wake(masterCtx.Context(), wakeTarget)
			return nil, ErrActiveRunsExist
		}
		env.Status = model.AgentEnvStatusSuspended
		env.ConnectedNodeId = ""
		env.UpdateAt = claimRev
		o.MarkEnvironmentReset(env.Id, HandoffTriggerPodRecreated)
		o.gateway.publishEnvironmentStatusWithRevision(env.OwnerUserId, env.Id, env.Status, env.LastHeartbeatAt, nil, "", claimRev)
		return env, nil
	}

	activeCount, err := o.store.CountActiveRunsByEnv(masterCtx, env.Id)
	if err != nil {
		return nil, err
	}
	if activeCount > 0 && !force {
		return nil, ErrActiveRunsExist
	}
	var revocationErr error
	cancelReason := ""
	closedClusterInForce := false
	if force {
		reason := "environment_suspended"
		prevOwnerNodeID := strings.TrimSpace(env.ConnectedNodeId)
		errCode := o.encodePostRepairMarkerForEnv(reason, env)
		isSocketOwner := o.isEnvConnected(env)
		repairCode := errCode
		if onlyIfDisallowed {
			reason = "access_revoked"
			// Always record active runs as pending BEFORE delivery so undelivered runs stay retryable.
			errCode = "access_revoked_pending"
			repairCode = o.encodePostRepairMarkerForEnv(reason, env)
		}
		cancelReason = reason
		var interruptDBErr, lookupErr, deliverErr, finalizeErr error
		var interruptedRuns []*model.AgentRun
		if activeCount > 0 {
			interruptedRuns, interruptDBErr = o.store.InterruptAllActiveRunsReturning(masterCtx, env.Id, errCode, sanitizeRunErrorMessage(reason), now)
			if interruptDBErr != nil {
				// Propagate bulk-interrupt DB failures on ALL force-suspend branches without expiring
				// requests, publishing cancel, finalizing posts, or suspending the environment (Major #9 & #10).
				return nil, interruptDBErr
			}
			_, _ = o.store.ExpireAllPendingRequests(masterCtx, env.Id, now)
		}
		cancelRuns := interruptedRuns
		interruptTargets := interruptedRuns
		if onlyIfDisallowed {
			// Load ONLY already-interrupted access_revoked_pending rows (NEVER newly admitted active rows)
			// BEFORE delivering interrupts & transitioning to durable post-repair marker (Major #8).
			interruptTargets, cancelRuns, lookupErr = o.resolveConfirmedRevokedRuns(masterCtx, env.Id, interruptedRuns)
		}
		// Always interrupt connected runner turns on forced suspension, even when activeCount == 0
		// (e.g. another cluster node already marked the DB rows access_revoked_pending before this
		// socket-owning node received the cluster revocation).
		if isSocketOwner {
			if onlyIfDisallowed {
				var deliveredIDs []string
				deliveredIDs, deliverErr = o.interruptSpecificRunsForEnv(masterCtx, env, reason, interruptTargets)
				if len(deliveredIDs) > 0 {
					// Transition to durable post-repair marker (NOT bare access_revoked yet) so a
					// transient response-post write failure stays repairable by retries/sweeper (Major #8).
					finalizeErr = o.store.TransitionPendingRevokedRunsToCode(masterCtx, env.Id, deliveredIDs, repairCode)
				}
			} else {
				_, deliverErr = o.interruptConnectedRunsForEnv(masterCtx, env, reason, interruptedRuns...)
			}
		}
		confirmedIDs := runIDsFromRuns(cancelRuns)
		// Close and detach ONLY confirmed interrupted runs' warm buffers from any remote socket
		// owner BEFORE finalizing posts and clearing durable repair markers; retain repair markers
		// if snapshot transfer fails so retry recovers warm state (Major #8).
		_, remoteSnaps, remoteOwner, transferErr := o.closeEnvironmentAcrossClusterWithSnapshots(masterCtx, env, true, cancelReason, true, confirmedIDs)
		closedClusterInForce = true
		if onlyIfDisallowed && !isSocketOwner && len(confirmedIDs) > 0 && ((remoteOwner != "" && transferErr == nil) || prevOwnerNodeID == "") {
			finalizeErr = errors.Join(finalizeErr, o.store.TransitionPendingRevokedRunsToCode(masterCtx, env.Id, confirmedIDs, repairCode))
		}
		if len(cancelRuns) > 0 {
			o.cancelEnvStreamsWithRepair(masterCtx, env.Id, cancelRuns, remoteSnaps, remoteOwner, transferErr != nil, reason, repairCode, sanitizeRunErrorMessage(reason))
		}
		if onlyIfDisallowed {
			revocationErr = errors.Join(lookupErr, deliverErr, finalizeErr)
		}
	}

	if !closedClusterInForce {
		_, _ = o.closeEnvironmentAcrossCluster(masterCtx, env, true, cancelReason)
	}
	if err := o.provisioner.Suspend(masterCtx.Context(), env); err != nil {
		return nil, errors.Join(err, revocationErr)
	}
	suspendRev, err := o.store.UpdateEnvironmentStatusReturning(masterCtx, env.Id, model.AgentEnvStatusSuspended, "", env.LastHeartbeatAt)
	if err != nil {
		return nil, errors.Join(err, revocationErr)
	}
	env.Status = model.AgentEnvStatusSuspended
	env.ConnectedNodeId = ""
	env.UpdateAt = suspendRev
	o.MarkEnvironmentReset(env.Id, HandoffTriggerPodRecreated)
	o.gateway.publishEnvironmentStatusWithRevision(env.OwnerUserId, env.Id, env.Status, env.LastHeartbeatAt, nil, "", suspendRev)
	if revocationErr != nil {
		return env, revocationErr
	}
	return env, nil
}

func (o *Orchestrator) ListProviders(rctx request.CTX, ownerUserID string) ([]*model.AgentProviderInstance, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	return o.store.ListProviderInstancesByEnv(rctx, env.Id)
}

func (o *Orchestrator) ProbeProviders(rctx request.CTX, ownerUserID string, drivers []string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	env, err := o.GetUserEnvironment(masterCtx, ownerUserID)
	if err != nil {
		return err
	}
	return o.sendProbeProvidersToRunner(masterCtx, env, ServerProbeProvidersPayload{Drivers: drivers})
}

// --- Threads ---

func (o *Orchestrator) ListThreads(rctx request.CTX, ownerUserID string, opts model.AgentThreadListOptions) ([]*model.AgentThread, error) {
	return o.store.ListThreadsByOwner(rctx, ownerUserID, opts)
}

func (o *Orchestrator) GetThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
	return o.store.GetThread(rctx, threadID)
}

func (o *Orchestrator) CreateThread(rctx request.CTX, ownerUserID string, req CreateThreadRequest) (*model.AgentThread, *model.AgentRun, error) {
	bot, err := o.EnsureSystemAgentBot(rctx)
	if err != nil {
		return nil, nil, err
	}
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, nil, err
	}
	dmChannel, err := o.host.GetOrCreateDirectChannel(rctx, ownerUserID, bot.UserId)
	if err != nil {
		return nil, nil, err
	}

	driver := req.DriverKind
	if driver == "" {
		driver = o.defaultDriver()
	}
	runtimeMode := req.RuntimeMode
	if runtimeMode == "" {
		runtimeMode = o.defaultRuntimeMode()
	}
	interactionMode := req.InteractionMode
	if interactionMode == "" {
		interactionMode = model.AgentInteractionModeDefault
	}
	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd = env.WorkspaceRoot
	} else {
		validatedCwd, cwdErr := o.validateThreadCwd(cwd)
		if cwdErr != nil {
			return nil, nil, cwdErr
		}
		cwd = validatedCwd
	}

	title := strings.TrimSpace(req.Title)
	titleSource := model.AgentTitleSourceUser
	if title == "" {
		title = deriveFallbackTitle(req.InitialPrompt)
		titleSource = model.AgentTitleSourceFallback
	}

	// Validate all thread fields before creating the DM root post so rejected requests
	// (e.g. invalid driver, runtime_mode, title length, or cwd) never leave orphaned posts.
	draft := &model.AgentThread{
		OwnerUserId:        ownerUserID,
		EnvironmentId:      env.Id,
		ChannelId:          dmChannel.Id,
		BotUserId:          bot.UserId,
		Title:              title,
		TitleSource:        titleSource,
		DriverKind:         driver,
		ProviderInstanceId: req.ProviderInstanceID,
		Model:              req.Model,
		ReasoningEffort:    strings.TrimSpace(req.ReasoningEffort),
		RuntimeMode:        runtimeMode,
		InteractionMode:    interactionMode,
		Cwd:                cwd,
	}
	// Validate provider eligibility against probed inventory when available.
	if resolvedProv, provErr := o.validateProviderForSelection(rctx, env.Id, draft.ProviderInstanceId, draft.DriverKind, false); provErr != nil {
		return nil, nil, provErr
	} else if resolvedProv != nil {
		draft.ProviderInstanceId = resolvedProv.Id
		draft.DriverKind = resolvedProv.DriverKind
	}

	validationCopy := draft.Clone()
	validationCopy.RootPostId = model.NewId()
	validationCopy.PreSave()
	if appErr := validationCopy.IsValid(); appErr != nil {
		return nil, nil, appErr
	}
	o.reconcileThreadReasoningEffort(rctx, draft)

	initialPrompt := strings.TrimSpace(req.InitialPrompt)
	rootMsg := initialPrompt
	var rootProps model.StringInterface
	if rootMsg == "" {
		if strings.TrimSpace(req.Title) != "" {
			rootMsg = strings.TrimSpace(req.Title)
		} else {
			rootMsg = "New agent thread"
		}
		rootProps = model.StringInterface{
			"harness_synthetic_root": true,
		}
	}

	rootPost, err := o.host.CreatePost(rctx, &model.Post{
		UserId:    ownerUserID,
		ChannelId: dmChannel.Id,
		Message:   rootMsg,
		FileIds:   req.FileIDs,
		Props:     rootProps,
	})
	if err != nil {
		return nil, nil, err
	}

	draft.RootPostId = rootPost.Id
	thread, err := o.store.SaveThread(rctx, draft)
	if err != nil {
		return nil, nil, err
	}

	o.projector.PublishThreadUpdated(ownerUserID, thread, "created")

	var firstRun *model.AgentRun
	if strings.TrimSpace(req.InitialPrompt) != "" {
		firstRun, err = o.StartTurn(rctx, thread.Id, StartTurnRequest{
			Prompt:        req.InitialPrompt,
			FileIDs:       rootPost.FileIds,
			TriggerPostID: rootPost.Id,
		})
		if err != nil {
			return thread, nil, err
		}
	}

	return thread, firstRun, nil
}

func (o *Orchestrator) GetThreadDetail(rctx request.CTX, threadID string) (*ThreadDetail, error) {
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}
	runs, err := o.store.ListRunsByThread(rctx, threadID, 0)
	if err != nil {
		return nil, err
	}
	pending, err := o.store.ListPendingRequestsByThread(rctx, threadID)
	if err != nil {
		return nil, err
	}
	return &ThreadDetail{
		Thread:          thread,
		Runs:            runs,
		PendingRequests: pending,
	}, nil
}

func (o *Orchestrator) validateThreadCwd(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if isManagedProvisionerKind(o.provisioner.Kind()) {
		return ValidateWorkspaceRoot(trimmed)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", store.NewErrInvalidInput("AgentThread", "cwd", trimmed)
		}
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", store.NewErrInvalidInput("AgentThread", "cwd", trimmed)
		}
	}
	return trimmed, nil
}

func (o *Orchestrator) UpdateThread(rctx request.CTX, threadID string, patch UpdateThreadRequest) (*model.AgentThread, error) {
	unlockThread := o.lockThread(threadID)
	defer unlockThread()

	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return nil, err
	}

	var storePatch model.AgentThreadPatch
	if patch.Title != nil {
		trimmed := strings.TrimSpace(*patch.Title)
		if trimmed != "" {
			thread.Title = trimmed
			thread.TitleSource = model.AgentTitleSourceUser
			titleSrc := model.AgentTitleSourceUser
			storePatch.Title = &trimmed
			storePatch.TitleSource = &titleSrc
		}
	}
	providerChanged := false
	driverSwitched := false
	if patch.DriverKind != nil && *patch.DriverKind != "" && *patch.DriverKind != thread.DriverKind {
		thread.DriverKind = *patch.DriverKind
		thread.NativeThreadId = ""
		if patch.ProviderInstanceID == nil {
			thread.ProviderInstanceId = ""
		}
		driverSwitched = true
		providerChanged = true
		if patch.ReasoningEffort == nil {
			thread.ReasoningEffort = ""
		}
	}
	if patch.ProviderInstanceID != nil && *patch.ProviderInstanceID != thread.ProviderInstanceId {
		thread.ProviderInstanceId = *patch.ProviderInstanceID
		providerChanged = true
	}
	if providerChanged {
		if resolvedProv, provErr := o.validateProviderForSelection(masterCtx, thread.EnvironmentId, thread.ProviderInstanceId, thread.DriverKind, false); provErr != nil {
			return nil, provErr
		} else if resolvedProv != nil {
			thread.ProviderInstanceId = resolvedProv.Id
			if resolvedProv.DriverKind != thread.DriverKind {
				thread.DriverKind = resolvedProv.DriverKind
				thread.NativeThreadId = ""
				driverSwitched = true
			}
		}
		dk := thread.DriverKind
		provID := thread.ProviderInstanceId
		storePatch.DriverKind = &dk
		storePatch.ProviderInstanceId = &provID
		if driverSwitched {
			emptyNative := ""
			storePatch.NativeThreadId = &emptyNative
		}
	}
	modelChanged := false
	if patch.Model != nil && *patch.Model != thread.Model {
		thread.Model = *patch.Model
		modelChanged = true
		m := thread.Model
		storePatch.Model = &m
	}
	if patch.ReasoningEffort != nil {
		trimmedEffort := strings.TrimSpace(*patch.ReasoningEffort)
		if !model.IsValidAgentReasoningEffort(trimmedEffort) {
			return nil, store.NewErrInvalidInput("AgentThread", "reasoning_effort", trimmedEffort)
		}
		thread.ReasoningEffort = trimmedEffort
		storePatch.ReasoningEffort = &trimmedEffort
	}
	if driverSwitched || modelChanged || patch.ProviderInstanceID != nil || patch.ReasoningEffort != nil {
		prevEffort := thread.ReasoningEffort
		o.reconcileThreadReasoningEffort(masterCtx, thread)
		if thread.ReasoningEffort != prevEffort || driverSwitched {
			eff := thread.ReasoningEffort
			storePatch.ReasoningEffort = &eff
		}
	}
	if patch.RuntimeMode != nil && *patch.RuntimeMode != "" {
		thread.RuntimeMode = *patch.RuntimeMode
		rm := thread.RuntimeMode
		storePatch.RuntimeMode = &rm
	}
	if patch.InteractionMode != nil && *patch.InteractionMode != "" {
		thread.InteractionMode = *patch.InteractionMode
		im := thread.InteractionMode
		storePatch.InteractionMode = &im
	}
	if patch.Cwd != nil {
		requestedCwd := strings.TrimSpace(*patch.Cwd)
		currentCwd := strings.TrimSpace(thread.Cwd)
		if requestedCwd != "" {
			if normalized, cwdErr := o.validateThreadCwd(requestedCwd); cwdErr == nil {
				requestedCwd = normalized
			}
		}
		if requestedCwd != currentCwd {
			return nil, ErrThreadCwdImmutable
		}
	}

	// Update ONLY explicitly patched columns via PatchThread so an unrelated edit (e.g. title)
	// never clobbers RuntimeMode concurrently promoted by acceptForSession (Major #2).
	updated, err := o.store.PatchThread(masterCtx, threadID, &storePatch)
	if err != nil {
		return nil, err
	}
	if driverSwitched {
		o.setThreadHandoff(updated.Id, updated.EnvironmentId, HandoffTriggerDriverSwitch, updated.DriverKind)
	}
	o.projector.PublishThreadUpdated(updated.OwnerUserId, updated, "updated")
	return updated, nil
}

// reconcileThreadReasoningEffort clears thread.ReasoningEffort when the selected driver
// or resolved provider model does not support it.
func (o *Orchestrator) reconcileThreadReasoningEffort(rctx request.CTX, thread *model.AgentThread) {
	if thread == nil || thread.ReasoningEffort == "" {
		return
	}
	if thread.DriverKind == model.AgentDriverOpenCode {
		thread.ReasoningEffort = ""
		return
	}
	if thread.EnvironmentId == "" {
		return
	}
	providers, err := o.store.ListProviderInstancesByEnv(rctx, thread.EnvironmentId)
	if err != nil || len(providers) == 0 {
		return
	}
	var matched *model.AgentProviderInstance
	if thread.ProviderInstanceId != "" {
		for _, p := range providers {
			if p.Id == thread.ProviderInstanceId {
				matched = p
				break
			}
		}
	}
	if matched == nil {
		for _, p := range providers {
			if p.DriverKind == thread.DriverKind {
				matched = p
				break
			}
		}
	}
	if matched == nil || len(matched.Models) == 0 {
		return
	}
	var selectedModel *model.AgentProviderModel
	if thread.Model != "" {
		for i := range matched.Models {
			if matched.Models[i].ID == thread.Model {
				selectedModel = &matched.Models[i]
				break
			}
		}
	} else {
		for i := range matched.Models {
			if matched.Models[i].IsDefault {
				selectedModel = &matched.Models[i]
				break
			}
		}
		if selectedModel == nil {
			selectedModel = &matched.Models[0]
		}
	}
	if selectedModel == nil {
		return
	}
	if len(selectedModel.SupportedEfforts) == 0 || !slices.Contains(selectedModel.SupportedEfforts, thread.ReasoningEffort) {
		thread.ReasoningEffort = ""
	}
}

const maxThreadLifecycleAttempts = 5

func mapKeysSet(m map[string]struct{}) []string {
	if len(m) == 0 {
		return nil
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func (o *Orchestrator) ArchiveThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
	masterCtx := store.RequestContextWithMaster(rctx)
	for attempt := range maxThreadLifecycleAttempts {
		thread, err := o.store.GetThread(masterCtx, threadID)
		if err != nil {
			return nil, err
		}

		now := model.GetMillis()
		// Route active-run cancellation through the owner-aware guard BEFORE archiving the thread or
		// expiring pending requests so an offline/unowned remote runner returns a retryable error
		// without mutating thread state or expiring approvals.
		remotelyCanceled, err := o.cancelThreadRunsOwnerAware(masterCtx, thread, "thread_archived", now)
		if err != nil {
			return nil, err
		}

		unlockThread := o.lockThread(threadID)
		thread, err = o.store.GetThread(masterCtx, threadID)
		if err != nil {
			unlockThread()
			return nil, err
		}
		covered, err := o.cancelThreadRunsLocalLocked(masterCtx, thread, "thread_archived", now, remotelyCanceled)
		if err != nil {
			unlockThread()
			return nil, err
		}
		err = o.store.ArchiveThreadIfNoUncoveredActiveRuns(masterCtx, threadID, now, mapKeysSet(covered))
		if errors.Is(err, store.ErrAgentThreadHasActiveRuns) && attempt+1 < maxThreadLifecycleAttempts {
			unlockThread()
			continue
		}
		if err != nil {
			unlockThread()
			return nil, err
		}
		thread.ArchivedAt = now
		thread.UpdateAt = now

		_ = o.sendUnloadThreadToRunner(masterCtx, thread.EnvironmentId, ServerUnloadThreadPayload{
			ThreadID:       thread.Id,
			DriverKind:     thread.DriverKind,
			NativeThreadID: thread.NativeThreadId,
		})

		o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "archived")
		unlockThread()
		return thread, nil
	}
	return nil, store.ErrAgentThreadHasActiveRuns
}

func (o *Orchestrator) UnarchiveThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
	unlockThread := o.lockThread(threadID)
	defer unlockThread()

	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return nil, err
	}
	if err := o.store.SetThreadArchived(masterCtx, threadID, 0); err != nil {
		return nil, err
	}
	thread.ArchivedAt = 0
	thread.UpdateAt = model.GetMillis()
	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "unarchived")
	return thread, nil
}

func (o *Orchestrator) DeleteThread(rctx request.CTX, threadID string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	for attempt := range maxThreadLifecycleAttempts {
		thread, err := o.store.GetThread(masterCtx, threadID)
		if err != nil {
			return err
		}

		now := model.GetMillis()
		remotelyCanceled, err := o.cancelThreadRunsOwnerAware(masterCtx, thread, "thread_deleted", now)
		if err != nil {
			return err
		}

		unlockThread := o.lockThread(threadID)
		thread, err = o.store.GetThread(masterCtx, threadID)
		if err != nil {
			unlockThread()
			return err
		}
		covered, err := o.cancelThreadRunsLocalLocked(masterCtx, thread, "thread_deleted", now, remotelyCanceled)
		if err != nil {
			unlockThread()
			return err
		}

		err = o.store.DeleteThreadIfNoUncoveredActiveRuns(masterCtx, threadID, now, mapKeysSet(covered), model.EncodePostRepairMarker("thread_deleted"))
		if errors.Is(err, store.ErrAgentThreadHasActiveRuns) && attempt+1 < maxThreadLifecycleAttempts {
			unlockThread()
			continue
		}
		if err != nil {
			unlockThread()
			return err
		}

		_ = o.sendUnloadThreadToRunner(masterCtx, thread.EnvironmentId, ServerUnloadThreadPayload{
			ThreadID:       thread.Id,
			DriverKind:     thread.DriverKind,
			NativeThreadID: thread.NativeThreadId,
		})

		o.purgeThreadHandoffState(threadID)
		thread.DeleteAt = now
		o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "deleted")
		unlockThread()
		return nil
	}
	return store.ErrAgentThreadHasActiveRuns
}

// cancelRunLocallyLocked finalizes a server-initiated local interruption for one run.
// Caller MUST already hold lockThread(thread.Id).
//
// Parameters:
//   - strictExpectedStatus: when non-empty, passed verbatim to UpdateRunStatusFromExpected so a
//     concurrent status advancement (e.g. provisioning_environment -> running or queued -> running)
//     aborts with 0 rows updated instead of overwriting the newer status.
//   - fencedConnGen: when > 0, executes the atomic (helloCompletedGen == connGen && !dispatched)
//     check + ownership-fenced SQL CAS inside gateway.WithCurrentConnGen(envID, connGen, ...).
//   - requireNodeMatch: when true, fences the SQL CAS on agentenvironments.connectednodeid == o.nodeID.
//
// Commits the guarded terminal transition FIRST (atomically expiring pending requests inside the
// same Postgres tx and encoding the exact machine reason in the durable post-repair marker),
// captures any warm local projector text into pendingFinalTextByRun BEFORE committing so BOTH
// retry timers and background sweeps preserve un-checkpointed output, persists the post without
// inserting a live stream, clears the marker via CAS, and publishes WS cancel STRICTLY on the
// winning marker-clear CAS.
func (o *Orchestrator) getPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error) {
	if o.host == nil {
		return nil, store.NewErrNotFound("Post", postID)
	}
	if rawReader, ok := o.host.(RawPostReader); ok {
		return rawReader.GetPostMasterRaw(rctx, postID)
	}
	return o.host.GetPost(rctx, postID)
}

func (o *Orchestrator) cancelRunLocallyLocked(
	rctx request.CTX,
	thread *model.AgentThread,
	run *model.AgentRun,
	reason string,
	safeMsg string,
	now int64,
	strictExpectedStatus model.AgentRunStatus,
	fencedConnGen uint64,
	requireNodeMatch bool,
) error {
	unlockRun := o.lockRun(run.Id)
	defer unlockRun()

	masterCtx := store.RequestContextWithMaster(rctx)
	freshRun, err := o.store.GetRun(masterCtx, run.Id)
	if err != nil {
		return err
	}
	if !freshRun.Status.IsActive() {
		o.projector.DropRunStream(freshRun.Id)
		o.untrackRun(thread.EnvironmentId, freshRun.Id, thread, freshRun)
		return nil
	}
	expectedStatus := strictExpectedStatus
	if expectedStatus == "" {
		expectedStatus = freshRun.Status
	} else if freshRun.Status != expectedStatus {
		return ErrRunnerNotConnected
	}

	// Capture warm un-checkpointed local streamed text BEFORE committing the terminal CAS and
	// flush any un-checkpointed suffix to shared Posts.Message (props == nil so active/streaming
	// props stay untouched) so even an indeterminate CAS commit error, pod crash, or a DIFFERENT
	// pod winning repairPendingOrphanPosts preserves the exact full streamed output.
	// PreparePreCASFlush tracks the exact in-flight flush intent (flushBase, flushTail, flushTarget)
	// so if UpdateResponsePost commits in Postgres and THEN returns an error (indeterminate outcome),
	// retry observes post.Message == flushTarget and consumes flushTail idempotently without ever
	// duplicating the tail (Major #5).
	localText, hasLocalStream, _ := o.projector.CaptureStreamTextWithOrigin(freshRun.Id)
	if hasLocalStream && localText != "" {
		mergedText := localText
		if freshRun.ResponsePostId != "" && o.host != nil {
			post, postErr := o.getPostMasterRaw(masterCtx, freshRun.ResponsePostId)
			if postErr != nil && !isStoreNotFound(postErr) {
				return postErr
			}
			if post != nil && post.DeleteAt == 0 {
				var needsWrite, hasStream bool
				if prepared, shouldWrite, ok := o.projector.PreparePreCASFlush(freshRun.Id, post.Message); ok {
					mergedText = prepared
					needsWrite = shouldWrite
					hasStream = true
				}
				statusStr, _ := post.GetProp("harness_status").(string)
				if hasStream && needsWrite && mergedText != post.Message && !model.AgentRunStatus(statusStr).IsTerminal() {
					if flushErr := o.host.UpdateResponsePost(masterCtx, freshRun.ResponsePostId, mergedText, nil, false); flushErr != nil && !isStoreNotFound(flushErr) {
						return flushErr
					}
					o.projector.MarkStreamHydrated(freshRun.Id, mergedText)
				}
			}
		}
		localText = mergedText
		o.setPendingFinalText(freshRun.Id, mergedText)
	}

	repairMarker := model.EncodePostRepairMarker(reason)
	runCAS := func(curGen uint64, hasEnvLock bool) (bool, error) {
		if hasEnvLock && strictExpectedStatus != model.AgentRunStatusProvisioningEnvironment {
			if fencedConnGen == 0 {
				// Disconnected offline cancel: abort if a replacement runner registered concurrently!
				if curGen != 0 {
					return false, ErrRunnerNotConnected
				}
			} else {
				if curGen != fencedConnGen {
					return false, ErrRunnerNotConnected
				}
				o.mu.Lock()
				helloReady := o.helloCompletedGen[thread.EnvironmentId] == fencedConnGen
				dispatched := o.dispatchedRuns[freshRun.Id] >= fencedConnGen
				o.mu.Unlock()
				if !helloReady || dispatched {
					return false, ErrRunnerNotConnected
				}
			}
		} else if fencedConnGen > 0 {
			o.mu.Lock()
			helloReady := o.helloCompletedGen[thread.EnvironmentId] == fencedConnGen
			dispatched := o.dispatchedRuns[freshRun.Id] >= fencedConnGen
			o.mu.Unlock()
			if !helloReady || dispatched {
				return false, ErrRunnerNotConnected
			}
		}
		envID := ""
		expectedNode := ""
		if requireNodeMatch {
			envID = thread.EnvironmentId
			expectedNode = o.nodeID
		}
		return o.store.UpdateRunStatusFromExpected(
			masterCtx,
			freshRun.Id,
			envID,
			expectedNode,
			requireNodeMatch,
			expectedStatus,
			model.AgentRunStatusInterrupted,
			repairMarker,
			safeMsg,
			now,
		)
	}

	var (
		updated bool
		casErr  error
	)
	if o.gateway != nil && (fencedConnGen > 0 || strictExpectedStatus != model.AgentRunStatusProvisioningEnvironment) {
		// Hold the per-environment lifecycle mutex across BOTH disconnected and connected
		// non-provisioning checks all the way through UpdateRunStatusFromExpected so a concurrent
		// registerConn, runner.hello, or runner event cannot interleave before the SQL CAS commits.
		updated, casErr = o.gateway.WithEnvConnGen(thread.EnvironmentId, func(curGen uint64) (bool, error) {
			return runCAS(curGen, true)
		})
	} else {
		updated, casErr = runCAS(0, false)
	}
	if casErr != nil {
		// Never blindly discard pendingFinalTextByRun on an indeterminate commit error: Postgres may
		// have committed the terminal transition + repair marker before the connection dropped.
		// Retain the captured suffix unless master DB confirms no repair marker is pending (Major #7).
		if reloaded, gErr := o.store.GetRun(masterCtx, freshRun.Id); gErr == nil && reloaded != nil && !reloaded.PostRepairPending {
			o.clearPendingFinalText(freshRun.Id)
		}
		return casErr
	}
	if !updated {
		reloaded, gErr := o.store.GetRun(masterCtx, freshRun.Id)
		if gErr != nil {
			return gErr
		}
		if reloaded == nil || !reloaded.PostRepairPending {
			o.clearPendingFinalText(freshRun.Id)
		}
		if reloaded == nil || !reloaded.Status.IsActive() {
			o.projector.DropRunStream(freshRun.Id)
			o.untrackRun(thread.EnvironmentId, freshRun.Id, thread, reloaded)
			return nil
		}
		return ErrRunnerNotConnected
	}

	meta := o.projectionMetaForRun(thread, freshRun)

	// Step 2: Inspect authoritative response post and persist terminal metadata conditionally on
	// observed UpdateAt + nonterminal harness_status so local cancellation NEVER overwrites a
	// winning competing repair sweep (Major #1).
	var finalText string
	const maxConflictRetries = 4
	for attempt := range maxConflictRetries {
		postMissing := false
		alreadyFinalized := false
		var existingMsg string
		var expectedUpdateAt int64
		if freshRun.ResponsePostId != "" && o.host != nil {
			post, postErr := o.getPostMasterRaw(masterCtx, freshRun.ResponsePostId)
			if postErr != nil {
				if isStoreNotFound(postErr) {
					postMissing = true
				} else {
					o.projector.DropRunStream(freshRun.Id)
					o.untrackRun(thread.EnvironmentId, freshRun.Id, thread, freshRun)
					o.gateway.MarkRunTerminal(thread.EnvironmentId, freshRun.Id)
					o.scheduleOrphanPostFinalizeRetryWithReason(thread.EnvironmentId, thread, freshRun, meta, reason, safeMsg, localText, 25*time.Millisecond)
					return nil
				}
			} else if post == nil || post.DeleteAt != 0 {
				postMissing = true
			} else {
				existingMsg = post.Message
				expectedUpdateAt = post.UpdateAt
				if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
					alreadyFinalized = true
				}
			}
		}
		if alreadyFinalized {
			// Post is already persisted terminal by a winning sweep: adopt verbatim (Major #1).
			finalText = existingMsg
			o.projector.DropRunStream(freshRun.Id)
			break
		}
		bestText := existingMsg
		if captured := o.pendingFinalText(freshRun.Id); len(captured) > len(bestText) {
			bestText = captured
		}
		finalText = bestText
		if postMissing {
			o.projector.DropRunStream(freshRun.Id)
			break
		}
		var pErr error
		finalText, pErr = o.projector.FinalizeTerminalPostWithSnapshotIfUnmodified(masterCtx, meta, model.AgentRunStatusInterrupted, expectedUpdateAt, bestText, nil, safeMsg, reason)
		if pErr == nil || isStoreNotFound(pErr) {
			break
		}
		if errors.Is(pErr, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
			continue
		}
		o.untrackRun(thread.EnvironmentId, freshRun.Id, thread, freshRun)
		o.gateway.MarkRunTerminal(thread.EnvironmentId, freshRun.Id)
		o.scheduleOrphanPostFinalizeRetryWithReason(thread.EnvironmentId, thread, freshRun, meta, reason, safeMsg, bestText, 25*time.Millisecond)
		return nil
	}

	// Step 3: Clear the durable post-repair marker via CAS and publish WS cancel STRICTLY on the
	// winning marker-clear transition so overlapping sweep/retry repairs never duplicate events.
	marked, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, freshRun.Id, repairMarker, reason)
	if finErr != nil {
		o.host.Logger().Warn("Failed to clear durable post-repair marker after local cancel post persist",
			mlog.String("run_id", freshRun.Id),
			mlog.Err(finErr),
		)
	} else {
		o.clearPendingFinalText(freshRun.Id)
	}
	if finErr == nil && marked {
		o.projector.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, finalText)
	}
	o.untrackRun(thread.EnvironmentId, freshRun.Id, thread, freshRun)
	o.gateway.MarkRunTerminal(thread.EnvironmentId, freshRun.Id)
	return nil
}

func (o *Orchestrator) setPendingFinalText(runID, text string) {
	if runID == "" || text == "" {
		return
	}
	o.mu.Lock()
	if len(text) > len(o.pendingFinalTextByRun[runID]) {
		o.pendingFinalTextByRun[runID] = text
	}
	o.mu.Unlock()
}

func (o *Orchestrator) pendingFinalText(runID string) string {
	if runID == "" {
		return ""
	}
	o.mu.Lock()
	text := o.pendingFinalTextByRun[runID]
	o.mu.Unlock()
	return text
}

func (o *Orchestrator) clearPendingFinalText(runID string) {
	if runID == "" {
		return
	}
	o.mu.Lock()
	delete(o.pendingFinalTextByRun, runID)
	delete(o.pendingRepairSnapshots, runID)
	o.mu.Unlock()
}

func (o *Orchestrator) setPendingRepairSnapshot(runID string, snap *DetachedRunSnapshot) {
	if runID == "" || snap == nil {
		return
	}
	o.mu.Lock()
	o.pendingRepairSnapshots[runID] = snap
	o.mu.Unlock()
}

func (o *Orchestrator) pendingRepairSnapshot(runID string) *DetachedRunSnapshot {
	if runID == "" {
		return nil
	}
	o.mu.Lock()
	snap := o.pendingRepairSnapshots[runID]
	o.mu.Unlock()
	return snap
}

// cancelThreadRunsOwnerAware routes remote-owned active run cancellations for ArchiveThread and
// DeleteThread to the authoritative runner-owning peer BEFORE acquiring lockThread or mutating
// thread state. Returns the set of run IDs already accepted/canceled by the remote owner so
// cancelThreadRunsLocalLocked does not re-fail on runs awaiting asynchronous runner run.interrupted.
func (o *Orchestrator) cancelThreadRunsOwnerAware(masterCtx request.CTX, thread *model.AgentThread, reason string, _ int64) (map[string]struct{}, error) {
	if o.runnerRouter == nil || thread == nil {
		return nil, nil
	}
	runs, err := o.store.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		return nil, err
	}
	hasRemoteCandidate := false
	for _, r := range runs {
		if r != nil && r.Status.IsActive() && r.Status != model.AgentRunStatusProvisioningEnvironment {
			hasRemoteCandidate = true
			break
		}
	}
	if !hasRemoteCandidate {
		return nil, nil
	}
	env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
	if envErr != nil {
		return nil, envErr
	}
	remoteOwner := ""
	if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
		remoteOwner = strings.TrimSpace(env.ConnectedNodeId)
	}
	if remoteOwner == "" {
		return nil, nil
	}
	if !o.runnerRouter.IsPeerLive(remoteOwner) {
		if o.runnerRouter.IsPeerPresent(remoteOwner) {
			return nil, ErrPeerRoutingUnsupported
		}
		return nil, ErrPeerUnavailable
	}
	remotelyCanceled := make(map[string]struct{})
	for _, run := range runs {
		if run == nil || !run.Status.IsActive() || run.Status == model.AgentRunStatusProvisioningEnvironment {
			continue
		}
		cancelErr := o.runnerRouter.CancelRun(masterCtx.Context(), remoteOwner, thread.EnvironmentId, thread.Id, run.Id, reason, true)
		if cancelErr == nil || errors.Is(cancelErr, ErrNoActiveRun) {
			remotelyCanceled[run.Id] = struct{}{}
			continue
		}
		if errors.Is(cancelErr, ErrPeerUnavailable) {
			if freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId); gErr != nil ||
				(freshEnv != nil && strings.TrimSpace(freshEnv.ConnectedNodeId) != "" && strings.TrimSpace(freshEnv.ConnectedNodeId) != o.nodeID) {
				return nil, ErrPeerUnavailable
			}
			continue
		}
		if errors.Is(cancelErr, ErrRunnerNotConnected) {
			freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
			if gErr != nil {
				return nil, gErr
			}
			if freshEnv != nil {
				freshOwner := strings.TrimSpace(freshEnv.ConnectedNodeId)
				if freshOwner != "" && freshOwner != o.nodeID {
					if freshOwner == remoteOwner {
						return nil, ErrRunnerNotConnected
					}
					return nil, ErrPeerUnavailable
				}
			}
			continue
		}
		return nil, cancelErr
	}
	return remotelyCanceled, nil
}

// cancelThreadRunsLocalLocked cancels remaining active runs on thread under lockThread using the
// exact same owner-aware offline guards as InterruptThread / InterruptByResponsePost:
//   - Runs already accepted by a remote owner in remotelyCanceled are skipped.
//   - ProvisioningEnvironment runs always cancel locally offline (never dispatched to any runner).
//   - In clustered mode (runnerRouter != nil), queued/executing runs require positive local
//     ownership (ConnectedNodeId == o.nodeID) and a live socket; otherwise returns ErrPeerUnavailable
//     or ErrRunnerNotConnected WITHOUT expiring pending approvals or mutating thread state.
//   - Pending runtime requests are expired ONLY AFTER cancellation succeeds.
func (o *Orchestrator) cancelThreadRunsLocalLocked(masterCtx request.CTX, thread *model.AgentThread, reason string, now int64, remotelyCanceled map[string]struct{}) (map[string]struct{}, error) {
	runs, err := o.store.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		return nil, err
	}

	covered := make(map[string]struct{}, len(remotelyCanceled)+len(runs))
	for id := range remotelyCanceled {
		covered[id] = struct{}{}
	}

	// Pre-check ownership for any active non-provisioning runs BEFORE mutating any run on the
	// thread so a thread with an unowned/offline queued or executing run fails atomically without
	// half-cancelling sibling provisioning runs or expiring approvals.
	if o.runnerRouter != nil {
		hasLocalNonProvisioning := false
		for _, run := range runs {
			if run == nil || !run.Status.IsActive() || run.Status == model.AgentRunStatusProvisioningEnvironment {
				continue
			}
			if _, alreadyHandled := remotelyCanceled[run.Id]; alreadyHandled {
				continue
			}
			hasLocalNonProvisioning = true
			break
		}
		if hasLocalNonProvisioning {
			curEnv, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
			if envErr != nil {
				return nil, envErr
			}
			owner := ""
			if curEnv != nil {
				owner = strings.TrimSpace(curEnv.ConnectedNodeId)
			}
			if owner != o.nodeID {
				if owner != "" {
					return nil, ErrPeerUnavailable
				}
				return nil, ErrRunnerNotConnected
			}
		}
	}

	safeMsg := sanitizeRunErrorMessage(reason)
	for _, run := range runs {
		if run == nil || !run.Status.IsActive() {
			continue
		}
		if _, alreadyHandled := remotelyCanceled[run.Id]; alreadyHandled {
			continue
		}

		// ProvisioningEnvironment runs cannot have been dispatched to any runner yet.
		if run.Status == model.AgentRunStatusProvisioningEnvironment {
			if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusProvisioningEnvironment, 0, false); err != nil {
				return nil, err
			}
			covered[run.Id] = struct{}{}
			continue
		}

		requireLiveInterrupt := false
		var requiredLiveGen uint64
		if o.runnerRouter != nil {
			curEnv, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
			if envErr != nil {
				return nil, envErr
			}
			owner := ""
			if curEnv != nil {
				owner = strings.TrimSpace(curEnv.ConnectedNodeId)
			}
			if owner != o.nodeID {
				if owner != "" {
					return nil, ErrPeerUnavailable
				}
				return nil, ErrRunnerNotConnected
			}
			// Positive local owner with authoritative verified hello dispatch inventory: check
			// helloCompletedGen + !dispatched + ownership-fenced SQL CAS atomically under
			// WithCurrentConnGen with strict expectedStatus = queued (Major #3).
			if run.Status == model.AgentRunStatusQueued {
				connGen := uint64(0)
				if o.gateway != nil {
					connGen = o.gateway.CurrentConnGen(thread.EnvironmentId)
				}
				if connGen == 0 {
					return nil, ErrRunnerNotConnected
				}
				o.mu.Lock()
				helloReady := o.helloCompletedGen[thread.EnvironmentId] == connGen
				dispatched := o.dispatchedRuns[run.Id] >= connGen
				o.mu.Unlock()
				if !dispatched {
					if !helloReady {
						return nil, ErrRunnerNotConnected
					}
					if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, connGen, true); err != nil {
						return nil, err
					}
					covered[run.Id] = struct{}{}
					continue
				}
				requiredLiveGen = connGen
				requireLiveInterrupt = true
			} else {
				verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
				if verifiedGen == 0 {
					return nil, ErrRunnerNotConnected
				}
				requiredLiveGen = verifiedGen
				requireLiveInterrupt = true
			}
		} else if run.Status == model.AgentRunStatusQueued {
			fencedGen, canLocal, qErr := o.checkSingleNodeQueuedCancel(thread.EnvironmentId, run.Id)
			if qErr != nil {
				return nil, qErr
			}
			if canLocal {
				if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, fencedGen, false); err != nil {
					return nil, err
				}
				covered[run.Id] = struct{}{}
				continue
			}
			// Dispatched queued run: bind live interrupt strictly to the verified dispatch
			// generation so an unverified replacement socket cannot satisfy cancel (Major #3).
			requireLiveInterrupt = true
			requiredLiveGen = fencedGen
		} else if o.gateway != nil && o.gateway.CurrentConnGen(thread.EnvironmentId) > 0 {
			// Live socket exists for a running / waiting_approval / waiting_input run: bind live
			// interrupt strictly to a verified generation (dispatched, claimed in hello/heartbeat,
			// or observed via event on that exact connGen) so an unverified replacement socket
			// registering before hello NEVER receives interrupt_turn or covers the run (Major #3).
			verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
			if verifiedGen == 0 {
				return nil, ErrRunnerNotConnected
			}
			requireLiveInterrupt = true
			requiredLiveGen = verifiedGen
		}

		attemptedLiveGen, sendErr := o.sendInterruptTurnForCancelGen(masterCtx, thread.EnvironmentId, requiredLiveGen, ServerInterruptTurnPayload{
			RunID:    run.Id,
			ThreadID: thread.Id,
			Reason:   reason,
		})
		if sendErr != nil {
			// Even in single-node mode, NEVER fall back to unilateral local cancellation if a live
			// runner socket generation was selected (or a dispatched queued run required a live
			// interrupt) and synchronous delivery failed (Major #1 / #6).
			if o.runnerRouter != nil || attemptedLiveGen || requireLiveInterrupt || !errors.Is(sendErr, ErrRunnerNotConnected) {
				return nil, sendErr
			}
			if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, "", 0, false); err != nil {
				return nil, err
			}
		} else {
			if err := o.expirePendingRequestsForRun(masterCtx, run.Id, now); err != nil {
				return nil, err
			}
		}
		covered[run.Id] = struct{}{}
	}
	return covered, nil
}

func (o *Orchestrator) expirePendingRequestsForRun(rctx request.CTX, runID string, now int64) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	reqs, err := o.store.ListRequestsByRun(masterCtx, runID)
	if err != nil {
		return err
	}
	for _, req := range reqs {
		if req.Status != model.AgentRuntimeRequestStatusPending {
			continue
		}
		unlockReq := o.lockRequest(req.Id)
		freshReq, getErr := o.store.GetRuntimeRequest(masterCtx, req.Id)
		if getErr != nil {
			unlockReq()
			if _, ok := errors.AsType[*store.ErrNotFound](getErr); ok {
				continue
			}
			return getErr
		}
		if freshReq.Status != model.AgentRuntimeRequestStatusPending {
			unlockReq()
			continue
		}
		resolveErr := o.store.ResolveRuntimeRequest(masterCtx, req.Id, model.AgentRuntimeRequestStatusCancelled, json.RawMessage(`{}`), now)
		unlockReq()
		if resolveErr != nil {
			_, isConflict := errors.AsType[*store.ErrConflict](resolveErr)
			_, isNotFound := errors.AsType[*store.ErrNotFound](resolveErr)
			if !isConflict && !isNotFound {
				return resolveErr
			}
		}
	}
	return nil
}

// --- Turns, Runs, Hooks, Approvals ---

// HandleUserPost is invoked asynchronously from App.CreatePost to detect:
// 1. First root DM messages sent by a human user directly to the trusted system AI bot (Mobile UX),
// 2. Shared-channel (public, private, GM) @mention triggers when HarnessSettings.EnableChannelMentions is true, and
// 3. Follow-up replies inside an existing AgentThread owned by the posting user.
// checkUserAllowed distinguishes confirmed policy denial (false, nil) from transient
// storage/lookup errors (false, err) so queued runs are retried rather than permanently cancelled on DB hiccups.
func (o *Orchestrator) checkUserAllowed(rctx request.CTX, userID string) (bool, error) {
	if !o.isEnabled() || userID == "" {
		return false, nil
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	user, err := o.host.GetUser(masterCtx, userID)
	if err != nil {
		if isStoreNotFound(err) {
			return false, nil
		}
		var appErr *model.AppError
		if errors.As(err, &appErr) && appErr.StatusCode == 404 {
			return false, nil
		}
		return false, err
	}
	if user == nil {
		return false, nil
	}
	override := model.UserAgentHarnessAccessInherit
	if checker, ok := o.host.(UserHarnessAccessChecker); ok {
		val, ovErr := checker.GetUserAgentHarnessAccessOverride(masterCtx, userID)
		if ovErr != nil {
			return false, ovErr
		}
		override = val
	}
	return model.ResolveAgentHarnessAccess(o.host.Config(), user, override), nil
}

func (o *Orchestrator) isUserAllowed(rctx request.CTX, userID string) bool {
	allowed, err := o.checkUserAllowed(rctx, userID)
	return err == nil && allowed
}

func (o *Orchestrator) HandleUserPost(rctx request.CTX, post *model.Post) {
	if post == nil || !o.isEnabled() {
		return
	}
	if post.Type != "" || post.UserId == "" {
		return
	}
	if strings.TrimSpace(post.Message) == "" && len(post.FileIds) == 0 {
		return
	}
	if !o.isUserAllowed(rctx, post.UserId) {
		return
	}

	// Case 1: Root post (either a DM to the agent bot or a shared-channel @mention).
	if post.RootId == "" {
		ch, err := o.host.GetChannel(rctx, post.ChannelId)
		if err != nil || ch == nil || ch.DeleteAt != 0 {
			return
		}
		if ch.Type == model.ChannelTypeDirect {
			o.handleNewDMRootPost(rctx, post, ch)
			return
		}
		if isSharedChannelMentionType(ch.Type) && o.isChannelMentionsEnabled() {
			o.handleChannelMentionPost(rctx, post, ch, post.Id)
		}
		return
	}

	// Case 2: Reply in an existing AgentThread or mid-thread @mention in a shared channel.
	thread, err := o.store.GetThreadByRootPostID(rctx, post.RootId)
	if err != nil {
		var nf *store.ErrNotFound
		if !errors.As(err, &nf) || !o.isChannelMentionsEnabled() {
			return
		}
		ch, chErr := o.host.GetChannel(rctx, post.ChannelId)
		if chErr != nil || ch == nil || ch.DeleteAt != 0 || !isSharedChannelMentionType(ch.Type) {
			return
		}
		rootPost, rpErr := o.host.GetPost(rctx, post.RootId)
		if rpErr != nil || rootPost == nil || rootPost.ChannelId != ch.Id || rootPost.DeleteAt != 0 {
			return
		}
		o.handleChannelMentionPost(rctx, post, ch, post.RootId)
		return
	}

	// Strict ownership isolation: only the owning user may continue an existing AgentThread.
	if thread.OwnerUserId != post.UserId || thread.ChannelId != post.ChannelId || thread.ArchivedAt != 0 {
		return
	}

	// Fail-closed bot-loop and deactivated-user protection on thread replies as well.
	sender, uErr := o.host.GetUser(rctx, post.UserId)
	if uErr != nil || sender == nil || sender.IsBot || sender.DeleteAt != 0 {
		return
	}

	prompt := post.Message
	ch, chErr := o.host.GetChannel(rctx, post.ChannelId)
	if chErr != nil || ch == nil || ch.DeleteAt != 0 {
		return
	}
	if ch.Type != model.ChannelTypeDirect {
		if !o.isChannelMentionsEnabled() {
			return
		}
		allowed, permErr := o.host.CanUserInvokeChannelAgent(rctx, post.UserId, ch.Id)
		if permErr != nil || !allowed {
			return
		}
		if bot, botErr := o.EnsureSystemAgentBot(rctx); botErr == nil && bot != nil {
			if post.UserId == bot.UserId {
				return
			}
			if stripped, matched := extractBotMentionPrompt(post.Message, bot.Username); matched {
				prompt = stripped
			}
		}
		if strings.TrimSpace(prompt) == "" && len(post.FileIds) == 0 {
			return
		}
	}

	// Belt-and-suspenders dedup by TriggerPostId.
	runs, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err == nil {
		for _, r := range runs {
			if r.TriggerPostId == post.Id {
				return
			}
		}
	}

	if _, err := o.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt:        prompt,
		FileIDs:       post.FileIds,
		TriggerPostID: post.Id,
	}); err != nil {
		o.host.Logger().Warn("Failed to start agent turn from thread reply",
			mlog.String("thread_id", thread.Id),
			mlog.String("post_id", post.Id),
			mlog.Err(err),
		)
	}
}

func isSharedChannelMentionType(chType model.ChannelType) bool {
	switch chType {
	case model.ChannelTypeOpen, model.ChannelTypePrivate, model.ChannelTypeGroup:
		return true
	default:
		return false
	}
}

func (o *Orchestrator) handleNewDMRootPost(rctx request.CTX, post *model.Post, ch *model.Channel) {
	if ch == nil || ch.Type != model.ChannelTypeDirect {
		return
	}
	bot, err := o.EnsureSystemAgentBot(rctx)
	if err != nil || bot == nil || post.UserId == bot.UserId {
		return
	}
	// Verify this DM is strictly between post.UserId and the trusted system agent bot.
	expectedDMName := model.GetDMNameFromIds(post.UserId, bot.UserId)
	if ch.Name != expectedDMName {
		return
	}
	// Do not trigger turns from bots, deactivated users, or on sender lookup error (fail closed).
	sender, uErr := o.host.GetUser(rctx, post.UserId)
	if uErr != nil || sender == nil || sender.IsBot || sender.DeleteAt != 0 {
		return
	}

	env, err := o.GetUserEnvironment(rctx, post.UserId)
	if err != nil {
		o.host.Logger().Warn("Failed to ensure user environment on DM root post",
			mlog.String("user_id", post.UserId),
			mlog.Err(err),
		)
		return
	}

	thread, err := o.store.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:     post.UserId,
		EnvironmentId:   env.Id,
		ChannelId:       ch.Id,
		RootPostId:      post.Id,
		BotUserId:       bot.UserId,
		Title:           deriveFallbackTitle(post.Message),
		TitleSource:     model.AgentTitleSourceFallback,
		DriverKind:      o.defaultDriver(),
		RuntimeMode:     o.defaultRuntimeMode(),
		InteractionMode: model.AgentInteractionModeDefault,
		Cwd:             env.WorkspaceRoot,
	})
	if err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			// Recover cleanly if a previous attempt created the thread but failed before saving its first run.
			existingThread, getErr := o.store.GetThreadByRootPostID(rctx, post.Id)
			if getErr != nil || existingThread.OwnerUserId != post.UserId || existingThread.ArchivedAt != 0 {
				return
			}
			runs, listErr := o.store.ListRunsByThread(rctx, existingThread.Id, 0)
			if listErr != nil {
				return
			}
			for _, r := range runs {
				if r.TriggerPostId == post.Id {
					return // First run already exists.
				}
			}
			if len(runs) > 0 {
				return
			}
			thread = existingThread
		} else {
			o.host.Logger().Warn("Failed to save AgentThread for DM root post",
				mlog.String("post_id", post.Id),
				mlog.Err(err),
			)
			return
		}
	} else {
		o.projector.PublishThreadUpdated(post.UserId, thread, "created")
	}

	if _, err := o.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt:        post.Message,
		FileIDs:       post.FileIds,
		TriggerPostID: post.Id,
	}); err != nil {
		o.host.Logger().Warn("Failed to start first turn for DM root post",
			mlog.String("thread_id", thread.Id),
			mlog.String("post_id", post.Id),
			mlog.Err(err),
		)
	}
}

func (o *Orchestrator) handleChannelMentionPost(rctx request.CTX, post *model.Post, ch *model.Channel, rootPostID string) {
	if !o.isChannelMentionsEnabled() || ch == nil || ch.DeleteAt != 0 || !isSharedChannelMentionType(ch.Type) {
		return
	}
	bot, err := o.EnsureSystemAgentBot(rctx)
	if err != nil || bot == nil || post.UserId == bot.UserId {
		return
	}
	// Fail closed: reject bots, deactivated users, or lookup errors to prevent bot loops.
	sender, uErr := o.host.GetUser(rctx, post.UserId)
	if uErr != nil || sender == nil || sender.IsBot || sender.DeleteAt != 0 {
		return
	}

	prompt, matched := extractBotMentionPrompt(post.Message, bot.Username)
	if !matched {
		return
	}
	if strings.TrimSpace(prompt) == "" && len(post.FileIds) == 0 {
		return
	}

	// Verify the sender is an active channel member with permission to view and post in the channel.
	allowed, permErr := o.host.CanUserInvokeChannelAgent(rctx, post.UserId, ch.Id)
	if permErr != nil || !allowed {
		return
	}

	// Strict per-user tenant isolation: always run inside the triggering sender's own environment.
	env, err := o.GetUserEnvironment(rctx, post.UserId)
	if err != nil {
		o.host.Logger().Warn("Failed to ensure user environment on channel @mention post",
			mlog.String("user_id", post.UserId),
			mlog.String("channel_id", ch.Id),
			mlog.Err(err),
		)
		return
	}

	thread, err := o.store.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:     post.UserId,
		EnvironmentId:   env.Id,
		ChannelId:       ch.Id,
		RootPostId:      rootPostID,
		BotUserId:       bot.UserId,
		Title:           deriveFallbackTitle(prompt),
		TitleSource:     model.AgentTitleSourceFallback,
		DriverKind:      o.defaultDriver(),
		RuntimeMode:     o.defaultRuntimeMode(),
		InteractionMode: model.AgentInteractionModeDefault,
		Cwd:             env.WorkspaceRoot,
	})
	if err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			existingThread, getErr := o.store.GetThreadByRootPostID(rctx, rootPostID)
			if getErr != nil || existingThread.OwnerUserId != post.UserId || existingThread.ChannelId != ch.Id || existingThread.ArchivedAt != 0 {
				return
			}
			runs, listErr := o.store.ListRunsByThread(rctx, existingThread.Id, 0)
			if listErr != nil {
				return
			}
			for _, r := range runs {
				if r.TriggerPostId == post.Id {
					return
				}
			}
			thread = existingThread
		} else {
			o.host.Logger().Warn("Failed to save AgentThread for channel @mention post",
				mlog.String("post_id", post.Id),
				mlog.String("channel_id", ch.Id),
				mlog.Err(err),
			)
			return
		}
	} else {
		o.projector.PublishThreadUpdated(post.UserId, thread, "created")
	}

	if _, err := o.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt:        prompt,
		FileIDs:       post.FileIds,
		TriggerPostID: post.Id,
	}); err != nil {
		o.host.Logger().Warn("Failed to start turn for channel @mention post",
			mlog.String("thread_id", thread.Id),
			mlog.String("post_id", post.Id),
			mlog.Err(err),
		)
	}
}

// extractBotMentionPrompt checks whether message contains a standalone @<botUsername> mention
// outside inline/fenced code spans, and returns the cleaned prompt with mentions stripped.
func extractBotMentionPrompt(message, botUsername string) (string, bool) {
	botUsername = strings.TrimSpace(botUsername)
	if botUsername == "" || message == "" {
		return "", false
	}
	targetLower := strings.ToLower(botUsername)
	targetLen := len(targetLower)

	var out strings.Builder
	out.Grow(len(message))

	matched := false
	inFence := false
	inInlineCode := false
	inlineTicks := 0

	i := 0
	for i < len(message) {
		// Handle fenced code blocks (``` at start of line or anywhere).
		if !inInlineCode && strings.HasPrefix(message[i:], "```") {
			inFence = !inFence
			out.WriteString("```")
			i += 3
			continue
		}
		// Handle inline code spans (`...`).
		if !inFence && message[i] == '`' {
			ticks := 0
			for i+ticks < len(message) && message[i+ticks] == '`' {
				ticks++
			}
			if !inInlineCode {
				inInlineCode = true
				inlineTicks = ticks
			} else if ticks == inlineTicks {
				inInlineCode = false
				inlineTicks = 0
			}
			out.WriteString(message[i : i+ticks])
			i += ticks
			continue
		}

		if !inFence && !inInlineCode && message[i] == '@' && i+1+targetLen <= len(message) {
			prevOK := i == 0 || isMentionLeftBoundary(message[i-1])
			afterIdx := i + 1 + targetLen
			nextOK := afterIdx == len(message) || isMentionRightBoundary(message[afterIdx])
			if prevOK && nextOK && strings.EqualFold(message[i+1:afterIdx], targetLower) {
				matched = true
				next := afterIdx
				// When the mention starts a segment (or is at the beginning), strip a trailing ':' or ','.
				if strings.TrimSpace(out.String()) == "" && next < len(message) && (message[next] == ':' || message[next] == ',') {
					next++
				}
				// Collapse a single space adjacent to the stripped mention without eating newlines.
				if next < len(message) && (message[next] == ' ' || message[next] == '\t') {
					for next < len(message) && (message[next] == ' ' || message[next] == '\t') {
						next++
					}
					if out.Len() > 0 {
						last := out.String()[out.Len()-1]
						if last != ' ' && last != '\t' && last != '\n' && last != '\r' {
							out.WriteByte(' ')
						}
					}
				}
				i = next
				continue
			}
		}

		out.WriteByte(message[i])
		i++
	}

	if !matched {
		return "", false
	}

	// Clean up extra spaces per line while preserving multi-line structure.
	rawLines := strings.Split(out.String(), "\n")
	cleanedLines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		trimmedLine := strings.TrimSpace(line)
		if trimmedLine == "" && len(cleanedLines) == 0 {
			continue
		}
		cleanedLines = append(cleanedLines, trimmedLine)
	}
	for len(cleanedLines) > 0 && cleanedLines[len(cleanedLines)-1] == "" {
		cleanedLines = cleanedLines[:len(cleanedLines)-1]
	}
	return strings.TrimSpace(strings.Join(cleanedLines, "\n")), true
}

func isMentionLeftBoundary(b byte) bool {
	if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') {
		return false
	}
	switch b {
	case '_', '-', '.', '@':
		return false
	default:
		return true
	}
}

func isMentionRightBoundary(b byte) bool {
	if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') {
		return false
	}
	switch b {
	case '_', '-':
		return false
	default:
		return true
	}
}

func (o *Orchestrator) StartTurn(rctx request.CTX, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
	unlockThread := o.lockThread(threadID)
	defer unlockThread()

	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return nil, err
	}
	if thread.ArchivedAt != 0 {
		return nil, ErrThreadArchived
	}

	existingRuns, err := o.store.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		return nil, err
	}

	// Idempotent deduplication by TriggerPostID strictly under thread lock so concurrent
	// DM root/reply retries can never create duplicate response posts or runs.
	if req.TriggerPostID != "" && !req.AllowDuplicateTrigger {
		for _, r := range existingRuns {
			if r.TriggerPostId == req.TriggerPostID {
				return r, nil
			}
		}
	}

	// Validate reasoning effort input early.
	trimmedEffort := strings.TrimSpace(req.ReasoningEffort)
	if trimmedEffort != "" && !model.IsValidAgentReasoningEffort(trimmedEffort) {
		return nil, store.NewErrInvalidInput("AgentThread", "reasoning_effort", trimmedEffort)
	}

	var anyActiveRun *model.AgentRun
	var executingRun *model.AgentRun
	for _, r := range existingRuns {
		if r.Status.IsActive() {
			if anyActiveRun == nil {
				anyActiveRun = r
			}
			// Only an actually executing, runner-dispatched run can be steered (never a queued run).
			if o.isRunExecutingOnConnectedRunner(masterCtx, thread.EnvironmentId, r, true) {
				executingRun = r
				break
			}
		}
	}

	// Auto-steer ONLY when a run is actively executing on the runner, the provider supports steering,
	// and the request carries a text prompt with no file attachments (file-bearing requests must queue a turn).
	if executingRun != nil && len(req.FileIDs) == 0 && strings.TrimSpace(req.Prompt) != "" && o.providerSupportsSteer(masterCtx, thread) {
		steerErr := o.sendSteerTurnToRunner(rctx.Context(), masterCtx, thread.EnvironmentId, ServerSteerTurnPayload{
			RunID:    executingRun.Id,
			ThreadID: thread.Id,
			Message:  req.Prompt,
		})
		if steerErr == nil {
			_ = o.store.TouchEnvironmentActivity(masterCtx, thread.EnvironmentId, model.GetMillis())
			return executingRun, nil
		}
		// Fall through to save a queued turn only on definite gateway rejection; surface
		// unknown transport outcomes (e.g. timeout/cancellation) so prompts are neither lost nor duplicated.
		if !errors.Is(steerErr, ErrRunnerNotConnected) && !errors.Is(steerErr, ErrRunnerConnChanged) && !errors.Is(steerErr, ErrRunnerQueueFull) {
			return nil, steerErr
		}
	}

	// Compute candidate per-turn overrides in memory and validate provider eligibility BEFORE persisting.
	candidate := thread.Clone()
	var turnPatch model.AgentThreadPatch
	driverSwitched := false
	modelChanged := false
	if req.DriverKind != "" && req.DriverKind != candidate.DriverKind {
		resolvedProv, provErr := o.validateProviderForSelection(masterCtx, candidate.EnvironmentId, "", req.DriverKind, false)
		if provErr != nil {
			return nil, provErr
		}
		candidate.DriverKind = req.DriverKind
		candidate.NativeThreadId = ""
		if resolvedProv != nil {
			candidate.ProviderInstanceId = resolvedProv.Id
		} else {
			candidate.ProviderInstanceId = ""
		}
		dk := candidate.DriverKind
		emptyNative := ""
		provID := candidate.ProviderInstanceId
		turnPatch.DriverKind = &dk
		turnPatch.NativeThreadId = &emptyNative
		turnPatch.ProviderInstanceId = &provID
		driverSwitched = true
		if trimmedEffort == "" && candidate.ReasoningEffort != "" {
			candidate.ReasoningEffort = ""
			emptyEffort := ""
			turnPatch.ReasoningEffort = &emptyEffort
		}
	} else {
		if _, provErr := o.validateProviderForSelection(masterCtx, candidate.EnvironmentId, candidate.ProviderInstanceId, candidate.DriverKind, true); provErr != nil {
			return nil, provErr
		}
	}
	if req.Model != "" && req.Model != candidate.Model {
		candidate.Model = req.Model
		m := candidate.Model
		turnPatch.Model = &m
		modelChanged = true
	}
	if trimmedEffort != "" && trimmedEffort != candidate.ReasoningEffort {
		candidate.ReasoningEffort = trimmedEffort
		eff := candidate.ReasoningEffort
		turnPatch.ReasoningEffort = &eff
	}
	if driverSwitched || modelChanged || trimmedEffort != "" {
		prevEffort := candidate.ReasoningEffort
		o.reconcileThreadReasoningEffort(masterCtx, candidate)
		if candidate.ReasoningEffort != prevEffort {
			eff := candidate.ReasoningEffort
			turnPatch.ReasoningEffort = &eff
		}
	}
	if req.RuntimeMode != "" && req.RuntimeMode != candidate.RuntimeMode {
		candidate.RuntimeMode = req.RuntimeMode
		rm := candidate.RuntimeMode
		turnPatch.RuntimeMode = &rm
	}
	if req.InteractionMode != "" && req.InteractionMode != candidate.InteractionMode {
		candidate.InteractionMode = req.InteractionMode
		im := candidate.InteractionMode
		turnPatch.InteractionMode = &im
	}
	if turnPatch.HasChanges() {
		updated, updErr := o.store.PatchThread(masterCtx, thread.Id, &turnPatch)
		if updErr != nil {
			return nil, updErr
		}
		thread = updated
		if driverSwitched {
			o.setThreadHandoff(thread.Id, thread.EnvironmentId, HandoffTriggerDriverSwitch, thread.DriverKind)
		}
	}

	// Create or load the authorized triggerPost; attachment metadata is ALWAYS sourced from the saved post.
	var triggerPost *model.Post
	if req.TriggerPostID == "" {
		userPost, postErr := o.host.CreatePost(masterCtx, &model.Post{
			UserId:    thread.OwnerUserId,
			ChannelId: thread.ChannelId,
			RootId:    thread.RootPostId,
			Message:   req.Prompt,
			FileIds:   req.FileIDs,
		})
		if postErr != nil {
			return nil, postErr
		}
		triggerPost = userPost
	} else {
		p, pErr := o.host.GetPost(masterCtx, req.TriggerPostID)
		if pErr == nil && p != nil {
			triggerPost = p
		}
	}

	triggerPostID := req.TriggerPostID
	if triggerPost != nil {
		triggerPostID = triggerPost.Id
	}

	runID := req.PreallocatedRunID
	if !model.IsValidId(runID) {
		runID = model.NewId()
	}
	respPost, err := o.host.CreatePost(masterCtx, &model.Post{
		Type:      model.PostTypeLLMBot,
		UserId:    thread.BotUserId,
		ChannelId: thread.ChannelId,
		RootId:    thread.RootPostId,
		Message:   "",
		Props: model.StringInterface{
			"llm_requester_user_id":           thread.OwnerUserId,
			"conversation_id":                 thread.Id,
			"harness_thread_id":               thread.Id,
			"harness_run_id":                  runID,
			"harness_driver":                  string(thread.DriverKind),
			"harness_model":                   thread.Model,
			"harness_reasoning_effort":        thread.ReasoningEffort,
			"harness_status":                  string(model.AgentRunStatusQueued),
			model.PostPropsSilentNotification: true,
		},
	})
	if err != nil {
		return nil, err
	}

	// Coordinate run admission + activity timestamp under lockEnv (strict lockThread -> lockEnv order)
	// so SuspendEnvironmentByID cannot race with a newly admitted turn.
	unlockEnv := o.lockEnv(thread.EnvironmentId)
	runToSave := &model.AgentRun{
		Id:             runID,
		AgentThreadId:  thread.Id,
		TriggerPostId:  triggerPostID,
		ResponsePostId: respPost.Id,
		DriverKind:     thread.DriverKind,
		Model:          thread.Model,
		Status:         model.AgentRunStatusQueued,
	}
	var run *model.AgentRun
	if req.ScheduleID != "" && req.ScheduleClaimToken != "" {
		run, err = o.store.SaveRunIfScheduleClaimHeld(masterCtx, runToSave, req.ScheduleID, req.ScheduleClaimToken)
	} else {
		run, err = o.store.SaveRun(masterCtx, runToSave)
	}
	if err != nil {
		unlockEnv()
		// Clean up the newly created placeholder response post on definitive admission rejection
		// (thread archived or deleted concurrently) so no orphaned queued post remains (Minor #8).
		if respPost != nil && respPost.Id != "" && (errors.Is(err, store.ErrAgentThreadArchived) || isStoreNotFound(err)) {
			if deleter, ok := o.host.(PostDeleter); ok {
				if delErr := deleter.DeletePost(masterCtx, respPost.Id, thread.BotUserId); delErr != nil {
					_, _ = o.projector.FinalizeTerminalPostWithoutLiveStream(masterCtx, RunProjectionMeta{
						RunID:          runID,
						ThreadID:       thread.Id,
						OwnerUserID:    thread.OwnerUserId,
						ResponsePostID: respPost.Id,
					}, model.AgentRunStatusInterrupted, "", sanitizeRunErrorMessage("thread_archived"), "thread_archived")
				}
			} else {
				_, _ = o.projector.FinalizeTerminalPostWithoutLiveStream(masterCtx, RunProjectionMeta{
					RunID:          runID,
					ThreadID:       thread.Id,
					OwnerUserID:    thread.OwnerUserId,
					ResponsePostID: respPost.Id,
				}, model.AgentRunStatusInterrupted, "", sanitizeRunErrorMessage("thread_archived"), "thread_archived")
			}
		}
		if errors.Is(err, store.ErrAgentThreadArchived) {
			return nil, ErrThreadArchived
		}
		return nil, err
	}

	o.trackRun(thread.EnvironmentId, RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: respPost.Id,
	})
	// Use the parent environment owner & revision captured atomically inside SaveRun /
	// SaveRunIfScheduleClaimHeld (NEVER a separate post-save GetEnvironment read, Major #3).
	observedEnvRev := run.AdmittedEnvRevision
	admittedOwner := strings.TrimSpace(run.AdmittedEnvNodeID)

	if o.gateway != nil {
		// Fence local admission stamp strictly under WithEnvConnGenAndRev against the captured
		// owner and positive environment revision so a reconnect to an incomplete hello (gen 2)
		// occurring between SaveRun commit and tracking can NEVER stamp gen 1's run onto gen 2 (Major #4).
		_, _ = o.gateway.WithEnvConnGenAndRev(thread.EnvironmentId, func(curGen uint64, helloRev int64) (bool, error) {
			if curGen == 0 {
				return false, nil
			}
			o.mu.Lock()
			defer o.mu.Unlock()
			helloAccepted := o.helloAcceptedGen[thread.EnvironmentId] == curGen ||
				o.helloCompletedGen[thread.EnvironmentId] == curGen ||
				o.incompleteHelloGen[thread.EnvironmentId] == curGen
			if !helloAccepted {
				return false, nil
			}
			if admittedOwner == o.nodeID && observedEnvRev > 0 && helloRev > 0 && observedEnvRev >= helloRev {
				o.admittedOnGen[run.Id] = curGen
				return true, nil
			}
			return false, nil
		})
	}

	_ = o.store.TouchEnvironmentActivity(masterCtx, thread.EnvironmentId, model.GetMillis())
	unlockEnv()

	// Retain prompt, effort, and original admitted environment owner & revision until EventRunStarted or untrackRun.
	o.mu.Lock()
	o.queuedRunPrompt[run.Id] = StartTurnRequest{
		Prompt:          req.Prompt,
		TriggerPostID:   triggerPostID,
		ReasoningEffort: thread.ReasoningEffort,
	}
	if observedEnvRev > 0 {
		o.admittedEnvRevByRun[run.Id] = observedEnvRev
	}
	if admittedOwner != "" {
		o.admittedOwnerByRun[run.Id] = admittedOwner
	}
	o.mu.Unlock()

	capturedRemoteOwner := admittedOwner != "" && admittedOwner != o.nodeID

	// If another run is already active (executing OR already dispatched/queued), keep this run queued.
	// Cross-pod note: because lockThread is node-local, the previously active run on a remote peer may
	// have finished and run tryDispatchNextQueued before our SaveRun committed; re-check Postgres once
	// when targeting a remote owner or not locally connected so this run is never stranded in status=queued.
	recheckFailed := false
	if anyActiveRun != nil && o.runnerRouter != nil && (capturedRemoteOwner || !o.gateway.IsConnected(thread.EnvironmentId)) {
		latestRuns, listErr := o.store.ListRunsByThread(masterCtx, thread.Id, 0)
		if listErr != nil {
			recheckFailed = true
		} else {
			var stillActive *model.AgentRun
			for _, r := range latestRuns {
				if r != nil && r.Id != run.Id && r.Status.IsActive() {
					stillActive = r
					break
				}
			}
			anyActiveRun = stillActive
			existingRuns = latestRuns
		}
	}
	if anyActiveRun != nil {
		if recheckFailed {
			// Recheck failed transiently: if SaveRun captured a remote owner + positive revision,
			// register the owner-pinned admission retry so the turn cannot strand if R1 stays active
			// on an incomplete socket when a generic drain fires (Major #3).
			if o.runnerRouter != nil && capturedRemoteOwner && observedEnvRev > 0 {
				o.mu.Lock()
				o.pendingRemoteAdmission[run.Id] = pendingRemoteAdmissionEntry{
					threadID:       thread.Id,
					envID:          thread.EnvironmentId,
					ownerNodeID:    admittedOwner,
					observedEnvRev: observedEnvRev,
				}
				o.mu.Unlock()
				o.scheduleRemoteAdmissionRetry(thread.Id, run.Id, 25*time.Millisecond)
			}
			o.scheduleQueuedDrain(thread.Id, 50*time.Millisecond)
		} else {
			// Drive remote admission retry registration strictly from capturedRemoteOwner (NEVER
			// suppressed by a surviving stale local socket!) BEFORE the managed-environment wake
			// branch and keep it active across wake so a transiently unreachable remote pod running
			// R1 on an incomplete socket never strands R2 (Majors #3 & #4).
			remoteAdmitted := false
			if o.runnerRouter != nil && ((capturedRemoteOwner && observedEnvRev > 0) || (!o.gateway.IsConnected(thread.EnvironmentId) && o.resolveLivePeerForEnv(masterCtx, thread.EnvironmentId) != "")) {
				if gen, remote, dErr := o.dispatchRunToRunnerWithAdmission(masterCtx, thread, run, req.Prompt, triggerPost, existingRuns, true, admittedOwner, observedEnvRev); dErr == nil && remote {
					if gen > 0 {
						o.deferRemoteDispatchedHandoff(thread.Id, thread.EnvironmentId, run.Id, run.DriverKind)
					}
					o.releaseRemoteRunTracking(thread.EnvironmentId, run.Id)
					remoteAdmitted = true
				} else if dErr != nil && !errors.Is(dErr, ErrRunnerConnChanged) && observedEnvRev > 0 {
					o.mu.Lock()
					o.pendingRemoteAdmission[run.Id] = pendingRemoteAdmissionEntry{
						threadID:       thread.Id,
						envID:          thread.EnvironmentId,
						ownerNodeID:    admittedOwner,
						observedEnvRev: observedEnvRev,
					}
					o.mu.Unlock()
					o.scheduleRemoteAdmissionRetry(thread.Id, run.Id, 25*time.Millisecond)
				} else {
					o.releaseRemoteRunTracking(thread.EnvironmentId, run.Id)
				}
			}
			if !remoteAdmitted && o.provisioner.Kind() != model.AgentProvisionerExternal && !o.isEnvConnectedByID(masterCtx, thread.EnvironmentId) {
				if !o.autoWakeManagedEnv(masterCtx, thread.EnvironmentId) {
					o.scheduleQueuedDrain(thread.Id, 50*time.Millisecond)
				}
			}
		}
		return run, nil
	}

	// Dispatch synchronously under thread lock so concurrent runner.hello / StartTurn cannot double-dispatch.
	// Carry admittedOwner so a stale local incomplete-hello socket is NEVER chosen when SaveRun captured
	// ownership on a remote pod (Major #3).
	gen, remote, err := o.dispatchRunToRunnerWithAdmission(masterCtx, thread, run, req.Prompt, triggerPost, existingRuns, true, admittedOwner, observedEnvRev)
	if err != nil {
		if o.runnerRouter != nil && capturedRemoteOwner && observedEnvRev > 0 && !errors.Is(err, ErrRunnerConnChanged) {
			// On an idle thread targeting a captured remote owner, ANY transient dispatch error
			// (including ErrPeerUnavailable, ErrPeerRoutingUnsupported, ErrRunnerQueueFull,
			// ErrRunnerNotConnected) MUST register pendingRemoteAdmission so the turn retries
			// strictly against admittedOwner until acknowledged, fenced out, or no longer queued (Majors #2 & #3).
			o.mu.Lock()
			o.pendingRemoteAdmission[run.Id] = pendingRemoteAdmissionEntry{
				threadID:       thread.Id,
				envID:          thread.EnvironmentId,
				ownerNodeID:    admittedOwner,
				observedEnvRev: observedEnvRev,
			}
			o.mu.Unlock()
			o.scheduleRemoteAdmissionRetry(thread.Id, run.Id, 25*time.Millisecond)
			if errors.Is(err, ErrRunnerNotConnected) {
				o.autoWakeManagedEnv(masterCtx, thread.EnvironmentId)
			}
			return run, nil
		}
		if errors.Is(err, ErrRunnerNotConnected) {
			if !o.autoWakeManagedEnv(masterCtx, thread.EnvironmentId) {
				o.scheduleQueuedDrain(thread.Id, 50*time.Millisecond)
			}
		} else if errors.Is(err, ErrRunnerQueueFull) || o.isEnvConnectedByID(masterCtx, thread.EnvironmentId) {
			o.scheduleQueuedDrain(thread.Id, 50*time.Millisecond)
		}
		return run, nil
	}
	if remote {
		// Remote peer accepted the turn (gen > 0) or deferred it behind an active run (gen == 0).
		// Keep any local handoff pending until Postgres confirms this run actually started/completed,
		// while releasing transient local run tracking on this non-owning pod.
		if gen > 0 {
			o.deferRemoteDispatchedHandoff(thread.Id, thread.EnvironmentId, run.Id, run.DriverKind)
		}
		o.releaseRemoteRunTracking(thread.EnvironmentId, run.Id)
	} else {
		o.markRunDispatchedForEnv(thread.EnvironmentId, run.Id, gen)
	}

	return run, nil
}

func (o *Orchestrator) dispatchRunToRunner(rctx request.CTX, thread *model.AgentThread, run *model.AgentRun, prompt string, triggerPost *model.Post, threadRuns []*model.AgentRun) (uint64, bool, error) {
	return o.dispatchRunToRunnerWithAdmission(rctx, thread, run, prompt, triggerPost, threadRuns, false, "", 0)
}

func (o *Orchestrator) dispatchRunToRunnerWithAdmission(rctx request.CTX, thread *model.AgentThread, run *model.AgentRun, prompt string, triggerPost *model.Post, threadRuns []*model.AgentRun, freshlyAdmitted bool, capturedOwnerNodeID string, observedEnvRev int64) (uint64, bool, error) {
	if triggerPost == nil && run.TriggerPostId != "" {
		if p, err := o.host.GetPost(rctx, run.TriggerPostId); err == nil {
			triggerPost = p
		}
	}
	if prompt == "" && triggerPost != nil && triggerPost.Message != "" {
		prompt = triggerPost.Message
	}

	// Build attachments strictly from the saved, authorized triggerPost.FileIds and verify channel/post ownership.
	attachments := make([]TurnAttachment, 0)
	if triggerPost != nil && len(triggerPost.FileIds) > 0 {
		for _, fid := range triggerPost.FileIds {
			fi, err := o.host.GetFileInfo(rctx, fid)
			if err != nil || fi == nil {
				continue
			}
			if !isFileAuthorizedForPost(fi, triggerPost, thread.ChannelId) {
				o.host.Logger().Warn("Skipped unauthorized file attachment on agent turn",
					mlog.String("file_id", fid),
					mlog.String("post_id", triggerPost.Id),
					mlog.String("channel_id", thread.ChannelId),
				)
				continue
			}
			attachments = append(attachments, TurnAttachment{
				ID:       fi.Id,
				Name:     fi.Name,
				MimeType: fi.MimeType,
				Size:     fi.Size,
			})
		}
	}

	sameDriver := run.DriverKind == thread.DriverKind
	nativeThreadID := ""
	if sameDriver {
		nativeThreadID = thread.NativeThreadId
	}

	plan := o.resolveHandoffForDispatch(thread, run, threadRuns)

	var handoff *ContextHandoff
	if plan.triggerReason != "" {
		opts := DefaultHandoffOptions()
		if plan.compact {
			opts = CompactFallbackHandoffOptions()
		}
		opts.ExcludeRunID = run.Id

		var err error
		handoff, err = BuildContextHandoffWithRuns(rctx, o.store, o.host, thread, threadRuns, plan.triggerReason, opts)
		if err != nil {
			o.host.Logger().Warn("Failed to build portable context handoff; deferring turn dispatch",
				mlog.String("thread_id", thread.Id),
				mlog.String("run_id", run.Id),
				mlog.String("reason", plan.triggerReason),
				mlog.Err(err),
			)
			return 0, false, err
		}
	}

	allowedFileIDs := make([]string, 0, len(attachments))
	for _, att := range attachments {
		if att.ID != "" {
			allowedFileIDs = append(allowedFileIDs, att.ID)
		}
	}

	scopedToken, tokErr := o.IssueScopedRunToken(thread, run, allowedFileIDs, DefaultScopedRunTokenScopes)
	if tokErr != nil {
		if len(attachments) > 0 {
			o.host.Logger().Warn("Failed to mint scoped run token for turn with attachments; deferring turn dispatch",
				mlog.String("thread_id", thread.Id),
				mlog.String("run_id", run.Id),
				mlog.Err(tokErr),
			)
			return 0, false, fmt.Errorf("mint scoped run token for turn with attachments: %w", tokErr)
		}
		o.host.Logger().Warn("Failed to mint scoped run token; proceeding without scoped token",
			mlog.String("thread_id", thread.Id),
			mlog.String("run_id", run.Id),
			mlog.Err(tokErr),
		)
	}

	apiBaseURL := deriveHarnessAPIBaseURL(o.host.Config())
	mcpURL := ""
	if apiBaseURL != "" {
		mcpURL = apiBaseURL + "/harness/mcp"
	}

	// Repair external threads that were created with the obsolete default "/workspace"
	// before the external runner's first runner.hello reported its true workspace_root.
	effectiveCwd := thread.Cwd
	if strings.TrimSpace(effectiveCwd) == "/workspace" && thread.NativeThreadId == "" {
		if env, envErr := o.store.GetEnvironment(store.RequestContextWithMaster(rctx), thread.EnvironmentId); envErr == nil && env != nil {
			envRoot := strings.TrimSpace(env.WorkspaceRoot)
			if !isManagedProvisionerKind(env.ProvisionerKind) && envRoot != "" && envRoot != "/workspace" {
				effectiveCwd = envRoot
				if updatedThread, updErr := o.store.PatchThread(store.RequestContextWithMaster(rctx), thread.Id, &model.AgentThreadPatch{Cwd: &envRoot}); updErr == nil && updatedThread != nil {
					thread = updatedThread
					o.projector.PublishThreadUpdated(updatedThread.OwnerUserId, updatedThread, "updated")
				}
			}
		}
	}

	effectiveEffort := thread.ReasoningEffort
	o.mu.Lock()
	queuedReq, hasQueued := o.queuedRunPrompt[run.Id]
	o.mu.Unlock()
	if hasQueued {
		effectiveEffort = queuedReq.ReasoningEffort
	} else if run.ResponsePostId != "" && o.host != nil {
		respPost, postErr := o.getPostMasterRaw(rctx, run.ResponsePostId)
		if postErr != nil {
			var notFound *store.ErrNotFound
			if !errors.As(postErr, &notFound) {
				// Transient lookup failure during restart recovery: fail dispatch so drainQueuedRuns
				// retries instead of falling back to the thread's newer reasoning_effort.
				return 0, false, postErr
			}
		} else if respPost != nil {
			if rawEffort, ok := respPost.Props["harness_reasoning_effort"].(string); ok {
				effectiveEffort = rawEffort
			}
		}
	}

	payload := ServerStartTurnPayload{
		RunID:              run.Id,
		ThreadID:           thread.Id,
		DriverKind:         run.DriverKind,
		ProviderInstanceID: thread.ProviderInstanceId,
		NativeThreadID:     nativeThreadID,
		Model:              run.Model,
		ReasoningEffort:    effectiveEffort,
		RuntimeMode:        thread.RuntimeMode,
		InteractionMode:    thread.InteractionMode,
		Cwd:                effectiveCwd,
		Prompt:             prompt,
		Attachments:        attachments,
		Handoff:            handoff,
		ScopedRunToken:     scopedToken,
		APIBaseURL:         apiBaseURL,
		MCPURL:             mcpURL,
	}

	gen, remote, err := o.sendStartTurnToRunner(rctx.Context(), store.RequestContextWithMaster(rctx), thread.EnvironmentId, payload, freshlyAdmitted, capturedOwnerNodeID, observedEnvRev)
	if err != nil {
		return 0, remote, err
	}
	// Only record handoff dispatch AFTER StartTurn succeeds so offline/queue-full
	// retries never lose pending handoffReason or environment reset state.
	if plan.dispatchInfo.threadSeq > 0 || plan.dispatchInfo.envResetGen > 0 {
		o.markHandoffDispatched(run.Id, plan.dispatchInfo)
	}
	return gen, remote, nil
}

func isFileAuthorizedForPost(fi *model.FileInfo, post *model.Post, channelID string) bool {
	if fi == nil || post == nil {
		return false
	}
	if fi.PostId != "" {
		return fi.PostId == post.Id
	}
	if fi.ChannelId != "" {
		return fi.ChannelId == channelID
	}
	return fi.CreatorId == post.UserId
}

func (o *Orchestrator) InterruptThread(rctx request.CTX, threadID string, reason string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return err
	}

	// Always consult authoritative master DB ownership first when cluster routing is active
	// (even if a stale local socket exists) so cancellation never targets a superseded socket
	// or cancels a live remote run only in Postgres.
	if o.runnerRouter != nil {
		env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
		if envErr != nil {
			return envErr
		}
		remoteOwner := ""
		if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
			remoteOwner = strings.TrimSpace(env.ConnectedNodeId)
		}
		if remoteOwner != "" {
			if !o.runnerRouter.IsPeerLive(remoteOwner) {
				if o.runnerRouter.IsPeerPresent(remoteOwner) {
					return ErrPeerRoutingUnsupported
				}
				return ErrPeerUnavailable
			}
			runs, listErr := o.store.ListRunsByThread(masterCtx, threadID, 0)
			if listErr != nil {
				return listErr
			}
			found := false
			// Cancel newest queued runs first so cancelling an earlier run never drains a tail
			// run that InterruptThread is about to cancel.
			for _, run := range slices.Backward(runs) {
				if run == nil || !run.Status.IsActive() {
					continue
				}
				found = true
				cancelErr := o.runnerRouter.CancelRun(rctx.Context(), remoteOwner, thread.EnvironmentId, threadID, run.Id, reason, true)
				if cancelErr != nil {
					if errors.Is(cancelErr, ErrNoActiveRun) {
						continue
					}
					if errors.Is(cancelErr, ErrPeerUnavailable) {
						if freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId); gErr != nil ||
							(freshEnv != nil && strings.TrimSpace(freshEnv.ConnectedNodeId) != "" && strings.TrimSpace(freshEnv.ConnectedNodeId) != o.nodeID) {
							return ErrPeerUnavailable
						}
						if localErr := o.cancelSingleRunLocal(masterCtx, threadID, run.Id, reason, true); localErr != nil && !errors.Is(localErr, ErrNoActiveRun) {
							return localErr
						}
						continue
					}
					if errors.Is(cancelErr, ErrRunnerNotConnected) {
						// Require positive local ownership (empty or self) before any local fallback:
						// if master DB still names a remote owner (including during that peer's grace
						// window), return a retryable error instead of touching a stale local socket.
						freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
						if gErr != nil {
							return gErr
						}
						if freshEnv != nil {
							freshOwner := strings.TrimSpace(freshEnv.ConnectedNodeId)
							if freshOwner != "" && freshOwner != o.nodeID {
								if freshOwner == remoteOwner {
									return ErrRunnerNotConnected
								}
								return ErrPeerUnavailable
							}
						}
						if localErr := o.cancelSingleRunLocal(masterCtx, threadID, run.Id, reason, true); localErr != nil && !errors.Is(localErr, ErrNoActiveRun) {
							return localErr
						}
						continue
					}
					return cancelErr
				}
			}
			if !found {
				return ErrNoActiveRun
			}
			return nil
		}
	}

	unlockThread := o.lockThread(threadID)
	defer unlockThread()

	thread, err = o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return err
	}
	runs, err := o.store.ListRunsByThread(masterCtx, threadID, 0)
	if err != nil {
		return err
	}

	now := model.GetMillis()
	safeMsg := sanitizeRunErrorMessage(reason)
	found := false
	for _, run := range runs {
		if !run.Status.IsActive() {
			continue
		}
		found = true

		// ProvisioningEnvironment runs cannot have been dispatched to any runner yet -> safe to
		// cancel locally even when offline in clustered mode.
		if run.Status == model.AgentRunStatusProvisioningEnvironment {
			if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusProvisioningEnvironment, 0, false); err != nil {
				return err
			}
			continue
		}

		requireLiveInterrupt := false
		var requiredLiveGen uint64
		if o.runnerRouter != nil {
			curEnv, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
			if envErr != nil {
				return envErr
			}
			owner := ""
			if curEnv != nil {
				owner = strings.TrimSpace(curEnv.ConnectedNodeId)
			}
			if owner != o.nodeID {
				if owner != "" {
					return ErrPeerUnavailable
				}
				// In clustered mode, empty DB ownership on any queued/executing run means a runner
				// may still be executing or mid-handoff; never unilaterally cancel locally or
				// expire pending approvals without positive local ownership.
				return ErrRunnerNotConnected
			}
			if run.Status == model.AgentRunStatusQueued {
				connGen := uint64(0)
				if o.gateway != nil {
					connGen = o.gateway.CurrentConnGen(thread.EnvironmentId)
				}
				if connGen == 0 {
					return ErrRunnerNotConnected
				}
				o.mu.Lock()
				helloReady := o.helloCompletedGen[thread.EnvironmentId] == connGen
				dispatched := o.dispatchedRuns[run.Id] >= connGen
				o.mu.Unlock()
				if !dispatched {
					if !helloReady {
						return ErrRunnerNotConnected
					}
					if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, connGen, true); err != nil {
						return err
					}
					continue
				}
				requiredLiveGen = connGen
				requireLiveInterrupt = true
			} else {
				verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
				if verifiedGen == 0 {
					return ErrRunnerNotConnected
				}
				requiredLiveGen = verifiedGen
				requireLiveInterrupt = true
			}
		} else if run.Status == model.AgentRunStatusQueued {
			fencedGen, canLocal, qErr := o.checkSingleNodeQueuedCancel(thread.EnvironmentId, run.Id)
			if qErr != nil {
				return qErr
			}
			if canLocal {
				if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, fencedGen, false); err != nil {
					return err
				}
				continue
			}
			// Dispatched queued run: bind live interrupt strictly to the verified dispatch
			// generation so an unverified replacement socket cannot satisfy cancel (Major #3).
			requireLiveInterrupt = true
			requiredLiveGen = fencedGen
		} else if o.gateway != nil && o.gateway.CurrentConnGen(thread.EnvironmentId) > 0 {
			// Live socket exists for a running / waiting_approval / waiting_input run: bind live
			// interrupt strictly to a verified generation (Major #3).
			verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
			if verifiedGen == 0 {
				return ErrRunnerNotConnected
			}
			requireLiveInterrupt = true
			requiredLiveGen = verifiedGen
		}

		attemptedLiveGen, sendErr := o.sendInterruptTurnForCancelGen(masterCtx, thread.EnvironmentId, requiredLiveGen, ServerInterruptTurnPayload{
			RunID:    run.Id,
			ThreadID: thread.Id,
			Reason:   reason,
		})
		if sendErr != nil {
			// Never unilaterally finalize an executing/dispatched run or expire pending approvals
			// when a live runner socket generation was selected or required (Major #1 / #6).
			if o.runnerRouter != nil || attemptedLiveGen || requireLiveInterrupt || !errors.Is(sendErr, ErrRunnerNotConnected) {
				return sendErr
			}
			if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, "", 0, false); err != nil {
				return err
			}
			continue
		}
		if err := o.expirePendingRequestsForRun(masterCtx, run.Id, now); err != nil {
			return err
		}
	}
	if !found {
		return ErrNoActiveRun
	}
	return nil
}

// InterruptByResponsePost stops ONLY the specific run associated with responsePostID.
func (o *Orchestrator) InterruptByResponsePost(rctx request.CTX, responsePostID string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	run, err := o.store.GetRunByResponsePostID(masterCtx, responsePostID)
	if err != nil {
		return err
	}
	thread, err := o.store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil {
		return err
	}

	reason := "user_stopped"
	// Always consult authoritative master DB ownership first when cluster routing is active
	// (even if a stale local socket exists) so cancellation routes to the authoritative owner
	// and never falls back to local cancellation while another pod owns the runner.
	if o.runnerRouter != nil {
		env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
		if envErr != nil {
			return envErr
		}
		remoteOwner := ""
		if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
			remoteOwner = strings.TrimSpace(env.ConnectedNodeId)
		}
		if remoteOwner != "" {
			if !o.runnerRouter.IsPeerLive(remoteOwner) {
				if o.runnerRouter.IsPeerPresent(remoteOwner) {
					return ErrPeerRoutingUnsupported
				}
				return ErrPeerUnavailable
			}
			cancelErr := o.runnerRouter.CancelRun(rctx.Context(), remoteOwner, thread.EnvironmentId, thread.Id, run.Id, reason, false)
			if cancelErr == nil {
				return nil
			}
			if errors.Is(cancelErr, ErrPeerUnavailable) {
				if freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId); gErr != nil ||
					(freshEnv != nil && strings.TrimSpace(freshEnv.ConnectedNodeId) != "" && strings.TrimSpace(freshEnv.ConnectedNodeId) != o.nodeID) {
					return ErrPeerUnavailable
				}
			} else if errors.Is(cancelErr, ErrRunnerNotConnected) {
				freshEnv, gErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
				if gErr != nil {
					return gErr
				}
				if freshEnv != nil {
					freshOwner := strings.TrimSpace(freshEnv.ConnectedNodeId)
					if freshOwner != "" && freshOwner != o.nodeID {
						if freshOwner == remoteOwner {
							return ErrRunnerNotConnected
						}
						return ErrPeerUnavailable
					}
				}
			} else {
				return cancelErr
			}
		}
	}

	return o.cancelSingleRunLocal(masterCtx, run.AgentThreadId, run.Id, reason, false)
}

func (o *Orchestrator) cancelSingleRunLocal(masterCtx request.CTX, threadID, runID, reason string, skipDrain bool) error {
	unlockThread := o.lockThread(threadID)
	threadLocked := true
	releaseThread := func() {
		if threadLocked {
			threadLocked = false
			unlockThread()
		}
	}
	defer releaseThread()

	// Re-fetch under thread lock from master to avoid acting on stale status.
	run, err := o.store.GetRun(masterCtx, runID)
	if err != nil {
		return err
	}
	if !run.Status.IsActive() {
		return ErrNoActiveRun
	}
	thread, err := o.store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil {
		return err
	}

	now := model.GetMillis()
	if reason == "" {
		reason = "user_stopped"
	}
	safeMsg := sanitizeRunErrorMessage(reason)

	// ProvisioningEnvironment runs cannot have been dispatched to a runner -> safe to cancel
	// locally even when offline in clustered mode.
	if run.Status == model.AgentRunStatusProvisioningEnvironment {
		if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusProvisioningEnvironment, 0, false); err != nil {
			return err
		}
		releaseThread()
		if !skipDrain && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
			o.tryDispatchNextQueued(masterCtx, thread.Id)
		}
		return nil
	}

	// Require strictly positive local ownership (connectednodeid == o.nodeID) before acting on any
	// queued/executing run when cluster routing is active. If connectednodeid is another pod or
	// empty, return a retryable error rather than finalizing locally or expiring approvals.
	requireLiveInterrupt := false
	var requiredLiveGen uint64
	if o.runnerRouter != nil {
		curEnv, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
		if envErr != nil {
			return envErr
		}
		owner := ""
		if curEnv != nil {
			owner = strings.TrimSpace(curEnv.ConnectedNodeId)
		}
		if owner != o.nodeID {
			if owner != "" {
				return ErrPeerUnavailable
			}
			return ErrRunnerNotConnected
		}
		// Positive local owner with authoritative verified hello dispatch inventory: check
		// helloCompletedGen + !dispatched + ownership-fenced SQL CAS atomically under
		// WithCurrentConnGen with strict expectedStatus = queued (Major #3).
		if run.Status == model.AgentRunStatusQueued {
			connGen := uint64(0)
			if o.gateway != nil {
				connGen = o.gateway.CurrentConnGen(thread.EnvironmentId)
			}
			if connGen == 0 {
				return ErrRunnerNotConnected
			}
			o.mu.Lock()
			helloReady := o.helloCompletedGen[thread.EnvironmentId] == connGen
			dispatched := o.dispatchedRuns[run.Id] >= connGen
			o.mu.Unlock()
			if !dispatched {
				if !helloReady {
					return ErrRunnerNotConnected
				}
				if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, connGen, true); err != nil {
					return err
				}
				releaseThread()
				if !skipDrain {
					o.tryDispatchNextQueued(masterCtx, thread.Id)
				}
				return nil
			}
			requiredLiveGen = connGen
			requireLiveInterrupt = true
		} else {
			verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
			if verifiedGen == 0 {
				return ErrRunnerNotConnected
			}
			requiredLiveGen = verifiedGen
			requireLiveInterrupt = true
		}
	} else if run.Status == model.AgentRunStatusQueued {
		fencedGen, canLocal, qErr := o.checkSingleNodeQueuedCancel(thread.EnvironmentId, run.Id)
		if qErr != nil {
			return qErr
		}
		if canLocal {
			if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, model.AgentRunStatusQueued, fencedGen, false); err != nil {
				return err
			}
			releaseThread()
			if !skipDrain && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
				o.tryDispatchNextQueued(masterCtx, thread.Id)
			}
			return nil
		}
		// Dispatched queued run: bind live interrupt strictly to the verified dispatch
		// generation so an unverified replacement socket cannot satisfy cancel (Major #3).
		requireLiveInterrupt = true
		requiredLiveGen = fencedGen
	} else if o.gateway != nil && o.gateway.CurrentConnGen(thread.EnvironmentId) > 0 {
		// Live socket exists for a running / waiting_approval / waiting_input run: bind live
		// interrupt strictly to a verified generation (Major #3).
		verifiedGen := o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
		if verifiedGen == 0 {
			return ErrRunnerNotConnected
		}
		requireLiveInterrupt = true
		requiredLiveGen = verifiedGen
	}

	// Strictly local single-hop synchronous generation-bound interrupt write so we never expire
	// approvals if the socket closes before writePump finishes writing server.interrupt_turn.
	var (
		attemptedLiveGen bool
		sendErr          error
	)
	if o.gateway == nil {
		sendErr = ErrRunnerNotConnected
	} else {
		connGen := o.gateway.CurrentConnGen(thread.EnvironmentId)
		if connGen == 0 {
			if requiredLiveGen > 0 {
				attemptedLiveGen = true
			}
			sendErr = ErrRunnerNotConnected
		} else {
			attemptedLiveGen = true
			targetGen := requiredLiveGen
			if targetGen == 0 {
				targetGen = o.verifiedInterruptGenForRun(thread.EnvironmentId, run, run.Id)
			}
			if targetGen == 0 || connGen != targetGen {
				sendErr = ErrRunnerNotConnected
			} else {
				parentCtx := masterCtx.Context()
				if parentCtx == nil {
					parentCtx = context.Background()
				}
				cancelCtx, cancel := context.WithTimeout(parentCtx, 5*time.Second)
				_, sendErr = o.gateway.SendCommandSyncForGenWithOutcome(cancelCtx, thread.EnvironmentId, targetGen, MsgServerInterruptTurn, ServerInterruptTurnPayload{
					RunID:    run.Id,
					ThreadID: thread.Id,
					Reason:   reason,
				})
				if errors.Is(sendErr, ErrRunnerConnChanged) {
					sendErr = ErrRunnerNotConnected
				}
				cancel()
			}
		}
	}
	if sendErr != nil {
		// Never unilaterally expire pending approvals or finalize an executing/dispatched run
		// locally when a live runner socket generation was selected or required (Major #1 / #6).
		if o.runnerRouter != nil || attemptedLiveGen || requireLiveInterrupt || !errors.Is(sendErr, ErrRunnerNotConnected) {
			return sendErr
		}
		if err := o.cancelRunLocallyLocked(masterCtx, thread, run, reason, safeMsg, now, "", 0, false); err != nil {
			return err
		}
		releaseThread()
		if !skipDrain && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
			o.tryDispatchNextQueued(masterCtx, thread.Id)
		}
		return nil
	}
	if err := o.expirePendingRequestsForRun(masterCtx, run.Id, now); err != nil {
		return err
	}
	return nil
}

func (o *Orchestrator) SteerThread(rctx request.CTX, threadID string, message string) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		return err
	}
	if !o.providerSupportsSteer(masterCtx, thread) {
		return ErrSteerNotSupported
	}
	runs, err := o.store.ListRunsByThread(masterCtx, threadID, 0)
	if err != nil {
		return err
	}
	var activeRun *model.AgentRun
	for _, r := range runs {
		if o.isRunExecutingOnConnectedRunner(masterCtx, thread.EnvironmentId, r, false) {
			activeRun = r
			break
		}
	}
	if activeRun == nil {
		// Distinguish a live legacy Slice 1A peer holding an active run from truly having no active run.
		if (o.gateway == nil || !o.gateway.IsConnected(thread.EnvironmentId)) &&
			o.resolveLivePeerForEnv(masterCtx, thread.EnvironmentId) == "" &&
			o.resolvePresentPeerForEnv(masterCtx, thread.EnvironmentId) != "" {
			for _, r := range runs {
				if r != nil && (r.Status == model.AgentRunStatusRunning ||
					r.Status == model.AgentRunStatusWaitingApproval ||
					r.Status == model.AgentRunStatusWaitingInput) {
					return ErrPeerRoutingUnsupported
				}
			}
		}
		return ErrNoActiveRun
	}
	return o.sendSteerTurnToRunner(rctx.Context(), masterCtx, thread.EnvironmentId, ServerSteerTurnPayload{
		RunID:    activeRun.Id,
		ThreadID: thread.Id,
		Message:  message,
	})
}

func (o *Orchestrator) RegenerateResponsePost(rctx request.CTX, responsePostID string) (*model.AgentRun, error) {
	run, err := o.store.GetRunByResponsePostID(rctx, responsePostID)
	if err != nil {
		return nil, err
	}
	if run.Status.IsActive() {
		_ = o.InterruptByResponsePost(rctx, responsePostID)
	}

	prompt := ""
	var fileIDs []string
	if run.TriggerPostId != "" {
		if triggerPost, pErr := o.host.GetPost(rctx, run.TriggerPostId); pErr == nil && triggerPost != nil {
			prompt = triggerPost.Message
			fileIDs = triggerPost.FileIds
		}
	}

	return o.StartTurn(rctx, run.AgentThreadId, StartTurnRequest{
		Prompt:                prompt,
		FileIDs:               fileIDs,
		TriggerPostID:         run.TriggerPostId,
		AllowDuplicateTrigger: true,
	})
}

func (o *Orchestrator) GetRunDetail(rctx request.CTX, runID string) (*RunDetail, error) {
	run, err := o.store.GetRun(rctx, runID)
	if err != nil {
		return nil, err
	}
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return nil, err
	}
	items, err := o.store.ListTurnItemsByRun(rctx, runID)
	if err != nil {
		return nil, err
	}
	reqs, err := o.store.ListRequestsByRun(rctx, runID)
	if err != nil {
		return nil, err
	}
	return &RunDetail{
		Run:      run,
		Items:    items,
		Requests: reqs,
		Thread:   thread,
	}, nil
}

func (o *Orchestrator) GetRuntimeRequestWithThread(rctx request.CTX, reqID string) (*model.AgentRuntimeRequest, *model.AgentThread, error) {
	req, err := o.store.GetRuntimeRequest(rctx, reqID)
	if err != nil {
		return nil, nil, err
	}
	thread, err := o.store.GetThread(rctx, req.AgentThreadId)
	if err != nil {
		return nil, nil, err
	}
	return req, thread, nil
}

func (o *Orchestrator) GetRunWithThreadByResponsePostID(rctx request.CTX, responsePostID string) (*model.AgentRun, *model.AgentThread, error) {
	run, err := o.store.GetRunByResponsePostID(rctx, responsePostID)
	if err != nil {
		return nil, nil, err
	}
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return nil, nil, err
	}
	return run, thread, nil
}

func isAcceptForSessionDecision(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var parsed struct {
		Decision string `json:"decision"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return false
	}
	d := strings.TrimSpace(parsed.Decision)
	return d == "acceptForSession" || d == "acceptAlways"
}

func resolveAutonomousModeForProvider(prov *model.AgentProviderInstance) model.AgentRuntimeMode {
	if prov != nil && len(prov.Capabilities.RuntimeModes) > 0 {
		for _, preferred := range []model.AgentRuntimeMode{
			model.AgentRuntimeModeFullAccess,
			model.AgentRuntimeModeAuto,
			model.AgentRuntimeModeAutoAcceptEdits,
		} {
			for _, supported := range prov.Capabilities.RuntimeModes {
				if supported == preferred {
					return preferred
				}
			}
		}
	}
	return model.AgentRuntimeModeFullAccess
}

// RespondRuntimeRequest serializes per-requestID on the pod owning the runner socket so at most
// one answer reaches the runner, performs a synchronous socket write (SendCommandSync) so write
// failures return 503 without burning the pending request, and persists resolution in Postgres before
// projecting the resolved state.
func (o *Orchestrator) RespondRuntimeRequest(
	rctx request.CTX,
	reqID string,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
) (*model.AgentRuntimeRequest, error) {
	if status != model.AgentRuntimeRequestStatusApproved &&
		status != model.AgentRuntimeRequestStatusRejected &&
		status != model.AgentRuntimeRequestStatusAnswered {
		return nil, ErrInvalidRuntimeStatus
	}
	if len(response) == 0 {
		response = json.RawMessage(`{}`)
	}

	masterCtx := store.RequestContextWithMaster(rctx)
	req, err := o.store.GetRuntimeRequest(masterCtx, reqID)
	if err != nil {
		return nil, err
	}
	if req.Status != model.AgentRuntimeRequestStatusPending {
		if !(req.IsDeliveryPending() && req.Status == status && jsonBytesEqualCanonical(req.Response, response)) {
			return nil, store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+reqID)
		}
	}
	thread, err := o.store.GetThread(masterCtx, req.AgentThreadId)
	if err != nil {
		return nil, err
	}

	// Check authoritative DB ownership before deciding local vs remote execution so a pod
	// holding a stale local socket during an ownership transfer NEVER writes to its old socket.
	env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
	if envErr != nil {
		return nil, envErr
	}
	remoteOwner := ""
	if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
		remoteOwner = strings.TrimSpace(env.ConnectedNodeId)
	}

	if remoteOwner != "" || o.gateway == nil || !o.gateway.IsConnected(thread.EnvironmentId) {
		if o.runnerRouter != nil {
			target := remoteOwner
			if target == "" {
				target = o.resolvePresentPeerFromEnv(env)
			}
			if target != "" {
				if !o.runnerRouter.IsPeerLive(target) {
					if o.runnerRouter.IsPeerPresent(target) {
						return nil, ErrPeerRoutingUnsupported
					}
					return nil, ErrRunnerNotConnected
				}
				committed, routeErr := o.runnerRouter.RespondRequest(rctx.Context(), target, thread.EnvironmentId, ServerRespondRequestPayload{
					RequestID:       req.Id,
					RunID:           req.RunId,
					ThreadID:        req.AgentThreadId,
					NativeRequestID: req.NativeRequestId,
					Status:          status,
					Response:        response,
				})
				if routeErr != nil {
					return nil, routeErr
				}
				if committed != nil {
					return committed, nil
				}
				return o.store.GetRuntimeRequest(masterCtx, reqID)
			}
		}
		if remoteOwner != "" {
			return nil, ErrRunnerNotConnected
		}
	}

	return o.respondRuntimeRequestLocal(masterCtx, reqID, status, response)
}

func (o *Orchestrator) respondRuntimeRequestLocal(
	masterCtx request.CTX,
	reqID string,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
) (*model.AgentRuntimeRequest, error) {
	if status != model.AgentRuntimeRequestStatusApproved &&
		status != model.AgentRuntimeRequestStatusRejected &&
		status != model.AgentRuntimeRequestStatusAnswered {
		return nil, ErrInvalidRuntimeStatus
	}

	// Peek RunId so all approval/rejection decisions, request.opened/request.expired projections,
	// replay deliveries, and terminal run finalizations for the same run serialize under the
	// shared per-run lock o.lockRun(runID) while independent runs remain concurrent. Strict lock
	// order: lockThread -> lockEnv -> lockRun -> lockRequest(reqID) -> o.mu (Major #2).
	peekReq, err := o.store.GetRuntimeRequest(masterCtx, reqID)
	if err != nil {
		return nil, err
	}
	unlockRunApproval := o.lockRun(peekReq.RunId)
	unlockReq := o.lockRequest(reqID)
	locked := true
	releaseApprovalLocks := func() {
		if locked {
			locked = false
			unlockReq()
			unlockRunApproval()
		}
	}
	defer releaseApprovalLocks()

	req, err := o.store.GetRuntimeRequest(masterCtx, reqID)
	if err != nil {
		return nil, err
	}
	if len(response) == 0 {
		response = json.RawMessage(`{}`)
	}

	isUndeliveredRetry := false
	if req.Status != model.AgentRuntimeRequestStatusPending {
		if req.IsDeliveryPending() && req.Status == status && jsonBytesEqualCanonical(req.Response, response) {
			isUndeliveredRetry = true
		} else {
			return nil, store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+reqID)
		}
	}

	thread, err := o.store.GetThread(masterCtx, req.AgentThreadId)
	if err != nil {
		return nil, err
	}
	run, err := o.store.GetRun(masterCtx, req.RunId)
	if err != nil {
		return nil, err
	}
	if !run.Status.IsActive() {
		return nil, store.NewErrConflict("AgentRun", errors.New("run is already terminal"), "id="+run.Id)
	}

	// Verify local socket connectivity, active-run generation ownership, and authoritative DB
	// ownership before claiming the request in PostgreSQL so an offline runner, replacement runner
	// that never resumed this run, or stale socket rejects cleanly without burning the pending request.
	if o.gateway == nil {
		return nil, ErrRunnerNotConnected
	}
	connGen := o.gateway.CurrentConnGen(thread.EnvironmentId)
	if connGen == 0 {
		return nil, ErrRunnerNotConnected
	}
	dispatchedGen := o.dispatchedGenForRun(thread.EnvironmentId, req.RunId)
	if dispatchedGen != connGen {
		// Legacy runners (active_runs_complete: false) omit approval-waiting runs from
		// hello.active_runs once request.opened is acknowledged. Allow approval delivery on the
		// current confirmed incomplete-hello connection while the run is waiting on a request;
		// modern replacement runners set active_runs_complete: true and still reject unknown runs.
		allowLegacyApproval := dispatchedGen < connGen &&
			o.isIncompleteHelloGen(thread.EnvironmentId, connGen) &&
			(run.Status == model.AgentRunStatusWaitingApproval || run.Status == model.AgentRunStatusWaitingInput)
		if !allowLegacyApproval {
			return nil, ErrRunnerConnChanged
		}
	}
	if env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId); envErr != nil {
		return nil, envErr
	} else if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
		return nil, ErrRunnerNotConnected
	}

	now := model.GetMillis()
	claimToken := model.NewId()

	if isUndeliveredRetry {
		// Idempotent retry of an immutable undelivered decision (e.g., after replay hit ErrRunnerQueueFull).
		nextResolvedAt := max(now, req.ResolvedAt+1)
		claimedReplay, claimErr := o.store.ClaimResolvedRuntimeRequestReplay(
			masterCtx,
			reqID,
			thread.EnvironmentId,
			o.nodeID,
			o.runnerRouter != nil,
			req.Status,
			req.Response,
			req.ResolvedAt,
			req.DeliveryClaimToken,
			claimToken,
			nextResolvedAt,
		)
		if claimErr != nil {
			return nil, claimErr
		}
		if !claimedReplay {
			reloaded, loadErr := o.store.GetRuntimeRequest(store.RequestContextWithMaster(request.EmptyContext(o.host.Logger())), reqID)
			if loadErr == nil && reloaded != nil && reloaded.IsDelivered() && reloaded.Status == status && jsonBytesEqualCanonical(reloaded.Response, response) {
				return reloaded, nil
			}
			return nil, ErrRunnerNotConnected
		}
		deliveryRes, deliverCalled, _, sendErr, confirmErr := o.deliverRuntimeRequestFenced(
			masterCtx, thread, connGen, req, status, req.Response, claimToken, nextResolvedAt,
		)
		if !deliverCalled {
			if confirmErr != nil {
				o.markPendingReplayRetry(req.RunId)
				return nil, confirmErr
			}
			reloadCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
			if reloaded, loadErr := o.store.GetRuntimeRequest(reloadCtx, reqID); loadErr == nil && reloaded != nil &&
				reloaded.IsDelivered() && reloaded.Status == status && jsonBytesEqualCanonical(reloaded.Response, req.Response) {
				return reloaded, nil
			}
			return nil, ErrRunnerNotConnected
		}
		if sendErr != nil {
			o.markPendingReplayRetry(req.RunId)
			return nil, sendErr
		}
		if confirmErr != nil {
			o.markPendingReplayRetry(req.RunId)
			o.host.Logger().Error("Failed to confirm runtime request delivery after retry write",
				mlog.String("request_id", reqID),
				mlog.String("run_id", req.RunId),
				mlog.Err(confirmErr),
			)
			return nil, fmt.Errorf("request delivered to runner but failed to confirm delivery marker: %w", confirmErr)
		}
		if deliveryRes == nil || !deliveryRes.Confirmed {
			o.host.Logger().Warn("Runtime request delivery confirmation matched zero rows after retry write; skipping duplicate side effects",
				mlog.String("request_id", reqID),
				mlog.String("run_id", req.RunId),
			)
			reloadCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
			if reloaded, loadErr := o.store.GetRuntimeRequest(reloadCtx, reqID); loadErr == nil && reloaded != nil &&
				reloaded.IsDelivered() && reloaded.Status == status && jsonBytesEqualCanonical(reloaded.Response, req.Response) {
				return reloaded, nil
			}
			return nil, ErrRunnerNotConnected
		}
		req.ResolvedAt = nextResolvedAt
		req.DeliveryState = ""
		req.DeliveryClaimToken = ""
		o.applyRuntimeRequestDeliveredSideEffects(thread, connGen, run, req, deliveryRes, releaseApprovalLocks)
		return req, nil
	}

	// Atomically claim the pending request in PostgreSQL (FOR UPDATE on agentenvironments)
	// BEFORE writing to the runner socket so concurrent approvals across pods during an ownership
	// handoff can NEVER deliver conflicting decisions to two sockets.
	claimed, claimErr := o.store.ResolveRuntimeRequestIfEnvNodeMatches(
		masterCtx,
		reqID,
		thread.EnvironmentId,
		o.nodeID,
		o.runnerRouter != nil,
		status,
		response,
		claimToken,
		now,
	)
	if claimErr != nil {
		return nil, claimErr
	}
	if !claimed {
		return nil, ErrRunnerNotConnected
	}

	revertClaim := func(cause error) (*model.AgentRuntimeRequest, error) {
		reverted, revErr := o.store.RevertRuntimeRequestToPending(masterCtx, reqID, status, now, claimToken)
		if revErr != nil {
			// Arm heartbeat replay retry so a transiently failed rollback never strands an
			// undelivered pending_delivery claim on the current connection.
			o.markPendingReplayRetry(req.RunId)
			o.host.Logger().Error("Failed to revert undelivered runtime request claim back to pending",
				mlog.String("request_id", reqID),
				mlog.String("run_id", req.RunId),
				mlog.Err(revErr),
			)
			return nil, fmt.Errorf("%w (rollback failed: %v)", cause, revErr)
		}
		if reverted {
			return nil, cause
		}
		// Zero rows updated: another pod already claimed/replayed this decision (advancing state
		// out of pending_delivery) or another transition updated the row. Reload and surface its
		// actual state — NEVER return success unless delivery is actually confirmed!
		o.host.Logger().Warn("Runtime request rollback matched zero rows; reloading authoritative state",
			mlog.String("request_id", reqID),
			mlog.String("run_id", req.RunId),
		)
		reloadCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
		reloaded, loadErr := o.store.GetRuntimeRequest(reloadCtx, reqID)
		if loadErr != nil {
			o.markPendingReplayRetry(req.RunId)
			return nil, fmt.Errorf("%w (rollback matched 0 rows; reload failed: %v)", cause, loadErr)
		}
		if reloaded.Status == status && jsonBytesEqualCanonical(reloaded.Response, response) {
			if reloaded.IsDelivered() {
				return reloaded, nil
			}
			// Decision is immutable (replay_claimed) but not yet confirmed delivered to the runner:
			// arm heartbeat replay retry and return a retryable error rather than falsely claiming success.
			o.markPendingReplayRetry(req.RunId)
			return nil, cause
		}
		if reloaded.Status == model.AgentRuntimeRequestStatusPending {
			return nil, cause
		}
		return nil, store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+reqID+" status="+string(reloaded.Status))
	}

	// Hold a short PostgreSQL FOR UPDATE lock on agentenvironments + agentthreads (optional) +
	// agentruns + agentruntimerequests across the bounded synchronous WebSocket write AND atomic
	// delivery confirmation + run status reconciliation + acceptForSession promotion so another pod
	// cannot take ownership and deliver a duplicate decision while our frame is in-flight, and no
	// post-commit DB write failure can strand waiting_approval or lose acceptForSession mode.
	deliveryRes, deliverCalled, outcome, sendErr, confirmErr := o.deliverRuntimeRequestFenced(
		masterCtx, thread, connGen, req, status, response, claimToken, now,
	)
	if !deliverCalled {
		if confirmErr != nil {
			return revertClaim(confirmErr)
		}
		return revertClaim(ErrRunnerNotConnected)
	}
	if sendErr != nil {
		// Roll back our exact claim ONLY on definite pre-write rejection (zero bytes left the
		// socket: queue full, gen mismatch, ctx cancel/timeout before write, closed before write).
		// Never roll back on uncertain post-write I/O errors where the runner may have received it.
		if outcome == CommandRejectedPreWrite {
			return revertClaim(sendErr)
		}
		o.markPendingReplayRetry(req.RunId)
		return nil, sendErr
	}
	if confirmErr != nil {
		o.markPendingReplayRetry(req.RunId)
		o.host.Logger().Error("Failed to confirm runtime request delivery after socket write",
			mlog.String("request_id", reqID),
			mlog.String("run_id", req.RunId),
			mlog.Err(confirmErr),
		)
		return nil, fmt.Errorf("request delivered to runner but failed to confirm delivery marker: %w", confirmErr)
	}
	if deliveryRes == nil || !deliveryRes.Confirmed {
		o.host.Logger().Warn("Runtime request delivery confirmation matched zero rows; skipping duplicate side effects",
			mlog.String("request_id", reqID),
			mlog.String("run_id", req.RunId),
		)
		reloadCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
		if reloaded, loadErr := o.store.GetRuntimeRequest(reloadCtx, reqID); loadErr == nil && reloaded != nil &&
			reloaded.IsDelivered() && reloaded.Status == status && jsonBytesEqualCanonical(reloaded.Response, response) {
			return reloaded, nil
		}
		return nil, ErrRunnerNotConnected
	}
	req.Status = status
	req.Response = response
	req.ResolvedAt = now
	req.DeliveryState = ""
	req.DeliveryClaimToken = ""

	o.applyRuntimeRequestDeliveredSideEffects(thread, connGen, run, req, deliveryRes, releaseApprovalLocks)
	return req, nil
}

func (o *Orchestrator) resolvePromoteThreadModeForApproval(
	masterCtx request.CTX,
	thread *model.AgentThread,
	req *model.AgentRuntimeRequest,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
) model.AgentRuntimeMode {
	if thread == nil || req == nil ||
		req.Kind != model.AgentRuntimeRequestKindApproval ||
		status != model.AgentRuntimeRequestStatusApproved ||
		!isAcceptForSessionDecision(response) {
		return ""
	}
	var prov *model.AgentProviderInstance
	if thread.ProviderInstanceId != "" && thread.EnvironmentId != "" {
		if instances, pErr := o.store.ListProviderInstancesByEnv(masterCtx, thread.EnvironmentId); pErr == nil {
			for _, inst := range instances {
				if inst != nil && inst.Id == thread.ProviderInstanceId {
					prov = inst
					break
				}
			}
		}
	}
	return resolveAutonomousModeForProvider(prov)
}

// deliverRuntimeRequestFenced executes a bounded synchronous WebSocket delivery (waiting until
// writePump finishes ws.WriteMessage) and atomically commits the delivery marker, acceptForSession
// sibling auto-approvals + thread mode promotion, and reconciled AgentRuns.Status inside a single
// PostgreSQL FOR UPDATE transaction fenced on agentenvironments.connectednodeid == o.nodeID.
func (o *Orchestrator) deliverRuntimeRequestFenced(
	masterCtx request.CTX,
	thread *model.AgentThread,
	connGen uint64,
	req *model.AgentRuntimeRequest,
	status model.AgentRuntimeRequestStatus,
	response json.RawMessage,
	claimToken string,
	resolvedAt int64,
) (deliveryRes *model.RuntimeRequestDeliveryResult, deliverCalled bool, outcome CommandDeliveryOutcome, sendErr error, confirmErr error) {
	outcome = CommandRejectedPreWrite
	envID := thread.EnvironmentId
	opts := model.ConfirmRuntimeRequestDeliveryOptions{
		EnvID:              envID,
		ExpectedNodeID:     o.nodeID,
		RequireNodeMatch:   o.runnerRouter != nil,
		ThreadID:           thread.Id,
		RunID:              req.RunId,
		RequestID:          req.Id,
		ExpectedStatus:     status,
		ExpectedClaimToken: claimToken,
		PromoteThreadMode:  o.resolvePromoteThreadModeForApproval(masterCtx, thread, req, status, response),
		PromoteResponse:    response,
		ResolvedAt:         resolvedAt,
	}
	deliveryRes, confirmErr = o.store.ConfirmRuntimeRequestDeliveryFenced(
		masterCtx,
		opts,
		func(writeCtx context.Context) error {
			deliverCalled = true
			if o.gateway == nil {
				outcome = CommandRejectedPreWrite
				sendErr = ErrRunnerNotConnected
				return sendErr
			}
			if o.gateway.CurrentConnGen(envID) != connGen {
				outcome = CommandRejectedPreWrite
				sendErr = ErrRunnerConnChanged
				return sendErr
			}
			outcome, sendErr = o.gateway.SendCommandSyncForGenWithOutcome(writeCtx, envID, connGen, MsgServerRespondRequest, ServerRespondRequestPayload{
				RequestID:       req.Id,
				RunID:           req.RunId,
				ThreadID:        req.AgentThreadId,
				NativeRequestID: req.NativeRequestId,
				Status:          status,
				Response:        response,
			})
			return sendErr
		},
	)
	return deliveryRes, deliverCalled, outcome, sendErr, confirmErr
}

// applyRuntimeRequestDeliveredSideEffects projects the atomically committed delivery result
// (including resolved siblings, reconciled waiting/running status, and optional thread runtime_mode
// promotion) to live streams and WebSocket subscribers without performing any post-commit DB writes.
func (o *Orchestrator) applyRuntimeRequestDeliveredSideEffects(
	thread *model.AgentThread,
	connGen uint64,
	run *model.AgentRun,
	req *model.AgentRuntimeRequest,
	deliveryRes *model.RuntimeRequestDeliveryResult,
	releaseApprovalLocks func(),
) {
	meta := RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}

	var (
		resolvedSiblings []*model.AgentRuntimeRequest
		pendingSiblings  []*model.AgentRuntimeRequest
		derivedStatus    = run.Status
		updatedThread    *model.AgentThread
		runIsTerminal    bool
	)
	if deliveryRes != nil {
		resolvedSiblings = deliveryRes.ResolvedSiblings
		pendingSiblings = deliveryRes.RemainingPending
		if deliveryRes.DerivedRunStatus != "" {
			derivedStatus = deliveryRes.DerivedRunStatus
		}
		updatedThread = deliveryRes.UpdatedThread
		runIsTerminal = deliveryRes.DerivedRunStatus.IsTerminal()
	}
	hasOtherPending := len(pendingSiblings) > 0

	projectLocked := func(pubCtx context.Context) error {
		if runIsTerminal {
			return nil
		}
		// Re-verify local connection generation while holding envMu (via WithCurrentConnGen)
		// AND PostgreSQL AgentEnvironments FOR UPDATE -> AgentRuns FOR UPDATE, and publish using
		// the strictly bounded pubCtx so a stalled hub broadcast NEVER retains PostgreSQL row locks
		// or a writer pool connection indefinitely (Majors #4 & #5).
		if o.gateway != nil && connGen > 0 && o.gateway.CurrentConnGen(thread.EnvironmentId) != connGen {
			return ErrRunnerConnChanged
		}
		run.Status = derivedStatus
		if len(resolvedSiblings) == 0 {
			return o.projector.HandleRequestResolvedWithSiblingsContext(pubCtx, meta, req, hasOtherPending, derivedStatus, pendingSiblings)
		}
		if err := o.projector.HandleRequestResolvedWithSiblingsContext(pubCtx, meta, req, true, derivedStatus, pendingSiblings); err != nil {
			return err
		}
		for i, sibling := range resolvedSiblings {
			isLast := i == len(resolvedSiblings)-1
			if err := o.projector.HandleRequestResolvedWithSiblingsContext(pubCtx, meta, sibling, hasOtherPending || !isLast, derivedStatus, pendingSiblings); err != nil {
				return err
			}
		}
		return nil
	}

	if !runIsTerminal {
		runFenced := func() (bool, error) {
			if o.store != nil {
				var logger mlog.LoggerIFace
				if o.host != nil {
					logger = o.host.Logger()
				}
				checkCtx := store.RequestContextWithMaster(request.EmptyContext(logger))
				return o.store.ExecuteFencedForEnvAndRun(
					checkCtx,
					thread.EnvironmentId,
					run.Id,
					o.nodeID,
					o.runnerRouter != nil,
					projectLocked,
				)
			}
			pubCtx, pubCancel := context.WithTimeout(context.Background(), conversationResyncAttemptTimeout)
			defer pubCancel()
			if err := projectLocked(pubCtx); err != nil {
				return false, err
			}
			return true, nil
		}
		var (
			published   bool
			fencePubErr error
		)
		if o.gateway != nil && connGen > 0 {
			// Hold envMu via WithCurrentConnGen (strict canonical lock order:
			// lockRun -> lockRequest -> envMu -> SQL FOR UPDATE -> g.mu / projector.mu) so a
			// same-pod replacement socket cannot register while bounded approval publication runs!
			published, fencePubErr = o.gateway.WithCurrentConnGen(thread.EnvironmentId, connGen, runFenced)
		} else {
			published, fencePubErr = runFenced()
		}
		// Treat BOTH publish/saturation errors AND skipped fenced publication (false, nil) as
		// requiring a coalesced async conversation resync outside locks & HTTP handler (Major #6).
		needsConversationResync := fencePubErr != nil || !published
		if fencePubErr != nil {
			o.host.Logger().Warn("Bounded fenced approval publication did not complete; scheduling conversation resync",
				mlog.String("env_id", thread.EnvironmentId),
				mlog.String("run_id", run.Id),
				mlog.Err(fencePubErr),
			)
		}

		if releaseApprovalLocks != nil {
			releaseApprovalLocks()
			releaseApprovalLocks = nil
		}
		if needsConversationResync {
			// Coalesced bounded async retry loop outside SQL locks and HTTP caller goroutine so
			// saturated queues definitely deliver agent_conversation_updated after draining and
			// legacy publishers never hang the HTTP response (Major #6).
			o.scheduleConversationResync(thread.OwnerUserId, thread.Id)
		}
	}

	if releaseApprovalLocks != nil {
		releaseApprovalLocks()
	}

	if updatedThread != nil {
		// Bound thread-update publication (e.g. Accept-for-session runtime_mode promotion) so a
		// saturated local hub can never block the HTTP approval response; coalesce failures into
		// the async conversation resync loop (Major #5).
		threadPubCtx, threadPubCancel := context.WithTimeout(context.Background(), conversationResyncAttemptTimeout)
		if tErr := o.projector.PublishThreadUpdatedContext(threadPubCtx, updatedThread.OwnerUserId, updatedThread, "updated"); tErr != nil {
			o.scheduleConversationResync(updatedThread.OwnerUserId, updatedThread.Id)
		}
		threadPubCancel()
	}
}

// scheduleConversationResync coalesces conversation-level resync publications per (ownerUserID,
// conversationID) into a bounded asynchronous retry loop outside SQL locks and HTTP handlers so
// skipped fenced publications (false, nil), transient cluster queue saturation, and legacy
// non-context publishers all converge reliably without hanging callers (Major #6).
func (o *Orchestrator) scheduleConversationResync(ownerUserID, conversationID string) {
	if o == nil || o.projector == nil || ownerUserID == "" || conversationID == "" {
		return
	}
	key := ownerUserID + "\x00" + conversationID
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	if o.conversationResyncs == nil {
		o.conversationResyncs = make(map[string]*conversationResyncEntry)
	}
	if existing, ok := o.conversationResyncs[key]; ok && existing.inFlight {
		existing.dirty = true
		o.mu.Unlock()
		return
	}
	entry := &conversationResyncEntry{
		ownerUserID:    ownerUserID,
		conversationID: conversationID,
		inFlight:       true,
	}
	o.conversationResyncs[key] = entry
	baseDelay := o.conversationResyncRetryDelay
	o.mu.Unlock()

	if baseDelay <= 0 {
		baseDelay = 25 * time.Millisecond
	}

	go func() {
		defer func() {
			o.mu.Lock()
			if o.conversationResyncs[key] == entry {
				delete(o.conversationResyncs, key)
			}
			o.mu.Unlock()
		}()

		for {
			deadline := time.Now().Add(conversationResyncMaxBudget)
			delay := baseDelay
			for {
				if o.isClosed() {
					return
				}
				attemptCtx, cancel := context.WithTimeout(context.Background(), conversationResyncAttemptTimeout)
				err := o.projector.PublishConversationUpdatedContext(attemptCtx, ownerUserID, conversationID)
				cancel()
				if err == nil {
					break
				}
				if errors.Is(err, ErrContextPublishUnsupported) {
					// Legacy non-context publisher: invoke on this background goroutine (never HTTP caller).
					o.projector.PublishConversationUpdated(ownerUserID, conversationID)
					break
				}
				if time.Now().After(deadline) {
					if o.host != nil && o.host.Logger() != nil {
						o.host.Logger().Warn("Bounded async conversation resync exhausted retry budget",
							mlog.String("thread_id", conversationID),
							mlog.Err(err),
						)
					}
					break
				}
				timer := time.NewTimer(delay)
				<-timer.C
				delay = min(delay*2, time.Second)
			}

			o.mu.Lock()
			if o.closed || !entry.dirty {
				entry.inFlight = false
				o.mu.Unlock()
				return
			}
			entry.dirty = false
			o.mu.Unlock()
		}
	}()
}

// RespondToolCallsForPost maps Agents 2.x POST /post/{postId}/tool_call payloads (including Mobile QuestionCard
// tool_answers: { [toolId]: { selected, custom } }) into runner-compatible RespondRuntimeRequest calls.
func (o *Orchestrator) RespondToolCallsForPost(
	rctx request.CTX,
	responsePostID string,
	acceptedToolIDs []string,
	toolAnswers map[string]ToolAnswerInput,
) error {
	masterCtx := store.RequestContextWithMaster(rctx)
	run, err := o.store.GetRunByResponsePostID(masterCtx, responsePostID)
	if err != nil {
		return err
	}
	reqs, err := o.store.ListRequestsByRun(masterCtx, run.Id)
	if err != nil {
		return err
	}

	var firstErr error
	for _, req := range reqs {
		if req.Status != model.AgentRuntimeRequestStatusPending && !req.IsDeliveryPending() {
			continue
		}
		matchID := req.NativeRequestId
		if matchID == "" {
			matchID = req.Id
		}

		desiredStatus := model.AgentRuntimeRequestStatusRejected
		desiredResponse := json.RawMessage(`{"approved":false}`)
		if raw, matched := buildRunnerUserInputResponseFromMap(req.Payload, matchID, req.Id, toolAnswers); matched {
			desiredStatus = model.AgentRuntimeRequestStatusAnswered
			desiredResponse = raw
		} else if slices.Contains(acceptedToolIDs, matchID) || slices.Contains(acceptedToolIDs, req.Id) {
			desiredStatus = model.AgentRuntimeRequestStatusApproved
			desiredResponse = json.RawMessage(`{"approved":true}`)
		}

		// For an already-committed undelivered decision (e.g., Web Accept committed {"decision":"accept"}
		// before disconnect), retry the stored canonical response unchanged whenever the compat
		// submission agrees on status, instead of rebuilding {"approved":true} and tripping conflict.
		if req.IsDeliveryPending() {
			if req.Status == desiredStatus {
				if desiredStatus != model.AgentRuntimeRequestStatusAnswered || jsonBytesEqualCanonical(req.Response, desiredResponse) {
					desiredResponse = req.Response
				}
			}
			if _, respErr := o.RespondRuntimeRequest(masterCtx, req.Id, desiredStatus, desiredResponse); respErr != nil && firstErr == nil {
				firstErr = respErr
			}
			continue
		}

		if _, respErr := o.RespondRuntimeRequest(masterCtx, req.Id, desiredStatus, desiredResponse); respErr != nil && firstErr == nil {
			firstErr = respErr
		}
	}
	return firstErr
}

func combineToolAnswer(ans ToolAnswerInput) []string {
	combined := make([]string, 0, len(ans.Selected)+1)
	for _, s := range ans.Selected {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			combined = append(combined, trimmed)
		}
	}
	if custom := strings.TrimSpace(ans.Custom); custom != "" {
		combined = append(combined, custom)
	}
	return combined
}

// buildRunnerUserInputResponseFromMap maps per-question Mobile tool_answers strictly to their own
// question.id without ever duplicating questions[0]'s answer onto other unanswered questions.
func buildRunnerUserInputResponseFromMap(
	reqPayload json.RawMessage,
	matchID string,
	reqID string,
	toolAnswers map[string]ToolAnswerInput,
) (json.RawMessage, bool) {
	if len(toolAnswers) == 0 {
		return nil, false
	}

	var parsed struct {
		Questions []UserInputQuestion `json:"questions"`
	}
	_ = json.Unmarshal(reqPayload, &parsed)

	// Multi-question request: match ONLY explicit per-question keys (matchID:q.ID, reqID:q.ID, or q.ID).
	if len(parsed.Questions) > 1 {
		answersByQuestion := make(map[string]map[string][]string)
		for idx, q := range parsed.Questions {
			qKey := q.ID
			if qKey == "" {
				qKey = fmt.Sprintf("q%d", idx)
			}
			var ans ToolAnswerInput
			var ok bool
			for _, candidate := range []string{matchID + ":" + qKey, reqID + ":" + qKey, qKey} {
				if v, found := toolAnswers[candidate]; found {
					ans = v
					ok = true
					break
				}
			}
			if ok && q.ID != "" {
				answersByQuestion[q.ID] = map[string][]string{"answers": combineToolAnswer(ans)}
			}
		}
		if len(answersByQuestion) == 0 {
			return nil, false
		}
		raw, _ := json.Marshal(map[string]any{"answers": answersByQuestion})
		return raw, true
	}

	// Single-question (or flat) request: match matchID, reqID, or the single question's ID.
	var ans ToolAnswerInput
	var matched bool
	candidates := []string{matchID, reqID}
	if len(parsed.Questions) == 1 && parsed.Questions[0].ID != "" {
		qID := parsed.Questions[0].ID
		candidates = append(candidates, matchID+":"+qID, reqID+":"+qID, qID)
	}
	for _, key := range candidates {
		if v, ok := toolAnswers[key]; ok {
			ans = v
			matched = true
			break
		}
	}
	if !matched {
		return nil, false
	}
	return buildRunnerUserInputResponse(reqPayload, ans), true
}

// buildRunnerUserInputResponse translates a single Mobile QuestionCard {selected, custom} into
// Codex/Slice-3 `answers: { [questions[0].id]: { answers: [...] } }` plus `selected`/`custom`.
func buildRunnerUserInputResponse(reqPayload json.RawMessage, ans ToolAnswerInput) json.RawMessage {
	combined := combineToolAnswer(ans)

	var parsed struct {
		Questions []UserInputQuestion `json:"questions"`
	}
	_ = json.Unmarshal(reqPayload, &parsed)

	body := map[string]any{
		"selected": ans.Selected,
		"custom":   ans.Custom,
	}
	if len(parsed.Questions) == 1 && parsed.Questions[0].ID != "" {
		body["answers"] = map[string]map[string][]string{
			parsed.Questions[0].ID: {"answers": combined},
		}
	}
	raw, _ := json.Marshal(body)
	return raw
}

// --- Agents 2.x Compatibility Queries ---

func (o *Orchestrator) GetAIBotsResponse(rctx request.CTX, userID string) (*AIBotsResponse, error) {
	bot, err := o.EnsureSystemAgentBot(rctx)
	if err != nil {
		return nil, err
	}
	dmChannelID := ""
	if userID != "" {
		if dm, chErr := o.host.GetOrCreateDirectChannel(rctx, userID, bot.UserId); chErr == nil && dm != nil {
			dmChannelID = dm.Id
		}
	}
	return &AIBotsResponse{
		Bots: []LLMBotDTO{
			{
				ID:                 bot.UserId,
				DisplayName:        bot.DisplayName,
				Username:           bot.Username,
				LastIconUpdate:     bot.LastIconUpdate,
				DMChannelID:        dmChannelID,
				ChannelAccessLevel: 0,
				ChannelIDs:         []string{},
				UserAccessLevel:    0,
				UserIDs:            []string{},
				TeamIDs:            []string{},
				IsDefault:          true,
			},
		},
		SearchEnabled:    false,
		AllowUnsafeLinks: false,
	}, nil
}

func (o *Orchestrator) filterDisplayTextForPost(rctx request.CTX, basePost *model.Post, text string) string {
	if text == "" || basePost == nil {
		return text
	}
	df, ok := o.host.(DisplayPostFilter)
	if !ok {
		return text
	}
	candidate := basePost.Clone()
	candidate.Message = text
	filtered := df.FilterPostForDisplay(rctx, candidate)
	if filtered == nil {
		return ""
	}
	return filtered.Message
}

// resolveDisplayThreadTitleAndPreview resolves the display-safe title and root-post preview for a
// thread by running the root post through MessagesWillBeConsumed (via host.GetPost) and failing
// closed unconditionally whenever the display root post cannot be read or is empty without a
// successful raw master read confirming the underlying root post itself is empty (Round 25 Major #3).
func (o *Orchestrator) resolveDisplayThreadTitleAndPreview(rctx request.CTX, th *model.AgentThread) (string, string) {
	if th.RootPostId == "" {
		return th.Title, th.Title
	}

	rootPost, pErr := o.host.GetPost(rctx, th.RootPostId)
	if pErr != nil || rootPost == nil {
		// Fail closed whenever the display root post cannot be read (including when both
		// display and raw master reads fail transiently) so an unredacted prompt-derived
		// thread.Title is never disclosed.
		return "", ""
	}

	rawRoot, rawErr := o.getPostMasterRaw(rctx, th.RootPostId)
	if rootPost.Message == "" {
		// Only fall back to a filtered title when the raw master read explicitly proves the
		// underlying root post itself was empty (e.g. an attachment-only post). If the raw
		// master read failed or returned non-empty text, fail closed UNCONDITIONALLY
		// (regardless of whether a title filter mutates thread.Title).
		if rawErr == nil && rawRoot != nil && rawRoot.Message == "" {
			title := th.Title
			if title != "" {
				title = o.filterDisplayTextForPost(rctx, rawRoot, title)
			}
			return title, title
		}
		return "", ""
	}

	filterBase := rawRoot
	if filterBase == nil {
		filterBase = rootPost
	}
	title := th.Title
	if title != "" {
		title = o.filterDisplayTextForPost(rctx, filterBase, title)
	}
	return title, rootPost.Message
}

func isConfirmedTerminalResponsePost(post *model.Post) bool {
	if post == nil {
		return false
	}
	statusStr, _ := post.GetProp("harness_status").(string)
	return model.AgentRunStatus(statusStr).IsTerminal()
}

func isRunPostRepairPending(run *model.AgentRun) bool {
	if run == nil {
		return false
	}
	if run.PostRepairPending {
		return true
	}
	_, _, _, pending := model.DecodePostRepairMeta(run.ErrorCode)
	return pending
}

func (o *Orchestrator) GetAIThreads(rctx request.CTX, ownerUserID string) ([]RawAIThread, error) {
	archived := false
	threads, err := o.store.ListThreadsByOwner(rctx, ownerUserID, model.AgentThreadListOptions{
		Archived: &archived,
		Page:     0,
		PerPage:  200,
	})
	if err != nil {
		return nil, err
	}
	out := make([]RawAIThread, 0, len(threads))
	for _, th := range threads {
		title, msg := o.resolveDisplayThreadTitleAndPreview(rctx, th)
		replyCount, _ := o.host.GetReplyCount(rctx, th.RootPostId)
		out = append(out, RawAIThread{
			ID:         th.Id,
			RootPostID: th.RootPostId,
			ChannelID:  th.ChannelId,
			BotID:      th.BotUserId,
			Title:      title,
			Message:    msg,
			ReplyCount: replyCount,
			UpdateAt:   th.UpdateAt,
		})
	}
	return out, nil
}

func (o *Orchestrator) GetConversation(rctx request.CTX, threadID string) (*ConversationResponse, error) {
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}
	runs, err := o.store.ListRunsByThread(rctx, threadID, 0)
	if err != nil {
		return nil, err
	}

	displayThread := *thread
	displayThread.Title, _ = o.resolveDisplayThreadTitleAndPreview(rctx, thread)

	itemsByRun := make(map[string][]*model.AgentTurnItem, len(runs))
	requestsByRun := make(map[string][]*model.AgentRuntimeRequest, len(runs))
	postMessages := make(map[string]string, len(runs)*2)

	for _, run := range runs {
		if items, iErr := o.store.ListTurnItemsByRun(rctx, run.Id); iErr == nil {
			itemsByRun[run.Id] = items
		}
		if reqs, rErr := o.store.ListRequestsByRun(rctx, run.Id); rErr == nil {
			requestsByRun[run.Id] = reqs
		}
		if run.TriggerPostId != "" {
			if p, pErr := o.host.GetPost(rctx, run.TriggerPostId); pErr == nil && p != nil {
				postMessages[run.TriggerPostId] = p.Message
			}
		}

		var respPost *model.Post
		var rawRespPost *model.Post
		var rawRespErr error
		respAccessible := true
		if run.ResponsePostId != "" {
			if p, pErr := o.host.GetPost(rctx, run.ResponsePostId); pErr == nil && p != nil && p.DeleteAt == 0 {
				respPost = p
				rawRespPost, rawRespErr = o.getPostMasterRaw(rctx, run.ResponsePostId)
				if (rawRespErr != nil && isStoreNotFound(rawRespErr)) || (rawRespPost != nil && rawRespPost.DeleteAt != 0) {
					// Authoritative master read proves the response post was deleted after the
					// earlier display read: suppress ALL response text, snapshots, and turn items
					// (Round 26 Major #1).
					respAccessible = false
				}
			} else {
				// Response post is deleted, forbidden, or suppressed: do not leak text turn items
				// or live stream snapshots for an inaccessible post.
				respAccessible = false
			}
		}

		// Collect persisted AgentTurnItemKindText items and strip raw text items from itemsByRun
		// so we select ONE authoritative raw response text first, filter it ONCE through
		// MessagesWillBeConsumed, and use that single filtered result for BOTH round and turn
		// (never letting an older unredacted text item resurrect redacted text) (Round 24 Major #2).
		var rawItemTextBuf strings.Builder
		var firstTextItem *model.AgentTurnItem
		if runItems := itemsByRun[run.Id]; len(runItems) > 0 {
			nonTextItems := make([]*model.AgentTurnItem, 0, len(runItems))
			for _, item := range runItems {
				if item != nil && item.Kind == model.AgentTurnItemKindText {
					if firstTextItem == nil {
						firstTextItem = item
					}
					var payload struct {
						Text string `json:"text"`
					}
					_ = json.Unmarshal(item.Payload, &payload)
					if payload.Text != "" {
						rawItemTextBuf.WriteString(payload.Text)
					}
					continue
				}
				nonTextItems = append(nonTextItems, item)
			}
			itemsByRun[run.Id] = nonTextItems
		}

		if !respAccessible {
			// Suppress ALL persisted items, runtime requests, and response post text when the
			// response post is inaccessible or deleted on master (Round 27 Major #1).
			delete(itemsByRun, run.Id)
			delete(requestsByRun, run.Id)
			if run.ResponsePostId != "" {
				delete(postMessages, run.ResponsePostId)
			}
			continue
		}

		var snap *RunStreamSnapshot
		if o.runnerRouter != nil && run.Status.IsActive() && run.Status != model.AgentRunStatusQueued {
			if s, ok := o.getRunStreamSnapshotForEnv(rctx.Context(), store.RequestContextWithMaster(rctx), thread.EnvironmentId, run.Id); ok && s != nil {
				snap = s
				if snap.ReasoningText != "" {
					hasReasoning := false
					for _, item := range itemsByRun[run.Id] {
						if item != nil && item.Kind == model.AgentTurnItemKindReasoning {
							hasReasoning = true
							break
						}
					}
					if !hasReasoning {
						if rawReasoning, mErr := json.Marshal(map[string]string{"text": snap.ReasoningText}); mErr == nil {
							itemsByRun[run.Id] = append(itemsByRun[run.Id], &model.AgentTurnItem{
								RunId:   run.Id,
								Kind:    model.AgentTurnItemKindReasoning,
								Status:  model.AgentTurnItemStatusRunning,
								Payload: rawReasoning,
							})
						}
					}
				}
			}
		}

		// Select the single authoritative raw response text before display filtering (Round 26 Majors #1-#4):
		//   1. Start with persisted text turn items (if any).
		//   2. A confirmed terminal response post (isConfirmedTerminalResponsePost) is UNCONDITIONALLY
		//      decisive — regardless of run.Status (which updates after the terminal post write) and
		//      including empty "" text — so neither older draft items nor live snapshots can override it.
		//   3. For non-terminal/unconfirmed posts:
		//      - If there are no text items, use the response post.
		//      - While active in clustered mode OR while PostRepairPending is set, prefer raw master
		//        Posts.Message when strictly longer than older text items (so a checkpoint containing
		//        CLEAR_ALL is never bypassed during active streaming or pending post repair).
		//      - Preserve single-node (runnerRouter == nil) precedence for ordinary non-repair runs.
		//      - If GetPostMasterRaw failed while display respPost.Message == "", fail closed on the post.
		//   4. Unless a confirmed terminal post already won, prefer active live snapshot FullText when
		//      strictly longer than the selected raw candidate.
		type textSource uint8
		const (
			textSourceNone textSource = iota
			textSourceItems
			textSourcePost
			textSourceSnapshot
		)
		authSource := textSourceNone
		authRawText := rawItemTextBuf.String()
		if authRawText != "" {
			authSource = textSourceItems
		}
		terminalPostAuthoritative := false
		if run.ResponsePostId != "" && respPost != nil {
			if rawRespErr == nil && rawRespPost != nil {
				switch {
				case isConfirmedTerminalResponsePost(rawRespPost):
					authRawText = rawRespPost.Message
					authSource = textSourcePost
					terminalPostAuthoritative = true
				case authSource == textSourceNone:
					authRawText = rawRespPost.Message
					authSource = textSourcePost
				case ((o.runnerRouter != nil && run.Status.IsActive()) || isRunPostRepairPending(run)) && len(rawRespPost.Message) > len(authRawText):
					authRawText = rawRespPost.Message
					authSource = textSourcePost
				}
			} else if respPost.Message == "" {
				// Raw master read failed while display post is empty: fail closed rather than
				// letting an older text turn item resurrect text that MessagesWillBeConsumed cleared.
				authRawText = ""
				authSource = textSourcePost
				if isConfirmedTerminalResponsePost(respPost) {
					terminalPostAuthoritative = true
				}
			} else if isConfirmedTerminalResponsePost(respPost) {
				authRawText = respPost.Message
				authSource = textSourcePost
				terminalPostAuthoritative = true
			} else if authSource == textSourceNone {
				authRawText = respPost.Message
				authSource = textSourcePost
			}
		}
		if !terminalPostAuthoritative && snap != nil && snap.FullText != "" && run.ResponsePostId != "" {
			if len(snap.FullText) > len(authRawText) {
				authRawText = snap.FullText
				authSource = textSourceSnapshot
			}
		}

		// Filter the single authoritative raw text ONCE, bound strictly to the EXACT winning
		// post revision (never substituting a stale earlier GetPost display string when rawRespPost
		// or a live snapshot won selection, and NEVER leaking unfiltered master bytes on a host
		// implementing RawPostReader without DisplayPostFilter) (Round 25 Major #1 & Round 26 Major #4).
		var filteredText string
		if authSource != textSourceNone {
			_, hasFilter := o.host.(DisplayPostFilter)
			_, hasRawReader := o.host.(RawPostReader)
			if rawRespErr == nil && rawRespPost != nil {
				switch {
				case hasFilter:
					filteredText = o.filterDisplayTextForPost(rctx, rawRespPost, authRawText)
				case hasRawReader:
					// Host separates raw master reads from display-filtered GetPost reads but lacks
					// DisplayPostFilter: only return display-authorized GetPost text matching the
					// winning raw revision; otherwise re-verify via GetPost or fail closed ("").
					if authSource == textSourcePost {
						if respPost != nil && respPost.UpdateAt == rawRespPost.UpdateAt {
							filteredText = respPost.Message
						} else if freshDisp, fErr := o.host.GetPost(rctx, run.ResponsePostId); fErr == nil && freshDisp != nil && freshDisp.DeleteAt == 0 && freshDisp.UpdateAt == rawRespPost.UpdateAt {
							filteredText = freshDisp.Message
						}
					}
				default:
					filteredText = authRawText
				}
			} else if authSource == textSourcePost {
				if respPost != nil {
					filteredText = respPost.Message
				}
			} else if authRawText != "" {
				if hasFilter || !hasRawReader {
					filterBase := respPost
					if filterBase == nil {
						filterBase = &model.Post{
							Id:        run.Id,
							ChannelId: thread.ChannelId,
							RootId:    thread.RootPostId,
							UserId:    thread.BotUserId,
							Type:      model.PostTypeLLMBot,
						}
					}
					filteredText = o.filterDisplayTextForPost(rctx, filterBase, authRawText)
				}
			}
		}

		// Apply that single filtered result authoritatively for BOTH round and turn.
		if run.ResponsePostId != "" {
			postMessages[run.ResponsePostId] = filteredText
		} else if filteredText != "" && firstTextItem != nil {
			if rawPayload, mErr := json.Marshal(map[string]string{"text": filteredText}); mErr == nil {
				cp := *firstTextItem
				cp.Payload = rawPayload
				itemsByRun[run.Id] = append(itemsByRun[run.Id], &cp)
			}
		}
	}

	return BuildConversationResponse(&displayThread, runs, itemsByRun, requestsByRun, postMessages), nil
}

// --- RunnerGateway Callbacks ---

func (o *Orchestrator) onRunnerReady(ctx context.Context, envID string, connGen uint64, activeRunIDs map[string]struct{}) {
	o.onRunnerReadyWithInfo(ctx, envID, connGen, activeRunIDs, false, false)
}

func (o *Orchestrator) onRunnerReadyWithInfo(_ context.Context, envID string, connGen uint64, activeRunIDs map[string]struct{}, advertisedActiveRunsComplete bool, reconcileEligible bool) {
	if o.providerAuth != nil {
		o.providerAuth.invalidateEnv(envID, connGen)
	}
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))

	// Phase 1: Reconcile ALL persistent queued runs from Postgres (including after server restart)
	// and in-memory tracked runs for envID BEFORE dispatching any thread.
	// Only clear dispatchedRuns entries from OLDER connections (dispatchedGen < connGen) that are
	// not present in activeRunIDs, so fresh turns sent on connGen are never cleared or double-dispatched.
	dbQueuedRuns, err := o.store.ListQueuedRunsByEnvironment(masterCtx, envID)
	if err != nil {
		o.host.Logger().Warn("Failed to list persisted queued runs on runner.hello",
			mlog.String("env_id", envID),
			mlog.Err(err),
		)
	}

	// Register ALL advertised active runs in dispatchedRuns FIRST, and ONLY THEN update
	// incompleteHelloGen / helloCompletedGen atomically under the per-environment lifecycle mutex
	// (matching registerConn and queued cancel) so a concurrent stop can NEVER observe
	// incompleteHelloGen or helloCompletedGen before activeRunIDs are recorded (Major #5).
	helloStartVer := make(map[string]uint64, len(activeRunIDs))
	registerHelloState := func(curGen uint64) (bool, error) {
		if o.gateway != nil && curGen != connGen {
			return false, nil
		}
		o.mu.Lock()
		for runID := range activeRunIDs {
			if prev, ok := o.dispatchedRuns[runID]; !ok || connGen > prev {
				o.dispatchedRuns[runID] = connGen
			}
			next := o.nextReplaySeq.Add(1)
			o.pendingReplayVersion[runID] = next
			helloStartVer[runID] = next
		}
		if o.helloAcceptedGen[envID] < connGen {
			o.helloAcceptedGen[envID] = connGen
		}
		if advertisedActiveRunsComplete {
			if cur, ok := o.incompleteHelloGen[envID]; ok && cur <= connGen {
				delete(o.incompleteHelloGen, envID)
			}
			if reconcileEligible && o.helloCompletedGen[envID] < connGen {
				o.helloCompletedGen[envID] = connGen
			}
		} else if o.incompleteHelloGen[envID] < connGen {
			o.incompleteHelloGen[envID] = connGen
		}
		o.mu.Unlock()
		return true, nil
	}
	if o.gateway != nil {
		_, _ = o.gateway.WithEnvConnGen(envID, registerHelloState)
	} else {
		_, _ = registerHelloState(connGen)
	}

	// Track resumed active runs, replay any per-request undelivered decisions (even if a sibling
	// request is pending), and — ONLY when reconcileEligible == true — reconcile executing runs
	// omitted from active_runs using a FOR UPDATE ownership-fenced SQL transaction.
	dbActiveRuns, actErr := o.store.ListActiveRunsByEnvironment(masterCtx, envID, true)
	if actErr != nil {
		o.host.Logger().Warn("Failed to list persisted active runs on runner.hello",
			mlog.String("env_id", envID),
			mlog.Err(actErr),
		)
	}
	reconciledThreads := make([]string, 0)
	reconciledThreadSet := make(map[string]struct{})
	replayedRunIDs := make(map[string]struct{}, len(activeRunIDs))
	failedThreadLookupRunIDs := make(map[string]struct{})
	for _, run := range dbActiveRuns {
		if run == nil {
			continue
		}
		if run.Status == model.AgentRunStatusQueued {
			continue
		}
		if _, activeOnRunner := activeRunIDs[run.Id]; activeOnRunner {
			th, thErr := o.store.GetThread(masterCtx, run.AgentThreadId)
			if thErr == nil && th != nil && th.EnvironmentId == envID {
				o.trackRun(envID, RunProjectionMeta{
					RunID:          run.Id,
					ThreadID:       th.Id,
					OwnerUserID:    th.OwnerUserId,
					ResponsePostID: run.ResponsePostId,
				})
				replayedRunIDs[run.Id] = struct{}{}
				o.replayUndeliveredRequestsForRun(masterCtx, envID, connGen, th, run)
			} else if thErr != nil && !isStoreNotFound(thErr) {
				// Keep pendingReplayVersion armed so the next heartbeat retries this run.
				failedThreadLookupRunIDs[run.Id] = struct{}{}
			}
			continue
		}
		if !reconcileEligible {
			// Either an older runner without active_runs_complete or a transient GetRun lookup
			// error during hello validation: never finalize an omitted executing run.
			continue
		}
		if o.gateway != nil && o.gateway.CurrentConnGen(envID) != connGen {
			break
		}
		if env, envErr := o.store.GetEnvironment(masterCtx, envID); envErr != nil {
			break
		} else if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
			break
		}
		o.mu.Lock()
		prevGen := o.dispatchedRuns[run.Id]
		o.mu.Unlock()
		if prevGen >= connGen {
			continue
		}
		thread, thErr := o.store.GetThread(masterCtx, run.AgentThreadId)
		if thErr != nil || thread == nil || thread.EnvironmentId != envID {
			continue
		}
		reconciled, finErr := o.reconcileOrphanedRun(masterCtx, envID, connGen, thread, run)
		if finErr != nil {
			o.host.Logger().Warn("Failed to reconcile orphaned executing run on runner.hello",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.Err(finErr),
			)
			continue
		}
		if !reconciled {
			continue
		}
		if _, seen := reconciledThreadSet[thread.Id]; !seen {
			reconciledThreadSet[thread.Id] = struct{}{}
			reconciledThreads = append(reconciledThreads, thread.Id)
		}
	}
	// If ListActiveRunsByEnvironment succeeded, clear our initial hello retry arming for any
	// advertised run that did not need a replay (e.g., already terminal or queued) unless its
	// thread lookup transiently failed or a concurrent interactive path bumped its version.
	if actErr == nil {
		for runID, startVer := range helloStartVer {
			if _, ran := replayedRunIDs[runID]; ran {
				continue
			}
			if _, failed := failedThreadLookupRunIDs[runID]; failed {
				continue
			}
			o.clearPendingReplayRetryIfUnchanged(runID, startVer)
		}
	}
	o.repairPendingOrphanPosts(masterCtx)

	candidateOrder := make([]string, 0, len(dbQueuedRuns))
	candidateSeen := make(map[string]struct{}, len(dbQueuedRuns))
	dbRunByID := make(map[string]*model.AgentRun, len(dbQueuedRuns))
	for _, r := range dbQueuedRuns {
		dbRunByID[r.Id] = r
		if _, exists := candidateSeen[r.Id]; !exists {
			candidateSeen[r.Id] = struct{}{}
			candidateOrder = append(candidateOrder, r.Id)
		}
	}

	o.mu.Lock()
	for runID := range o.activeEnvRuns[envID] {
		if _, exists := candidateSeen[runID]; !exists {
			candidateSeen[runID] = struct{}{}
			candidateOrder = append(candidateOrder, runID)
		}
	}
	for runID := range o.queuedRunPrompt {
		if _, exists := candidateSeen[runID]; !exists {
			candidateSeen[runID] = struct{}{}
			candidateOrder = append(candidateOrder, runID)
		}
	}
	o.mu.Unlock()

	affectedThreads := make([]string, 0, len(reconciledThreads))
	affectedThreadSet := make(map[string]struct{}, len(reconciledThreads))
	for _, threadID := range reconciledThreads {
		affectedThreadSet[threadID] = struct{}{}
		affectedThreads = append(affectedThreads, threadID)
	}
	staleQueuedRunIDs := make([]string, 0)

	for _, runID := range candidateOrder {
		run := dbRunByID[runID]
		if run == nil {
			var getErr error
			run, getErr = o.store.GetRun(masterCtx, runID)
			if getErr != nil || run == nil {
				continue
			}
		}
		if run.Status != model.AgentRunStatusQueued {
			continue
		}
		thread, thErr := o.store.GetThread(masterCtx, run.AgentThreadId)
		if thErr != nil {
			if !isStoreNotFound(thErr) {
				o.scheduleQueuedDrain(run.AgentThreadId, 50*time.Millisecond)
			}
			continue
		}
		if thread.EnvironmentId != envID || thread.ArchivedAt != 0 || thread.DeleteAt != 0 {
			continue
		}

		// Ensure persisted queued runs recovered after restart are tracked in-memory.
		o.trackRun(envID, RunProjectionMeta{
			RunID:          run.Id,
			ThreadID:       thread.Id,
			OwnerUserID:    thread.OwnerUserId,
			ResponsePostID: run.ResponsePostId,
		})

		verifiedInventory := advertisedActiveRunsComplete && reconcileEligible
		if verifiedInventory {
			if _, activeOnRunner := activeRunIDs[run.Id]; !activeOnRunner {
				staleQueuedRunIDs = append(staleQueuedRunIDs, run.Id)
			}
		}
		if _, seen := affectedThreadSet[thread.Id]; !seen {
			affectedThreadSet[thread.Id] = struct{}{}
			affectedThreads = append(affectedThreads, thread.Id)
		}
	}

	// Gate clearing prior dispatchedRuns entries strictly on a verified authoritative hello
	// inventory (advertisedActiveRunsComplete && reconcileEligible) so neither a legacy incomplete
	// hello nor a transient GetRun error during hello can clear dispatch uncertainty or trigger
	// duplicate server.start_turn dispatch for an executing queued run (Major #2).
	if advertisedActiveRunsComplete && reconcileEligible {
		o.mu.Lock()
		for _, runID := range staleQueuedRunIDs {
			if prevGen, ok := o.dispatchedRuns[runID]; ok && prevGen < connGen {
				delete(o.dispatchedRuns, runID)
			}
		}
		o.mu.Unlock()
	}

	// Phase 2: Drain affected threads once — EXCEPT when a modern complete hello failed active_runs
	// verification (advertisedActiveRunsComplete && !reconcileEligible), in which case even a cold
	// pod has an unverified active_runs set and must not re-dispatch potentially executing turns.
	if !(advertisedActiveRunsComplete && !reconcileEligible) {
		for _, threadID := range affectedThreads {
			o.tryDispatchNextQueued(masterCtx, threadID)
		}
	}
}

func (o *Orchestrator) onRunnerDisconnect(_ context.Context, envID string, connGen uint64) {
	if o.providerAuth != nil {
		o.providerAuth.invalidateEnvGen(envID, connGen)
	}
	o.mu.Lock()
	if gen, ok := o.incompleteHelloGen[envID]; ok && gen <= connGen {
		delete(o.incompleteHelloGen, envID)
	}
	if gen, ok := o.helloCompletedGen[envID]; ok && gen <= connGen {
		delete(o.helloCompletedGen, envID)
	}
	// Retain dispatchedRuns[runID] for queued runs across socket disconnects so single-node
	// cancel paths cannot unilaterally mark a previously dispatched queued run interrupted while
	// the runner is still executing it during the reconnect grace period; stale entries are
	// cleared only when a replacement runner.hello confirms absence or the run finishes (Major #1).
	o.mu.Unlock()
}

// verifiedInterruptGenForRun returns the current live connection generation for envID ONLY if
// that exact generation has verified ownership of runID (dispatched on connGen, claimed in
// runner.hello.active_runs / heartbeat.active_run_ids, or observed via an authenticated runner
// event on connGen). Returns 0 when offline or when a replacement socket has not yet verified
// ownership of runID so live interrupt_turn is NEVER written to an unverified socket (Major #3).
func (o *Orchestrator) verifiedInterruptGenForRun(envID string, _ *model.AgentRun, runID string) uint64 {
	if o.gateway == nil || envID == "" || runID == "" {
		return 0
	}
	connGen := o.gateway.CurrentConnGen(envID)
	if connGen == 0 {
		return 0
	}
	o.mu.Lock()
	dispatchedGen := o.dispatchedRuns[runID]
	o.mu.Unlock()
	if dispatchedGen == connGen {
		return connGen
	}
	return 0
}

func (o *Orchestrator) checkSingleNodeQueuedCancel(envID, runID string) (fencedGen uint64, canCancelLocally bool, err error) {
	if o.gateway == nil {
		if o.isRunDispatched(runID) {
			return 0, false, ErrRunnerNotConnected
		}
		return 0, true, nil
	}
	connGen := o.gateway.CurrentConnGen(envID)
	o.mu.Lock()
	dispatchedGen, wasDispatched := o.dispatchedRuns[runID]
	helloReady := connGen > 0 && o.helloCompletedGen[envID] == connGen
	o.mu.Unlock()

	if wasDispatched {
		// A previously dispatched queued run can ONLY be interrupted on the exact connection
		// generation that owns its dispatch record (or claimed it in hello.active_runs).
		// If disconnected (connGen == 0) or a newer unverified replacement socket registered
		// (dispatchedGen != connGen), reject with ErrRunnerNotConnected without writing
		// interrupt_turn to the unverified socket and without local fallback (Major #3).
		if connGen == 0 || dispatchedGen != connGen {
			return 0, false, ErrRunnerNotConnected
		}
		return connGen, false, nil
	}
	if connGen == 0 {
		return 0, true, nil
	}
	if !helloReady {
		// Any connected runner whose hello inventory is incomplete or unverified (including legacy
		// runners without active_runs_complete or transient GetRun failure during hello) must NEVER
		// allow a DB-only local queued cancel without proof the runner did not resume it (Major #5).
		return 0, false, ErrRunnerNotConnected
	}
	return connGen, true, nil
}

func (o *Orchestrator) isIncompleteHelloGen(envID string, connGen uint64) bool {
	if envID == "" || connGen == 0 {
		return false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.incompleteHelloGen[envID] == connGen
}

func (o *Orchestrator) isHelloCompletedForCurrentConn(envID string) bool {
	if o.gateway == nil || envID == "" {
		return false
	}
	connGen := o.gateway.CurrentConnGen(envID)
	if connGen == 0 {
		return false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.helloCompletedGen[envID] == connGen
}

func (o *Orchestrator) onRunnerHeartbeat(_ context.Context, _ string, _ *RunnerHeartbeatPayload) {
	// Heartbeat timestamp persistence is handled by RunnerGateway.
}

func (o *Orchestrator) markPendingReplayRetry(runID string) uint64 {
	if runID == "" {
		return 0
	}
	// Allocate from an orchestrator-wide monotonic atomic sequence so deleting an entry on
	// completion can NEVER cause a subsequent markPendingReplayRetry to reuse an earlier version
	// number (preventing version-1 ABA erasure by a paused older scan).
	next := o.nextReplaySeq.Add(1)
	o.mu.Lock()
	o.pendingReplayVersion[runID] = next
	o.mu.Unlock()
	return next
}

func (o *Orchestrator) currentPendingReplayVersion(runID string) uint64 {
	if runID == "" {
		return 0
	}
	o.mu.Lock()
	ver := o.pendingReplayVersion[runID]
	o.mu.Unlock()
	return ver
}

func (o *Orchestrator) clearPendingReplayRetryIfUnchanged(runID string, expectedVer uint64) {
	if runID == "" || expectedVer == 0 {
		return
	}
	o.mu.Lock()
	if o.pendingReplayVersion[runID] == expectedVer {
		delete(o.pendingReplayVersion, runID)
	}
	o.mu.Unlock()
}

func (o *Orchestrator) clearPendingReplayRetry(runID string) {
	if runID == "" {
		return
	}
	o.mu.Lock()
	delete(o.pendingReplayVersion, runID)
	o.mu.Unlock()
}

func (o *Orchestrator) hasPendingReplayRetry(runID string) bool {
	if runID == "" {
		return false
	}
	o.mu.Lock()
	ok := o.pendingReplayVersion[runID] > 0
	o.mu.Unlock()
	return ok
}

func (o *Orchestrator) onRunnerHeartbeatWithGen(_ context.Context, envID string, connGen uint64, hb *RunnerHeartbeatPayload) {
	if hb == nil || len(hb.ActiveRunIDs) == 0 || connGen == 0 {
		return
	}
	if o.gateway != nil && o.gateway.CurrentConnGen(envID) != connGen {
		return
	}
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
	for _, runID := range hb.ActiveRunIDs {
		runID = strings.TrimSpace(runID)
		if runID == "" {
			continue
		}
		alreadyDispatched := o.dispatchedGenForRun(envID, runID) == connGen
		if alreadyDispatched && !o.hasPendingReplayRetry(runID) {
			continue
		}
		run, err := o.store.GetRun(masterCtx, runID)
		if err != nil || run == nil || !run.Status.IsActive() {
			if err == nil && (run == nil || !run.Status.IsActive()) {
				o.clearPendingReplayRetry(runID)
			}
			continue
		}
		th, thErr := o.store.GetThread(masterCtx, run.AgentThreadId)
		if thErr != nil || th == nil || th.EnvironmentId != envID {
			continue
		}
		if o.gateway != nil && o.gateway.CurrentConnGen(envID) != connGen {
			return
		}
		if !alreadyDispatched {
			o.markRunDispatchedForEnv(envID, run.Id, connGen)
			o.trackRun(envID, RunProjectionMeta{
				RunID:          run.Id,
				ThreadID:       th.Id,
				OwnerUserID:    th.OwnerUserId,
				ResponsePostID: run.ResponsePostId,
			})
		}
		// Retry any undelivered replay_claimed/pending_delivery decisions on heartbeat too (even on
		// the same connection generation after hello) so transient ErrRunnerQueueFull or DB marker
		// failures recover automatically once the queue frees up.
		o.replayUndeliveredRequestsForRun(masterCtx, envID, connGen, th, run)
	}
}

// replayUndeliveredRequestsForRun replays every per-request undelivered decision
// (DeliveryState in pending_delivery/replay_claimed) for run, independent of whether a sibling
// request is still pending. Historical already-delivered requests are skipped, replay claims are
// CAS-fenced on (node, status, resolvedat, claim_token, response JSON), authoritative ownership
// is re-verified before writing to the socket, delivery confirmation happens ONLY after confirmed
// socket write (and is checked for errors and zero-row supersession), and normal side effects
// (including acceptForSession thread-mode promotion) run once delivery is confirmed.
func (o *Orchestrator) replayUndeliveredRequestsForRun(
	masterCtx request.CTX,
	envID string,
	connGen uint64,
	th *model.AgentThread,
	run *model.AgentRun,
) {
	if o.gateway == nil || th == nil || run == nil || !run.Status.IsActive() {
		return
	}
	o.mu.Lock()
	onReplayDone := o.onReplayRunComplete
	o.mu.Unlock()
	if onReplayDone != nil {
		defer onReplayDone(o.nodeID, run.Id)
	}
	// Snapshot the retry version BEFORE querying Postgres so any concurrent markPendingReplayRetry
	// bumped while this scan is in flight is NEVER erased when this older scan completes.
	startVer := o.currentPendingReplayVersion(run.Id)
	reqs, reqErr := o.store.ListRequestsByRun(masterCtx, run.Id)
	if reqErr != nil {
		o.markPendingReplayRetry(run.Id)
		return
	}
	hadPendingFailure := false
	for _, candidate := range reqs {
		if candidate == nil || !candidate.IsDeliveryPending() || candidate.ResolvedAt <= 0 || candidate.DeliveryClaimToken == "" {
			continue
		}
		if o.gateway.CurrentConnGen(envID) != connGen {
			return
		}
		unlockRunApproval := o.lockRun(run.Id)
		unlockReq := o.lockRequest(candidate.Id)
		locked := true
		releaseLocks := func() {
			if locked {
				locked = false
				unlockReq()
				unlockRunApproval()
			}
		}

		freshReq, gErr := o.store.GetRuntimeRequest(masterCtx, candidate.Id)
		if gErr != nil {
			o.markPendingReplayRetry(run.Id)
			hadPendingFailure = true
			releaseLocks()
			continue
		}
		if freshReq == nil || !freshReq.IsDeliveryPending() || freshReq.ResolvedAt <= 0 || freshReq.DeliveryClaimToken == "" {
			releaseLocks()
			continue
		}
		nextClaimToken := model.NewId()
		nextResolvedAt := max(model.GetMillis(), freshReq.ResolvedAt+1)
		claimedReplay, claimErr := o.store.ClaimResolvedRuntimeRequestReplay(
			masterCtx,
			freshReq.Id,
			envID,
			o.nodeID,
			o.runnerRouter != nil,
			freshReq.Status,
			freshReq.Response,
			freshReq.ResolvedAt,
			freshReq.DeliveryClaimToken,
			nextClaimToken,
			nextResolvedAt,
		)
		if claimErr != nil {
			o.markPendingReplayRetry(run.Id)
			hadPendingFailure = true
			releaseLocks()
			continue
		}
		if !claimedReplay {
			releaseLocks()
			continue
		}

		// Execute the bounded synchronous socket write AND atomically commit delivery marker,
		// sibling approvals/thread mode promotion, and reconciled run status inside a single
		// PostgreSQL FOR UPDATE transaction fenced on agentenvironments.connectednodeid == o.nodeID.
		deliveryRes, deliverCalled, _, sendErr, confirmErr := o.deliverRuntimeRequestFenced(
			masterCtx, th, connGen, freshReq, freshReq.Status, freshReq.Response, nextClaimToken, nextResolvedAt,
		)
		if !deliverCalled {
			if confirmErr != nil {
				o.markPendingReplayRetry(run.Id)
				hadPendingFailure = true
				releaseLocks()
				continue
			}
			o.host.Logger().Warn("Aborting runtime request replay write after environment ownership moved",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.String("request_id", freshReq.Id),
			)
			releaseLocks()
			return
		}
		if sendErr != nil {
			// Leave in replay_claimed (immutable, NOT confirmed delivered) and bump retry version so
			// same-connection heartbeats recover automatically once the queue frees up.
			o.markPendingReplayRetry(run.Id)
			hadPendingFailure = true
			o.host.Logger().Warn("Failed to deliver replayed runtime request decision; keeping retryable",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.String("request_id", freshReq.Id),
				mlog.Err(sendErr),
			)
			releaseLocks()
			continue
		}
		if confirmErr != nil {
			o.markPendingReplayRetry(run.Id)
			hadPendingFailure = true
			o.host.Logger().Error("Failed to confirm runtime request delivery after replay write; keeping retryable",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.String("request_id", freshReq.Id),
				mlog.Err(confirmErr),
			)
			releaseLocks()
			continue
		}
		if deliveryRes == nil || !deliveryRes.Confirmed {
			o.host.Logger().Warn("Runtime request replay delivery confirmation matched zero rows; skipping duplicate side effects",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.String("request_id", freshReq.Id),
			)
			releaseLocks()
			continue
		}
		freshReq.ResolvedAt = nextResolvedAt
		freshReq.DeliveryState = ""
		freshReq.DeliveryClaimToken = ""

		o.applyRuntimeRequestDeliveredSideEffects(th, connGen, run, freshReq, deliveryRes, releaseLocks)
		releaseLocks()
	}
	if !hadPendingFailure && startVer > 0 {
		o.clearPendingReplayRetryIfUnchanged(run.Id, startVer)
	}
}

func (o *Orchestrator) reconcileOrphanedRun(
	masterCtx request.CTX,
	envID string,
	connGen uint64,
	thread *model.AgentThread,
	run *model.AgentRun,
) (bool, error) {
	o.mu.Lock()
	onReconcileDone := o.onOrphanReconcileComplete
	o.mu.Unlock()
	if onReconcileDone != nil {
		defer onReconcileDone(o.nodeID, run.Id)
	}
	unlockThread := o.lockThread(thread.Id)
	unlockRun := o.lockRun(run.Id)

	now := model.GetMillis()
	safeMsg := sanitizeRunErrorMessage("runner_disconnected")

	// Serialize the final connGen/dispatchedRuns check AND the fenced orphan SQL transaction under
	// the gateway's per-environment lifecycle mutex (the same mutex held by registerConn) so a
	// replacement runner on the SAME pod cannot register and advertise this run between our
	// generation check and the SQL commit.
	interruptFn := func() (bool, error) {
		o.mu.Lock()
		prevGen := o.dispatchedRuns[run.Id]
		o.mu.Unlock()
		if prevGen >= connGen {
			return false, nil
		}
		return o.store.InterruptRunIfEnvNodeMatches(
			masterCtx,
			run.Id,
			envID,
			o.nodeID,
			o.runnerRouter != nil,
			model.EncodePostRepairMarker("runner_disconnected"),
			safeMsg,
			now,
		)
	}
	var (
		interrupted bool
		err         error
	)
	if o.gateway != nil {
		interrupted, err = o.gateway.WithCurrentConnGen(envID, connGen, interruptFn)
	} else {
		interrupted, err = interruptFn()
	}
	if err != nil {
		unlockRun()
		unlockThread()
		return false, err
	}
	if !interrupted {
		unlockRun()
		unlockThread()
		return false, nil
	}

	meta := RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}
	// Inspect authoritative response post and finalize conditionally on observed UpdateAt +
	// nonterminal harness_status so orphan reconciliation NEVER overwrites a winning sweep (Major #1).
	var finalText string
	const maxConflictRetries = 4
	for attempt := range maxConflictRetries {
		postMissing := false
		alreadyFinalized := false
		var existingPostMsg string
		var expectedUpdateAt int64
		if run.ResponsePostId != "" && o.host != nil {
			post, postErr := o.getPostMasterRaw(masterCtx, run.ResponsePostId)
			if postErr != nil {
				if isStoreNotFound(postErr) {
					postMissing = true
				} else {
					o.projector.DropRunStream(run.Id)
					unlockRun()
					unlockThread()
					o.scheduleOrphanPostFinalizeRetry(envID, thread, run, meta, safeMsg, 25*time.Millisecond)
					return false, postErr
				}
			} else if post == nil || post.DeleteAt != 0 {
				postMissing = true
			} else {
				existingPostMsg = post.Message
				expectedUpdateAt = post.UpdateAt
				if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
					alreadyFinalized = true
				}
			}
		}
		finalText = existingPostMsg
		if alreadyFinalized {
			// Post is already persisted terminal by a winning sweep: adopt verbatim (Major #1).
			o.projector.DropRunStream(run.Id)
			break
		}
		if postMissing {
			o.projector.DropRunStream(run.Id)
			break
		}
		var persistErr error
		finalText, persistErr = o.projector.FinalizeTerminalPostWithSnapshotIfUnmodified(masterCtx, meta, model.AgentRunStatusInterrupted, expectedUpdateAt, existingPostMsg, nil, safeMsg, "runner_disconnected")
		if persistErr == nil || isStoreNotFound(persistErr) {
			break
		}
		if errors.Is(persistErr, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
			continue
		}
		o.host.Logger().Warn("Failed to persist terminal post during orphan reconciliation; keeping durable repair marker and scheduling retry",
			mlog.String("env_id", envID),
			mlog.String("run_id", run.Id),
			mlog.Err(persistErr),
		)
		unlockRun()
		unlockThread()
		o.scheduleOrphanPostFinalizeRetry(envID, thread, run, meta, safeMsg, 25*time.Millisecond)
		return false, persistErr
	}
	marked, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, run.Id, model.EncodePostRepairMarker("runner_disconnected"), "runner_disconnected")
	if finErr != nil {
		o.host.Logger().Warn("Failed to clear durable orphan post marker after persisting terminal post",
			mlog.String("env_id", envID),
			mlog.String("run_id", run.Id),
			mlog.Err(finErr),
		)
	} else {
		o.clearPendingFinalText(run.Id)
	}
	// Gate terminal WebSocket publication strictly on the winning marker-clear CAS so a concurrent
	// peer sweep and reconcileOrphanedRun never publish duplicate terminal events.
	if finErr == nil && marked {
		o.projector.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, finalText)
	}
	o.untrackRun(envID, run.Id, thread, run)
	unlockRun()
	unlockThread()
	_ = o.store.TouchEnvironmentActivity(masterCtx, thread.EnvironmentId, now)
	return true, nil
}

func (o *Orchestrator) scheduleOrphanPostFinalizeRetry(
	envID string,
	thread *model.AgentThread,
	run *model.AgentRun,
	meta RunProjectionMeta,
	safeMsg string,
	delay time.Duration,
) {
	o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, "runner_disconnected", safeMsg, "", delay)
}

func (o *Orchestrator) scheduleOrphanPostFinalizeRetryWithReason(
	envID string,
	thread *model.AgentThread,
	run *model.AgentRun,
	meta RunProjectionMeta,
	finalReason string,
	safeMsg string,
	fallbackLocalText string,
	delay time.Duration,
) {
	if finalReason == "" {
		finalReason = "runner_disconnected"
	}
	timerKey := "orphan_post:" + run.Id
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	if prev, ok := o.drainTimers[timerKey]; ok && prev != nil {
		prev.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		o.mu.Lock()
		closed := o.closed
		if o.drainTimers[timerKey] == timer {
			delete(o.drainTimers, timerKey)
		}
		onComplete := o.onOrphanRetryComplete
		o.mu.Unlock()
		if onComplete != nil {
			defer onComplete(run.Id)
		}
		if closed {
			return
		}
		masterCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
		unlockThread := o.lockThread(thread.Id)
		unlockRun := o.lockRun(run.Id)
		freshRun, getErr := o.store.GetRun(masterCtx, run.Id)
		if getErr != nil {
			unlockRun()
			unlockThread()
			nextDelay := min(delay*2, 2*time.Second)
			o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, finalReason, safeMsg, fallbackLocalText, nextDelay)
			return
		}
		if freshRun == nil || freshRun.Status != model.AgentRunStatusInterrupted || !freshRun.PostRepairPending {
			// Another repair path (e.g. periodic sweep) already finalized this run; ensure no
			// stale live projector stream or captured local text remains.
			o.projector.DropRunStream(run.Id)
			o.clearPendingFinalText(run.Id)
			o.untrackRun(envID, run.Id, thread, run)
			unlockRun()
			unlockThread()
			return
		}
		// Inspect authoritative post state before persisting; on transient GetPost error,
		// reschedule retry instead of overwriting with empty text (Minor #12).
		alreadyFinalized := false
		postMissing := false
		var existingPostMsg string
		resolvedReason := finalErrorCodeForPendingOrphan(freshRun)
		if freshRun.ErrorCode == "" && finalReason != "" {
			resolvedReason = finalReason
		}
		resolvedMsg := freshRun.ErrorMessage
		if resolvedMsg == "" {
			resolvedMsg = safeMsg
		}
		if resolvedMsg == "" {
			resolvedMsg = sanitizeRunErrorMessage(resolvedReason)
		}
		_, _, ownerRef, _ := model.DecodePostRepairMeta(freshRun.PostRepairRawCode)
		ownerNodeID := o.resolveOwnerNodeID(ownerRef)
		repairSnap := o.pendingRepairSnapshot(run.Id)
		snapFetched := repairSnap != nil
		var finalText string
		const maxConflictRetries = 4
		for attempt := range maxConflictRetries {
			alreadyFinalized = false
			postMissing = false
			existingPostMsg = ""
			var expectedUpdateAt int64
			if run.ResponsePostId != "" && o.host != nil {
				post, postErr := o.getPostMasterRaw(masterCtx, run.ResponsePostId)
				if postErr != nil {
					if isStoreNotFound(postErr) {
						postMissing = true
					} else {
						o.projector.DropRunStream(run.Id)
						unlockRun()
						unlockThread()
						o.host.Logger().Warn("Transient error inspecting response post during orphan retry; rescheduling",
							mlog.String("env_id", envID),
							mlog.String("run_id", run.Id),
							mlog.Err(postErr),
						)
						nextDelay := min(delay*2, 2*time.Second)
						o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, finalReason, safeMsg, fallbackLocalText, nextDelay)
						return
					}
				} else if post == nil || post.DeleteAt != 0 {
					postMissing = true
				} else {
					existingPostMsg = post.Message
					expectedUpdateAt = post.UpdateAt
					if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
						alreadyFinalized = true
					}
				}
			}
			if !alreadyFinalized && !postMissing && !snapFetched {
				if ownerNodeID != "" && ownerNodeID != o.nodeID {
					ownerSnap, ownerLive, fetchErr := o.fetchRemoteOwnerDetachedSnapshot(masterCtx, ownerNodeID, thread.EnvironmentId, run.Id, resolvedReason)
					if fetchErr != nil && ownerLive {
						unlockRun()
						unlockThread()
						nextDelay := min(delay*2, 2*time.Second)
						o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, resolvedReason, resolvedMsg, fallbackLocalText, nextDelay)
						return
					}
					if ownerSnap != nil {
						repairSnap = ownerSnap
					}
				} else if localSnap := o.localWarmSnapshotForRunLocked(run.Id, ownerNodeID == o.nodeID); localSnap != nil {
					repairSnap = localSnap
				}
				snapFetched = true
			}
			finalText = existingPostMsg
			if alreadyFinalized {
				// Post is already persisted terminal: adopt verbatim (never overwrite, Majors #1 & #9).
				o.projector.DropRunStream(run.Id)
				break
			}
			bestText := mergeDetachedSnapshotText(existingPostMsg, repairSnap)
			if localText := o.pendingFinalText(run.Id); len(localText) > len(bestText) {
				bestText = localText
			}
			if len(fallbackLocalText) > len(bestText) {
				bestText = fallbackLocalText
			}
			finalText = bestText
			if postMissing {
				o.projector.DropRunStream(run.Id)
				break
			}
			var err error
			finalText, err = o.projector.FinalizeTerminalPostWithSnapshotIfUnmodified(masterCtx, meta, model.AgentRunStatusInterrupted, expectedUpdateAt, bestText, repairSnap, resolvedMsg, resolvedReason)
			if err == nil || isStoreNotFound(err) {
				break
			}
			if errors.Is(err, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
				continue
			}
			unlockRun()
			unlockThread()
			nextDelay := min(delay*2, 2*time.Second)
			o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, resolvedReason, resolvedMsg, bestText, nextDelay)
			return
		}
		rawFromCode := freshRun.PostRepairRawCode
		if rawFromCode == "" {
			rawFromCode = model.EncodePostRepairMarker(resolvedReason)
		}
		marked, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, run.Id, rawFromCode, resolvedReason)
		if finErr != nil {
			o.host.Logger().Warn("Failed to clear durable orphan post marker during retry",
				mlog.String("env_id", envID),
				mlog.String("run_id", run.Id),
				mlog.Err(finErr),
			)
		} else {
			o.clearPendingFinalText(run.Id)
			if ownerNodeID != "" && ownerNodeID != o.nodeID {
				o.ackRemoteOwnerDetachedSnapshots(ownerNodeID, thread.EnvironmentId, []string{run.Id})
			} else {
				o.ackDetachedSnapshots([]string{run.Id})
			}
		}
		if finErr == nil && marked {
			o.projector.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, finalText)
		}
		o.untrackRun(envID, run.Id, thread, run)
		unlockRun()
		unlockThread()
		_ = o.store.TouchEnvironmentActivity(masterCtx, thread.EnvironmentId, model.GetMillis())
		if finErr == nil && marked {
			o.tryDispatchNextQueued(masterCtx, thread.Id)
		}
	})
	o.drainTimers[timerKey] = timer
	o.mu.Unlock()
}

func finalErrorCodeForPendingOrphan(run *model.AgentRun) string {
	if run != nil {
		if code := strings.TrimSpace(run.ErrorCode); code != "" {
			return code
		}
		switch run.ErrorMessage {
		case sanitizeRunErrorMessage("user_stopped"):
			return "user_stopped"
		case sanitizeRunErrorMessage("thread_archived"):
			return "thread_archived"
		case sanitizeRunErrorMessage("thread_deleted"), "Thread was deleted":
			return "thread_deleted"
		}
	}
	return "runner_disconnected"
}

// repairPendingOrphanPosts scans Postgres in cursor-paginated batches (persisting the keyset cursor
// across bounded sweeps and wrapping around at the end) for orphan-interrupted runs whose terminal
// response-post persistence had not yet succeeded, finalizing their response posts WITHOUT creating
// transient live projector streams and preserving authoritative persisted post text.
func (o *Orchestrator) repairPendingOrphanPosts(masterCtx request.CTX) {
	if !o.isEnabled() || o.isClosed() {
		return
	}
	o.mu.Lock()
	afterCompletedAt := o.orphanRepairCursorCompletedAt
	afterID := o.orphanRepairCursorID
	maxBatches := o.orphanRepairMaxBatches
	batchSize := o.orphanRepairBatchSize
	o.mu.Unlock()
	if maxBatches <= 0 {
		maxBatches = 50
	}
	if batchSize <= 0 {
		batchSize = staleOwnerSweepBatch
	}
	safeMsg := sanitizeRunErrorMessage("runner_disconnected")
	reachedEnd := false

	for range maxBatches {
		if o.isClosed() {
			return
		}
		runs, err := o.store.ListRunsPendingPostFinalization(masterCtx, orphanPostPendingErrorCode, afterCompletedAt, afterID, batchSize)
		if err != nil {
			o.host.Logger().Warn("Failed to list orphaned runs pending response-post finalization", mlog.Err(err))
			return
		}
		if len(runs) == 0 {
			reachedEnd = true
			break
		}
		for _, run := range runs {
			if run == nil || o.isClosed() {
				continue
			}
			afterCompletedAt = run.CompletedAt
			afterID = run.Id

			thread, thErr := o.store.GetThread(masterCtx, run.AgentThreadId)
			if thErr != nil || thread == nil {
				if isStoreNotFound(thErr) {
					o.repairOrphanPostForDeletedThread(masterCtx, run, safeMsg)
				}
				continue
			}
			meta := RunProjectionMeta{
				RunID:          run.Id,
				ThreadID:       thread.Id,
				OwnerUserID:    thread.OwnerUserId,
				ResponsePostID: run.ResponsePostId,
			}
			unlockThread := o.lockThread(thread.Id)
			unlockRun := o.lockRun(run.Id)
			freshRun, getErr := o.store.GetRun(masterCtx, run.Id)
			if getErr != nil {
				unlockRun()
				unlockThread()
				continue
			}
			if freshRun == nil || freshRun.Status != model.AgentRunStatusInterrupted || !freshRun.PostRepairPending {
				o.projector.DropRunStream(run.Id)
				o.clearPendingFinalText(run.Id)
				o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
				unlockRun()
				unlockThread()
				continue
			}
			// Inspect authoritative post state BEFORE writing and apply terminal update conditionally
			// on expected UpdateAt + nonterminal harness_status so a competing sweep holding a stale
			// pre-repair checkpoint can NEVER overwrite an already-repaired post (Major #1).
			finalCode := finalErrorCodeForPendingOrphan(freshRun)
			finalErrMsg := freshRun.ErrorMessage
			if finalErrMsg == "" {
				finalErrMsg = safeMsg
			}
			_, _, ownerRef, _ := model.DecodePostRepairMeta(freshRun.PostRepairRawCode)
			ownerNodeID := o.resolveOwnerNodeID(ownerRef)
			repairSnap := o.pendingRepairSnapshot(run.Id)
			snapFetched := repairSnap != nil
			var finalText string
			skipRun := false
			const maxConflictRetries = 4
			for attempt := range maxConflictRetries {
				alreadyFinalized := false
				postMissing := false
				var existingPostMsg string
				var expectedUpdateAt int64
				if run.ResponsePostId != "" && o.host != nil {
					post, postErr := o.getPostMasterRaw(masterCtx, run.ResponsePostId)
					if postErr != nil {
						if isStoreNotFound(postErr) {
							postMissing = true
						} else {
							o.host.Logger().Warn("Failed to inspect response post during orphan repair; will retry on next sweep",
								mlog.String("run_id", run.Id),
								mlog.String("thread_id", thread.Id),
								mlog.Err(postErr),
							)
							skipRun = true
							break
						}
					} else if post == nil || post.DeleteAt != 0 {
						postMissing = true
					} else {
						existingPostMsg = post.Message
						expectedUpdateAt = post.UpdateAt
						if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
							alreadyFinalized = true
						}
					}
				}
				if !alreadyFinalized && !postMissing && !snapFetched {
					if ownerNodeID != "" && ownerNodeID != o.nodeID {
						// Before a competing sweep finalizes and clears the repair marker, retrieve the
						// warm owner's cached snapshot (or defer while owner is still live and unreachable, Major #8).
						ownerSnap, ownerLive, fetchErr := o.fetchRemoteOwnerDetachedSnapshot(masterCtx, ownerNodeID, thread.EnvironmentId, run.Id, finalCode)
						if fetchErr != nil && ownerLive {
							o.host.Logger().Debug("Deferring orphan repair sweep until live warm owner snapshot is transferred",
								mlog.String("run_id", run.Id),
								mlog.String("owner_node_id", ownerNodeID),
								mlog.Err(fetchErr),
							)
							skipRun = true
							break
						}
						if ownerSnap != nil {
							repairSnap = ownerSnap
						}
					} else if localSnap := o.localWarmSnapshotForRunLocked(run.Id, ownerNodeID == o.nodeID); localSnap != nil {
						// Consult this owner pod's detached snapshot cache (and live projector stream when
						// explicitly stamped ownerNodeID == o.nodeID) on owner-local sweeps (Majors #1 & #9).
						repairSnap = localSnap
					}
					snapFetched = true
				}
				finalText = existingPostMsg
				if alreadyFinalized {
					// Post is already persisted terminal: adopt existingPostMsg VERBATIM (never overwrite, Majors #1 & #9).
					o.projector.DropRunStream(run.Id)
					break
				}
				bestText := mergeDetachedSnapshotText(existingPostMsg, repairSnap)
				if localText := o.pendingFinalText(run.Id); len(localText) > len(bestText) {
					bestText = localText
				}
				finalText = bestText
				if postMissing {
					o.projector.DropRunStream(run.Id)
					break
				}
				var persistErr error
				finalText, persistErr = o.projector.FinalizeTerminalPostWithSnapshotIfUnmodified(masterCtx, meta, model.AgentRunStatusInterrupted, expectedUpdateAt, bestText, repairSnap, finalErrMsg, finalCode)
				if persistErr == nil || isStoreNotFound(persistErr) {
					break
				}
				if errors.Is(persistErr, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
					continue
				}
				o.host.Logger().Warn("Deferred orphan response-post repair failed; will retry on next sweep",
					mlog.String("run_id", run.Id),
					mlog.String("thread_id", thread.Id),
					mlog.Err(persistErr),
				)
				skipRun = true
				break
			}
			if skipRun {
				unlockRun()
				unlockThread()
				continue
			}
			rawFromCode := freshRun.PostRepairRawCode
			if rawFromCode == "" {
				rawFromCode = model.EncodePostRepairMarker(finalCode)
			}
			marked, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, run.Id, rawFromCode, finalCode)
			if finErr != nil {
				o.host.Logger().Warn("Failed to clear durable orphan post marker during repair",
					mlog.String("run_id", run.Id),
					mlog.Err(finErr),
				)
			} else {
				o.clearPendingFinalText(run.Id)
				if ownerNodeID != "" && ownerNodeID != o.nodeID {
					o.ackRemoteOwnerDetachedSnapshots(ownerNodeID, thread.EnvironmentId, []string{run.Id})
				} else {
					o.ackDetachedSnapshots([]string{run.Id})
				}
			}
			if finErr == nil && marked {
				o.projector.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, finalText)
			}
			o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			unlockRun()
			unlockThread()
			if finErr == nil && marked && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
				o.tryDispatchNextQueued(masterCtx, thread.Id)
			}
		}
		if len(runs) < batchSize {
			reachedEnd = true
			break
		}
	}

	o.mu.Lock()
	if reachedEnd {
		o.orphanRepairCursorCompletedAt = 0
		o.orphanRepairCursorID = ""
	} else {
		o.orphanRepairCursorCompletedAt = afterCompletedAt
		o.orphanRepairCursorID = afterID
	}
	o.mu.Unlock()
}

// repairOrphanPostForDeletedThread finalizes the response post of an orphaned run whose thread was
// soft-deleted using owner-aware warm snapshot recovery (Majors #1 & #2) and conditional terminal
// post updates before clearing the durable repair marker.
func (o *Orchestrator) repairOrphanPostForDeletedThread(masterCtx request.CTX, run *model.AgentRun, safeMsg string) {
	if run == nil {
		return
	}
	unlockRun := o.lockRun(run.Id)
	defer unlockRun()

	freshRun, getErr := o.store.GetRun(masterCtx, run.Id)
	if getErr != nil {
		return
	}
	if freshRun == nil || freshRun.Status != model.AgentRunStatusInterrupted || !freshRun.PostRepairPending {
		o.projector.DropRunStream(run.Id)
		o.clearPendingFinalText(run.Id)
		return
	}

	finalCode := finalErrorCodeForPendingOrphan(freshRun)
	finalErrMsg := freshRun.ErrorMessage
	if finalErrMsg == "" {
		finalErrMsg = safeMsg
	}
	_, _, ownerRef, _ := model.DecodePostRepairMeta(freshRun.PostRepairRawCode)
	ownerNodeID := o.resolveOwnerNodeID(ownerRef)
	repairSnap := o.pendingRepairSnapshot(run.Id)
	snapFetched := repairSnap != nil

	const maxConflictRetries = 4
	for attempt := range maxConflictRetries {
		if run.ResponsePostId == "" || o.host == nil {
			break
		}
		post, postErr := o.getPostMasterRaw(masterCtx, run.ResponsePostId)
		if postErr != nil {
			if isStoreNotFound(postErr) {
				break
			}
			o.host.Logger().Warn("Failed to inspect response post for soft-deleted thread during orphan repair; keeping marker",
				mlog.String("run_id", run.Id),
				mlog.String("post_id", run.ResponsePostId),
				mlog.Err(postErr),
			)
			return
		}
		if post == nil || post.DeleteAt != 0 {
			break
		}
		// Apply the exact same full IsTerminal() check used by the ordinary sweep so surviving
		// posts already marked completed, failed, or interrupted are NEVER overwritten (Major #10).
		statusStr, _ := post.GetProp("harness_status").(string)
		if model.AgentRunStatus(statusStr).IsTerminal() {
			break
		}
		if !snapFetched {
			if ownerNodeID != "" && ownerNodeID != o.nodeID {
				ownerSnap, ownerLive, fetchErr := o.fetchRemoteOwnerDetachedSnapshot(masterCtx, ownerNodeID, "", run.Id, finalCode)
				if fetchErr != nil && ownerLive {
					o.host.Logger().Debug("Deferring deleted-thread orphan repair until live warm owner snapshot is transferred",
						mlog.String("run_id", run.Id),
						mlog.String("owner_node_id", ownerNodeID),
						mlog.Err(fetchErr),
					)
					return
				}
				if ownerSnap != nil {
					repairSnap = ownerSnap
				}
			} else if localSnap := o.localWarmSnapshotForRunLocked(run.Id, ownerNodeID == o.nodeID); localSnap != nil {
				repairSnap = localSnap
			}
			snapFetched = true
		}
		meta := RunProjectionMeta{
			RunID:          run.Id,
			ThreadID:       run.AgentThreadId,
			ResponsePostID: run.ResponsePostId,
		}
		bestText := mergeDetachedSnapshotText(post.Message, repairSnap)
		if localText := o.pendingFinalText(run.Id); len(localText) > len(bestText) {
			bestText = localText
		}
		_, persistErr := o.projector.FinalizeTerminalPostWithSnapshotIfUnmodified(masterCtx, meta, model.AgentRunStatusInterrupted, post.UpdateAt, bestText, repairSnap, finalErrMsg, finalCode)
		if persistErr == nil || isStoreNotFound(persistErr) {
			break
		}
		if errors.Is(persistErr, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
			continue
		}
		o.host.Logger().Warn("Failed to finalize response post for soft-deleted thread during orphan repair; keeping marker",
			mlog.String("run_id", run.Id),
			mlog.String("post_id", run.ResponsePostId),
			mlog.Err(persistErr),
		)
		return
	}

	o.projector.DropRunStream(run.Id)
	rawFromCode := freshRun.PostRepairRawCode
	if rawFromCode == "" {
		rawFromCode = model.EncodePostRepairMarker(finalCode)
	}
	if _, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, run.Id, rawFromCode, finalCode); finErr == nil {
		o.clearPendingFinalText(run.Id)
		if ownerNodeID != "" && ownerNodeID != o.nodeID {
			o.ackRemoteOwnerDetachedSnapshots(ownerNodeID, "", []string{run.Id})
		} else {
			o.ackDetachedSnapshots([]string{run.Id})
		}
	}
}

func jsonBytesEqualCanonical(a, b json.RawMessage) bool {
	va, errA := decodeJSONUseNumber(a)
	if errA != nil {
		return strings.TrimSpace(string(a)) == strings.TrimSpace(string(b))
	}
	vb, errB := decodeJSONUseNumber(b)
	if errB != nil {
		return strings.TrimSpace(string(a)) == strings.TrimSpace(string(b))
	}
	return jsonValuesEqual(va, vb)
}

func decodeJSONUseNumber(raw json.RawMessage) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, errors.New("unexpected trailing JSON token")
	}
	return v, nil
}

func jsonValuesEqual(a, b any) bool {
	switch va := a.(type) {
	case nil:
		return b == nil
	case bool:
		vb, ok := b.(bool)
		return ok && va == vb
	case string:
		vb, ok := b.(string)
		return ok && va == vb
	case json.Number:
		vb, ok := b.(json.Number)
		if !ok {
			return false
		}
		if va == vb {
			return true
		}
		ra, okA := new(big.Rat).SetString(string(va))
		rb, okB := new(big.Rat).SetString(string(vb))
		if okA && okB {
			return ra.Cmp(rb) == 0
		}
		return false
	case []any:
		vb, ok := b.([]any)
		if !ok || len(va) != len(vb) {
			return false
		}
		for i := range va {
			if !jsonValuesEqual(va[i], vb[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		vb, ok := b.(map[string]any)
		if !ok || len(va) != len(vb) {
			return false
		}
		for k, elemA := range va {
			elemB, exists := vb[k]
			if !exists || !jsonValuesEqual(elemA, elemB) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func (o *Orchestrator) onRunnerProviderAuthProgress(_ context.Context, envID string, connGen uint64, progress *RunnerProviderAuthProgressPayload) {
	if o.providerAuth != nil {
		o.providerAuth.handleProgress(envID, connGen, progress)
	}
}

func (o *Orchestrator) onDisconnectExpired(_ context.Context, envID string) {
	o.onDisconnectExpiredForGen(context.Background(), envID, 0)
}

func (o *Orchestrator) onDisconnectExpiredForGen(_ context.Context, envID string, expiredGen uint64) {
	rctx := request.EmptyContext(o.host.Logger())
	if o.gateway == nil || o.gateway.CurrentConnGen(envID) == 0 {
		o.MarkEnvironmentReset(envID, HandoffTriggerEnvironmentReset)
	}
	o.cancelTrackedEnvStreamsForGen(rctx, envID, expiredGen, sanitizeRunErrorMessage("runner_disconnected"))
}

// onDisconnectExpiredRuns handles post-emu grace-expiry cleanup strictly for the exact committed
// runs transitioned from active -> interrupted by ExpireDisconnectedEnvironmentForNode's
// UPDATE ... RETURNING. A run that completed before grace expiry or a gen-2 run admitted after
// emu.Unlock() is NEVER in interruptedRuns and is NEVER touched (Majors #1 & #8).
func (o *Orchestrator) onDisconnectExpiredRuns(_ context.Context, envID string, expiredGen uint64, interruptedRuns []*model.AgentRun) {
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))
	if o.gateway == nil || o.gateway.CurrentConnGen(envID) == 0 {
		o.MarkEnvironmentReset(envID, HandoffTriggerEnvironmentReset)
	}
	reason := "runner_disconnected"
	repairMarker := model.EncodePostRepairMarker(reason)
	safeMsg := sanitizeRunErrorMessage(reason)

	for _, interruptedRun := range interruptedRuns {
		if interruptedRun == nil || interruptedRun.Id == "" {
			continue
		}
		runID := interruptedRun.Id
		unlockRun := o.lockRun(runID)

		// Defense in depth: only act on runs confirmed interrupted in Postgres (never completed/active).
		freshRun := interruptedRun
		if o.store != nil {
			if loaded, rErr := o.store.GetRun(masterCtx, runID); rErr == nil && loaded != nil {
				freshRun = loaded
				if loaded.Status != model.AgentRunStatusInterrupted {
					unlockRun()
					continue
				}
			}
		}

		o.mu.Lock()
		if expiredGen > 0 {
			if gen, ok := o.dispatchedRuns[runID]; ok && gen > expiredGen {
				o.mu.Unlock()
				unlockRun()
				continue
			}
			if admGen, ok := o.admittedOnGen[runID]; ok && admGen > expiredGen {
				o.mu.Unlock()
				unlockRun()
				continue
			}
		}
		meta, hasMeta := o.activeRunMeta[runID]
		delete(o.activeRunMeta, runID)
		delete(o.dispatchedRuns, runID)
		delete(o.admittedOnGen, runID)
		delete(o.pendingReplayVersion, runID)
		delete(o.queuedRunPrompt, runID)
		delete(o.dispatchedHandoff, runID)
		delete(o.runUploadQuotas, runID)
		if set := o.activeEnvRuns[envID]; set != nil {
			delete(set, runID)
			if len(set) == 0 {
				delete(o.activeEnvRuns, envID)
			}
		}
		onUntracked := o.onRunUntracked
		o.mu.Unlock()

		if onUntracked != nil {
			onUntracked(runID)
		}

		var thread *model.AgentThread
		if o.store != nil && freshRun.AgentThreadId != "" {
			if th, thErr := o.store.GetThread(masterCtx, freshRun.AgentThreadId); thErr == nil && th != nil {
				thread = th
				if !hasMeta {
					meta = RunProjectionMeta{
						RunID:          freshRun.Id,
						ThreadID:       th.Id,
						OwnerUserID:    th.OwnerUserId,
						ResponsePostID: freshRun.ResponsePostId,
					}
					hasMeta = true
				}
			}
		}

		if hasMeta {
			var detachedSnap *DetachedRunSnapshot
			var cancelErr error
			if localCached := o.cachedDetachedSnapshot(runID); localCached != nil {
				detachedSnap, cancelErr = o.projector.CancelRunWithSnapshot(masterCtx, meta, localCached, safeMsg)
			} else {
				detachedSnap, cancelErr = o.projector.CancelRunWithResult(masterCtx, meta, safeMsg)
			}
			if cancelErr != nil && !isStoreNotFound(cancelErr) {
				if detachedSnap != nil {
					o.setPendingRepairSnapshot(runID, detachedSnap)
				}
				if thread != nil {
					o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, freshRun, meta, reason, safeMsg, "", 25*time.Millisecond)
				}
			} else if o.store != nil {
				rawFromCode := freshRun.PostRepairRawCode
				if rawFromCode == "" {
					rawFromCode = repairMarker
				}
				if _, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, runID, rawFromCode, reason); finErr == nil {
					o.clearPendingFinalText(runID)
					o.ackDetachedSnapshots([]string{runID})
				}
			}
		} else {
			o.projector.DropRunStream(runID)
		}
		unlockRun()
	}
}

func (o *Orchestrator) onRunnerEvent(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error {
	var connGen uint64
	if o.gateway != nil {
		connGen = o.gateway.CurrentConnGen(envID)
	}
	return o.onRunnerEventWithGen(ctx, envID, connGen, evt, seq)
}

func (o *Orchestrator) onRunnerEventWithGen(_ context.Context, envID string, connGen uint64, evt *RunnerEventPayload, seq int64) error {
	rctx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()))

	switch evt.Kind {
	case EventProvidersProbed:
		var data ProvidersProbedData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		updatedEnv, err := o.store.UpsertProviderInstancesForEnvReturning(rctx, envID, data.Providers)
		if err != nil {
			return err
		}
		if data.Providers != nil && o.gateway != nil {
			o.gateway.MarkEnvInventoryProbed(envID)
		}
		if updatedEnv != nil {
			providers, _ := o.store.ListProviderInstancesByEnv(rctx, envID)
			o.gateway.publishEnvironmentStatusWithRevision(updatedEnv.OwnerUserId, envID, updatedEnv.Status, updatedEnv.LastHeartbeatAt, providers, "", updatedEnv.UpdateAt)
		}
		return nil

	case EventTitleGenerated:
		var data TitleGeneratedData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		title := strings.TrimSpace(data.Title)
		if title == "" || evt.ThreadID == "" {
			return nil
		}
		unlockThread := o.lockThread(evt.ThreadID)
		defer unlockThread()

		thread, err := o.store.GetThread(rctx, evt.ThreadID)
		if err != nil {
			return err
		}
		// Defensive ownership check.
		if thread.EnvironmentId != envID {
			return errors.New("unauthorized thread environment")
		}
		// Never overwrite a user-chosen title.
		if thread.TitleSource != model.AgentTitleSourceFallback {
			return nil
		}
		newTitle := truncateRunes(title, model.AgentThreadTitleMaxRunes)
		newTitleSource := model.AgentTitleSourceAuto
		updated, err := o.store.PatchThread(rctx, thread.Id, &model.AgentThreadPatch{
			Title:       &newTitle,
			TitleSource: &newTitleSource,
		})
		if err != nil {
			return err
		}
		o.projector.PublishThreadUpdated(updated.OwnerUserId, updated, "updated")
		return nil
	}

	// Run-scoped events
	if evt.RunID == "" {
		return nil
	}
	run, err := o.store.GetRun(rctx, evt.RunID)
	if err != nil {
		if !isStoreNotFound(err) {
			return fmt.Errorf("%w: get run: %v", ErrTransientRunnerEvent, err)
		}
		return err
	}
	if evt.ThreadID != "" && run.AgentThreadId != evt.ThreadID {
		return errors.New("run thread mismatch")
	}
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		if !isStoreNotFound(err) {
			return fmt.Errorf("%w: get thread: %v", ErrTransientRunnerEvent, err)
		}
		return err
	}
	if thread.EnvironmentId != envID {
		return errors.New("unauthorized run environment")
	}

	// Because UpdateRunStatus is the final atomic commit point after post/item/thread writes,
	// any terminal run in Postgres is already fully finalized.
	if run.Status.IsTerminal() {
		return nil
	}

	if evt.NativeThreadID != "" && thread.NativeThreadId != evt.NativeThreadID {
		unlockThread := o.lockThread(thread.Id)
		freshThread, fErr := o.store.GetThread(rctx, thread.Id)
		if fErr != nil {
			unlockThread()
			if !isStoreNotFound(fErr) {
				return fmt.Errorf("%w: refresh thread: %v", ErrTransientRunnerEvent, fErr)
			}
			return fErr
		}
		// Never let an older driver's run overwrite NativeThreadId after a thread switched drivers.
		if freshThread.DriverKind == run.DriverKind && freshThread.NativeThreadId != evt.NativeThreadID {
			nativeID := evt.NativeThreadID
			updated, updErr := o.store.PatchThread(rctx, freshThread.Id, &model.AgentThreadPatch{
				NativeThreadId: &nativeID,
			})
			if updErr != nil {
				unlockThread()
				return classifyRunnerEventStoreErr("update native thread id", updErr)
			}
			thread = updated
		}
		unlockThread()
	}

	meta := RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}
	o.trackRun(envID, meta)
	if connGen > 0 {
		o.markRunDispatchedForEnv(envID, run.Id, connGen)
	} else {
		o.markRunDispatched(run.Id, 1)
	}

	switch evt.Kind {
	case EventRunStarted:
		var startData RunStartedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &startData)
		}
		if startData.SessionLost {
			o.host.Logger().Info("Agent runner reported session_lost on run.started",
				mlog.String("env_id", envID),
				mlog.String("thread_id", thread.Id),
				mlog.String("run_id", run.Id),
				mlog.String("native_thread_id", evt.NativeThreadID),
			)
		}
		unlockThread := o.lockThread(thread.Id)
		freshThread, fErr := o.store.GetThread(rctx, thread.Id)
		if fErr != nil {
			unlockThread()
			return classifyRunnerEventStoreErr("get thread on run started", fErr)
		}
		if startData.SessionLost && evt.NativeThreadID == "" && freshThread.DriverKind == run.DriverKind && freshThread.NativeThreadId != "" {
			emptyNative := ""
			updated, updErr := o.store.PatchThread(rctx, freshThread.Id, &model.AgentThreadPatch{
				NativeThreadId: &emptyNative,
			})
			if updErr != nil {
				unlockThread()
				return classifyRunnerEventStoreErr("clear native thread on run started", updErr)
			}
			freshThread = updated
		}
		currentThreadDriver := freshThread.DriverKind
		thread = freshThread
		if err := o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusRunning, evt.NativeTurnID, "", "", nil, 0); err != nil {
			unlockThread()
			if _, ok := errors.AsType[*store.ErrConflict](err); ok {
				return nil
			}
			return classifyRunnerEventStoreErr("update run running", err)
		}
		o.mu.Lock()
		delete(o.queuedRunPrompt, run.Id)
		o.mu.Unlock()
		o.consumeDispatchedHandoff(thread.Id, thread.EnvironmentId, run.Id, run.DriverKind, currentThreadDriver)
		unlockThread()
		o.projector.HandleRunStarted(meta)
		return nil

	case EventTextDelta:
		var data TextDeltaData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		unlockRun := o.lockRun(run.Id)
		defer unlockRun()

		// Serialize cold delta hydration + stream creation with terminal cancellation under
		// o.lockRun(run.Id) and verify active status both before and after GetPost hydration so a
		// delta paused in GetPost can NEVER recreate a force-suspended/terminal stream (Major #6).
		masterCtx := store.RequestContextWithMaster(rctx)
		freshRun, rErr := o.store.GetRun(masterCtx, run.Id)
		if rErr != nil {
			if isStoreNotFound(rErr) {
				return nil
			}
			return classifyRunnerEventStoreErr("get run on text delta", rErr)
		}
		if freshRun == nil || freshRun.Status.IsTerminal() {
			return nil
		}
		if deltaErr := o.projector.HandleTextDeltaWithActiveCheck(rctx, meta, data.Delta, func() (bool, error) {
			r, gErr := o.store.GetRun(masterCtx, run.Id)
			if gErr != nil {
				if isStoreNotFound(gErr) {
					return false, nil
				}
				return false, gErr
			}
			return r != nil && !r.Status.IsTerminal(), nil
		}); deltaErr != nil {
			return classifyRunnerEventStoreErr("recheck run active on text delta", deltaErr)
		}
		return nil

	case EventReasoningDelta:
		var data ReasoningDeltaData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		o.projector.HandleReasoningDelta(meta, data.Delta)
		return nil

	case EventReasoningDone:
		var data ReasoningDoneData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]string{
			"text":      data.Summary,
			"signature": data.Signature,
		})
		if _, err := o.store.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      0,
			NativeItemId: "reasoning_" + run.Id,
			Kind:         model.AgentTurnItemKindReasoning,
			Status:       model.AgentTurnItemStatusCompleted,
			Payload:      payload,
		}); err != nil {
			return classifyRunnerEventStoreErr("upsert reasoning item", err)
		}
		o.projector.HandleReasoningDone(meta, data.Summary, data.Signature)
		return nil

	case EventItemUpsert:
		var data ItemUpsertData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		savedItem, err := o.store.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      data.Ordinal,
			NativeItemId: data.NativeItemID,
			Kind:         data.Kind,
			Status:       data.Status,
			Title:        data.Title,
			Payload:      data.Payload,
		})
		if err != nil {
			return classifyRunnerEventStoreErr("upsert turn item", err)
		}
		o.projector.HandleItemUpsert(meta, savedItem)
		return nil

	case EventRequestOpened:
		var data RequestOpenedData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		// Preserve supplied nonempty native_request_id verbatim (do not trim whitespace); apply
		// deterministic seq fallback ONLY when NativeRequestID is truly empty (Minor #10).
		nativeReqID := data.NativeRequestID
		if nativeReqID == "" {
			nativeReqID = fmt.Sprintf("seq:%s:%d", run.Id, seq)
		}
		// Serialize per-run request commit + projection with interactive resolution, replay, and
		// terminal run finalization under o.lockRun(run.Id) so a delayed request.opened can NEVER
		// project after a newer committed approval/expiry or terminal end/cancel (Major #2 / #4).
		unlockRunReq := o.lockRun(run.Id)
		defer unlockRunReq()

		reconcileRes, err := o.store.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
			RunId:           run.Id,
			AgentThreadId:   thread.Id,
			NativeRequestId: nativeReqID,
			Kind:            data.Kind,
			Status:          model.AgentRuntimeRequestStatusPending,
			Payload:         data.Payload,
		})
		if err != nil {
			return classifyRunnerEventStoreErr("save runtime request", err)
		}
		// Project strictly from the committed request, remaining pending siblings, and derived run
		// status so opening user_input alongside pending approval keeps waiting_approval (Major #4).
		if reconcileRes != nil && !reconcileRes.RunIsTerminal && reconcileRes.Request != nil && reconcileRes.Request.Status == model.AgentRuntimeRequestStatusPending {
			o.projector.HandleRequestOpenedWithStatus(meta, reconcileRes.Request, reconcileRes.DerivedRunStatus, reconcileRes.RemainingPending)
		}
		return nil

	case EventRequestExpired:
		var data RequestExpiredData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		unlockRunReq := o.lockRun(run.Id)
		defer unlockRunReq()

		now := model.GetMillis()
		reconcileRes, err := o.store.ExpireRuntimeRequestAndReconcileRun(rctx, run.Id, data.RequestID, data.NativeRequestID, now)
		if err != nil {
			return classifyRunnerEventStoreErr("expire runtime request", err)
		}
		if reconcileRes != nil && !reconcileRes.RunIsTerminal && reconcileRes.Request != nil && reconcileRes.Request.Status == model.AgentRuntimeRequestStatusExpired {
			o.projector.HandleRequestResolvedWithSiblings(
				meta,
				reconcileRes.Request,
				len(reconcileRes.RemainingPending) > 0,
				reconcileRes.DerivedRunStatus,
				reconcileRes.RemainingPending,
			)
		}
		return nil

	case EventRunCompleted:
		var data RunCompletedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &data)
		}
		return classifyRunnerEventStoreErr("finalize run completed", o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusCompleted, "", "", data.Usage, data.FinalText))

	case EventRunInterrupted:
		var data RunInterruptedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &data)
		}
		if data.Reason != "" {
			o.host.Logger().Info("Agent run interrupted by runner",
				mlog.String("run_id", run.Id),
				mlog.String("raw_reason", data.Reason),
			)
		}
		return classifyRunnerEventStoreErr("finalize run interrupted", o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusInterrupted, "turn_interrupted", sanitizeRunErrorMessage("turn_interrupted"), data.Usage, ""))

	case EventRunFailed:
		var data RunFailedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &data)
		}
		code := strings.TrimSpace(data.ErrorCode)
		if code == "" {
			code = "driver_error"
		}
		// Log raw error message ONLY on the server; never expose internal runner filesystem paths to users.
		o.host.Logger().Warn("Agent run failed on runner",
			mlog.String("env_id", envID),
			mlog.String("run_id", run.Id),
			mlog.String("error_code", code),
			mlog.String("raw_error_message", data.ErrorMessage),
		)
		if code == "session_lost" || code == "thread_not_found" {
			unlockThread := o.lockThread(thread.Id)
			freshThread, fErr := o.store.GetThread(rctx, thread.Id)
			if fErr != nil {
				unlockThread()
				return classifyRunnerEventStoreErr("get thread on run failed", fErr)
			}
			sameDriver := freshThread.DriverKind == run.DriverKind
			if sameDriver && freshThread.NativeThreadId != "" {
				emptyNative := ""
				updated, updErr := o.store.PatchThread(rctx, freshThread.Id, &model.AgentThreadPatch{
					NativeThreadId: &emptyNative,
				})
				if updErr != nil {
					unlockThread()
					return classifyRunnerEventStoreErr("clear native thread on run failed", updErr)
				}
				freshThread = updated
				thread = updated
			}
			// Set session_lost handoff INSIDE lockThread (strict lock order: lockThread -> o.mu)
			// so a concurrent driver_switch cannot interleave and be overwritten.
			if sameDriver {
				o.setThreadHandoff(freshThread.Id, freshThread.EnvironmentId, HandoffTriggerSessionLost, run.DriverKind)
			}
			unlockThread()
		}
		return classifyRunnerEventStoreErr("finalize run failed", o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusFailed, code, sanitizeRunErrorMessage(code), data.Usage, ""))
	}

	return nil
}

// classifyRunnerEventStoreErr wraps retryable/transient store errors from run-scoped runner event
// handlers with ErrTransientRunnerEvent so RunnerGateway closes the WebSocket with RFC 6455 1013
// (CloseTryAgainLater) instead of sending a negative ACK and stalling pipelined seq+1 events.
// Deterministic domain/validation errors (NotFound, InvalidInput, Conflict) are returned unwrapped.
func classifyRunnerEventStoreErr(op string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrTransientRunnerEvent) {
		return err
	}
	if isStoreNotFound(err) {
		return err
	}
	if _, ok := errors.AsType[*store.ErrInvalidInput](err); ok {
		return err
	}
	if _, ok := errors.AsType[*store.ErrConflict](err); ok {
		return err
	}
	return fmt.Errorf("%w: %s: %v", ErrTransientRunnerEvent, op, err)
}

func (o *Orchestrator) finalizeRun(
	rctx request.CTX,
	envID string,
	thread *model.AgentThread,
	run *model.AgentRun,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	errorCode string,
	safeErrorMessage string,
	usage *model.AgentTokenUsage,
	finalTextFallback string,
) error {
	masterCtx := store.RequestContextWithMaster(rctx)

	// Strict lock hierarchy: lockThread -> lockRun.
	// Serializes finalization per thread/run against concurrent interrupts, renames, and replays.
	unlockThread := o.lockThread(thread.Id)
	unlockRun := o.lockRun(run.Id)

	freshRun, err := o.store.GetRun(masterCtx, run.Id)
	if err != nil {
		unlockRun()
		unlockThread()
		return err
	}
	if freshRun.Status.IsTerminal() {
		o.untrackRun(envID, run.Id, thread, freshRun)
		unlockRun()
		unlockThread()
		return nil
	}

	// Step 1: Persist final assistant post BEFORE UpdateRunStatus (atomic commit point).
	// If post persistence fails, run stays active in Postgres, stream stays intact, and ACK is withheld.
	finalText, err := o.projector.PersistRunTerminal(masterCtx, meta, status, finalTextFallback, safeErrorMessage, errorCode)
	if err != nil {
		unlockRun()
		unlockThread()
		return fmt.Errorf("finalize response post: %w", err)
	}

	// Step 2: Persist fallback final_text turn item if no completed text item was emitted by runner.
	if finalText != "" {
		existingItems, iErr := o.store.ListTurnItemsByRun(masterCtx, run.Id)
		if iErr != nil {
			unlockRun()
			unlockThread()
			return fmt.Errorf("list turn items before finalize: %w", iErr)
		}
		hasCompletedText := false
		for _, it := range existingItems {
			if it.Kind == model.AgentTurnItemKindText && it.Status == model.AgentTurnItemStatusCompleted {
				hasCompletedText = true
				break
			}
		}
		if !hasCompletedText {
			textPayload, _ := json.Marshal(map[string]string{"text": finalText})
			if _, upErr := o.store.UpsertTurnItem(masterCtx, &model.AgentTurnItem{
				RunId:        run.Id,
				Ordinal:      9999,
				NativeItemId: "final_text_" + run.Id,
				Kind:         model.AgentTurnItemKindText,
				Status:       model.AgentTurnItemStatusCompleted,
				Payload:      textPayload,
			}); upErr != nil {
				unlockRun()
				unlockThread()
				return fmt.Errorf("persist fallback final_text item: %w", upErr)
			}
		}
	}

	// Step 3: Re-read fresh thread from MASTER under thread lock so concurrent RenameThread /
	// ArchiveThread updates are never clobbered, and compute TokenUsage idempotently across runs.
	freshThread, err := o.store.GetThread(masterCtx, thread.Id)
	if err != nil {
		unlockRun()
		unlockThread()
		return fmt.Errorf("reload thread on finalize: %w", err)
	}
	if usage != nil {
		allRuns, listErr := o.store.ListRunsByThread(masterCtx, freshThread.Id, 0)
		if listErr != nil {
			unlockRun()
			unlockThread()
			return fmt.Errorf("list thread runs for token usage: %w", listErr)
		}
		var total model.AgentTokenUsage
		for _, r := range allRuns {
			if r.Id == run.Id {
				continue
			}
			total.InputTokens += r.Usage.InputTokens
			total.OutputTokens += r.Usage.OutputTokens
			total.CachedInputTokens += r.Usage.CachedInputTokens
			total.ReasoningTokens += r.Usage.ReasoningTokens
			total.TotalTokens += r.Usage.TotalTokens
		}
		total.InputTokens += usage.InputTokens
		total.OutputTokens += usage.OutputTokens
		total.CachedInputTokens += usage.CachedInputTokens
		total.ReasoningTokens += usage.ReasoningTokens
		total.TotalTokens += usage.TotalTokens
		updatedThread, updErr := o.store.PatchThread(masterCtx, freshThread.Id, &model.AgentThreadPatch{
			TokenUsage: &total,
		})
		if updErr != nil {
			unlockRun()
			unlockThread()
			return fmt.Errorf("update thread token usage on finalize: %w", updErr)
		}
		freshThread = updatedThread
	}

	// Step 4: ATOMIC COMMIT POINT — mark run terminal in Postgres ONLY after all writes succeeded.
	now := model.GetMillis()
	if err := o.store.UpdateRunStatus(masterCtx, run.Id, status, "", errorCode, safeErrorMessage, usage, now); err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			o.untrackRun(envID, run.Id, freshThread, freshRun)
			unlockRun()
			unlockThread()
			return nil
		}
		unlockRun()
		unlockThread()
		return err
	}

	// Step 5: Only after UpdateRunStatus committed: clear stream-state, publish WS end/cancel, untrack run.
	// Consume pending handoff/reset ONLY on completed runs (never on failed/interrupted runs that may have
	// terminated before the harness driver ever started the session).
	if status == model.AgentRunStatusCompleted {
		o.consumeDispatchedHandoff(freshThread.Id, freshThread.EnvironmentId, run.Id, freshRun.DriverKind, freshThread.DriverKind)
	}
	o.projector.PublishRunTerminal(meta, status, finalText)
	o.untrackRun(envID, run.Id, freshThread, freshRun)
	unlockRun()
	unlockThread()

	_ = o.store.TouchEnvironmentActivity(masterCtx, freshThread.EnvironmentId, now)

	// Trigger automatic concise title generation after first completed turn if title is still fallback.
	if status == model.AgentRunStatusCompleted && freshThread.TitleSource == model.AgentTitleSourceFallback {
		promptExcerpt := ""
		if run.TriggerPostId != "" {
			if triggerPost, pErr := o.host.GetPost(masterCtx, run.TriggerPostId); pErr == nil && triggerPost != nil {
				promptExcerpt = truncateRunes(triggerPost.Message, titleExcerptMaxRunes)
			}
		}
		_ = o.sendGenerateTitleToRunner(masterCtx, freshThread.EnvironmentId, ServerGenerateTitlePayload{
			ThreadID:        freshThread.Id,
			DriverKind:      freshThread.DriverKind,
			Model:           freshThread.Model,
			PromptExcerpt:   promptExcerpt,
			ResponseExcerpt: truncateRunes(finalText, titleExcerptMaxRunes),
		})
	}

	// Dequeue and dispatch the next queued run on this thread (serialized under thread lock).
	o.tryDispatchNextQueued(masterCtx, freshThread.Id)
	return nil
}

func (o *Orchestrator) tryDispatchNextQueued(rctx request.CTX, threadID string) {
	o.tryDispatchNextQueuedWithDelay(rctx, threadID, 50*time.Millisecond)
}

func (o *Orchestrator) tryDispatchNextQueuedWithDelay(rctx request.CTX, threadID string, retryDelay time.Duration) {
	unlockThread := o.lockThread(threadID)
	defer unlockThread()

	masterCtx := store.RequestContextWithMaster(rctx)
	thread, err := o.store.GetThread(masterCtx, threadID)
	if err != nil {
		var notFound *store.ErrNotFound
		if !errors.As(err, &notFound) {
			o.scheduleQueuedDrain(threadID, nextDrainDelay(retryDelay))
		}
		return
	}
	if thread.ArchivedAt != 0 || thread.DeleteAt != 0 {
		return
	}
	allowed, allowErr := o.checkUserAllowed(masterCtx, thread.OwnerUserId)
	if allowErr != nil {
		// Transient lookup error: block dispatch and retry instead of discarding queued work.
		o.scheduleQueuedDrain(thread.Id, nextDrainDelay(retryDelay))
		return
	}
	if !allowed {
		now := model.GetMillis()
		if runs, lErr := o.store.ListRunsByThread(masterCtx, thread.Id, 0); lErr == nil {
			for _, r := range runs {
				if r.Status == model.AgentRunStatusQueued {
					if uErr := o.store.UpdateRunStatus(masterCtx, r.Id, model.AgentRunStatusInterrupted, "", "access_revoked", sanitizeRunErrorMessage("access_revoked"), nil, now); uErr == nil {
						o.untrackRun(thread.EnvironmentId, r.Id, thread, r)
					}
				}
			}
		}
		return
	}

	runs, err := o.store.ListRunsByThread(masterCtx, thread.Id, 0)
	if err != nil {
		// Always reschedule on transient DB read errors (even when runner is disconnected so
		// pending wake retries are never silently abandoned during a DB hiccup).
		o.scheduleQueuedDrain(thread.Id, nextDrainDelay(retryDelay))
		return
	}
	for _, r := range runs {
		if r.Status == model.AgentRunStatusRunning ||
			r.Status == model.AgentRunStatusWaitingApproval ||
			r.Status == model.AgentRunStatusWaitingInput ||
			(r.Status == model.AgentRunStatusQueued && (o.isRunDispatchedOnConn(thread.EnvironmentId, r.Id) || (o.isRunDispatched(r.Id) && !o.isHelloCompletedForCurrentConn(thread.EnvironmentId)))) {
			if !o.gateway.IsConnected(thread.EnvironmentId) && r.Status != model.AgentRunStatusQueued && o.resolveLivePeerForEnv(masterCtx, thread.EnvironmentId) != "" {
				o.releaseRemoteRunTracking(thread.EnvironmentId, r.Id)
			}
			return // Another run is already executing or in-flight to the current runner connection.
		}
	}
	for _, r := range runs {
		if r.Status != model.AgentRunStatusQueued {
			continue
		}
		o.mu.Lock()
		queuedReq, hasQueued := o.queuedRunPrompt[r.Id]
		o.mu.Unlock()

		var triggerPost *model.Post
		prompt := queuedReq.Prompt
		if r.TriggerPostId != "" {
			p, pErr := o.host.GetPost(masterCtx, r.TriggerPostId)
			if pErr != nil || p == nil {
				if !hasQueued {
					// Never dispatch an empty prompt after restart when trigger post lookup failed.
					o.host.Logger().Warn("Failed to recover trigger post for queued agent run",
						mlog.String("run_id", r.Id),
						mlog.String("trigger_post_id", r.TriggerPostId),
						mlog.Err(pErr),
					)
					var notFound *store.ErrNotFound
					if pErr != nil && !errors.As(pErr, &notFound) && o.isEnvConnectedByID(masterCtx, thread.EnvironmentId) {
						o.scheduleQueuedDrain(thread.Id, nextDrainDelay(retryDelay))
					}
					return
				}
			} else {
				triggerPost = p
				if !hasQueued {
					prompt = p.Message
				}
			}
		}

		o.mu.Lock()
		origAdmittedRev := o.admittedEnvRevByRun[r.Id]
		origAdmittedOwner := o.admittedOwnerByRun[r.Id]
		o.mu.Unlock()
		var (
			gen    uint64
			remote bool
		)
		// In clustered mode, ALWAYS verify authoritative master DB ownership before allowing local
		// dispatch so a surviving stale verified local socket on this pod can NEVER steal a queued
		// turn after ownership moved away or when master lookup fails transiently (Major #2).
		if o.runnerRouter != nil {
			env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
			if envErr != nil {
				if isStoreNotFound(envErr) {
					return
				}
				o.scheduleQueuedDrain(thread.Id, nextDrainDelay(retryDelay))
				return
			}
			if env == nil || env.DeleteAt != 0 {
				return
			}
			dbOwner := strings.TrimSpace(env.ConnectedNodeId)
			switch {
			case dbOwner == o.nodeID:
				// Positive current local ownership confirmed -> dispatch locally, preserving
				// captured admission metadata if this pod originally admitted the run.
				if origAdmittedRev > 0 && origAdmittedOwner == o.nodeID {
					gen, remote, err = o.dispatchRunToRunnerWithAdmission(masterCtx, thread, r, prompt, triggerPost, runs, true, o.nodeID, origAdmittedRev)
				} else {
					gen, remote, err = o.dispatchRunToRunner(masterCtx, thread, r, prompt, triggerPost, runs)
				}
			case dbOwner != "":
				// Authoritative owner is a remote pod -> route strictly to dbOwner (NEVER local).
				if origAdmittedRev > 0 && origAdmittedOwner == dbOwner {
					gen, remote, err = o.dispatchRunToRunnerWithAdmission(masterCtx, thread, r, prompt, triggerPost, runs, true, dbOwner, origAdmittedRev)
				} else {
					gen, remote, err = o.dispatchRunToRunnerWithAdmission(masterCtx, thread, r, prompt, triggerPost, runs, false, dbOwner, 0)
				}
			default:
				// No current owner in DB -> runner offline; never dispatch to a stale local socket.
				err = ErrRunnerNotConnected
			}
		} else {
			gen, remote, err = o.dispatchRunToRunner(masterCtx, thread, r, prompt, triggerPost, runs)
		}
		if err != nil {
			if errors.Is(err, ErrRunnerConnChanged) {
				o.mu.Lock()
				delete(o.admittedEnvRevByRun, r.Id)
				delete(o.admittedOwnerByRun, r.Id)
				delete(o.pendingRemoteAdmission, r.Id)
				o.mu.Unlock()
				return
			}
			if hasQueued {
				o.mu.Lock()
				o.queuedRunPrompt[r.Id] = StartTurnRequest{
					Prompt:          prompt,
					TriggerPostID:   r.TriggerPostId,
					ReasoningEffort: queuedReq.ReasoningEffort,
				}
				o.mu.Unlock()
			} else if prompt != "" {
				// Only cache recovered metadata if we successfully resolved the run's persisted effort;
				// on a transient GetPost error, leave queuedRunPrompt unset so the next retry re-reads it.
				canCache := true
				retainedEffort := thread.ReasoningEffort
				if r.ResponsePostId != "" && o.host != nil {
					respPost, postErr := o.getPostMasterRaw(masterCtx, r.ResponsePostId)
					if postErr != nil {
						var notFound *store.ErrNotFound
						if !errors.As(postErr, &notFound) {
							canCache = false
						}
					} else if respPost != nil {
						if rawEffort, ok := respPost.Props["harness_reasoning_effort"].(string); ok {
							retainedEffort = rawEffort
						}
					}
				}
				if canCache {
					o.mu.Lock()
					o.queuedRunPrompt[r.Id] = StartTurnRequest{
						Prompt:          prompt,
						TriggerPostID:   r.TriggerPostId,
						ReasoningEffort: retainedEffort,
					}
					o.mu.Unlock()
				}
			}
			if errors.Is(err, ErrRunnerNotConnected) {
				if o.provisioner.Kind() != model.AgentProvisionerExternal {
					if !o.autoWakeManagedEnv(masterCtx, thread.EnvironmentId) {
						o.scheduleQueuedDrain(thread.Id, nextWakeRetryDelay(retryDelay))
					}
				}
			} else if errors.Is(err, ErrRunnerQueueFull) || errors.Is(err, ErrPeerUnavailable) || errors.Is(err, ErrPeerRoutingUnsupported) || o.isEnvConnectedByID(masterCtx, thread.EnvironmentId) {
				o.scheduleQueuedDrain(thread.Id, nextDrainDelay(retryDelay))
			}
			return
		}
		if remote {
			if gen > 0 {
				o.deferRemoteDispatchedHandoff(thread.Id, thread.EnvironmentId, r.Id, r.DriverKind)
			}
			o.releaseRemoteRunTracking(thread.EnvironmentId, r.Id)
		} else {
			o.markRunDispatchedForEnv(thread.EnvironmentId, r.Id, gen)
		}
		return
	}
}

func (o *Orchestrator) remoteAdmissionMaxBackoffDuration() time.Duration {
	o.mu.Lock()
	override := o.remoteAdmissionMaxBackoff
	o.mu.Unlock()
	if override > 0 {
		return override
	}
	return defaultRemoteAdmissionMaxBackoff
}

func (o *Orchestrator) scheduleRemoteAdmissionRetry(threadID, runID string, delay time.Duration) {
	if threadID == "" || runID == "" {
		return
	}
	maxBackoff := o.remoteAdmissionMaxBackoffDuration()
	if delay <= 0 {
		delay = min(25*time.Millisecond, maxBackoff)
	}
	if delay > maxBackoff {
		delay = maxBackoff
	}
	timerKey := "remote_admit:" + runID
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	if prev, ok := o.drainTimers[timerKey]; ok && prev != nil {
		prev.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		o.mu.Lock()
		closed := o.closed
		if o.drainTimers[timerKey] == timer {
			delete(o.drainTimers, timerKey)
		}
		entry, ok := o.pendingRemoteAdmission[runID]
		if !ok || closed {
			o.mu.Unlock()
			return
		}
		entry.attempts++
		o.pendingRemoteAdmission[runID] = entry
		queuedReq := o.queuedRunPrompt[runID]
		o.mu.Unlock()

		unlockThread := o.lockThread(threadID)
		defer unlockThread()

		// Bound each retry attempt independently and keep retrying with capped exponential backoff
		// (NO fixed attempt cutoff!) until ack, non-queued state, definite fence rejection, or shutdown (Major #5).
		attemptCtx, attemptCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer attemptCancel()
		masterCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()).WithContext(attemptCtx))
		nextDelay := min(delay*2, o.remoteAdmissionMaxBackoffDuration())

		run, getErr := o.store.GetRun(masterCtx, runID)
		if getErr != nil {
			if isStoreNotFound(getErr) {
				o.releaseRemoteRunTracking(entry.envID, runID)
				return
			}
			o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
			return
		}
		if run == nil || run.Status != model.AgentRunStatusQueued {
			o.releaseRemoteRunTracking(entry.envID, runID)
			return
		}
		thread, thErr := o.store.GetThread(masterCtx, threadID)
		if thErr != nil || thread == nil || thread.ArchivedAt != 0 || thread.DeleteAt != 0 {
			if thErr != nil && !isStoreNotFound(thErr) {
				o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
				return
			}
			o.releaseRemoteRunTracking(entry.envID, runID)
			return
		}
		// Re-check authoritative master DB ownership before retrying so a retry captured for Pod B
		// can NEVER target Pod B's superseded socket after ownership has moved to Pod C or cleared
		// (CR #4876232251). Keep entry.ownerNodeID as admission evidence, not stale send authority!
		env, envErr := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
		if envErr != nil {
			if isStoreNotFound(envErr) {
				o.releaseRemoteRunTracking(entry.envID, runID)
				return
			}
			o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
			return
		}
		if env == nil || env.DeleteAt != 0 {
			o.releaseRemoteRunTracking(entry.envID, runID)
			return
		}
		dbOwner := strings.TrimSpace(env.ConnectedNodeId)
		if entry.ownerNodeID != "" && dbOwner != entry.ownerNodeID {
			o.releaseRemoteRunTracking(entry.envID, runID)
			if dbOwner == o.nodeID && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
				o.scheduleQueuedDrain(threadID, 25*time.Millisecond)
			}
			return
		}
		// Only cancel remote admission retry due to a local socket when the retry did NOT capture
		// a specific remote owner node; if entry.ownerNodeID names another pod (and DB still confirms
		// entry.ownerNodeID owns the env), a stale or reappearing local socket on this pod MUST NEVER
		// suppress delivery to entry.ownerNodeID (Major #3).
		if (entry.ownerNodeID == "" || entry.ownerNodeID == o.nodeID) && o.gateway != nil && o.gateway.IsConnected(thread.EnvironmentId) {
			o.mu.Lock()
			delete(o.pendingRemoteAdmission, runID)
			o.mu.Unlock()
			return
		}
		runs, listErr := o.store.ListRunsByThread(masterCtx, threadID, 0)
		if listErr != nil {
			o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
			return
		}
		var triggerPost *model.Post
		prompt := queuedReq.Prompt
		if run.TriggerPostId != "" && o.host != nil {
			p, pErr := o.host.GetPost(masterCtx, run.TriggerPostId)
			if pErr != nil && !isStoreNotFound(pErr) {
				// Retry transient trigger-post reads before building the payload so attachment-only
				// turns are never dispatched without their authorized trigger post (CR #4875560034).
				o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
				return
			}
			if pErr == nil && p != nil {
				triggerPost = p
				if prompt == "" {
					prompt = p.Message
				}
			}
		}
		gen, remote, dErr := o.dispatchRunToRunnerWithAdmission(masterCtx, thread, run, prompt, triggerPost, runs, true, entry.ownerNodeID, entry.observedEnvRev)
		if dErr == nil && remote {
			if gen > 0 {
				o.deferRemoteDispatchedHandoff(thread.Id, thread.EnvironmentId, run.Id, run.DriverKind)
			}
			o.releaseRemoteRunTracking(thread.EnvironmentId, run.Id)
			return
		}
		if dErr != nil {
			var conflict *store.ErrConflict
			if errors.Is(dErr, ErrRunnerConnChanged) || errors.As(dErr, &conflict) || isStoreNotFound(dErr) {
				// Definite fence rejection (e.g. peer reconnected past observedEnvRev) or terminal run.
				o.releaseRemoteRunTracking(thread.EnvironmentId, run.Id)
				return
			}
		}
		o.scheduleRemoteAdmissionRetry(threadID, runID, nextDelay)
	})
	o.drainTimers[timerKey] = timer
	o.mu.Unlock()
}

func nextDrainDelay(cur time.Duration) time.Duration {
	next := cur * 2
	if next < 50*time.Millisecond {
		return 50 * time.Millisecond
	}
	if next > 500*time.Millisecond {
		return 500 * time.Millisecond
	}
	return next
}

func nextWakeRetryDelay(cur time.Duration) time.Duration {
	next := cur * 2
	if next < 50*time.Millisecond {
		return 50 * time.Millisecond
	}
	if next > 5*time.Second {
		return 5 * time.Second
	}
	return next
}

func (o *Orchestrator) scheduleQueuedDrain(threadID string, delay time.Duration) {
	if threadID == "" {
		return
	}
	if delay <= 0 {
		delay = 50 * time.Millisecond
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.closed {
		return
	}
	if _, exists := o.drainTimers[threadID]; exists {
		return
	}
	o.drainTimers[threadID] = time.AfterFunc(delay, func() {
		o.mu.Lock()
		delete(o.drainTimers, threadID)
		closed := o.closed
		o.mu.Unlock()
		if closed {
			return
		}
		rctx := request.EmptyContext(o.host.Logger())
		o.tryDispatchNextQueuedWithDelay(rctx, threadID, delay)
	})
}

// MarkEnvironmentReset records that an environment's pod or runtime session state was reset
// (e.g. pod_recreated on wake/suspend or environment_reset after prolonged disconnect/restart)
// so each thread's next turn attaches a fallback portable context handoff.
func (o *Orchestrator) MarkEnvironmentReset(envID string, reason string) {
	if envID == "" {
		return
	}
	if strings.TrimSpace(reason) == "" {
		reason = HandoffTriggerEnvironmentReset
	}
	o.mu.Lock()
	o.handoffSeq++
	o.envReset[envID] = envResetState{
		gen:    o.handoffSeq,
		reason: reason,
	}
	o.mu.Unlock()
}

// MarkThreadHandoff schedules a portable context handoff for the thread's next turn.
func (o *Orchestrator) MarkThreadHandoff(threadID string, reason string) {
	o.setThreadHandoff(threadID, "", reason, "")
}

func (o *Orchestrator) setThreadHandoff(threadID string, envID string, reason string, targetDriver model.AgentDriverKind) {
	if threadID == "" {
		return
	}
	if strings.TrimSpace(reason) == "" {
		reason = HandoffTriggerSessionLost
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	// Never downgrade an already-pending driver_switch for the same driver to a generic session_lost.
	if reason == HandoffTriggerSessionLost {
		if existing, ok := o.handoffReason[threadID]; ok && existing.reason == HandoffTriggerDriverSwitch {
			if targetDriver == "" || existing.targetDriver == "" || existing.targetDriver == targetDriver {
				return
			}
		}
	}
	o.handoffSeq++
	o.handoffReason[threadID] = pendingHandoff{
		envID:        envID,
		reason:       reason,
		targetDriver: targetDriver,
		seq:          o.handoffSeq,
	}
}

func (o *Orchestrator) purgeThreadHandoffState(threadID string) {
	if threadID == "" {
		return
	}
	o.mu.Lock()
	delete(o.handoffReason, threadID)
	delete(o.threadResetGen, threadID)
	delete(o.remoteDispatchedHandoff, threadID)
	o.mu.Unlock()
}

func (o *Orchestrator) purgeEnvironmentHandoffState(envID string, threadIDs []string) {
	if envID == "" {
		return
	}
	o.mu.Lock()
	delete(o.envReset, envID)
	for _, tid := range threadIDs {
		delete(o.handoffReason, tid)
		delete(o.threadResetGen, tid)
		delete(o.remoteDispatchedHandoff, tid)
	}
	for tid, entry := range o.handoffReason {
		if entry.envID == envID {
			delete(o.handoffReason, tid)
		}
	}
	for tid, entry := range o.threadResetGen {
		if entry.envID == envID {
			delete(o.threadResetGen, tid)
		}
	}
	for tid, entry := range o.remoteDispatchedHandoff {
		if entry.envID == envID {
			delete(o.remoteDispatchedHandoff, tid)
		}
	}
	o.mu.Unlock()
}

type remoteDispatchedHandoffEntry struct {
	runID     string
	envID     string
	runDriver model.AgentDriverKind
	info      dispatchedHandoffInfo
}

func (o *Orchestrator) deferRemoteDispatchedHandoff(threadID, envID, runID string, runDriver model.AgentDriverKind) {
	if threadID == "" || runID == "" {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	info, ok := o.dispatchedHandoff[runID]
	if !ok {
		return
	}
	delete(o.dispatchedHandoff, runID)
	o.remoteDispatchedHandoff[threadID] = remoteDispatchedHandoffEntry{
		runID:     runID,
		envID:     envID,
		runDriver: runDriver,
		info:      info,
	}
}

func (o *Orchestrator) reconcileRemoteDispatchedHandoff(thread *model.AgentThread, currentRun *model.AgentRun, runs []*model.AgentRun) {
	if thread == nil {
		return
	}
	o.mu.Lock()
	entry, ok := o.remoteDispatchedHandoff[thread.Id]
	if !ok {
		o.mu.Unlock()
		return
	}
	o.mu.Unlock()

	// Find the previously remote-dispatched run in Postgres history.
	var prevRun *model.AgentRun
	for _, r := range runs {
		if r != nil && r.Id == entry.runID {
			prevRun = r
			break
		}
	}

	confirmedStarted := prevRun != nil && (prevRun.StartedAt > 0 ||
		prevRun.Status == model.AgentRunStatusRunning ||
		prevRun.Status == model.AgentRunStatusWaitingApproval ||
		prevRun.Status == model.AgentRunStatusWaitingInput ||
		prevRun.Status == model.AgentRunStatusCompleted)

	// Clear the deferred record once we know its outcome (started/completed, terminal failure before
	// start, or retrying the exact same queued run). Only consume handoffReason/threadResetGen when
	// the runner confirmed start or completion.
	shouldClear := confirmedStarted ||
		(currentRun != nil && currentRun.Id == entry.runID) ||
		(prevRun != nil && prevRun.Status.IsTerminal()) ||
		prevRun == nil
	if !shouldClear {
		return
	}

	o.mu.Lock()
	defer o.mu.Unlock()
	curEntry, stillExists := o.remoteDispatchedHandoff[thread.Id]
	if !stillExists || curEntry.runID != entry.runID {
		return
	}
	delete(o.remoteDispatchedHandoff, thread.Id)
	if !confirmedStarted {
		return
	}
	o.applyConsumedHandoffLocked(thread.Id, entry.envID, entry.info, entry.runDriver, thread.DriverKind)
}

func (o *Orchestrator) markHandoffDispatched(runID string, info dispatchedHandoffInfo) {
	if runID == "" {
		return
	}
	o.mu.Lock()
	o.dispatchedHandoff[runID] = info
	o.mu.Unlock()
}

func (o *Orchestrator) consumeDispatchedHandoff(threadID, envID, runID string, runDriver, currentThreadDriver model.AgentDriverKind) {
	o.mu.Lock()
	defer o.mu.Unlock()
	info, ok := o.dispatchedHandoff[runID]
	if !ok {
		return
	}
	delete(o.dispatchedHandoff, runID)
	o.applyConsumedHandoffLocked(threadID, envID, info, runDriver, currentThreadDriver)
}

func (o *Orchestrator) applyConsumedHandoffLocked(threadID, envID string, info dispatchedHandoffInfo, runDriver, currentThreadDriver model.AgentDriverKind) {
	// If the thread switched to a different driver between dispatch and run.started/completed,
	// this older run MUST NOT consume the new driver's pending handoff or advance threadResetGen.
	if currentThreadDriver != "" {
		if (info.driverKind != "" && info.driverKind != currentThreadDriver) ||
			(runDriver != "" && runDriver != currentThreadDriver) {
			return
		}
	}
	if info.threadSeq > 0 {
		if cur, exists := o.handoffReason[threadID]; exists && cur.seq <= info.threadSeq {
			if cur.targetDriver == "" || runDriver == "" || cur.targetDriver == runDriver {
				delete(o.handoffReason, threadID)
			}
		}
	}
	if info.envResetGen > 0 {
		cur := o.threadResetGen[threadID]
		if info.envResetGen > cur.gen {
			o.threadResetGen[threadID] = threadResetEntry{
				envID: envID,
				gen:   info.envResetGen,
			}
		}
	}
}

type dispatchHandoffPlan struct {
	triggerReason string
	compact       bool
	dispatchInfo  dispatchedHandoffInfo
}

func (o *Orchestrator) resolveHandoffForDispatch(thread *model.AgentThread, run *model.AgentRun, runs []*model.AgentRun) dispatchHandoffPlan {
	o.reconcileRemoteDispatchedHandoff(thread, run, runs)

	var lastTerminal *model.AgentRun
	for _, r := range runs {
		if r == nil || !r.Status.IsTerminal() || r.Id == run.Id {
			continue
		}
		if lastTerminal == nil || r.CreateAt > lastTerminal.CreateAt || (r.CreateAt == lastTerminal.CreateAt && r.Id > lastTerminal.Id) {
			lastTerminal = r
		}
	}

	o.mu.Lock()
	pending, hasPending := o.handoffReason[thread.Id]
	resetState, hasReset := o.envReset[thread.EnvironmentId]
	syncedGen := o.threadResetGen[thread.Id].gen
	o.mu.Unlock()

	sameDriver := run.DriverKind == thread.DriverKind
	pendingMatchesRun := sameDriver && hasPending && (pending.targetDriver == "" || pending.targetDriver == run.DriverKind)
	resetPending := hasReset && resetState.gen > syncedGen

	var info dispatchedHandoffInfo
	if sameDriver {
		info.driverKind = run.DriverKind
		if resetPending {
			info.envResetGen = resetState.gen
		}
		if pendingMatchesRun {
			info.threadSeq = pending.seq
		}
	}

	// Brand-new thread with no terminal history: nothing to hand off, though we still pass
	// dispatchInfo so any pre-first-turn pending driver_switch/reset is cleanly synced once started.
	if lastTerminal == nil {
		return dispatchHandoffPlan{
			dispatchInfo: info,
		}
	}

	plan := dispatchHandoffPlan{
		dispatchInfo: info,
	}

	driverChangedFromLast := lastTerminal.DriverKind != "" && run.DriverKind != "" && lastTerminal.DriverKind != run.DriverKind

	// Case 1: Old-driver queued run dispatched after thread already switched to a different driver.
	// Never consume the new driver's pending switch/reset; still attach portable context for this run.
	if !sameDriver {
		switch {
		case driverChangedFromLast:
			plan.triggerReason = HandoffTriggerDriverSwitch
		case resetPending:
			plan.triggerReason = resetState.reason
		default:
			plan.triggerReason = HandoffTriggerSessionLost
		}
		return plan
	}

	// Case 2: Active driver matches thread driver.
	// Strict priority: driver_switch > explicit non-session_lost pending > active envReset (pod_recreated / environment_reset) > session_lost > compact fallback.
	switch {
	case pendingMatchesRun && pending.reason == HandoffTriggerDriverSwitch:
		plan.triggerReason = HandoffTriggerDriverSwitch
	case thread.NativeThreadId == "" && driverChangedFromLast:
		plan.triggerReason = HandoffTriggerDriverSwitch
	case pendingMatchesRun && pending.reason != HandoffTriggerSessionLost:
		plan.triggerReason = pending.reason
	case resetPending:
		plan.triggerReason = resetState.reason
	case pendingMatchesRun || thread.NativeThreadId == "":
		plan.triggerReason = HandoffTriggerSessionLost
	default:
		// Resumed turn (NativeThreadId != "") with terminal history: attach a compact fallback handoff
		// so unexpected resume misses (e.g., pod restart inside grace window or cleared session files)
		// recover immediately in the same startTurn without losing context.
		plan.triggerReason = HandoffTriggerSessionLost
		plan.compact = true
	}
	return plan
}

func (o *Orchestrator) buildContextHandoff(rctx request.CTX, thread *model.AgentThread, reason string) *ContextHandoff {
	handoff, err := BuildContextHandoff(rctx, o.store, o.host, thread, reason, DefaultHandoffOptions())
	if err != nil {
		o.host.Logger().Warn("Failed to build portable context handoff",
			mlog.String("thread_id", thread.Id),
			mlog.String("reason", reason),
			mlog.Err(err),
		)
		return nil
	}
	return handoff
}

func (o *Orchestrator) providerSupportsSteer(rctx request.CTX, thread *model.AgentThread) bool {
	providers, err := o.store.ListProviderInstancesByEnv(rctx, thread.EnvironmentId)
	if err != nil {
		return false
	}
	for _, p := range providers {
		if thread.ProviderInstanceId != "" && p.Id == thread.ProviderInstanceId {
			return p.Capabilities.SupportsSteer
		}
	}
	for _, p := range providers {
		if p.DriverKind == thread.DriverKind && p.Enabled {
			return p.Capabilities.SupportsSteer
		}
	}
	return false
}

func (o *Orchestrator) markRunDispatched(runID string, connGen uint64) {
	o.mu.Lock()
	if prev, ok := o.dispatchedRuns[runID]; !ok || connGen > prev {
		o.dispatchedRuns[runID] = connGen
	}
	o.mu.Unlock()
}

// markRunDispatchedForEnv records a dispatch generation serialized under the per-environment
// lifecycle mutex ONLY if the environment has not already moved to a newer runner connection
// generation, preventing a late write on an old socket from blocking reconnect drain or racing
// with a queued stop CAS (Major #5).
func (o *Orchestrator) markRunDispatchedForEnv(envID, runID string, connGen uint64) {
	if envID != "" && o.gateway != nil {
		_, _ = o.gateway.WithEnvConnGen(envID, func(curGen uint64) (bool, error) {
			if curGen > connGen {
				return false, nil
			}
			o.markRunDispatched(runID, connGen)
			return true, nil
		})
		return
	}
	o.markRunDispatched(runID, connGen)
}

func (o *Orchestrator) clearRunDispatched(runID string) {
	o.mu.Lock()
	delete(o.dispatchedRuns, runID)
	o.mu.Unlock()
}

func (o *Orchestrator) isRunDispatched(runID string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	_, ok := o.dispatchedRuns[runID]
	return ok
}

// isRunDispatchedOnConn returns true only if runID was dispatched and its recorded connection
// generation is not older than the environment's current active runner connection generation.
func (o *Orchestrator) dispatchedGenForRun(envID, runID string) uint64 {
	if envID == "" || runID == "" || o.gateway == nil {
		return 0
	}
	curGen := o.gateway.CurrentConnGen(envID)
	if curGen == 0 {
		return 0
	}
	o.mu.Lock()
	dispatchedGen, ok := o.dispatchedRuns[runID]
	o.mu.Unlock()
	if !ok || dispatchedGen != curGen {
		return 0
	}
	return dispatchedGen
}

func (o *Orchestrator) isRunDispatchedOnConn(envID, runID string) bool {
	o.mu.Lock()
	dispatchedGen, ok := o.dispatchedRuns[runID]
	o.mu.Unlock()
	if !ok {
		return false
	}
	if envID != "" && o.gateway != nil {
		if curGen := o.gateway.CurrentConnGen(envID); curGen > 0 && dispatchedGen < curGen {
			return false
		}
	}
	return true
}

func (o *Orchestrator) projectionMetaForRun(thread *model.AgentThread, run *model.AgentRun) RunProjectionMeta {
	o.mu.Lock()
	meta, ok := o.activeRunMeta[run.Id]
	o.mu.Unlock()
	if ok {
		return meta
	}
	return RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}
}

func (o *Orchestrator) trackRun(envID string, meta RunProjectionMeta) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.activeRunMeta[meta.RunID] = meta
	if o.activeEnvRuns[envID] == nil {
		o.activeEnvRuns[envID] = make(map[string]struct{})
	}
	o.activeEnvRuns[envID][meta.RunID] = struct{}{}
}

func (o *Orchestrator) untrackRun(envID, runID string, thread *model.AgentThread, run *model.AgentRun) RunProjectionMeta {
	o.mu.Lock()
	meta, ok := o.activeRunMeta[runID]
	delete(o.activeRunMeta, runID)
	delete(o.dispatchedRuns, runID)
	delete(o.admittedOnGen, runID)
	delete(o.admittedEnvRevByRun, runID)
	delete(o.admittedOwnerByRun, runID)
	delete(o.pendingRemoteAdmission, runID)
	delete(o.pendingReplayVersion, runID)
	delete(o.queuedRunPrompt, runID)
	delete(o.dispatchedHandoff, runID)
	delete(o.runUploadQuotas, runID)
	if set := o.activeEnvRuns[envID]; set != nil {
		delete(set, runID)
	}
	onUntracked := o.onRunUntracked
	o.mu.Unlock()

	if onUntracked != nil && runID != "" {
		onUntracked(runID)
	}

	if !ok && thread != nil && run != nil {
		meta = RunProjectionMeta{
			RunID:          run.Id,
			ThreadID:       thread.Id,
			OwnerUserID:    thread.OwnerUserId,
			ResponsePostID: run.ResponsePostId,
		}
	}
	return meta
}

func (o *Orchestrator) cancelTrackedEnvStreams(rctx request.CTX, envID string, reason string) {
	o.cancelTrackedEnvStreamsForGen(rctx, envID, 0, reason)
}

func (o *Orchestrator) cancelTrackedEnvStreamsForGen(rctx request.CTX, envID string, maxGen uint64, reason string) {
	o.mu.Lock()
	set := o.activeEnvRuns[envID]
	metas := make([]RunProjectionMeta, 0, len(set))
	clearedIDs := make([]string, 0, len(set))
	for id := range set {
		if maxGen > 0 {
			if gen, ok := o.dispatchedRuns[id]; ok && gen > maxGen {
				continue
			}
		}
		if meta, ok := o.activeRunMeta[id]; ok {
			metas = append(metas, meta)
		}
		clearedIDs = append(clearedIDs, id)
		delete(set, id)
		delete(o.activeRunMeta, id)
		delete(o.dispatchedRuns, id)
		delete(o.admittedOnGen, id)
		delete(o.pendingReplayVersion, id)
		delete(o.queuedRunPrompt, id)
		delete(o.dispatchedHandoff, id)
		delete(o.runUploadQuotas, id)
	}
	if len(set) == 0 {
		delete(o.activeEnvRuns, envID)
	}
	onUntracked := o.onRunUntracked
	o.mu.Unlock()

	if onUntracked != nil {
		for _, id := range clearedIDs {
			onUntracked(id)
		}
	}

	// Serialize each run's terminal cancellation projection under o.lockRun(meta.RunID) so
	// environment-wide force-suspend / delete / disconnect cleanup can NEVER interleave with
	// an in-flight approval/request projection and allow a delayed "continue" after "cancel" (Major #2).
	for _, meta := range metas {
		unlockRun := o.lockRun(meta.RunID)
		o.projector.CancelRuns(rctx, []RunProjectionMeta{meta}, reason)
		unlockRun()
	}
}

type detachedSnapshotEntry struct {
	snap     *DetachedRunSnapshot
	cachedAt time.Time
}

func runIDsFromRuns(runs []*model.AgentRun) []string {
	if len(runs) == 0 {
		return nil
	}
	ids := make([]string, 0, len(runs))
	seen := make(map[string]struct{}, len(runs))
	for _, r := range runs {
		if r == nil || r.Id == "" {
			continue
		}
		if _, dup := seen[r.Id]; !dup {
			seen[r.Id] = struct{}{}
			ids = append(ids, r.Id)
		}
	}
	return ids
}

func (o *Orchestrator) cacheDetachedSnapshotLocked(snap *DetachedRunSnapshot) {
	if snap == nil || snap.RunID == "" {
		return
	}
	if o.detachedSnapshots == nil {
		o.detachedSnapshots = make(map[string]detachedSnapshotEntry)
	}
	// Never silently evict an unacknowledged snapshot on capacity pressure without durable
	// confirmation: entries are removed via ackDetachedSnapshots OR verified durable reconciliation
	// in reconcileDetachedSnapshots (triggered periodically and on capacity pressure, Major #9).
	o.detachedSnapshots[snap.RunID] = detachedSnapshotEntry{
		snap:     snap,
		cachedAt: time.Now(),
	}
	if len(o.detachedSnapshots) >= detachedSnapshotPressureThreshold && !o.detachedSnapshotReconcileRunning && !o.closed && o.store != nil {
		o.detachedSnapshotReconcileRunning = true
		go func() {
			defer func() {
				o.mu.Lock()
				o.detachedSnapshotReconcileRunning = false
				o.mu.Unlock()
			}()
			var logger mlog.LoggerIFace
			if o.host != nil {
				logger = o.host.Logger()
			}
			rctx := store.RequestContextWithMaster(request.EmptyContext(logger))
			o.reconcileDetachedSnapshots(rctx, 0)
		}()
	}
}

func (o *Orchestrator) detachedSnapshotMinAge() time.Duration {
	o.mu.Lock()
	override := o.detachedSnapshotReconcileAge
	o.mu.Unlock()
	if override > 0 {
		return override
	}
	return defaultDetachedSnapshotReconcileAge
}

// reconcileDetachedSnapshots verifies aged unacknowledged detached snapshots against PostgreSQL
// (GetRun + GetPost) and evicts entries whose run is durably terminal and whose repair marker
// is cleared or response post is already terminal/deleted, so a lost remote ACK never leaks
// memory forever while unfinalized runs stay safely retained (Major #9).
func (o *Orchestrator) reconcileDetachedSnapshots(masterCtx request.CTX, minAge time.Duration) int {
	if o == nil || o.store == nil || o.isClosed() {
		return 0
	}
	type candidate struct {
		runID    string
		cachedAt time.Time
	}
	now := time.Now()
	o.mu.Lock()
	candidates := make([]candidate, 0, min(len(o.detachedSnapshots), detachedSnapshotReconcileBatchLimit))
	for runID, entry := range o.detachedSnapshots {
		if minAge > 0 && now.Sub(entry.cachedAt) < minAge {
			continue
		}
		candidates = append(candidates, candidate{runID: runID, cachedAt: entry.cachedAt})
		if len(candidates) >= detachedSnapshotReconcileBatchLimit {
			break
		}
	}
	o.mu.Unlock()
	if len(candidates) == 0 {
		return 0
	}

	evicted := 0
	for _, cand := range candidates {
		if o.isClosed() {
			break
		}
		run, err := o.store.GetRun(masterCtx, cand.runID)
		safeToEvict := false
		if err != nil {
			if isStoreNotFound(err) {
				safeToEvict = true
			}
		} else if run != nil && run.Status.IsTerminal() && run.ErrorCode != "access_revoked_pending" {
			postFinalized := false
			if run.ResponsePostId == "" || o.host == nil {
				postFinalized = !run.PostRepairPending
			} else {
				post, postErr := o.getPostMasterRaw(masterCtx, run.ResponsePostId)
				if postErr != nil {
					if isStoreNotFound(postErr) {
						postFinalized = true
					}
				} else if post == nil || post.DeleteAt != 0 {
					postFinalized = true
				} else if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
					postFinalized = true
				}
			}
			// Evict when the durable repair marker is cleared AND the post is confirmed finalized/missing
			// (or if the post itself is already durably terminal/deleted, in which case every repair path
			// adopts the terminal post verbatim and no longer needs the snapshot).
			if postFinalized || !run.PostRepairPending {
				if run.ResponsePostId == "" || postFinalized {
					safeToEvict = true
				}
			}
		}
		if !safeToEvict {
			continue
		}
		unlockRun := o.lockRun(cand.runID)
		o.mu.Lock()
		if cur, ok := o.detachedSnapshots[cand.runID]; ok && cur.cachedAt.Equal(cand.cachedAt) {
			delete(o.detachedSnapshots, cand.runID)
			evicted++
		}
		o.mu.Unlock()
		unlockRun()
	}
	return evicted
}

func (o *Orchestrator) cachedDetachedSnapshot(runID string) *DetachedRunSnapshot {
	if runID == "" {
		return nil
	}
	o.mu.Lock()
	entry, ok := o.detachedSnapshots[runID]
	o.mu.Unlock()
	if ok && entry.snap != nil {
		return entry.snap
	}
	return nil
}

// encodePostRepairMarkerForEnv encodes a durable post-repair marker always carrying the actual
// warm socket owner (including self o.nodeID when this pod owns the socket) so a competing sweep
// on another pod can fetch pendingRepairSnapshots / detachedSnapshots if this pod's post write fails (Major #2).
func (o *Orchestrator) encodePostRepairMarkerForEnv(reason string, env *model.AgentEnvironment) string {
	warmOwner := ""
	if env != nil {
		warmOwner = strings.TrimSpace(env.ConnectedNodeId)
	}
	if warmOwner == "" && env != nil && o.isEnvConnected(env) {
		warmOwner = o.nodeID
	}
	if warmOwner != "" {
		return model.EncodePostRepairMarkerWithOwner(reason, warmOwner)
	}
	return model.EncodePostRepairMarker(reason)
}

// localWarmSnapshotForRunLocked (caller MUST hold o.lockRun(runID)) returns this pod's warm
// detached snapshot for runID — checking detachedSnapshots and pendingRepairSnapshots first,
// and detaching any still-live projector stream ONLY when explicitlyStampedOwner is true
// (ownerNodeID == o.nodeID) so an unowned marker never pulls a stale pre-failover local stream.
func (o *Orchestrator) localWarmSnapshotForRunLocked(runID string, explicitlyStampedOwner bool) *DetachedRunSnapshot {
	if runID == "" {
		return nil
	}
	if cached := o.cachedDetachedSnapshot(runID); cached != nil {
		return cached
	}
	if pending := o.pendingRepairSnapshot(runID); pending != nil {
		return pending
	}
	if explicitlyStampedOwner && o.projector != nil {
		if snap, ok := o.projector.DetachStreamSnapshot(runID); ok && snap != nil {
			o.mu.Lock()
			o.cacheDetachedSnapshotLocked(snap)
			o.mu.Unlock()
			return snap
		}
	}
	return nil
}

func (o *Orchestrator) ackDetachedSnapshots(runIDs []string) {
	if len(runIDs) == 0 {
		return
	}
	o.mu.Lock()
	for _, id := range runIDs {
		delete(o.detachedSnapshots, id)
		delete(o.pendingRepairSnapshots, id)
	}
	o.mu.Unlock()
}

// detachTrackedEnvStreamsForRuns untracks ONLY the explicitly confirmed interrupted runIDs (an
// empty requestedRunIDs slice is a strict no-op and NEVER detaches all tracked runs, Major #7),
// acquires o.lockRun(runID) BEFORE checking the detached cache AND detaching from Projector so
// concurrent fetches serialize cleanly (Major #9), and caches each detached snapshot until
// acknowledged via ackDetachedSnapshots (Major #8).
func (o *Orchestrator) detachTrackedEnvStreamsForRuns(envID string, requestedRunIDs []string) []*DetachedRunSnapshot {
	if len(requestedRunIDs) == 0 {
		return nil
	}
	uniqueIDs := make([]string, 0, len(requestedRunIDs))
	seen := make(map[string]struct{}, len(requestedRunIDs))
	for _, id := range requestedRunIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return nil
	}

	o.mu.Lock()
	var set map[string]struct{}
	if envID != "" {
		set = o.activeEnvRuns[envID]
	}
	untrackedIDs := make([]string, 0, len(uniqueIDs))
	for _, id := range uniqueIDs {
		wasTracked := false
		if set != nil {
			if _, ok := set[id]; ok {
				delete(set, id)
				wasTracked = true
			}
		} else if envID == "" {
			for eID, eSet := range o.activeEnvRuns {
				if _, ok := eSet[id]; ok {
					delete(eSet, id)
					wasTracked = true
					if len(eSet) == 0 {
						delete(o.activeEnvRuns, eID)
					}
				}
			}
		}
		if _, ok := o.activeRunMeta[id]; ok {
			wasTracked = true
		}
		delete(o.activeRunMeta, id)
		delete(o.dispatchedRuns, id)
		delete(o.admittedOnGen, id)
		delete(o.admittedEnvRevByRun, id)
		delete(o.admittedOwnerByRun, id)
		delete(o.pendingRemoteAdmission, id)
		delete(o.pendingReplayVersion, id)
		delete(o.queuedRunPrompt, id)
		delete(o.dispatchedHandoff, id)
		delete(o.runUploadQuotas, id)
		if wasTracked {
			untrackedIDs = append(untrackedIDs, id)
		}
	}
	if set != nil && len(set) == 0 {
		delete(o.activeEnvRuns, envID)
	}
	onUntracked := o.onRunUntracked
	o.mu.Unlock()

	if onUntracked != nil {
		for _, id := range untrackedIDs {
			onUntracked(id)
		}
	}

	snaps := make([]*DetachedRunSnapshot, 0, len(uniqueIDs))
	for _, runID := range uniqueIDs {
		// Acquire lockRun BEFORE checking detachedSnapshots, pendingRepairSnapshots, AND detaching
		// from Projector so concurrent fetches and failed local post writes share the warm tail (Majors #2 & #9).
		unlockRun := o.lockRun(runID)
		o.mu.Lock()
		if entry, ok := o.detachedSnapshots[runID]; ok && entry.snap != nil {
			o.mu.Unlock()
			snaps = append(snaps, entry.snap)
			unlockRun()
			continue
		}
		if pendingSnap := o.pendingRepairSnapshots[runID]; pendingSnap != nil {
			o.cacheDetachedSnapshotLocked(pendingSnap)
			o.mu.Unlock()
			snaps = append(snaps, pendingSnap)
			unlockRun()
			continue
		}
		o.mu.Unlock()
		if snap, ok := o.projector.DetachStreamSnapshot(runID); ok && snap != nil {
			o.mu.Lock()
			o.cacheDetachedSnapshotLocked(snap)
			o.mu.Unlock()
			snaps = append(snaps, snap)
		}
		unlockRun()
	}
	return snaps
}

// cancelEnvStreamsWithRepair cancels and untracks ONLY the runs confirmed interrupted by Postgres
// during force-suspend or environment deletion. It merges any local or remote DetachedRunSnapshot,
// retains durable repair markers without finalizing stale checkpoints when remote snapshot transfer
// failed, acknowledges Pod A's cached snapshots after durable finalization succeeds, and schedules
// automatic retry on failure (Majors #8 & #9).
func (o *Orchestrator) cancelEnvStreamsWithRepair(
	masterCtx request.CTX,
	envID string,
	interruptedRuns []*model.AgentRun,
	remoteSnapshots map[string]*DetachedRunSnapshot,
	remoteOwnerNodeID string,
	transferFailed bool,
	reason string,
	errCode string,
	safeMsg string,
) {
	_, hasRepairMarker := model.DecodePostRepairReason(errCode)
	runByID := make(map[string]*model.AgentRun, len(interruptedRuns))
	orderedIDs := make([]string, 0, len(interruptedRuns))
	seen := make(map[string]struct{}, len(interruptedRuns))
	for _, r := range interruptedRuns {
		if r == nil || r.Id == "" {
			continue
		}
		runByID[r.Id] = r
		if _, ok := seen[r.Id]; !ok {
			seen[r.Id] = struct{}{}
			orderedIDs = append(orderedIDs, r.Id)
		}
	}

	o.mu.Lock()
	set := o.activeEnvRuns[envID]
	metaByID := make(map[string]RunProjectionMeta, len(orderedIDs))
	clearedIDs := make([]string, 0, len(orderedIDs))
	for _, id := range orderedIDs {
		if meta, ok := o.activeRunMeta[id]; ok {
			metaByID[id] = meta
		}
		if set != nil {
			delete(set, id)
		}
		if _, exists := o.activeRunMeta[id]; exists {
			delete(o.activeRunMeta, id)
			delete(o.dispatchedRuns, id)
			delete(o.admittedOnGen, id)
			delete(o.pendingReplayVersion, id)
			delete(o.queuedRunPrompt, id)
			delete(o.dispatchedHandoff, id)
			delete(o.runUploadQuotas, id)
			clearedIDs = append(clearedIDs, id)
		}
	}
	if set != nil && len(set) == 0 {
		delete(o.activeEnvRuns, envID)
	}
	onUntracked := o.onRunUntracked
	o.mu.Unlock()

	if onUntracked != nil {
		for _, id := range clearedIDs {
			onUntracked(id)
		}
	}

	ackedRemoteIDs := make([]string, 0, len(orderedIDs))
	if len(orderedIDs) > 0 {
		// Clear admission metadata for every confirmed interrupted run in bulk cancellation cleanup
		// so repeated cancellations never leak admittedOwnerByRun / admittedEnvRevByRun entries (Minor #9).
		o.mu.Lock()
		for _, runID := range orderedIDs {
			delete(o.admittedOwnerByRun, runID)
			delete(o.admittedEnvRevByRun, runID)
			delete(o.pendingRemoteAdmission, runID)
		}
		o.mu.Unlock()
	}
	for _, runID := range orderedIDs {
		unlockRun := o.lockRun(runID)
		run := runByID[runID]
		var thread *model.AgentThread
		if run != nil && o.store != nil {
			if th, thErr := o.store.GetThread(masterCtx, run.AgentThreadId); thErr == nil {
				thread = th
			}
		}
		meta, hasMeta := metaByID[runID]
		if !hasMeta && run != nil && thread != nil {
			meta = RunProjectionMeta{
				RunID:          run.Id,
				ThreadID:       thread.Id,
				OwnerUserID:    thread.OwnerUserId,
				ResponsePostID: run.ResponsePostId,
			}
			hasMeta = true
		}

		// If remote snapshot transfer from the warm owner failed (e.g. lost reply), do NOT
		// finalize the stale checkpoint or clear the durable repair marker; retain the marker
		// and schedule retry so Pod A's cached warm snapshot is merged once reachable (Major #8).
		if transferFailed && hasRepairMarker {
			o.projector.DropRunStream(runID)
			if hasMeta && run != nil && thread != nil {
				o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, reason, safeMsg, "", 25*time.Millisecond)
			}
			unlockRun()
			continue
		}

		var remoteSnap *DetachedRunSnapshot
		if remoteSnapshots != nil {
			remoteSnap = remoteSnapshots[runID]
		}
		if remoteSnap == nil {
			// Consult BOTH detachedSnapshots and pendingRepairSnapshots under lockRun BEFORE
			// CancelRunWithSnapshot so a concurrent peer FetchDetachedRunSnapshots (which already
			// detached the live projector stream into detachedSnapshots) or prior failed write
			// (in pendingRepairSnapshots) still persists the full tail, tool calls, and annotations (Major #1).
			remoteSnap = o.localWarmSnapshotForRunLocked(runID, false)
		}

		if hasMeta {
			detachedSnap, cancelErr := o.projector.CancelRunWithSnapshot(masterCtx, meta, remoteSnap, safeMsg)
			if cancelErr != nil && !isStoreNotFound(cancelErr) {
				if detachedSnap != nil {
					o.setPendingRepairSnapshot(runID, detachedSnap)
				}
				if hasRepairMarker && run != nil && thread != nil {
					o.scheduleOrphanPostFinalizeRetryWithReason(envID, thread, run, meta, reason, safeMsg, "", 25*time.Millisecond)
				}
			} else if hasRepairMarker && o.store != nil {
				rawFromCode := errCode
				if run != nil && run.PostRepairRawCode != "" {
					rawFromCode = run.PostRepairRawCode
				}
				if _, finErr := o.store.FinalizeOrphanPostPersisted(masterCtx, runID, rawFromCode, reason); finErr == nil {
					o.clearPendingFinalText(runID)
					o.ackDetachedSnapshots([]string{runID})
					if remoteOwnerNodeID != "" && remoteOwnerNodeID != o.nodeID {
						ackedRemoteIDs = append(ackedRemoteIDs, runID)
					}
				}
			} else {
				o.ackDetachedSnapshots([]string{runID})
				if remoteOwnerNodeID != "" && remoteOwnerNodeID != o.nodeID {
					ackedRemoteIDs = append(ackedRemoteIDs, runID)
				}
			}
		} else {
			o.projector.DropRunStream(runID)
		}
		unlockRun()
	}
	if len(ackedRemoteIDs) > 0 {
		o.ackRemoteOwnerDetachedSnapshots(remoteOwnerNodeID, envID, ackedRemoteIDs)
	}
}

// sanitizeRunErrorMessage maps machine error codes to safe, generic user-facing strings
// without ever leaking internal runner filesystem paths or host details.
func sanitizeRunErrorMessage(errorCode string) string {
	switch errorCode {
	case "invalid_workspace_cwd":
		return "The runner can't use this thread's working directory. Start a new thread and choose a folder inside the runner workspace."
	case "workspace_error":
		return "A workspace configuration error occurred while running the agent."
	case "auth_error", "unauthenticated":
		return "The agent provider is not authenticated. Open AI Agent Environment to check credentials."
	case "driver_error":
		return "The agent provider encountered an error while processing the turn."
	case "runner_disconnected":
		return "The agent runner disconnected before completing the turn."
	case "server_restarted":
		return "The server restarted before the turn completed."
	case "thread_archived":
		return "The thread was archived."
	case "thread_deleted":
		return "The thread was deleted."
	case "environment_suspended":
		return "The agent environment was suspended."
	case "environment_deleted":
		return "The agent environment was deleted."
	case "access_revoked", "access_revoked_pending":
		return "AI Agents access was disabled by an administrator."
	case "user_stopped", "user_interrupted", "turn_interrupted", "interrupted":
		return "The agent turn was interrupted."
	default:
		return "The agent turn failed. Check server logs for details."
	}
}

func deriveFallbackTitle(prompt string) string {
	// Redact secrets BEFORE truncating to fallbackTitleMaxRunes so quoted secrets can never
	// be cut mid-token and leaked in thread titles.
	cleaned := strings.Join(strings.Fields(strings.TrimSpace(RedactSecrets(prompt))), " ")
	if cleaned == "" {
		return "New thread"
	}
	return truncateRunes(cleaned, fallbackTitleMaxRunes)
}

func truncateRunes(s string, maxRunes int) string {
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:maxRunes])) + "..."
}

// NodeID returns the node identity this orchestrator claims environments with.
func (o *Orchestrator) NodeID() string {
	return o.nodeID
}
