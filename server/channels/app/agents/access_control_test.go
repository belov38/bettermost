// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func TestHandleUserPostAndExecuteScheduleRespectPerUserAccess(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	host.cfg.HarnessSettings.EnableChannelMentions = new(true)
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-access",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userDisabled := model.NewId()
	userAllowed := model.NewId()
	userForgedProp := model.NewId()

	host.users[userDisabled] = &model.User{Id: userDisabled, Username: "bob"}
	host.users[userAllowed] = &model.User{Id: userAllowed, Username: "alice"}
	// Even if User.Props contains "enabled" (e.g. legacy or federated data), server must ignore it.
	host.users[userForgedProp] = &model.User{
		Id:       userForgedProp,
		Username: "forger",
		Props: model.StringMap{
			model.UserPropsKeyAgentHarnessAccess: model.UserAgentHarnessAccessEnabled,
		},
	}
	host.harnessAccessOverrides[userDisabled] = model.UserAgentHarnessAccessDisabled
	host.harnessAccessOverrides[userAllowed] = model.UserAgentHarnessAccessEnabled

	bot, err := orch.EnsureSystemAgentBot(rctx)
	require.NoError(t, err)
	host.users[bot.UserId] = &model.User{Id: bot.UserId, Username: bot.Username, IsBot: true}

	dmDisabled := &model.Channel{
		Id:   model.NewId(),
		Type: model.ChannelTypeDirect,
		Name: model.GetDMNameFromIds(userDisabled, bot.UserId),
	}
	pubCh := &model.Channel{
		Id:   model.NewId(),
		Type: model.ChannelTypeOpen,
		Name: "general",
	}
	host.channels[dmDisabled.Id] = dmDisabled
	host.channels[pubCh.Id] = pubCh
	host.channelAccess = map[string]bool{
		userDisabled + ":" + dmDisabled.Id: true,
		userDisabled + ":" + pubCh.Id:      true,
		userAllowed + ":" + pubCh.Id:       true,
		userForgedProp + ":" + pubCh.Id:    true,
	}

	// 1. Disabled user DM post is ignored (no thread or run created).
	dmPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    userDisabled,
		ChannelId: dmDisabled.Id,
		Message:   "hello agent",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, dmPost)

	threads, err := st.ListThreadsByOwner(rctx, userDisabled, model.AgentThreadListOptions{PerPage: 10})
	require.NoError(t, err)
	assert.Empty(t, threads)

	// 2. Disabled user @mention in public channel is ignored.
	mentionPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    userDisabled,
		ChannelId: pubCh.Id,
		Message:   "@" + bot.Username + " summarize this",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, mentionPost)

	threads, err = st.ListThreadsByOwner(rctx, userDisabled, model.AgentThreadListOptions{PerPage: 10})
	require.NoError(t, err)
	assert.Empty(t, threads)

	// 3. Allowlist mode blocks user without authoritative Systems override (even with forged User.Props).
	host.cfg.HarnessSettings.AccessMode = new(model.HarnessAccessModeAllowlist)

	sched := &model.AgentSchedule{
		Id:          model.NewId(),
		UserId:      userForgedProp,
		ChannelId:   pubCh.Id,
		Title:       "Morning brief",
		Prompt:      "Summarize updates",
		CronExpr:    "0 9 * * *",
		Enabled:     true,
		RuntimeMode: model.AgentRuntimeModeFullAccess,
	}
	_, execErr := orch.ExecuteSchedule(rctx, sched)
	require.ErrorIs(t, execErr, ErrScheduleChannelForbidden)

	// 4. BridgeAdapter reflects per-user access on Status / GetAgents / GetServices.
	adapter := NewBridgeAdapter(orch)
	forgedCtx := rctx.WithSession(&model.Session{UserId: userForgedProp})
	avail, reason := adapter.Status(forgedCtx)
	assert.False(t, avail)
	assert.Equal(t, "api.agent_harness.user_access_disabled.app_error", reason)

	agentsForForged, err := adapter.GetAgents(rctx, userForgedProp)
	require.NoError(t, err)
	assert.Empty(t, agentsForForged)

	allowedCtx := rctx.WithSession(&model.Session{UserId: userAllowed})
	avail, reason = adapter.Status(allowedCtx)
	assert.True(t, avail)
	assert.Empty(t, reason)

	agentsForAllowed, err := adapter.GetAgents(rctx, userAllowed)
	require.NoError(t, err)
	require.Len(t, agentsForAllowed, 1)
}

