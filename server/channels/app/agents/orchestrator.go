// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

var (
	ErrActiveRunsExist      = errors.New("environment has active runs")
	ErrNoActiveRun          = errors.New("no active run on thread")
	ErrSteerNotSupported    = errors.New("active provider does not support steering")
	ErrThreadArchived       = errors.New("agent thread is archived")
	ErrInvalidRuntimeStatus = errors.New("invalid runtime request resolution status")
	ErrSystemBotCollision   = errors.New("agent system bot username collision")
)

const (
	defaultSystemBotUsername    = "bettermost-agent"
	defaultSystemBotDisplayName = "Bettermost Agent"
	fallbackTitleMaxRunes       = 60
	titleExcerptMaxRunes        = 500
	defaultHeartbeatTimeoutSecs = 90
)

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
}

type OrchestratorConfig struct {
	Store                 store.AgentHarnessStore
	Host                  AppHost
	Provisioner           EnvironmentProvisioner
	NodeID                string
	DisconnectGracePeriod time.Duration
	PostCheckpointEvery   time.Duration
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
	RuntimeMode        *model.AgentRuntimeMode     `json:"runtime_mode,omitempty"`
	InteractionMode    *model.AgentInteractionMode `json:"interaction_mode,omitempty"`
	Cwd                *string                     `json:"cwd,omitempty"`
}

type StartTurnRequest struct {
	Prompt          string                     `json:"prompt"`
	FileIDs         []string                   `json:"file_ids,omitempty"`
	DriverKind      model.AgentDriverKind      `json:"driver_kind,omitempty"`
	Model           string                     `json:"model,omitempty"`
	RuntimeMode     model.AgentRuntimeMode     `json:"runtime_mode,omitempty"`
	InteractionMode model.AgentInteractionMode `json:"interaction_mode,omitempty"`
	TriggerPostID   string                     `json:"-"`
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

// Orchestrator coordinates the native AI agent control plane: environments, threads, runs,
// turn queuing/steering, approvals, auto-titling, crash recovery, and Agents 2.x projections.
type Orchestrator struct {
	store       store.AgentHarnessStore
	host        AppHost
	provisioner EnvironmentProvisioner
	gateway     *RunnerGateway
	projector   *Projector
	nodeID      string

	mu              sync.Mutex
	threadLocks     map[string]*sync.Mutex
	activeRunMeta   map[string]RunProjectionMeta // runID -> projection meta
	activeEnvRuns   map[string]map[string]struct{}
	dispatchedRuns  map[string]struct{}         // runID -> dispatched to runner via server.start_turn
	queuedRunPrompt map[string]StartTurnRequest // runID -> prompt metadata for queued dispatch
	handoffReason   map[string]string           // threadID -> pending handoff reason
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
		CheckpointInterval: cfg.PostCheckpointEvery,
	})

	orch := &Orchestrator{
		store:           cfg.Store,
		host:            cfg.Host,
		provisioner:     prov,
		projector:       proj,
		nodeID:          nodeID,
		threadLocks:     make(map[string]*sync.Mutex),
		activeRunMeta:   make(map[string]RunProjectionMeta),
		activeEnvRuns:   make(map[string]map[string]struct{}),
		dispatchedRuns:  make(map[string]struct{}),
		queuedRunPrompt: make(map[string]StartTurnRequest),
		handoffReason:   make(map[string]string),
	}

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 cfg.Store,
		Publisher:             cfg.Host,
		Logger:                cfg.Host.Logger(),
		NodeID:                nodeID,
		DisconnectGracePeriod: cfg.DisconnectGracePeriod,
		OnRunnerReady:         orch.onRunnerReady,
		OnHeartbeat:           orch.onRunnerHeartbeat,
		OnEvent:               orch.onRunnerEvent,
		OnDisconnectExpired:   orch.onDisconnectExpired,
	})
	orch.gateway = gw

	return orch
}

func (o *Orchestrator) Gateway() *RunnerGateway { return o.gateway }
func (o *Orchestrator) Projector() *Projector   { return o.projector }

func (o *Orchestrator) threadMu(threadID string) *sync.Mutex {
	o.mu.Lock()
	defer o.mu.Unlock()
	mu := o.threadLocks[threadID]
	if mu == nil {
		mu = &sync.Mutex{}
		o.threadLocks[threadID] = mu
	}
	return mu
}

// Start runs cluster-safe crash recovery for environments previously attached to this node
// (or stale unowned environments). It is a no-op when HarnessSettings.Enable is false.
func (o *Orchestrator) Start(rctx request.CTX) error {
	if !o.isEnabled() {
		return nil
	}
	now := model.GetMillis()
	staleBefore := now - int64(o.heartbeatTimeoutSeconds())*1000
	envs, err := o.store.ListEnvironmentsByNode(rctx, o.nodeID, staleBefore)
	if err != nil {
		return fmt.Errorf("crash recovery list node environments: %w", err)
	}

	var totalInterrupted, totalExpired int64
	for _, env := range envs {
		n, err := o.store.InterruptAllActiveRuns(rctx, env.Id, "server_restarted", sanitizeRunErrorMessage("server_restarted"), now)
		if err != nil {
			return fmt.Errorf("crash recovery interrupt runs env=%s: %w", env.Id, err)
		}
		totalInterrupted += n

		m, err := o.store.ExpireAllPendingRequests(rctx, env.Id, now)
		if err != nil {
			return fmt.Errorf("crash recovery expire requests env=%s: %w", env.Id, err)
		}
		totalExpired += m

		if env.ConnectedNodeId == o.nodeID && env.Status == model.AgentEnvStatusReady {
			_ = o.store.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusDegraded, "", env.LastHeartbeatAt)
		}
	}

	if totalInterrupted > 0 || totalExpired > 0 {
		o.host.Logger().Info("Agent harness crash recovery finalized stale state for node",
			mlog.String("node_id", o.nodeID),
			mlog.Int("interrupted_runs", int(totalInterrupted)),
			mlog.Int("expired_requests", int(totalExpired)),
		)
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
	o.gateway.Shutdown()
}

