// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"

	"github.com/mattermost/mattermost/server/public/model"
)

const ProtocolVersion = 1

// MessageType identifies a Bettermost <-> bettermost-runner WSS protocol frame.
type MessageType string

const (
	// Runner -> Server
	MsgRunnerHello                MessageType = "runner.hello"
	MsgRunnerHeartbeat            MessageType = "runner.heartbeat"
	MsgRunnerEvent                MessageType = "runner.event"
	MsgRunnerProviderAuthProgress MessageType = "runner.provider_auth.progress"

	// Server -> Runner
	MsgServerAck                MessageType = "server.ack"
	MsgServerStartTurn          MessageType = "server.start_turn"
	MsgServerSteerTurn          MessageType = "server.steer_turn"
	MsgServerInterruptTurn      MessageType = "server.interrupt_turn"
	MsgServerRespondRequest     MessageType = "server.respond_request"
	MsgServerUnloadThread       MessageType = "server.unload_thread"
	MsgServerGenerateTitle      MessageType = "server.generate_title"
	MsgServerProbeProviders     MessageType = "server.probe_providers"
	MsgServerProviderAuthStart  MessageType = "server.provider_auth.start"
	MsgServerProviderAuthSubmit MessageType = "server.provider_auth.submit"
	MsgServerProviderAuthCancel MessageType = "server.provider_auth.cancel"
)

// RunnerEventKind enumerates runner.event kinds per docs/agents-architecture.md section 4.2.
type RunnerEventKind string

const (
	EventRunStarted      RunnerEventKind = "run.started"
	EventTextDelta       RunnerEventKind = "text.delta"
	EventReasoningDelta  RunnerEventKind = "reasoning.delta"
	EventReasoningDone   RunnerEventKind = "reasoning.done"
	EventItemUpsert      RunnerEventKind = "item.upsert"
	EventRequestOpened   RunnerEventKind = "request.opened"
	EventRequestExpired  RunnerEventKind = "request.expired"
	EventRunCompleted    RunnerEventKind = "run.completed"
	EventRunInterrupted  RunnerEventKind = "run.interrupted"
	EventRunFailed       RunnerEventKind = "run.failed"
	EventTitleGenerated  RunnerEventKind = "title.generated"
	EventProvidersProbed RunnerEventKind = "providers.probed"
	EventThreadCompacted RunnerEventKind = "thread.compacted"

	// EventSteerUndelivered returns a steer the agent certainly never got.
	EventSteerUndelivered RunnerEventKind = "steer.undelivered"
)

func (k RunnerEventKind) IsTerminal() bool {
	switch k {
	case EventRunCompleted, EventRunInterrupted, EventRunFailed:
		return true
	default:
		return false
	}
}

// Envelope is the top-level JSON wire frame exchanged over /api/v4/harness/runner/ws.
type Envelope struct {
	ID      string          `json:"id"`
	Type    MessageType     `json:"type"`
	TS      int64           `json:"ts"`
	Seq     int64           `json:"seq,omitempty"`
	Payload json.RawMessage `json:"payload"`
}

func NewEnvelope(msgType MessageType, payload any) (*Envelope, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal envelope payload for %s: %w", msgType, err)
	}
	return &Envelope{
		ID:      "msg_" + model.NewId(),
		Type:    msgType,
		TS:      model.GetMillis(),
		Payload: raw,
	}, nil
}

// --- Runner -> Server Payloads ---

type ActiveRunCursor struct {
	RunID        string `json:"run_id"`
	LastSeq      int64  `json:"last_seq"`
	LastAckedSeq int64  `json:"last_acked_seq,omitempty"`
}

type RunnerHelloPayload struct {
	EnvironmentID           string                         `json:"environment_id"`
	RunnerVersion           string                         `json:"runner_version"`
	ProtocolVersion         int                            `json:"protocol_version"`
	WorkspaceRoot           string                         `json:"workspace_root,omitempty"`
	PodName                 string                         `json:"pod_name,omitempty"`
	Providers               []*model.AgentProviderInstance `json:"providers"`
	ActiveRuns              []ActiveRunCursor              `json:"active_runs,omitempty"`
	ActiveRunsAuthoritative bool                           `json:"active_runs_authoritative,omitempty"`
}

type RunnerHeartbeatPayload struct {
	EnvironmentID   string   `json:"environment_id"`
	ActiveRunIDs    []string `json:"active_run_ids"`
	LoadedThreadIDs []string `json:"loaded_thread_ids"`
	UptimeSeconds   int64    `json:"uptime_seconds"`
}

type RunnerEventPayload struct {
	Kind           RunnerEventKind `json:"kind"`
	ThreadID       string          `json:"thread_id,omitempty"`
	RunID          string          `json:"run_id,omitempty"`
	NativeThreadID string          `json:"native_thread_id,omitempty"`
	NativeTurnID   string          `json:"native_turn_id,omitempty"`
	Data           json.RawMessage `json:"data"`
}

