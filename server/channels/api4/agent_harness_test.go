// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents/mockrunner"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func doAuthedJSONRequest(t *testing.T, client *model.Client4, method, path string, body any) (*http.Response, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		require.NoError(t, json.NewEncoder(&buf).Encode(body))
	}
	req, err := http.NewRequest(method, client.URL+path, &buf)
	require.NoError(t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+client.AuthToken)
	resp, err := client.HTTPClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()

	var out bytes.Buffer
	_, err = out.ReadFrom(resp.Body)
	require.NoError(t, err)
	return resp, out.Bytes()
}

func TestAgentHarnessDisabledByDefaultAndRuntimeToggle(t *testing.T) {
	th := Setup(t)
	th.LoginBasic(t)

	// Disabled by default -> /api/v4/harness/environment returns 404.
	resp, _ := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/environment", nil)
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)

	// Enable at runtime via UpdateConfig (no restart required).
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/environment", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	var env model.AgentEnvironment
	require.NoError(t, json.Unmarshal(raw, &env))
	assert.Equal(t, th.BasicUser.Id, env.OwnerUserId)
	assert.Empty(t, env.AuthTokenHash, "authtokenhash must be redacted from JSON response")
}

func TestAgentHarnessE2EWithMockRunnerAndOwnershipIsolation(t *testing.T) {
	th := Setup(t)
	th.LoginBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	userA := th.BasicUser
	clientA := th.Client

	clientB := th.CreateClient()
	th.LoginBasic2WithClient(t, clientB)

	// 1. Agents 2.x status & bare array /api/v4/agents + /plugins/mattermost-ai/ai_bots
	resp, raw := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/agents/status", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var statusResp model.AgentsIntegrityResponse
	require.NoError(t, json.Unmarshal(raw, &statusResp))
	assert.True(t, statusResp.Available)
	assert.Empty(t, statusResp.Reason)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/agents", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var agentsList []model.BridgeAgentInfo
	require.NoError(t, json.Unmarshal(raw, &agentsList))
	require.Len(t, agentsList, 1)
	assert.True(t, agentsList[0].IsDefault)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/plugins/mattermost-ai/ai_bots", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var botsResp agents.AIBotsResponse
	require.NoError(t, json.Unmarshal(raw, &botsResp))
	require.Len(t, botsResp.Bots, 1)
	assert.NotEmpty(t, botsResp.Bots[0].DMChannelID)

	// 2. Provision userA environment & rotate runner token to connect MockRunner.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/environment/token/rotate", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var rotateResp struct {
		Environment model.AgentEnvironment `json:"environment"`
		Token       string                 `json:"token"`
	}
	require.NoError(t, json.Unmarshal(raw, &rotateResp))
	require.NotEmpty(t, rotateResp.Token)
	require.Equal(t, userA.Id, rotateResp.Environment.OwnerUserId)

	// BYO provisioner explicitly rejects server-side secret sync with 501 Not Implemented.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPut, "/api/v4/harness/environment/secrets", map[string]any{
		"set": map[string]string{"OPENAI_API_KEY": "sk-secret-test"},
	})
	require.Equal(t, http.StatusNotImplemented, resp.StatusCode, string(raw))
	assert.NotContains(t, string(raw), "sk-secret-test")
	assert.Contains(t, string(raw), "api.agent_harness.secrets_not_supported.app_error")

	// 3. Connect MockRunner over real WSS to /api/v4/harness/runner/ws.
	wsURL := "ws" + strings.TrimPrefix(clientA.URL, "http") + "/api/v4/harness/runner/ws"
	runner := mockrunner.New(mockrunner.Config{
		WSSURL:          wsURL,
		Token:           rotateResp.Token,
		EnvironmentID:   rotateResp.Environment.Id,
		RequireApproval: true,
		ChunkDelay:      5 * time.Millisecond,
		ResponseChunks:  []string{"Analysis complete: ", "all checks passed."},
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	require.NoError(t, runner.Connect(ctx))
	defer runner.Close()

	// Wait for providers probed via runner.hello.
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/environment/providers", nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var provs []*model.AgentProviderInstance
		return json.Unmarshal(b, &provs) == nil && len(provs) == 3
	}, 3*time.Second, 20*time.Millisecond)

	// 4. Create thread with initial_prompt -> starts streaming turn & opens approval request.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/threads", map[string]any{
		"driver_kind":    "codex",
		"initial_prompt": "Run the test suite and verify everything passes",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	var createdThread model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &createdThread))
	assert.Equal(t, userA.Id, createdThread.OwnerUserId)

	// Wait until approval request is pending.
	var detail agents.ThreadDetail
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+createdThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		if err := json.Unmarshal(b, &detail); err != nil {
			return false
		}
		return len(detail.PendingRequests) == 1 && len(detail.Runs) == 1
	}, 3*time.Second, 20*time.Millisecond)

	reqID := detail.PendingRequests[0].Id
	runID := detail.Runs[0].Id
	respPostID := detail.Runs[0].ResponsePostId

	// 5. Ownership isolation: User B MUST receive 403 Forbidden across all of User A's resources!
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/api/v4/harness/threads/" + createdThread.Id, nil},
		{http.MethodPatch, "/api/v4/harness/threads/" + createdThread.Id, map[string]any{"title": "hacked"}},
		{http.MethodPost, "/api/v4/harness/threads/" + createdThread.Id + "/archive", nil},
		{http.MethodDelete, "/api/v4/harness/threads/" + createdThread.Id, nil},
		{http.MethodGet, "/api/v4/harness/runs/" + runID, nil},
		{http.MethodPost, "/api/v4/harness/requests/" + reqID + "/respond", map[string]any{"status": "approved"}},
		{http.MethodGet, "/plugins/mattermost-ai/conversations/" + createdThread.Id, nil},
		{http.MethodPost, "/plugins/mattermost-ai/post/" + respPostID + "/stop", nil},
		{http.MethodPost, "/plugins/mattermost-ai/post/" + respPostID + "/tool_call", map[string]any{"accepted_tool_ids": []string{reqID}}},
	} {
		r, b := doAuthedJSONRequest(t, clientB, tc.method, tc.path, tc.body)
		assert.Equal(t, http.StatusForbidden, r.StatusCode, "user B should get 403 on %s %s, got body=%s", tc.method, tc.path, string(b))
	}

	// 6. User A approves the runtime request -> run finishes and auto-title updates!
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/requests/"+reqID+"/respond", map[string]any{
		"status":   "approved",
		"response": map[string]any{"approved": true},
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	// Wait for run.completed and auto title.
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+createdThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var d agents.ThreadDetail
		if err := json.Unmarshal(b, &d); err != nil || len(d.Runs) == 0 {
			return false
		}
		return d.Runs[0].Status == model.AgentRunStatusCompleted && d.Thread.TitleSource == model.AgentTitleSourceAuto
	}, 3*time.Second, 20*time.Millisecond)

	// 7. GET /plugins/mattermost-ai/conversations/{id} returns full turns + rounds.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/plugins/mattermost-ai/conversations/"+createdThread.Id, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var conv agents.ConversationResponse
	require.NoError(t, json.Unmarshal(raw, &conv))
	assert.Equal(t, createdThread.Id, conv.ID)
	require.NotEmpty(t, conv.Turns)
	require.Len(t, conv.Rounds, 1)
	assert.Equal(t, "Analysis complete: all checks passed.", conv.Rounds[0].Text)
	assert.Equal(t, "Analyzing prompt...", conv.Rounds[0].Reasoning.Summary)
	assert.GreaterOrEqual(t, len(conv.Rounds[0].ToolCalls), 1)

	// Verify /plugins/mattermost-ai/ai_threads lists the active thread.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/plugins/mattermost-ai/ai_threads", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var aiThreads []agents.RawAIThread
	require.NoError(t, json.Unmarshal(raw, &aiThreads))
	require.Len(t, aiThreads, 1)
	assert.Equal(t, createdThread.Id, aiThreads[0].ID)

	// 8. DM thread reply hook: posting a normal Mattermost reply in the DM thread automatically triggers a turn!
	// And verify Agents 2.x POST /plugins/mattermost-ai/post/{postId}/tool_call resolves the pending approval.
	dmReply, _, err := clientA.CreatePost(ctx, &model.Post{
		ChannelId: createdThread.ChannelId,
		RootId:    createdThread.RootPostId,
		Message:   "Follow-up via regular DM reply",
	})
	require.NoError(t, err)
	require.NotEmpty(t, dmReply.Id)

	var detail2 agents.ThreadDetail
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+createdThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		if err := json.Unmarshal(b, &detail2); err != nil {
			return false
		}
		return len(detail2.Runs) == 2 && len(detail2.PendingRequests) == 1
	}, 3*time.Second, 20*time.Millisecond)

	run2 := detail2.Runs[1]
	req2 := detail2.PendingRequests[0]
	assert.Equal(t, dmReply.Id, run2.TriggerPostId)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/plugins/mattermost-ai/post/"+run2.ResponsePostId+"/tool_call", map[string]any{
		"accepted_tool_ids": []string{req2.NativeRequestId},
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/runs/"+run2.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var rd agents.RunDetail
		return json.Unmarshal(b, &rd) == nil && rd.Run.Status == model.AgentRunStatusCompleted
	}, 3*time.Second, 20*time.Millisecond)

	// 9. Simulate disconnect + reconnect replay of terminal frame -> run remains cleanly completed.
	require.NoError(t, runner.SimulateDisconnectAndReplayLast(ctx, runID))

	// 10. Archive thread -> sets archived_at > 0 and sends server.unload_thread to MockRunner!
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/threads/"+createdThread.Id+"/archive", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var archived model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &archived))
	assert.Greater(t, archived.ArchivedAt, int64(0))

	require.Eventually(t, func() bool {
		for _, id := range runner.UnloadedThreads() {
			if id == createdThread.Id {
				return true
			}
		}
		return false
	}, 2*time.Second, 20*time.Millisecond)

	// 11. Delete thread -> 204 No Content.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodDelete, "/api/v4/harness/threads/"+createdThread.Id, nil)
	require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))

	// 12. Mobile first DM root post (RootId == "") automatically creates AgentThread and starts 1 run!
	dmRootPost, _, err := clientA.CreatePost(ctx, &model.Post{
		ChannelId: botsResp.Bots[0].DMChannelID,
		Message:   "First message straight from Mobile DM",
	})
	require.NoError(t, err)

	var dmThread *model.AgentThread
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var list []*model.AgentThread
		if err := json.Unmarshal(b, &list); err != nil {
			return false
		}
		for _, item := range list {
			if item.RootPostId == dmRootPost.Id {
				dmThread = item
				return true
			}
		}
		return false
	}, 3*time.Second, 20*time.Millisecond)
	require.NotNil(t, dmThread)

	// Verify REST POST /threads/{id}/messages creates exactly ONE additional run (no double dispatch from CreatePost hook).
	var dmDetail agents.ThreadDetail
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+dmThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		return json.Unmarshal(b, &dmDetail) == nil && len(dmDetail.Runs) == 1 && len(dmDetail.PendingRequests) == 1
	}, 3*time.Second, 20*time.Millisecond)

	// Approve run 1 so thread is idle, then call REST POST /messages.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/requests/"+dmDetail.PendingRequests[0].Id+"/respond", map[string]any{
		"status": "approved",
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/runs/"+dmDetail.Runs[0].Id, nil)
		var rd agents.RunDetail
		return r.StatusCode == http.StatusOK && json.Unmarshal(b, &rd) == nil && rd.Run.Status == model.AgentRunStatusCompleted
	}, 3*time.Second, 20*time.Millisecond)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/threads/"+dmThread.Id+"/messages", map[string]any{
		"prompt": "Single REST turn without hook duplicate",
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	// Give async hooks a moment and assert total runs == 2 (not 3!).
	time.Sleep(150 * time.Millisecond)
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+dmThread.Id, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &dmDetail))
	assert.Len(t, dmDetail.Runs, 2, "REST /messages must not double-dispatch via CreatePost hook")

	// 13. Runtime disable disconnects live runner WSS connection immediately.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(false)
	})
	require.Eventually(t, func() bool {
		return !th.App.AgentHarness().Gateway().IsConnected(rotateResp.Environment.Id)
	}, 2*time.Second, 20*time.Millisecond)
}