func (o *Orchestrator) isEnabled() bool {
	cfg := o.host.Config()
	if cfg == nil {
		return false
	}
	return model.SafeDereference(cfg.HarnessSettings.Enable)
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
	return model.AgentRuntimeModeApprovalRequired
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
// rawToken is only non-empty when a new environment was just created.
func (o *Orchestrator) EnsureUserEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, string, error) {
	existing, err := o.store.GetEnvironmentByOwner(rctx, ownerUserID)
	if err == nil {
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

	saved, err := o.store.SaveEnvironment(rctx, env)
	if err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			if existing, getErr := o.store.GetEnvironmentByOwner(rctx, ownerUserID); getErr == nil {
				return existing, "", nil
			}
		}
		return nil, "", err
	}

	if err := o.provisioner.EnsureEnvironment(rctx.Context(), saved, rawToken); err != nil {
		o.host.Logger().Warn("Provisioner EnsureEnvironment failed", mlog.String("env_id", saved.Id), mlog.Err(err))
		_ = o.store.UpdateEnvironmentStatus(rctx, saved.Id, model.AgentEnvStatusError, "", 0)
		return nil, "", err
	}

	return saved, rawToken, nil
}

func (o *Orchestrator) GetUserEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	env, _, err := o.EnsureUserEnvironment(rctx, ownerUserID)
	return env, err
}

func (o *Orchestrator) UpdateUserEnvironment(rctx request.CTX, ownerUserID string, patch EnvironmentPatch) (*model.AgentEnvironment, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	if patch.Name != nil {
		env.Name = strings.TrimSpace(*patch.Name)
	}
	if patch.IdleSuspendMinutes != nil {
		env.IdleSuspendMinutes = *patch.IdleSuspendMinutes
	}
	if patch.WorkspaceRoot != nil {
		env.WorkspaceRoot = strings.TrimSpace(*patch.WorkspaceRoot)
	}
	if patch.Metadata != nil {
		env.Metadata = append(json.RawMessage(nil), (*patch.Metadata)...)
	}
	return o.store.UpdateEnvironment(rctx, env)
}

func (o *Orchestrator) RotateEnvironmentToken(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, string, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, "", err
	}
	rawToken, tokenHash, err := GenerateToken()
	if err != nil {
		return nil, "", err
	}
	if err := o.store.RotateEnvironmentTokenHash(rctx, env.Id, tokenHash, model.GetMillis()); err != nil {
		return nil, "", err
	}
	o.gateway.CloseEnvironment(env.Id, false)
	env.AuthTokenHash = tokenHash
	return env, rawToken, nil
}

func (o *Orchestrator) DeleteUserEnvironment(rctx request.CTX, ownerUserID string) error {
	env, err := o.store.GetEnvironmentByOwner(rctx, ownerUserID)
	if err != nil {
		return err
	}
	now := model.GetMillis()
	o.gateway.CloseEnvironment(env.Id, true)
	_, _ = o.store.InterruptAllActiveRuns(rctx, env.Id, "environment_deleted", sanitizeRunErrorMessage("environment_deleted"), now)
	_, _ = o.store.ExpireAllPendingRequests(rctx, env.Id, now)
	o.cancelTrackedEnvStreams(rctx, env.Id, sanitizeRunErrorMessage("environment_deleted"))
	if err := o.provisioner.Destroy(rctx.Context(), env); err != nil {
		o.host.Logger().Warn("Provisioner Destroy failed", mlog.String("env_id", env.Id), mlog.Err(err))
	}
	return o.store.DeleteEnvironment(rctx, env.Id, now)
}

func (o *Orchestrator) SyncEnvironmentSecrets(rctx request.CTX, ownerUserID string, set map[string]string, del []string) ([]string, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	return o.provisioner.SyncSecrets(rctx.Context(), env, set, del)
}

func (o *Orchestrator) WakeEnvironment(rctx request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	if env.Status == model.AgentEnvStatusReady && o.gateway.IsConnected(env.Id) {
		return env, nil
	}
	if err := o.provisioner.Wake(rctx.Context(), env); err != nil {
		return nil, err
	}
	if err := o.store.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusWaking, env.ConnectedNodeId, env.LastHeartbeatAt); err != nil {
		return nil, err
	}
	env.Status = model.AgentEnvStatusWaking
	o.gateway.publishEnvironmentStatus(env.OwnerUserId, env.Id, env.Status, env.LastHeartbeatAt, nil)
	return env, nil
}

func (o *Orchestrator) SuspendEnvironment(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error) {
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return nil, err
	}
	activeCount, err := o.store.CountActiveRunsByEnv(rctx, env.Id)
	if err != nil {
		return nil, err
	}
	if activeCount > 0 && !force {
		return nil, ErrActiveRunsExist
	}
	if activeCount > 0 && force {
		now := model.GetMillis()
		_, _ = o.store.InterruptAllActiveRuns(rctx, env.Id, "environment_suspended", sanitizeRunErrorMessage("environment_suspended"), now)
		_, _ = o.store.ExpireAllPendingRequests(rctx, env.Id, now)
		o.cancelTrackedEnvStreams(rctx, env.Id, sanitizeRunErrorMessage("environment_suspended"))
	}

	o.gateway.CloseEnvironment(env.Id, true)
	if err := o.provisioner.Suspend(rctx.Context(), env); err != nil {
		return nil, err
	}
	if err := o.store.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusSuspended, "", env.LastHeartbeatAt); err != nil {
		return nil, err
	}
	env.Status = model.AgentEnvStatusSuspended
	env.ConnectedNodeId = ""
	o.gateway.publishEnvironmentStatus(env.OwnerUserId, env.Id, env.Status, env.LastHeartbeatAt, nil)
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
	env, err := o.GetUserEnvironment(rctx, ownerUserID)
	if err != nil {
		return err
	}
	return o.gateway.SendCommand(env.Id, MsgServerProbeProviders, ServerProbeProvidersPayload{Drivers: drivers})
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

	rootMsg := strings.TrimSpace(req.InitialPrompt)
	if rootMsg == "" {
		if strings.TrimSpace(req.Title) != "" {
			rootMsg = strings.TrimSpace(req.Title)
		} else {
			rootMsg = "New agent thread"
		}
	}

	rootPost, err := o.host.CreatePost(rctx, &model.Post{
		UserId:    ownerUserID,
		ChannelId: dmChannel.Id,
		Message:   rootMsg,
		FileIds:   req.FileIDs,
	})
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
	}

	title := strings.TrimSpace(req.Title)
	titleSource := model.AgentTitleSourceUser
	if title == "" {
		title = deriveFallbackTitle(req.InitialPrompt)
		titleSource = model.AgentTitleSourceFallback
	}

	thread, err := o.store.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:        ownerUserID,
		EnvironmentId:      env.Id,
		ChannelId:          dmChannel.Id,
		RootPostId:         rootPost.Id,
		BotUserId:          bot.UserId,
		Title:              title,
		TitleSource:        titleSource,
		DriverKind:         driver,
		ProviderInstanceId: req.ProviderInstanceID,
		Model:              req.Model,
		RuntimeMode:        runtimeMode,
		InteractionMode:    interactionMode,
		Cwd:                cwd,
	})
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

