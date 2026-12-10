// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	PostTypeLLMBot = "custom_llmbot"

	AgentEnvDefaultIdleSuspendMinutes = 30
	AgentEnvNameMaxRunes              = 128
	AgentEnvK8sNameMaxRunes           = 253
	AgentEnvAuthTokenHashMaxRunes     = 128
	AgentEnvWorkspaceRootMaxRunes     = 1024
	AgentEnvConnectedNodeIdMaxRunes   = 128
	AgentProviderKeyMaxRunes          = 128
	AgentProviderDisplayNameMaxRunes  = 128
	AgentProviderStatusMaxRunes       = 32
	AgentProviderVersionMaxRunes      = 64
	AgentThreadTitleMaxRunes          = 256
	AgentThreadCwdMaxRunes            = 1024
	AgentNativeIdMaxRunes             = 256
	AgentModelNameMaxRunes            = 128
	AgentRunErrorCodeMaxRunes         = 128
	AgentTurnItemTitleMaxRunes        = 512
	AgentScheduleTitleMaxRunes        = 256
	AgentSchedulePromptMaxRunes       = 16384
	AgentScheduleCronExprMaxRunes     = 128
	AgentScheduleLastErrorMaxRunes    = 2048
	AgentScheduleMinIntervalSeconds   = 300
	AgentScheduleMaxPerUser           = 50
)

// AgentDriverKind identifies the underlying native agent harness.
type AgentDriverKind string

const (
	AgentDriverCodex       AgentDriverKind = "codex"
	AgentDriverClaude      AgentDriverKind = "claude"
	AgentDriverOpenCode    AgentDriverKind = "opencode"
	AgentDriverAntigravity AgentDriverKind = "antigravity"
)

func (d AgentDriverKind) IsValid() bool {
	switch d {
	case AgentDriverCodex, AgentDriverClaude, AgentDriverOpenCode, AgentDriverAntigravity:
		return true
	default:
		return false
	}
}

// AgentProvisionerKind identifies how a user's runner environment is provisioned.
type AgentProvisionerKind string

const (
	AgentProvisionerK8s      AgentProvisionerKind = "k8s"
	AgentProvisionerDocker   AgentProvisionerKind = "docker"
	AgentProvisionerExternal AgentProvisionerKind = "external"
)

func (p AgentProvisionerKind) IsValid() bool {
	switch p {
	case AgentProvisionerK8s, AgentProvisionerDocker, AgentProvisionerExternal:
		return true
	default:
		return false
	}
}

// AgentEnvironmentStatus represents the runtime lifecycle state of a runner environment.
type AgentEnvironmentStatus string

const (
	AgentEnvStatusProvisioning AgentEnvironmentStatus = "provisioning"
	AgentEnvStatusSuspended    AgentEnvironmentStatus = "suspended"
	AgentEnvStatusWaking       AgentEnvironmentStatus = "waking"
	AgentEnvStatusReady        AgentEnvironmentStatus = "ready"
	AgentEnvStatusDegraded     AgentEnvironmentStatus = "degraded"
	AgentEnvStatusError        AgentEnvironmentStatus = "error"
)

func (s AgentEnvironmentStatus) IsValid() bool {
	switch s {
	case AgentEnvStatusProvisioning,
		AgentEnvStatusSuspended,
		AgentEnvStatusWaking,
		AgentEnvStatusReady,
		AgentEnvStatusDegraded,
		AgentEnvStatusError:
		return true
	default:
		return false
	}
}

// AgentProviderAuthStatus indicates the authentication state of a probed harness provider.
type AgentProviderAuthStatus string

const (
	AgentAuthStatusUnknown         AgentProviderAuthStatus = "unknown"
	AgentAuthStatusAuthenticated   AgentProviderAuthStatus = "authenticated"
	AgentAuthStatusUnauthenticated AgentProviderAuthStatus = "unauthenticated"
	AgentAuthStatusError           AgentProviderAuthStatus = "error"
)

func (s AgentProviderAuthStatus) IsValid() bool {
	switch s {
	case AgentAuthStatusUnknown,
		AgentAuthStatusAuthenticated,
		AgentAuthStatusUnauthenticated,
		AgentAuthStatusError:
		return true
	default:
		return false
	}
}

// AgentTitleSource tracks how a thread's title was established.
type AgentTitleSource string

const (
	AgentTitleSourceFallback AgentTitleSource = "fallback"
	AgentTitleSourceAuto     AgentTitleSource = "auto"
	AgentTitleSourceUser     AgentTitleSource = "user"
)

func (s AgentTitleSource) IsValid() bool {
	switch s {
	case AgentTitleSourceFallback, AgentTitleSourceAuto, AgentTitleSourceUser:
		return true
	default:
		return false
	}
}

// AgentRuntimeMode controls tool/filesystem approval behavior inside a harness.
type AgentRuntimeMode string

const (
	AgentRuntimeModeApprovalRequired AgentRuntimeMode = "approval-required"
	AgentRuntimeModeAutoAcceptEdits  AgentRuntimeMode = "auto-accept-edits"
	AgentRuntimeModeAuto             AgentRuntimeMode = "auto"
	AgentRuntimeModeFullAccess       AgentRuntimeMode = "full-access"
)

func (m AgentRuntimeMode) IsValid() bool {
	switch m {
	case AgentRuntimeModeApprovalRequired,
		AgentRuntimeModeAutoAcceptEdits,
		AgentRuntimeModeAuto,
		AgentRuntimeModeFullAccess:
		return true
	default:
		return false
	}
}

// AgentInteractionMode controls the conversation interaction style (e.g. default vs plan).
type AgentInteractionMode string

const (
	AgentInteractionModeDefault AgentInteractionMode = "default"
	AgentInteractionModePlan    AgentInteractionMode = "plan"
)

func (m AgentInteractionMode) IsValid() bool {
	switch m {
	case AgentInteractionModeDefault, AgentInteractionModePlan:
		return true
	default:
		return false
	}
}

// AgentRunStatus represents the lifecycle state of a single turn execution.
type AgentRunStatus string

const (
	AgentRunStatusQueued                  AgentRunStatus = "queued"
	AgentRunStatusProvisioningEnvironment AgentRunStatus = "provisioning_environment"
	AgentRunStatusRunning                 AgentRunStatus = "running"
	AgentRunStatusWaitingApproval         AgentRunStatus = "waiting_approval"
	AgentRunStatusWaitingInput            AgentRunStatus = "waiting_input"
	AgentRunStatusCompleted               AgentRunStatus = "completed"
	AgentRunStatusInterrupted             AgentRunStatus = "interrupted"
	AgentRunStatusFailed                  AgentRunStatus = "failed"
)

func (s AgentRunStatus) IsValid() bool {
	switch s {
	case AgentRunStatusQueued,
		AgentRunStatusProvisioningEnvironment,
		AgentRunStatusRunning,
		AgentRunStatusWaitingApproval,
		AgentRunStatusWaitingInput,
		AgentRunStatusCompleted,
		AgentRunStatusInterrupted,
		AgentRunStatusFailed:
		return true
	default:
		return false
	}
}