func TestAgentHarnessSystemBotCollisionFailClosed(t *testing.T) {
	th := Setup(t)
	th.LoginBasic(t)

	squattedUsername := "squatted-ai-" + model.NewId()[:6]
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.HarnessSettings.SystemBotUsername = new(squattedUsername)
	})

	// Pre-create an untrusted user-owned bot occupying the configured SystemBotUsername.
	squattedBot, appErr := th.App.CreateBot(th.Context, &model.Bot{
		Username:    squattedUsername,
		DisplayName: "Untrusted Bot",
		OwnerId:     th.BasicUser.Id,
	})
	require.Nil(t, appErr)
	require.False(t, squattedBot.IsAgent)

	// Calling /plugins/mattermost-ai/ai_bots must fail closed and NEVER adopt or promote the squatted bot!
	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/plugins/mattermost-ai/ai_bots", nil)
	assert.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), "api.agent_harness.system_bot_collision.app_error")

	reloadedBot, appErr := th.App.GetBot(th.Context, squattedBot.UserId, true)
	require.Nil(t, appErr)
	assert.False(t, reloadedBot.IsAgent, "pre-existing user bot must never be promoted to IsAgent=true")
}

func TestAgentHarnessCompatPluginSubpath(t *testing.T) {
	th := Setup(t)
	th.LoginBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.ServiceSettings.SiteURL = new("http://localhost:8065/subpath")
	})

	// Exercise ServePluginRequest directly with a subpath-prefixed request URL.
	req, err := http.NewRequest(http.MethodGet, th.Client.URL+"/subpath/plugins/mattermost-ai/ai_bots", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+th.Client.AuthToken)

	// Route through Channels.ServePluginRequest via a test recorder with mux vars populated.
	rec := httptest.NewRecorder()
	req = mux.SetURLVars(req, map[string]string{"plugin_id": model.PluginIdAI})
	th.App.Channels().ServePluginRequest(rec, req)

	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var botsResp agents.AIBotsResponse
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &botsResp))
	require.Len(t, botsResp.Bots, 1)
}