func (o *Orchestrator) UpdateThread(rctx request.CTX, threadID string, patch UpdateThreadRequest) (*model.AgentThread, error) {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}

	if patch.Title != nil {
		trimmed := strings.TrimSpace(*patch.Title)
		if trimmed != "" {
			thread.Title = trimmed
			thread.TitleSource = model.AgentTitleSourceUser
		}
	}
	if patch.DriverKind != nil && *patch.DriverKind != "" && *patch.DriverKind != thread.DriverKind {
		thread.DriverKind = *patch.DriverKind
		thread.NativeThreadId = ""
		o.mu.Lock()
		o.handoffReason[thread.Id] = "driver_switch"
		o.mu.Unlock()
	}
	if patch.ProviderInstanceID != nil {
		thread.ProviderInstanceId = *patch.ProviderInstanceID
	}
	if patch.Model != nil {
		thread.Model = *patch.Model
	}
	if patch.RuntimeMode != nil && *patch.RuntimeMode != "" {
		thread.RuntimeMode = *patch.RuntimeMode
	}
	if patch.InteractionMode != nil && *patch.InteractionMode != "" {
		thread.InteractionMode = *patch.InteractionMode
	}
	if patch.Cwd != nil {
		thread.Cwd = strings.TrimSpace(*patch.Cwd)
	}

	updated, err := o.store.UpdateThread(rctx, thread)
	if err != nil {
		return nil, err
	}
	o.projector.PublishThreadUpdated(updated.OwnerUserId, updated, "updated")
	return updated, nil
}

func (o *Orchestrator) ArchiveThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}

	// Mark archived FIRST while holding threadMu so concurrent drainQueue/StartTurn cannot dispatch new runs.
	now := model.GetMillis()
	if err := o.store.SetThreadArchived(rctx, threadID, now); err != nil {
		return nil, err
	}
	thread.ArchivedAt = now
	thread.UpdateAt = now

	o.cancelThreadRunsLocked(rctx, thread, "thread_archived", now)

	_ = o.gateway.SendCommand(thread.EnvironmentId, MsgServerUnloadThread, ServerUnloadThreadPayload{
		ThreadID:       thread.Id,
		DriverKind:     thread.DriverKind,
		NativeThreadID: thread.NativeThreadId,
	})

	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "archived")
	return thread, nil
}

func (o *Orchestrator) UnarchiveThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}
	if err := o.store.SetThreadArchived(rctx, threadID, 0); err != nil {
		return nil, err
	}
	thread.ArchivedAt = 0
	thread.UpdateAt = model.GetMillis()
	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "unarchived")
	return thread, nil
}

func (o *Orchestrator) DeleteThread(rctx request.CTX, threadID string) error {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return err
	}

	now := model.GetMillis()
	o.cancelThreadRunsLocked(rctx, thread, "thread_deleted", now)

	_ = o.gateway.SendCommand(thread.EnvironmentId, MsgServerUnloadThread, ServerUnloadThreadPayload{
		ThreadID:       thread.Id,
		DriverKind:     thread.DriverKind,
		NativeThreadID: thread.NativeThreadId,
	})

	if err := o.store.DeleteThread(rctx, threadID, now); err != nil {
		return err
	}
	thread.DeleteAt = now
	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "deleted")
	return nil
}

// cancelThreadRunsLocked cancels all queued runs locally (without sending server.interrupt_turn)
// and interrupts only dispatched/running runs on the runner, expiring pending requests and releasing stream state.
func (o *Orchestrator) cancelThreadRunsLocked(rctx request.CTX, thread *model.AgentThread, reason string, now int64) {
	runs, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil {
		return
	}

	safeMsg := sanitizeRunErrorMessage(reason)
	for _, run := range runs {
		if !run.Status.IsActive() {
			continue
		}

		o.expirePendingRequestsForRun(rctx, run.Id, now)

		dispatched := o.isRunDispatched(run.Id)
		if !dispatched && run.Status == model.AgentRunStatusQueued {
			// Local queued run never sent to runner: cancel locally without server.interrupt_turn.
			_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
			meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
			_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
			continue
		}

		sendErr := o.gateway.SendCommand(thread.EnvironmentId, MsgServerInterruptTurn, ServerInterruptTurnPayload{
			RunID:    run.Id,
			ThreadID: thread.Id,
			Reason:   reason,
		})
		if sendErr != nil {
			_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
			meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
			_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
		}
	}
}

func (o *Orchestrator) expirePendingRequestsForRun(rctx request.CTX, runID string, now int64) {
	reqs, err := o.store.ListRequestsByRun(rctx, runID)
	if err != nil {
		return
	}
	for _, req := range reqs {
		if req.Status == model.AgentRuntimeRequestStatusPending {
			_ = o.store.ResolveRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusCancelled, json.RawMessage(`{}`), now)
		}
	}
}

// --- Turns, Runs, Hooks, Approvals ---

// HandleUserPost is invoked asynchronously from App.CreatePost to detect both:
// 1. First root DM messages sent by a human user directly to the trusted system AI bot (Mobile UX), and
// 2. Follow-up replies inside an existing AgentThread DM.
func (o *Orchestrator) HandleUserPost(rctx request.CTX, post *model.Post) {
	if post == nil || !o.isEnabled() {
		return
	}
	if post.Type != "" || post.UserId == "" {
		return
	}

	// Case 1: Root DM message directly to the trusted system AI bot -> auto-create AgentThread and start turn!
	if post.RootId == "" {
		o.handleNewDMRootPost(rctx, post)
		return
	}

	// Case 2: Reply in an existing AgentThread.
	thread, err := o.store.GetThreadByRootPostID(rctx, post.RootId)
	if err != nil {
		return
	}
	if thread.OwnerUserId != post.UserId || thread.ArchivedAt != 0 {
		return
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
		Prompt:        post.Message,
		FileIDs:       post.FileIds,
		TriggerPostID: post.Id,
	}); err != nil {
		o.host.Logger().Warn("Failed to start agent turn from DM thread reply",
			mlog.String("thread_id", thread.Id),
			mlog.String("post_id", post.Id),
			mlog.Err(err),
		)
	}
}