func (s AgentRunStatus) IsActive() bool {
	switch s {
	case AgentRunStatusQueued,
		AgentRunStatusProvisioningEnvironment,
		AgentRunStatusRunning,
		AgentRunStatusWaitingApproval,
		AgentRunStatusWaitingInput:
		return true
	default:
		return false
	}
}

func (s AgentRunStatus) IsTerminal() bool {
	switch s {
	case AgentRunStatusCompleted, AgentRunStatusInterrupted, AgentRunStatusFailed:
		return true
	default:
		return false
	}
}

// AgentTurnItemKind categorizes an item emitted during a run.
type AgentTurnItemKind string

const (
	AgentTurnItemKindText       AgentTurnItemKind = "text"
	AgentTurnItemKindReasoning  AgentTurnItemKind = "reasoning"
	AgentTurnItemKindToolCall   AgentTurnItemKind = "tool_call"
	AgentTurnItemKindCommand    AgentTurnItemKind = "command"
	AgentTurnItemKindFileChange AgentTurnItemKind = "file_change"
	AgentTurnItemKindPlan       AgentTurnItemKind = "plan"
	AgentTurnItemKindAnnotation AgentTurnItemKind = "annotation"
	AgentTurnItemKindError      AgentTurnItemKind = "error"
)

func (k AgentTurnItemKind) IsValid() bool {
	switch k {
	case AgentTurnItemKindText,
		AgentTurnItemKindReasoning,
		AgentTurnItemKindToolCall,
		AgentTurnItemKindCommand,
		AgentTurnItemKindFileChange,
		AgentTurnItemKindPlan,
		AgentTurnItemKindAnnotation,
		AgentTurnItemKindError:
		return true
	default:
		return false
	}
}

// AgentTurnItemStatus tracks the state of a turn item.
type AgentTurnItemStatus string

const (
	AgentTurnItemStatusPending   AgentTurnItemStatus = "pending"
	AgentTurnItemStatusRunning   AgentTurnItemStatus = "running"
	AgentTurnItemStatusCompleted AgentTurnItemStatus = "completed"
	AgentTurnItemStatusFailed    AgentTurnItemStatus = "failed"
	AgentTurnItemStatusRejected  AgentTurnItemStatus = "rejected"
)

func (s AgentTurnItemStatus) IsValid() bool {
	switch s {
	case AgentTurnItemStatusPending,
		AgentTurnItemStatusRunning,
		AgentTurnItemStatusCompleted,
		AgentTurnItemStatusFailed,
		AgentTurnItemStatusRejected:
		return true
	default:
		return false
	}
}

// AgentRuntimeRequestKind categorizes interactive pauses waiting on user input.
type AgentRuntimeRequestKind string

const (
	AgentRuntimeRequestKindApproval   AgentRuntimeRequestKind = "approval"
	AgentRuntimeRequestKindUserInput  AgentRuntimeRequestKind = "user_input"
	AgentRuntimeRequestKindPlanReview AgentRuntimeRequestKind = "plan_review"
)

func (k AgentRuntimeRequestKind) IsValid() bool {
	switch k {
	case AgentRuntimeRequestKindApproval, AgentRuntimeRequestKindUserInput, AgentRuntimeRequestKindPlanReview:
		return true
	default:
		return false
	}
}

// AgentRuntimeRequestStatus represents the resolution status of a runtime request.
type AgentRuntimeRequestStatus string

const (
	AgentRuntimeRequestStatusPending   AgentRuntimeRequestStatus = "pending"
	AgentRuntimeRequestStatusApproved  AgentRuntimeRequestStatus = "approved"
	AgentRuntimeRequestStatusRejected  AgentRuntimeRequestStatus = "rejected"
	AgentRuntimeRequestStatusAnswered  AgentRuntimeRequestStatus = "answered"
	AgentRuntimeRequestStatusExpired   AgentRuntimeRequestStatus = "expired"
	AgentRuntimeRequestStatusCancelled AgentRuntimeRequestStatus = "cancelled"
)

func (s AgentRuntimeRequestStatus) IsValid() bool {
	switch s {
	case AgentRuntimeRequestStatusPending,
		AgentRuntimeRequestStatusApproved,
		AgentRuntimeRequestStatusRejected,
		AgentRuntimeRequestStatusAnswered,
		AgentRuntimeRequestStatusExpired,
		AgentRuntimeRequestStatusCancelled:
		return true
	default:
		return false
	}
}

// ProviderAuthMethod identifies an interactive sign-in or credential action advertised by a runner.
type ProviderAuthMethod string

const (
	ProviderAuthMethodDeviceCode      ProviderAuthMethod = "device_code"
	ProviderAuthMethodBrowserCallback ProviderAuthMethod = "browser_callback"
	ProviderAuthMethodAPIKey          ProviderAuthMethod = "api_key"
	ProviderAuthMethodUpstreamAPIKey  ProviderAuthMethod = "upstream_api_key"
	ProviderAuthMethodSignOut         ProviderAuthMethod = "sign_out"
)

func (m ProviderAuthMethod) IsValid() bool {
	switch m {
	case ProviderAuthMethodDeviceCode,
		ProviderAuthMethodBrowserCallback,
		ProviderAuthMethodAPIKey,
		ProviderAuthMethodUpstreamAPIKey,
		ProviderAuthMethodSignOut:
		return true
	default:
		return false
	}
}

// ProviderAuthSource indicates where the provider's active credential comes from.
type ProviderAuthSource string

const (
	ProviderAuthSourceManagedStore ProviderAuthSource = "managed_store"
	ProviderAuthSourceWorkspaceEnv ProviderAuthSource = "workspace_env"
	ProviderAuthSourceExternal     ProviderAuthSource = "external"
	ProviderAuthSourceNone         ProviderAuthSource = "none"
)

// ProviderAuthUpstreamInfo describes a configurable upstream provider (e.g. for OpenCode).
type ProviderAuthUpstreamInfo struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	Configured  bool   `json:"configured,omitempty"`
	Managed     bool   `json:"managed,omitempty"`
}

// ProviderCapabilities describes the runtime capabilities reported by a harness provider.
type ProviderCapabilities struct {
	SupportsSteer       bool                       `json:"supports_steer"`
	SupportsInterrupt   bool                       `json:"supports_interrupt"`
	SupportsPlanMode    bool                       `json:"supports_plan_mode"`
	SupportsApprovals   bool                       `json:"supports_approvals"`
	SupportsUserInput   bool                       `json:"supports_user_input"`
	SupportsReasoning   bool                       `json:"supports_reasoning"`
	SupportsResume      bool                       `json:"supports_resume"`
	SupportsAttachments bool                       `json:"supports_attachments"`
	AuthRequired        *bool                      `json:"auth_required,omitempty"`
	AuthEnv             map[string]string          `json:"auth_env,omitempty"`
	AuthMethods         []ProviderAuthMethod       `json:"auth_methods,omitempty"`
	AuthSource          ProviderAuthSource         `json:"auth_source,omitempty"`
	AuthUpstreams       []ProviderAuthUpstreamInfo `json:"auth_upstreams,omitempty"`
	RuntimeModes        []AgentRuntimeMode         `json:"runtime_modes,omitempty"`
	InteractionModes    []AgentInteractionMode     `json:"interaction_modes,omitempty"`
}