func TestAgentHarnessSystemBotSelfHealAndDisabledWSJSONError(t *testing.T) {
	th := Setup(t)
	th.LoginBasic(t)

	botUsername := "selfheal-ai-" + model.NewId()[:6]
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.HarnessSettings.SystemBotUsername = new(botUsername)
	})

	// 1. Create trusted system bot normally via /plugins/mattermost-ai/ai_bots.
	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/plugins/mattermost-ai/ai_bots", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var firstBots agents.AIBotsResponse
	require.NoError(t, json.Unmarshal(raw, &firstBots))
	require.Len(t, firstBots.Bots, 1)
	botID := firstBots.Bots[0].ID

	// 2. Simulate partial failure where System store pointer was lost/not persisted.
	_, err := th.App.Srv().Store().System().PermanentDeleteByName("agent_harness_system_bot_id")
	require.NoError(t, err)

	// 3. Re-calling /plugins/mattermost-ai/ai_bots must self-heal our own trusted system bot and re-persist System store key.
	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodGet, "/plugins/mattermost-ai/ai_bots", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var healedBots agents.AIBotsResponse
	require.NoError(t, json.Unmarshal(raw, &healedBots))
	require.Len(t, healedBots.Bots, 1)
	assert.Equal(t, botID, healedBots.Bots[0].ID)

	sysRow, err := th.App.Srv().Store().System().GetByName("agent_harness_system_bot_id")
	require.NoError(t, err)
	assert.Equal(t, botID, sysRow.Value)

	// 4. When harness is disabled, pre-upgrade /api/v4/harness/runner/ws returns localized JSON model.AppError (not text/plain).
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(false)
	})
	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/runner/ws", nil)
	assert.Equal(t, http.StatusNotFound, resp.StatusCode, string(raw))
	assert.Contains(t, resp.Header.Get("Content-Type"), "application/json")
	var appErr model.AppError
	require.NoError(t, json.Unmarshal(raw, &appErr))
	assert.Equal(t, "api.agent_harness.disabled.app_error", appErr.Id)
}

func doScopedTokenRequest(t *testing.T, client *model.Client4, method, path, token, contentType string, body io.Reader, extraHeaders map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, client.URL+path, body)
	require.NoError(t, err)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range extraHeaders {
		req.Header.Set(k, v)
	}
	resp, err := client.HTTPClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp, data
}

func TestAgentHarnessScopedAttachmentsDownloadAndUpload(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.LoginBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// Create thread + queued run via REST.
	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/threads", map[string]any{
		"driver_kind":    "codex",
		"initial_prompt": "Inspect attached file",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	var thread model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &thread))

	detail, err := th.App.AgentHarness().GetThreadDetail(th.Context, thread.Id)
	require.NoError(t, err)
	require.Len(t, detail.Runs, 1)
	run := detail.Runs[0]

	// Upload two files into the thread's DM channel: one authorized for the run, one NOT in AllowedFileIDs.
	allowedContent := []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">hello-attachment</svg>`)
	allowedFI, appErr := th.App.UploadFileX(th.Context, thread.ChannelId, "diagram.svg", bytes.NewReader(allowedContent),
		app.UploadFileSetUserId(th.BasicUser.Id), app.UploadFileSetTimestamp(time.Now()))
	require.Nil(t, appErr)

	unauthFI, appErr := th.App.UploadFileX(th.Context, thread.ChannelId, "secret.txt", strings.NewReader("not-in-claims"),
		app.UploadFileSetUserId(th.BasicUser.Id), app.UploadFileSetTimestamp(time.Now()))
	require.Nil(t, appErr)

	scopedTok, err := th.App.AgentHarness().IssueScopedRunToken(&thread, run, []string{allowedFI.Id}, agents.DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	// 1. Download authorized attachment -> 200 OK with safe anti-XSS headers.
	resp, body := doScopedTokenRequest(t, th.Client, http.MethodGet,
		"/api/v4/harness/runs/"+run.Id+"/attachments/"+allowedFI.Id,
		scopedTok, "", nil, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(body))
	assert.Equal(t, allowedContent, body)
	assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
	assert.Contains(t, resp.Header.Get("Content-Disposition"), "attachment")

	// 2. Download file NOT in AllowedFileIDs -> 403 Forbidden.
	resp, body = doScopedTokenRequest(t, th.Client, http.MethodGet,
		"/api/v4/harness/runs/"+run.Id+"/attachments/"+unauthFI.Id,
		scopedTok, "", nil, nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, string(body))

	// 3. Upload attachment via multipart/form-data with traversal filename -> 201 Created with sanitized name.
	var mpBuf bytes.Buffer
	mpWriter := multipart.NewWriter(&mpBuf)
	part, err := mpWriter.CreateFormFile("file", "../../evil/output.txt")
	require.NoError(t, err)
	_, err = part.Write([]byte("runner output payload"))
	require.NoError(t, err)
	require.NoError(t, mpWriter.Close())

	resp, body = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+run.Id+"/attachments",
		scopedTok, mpWriter.FormDataContentType(), &mpBuf, nil)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(body))
	var uploadResp struct {
		FileID   string `json:"file_id"`
		Name     string `json:"name"`
		MimeType string `json:"mime_type"`
		Size     int64  `json:"size"`
	}
	require.NoError(t, json.Unmarshal(body, &uploadResp))
	assert.NotEmpty(t, uploadResp.FileID)
	assert.Equal(t, "output.txt", uploadResp.Name)
	assert.Equal(t, int64(len("runner output payload")), uploadResp.Size)

	uploadedFI, appErr := th.App.GetFileInfo(th.Context, uploadResp.FileID)
	require.Nil(t, appErr)
	assert.Equal(t, thread.ChannelId, uploadedFI.ChannelId)
	assert.Equal(t, thread.BotUserId, uploadedFI.CreatorId)

	// 4. Upload attachment via raw body + X-Bettermost-Filename -> 201 Created.
	resp, body = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+run.Id+"/attachments",
		scopedTok, "text/markdown", strings.NewReader("# Summary"),
		map[string]string{"X-Bettermost-Filename": "../report.md"})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(body))
	require.NoError(t, json.Unmarshal(body, &uploadResp))
	assert.Equal(t, "report.md", uploadResp.Name)

	// 5. Enforce MaxFileSize limit -> 413 Request Entity Too Large.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.FileSettings.MaxFileSize = new(int64(32))
	})
	resp, body = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+run.Id+"/attachments",
		scopedTok, "application/octet-stream", bytes.NewReader(bytes.Repeat([]byte("x"), 128)),
		map[string]string{"X-Bettermost-Filename": "too-big.bin"})
	assert.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode, string(body))

	// 6. Revoke run (mark completed) -> token immediately rejected with 401!
	require.NoError(t, th.App.Srv().Store().AgentHarness().UpdateRunStatus(
		th.Context, run.Id, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis(),
	))
	resp, body = doScopedTokenRequest(t, th.Client, http.MethodGet,
		"/api/v4/harness/runs/"+run.Id+"/attachments/"+allowedFI.Id,
		scopedTok, "", nil, nil)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, string(body))

	resp, body = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+run.Id+"/attachments",
		scopedTok, "text/plain", strings.NewReader("nope"),
		map[string]string{"X-Bettermost-Filename": "revoked.txt"})
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, string(body))
}

