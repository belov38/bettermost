// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func seedHandoffThread(t *testing.T, st *memHarnessStore, rctx request.CTX, title string) *model.AgentThread {
	t.Helper()
	ownerID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
	})
	require.NoError(t, err)

	th, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         title,
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	return th
}

func seedHandoffRunWithPosts(
	t *testing.T,
	st *memHarnessStore,
	host *fakeAppHost,
	rctx request.CTX,
	th *model.AgentThread,
	status model.AgentRunStatus,
	createAt int64,
	userMsg string,
	assistantMsg string,
) *model.AgentRun {
	t.Helper()
	var trigID, respID string
	if userMsg != "" {
		p, err := host.CreatePost(rctx, &model.Post{
			UserId:    th.OwnerUserId,
			ChannelId: th.ChannelId,
			RootId:    th.RootPostId,
			Message:   userMsg,
		})
		require.NoError(t, err)
		trigID = p.Id
	}
	if assistantMsg != "" {
		p, err := host.CreatePost(rctx, &model.Post{
			Type:      model.PostTypeLLMBot,
			UserId:    th.BotUserId,
			ChannelId: th.ChannelId,
			RootId:    th.RootPostId,
			Message:   assistantMsg,
		})
		require.NoError(t, err)
		respID = p.Id
	}
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		TriggerPostId:  trigID,
		ResponsePostId: respID,
		DriverKind:     th.DriverKind,
		Status:         status,
		CreateAt:       createAt,
		CompletedAt:    createAt + 100,
	})
	require.NoError(t, err)
	return run
}

func TestBuildContextHandoffEmptyAndActiveOnly(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Brand new thread")

	// 1. Completely empty thread -> (nil, nil)
	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
	require.NoError(t, err)
	assert.Nil(t, h)

	// 2. Only active/queued/running runs -> (nil, nil)
	seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusQueued, 1000, "Queued prompt", "")
	seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusRunning, 2000, "Running prompt", "Partial...")

	h, err = BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.NoError(t, err)
	assert.Nil(t, h)

	// 3. Terminal run with zero posts and zero items -> (nil, nil)
	_, err = st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusCompleted,
		CreateAt:      3000,
		CompletedAt:   3100,
	})
	require.NoError(t, err)

	h, err = BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.NoError(t, err)
	assert.Nil(t, h)
}

func TestBuildContextHandoffChronologicalWithToolSummaries(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Refactor auth middleware")

	// Seed runs out of creation order to verify chronological sorting (CreateAt ASC).
	run2 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 2000,
		"Now run unit tests and update auth.go",
		"Updated auth.go and verified tests pass.",
	)
	run1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000,
		"Inspect middleware layout",
		"Found auth middleware in server/channels/web/auth.go.",
	)
	// Active run must be ignored.
	seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusQueued, 3000,
		"Current active turn",
		"",
	)

	// Add rich turn items to run2: command (with huge stdout!), file_change, tool_call, plan, and a pending item.
	hugeStdout := "LEADING_NOISE_HEADER\n" + strings.Repeat("verbose test log line\n", 500) + "PASS: TestAuthMiddleware (0.04s)\n"
	cmdPayload, _ := json.Marshal(map[string]any{
		"command":   "go test ./channels/web/...",
		"exit_code": 0,
		"output":    hugeStdout,
	})
	_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      1,
		NativeItemId: "cmd_1",
		Kind:         model.AgentTurnItemKindCommand,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "go test ./channels/web/...",
		Payload:      cmdPayload,
	})
	require.NoError(t, err)

	fcPayload, _ := json.Marshal(map[string]any{
		"changes": []map[string]string{{"path": "server/channels/web/auth.go", "kind": "update"}},
		"diff":    strings.Repeat("+line\n", 200),
	})
	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      2,
		NativeItemId: "fc_1",
		Kind:         model.AgentTurnItemKindFileChange,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Edit auth.go",
		Payload:      fcPayload,
	})
	require.NoError(t, err)

	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      3,
		NativeItemId: "tc_1",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "code_search",
		Payload:      json.RawMessage(`{"tool_name":"code_search","query":"AuthMiddleware"}`),
	})
	require.NoError(t, err)

	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      4,
		NativeItemId: "plan_1",
		Kind:         model.AgentTurnItemKindPlan,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Auth Migration Plan",
		Payload:      json.RawMessage(`{"steps":[{"text":"Audit middleware","status":"completed"},{"text":"Add tests","status":"completed"}]}`),
	})
	require.NoError(t, err)

	// Running/pending item must be excluded from completed tool summaries.
	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      5,
		NativeItemId: "cmd_running",
		Kind:         model.AgentTurnItemKindCommand,
		Status:       model.AgentTurnItemStatusRunning,
		Title:        "should_not_appear_while_running",
		Payload:      json.RawMessage(`{"command":"should_not_appear_while_running"}`),
	})
	require.NoError(t, err)

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)

	assert.Equal(t, HandoffReasonDriverSwitch, h.Reason)
	assert.Contains(t, h.Summary, "Refactor auth middleware")
	assert.Equal(t, 0, h.OmittedTurns)
	assert.True(t, h.Truncated, "oversized command stdout must mark handoff truncated")
	require.Len(t, h.RecentTurns, 4)

	assert.Equal(t, "user", h.RecentTurns[0].Role)
	assert.Equal(t, run1.Id, h.RecentTurns[0].RunID)
	assert.Equal(t, "Inspect middleware layout", h.RecentTurns[0].Content)

	assert.Equal(t, "assistant", h.RecentTurns[1].Role)
	assert.Empty(t, h.RecentTurns[1].RunID, "consecutive turn in the same run must not repeat run_id")
	assert.Contains(t, h.RecentTurns[1].Content, "Found auth middleware")

	assert.Equal(t, "user", h.RecentTurns[2].Role)
	assert.Equal(t, run2.Id, h.RecentTurns[2].RunID)
	assert.Equal(t, "Now run unit tests and update auth.go", h.RecentTurns[2].Content)

	assert.Equal(t, "assistant", h.RecentTurns[3].Role)
	assert.Empty(t, h.RecentTurns[3].RunID, "consecutive turn in the same run must not repeat run_id")
	assert.Contains(t, h.RecentTurns[3].Content, "Updated auth.go and verified tests pass.")
	assert.Contains(t, h.RecentTurns[3].Content, "go test ./channels/web/...")
	assert.Contains(t, h.RecentTurns[3].Content, "server/channels/web/auth.go")
	assert.Contains(t, h.RecentTurns[3].Content, "code_search")
	assert.Contains(t, h.RecentTurns[3].Content, "Auth Migration Plan")
	assert.Contains(t, h.RecentTurns[3].Content, "[truncated]\n", "huge command stdout must be tail-truncated")
	assert.Contains(t, h.RecentTurns[3].Content, "PASS: TestAuthMiddleware", "tail test verdict must be preserved")
	assert.NotContains(t, h.RecentTurns[3].Content, "LEADING_NOISE_HEADER", "leading noise beyond tail cap must be trimmed")
	assert.LessOrEqual(t, utf8.RuneCountInString(h.RecentTurns[3].Content), DefaultHandoffMaxTurnContentRunes)
	assert.NotContains(t, h.RecentTurns[3].Content, "should_not_appear_while_running")
}