// Event data payloads inside RunnerEventPayload.Data.

type RunStartedData struct {
	SessionLost                 bool   `json:"session_lost,omitempty"`
	HandoffUsed                 bool   `json:"handoff_used,omitempty"`
	HandoffReason               string `json:"handoff_reason,omitempty"`
	Compacted                   bool   `json:"compacted,omitempty"`
	CompactedFromNativeThreadID string `json:"compacted_from_native_thread_id,omitempty"`
}

type TextDeltaData struct {
	Delta string `json:"delta"`
}

type ReasoningDeltaData struct {
	Delta string `json:"delta"`
}

type ReasoningDoneData struct {
	Summary   string `json:"summary"`
	Signature string `json:"signature,omitempty"`
}

type ItemUpsertData struct {
	NativeItemID string                    `json:"native_item_id,omitempty"`
	Ordinal      int                       `json:"ordinal"`
	Kind         model.AgentTurnItemKind   `json:"kind"`
	Status       model.AgentTurnItemStatus `json:"status,omitempty"`
	Title        string                    `json:"title,omitempty"`
	Payload      json.RawMessage           `json:"payload"`
}

type RequestOpenedData struct {
	NativeRequestID string                        `json:"native_request_id"`
	Kind            model.AgentRuntimeRequestKind `json:"kind"`
	Payload         json.RawMessage               `json:"payload"`
}

type RequestExpiredData struct {
	RequestID       string `json:"request_id,omitempty"`
	NativeRequestID string `json:"native_request_id,omitempty"`
	Reason          string `json:"reason,omitempty"`
}

type RunCompletedData struct {
	Usage     *model.AgentTokenUsage `json:"usage,omitempty"`
	FinalText string                 `json:"final_text,omitempty"`
}

type RunInterruptedData struct {
	Reason string                 `json:"reason,omitempty"`
	Usage  *model.AgentTokenUsage `json:"usage,omitempty"`
}

type RunFailedData struct {
	ErrorCode    string                 `json:"error_code,omitempty"`
	ErrorMessage string                 `json:"error_message,omitempty"`
	Usage        *model.AgentTokenUsage `json:"usage,omitempty"`
}

type SteerUndeliveredData struct {
	SteerID string `json:"steer_id"`
}

type TitleGeneratedData struct {
	Title string `json:"title"`
}

type ProvidersProbedData struct {
	Providers []*model.AgentProviderInstance `json:"providers"`
}

type ThreadCompactedData struct {
	DriverKind             model.AgentDriverKind `json:"driver_kind,omitempty"`
	PreviousNativeThreadID string                `json:"previous_native_thread_id,omitempty"`
	AfterTokenCount        int64                 `json:"after_token_count,omitempty"`
}

// --- Server -> Runner Payloads ---

type AckedRunCursor struct {
	RunID        string `json:"run_id"`
	LastAckedSeq int64  `json:"last_acked_seq"`
}

type ServerAckPayload struct {
	RunID     string           `json:"run_id,omitempty"`
	AckSeq    int64            `json:"ack_seq,omitempty"`
	AckedRuns []AckedRunCursor `json:"acked_runs,omitempty"`
	RefID     string           `json:"ref_id,omitempty"`
	Error     string           `json:"error,omitempty"`
}

type TurnAttachment struct {
	ID       string `json:"id"`
	Name     string `json:"name,omitempty"`
	MimeType string `json:"mime_type,omitempty"`
	Size     int64  `json:"size,omitempty"`
}

const (
	HandoffReasonDriverSwitch = "driver_switch"
	HandoffReasonSessionLost  = "session_lost"
)

type HandoffTurn struct {
	Role    string `json:"role"`
	Content string `json:"content"`
	RunID   string `json:"run_id,omitempty"`
	Status  string `json:"status,omitempty"`
}

type ContextHandoff struct {
	Reason       string        `json:"reason"` // "driver_switch" | "session_lost"
	Summary      string        `json:"summary"`
	RecentTurns  []HandoffTurn `json:"recent_turns"`
	OmittedTurns int           `json:"omitted_turns,omitempty"`
	Truncated    bool          `json:"truncated,omitempty"`
}

type ServerStartTurnPayload struct {
	RunID                       string                     `json:"run_id"`
	ThreadID                    string                     `json:"thread_id"`
	DriverKind                  model.AgentDriverKind      `json:"driver_kind"`
	ProviderInstanceID          string                     `json:"provider_instance_id,omitempty"`
	InstanceKey                 string                     `json:"instance_key,omitempty"`
	NativeThreadID              string                     `json:"native_thread_id,omitempty"`
	Model                       string                     `json:"model,omitempty"`
	ReasoningEffort             string                     `json:"reasoning_effort,omitempty"`
	RuntimeMode                 model.AgentRuntimeMode     `json:"runtime_mode"`
	InteractionMode             model.AgentInteractionMode `json:"interaction_mode"`
	Cwd                         string                     `json:"cwd,omitempty"`
	Prompt                      string                     `json:"prompt"`
	Attachments                 []TurnAttachment           `json:"attachments,omitempty"`
	Handoff                     *ContextHandoff            `json:"handoff,omitempty"`
	ScopedRunToken              string                     `json:"scoped_run_token,omitempty"`
	APIBaseURL                  string                     `json:"api_base_url,omitempty"`
	MCPURL                      string                     `json:"mcp_url,omitempty"`
	BackgroundCompactionEnabled *bool                      `json:"background_compaction_enabled,omitempty"`
}