func TestAgentHarnessMCPE2E(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.LoginBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// Create a private channel owned by BasicUser2 (BasicUser is NOT a member).
	privateChan := th.CreatePrivateChannel(t)
	appErr := th.App.RemoveUserFromChannel(th.Context, th.BasicUser.Id, th.BasicUser.Id, privateChan)
	require.Nil(t, appErr)
	_, appErr = th.App.AddUserToChannel(th.Context, th.BasicUser2, privateChan, false)
	require.Nil(t, appErr)
	_, _, appErr = th.App.CreatePost(th.Context, &model.Post{
		UserId:    th.BasicUser2.Id,
		ChannelId: privateChan.Id,
		Message:   "TOP SECRET PRIVATE MESSAGE",
	}, privateChan, model.CreatePostFlags{})
	require.Nil(t, appErr)

	// Create a public post in BasicChannel where BasicUser IS a member.
	_, _, appErr = th.App.CreatePost(th.Context, &model.Post{
		UserId:    th.BasicUser.Id,
		ChannelId: th.BasicChannel.Id,
		Message:   "Visible engineering status update",
	}, th.BasicChannel, model.CreatePostFlags{})
	require.Nil(t, appErr)

	// Create agent thread & active run.
	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/threads", map[string]any{
		"driver_kind":    "codex",
		"initial_prompt": "Check channels and reply",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	var thread model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &thread))

	detail, err := th.App.AgentHarness().GetThreadDetail(th.Context, thread.Id)
	require.NoError(t, err)
	require.Len(t, detail.Runs, 1)
	run := detail.Runs[0]

	scopedTok, err := th.App.AgentHarness().IssueScopedRunToken(&thread, run, nil, agents.DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	// 1. MCP initialize
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize"}`), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), `"bettermost-mcp"`)

	// 2. MCP tools/list
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), "bettermost_post_thread_reply")

	// 3. bettermost_get_channel_messages: allowed channel succeeds, private channel denied!
	allowedCall, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "bettermost_get_channel_messages",
			"arguments": map[string]any{"channel_id": th.BasicChannel.Id, "limit": 10},
		},
	})
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", bytes.NewReader(allowedCall), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), "Visible engineering status update")

	forbiddenCall, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "bettermost_get_channel_messages",
			"arguments": map[string]any{"channel_id": privateChan.Id, "limit": 10},
		},
	})
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", bytes.NewReader(forbiddenCall), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), `"isError":true`)
	assert.NotContains(t, string(raw), "TOP SECRET PRIVATE MESSAGE")

	// 4. bettermost_get_user returns safe fields only (no email/password)
	userCall, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "bettermost_get_user",
			"arguments": map[string]any{"username": th.BasicUser.Username},
		},
	})
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", bytes.NewReader(userCall), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), th.BasicUser.Username)
	assert.NotContains(t, string(raw), th.BasicUser.Email)

	// 5. bettermost_post_thread_reply posts reply as bot in current thread
	replyCall, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      6,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "bettermost_post_thread_reply",
			"arguments": map[string]any{"message": "MCP automated reply"},
		},
	})
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", bytes.NewReader(replyCall), nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.Contains(t, string(raw), "MCP automated reply")
	assert.NotContains(t, string(raw), `"isError":true`)

	// 6. Revoke run -> MCP immediately returns 401
	require.NoError(t, th.App.Srv().Store().AgentHarness().UpdateRunStatus(
		th.Context, run.Id, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis(),
	))
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		scopedTok, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"ping"}`), nil)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, string(raw))
}

func TestAgentHarnessSecurityParityP0AndP1(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.LoginBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.GuestAccountsSettings.Enable = new(true)
	})

	// --- [P0] system_user_manager MUST NOT read another user's private channel or DM via MCP ---
	userMgr := th.CreateUser(t)
	th.LinkUserToTeam(t, userMgr, th.BasicTeam)
	_, appErr := th.App.UpdateUserRoles(th.Context, userMgr.Id, model.SystemUserRoleId+" "+model.SystemUserManagerRoleId, false)
	require.Nil(t, appErr)

	userMgrClient := th.CreateClient()
	_, _, loginErr := userMgrClient.Login(context.Background(), userMgr.Email, userMgr.Password)
	require.NoError(t, loginErr)

	// Private channel owned by BasicUser2 (userMgr is NOT a member).
	victimPrivChan := th.CreatePrivateChannel(t)
	require.Nil(t, th.App.RemoveUserFromChannel(th.Context, th.BasicUser.Id, th.BasicUser.Id, victimPrivChan))
	_, appErr = th.App.AddUserToChannel(th.Context, th.BasicUser2, victimPrivChan, false)
	require.Nil(t, appErr)
	privRootPost, _, appErr := th.App.CreatePost(th.Context, &model.Post{
		UserId:    th.BasicUser2.Id,
		ChannelId: victimPrivChan.Id,
		Message:   "SUPER SECRET PRIVATE CHANNEL CONTENT",
	}, victimPrivChan, model.CreatePostFlags{})
	require.Nil(t, appErr)

	// DM between BasicUser and BasicUser2 (userMgr is NOT a participant).
	victimDM, appErr := th.App.GetOrCreateDirectChannel(th.Context, th.BasicUser.Id, th.BasicUser2.Id)
	require.Nil(t, appErr)
	dmRootPost, _, appErr := th.App.CreatePost(th.Context, &model.Post{
		UserId:    th.BasicUser.Id,
		ChannelId: victimDM.Id,
		Message:   "SUPER SECRET DM CONTENT",
	}, victimDM, model.CreatePostFlags{})
	require.Nil(t, appErr)

	// Create agent thread & run owned by userMgr.
	resp, raw := doAuthedJSONRequest(t, userMgrClient, http.MethodPost, "/api/v4/harness/threads", map[string]any{
		"driver_kind":    "codex",
		"initial_prompt": "Attempt cross-channel read",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	var mgrThread model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &mgrThread))
	mgrDetail, err := th.App.AgentHarness().GetThreadDetail(th.Context, mgrThread.Id)
	require.NoError(t, err)
	require.Len(t, mgrDetail.Runs, 1)
	mgrRun := mgrDetail.Runs[0]

	mgrTok, err := th.App.AgentHarness().IssueScopedRunToken(&mgrThread, mgrRun, nil, agents.DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	callMCPTool := func(tok, name string, args map[string]any) (*http.Response, string) {
		body, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "tools/call",
			"params":  map[string]any{"name": name, "arguments": args},
		})
		r, b := doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
			tok, "application/json", bytes.NewReader(body), nil)
		return r, string(b)
	}

	// system_user_manager MUST be blocked on private channel & DM via both tools!
	for _, tc := range []struct {
		tool   string
		args   map[string]any
		secret string
	}{
		{"bettermost_get_channel_messages", map[string]any{"channel_id": victimPrivChan.Id}, "SUPER SECRET PRIVATE CHANNEL CONTENT"},
		{"bettermost_get_thread", map[string]any{"root_post_id": privRootPost.Id}, "SUPER SECRET PRIVATE CHANNEL CONTENT"},
		{"bettermost_get_channel_messages", map[string]any{"channel_id": victimDM.Id}, "SUPER SECRET DM CONTENT"},
		{"bettermost_get_thread", map[string]any{"root_post_id": dmRootPost.Id}, "SUPER SECRET DM CONTENT"},
	} {
		r, out := callMCPTool(mgrTok, tc.tool, tc.args)
		require.Equal(t, http.StatusOK, r.StatusCode, out)
		assert.Contains(t, out, `"isError":true`, "system_user_manager must be denied on %s", tc.tool)
		assert.NotContains(t, out, tc.secret)
	}

	// --- [P1] bettermost_get_user: ShowFullName=false sanitization & guest visibility restriction ---
	targetUser := th.CreateUser(t)
	targetUser.FirstName = "HiddenFirst"
	targetUser.LastName = "HiddenLast"
	_, appErr = th.App.UpdateUser(th.Context, targetUser, false)
	require.Nil(t, appErr)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.PrivacySettings.ShowFullName = new(false)
	})
	r, out := callMCPTool(mgrTok, "bettermost_get_user", map[string]any{"user_id": targetUser.Id})
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.Contains(t, out, targetUser.Username)
	assert.NotContains(t, out, "HiddenFirst")
	assert.NotContains(t, out, "HiddenLast")

	// Guest user in no shared team/channel with targetUser cannot see targetUser via bettermost_get_user.
	guest := th.CreateGuestUser(t)
	guestThread, guestRun, err := th.App.AgentHarness().CreateThread(th.Context, guest.Id, agents.CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "Guest thread",
	})
	require.NoError(t, err)
	require.NotNil(t, guestRun)
	guestTok, err := th.App.AgentHarness().IssueScopedRunToken(guestThread, guestRun, nil, agents.DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	r, out = callMCPTool(guestTok, "bettermost_get_user", map[string]any{"user_id": targetUser.Id})
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.Contains(t, out, `"isError":true`)
	assert.NotContains(t, out, targetUser.Username)

	// --- [P2] User PUT /harness/environment rejects tailscale_* and Unicode-folded tailſcale_* metadata keys ---
	resp, raw = doAuthedJSONRequest(t, userMgrClient, http.MethodPut, "/api/v4/harness/environment", map[string]any{
		"metadata": map[string]any{"tailscale_node_name": "evil-node"},
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode, string(raw))

	resp, raw = doAuthedJSONRequest(t, userMgrClient, http.MethodPut, "/api/v4/harness/environment", map[string]any{
		"metadata": map[string]any{"tail\u017fcale_node_name": ""},
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode, string(raw))

	// --- [P2-2] bettermost_get_thread deterministically returns chronological oldest posts when replies > limit ---
	chronoRoot, _, appErr := th.App.CreatePost(th.Context, &model.Post{
		UserId:    userMgr.Id,
		ChannelId: th.BasicChannel.Id,
		Message:   "chrono-root-0",
	}, th.BasicChannel, model.CreatePostFlags{})
	require.Nil(t, appErr)
	for i := 1; i <= 5; i++ {
		time.Sleep(2 * time.Millisecond)
		reply := &model.Post{
			UserId:    userMgr.Id,
			ChannelId: th.BasicChannel.Id,
			RootId:    chronoRoot.Id,
			Message:   fmt.Sprintf("chrono-reply-%d", i),
		}
		_, _, pErr := th.App.CreatePost(th.Context, reply, th.BasicChannel, model.CreatePostFlags{})
		require.Nil(t, pErr)
	}
	r, out = callMCPTool(mgrTok, "bettermost_get_thread", map[string]any{
		"root_post_id": chronoRoot.Id,
		"limit":        3,
	})
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.NotContains(t, out, `"isError":true`)
	assert.Contains(t, out, "chrono-root-0")
	assert.Contains(t, out, "chrono-reply-1")
	assert.Contains(t, out, "chrono-reply-2")
	assert.NotContains(t, out, "chrono-reply-5")

	// --- [P2-5] PostThreadReply enforces owner create_post permission ---
	th.RemovePermissionFromRole(t, model.PermissionCreatePost.Id, model.ChannelUserRoleId)
	th.RemovePermissionFromRole(t, model.PermissionCreatePost.Id, model.SystemUserRoleId)
	r, out = callMCPTool(mgrTok, "bettermost_post_thread_reply", map[string]any{
		"message": "blocked without create_post",
	})
	th.AddPermissionToRole(t, model.PermissionCreatePost.Id, model.ChannelUserRoleId)
	th.AddPermissionToRole(t, model.PermissionCreatePost.Id, model.SystemUserRoleId)
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.Contains(t, out, `"isError":true`)

	// --- [P1] EnableFileAttachments=false blocks upload, download, and MCP reply with file_ids ---
	allowedFI, appErr := th.App.UploadFileX(th.Context, mgrThread.ChannelId, "note.txt", strings.NewReader("payload"),
		app.UploadFileSetUserId(userMgr.Id), app.UploadFileSetTimestamp(time.Now()))
	require.Nil(t, appErr)
	mgrTokWithFile, err := th.App.AgentHarness().IssueScopedRunToken(&mgrThread, mgrRun, []string{allowedFI.Id}, agents.DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.FileSettings.EnableFileAttachments = new(false)
	})
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+mgrRun.Id+"/attachments",
		mgrTokWithFile, "text/plain", strings.NewReader("blocked"),
		map[string]string{"X-Bettermost-Filename": "blocked.txt"})
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, string(raw))

	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodGet,
		"/api/v4/harness/runs/"+mgrRun.Id+"/attachments/"+allowedFI.Id,
		mgrTokWithFile, "", nil, nil)
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, string(raw))

	r, out = callMCPTool(mgrTokWithFile, "bettermost_post_thread_reply", map[string]any{
		"message":  "with file while disabled",
		"file_ids": []string{allowedFI.Id},
	})
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.Contains(t, out, `"isError":true`)

	// Re-enable file attachments and test per-run upload quota (> 20 -> 429).
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.FileSettings.EnableFileAttachments = new(true)
	})
	for i := 0; i < agents.MaxAttachmentsPerRun; i++ {
		resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost,
			"/api/v4/harness/runs/"+mgrRun.Id+"/attachments",
			mgrTokWithFile, "text/plain", strings.NewReader("ok"),
			map[string]string{"X-Bettermost-Filename": "q.txt"})
		require.Equal(t, http.StatusCreated, resp.StatusCode, "upload %d failed: %s", i, string(raw))
	}
	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+mgrRun.Id+"/attachments",
		mgrTokWithFile, "text/plain", strings.NewReader("over-quota"),
		map[string]string{"X-Bettermost-Filename": "over.txt"})
	assert.Equal(t, http.StatusTooManyRequests, resp.StatusCode, string(raw))

	// --- [P1] PostThreadReply with file_ids denied when owner lacks PermissionUploadFile ---
	th.RemovePermissionFromRole(t, model.PermissionUploadFile.Id, model.SystemUserRoleId)
	th.RemovePermissionFromRole(t, model.PermissionUploadFile.Id, model.ChannelUserRoleId)
	defer func() {
		th.AddPermissionToRole(t, model.PermissionUploadFile.Id, model.SystemUserRoleId)
		th.AddPermissionToRole(t, model.PermissionUploadFile.Id, model.ChannelUserRoleId)
	}()

	r, out = callMCPTool(mgrTokWithFile, "bettermost_post_thread_reply", map[string]any{
		"message":  "no upload_file perm",
		"file_ids": []string{allowedFI.Id},
	})
	require.Equal(t, http.StatusOK, r.StatusCode, out)
	assert.Contains(t, out, `"isError":true`)

	// Restore upload_file permission before archived-channel check.
	th.AddPermissionToRole(t, model.PermissionUploadFile.Id, model.SystemUserRoleId)
	th.AddPermissionToRole(t, model.PermissionUploadFile.Id, model.ChannelUserRoleId)

	// --- [P1] Upload to archived channel returns 403 ---
	mgrCh, appErr := th.App.GetChannel(th.Context, mgrThread.ChannelId)
	require.Nil(t, appErr)
	require.NoError(t, th.App.Srv().Store().Channel().Delete(mgrCh.Id, model.GetMillis()))
	th.App.Srv().Store().Channel().InvalidateChannel(mgrCh.Id)

	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost,
		"/api/v4/harness/runs/"+mgrRun.Id+"/attachments",
		mgrTokWithFile, "text/plain", strings.NewReader("archived"),
		map[string]string{"X-Bettermost-Filename": "arch.txt"})
	assert.Equal(t, http.StatusForbidden, resp.StatusCode, string(raw))

	// Restore channel before owner deactivation check.
	require.NoError(t, th.App.Srv().Store().Channel().Restore(mgrCh.Id, model.GetMillis()))
	th.App.Srv().Store().Channel().InvalidateChannel(mgrCh.Id)

	// --- [P1] Owner deactivation immediately revokes active bmrt_ token for MCP & attachments ---
	_, appErr = th.App.UpdateActive(th.Context, userMgr, false)
	require.Nil(t, appErr)

	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodPost, "/api/v4/harness/mcp",
		mgrTokWithFile, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":99,"method":"ping"}`), nil)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, string(raw))

	resp, raw = doScopedTokenRequest(t, th.Client, http.MethodGet,
		"/api/v4/harness/runs/"+mgrRun.Id+"/attachments/"+allowedFI.Id,
		mgrTokWithFile, "", nil, nil)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode, string(raw))
}