func TestBuildContextHandoffBudgetPackingAndUTF8Safety(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Многоходовый тест 🚀 кириллица")

	// Seed 6 completed turns with Cyrillic + emojis.
	for i := 1; i <= 6; i++ {
		userText := strings.Repeat("Привет мир 🚀 ", 15) + "вопрос №" + string(rune('0'+i))
		assistantText := strings.Repeat("Ответ ассистента ✅ ", 15) + "итог №" + string(rune('0'+i))
		run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000), userText, assistantText)
		if i <= 2 {
			_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
				RunId:        run.Id,
				Ordinal:      1,
				NativeItemId: "cmd_" + run.Id,
				Kind:         model.AgentTurnItemKindCommand,
				Status:       model.AgentTurnItemStatusCompleted,
				Title:        "deploy_step_" + string(rune('0'+i)),
				Payload:      json.RawMessage(`{"command":"deploy_step"}`),
			})
			require.NoError(t, err)
		}
	}

	opts := HandoffOptions{
		MaxRuneBudget:        900,
		MaxRecentTurns:       12,
		MaxTurnContentRunes:  220,
		IncludeToolSummaries: true,
	}

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, opts)
	require.NoError(t, err)
	require.NotNil(t, h)

	assert.Equal(t, HandoffReasonSessionLost, h.Reason)
	assert.True(t, h.Truncated)
	assert.Greater(t, h.OmittedTurns, 0)
	require.NotEmpty(t, h.RecentTurns)

	// Newest turn must be preserved at the tail of RecentTurns.
	lastTurn := h.RecentTurns[len(h.RecentTurns)-1]
	assert.Equal(t, "assistant", lastTurn.Role)
	assert.True(t, strings.Contains(lastTurn.Content, "Ответ ассистента") || strings.Contains(lastTurn.Content, "[...truncated]"))

	// Strict rune budget and UTF-8 validity across summary + every turn.
	totalRunes := utf8.RuneCountInString(h.Summary)
	assert.True(t, utf8.ValidString(h.Summary), "summary must be valid UTF-8")
	assert.Contains(t, h.Summary, "omitted")
	for _, turn := range h.RecentTurns {
		assert.True(t, utf8.ValidString(turn.Content), "turn content must be valid UTF-8")
		assert.LessOrEqual(t, utf8.RuneCountInString(turn.Content), opts.MaxTurnContentRunes)
		totalRunes += utf8.RuneCountInString(turn.Content)
	}
	assert.LessOrEqual(t, totalRunes, opts.MaxRuneBudget, "total handoff runes must never exceed MaxRuneBudget")

	// Also verify single oversized multi-byte turn gets `[...truncated]` without breaking UTF-8.
	thSingle := seedHandoffThread(t, st, rctx, "Emoji truncation")
	seedHandoffRunWithPosts(t, st, host, rctx, thSingle, model.AgentRunStatusCompleted, 1000,
		"Короткий вопрос",
		strings.Repeat("Жёлтый🐙", 40),
	)
	hSingle, err := BuildContextHandoff(rctx, st, host, thSingle, HandoffReasonDriverSwitch, HandoffOptions{
		MaxRuneBudget:        2000,
		MaxRecentTurns:       12,
		MaxTurnContentRunes:  50,
		IncludeToolSummaries: true,
	})
	require.NoError(t, err)
	require.NotNil(t, hSingle)
	require.Len(t, hSingle.RecentTurns, 2)
	assert.True(t, hSingle.Truncated)
	assert.True(t, strings.HasSuffix(hSingle.RecentTurns[1].Content, "[...truncated]"))
	assert.LessOrEqual(t, utf8.RuneCountInString(hSingle.RecentTurns[1].Content), 50)
	assert.True(t, utf8.ValidString(hSingle.RecentTurns[1].Content))
}