func (o *Orchestrator) handleNewDMRootPost(rctx request.CTX, post *model.Post) {
	ch, err := o.host.GetChannel(rctx, post.ChannelId)
	if err != nil || ch == nil || ch.Type != model.ChannelTypeDirect {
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
	// Do not trigger turns from other bots posting in DM.
	if sender, uErr := o.host.GetUser(rctx, post.UserId); uErr == nil && sender != nil && sender.IsBot {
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
			// Thread was already created concurrently for this root post; avoid duplicate turn.
			return
		}
		o.host.Logger().Warn("Failed to save AgentThread for DM root post",
			mlog.String("post_id", post.Id),
			mlog.Err(err),
		)
		return
	}

	o.projector.PublishThreadUpdated(post.UserId, thread, "created")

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

func (o *Orchestrator) StartTurn(rctx request.CTX, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}
	if thread.ArchivedAt != 0 {
		return nil, ErrThreadArchived
	}

	// Apply per-turn overrides if supplied.
	threadDirty := false
	if req.DriverKind != "" && req.DriverKind != thread.DriverKind {
		thread.DriverKind = req.DriverKind
		thread.NativeThreadId = ""
		o.mu.Lock()
		o.handoffReason[thread.Id] = "driver_switch"
		o.mu.Unlock()
		threadDirty = true
	}
	if req.Model != "" && req.Model != thread.Model {
		thread.Model = req.Model
		threadDirty = true
	}
	if req.RuntimeMode != "" && req.RuntimeMode != thread.RuntimeMode {
		thread.RuntimeMode = req.RuntimeMode
		threadDirty = true
	}
	if req.InteractionMode != "" && req.InteractionMode != thread.InteractionMode {
		thread.InteractionMode = req.InteractionMode
		threadDirty = true
	}
	if threadDirty {
		if updated, updErr := o.store.UpdateThread(rctx, thread); updErr == nil {
			thread = updated
		}
	}

	existingRuns, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil {
		return nil, err
	}

	var anyActiveRun *model.AgentRun
	var executingRun *model.AgentRun
	for _, r := range existingRuns {
		if r.Status.IsActive() {
			if anyActiveRun == nil {
				anyActiveRun = r
			}
			// Only an actually executing, runner-dispatched run can be steered (never a queued run).
			if (r.Status == model.AgentRunStatusRunning ||
				r.Status == model.AgentRunStatusWaitingApproval ||
				r.Status == model.AgentRunStatusWaitingInput) && o.isRunDispatched(r.Id) {
				executingRun = r
				break
			}
		}
	}

	// Auto-steer ONLY when a run is actively executing on the runner and the provider supports steering.
	if executingRun != nil && o.providerSupportsSteer(rctx, thread) {
		if err := o.gateway.SendCommand(thread.EnvironmentId, MsgServerSteerTurn, ServerSteerTurnPayload{
			RunID:    executingRun.Id,
			ThreadID: thread.Id,
			Message:  req.Prompt,
		}); err == nil {
			_ = o.store.TouchEnvironmentActivity(rctx, thread.EnvironmentId, model.GetMillis())
			return executingRun, nil
		}
	}

	// Create or load the authorized triggerPost; attachment metadata is ALWAYS sourced from the saved post.
	var triggerPost *model.Post
	if req.TriggerPostID == "" {
		userPost, postErr := o.host.CreatePost(rctx, &model.Post{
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
		p, pErr := o.host.GetPost(rctx, req.TriggerPostID)
		if pErr == nil && p != nil {
			triggerPost = p
		}
	}

	triggerPostID := req.TriggerPostID
	if triggerPost != nil {
		triggerPostID = triggerPost.Id
	}

	runID := model.NewId()
	respPost, err := o.host.CreatePost(rctx, &model.Post{
		Type:      model.PostTypeLLMBot,
		UserId:    thread.BotUserId,
		ChannelId: thread.ChannelId,
		RootId:    thread.RootPostId,
		Message:   "",
		Props: model.StringInterface{
			"llm_requester_user_id": thread.OwnerUserId,
			"conversation_id":       thread.Id,
			"harness_thread_id":     thread.Id,
			"harness_run_id":        runID,
			"harness_driver":        string(thread.DriverKind),
			"harness_model":         thread.Model,
			"harness_status":        string(model.AgentRunStatusQueued),
		},
	})
	if err != nil {
		return nil, err
	}

	run, err := o.store.SaveRun(rctx, &model.AgentRun{
		Id:             runID,
		AgentThreadId:  thread.Id,
		TriggerPostId:  triggerPostID,
		ResponsePostId: respPost.Id,
		DriverKind:     thread.DriverKind,
		Model:          thread.Model,
		Status:         model.AgentRunStatusQueued,
	})
	if err != nil {
		return nil, err
	}

	o.trackRun(thread.EnvironmentId, RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: respPost.Id,
	})

	_ = o.store.TouchEnvironmentActivity(rctx, thread.EnvironmentId, model.GetMillis())

	// If another run is already active (executing OR already dispatched/queued), keep this run queued.
	if anyActiveRun != nil {
		o.mu.Lock()
		o.queuedRunPrompt[run.Id] = StartTurnRequest{
			Prompt:        req.Prompt,
			TriggerPostID: triggerPostID,
		}
		o.mu.Unlock()
		return run, nil
	}

	// Atomically claim dispatch under threadMu so concurrent runner.hello / StartTurn cannot double-dispatch.
	o.markRunDispatched(run.Id)
	if err := o.dispatchRunToRunner(rctx, thread, run, req.Prompt, triggerPost); err != nil {
		o.clearRunDispatched(run.Id)
		if errors.Is(err, ErrRunnerNotConnected) {
			o.mu.Lock()
			o.queuedRunPrompt[run.Id] = StartTurnRequest{
				Prompt:        req.Prompt,
				TriggerPostID: triggerPostID,
			}
			o.mu.Unlock()
			return run, nil
		}
		return nil, err
	}

	return run, nil
}

func (o *Orchestrator) dispatchRunToRunner(rctx request.CTX, thread *model.AgentThread, run *model.AgentRun, prompt string, triggerPost *model.Post) error {
	if triggerPost == nil && run.TriggerPostId != "" {
		if p, err := o.host.GetPost(rctx, run.TriggerPostId); err == nil {
			triggerPost = p
		}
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

	var handoff *ContextHandoff
	if thread.NativeThreadId == "" {
		o.mu.Lock()
		reason := o.handoffReason[thread.Id]
		delete(o.handoffReason, thread.Id)
		o.mu.Unlock()
		if reason == "" {
			reason = "session_lost"
		}
		handoff = o.buildContextHandoff(rctx, thread, reason)
	}

	payload := ServerStartTurnPayload{
		RunID:              run.Id,
		ThreadID:           thread.Id,
		DriverKind:         run.DriverKind,
		ProviderInstanceID: thread.ProviderInstanceId,
		NativeThreadID:     thread.NativeThreadId,
		Model:              run.Model,
		RuntimeMode:        thread.RuntimeMode,
		InteractionMode:    thread.InteractionMode,
		Cwd:                thread.Cwd,
		Prompt:             prompt,
		Attachments:        attachments,
		Handoff:            handoff,
	}

	return o.gateway.SendCommand(thread.EnvironmentId, MsgServerStartTurn, payload)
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
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return err
	}
	runs, err := o.store.ListRunsByThread(rctx, threadID, 0)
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
		o.expirePendingRequestsForRun(rctx, run.Id, now)

		if !o.isRunDispatched(run.Id) && run.Status == model.AgentRunStatusQueued {
			_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
			meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
			_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
			continue
		}

		sendErr := o.gateway.SendCommand(thread.EnvironmentId, MsgServerInterruptTurn, ServerInterruptTurnPayload{
			RunID:    run.Id,
			ThreadID: thread.Id,
			Reason:   reason,
		})
		if sendErr != nil {
			_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
			meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
			_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
		}
	}
	if !found {
		return ErrNoActiveRun
	}
	return nil
}