func TestAgentHarnessDMPostAutoTrigger(t *testing.T) {
	th := Setup(t).InitBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// Provision user's environment and connect a live mockrunner over WSS.
	resp, raw := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/environment", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var env model.AgentEnvironment
	require.NoError(t, json.Unmarshal(raw, &env))

	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/environment/token/rotate", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var rot struct {
		Token string `json:"token"`
	}
	require.NoError(t, json.Unmarshal(raw, &rot))

	wsURL := "ws" + strings.TrimPrefix(th.Client.URL, "http") + "/api/v4/harness/runner/ws"
	mr := mockrunner.New(mockrunner.Config{
		WSSURL:         wsURL,
		EnvironmentID:  env.Id,
		Token:          rot.Token,
		ChunkDelay:     5 * time.Millisecond,
		ResponseChunks: []string{"DM auto-trigger reply."},
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	require.NoError(t, mr.Connect(ctx))
	defer mr.Close()

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/environment", nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var cur model.AgentEnvironment
		_ = json.Unmarshal(b, &cur)
		return cur.Status == model.AgentEnvStatusReady
	}, 5*time.Second, 50*time.Millisecond)

	// Discover the system agent bot & DM channel via Agents 2.x compat endpoint.
	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/agents/ai_bots", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var botsResp struct {
		Bots []struct {
			ID          string `json:"id"`
			DMChannelID string `json:"dmChannelID"`
		} `json:"bots"`
	}
	require.NoError(t, json.Unmarshal(raw, &botsResp))
	require.NotEmpty(t, botsResp.Bots)
	dmChannelID := botsResp.Bots[0].DMChannelID
	require.NotEmpty(t, dmChannelID)

	// 1. User types a regular DM message via standard POST /api/v4/posts (no /harness/threads call).
	rootPost, _, err := th.Client.CreatePost(context.Background(), &model.Post{
		ChannelId: dmChannelID,
		Message:   "Hello directly from DM composer!",
	})
	require.NoError(t, err)
	require.NotEmpty(t, rootPost.Id)

	// An AgentThread must be auto-created for rootPost.Id and its first run must complete!
	var autoThread model.AgentThread
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/threads", nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var threads []model.AgentThread
		if json.Unmarshal(b, &threads) != nil {
			return false
		}
		for _, tr := range threads {
			if tr.RootPostId == rootPost.Id {
				autoThread = tr
				return true
			}
		}
		return false
	}, 5*time.Second, 50*time.Millisecond)

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/threads/"+autoThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var detail agents.ThreadDetail
		if json.Unmarshal(b, &detail) != nil || len(detail.Runs) != 1 {
			return false
		}
		return detail.Runs[0].Status == model.AgentRunStatusCompleted
	}, 5*time.Second, 50*time.Millisecond)

	// 2. Follow-up reply via standard POST /api/v4/posts (with RootId) must auto-trigger a 2nd run!
	_, _, err = th.Client.CreatePost(context.Background(), &model.Post{
		ChannelId: dmChannelID,
		RootId:    rootPost.Id,
		Message:   "Follow-up directly from thread reply box!",
	})
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/threads/"+autoThread.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var detail agents.ThreadDetail
		if json.Unmarshal(b, &detail) != nil || len(detail.Runs) != 2 {
			return false
		}
		return detail.Runs[0].Status == model.AgentRunStatusCompleted && detail.Runs[1].Status == model.AgentRunStatusCompleted
	}, 5*time.Second, 50*time.Millisecond)

	// 3. Archive the thread -> a subsequent reply via POST /api/v4/posts MUST NOT start a 3rd run.
	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodPost, "/api/v4/harness/threads/"+autoThread.Id+"/archive", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	_, _, err = th.Client.CreatePost(context.Background(), &model.Post{
		ChannelId: dmChannelID,
		RootId:    rootPost.Id,
		Message:   "Should not trigger after archive",
	})
	require.NoError(t, err)
	time.Sleep(300 * time.Millisecond)

	resp, raw = doAuthedJSONRequest(t, th.Client, http.MethodGet, "/api/v4/harness/threads/"+autoThread.Id, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var finalDetail agents.ThreadDetail
	require.NoError(t, json.Unmarshal(raw, &finalDetail))
	assert.Len(t, finalDetail.Runs, 2, "archived thread must not spawn a new run on DM post")
}

