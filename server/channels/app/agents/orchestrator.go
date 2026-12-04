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
)

const (
	defaultSystemBotUsername    = "bettermost-agent"
	defaultSystemBotDisplayName = "Bettermost Agent"
	fallbackTitleMaxRunes       = 60
	titleExcerptMaxRunes        = 500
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

	mu              sync.Mutex
	activeRunMeta   map[string]RunProjectionMeta // runID -> projection meta
	activeEnvRuns   map[string]map[string]struct{}
	queuedRunPrompt map[string]StartTurnRequest // runID -> original prompt/files for queued dispatch
	handoffReason   map[string]string           // threadID -> pending handoff reason
}

func NewOrchestrator(cfg OrchestratorConfig) *Orchestrator {
	prov := cfg.Provisioner
	if prov == nil {
		prov = NewBYOProvisioner()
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
		activeRunMeta:   make(map[string]RunProjectionMeta),
		activeEnvRuns:   make(map[string]map[string]struct{}),
		queuedRunPrompt: make(map[string]StartTurnRequest),
		handoffReason:   make(map[string]string),
	}

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 cfg.Store,
		Publisher:             cfg.Host,
		Logger:                cfg.Host.Logger(),
		NodeID:                cfg.NodeID,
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

// Start runs crash recovery for any active runs and pending requests left behind by a prior restart.
func (o *Orchestrator) Start(rctx request.CTX) error {
	now := model.GetMillis()
	interrupted, err := o.store.InterruptAllActiveRuns(rctx, "", "server_restarted", "Server restarted before turn completed", now)
	if err != nil {
		return fmt.Errorf("crash recovery interrupt runs: %w", err)
	}
	expired, err := o.store.ExpireAllPendingRequests(rctx, "", now)
	if err != nil {
		return fmt.Errorf("crash recovery expire requests: %w", err)
	}
	if interrupted > 0 || expired > 0 {
		o.host.Logger().Info("Agent harness crash recovery finalized stale state",
			mlog.Int("interrupted_runs", int(interrupted)),
			mlog.Int("expired_requests", int(expired)),
		)
	}
	return nil
}

// Shutdown gracefully closes all runner connections and stops timers.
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

// EnsureSystemAgentBot creates or retrieves the system-managed native AI agent bot (IsAgent = true).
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
		// Handle concurrent lazy creation race.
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
	_, _ = o.store.InterruptAllActiveRuns(rctx, env.Id, "environment_deleted", "Environment was deleted", now)
	_, _ = o.store.ExpireAllPendingRequests(rctx, env.Id, now)
	o.cancelTrackedEnvStreams(rctx, env.Id, "Environment was deleted")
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
		_, _ = o.store.InterruptAllActiveRuns(rctx, env.Id, "environment_suspended", "Environment suspended", now)
		_, _ = o.store.ExpireAllPendingRequests(rctx, env.Id, now)
		o.cancelTrackedEnvStreams(rctx, env.Id, "Environment suspended")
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
			FileIDs:       req.FileIDs,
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
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return nil, err
	}

	_ = o.InterruptThread(rctx, threadID, "thread_archived")

	now := model.GetMillis()
	if err := o.store.SetThreadArchived(rctx, threadID, now); err != nil {
		return nil, err
	}
	thread.ArchivedAt = now
	thread.UpdateAt = now

	_ = o.gateway.SendCommand(thread.EnvironmentId, MsgServerUnloadThread, ServerUnloadThreadPayload{
		ThreadID:       thread.Id,
		DriverKind:     thread.DriverKind,
		NativeThreadID: thread.NativeThreadId,
	})

	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "archived")
	return thread, nil
}

func (o *Orchestrator) UnarchiveThread(rctx request.CTX, threadID string) (*model.AgentThread, error) {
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
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return err
	}
	_ = o.InterruptThread(rctx, threadID, "thread_deleted")
	_ = o.gateway.SendCommand(thread.EnvironmentId, MsgServerUnloadThread, ServerUnloadThreadPayload{
		ThreadID:       thread.Id,
		DriverKind:     thread.DriverKind,
		NativeThreadID: thread.NativeThreadId,
	})

	now := model.GetMillis()
	if err := o.store.DeleteThread(rctx, threadID, now); err != nil {
		return err
	}
	thread.DeleteAt = now
	o.projector.PublishThreadUpdated(thread.OwnerUserId, thread, "deleted")
	return nil
}

// --- Turns, Runs, Hooks, Approvals ---