// InterruptByResponsePost stops ONLY the specific run associated with responsePostID.
func (o *Orchestrator) InterruptByResponsePost(rctx request.CTX, responsePostID string) error {
	run, err := o.store.GetRunByResponsePostID(rctx, responsePostID)
	if err != nil {
		return err
	}

	tmu := o.threadMu(run.AgentThreadId)
	tmu.Lock()
	defer tmu.Unlock()

	// Re-fetch under threadMu to avoid acting on stale status.
	run, err = o.store.GetRun(rctx, run.Id)
	if err != nil {
		return err
	}
	if !run.Status.IsActive() {
		return ErrNoActiveRun
	}
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return err
	}

	now := model.GetMillis()
	reason := "user_stopped"
	safeMsg := sanitizeRunErrorMessage(reason)
	o.expirePendingRequestsForRun(rctx, run.Id, now)

	// If this specific run was queued and never sent to the runner, cancel locally without interrupting runner.
	if !o.isRunDispatched(run.Id) && run.Status == model.AgentRunStatusQueued {
		_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
		meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
		o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
		_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
		return nil
	}

	sendErr := o.gateway.SendCommand(thread.EnvironmentId, MsgServerInterruptTurn, ServerInterruptTurnPayload{
		RunID:    run.Id,
		ThreadID: thread.Id,
		Reason:   reason,
	})
	if sendErr != nil {
		_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", reason, safeMsg, nil, now)
		meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
		o.gateway.MarkRunTerminal(thread.EnvironmentId, run.Id)
		_, _ = o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", safeMsg)
	}
	return nil
}

func (o *Orchestrator) SteerThread(rctx request.CTX, threadID string, message string) error {
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return err
	}
	if !o.providerSupportsSteer(rctx, thread) {
		return ErrSteerNotSupported
	}
	runs, err := o.store.ListRunsByThread(rctx, threadID, 0)
	if err != nil {
		return err
	}
	var activeRun *model.AgentRun
	for _, r := range runs {
		if (r.Status == model.AgentRunStatusRunning ||
			r.Status == model.AgentRunStatusWaitingApproval ||
			r.Status == model.AgentRunStatusWaitingInput) && o.isRunDispatched(r.Id) {
			activeRun = r
			break
		}
	}
	if activeRun == nil {
		return ErrNoActiveRun
	}
	return o.gateway.SendCommand(thread.EnvironmentId, MsgServerSteerTurn, ServerSteerTurnPayload{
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
		Prompt:        prompt,
		FileIDs:       fileIDs,
		TriggerPostID: run.TriggerPostId,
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

// RespondRuntimeRequest delivers server.respond_request to the live runner BEFORE marking the request
// resolved in Postgres, so an offline/failing runner returns 503 instead of burning the pending request.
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

	req, err := o.store.GetRuntimeRequest(rctx, reqID)
	if err != nil {
		return nil, err
	}
	if req.Status != model.AgentRuntimeRequestStatusPending {
		return nil, store.NewErrConflict("AgentRuntimeRequest", errors.New("request already resolved"), "id="+reqID)
	}

	thread, err := o.store.GetThread(rctx, req.AgentThreadId)
	if err != nil {
		return nil, err
	}
	run, err := o.store.GetRun(rctx, req.RunId)
	if err != nil {
		return nil, err
	}

	if len(response) == 0 {
		response = json.RawMessage(`{}`)
	}

	// Verify runner connectivity and deliver command BEFORE resolving in Postgres.
	if !o.gateway.IsConnected(thread.EnvironmentId) {
		return nil, ErrRunnerNotConnected
	}
	if err := o.gateway.SendCommand(thread.EnvironmentId, MsgServerRespondRequest, ServerRespondRequestPayload{
		RequestID:       req.Id,
		RunID:           req.RunId,
		ThreadID:        req.AgentThreadId,
		NativeRequestID: req.NativeRequestId,
		Status:          status,
		Response:        response,
	}); err != nil {
		return nil, err
	}

	now := model.GetMillis()
	if err := o.store.ResolveRuntimeRequest(rctx, reqID, status, response, now); err != nil {
		return nil, err
	}
	req.Status = status
	req.Response = response
	req.ResolvedAt = now

	if run.Status == model.AgentRunStatusWaitingApproval || run.Status == model.AgentRunStatusWaitingInput {
		_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusRunning, "", "", "", nil, 0)
	}

	meta := RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}
	o.projector.HandleRequestResolved(meta, req)

	return req, nil
}

