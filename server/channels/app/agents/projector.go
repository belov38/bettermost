// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

const (
	defaultPostCheckpointInterval = 2500 * time.Millisecond

	maxProjectedToolCallsBytes   = 64 * 1024
	maxProjectedToolArgBytes     = 4 * 1024
	maxProjectedToolArgStrBytes  = 256
	maxProjectedToolResultBytes  = 2048
	maxProjectedToolDescBytes    = 512
	maxProjectedHTMLMetaStrBytes = 512
)

// AgentsToolCallStatus mirrors mobile/app/products/agents/types/index.ts ToolCallStatus.
type AgentsToolCallStatus int

const (
	ToolCallStatusPending      AgentsToolCallStatus = 0
	ToolCallStatusAccepted     AgentsToolCallStatus = 1
	ToolCallStatusRejected     AgentsToolCallStatus = 2
	ToolCallStatusError        AgentsToolCallStatus = 3
	ToolCallStatusSuccess      AgentsToolCallStatus = 4
	ToolCallStatusAutoApproved AgentsToolCallStatus = 5
)

// AgentsToolCall mirrors the Agents 2.x ToolCall wire format.
type AgentsToolCall struct {
	ID               string               `json:"id"`
	Name             string               `json:"name"`
	Description      string               `json:"description"`
	Arguments        any                  `json:"arguments,omitempty"`
	Result           string               `json:"result,omitempty"`
	Status           AgentsToolCallStatus `json:"status"`
	UserInteraction  string               `json:"user_interaction,omitempty"`
	WouldAutoExecute bool                 `json:"would_auto_execute,omitempty"`
	Decided          bool                 `json:"decided,omitempty"`
}

// AgentsAnnotation mirrors the Agents 2.x Annotation / Citation wire format.
type AgentsAnnotation struct {
	Type       string `json:"type"`
	StartIndex int    `json:"start_index"`
	EndIndex   int    `json:"end_index"`
	URL        string `json:"url"`
	Title      string `json:"title"`
	CitedText  string `json:"cited_text,omitempty"`
	Index      int    `json:"index"`
}

// AgentsReasoning mirrors the Agents 2.x Reasoning wire format.
type AgentsReasoning struct {
	Summary   string `json:"summary"`
	Signature string `json:"signature"`
}

// ConversationRound mirrors mobile's Round structure for a single assistant response step.
type ConversationRound struct {
	ID          string             `json:"id"`
	Text        string             `json:"text"`
	ToolCalls   []AgentsToolCall   `json:"toolCalls"`
	Reasoning   AgentsReasoning    `json:"reasoning"`
	Annotations []AgentsAnnotation `json:"annotations"`
}

// ConversationCitation mirrors mobile/app/products/agents/types/conversation.ts Citation.
type ConversationCitation struct {
	Type       string `json:"type"`
	URL        string `json:"url,omitempty"`
	Title      string `json:"title,omitempty"`
	StartIndex int    `json:"start_index"`
	EndIndex   int    `json:"end_index"`
}

// ConversationContentBlock mirrors mobile/app/products/agents/types/conversation.ts ContentBlock.
type ConversationContentBlock struct {
	Type             string                 `json:"type"`
	Text             string                 `json:"text,omitempty"`
	Signature        string                 `json:"signature,omitempty"`
	Citations        []ConversationCitation `json:"citations,omitempty"`
	ID               string                 `json:"id,omitempty"`
	Name             string                 `json:"name,omitempty"`
	Input            map[string]any         `json:"input,omitempty"`
	Status           string                 `json:"status,omitempty"`
	UserInteraction  string                 `json:"user_interaction,omitempty"`
	WouldAutoExecute bool                   `json:"would_auto_execute,omitempty"`
	ToolUseID        string                 `json:"tool_use_id,omitempty"`
	Content          string                 `json:"content,omitempty"`
	DecidedAt        *int64                 `json:"decided_at,omitempty"`
}

// ConversationTurn mirrors mobile/app/products/agents/types/conversation.ts Turn.
type ConversationTurn struct {
	ID             string                     `json:"id"`
	ConversationID string                     `json:"conversation_id,omitempty"`
	PostID         string                     `json:"post_id"`
	Role           string                     `json:"role"`
	Content        []ConversationContentBlock `json:"content"`
	TokensIn       int64                      `json:"tokens_in"`
	TokensOut      int64                      `json:"tokens_out"`
	Sequence       int                        `json:"sequence"`
	CreatedAt      int64                      `json:"created_at,omitempty"`
	ApprovalState  string                     `json:"approval_state,omitempty"`
}

// ConversationResponse is returned by GET /conversations/{id} in both Agents 2.x (turns)
// and structured rounds format.
type ConversationResponse struct {
	ID         string              `json:"id"`
	UserID     string              `json:"user_id"`
	BotID      string              `json:"bot_id"`
	ChannelID  string              `json:"channel_id"`
	RootPostID string              `json:"root_post_id"`
	Title      string              `json:"title"`
	Operation  string              `json:"operation"`
	Turns      []ConversationTurn  `json:"turns"`
	Rounds     []ConversationRound `json:"rounds,omitempty"`
}

// UserInputQuestionOption describes a selectable choice in a runner user_input request.
type UserInputQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// UserInputQuestion represents one question in a Codex/runner user_input request.opened payload.
type UserInputQuestion struct {
	ID             string                    `json:"id"`
	Header         string                    `json:"header,omitempty"`
	Question       string                    `json:"question"`
	Options        []UserInputQuestionOption `json:"options,omitempty"`
	MultiSelect    bool                      `json:"multi_select,omitempty"`
	MultiSelectAlt bool                      `json:"multiSelect,omitempty"`
	IsOther        *bool                     `json:"isOther,omitempty"`
	AllowFreeForm  *bool                     `json:"allow_free_form,omitempty"`
}

// PostUpdater persists periodic checkpoints and terminal updates to assistant custom_llmbot posts.
type PostUpdater interface {
	UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, final bool) error
}

// RunProjectionMeta identifies the post and owner associated with an active run stream.
type RunProjectionMeta struct {
	RunID          string
	ThreadID       string
	OwnerUserID    string
	ResponsePostID string
}

type ProjectorConfig struct {
	Publisher          EventPublisher
	PostUpdater        PostUpdater
	CheckpointInterval time.Duration
	Now                func() time.Time
}

// RunStreamWorkLogEntry captures a lightweight projected tool/command/file activity entry
// inside an active run's in-memory stream snapshot.
type RunStreamWorkLogEntry struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name,omitempty"`
	Title     string `json:"title,omitempty"`
	Status    string `json:"status"`
	Result    string `json:"result,omitempty"`
	Arguments any    `json:"arguments,omitempty"`
}

// RunStreamSnapshot captures the live in-memory stream state of an active run so reconnecting
// clients can resync mid-stream without losing accumulated text, reasoning, or work-log entries.
type RunStreamSnapshot struct {
	RunID          string                  `json:"run_id"`
	ThreadID       string                  `json:"thread_id,omitempty"`
	PostID         string                  `json:"post_id"`
	Seq            int64                   `json:"seq"`
	FullText       string                  `json:"full_text"`
	ReasoningText  string                  `json:"reasoning_text"`
	ToolCalls      []AgentsToolCall        `json:"tool_calls,omitempty"`
	Annotations    []AgentsAnnotation      `json:"annotations,omitempty"`
	WorkLogEntries []RunStreamWorkLogEntry `json:"work_log_entries"`
	Status         model.AgentRunStatus    `json:"status"`
	IsStreaming    bool                    `json:"is_streaming"`
}

// StructuredAgentErrorCode categorizes common runner and AI provider failure modes.
type StructuredAgentErrorCode string

const (
	AgentErrorCodeQuotaExceeded StructuredAgentErrorCode = "quota_exceeded"
	AgentErrorCodeAuthExpired   StructuredAgentErrorCode = "auth_expired"
	AgentErrorCodeRunnerOffline StructuredAgentErrorCode = "runner_offline"
	AgentErrorCodeTimeout       StructuredAgentErrorCode = "timeout"
	AgentErrorCodeRateLimited   StructuredAgentErrorCode = "rate_limited"
	AgentErrorCodeEmptyResponse StructuredAgentErrorCode = "empty_response"
	AgentErrorCodeProviderError StructuredAgentErrorCode = "provider_error"
)

// StructuredAgentErrorAction indicates the primary user recovery action for a failed run.
type StructuredAgentErrorAction string

const (
	AgentRecoveryReconnectProvider StructuredAgentErrorAction = "reconnect_provider"
	AgentRecoveryRetry             StructuredAgentErrorAction = "retry"
	AgentRecoveryWaitQuota         StructuredAgentErrorAction = "wait_quota"
	AgentRecoveryContactAdmin      StructuredAgentErrorAction = "contact_admin"
)