// HandleUserPost is invoked asynchronously from App.CreatePost to detect replies in an AgentThread DM.
func (o *Orchestrator) HandleUserPost(rctx request.CTX, post *model.Post) {
	if post == nil || !o.isEnabled() {
		return
	}
	if post.Type == model.PostTypeLLMBot || post.RootId == "" {
		return
	}
	thread, err := o.store.GetThreadByRootPostID(rctx, post.RootId)
	if err != nil {
		return
	}
	if thread.OwnerUserId != post.UserId || thread.ArchivedAt != 0 {
		return
	}
	// Avoid double-triggering if this post already triggered a run (e.g. REST StartTurn created the post).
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

func (o *Orchestrator) StartTurn(rctx request.CTX, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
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

	// Check existing runs to determine if an active run is already executing.
	existingRuns, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil {
		return nil, err
	}

	var activeRun *model.AgentRun
	for _, r := range existingRuns {
		if r.Status.IsActive() {
			activeRun = r
			break
		}
	}

	// If an active run is already executing and the provider supports active steering, steer it!
	if activeRun != nil && o.providerSupportsSteer(rctx, thread) {
		if err := o.gateway.SendCommand(thread.EnvironmentId, MsgServerSteerTurn, ServerSteerTurnPayload{
			RunID:    activeRun.Id,
			ThreadID: thread.Id,
			Message:  req.Prompt,
		}); err == nil {
			_ = o.store.TouchEnvironmentActivity(rctx, thread.EnvironmentId, model.GetMillis())
			return activeRun, nil
		}
	}

	// Create user trigger post in DM thread if called from REST without an existing post.
	triggerPostID := req.TriggerPostID
	if triggerPostID == "" {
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
		triggerPostID = userPost.Id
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

	// If another run is already active, keep this run queued until the active run terminates.
	if activeRun != nil {
		o.mu.Lock()
		o.queuedRunPrompt[run.Id] = StartTurnRequest{
			Prompt:        req.Prompt,
			FileIDs:       append([]string(nil), req.FileIDs...),
			TriggerPostID: triggerPostID,
		}
		o.mu.Unlock()
		return run, nil
	}

	if err := o.dispatchRunToRunner(rctx, thread, run, req.Prompt, req.FileIDs); err != nil {
		// If runner is not currently connected, keep run queued so onRunnerReady can dispatch it.
		if errors.Is(err, ErrRunnerNotConnected) {
			o.mu.Lock()
			o.queuedRunPrompt[run.Id] = StartTurnRequest{
				Prompt:        req.Prompt,
				FileIDs:       append([]string(nil), req.FileIDs...),
				TriggerPostID: triggerPostID,
			}
			o.mu.Unlock()
			return run, nil
		}
		return nil, err
	}

	return run, nil
}

func (o *Orchestrator) dispatchRunToRunner(rctx request.CTX, thread *model.AgentThread, run *model.AgentRun, prompt string, fileIDs []string) error {
	attachments := make([]TurnAttachment, 0, len(fileIDs))
	for _, fid := range fileIDs {
		fi, err := o.host.GetFileInfo(rctx, fid)
		if err != nil || fi == nil {
			attachments = append(attachments, TurnAttachment{FileID: fid})
			continue
		}
		attachments = append(attachments, TurnAttachment{
			FileID:   fi.Id,
			Name:     fi.Name,
			MimeType: fi.MimeType,
			Size:     fi.Size,
		})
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

func (o *Orchestrator) InterruptThread(rctx request.CTX, threadID string, reason string) error {
	thread, err := o.store.GetThread(rctx, threadID)
	if err != nil {
		return err
	}
	runs, err := o.store.ListRunsByThread(rctx, threadID, 0)
	if err != nil {
		return err
	}

	found := false
	for _, run := range runs {
		if !run.Status.IsActive() {
			continue
		}
		found = true
		sendErr := o.gateway.SendCommand(thread.EnvironmentId, MsgServerInterruptTurn, ServerInterruptTurnPayload{
			RunID:    run.Id,
			ThreadID: thread.Id,
			Reason:   reason,
		})
		if sendErr != nil {
			// Runner not connected: finalize immediately in DB and UI.
			now := model.GetMillis()
			_ = o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusInterrupted, "", "interrupted", reason, nil, now)
			meta := o.untrackRun(thread.EnvironmentId, run.Id, thread, run)
			o.projector.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", reason)
		}
	}
	if !found {
		return ErrNoActiveRun
	}
	return nil
}

func (o *Orchestrator) InterruptByResponsePost(rctx request.CTX, responsePostID string) error {
	run, err := o.store.GetRunByResponsePostID(rctx, responsePostID)
	if err != nil {
		return err
	}
	return o.InterruptThread(rctx, run.AgentThreadId, "user_stopped")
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
		if r.Status == model.AgentRunStatusRunning || r.Status == model.AgentRunStatusWaitingApproval || r.Status == model.AgentRunStatusWaitingInput {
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
		_ = o.InterruptThread(rctx, run.AgentThreadId, "regenerated")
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
	thread, err := o.store.GetThread(rctx, req.AgentThreadId)
	if err != nil {
		return nil, err
	}
	run, err := o.store.GetRun(rctx, req.RunId)
	if err != nil {
		return nil, err
	}

	now := model.GetMillis()
	if len(response) == 0 {
		response = json.RawMessage(`{}`)
	}
	if err := o.store.ResolveRuntimeRequest(rctx, reqID, status, response, now); err != nil {
		return nil, err
	}
	req.Status = status
	req.Response = response
	req.ResolvedAt = now

	// Transition run back to running if still waiting.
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

	if err := o.gateway.SendCommand(thread.EnvironmentId, MsgServerRespondRequest, ServerRespondRequestPayload{
		RequestID:       req.Id,
		RunID:           req.RunId,
		ThreadID:        req.AgentThreadId,
		NativeRequestID: req.NativeRequestId,
		Status:          status,
		Response:        response,
	}); err != nil {
		o.host.Logger().Warn("Failed to forward server.respond_request to runner",
			mlog.String("request_id", req.Id),
			mlog.Err(err),
		)
	}

	return req, nil
}

// RespondToolCallsForPost maps Agents 2.x POST /post/{postId}/tool_call payloads to RespondRuntimeRequest.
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

		if ans, ok := toolAnswers[matchID]; ok {
			raw, _ := json.Marshal(ans)
			if _, err := o.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusAnswered, raw); err != nil {
				return err
			}
			continue
		}
		if ans, ok := toolAnswers[req.Id]; ok {
			raw, _ := json.Marshal(ans)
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

	for _, runID := range runIDs {
		run, err := o.store.GetRun(rctx, runID)
		if err != nil || run.Status != model.AgentRunStatusQueued {
			continue
		}
		thread, err := o.store.GetThread(rctx, run.AgentThreadId)
		if err != nil || thread.EnvironmentId != envID {
			continue
		}
		o.tryDispatchNextQueued(rctx, thread)
	}
}

func (o *Orchestrator) onRunnerHeartbeat(_ context.Context, _ string, _ *RunnerHeartbeatPayload) {
	// Heartbeat timestamp persistence is handled by RunnerGateway.
}

func (o *Orchestrator) onDisconnectExpired(_ context.Context, envID string) {
	rctx := request.EmptyContext(o.host.Logger())
	o.cancelTrackedEnvStreams(rctx, envID, "Runner disconnected before completing turn")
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
	thread, err := o.store.GetThread(rctx, run.AgentThreadId)
	if err != nil {
		return err
	}

	// Persist native_thread_id as soon as the runner reports it.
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

	switch evt.Kind {
	case EventRunStarted:
		if err := o.store.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusRunning, evt.NativeTurnID, "", "", nil, 0); err != nil {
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
		return o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusInterrupted, "interrupted", data.Reason, data.Usage, "")

	case EventRunFailed:
		var data RunFailedData
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &data)
		}
		return o.finalizeRun(rctx, envID, thread, run, meta, model.AgentRunStatusFailed, data.ErrorCode, data.ErrorMessage, data.Usage, "")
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
	errorMessage string,
	usage *model.AgentTokenUsage,
	finalTextFallback string,
) error {
	now := model.GetMillis()
	if err := o.store.UpdateRunStatus(rctx, run.Id, status, "", errorCode, errorMessage, usage, now); err != nil {
		var conflict *store.ErrConflict
		if !errors.As(err, &conflict) {
			return err
		}
	}

	finalText := o.projector.HandleRunTerminal(rctx, meta, status, finalTextFallback, errorMessage)
	o.untrackRun(envID, run.Id, thread, run)

	if finalText != "" {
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

	// Dequeue and dispatch the next queued run on this thread if any.
	o.tryDispatchNextQueued(rctx, thread)
	return nil
}

func (o *Orchestrator) tryDispatchNextQueued(rctx request.CTX, thread *model.AgentThread) {
	runs, err := o.store.ListRunsByThread(rctx, thread.Id, 0)
	if err != nil {
		return
	}
	for _, r := range runs {
		if r.Status == model.AgentRunStatusRunning || r.Status == model.AgentRunStatusWaitingApproval || r.Status == model.AgentRunStatusWaitingInput {
			return // Another run is already executing.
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

		prompt := queuedReq.Prompt
		fileIDs := queuedReq.FileIDs
		if !hasQueued && r.TriggerPostId != "" {
			if p, pErr := o.host.GetPost(rctx, r.TriggerPostId); pErr == nil && p != nil {
				prompt = p.Message
				fileIDs = p.FileIds
			}
		}
		if err := o.dispatchRunToRunner(rctx, thread, r, prompt, fileIDs); err != nil {
			if errors.Is(err, ErrRunnerNotConnected) {
				o.mu.Lock()
				o.queuedRunPrompt[r.Id] = StartTurnRequest{Prompt: prompt, FileIDs: fileIDs, TriggerPostID: r.TriggerPostId}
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
		delete(o.queuedRunPrompt, id)
	}
	delete(o.activeEnvRuns, envID)
	o.mu.Unlock()

	o.projector.CancelStreamsForRuns(rctx, runIDs, reason)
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