// RespondToolCallsForPost maps Agents 2.x POST /post/{postId}/tool_call payloads (including Mobile QuestionCard
// tool_answers: { [toolId]: { selected, custom } }) into runner-compatible RespondRuntimeRequest calls.
func (o *Orchestrator) RespondToolCallsForPost(
	rctx request.CTX,
	responsePostID string,
	acceptedToolIDs []string,
	toolAnswers map[string]ToolAnswerInput,
) error {
	run, err := o.store.GetRunByResponsePostID(rctx, responsePostID)
	if err != nil {
		return err
	}
	reqs, err := o.store.ListRequestsByRun(rctx, run.Id)
	if err != nil {
		return err
	}

	for _, req := range reqs {
		if req.Status != model.AgentRuntimeRequestStatusPending {
			continue
		}
		matchID := req.NativeRequestId
		if matchID == "" {
			matchID = req.Id
		}

		if ans, ok := findToolAnswer(toolAnswers, matchID, req.Id); ok {
			raw := buildRunnerUserInputResponse(req.Payload, ans)
			if _, err := o.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusAnswered, raw); err != nil {
				return err
			}
			continue
		}

		if slices.Contains(acceptedToolIDs, matchID) || slices.Contains(acceptedToolIDs, req.Id) {
			if _, err := o.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`)); err != nil {
				return err
			}
		} else {
			if _, err := o.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"approved":false}`)); err != nil {
				return err
			}
		}
	}
	return nil
}

func findToolAnswer(toolAnswers map[string]ToolAnswerInput, matchID, reqID string) (ToolAnswerInput, bool) {
	if len(toolAnswers) == 0 {
		return ToolAnswerInput{}, false
	}
	if ans, ok := toolAnswers[matchID]; ok {
		return ans, true
	}
	if ans, ok := toolAnswers[reqID]; ok {
		return ans, true
	}
	return ToolAnswerInput{}, false
}

