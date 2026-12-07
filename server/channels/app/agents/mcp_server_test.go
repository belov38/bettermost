// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

type fakeMCPHost struct {
	allowedChannels map[string]bool
	threadPosts     map[string][]MCPPostSummary
	channelPosts    map[string][]MCPPostSummary
	searchResults   []MCPPostSummary
	channels        []MCPChannelSummary
	usersByID       map[string]*MCPUserProfile
	usersByName     map[string]*MCPUserProfile
	files           map[string]*model.FileInfo

	lastSearchOwner string
	lastSearchQuery string
	lastSearchTeam  string
	lastSearchLimit int

	postedReplies []struct {
		botUserID  string
		channelID  string
		rootPostID string
		message    string
		fileIDs    []string
	}
}

func newFakeMCPHost() *fakeMCPHost {
	return &fakeMCPHost{
		allowedChannels: make(map[string]bool),
		threadPosts:     make(map[string][]MCPPostSummary),
		channelPosts:    make(map[string][]MCPPostSummary),
		usersByID:       make(map[string]*MCPUserProfile),
		usersByName:     make(map[string]*MCPUserProfile),
		files:           make(map[string]*model.FileInfo),
	}
}

func (f *fakeMCPHost) GetThreadPostsForUser(_ request.CTX, ownerUserID, rootPostID string, limit int) ([]MCPPostSummary, error) {
	posts, ok := f.threadPosts[rootPostID]
	if !ok {
		return nil, ErrMCPNotFound
	}
	if len(posts) > 0 && !f.allowedChannels[ownerUserID+":"+posts[0].ChannelID] {
		return nil, ErrMCPForbidden
	}
	if limit > 0 && len(posts) > limit {
		return posts[:limit], nil
	}
	return posts, nil
}

func (f *fakeMCPHost) GetChannelMessagesForUser(_ request.CTX, ownerUserID, channelID string, limit int) ([]MCPPostSummary, error) {
	if !f.allowedChannels[ownerUserID+":"+channelID] {
		return nil, ErrMCPForbidden
	}
	posts := f.channelPosts[channelID]
	if limit > 0 && len(posts) > limit {
		return posts[:limit], nil
	}
	return posts, nil
}

func (f *fakeMCPHost) SearchPostsForUser(_ request.CTX, ownerUserID, query, teamID string, limit int) ([]MCPPostSummary, error) {
	f.lastSearchOwner = ownerUserID
	f.lastSearchQuery = query
	f.lastSearchTeam = teamID
	f.lastSearchLimit = limit
	if limit > 0 && len(f.searchResults) > limit {
		return f.searchResults[:limit], nil
	}
	return f.searchResults, nil
}