// StructuredAgentError is a user-friendly failure classification persisted on failed assistant post props.
type StructuredAgentError struct {
	Code           StructuredAgentErrorCode   `json:"code"`
	Title          string                     `json:"title"`
	Description    string                     `json:"description"`
	RetryAfterAt   int64                      `json:"retry_after_at,omitempty"`
	RecoveryAction StructuredAgentErrorAction `json:"recovery_action"`
}

// ToPropMap converts StructuredAgentError into a plain map[string]any suitable for model.Post.Props.
func (e *StructuredAgentError) ToPropMap() map[string]any {
	if e == nil {
		return nil
	}
	m := map[string]any{
		"code":            string(e.Code),
		"title":           e.Title,
		"description":     e.Description,
		"recovery_action": string(e.RecoveryAction),
	}
	if e.RetryAfterAt > 0 {
		m["retry_after_at"] = e.RetryAfterAt
	}
	return m
}

var (
	retryAfterDurationRe = regexp.MustCompile(`(?i)(?:retry[\s_-]*after|try again in|resets? in|wait)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)`)
	isoTimestampRe       = regexp.MustCompile(`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`)
)

func extractRetryAfterAt(msg string, now time.Time) int64 {
	if msg == "" {
		return 0
	}
	if match := retryAfterDurationRe.FindStringSubmatch(msg); len(match) == 3 {
		n, err := strconv.Atoi(match[1])
		if err == nil && n > 0 {
			unit := strings.ToLower(match[2])
			var d time.Duration
			switch {
			case strings.HasPrefix(unit, "h"):
				d = time.Duration(n) * time.Hour
			case strings.HasPrefix(unit, "m"):
				d = time.Duration(n) * time.Minute
			default:
				d = time.Duration(n) * time.Second
			}
			return now.Add(d).UnixMilli()
		}
	}
	if tsStr := isoTimestampRe.FindString(msg); tsStr != "" {
		if parsed, err := time.Parse(time.RFC3339, tsStr); err == nil && parsed.After(now) {
			return parsed.UnixMilli()
		}
	}
	return 0
}

func containsAny(haystack string, needles ...string) bool {
	for _, n := range needles {
		if strings.Contains(haystack, n) {
			return true
		}
	}
	return false
}

// ClassifyAgentFailure classifies a raw error string into a human-friendly StructuredAgentError.
func ClassifyAgentFailure(errorMessage string, now ...time.Time) *StructuredAgentError {
	ref := time.Now()
	if len(now) > 0 && !now[0].IsZero() {
		ref = now[0]
	}
	return ClassifyAgentFailureWithCode("", errorMessage, ref)
}

// ClassifyAgentFailureWithCode classifies a runner/provider failure using both an optional
// structured error code and the error message text.
func ClassifyAgentFailureWithCode(errorCode string, errorMessage string, now time.Time) *StructuredAgentError {
	if now.IsZero() {
		now = time.Now()
	}
	combined := strings.ToLower(strings.TrimSpace(errorCode + " " + errorMessage))
	retryAfterAt := extractRetryAfterAt(errorMessage, now)

	switch {
	case containsAny(combined,
		"quota_exceeded",
		"insufficient_quota",
		"quota exceeded",
		"exceeded your current quota",
		"usage limit",
		"out of credits",
		"insufficient credits",
		"billing limit",
		"spending limit",
		"monthly limit",
		"plan limit",
		"credit balance",
		"quota",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeQuotaExceeded,
			Title:          "Usage limit reached",
			Description:    "Your AI provider account has reached its current usage or quota limit. Wait for the quota window to reset or check your provider plan.",
			RetryAfterAt:   retryAfterAt,
			RecoveryAction: AgentRecoveryWaitQuota,
		}

	case containsAny(combined,
		"auth_expired",
		"auth_error",
		"unauthenticated",
		"unauthorized",
		"invalid_api_key",
		"invalid api key",
		"incorrect api key",
		"api key expired",
		"token expired",
		"expired token",
		"session expired",
		"invalid credentials",
		"expired credentials",
		"authentication failed",
		"oauth",
		"refresh token",
		"not logged in",
		"re-authenticate",
		"reauthenticate",
		"sign in",
		"401",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeAuthExpired,
			Title:          "AI provider sign-in expired",
			Description:    "Your connection to the AI provider needs to be refreshed. Reconnect your provider account and try again.",
			RecoveryAction: AgentRecoveryReconnectProvider,
		}

	case containsAny(combined,
		"runner_offline",
		"runner_not_connected",
		"runner disconnected",
		"runner offline",
		"runner is offline",
		"workspace unavailable",
		"environment unavailable",
		"environment suspended",
		"environment offline",
		"not connected",
		"connection lost",
		"connection closed",
		"econnrefused",
		"pod evicted",
		"pod terminated",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeRunnerOffline,
			Title:          "Assistant workspace is offline",
			Description:    "The background workspace running this assistant went offline or disconnected. Contact your workspace administrator if it does not recover shortly.",
			RecoveryAction: AgentRecoveryContactAdmin,
		}

	case containsAny(combined,
		"rate_limited",
		"rate_limit",
		"rate limit",
		"too many requests",
		"overloaded",
		"throttl",
		"capacity",
		"429",
		"529",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeRateLimited,
			Title:          "Temporarily rate-limited",
			Description:    "The AI provider is handling too many requests right now. Please try again in a moment.",
			RetryAfterAt:   retryAfterAt,
			RecoveryAction: AgentRecoveryRetry,
		}

	case containsAny(combined,
		"timeout",
		"timed out",
		"deadline exceeded",
		"context deadline",
		"etimedout",
		"gateway timeout",
		"504",
		"took too long",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeTimeout,
			Title:          "Request timed out",
			Description:    "The assistant took too long to finish before the connection timed out. You can try running your request again.",
			RecoveryAction: AgentRecoveryRetry,
		}

	case containsAny(combined,
		"empty_response",
		"empty response",
	):
		return &StructuredAgentError{
			Code:           AgentErrorCodeEmptyResponse,
			Title:          "No response returned",
			Description:    "The agent finished without returning a response. You can try running your request again.",
			RecoveryAction: AgentRecoveryRetry,
		}

	default:
		return &StructuredAgentError{
			Code:           AgentErrorCodeProviderError,
			Title:          "Assistant couldn't finish this request",
			Description:    "The AI provider returned an unexpected error. Try again, or switch to another model if the issue continues.",
			RetryAfterAt:   retryAfterAt,
			RecoveryAction: AgentRecoveryRetry,
		}
	}
}

type runStreamState struct {
	meta             RunProjectionMeta
	seq              int64
	status           model.AgentRunStatus
	text             strings.Builder
	reasoning        strings.Builder
	reasoningSig     string
	toolCalls        []AgentsToolCall
	toolCallIdx      map[string]int
	workLogEntries   []RunStreamWorkLogEntry
	workLogIdx       map[string]int
	annotations      []AgentsAnnotation
	lastCheckpointAt time.Time

	// postMu serializes all UpdateResponsePost writes for this run so a periodic checkpoint
	// can never overwrite a finalized post.
	postMu              sync.Mutex
	finalized           bool
	resumedFromFailover bool
}

// Projector translates runner events into Agents 2.x + Harness WebSocket events,
// batches in-memory streaming text into periodic post checkpoints, and builds ConversationResponse.
type Projector struct {
	publisher          EventPublisher
	postUpdater        PostUpdater
	checkpointInterval time.Duration
	nowFn              func() time.Time

	mu      sync.Mutex
	streams map[string]*runStreamState
}

func NewProjector(cfg ProjectorConfig) *Projector {
	interval := cfg.CheckpointInterval
	if interval <= 0 {
		interval = defaultPostCheckpointInterval
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Projector{
		publisher:          cfg.Publisher,
		postUpdater:        cfg.PostUpdater,
		checkpointInterval: interval,
		nowFn:              nowFn,
		streams:            make(map[string]*runStreamState),
	}
}

func (p *Projector) getOrCreateLocked(meta RunProjectionMeta) *runStreamState {
	st, ok := p.streams[meta.RunID]
	if !ok {
		st = &runStreamState{
			meta:             meta,
			status:           model.AgentRunStatusRunning,
			toolCallIdx:      make(map[string]int),
			workLogIdx:       make(map[string]int),
			lastCheckpointAt: p.nowFn(),
		}
		p.streams[meta.RunID] = st
	}
	return st
}

// GetRunStreamSnapshot returns a copy of the in-memory live streaming state for an active run,
// enabling reconnecting clients to resync mid-stream without losing state.
func (p *Projector) GetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if p == nil || runID == "" {
		return nil, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	st, ok := p.streams[runID]
	if !ok || st == nil || st.finalized {
		return nil, false
	}

	toolCalls := append([]AgentsToolCall(nil), st.toolCalls...)
	annotations := append([]AgentsAnnotation(nil), st.annotations...)
	workLog := make([]RunStreamWorkLogEntry, len(st.workLogEntries))
	copy(workLog, st.workLogEntries)

	status := st.status
	if status == "" {
		status = model.AgentRunStatusRunning
	}

	return &RunStreamSnapshot{
		RunID:          st.meta.RunID,
		ThreadID:       st.meta.ThreadID,
		PostID:         st.meta.ResponsePostID,
		Seq:            st.seq,
		FullText:       st.text.String(),
		ReasoningText:  st.reasoning.String(),
		ToolCalls:      toolCalls,
		Annotations:    annotations,
		WorkLogEntries: workLog,
		Status:         status,
		IsStreaming:    !st.finalized,
	}, true
}

// GetRunStreamSnapshot exposes the projector's active run stream snapshot through Orchestrator.
func (o *Orchestrator) GetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if o == nil || o.projector == nil {
		return nil, false
	}
	return o.projector.GetRunStreamSnapshot(runID)
}

