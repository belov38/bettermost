// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type memSystemKeyStore struct {
	mu   sync.Mutex
	rows map[string]string
}

func newMemSystemKeyStore() *memSystemKeyStore {
	return &memSystemKeyStore{rows: make(map[string]string)}
}

func (m *memSystemKeyStore) GetByName(name string) (*model.System, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	val, ok := m.rows[name]
	if !ok {
		return nil, store.NewErrNotFound("System", name)
	}
	return &model.System{Name: name, Value: val}, nil
}

func (m *memSystemKeyStore) SaveOrUpdate(system *model.System) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rows[system.Name] = system.Value
	return nil
}

func (m *memSystemKeyStore) InsertIfExists(system *model.System) (*model.System, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.rows[system.Name]; ok && existing != "" {
		return &model.System{Name: system.Name, Value: existing}, nil
	}
	m.rows[system.Name] = system.Value
	return &model.System{Name: system.Name, Value: system.Value}, nil
}

func seedActiveRunForTokenTest(t *testing.T, st *memHarnessStore) (*model.AgentEnvironment, *model.AgentThread, *model.AgentRun) {
	t.Helper()
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	_, hash, err := GenerateToken()
	require.NoError(t, err)

	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "Test Env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:     env.OwnerUserId,
		EnvironmentId:   env.Id,
		ChannelId:       model.NewId(),
		RootPostId:      model.NewId(),
		BotUserId:       model.NewId(),
		Title:           "Token Test Thread",
		TitleSource:     model.AgentTitleSourceUser,
		DriverKind:      model.AgentDriverCodex,
		RuntimeMode:     model.AgentRuntimeModeApprovalRequired,
		InteractionMode: model.AgentInteractionModeDefault,
		Cwd:             "/workspace",
	})
	require.NoError(t, err)

	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  thread.Id,
		TriggerPostId:  model.NewId(),
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	return env, thread, run
}

func TestScopedTokenSignAndVerifySuccess(t *testing.T) {
	st := newMemHarnessStore()
	env, thread, run := seedActiveRunForTokenTest(t, st)
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)

	now := time.Unix(1_750_000_000, 0)
	signer, err := NewScopedTokenSignerWithKey(key, 30*time.Minute)
	require.NoError(t, err)
	signer.now = func() time.Time { return now }

	raw, err := signer.Sign(ScopedRunTokenClaims{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		EnvironmentID:  env.Id,
		OwnerUserID:    env.OwnerUserId,
		ChannelID:      thread.ChannelId,
		AllowedFileIDs: []string{"file1", "file2"},
		Scopes:         DefaultScopedRunTokenScopes,
	})
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(raw, ScopedRunTokenPrefix))

	verified, err := signer.VerifyScopedRunToken(rctx, st, raw, ScopeAttachmentsRead)
	require.NoError(t, err)
	require.NotNil(t, verified)
	assert.Equal(t, run.Id, verified.Claims.RunID)
	assert.Equal(t, thread.Id, verified.Claims.ThreadID)
	assert.Equal(t, env.Id, verified.Claims.EnvironmentID)
	assert.Equal(t, env.OwnerUserId, verified.Claims.OwnerUserID)
	assert.Equal(t, thread.ChannelId, verified.Claims.ChannelID)
	assert.Equal(t, now.Unix(), verified.Claims.IssuedAt)
	assert.Equal(t, now.Add(30*time.Minute).Unix(), verified.Claims.ExpiresAt)
	assert.True(t, verified.Claims.AllowsFileID("file1"))
	assert.True(t, verified.Claims.AllowsFileID("file2"))
	assert.False(t, verified.Claims.AllowsFileID("file3"))
	assert.Equal(t, run.Id, verified.Run.Id)
	assert.Equal(t, thread.Id, verified.Thread.Id)
}