// AgentProviderModel describes a selectable model exposed by a harness provider.
type AgentProviderModel struct {
	ID                string   `json:"id"`
	DisplayName       string   `json:"display_name"`
	ContextWindow     int      `json:"context_window,omitempty"`
	SupportsReasoning bool     `json:"supports_reasoning,omitempty"`
	SupportedEfforts  []string `json:"supported_efforts,omitempty"`
	DefaultEffort     string   `json:"default_effort,omitempty"`
	IsDefault         bool     `json:"is_default,omitempty"`
}

// IsValidAgentReasoningEffort validates an optional reasoning effort level.
func IsValidAgentReasoningEffort(raw string) bool {
	switch raw {
	case "", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra":
		return true
	default:
		return false
	}
}

// AgentTokenUsage aggregates token consumption for a run or thread.
type AgentTokenUsage struct {
	InputTokens       int64 `json:"input_tokens"`
	OutputTokens      int64 `json:"output_tokens"`
	CachedInputTokens int64 `json:"cached_input_tokens,omitempty"`
	ReasoningTokens   int64 `json:"reasoning_tokens,omitempty"`
	TotalTokens       int64 `json:"total_tokens,omitempty"`
}

// AgentEnvironment represents a user's isolated runner sandbox.
type AgentEnvironment struct {
	Id                 string                 `json:"id"`
	OwnerUserId        string                 `json:"owner_user_id"`
	Name               string                 `json:"name"`
	ProvisionerKind    AgentProvisionerKind   `json:"provisioner_kind"`
	Status             AgentEnvironmentStatus `json:"status"`
	K8sStatefulSetName string                 `json:"k8s_statefulset_name,omitempty"`
	K8sSecretName      string                 `json:"k8s_secret_name,omitempty"`
	K8sPVCName         string                 `json:"k8s_pvc_name,omitempty"`
	AuthTokenHash      string                 `json:"-"`
	WorkspaceRoot      string                 `json:"workspace_root"`
	IdleSuspendMinutes int                    `json:"idle_suspend_minutes"`
	LastActivityAt     int64                  `json:"last_activity_at"`
	LastHeartbeatAt    int64                  `json:"last_heartbeat_at"`
	ConnectedNodeId    string                 `json:"connected_node_id,omitempty"`
	Metadata           json.RawMessage        `json:"metadata"`
	CreateAt           int64                  `json:"create_at"`
	UpdateAt           int64                  `json:"update_at"`
	DeleteAt           int64                  `json:"delete_at"`
}

// AgentEnvironmentReclaimResult reports what a stale-owner reclaim of one environment did.
// Reclaimed is false when the fenced row lock found nothing to reclaim (owner changed,
// heartbeat fresh, or environment deleted); the counts are zero in that case.
type AgentEnvironmentReclaimResult struct {
	Reclaimed               bool
	StatusRevision          int64
	InterruptedRuns         int64
	ExpiredRequests         int64
	InvalidatedAuthAttempts int64
}

func (e *AgentEnvironment) PreSave() {
	if e.Id == "" {
		e.Id = NewId()
	}
	if e.ProvisionerKind == "" {
		e.ProvisionerKind = AgentProvisionerK8s
	}
	if e.Status == "" {
		e.Status = AgentEnvStatusProvisioning
	}
	if e.IdleSuspendMinutes == 0 {
		e.IdleSuspendMinutes = AgentEnvDefaultIdleSuspendMinutes
	}
	if len(e.Metadata) == 0 {
		e.Metadata = json.RawMessage(`{}`)
	}
	now := GetMillis()
	if e.CreateAt == 0 {
		e.CreateAt = now
	}
	e.UpdateAt = e.CreateAt
	e.DeleteAt = 0
}

func (e *AgentEnvironment) PreUpdate() {
	e.UpdateAt = GetMillis()
	if len(e.Metadata) == 0 {
		e.Metadata = json.RawMessage(`{}`)
	}
}

