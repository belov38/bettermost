// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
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
	hugeStdout := strings.Repeat("verbose test log line\n", 500)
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
	assert.False(t, h.Truncated)
	require.Len(t, h.RecentTurns, 4)

	assert.Equal(t, "user", h.RecentTurns[0].Role)
	assert.Equal(t, run1.Id, h.RecentTurns[0].RunID)
	assert.Equal(t, "Inspect middleware layout", h.RecentTurns[0].Content)

	assert.Equal(t, "assistant", h.RecentTurns[1].Role)
	assert.Equal(t, run1.Id, h.RecentTurns[1].RunID)
	assert.Contains(t, h.RecentTurns[1].Content, "Found auth middleware")

	assert.Equal(t, "user", h.RecentTurns[2].Role)
	assert.Equal(t, run2.Id, h.RecentTurns[2].RunID)
	assert.Equal(t, "Now run unit tests and update auth.go", h.RecentTurns[2].Content)

	assert.Equal(t, "assistant", h.RecentTurns[3].Role)
	assert.Equal(t, run2.Id, h.RecentTurns[3].RunID)
	assert.Contains(t, h.RecentTurns[3].Content, "Updated auth.go and verified tests pass.")
	assert.Contains(t, h.RecentTurns[3].Content, "go test ./channels/web/...")
	assert.Contains(t, h.RecentTurns[3].Content, "server/channels/web/auth.go")
	assert.Contains(t, h.RecentTurns[3].Content, "code_search")
	assert.Contains(t, h.RecentTurns[3].Content, "Auth Migration Plan")
	assert.NotContains(t, h.RecentTurns[3].Content, "verbose test log line", "raw command stdout must not be dumped into handoff")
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

	// Run 2: ResponsePost deleted completely, fallback to completed text item.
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
		ResponsePostId: model.NewId(), // deleted post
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

	h, err := BuildContextHandoff(rctx, st, host, th, HandoffReasonSessionLost, DefaultHandoffOptions())
	require.NoError(t, err)
	require.NotNil(t, h)
	require.Len(t, h.RecentTurns, 3)

	assert.Equal(t, "assistant", h.RecentTurns[0].Role)
	assert.Equal(t, "Recovered assistant answer from final_text item", h.RecentTurns[0].Content)
	assert.Equal(t, "user", h.RecentTurns[1].Role)
	assert.Equal(t, "Follow-up question", h.RecentTurns[1].Content)
	assert.Equal(t, "assistant", h.RecentTurns[2].Role)
	assert.Equal(t, "Second recovered answer", h.RecentTurns[2].Content)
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