func (f *fakeMCPHost) ListChannelsForUser(_ request.CTX, _ string, teamID string, limit int) ([]MCPChannelSummary, error) {
	out := make([]MCPChannelSummary, 0, len(f.channels))
	for _, ch := range f.channels {
		if teamID != "" && ch.TeamID != teamID {
			continue
		}
		out = append(out, ch)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (f *fakeMCPHost) GetUserProfile(_ request.CTX, _ string, userID, username string) (*MCPUserProfile, error) {
	if userID != "" {
		if u, ok := f.usersByID[userID]; ok {
			return u, nil
		}
		return nil, ErrMCPNotFound
	}
	if username != "" {
		if u, ok := f.usersByName[username]; ok {
			return u, nil
		}
		return nil, ErrMCPNotFound
	}
	return nil, ErrMCPNotFound
}

func (f *fakeMCPHost) PostThreadReply(_ request.CTX, _ string, botUserID, channelID, rootPostID, message string, fileIDs []string) (*MCPPostSummary, error) {
	for _, fid := range fileIDs {
		fi, ok := f.files[fid]
		if !ok || fi.ChannelId != channelID || fi.DeleteAt != 0 || fi.PostId != "" {
			return nil, ErrMCPForbidden
		}
	}
	f.postedReplies = append(f.postedReplies, struct {
		botUserID  string
		channelID  string
		rootPostID string
		message    string
		fileIDs    []string
	}{botUserID, channelID, rootPostID, message, append([]string(nil), fileIDs...)})
	return &MCPPostSummary{
		ID:        model.NewId(),
		ChannelID: channelID,
		RootID:    rootPostID,
		UserID:    botUserID,
		Message:   message,
		FileIDs:   fileIDs,
	}, nil
}

func setupMCPTest(t *testing.T) (*MCPServer, *memHarnessStore, *fakeMCPHost, *ScopedTokenSigner, *model.AgentEnvironment, *model.AgentThread, *model.AgentRun, string) {
	t.Helper()
	st := newMemHarnessStore()
	env, thread, run := seedActiveRunForTokenTest(t, st)
	host := newFakeMCPHost()
	host.allowedChannels[env.OwnerUserId+":"+thread.ChannelId] = true

	signer := newEphemeralScopedTokenSigner(DefaultScopedRunTokenTTL)
	srv := NewMCPServer(MCPServerConfig{
		Store:  st,
		Signer: signer,
		Host:   host,
		Logger: mlog.CreateConsoleTestLogger(t),
	})

	tok, err := signer.Sign(ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   env.OwnerUserId,
		ChannelID:     thread.ChannelId,
		Scopes:        DefaultScopedRunTokenScopes,
	})
	require.NoError(t, err)

	return srv, st, host, signer, env, thread, run, tok
}

func callMCP(t *testing.T, srv *MCPServer, token string, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v4/harness/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	return rr
}

func TestMCPProtocolLifecycleAndToolsList(t *testing.T) {
	srv, st, _, _, env, _, _, tok := setupMCPTest(t)

	// 1. initialize
	rr := callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}`)
	require.Equal(t, http.StatusOK, rr.Code)
	var initResp struct {
		JSONRPC string `json:"jsonrpc"`
		ID      any    `json:"id"`
		Result  struct {
			ProtocolVersion string         `json:"protocolVersion"`
			Capabilities    map[string]any `json:"capabilities"`
			ServerInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &initResp))
	assert.Equal(t, "2.0", initResp.JSONRPC)
	assert.Equal(t, "2025-03-26", initResp.Result.ProtocolVersion)
	assert.Equal(t, "bettermost-mcp", initResp.Result.ServerInfo.Name)
	assert.Contains(t, initResp.Result.Capabilities, "tools")

	// 2. notifications/initialized -> 202 Accepted
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	assert.Equal(t, http.StatusAccepted, rr.Code)

	// 3. ping -> {}
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":"p1","method":"ping"}`)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `"result":{}`)

	// 4. tools/list -> 9 tools on external runner (secret tools omitted when live secret sync is unsupported)
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	require.Equal(t, http.StatusOK, rr.Code)
	var listResp struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				Description string         `json:"description"`
				InputSchema map[string]any `json:"inputSchema"`
			} `json:"tools"`
		} `json:"result"`
	}
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &listResp))
	require.Len(t, listResp.Result.Tools, 9)
	names := make([]string, 0, 9)
	for _, tool := range listResp.Result.Tools {
		names = append(names, tool.Name)
		assert.NotEmpty(t, tool.Description)
		assert.Equal(t, "object", tool.InputSchema["type"])
	}
	assert.ElementsMatch(t, []string{
		"bettermost_get_thread",
		"bettermost_get_channel_messages",
		"bettermost_search_posts",
		"bettermost_list_channels",
		"bettermost_get_user",
		"bettermost_post_thread_reply",
		"html_preview",
		"html_render",
		"bettermost_schedule_task",
	}, names)

	// 5. Wire real *Orchestrator with BYO (external), Docker, and K8s provisioners into SetSecretApplier
	//    so tools/list exercises Orchestrator.CanApplySecretsDuringRun directly for all three shipped provisioners.
	for _, tc := range []struct {
		name string
		kind model.AgentProvisionerKind
		prov EnvironmentProvisioner
	}{
		{name: "external", kind: model.AgentProvisionerExternal, prov: NewBYOProvisioner()},
		{name: "docker", kind: model.AgentProvisionerDocker, prov: &DockerProvisioner{}},
		{name: "k8s", kind: model.AgentProvisionerK8s, prov: &K8sProvisioner{}},
	} {
		env.ProvisionerKind = tc.kind
		_, err := st.UpdateEnvironment(request.EmptyContext(nil), env)
		require.NoError(t, err)
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Provisioner: tc.prov,
			Host:        newFakeAppHost(),
		})
		srv.SetSecretApplier(orch)
		rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`)
		require.Equal(t, http.StatusOK, rr.Code)
		listResp.Result.Tools = nil
		require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &listResp))
		require.Len(t, listResp.Result.Tools, 9, "provisioner %s must omit disruptive secret tools", tc.name)
	}

	// 6. Only when a SecretApplier explicitly confirms non-disruptive live secret apply are the 2 secret tools advertised (11 total).
	srv.SetSecretApplier(newFakeSecretApplier())
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":5,"method":"tools/list"}`)
	require.Equal(t, http.StatusOK, rr.Code)
	listResp.Result.Tools = nil
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &listResp))
	require.Len(t, listResp.Result.Tools, 11)
	liveNames := make([]string, 0, 11)
	for _, tool := range listResp.Result.Tools {
		liveNames = append(liveNames, tool.Name)
	}
	assert.Contains(t, liveNames, "request_secret")
	assert.Contains(t, liveNames, "bettermost_apply_secret_ref")
}