type ServerSteerTurnPayload struct {
	RunID    string `json:"run_id"`
	ThreadID string `json:"thread_id"`
	Message  string `json:"message"`
	// SteerID is the ID of the post that holds the message.
	SteerID string `json:"steer_id,omitempty"`
}

type ServerInterruptTurnPayload struct {
	RunID    string `json:"run_id"`
	ThreadID string `json:"thread_id"`
	Reason   string `json:"reason,omitempty"`
}

type ServerRespondRequestPayload struct {
	RequestID       string                          `json:"request_id"`
	RunID           string                          `json:"run_id"`
	ThreadID        string                          `json:"thread_id"`
	NativeRequestID string                          `json:"native_request_id"`
	Status          model.AgentRuntimeRequestStatus `json:"status"`
	Response        json.RawMessage                 `json:"response"`
	// Attachments are the files named by file_ids in the answers.
	Attachments    []TurnAttachment `json:"attachments,omitempty"`
	ScopedRunToken string           `json:"scoped_run_token,omitempty"`
	APIBaseURL     string           `json:"api_base_url,omitempty"`
}

type ServerUnloadThreadPayload struct {
	ThreadID       string                `json:"thread_id"`
	DriverKind     model.AgentDriverKind `json:"driver_kind"`
	InstanceKey    string                `json:"instance_key,omitempty"`
	NativeThreadID string                `json:"native_thread_id,omitempty"`
}

type ServerGenerateTitlePayload struct {
	ThreadID        string                `json:"thread_id"`
	DriverKind      model.AgentDriverKind `json:"driver_kind"`
	InstanceKey     string                `json:"instance_key,omitempty"`
	Model           string                `json:"model,omitempty"`
	PromptExcerpt   string                `json:"prompt_excerpt"`
	ResponseExcerpt string                `json:"response_excerpt"`
}

type ServerProbeProvidersPayload struct {
	Drivers []string `json:"drivers,omitempty"`
}

// --- Ephemeral Provider Auth Payloads (never persisted or broadcast) ---

type RunnerProviderAuthProgressPayload struct {
	AttemptID          string                   `json:"attempt_id"`
	DriverKind         model.AgentDriverKind    `json:"driver_kind"`
	InstanceKey        string                   `json:"instance_key"`
	Method             model.ProviderAuthMethod `json:"method"`
	State              string                   `json:"state"`
	VerificationURI    string                   `json:"verification_uri,omitempty"`
	UserCode           string                   `json:"user_code,omitempty"`
	AuthorizeURL       string                   `json:"authorize_url,omitempty"`
	CallbackPrefix     string                   `json:"callback_prefix,omitempty"`
	ExpiresAt          int64                    `json:"expires_at,omitempty"`
	VerificationStatus string                   `json:"verification_status,omitempty"`
	ErrorCode          string                   `json:"error_code,omitempty"`
	ErrorMessage       string                   `json:"error_message,omitempty"`
}

type ServerProviderAuthStartPayload struct {
	AttemptID   string                   `json:"attempt_id"`
	DriverKind  model.AgentDriverKind    `json:"driver_kind"`
	InstanceKey string                   `json:"instance_key"`
	Method      model.ProviderAuthMethod `json:"method"`
	UpstreamID  string                   `json:"upstream_id,omitempty"`
	APIKey      string                   `json:"api_key,omitempty"`
	TTLSeconds  int                      `json:"ttl_seconds,omitempty"`
}

type ServerProviderAuthSubmitPayload struct {
	AttemptID   string `json:"attempt_id"`
	CallbackURL string `json:"callback_url"`
}

type ServerProviderAuthCancelPayload struct {
	AttemptID string `json:"attempt_id"`
}

// --- Token helpers ---

// HashToken returns the hex-encoded SHA-256 digest of a raw runner bearer token.
func HashToken(rawToken string) string {
	sum := sha256.Sum256([]byte(rawToken))
	return hex.EncodeToString(sum[:])
}

// GenerateToken creates a cryptographically random runner bearer token and its SHA-256 hash.
func GenerateToken() (raw string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err = rand.Read(buf); err != nil {
		return "", "", fmt.Errorf("generate runner token: %w", err)
	}
	raw = "bmr_" + hex.EncodeToString(buf)
	return raw, HashToken(raw), nil
}
