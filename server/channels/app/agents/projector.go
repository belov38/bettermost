// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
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

// ErrPostUpdateConflict indicates a conditional response-post write lost a race because
// another pod already modified or finalized the post since the caller's read (Major #1).
var ErrPostUpdateConflict = errors.New("response post modified concurrently")

// PostUpdater persists periodic checkpoints and terminal updates to assistant custom_llmbot posts.
type PostUpdater interface {
	UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, final bool) error
}

// ConditionalPostUpdater is optionally implemented by PostUpdater to make terminal response-post
// writes conditional on expectedUpdateAt AND nonterminal harness_status so a competing repair
// sweep holding a stale pre-repair checkpoint can never overwrite an already-repaired post (Major #1).
type ConditionalPostUpdater interface {
	UpdateResponsePostIfUnmodified(rctx request.CTX, postID string, expectedUpdateAt int64, message string, props model.StringInterface, final bool) error
}

type PostReader interface {
	GetPost(rctx request.CTX, postID string) (*model.Post, error)
}

// RawPostReader is optionally implemented by PostReader to read the authoritative post directly
// from the master post store WITHOUT running MessagesWillBeConsumed display hooks, for stream
// hydration and terminal response-post repair (Major #4).
type RawPostReader interface {
	GetPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error)
}

// DisplayPostFilter is optionally implemented by Host/PostReader to apply MessagesWillBeConsumed
// display hooks to candidate post text (live stream snapshots, persisted text turn items, and
// thread titles) without reading from the store (Major #3).
type DisplayPostFilter interface {
	FilterPostForDisplay(rctx request.CTX, post *model.Post) *model.Post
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
	PostReader         PostReader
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
	pendingTail      strings.Builder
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
	postMu           sync.Mutex
	finalized        bool
	startedFresh     bool
	hydratedFromPost bool

	// Explicit in-flight pre-CAS flush intent so an indeterminate UpdatePost error after
	// Postgres already committed flushedTarget NEVER duplicates flushTail on retry (Major #5).
	hasInflightFlush bool
	flushBase        string
	flushTail        string
	flushTarget      string
}

// ContextEventPublisher is an optional extension of EventPublisher that supports context-bounded
// publication so fenced database critical sections cannot block indefinitely on a stalled hub.
type ContextEventPublisher interface {
	PublishWithContext(ctx context.Context, evt *model.WebSocketEvent) error
}

// DetachedRunSnapshot preserves a warm stream's full text, flush/hydration origin, reasoning,
// tool calls, and annotations after dropping it from Projector.streams (e.g. during bulk cancel,
// cross-pod force-suspend, or retryable post repair, Major #8).
type DetachedRunSnapshot struct {
	RunID            string             `json:"run_id"`
	LastSeq          int64              `json:"last_seq,omitempty"`
	Text             string             `json:"text,omitempty"`
	IsUnhydratedTail bool               `json:"is_unhydrated_tail,omitempty"`
	HasInflightFlush bool               `json:"has_inflight_flush,omitempty"`
	FlushBase        string             `json:"flush_base,omitempty"`
	FlushTail        string             `json:"flush_tail,omitempty"`
	FlushTarget      string             `json:"flush_target,omitempty"`
	Reasoning        string             `json:"reasoning,omitempty"`
	ToolCalls        []AgentsToolCall   `json:"tool_calls,omitempty"`
	Annotations      []AgentsAnnotation `json:"annotations,omitempty"`
}

// reconcileInflightFlushText is the single shared reconciliation function used by BOTH live stream
// hydration and detached snapshot merging (Major #7). It reconciles an indeterminate in-flight
// pre-CAS flush (flushBase, flushTail, flushTarget) against persistedMsg:
//   - If persistedMsg == flushTarget: our write committed -> consume flushTail without duplicating.
//   - If persistedMsg == flushBase: our write did NOT commit -> keep textBuf intact onto flushBase.
//   - If persistedMsg is a third value (e.g., concurrent peer wrote "AC"): consume flushTail ONLY
//     if persistedMsg already begins with flushTarget; otherwise preserve textBuf conservatively so
//     uncommitted streamed text ("B") is NEVER silently dropped!
func reconcileInflightFlushText(persistedMsg, textBuf, flushBase, flushTail, flushTarget string) string {
	switch persistedMsg {
	case flushTarget:
		rem := strings.TrimPrefix(textBuf, flushTail)
		return flushTarget + rem
	case flushBase:
		return persistedMsg + textBuf
	default:
		if flushTarget != "" && strings.HasPrefix(persistedMsg, flushTarget) {
			rem := strings.TrimPrefix(textBuf, flushTail)
			return persistedMsg + rem
		}
		return persistedMsg + textBuf
	}
}

// mergeDetachedSnapshotText merges a persisted post message with a detached warm snapshot,
// reconciling any indeterminate in-flight pre-CAS flush or unhydrated tail verbatim (Majors #6, #7, #8).
func mergeDetachedSnapshotText(persistedMsg string, snap *DetachedRunSnapshot) string {
	if snap == nil {
		return persistedMsg
	}
	if snap.HasInflightFlush {
		return reconcileInflightFlushText(persistedMsg, snap.Text, snap.FlushBase, snap.FlushTail, snap.FlushTarget)
	}
	if snap.IsUnhydratedTail {
		return persistedMsg + snap.Text
	}
	if len(snap.Text) > len(persistedMsg) {
		return snap.Text
	}
	return persistedMsg
}

const (
	maxTerminalRunRecords = 2048
	terminalRunRecordTTL  = 15 * time.Minute
)

type terminalRunRecord struct {
	lastSeq  int64
	status   model.AgentRunStatus
	markedAt time.Time
}

