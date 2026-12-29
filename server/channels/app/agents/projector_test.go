// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

type recordedPostUpdate struct {
	PostID  string
	Message string
	Props   model.StringInterface
	Final   bool
}

type fakePostUpdater struct {
	mu      sync.Mutex
	updates []recordedPostUpdate
	nextErr error
}

func (f *fakePostUpdater) UpdateResponsePost(_ request.CTX, postID string, message string, props model.StringInterface, final bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.nextErr != nil {
		err := f.nextErr
		f.nextErr = nil
		return err
	}
	cpProps := model.StringInterface{}
	for k, v := range props {
		cpProps[k] = v
	}
	f.updates = append(f.updates, recordedPostUpdate{
		PostID:  postID,
		Message: message,
		Props:   cpProps,
		Final:   final,
	})
	return nil
}

func (f *fakePostUpdater) Updates() []recordedPostUpdate {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]recordedPostUpdate, len(f.updates))
	copy(out, f.updates)
	return out
}

func TestProjectorStreamingCheckpointsAndWSEvents(t *testing.T) {
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	now := time.Unix(1700000000, 0)
	proj := NewProjector(ProjectorConfig{
		Publisher:          pub,
		PostUpdater:        posts,
		CheckpointInterval: 2 * time.Second,
		Now:                func() time.Time { return now },
	})

	ownerID := model.NewId()
	threadID := model.NewId()
	runID := model.NewId()
	postID := model.NewId()

	meta := RunProjectionMeta{
		RunID:          runID,
		ThreadID:       threadID,
		OwnerUserID:    ownerID,
		ResponsePostID: postID,
	}

	// 1. run.started -> control: start, zero DB post updates.
	proj.HandleRunStarted(meta)
	assert.Empty(t, posts.Updates())

	// 2. reasoning.delta & reasoning.done.
	proj.HandleReasoningDelta(meta, "Thinking about ")
	proj.HandleReasoningDelta(meta, "the answer.")
	proj.HandleReasoningDone(meta, "Thinking about the answer.", "sig-1")

	// 3. Multiple rapid text.delta chunks within checkpointInterval -> NO UpdatePost yet!
	proj.HandleTextDelta(rctx, meta, "Hello ")
	proj.HandleTextDelta(rctx, meta, "world")
	assert.Empty(t, posts.Updates(), "must not UPDATE Posts on every text chunk")

	// 4. Advance clock past checkpointInterval -> next text.delta triggers ONE checkpoint UpdatePost.
	now = now.Add(3 * time.Second)
	proj.HandleTextDelta(rctx, meta, "!")
	require.Len(t, posts.Updates(), 1)
	assert.Equal(t, postID, posts.Updates()[0].PostID)
	assert.Equal(t, "Hello world!", posts.Updates()[0].Message)
	assert.False(t, posts.Updates()[0].Final)

	// 5. item.upsert (tool_call) -> emits custom_mattermost-ai_tool_call_status_updated with PostUpdateWebsocketMessage shape.
	toolItem := &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        runID,
		Ordinal:      1,
		NativeItemId: "call_1",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "read_file",
		Payload:      json.RawMessage(`{"name":"read_file","arguments":{"path":"README.md"},"result":"ok"}`),
	}
	proj.HandleItemUpsert(meta, toolItem)

	// 6. request.opened & resolved.
	req := &model.AgentRuntimeRequest{
		Id:              model.NewId(),
		RunId:           runID,
		AgentThreadId:   threadID,
		NativeRequestId: "req_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload:         json.RawMessage(`{"name":"bash","arguments":{"cmd":"go test"}}`),
	}
	proj.HandleRequestOpened(meta, req)

	reqResolved := req.Clone()
	reqResolved.Status = model.AgentRuntimeRequestStatusApproved
	proj.HandleRequestResolved(meta, reqResolved)

	// 7. run.completed -> final UpdatePost error must propagate (withholding ACK), then retry succeeds.
	posts.nextErr = assert.AnError
	_, termErr := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "", "")
	require.Error(t, termErr)

	finalMsg, termErr := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "", "")
	require.NoError(t, termErr)
	assert.Equal(t, "Hello world!", finalMsg)

	updates := posts.Updates()
	require.Len(t, updates, 2)
	finalUpd := updates[1]
	assert.True(t, finalUpd.Final)
	assert.Equal(t, "Hello world!", finalUpd.Message)
	assert.Equal(t, string(model.AgentRunStatusCompleted), finalUpd.Props["harness_status"])
	assert.Equal(t, "Thinking about the answer.", finalUpd.Props["reasoning_summary"])
	assert.NotEmpty(t, finalUpd.Props["tool_calls"])

	// Inspect published WS events.
	events := pub.Events()
	var controls []string
	var sawToolStatusWireShape bool
	var sawReqOpened, sawReqResolved, sawConvUpdated bool

	for _, ev := range events {
		assert.Equal(t, ownerID, ev.UserID, "all agent WS events must be scoped to owner_user_id")
		switch ev.Event.EventType() {
		case model.WebsocketEventAgentsPostUpdate:
			ctrl, _ := ev.Event.GetData()["control"].(string)
			if ctrl != "" {
				controls = append(controls, ctrl)
			}
		case model.WebsocketEventAgentsToolCallStatusUpdated:
			data := ev.Event.GetData()
			if data["post_id"] == postID && data["control"] == "tool_call" {
				if tcStr, ok := data["tool_call"].(string); ok && stringsContains(tcStr, "read_file") {
					sawToolStatusWireShape = true
				}
			}
		case model.WebsocketEventAgentRuntimeRequestOpened:
			sawReqOpened = true
		case model.WebsocketEventAgentRuntimeRequestResolved:
			sawReqResolved = true
		case model.WebsocketEventAgentsConversationUpdated:
			assert.Equal(t, threadID, ev.Event.GetData()["conversation_id"])
			sawConvUpdated = true
		}
	}

	assert.Contains(t, controls, "start")
	assert.Contains(t, controls, "reasoning_summary")
	assert.Contains(t, controls, "reasoning_summary_done")
	assert.Contains(t, controls, "tool_call")
	assert.Contains(t, controls, "continue")
	assert.Contains(t, controls, "end")
	assert.True(t, sawToolStatusWireShape, "custom_mattermost-ai_tool_call_status_updated must use PostUpdateWebsocketMessage wire shape")
	assert.True(t, sawReqOpened)
	assert.True(t, sawReqResolved)
	assert.True(t, sawConvUpdated)
}

func stringsContains(s, sub string) bool {
	return len(sub) == 0 || (len(s) >= len(sub) && indexOf(s, sub) >= 0)
}

func indexOf(s, sub string) int {
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return i
		}
	}
	return -1
}