// AccumulatedText returns the current accumulated streaming text for a run, if tracked.
func (p *Projector) AccumulatedText(runID string) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	if st, ok := p.streams[runID]; ok {
		return st.text.String()
	}
	return ""
}

// InspectStreamSummary returns the current accumulated streaming text along with whether
// reasoning or non-reasoning output (tool calls or annotations) has been observed in-memory.
func (p *Projector) InspectStreamSummary(runID string) (text string, hasReasoning bool, hasOutputItems bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	st, ok := p.streams[runID]
	if !ok || st == nil {
		return "", false, false
	}
	return st.text.String(), st.reasoning.Len() > 0, len(st.toolCalls) > 0 || len(st.annotations) > 0
}

func (p *Projector) HandleRunStarted(meta RunProjectionMeta) {
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	st.status = model.AgentRunStatusRunning
	st.seq++
	seq := st.seq
	p.mu.Unlock()

	payload := map[string]any{
		"post_id": meta.ResponsePostID,
		"control": "start",
		"seq":     seq,
	}
	if meta.ThreadID != "" {
		payload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		payload["run_id"] = meta.RunID
	}
	p.publishPostUpdate(meta.OwnerUserID, payload)
}

func (p *Projector) HandleReasoningDelta(meta RunProjectionMeta, delta string) {
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	st.reasoning.WriteString(delta)
	accumulated := st.reasoning.String()
	st.seq++
	seq := st.seq
	p.mu.Unlock()

	payload := map[string]any{
		"post_id":         meta.ResponsePostID,
		"control":         "reasoning_summary",
		"reasoning":       accumulated,
		"reasoning_delta": delta,
		"seq":             seq,
	}
	if meta.ThreadID != "" {
		payload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		payload["run_id"] = meta.RunID
	}
	p.publishPostUpdate(meta.OwnerUserID, payload)
}

func (p *Projector) HandleReasoningDone(meta RunProjectionMeta, summary string, signature string) {
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	if summary != "" {
		st.reasoning.Reset()
		st.reasoning.WriteString(summary)
	}
	if signature != "" {
		st.reasoningSig = signature
	}
	finalSummary := st.reasoning.String()
	st.seq++
	seq := st.seq
	p.mu.Unlock()

	payload := map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "reasoning_summary_done",
		"reasoning": finalSummary,
		"seq":       seq,
	}
	if meta.ThreadID != "" {
		payload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		payload["run_id"] = meta.RunID
	}
	p.publishPostUpdate(meta.OwnerUserID, payload)
}

func (p *Projector) HandleTextDelta(rctx request.CTX, meta RunProjectionMeta, delta string) {
	now := p.nowFn()
	var shouldCheckpoint bool
	var fullText string
	var seq int64

	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	st.text.WriteString(delta)
	fullText = st.text.String()
	st.seq++
	seq = st.seq
	if now.Sub(st.lastCheckpointAt) >= p.checkpointInterval {
		st.lastCheckpointAt = now
		shouldCheckpoint = true
	}
	p.mu.Unlock()

	payload := map[string]any{
		"post_id": meta.ResponsePostID,
		"next":    fullText,
		"delta":   delta,
		"seq":     seq,
	}
	if meta.ThreadID != "" {
		payload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		payload["run_id"] = meta.RunID
	}
	p.publishPostUpdate(meta.OwnerUserID, payload)

	if shouldCheckpoint && p.postUpdater != nil && meta.ResponsePostID != "" {
		st.postMu.Lock()
		if !st.finalized {
			_ = p.postUpdater.UpdateResponsePost(rctx, meta.ResponsePostID, fullText, nil, false)
		}
		st.postMu.Unlock()
	}
}

func (p *Projector) HandleItemUpsert(meta RunProjectionMeta, item *model.AgentTurnItem) {
	if item == nil {
		return
	}

	switch item.Kind {
	case model.AgentTurnItemKindToolCall, model.AgentTurnItemKindCommand, model.AgentTurnItemKindFileChange:
		tc := sanitizeToolCallForProjection(turnItemToToolCall(item))
		entryTitle := item.Title
		if isSecretProjectionTool(tc.Name) || isSecretProjectionTool(item.Title) {
			entryTitle = ""
		}
		entry := RunStreamWorkLogEntry{
			ID:        tc.ID,
			Kind:      string(item.Kind),
			Name:      tc.Name,
			Title:     entryTitle,
			Status:    string(item.Status),
			Result:    tc.Result,
			Arguments: tc.Arguments,
		}
		p.mu.Lock()
		st := p.getOrCreateLocked(meta)
		upsertToolCallLocked(st, tc)
		upsertWorkLogEntryLocked(st, entry)
		st.seq++
		seq := st.seq
		toolCallsJSON, _ := marshalProjectedToolCalls(st.toolCalls, maxProjectedToolCallsBytes)
		p.mu.Unlock()

		payload := map[string]any{
			"post_id":   meta.ResponsePostID,
			"control":   "tool_call",
			"tool_call": string(toolCallsJSON),
			"seq":       seq,
		}
		if meta.ThreadID != "" {
			payload["thread_id"] = meta.ThreadID
		}
		if meta.RunID != "" {
			payload["run_id"] = meta.RunID
		}
		p.publishPostUpdate(meta.OwnerUserID, payload)
		p.publishToolCallStatus(meta.OwnerUserID, payload)

	case model.AgentTurnItemKindAnnotation:
		ann := turnItemToAnnotation(item)
		p.mu.Lock()
		st := p.getOrCreateLocked(meta)
		ann.Index = len(st.annotations) + 1
		st.annotations = append(st.annotations, ann)
		st.seq++
		seq := st.seq
		annJSON, _ := json.Marshal(st.annotations)
		p.mu.Unlock()

		payload := map[string]any{
			"post_id":     meta.ResponsePostID,
			"control":     "annotations",
			"annotations": string(annJSON),
			"seq":         seq,
		}
		if meta.ThreadID != "" {
			payload["thread_id"] = meta.ThreadID
		}
		if meta.RunID != "" {
			payload["run_id"] = meta.RunID
		}
		p.publishPostUpdate(meta.OwnerUserID, payload)
	}
}

func (p *Projector) HandleRequestOpened(meta RunProjectionMeta, req *model.AgentRuntimeRequest) {
	if req == nil {
		return
	}

	if p.publisher != nil && meta.OwnerUserID != "" {
		evt := model.NewWebSocketEvent(model.WebsocketEventAgentRuntimeRequestOpened, "", "", meta.OwnerUserID, nil, "")
		evt.Add("request", req)
		p.publisher.Publish(evt)
	}

	tcs := runtimeRequestToToolCalls(req)
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	if req.Kind == model.AgentRuntimeRequestKindUserInput {
		st.status = model.AgentRunStatusWaitingInput
	} else {
		st.status = model.AgentRunStatusWaitingApproval
	}
	for _, tc := range tcs {
		upsertToolCallLocked(st, sanitizeToolCallForProjection(tc))
	}
	st.seq++
	seq := st.seq
	toolCallsJSON, _ := marshalProjectedToolCalls(st.toolCalls, maxProjectedToolCallsBytes)
	p.mu.Unlock()

	toolPayload := map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "tool_call",
		"tool_call": string(toolCallsJSON),
		"seq":       seq,
	}
	if meta.ThreadID != "" {
		toolPayload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		toolPayload["run_id"] = meta.RunID
	}
	p.publishToolCallStatus(meta.OwnerUserID, toolPayload)
}