func TestBuildContextHandoffFallbackToTurnItemWhenPostMissingOrEmpty(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Deleted response post fallback")

	// Run 1: TriggerPost deleted (non-existent ID), ResponsePost empty -> fallback to AgentTurnItem text/final_text!
	emptyRespPost, err := host.CreatePost(rctx, &model.Post{
		Type:      model.PostTypeLLMBot,
		UserId:    th.BotUserId,
		ChannelId: th.ChannelId,
		RootId:    th.RootPostId,
		Message:   "",
	})
	require.NoError(t, err)

	run1, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		TriggerPostId:  model.NewId(), // deleted post -> GetPost returns ErrNotFound
		ResponsePostId: emptyRespPost.Id,
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusCompleted,
		CreateAt:       1000,
		CompletedAt:    1100,
	})
	require.NoError(t, err)

	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run1.Id,
		Ordinal:      9999,
		NativeItemId: "final_text_" + run1.Id,
		Kind:         model.AgentTurnItemKindText,
		Status:       model.AgentTurnItemStatusCompleted,
		Payload:      json.RawMessage(`{"text":"Recovered assistant answer from final_text item"}`),
	})
	require.NoError(t, err)

	// Run 2: No ResponsePostId recorded yet -> fallback to completed text item.
	userPost2, err := host.CreatePost(rctx, &model.Post{
		UserId:    th.OwnerUserId,
		ChannelId: th.ChannelId,
		RootId:    th.RootPostId,
		Message:   "Follow-up question",
	})
	require.NoError(t, err)

	run2, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		TriggerPostId:  userPost2.Id,
		ResponsePostId: "",
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusCompleted,
		CreateAt:       2000,
		CompletedAt:    2100,
	})
	require.NoError(t, err)

	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run2.Id,
		Ordinal:      1,
		NativeItemId: "txt_2",
		Kind:         model.AgentTurnItemKindText,
		Status:       model.AgentTurnItemStatusCompleted,
		Payload:      json.RawMessage(`{"text":"Second recovered answer"}`),
	})
	require.NoError(t, err)

	// Run 3: User DELETED the assistant response post (GetPost returns ErrNotFound) even though
	// finalizeRun persisted a final_text turn item -> MUST NOT resurrect the deleted reply!
	run3, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		TriggerPostId:  userPost2.Id,
		ResponsePostId: model.NewId(), // deleted response post
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusCompleted,
		CreateAt:       3000,
		CompletedAt:    3100,
	})
	require.NoError(t, err)
	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run3.Id,
		Ordinal:      9999,
		NativeItemId: "final_text_" + run3.Id,
		Kind:         model.AgentTurnItemKindText,
		Status:       model.AgentTurnItemStatusCompleted,
		Payload:      json.RawMessage(`{"text":"DELETED_SECRET_ASSISTANT_REPLY"}`),
	})
	require.NoError(t, err)

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)
	require.Len(t, h.RecentTurns, 4)

	assert.Equal(t, "assistant", h.RecentTurns[0].Role)
	assert.Equal(t, "Recovered assistant answer from final_text item", h.RecentTurns[0].Content)
	assert.Equal(t, "user", h.RecentTurns[1].Role)
	assert.Equal(t, "Follow-up question", h.RecentTurns[1].Content)
	assert.Equal(t, "assistant", h.RecentTurns[2].Role)
	assert.Equal(t, "Second recovered answer", h.RecentTurns[2].Content)
	assert.Equal(t, "user", h.RecentTurns[3].Role)
	for _, turn := range h.RecentTurns {
		assert.NotContains(t, turn.Content, "DELETED_SECRET_ASSISTANT_REPLY")
	}
}

func TestBuildContextHandoffRedactsSecrets(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Debug OPENAI_API_KEY=sk-proj-supersecret123456")

	run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000,
		"Use Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and ghp_1234567890abcdef1234567890",
		"Configured sk-ant-api03-secretvalue12345 and runner token bmr_0123456789abcdef0123456789abcdef",
	)

	_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run.Id,
		Ordinal:      1,
		NativeItemId: "cmd_secret",
		Kind:         model.AgentTurnItemKindCommand,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "curl -H 'Authorization: Bearer topsecret_token_xyz' https://user:mypassword@api.example.com",
		Payload:      json.RawMessage(`{"command":"curl -H 'Authorization: Bearer topsecret_token_xyz' https://user:mypassword@api.example.com"}`),
	})
	require.NoError(t, err)

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)

	rawJSON, err := json.Marshal(h)
	require.NoError(t, err)
	serialized := string(rawJSON)

	for _, leaked := range []string{
		"sk-proj-supersecret123456",
		"eyJhbGciOiJIUzI1NiJ9.secretpayload",
		"ghp_1234567890abcdef1234567890",
		"sk-ant-api03-secretvalue12345",
		"bmr_0123456789abcdef0123456789abcdef",
		"topsecret_token_xyz",
		"mypassword",
	} {
		assert.NotContains(t, serialized, leaked, "secret %q must be redacted before handoff", leaked)
	}
	assert.Contains(t, serialized, "[REDACTED]")
}