// Projector translates runner events into Agents 2.x + Harness WebSocket events,
// batches in-memory streaming text into periodic post checkpoints, and builds ConversationResponse.
type Projector struct {
	publisher          EventPublisher
	postUpdater        PostUpdater
	postReader         PostReader
	checkpointInterval time.Duration
	nowFn              func() time.Time

	mu           sync.Mutex
	streams      map[string]*runStreamState
	terminalRuns map[string]terminalRunRecord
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
		postReader:         cfg.PostReader,
		checkpointInterval: interval,
		nowFn:              nowFn,
		streams:            make(map[string]*runStreamState),
		terminalRuns:       make(map[string]terminalRunRecord),
	}
}

func (st *runStreamState) fullTextLocked() string {
	if st.hydratedFromPost {
		return st.text.String()
	}
	return st.pendingTail.String()
}

// reconcileHydratedTextLocked is the single centralized hydration reconciliation helper called by
// EVERY delta, checkpoint, pre-CAS flush, and terminal hydration path. It reconciles any prior
// indeterminate in-flight pre-CAS flush (flushBase, flushTail, flushTarget) against persistedMsg
// before merging pendingTail so an intervening delta or terminal event after a failed-after-commit
// flush NEVER duplicates flushTail (Major #6).
func (st *runStreamState) reconcileHydratedTextLocked(persistedMsg string) {
	if st.hasInflightFlush {
		reconciled := reconcileInflightFlushText(persistedMsg, st.pendingTail.String(), st.flushBase, st.flushTail, st.flushTarget)
		st.text.Reset()
		st.text.WriteString(reconciled)
		st.pendingTail.Reset()
		st.hydratedFromPost = true
		st.hasInflightFlush = false
		st.flushBase = ""
		st.flushTail = ""
		st.flushTarget = ""
		return
	}
	if !st.hydratedFromPost {
		st.text.Reset()
		if persistedMsg != "" {
			st.text.WriteString(persistedMsg)
		}
		if st.pendingTail.Len() > 0 {
			st.text.WriteString(st.pendingTail.String())
			st.pendingTail.Reset()
		}
		st.hydratedFromPost = true
	}
}

func (st *runStreamState) detachSnapshotLocked() *DetachedRunSnapshot {
	snap := &DetachedRunSnapshot{
		RunID:            st.meta.RunID,
		LastSeq:          st.seq,
		IsUnhydratedTail: !st.hydratedFromPost,
		HasInflightFlush: st.hasInflightFlush,
		FlushBase:        st.flushBase,
		FlushTail:        st.flushTail,
		FlushTarget:      st.flushTarget,
		Reasoning:        st.reasoning.String(),
		ToolCalls:        append([]AgentsToolCall(nil), st.toolCalls...),
		Annotations:      append([]AgentsAnnotation(nil), st.annotations...),
	}
	if st.hydratedFromPost {
		snap.Text = st.text.String()
	} else {
		snap.Text = st.pendingTail.String()
	}
	return snap
}

func (p *Projector) isRunTerminalLocked(runID string) bool {
	if runID == "" || p.terminalRuns == nil {
		return false
	}
	_, ok := p.terminalRuns[runID]
	return ok
}

func (p *Projector) recordTerminalSeqLocked(runID string, status model.AgentRunStatus, baseSeq int64) int64 {
	if p.terminalRuns == nil {
		p.terminalRuns = make(map[string]terminalRunRecord)
	}
	now := p.nowFn()
	if len(p.terminalRuns) >= maxTerminalRunRecords {
		for k, rec := range p.terminalRuns {
			if now.Sub(rec.markedAt) > terminalRunRecordTTL {
				delete(p.terminalRuns, k)
			}
		}
		if len(p.terminalRuns) >= maxTerminalRunRecords {
			// Evict oldest entry to keep map strictly bounded.
			var oldestKey string
			var oldestTime time.Time
			for k, rec := range p.terminalRuns {
				if oldestKey == "" || rec.markedAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = rec.markedAt
				}
			}
			if oldestKey != "" {
				delete(p.terminalRuns, oldestKey)
			}
		}
	}
	prevSeq := baseSeq
	if prev, ok := p.terminalRuns[runID]; ok && prev.lastSeq > prevSeq {
		prevSeq = prev.lastSeq
	}
	nextSeq := prevSeq + 1
	p.terminalRuns[runID] = terminalRunRecord{
		lastSeq:  nextSeq,
		status:   status,
		markedAt: now,
	}
	return nextSeq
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
		FullText:       st.fullTextLocked(),
		ReasoningText:  st.reasoning.String(),
		ToolCalls:      toolCalls,
		Annotations:    annotations,
		WorkLogEntries: workLog,
		Status:         status,
		IsStreaming:    !st.finalized,
	}, true
}

// GetRunStreamSnapshot exposes the projector's active run stream snapshot through Orchestrator,
// transparently fetching from the remote cluster peer holding the runner when not present locally.
func (o *Orchestrator) GetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if o == nil {
		return nil, false
	}
	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	return o.GetRunStreamSnapshotWithContext(request.EmptyContext(logger), runID)
}