func (p *Projector) HandleRequestResolved(meta RunProjectionMeta, req *model.AgentRuntimeRequest) {
	if req == nil {
		return
	}

	if p.publisher != nil && meta.OwnerUserID != "" {
		evt := model.NewWebSocketEvent(model.WebsocketEventAgentRuntimeRequestResolved, "", "", meta.OwnerUserID, nil, "")
		evt.Add("request", req)
		p.publisher.Publish(evt)
	}

	tcs := runtimeRequestToToolCalls(req)
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	st.status = model.AgentRunStatusRunning
	for _, tc := range tcs {
		upsertToolCallLocked(st, sanitizeToolCallForProjection(tc))
	}
	st.seq++
	seq := st.seq
	toolCallsJSON, _ := marshalProjectedToolCalls(st.toolCalls, maxProjectedToolCallsBytes)
	p.mu.Unlock()

	toolPayload := map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "tool_call",
		"tool_call": string(toolCallsJSON),
		"seq":       seq,
	}
	if meta.ThreadID != "" {
		toolPayload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		toolPayload["run_id"] = meta.RunID
	}
	p.publishToolCallStatus(meta.OwnerUserID, toolPayload)

	continuePayload := map[string]any{
		"post_id": meta.ResponsePostID,
		"control": "continue",
		"seq":     seq,
	}
	if meta.ThreadID != "" {
		continuePayload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		continuePayload["run_id"] = meta.RunID
	}
	p.publishPostUpdate(meta.OwnerUserID, continuePayload)
}

// HandleRunTerminal finalizes the assistant post in Postgres, emits end/cancel WS events,
// and drops in-memory stream state for the run.
func (p *Projector) HandleRunTerminal(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	finalTextFallback string,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	fullText, err := p.PersistRunTerminal(rctx, meta, status, finalTextFallback, safeErrorMessage, errorCode...)
	if err != nil {
		return "", err
	}
	p.PublishRunTerminal(meta, status, fullText)
	return fullText, nil
}

// HasRunStream reports whether this projector already holds in-memory stream state for runID.
func (p *Projector) HasRunStream(runID string) bool {
	if runID == "" {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.streams[runID]
	return ok
}

// isPersistedTerminalErrorPost reports whether a response post already holds a persisted
// terminal failure message (e.g. from a prior empty_response finalization attempt whose
// UpdateRunStatus failed before commit) so replays/failovers do not mistake the error text
// for assistant output.
func isPersistedTerminalErrorPost(post *model.Post) bool {
	if post == nil {
		return false
	}
	if code, ok := post.GetProp("agent_error_code").(string); ok && code == string(AgentErrorCodeEmptyResponse) {
		return true
	}
	if status, ok := post.GetProp("harness_status").(string); ok && status == string(model.AgentRunStatusFailed) {
		if errText, ok := post.GetProp("agent_error").(string); ok && strings.TrimSpace(errText) != "" && strings.TrimSpace(post.Message) == strings.TrimSpace(errText) {
			return true
		}
	}
	return false
}

// RestoreRunBaseline seeds a fresh run stream state on a failover pod from the previously
// persisted response post plus persisted turn items and runtime requests so continuation deltas
// append to checkpointed text instead of overwriting it, pre-failover reasoning/tool calls/
// annotations survive into PersistRunTerminal, and st.seq starts at baseSeq so browsers never
// drop continuation chunks behind the prior pod's lastSeq.
func (p *Projector) RestoreRunBaseline(
	meta RunProjectionMeta,
	post *model.Post,
	items []*model.AgentTurnItem,
	reqs []*model.AgentRuntimeRequest,
	baseSeq int64,
) {
	if meta.RunID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, exists := p.streams[meta.RunID]; exists {
		return
	}
	st := p.getOrCreateLocked(meta)
	st.resumedFromFailover = true
	if baseSeq > st.seq {
		st.seq = baseSeq
	}
	if post != nil && post.Message != "" && !isPersistedTerminalErrorPost(post) {
		st.text.WriteString(post.Message)
	}

	// Reconstruct active reasoning, tool calls, work log entries, and annotations from Postgres
	// turn items and runtime requests (which are written incrementally, unlike post.Props).
	syntheticReasoningID := "reasoning_" + meta.RunID
	hasExplicitReasoning := false
	for _, item := range items {
		if item != nil && item.Kind == model.AgentTurnItemKindReasoning && item.NativeItemId != syntheticReasoningID {
			hasExplicitReasoning = true
			break
		}
	}
	for _, item := range items {
		if item == nil {
			continue
		}
		switch item.Kind {
		case model.AgentTurnItemKindReasoning:
			if hasExplicitReasoning && item.NativeItemId == syntheticReasoningID {
				continue
			}
			var rPayload struct {
				Summary   string `json:"summary"`
				Text      string `json:"text"`
				Signature string `json:"signature"`
			}
			if json.Unmarshal(item.Payload, &rPayload) == nil {
				summary := rPayload.Summary
				if summary == "" {
					summary = rPayload.Text
				}
				if summary != "" {
					if st.reasoning.Len() > 0 {
						st.reasoning.WriteString("\n")
					}
					st.reasoning.WriteString(summary)
				}
				if rPayload.Signature != "" {
					st.reasoningSig = rPayload.Signature
				}
			}
		case model.AgentTurnItemKindToolCall, model.AgentTurnItemKindCommand, model.AgentTurnItemKindFileChange:
			tc := sanitizeToolCallForProjection(turnItemToToolCall(item))
			entryTitle := item.Title
			if isSecretProjectionTool(tc.Name) || isSecretProjectionTool(item.Title) {
				entryTitle = ""
			}
			upsertToolCallLocked(st, tc)
			upsertWorkLogEntryLocked(st, RunStreamWorkLogEntry{
				ID:        tc.ID,
				Kind:      string(item.Kind),
				Name:      tc.Name,
				Title:     entryTitle,
				Status:    string(item.Status),
				Result:    tc.Result,
				Arguments: tc.Arguments,
			})
		case model.AgentTurnItemKindAnnotation:
			ann := turnItemToAnnotation(item)
			ann.Index = len(st.annotations) + 1
			st.annotations = append(st.annotations, ann)
		}
	}
	for _, req := range reqs {
		if req == nil {
			continue
		}
		for _, tc := range runtimeRequestToToolCalls(req) {
			if idx, exists := st.toolCallIdx[tc.ID]; exists {
				existingStatus := st.toolCalls[idx].Status
				if existingStatus == ToolCallStatusSuccess ||
					existingStatus == ToolCallStatusError ||
					existingStatus == ToolCallStatusRejected {
					// Preserve already-completed tool call status & Result rather than
					// reverting to historical Approved/Accepted request state.
					continue
				}
			}
			upsertToolCallLocked(st, tc)
		}
	}

	// Fallback to post.Props when present and not already restored from turn items.
	if post == nil {
		return
	}
	if st.reasoning.Len() == 0 {
		if reasoning, ok := post.GetProp("reasoning_summary").(string); ok && reasoning != "" {
			st.reasoning.WriteString(reasoning)
		}
	}
	if len(st.toolCalls) == 0 {
		if rawTools, ok := post.GetProp("tool_calls").(string); ok && rawTools != "" {
			var toolCalls []AgentsToolCall
			if json.Unmarshal([]byte(rawTools), &toolCalls) == nil {
				for _, tc := range toolCalls {
					upsertToolCallLocked(st, tc)
				}
			}
		}
	}
	if len(st.annotations) == 0 {
		if rawAnn, ok := post.GetProp("annotations").(string); ok && rawAnn != "" {
			var annotations []AgentsAnnotation
			if json.Unmarshal([]byte(rawAnn), &annotations) == nil {
				st.annotations = append(st.annotations, annotations...)
			}
		}
	}
}

// PersistRunTerminal writes the final assistant post + metadata props to Postgres WITHOUT
// clearing in-memory stream state or emitting WS end/cancel. Callers MUST invoke PublishRunTerminal
// only after the atomic UpdateRunStatus commit succeeds in Postgres.
func (p *Projector) PersistRunTerminal(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	finalTextFallback string,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	p.mu.Unlock()

	st.postMu.Lock()
	defer st.postMu.Unlock()

	p.mu.Lock()
	fullText := st.text.String()
	reasoning := st.reasoning.String()
	toolCalls := append([]AgentsToolCall(nil), st.toolCalls...)
	annotations := append([]AgentsAnnotation(nil), st.annotations...)
	resumedFromFailover := st.resumedFromFailover
	p.mu.Unlock()

	// On cross-pod failover completion (resumedFromFailover && status == Completed), the runner's
	// final_text is the authoritative complete run response (covering both uncheckpointed prefix
	// gaps and replay-duplicated chunks). For Interrupted/Failed runs, keep the fuller restored
	// stream text unless empty so partial completed items never clobber later streamed output.
	if finalTextFallback != "" && (fullText == "" || (resumedFromFailover && status == model.AgentRunStatusCompleted)) {
		fullText = finalTextFallback
	}
	if strings.TrimSpace(fullText) == "" && status == model.AgentRunStatusFailed && safeErrorMessage != "" {
		fullText = safeErrorMessage
	}

	rawErrorCode := ""
	if len(errorCode) > 0 {
		rawErrorCode = errorCode[0]
	}

	props := model.StringInterface{
		"harness_status": string(status),
	}
	if status == model.AgentRunStatusFailed {
		if safeErrorMessage != "" {
			props["agent_error"] = safeErrorMessage
		}
		if structured := ClassifyAgentFailureWithCode(rawErrorCode, safeErrorMessage, p.nowFn()); structured != nil {
			props["agent_error_code"] = string(structured.Code)
			props["agent_error_structured"] = structured.ToPropMap()
		}
	}
	if reasoning != "" {
		props["reasoning_summary"] = reasoning
	}
	if len(toolCalls) > 0 {
		if status.IsTerminal() {
			for i := range toolCalls {
				if toolCalls[i].Status == ToolCallStatusPending ||
					toolCalls[i].Status == ToolCallStatusAccepted ||
					toolCalls[i].Status == ToolCallStatusAutoApproved {
					if status == model.AgentRunStatusCompleted {
						toolCalls[i].Status = ToolCallStatusSuccess
					} else {
						toolCalls[i].Status = ToolCallStatusError
					}
				}
			}
		}
		if raw, err := marshalProjectedToolCalls(toolCalls, maxProjectedToolCallsBytes); err == nil {
			props["tool_calls"] = string(raw)
		}
	}
	if len(annotations) > 0 {
		if raw, err := json.Marshal(annotations); err == nil {
			props["annotations"] = string(raw)
		}
	}

	if p.postUpdater != nil && meta.ResponsePostID != "" {
		if err := p.postUpdater.UpdateResponsePost(rctx, meta.ResponsePostID, fullText, props, true); err != nil {
			return "", err
		}
	}

	return fullText, nil
}

// PublishRunTerminal clears in-memory stream state and publishes WS end/cancel + conversation_updated.
// Call ONLY after UpdateRunStatus has committed the terminal state in Postgres.
func (p *Projector) PublishRunTerminal(meta RunProjectionMeta, status model.AgentRunStatus, fullText string) {
	var seq int64
	p.mu.Lock()
	st, ok := p.streams[meta.RunID]
	p.mu.Unlock()

	if ok {
		st.postMu.Lock()
		p.mu.Lock()
		st.finalized = true
		st.status = status
		st.seq++
		seq = st.seq
		if cur, exists := p.streams[meta.RunID]; exists && cur == st {
			delete(p.streams, meta.RunID)
		}
		p.mu.Unlock()
		st.postMu.Unlock()
	}

	control := "end"
	if status == model.AgentRunStatusInterrupted {
		control = "cancel"
	}
	payload := map[string]any{
		"post_id": meta.ResponsePostID,
		"next":    fullText,
		"control": control,
	}
	if seq > 0 {
		payload["seq"] = seq
	}
	if meta.ThreadID != "" {
		payload["thread_id"] = meta.ThreadID
	}
	if meta.RunID != "" {
		payload["run_id"] = meta.RunID
	}
	if status != "" {
		payload["run_status"] = string(status)
	}
	p.publishPostUpdate(meta.OwnerUserID, payload)

	if p.publisher != nil && meta.OwnerUserID != "" && meta.ThreadID != "" {
		convEvt := model.NewWebSocketEvent(model.WebsocketEventAgentsConversationUpdated, "", "", meta.OwnerUserID, nil, "")
		convEvt.Add("conversation_id", meta.ThreadID)
		p.publisher.Publish(convEvt)
	}
}

// EvictRuns removes in-memory stream snapshots for the given run IDs without modifying
// persisted posts or emitting WebSocket cancel events (e.g. after ownership moved to another pod).
func (p *Projector) EvictRuns(runIDs []string) {
	if p == nil || len(runIDs) == 0 {
		return
	}
	p.mu.Lock()
	for _, runID := range runIDs {
		delete(p.streams, runID)
	}
	p.mu.Unlock()
}

// CancelStreamsForRuns finalizes any active in-memory streams matching the provided run IDs (e.g., on disconnect).
func (p *Projector) CancelStreamsForRuns(rctx request.CTX, runIDs []string, reason string) {
	for _, runID := range runIDs {
		p.mu.Lock()
		st, ok := p.streams[runID]
		p.mu.Unlock()
		if ok {
			_, _ = p.HandleRunTerminal(rctx, st.meta, model.AgentRunStatusInterrupted, "", reason)
		}
	}
}

// CancelRuns finalizes response posts and publishes WS cancel events for all provided runs,
// including queued runs that never started and therefore have no in-memory stream entry.
func (p *Projector) CancelRuns(rctx request.CTX, metas []RunProjectionMeta, reason string) {
	for _, meta := range metas {
		if meta.RunID == "" {
			continue
		}
		_, _ = p.HandleRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", reason)
	}
}

// PublishThreadUpdated emits the Harness extension agent_thread_updated event scoped to ownerUserID.
func (p *Projector) PublishThreadUpdated(ownerUserID string, thread *model.AgentThread, action string) {
	if p.publisher == nil || ownerUserID == "" || thread == nil {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentThreadUpdated, "", "", ownerUserID, nil, "")
	evt.Add("thread", thread)
	evt.Add("action", action)
	p.publisher.Publish(evt)
}

func (p *Projector) publishPostUpdate(ownerUserID string, data map[string]any) {
	if p.publisher == nil || ownerUserID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsPostUpdate, "", "", ownerUserID, nil, "")
	for k, v := range data {
		evt.Add(k, v)
	}
	p.publisher.Publish(evt)
}