func TestBuildContextHandoffWireReasonCompatibility(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Pod recreated thread")
	seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Hello", "World")

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffTriggerPodRecreated, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)

	// harness-runner codec.ts strictly accepts only "driver_switch" | "session_lost" on the wire!
	assert.Equal(t, HandoffReasonSessionLost, h.Reason)
	assert.Contains(t, h.Summary, "pod_recreated")

	raw, err := json.Marshal(h)
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"recent_turns":[`)
}

func TestBuildContextHandoffOptionsMaxRecentExcludeAndDisableTools(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Options behavior")

	r1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Prompt 1", "Answer 1")
	r2 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 2000, "Prompt 2", "Answer 2")
	r3 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 3000, "Prompt 3", "Answer 3")

	_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        r2.Id,
		Ordinal:      1,
		NativeItemId: "diff_2",
		Kind:         model.AgentTurnItemKindFileChange,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Patch handler",
		Payload:      json.RawMessage(`{"path":"server/handler.go"}`),
	})
	require.NoError(t, err)

	// 1. ExcludeRunID excludes r3; MaxRecentTurns=2 keeps only r2's 2 messages and summarizes r1!
	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, HandoffOptions{
		MaxRuneBudget:        24000,
		MaxRecentTurns:       2,
		MaxTurnContentRunes:  3000,
		IncludeToolSummaries: true,
		ExcludeRunID:         r3.Id,
	})
	require.NoError(t, err)
	require.NotNil(t, h)
	assert.Equal(t, 2, h.OmittedTurns)
	assert.True(t, h.Truncated)
	require.Len(t, h.RecentTurns, 2)
	assert.Equal(t, r2.Id, h.RecentTurns[0].RunID)
	assert.Equal(t, "Prompt 2", h.RecentTurns[0].Content)
	assert.Contains(t, h.RecentTurns[1].Content, "Answer 2")
	assert.Contains(t, h.RecentTurns[1].Content, "server/handler.go")
	assert.Contains(t, h.Summary, "Prompt 1")
	assert.NotContains(t, h.Summary, "Prompt 3")
	_ = r1

	// 2. IncludeToolSummaries=false excludes tool summaries.
	hNoTools, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, HandoffOptions{
		MaxRuneBudget:        24000,
		MaxRecentTurns:       12,
		MaxTurnContentRunes:  3000,
		IncludeToolSummaries: false,
		ExcludeRunID:         r3.Id,
	})
	require.NoError(t, err)
	require.NotNil(t, hNoTools)
	for _, turn := range hNoTools.RecentTurns {
		assert.NotContains(t, turn.Content, "server/handler.go")
		assert.NotContains(t, turn.Content, "Tools & actions")
	}
}

func renderCodexHandoffPrompt(h *ContextHandoff) string {
	lines := []string{fmt.Sprintf(`<context_handoff reason="%s">`, h.Reason)}
	if strings.TrimSpace(h.Summary) != "" {
		lines = append(lines, "Summary of prior conversation:", strings.TrimSpace(h.Summary))
	}
	if len(h.RecentTurns) > 0 {
		lines = append(lines, "Recent turns:")
		for _, turn := range h.RecentTurns {
			lines = append(lines, fmt.Sprintf("[%s]: %s", turn.Role, turn.Content))
		}
	}
	lines = append(lines, "</context_handoff>", "")
	return strings.Join(lines, "\n")
}

func TestRedactSecretsQuotedJSONTruncatedPEMAndProse(t *testing.T) {
	// 1. Quoted shell/YAML/JSON assignments and truncated PEM keys must be redacted.
	input := strings.Join([]string{
		`PASSWORD="example secret value"`,
		`DB_PASSWORD='single quoted pass'`,
		`api_key: "secret_yaml_123"`,
		`secret: 'yaml single secret'`,
		`{"password": "json_pass_value", "token": "json_token_value", "api_key": "json_key_val"}`,
		`Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==`,
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890truncatedwithoutend",
	}, "\n")

	redacted := RedactSecrets(input)
	for _, secret := range []string{
		"example secret value",
		"single quoted pass",
		"secret_yaml_123",
		"yaml single secret",
		"json_pass_value",
		"json_token_value",
		"json_key_val",
		"dXNlcjpzdXBlcnNlY3JldA==",
		"MIIEpAIBAAKCAQEA1234567890truncatedwithoutend",
	} {
		assert.NotContains(t, redacted, secret, "secret %q must be redacted", secret)
	}
	assert.Contains(t, redacted, "[REDACTED]")
	assert.Contains(t, redacted, "[REDACTED PRIVATE KEY]")

	// 2. Normal prose mentioning sensitive nouns or "Basic ..." without auth header must NOT be mangled.
	prose := "I reset my password yesterday after the token expired, and rotated the secret config. Basic troubleshooting steps apply."
	assert.Equal(t, prose, RedactSecrets(prose))

	// 2b. Unclosed quoted secrets (e.g. truncated fallback titles), multiline quoted secrets,
	// and Python/JSON Authorization Basic header dicts must all be redacted cleanly.
	assert.NotContains(t, RedactSecrets(`PASSWORD="truncated_secret_without_closing_quote`), "truncated_secret_without_closing_quote")
	assert.NotContains(t, RedactSecrets(`DB_PASSWORD='truncated_single_secret`), "truncated_single_secret")
	assert.NotContains(t, RedactSecrets(`{"token": "truncated_json_secret`), "truncated_json_secret")

	multiline := "PASSWORD=\"line1_secret\nline2_continuation\"\nDB_PASSWORD='single_line1\nsingle_line2'\n{'Authorization': 'Basic dXNlcjpwYXNzd29yZA=='}\nNormal line with \"safe words\""
	redactedMulti := RedactSecrets(multiline)
	for _, leak := range []string{"line1_secret", "line2_continuation", "single_line1", "single_line2", "dXNlcjpwYXNzd29yZA=="} {
		assert.NotContains(t, redactedMulti, leak)
	}
	assert.Contains(t, redactedMulti, `Normal line with "safe words"`)

	// 3. Plan markdown containing a long PEM block must be redacted BEFORE truncation.
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Plan PEM redaction")
	run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Rotate key", "Planned rotation")

	pemMarkdown := "Rotate key:\n-----BEGIN PRIVATE KEY-----\n" + strings.Repeat("ABCDEFGH12345678", 12) + "\n-----END PRIVATE KEY-----"
	planPayload, _ := json.Marshal(map[string]any{"markdown": pemMarkdown})
	_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        run.Id,
		Ordinal:      1,
		NativeItemId: "plan_pem",
		Kind:         model.AgentTurnItemKindPlan,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Key Rotation",
		Payload:      planPayload,
	})
	require.NoError(t, err)

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)
	rawJSON, _ := json.Marshal(h)
	assert.NotContains(t, string(rawJSON), "ABCDEFGH12345678", "PEM key inside plan markdown must be redacted before truncation")
	assert.Contains(t, string(rawJSON), "[REDACTED PRIVATE KEY]")
}

type errPostReader struct {
	base    HandoffPostReader
	err     error
	calls   int
	callIDs []string
}

func (r *errPostReader) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	r.calls++
	r.callIDs = append(r.callIDs, postID)
	if r.err != nil {
		return nil, r.err
	}
	return r.base.GetPost(rctx, postID)
}

type failingItemsStore struct {
	*memHarnessStore
	itemsErr error
}

func (s *failingItemsStore) ListTurnItemsByRun(rctx request.CTX, runID string) ([]*model.AgentTurnItem, error) {
	if s.itemsErr != nil {
		return nil, s.itemsErr
	}
	return s.memHarnessStore.ListTurnItemsByRun(rctx, runID)
}

func TestBuildContextHandoffPropagatesOperationalDBErrors(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "DB error handling")
	seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Hello", "World")

	// 1. Operational GetPost error (non-ErrNotFound) MUST propagate.
	reader := &errPostReader{base: host, err: errors.New("postgres connection reset")}
	h, err := BuildContextHandoff(rctx, st, reader, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.Error(t, err)
	assert.Nil(t, h)
	assert.Contains(t, err.Error(), "postgres connection reset")

	// 2. Operational ListTurnItemsByRun error MUST propagate.
	badStore := &failingItemsStore{memHarnessStore: st, itemsErr: errors.New("turn_items query timeout")}
	h, err = BuildContextHandoff(rctx, badStore, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.Error(t, err)
	assert.Nil(t, h)
	assert.Contains(t, err.Error(), "turn_items query timeout")

	// 3. store.ErrNotFound from GetPost is NOT an operational error and falls back cleanly.
	nfReader := &errPostReader{base: host, err: store.NewErrNotFound("Post", "deleted")}
	h, err = BuildContextHandoff(rctx, st, nfReader, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.NoError(t, err)
	assert.Nil(t, h)
}

func TestBuildContextHandoffAccountsForRunnerFormattingOverheadAndTinyBudget(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Budget formatting overhead")

	for i := 1; i <= 5; i++ {
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000),
			fmt.Sprintf("User prompt %d: %s", i, strings.Repeat("αβγ🚀", 25)),
			fmt.Sprintf("Assistant reply %d: %s", i, strings.Repeat("деж✅", 25)),
		)
	}

	// 1. Rendered runner prompt (Summary + RecentTurns + runner XML/role markup) MUST fit within MaxRuneBudget!
	for _, budget := range []int{300, 600, 1200} {
		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, HandoffOptions{
			MaxRuneBudget:        budget,
			MaxRecentTurns:       12,
			MaxTurnContentRunes:  400,
			IncludeToolSummaries: true,
		})
		require.NoError(t, err)
		require.NotNil(t, h)
		rendered := renderCodexHandoffPrompt(h)
		assert.True(t, utf8.ValidString(rendered))
		assert.LessOrEqual(t, utf8.RuneCountInString(rendered), budget, "rendered handoff prompt must fit in MaxRuneBudget=%d", budget)
	}

	// 2. Tiny budget <= fixed runner wrapper overhead returns (nil, nil) so the rendered handoff
	// invariant `renderedRuneCount(handoff) <= MaxRuneBudget` holds strictly even for tiny budgets like 10.
	for _, tinyBudget := range []int{10, 60, 100, handoffHeaderOverheadRunes} {
		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, HandoffOptions{
			MaxRuneBudget:        tinyBudget,
			MaxRecentTurns:       12,
			MaxTurnContentRunes:  200,
			IncludeToolSummaries: true,
		})
		require.NoError(t, err)
		assert.Nil(t, h, "budget=%d <= header overhead must return nil so rendered prompt never exceeds MaxRuneBudget", tinyBudget)
	}
}