func TestScopedTokenHAKnownKeySharedAcrossNodes(t *testing.T) {
	sysStore := newMemSystemKeyStore()
	st := newMemHarnessStore()
	env, thread, run := seedActiveRunForTokenTest(t, st)
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	nodeA := NewScopedTokenSigner(sysStore, DefaultScopedRunTokenTTL)
	nodeB := NewScopedTokenSigner(sysStore, DefaultScopedRunTokenTTL)

	// Simulate concurrent signing across two HA nodes on first boot.
	var wg sync.WaitGroup
	tokens := make([]string, 2)
	errs := make([]error, 2)
	claims := ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   env.OwnerUserId,
		ChannelID:     thread.ChannelId,
		Scopes:        []string{ScopeMCPRead},
	}

	wg.Add(2)
	go func() {
		defer wg.Done()
		tokens[0], errs[0] = nodeA.Sign(claims)
	}()
	go func() {
		defer wg.Done()
		tokens[1], errs[1] = nodeB.Sign(claims)
	}()
	wg.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])

	// Node B validates Node A's token and vice versa.
	_, err := nodeB.VerifyScopedRunToken(rctx, st, tokens[0], ScopeMCPRead)
	require.NoError(t, err)
	_, err = nodeA.VerifyScopedRunToken(rctx, st, tokens[1], ScopeMCPRead)
	require.NoError(t, err)

	// Key persisted in System store under expected name.
	sysRow, err := sysStore.GetByName(ScopedRunTokenSystemKey)
	require.NoError(t, err)
	assert.NotEmpty(t, sysRow.Value)
}

func TestScopedTokenRejectsInvalidSignatureTamperingAndExpiry(t *testing.T) {
	st := newMemHarnessStore()
	env, thread, run := seedActiveRunForTokenTest(t, st)
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)

	now := time.Unix(1_750_000_000, 0)
	signer, err := NewScopedTokenSignerWithKey(key, 5*time.Minute)
	require.NoError(t, err)
	signer.now = func() time.Time { return now }

	raw, err := signer.Sign(ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   env.OwnerUserId,
		ChannelID:     thread.ChannelId,
		Scopes:        []string{ScopeMCPRead},
	})
	require.NoError(t, err)

	// Wrong prefix
	_, err = signer.VerifyScopedRunToken(rctx, st, "bmr_"+strings.TrimPrefix(raw, ScopedRunTokenPrefix), ScopeMCPRead)
	assert.ErrorIs(t, err, ErrScopedTokenInvalid)

	// Tampered signature
	tamperedSig := raw[:len(raw)-2] + "AA"
	if tamperedSig == raw {
		tamperedSig = raw[:len(raw)-2] + "BB"
	}
	_, err = signer.VerifyScopedRunToken(rctx, st, tamperedSig, ScopeMCPRead)
	assert.ErrorIs(t, err, ErrScopedTokenInvalid)

	// Tampered payload with original signature
	parts := strings.Split(strings.TrimPrefix(raw, ScopedRunTokenPrefix), ".")
	require.Len(t, parts, 2)
	tamperedClaims := ScopedRunTokenClaims{
		RunID:         run.Id,
		ThreadID:      thread.Id,
		EnvironmentID: env.Id,
		OwnerUserID:   "attacker_user",
		ChannelID:     thread.ChannelId,
		Scopes:        DefaultScopedRunTokenScopes,
		IssuedAt:      now.Unix(),
		ExpiresAt:     now.Add(5 * time.Minute).Unix(),
	}
	tamperedJSON, _ := json.Marshal(tamperedClaims)
	tamperedToken := ScopedRunTokenPrefix + base64.RawURLEncoding.EncodeToString(tamperedJSON) + "." + parts[1]
	_, err = signer.VerifyScopedRunToken(rctx, st, tamperedToken, ScopeMCPRead)
	assert.ErrorIs(t, err, ErrScopedTokenInvalid)

	// Missing scope
	_, err = signer.VerifyScopedRunToken(rctx, st, raw, ScopeMCPWrite)
	assert.ErrorIs(t, err, ErrScopedTokenScope)

	// Expired TTL
	signer.now = func() time.Time { return now.Add(5*time.Minute + time.Second) }
	_, err = signer.VerifyScopedRunToken(rctx, st, raw, ScopeMCPRead)
	assert.ErrorIs(t, err, ErrScopedTokenExpired)
}

