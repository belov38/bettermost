// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents/mockrunner"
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

	// Write-only secrets endpoint returns sorted keys without leaking values.
	resp, raw = doAuthedJSONRequest(t, clientA, http.MethodPut, "/api/v4/harness/environment/secrets", map[string]any{
		"set": map[string]string{"OPENAI_API_KEY": "sk-secret-test"},
	})
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	assert.NotContains(t, string(raw), "sk-secret-test")
	assert.Contains(t, string(raw), "OPENAI_API_KEY")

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
}