func TestBuildContextHandoffCapsInspectedTerminalRuns(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Long thread cap")

	for i := 1; i <= 10; i++ {
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000),
			fmt.Sprintf("Prompt #%d", i),
			fmt.Sprintf("Response #%d", i),
		)
	}

	countingReader := &errPostReader{base: host}
	h, err := BuildContextHandoff(rctx, st, countingReader, th, HandoffReasonSessionLost, HandoffOptions{
		MaxRuneBudget:        24000,
		MaxRecentTurns:       4,
		MaxTurnContentRunes:  3000,
		IncludeToolSummaries: true,
		MaxInspectRuns:       3,
	})
	require.NoError(t, err)
	require.NotNil(t, h)

	// At most 3 runs * 2 posts = 6 GetPost calls (NOT 20!).
	assert.LessOrEqual(t, countingReader.calls, 6, "BuildContextHandoff must cap inspected terminal runs to avoid N+1 scans")
	assert.True(t, h.Truncated)
	assert.GreaterOrEqual(t, h.OmittedTurns, 14, "7 skipped older runs + omitted from inspected window must be reflected in OmittedTurns")
	require.Len(t, h.RecentTurns, 4)
	assert.Equal(t, "Prompt #9", h.RecentTurns[0].Content)
	assert.Equal(t, "Response #10", h.RecentTurns[3].Content)
}