// buildRunnerUserInputResponse translates Mobile QuestionCard {selected, custom} into both
// Codex/Slice-3 `answers: { [questionId]: { answers: [...] } }` and `selected`/`custom`.
func buildRunnerUserInputResponse(reqPayload json.RawMessage, ans ToolAnswerInput) json.RawMessage {
	combined := make([]string, 0, len(ans.Selected)+1)
	for _, s := range ans.Selected {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			combined = append(combined, trimmed)
		}
	}
	if custom := strings.TrimSpace(ans.Custom); custom != "" {
		combined = append(combined, custom)
	}

	var parsed struct {
		Questions []UserInputQuestion `json:"questions"`
	}
	_ = json.Unmarshal(reqPayload, &parsed)

	answersByQuestion := make(map[string]map[string][]string, len(parsed.Questions))
	for _, q := range parsed.Questions {
		if q.ID != "" {
			answersByQuestion[q.ID] = map[string][]string{"answers": combined}
		}
	}

	body := map[string]any{
		"selected": ans.Selected,
		"custom":   ans.Custom,
	}
	if len(answersByQuestion) > 0 {
		body["answers"] = answersByQuestion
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
		msg := th.Title
		if rootPost, pErr := o.host.GetPost(rctx, th.RootPostId); pErr == nil && rootPost != nil && rootPost.Message != "" {
			msg = rootPost.Message
		}
		replyCount, _ := o.host.GetReplyCount(rctx, th.RootPostId)
		out = append(out, RawAIThread{
			ID:         th.Id,
			RootPostID: th.RootPostId,
			ChannelID:  th.ChannelId,
			BotID:      th.BotUserId,
			Title:      th.Title,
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
		if run.ResponsePostId != "" {
			if p, pErr := o.host.GetPost(rctx, run.ResponsePostId); pErr == nil && p != nil {
				postMessages[run.ResponsePostId] = p.Message
			}
		}
	}

	return BuildConversationResponse(thread, runs, itemsByRun, requestsByRun, postMessages), nil
}

// --- RunnerGateway Callbacks ---

func (o *Orchestrator) onRunnerReady(_ context.Context, envID string) {
	rctx := request.EmptyContext(o.host.Logger())
	o.mu.Lock()
	runIDs := make([]string, 0, len(o.queuedRunPrompt))
	for runID := range o.queuedRunPrompt {
		runIDs = append(runIDs, runID)
	}
	o.mu.Unlock()

	// Deduplicate threadIDs so drain runs at most once per thread.
	seenThreads := make(map[string]struct{})
	for _, runID := range runIDs {
		run, err := o.store.GetRun(rctx, runID)
		if err != nil || run.Status != model.AgentRunStatusQueued {
			continue
		}
		if _, done := seenThreads[run.AgentThreadId]; done {
			continue
		}
		thread, err := o.store.GetThread(rctx, run.AgentThreadId)
		if err != nil || thread.EnvironmentId != envID || thread.ArchivedAt != 0 || thread.DeleteAt != 0 {
			continue
		}
		seenThreads[thread.Id] = struct{}{}
		o.tryDispatchNextQueued(rctx, thread.Id)
	}
}

func (o *Orchestrator) onRunnerHeartbeat(_ context.Context, _ string, _ *RunnerHeartbeatPayload) {
	// Heartbeat timestamp persistence is handled by RunnerGateway.
}

func (o *Orchestrator) onDisconnectExpired(_ context.Context, envID string) {
	rctx := request.EmptyContext(o.host.Logger())
	o.cancelTrackedEnvStreams(rctx, envID, sanitizeRunErrorMessage("runner_disconnected"))
}

func (o *Orchestrator) onRunnerEvent(_ context.Context, envID string, evt *RunnerEventPayload, _ int64) error {
	rctx := request.EmptyContext(o.host.Logger())

	switch evt.Kind {
	case EventProvidersProbed:
		var data ProvidersProbedData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		if err := o.store.UpsertProviderInstancesForEnv(rctx, envID, data.Providers); err != nil {
			return err
		}
		env, err := o.store.GetEnvironment(rctx, envID)
		if err == nil {
			providers, _ := o.store.ListProviderInstancesByEnv(rctx, envID)
			o.gateway.publishEnvironmentStatus(env.OwnerUserId, envID, env.Status, env.LastHeartbeatAt, providers)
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
		thread.Title = truncateRunes(title, model.AgentThreadTitleMaxRunes)
		thread.TitleSource = model.AgentTitleSourceAuto
		updated, err := o.store.UpdateThread(rctx, thread)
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
		return err
	}
	if evt.ThreadID != "" && run.AgentThreadId != evt.ThreadID {
		return errors.New("run thread mismatch")
	}
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return err
	}
	if thread.EnvironmentId != envID {
		return errors.New("unauthorized run environment")
	}

	// Never mutate or project onto an already-terminal run.
	if run.Status.IsTerminal() {
		return nil
	}

	if evt.NativeThreadID != "" && thread.NativeThreadId != evt.NativeThreadID {
		thread.NativeThreadId = evt.NativeThreadID
		if updated, updErr := o.store.UpdateThread(rctx, thread); updErr == nil {
			thread = updated
		}
	}

	meta := RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    thread.OwnerUserId,
		ResponsePostID: run.ResponsePostId,
	}
	o.trackRun(envID, meta)
	o.markRunDispatched(run.Id)

	switch evt.Kind {
	case EventRunStarted:
		if err := o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusRunning, evt.NativeTurnID, "", "", nil, 0); err != nil {
			var conflict *store.ErrConflict
			if errors.As(err, &conflict) {
				return nil
			}
			return err
		}
		o.projector.HandleRunStarted(meta)
		return nil

	case EventTextDelta:
		var data TextDeltaData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		o.projector.HandleTextDelta(rctx, meta, data.Delta)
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
		_, _ = o.store.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      0,
			NativeItemId: "reasoning_" + run.Id,
			Kind:         model.AgentTurnItemKindReasoning,
			Status:       model.AgentTurnItemStatusCompleted,
			Payload:      payload,
		})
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
			return err
		}
		o.projector.HandleItemUpsert(meta, savedItem)
		return nil

	case EventRequestOpened:
		var data RequestOpenedData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		savedReq, err := o.store.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId:           run.Id,
			AgentThreadId:   thread.Id,
			NativeRequestId: data.NativeRequestID,
			Kind:            data.Kind,
			Status:          model.AgentRuntimeRequestStatusPending,
			Payload:         data.Payload,
		})
		if err != nil {
			return err
		}
		nextRunStatus := model.AgentRunStatusWaitingApproval
		if data.Kind == model.AgentRuntimeRequestKindUserInput {
			nextRunStatus = model.AgentRunStatusWaitingInput
		}
		_ = o.store.UpdateRunStatus(rctx, run.Id, nextRunStatus, "", "", "", nil, 0)
		o.projector.HandleRequestOpened(meta, savedReq)
		return nil

	case EventRequestExpired:
		var data RequestExpiredData
		if err := json.Unmarshal(evt.Data, &data); err != nil {
			return err
		}
		reqs, err := o.store.ListRequestsByRun(rctx, run.Id)
		if err != nil {
			return err
		}
		now := model.GetMillis()
		for _, req := range reqs {
			if req.Status != model.AgentRuntimeRequestStatusPending {
				continue
			}
			if (data.RequestID != "" && req.Id == data.RequestID) ||
				(data.NativeRequestID != "" && req.NativeRequestId == data.NativeRequestID) {
				if resolveErr := o.store.ResolveRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusExpired, json.RawMessage(`{}`), now); resolveErr == nil {
					req.Status = model.AgentRuntimeRequestStatusExpired
					req.ResolvedAt = now
					o.projector.HandleRequestResolved(meta, req)
				}
			}
		}
		return nil

	case EventRunCompleted:
		var data RunCompletedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &data)
		}
		return o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusCompleted, "", "", data.Usage, data.FinalText)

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
		return o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusInterrupted, "turn_interrupted", sanitizeRunErrorMessage("turn_interrupted"), data.Usage, "")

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
		return o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusFailed, code, sanitizeRunErrorMessage(code), data.Usage, "")
	}

	return nil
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
	// Re-check run status before mutating post so a late event cannot overwrite an already-terminal post.
	freshRun, err := o.store.GetRun(rctx, run.Id)
	if err != nil {
		return err
	}
	if freshRun.Status.IsTerminal() {
		o.untrackRun(envID, run.Id, thread, freshRun)
		return nil
	}

	// Persist final post BEFORE marking the run terminal in Postgres so any persistence failure
	// withholds server.ack and lets runner replay complete cleanly.
	finalText, err := o.projector.HandleRunTerminal(rctx, meta, status, finalTextFallback, safeErrorMessage)
	if err != nil {
		return fmt.Errorf("finalize response post: %w", err)
	}

	now := model.GetMillis()
	if err := o.store.UpdateRunStatus(rctx, run.Id, status, "", errorCode, safeErrorMessage, usage, now); err != nil {
		var conflict *store.ErrConflict
		if errors.As(err, &conflict) {
			o.untrackRun(envID, run.Id, thread, run)
			return nil
		}
		return err
	}

	o.untrackRun(envID, run.Id, thread, run)

	// Persist accumulated text as a canonical fallback turn item ONLY if the runner did not already
	// emit a completed text turn item (prevents duplicate assistant text in GET /conversations/{id}).
	if finalText != "" {
		hasCompletedText := false
		if existingItems, iErr := o.store.ListTurnItemsByRun(rctx, run.Id); iErr == nil {
			for _, it := range existingItems {
				if it.Kind == model.AgentTurnItemKindText && it.Status == model.AgentTurnItemStatusCompleted {
					hasCompletedText = true
					break
				}
			}
		}
		if !hasCompletedText {
			textPayload, _ := json.Marshal(map[string]string{"text": finalText})
			_, _ = o.store.UpsertTurnItem(rctx, &model.AgentTurnItem{
				RunId:        run.Id,
				Ordinal:      9999,
				NativeItemId: "final_text_" + run.Id,
				Kind:         model.AgentTurnItemKindText,
				Status:       model.AgentTurnItemStatusCompleted,
				Payload:      textPayload,
			})
		}
	}

	if usage != nil {
		thread.TokenUsage.InputTokens += usage.InputTokens
		thread.TokenUsage.OutputTokens += usage.OutputTokens
		thread.TokenUsage.CachedInputTokens += usage.CachedInputTokens
		thread.TokenUsage.ReasoningTokens += usage.ReasoningTokens
		thread.TokenUsage.TotalTokens += usage.TotalTokens
	}
	if updated, err := o.store.UpdateThread(rctx, thread); err == nil {
		thread = updated
	}
	_ = o.store.TouchEnvironmentActivity(rctx, thread.EnvironmentId, now)

	// Trigger automatic concise title generation after first completed turn if title is still fallback.
	if status == model.AgentRunStatusCompleted && thread.TitleSource == model.AgentTitleSourceFallback {
		promptExcerpt := ""
		if run.TriggerPostId != "" {
			if triggerPost, pErr := o.host.GetPost(rctx, run.TriggerPostId); pErr == nil && triggerPost != nil {
				promptExcerpt = truncateRunes(triggerPost.Message, titleExcerptMaxRunes)
			}
		}
		_ = o.gateway.SendCommand(thread.EnvironmentId, MsgServerGenerateTitle, ServerGenerateTitlePayload{
			ThreadID:        thread.Id,
			DriverKind:      thread.DriverKind,
			Model:           thread.Model,
			PromptExcerpt:   promptExcerpt,
			ResponseExcerpt: truncateRunes(finalText, titleExcerptMaxRunes),
		})
	}

	// Dequeue and dispatch the next queued run on this thread (serialized under threadMu).
	o.tryDispatchNextQueued(rctx, thread.Id)
	return nil
}