func TestScopedTokenLiveDBRevocationAndClaimMismatches(t *testing.T) {
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)
	signer, err := NewScopedTokenSignerWithKey(key, DefaultScopedRunTokenTTL)
	require.NoError(t, err)

	for _, terminalStatus := range []model.AgentRunStatus{
		model.AgentRunStatusCompleted,
		model.AgentRunStatusFailed,
		model.AgentRunStatusInterrupted,
	} {
		t.Run("revoked_on_"+string(terminalStatus), func(t *testing.T) {
			st := newMemHarnessStore()
			env, thread, run := seedActiveRunForTokenTest(t, st)

			raw, err := signer.Sign(ScopedRunTokenClaims{
				RunID:         run.Id,
				ThreadID:      thread.Id,
				EnvironmentID: env.Id,
				OwnerUserID:   env.OwnerUserId,
				ChannelID:     thread.ChannelId,
				Scopes:        DefaultScopedRunTokenScopes,
			})
			require.NoError(t, err)

			// Active -> valid
			_, err = signer.VerifyScopedRunToken(rctx, st, raw, ScopeMCPRead)
			require.NoError(t, err)

			// Transition run to terminal -> immediately revoked!
			require.NoError(t, st.UpdateRunStatus(rctx, run.Id, terminalStatus, "", "", "", nil, model.GetMillis()))
			_, err = signer.VerifyScopedRunToken(rctx, st, raw, ScopeMCPRead)
			assert.ErrorIs(t, err, ErrScopedTokenRevoked)
		})
	}

	t.Run("claim_mismatches_rejected", func(t *testing.T) {
		st := newMemHarnessStore()
		env, thread, run := seedActiveRunForTokenTest(t, st)

		base := ScopedRunTokenClaims{
			RunID:         run.Id,
			ThreadID:      thread.Id,
			EnvironmentID: env.Id,
			OwnerUserID:   env.OwnerUserId,
			ChannelID:     thread.ChannelId,
			Scopes:        DefaultScopedRunTokenScopes,
		}

		cases := []struct {
			name   string
			mutate func(c *ScopedRunTokenClaims)
		}{
			{"wrong_thread", func(c *ScopedRunTokenClaims) { c.ThreadID = model.NewId() }},
			{"wrong_env", func(c *ScopedRunTokenClaims) { c.EnvironmentID = model.NewId() }},
			{"wrong_owner", func(c *ScopedRunTokenClaims) { c.OwnerUserID = model.NewId() }},
			{"wrong_channel", func(c *ScopedRunTokenClaims) { c.ChannelID = model.NewId() }},
		}

		for _, tc := range cases {
			c := base
			tc.mutate(&c)
			raw, err := signer.Sign(c)
			require.NoError(t, err)
			_, err = signer.VerifyScopedRunToken(rctx, st, raw, ScopeMCPRead)
			assert.ErrorIs(t, err, ErrScopedTokenMismatch, tc.name)
		}
	})
}

func TestRedactSecretsMasksScopedRunToken(t *testing.T) {
	sample := "curl -H 'X-Tok: bmrt_eyJydW5faWQiOiIxMjM0NSJ9.abcdef1234567890_XYZ-09' https://example.com"
	redacted := RedactSecrets(sample)
	assert.NotContains(t, redacted, "bmrt_")
	assert.NotContains(t, redacted, "eyJydW5faWQiOiIxMjM0NSJ9")
	assert.NotContains(t, redacted, "abcdef1234567890_XYZ-09")
	assert.Contains(t, redacted, "[REDACTED]")
}