func TestComputeHandoffBudgetAndModelWindowResolution(t *testing.T) {
	t.Run("window-aware work reserve, prompt bytes, attachments, and caps match t3code semantics", func(t *testing.T) {
		base := HandoffBudgetInput{
			TokenCap:           DefaultHandoffTokenCap,
			CurrentPrompt:      "Continue",
			ModelContextWindow: 32000,
		}
		// 32_000 - 10 ("Continue" JSON bytes) - 16_000 (workReserve) = 15_990
		assert.Equal(t, 15990, ComputeHandoffBudget(base))

		// Native occupancy reduces available handoff budget.
		withNative := base
		withNative.NativeContextTokens = 8000
		assert.Less(t, ComputeHandoffBudget(withNative), ComputeHandoffBudget(base))

		// Oversized multi-byte UTF-8 prompt drains the window cleanly to 0.
		hugePrompt := base
		hugePrompt.CurrentPrompt = strings.Repeat("界", 30000)
		assert.Equal(t, 0, ComputeHandoffBudget(hugePrompt))

		// Attachment token allowance: 8,192 per image (MIME or image extension), 4,096 per non-image file.
		assert.Equal(t, 8192, AttachmentTokenAllowance([]TurnAttachment{{Name: "screen.png", MimeType: "image/png"}}))
		assert.Equal(t, 8192, AttachmentTokenAllowance([]TurnAttachment{{Name: "photo.WEBP"}}))
		assert.Equal(t, 4096, AttachmentTokenAllowance([]TurnAttachment{{Name: "spec.pdf", MimeType: "application/pdf"}}))
		assert.Equal(t, 12288, AttachmentTokenAllowance([]TurnAttachment{
			{Name: "a.png", MimeType: "image/png"},
			{Name: "notes.txt", MimeType: "text/plain"},
		}))

		withOneImage := base
		withOneImage.Attachments = []TurnAttachment{{ID: "f1", Name: "img.png", MimeType: "image/png", Size: 100000}}
		assert.Equal(t, 7798, ComputeHandoffBudget(withOneImage))

		withTwoImages := base
		withTwoImages.Attachments = []TurnAttachment{
			{ID: "f1", Name: "a.png", MimeType: "image/png"},
			{ID: "f2", Name: "b.png", MimeType: "image/png"},
		}
		assert.Equal(t, 0, ComputeHandoffBudget(withTwoImages))

		// Work reserve never takes more than half of a small local window, and clamps to byte cap on large windows.
		for _, tc := range []struct {
			window   int
			native   int
			tokenCap int
			expected int
		}{
			{window: 8192, native: 0, tokenCap: 64000, expected: 4086},
			{window: 32768, native: 0, tokenCap: 64000, expected: 16758},
			{window: 131072, native: 50000, tokenCap: 64000, expected: 48294},
			{window: 1000000, native: 0, tokenCap: 64000, expected: MaxHandoffByteCap},
			{window: 32000, native: 0, tokenCap: 2000, expected: 8000},
		} {
			got := ComputeHandoffBudget(HandoffBudgetInput{
				TokenCap:            tc.tokenCap,
				CurrentPrompt:       "Continue",
				ModelContextWindow:  tc.window,
				NativeContextTokens: tc.native,
			})
			assert.Equal(t, tc.expected, got, "window=%d native=%d tokenCap=%d", tc.window, tc.native, tc.tokenCap)
		}

		// Measured native occupancy keeps only 16k reserve (not window/4) and respects AutoCompactThreshold.
		measured := ComputeHandoffBudget(HandoffBudgetInput{
			TokenCap:               DefaultHandoffTokenCap,
			CurrentPrompt:          "Continue",
			ModelContextWindow:     1000000,
			NativeContextTokens:    789161,
			HasMeasuredNativeUsage: true,
		})
		assert.Equal(t, MaxHandoffByteCap, measured)

		compacted := ComputeHandoffBudget(HandoffBudgetInput{
			TokenCap:               DefaultHandoffTokenCap,
			CurrentPrompt:          "Continue",
			ModelContextWindow:     200000,
			AutoCompactThreshold:   24000,
			NativeContextTokens:    23000,
			HasMeasuredNativeUsage: true,
		})
		assert.Equal(t, 0, compacted)
	})

	t.Run("ResolveModelContextWindow resolves probed AgentProviderInstance models", func(t *testing.T) {
		providers := []*model.AgentProviderInstance{
			{
				Id:         "prov_codex",
				DriverKind: model.AgentDriverCodex,
				Enabled:    true,
				Models: []model.AgentProviderModel{
					{ID: "gpt-5-codex", ContextWindow: 200000, IsDefault: true},
					{ID: "gpt-5-mini", ContextWindow: 32768},
				},
			},
			{
				Id:         "prov_claude",
				DriverKind: model.AgentDriverClaude,
				Enabled:    true,
				Models: []model.AgentProviderModel{
					{ID: "claude-sonnet-4-5", ContextWindow: 200000, IsDefault: true},
					{ID: "claude-opus-4-6", ContextWindow: 1000000},
				},
			},
			{
				Id:         "prov_local",
				DriverKind: model.AgentDriverOpenCode,
				Enabled:    true,
				Models: []model.AgentProviderModel{
					{ID: "local-8k", ContextWindow: 8192},
				},
			},
		}

		assert.Equal(t, 32768, ResolveModelContextWindow(providers, "prov_codex", model.AgentDriverCodex, "gpt-5-mini"))
		assert.Equal(t, 1000000, ResolveModelContextWindow(providers, "", model.AgentDriverClaude, "CLAUDE-OPUS-4-6"))
		assert.Equal(t, 200000, ResolveModelContextWindow(providers, "prov_codex", model.AgentDriverCodex, ""))
		assert.Equal(t, 8192, ResolveModelContextWindow(providers, "", model.AgentDriverOpenCode, ""))
		// Stale providerInstanceID from another driver must not shadow the target driver lookup.
		assert.Equal(t, 1000000, ResolveModelContextWindow(providers, "prov_codex", model.AgentDriverClaude, "claude-opus-4-6"))
		assert.Equal(t, 0, ResolveModelContextWindow(providers, "prov_codex", model.AgentDriverCodex, "unknown-model"))
	})

	t.Run("BuildContextHandoff honors window-aware budget with small window and attachments", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		th := seedHandoffThread(t, st, rctx, "Small window budget")
		for i := 1; i <= 5; i++ {
			seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000),
				fmt.Sprintf("Question %d: %s", i, strings.Repeat("abcde ", 50)),
				fmt.Sprintf("Answer %d: %s", i, strings.Repeat("vwxyz ", 50)),
			)
		}

		// 8,192 window -> budget ~4,086 -> handoff must fit strictly within computed window budget.
		opts := DefaultHandoffOptions()
		opts.ModelContextWindow = 8192
		opts.CurrentPrompt = "Continue"
		hSmall, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, opts)
		require.NoError(t, err)
		require.NotNil(t, hSmall)
		expectedBudget := ComputeHandoffBudget(HandoffBudgetInput{
			TokenCap:           opts.TokenCap,
			ByteCap:            opts.MaxRuneBudget,
			ModelContextWindow: opts.ModelContextWindow,
			CurrentPrompt:      opts.CurrentPrompt,
		})
		assert.LessOrEqual(t, utf8.RuneCountInString(renderCodexHandoffPrompt(hSmall)), expectedBudget)

		// Adding 1 image attachment (8,192 tokens) exhausts an 8,192 window -> (nil, nil) safely.
		opts.Attachments = []TurnAttachment{{ID: "img1", Name: "shot.png", MimeType: "image/png"}}
		hExhausted, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, opts)
		require.NoError(t, err)
		assert.Nil(t, hExhausted)
	})
}

func TestTruncateCommandOutputTailAndUTF8Safety(t *testing.T) {
	t.Run("preserves short output verbatim without prefix", func(t *testing.T) {
		short := "ok github.com/mattermost/mattermost/server/v8/channels/app/agents 0.42s"
		got, truncated := TruncateCommandOutputTail(short, DefaultHandoffCommandOutputRunes)
		assert.False(t, truncated)
		assert.Equal(t, short, got)
	})

	t.Run("keeps exact last 2000 runes with [truncated] prefix and preserves tail verdicts", func(t *testing.T) {
		head := "SETUP_NOISE_START\n" + strings.Repeat("compiling package...\n", 200)
		tailVerdict := "\nFAIL: TestAuthMiddleware (expected 200, got 401)\nstack trace line 42\n"
		full := head + tailVerdict

		got, truncated := TruncateCommandOutputTail(full, DefaultHandoffCommandOutputRunes)
		assert.True(t, truncated)
		assert.True(t, strings.HasPrefix(got, "[truncated]\n"))
		assert.True(t, strings.HasSuffix(got, tailVerdict))
		assert.NotContains(t, got, "SETUP_NOISE_START")
		body := strings.TrimPrefix(got, "[truncated]\n")
		assert.Equal(t, DefaultHandoffCommandOutputRunes, utf8.RuneCountInString(body))
		assert.True(t, utf8.ValidString(got))
	})

	t.Run("multi-byte UTF-8 and invalid byte sequences stay valid UTF-8 on rune boundaries", func(t *testing.T) {
		multi := strings.Repeat("Привет界🧪", 400) + "ИТОГ_ОК✅"
		got, truncated := TruncateCommandOutputTail(multi, 50)
		assert.True(t, truncated)
		assert.True(t, strings.HasPrefix(got, "[truncated]\n"))
		assert.True(t, strings.HasSuffix(got, "ИТОГ_ОК✅"))
		assert.True(t, utf8.ValidString(got))
		assert.Equal(t, 50, utf8.RuneCountInString(strings.TrimPrefix(got, "[truncated]\n")))

		// Raw invalid UTF-8 bytes inside command output are sanitized cleanly.
		corrupt := string([]byte{0xff, 0xfe, 'a', 'b', 'c'}) + strings.Repeat("x", 100) + string([]byte{0xc3, 0x28}) + "END_OK"
		clean, wasTrunc := TruncateCommandOutputTail(corrupt, 20)
		assert.True(t, wasTrunc)
		assert.True(t, utf8.ValidString(clean))
		assert.True(t, strings.HasSuffix(clean, "END_OK"))
	})

	t.Run("command output secrets are redacted before tail truncation", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		th := seedHandoffThread(t, st, rctx, "Command secret redaction")
		run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Run deploy check", "Checked deploy.")

		secretOutput := strings.Repeat("log line\n", 300) + "Authorization: Bearer super_secret_tail_token_999\nDONE"
		payload, _ := json.Marshal(map[string]any{
			"command":   "deploy-check",
			"exit_code": 0,
			"output":    secretOutput,
		})
		_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      1,
			NativeItemId: "cmd_sec",
			Kind:         model.AgentTurnItemKindCommand,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "deploy-check",
			Payload:      payload,
		})
		require.NoError(t, err)

		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
		require.NoError(t, err)
		require.NotNil(t, h)
		raw, _ := json.Marshal(h)
		assert.NotContains(t, string(raw), "super_secret_tail_token_999")
		assert.Contains(t, string(raw), "[REDACTED]")
		assert.Contains(t, string(raw), "[truncated]\\n")
		assert.Contains(t, string(raw), "DONE")

		// Very large output with a PEM block spanning across the lookbehind boundary must still redact cleanly.
		pemOutput := strings.Repeat("build noise line\n", 1000) +
			"-----BEGIN RSA PRIVATE KEY-----\n" +
			strings.Repeat("SECRETPEMBODY1234567890\n", 260) +
			"-----END RSA PRIVATE KEY-----\nFINAL_EXIT_0"
		cappedPEM, wasTruncPEM := redactAndTruncateCommandOutput(pemOutput, DefaultHandoffCommandOutputRunes)
		assert.True(t, wasTruncPEM)
		assert.True(t, strings.HasPrefix(cappedPEM, "[truncated]\n"))
		assert.NotContains(t, cappedPEM, "SECRETPEMBODY1234567890")
		assert.Contains(t, cappedPEM, "[REDACTED PRIVATE KEY]")
		assert.Contains(t, cappedPEM, "FINAL_EXIT_0")
	})
}