func TestMCPAllSixToolsAndPermissions(t *testing.T) {
	srv, _, host, _, env, thread, _, tok := setupMCPTest(t)

	otherChan := model.NewId()
	forbiddenChan := model.NewId()
	host.allowedChannels[env.OwnerUserId+":"+otherChan] = true

	host.threadPosts[thread.RootPostId] = []MCPPostSummary{
		{ID: thread.RootPostId, ChannelID: thread.ChannelId, UserID: env.OwnerUserId, Message: "Root prompt"},
	}
	host.channelPosts[otherChan] = []MCPPostSummary{
		{ID: model.NewId(), ChannelID: otherChan, UserID: env.OwnerUserId, Message: "Hello channel"},
	}
	host.channelPosts[forbiddenChan] = []MCPPostSummary{
		{ID: model.NewId(), ChannelID: forbiddenChan, UserID: model.NewId(), Message: "Secret channel"},
	}
	host.searchResults = []MCPPostSummary{
		{ID: model.NewId(), ChannelID: otherChan, UserID: env.OwnerUserId, Message: "Found keyword"},
	}
	host.channels = []MCPChannelSummary{
		{ID: otherChan, TeamID: "team1", Name: "eng", DisplayName: "Engineering", Type: "O"},
	}
	host.usersByName["alice"] = &MCPUserProfile{
		ID:        "u_alice",
		Username:  "alice",
		FirstName: "Alice",
		LastName:  "Smith",
		Position:  "Staff Engineer",
		IsBot:     false,
	}
	goodFileID := model.NewId()
	otherChanFileID := model.NewId()
	host.files[goodFileID] = &model.FileInfo{Id: goodFileID, ChannelId: thread.ChannelId}
	host.files[otherChanFileID] = &model.FileInfo{Id: otherChanFileID, ChannelId: otherChan}

	callTool := func(name string, args map[string]any) (bool, string) {
		payload, err := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      10,
			"method":  "tools/call",
			"params": map[string]any{
				"name":      name,
				"arguments": args,
			},
		})
		require.NoError(t, err)
		rr := callMCP(t, srv, tok, string(payload))
		require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
		var resp struct {
			Error  any `json:"error"`
			Result struct {
				IsError bool `json:"isError"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
		}
		require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &resp))
		require.Nil(t, resp.Error)
		require.NotEmpty(t, resp.Result.Content)
		return resp.Result.IsError, resp.Result.Content[0].Text
	}

	// 1. bettermost_get_thread (defaults to current thread)
	isErr, text := callTool("bettermost_get_thread", map[string]any{})
	assert.False(t, isErr)
	assert.Contains(t, text, "Root prompt")

	// 2. bettermost_get_channel_messages (allowed vs forbidden)
	isErr, text = callTool("bettermost_get_channel_messages", map[string]any{"channel_id": otherChan, "limit": 999})
	assert.False(t, isErr)
	assert.Contains(t, text, "Hello channel")

	isErr, text = callTool("bettermost_get_channel_messages", map[string]any{"channel_id": forbiddenChan})
	assert.True(t, isErr)
	assert.NotContains(t, text, "Secret channel")

	// 3. bettermost_search_posts (limit clamped to 25, scoped to owner)
	isErr, text = callTool("bettermost_search_posts", map[string]any{"query": "keyword", "team_id": "team1", "limit": 200})
	assert.False(t, isErr)
	assert.Contains(t, text, "Found keyword")
	assert.Equal(t, env.OwnerUserId, host.lastSearchOwner)
	assert.Equal(t, 25, host.lastSearchLimit)

	// 4. bettermost_list_channels
	isErr, text = callTool("bettermost_list_channels", map[string]any{"team_id": "team1"})
	assert.False(t, isErr)
	assert.Contains(t, text, "Engineering")

	// 5. bettermost_get_user
	isErr, text = callTool("bettermost_get_user", map[string]any{"username": "alice"})
	assert.False(t, isErr)
	assert.Contains(t, text, `"username":"alice"`)
	assert.NotContains(t, text, "password")
	assert.NotContains(t, text, "email")
	assert.NotContains(t, text, "mfa")

	// 6. bettermost_post_thread_reply (current thread only, valid file_id)
	isErr, text = callTool("bettermost_post_thread_reply", map[string]any{
		"message":  "Here is the summary",
		"file_ids": []string{goodFileID},
	})
	assert.False(t, isErr)
	assert.Contains(t, text, "Here is the summary")
	require.Len(t, host.postedReplies, 1)
	assert.Equal(t, thread.BotUserId, host.postedReplies[0].botUserID)
	assert.Equal(t, thread.ChannelId, host.postedReplies[0].channelID)
	assert.Equal(t, thread.RootPostId, host.postedReplies[0].rootPostID)

	// Reject posting to another channel explicitly
	isErr, _ = callTool("bettermost_post_thread_reply", map[string]any{
		"message":    "Trying to escape",
		"channel_id": otherChan,
	})
	assert.True(t, isErr)
	assert.Len(t, host.postedReplies, 1)

	// Reject attaching file from another channel
	isErr, _ = callTool("bettermost_post_thread_reply", map[string]any{
		"message":  "Steal file",
		"file_ids": []string{otherChanFileID},
	})
	assert.True(t, isErr)
	assert.Len(t, host.postedReplies, 1)
}

func TestMCPAuthRevocationErrorsAndBodyLimit(t *testing.T) {
	srv, st, _, signer, env, thread, run, tok := setupMCPTest(t)
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	// Missing token -> 401
	rr := callMCP(t, srv, "", `{"jsonrpc":"2.0","id":1,"method":"ping"}`)
	assert.Equal(t, http.StatusUnauthorized, rr.Code)

	// Read-only token cannot call mcp:write tool
	readOnlyTok, err := signer.Sign(ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   env.OwnerUserId,
		ChannelID:     thread.ChannelId,
		Scopes:        []string{ScopeMCPRead},
	})
	require.NoError(t, err)
	rr = callMCP(t, srv, readOnlyTok, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bettermost_post_thread_reply","arguments":{"message":"hi"}}}`)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `"isError":true`)

	// Token with only attachments scope -> 403 Forbidden on /mcp
	attachOnlyTok, err := signer.Sign(ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   env.OwnerUserId,
		ChannelID:     thread.ChannelId,
		Scopes:        []string{ScopeAttachmentsRead},
	})
	require.NoError(t, err)
	rr = callMCP(t, srv, attachOnlyTok, `{"jsonrpc":"2.0","id":1,"method":"ping"}`)
	assert.Equal(t, http.StatusForbidden, rr.Code)

	// JSON-RPC error codes
	rr = callMCP(t, srv, tok, `{bad json`)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32700`)

	rr = callMCP(t, srv, tok, `{"jsonrpc":"1.0","id":1,"method":"ping"}`)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32600`)

	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":1,"method":"unknown/method"}`)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32601`)

	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bettermost_get_channel_messages","arguments":{}}}`)
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32602`)

	// Body > 1 MiB -> 413 Request Entity Too Large
	oversized := `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"` + string(bytes.Repeat([]byte("a"), (1<<20)+1024)) + `"}}`
	rr = callMCP(t, srv, tok, oversized)
	assert.Equal(t, http.StatusRequestEntityTooLarge, rr.Code)

	// Live DB revocation: once run finishes, MCP token is immediately rejected with 401
	require.NoError(t, st.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis()))
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":1,"method":"ping"}`)
	assert.Equal(t, http.StatusUnauthorized, rr.Code)
}