func TestDeriveHarnessAPIBaseURL(t *testing.T) {
	cfg := &model.Config{}
	cfg.SetDefaults()

	// RunnerWSEndpointURL takes precedence over SiteURL when both are configured.
	cfg.ServiceSettings.SiteURL = new("https://public.example.com/")
	cfg.HarnessSettings.RunnerWSEndpointURL = new("wss://private-tailnet.internal/sub/api/v4/harness/runner/ws")
	assert.Equal(t, "https://private-tailnet.internal/sub/api/v4", deriveHarnessAPIBaseURL(cfg))

	cfg.HarnessSettings.RunnerWSEndpointURL = new("ws://127.0.0.1:8065/api/v4/harness/runner/ws")
	assert.Equal(t, "http://127.0.0.1:8065/api/v4", deriveHarnessAPIBaseURL(cfg))

	// Falls back to SiteURL when RunnerWSEndpointURL is empty.
	cfg.HarnessSettings.RunnerWSEndpointURL = new("")
	cfg.ServiceSettings.SiteURL = new("https://chat.example.com/")
	assert.Equal(t, "https://chat.example.com/api/v4", deriveHarnessAPIBaseURL(cfg))

	cfg.ServiceSettings.SiteURL = new("https://chat.example.com/subpath")
	assert.Equal(t, "https://chat.example.com/subpath/api/v4", deriveHarnessAPIBaseURL(cfg))
}

func TestScopedTokenOwnerDeactivationAndUserMetadataProtection(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-1",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	host.users[ownerID] = &model.User{Id: ownerID, Username: "alice", DeleteAt: 0}

	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	// User cannot set tailscale_* keys in PUT /harness/environment metadata.
	badMeta := json.RawMessage(`{"tailscale_node_name":"attacker-node"}`)
	_, err = orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{Metadata: &badMeta})
	var invErr *store.ErrInvalidInput
	assert.ErrorAs(t, err, &invErr)

	// Admin-populated tailscale_* keys are preserved when user updates unrelated metadata.
	env.Metadata = json.RawMessage(`{"tailscale_node_id":"node-admin-1"}`)
	_, err = st.UpdateEnvironment(rctx, env)
	require.NoError(t, err)

	userMeta := json.RawMessage(`{"theme":"dark"}`)
	updated, err := orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{Metadata: &userMeta})
	require.NoError(t, err)
	assert.Contains(t, string(updated.Metadata), `"tailscale_node_id":"node-admin-1"`)
	assert.Contains(t, string(updated.Metadata), `"theme":"dark"`)

	// Create thread + run and issue scoped token.
	thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "hello",
	})
	require.NoError(t, err)
	require.NotNil(t, run)

	tok, err := orch.IssueScopedRunToken(thread, run, nil, DefaultScopedRunTokenScopes)
	require.NoError(t, err)

	// Valid while owner is active.
	_, err = orch.VerifyScopedRunToken(rctx, tok, ScopeMCPRead)
	require.NoError(t, err)

	// Deactivate owner -> immediately revoked!
	host.mu.Lock()
	host.users[ownerID].DeleteAt = model.GetMillis()
	host.mu.Unlock()

	_, err = orch.VerifyScopedRunToken(rctx, tok, ScopeMCPRead)
	assert.ErrorIs(t, err, ErrScopedTokenRevoked)

	// Per-run attachment upload quota enforces MaxAttachmentsPerRun and releases on rollback.
	for i := 0; i < MaxAttachmentsPerRun; i++ {
		rel, ok := orch.ReserveAttachmentUploadQuota(run.Id, 1024)
		require.True(t, ok, "slot %d should succeed", i)
		require.NotNil(t, rel)
		if i == MaxAttachmentsPerRun-1 {
			// Exceeding quota fails.
			_, okExtra := orch.ReserveAttachmentUploadQuota(run.Id, 1024)
			assert.False(t, okExtra)
			// Releasing a failed upload frees the slot again.
			rel()
			_, okRetry := orch.ReserveAttachmentUploadQuota(run.Id, 1024)
			assert.True(t, okRetry)
		}
	}
}