func TestBuildContextHandoffPrioritizesConversationOverCommandOutput(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Multi-step planning with verbose commands")

	// 6 runs: each has a user prompt, an assistant plan (~400 runes), and a huge 8,500-char command output.
	for i := 1; i <= 6; i++ {
		userText := fmt.Sprintf("Step %d: write plan %d, run tests, reply DONE_%d.", i, i, i)
		assistantText := fmt.Sprintf("Plan %d: %s DONE_%d", i, strings.Repeat("plan detail ", 30), i)
		run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000), userText, assistantText)

		cmdOut := strings.Repeat("verbose command line\n", 400) + fmt.Sprintf("VERDICT_RUN_%d_PASS\n", i)
		payload, _ := json.Marshal(map[string]any{
			"command":   fmt.Sprintf("go test ./pkg%d/...", i),
			"exit_code": 0,
			"output":    cmdOut,
		})
		_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      1,
			NativeItemId: fmt.Sprintf("cmd_%d", i),
			Kind:         model.AgentTurnItemKindCommand,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        fmt.Sprintf("go test ./pkg%d/...", i),
			Payload:      payload,
		})
		require.NoError(t, err)
	}

	// Budget comfortably fits all 12 conversation turns (~4,000 runes) + newest command output (~2,000 runes),
	// but CANNOT fit all 6 verbose command outputs (~12,000 extra runes).
	opts := HandoffOptions{
		MaxRuneBudget:         7200,
		MaxRecentTurns:        12,
		MaxTurnContentRunes:   3000,
		MaxCommandOutputRunes: DefaultHandoffCommandOutputRunes,
		IncludeToolSummaries:  true,
	}
	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, opts)
	require.NoError(t, err)
	require.NotNil(t, h)
	assert.True(t, h.Truncated)
	assert.Equal(t, 0, h.OmittedTurns, "no conversation turn should be dropped to make room for verbose command output")
	require.Len(t, h.RecentTurns, 12)

	// Every single user/assistant conversation turn from runs 1..6 must survive intact.
	rendered := renderCodexHandoffPrompt(h)
	assert.LessOrEqual(t, utf8.RuneCountInString(rendered), opts.MaxRuneBudget)
	for i := 1; i <= 6; i++ {
		assert.Contains(t, rendered, fmt.Sprintf("Step %d: write plan %d", i, i))
		assert.Contains(t, rendered, fmt.Sprintf("DONE_%d", i))
	}
	// Newest command's tail verdict must be kept, while the oldest command's verbose stdout was shed.
	assert.Contains(t, h.RecentTurns[11].Content, "VERDICT_RUN_6_PASS")
	assert.Contains(t, h.RecentTurns[11].Content, "[truncated]\n")
	assert.NotContains(t, h.RecentTurns[1].Content, "VERDICT_RUN_1_PASS")
	assert.Contains(t, h.RecentTurns[1].Content, "go test ./pkg1/...", "compact 1-line command summary must still remain")
}