// GetRunStreamSnapshotWithContext returns the live streaming snapshot for an active run,
// checking the local projector first and falling back to a bounded cross-pod RPC when clustered.
func (o *Orchestrator) GetRunStreamSnapshotWithContext(rctx request.CTX, runID string) (*RunStreamSnapshot, bool) {
	if o == nil || runID == "" {
		return nil, false
	}
	if o.projector != nil {
		if snap, ok := o.projector.GetRunStreamSnapshot(runID); ok && snap != nil {
			return snap, true
		}
	}
	if o.runnerRouter == nil || o.store == nil {
		return nil, false
	}

	if rctx == nil {
		var logger mlog.LoggerIFace
		if o.host != nil {
			logger = o.host.Logger()
		}
		rctx = request.EmptyContext(logger)
	}
	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	// Start one single end-to-end 500 ms budget right at the local projector miss so DB lookups
	// (run, thread, environment) and the cross-pod RPC share the same bounded deadline.
	snapCtx, cancel := context.WithTimeout(ctx, o.streamSnapshotBudget())
	defer cancel()

	masterCtx := store.RequestContextWithMaster(rctx.WithContext(snapCtx))
	run, err := o.store.GetRun(masterCtx, runID)
	if err != nil || run == nil || !run.Status.IsActive() {
		return nil, false
	}
	if snapCtx.Err() != nil {
		return nil, false
	}
	thread, err := o.store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil || thread == nil {
		return nil, false
	}
	if snapCtx.Err() != nil {
		return nil, false
	}
	snap, ok := o.getRunStreamSnapshotForEnv(snapCtx, masterCtx, thread.EnvironmentId, runID)
	if !ok || snap == nil || snapCtx.Err() != nil {
		return nil, false
	}
	return snap, true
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

func (p *Projector) HandleRunStarted(meta RunProjectionMeta) {
	p.mu.Lock()
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return
	}
	st := p.getOrCreateLocked(meta)
	st.status = model.AgentRunStatusRunning
	st.startedFresh = true
	st.hydratedFromPost = true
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
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return
	}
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
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return
	}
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
	_ = p.HandleTextDeltaWithActiveCheck(rctx, meta, delta, nil)
}

// HandleTextDeltaWithActiveCheck hydrates persisted post text into st.text before appending
// post-reconnect deltas, keeps unhydrated deltas explicitly separated in st.pendingTail (no
// strings.HasPrefix heuristics), skips checkpoint writes while unhydrated, and propagates
// transient active-status recheck errors so the gateway withholds ACK for replay (Majors #5 & #6).
func (p *Projector) HandleTextDeltaWithActiveCheck(rctx request.CTX, meta RunProjectionMeta, delta string, stillActive func() (bool, error)) error {
	now := p.nowFn()
	var shouldCheckpoint bool
	var fullText string
	var seq int64
	var hydrated bool

	p.mu.Lock()
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return nil
	}
	existingStream := p.streams[meta.RunID]
	needsHydrate := existingStream == nil || !existingStream.hydratedFromPost
	p.mu.Unlock()

	var (
		hydratedMsg     string
		hydrateResolved bool
	)
	if needsHydrate {
		if p.postReader != nil && meta.ResponsePostID != "" {
			post, postErr := p.readPostRaw(rctx, meta.ResponsePostID)
			if postErr == nil {
				if post != nil && post.DeleteAt == 0 {
					hydratedMsg = post.Message
				}
				hydrateResolved = true
			} else if isStoreNotFound(postErr) {
				hydrateResolved = true
			}
		} else {
			hydrateResolved = true
		}
		if stillActive != nil {
			active, checkErr := stillActive()
			if checkErr != nil {
				return checkErr
			}
			if !active {
				return nil
			}
		}
	}

	p.mu.Lock()
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return nil
	}
	st := p.getOrCreateLocked(meta)
	if !st.hydratedFromPost && hydrateResolved {
		st.reconcileHydratedTextLocked(hydratedMsg)
	}
	if st.hydratedFromPost {
		st.text.WriteString(delta)
	} else {
		st.pendingTail.WriteString(delta)
	}
	hydrated = st.hydratedFromPost
	fullText = st.fullTextLocked()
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
			if !hydrated && p.postReader != nil {
				if post, postErr := p.readPostRaw(rctx, meta.ResponsePostID); postErr == nil || isStoreNotFound(postErr) {
					retryMsg := ""
					if postErr == nil && post != nil && post.DeleteAt == 0 {
						retryMsg = post.Message
					}
					p.mu.Lock()
					if !st.hydratedFromPost {
						st.reconcileHydratedTextLocked(retryMsg)
					}
					fullText = st.text.String()
					hydrated = st.hydratedFromPost
					p.mu.Unlock()
				}
			}
			// Never overwrite a persisted post with an unhydrated tail (Major #6).
			if hydrated {
				_ = p.postUpdater.UpdateResponsePost(rctx, meta.ResponsePostID, fullText, nil, false)
			}
		}
		st.postMu.Unlock()
	}
	return nil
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
		if p.isRunTerminalLocked(meta.RunID) {
			p.mu.Unlock()
			return
		}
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
		if p.isRunTerminalLocked(meta.RunID) {
			p.mu.Unlock()
			return
		}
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
	p.HandleRequestOpenedWithStatus(meta, req, "", nil)
}

// HandleRequestOpenedWithStatus projects a newly opened runtime request using the transactionally
// committed run status and pending sibling set so opening a user_input request while an approval
// or plan_review request is already pending never downgrades live status from waiting_approval to
// waiting_input (Major #4).
func (p *Projector) HandleRequestOpenedWithStatus(
	meta RunProjectionMeta,
	req *model.AgentRuntimeRequest,
	derivedStatus model.AgentRunStatus,
	pendingSiblings []*model.AgentRuntimeRequest,
) {
	if req == nil || req.Status != model.AgentRuntimeRequestStatusPending {
		return
	}

	if p.publisher != nil && meta.OwnerUserID != "" {
		evt := model.NewWebSocketEvent(model.WebsocketEventAgentRuntimeRequestOpened, "", "", meta.OwnerUserID, nil, "")
		evt.Add("request", req)
		p.publisher.Publish(evt)
	}

	tcs := runtimeRequestToToolCalls(req)
	p.mu.Lock()
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return
	}
	st := p.getOrCreateLocked(meta)
	switch derivedStatus {
	case model.AgentRunStatusWaitingApproval, model.AgentRunStatusWaitingInput:
		st.status = derivedStatus
	default:
		if req.Kind == model.AgentRuntimeRequestKindUserInput {
			st.status = model.AgentRunStatusWaitingInput
		} else {
			st.status = model.AgentRunStatusWaitingApproval
		}
	}
	for _, sib := range pendingSiblings {
		if sib == nil || sib.Id == req.Id || sib.Status != model.AgentRuntimeRequestStatusPending {
			continue
		}
		for _, tc := range runtimeRequestToToolCalls(sib) {
			upsertToolCallLocked(st, sanitizeToolCallForProjection(tc))
		}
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
	p.HandleRequestResolvedWithSiblings(meta, req, false, "", nil)
}

