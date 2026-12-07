// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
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
