// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

const defaultPostCheckpointInterval = 2500 * time.Millisecond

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
	ID              string                    `json:"id"`
	Header          string                    `json:"header,omitempty"`
	Question        string                    `json:"question"`
	Options         []UserInputQuestionOption `json:"options,omitempty"`
	MultiSelect     bool                      `json:"multi_select,omitempty"`
	MultiSelectAlt  bool                      `json:"multiSelect,omitempty"`
	IsOther         *bool                     `json:"isOther,omitempty"`
	AllowFreeForm   *bool                     `json:"allow_free_form,omitempty"`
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

type runStreamState struct {
	meta             RunProjectionMeta
	text             strings.Builder
	reasoning        strings.Builder
	reasoningSig     string
	toolCalls        []AgentsToolCall
	toolCallIdx      map[string]int
	annotations      []AgentsAnnotation
	lastCheckpointAt time.Time

	// postMu serializes all UpdateResponsePost writes for this run so a periodic checkpoint
	// can never overwrite a finalized post.
	postMu    sync.Mutex
	finalized bool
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
			toolCallIdx:      make(map[string]int),
			lastCheckpointAt: p.nowFn(),
		}
		p.streams[meta.RunID] = st
	}
	return st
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
	p.getOrCreateLocked(meta)
	p.mu.Unlock()

	payload := map[string]any{
		"post_id": meta.ResponsePostID,
		"control": "start",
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
	summary := st.reasoning.String()
	p.mu.Unlock()

	p.publishPostUpdate(meta.OwnerUserID, map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "reasoning_summary",
		"reasoning": summary,
	})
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
	p.mu.Unlock()

	p.publishPostUpdate(meta.OwnerUserID, map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "reasoning_summary_done",
		"reasoning": finalSummary,
	})
}

func (p *Projector) HandleTextDelta(rctx request.CTX, meta RunProjectionMeta, delta string) {
	now := p.nowFn()
	var shouldCheckpoint bool
	var fullText string

	p.mu.Lock()
	st := p.getOrCreateLocked(meta)
	st.text.WriteString(delta)
	fullText = st.text.String()
	if now.Sub(st.lastCheckpointAt) >= p.checkpointInterval {
		st.lastCheckpointAt = now
		shouldCheckpoint = true
	}
	p.mu.Unlock()

	p.publishPostUpdate(meta.OwnerUserID, map[string]any{
		"post_id": meta.ResponsePostID,
		"next":    fullText,
	})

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
		tc := turnItemToToolCall(item)
		p.mu.Lock()
		st := p.getOrCreateLocked(meta)
		upsertToolCallLocked(st, tc)
		toolCallsJSON, _ := json.Marshal(st.toolCalls)
		p.mu.Unlock()

		payload := map[string]any{
			"post_id":   meta.ResponsePostID,
			"control":   "tool_call",
			"tool_call": string(toolCallsJSON),
		}
		p.publishPostUpdate(meta.OwnerUserID, payload)
		p.publishToolCallStatus(meta.OwnerUserID, payload)

	case model.AgentTurnItemKindAnnotation:
		ann := turnItemToAnnotation(item)
		p.mu.Lock()
		st := p.getOrCreateLocked(meta)
		ann.Index = len(st.annotations) + 1
		st.annotations = append(st.annotations, ann)
		annJSON, _ := json.Marshal(st.annotations)
		p.mu.Unlock()

		p.publishPostUpdate(meta.OwnerUserID, map[string]any{
			"post_id":     meta.ResponsePostID,
			"control":     "annotations",
			"annotations": string(annJSON),
		})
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
	for _, tc := range tcs {
		upsertToolCallLocked(st, tc)
	}
	toolCallsJSON, _ := json.Marshal(st.toolCalls)
	p.mu.Unlock()

	p.publishToolCallStatus(meta.OwnerUserID, map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "tool_call",
		"tool_call": string(toolCallsJSON),
	})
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
	for _, tc := range tcs {
		upsertToolCallLocked(st, tc)
	}
	toolCallsJSON, _ := json.Marshal(st.toolCalls)
	p.mu.Unlock()

	p.publishToolCallStatus(meta.OwnerUserID, map[string]any{
		"post_id":   meta.ResponsePostID,
		"control":   "tool_call",
		"tool_call": string(toolCallsJSON),
	})

	p.publishPostUpdate(meta.OwnerUserID, map[string]any{
		"post_id": meta.ResponsePostID,
		"control": "continue",
	})
}

// HandleRunTerminal finalizes the assistant post in Postgres, emits end/cancel WS events,
// and drops in-memory stream state for the run.
func (p *Projector) HandleRunTerminal(
	rctx request.CTX,
	meta RunProjectionMeta,
	status model.AgentRunStatus,
	finalTextFallback string,
	safeErrorMessage string,
) (string, error) {
	fullText, err := p.PersistRunTerminal(rctx, meta, status, finalTextFallback, safeErrorMessage)
	if err != nil {
		return "", err
	}
	p.PublishRunTerminal(meta, status, fullText)
	return fullText, nil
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
	p.mu.Unlock()

	if fullText == "" && finalTextFallback != "" {
		fullText = finalTextFallback
	}
	if fullText == "" && status == model.AgentRunStatusFailed && safeErrorMessage != "" {
		fullText = safeErrorMessage
	}

	props := model.StringInterface{
		"harness_status": string(status),
	}
	if status == model.AgentRunStatusFailed && safeErrorMessage != "" {
		props["agent_error"] = safeErrorMessage
	}
	if reasoning != "" {
		props["reasoning_summary"] = reasoning
	}
	if len(toolCalls) > 0 {
		if raw, err := json.Marshal(toolCalls); err == nil {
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
	p.mu.Lock()
	st, ok := p.streams[meta.RunID]
	p.mu.Unlock()

	if ok {
		st.postMu.Lock()
		st.finalized = true
		p.mu.Lock()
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
				tc := turnItemToToolCall(item)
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
		Name        string `json:"name"`
		Description string `json:"description"`
		Arguments   any    `json:"arguments"`
		Input       any    `json:"input"`
		Command     string `json:"command"`
		Result      string `json:"result"`
		Output      string `json:"output"`
		Stdout      string `json:"stdout"`
	}
	_ = json.Unmarshal(item.Payload, &payload)

	id := item.NativeItemId
	if id == "" {
		id = item.Id
	}
	name := payload.Name
	if name == "" {
		name = item.Title
	}
	if name == "" {
		name = string(item.Kind)
	}
	args := payload.Arguments
	if args == nil {
		args = payload.Input
	}
	if args == nil && payload.Command != "" {
		args = map[string]any{"command": payload.Command}
	}
	res := payload.Result
	if res == "" {
		res = payload.Output
	}
	if res == "" {
		res = payload.Stdout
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
		Name          string                    `json:"name"`
		Tool          string                    `json:"tool"`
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
	name := payload.Name
	if name == "" {
		name = payload.Tool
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

			out = append(out, AgentsToolCall{
				ID:              tcID,
				Name:            name,
				Description:     qDesc,
				Arguments:       args,
				Result:          resultStr,
				Status:          qStatus,
				UserInteraction: "select",
			})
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

	return []AgentsToolCall{{
		ID:              baseID,
		Name:            name,
		Description:     desc,
		Arguments:       args,
		Result:          resultStr,
		Status:          requestStatusToToolCallStatus(req.Status),
		UserInteraction: userInteraction,
	}}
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