func (e *AgentEnvironment) IsValid() *AppError {
	if !IsValidId(e.Id) {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(e.OwnerUserId) {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.owner_user_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.Name) > AgentEnvNameMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.name.app_error", nil, "", http.StatusBadRequest)
	}
	if !e.ProvisionerKind.IsValid() {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.provisioner_kind.app_error", nil, "", http.StatusBadRequest)
	}
	if !e.Status.IsValid() {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.status.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.K8sStatefulSetName) > AgentEnvK8sNameMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.k8s_statefulset_name.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.K8sSecretName) > AgentEnvK8sNameMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.k8s_secret_name.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.K8sPVCName) > AgentEnvK8sNameMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.k8s_pvc_name.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.AuthTokenHash) > AgentEnvAuthTokenHashMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.auth_token_hash.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.WorkspaceRoot) > AgentEnvWorkspaceRootMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.workspace_root.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(e.ConnectedNodeId) > AgentEnvConnectedNodeIdMaxRunes {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.connected_node_id.app_error", nil, "", http.StatusBadRequest)
	}
	if e.IdleSuspendMinutes < 0 {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.idle_suspend_minutes.app_error", nil, "", http.StatusBadRequest)
	}
	if e.CreateAt == 0 {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	if e.UpdateAt == 0 {
		return NewAppError("AgentEnvironment.IsValid", "model.agent_environment.is_valid.update_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (e *AgentEnvironment) Clone() *AgentEnvironment {
	if e == nil {
		return nil
	}
	cp := *e
	if e.Metadata != nil {
		cp.Metadata = append(json.RawMessage(nil), e.Metadata...)
	}
	return &cp
}

// AgentProviderInstance describes a probed harness instance available in an environment.
type AgentProviderInstance struct {
	Id            string                  `json:"id"`
	EnvironmentId string                  `json:"environment_id"`
	DriverKind    AgentDriverKind         `json:"driver_kind"`
	InstanceKey   string                  `json:"instance_key"`
	DisplayName   string                  `json:"display_name"`
	Enabled       bool                    `json:"enabled"`
	Status        string                  `json:"status"`
	Version       string                  `json:"version,omitempty"`
	AuthStatus    AgentProviderAuthStatus `json:"auth_status"`
	Capabilities  ProviderCapabilities    `json:"capabilities"`
	Models        []AgentProviderModel    `json:"models"`
	UpdateAt      int64                   `json:"update_at"`
}

func (p *AgentProviderInstance) PreSave() {
	if p.Id == "" {
		p.Id = NewId()
	}
	if p.AuthStatus == "" {
		p.AuthStatus = AgentAuthStatusUnknown
	}
	if p.Models == nil {
		p.Models = []AgentProviderModel{}
	}
	p.UpdateAt = GetMillis()
}

func (p *AgentProviderInstance) IsValid() *AppError {
	if !IsValidId(p.Id) {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(p.EnvironmentId) {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.environment_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !p.DriverKind.IsValid() {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.driver_kind.app_error", nil, "", http.StatusBadRequest)
	}
	if p.InstanceKey == "" || utf8.RuneCountInString(p.InstanceKey) > AgentProviderKeyMaxRunes {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.instance_key.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(p.DisplayName) > AgentProviderDisplayNameMaxRunes {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.display_name.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(p.Status) > AgentProviderStatusMaxRunes {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.status.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(p.Version) > AgentProviderVersionMaxRunes {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.version.app_error", nil, "", http.StatusBadRequest)
	}
	if !p.AuthStatus.IsValid() {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.auth_status.app_error", nil, "", http.StatusBadRequest)
	}
	if p.UpdateAt == 0 {
		return NewAppError("AgentProviderInstance.IsValid", "model.agent_provider_instance.is_valid.update_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (p *AgentProviderInstance) Clone() *AgentProviderInstance {
	if p == nil {
		return nil
	}
	cp := *p
	if p.Capabilities.AuthRequired != nil {
		b := *p.Capabilities.AuthRequired
		cp.Capabilities.AuthRequired = &b
	}
	if p.Capabilities.AuthEnv != nil {
		envCopy := make(map[string]string, len(p.Capabilities.AuthEnv))
		for k, v := range p.Capabilities.AuthEnv {
			envCopy[k] = v
		}
		cp.Capabilities.AuthEnv = envCopy
	}
	if p.Capabilities.AuthMethods != nil {
		cp.Capabilities.AuthMethods = append([]ProviderAuthMethod(nil), p.Capabilities.AuthMethods...)
	}
	if p.Capabilities.AuthUpstreams != nil {
		cp.Capabilities.AuthUpstreams = append([]ProviderAuthUpstreamInfo(nil), p.Capabilities.AuthUpstreams...)
	}
	if p.Capabilities.RuntimeModes != nil {
		cp.Capabilities.RuntimeModes = append([]AgentRuntimeMode(nil), p.Capabilities.RuntimeModes...)
	}
	if p.Capabilities.InteractionModes != nil {
		cp.Capabilities.InteractionModes = append([]AgentInteractionMode(nil), p.Capabilities.InteractionModes...)
	}
	if p.Models != nil {
		cp.Models = append([]AgentProviderModel(nil), p.Models...)
	}
	return &cp
}

// AgentThread represents a thread-oriented agent conversation anchored to a DM root post.
type AgentThread struct {
	Id                 string               `json:"id"`
	OwnerUserId        string               `json:"owner_user_id"`
	EnvironmentId      string               `json:"environment_id"`
	ChannelId          string               `json:"channel_id"`
	RootPostId         string               `json:"root_post_id"`
	BotUserId          string               `json:"bot_user_id"`
	Title              string               `json:"title"`
	TitleSource        AgentTitleSource     `json:"title_source"`
	DriverKind         AgentDriverKind      `json:"driver_kind"`
	ProviderInstanceId string               `json:"provider_instance_id,omitempty"`
	NativeThreadId     string               `json:"native_thread_id,omitempty"`
	Model              string               `json:"model,omitempty"`
	ReasoningEffort    string               `json:"reasoning_effort,omitempty"`
	RuntimeMode        AgentRuntimeMode     `json:"runtime_mode"`
	InteractionMode    AgentInteractionMode `json:"interaction_mode"`
	Cwd                string               `json:"cwd,omitempty"`
	Status             string               `json:"status,omitempty"`
	TokenUsage         AgentTokenUsage      `json:"token_usage"`
	ArchivedAt         int64                `json:"archived_at"`
	CreateAt           int64                `json:"create_at"`
	UpdateAt           int64                `json:"update_at"`
	DeleteAt           int64                `json:"delete_at"`
}

// AgentThreadListOptions filters and paginates owner thread listings.
type AgentThreadListOptions struct {
	Archived *bool
	Page     int
	PerPage  int
}

// AgentThreadPatch specifies an explicit subset of AgentThread columns to update so concurrent
// unrelated edits (e.g. title or token usage updates) never overwrite RuntimeMode promoted by
// acceptForSession or other independent fields.
type AgentThreadPatch struct {
	Title              *string
	TitleSource        *AgentTitleSource
	DriverKind         *AgentDriverKind
	ProviderInstanceId *string
	NativeThreadId     *string
	Model              *string
	ReasoningEffort    *string
	RuntimeMode        *AgentRuntimeMode
	InteractionMode    *AgentInteractionMode
	Cwd                *string
	TokenUsage         *AgentTokenUsage
}

func (p *AgentThreadPatch) HasChanges() bool {
	if p == nil {
		return false
	}
	return p.Title != nil ||
		p.TitleSource != nil ||
		p.DriverKind != nil ||
		p.ProviderInstanceId != nil ||
		p.NativeThreadId != nil ||
		p.Model != nil ||
		p.ReasoningEffort != nil ||
		p.RuntimeMode != nil ||
		p.InteractionMode != nil ||
		p.Cwd != nil ||
		p.TokenUsage != nil
}

func (t *AgentThread) PreSave() {
	if t.Id == "" {
		t.Id = NewId()
	}
	if t.TitleSource == "" {
		t.TitleSource = AgentTitleSourceFallback
	}
	if t.RuntimeMode == "" {
		t.RuntimeMode = AgentRuntimeModeFullAccess
	}
	if t.InteractionMode == "" {
		t.InteractionMode = AgentInteractionModeDefault
	}
	now := GetMillis()
	if t.CreateAt == 0 {
		t.CreateAt = now
	}
	t.UpdateAt = t.CreateAt
	t.DeleteAt = 0
}

func (t *AgentThread) PreUpdate() {
	t.UpdateAt = GetMillis()
}

func (t *AgentThread) IsValid() *AppError {
	if !IsValidId(t.Id) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(t.OwnerUserId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.owner_user_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(t.EnvironmentId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.environment_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(t.ChannelId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.channel_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(t.RootPostId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.root_post_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(t.BotUserId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.bot_user_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(t.Title) > AgentThreadTitleMaxRunes {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.title.app_error", nil, "", http.StatusBadRequest)
	}
	if !t.TitleSource.IsValid() {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.title_source.app_error", nil, "", http.StatusBadRequest)
	}
	if !t.DriverKind.IsValid() {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.driver_kind.app_error", nil, "", http.StatusBadRequest)
	}
	if t.ProviderInstanceId != "" && !IsValidId(t.ProviderInstanceId) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.provider_instance_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(t.NativeThreadId) > AgentNativeIdMaxRunes {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.native_thread_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(t.Model) > AgentModelNameMaxRunes {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.model.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidAgentReasoningEffort(t.ReasoningEffort) {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.reasoning_effort.app_error", nil, "", http.StatusBadRequest)
	}
	if !t.RuntimeMode.IsValid() {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.runtime_mode.app_error", nil, "", http.StatusBadRequest)
	}
	if !t.InteractionMode.IsValid() {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.interaction_mode.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(t.Cwd) > AgentThreadCwdMaxRunes {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.cwd.app_error", nil, "", http.StatusBadRequest)
	}
	if t.CreateAt == 0 {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	if t.UpdateAt == 0 {
		return NewAppError("AgentThread.IsValid", "model.agent_thread.is_valid.update_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (t *AgentThread) Clone() *AgentThread {
	if t == nil {
		return nil
	}
	cp := *t
	return &cp
}

const (
	// AgentRunPostRepairMarkerPrefix encodes the exact terminal interrupt reason inside
	// agentruns.errorcode while terminal response-post persistence is still pending repair.
	// Stripped on read in agentRunRow.toModel() so REST/WS clients always observe the clean
	// machine reason while PostRepairPending tracks pending background repair.
	AgentRunPostRepairMarkerPrefix   = "__bm_post_repair:"
	LegacyOrphanPostPendingErrorCode = "runner_disconnected_post_pending"
)

// EncodePostRepairMarker returns the durable errorcode marker carrying reason for pending post repair.
func EncodePostRepairMarker(reason string) string {
	return encodePostRepairMarkerMeta(reason, "", "")
}

// EncodePostRepairMarkerWithOp returns a durable post-repair marker carrying both the clean reason
// and an idempotent operation ID (graceOpID) so retry after an indeterminate COMMIT reply recovers
// the exact committed run set without any DB schema migration (Major #1).
func EncodePostRepairMarkerWithOp(reason, opID string) string {
	return encodePostRepairMarkerMeta(reason, strings.TrimSpace(opID), "")
}

// EncodePostRepairMarkerWithOwner returns a durable post-repair marker carrying both the clean reason
// and the previous socket-owning node ID so competing repair sweeps can coordinate warm-buffer
// handoff before clearing the repair marker (Major #8).
func EncodePostRepairMarkerWithOwner(reason, ownerNodeID string) string {
	return encodePostRepairMarkerMeta(reason, "", strings.TrimSpace(ownerNodeID))
}

// EncodePostRepairMarkerWithOpAndOwner returns a durable post-repair marker carrying the clean
// reason, the idempotent grace operation ID, AND the warm socket-owning node ID so BOTH
// indeterminate-commit recovery AND competing sweep warm-buffer coordination work together (Major #1).
func EncodePostRepairMarkerWithOpAndOwner(reason, opID, ownerNodeID string) string {
	return encodePostRepairMarkerMeta(reason, strings.TrimSpace(opID), strings.TrimSpace(ownerNodeID))
}

const (
	postRepairOwnerHashPrefix = "oh:"
	postRepairOwnerHashHexLen = 16 // 8 bytes of SHA-256 -> 16 lowercase hex chars
)

// PostRepairOwnerHash returns the compact 16-hex SHA-256 owner tag for a node ID so any valid
// 128-rune node ID can always be encoded alongside a 26-char graceOpID within AgentRunErrorCodeMaxRunes.
func PostRepairOwnerHash(nodeID string) string {
	trimmed := strings.TrimSpace(nodeID)
	if trimmed == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(trimmed))
	return hex.EncodeToString(sum[:postRepairOwnerHashHexLen/2])
}

// ParsePostRepairOwnerHash checks whether an ownerRef returned by DecodePostRepairMeta is a
// compact SHA-256 owner hash tag ("oh:<16-hex>") rather than a verbatim node ID.
func ParsePostRepairOwnerHash(ownerRef string) (string, bool) {
	hash, ok := strings.CutPrefix(ownerRef, postRepairOwnerHashPrefix)
	if !ok || len(hash) != postRepairOwnerHashHexLen {
		return "", false
	}
	return hash, true
}

func encodePostRepairMarkerMeta(reason, opID, ownerNodeID string) string {
	r, _, _, pending := DecodePostRepairMeta(strings.TrimSpace(reason))
	if !pending {
		r = strings.TrimSpace(reason)
	}
	if r == "" {
		r = "runner_disconnected"
	}
	r = strings.ReplaceAll(r, "|", "_")
	opID = strings.ReplaceAll(strings.TrimSpace(opID), "|", "_")
	ownerNodeID = strings.TrimSpace(ownerNodeID)

	buildSuffix := func(includeOp bool, ownerTag string) string {
		var suffix strings.Builder
		if includeOp && opID != "" {
			suffix.WriteString("|op:")
			suffix.WriteString(opID)
		}
		if ownerTag != "" {
			suffix.WriteString("|")
			suffix.WriteString(ownerTag)
		}
		return suffix.String()
	}

	prefixRunes := utf8.RuneCountInString(AgentRunPostRepairMarkerPrefix)
	reasonRunes := utf8.RuneCountInString(r)

	var ownerTag string
	if ownerNodeID != "" {
		verbatimTag := ""
		if !strings.Contains(ownerNodeID, "|") {
			verbatimTag = "owner:" + ownerNodeID
		}
		compactTag := postRepairOwnerHashPrefix + PostRepairOwnerHash(ownerNodeID)
		if verbatimTag != "" && prefixRunes+reasonRunes+utf8.RuneCountInString(buildSuffix(true, verbatimTag)) <= AgentRunErrorCodeMaxRunes {
			ownerTag = verbatimTag
		} else {
			ownerTag = compactTag
		}
	}

	suf := buildSuffix(true, ownerTag)
	maxReason := AgentRunErrorCodeMaxRunes - prefixRunes - utf8.RuneCountInString(suf)
	if maxReason < 1 {
		// Even with compact owner hash, keep owner tag + opID where possible without exceeding column budget.
		if ownerTag != "" && prefixRunes+1+utf8.RuneCountInString(buildSuffix(false, ownerTag)) <= AgentRunErrorCodeMaxRunes {
			suf = buildSuffix(false, ownerTag)
		} else if opID != "" && prefixRunes+1+utf8.RuneCountInString(buildSuffix(true, "")) <= AgentRunErrorCodeMaxRunes {
			suf = buildSuffix(true, "")
		} else {
			suf = ""
		}
		maxReason = AgentRunErrorCodeMaxRunes - prefixRunes - utf8.RuneCountInString(suf)
	}
	if reasonRunes > maxReason {
		r = string([]rune(r)[:maxReason])
	}
	return AgentRunPostRepairMarkerPrefix + r + suf
}

// DecodePostRepairMeta strips any internal post-repair marker and optional |op:/|owner:/|oh: metadata
// segments from rawErrorCode, returning the clean machine reason, optional opID, optional
// ownerRef (verbatim node ID or compact "oh:<16-hex>" hash tag), and whether durable post repair is still pending.
func DecodePostRepairMeta(rawErrorCode string) (reason string, opID string, ownerNodeID string, pending bool) {
	if rawErrorCode == LegacyOrphanPostPendingErrorCode {
		return "", "", "", true
	}
	if rawErrorCode == "__bm_dispatched" {
		return "", "", "", false
	}
	body, ok := strings.CutPrefix(rawErrorCode, AgentRunPostRepairMarkerPrefix)
	if !ok {
		return rawErrorCode, "", "", false
	}
	parts := strings.Split(body, "|")
	base := parts[0]
	for _, part := range parts[1:] {
		if id, isOp := strings.CutPrefix(part, "op:"); isOp && opID == "" {
			opID = id
		} else if owner, isOwner := strings.CutPrefix(part, "owner:"); isOwner && ownerNodeID == "" {
			ownerNodeID = owner
		} else if hash, isHash := strings.CutPrefix(part, postRepairOwnerHashPrefix); isHash && len(hash) == postRepairOwnerHashHexLen && ownerNodeID == "" {
			ownerNodeID = postRepairOwnerHashPrefix + hash
		}
	}
	return base, opID, ownerNodeID, true
}

// DecodePostRepairReason strips any internal post-repair marker from rawErrorCode, returning the
// clean machine reason and whether durable post repair is still pending. For the legacy bare marker
// (LegacyOrphanPostPendingErrorCode), returns ("", true) so callers can still inspect ErrorMessage
// (e.g., "Thread was deleted" -> "thread_deleted") before falling back to "runner_disconnected".
func DecodePostRepairReason(rawErrorCode string) (string, bool) {
	reason, _, _, pending := DecodePostRepairMeta(rawErrorCode)
	return reason, pending
}

// AgentRun represents a single turn execution within an AgentThread.
type AgentRun struct {
	Id                  string          `json:"id"`
	AgentThreadId       string          `json:"agent_thread_id"`
	TriggerPostId       string          `json:"trigger_post_id,omitempty"`
	ResponsePostId      string          `json:"response_post_id,omitempty"`
	NativeTurnId        string          `json:"native_turn_id,omitempty"`
	DriverKind          AgentDriverKind `json:"driver_kind"`
	Model               string          `json:"model,omitempty"`
	Status              AgentRunStatus  `json:"status"`
	ErrorCode           string          `json:"error_code,omitempty"`
	ErrorMessage        string          `json:"error_message,omitempty"`
	Usage               AgentTokenUsage `json:"usage"`
	StartedAt           int64           `json:"started_at"`
	CompletedAt         int64           `json:"completed_at"`
	CreateAt            int64           `json:"create_at"`
	PostRepairPending   bool            `json:"-"`
	PostRepairRawCode   string          `json:"-"`
	AdmittedEnvNodeID   string          `json:"-"`
	AdmittedEnvRevision int64           `json:"-"`
}

func (r *AgentRun) PreSave() {
	if r.Id == "" {
		r.Id = NewId()
	}
	if r.Status == "" {
		r.Status = AgentRunStatusQueued
	}
	if r.CreateAt == 0 {
		r.CreateAt = GetMillis()
	}
}

func (r *AgentRun) IsValid() *AppError {
	if !IsValidId(r.Id) {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(r.AgentThreadId) {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.agent_thread_id.app_error", nil, "", http.StatusBadRequest)
	}
	if r.TriggerPostId != "" && !IsValidId(r.TriggerPostId) {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.trigger_post_id.app_error", nil, "", http.StatusBadRequest)
	}
	if r.ResponsePostId != "" && !IsValidId(r.ResponsePostId) {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.response_post_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(r.NativeTurnId) > AgentNativeIdMaxRunes {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.native_turn_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !r.DriverKind.IsValid() {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.driver_kind.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(r.Model) > AgentModelNameMaxRunes {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.model.app_error", nil, "", http.StatusBadRequest)
	}
	if !r.Status.IsValid() {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.status.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(r.ErrorCode) > AgentRunErrorCodeMaxRunes {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.error_code.app_error", nil, "", http.StatusBadRequest)
	}
	if r.CreateAt == 0 {
		return NewAppError("AgentRun.IsValid", "model.agent_run.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (r *AgentRun) Clone() *AgentRun {
	if r == nil {
		return nil
	}
	cp := *r
	return &cp
}

// AgentTurnItem represents one structured item produced during an AgentRun.
type AgentTurnItem struct {
	Id           string              `json:"id"`
	RunId        string              `json:"run_id"`
	Ordinal      int                 `json:"ordinal"`
	NativeItemId string              `json:"native_item_id,omitempty"`
	Kind         AgentTurnItemKind   `json:"kind"`
	Status       AgentTurnItemStatus `json:"status,omitempty"`
	Title        string              `json:"title,omitempty"`
	Payload      json.RawMessage     `json:"payload"`
	CreateAt     int64               `json:"create_at"`
	UpdateAt     int64               `json:"update_at"`
}

func (i *AgentTurnItem) PreSave() {
	if i.Id == "" {
		i.Id = NewId()
	}
	if len(i.Payload) == 0 {
		i.Payload = json.RawMessage(`{}`)
	}
	now := GetMillis()
	if i.CreateAt == 0 {
		i.CreateAt = now
	}
	i.UpdateAt = now
}

func (i *AgentTurnItem) PreUpdate() {
	i.UpdateAt = GetMillis()
	if len(i.Payload) == 0 {
		i.Payload = json.RawMessage(`{}`)
	}
}

func (i *AgentTurnItem) IsValid() *AppError {
	if !IsValidId(i.Id) {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(i.RunId) {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.run_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(i.NativeItemId) > AgentNativeIdMaxRunes {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.native_item_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !i.Kind.IsValid() {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.kind.app_error", nil, "", http.StatusBadRequest)
	}
	if i.Status != "" && !i.Status.IsValid() {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.status.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(i.Title) > AgentTurnItemTitleMaxRunes {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.title.app_error", nil, "", http.StatusBadRequest)
	}
	if i.CreateAt == 0 {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	if i.UpdateAt == 0 {
		return NewAppError("AgentTurnItem.IsValid", "model.agent_turn_item.is_valid.update_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (i *AgentTurnItem) Clone() *AgentTurnItem {
	if i == nil {
		return nil
	}
	cp := *i
	if i.Payload != nil {
		cp.Payload = append(json.RawMessage(nil), i.Payload...)
	}
	return &cp
}

const (
	// Internal server-side delivery states persisted in agentruntimerequests.response["__bm_delivery"]
	// and stripped before returning JSON to clients or runners.
	RuntimeRequestDeliveryPending       = "pending_delivery"
	RuntimeRequestDeliveryReplayClaimed = "replay_claimed"
)

// ConfirmRuntimeRequestDeliveryOptions configures an ownership-fenced synchronous runtime
// request delivery and atomic post-delivery reconciliation transaction.
type ConfirmRuntimeRequestDeliveryOptions struct {
	EnvID              string
	ExpectedNodeID     string
	RequireNodeMatch   bool
	ThreadID           string
	RunID              string
	RequestID          string
	ExpectedStatus     AgentRuntimeRequestStatus
	ExpectedClaimToken string
	PromoteThreadMode  AgentRuntimeMode
	PromoteResponse    json.RawMessage
	ResolvedAt         int64
	// LockTimeout bounds pool acquisition, BEGIN, and FOR UPDATE lock acquisition (defaults to 1s when <= 0).
	LockTimeout time.Duration
	// WriteTimeout bounds the writeCtx passed to deliverFn (defaults to 2s when <= 0).
	WriteTimeout time.Duration
	// CommitTimeout bounds the post-write SQL confirmation and COMMIT transport deadline (defaults to 2s when <= 0).
	CommitTimeout time.Duration
}

// RuntimeRequestDeliveryResult captures the transactionally-consistent state committed by
// ConfirmRuntimeRequestDeliveryFenced so callers update projector/WS with zero post-commit gap.
type RuntimeRequestDeliveryResult struct {
	Confirmed        bool
	RemainingPending []*AgentRuntimeRequest
	ResolvedSiblings []*AgentRuntimeRequest
	DerivedRunStatus AgentRunStatus
	UpdatedThread    *AgentThread
}

// RuntimeRequestReconcileResult captures the transactionally-consistent state committed by
// SaveRuntimeRequestAndReconcileRun and ExpireRuntimeRequestAndReconcileRun under AgentRuns FOR UPDATE.
type RuntimeRequestReconcileResult struct {
	Request          *AgentRuntimeRequest
	RemainingPending []*AgentRuntimeRequest
	DerivedRunStatus AgentRunStatus
	RunIsTerminal    bool
}

// GraceExpiryCleanupResult captures the single-transaction commit outcome of
// ExpireDisconnectedEnvironmentForNode: whether ownership matched and was cleared,
// the monotonic AgentEnvironments.UpdateAt revision committed for degraded status fencing,
// and the exact subset of runs transitioned from active -> interrupted via UPDATE ... RETURNING.
type GraceExpiryCleanupResult struct {
	Cleared         bool
	Recovered       bool
	StatusRevision  int64
	InterruptedRuns []*AgentRun
}

// AgentRuntimeRequest represents an interactive approval or user-input prompt within an active run.
type AgentRuntimeRequest struct {
	Id                 string                    `json:"id"`
	RunId              string                    `json:"run_id"`
	AgentThreadId      string                    `json:"agent_thread_id"`
	NativeRequestId    string                    `json:"native_request_id,omitempty"`
	Kind               AgentRuntimeRequestKind   `json:"kind"`
	Status             AgentRuntimeRequestStatus `json:"status"`
	Payload            json.RawMessage           `json:"payload"`
	Response           json.RawMessage           `json:"response"`
	CreateAt           int64                     `json:"create_at"`
	ResolvedAt         int64                     `json:"resolved_at"`
	DeliveryState      string                    `json:"-"`
	DeliveryClaimToken string                    `json:"-"`
}

func (r *AgentRuntimeRequest) IsDeliveryPending() bool {
	if r == nil {
		return false
	}
	return r.DeliveryState == RuntimeRequestDeliveryPending || r.DeliveryState == RuntimeRequestDeliveryReplayClaimed
}

func (r *AgentRuntimeRequest) IsDelivered() bool {
	if r == nil {
		return false
	}
	return r.Status != AgentRuntimeRequestStatusPending &&
		r.Status != AgentRuntimeRequestStatusExpired &&
		r.DeliveryState == ""
}

func (r *AgentRuntimeRequest) PreSave() {
	if r.Id == "" {
		r.Id = NewId()
	}
	if r.Status == "" {
		r.Status = AgentRuntimeRequestStatusPending
	}
	if len(r.Payload) == 0 {
		r.Payload = json.RawMessage(`{}`)
	}
	if len(r.Response) == 0 {
		r.Response = json.RawMessage(`{}`)
	}
	if r.CreateAt == 0 {
		r.CreateAt = GetMillis()
	}
}

func (r *AgentRuntimeRequest) IsValid() *AppError {
	if !IsValidId(r.Id) {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(r.RunId) {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.run_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(r.AgentThreadId) {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.agent_thread_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(r.NativeRequestId) > AgentNativeIdMaxRunes {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.native_request_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !r.Kind.IsValid() {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.kind.app_error", nil, "", http.StatusBadRequest)
	}
	if !r.Status.IsValid() {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.status.app_error", nil, "", http.StatusBadRequest)
	}
	if r.CreateAt == 0 {
		return NewAppError("AgentRuntimeRequest.IsValid", "model.agent_runtime_request.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (r *AgentRuntimeRequest) Clone() *AgentRuntimeRequest {
	if r == nil {
		return nil
	}
	cp := *r
	if r.Payload != nil {
		cp.Payload = append(json.RawMessage(nil), r.Payload...)
	}
	if r.Response != nil {
		cp.Response = append(json.RawMessage(nil), r.Response...)
	}
	return &cp
}

// AgentSchedule represents a recurring background agent run owned by a specific user.
type AgentSchedule struct {
	Id              string           `json:"id"`
	UserId          string           `json:"user_id"`
	BotUserId       string           `json:"bot_user_id"`
	ChannelId       string           `json:"channel_id,omitempty"`
	Title           string           `json:"title"`
	Prompt          string           `json:"prompt"`
	CronExpr        string           `json:"cron_expr,omitempty"`
	IntervalSeconds int              `json:"interval_seconds,omitempty"`
	NextRunAt       int64            `json:"next_run_at"`
	LastRunAt       int64            `json:"last_run_at"`
	LastRunId       string           `json:"last_run_id,omitempty"`
	LastError       string           `json:"last_error,omitempty"`
	Driver          AgentDriverKind  `json:"driver,omitempty"`
	Model           string           `json:"model,omitempty"`
	Cwd             string           `json:"cwd,omitempty"`
	RuntimeMode     AgentRuntimeMode `json:"runtime_mode,omitempty"`
	Enabled         bool             `json:"enabled"`
	CreateAt        int64            `json:"create_at"`
	UpdateAt        int64            `json:"update_at"`
	DeleteAt        int64            `json:"delete_at"`
}

func (s *AgentSchedule) PreSave() {
	if s.Id == "" {
		s.Id = NewId()
	}
	s.Title = strings.TrimSpace(s.Title)
	s.Prompt = strings.TrimSpace(s.Prompt)
	s.CronExpr = strings.TrimSpace(s.CronExpr)
	s.Model = strings.TrimSpace(s.Model)
	s.Cwd = strings.TrimSpace(s.Cwd)
	now := GetMillis()
	if s.CreateAt == 0 {
		s.CreateAt = now
	}
	s.UpdateAt = s.CreateAt
	s.DeleteAt = 0
}

func (s *AgentSchedule) PreUpdate() {
	s.Title = strings.TrimSpace(s.Title)
	s.Prompt = strings.TrimSpace(s.Prompt)
	s.CronExpr = strings.TrimSpace(s.CronExpr)
	s.Model = strings.TrimSpace(s.Model)
	s.Cwd = strings.TrimSpace(s.Cwd)
	s.UpdateAt = GetMillis()
}

func (s *AgentSchedule) IsValid() *AppError {
	if !IsValidId(s.Id) {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(s.UserId) {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.user_id.app_error", nil, "", http.StatusBadRequest)
	}
	if !IsValidId(s.BotUserId) {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.bot_user_id.app_error", nil, "", http.StatusBadRequest)
	}
	if s.ChannelId != "" && !IsValidId(s.ChannelId) {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.channel_id.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(s.Title) > AgentScheduleTitleMaxRunes {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.title.app_error", nil, "", http.StatusBadRequest)
	}
	trimmedPrompt := strings.TrimSpace(s.Prompt)
	if trimmedPrompt == "" || utf8.RuneCountInString(trimmedPrompt) > AgentSchedulePromptMaxRunes {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.prompt.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(s.CronExpr) > AgentScheduleCronExprMaxRunes {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.cron_expr.app_error", nil, "", http.StatusBadRequest)
	}
	if s.IntervalSeconds < 0 {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.interval_seconds.app_error", nil, "", http.StatusBadRequest)
	}
	if s.CronExpr == "" && s.IntervalSeconds == 0 {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.schedule.app_error", nil, "", http.StatusBadRequest)
	}
	if s.IntervalSeconds > 0 && s.IntervalSeconds < AgentScheduleMinIntervalSeconds {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.interval_seconds.app_error", nil, "", http.StatusBadRequest)
	}
	if s.LastRunId != "" && !IsValidId(s.LastRunId) {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.last_run_id.app_error", nil, "", http.StatusBadRequest)
	}
	if s.Driver != "" && !s.Driver.IsValid() {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.driver.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(s.Model) > AgentModelNameMaxRunes {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.model.app_error", nil, "", http.StatusBadRequest)
	}
	if utf8.RuneCountInString(s.Cwd) > AgentThreadCwdMaxRunes {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.cwd.app_error", nil, "", http.StatusBadRequest)
	}
	if s.RuntimeMode != "" && !s.RuntimeMode.IsValid() {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.runtime_mode.app_error", nil, "", http.StatusBadRequest)
	}
	if s.CreateAt == 0 {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.create_at.app_error", nil, "", http.StatusBadRequest)
	}
	if s.UpdateAt == 0 {
		return NewAppError("AgentSchedule.IsValid", "model.agent_schedule.is_valid.update_at.app_error", nil, "", http.StatusBadRequest)
	}
	return nil
}

func (s *AgentSchedule) Clone() *AgentSchedule {
	if s == nil {
		return nil
	}
	cp := *s
	return &cp
}

// AgentHTMLArtifact is a persisted declarative HTML deliverable created by html_render.
type AgentHTMLArtifact struct {
	Id          string `json:"id"`
	ThreadId    string `json:"thread_id,omitempty"`
	RunId       string `json:"run_id,omitempty"`
	OwnerUserId string `json:"owner_user_id"`
	ChannelId   string `json:"channel_id,omitempty"`
	Title       string `json:"title"`
	HTML        string `json:"html"`
	Width       int    `json:"width,omitempty"`
	Height      int    `json:"height,omitempty"`
	CreateAt    int64  `json:"create_at"`
}

func (a *AgentHTMLArtifact) Clone() *AgentHTMLArtifact {
	if a == nil {
		return nil
	}
	cp := *a
	return &cp
}

// AgentSecretRequest represents a multi-node persisted human-in-the-loop secret request.
// Ciphertext is AES-256-GCM encrypted and never exposed via JSON.
type AgentSecretRequest struct {
	Id          string `json:"id"`
	ThreadId    string `json:"thread_id"`
	RunId       string `json:"run_id,omitempty"`
	OwnerUserId string `json:"owner_user_id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	FieldLabel  string `json:"field_label,omitempty"`
	Placeholder string `json:"placeholder,omitempty"`
	SecretName  string `json:"secret_name"`
	State       string `json:"state"`
	SecretRef   string `json:"-"`
	Ciphertext  []byte `json:"-"`
	ExpiresAt   int64  `json:"expires_at"`
	CreateAt    int64  `json:"create_at"`
	ResolvedAt  int64  `json:"resolved_at,omitempty"`
	ConsumedAt  int64  `json:"-"`
}

func (r *AgentSecretRequest) Clone() *AgentSecretRequest {
	if r == nil {
		return nil
	}
	cp := *r
	if r.Ciphertext != nil {
		cp.Ciphertext = append([]byte(nil), r.Ciphertext...)
	}
	return &cp
}

// AgentProviderAuthAttempt represents an ephemeral, session-bound provider authentication
// attempt persisted for HA multi-pod visibility and atomic active-lock coordination.
// ChallengeCiphertext is AES-256-GCM encrypted and wiped on any terminal state.
type AgentProviderAuthAttempt struct {
	Id                  string             `json:"id"`
	OwnerUserId         string             `json:"owner_user_id"`
	SessionId           string             `json:"-"`
	EnvironmentId       string             `json:"environment_id"`
	ProviderInstanceId  string             `json:"provider_instance_id"`
	DriverKind          AgentDriverKind    `json:"driver_kind"`
	InstanceKey         string             `json:"instance_key"`
	Method              ProviderAuthMethod `json:"method"`
	ConnectedNodeId     string             `json:"connected_node_id,omitempty"`
	ConnGen             uint64             `json:"-"`
	State               string             `json:"state"`
	ChallengeCiphertext []byte             `json:"-"`
	ExpiresAt           int64              `json:"expires_at"`
	VerificationStatus  string             `json:"verification_status,omitempty"`
	ErrorCode           string             `json:"error_code,omitempty"`
	ErrorMessage        string             `json:"error_message,omitempty"`
	CreateAt            int64              `json:"create_at"`
	UpdateAt            int64              `json:"update_at"`
	TerminalAt          int64              `json:"terminal_at,omitempty"`
}

func (a *AgentProviderAuthAttempt) Clone() *AgentProviderAuthAttempt {
	if a == nil {
		return nil
	}
	cp := *a
	if a.ChallengeCiphertext != nil {
		cp.ChallengeCiphertext = append([]byte(nil), a.ChallengeCiphertext...)
	}
	return &cp
}