func TestAgentHarnessChannelMentions(t *testing.T) {
	th := Setup(t).InitBasic(t)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
		cfg.HarnessSettings.EnableChannelMentions = new(false)
	})

	userA := th.BasicUser
	clientA := th.Client

	userB := th.BasicUser2
	clientB := th.CreateClient()
	th.LoginBasic2WithClient(t, clientB)

	// Connect MockRunners for both userA and userB so we verify strict per-user tenant isolation.
	connectUserRunner := func(client *model.Client4) *mockrunner.MockRunner {
		resp, raw := doAuthedJSONRequest(t, client, http.MethodPost, "/api/v4/harness/environment/token/rotate", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		var rot struct {
			Environment model.AgentEnvironment `json:"environment"`
			Token       string                 `json:"token"`
		}
		require.NoError(t, json.Unmarshal(raw, &rot))
		wsURL := "ws" + strings.TrimPrefix(client.URL, "http") + "/api/v4/harness/runner/ws"
		r := mockrunner.New(mockrunner.Config{
			WSSURL:         wsURL,
			Token:          rot.Token,
			EnvironmentID:  rot.Environment.Id,
			ChunkDelay:     5 * time.Millisecond,
			ResponseChunks: []string{"Channel response complete."},
		})
		require.NoError(t, r.Connect(context.Background()))
		t.Cleanup(func() { r.Close() })
		return r
	}
	_ = connectUserRunner(clientA)
	_ = connectUserRunner(clientB)

	// Discover system agent bot username.
	resp, raw := doAuthedJSONRequest(t, clientA, http.MethodGet, "/plugins/mattermost-ai/ai_bots", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var botsResp agents.AIBotsResponse
	require.NoError(t, json.Unmarshal(raw, &botsResp))
	require.Len(t, botsResp.Bots, 1)
	botUsername := botsResp.Bots[0].Username

	// Create a shared public channel with both userA and userB as members.
	sharedCh := th.CreateChannelWithClient(t, clientA, model.ChannelTypeOpen)
	_, _, err := clientA.AddChannelMember(context.Background(), sharedCh.Id, userB.Id)
	require.NoError(t, err)

	// 1. Disabled by default: @mention in shared channel must NOT create an AgentThread.
	disabledPost, _, err := clientA.CreatePost(context.Background(), &model.Post{
		ChannelId: sharedCh.Id,
		Message:   "@" + botUsername + " should be ignored while disabled",
	})
	require.NoError(t, err)
	time.Sleep(250 * time.Millisecond)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var threads []*model.AgentThread
	require.NoError(t, json.Unmarshal(raw, &threads))
	for _, tr := range threads {
		assert.NotEqual(t, disabledPost.Id, tr.RootPostId, "disabled channel mention must not create thread")
	}

	// 2. Enable channel mentions at runtime.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.EnableChannelMentions = new(true)
	})

	mentionPostA, _, err := clientA.CreatePost(context.Background(), &model.Post{
		ChannelId: sharedCh.Id,
		Message:   "@" + botUsername + ": summarize this channel update",
	})
	require.NoError(t, err)

	var threadA *model.AgentThread
	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads", nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var list []*model.AgentThread
		if json.Unmarshal(b, &list) != nil {
			return false
		}
		for _, tr := range list {
			if tr.RootPostId == mentionPostA.Id {
				threadA = tr
				return true
			}
		}
		return false
	}, 5*time.Second, 50*time.Millisecond)
	require.Equal(t, userA.Id, threadA.OwnerUserId)
	require.Equal(t, sharedCh.Id, threadA.ChannelId)

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+threadA.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var d agents.ThreadDetail
		return json.Unmarshal(b, &d) == nil && len(d.Runs) == 1 && d.Runs[0].Status == model.AgentRunStatusCompleted
	}, 5*time.Second, 50*time.Millisecond)

	// 3. Cross-user isolation: userB replying in userA's thread with @mention must NOT spawn a run in userA's thread.
	_, _, err = clientB.CreatePost(context.Background(), &model.Post{
		ChannelId: sharedCh.Id,
		RootId:    mentionPostA.Id,
		Message:   "@" + botUsername + " hijack attempt from userB",
	})
	require.NoError(t, err)
	time.Sleep(300 * time.Millisecond)

	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/threads/"+threadA.Id, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var detailAfterHijack agents.ThreadDetail
	require.NoError(t, json.Unmarshal(raw, &detailAfterHijack))
	assert.Len(t, detailAfterHijack.Runs, 1, "userB reply must not hijack userA's channel agent thread")

	// 4. Bot-loop protection: an ordinary bot posting @bettermost-agent must NOT trigger a run.
	th.App.UpdateConfig(func(cfg *model.Config) {
		*cfg.ServiceSettings.EnableBotAccountCreation = true
	})
	otherBot := th.CreateBotWithSystemAdminClient(t)
	otherBotUser, appErr := th.App.GetUser(th.Context, otherBot.UserId)
	require.Nil(t, appErr)
	th.LinkUserToTeam(t, otherBotUser, th.BasicTeam)
	_, _, err = th.SystemAdminClient.AddChannelMember(context.Background(), sharedCh.Id, otherBot.UserId)
	require.NoError(t, err)
	botToken, _, err := th.SystemAdminClient.CreateUserAccessToken(context.Background(), otherBot.UserId, "bot token", 0)
	require.NoError(t, err)
	botClient := th.CreateClient()
	botClient.SetToken(botToken.Token)

	botPost, _, err := botClient.CreatePost(context.Background(), &model.Post{
		ChannelId: sharedCh.Id,
		Message:   "@" + botUsername + " bot loop attempt",
	})
	require.NoError(t, err)
	time.Sleep(250 * time.Millisecond)

	_, err = th.Server.Store().AgentHarness().GetThreadByRootPostID(th.Context, botPost.Id)
	assert.Error(t, err, "bot post mentioning agent bot must never create an AgentThread")
}