func (p *Projector) publishToolCallStatus(ownerUserID string, data map[string]any) {
	if p.publisher == nil || ownerUserID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsToolCallStatusUpdated, "", "", ownerUserID, nil, "")
	for k, v := range data {
		evt.Add(k, v)
	}
	p.publisher.Publish(evt)
}

func upsertToolCallLocked(st *runStreamState, tc AgentsToolCall) {
	if idx, ok := st.toolCallIdx[tc.ID]; ok {
		st.toolCalls[idx] = tc
		return
	}
	st.toolCallIdx[tc.ID] = len(st.toolCalls)
	st.toolCalls = append(st.toolCalls, tc)
}

func upsertWorkLogEntryLocked(st *runStreamState, entry RunStreamWorkLogEntry) {
	if idx, ok := st.workLogIdx[entry.ID]; ok {
		st.workLogEntries[idx] = entry
		return
	}
	st.workLogIdx[entry.ID] = len(st.workLogEntries)
	st.workLogEntries = append(st.workLogEntries, entry)
}

// BuildConversationResponse projects an AgentThread and its runs/items/requests into
// the Agents 2.x ConversationResponse (turns + rounds).
func BuildConversationResponse(
	thread *model.AgentThread,
	runs []*model.AgentRun,
	itemsByRun map[string][]*model.AgentTurnItem,
	requestsByRun map[string][]*model.AgentRuntimeRequest,
	postMessages map[string]string,
) *ConversationResponse {
	resp := &ConversationResponse{
		ID:         thread.Id,
		UserID:     thread.OwnerUserId,
		BotID:      thread.BotUserId,
		ChannelID:  thread.ChannelId,
		RootPostID: thread.RootPostId,
		Title:      thread.Title,
		Operation:  "dm",
		Turns:      make([]ConversationTurn, 0),
		Rounds:     make([]ConversationRound, 0),
	}

	seq := 0
	for _, run := range runs {
		if run.TriggerPostId != "" {
			seq++
			userText := postMessages[run.TriggerPostId]
			resp.Turns = append(resp.Turns, ConversationTurn{
				ID:             run.Id + "_user",
				ConversationID: thread.Id,
				PostID:         run.TriggerPostId,
				Role:           "user",
				Content: []ConversationContentBlock{
					{Type: "text", Text: userText},
				},
				Sequence:  seq,
				CreatedAt: run.CreateAt,
			})
		}

		items := reconcileTerminalTurnItems(run.Status, itemsByRun[run.Id])
		reqs := requestsByRun[run.Id]

		blocks := make([]ConversationContentBlock, 0)
		toolResultBlocks := make([]ConversationContentBlock, 0)
		citations := make([]ConversationCitation, 0)
		roundAnnotations := make([]AgentsAnnotation, 0)
		roundToolCalls := make([]AgentsToolCall, 0)
		seenToolIDs := make(map[string]int)

		var textBuf strings.Builder
		var reasoningBuf strings.Builder
		var reasoningSig string

		for _, item := range items {
			switch item.Kind {
			case model.AgentTurnItemKindReasoning:
				var payload struct {
					Text      string `json:"text"`
					Summary   string `json:"summary"`
					Signature string `json:"signature"`
				}
				_ = json.Unmarshal(item.Payload, &payload)
				txt := payload.Text
				if txt == "" {
					txt = payload.Summary
				}
				if txt != "" {
					if reasoningBuf.Len() > 0 {
						reasoningBuf.WriteString("\n")
					}
					reasoningBuf.WriteString(txt)
					if payload.Signature != "" {
						reasoningSig = payload.Signature
					}
					blocks = append(blocks, ConversationContentBlock{
						Type:      "thinking",
						Text:      txt,
						Signature: payload.Signature,
					})
				}

			case model.AgentTurnItemKindAnnotation:
				ann := turnItemToAnnotation(item)
				ann.Index = len(roundAnnotations) + 1
				roundAnnotations = append(roundAnnotations, ann)
				citations = append(citations, ConversationCitation{
					Type:       ann.Type,
					URL:        ann.URL,
					Title:      ann.Title,
					StartIndex: ann.StartIndex,
					EndIndex:   ann.EndIndex,
				})

			case model.AgentTurnItemKindText:
				var payload struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(item.Payload, &payload)
				if payload.Text != "" {
					textBuf.WriteString(payload.Text)
				}

			case model.AgentTurnItemKindToolCall, model.AgentTurnItemKindCommand, model.AgentTurnItemKindFileChange:
				tc := sanitizeToolCallForProjection(turnItemToToolCall(item))
				seenToolIDs[tc.ID] = len(roundToolCalls)
				roundToolCalls = append(roundToolCalls, tc)

				var inputMap map[string]any
				if m, ok := tc.Arguments.(map[string]any); ok {
					inputMap = m
				}
				blocks = append(blocks, ConversationContentBlock{
					Type:            "tool_use",
					ID:              tc.ID,
					Name:            tc.Name,
					Input:           inputMap,
					Status:          toolCallStatusToString(tc.Status),
					UserInteraction: tc.UserInteraction,
				})
				if tc.Result != "" {
					decidedAt := item.UpdateAt
					toolResultBlocks = append(toolResultBlocks, ConversationContentBlock{
						Type:      "tool_result",
						ToolUseID: tc.ID,
						Content:   tc.Result,
						DecidedAt: &decidedAt,
					})
				}
			}
		}

		// Merge runtime requests (pending or resolved approvals / user_input / plan_review).
		hasPendingApproval := false
		for _, req := range reqs {
			if req.Status == model.AgentRuntimeRequestStatusPending {
				hasPendingApproval = true
			}
			for _, tc := range runtimeRequestToToolCalls(req) {
				tc = sanitizeToolCallForProjection(tc)
				if idx, exists := seenToolIDs[tc.ID]; exists {
					roundToolCalls[idx] = tc
				} else {
					seenToolIDs[tc.ID] = len(roundToolCalls)
					roundToolCalls = append(roundToolCalls, tc)

					var inputMap map[string]any
					if m, ok := tc.Arguments.(map[string]any); ok {
						inputMap = m
					}
					blocks = append(blocks, ConversationContentBlock{
						Type:            "tool_use",
						ID:              tc.ID,
						Name:            tc.Name,
						Input:           inputMap,
						Status:          toolCallStatusToString(tc.Status),
						UserInteraction: tc.UserInteraction,
					})
					if tc.Result != "" {
						decidedAt := req.ResolvedAt
						toolResultBlocks = append(toolResultBlocks, ConversationContentBlock{
							Type:      "tool_result",
							ToolUseID: tc.ID,
							Content:   tc.Result,
							DecidedAt: &decidedAt,
						})
					}
				}
			}
		}

		// Fallback to response post message if no explicit text turn item was persisted.
		finalText := textBuf.String()
		if finalText == "" && run.ResponsePostId != "" {
			finalText = postMessages[run.ResponsePostId]
		}
		if finalText != "" || len(citations) > 0 {
			blocks = append(blocks, ConversationContentBlock{
				Type:      "text",
				Text:      finalText,
				Citations: citations,
			})
		}

		approvalState := "done"
		if hasPendingApproval {
			approvalState = "call"
		}

		seq++
		resp.Turns = append(resp.Turns, ConversationTurn{
			ID:             run.Id,
			ConversationID: thread.Id,
			PostID:         run.ResponsePostId,
			Role:           "assistant",
			Content:        blocks,
			TokensIn:       run.Usage.InputTokens,
			TokensOut:      run.Usage.OutputTokens,
			Sequence:       seq,
			CreatedAt:      run.CreateAt,
			ApprovalState:  approvalState,
		})

		if len(toolResultBlocks) > 0 {
			seq++
			resp.Turns = append(resp.Turns, ConversationTurn{
				ID:             run.Id + "_tool_result",
				ConversationID: thread.Id,
				PostID:         run.ResponsePostId,
				Role:           "tool_result",
				Content:        toolResultBlocks,
				Sequence:       seq,
				CreatedAt:      run.CreateAt,
			})
		}

		resp.Rounds = append(resp.Rounds, ConversationRound{
			ID:        run.Id,
			Text:      finalText,
			ToolCalls: roundToolCalls,
			Reasoning: AgentsReasoning{
				Summary:   reasoningBuf.String(),
				Signature: reasoningSig,
			},
			Annotations: roundAnnotations,
		})
	}

	return resp
}