func TestRevocationEnforcesScopedTokensRunnerAdmissionAndNoProvisioning(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-revoke",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	userNeverProvisioned := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice"}
	host.users[userNeverProvisioned] = &model.User{Id: userNeverProvisioned, Username: "bob"}

	// 1. Revoking a user with no existing environment MUST NOT create/provision one.
	host.harnessAccessOverrides[userNeverProvisioned] = model.UserAgentHarnessAccessDisabled
	require.NoError(t, orch.SuspendExistingEnvironmentIfDisallowed(rctx, userNeverProvisioned))
	_, envErr := st.GetEnvironmentByOwner(rctx, userNeverProvisioned)
	var nf *store.ErrNotFound
	require.ErrorAs(t, envErr, &nf, "revoking access must not provision a new environment")

	// 2. Provision userA environment and connect runner while allowed in "all" mode.
	envA, tokenA, err := orch.EnsureUserEnvironment(rctx, userA)
	require.NoError(t, err)
	connA, srvA, cmdsA := connectTestRunner(t, orch.Gateway(), tokenA, envA.Id, nil)
	defer srvA.Close()
	defer connA.Close()
	require.True(t, orch.Gateway().IsConnected(envA.Id))

	// Issue a scoped run token (used by MCP & attachment endpoints).
	runID := model.NewId()
	threadID := model.NewId()
	chID := model.NewId()
	host.channels[chID] = &model.Channel{Id: chID, Type: model.ChannelTypeOpen, Name: "dev"}
	host.channelAccess = map[string]bool{userA + ":" + chID: true}
	_, err = st.SaveThread(rctx, &model.AgentThread{
		Id:            threadID,
		OwnerUserId:   userA,
		EnvironmentId: envA.Id,
		ChannelId:     chID,
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         "t",
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	_, err = st.SaveRun(rctx, &model.AgentRun{
		Id:             runID,
		AgentThreadId:  threadID,
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	orch.trackRun(envA.Id, RunProjectionMeta{
		RunID:       runID,
		ThreadID:    threadID,
		OwnerUserID: userA,
	})

	scopedTok, err := orch.tokenSigner.Sign(ScopedRunTokenClaims{
		RunID:         runID,
		ThreadID:      threadID,
		EnvironmentID: envA.Id,
		OwnerUserID:   userA,
		ChannelID:     chID,
		Scopes:        []string{ScopeMCPRead},
		IssuedAt:      time.Now().Unix(),
		ExpiresAt:     time.Now().Add(time.Minute).Unix(),
	})
	require.NoError(t, err)

	// Valid while allowed.
	verified, err := orch.VerifyScopedRunToken(rctx, scopedTok, ScopeMCPRead)
	require.NoError(t, err)
	require.Equal(t, userA, verified.Claims.OwnerUserID)

	// 3. Switch mode from "all" -> "allowlist":
	//    - Scoped token (MCP + attachments) is immediately revoked.
	//    - EnforceAccessPolicyForConnectedRunners sends server.interrupt_turn to the active runner BEFORE closing WS.
	//    - Reconnecting with the existing environment token is rejected with 403.
	host.cfg.HarnessSettings.AccessMode = new(model.HarnessAccessModeAllowlist)

	_, err = orch.VerifyScopedRunToken(rctx, scopedTok, ScopeMCPRead)
	require.ErrorIs(t, err, ErrScopedTokenRevoked)

	orch.EnforceAccessPolicyForConnectedRunners(rctx)
	assert.False(t, orch.Gateway().IsConnected(envA.Id))

	select {
	case cmd := <-cmdsA:
		assert.Equal(t, MsgServerInterruptTurn, cmd.Type)
	case <-time.After(time.Second):
		t.Fatal("expected server.interrupt_turn command to be sent to connected runner before disconnect")
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v4/harness/runner/ws", nil)
	req.Header.Set("Authorization", "Bearer "+tokenA)
	req.Header.Set("X-Bettermost-Environment-Id", envA.Id)
	rr := httptest.NewRecorder()
	orch.Gateway().ServeRunnerWS(rr, req)
	assert.Equal(t, http.StatusForbidden, rr.Code)

	// 4. Re-enabling userA makes SuspendExistingEnvironmentIfDisallowed a no-op (guards async races).
	host.harnessAccessOverrides[userA] = model.UserAgentHarnessAccessEnabled
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, envA.Id, model.AgentEnvStatusReady, "node-revoke", 0))
	require.NoError(t, orch.SuspendExistingEnvironmentIfDisallowed(rctx, userA))
	freshEnv, err := st.GetEnvironment(rctx, envA.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, freshEnv.Status)
}

func TestTwoNodeClusterRevocationAndUntrackedActiveTurns(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	host.cfg.HarnessSettings.ProvisionerMode = new("external")

	orchNonOwner := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-a-non-owner",
	})
	defer orchNonOwner.Shutdown()

	orchOwner := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-b-owner",
	})
	defer orchOwner.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice"}

	envA, tokenA, err := orchOwner.EnsureUserEnvironment(rctx, userA)
	require.NoError(t, err)
	connA, srvA, cmdsA := connectTestRunner(t, orchOwner.Gateway(), tokenA, envA.Id, nil)
	defer srvA.Close()
	defer connA.Close()
	require.True(t, orchOwner.Gateway().IsConnected(envA.Id))
	require.False(t, orchNonOwner.Gateway().IsConnected(envA.Id))

	threadID := model.NewId()
	_, err = st.SaveThread(rctx, &model.AgentThread{
		Id:            threadID,
		OwnerUserId:   userA,
		EnvironmentId: envA.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         "cluster-thread",
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	// Part A: Create 12 completed turns followed by 1 untracked active turn AND 1 locally tracked active turn.
	for i := 0; i < 12; i++ {
		_, err = st.SaveRun(rctx, &model.AgentRun{
			Id:             model.NewId(),
			AgentThreadId:  threadID,
			ResponsePostId: model.NewId(),
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusCompleted,
		})
		require.NoError(t, err)
	}
	untrackedActiveRunID := model.NewId()
	_, err = st.SaveRun(rctx, &model.AgentRun{
		Id:             untrackedActiveRunID,
		AgentThreadId:  threadID,
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	trackedActiveRunID := model.NewId()
	_, err = st.SaveRun(rctx, &model.AgentRun{
		Id:             trackedActiveRunID,
		AgentThreadId:  threadID,
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	orchOwner.trackRun(envA.Id, RunProjectionMeta{
		RunID:       trackedActiveRunID,
		ThreadID:    threadID,
		OwnerUserID: userA,
	})

	// Verify ListActiveRunsByEnvironment returns BOTH active runs despite >10 completed runs preceding them.
	activeDBRuns, err := st.ListActiveRunsByEnvironment(rctx, envA.Id, false)
	require.NoError(t, err)
	activeIDs := map[string]bool{}
	for _, r := range activeDBRuns {
		activeIDs[r.Id] = true
	}
	assert.True(t, activeIDs[untrackedActiveRunID])
	assert.True(t, activeIDs[trackedActiveRunID])

	// Part B: Revoke user access; Node A (non-owner) processes revocation FIRST, marking DB runs
	// access_revoked_pending so activeCount == 0 when Node B (socket owner) subsequently runs.
	host.harnessAccessOverrides[userA] = model.UserAgentHarnessAccessDisabled
	require.NoError(t, orchNonOwner.SuspendExistingEnvironmentIfDisallowed(rctx, userA))

	remainingActive, err := st.CountActiveRunsByEnv(rctx, envA.Id)
	require.NoError(t, err)
	assert.Equal(t, int64(0), remainingActive)
	assert.True(t, orchOwner.Gateway().IsConnected(envA.Id))

	// Simulate delayed cluster delivery (>5 minutes after Node A updated the DB rows).
	st.mu.Lock()
	st.runs[trackedActiveRunID].CompletedAt -= 300_000
	st.runs[untrackedActiveRunID].CompletedAt -= 300_000
	st.mu.Unlock()

	// Now Node B (socket owner) runs revocation after the delay: MUST send server.interrupt_turn to the
	// connected runner for BOTH the tracked AND untracked seeded run IDs before closing the socket,
	// and finalize error_code from access_revoked_pending -> access_revoked.
	require.NoError(t, orchOwner.SuspendExistingEnvironmentIfDisallowed(rctx, userA))
	assert.False(t, orchOwner.Gateway().IsConnected(envA.Id))

	interruptedRunIDs := make(map[string]bool)
	for len(interruptedRunIDs) < 2 {
		select {
		case cmd := <-cmdsA:
			require.Equal(t, MsgServerInterruptTurn, cmd.Type)
			var payload ServerInterruptTurnPayload
			require.NoError(t, json.Unmarshal(cmd.Payload, &payload))
			interruptedRunIDs[payload.RunID] = true
		case <-time.After(time.Second):
			t.Fatalf("expected server.interrupt_turn for both seeded runs before disconnect; got %v", interruptedRunIDs)
		}
	}
	assert.True(t, interruptedRunIDs[trackedActiveRunID], "tracked run must receive server.interrupt_turn")
	assert.True(t, interruptedRunIDs[untrackedActiveRunID], "untracked run must receive server.interrupt_turn")

	finalTracked, err := st.GetRun(rctx, trackedActiveRunID)
	require.NoError(t, err)
	assert.Equal(t, "access_revoked", finalTracked.ErrorCode)
	finalUntracked, err := st.GetRun(rctx, untrackedActiveRunID)
	require.NoError(t, err)
	assert.Equal(t, "access_revoked", finalUntracked.ErrorCode)
}

type failingActiveRunsLookupStore struct {
	*memHarnessStore
	listActiveErr error
}

func (f *failingActiveRunsLookupStore) ListActiveRunsByEnvironment(rctx request.CTX, envID string, includePendingRevoked bool) ([]*model.AgentRun, error) {
	if f.listActiveErr != nil {
		return nil, f.listActiveErr
	}
	return f.memHarnessStore.ListActiveRunsByEnvironment(rctx, envID, includePendingRevoked)
}

func (f *failingActiveRunsLookupStore) ListPendingRevokedRunsByEnvironment(rctx request.CTX, envID string) ([]*model.AgentRun, error) {
	if f.listActiveErr != nil {
		return nil, f.listActiveErr
	}
	return f.memHarnessStore.ListPendingRevokedRunsByEnvironment(rctx, envID)
}

func TestRevocationPreservesPendingRunWhenActiveLookupFails(t *testing.T) {
	baseStore := newMemHarnessStore()
	lookupErr := errors.New("transient active-run lookup error")
	st := &failingActiveRunsLookupStore{
		memHarnessStore: baseStore,
		listActiveErr:   lookupErr,
	}
	host := newFakeAppHost()
	host.cfg.HarnessSettings.ProvisionerMode = new("external")

	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-owner",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice"}

	envA, tokenA, err := orch.EnsureUserEnvironment(rctx, userA)
	require.NoError(t, err)
	connA, srvA, cmdsA := connectTestRunner(t, orch.Gateway(), tokenA, envA.Id, nil)
	defer srvA.Close()
	defer connA.Close()

	threadID := model.NewId()
	_, err = st.SaveThread(rctx, &model.AgentThread{
		Id:            threadID,
		OwnerUserId:   userA,
		EnvironmentId: envA.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         "fail-lookup-thread",
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	trackedRunID := model.NewId()
	untrackedRunID := model.NewId()
	for _, rid := range []string{trackedRunID, untrackedRunID} {
		_, err = st.SaveRun(rctx, &model.AgentRun{
			Id:             rid,
			AgentThreadId:  threadID,
			ResponsePostId: model.NewId(),
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
	}
	orch.trackRun(envA.Id, RunProjectionMeta{
		RunID:       trackedRunID,
		ThreadID:    threadID,
		OwnerUserID: userA,
	})

	host.harnessAccessOverrides[userA] = model.UserAgentHarnessAccessDisabled

	// Revocation with failing DB lookup: propagates error, interrupts & finalizes ONLY the delivered tracked run,
	// and keeps the undelivered untracked run as "access_revoked_pending" for retry.
	err = orch.SuspendExistingEnvironmentIfDisallowed(rctx, userA)
	require.ErrorIs(t, err, lookupErr)

	select {
	case cmd := <-cmdsA:
		require.Equal(t, MsgServerInterruptTurn, cmd.Type)
		var payload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &payload))
		assert.Equal(t, trackedRunID, payload.RunID)
	case <-time.After(time.Second):
		t.Fatal("expected tracked run to still receive server.interrupt_turn")
	}

	gotTracked, err := baseStore.GetRun(rctx, trackedRunID)
	require.NoError(t, err)
	assert.Equal(t, "access_revoked", gotTracked.ErrorCode, "delivered tracked run must be finalized")

	gotUntracked, err := baseStore.GetRun(rctx, untrackedRunID)
	require.NoError(t, err)
	assert.Equal(t, "access_revoked_pending", gotUntracked.ErrorCode, "undelivered untracked run must remain pending")
}