func TestOrchestratorDispatchRunToRunnerDeliversScopedRunToken(t *testing.T) {
	st := newMemHarnessStore()
	sysStore := newMemSystemKeyStore()
	host := newFakeAppHost()
	host.cfg.ServiceSettings.SiteURL = new("https://bettermost.example.com")

	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		SystemStore: sysStore,
		Host:        host,
		NodeID:      "node-1",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, rawRunnerToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	// Connect a mock WebSocket runner to capture outbound server.start_turn frame.
	wsSrv := httptest.NewServer(http.HandlerFunc(orch.Gateway().ServeRunnerWS))
	defer wsSrv.Close()

	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               {"Bearer " + rawRunnerToken},
		"X-Bettermost-Environment-Id": {env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	require.Eventually(t, func() bool {
		return orch.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 10*time.Millisecond)

	// Send runner.hello with complete inventory so the gateway completes hello verification
	// before StartTurn dispatches server.start_turn on this connection generation.
	helloEnv, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
		EnvironmentID:      env.Id,
		RunnerVersion:      "0.2.0",
		ProtocolVersion:    ProtocolVersion,
		WorkspaceRoot:      env.WorkspaceRoot,
		ActiveRunsComplete: true,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(helloEnv))
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))
	_, ackBytes, err := conn.ReadMessage()
	require.NoError(t, err)
	var ackEnv Envelope
	require.NoError(t, json.Unmarshal(ackBytes, &ackEnv))
	require.Equal(t, MsgServerAck, ackEnv.Type)
	require.Eventually(t, func() bool {
		gen := orch.Gateway().CurrentConnGen(env.Id)
		if gen == 0 {
			return false
		}
		orch.mu.Lock()
		ready := orch.helloCompletedGen[env.Id] == gen
		orch.mu.Unlock()
		return ready
	}, 2*time.Second, 5*time.Millisecond)

	// Seed authorized and unauthorized file infos before creating thread with attachments.
	bot, err := orch.EnsureSystemAgentBot(rctx)
	require.NoError(t, err)
	dm, err := host.GetOrCreateDirectChannel(rctx, ownerID, bot.UserId)
	require.NoError(t, err)

	goodFileID := model.NewId()
	otherChannelFileID := model.NewId()
	host.files[goodFileID] = &model.FileInfo{Id: goodFileID, ChannelId: dm.Id, Name: "spec.md", MimeType: "text/markdown", Size: 42}
	host.files[otherChannelFileID] = &model.FileInfo{Id: otherChannelFileID, ChannelId: model.NewId(), Name: "leak.txt", MimeType: "text/plain", Size: 10}

	thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "Review spec.md",
		FileIDs:       []string{goodFileID, otherChannelFileID},
	})
	require.NoError(t, err)
	require.NotNil(t, run)

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))
	_, rawFrame, err := conn.ReadMessage()
	require.NoError(t, err)

	var envMsg Envelope
	require.NoError(t, json.Unmarshal(rawFrame, &envMsg))
	require.Equal(t, MsgServerStartTurn, envMsg.Type)

	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(envMsg.Payload, &startPayload))
	assert.True(t, strings.HasPrefix(startPayload.ScopedRunToken, ScopedRunTokenPrefix))
	assert.Equal(t, "https://bettermost.example.com/api/v4", startPayload.APIBaseURL)
	assert.Equal(t, "https://bettermost.example.com/api/v4/harness/mcp", startPayload.MCPURL)
	require.Len(t, startPayload.Attachments, 1)
	assert.Equal(t, goodFileID, startPayload.Attachments[0].ID)

	verified, err := orch.VerifyScopedRunToken(rctx, startPayload.ScopedRunToken, ScopeAttachmentsRead)
	require.NoError(t, err)
	assert.Equal(t, run.Id, verified.Claims.RunID)
	assert.Equal(t, thread.Id, verified.Claims.ThreadID)
	assert.True(t, verified.Claims.AllowsFileID(goodFileID))
	assert.False(t, verified.Claims.AllowsFileID(otherChannelFileID))
}