func turnItemToToolCall(item *model.AgentTurnItem) AgentsToolCall {
	var payload struct {
		Name        string          `json:"name"`
		ToolName    string          `json:"tool_name"`
		Tool        string          `json:"tool"`
		Server      string          `json:"server"`
		Description string          `json:"description"`
		Arguments   any             `json:"arguments"`
		Input       any             `json:"input"`
		Command     string          `json:"command"`
		Result      json.RawMessage `json:"result"`
		Output      json.RawMessage `json:"output"`
		Stdout      json.RawMessage `json:"stdout"`
	}
	_ = json.Unmarshal(item.Payload, &payload)

	id := item.NativeItemId
	if id == "" {
		id = item.Id
	}
	name := strings.TrimSpace(payload.ToolName)
	if name == "" {
		name = strings.TrimSpace(payload.Name)
	}
	if name == "" {
		name = strings.TrimSpace(payload.Tool)
	}
	if name == "" {
		name = strings.TrimSpace(item.Title)
	}
	if name == "" {
		name = string(item.Kind)
	}
	// If payload.Server + name is present without a namespace separator, preserve canonical dotted form
	// while keeping normalizeProjectedToolName able to classify all dotted/prefixed names.
	if payload.Server != "" && !strings.ContainsAny(name, ".:/") && !strings.Contains(name, "__") {
		name = strings.TrimSpace(payload.Server) + "." + name
	}
	args := payload.Arguments
	if args == nil {
		args = payload.Input
	}
	if args == nil && payload.Command != "" {
		args = map[string]any{"command": payload.Command}
	}
	res := rawJSONFieldToString(payload.Result)
	if res == "" {
		res = rawJSONFieldToString(payload.Output)
	}
	if res == "" {
		res = rawJSONFieldToString(payload.Stdout)
	}

	return AgentsToolCall{
		ID:          id,
		Name:        name,
		Description: payload.Description,
		Arguments:   args,
		Result:      res,
		Status:      itemStatusToToolCallStatus(item.Status),
	}
}

func rawJSONFieldToString(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return s
	}
	return string(trimmed)
}

func turnItemToAnnotation(item *model.AgentTurnItem) AgentsAnnotation {
	var ann AgentsAnnotation
	_ = json.Unmarshal(item.Payload, &ann)
	if ann.Type == "" {
		ann.Type = "url_citation"
	}
	if ann.Title == "" {
		ann.Title = item.Title
	}
	return ann
}