// HandleRequestResolvedWithPending records a resolved runtime request and publishes stream updates.
// When keepWaiting is true (another sibling request is still pending or sibling lookup failed),
// the live stream status remains in its waiting state and the WS "continue" control event is withheld.
func (p *Projector) HandleRequestResolvedWithPending(meta RunProjectionMeta, req *model.AgentRuntimeRequest, keepWaiting bool) {
	p.HandleRequestResolvedWithSiblings(meta, req, keepWaiting, "", nil)
}

// HandleRequestResolvedWithSiblings records a resolved/expired runtime request while preserving
// waiting state and hydrating any cold-owner stream from waitingStatus + pendingSiblings so
// GetRunStreamSnapshot never loses the live waiting status or remaining pending siblings.
func (p *Projector) HandleRequestResolvedWithSiblings(
	meta RunProjectionMeta,
	req *model.AgentRuntimeRequest,
	keepWaiting bool,
	waitingStatus model.AgentRunStatus,
	pendingSiblings []*model.AgentRuntimeRequest,
) {
	_ = p.HandleRequestResolvedWithSiblingsContext(context.Background(), meta, req, keepWaiting, waitingStatus, pendingSiblings)
}

// HandleRequestResolvedWithSiblingsContext is the context-bounded variant used inside fenced SQL
// transactions so a stalled WebSocket hub broadcast hits ctx.Done() promptly and releases database
// row locks, and strictly suppresses delayed "continue" for runs already marked terminal (Majors #4 & #5).
func (p *Projector) HandleRequestResolvedWithSiblingsContext(
	ctx context.Context,
	meta RunProjectionMeta,
	req *model.AgentRuntimeRequest,
	keepWaiting bool,
	waitingStatus model.AgentRunStatus,
	pendingSiblings []*model.AgentRuntimeRequest,
) error {
	if req == nil {
		return nil
	}

	tcs := runtimeRequestToToolCalls(req)
	p.mu.Lock()
	if p.isRunTerminalLocked(meta.RunID) {
		p.mu.Unlock()
		return nil
	}
	_, existed := p.streams[meta.RunID]
	st := p.getOrCreateLocked(meta)
	if keepWaiting {
		resolvedWait := waitingStatus
		if resolvedWait != model.AgentRunStatusWaitingApproval && resolvedWait != model.AgentRunStatusWaitingInput {
			for _, sib := range pendingSiblings {
				if sib == nil {
					continue
				}
				if sib.Kind == model.AgentRuntimeRequestKindApproval || sib.Kind == model.AgentRuntimeRequestKindPlanReview {
					resolvedWait = model.AgentRunStatusWaitingApproval
					break
				}
				if sib.Kind == model.AgentRuntimeRequestKindUserInput {
					resolvedWait = model.AgentRunStatusWaitingInput
				}
			}
		}
		if resolvedWait == model.AgentRunStatusWaitingApproval || resolvedWait == model.AgentRunStatusWaitingInput {
			// Apply derived remaining waiting status on cold streams and whenever sibling lookup
			// succeeded (len(pendingSiblings) > 0), while preserving a warm stream's current
			// waiting status if sibling lookup failed so a stale captured run.Status cannot regress it.
			if !existed || len(pendingSiblings) > 0 || (st.status != model.AgentRunStatusWaitingApproval && st.status != model.AgentRunStatusWaitingInput) {
				st.status = resolvedWait
			}
		} else if !existed || st.status == "" || st.status == model.AgentRunStatusRunning {
			if req.Kind == model.AgentRuntimeRequestKindUserInput {
				st.status = model.AgentRunStatusWaitingInput
			} else {
				st.status = model.AgentRunStatusWaitingApproval
			}
		}
		for _, sib := range pendingSiblings {
			if sib == nil {
				continue
			}
			for _, stc := range runtimeRequestToToolCalls(sib) {
				upsertToolCallLocked(st, sanitizeToolCallForProjection(stc))
			}
		}
	} else {
		st.status = model.AgentRunStatusRunning
	}
	for _, tc := range tcs {
		upsertToolCallLocked(st, sanitizeToolCallForProjection(tc))
	}
	st.seq++
	seq := st.seq
	toolCallsJSON, _ := marshalProjectedToolCalls(st.toolCalls, maxProjectedToolCallsBytes)
	p.mu.Unlock()

	if err := p.publishRequestResolvedEventContext(ctx, meta, req); err != nil {
		return err
	}
	return p.publishRequestResolvedStreamUpdatesContext(ctx, meta, seq, toolCallsJSON, !keepWaiting)
}

// PublishRequestResolvedEvent publishes the runtime_request_resolved WebSocket event
// without mutating or creating any local in-memory stream entry.
func (p *Projector) PublishRequestResolvedEvent(meta RunProjectionMeta, req *model.AgentRuntimeRequest) {
	_ = p.publishRequestResolvedEventContext(context.Background(), meta, req)
}

func (p *Projector) publishRequestResolvedEventContext(ctx context.Context, meta RunProjectionMeta, req *model.AgentRuntimeRequest) error {
	if p == nil || req == nil {
		return nil
	}
	if p.publisher != nil && meta.OwnerUserID != "" {
		evt := model.NewWebSocketEvent(model.WebsocketEventAgentRuntimeRequestResolved, "", "", meta.OwnerUserID, nil, "")
		evt.Add("request", req)
		return p.publishEventContext(ctx, evt)
	}
	return nil
}