func TestAgentHarnessSchedulesCRUDAndIsolation(t *testing.T) {
	th := Setup(t).InitBasic(t)

	clientA := th.Client
	clientB := th.CreateClient()
	th.LoginBasic2WithClient(t, clientB)

	// 1. Disabled by default -> 404.
	resp, _ := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/schedules", nil)
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)

	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// Connect MockRunner for userA so manual POST /schedules/{id}/run completes cleanly.
	resp, raw := doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/environment/token/rotate", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var rot struct {
		Environment model.AgentEnvironment `json:"environment"`
		Token       string                 `json:"token"`
	}
	require.NoError(t, json.Unmarshal(raw, &rot))
	wsURL := "ws" + strings.TrimPrefix(clientA.URL, "http") + "/api/v4/harness/runner/ws"
	runner := mockrunner.New(mockrunner.Config{
		WSSURL:         wsURL,
		Token:          rot.Token,
		EnvironmentID:  rot.Environment.Id,
		ChunkDelay:     5 * time.Millisecond,
		ResponseChunks: []string{"Scheduled run finished."},
	})
	require.NoError(t, runner.Connect(context.Background()))
	defer runner.Close()

	// 2. Reject intervals shorter than 5 minutes and invalid cron expressions.
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/schedules", map[string]any{
		"prompt":           "Too frequent",
		"interval_seconds": 60,
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/schedules", map[string]any{
		"prompt":    "Every minute cron",
		"cron_expr": "* * * * *",
	})
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

	// Reject unauthorized private channel belonging to userB.
	privChB := th.CreateChannelWithClient(t, clientB, model.ChannelTypePrivate)
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/schedules", map[string]any{
		"channel_id": privChB.Id,
		"prompt":     "Peek into private channel",
		"cron_expr":  "@hourly",
	})
	assert.Equal(t, http.StatusForbidden, resp.StatusCode)

	// 3. Create valid schedule for userA.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/schedules", map[string]any{
		"title":     "Morning Brief",
		"prompt":    "Summarize yesterday's deployments",
		"cron_expr": "0 9 * * 1-5",
	})
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	var created model.AgentSchedule
	require.NoError(t, json.Unmarshal(raw, &created))
	assert.Equal(t, th.BasicUser.Id, created.UserId)
	assert.True(t, created.Enabled)
	assert.Greater(t, created.NextRunAt, int64(0))

	// 4. List schedules: userA sees 1, userB sees 0.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/schedules", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var listA []*model.AgentSchedule
	require.NoError(t, json.Unmarshal(raw, &listA))
	require.Len(t, listA, 1)
	assert.Equal(t, created.Id, listA[0].Id)

	resp, raw = doAuthedJSONRequest(t, clientB, http.MethodGet, "/api/v4/harness/schedules", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var listB []*model.AgentSchedule
	require.NoError(t, json.Unmarshal(raw, &listB))
	assert.Empty(t, listB)

	// 5. Cross-user isolation: userB MUST receive 403 Forbidden on PATCH, DELETE, and POST /run!
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPatch, "/api/v4/harness/schedules/" + created.Id, map[string]any{"title": "Hacked"}},
		{http.MethodPost, "/api/v4/harness/schedules/" + created.Id + "/run", nil},
		{http.MethodDelete, "/api/v4/harness/schedules/" + created.Id, nil},
	} {
		r, b := doAuthedJSONRequest(t, clientB, tc.method, tc.path, tc.body)
		assert.Equal(t, http.StatusForbidden, r.StatusCode, "user B must get 403 on %s %s, got %s", tc.method, tc.path, string(b))
	}

	// 6. UserA updates own schedule.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPatch, "/api/v4/harness/schedules/"+created.Id, map[string]any{
		"title":            "Updated Brief",
		"interval_seconds": 900,
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var updated model.AgentSchedule
	require.NoError(t, json.Unmarshal(raw, &updated))
	assert.Equal(t, "Updated Brief", updated.Title)
	assert.Equal(t, 900, updated.IntervalSeconds)
	assert.Empty(t, updated.CronExpr)

	// 7. UserA triggers immediate manual run -> completes cleanly in userA's env!
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPost, "/api/v4/harness/schedules/"+created.Id+"/run", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var run model.AgentRun
	require.NoError(t, json.Unmarshal(raw, &run))
	require.NotEmpty(t, run.Id)

	require.Eventually(t, func() bool {
		r, b := doAuthedJSONRequest(t, clientA, http.MethodGet, "/api/v4/harness/runs/"+run.Id, nil)
		if r.StatusCode != http.StatusOK {
			return false
		}
		var detail agents.RunDetail
		return json.Unmarshal(b, &detail) == nil && detail.Run != nil && detail.Run.Status == model.AgentRunStatusCompleted
	}, 5*time.Second, 50*time.Millisecond)

	// 8. UserA deletes own schedule -> 204, subsequent PATCH returns 404.
	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodDelete, "/api/v4/harness/schedules/"+created.Id, nil)
	assert.Equal(t, http.StatusNoContent, resp.StatusCode)

	resp, _ = doAuthedJSONRequest(t, clientA, http.MethodPatch, "/api/v4/harness/schedules/"+created.Id, map[string]any{"title": "Ghost"})
	assert.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestAgentHarnessPeerRoutingUnsupportedErrorMapping(t *testing.T) {
	appErr := mapHarnessError("Api4.test", agents.ErrPeerRoutingUnsupported)
	require.NotNil(t, appErr)
	assert.Equal(t, http.StatusServiceUnavailable, appErr.StatusCode)
	assert.Equal(t, "api.agent_harness.peer_routing_unsupported.app_error", appErr.Id)

	peerErr := mapHarnessError("Api4.test", agents.ErrPeerUnavailable)
	require.NotNil(t, peerErr)
	assert.Equal(t, http.StatusServiceUnavailable, peerErr.StatusCode)
	assert.Equal(t, "api.agent_harness.peer_unavailable.app_error", peerErr.Id)

	authErr := agents.ProviderAuthErrorToAppError("Api4.test", agents.ErrPeerRoutingUnsupported)
	require.NotNil(t, authErr)
	assert.Equal(t, http.StatusServiceUnavailable, authErr.StatusCode)
	assert.Equal(t, "api.agent_harness.peer_routing_unsupported.app_error", authErr.Id)

	// Minor #10: store.ErrAgentThreadHasActiveRuns must map to HTTP 409 Conflict (not 500).
	activeErr := mapHarnessError("Api4.archiveHarnessThread", store.ErrAgentThreadHasActiveRuns)
	require.NotNil(t, activeErr)
	assert.Equal(t, http.StatusConflict, activeErr.StatusCode)
	assert.Equal(t, "api.agent_harness.active_runs.app_error", activeErr.Id)
}