func runtimeRequestToToolCalls(req *model.AgentRuntimeRequest) []AgentsToolCall {
	var payload struct {
		ToolName      string                    `json:"tool_name"`
		Name          string                    `json:"name"`
		Tool          string                    `json:"tool"`
		Server        string                    `json:"server"`
		Description   string                    `json:"description"`
		Prompt        string                    `json:"prompt"`
		Question      string                    `json:"question"`
		Options       []UserInputQuestionOption `json:"options"`
		MultiSelect   bool                      `json:"multi_select"`
		AllowFreeForm *bool                     `json:"allow_free_form"`
		Questions     []UserInputQuestion       `json:"questions"`
		Arguments     any                       `json:"arguments"`
		Input         any                       `json:"input"`
	}
	_ = json.Unmarshal(req.Payload, &payload)

	baseID := req.NativeRequestId
	if baseID == "" {
		baseID = req.Id
	}
	name := strings.TrimSpace(payload.ToolName)
	if name == "" {
		name = strings.TrimSpace(payload.Name)
	}
	if name == "" {
		name = strings.TrimSpace(payload.Tool)
	}
	if name != "" && strings.TrimSpace(payload.Server) != "" &&
		!strings.Contains(name, "__") && !strings.Contains(name, ".") && !strings.Contains(name, "/") && !strings.Contains(name, ":") {
		name = strings.TrimSpace(payload.Server) + "." + name
	}
	if name == "" {
		if req.Kind == model.AgentRuntimeRequestKindUserInput {
			name = "AskUserQuestion"
		} else {
			name = string(req.Kind)
		}
	}
	desc := payload.Description
	if desc == "" {
		desc = payload.Prompt
	}

	if req.Kind == model.AgentRuntimeRequestKindUserInput && len(payload.Questions) > 0 {
		var ansResp struct {
			Selected []string `json:"selected"`
			Custom   string   `json:"custom"`
			Answers  map[string]struct {
				Answers  []string `json:"answers"`
				Selected []string `json:"selected"`
				Custom   string   `json:"custom"`
			} `json:"answers"`
		}
		if req.Status == model.AgentRuntimeRequestStatusAnswered && len(req.Response) > 0 {
			_ = json.Unmarshal(req.Response, &ansResp)
		}

		out := make([]AgentsToolCall, 0, len(payload.Questions))
		for idx, q := range payload.Questions {
			tcID := baseID
			if len(payload.Questions) > 1 {
				qKey := q.ID
				if qKey == "" {
					qKey = fmt.Sprintf("q%d", idx)
				}
				tcID = baseID + ":" + qKey
			}

			allowFreeForm := true
			if q.AllowFreeForm != nil {
				allowFreeForm = *q.AllowFreeForm
			} else if q.IsOther != nil {
				allowFreeForm = *q.IsOther
			}
			opts := make([]map[string]any, 0, len(q.Options))
			optionLabels := make(map[string]struct{}, len(q.Options))
			for _, o := range q.Options {
				opt := map[string]any{"label": o.Label}
				if o.Description != "" {
					opt["description"] = o.Description
				}
				opts = append(opts, opt)
				if o.Label != "" {
					optionLabels[o.Label] = struct{}{}
				}
			}
			args := map[string]any{
				"question":        q.Question,
				"options":         opts,
				"multi_select":    q.MultiSelect || q.MultiSelectAlt,
				"allow_free_form": allowFreeForm,
			}
			qDesc := desc
			if q.Header != "" {
				qDesc = q.Header
			}

			qStatus := requestStatusToToolCallStatus(req.Status)
			var resultStr string
			if req.Status == model.AgentRuntimeRequestStatusAnswered {
				selected := make([]string, 0)
				custom := ""

				if len(payload.Questions) == 1 && (len(ansResp.Selected) > 0 || strings.TrimSpace(ansResp.Custom) != "") {
					for _, s := range ansResp.Selected {
						if trimmed := strings.TrimSpace(s); trimmed != "" {
							selected = append(selected, trimmed)
						}
					}
					custom = strings.TrimSpace(ansResp.Custom)
				} else if qAns, ok := ansResp.Answers[q.ID]; ok {
					if len(qAns.Answers) > 0 {
						var customParts []string
						for _, rawVal := range qAns.Answers {
							val := strings.TrimSpace(rawVal)
							if val == "" {
								continue
							}
							if _, isOpt := optionLabels[val]; isOpt {
								selected = append(selected, val)
							} else {
								customParts = append(customParts, val)
							}
						}
						custom = strings.Join(customParts, ", ")
					} else if len(qAns.Selected) > 0 || strings.TrimSpace(qAns.Custom) != "" {
						for _, s := range qAns.Selected {
							if trimmed := strings.TrimSpace(s); trimmed != "" {
								selected = append(selected, trimmed)
							}
						}
						custom = strings.TrimSpace(qAns.Custom)
					}
				}

				if len(selected) > 0 || custom != "" {
					qStatus = ToolCallStatusSuccess
					if raw, err := json.Marshal(map[string]any{
						"selected": selected,
						"custom":   custom,
					}); err == nil {
						resultStr = string(raw)
					}
				} else {
					// Request was closed without an answer for this specific question -> mark skipped (Rejected).
					qStatus = ToolCallStatusRejected
				}
			}

			out = append(out, sanitizeToolCallForProjection(AgentsToolCall{
				ID:              tcID,
				Name:            name,
				Description:     qDesc,
				Arguments:       args,
				Result:          resultStr,
				Status:          qStatus,
				UserInteraction: "select",
			}))
		}
		return out
	}

	args := payload.Arguments
	if args == nil {
		args = payload.Input
	}

	userInteraction := ""
	var resultStr string
	if req.Kind == model.AgentRuntimeRequestKindUserInput {
		userInteraction = "select"
		if payload.Question != "" && len(payload.Options) > 0 {
			allowFreeForm := true
			if payload.AllowFreeForm != nil {
				allowFreeForm = *payload.AllowFreeForm
			}
			opts := make([]map[string]any, 0, len(payload.Options))
			for _, o := range payload.Options {
				opt := map[string]any{"label": o.Label}
				if o.Description != "" {
					opt["description"] = o.Description
				}
				opts = append(opts, opt)
			}
			args = map[string]any{
				"question":        payload.Question,
				"options":         opts,
				"multi_select":    payload.MultiSelect,
				"allow_free_form": allowFreeForm,
			}
		}

		if req.Status == model.AgentRuntimeRequestStatusAnswered && len(req.Response) > 0 {
			var ansResp struct {
				Selected []string `json:"selected"`
				Custom   string   `json:"custom"`
				Answer   string   `json:"answer"`
				Answers  map[string]struct {
					Answers  []string `json:"answers"`
					Selected []string `json:"selected"`
					Custom   string   `json:"custom"`
				} `json:"answers"`
			}
			if json.Unmarshal(req.Response, &ansResp) == nil {
				selected := ansResp.Selected
				custom := strings.TrimSpace(ansResp.Custom)
				if custom == "" && strings.TrimSpace(ansResp.Answer) != "" {
					custom = strings.TrimSpace(ansResp.Answer)
				}
				if len(selected) == 0 && custom == "" && len(ansResp.Answers) > 0 {
					optionLabels := make(map[string]struct{}, len(payload.Options))
					for _, o := range payload.Options {
						if o.Label != "" {
							optionLabels[o.Label] = struct{}{}
						}
					}
					for _, qAns := range ansResp.Answers {
						for _, rawVal := range qAns.Answers {
							val := strings.TrimSpace(rawVal)
							if val == "" {
								continue
							}
							if _, isOpt := optionLabels[val]; isOpt {
								selected = append(selected, val)
							} else if custom == "" {
								custom = val
							} else {
								custom = custom + ", " + val
							}
						}
						if len(qAns.Selected) > 0 {
							selected = append(selected, qAns.Selected...)
						}
						if strings.TrimSpace(qAns.Custom) != "" && custom == "" {
							custom = strings.TrimSpace(qAns.Custom)
						}
						break
					}
				}
				if raw, err := json.Marshal(map[string]any{
					"selected": selected,
					"custom":   custom,
				}); err == nil {
					resultStr = string(raw)
				}
			}
		}
	}

	return []AgentsToolCall{sanitizeToolCallForProjection(AgentsToolCall{
		ID:              baseID,
		Name:            name,
		Description:     desc,
		Arguments:       args,
		Result:          resultStr,
		Status:          requestStatusToToolCallStatus(req.Status),
		UserInteraction: userInteraction,
	})}
}

func runtimeRequestToToolCall(req *model.AgentRuntimeRequest) AgentsToolCall {
	tcs := runtimeRequestToToolCalls(req)
	if len(tcs) == 0 {
		return AgentsToolCall{}
	}
	return tcs[0]
}