func TestBuildConversationResponse(t *testing.T) {
	ownerID := model.NewId()
	botID := model.NewId()
	channelID := model.NewId()
	rootPostID := model.NewId()
	triggerPostID := model.NewId()
	respPostID := model.NewId()
	threadID := model.NewId()
	runID := model.NewId()

	thread := &model.AgentThread{
		Id:          threadID,
		OwnerUserId: ownerID,
		ChannelId:   channelID,
		RootPostId:  rootPostID,
		BotUserId:   botID,
		Title:       "Investigate build failure",
		DriverKind:  model.AgentDriverCodex,
	}

	runs := []*model.AgentRun{
		{
			Id:             runID,
			AgentThreadId:  threadID,
			TriggerPostId:  triggerPostID,
			ResponsePostId: respPostID,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusWaitingApproval,
			Usage:          model.AgentTokenUsage{InputTokens: 120, OutputTokens: 45},
			CreateAt:       1000,
		},
	}

	itemsByRun := map[string][]*model.AgentTurnItem{
		runID: {
			{
				Id:           model.NewId(),
				RunId:        runID,
				Ordinal:      1,
				NativeItemId: "reason_1",
				Kind:         model.AgentTurnItemKindReasoning,
				Status:       model.AgentTurnItemStatusCompleted,
				Payload:      json.RawMessage(`{"text":"Checking test logs","signature":"sig-abc"}`),
			},
			{
				Id:           model.NewId(),
				RunId:        runID,
				Ordinal:      2,
				NativeItemId: "tool_1",
				Kind:         model.AgentTurnItemKindToolCall,
				Status:       model.AgentTurnItemStatusCompleted,
				Title:        "read_file",
				Payload:      json.RawMessage(`{"name":"read_file","arguments":{"path":"Makefile"},"result":"all: test"}`),
			},
			{
				Id:           model.NewId(),
				RunId:        runID,
				Ordinal:      3,
				NativeItemId: "ann_1",
				Kind:         model.AgentTurnItemKindAnnotation,
				Status:       model.AgentTurnItemStatusCompleted,
				Payload:      json.RawMessage(`{"type":"url_citation","url":"https://example.com/docs","title":"Docs","start_index":0,"end_index":4}`),
			},
			{
				Id:           model.NewId(),
				RunId:        runID,
				Ordinal:      4,
				NativeItemId: "text_1",
				Kind:         model.AgentTurnItemKindText,
				Status:       model.AgentTurnItemStatusCompleted,
				Payload:      json.RawMessage(`{"text":"Here is what I found."}`),
			},
		},
	}

	requestsByRun := map[string][]*model.AgentRuntimeRequest{
		runID: {
			{
				Id:              model.NewId(),
				RunId:           runID,
				AgentThreadId:   threadID,
				NativeRequestId: "req_bash",
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{"name":"bash","arguments":{"cmd":"rm -rf tmp"}}`),
			},
		},
	}

	postMessages := map[string]string{
		triggerPostID: "Why did CI fail?",
		respPostID:    "Here is what I found.",
	}

	resp := BuildConversationResponse(thread, runs, itemsByRun, requestsByRun, postMessages)
	require.NotNil(t, resp)
	assert.Equal(t, threadID, resp.ID)
	assert.Equal(t, ownerID, resp.UserID)
	assert.Equal(t, botID, resp.BotID)
	assert.Equal(t, channelID, resp.ChannelID)
	assert.Equal(t, rootPostID, resp.RootPostID)
	assert.Equal(t, "Investigate build failure", resp.Title)

	// Turns: user + assistant + tool_result
	require.Len(t, resp.Turns, 3)
	assert.Equal(t, "user", resp.Turns[0].Role)
	assert.Equal(t, triggerPostID, resp.Turns[0].PostID)

	assistantTurn := resp.Turns[1]
	assert.Equal(t, "assistant", assistantTurn.Role)
	assert.Equal(t, respPostID, assistantTurn.PostID)
	assert.Equal(t, "call", assistantTurn.ApprovalState, "pending approval request must set approval_state=call")
	assert.Equal(t, int64(120), assistantTurn.TokensIn)
	assert.Equal(t, int64(45), assistantTurn.TokensOut)

	// Rounds projection
	require.Len(t, resp.Rounds, 1)
	round := resp.Rounds[0]
	assert.Equal(t, "Here is what I found.", round.Text)
	assert.Equal(t, "Checking test logs", round.Reasoning.Summary)
	assert.Equal(t, "sig-abc", round.Reasoning.Signature)
	require.Len(t, round.Annotations, 1)
	assert.Equal(t, "https://example.com/docs", round.Annotations[0].URL)
	require.Len(t, round.ToolCalls, 2)
	assert.Equal(t, "read_file", round.ToolCalls[0].Name)
	assert.Equal(t, ToolCallStatusSuccess, round.ToolCalls[0].Status)
	assert.Equal(t, "all: test", round.ToolCalls[0].Result)
	assert.Equal(t, "bash", round.ToolCalls[1].Name)
	assert.Equal(t, ToolCallStatusPending, round.ToolCalls[1].Status)
}

func TestProjectorUserInputQuestionCardTranslation(t *testing.T) {
	req := &model.AgentRuntimeRequest{
		Id:              model.NewId(),
		RunId:           model.NewId(),
		AgentThreadId:   model.NewId(),
		NativeRequestId: "q_req_1",
		Kind:            model.AgentRuntimeRequestKindUserInput,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload: json.RawMessage(`{
			"questions": [
				{
					"id": "env_choice",
					"header": "Target Environment",
					"question": "Which environment should I deploy to?",
					"options": [
						{"label": "staging", "description": "Staging cluster"},
						{"label": "production", "description": "Production cluster"}
					],
					"isOther": true
				}
			]
		}`),
	}

	tc := runtimeRequestToToolCall(req)
	assert.Equal(t, "q_req_1", tc.ID)
	assert.Equal(t, "AskUserQuestion", tc.Name)
	assert.Equal(t, "select", tc.UserInteraction)

	args, ok := tc.Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Which environment should I deploy to?", args["question"])
	assert.Equal(t, true, args["allow_free_form"])
	opts, ok := args["options"].([]map[string]any)
	require.True(t, ok)
	require.Len(t, opts, 2)
	assert.Equal(t, "staging", opts[0]["label"])

	// Answered state populates Mobile parseAnswerFromResult JSON.
	answered := req.Clone()
	answered.Status = model.AgentRuntimeRequestStatusAnswered
	answered.Response = buildRunnerUserInputResponse(req.Payload, ToolAnswerInput{
		Selected: []string{"staging"},
		Custom:   "with canary",
	})
	tcAnswered := runtimeRequestToToolCall(answered)
	assert.Equal(t, ToolCallStatusSuccess, tcAnswered.Status)
	assert.Contains(t, tcAnswered.Result, `"staging"`)
	assert.Contains(t, tcAnswered.Result, `"with canary"`)

	// Verify Codex answers keyed by question.id were produced in response JSON.
	var decoded struct {
		Answers map[string]struct {
			Answers []string `json:"answers"`
		} `json:"answers"`
	}
	require.NoError(t, json.Unmarshal(answered.Response, &decoded))
	assert.Equal(t, []string{"staging", "with canary"}, decoded.Answers["env_choice"].Answers)
}

func TestProjectorMultiQuestionUserInputPerQuestionMapping(t *testing.T) {
	req := &model.AgentRuntimeRequest{
		Id:              model.NewId(),
		RunId:           model.NewId(),
		AgentThreadId:   model.NewId(),
		NativeRequestId: "multi_q_1",
		Kind:            model.AgentRuntimeRequestKindUserInput,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload: json.RawMessage(`{
			"questions": [
				{
					"id": "q_env",
					"question": "Target environment?",
					"options": [{"label": "staging"}, {"label": "prod"}]
				},
				{
					"id": "q_region",
					"question": "Target region?",
					"options": [{"label": "us-east"}, {"label": "eu-west"}]
				}
			]
		}`),
	}

	calls := runtimeRequestToToolCalls(req)
	require.Len(t, calls, 2, "multi-question user_input must project one Mobile ToolCall per question")
	assert.Equal(t, "multi_q_1:q_env", calls[0].ID)
	assert.Equal(t, "multi_q_1:q_region", calls[1].ID)
	assert.Equal(t, "select", calls[0].UserInteraction)
	assert.Equal(t, "select", calls[1].UserInteraction)

	args0, ok := calls[0].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Target environment?", args0["question"])
	args1, ok := calls[1].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Target region?", args1["question"])

	// Answering ONLY q_env must populate ONLY answers["q_env"] and NEVER duplicate onto q_region!
	partialRaw, matched := buildRunnerUserInputResponseFromMap(req.Payload, req.NativeRequestId, req.Id, map[string]ToolAnswerInput{
		"multi_q_1:q_env": {Selected: []string{"staging"}},
	})
	require.True(t, matched)
	var decodedPartial struct {
		Answers map[string]struct {
			Answers []string `json:"answers"`
		} `json:"answers"`
	}
	require.NoError(t, json.Unmarshal(partialRaw, &decodedPartial))
	require.Contains(t, decodedPartial.Answers, "q_env")
	assert.Equal(t, []string{"staging"}, decodedPartial.Answers["q_env"].Answers)
	assert.NotContains(t, decodedPartial.Answers, "q_region", "unanswered q_region must NEVER copy q_env answer")

	// Answering BOTH questions maps each strictly to its own question.id.
	bothRaw, matched := buildRunnerUserInputResponseFromMap(req.Payload, req.NativeRequestId, req.Id, map[string]ToolAnswerInput{
		"multi_q_1:q_env":    {Selected: []string{"prod"}},
		"multi_q_1:q_region": {Selected: []string{"eu-west"}, Custom: "frankfurt"},
	})
	require.True(t, matched)
	var decodedBoth struct {
		Answers map[string]struct {
			Answers []string `json:"answers"`
		} `json:"answers"`
	}
	require.NoError(t, json.Unmarshal(bothRaw, &decodedBoth))
	assert.Equal(t, []string{"prod"}, decodedBoth.Answers["q_env"].Answers)
	assert.Equal(t, []string{"eu-west", "frankfurt"}, decodedBoth.Answers["q_region"].Answers)

	// Answered projection reflects each question's own Result independently.
	answered := req.Clone()
	answered.Status = model.AgentRuntimeRequestStatusAnswered
	answered.Response = bothRaw
	answeredCalls := runtimeRequestToToolCalls(answered)
	require.Len(t, answeredCalls, 2)
	assert.Contains(t, answeredCalls[0].Result, "prod")
	assert.NotContains(t, answeredCalls[0].Result, "eu-west")
	assert.Contains(t, answeredCalls[1].Result, "eu-west")
	assert.NotContains(t, answeredCalls[1].Result, "prod")

	// Verify free-form text ("frankfurt") is placed in `custom` (NOT `selected`!).
	var q1Res struct {
		Selected []string `json:"selected"`
		Custom   string   `json:"custom"`
	}
	require.NoError(t, json.Unmarshal([]byte(answeredCalls[1].Result), &q1Res))
	assert.Equal(t, []string{"eu-west"}, q1Res.Selected)
	assert.Equal(t, "frankfurt", q1Res.Custom)

	// Partial answer (q_env answered with free-form ONLY, q_region skipped) ->
	// q_env gets Success with custom text in `custom` and empty `selected`,
	// q_region gets ToolCallStatusRejected (skipped) and empty result!
	skipped := req.Clone()
	skipped.Status = model.AgentRuntimeRequestStatusAnswered
	skipped.Response, _ = buildRunnerUserInputResponseFromMap(req.Payload, req.NativeRequestId, req.Id, map[string]ToolAnswerInput{
		"multi_q_1:q_env": {Custom: "custom-sandbox-env"},
	})
	skippedCalls := runtimeRequestToToolCalls(skipped)
	require.Len(t, skippedCalls, 2)
	assert.Equal(t, ToolCallStatusSuccess, skippedCalls[0].Status)
	var q0Res struct {
		Selected []string `json:"selected"`
		Custom   string   `json:"custom"`
	}
	require.NoError(t, json.Unmarshal([]byte(skippedCalls[0].Result), &q0Res))
	assert.Empty(t, q0Res.Selected, "free-form answer must not be duplicated into selected")
	assert.Equal(t, "custom-sandbox-env", q0Res.Custom)

	assert.Equal(t, ToolCallStatusRejected, skippedCalls[1].Status, "skipped question in closed request must have ToolCallStatusRejected")
	assert.Empty(t, skippedCalls[1].Result)

	// Two-question submission using canonical {answers: {id: {answers: [...]}}} AND legacy {selected, custom} shapes
	// must both reload as ToolCallStatusSuccess (never falsely Rejected).
	drawerAnswered := req.Clone()
	drawerAnswered.Status = model.AgentRuntimeRequestStatusAnswered
	drawerAnswered.Response = json.RawMessage(`{
		"answers": {
			"q_env": {"answers": ["prod"]},
			"q_region": {"answers": ["eu-west", "frankfurt"]}
		}
	}`)
	drawerCalls := runtimeRequestToToolCalls(drawerAnswered)
	require.Len(t, drawerCalls, 2)
	assert.Equal(t, ToolCallStatusSuccess, drawerCalls[0].Status)
	assert.Equal(t, ToolCallStatusSuccess, drawerCalls[1].Status)

	legacyAnswered := req.Clone()
	legacyAnswered.Status = model.AgentRuntimeRequestStatusAnswered
	legacyAnswered.Response = json.RawMessage(`{
		"answers": {
			"q_env": {"selected": ["staging"]},
			"q_region": {"selected": ["us-east"], "custom": "virginia"}
		}
	}`)
	legacyCalls := runtimeRequestToToolCalls(legacyAnswered)
	require.Len(t, legacyCalls, 2)
	assert.Equal(t, ToolCallStatusSuccess, legacyCalls[0].Status)
	assert.Equal(t, ToolCallStatusSuccess, legacyCalls[1].Status)
}

func TestProjectorIncrementalDeltasSeqAndStreamSnapshot(t *testing.T) {
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	now := time.Unix(1700000000, 0)
	proj := NewProjector(ProjectorConfig{
		Publisher:          pub,
		PostUpdater:        posts,
		CheckpointInterval: 10 * time.Second,
		Now:                func() time.Time { return now },
	})

	meta := RunProjectionMeta{
		RunID:          model.NewId(),
		ThreadID:       model.NewId(),
		OwnerUserID:    model.NewId(),
		ResponsePostID: model.NewId(),
	}

	// Unknown run returns false.
	snap, ok := proj.GetRunStreamSnapshot(meta.RunID)
	assert.False(t, ok)
	assert.Nil(t, snap)

	proj.HandleRunStarted(meta)
	proj.HandleReasoningDelta(meta, "Step 1: ")
	proj.HandleReasoningDelta(meta, "check Q3 budget.")
	proj.HandleTextDelta(rctx, meta, "Hello ")
	proj.HandleTextDelta(rctx, meta, "world")

	toolItem := &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      1,
		NativeItemId: "call_budget",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "read_file",
		Payload:      json.RawMessage(`{"name":"read_file","arguments":{"path":"Q3_Budget.xlsx"},"result":"ok"}`),
	}
	proj.HandleItemUpsert(meta, toolItem)

	// Mid-stream snapshot reflects accumulated state, work log, and monotonic seq.
	snap, ok = proj.GetRunStreamSnapshot(meta.RunID)
	require.True(t, ok)
	require.NotNil(t, snap)
	assert.Equal(t, meta.RunID, snap.RunID)
	assert.Equal(t, meta.ThreadID, snap.ThreadID)
	assert.Equal(t, meta.ResponsePostID, snap.PostID)
	assert.Equal(t, int64(6), snap.Seq)
	assert.Equal(t, "Hello world", snap.FullText)
	assert.Equal(t, "Step 1: check Q3 budget.", snap.ReasoningText)
	assert.Equal(t, model.AgentRunStatusRunning, snap.Status)
	assert.True(t, snap.IsStreaming)
	require.Len(t, snap.WorkLogEntries, 1)
	assert.Equal(t, "call_budget", snap.WorkLogEntries[0].ID)
	assert.Equal(t, "read_file", snap.WorkLogEntries[0].Name)

	// Request opened transitions snapshot status to waiting_approval.
	req := &model.AgentRuntimeRequest{
		Id:              model.NewId(),
		RunId:           meta.RunID,
		AgentThreadId:   meta.ThreadID,
		NativeRequestId: "req_approve",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload:         json.RawMessage(`{"name":"bash","arguments":{"command":"ls"}}`),
	}
	proj.HandleRequestOpened(meta, req)
	snap, ok = proj.GetRunStreamSnapshot(meta.RunID)
	require.True(t, ok)
	assert.Equal(t, model.AgentRunStatusWaitingApproval, snap.Status)
	assert.Equal(t, int64(7), snap.Seq)

	// Verify text and reasoning deltas emit BOTH backward-compatible cumulative fields (`next`, `reasoning`)
	// AND incremental delta fields (`delta`, `reasoning_delta`) + monotonic `seq`.
	var prevSeq int64
	var textDeltas []string
	var textCumulatives []string
	var reasoningDeltas []string
	var reasoningCumulatives []string
	for _, ev := range pub.Events() {
		if ev.Event.EventType() != model.WebsocketEventAgentsPostUpdate {
			continue
		}
		data := ev.Event.GetData()
		seqVal, hasSeq := data["seq"].(int64)
		require.True(t, hasSeq, "post_update event must include seq")
		assert.Greater(t, seqVal, prevSeq, "seq must strictly increase")
		prevSeq = seqVal
		if delta, ok := data["delta"].(string); ok {
			textDeltas = append(textDeltas, delta)
			nextVal, hasNext := data["next"].(string)
			require.True(t, hasNext, "text delta event must preserve backward-compatible cumulative `next` for shipped mobile/web clients")
			textCumulatives = append(textCumulatives, nextVal)
		}
		if rDelta, ok := data["reasoning_delta"].(string); ok {
			reasoningDeltas = append(reasoningDeltas, rDelta)
			rVal, hasReasoning := data["reasoning"].(string)
			require.True(t, hasReasoning, "reasoning delta event must preserve backward-compatible cumulative `reasoning` for shipped mobile/web clients")
			reasoningCumulatives = append(reasoningCumulatives, rVal)
		}
	}
	assert.Equal(t, []string{"Hello ", "world"}, textDeltas)
	assert.Equal(t, []string{"Hello ", "Hello world"}, textCumulatives)
	assert.Equal(t, []string{"Step 1: ", "check Q3 budget."}, reasoningDeltas)
	assert.Equal(t, []string{"Step 1: ", "Step 1: check Q3 budget."}, reasoningCumulatives)

	// Terminal completion clears the live snapshot.
	_, err := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "", "")
	require.NoError(t, err)
	snap, ok = proj.GetRunStreamSnapshot(meta.RunID)
	assert.False(t, ok)
	assert.Nil(t, snap)
}

func TestProjectorSnapshotConcurrentRace(t *testing.T) {
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	proj := NewProjector(ProjectorConfig{
		Publisher:          pub,
		PostUpdater:        posts,
		CheckpointInterval: time.Nanosecond,
	})

	const iterations = 40
	for iter := 0; iter < iterations; iter++ {
		meta := RunProjectionMeta{
			RunID:          model.NewId(),
			ThreadID:       model.NewId(),
			OwnerUserID:    model.NewId(),
			ResponsePostID: model.NewId(),
		}

		proj.HandleRunStarted(meta)

		var wg sync.WaitGroup
		stopReaders := make(chan struct{})

		// Concurrent snapshot readers racing against deltas, checkpoints, and terminal finalization.
		for r := 0; r < 4; r++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					select {
					case <-stopReaders:
						return
					default:
						snap, ok := proj.GetRunStreamSnapshot(meta.RunID)
						if ok {
							_ = snap.FullText
							_ = snap.Seq
							_ = snap.IsStreaming
						}
					}
				}
			}()
		}

		// Concurrent text & reasoning deltas (triggering post checkpoints).
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				proj.HandleReasoningDelta(meta, "r")
				proj.HandleTextDelta(rctx, meta, "chunk ")
			}
		}()

		// Concurrent terminal finalization.
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "fallback", "")
			assert.NoError(t, err)
		}()

		time.Sleep(time.Millisecond)
		close(stopReaders)
		wg.Wait()

		// Ensure finalized runs never return an active snapshot after completion.
		_, _ = proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "fallback", "")
		snap, ok := proj.GetRunStreamSnapshot(meta.RunID)
		assert.False(t, ok)
		assert.Nil(t, snap)
	}
}

func TestProjectorToolCallProjectionSafety(t *testing.T) {
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	proj := NewProjector(ProjectorConfig{
		Publisher:          pub,
		PostUpdater:        posts,
		CheckpointInterval: time.Hour,
	})

	meta := RunProjectionMeta{
		RunID:          model.NewId(),
		ThreadID:       model.NewId(),
		OwnerUserID:    model.NewId(),
		ResponsePostID: model.NewId(),
	}

	proj.HandleRunStarted(meta)

	// 1. request_secret & bettermost_apply_secret_ref must redact ALL arguments, description, and result.
	secretReqPayload, err := json.Marshal(map[string]any{
		"name":        "mcp__bettermost__request_secret",
		"description": "Private Stripe live key prompt description",
		"arguments": map[string]any{
			"title":       "Enter Stripe Production API Key",
			"description": "Used for billing sync only",
			"placeholder": "sk_live_...",
			"secret_name": "STRIPE_PROD_KEY",
			"secret_ref":  "sec_ref_private_12345",
		},
		"result": `{"secret_ref":"sec_ref_private_12345"}`,
	})
	require.NoError(t, err)
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      1,
		NativeItemId: "call_secret_1",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "request_secret",
		Payload:      secretReqPayload,
	})

	applySecretPayload, err := json.Marshal(map[string]any{
		"name": "bettermost_apply_secret_ref",
		"arguments": map[string]any{
			"secret_ref":  "sec_ref_private_99999",
			"secret_name": "DB_PASSWORD",
		},
		"result": "applied sec_ref_private_99999",
	})
	require.NoError(t, err)
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      2,
		NativeItemId: "call_secret_2",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "bettermost_apply_secret_ref",
		Payload:      applySecretPayload,
	})

	// 2. 1 MiB html_render & html_preview must strip raw html source while keeping safe compact metadata.
	oneMiBHTML := "<!doctype html><html><body>" + strings.Repeat("<div>Q3 Metric Row</div>", 50000) + "</body></html>"
	require.Greater(t, len(oneMiBHTML), 1024*1024)

	htmlRenderPayload, err := json.Marshal(map[string]any{
		"name": "mcp__bettermost__html_render",
		"arguments": map[string]any{
			"title":       "Q3 Revenue Dashboard",
			"width":       960,
			"height":      640,
			"artifact_id": "art_q3_rev_01",
			"html":        oneMiBHTML,
		},
		"result": `{"artifact_id":"art_q3_rev_01"}`,
	})
	require.NoError(t, err)
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      3,
		NativeItemId: "call_html_render",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "html_render",
		Payload:      htmlRenderPayload,
	})

	htmlPreviewPayload, err := json.Marshal(map[string]any{
		"name": "html_preview",
		"arguments": map[string]any{
			"title":  "Draft Chart",
			"height": 420,
			"html":   oneMiBHTML,
		},
	})
	require.NoError(t, err)
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      4,
		NativeItemId: "call_html_preview",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "html_preview",
		Payload:      htmlPreviewPayload,
	})

	// 3. Oversized generic tool arguments must be safely truncated and total projected JSON capped <= 64 KiB.
	hugeGenericPayload, err := json.Marshal(map[string]any{
		"name": "write_file",
		"arguments": map[string]any{
			"file_path": "docs/report.md",
			"content":   strings.Repeat("A", 120*1024),
		},
		"result": strings.Repeat("R", 16*1024),
	})
	require.NoError(t, err)
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        meta.RunID,
		Ordinal:      5,
		NativeItemId: "call_huge_generic",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "write_file",
		Payload:      hugeGenericPayload,
	})

	// Also inspect mid-stream snapshot to ensure work_log_entries and tool_calls are sanitized in memory too.
	snap, ok := proj.GetRunStreamSnapshot(meta.RunID)
	require.True(t, ok)
	snapRaw, err := json.Marshal(snap)
	require.NoError(t, err)
	assert.NotContains(t, string(snapRaw), "STRIPE_PROD_KEY")
	assert.NotContains(t, string(snapRaw), "sec_ref_private")
	assert.NotContains(t, string(snapRaw), "Enter Stripe Production API Key")
	assert.NotContains(t, string(snapRaw), "Q3 Metric Row")

	_, err = proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "Report ready.", "")
	require.NoError(t, err)

	updates := posts.Updates()
	require.Len(t, updates, 1)
	toolCallsProp, ok := updates[0].Props["tool_calls"].(string)
	require.True(t, ok, "final post must persist sanitized tool_calls prop")
	assert.LessOrEqual(t, len(toolCallsProp), maxProjectedToolCallsBytes)

	// No secret prompt fields or secret refs anywhere in persisted post props.
	assert.NotContains(t, toolCallsProp, "Enter Stripe Production API Key")
	assert.NotContains(t, toolCallsProp, "Used for billing sync only")
	assert.NotContains(t, toolCallsProp, "sk_live_")
	assert.NotContains(t, toolCallsProp, "STRIPE_PROD_KEY")
	assert.NotContains(t, toolCallsProp, "DB_PASSWORD")
	assert.NotContains(t, toolCallsProp, "sec_ref_private")

	// No 1 MiB HTML payload in persisted post props.
	assert.NotContains(t, toolCallsProp, "Q3 Metric Row")

	var decoded []AgentsToolCall
	require.NoError(t, json.Unmarshal([]byte(toolCallsProp), &decoded))
	require.Len(t, decoded, 5)

	// Verify request_secret & bettermost_apply_secret_ref args are redacted.
	assert.Equal(t, map[string]any{"redacted": true}, decoded[0].Arguments)
	assert.Empty(t, decoded[0].Description)
	assert.Empty(t, decoded[0].Result)
	assert.Equal(t, map[string]any{"redacted": true}, decoded[1].Arguments)
	assert.Empty(t, decoded[1].Result)

	// Verify html_render kept safe metadata only.
	htmlRenderArgs, ok := decoded[2].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Q3 Revenue Dashboard", htmlRenderArgs["title"])
	assert.Equal(t, float64(960), htmlRenderArgs["width"])
	assert.Equal(t, float64(640), htmlRenderArgs["height"])
	assert.Equal(t, "art_q3_rev_01", htmlRenderArgs["artifact_id"])
	assert.NotContains(t, htmlRenderArgs, "html")

	// Verify html_preview kept safe metadata only.
	htmlPreviewArgs, ok := decoded[3].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Draft Chart", htmlPreviewArgs["title"])
	assert.Equal(t, float64(420), htmlPreviewArgs["height"])
	assert.NotContains(t, htmlPreviewArgs, "html")

	// Verify write_file preserved file_path while truncating huge content.
	genericArgs, ok := decoded[4].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "docs/report.md", genericArgs["file_path"])
	assert.Less(t, len(fmt.Sprint(genericArgs["content"])), 1024)

	// Verify hard 64 KiB cap even across hundreds of tool calls in a single run.
	manyMeta := RunProjectionMeta{
		RunID:          model.NewId(),
		ThreadID:       model.NewId(),
		OwnerUserID:    model.NewId(),
		ResponsePostID: model.NewId(),
	}
	for i := 0; i < 400; i++ {
		p, mErr := json.Marshal(map[string]any{
			"name": fmt.Sprintf("read_file_%03d", i),
			"arguments": map[string]any{
				"path": fmt.Sprintf("workspace/subdir/module_%03d/source_file.go", i),
				"note": strings.Repeat("x", 200),
			},
			"result": strings.Repeat("y", 500),
		})
		require.NoError(t, mErr)
		proj.HandleItemUpsert(manyMeta, &model.AgentTurnItem{
			Id:           model.NewId(),
			RunId:        manyMeta.RunID,
			Ordinal:      i + 1,
			NativeItemId: fmt.Sprintf("many_%03d", i),
			Kind:         model.AgentTurnItemKindToolCall,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        fmt.Sprintf("read_file_%03d", i),
			Payload:      p,
		})
	}
	_, err = proj.HandleRunTerminal(rctx, manyMeta, model.AgentRunStatusCompleted, "Done.", "")
	require.NoError(t, err)
	allUpdates := posts.Updates()
	require.Len(t, allUpdates, 2)
	cappedProp, ok := allUpdates[1].Props["tool_calls"].(string)
	require.True(t, ok)
	assert.LessOrEqual(t, len(cappedProp), maxProjectedToolCallsBytes)
	var cappedDecoded []AgentsToolCall
	require.NoError(t, json.Unmarshal([]byte(cappedProp), &cappedDecoded))
	assert.NotEmpty(t, cappedDecoded)
}

func TestClassifyAgentFailureAndPersistStructuredProps(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

	tests := []struct {
		name           string
		errMsg         string
		wantCode       StructuredAgentErrorCode
		wantAction     StructuredAgentErrorAction
		wantRetryAfter bool
	}{
		{
			name:           "quota exceeded with reset duration",
			errMsg:         "You exceeded your current quota. Plan limit resets in 2 hours.",
			wantCode:       AgentErrorCodeQuotaExceeded,
			wantAction:     AgentRecoveryWaitQuota,
			wantRetryAfter: true,
		},
		{
			name:       "auth expired 401",
			errMsg:     "HTTP 401 Unauthorized: OAuth token expired, please sign in again",
			wantCode:   AgentErrorCodeAuthExpired,
			wantAction: AgentRecoveryReconnectProvider,
		},
		{
			name:       "runner offline",
			errMsg:     "runner disconnected while executing turn",
			wantCode:   AgentErrorCodeRunnerOffline,
			wantAction: AgentRecoveryContactAdmin,
		},
		{
			name:       "timeout",
			errMsg:     "context deadline exceeded (504 gateway timeout)",
			wantCode:   AgentErrorCodeTimeout,
			wantAction: AgentRecoveryRetry,
		},
		{
			name:           "rate limited 429 with retry after",
			errMsg:         "HTTP 429 Too Many Requests: retry after 45 seconds",
			wantCode:       AgentErrorCodeRateLimited,
			wantAction:     AgentRecoveryRetry,
			wantRetryAfter: true,
		},
		{
			name:       "empty response",
			errMsg:     "empty_response",
			wantCode:   AgentErrorCodeEmptyResponse,
			wantAction: AgentRecoveryRetry,
		},
		{
			name:       "generic provider error",
			errMsg:     "upstream model returned malformed stream frame",
			wantCode:   AgentErrorCodeProviderError,
			wantAction: AgentRecoveryRetry,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			classified := ClassifyAgentFailure(tc.errMsg, now)
			require.NotNil(t, classified)
			assert.Equal(t, tc.wantCode, classified.Code)
			assert.Equal(t, tc.wantAction, classified.RecoveryAction)
			assert.NotEmpty(t, classified.Title)
			assert.NotEmpty(t, classified.Description)
			if tc.wantRetryAfter {
				assert.Greater(t, classified.RetryAfterAt, now.UnixMilli())
			} else {
				assert.Zero(t, classified.RetryAfterAt)
			}
		})
	}

	// Verify PersistRunTerminal stores structured failure props on failed posts.
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	proj := NewProjector(ProjectorConfig{
		Publisher:   pub,
		PostUpdater: posts,
		Now:         func() time.Time { return now },
	})
	meta := RunProjectionMeta{
		RunID:          model.NewId(),
		ThreadID:       model.NewId(),
		OwnerUserID:    model.NewId(),
		ResponsePostID: model.NewId(),
	}
	_, err := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusFailed, "", "HTTP 401: invalid api key")
	require.NoError(t, err)

	updates := posts.Updates()
	require.Len(t, updates, 1)
	props := updates[0].Props
	assert.Equal(t, "failed", props["harness_status"])
	assert.Equal(t, "HTTP 401: invalid api key", props["agent_error"])
	assert.Equal(t, string(AgentErrorCodeAuthExpired), props["agent_error_code"])

	structuredMap, ok := props["agent_error_structured"].(map[string]any)
	require.True(t, ok, "agent_error_structured must be persisted as map[string]any")
	assert.Equal(t, string(AgentErrorCodeAuthExpired), structuredMap["code"])
	assert.Equal(t, string(AgentRecoveryReconnectProvider), structuredMap["recovery_action"])
	assert.NotEmpty(t, structuredMap["title"])
	assert.NotEmpty(t, structuredMap["description"])

	// Verify raw runner machine errorCode classifies accurately even when displayMessage is generic.
	genericSafeMsg := sanitizeRunErrorMessage("rate_limited")
	codeCases := []struct {
		rawCode    string
		wantCode   StructuredAgentErrorCode
		wantAction StructuredAgentErrorAction
	}{
		{rawCode: "rate_limited", wantCode: AgentErrorCodeRateLimited, wantAction: AgentRecoveryRetry},
		{rawCode: "quota_exceeded", wantCode: AgentErrorCodeQuotaExceeded, wantAction: AgentRecoveryWaitQuota},
		{rawCode: "auth_expired", wantCode: AgentErrorCodeAuthExpired, wantAction: AgentRecoveryReconnectProvider},
		{rawCode: "empty_response", wantCode: AgentErrorCodeEmptyResponse, wantAction: AgentRecoveryRetry},
	}
	for _, cc := range codeCases {
		t.Run("machine_code_"+cc.rawCode, func(t *testing.T) {
			casePosts := &fakePostUpdater{}
			caseProj := NewProjector(ProjectorConfig{
				Publisher:   pub,
				PostUpdater: casePosts,
				Now:         func() time.Time { return now },
			})
			caseMeta := RunProjectionMeta{
				RunID:          model.NewId(),
				ThreadID:       model.NewId(),
				OwnerUserID:    model.NewId(),
				ResponsePostID: model.NewId(),
			}
			_, termErr := caseProj.HandleRunTerminal(rctx, caseMeta, model.AgentRunStatusFailed, "", genericSafeMsg, cc.rawCode)
			require.NoError(t, termErr)

			caseUpdates := casePosts.Updates()
			require.Len(t, caseUpdates, 1)
			caseProps := caseUpdates[0].Props
			assert.Equal(t, genericSafeMsg, caseProps["agent_error"], "must retain only safe display message in agent_error")
			assert.Equal(t, string(cc.wantCode), caseProps["agent_error_code"])
			sm, ok := caseProps["agent_error_structured"].(map[string]any)
			require.True(t, ok)
			assert.Equal(t, string(cc.wantCode), sm["code"])
			assert.Equal(t, string(cc.wantAction), sm["recovery_action"])
		})
	}
}

func TestProjectorToolCallRedactionForCodexDottedAndOpenCodeToolNames(t *testing.T) {
	// Codex driver emits dotted names like "bettermost.html_render" and "bettermost.request_secret".
	codexSecret := turnItemToToolCall(&model.AgentTurnItem{
		Id:      "i1",
		Kind:    model.AgentTurnItemKindToolCall,
		Title:   "bettermost.request_secret",
		Payload: json.RawMessage(`{"name":"bettermost.request_secret","arguments":{"title":"Stripe Key","description":"Private prompt","secret_name":"STRIPE_KEY"}}`),
	})
	sanitizedSecret := sanitizeToolCallForProjection(codexSecret)
	assert.Equal(t, map[string]any{"redacted": true}, sanitizedSecret.Arguments)
	assert.Empty(t, sanitizedSecret.Description)

	codexHTML := turnItemToToolCall(&model.AgentTurnItem{
		Id:      "i2",
		Kind:    model.AgentTurnItemKindToolCall,
		Title:   "bettermost.html_render",
		Payload: json.RawMessage(`{"name":"bettermost.html_render","arguments":{"title":"Q3 KPI","html":"<div>SECRET_HTML_BODY</div>","height":400}}`),
	})
	sanitizedHTML := sanitizeToolCallForProjection(codexHTML)
	argsMap, ok := sanitizedHTML.Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Q3 KPI", argsMap["title"])
	assert.NotContains(t, argsMap, "html")

	// OpenCode emits canonical tool_name separately from human-readable Title.
	opencodeSecret := turnItemToToolCall(&model.AgentTurnItem{
		Id:      "i3",
		Kind:    model.AgentTurnItemKindToolCall,
		Title:   "Ask user for credentials",
		Payload: json.RawMessage(`{"tool_name":"bettermost/request_secret","arguments":{"title":"CRM Secret","secret_name":"CRM_TOKEN"}}`),
	})
	sanitizedOCSecret := sanitizeToolCallForProjection(opencodeSecret)
	assert.Equal(t, map[string]any{"redacted": true}, sanitizedOCSecret.Arguments)

	opencodeHTML := turnItemToToolCall(&model.AgentTurnItem{
		Id:      "i4",
		Kind:    model.AgentTurnItemKindToolCall,
		Title:   "Publish KPI Report",
		Payload: json.RawMessage(`{"tool_name":"bettermost:html_render","arguments":{"title":"Sales Deck","html":"<h1>RAW</h1>"}}`),
	})
	sanitizedOCHTML := sanitizeToolCallForProjection(opencodeHTML)
	ocArgsMap, ok := sanitizedOCHTML.Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Sales Deck", ocArgsMap["title"])
	assert.NotContains(t, ocArgsMap, "html")
}

func TestProjectorApprovalRedactionForToolNameAndConversationMerge(t *testing.T) {
	// Claude and OpenCode emit approval requests with the canonical name in payload.tool_name.
	secretReq := &model.AgentRuntimeRequest{
		Id:              "req_secret_1",
		NativeRequestId: "nat_secret_1",
		RunId:           "run_appr_1",
		AgentThreadId:   "th_appr_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload: json.RawMessage(`{
			"tool_name": "bettermost.request_secret",
			"description": "Private secret prompt instructions",
			"input": {"title": "Prod DB Password", "description": "Sensitive hint", "secret_name": "PROD_DB_PASS"}
		}`),
	}
	htmlReq := &model.AgentRuntimeRequest{
		Id:              "req_html_1",
		NativeRequestId: "nat_html_1",
		RunId:           "run_appr_1",
		AgentThreadId:   "th_appr_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload: json.RawMessage(`{
			"tool_name": "mcp__bettermost__html_render",
			"arguments": {"title": "Exec Dashboard", "html": "<div>TOP_SECRET_HTML_PAYLOAD</div>", "height": 480}
		}`),
	}

	// 1. Live projection path (runtimeRequestToToolCalls) MUST recognize tool_name and redact.
	secretCalls := runtimeRequestToToolCalls(secretReq)
	require.Len(t, secretCalls, 1)
	assert.Equal(t, "bettermost.request_secret", secretCalls[0].Name)
	assert.Equal(t, map[string]any{"redacted": true}, secretCalls[0].Arguments)
	assert.Empty(t, secretCalls[0].Description)

	htmlCalls := runtimeRequestToToolCalls(htmlReq)
	require.Len(t, htmlCalls, 1)
	assert.Equal(t, "mcp__bettermost__html_render", htmlCalls[0].Name)
	htmlArgs, ok := htmlCalls[0].Arguments.(map[string]any)
	require.True(t, ok)
	assert.Equal(t, "Exec Dashboard", htmlArgs["title"])
	assert.NotContains(t, htmlArgs, "html")

	// 2. Persisted conversation builder path (BuildConversationResponse) MUST also sanitize merged approvals.
	thread := &model.AgentThread{
		Id:          "th_appr_1",
		OwnerUserId: "user_appr_1",
		BotUserId:   "bot_appr_1",
		ChannelId:   "chan_appr_1",
		RootPostId:  "root_appr_1",
		Title:       "Approval Redaction",
	}
	run := &model.AgentRun{
		Id:            "run_appr_1",
		AgentThreadId: "th_appr_1",
		Status:        model.AgentRunStatusWaitingApproval,
	}
	conv := BuildConversationResponse(
		thread,
		[]*model.AgentRun{run},
		map[string][]*model.AgentTurnItem{},
		map[string][]*model.AgentRuntimeRequest{
			"run_appr_1": {secretReq, htmlReq},
		},
		map[string]string{},
	)
	rawBytes, err := json.Marshal(conv)
	require.NoError(t, err)
	serialized := string(rawBytes)
	assert.NotContains(t, serialized, "Private secret prompt instructions")
	assert.NotContains(t, serialized, "Sensitive hint")
	assert.NotContains(t, serialized, "PROD_DB_PASS")
	assert.NotContains(t, serialized, "TOP_SECRET_HTML_PAYLOAD")
	assert.Contains(t, serialized, "Exec Dashboard")
}

func TestTurnItemToToolCallPreservesStructuredMCPResult(t *testing.T) {
	// Claude MCP tool_result payloads emit result as a JSON array of content blocks,
	// whereas Codex/OpenCode may emit either a JSON object or plain string.
	claudeMCP := turnItemToToolCall(&model.AgentTurnItem{
		Id:     "i_mcp_arr",
		Kind:   model.AgentTurnItemKindToolCall,
		Status: model.AgentTurnItemStatusCompleted,
		Title:  "mcp__bettermost__html_render",
		Payload: json.RawMessage(`{
			"tool_name": "mcp__bettermost__html_render",
			"arguments": {"title": "Spend Dashboard", "html": "<div>secret</div>"},
			"result": [{"type": "text", "text": "{\"artifact_id\":\"kb4r4jmpmtr7tpfughognp486a\",\"title\":\"Spend Dashboard\",\"height\":640}"}]
		}`),
	})
	assert.Equal(t, "mcp__bettermost__html_render", claudeMCP.Name)
	assert.Contains(t, claudeMCP.Result, "kb4r4jmpmtr7tpfughognp486a")

	sanitized := sanitizeToolCallForProjection(claudeMCP)
	assert.Contains(t, sanitized.Result, "kb4r4jmpmtr7tpfughognp486a")

	plainStr := turnItemToToolCall(&model.AgentTurnItem{
		Id:      "i_str",
		Kind:    model.AgentTurnItemKindToolCall,
		Status:  model.AgentTurnItemStatusCompleted,
		Title:   "Bash",
		Payload: json.RawMessage(`{"tool_name":"Bash","result":"hello world"}`),
	})
	assert.Equal(t, "hello world", plainStr.Result)
}

func TestReconcileTerminalTurnItemsAndPersistRunTerminal(t *testing.T) {
	items := []*model.AgentTurnItem{
		{
			Id:      "i_running_ok",
			Kind:    model.AgentTurnItemKindCommand,
			Status:  model.AgentTurnItemStatusRunning,
			Title:   "echo ok",
			Payload: json.RawMessage(`{"command":"echo ok"}`),
		},
		{
			Id:      "i_running_err",
			Kind:    model.AgentTurnItemKindCommand,
			Status:  model.AgentTurnItemStatusRunning,
			Title:   "false",
			Payload: json.RawMessage(`{"command":"false","exit_code":2}`),
		},
		{
			Id:      "i_rejected",
			Kind:    model.AgentTurnItemKindCommand,
			Status:  model.AgentTurnItemStatusRejected,
			Title:   "rm -rf",
			Payload: json.RawMessage(`{"command":"rm -rf"}`),
		},
	}

	// Active run leaves statuses untouched.
	active := reconcileTerminalTurnItems(model.AgentRunStatusRunning, items)
	assert.Equal(t, model.AgentTurnItemStatusRunning, active[0].Status)
	assert.Equal(t, model.AgentTurnItemStatusRunning, active[1].Status)

	// Completed run finalizes running items without mutating the originals.
	completed := reconcileTerminalTurnItems(model.AgentRunStatusCompleted, items)
	assert.Equal(t, model.AgentTurnItemStatusCompleted, completed[0].Status)
	assert.Equal(t, model.AgentTurnItemStatusFailed, completed[1].Status)
	assert.Equal(t, model.AgentTurnItemStatusRejected, completed[2].Status)
	assert.Equal(t, model.AgentTurnItemStatusRunning, items[0].Status)

	// Failed/interrupted run marks lingering running items as failed.
	failed := reconcileTerminalTurnItems(model.AgentRunStatusFailed, items)
	assert.Equal(t, model.AgentTurnItemStatusFailed, failed[0].Status)
	assert.Equal(t, model.AgentTurnItemStatusFailed, failed[1].Status)
	assert.Equal(t, model.AgentTurnItemStatusRejected, failed[2].Status)

	// PersistRunTerminal finalizes any still-in-progress projected tool calls in post.props.tool_calls.
	pub := &fakeEventPublisher{}
	posts := &fakePostUpdater{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)
	proj := NewProjector(ProjectorConfig{Publisher: pub, PostUpdater: posts})
	meta := RunProjectionMeta{
		RunID:          "run_reconcile",
		ThreadID:       "th_reconcile",
		OwnerUserID:    "user_1",
		ResponsePostID: "post_reconcile",
	}
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           "it_1",
		NativeItemId: "cmd_1",
		Kind:         model.AgentTurnItemKindCommand,
		Status:       model.AgentTurnItemStatusRunning,
		Title:        "npm test",
		Payload:      json.RawMessage(`{"command":"npm test"}`),
	})
	_, err := proj.HandleRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "Done", "")
	require.NoError(t, err)

	updates := posts.Updates()
	require.Len(t, updates, 1)
	rawTC, ok := updates[0].Props["tool_calls"].(string)
	require.True(t, ok)
	var persistedTCs []AgentsToolCall
	require.NoError(t, json.Unmarshal([]byte(rawTC), &persistedTCs))
	require.Len(t, persistedTCs, 1)
	assert.Equal(t, ToolCallStatusSuccess, persistedTCs[0].Status)
}