func (o *Orchestrator) tryDispatchNextQueued(rctx request.CTX, threadID string) {
	tmu := o.threadMu(threadID)
	tmu.Lock()
	defer tmu.Unlock()

	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil || thread.ArchivedAt != 0 || thread.DeleteAt != 0 {
		return
	}

	runs, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil {
		return
	}
	for _, r := range runs {
		if r.Status == model.AgentRunStatusRunning ||
			r.Status == model.AgentRunStatusWaitingApproval ||
			r.Status == model.AgentRunStatusWaitingInput ||
			(r.Status == model.AgentRunStatusQueued && o.isRunDispatched(r.Id)) {
			return // Another run is already executing or in-flight to the runner.
		}
	}
	for _, r := range runs {
		if r.Status != model.AgentRunStatusQueued {
			continue
		}
		o.mu.Lock()
		queuedReq, hasQueued := o.queuedRunPrompt[r.Id]
		if hasQueued {
			delete(o.queuedRunPrompt, r.Id)
		}
		o.mu.Unlock()

		var triggerPost *model.Post
		prompt := queuedReq.Prompt
		if r.TriggerPostId != "" {
			if p, pErr := o.host.GetPost(rctx, r.TriggerPostId); pErr == nil && p != nil {
				triggerPost = p
				if !hasQueued {
					prompt = p.Message
				}
			}
		}

		o.markRunDispatched(r.Id)
		if err := o.dispatchRunToRunner(rctx, thread, r, prompt, triggerPost); err != nil {
			o.clearRunDispatched(r.Id)
			if errors.Is(err, ErrRunnerNotConnected) {
				o.mu.Lock()
				o.queuedRunPrompt[r.Id] = StartTurnRequest{Prompt: prompt, TriggerPostID: r.TriggerPostId}
				o.mu.Unlock()
			}
		}
		return
	}
}

func (o *Orchestrator) buildContextHandoff(rctx request.CTX, thread *model.AgentThread, reason string) *ContextHandoff {
	runs, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil || len(runs) == 0 {
		return nil
	}

	recentTurns := make([]HandoffTurn, 0)
	completedCount := 0
	for _, r := range runs {
		if !r.Status.IsTerminal() {
			continue
		}
		completedCount++
		if r.TriggerPostId != "" {
			if p, pErr := o.host.GetPost(rctx, r.TriggerPostId); pErr == nil && p != nil && p.Message != "" {
				recentTurns = append(recentTurns, HandoffTurn{Role: "user", Content: truncateRunes(p.Message, 1000)})
			}
		}
		if r.ResponsePostId != "" {
			if p, pErr := o.host.GetPost(rctx, r.ResponsePostId); pErr == nil && p != nil && p.Message != "" {
				recentTurns = append(recentTurns, HandoffTurn{Role: "assistant", Content: truncateRunes(p.Message, 1000)})
			}
		}
	}
	if completedCount == 0 {
		return nil
	}
	if len(recentTurns) > 10 {
		recentTurns = recentTurns[len(recentTurns)-10:]
	}
	summary := fmt.Sprintf("Continuing thread %q with %d prior turn(s) after %s.", thread.Title, completedCount, reason)
	return &ContextHandoff{
		Reason:      reason,
		Summary:     summary,
		RecentTurns: recentTurns,
	}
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

func (o *Orchestrator) markRunDispatched(runID string) {
	o.mu.Lock()
	o.dispatchedRuns[runID] = struct{}{}
	o.mu.Unlock()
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
	delete(o.queuedRunPrompt, runID)
	if set := o.activeEnvRuns[envID]; set != nil {
		delete(set, runID)
	}
	o.mu.Unlock()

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
	o.mu.Lock()
	set := o.activeEnvRuns[envID]
	runIDs := make([]string, 0, len(set))
	for id := range set {
		runIDs = append(runIDs, id)
		delete(o.activeRunMeta, id)
		delete(o.dispatchedRuns, id)
		delete(o.queuedRunPrompt, id)
	}
	delete(o.activeEnvRuns, envID)
	o.mu.Unlock()

	o.projector.CancelStreamsForRuns(rctx, runIDs, reason)
}

// sanitizeRunErrorMessage maps machine error codes to safe, generic user-facing strings
// without ever leaking internal runner filesystem paths or host details.
func sanitizeRunErrorMessage(errorCode string) string {
	switch errorCode {
	case "workspace_error":
		return "A workspace configuration error occurred while running the agent."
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
	case "user_stopped", "user_interrupted", "turn_interrupted", "interrupted":
		return "The agent turn was interrupted."
	default:
		return "The agent turn failed. Check server logs for details."
	}
}

func deriveFallbackTitle(prompt string) string {
	cleaned := strings.Join(strings.Fields(strings.TrimSpace(prompt)), " ")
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