func turnItemPayloadIndicatesError(payload json.RawMessage) bool {
	if len(payload) == 0 {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal(payload, &m); err != nil || len(m) == 0 {
		return false
	}
	if exitCode, ok := m["exit_code"].(float64); ok && exitCode != 0 {
		return true
	}
	if exitCode, ok := m["exitCode"].(float64); ok && exitCode != 0 {
		return true
	}
	if isErr, ok := m["is_error"].(bool); ok && isErr {
		return true
	}
	return false
}

// reconcileTerminalTurnItemStatus maps any leftover pending/running turn item belonging to a
// terminal run to a final status so completed/failed/interrupted runs never expose stale
// in-progress steps (including pre-fix historical rows read from Postgres).
func reconcileTerminalTurnItemStatus(runStatus model.AgentRunStatus, item *model.AgentTurnItem) model.AgentTurnItemStatus {
	if item == nil || !runStatus.IsTerminal() {
		if item == nil {
			return ""
		}
		return item.Status
	}
	if item.Status != model.AgentTurnItemStatusRunning && item.Status != model.AgentTurnItemStatusPending {
		return item.Status
	}
	if runStatus == model.AgentRunStatusCompleted {
		if turnItemPayloadIndicatesError(item.Payload) {
			return model.AgentTurnItemStatusFailed
		}
		return model.AgentTurnItemStatusCompleted
	}
	return model.AgentTurnItemStatusFailed
}

func reconcileTerminalTurnItems(runStatus model.AgentRunStatus, items []*model.AgentTurnItem) []*model.AgentTurnItem {
	if !runStatus.IsTerminal() || len(items) == 0 {
		return items
	}
	var reconciled []*model.AgentTurnItem
	for idx, item := range items {
		nextStatus := reconcileTerminalTurnItemStatus(runStatus, item)
		if item == nil || nextStatus == item.Status {
			if reconciled != nil {
				reconciled[idx] = item
			}
			continue
		}
		if reconciled == nil {
			reconciled = make([]*model.AgentTurnItem, len(items))
			copy(reconciled[:idx], items[:idx])
		}
		cp := item.Clone()
		cp.Status = nextStatus
		reconciled[idx] = cp
	}
	if reconciled == nil {
		return items
	}
	return reconciled
}

func itemStatusToToolCallStatus(status model.AgentTurnItemStatus) AgentsToolCallStatus {
	switch status {
	case model.AgentTurnItemStatusPending:
		return ToolCallStatusPending
	case model.AgentTurnItemStatusRunning:
		return ToolCallStatusAccepted
	case model.AgentTurnItemStatusCompleted:
		return ToolCallStatusSuccess
	case model.AgentTurnItemStatusFailed:
		return ToolCallStatusError
	case model.AgentTurnItemStatusRejected:
		return ToolCallStatusRejected
	default:
		return ToolCallStatusPending
	}
}

func requestStatusToToolCallStatus(status model.AgentRuntimeRequestStatus) AgentsToolCallStatus {
	switch status {
	case model.AgentRuntimeRequestStatusPending:
		return ToolCallStatusPending
	case model.AgentRuntimeRequestStatusApproved:
		return ToolCallStatusAccepted
	case model.AgentRuntimeRequestStatusAnswered:
		return ToolCallStatusSuccess
	case model.AgentRuntimeRequestStatusRejected, model.AgentRuntimeRequestStatusCancelled:
		return ToolCallStatusRejected
	case model.AgentRuntimeRequestStatusExpired:
		return ToolCallStatusError
	default:
		return ToolCallStatusPending
	}
}

func toolCallStatusToString(status AgentsToolCallStatus) string {
	switch status {
	case ToolCallStatusPending:
		return "pending"
	case ToolCallStatusAccepted:
		return "accepted"
	case ToolCallStatusRejected:
		return "rejected"
	case ToolCallStatusError:
		return "error"
	case ToolCallStatusSuccess:
		return "success"
	case ToolCallStatusAutoApproved:
		return "auto_approved"
	default:
		return "pending"
	}
}

func normalizeProjectedToolName(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	// Strip MCP / driver namespace prefixes across Claude (`mcp__server__tool`),
	// Codex (`bettermost.html_render`), and OpenCode (`server/tool` or `server:tool`).
	if idx := strings.LastIndex(trimmed, "__"); idx >= 0 {
		trimmed = trimmed[idx+2:]
	}
	if idx := strings.LastIndexAny(trimmed, "./:"); idx >= 0 {
		trimmed = trimmed[idx+1:]
	}
	trimmed = strings.ToLower(trimmed)
	trimmed = strings.ReplaceAll(trimmed, "-", "_")
	trimmed = strings.ReplaceAll(trimmed, " ", "_")
	return trimmed
}

func isSecretProjectionTool(name string) bool {
	key := normalizeProjectedToolName(name)
	if key == "" {
		return false
	}
	return key == "request_secret" ||
		key == "bettermost_request_secret" ||
		key == "bettermost_apply_secret_ref" ||
		key == "apply_secret_ref" ||
		strings.HasSuffix(key, "_request_secret") ||
		strings.HasSuffix(key, "_apply_secret_ref")
}

func isHTMLDeliverableTool(name string) bool {
	key := normalizeProjectedToolName(name)
	if key == "" {
		return false
	}
	return key == "html_preview" ||
		key == "html_render" ||
		key == "bettermost_html_preview" ||
		key == "bettermost_html_render" ||
		strings.HasSuffix(key, "_html_preview") ||
		strings.HasSuffix(key, "_html_render")
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s
	}
	const ellipsis = "..."
	budget := maxBytes - len(ellipsis)
	if budget <= 0 {
		return ellipsis[:maxBytes]
	}
	end := 0
	for i := range s {
		if i > budget {
			break
		}
		end = i
	}
	if end == 0 && len(s) > 0 {
		// Single multi-byte rune larger than budget.
		_, size := utf8.DecodeRuneInString(s)
		if size <= maxBytes {
			return s[:size]
		}
		return ""
	}
	return s[:end] + ellipsis
}

var allowedHTMLDeliverableArgKeys = map[string]struct{}{
	"title":       {},
	"width":       {},
	"height":      {},
	"artifact_id": {},
	"artifactId":  {},
	"channel_id":  {},
	"channelId":   {},
	"name":        {},
	"format":      {},
	"kind":        {},
}

func sanitizeHTMLDeliverableArguments(args any) any {
	m, ok := args.(map[string]any)
	if !ok || len(m) == 0 {
		return map[string]any{}
	}
	safe := make(map[string]any, len(allowedHTMLDeliverableArgKeys))
	for k, v := range m {
		if _, allowed := allowedHTMLDeliverableArgKeys[k]; !allowed {
			continue
		}
		switch tv := v.(type) {
		case string:
			safe[k] = truncateUTF8Bytes(tv, maxProjectedHTMLMetaStrBytes)
		case float64, float32, int, int64, int32, bool:
			safe[k] = tv
		}
	}
	return safe
}

func sanitizeGenericToolArguments(args any, maxBytes int) any {
	if args == nil {
		return nil
	}
	raw, err := json.Marshal(args)
	if err == nil && len(raw) <= maxBytes {
		return args
	}

	if m, ok := args.(map[string]any); ok {
		compact := make(map[string]any, len(m))
		for k, v := range m {
			switch tv := v.(type) {
			case string:
				if len(tv) > maxProjectedToolArgStrBytes {
					compact[k] = truncateUTF8Bytes(tv, maxProjectedToolArgStrBytes)
				} else {
					compact[k] = tv
				}
			case float64, float32, int, int64, int32, bool, nil:
				compact[k] = tv
			default:
				if subRaw, sErr := json.Marshal(tv); sErr == nil && len(subRaw) <= maxProjectedToolArgStrBytes {
					compact[k] = tv
				} else {
					compact[k] = "[truncated]"
				}
			}
		}
		if compactRaw, cErr := json.Marshal(compact); cErr == nil && len(compactRaw) <= maxBytes {
			return compact
		}
	}

	origLen := len(raw)
	if err != nil {
		origLen = 0
	}
	return map[string]any{
		"truncated":      true,
		"original_bytes": origLen,
	}
}

func sanitizeToolCallForProjection(tc AgentsToolCall) AgentsToolCall {
	out := tc
	if isSecretProjectionTool(out.Name) {
		out.Description = ""
		out.Result = ""
		out.Arguments = map[string]any{"redacted": true}
		return out
	}
	if isHTMLDeliverableTool(out.Name) {
		out.Description = truncateUTF8Bytes(out.Description, maxProjectedToolDescBytes)
		out.Arguments = sanitizeHTMLDeliverableArguments(out.Arguments)
		out.Result = truncateUTF8Bytes(out.Result, maxProjectedToolResultBytes)
		return out
	}
	out.Description = truncateUTF8Bytes(out.Description, maxProjectedToolDescBytes)
	out.Arguments = sanitizeGenericToolArguments(out.Arguments, maxProjectedToolArgBytes)
	out.Result = truncateUTF8Bytes(out.Result, maxProjectedToolResultBytes)
	return out
}

func marshalProjectedToolCalls(toolCalls []AgentsToolCall, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxProjectedToolCallsBytes
	}
	sanitized := make([]AgentsToolCall, len(toolCalls))
	for i, tc := range toolCalls {
		sanitized[i] = sanitizeToolCallForProjection(tc)
	}

	raw, err := json.Marshal(sanitized)
	if err != nil || len(raw) <= maxBytes {
		return raw, err
	}

	// Pass 1: drop non-deliverable Results to preserve tool call arguments and html_render artifact metadata.
	for i := range sanitized {
		if !isHTMLDeliverableTool(sanitized[i].Name) {
			sanitized[i].Result = ""
		}
	}
	raw, err = json.Marshal(sanitized)
	if err != nil || len(raw) <= maxBytes {
		return raw, err
	}

	// Pass 2: replace non-redacted arguments with compact marker and drop descriptions.
	for i := range sanitized {
		sanitized[i].Description = ""
		if isSecretProjectionTool(sanitized[i].Name) {
			sanitized[i].Arguments = map[string]any{"redacted": true}
		} else if sanitized[i].Arguments != nil {
			sanitized[i].Arguments = map[string]any{"truncated": true}
		}
	}
	raw, err = json.Marshal(sanitized)
	if err != nil || len(raw) <= maxBytes {
		return raw, err
	}

	// Pass 3: keep the most recent tail of tool calls that fits within maxBytes.
	lo, hi := 0, len(sanitized)
	best := []byte("[]")
	for lo < hi {
		mid := lo + (hi-lo)/2
		candidate, cErr := json.Marshal(sanitized[mid:])
		if cErr == nil && len(candidate) <= maxBytes {
			best = candidate
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	return best, nil
}