func (p *Projector) publishRequestResolvedStreamUpdatesContext(ctx context.Context, meta RunProjectionMeta, seq int64, toolCallsJSON []byte, emitContinue bool) error {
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
	if err := p.publishToolCallStatusContext(ctx, meta.OwnerUserID, toolPayload); err != nil {
		return err
	}

	if !emitContinue {
		return nil
	}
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
	return p.publishPostUpdateContext(ctx, meta.OwnerUserID, continuePayload)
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

// PersistRunTerminal writes the final assistant post + metadata props to Postgres WITHOUT
// clearing in-memory stream state or emitting WS end/cancel. Callers MUST invoke PublishRunTerminal
// only after the atomic UpdateRunStatus commit succeeds in Postgres.
//
// Does NOT insert a phantom live stream into p.streams when the run has no local stream, always
// fails closed when hydration GetPost fails on an unhydrated/cold run (never doing an unchecked
// overwrite of Posts.Message), and prefers authoritative runner final_text over a stale DB
// checkpoint on cold pods (Majors #7 & #8).
func (p *Projector) PersistRunTerminal(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	finalTextFallback string,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	p.mu.Lock()
	st, exists := p.streams[meta.RunID]
	p.mu.Unlock()

	if exists && st != nil {
		st.postMu.Lock()
		defer st.postMu.Unlock()
	}

	var (
		hydrated     bool
		startedFresh bool
		hydratedText string
	)
	if exists && st != nil {
		p.mu.Lock()
		hydrated = st.hydratedFromPost
		startedFresh = st.startedFresh
		p.mu.Unlock()
	}

	if !hydrated {
		if p.postReader != nil && meta.ResponsePostID != "" {
			post, postErr := p.readPostRaw(rctx, meta.ResponsePostID)
			if postErr != nil && !isStoreNotFound(postErr) {
				// Always fail closed when GetPost fails on an unhydrated/cold stream so we never
				// perform an unchecked overwrite of persisted post text (Major #7).
				return "", postErr
			}
			baseMsg := ""
			if postErr == nil && post != nil && post.DeleteAt == 0 {
				baseMsg = post.Message
			}
			if exists && st != nil {
				p.mu.Lock()
				if !st.hydratedFromPost {
					st.reconcileHydratedTextLocked(baseMsg)
				}
				p.mu.Unlock()
			} else {
				hydratedText = baseMsg
			}
		} else if exists && st != nil {
			p.mu.Lock()
			if !st.hydratedFromPost {
				if st.pendingTail.Len() > 0 {
					st.text.WriteString(st.pendingTail.String())
					st.pendingTail.Reset()
				}
				st.hydratedFromPost = true
			}
			p.mu.Unlock()
		}
	}

	var (
		fullText    string
		reasoning   string
		toolCalls   []AgentsToolCall
		annotations []AgentsAnnotation
	)
	if exists && st != nil {
		p.mu.Lock()
		fullText = st.fullTextLocked()
		reasoning = st.reasoning.String()
		toolCalls = append([]AgentsToolCall(nil), st.toolCalls...)
		annotations = append([]AgentsAnnotation(nil), st.annotations...)
		p.mu.Unlock()
	} else {
		fullText = hydratedText
	}

	if finalTextFallback != "" {
		if startedFresh {
			if fullText == "" {
				fullText = finalTextFallback
			}
		} else if status == model.AgentRunStatusCompleted {
			// On a cold pod (!startedFresh), an authoritative nonempty final_text from run.completed
			// ALWAYS supersedes any stale DB checkpoint (even if shorter or rewritten, Major #7).
			fullText = finalTextFallback
		} else if fullText == "" || len(finalTextFallback) >= len(fullText) || strings.HasPrefix(finalTextFallback, fullText) {
			fullText = finalTextFallback
		}
	}
	if fullText == "" && status == model.AgentRunStatusFailed && safeErrorMessage != "" {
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

// FinalizeTerminalPostWithoutLiveStream updates a response post with terminal metadata while
// preserving authoritative persistedMessage verbatim and NEVER inserting a new entry into
// p.streams (dropping any pre-existing stale local stream first). Used by orphan/offline repairs
// so concurrent GetRunStreamSnapshot calls never observe a transient "running" stream during post
// I/O and stale local stream buffers never overwrite newer persisted post text.
func (p *Projector) FinalizeTerminalPostWithoutLiveStream(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	preservedMessage string,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	return p.FinalizeTerminalPostWithSnapshot(rctx, meta, status, preservedMessage, nil, safeErrorMessage, errorCode...)
}

// FinalizeTerminalPostWithSnapshot updates a response post with terminal metadata and any
// detached warm non-text state (reasoning, tool calls, annotations) while NEVER inserting a
// new live stream entry into p.streams (Major #8).
func (p *Projector) FinalizeTerminalPostWithSnapshot(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	preservedMessage string,
	snap *DetachedRunSnapshot,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	return p.FinalizeTerminalPostWithSnapshotIfUnmodified(rctx, meta, status, 0, preservedMessage, snap, safeErrorMessage, errorCode...)
}

// FinalizeTerminalPostWithSnapshotIfUnmodified updates a response post with terminal metadata and
// detached warm state conditionally on expectedUpdateAt (when > 0 and supported by PostUpdater)
// AND nonterminal harness_status so a competing sweep can never overwrite an already-repaired
// post with a stale pre-repair checkpoint (Major #1).
func (p *Projector) FinalizeTerminalPostWithSnapshotIfUnmodified(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	expectedUpdateAt int64,
	preservedMessage string,
	snap *DetachedRunSnapshot,
	safeErrorMessage string,
	errorCode ...string,
) (string, error) {
	p.DropRunStream(meta.RunID)

	fullText := preservedMessage
	if fullText == "" && status == model.AgentRunStatusFailed && safeErrorMessage != "" {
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
	if snap != nil {
		if snap.Reasoning != "" {
			props["reasoning_summary"] = snap.Reasoning
		}
		if len(snap.ToolCalls) > 0 {
			if raw, err := marshalProjectedToolCalls(snap.ToolCalls, maxProjectedToolCallsBytes); err == nil {
				props["tool_calls"] = string(raw)
			}
		}
		if len(snap.Annotations) > 0 {
			if raw, err := json.Marshal(snap.Annotations); err == nil {
				props["annotations"] = string(raw)
			}
		}
	}

	if p.postUpdater != nil && meta.ResponsePostID != "" {
		if expectedUpdateAt > 0 {
			if condUpdater, ok := p.postUpdater.(ConditionalPostUpdater); ok {
				if err := condUpdater.UpdateResponsePostIfUnmodified(rctx, meta.ResponsePostID, expectedUpdateAt, fullText, props, true); err != nil {
					return "", err
				}
				return fullText, nil
			}
		}
		if err := p.postUpdater.UpdateResponsePost(rctx, meta.ResponsePostID, fullText, props, true); err != nil {
			return "", err
		}
	}

	return fullText, nil
}

// CaptureStreamText returns the currently buffered streamed text of an existing local live
// stream WITHOUT inserting a new stream entry. Used by local offline cancellation before dropping
// the stream so un-checkpointed streamed deltas are preserved in the finalized response post.
func (p *Projector) CaptureStreamText(runID string) (string, bool) {
	text, ok, _ := p.CaptureStreamTextWithOrigin(runID)
	return text, ok
}

// CaptureStreamTextWithOrigin returns the buffered streamed text of an existing local live stream
// along with whether the buffer is hydrated from the beginning of the turn (either started fresh
// on this pod or hydrated from the persisted response post). When hydrated is false, the returned
// text is strictly the unhydrated pendingTail (distinct from basePrefix) so callers concatenate
// persistedMessage + pendingTail verbatim without heuristics (Major #5).
func (p *Projector) CaptureStreamTextWithOrigin(runID string) (text string, hasStream bool, hydrated bool) {
	if p == nil || runID == "" {
		return "", false, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	st, ok := p.streams[runID]
	if !ok || st == nil {
		return "", false, false
	}
	if st.hydratedFromPost {
		return st.text.String(), true, true
	}
	return st.pendingTail.String(), true, false
}

// PreparePreCASFlush computes the exact pre-CAS flush target for runID given the authoritative
// persisted post message and records explicit in-flight flush intent (flushBase, flushTail,
// flushTarget) BEFORE UpdateResponsePost runs. If a prior UpdateResponsePost committed in Postgres
// but returned a post-commit error, observing persistedMsg == flushTarget consumes flushTail
// idempotently so retries NEVER duplicate the tail (Major #5).
func (p *Projector) PreparePreCASFlush(runID string, persistedMsg string) (mergedText string, needsWrite bool, hasStream bool) {
	if p == nil || runID == "" {
		return "", false, false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	st, ok := p.streams[runID]
	if !ok || st == nil {
		return "", false, false
	}
	if st.hasInflightFlush {
		if persistedMsg == st.flushBase {
			// Prior UpdateResponsePost did NOT commit; retry with current pendingTail.
			tail := st.pendingTail.String()
			if tail == "" {
				return persistedMsg, false, true
			}
			target := persistedMsg + tail
			st.flushTail = tail
			st.flushTarget = target
			return target, target != persistedMsg, true
		}
		// Either persistedMsg == st.flushTarget (indeterminate write committed!) or another writer
		// updated the post concurrently: reconcile centrally via reconcileHydratedTextLocked (Major #6).
		st.reconcileHydratedTextLocked(persistedMsg)
		full := st.text.String()
		return full, full != persistedMsg, true
	}
	if st.hydratedFromPost {
		cur := st.text.String()
		if len(persistedMsg) > len(cur) {
			return persistedMsg, false, true
		}
		return cur, cur != persistedMsg, true
	}
	tail := st.pendingTail.String()
	if tail == "" {
		return persistedMsg, false, true
	}
	target := persistedMsg + tail
	st.hasInflightFlush = true
	st.flushBase = persistedMsg
	st.flushTail = tail
	st.flushTarget = target
	return target, target != persistedMsg, true
}

// MarkStreamHydrated atomically promotes a stream's buffer to hydrated state with flushedText
// (preserving any newer deltas appended beyond flushTail) immediately after UpdateResponsePost
// succeeds, guaranteeing retries after a failed CAS never duplicate the tail (Major #5).
func (p *Projector) MarkStreamHydrated(runID string, flushedText string) {
	if p == nil || runID == "" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	st, ok := p.streams[runID]
	if !ok || st == nil {
		return
	}
	rem := ""
	if st.hasInflightFlush {
		rem = strings.TrimPrefix(st.pendingTail.String(), st.flushTail)
		st.hasInflightFlush = false
		st.flushBase = ""
		st.flushTail = ""
		st.flushTarget = ""
	}
	st.text.Reset()
	st.text.WriteString(flushedText)
	st.text.WriteString(rem)
	st.pendingTail.Reset()
	st.hydratedFromPost = true
}

// DropRunStream marks any local in-memory stream entry for runID finalized and removes it from
// p.streams without publishing WebSocket events. Used by terminal post repairs so an overlapping
// repair never resurrects a live snapshot for a terminal run.
func (p *Projector) DropRunStream(runID string) {
	if p == nil || runID == "" {
		return
	}
	p.mu.Lock()
	st, ok := p.streams[runID]
	p.mu.Unlock()
	if !ok || st == nil {
		return
	}
	st.postMu.Lock()
	p.mu.Lock()
	st.finalized = true
	if cur, exists := p.streams[runID]; exists && cur == st {
		delete(p.streams, runID)
	}
	p.mu.Unlock()
	st.postMu.Unlock()
}

// DetachStreamSnapshot atomically removes runID from p.streams, marks it finalized, records its
// last sequence for monotonic terminal publication, and returns its full detached snapshot
// (text + hydration/flush origin + reasoning + tool calls + annotations, Major #8).
func (p *Projector) DetachStreamSnapshot(runID string) (*DetachedRunSnapshot, bool) {
	if p == nil || runID == "" {
		return nil, false
	}
	p.mu.Lock()
	st, ok := p.streams[runID]
	if ok && st != nil {
		delete(p.streams, runID)
	}
	p.mu.Unlock()
	if !ok || st == nil {
		return nil, false
	}
	st.postMu.Lock()
	p.mu.Lock()
	st.finalized = true
	snap := st.detachSnapshotLocked()
	// Route detachment through recordTerminalSeqLocked so terminalRuns stays strictly bounded
	// under the same pruning/eviction policy as PublishRunTerminal (Minor #12).
	p.recordTerminalSeqLocked(runID, model.AgentRunStatusInterrupted, st.seq)
	p.mu.Unlock()
	st.postMu.Unlock()
	return snap, true
}

// PublishRunTerminal clears in-memory stream state, records terminal absorbing state with a
// strictly monotonic sequence (>= 1 even when bulk cancel already detached the stream), and
// publishes WS end/cancel + conversation_updated (Major #5).
// Call ONLY after UpdateRunStatus has committed the terminal state in Postgres.
func (p *Projector) PublishRunTerminal(meta RunProjectionMeta, status model.AgentRunStatus, fullText string) {
	var seq int64
	p.mu.Lock()
	st, ok := p.streams[meta.RunID]
	p.mu.Unlock()

	if ok && st != nil {
		st.postMu.Lock()
		p.mu.Lock()
		st.finalized = true
		st.status = status
		seq = p.recordTerminalSeqLocked(meta.RunID, status, st.seq)
		st.seq = seq
		if cur, exists := p.streams[meta.RunID]; exists && cur == st {
			delete(p.streams, meta.RunID)
		}
		p.mu.Unlock()
		st.postMu.Unlock()
	} else if meta.RunID != "" {
		p.mu.Lock()
		seq = p.recordTerminalSeqLocked(meta.RunID, status, 0)
		p.mu.Unlock()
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

// CancelRunWithResult immediately detaches any live stream entry from p.streams (NEVER inserting a
// phantom live stream on failure), merges any local or remote DetachedRunSnapshot (preserving
// unhydrated tails, in-flight flush reconciliation, reasoning, tool calls, and annotations),
// ALWAYS publishes the terminal WS cancel control with a valid monotonic seq, and returns the
// full DetachedRunSnapshot + any post-read/update error for durable retry repair (Majors #5 & #8).
func (p *Projector) CancelRunWithResult(rctx request.CTX, meta RunProjectionMeta, reason string) (*DetachedRunSnapshot, error) {
	return p.CancelRunWithSnapshot(rctx, meta, nil, reason)
}

func (p *Projector) CancelRunWithSnapshot(rctx request.CTX, meta RunProjectionMeta, remoteSnap *DetachedRunSnapshot, reason string) (*DetachedRunSnapshot, error) {
	if meta.RunID == "" {
		return nil, nil
	}

	localSnap, existed := p.DetachStreamSnapshot(meta.RunID)
	snap := localSnap
	if remoteSnap != nil {
		// Always prefer the authoritative warm socket owner's transferred snapshot over any stale
		// cold local stream on the interrupting pod, while still detaching local p.streams above
		// and seeding terminalRuns with the owner's sequence floor (Major #8 & Minor #11).
		snap = remoteSnap
		if remoteSnap.LastSeq > 0 {
			p.mu.Lock()
			p.recordTerminalSeqLocked(meta.RunID, model.AgentRunStatusInterrupted, remoteSnap.LastSeq)
			p.mu.Unlock()
		}
	} else if !existed {
		snap = nil
	}

	preservedText := ""
	if snap != nil {
		preservedText = snap.Text
	}
	finalText := preservedText
	const maxConflictRetries = 4
	for attempt := range maxConflictRetries {
		postMissing := false
		alreadyFinalized := false
		var expectedUpdateAt int64
		if p.postReader != nil && meta.ResponsePostID != "" {
			post, postErr := p.readPostRaw(rctx, meta.ResponsePostID)
			if postErr != nil {
				if isStoreNotFound(postErr) {
					postMissing = true
				} else {
					// Always publish cancel (with valid monotonic seq) so clients clear streaming UI,
					// and return the full DetachedRunSnapshot + error so durable repair merges the
					// unhydrated tail and non-text state once GetPost recovers (Majors #5 & #8).
					p.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, preservedText)
					return snap, postErr
				}
			} else if post == nil || post.DeleteAt != 0 {
				postMissing = true
			} else {
				expectedUpdateAt = post.UpdateAt
				if statusStr, _ := post.GetProp("harness_status").(string); model.AgentRunStatus(statusStr).IsTerminal() {
					alreadyFinalized = true
					// Already-terminal post is authoritative verbatim; NEVER re-merge a detached tail (Major #9).
					preservedText = post.Message
				} else {
					preservedText = mergeDetachedSnapshotText(post.Message, snap)
				}
			}
		}

		finalText = preservedText
		if postMissing || alreadyFinalized {
			break
		}
		var persistErr error
		finalText, persistErr = p.FinalizeTerminalPostWithSnapshotIfUnmodified(rctx, meta, model.AgentRunStatusInterrupted, expectedUpdateAt, preservedText, snap, reason)
		if persistErr == nil || isStoreNotFound(persistErr) {
			break
		}
		if errors.Is(persistErr, ErrPostUpdateConflict) && attempt+1 < maxConflictRetries {
			continue
		}
		p.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, preservedText)
		return snap, persistErr
	}
	p.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, finalText)
	return snap, nil
}

// CancelRuns finalizes response posts and publishes WS cancel events for all provided runs,
// including queued runs that never started and therefore have no in-memory stream entry.
func (p *Projector) CancelRuns(rctx request.CTX, metas []RunProjectionMeta, reason string) {
	for _, meta := range metas {
		if meta.RunID == "" {
			continue
		}
		_, _ = p.CancelRunWithResult(rctx, meta, reason)
	}
}

// ErrContextPublishUnsupported is returned when fenced context-bounded publication is attempted
// against an EventPublisher that does not implement ContextEventPublisher (Major #5).
var ErrContextPublishUnsupported = errors.New("event publisher does not support context-bounded publish")

// getPublisher returns the configured EventPublisher safely under p.mu.
func (p *Projector) readPostRaw(rctx request.CTX, postID string) (*model.Post, error) {
	if p.postReader == nil {
		return nil, store.NewErrNotFound("Post", postID)
	}
	if rawReader, ok := p.postReader.(RawPostReader); ok {
		return rawReader.GetPostMasterRaw(rctx, postID)
	}
	return p.postReader.GetPost(rctx, postID)
}

func (p *Projector) getPublisher() EventPublisher {
	p.mu.Lock()
	pub := p.publisher
	p.mu.Unlock()
	return pub
}

// setPublisher swaps the configured EventPublisher safely under p.mu (used by tests).
func (p *Projector) setPublisher(pub EventPublisher) {
	p.mu.Lock()
	p.publisher = pub
	p.mu.Unlock()
}

// PublishThreadUpdated emits the Harness extension agent_thread_updated event scoped to ownerUserID.
func (p *Projector) PublishThreadUpdated(ownerUserID string, thread *model.AgentThread, action string) {
	pub := p.getPublisher()
	if pub == nil || ownerUserID == "" || thread == nil {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentThreadUpdated, "", "", ownerUserID, nil, "")
	evt.Add("thread", thread)
	evt.Add("action", action)
	pub.Publish(evt)
}

// PublishThreadUpdatedContext emits the Harness extension agent_thread_updated event bounded by ctx
// so a saturated WebSocket hub can never block an HTTP approval handler (Major #5).
func (p *Projector) PublishThreadUpdatedContext(ctx context.Context, ownerUserID string, thread *model.AgentThread, action string) error {
	if p.getPublisher() == nil || ownerUserID == "" || thread == nil {
		return nil
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentThreadUpdated, "", "", ownerUserID, nil, "")
	evt.Add("thread", thread)
	evt.Add("action", action)
	return p.publishEventContext(ctx, evt)
}

// PublishConversationUpdatedContext emits the conversation-level resync event bounded by ctx
// so a still-stalled WebSocket hub cannot hang the caller's HTTP response (CodeRabbit #4874552572).
func (p *Projector) PublishConversationUpdatedContext(ctx context.Context, ownerUserID, conversationID string) error {
	if p.getPublisher() == nil || ownerUserID == "" || conversationID == "" {
		return nil
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsConversationUpdated, "", "", ownerUserID, nil, "")
	evt.Add("conversation_id", conversationID)
	return p.publishEventContext(ctx, evt)
}

// PublishConversationUpdated emits the conversation-level resync event so clients refetch full
// thread, run, and runtime-request state (Major #5).
func (p *Projector) PublishConversationUpdated(ownerUserID, conversationID string) {
	pub := p.getPublisher()
	if pub == nil || ownerUserID == "" || conversationID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsConversationUpdated, "", "", ownerUserID, nil, "")
	evt.Add("conversation_id", conversationID)
	pub.Publish(evt)
}

func (p *Projector) publishEventContext(ctx context.Context, evt *model.WebSocketEvent) error {
	pub := p.getPublisher()
	if pub == nil || evt == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if ctxPub, ok := pub.(ContextEventPublisher); ok {
		return ctxPub.PublishWithContext(ctx, evt)
	}
	// Never fall back to unbounded synchronous Publish or spawn a detached goroutine while holding
	// fenced SQL row locks; require ContextEventPublisher so callers trigger post-fence resync (Major #5).
	return ErrContextPublishUnsupported
}

func (p *Projector) publishPostUpdate(ownerUserID string, data map[string]any) {
	pub := p.getPublisher()
	if pub == nil || ownerUserID == "" {
		return
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsPostUpdate, "", "", ownerUserID, nil, "")
	for k, v := range data {
		evt.Add(k, v)
	}
	pub.Publish(evt)
}

func (p *Projector) publishPostUpdateContext(ctx context.Context, ownerUserID string, data map[string]any) error {
	if p.publisher == nil || ownerUserID == "" {
		return nil
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsPostUpdate, "", "", ownerUserID, nil, "")
	for k, v := range data {
		evt.Add(k, v)
	}
	return p.publishEventContext(ctx, evt)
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

func (p *Projector) publishToolCallStatusContext(ctx context.Context, ownerUserID string, data map[string]any) error {
	if p.publisher == nil || ownerUserID == "" {
		return nil
	}
	evt := model.NewWebSocketEvent(model.WebsocketEventAgentsToolCallStatusUpdated, "", "", ownerUserID, nil, "")
	for k, v := range data {
		evt.Add(k, v)
	}
	return p.publishEventContext(ctx, evt)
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

		items := itemsByRun[run.Id]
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