func TestBuildContextHandoffPreservesLatestFileChangeInCrowdedHandoff(t *testing.T) {
	t.Run("keeps the last file change inside a crowded window ahead of middle turns", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		th := seedHandoffThread(t, st, rctx, "Crowded file change in window")

		// Run 1: user asks to fix export; assistant edits export.go (the ONLY file_change in the thread).
		run1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000,
			"Fix the export in server/export.go",
			strings.Repeat("Applied export fix details. ", 30),
		)
		fcPayload, _ := json.Marshal(map[string]any{
			"changes": []map[string]string{
				{"path": "server/export.go", "kind": "update"},
				{"path": "server/export_test.go", "kind": "update"},
			},
		})
		_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run1.Id,
			Ordinal:      1,
			NativeItemId: "fc_export",
			Kind:         model.AgentTurnItemKindFileChange,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "Update exports",
			Payload:      fcPayload,
		})
		require.NoError(t, err)

		// Runs 2..5: bulky follow-up conversation turns.
		for i := 2; i <= 5; i++ {
			seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000),
				fmt.Sprintf("Follow-up question %d %s", i, strings.Repeat("context ", 40)),
				fmt.Sprintf("Follow-up analysis %d %s", i, strings.Repeat("details ", 40)),
			)
		}

		// Run 6: final verification command + short done reply.
		run6 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 6000,
			"Run tests",
			"Done, all tests pass.",
		)
		_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run6.Id,
			Ordinal:      1,
			NativeItemId: "cmd_verify",
			Kind:         model.AgentTurnItemKindCommand,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "go test ./...",
			Payload:      json.RawMessage(`{"command":"go test ./...","exit_code":0,"output":"Tests passed"}`),
		})
		require.NoError(t, err)

		// Crowded budget (1,400 runes) forces omitting middle turns, yet must preserve run1's file_change!
		opts := HandoffOptions{
			MaxRuneBudget:        1400,
			MaxRecentTurns:       12,
			MaxTurnContentRunes:  400,
			IncludeToolSummaries: true,
		}
		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, opts)
		require.NoError(t, err)
		require.NotNil(t, h)
		assert.True(t, h.Truncated)
		assert.Greater(t, h.OmittedTurns, 0)

		rendered := renderCodexHandoffPrompt(h)
		assert.LessOrEqual(t, utf8.RuneCountInString(rendered), opts.MaxRuneBudget)
		assert.Contains(t, rendered, "server/export.go", "latest file_change must survive crowded handoff")
		assert.Contains(t, rendered, "go test ./...", "latest command summary must survive")
		assert.Contains(t, rendered, "Done, all tests pass.")
	})

	t.Run("preserves latest file change in Summary when it falls outside MaxRecentTurns", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		th := seedHandoffThread(t, st, rctx, "Older file change beyond recent window")

		run1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000,
			"Edit legacy router",
			"Updated router.",
		)
		_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run1.Id,
			Ordinal:      1,
			NativeItemId: "fc_old",
			Kind:         model.AgentTurnItemKindFileChange,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "Patch router",
			Payload:      json.RawMessage(`{"path":"server/router/legacy.go"}`),
		})
		require.NoError(t, err)

		// 12 more runs (24 turns > MaxRecentTurns=6) with noisy tool calls that would overflow Earlier tools/actions.
		for i := 2; i <= 13; i++ {
			r := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, int64(i*1000),
				fmt.Sprintf("Check step %d", i),
				fmt.Sprintf("Checked step %d", i),
			)
			_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
				RunId:        r.Id,
				Ordinal:      1,
				NativeItemId: fmt.Sprintf("tc_%d", i),
				Kind:         model.AgentTurnItemKindToolCall,
				Status:       model.AgentTurnItemStatusCompleted,
				Title:        fmt.Sprintf("inspect_%d", i),
				Payload:      json.RawMessage(fmt.Sprintf(`{"tool_name":"inspect_%d"}`, i)),
			})
			require.NoError(t, err)
		}

		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, HandoffOptions{
			MaxRuneBudget:        24000,
			MaxRecentTurns:       6,
			MaxTurnContentRunes:  3000,
			IncludeToolSummaries: true,
		})
		require.NoError(t, err)
		require.NotNil(t, h)
		require.Len(t, h.RecentTurns, 6)
		assert.Contains(t, h.Summary, "Latest file change: [file_change] Patch router: server/router/legacy.go")
	})

	t.Run("preserves latest file change inside a run with more than maxToolSummariesPerRun items", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		th := seedHandoffThread(t, st, rctx, "Busy run with late file_change")
		run := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000,
			"Audit and patch config",
			"Patched config after 10 checks.",
		)

		for i := 1; i <= 10; i++ {
			_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
				RunId:        run.Id,
				Ordinal:      i,
				NativeItemId: fmt.Sprintf("cmd_%d", i),
				Kind:         model.AgentTurnItemKindCommand,
				Status:       model.AgentTurnItemStatusCompleted,
				Title:        fmt.Sprintf("check_%d", i),
				Payload:      json.RawMessage(fmt.Sprintf(`{"command":"check_%d","exit_code":0}`, i)),
			})
			require.NoError(t, err)
		}
		_, err := st.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId:        run.Id,
			Ordinal:      11,
			NativeItemId: "fc_final",
			Kind:         model.AgentTurnItemKindFileChange,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "Update config",
			Payload:      json.RawMessage(`{"path":"server/config/defaults.go"}`),
		})
		require.NoError(t, err)

		h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
		require.NoError(t, err)
		require.NotNil(t, h)
		require.Len(t, h.RecentTurns, 2)
		assert.Contains(t, h.RecentTurns[1].Content, "server/config/defaults.go")
	})
}

func TestBuildContextHandoffDeduplicatesRunIDs(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())
	th := seedHandoffThread(t, st, rctx, "Deduplicate IDs")

	r1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "First prompt", "First answer")
	r2 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 2000, "Second prompt", "Second answer")

	// Run 3 has deleted trigger post -> assistant turn is the FIRST surviving entry for r3 and must keep r3.Id!
	resp3, err := host.CreatePost(rctx, &model.Post{
		Type:      model.PostTypeLLMBot,
		UserId:    th.BotUserId,
		ChannelId: th.ChannelId,
		RootId:    th.RootPostId,
		Message:   "Third answer without trigger post",
	})
	require.NoError(t, err)
	r3, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		TriggerPostId:  model.NewId(), // missing
		ResponsePostId: resp3.Id,
		DriverKind:     th.DriverKind,
		Status:         model.AgentRunStatusCompleted,
		CreateAt:       3000,
		CompletedAt:    3100,
	})
	require.NoError(t, err)

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonDriverSwitch, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)
	require.Len(t, h.RecentTurns, 5)

	assert.Equal(t, r1.Id, h.RecentTurns[0].RunID)
	assert.Empty(t, h.RecentTurns[1].RunID)
	assert.Equal(t, r2.Id, h.RecentTurns[2].RunID)
	assert.Empty(t, h.RecentTurns[3].RunID)
	assert.Equal(t, r3.Id, h.RecentTurns[4].RunID)

	raw, err := json.Marshal(h)
	require.NoError(t, err)
	serialized := string(raw)
	assert.Equal(t, 1, strings.Count(serialized, r1.Id), "run1 ID must appear only once in handoff JSON")
	assert.Equal(t, 1, strings.Count(serialized, r2.Id), "run2 ID must appear only once in handoff JSON")
	assert.Equal(t, 1, strings.Count(serialized, r3.Id), "run3 ID must appear only once in handoff JSON")
	assert.NotContains(t, serialized, th.Id, "thread ID should not be repeated across handoff entries")
}