func TestMCPNotificationsBatchAndReplyRateLimit(t *testing.T) {
	srv, _, host, _, _, _, _, tok := setupMCPTest(t)

	// 1. Notification (no "id") for tools/call MUST NOT execute side effects and returns 202 Accepted.
	rr := callMCP(t, srv, tok, `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"bettermost_post_thread_reply","arguments":{"message":"should not post"}}}`)
	assert.Equal(t, http.StatusAccepted, rr.Code)
	assert.Empty(t, rr.Body.String())
	assert.Empty(t, host.postedReplies)

	// 2. JSON-RPC 2.0 batch request: 2 calls + 1 notification -> array of 2 responses.
	batchBody := `[
		{"jsonrpc":"2.0","id":1,"method":"ping"},
		{"jsonrpc":"2.0","method":"notifications/initialized"},
		{"jsonrpc":"2.0","id":2,"method":"tools/list"}
	]`
	rr = callMCP(t, srv, tok, batchBody)
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	var batchResp []map[string]any
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &batchResp))
	require.Len(t, batchResp, 2)

	// Empty batch -> -32600
	rr = callMCP(t, srv, tok, `[]`)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32600`)

	// All-notification batch -> 202 Accepted
	rr = callMCP(t, srv, tok, `[{"jsonrpc":"2.0","method":"notifications/initialized"}]`)
	assert.Equal(t, http.StatusAccepted, rr.Code)

	// Valid JSON non-object batch item (e.g. [1]) -> -32600 Invalid Request (per JSON-RPC 2.0 spec)
	rr = callMCP(t, srv, tok, `[1]`)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32600`)

	// Oversized batch (> 20) -> -32600
	items := make([]string, 21)
	for i := range items {
		items[i] = `{"jsonrpc":"2.0","id":1,"method":"ping"}`
	}
	rr = callMCP(t, srv, tok, "["+strings.Join(items, ",")+"]")
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `-32600`)

	// 3. Per-run reply rate limit (max 20 replies per run).
	for i := 0; i < mcpMaxRepliesPerRun; i++ {
		rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"bettermost_post_thread_reply","arguments":{"message":"reply"}}}`)
		require.Equal(t, http.StatusOK, rr.Code)
		assert.NotContains(t, rr.Body.String(), `"isError":true`)
	}
	assert.Len(t, host.postedReplies, mcpMaxRepliesPerRun)

	// 21st reply in same run -> rate-limited!
	rr = callMCP(t, srv, tok, `{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"bettermost_post_thread_reply","arguments":{"message":"too many"}}}`)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `"isError":true`)
	assert.Len(t, host.postedReplies, mcpMaxRepliesPerRun)
}
