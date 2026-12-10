// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package storetest

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func TestAgentHarnessStore(t *testing.T, rctx request.CTX, ss store.Store) {
	t.Run("Environments", func(t *testing.T) { testAgentHarnessEnvironments(t, rctx, ss) })
	t.Run("ProviderInstances", func(t *testing.T) { testAgentHarnessProviderInstances(t, rctx, ss) })
	t.Run("Threads", func(t *testing.T) { testAgentHarnessThreads(t, rctx, ss) })
	t.Run("Runs", func(t *testing.T) { testAgentHarnessRuns(t, rctx, ss) })
	t.Run("TurnItems", func(t *testing.T) { testAgentHarnessTurnItems(t, rctx, ss) })
	t.Run("RuntimeRequests", func(t *testing.T) { testAgentHarnessRuntimeRequests(t, rctx, ss) })
	t.Run("Schedules", func(t *testing.T) { testAgentHarnessSchedules(t, rctx, ss) })
	t.Run("ProviderAuthAttempts", func(t *testing.T) { testAgentHarnessProviderAuthAttempts(t, rctx, ss) })
	t.Run("StaleOwnerReclaim", func(t *testing.T) { testAgentHarnessStaleOwnerReclaim(t, rctx, ss) })
}

func testAgentHarnessEnvironments(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	ownerID := model.NewId()
	tokenHash := "sha256-" + model.NewId()

	env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:        ownerID,
		Name:               "alice-sandbox",
		ProvisionerKind:    model.AgentProvisionerK8s,
		Status:             model.AgentEnvStatusProvisioning,
		K8sStatefulSetName: "runner-alice",
		K8sSecretName:      "runner-secret-alice",
		K8sPVCName:         "runner-workspace-alice",
		AuthTokenHash:      tokenHash,
		WorkspaceRoot:      "/workspace",
		IdleSuspendMinutes: 30,
		Metadata:           json.RawMessage(`{"runtime_class":"kata-fc"}`),
	})
	require.NoError(t, err)
	require.True(t, model.IsValidId(env.Id))
	assert.Equal(t, ownerID, env.OwnerUserId)

	// Duplicate active owner returns ErrConflict
	_, err = hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
	})
	var conflictErr *store.ErrConflict
	require.ErrorAs(t, err, &conflictErr)

	// Duplicate active token hash returns ErrConflict
	_, err = hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   tokenHash,
	})
	require.ErrorAs(t, err, &conflictErr)

	// Lookup by ID, owner, and token hash
	gotByID, err := hs.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, env.Id, gotByID.Id)
	assert.Equal(t, tokenHash, gotByID.AuthTokenHash)
	assert.JSONEq(t, `{"runtime_class":"kata-fc"}`, string(gotByID.Metadata))

	gotByOwner, err := hs.GetEnvironmentByOwner(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, env.Id, gotByOwner.Id)

	gotByToken, err := hs.GetEnvironmentByTokenHash(rctx, tokenHash)
	require.NoError(t, err)
	assert.Equal(t, env.Id, gotByToken.Id)

	// UpdateEnvironment
	toUpdate := gotByID.Clone()
	toUpdate.Name = "alice-sandbox-v2"
	toUpdate.IdleSuspendMinutes = 15
	toUpdate.Metadata = json.RawMessage(`{"runtime_class":"gvisor"}`)
	updated, err := hs.UpdateEnvironment(rctx, toUpdate)
	require.NoError(t, err)
	assert.Equal(t, "alice-sandbox-v2", updated.Name)
	assert.Equal(t, 15, updated.IdleSuspendMinutes)
	assert.GreaterOrEqual(t, updated.UpdateAt, env.UpdateAt)

	// UpdateEnvironmentStatus sets status, connectedNodeID, heartbeat
	hb1 := model.GetMillis()
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-1", hb1))
	reloaded, err := hs.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, reloaded.Status)
	assert.Equal(t, "node-1", reloaded.ConnectedNodeId)
	assert.Equal(t, hb1, reloaded.LastHeartbeatAt)

	// Status change with heartbeatAt == 0 preserves LastHeartbeatAt
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusDegraded, "", 0))
	reloaded, err = hs.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, reloaded.Status)
	assert.Equal(t, "", reloaded.ConnectedNodeId)
	assert.Equal(t, hb1, reloaded.LastHeartbeatAt)

	// TouchEnvironmentActivity and ListIdleEnvironments
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-1", hb1))
	baseTime := int64(1_700_000_000_000)
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, env.Id, baseTime))

	// Out-of-order older activity timestamp must NOT rewind LastActivityAt (Item #11)
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, env.Id, baseTime-60_000))
	afterOlderTouch, err := hs.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, baseTime, afterOlderTouch.LastActivityAt)

	// Stale snapshot UpdateEnvironment must NOT overwrite rotated token hash, status, node, heartbeat, or activity (Item #5)
	staleSnapshot := afterOlderTouch.Clone()
	rotatedHash := "sha256-rotated-" + model.NewId()
	rotateAt := baseTime + 5_000
	require.NoError(t, hs.RotateEnvironmentTokenHash(rctx, env.Id, rotatedHash, rotateAt))
	hb2 := hb1 + 10_000
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-2", hb2))
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, env.Id, baseTime+1_000))

	staleSnapshot.Name = "alice-renamed-from-stale"
	staleSnapshot.AuthTokenHash = "stale-hash-ignored"
	staleSnapshot.Status = model.AgentEnvStatusError
	staleSnapshot.ConnectedNodeId = "stale-node"
	staleSnapshot.LastHeartbeatAt = 1
	staleSnapshot.LastActivityAt = 1
	updatedFromStale, err := hs.UpdateEnvironment(rctx, staleSnapshot)
	require.NoError(t, err)
	assert.Equal(t, "alice-renamed-from-stale", updatedFromStale.Name)
	assert.Equal(t, rotatedHash, updatedFromStale.AuthTokenHash)
	assert.Equal(t, model.AgentEnvStatusReady, updatedFromStale.Status)
	assert.Equal(t, "node-2", updatedFromStale.ConnectedNodeId)
	assert.Equal(t, hb2, updatedFromStale.LastHeartbeatAt)
	assert.Equal(t, baseTime+1_000, updatedFromStale.LastActivityAt)

	// Old token hash is revoked; rotated token hash resolves on master (Items #2 & #5)
	var nfErr *store.ErrNotFound
	_, err = hs.GetEnvironmentByTokenHash(rctx, tokenHash)
	require.ErrorAs(t, err, &nfErr)
	gotByRotated, err := hs.GetEnvironmentByTokenHash(rctx, rotatedHash)
	require.NoError(t, err)
	assert.Equal(t, env.Id, gotByRotated.Id)

	// Create a second ready environment that was active recently (not idle)
	activeEnv, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:        model.NewId(),
		ProvisionerKind:    model.AgentProvisionerK8s,
		Status:             model.AgentEnvStatusReady,
		IdleSuspendMinutes: 30,
	})
	require.NoError(t, err)
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, activeEnv.Id, baseTime+14*60_000))

	// Create a suspended environment that is old (should NOT be returned by ListIdleEnvironments)
	suspendedEnv, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:        model.NewId(),
		ProvisionerKind:    model.AgentProvisionerK8s,
		Status:             model.AgentEnvStatusSuspended,
		IdleSuspendMinutes: 5,
	})
	require.NoError(t, err)
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, suspendedEnv.Id, baseTime))

	// Environments with expired activity BUT an active run in any active status MUST NOT be returned as idle (Item #3)
	busyStatuses := []model.AgentRunStatus{
		model.AgentRunStatusQueued,
		model.AgentRunStatusProvisioningEnvironment,
		model.AgentRunStatusRunning,
		model.AgentRunStatusWaitingInput,
		model.AgentRunStatusWaitingApproval,
	}
	busyEnvIDs := make([]string, 0, len(busyStatuses))
	for _, st := range busyStatuses {
		busyEnv, bErr := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
			OwnerUserId:        model.NewId(),
			ProvisionerKind:    model.AgentProvisionerK8s,
			Status:             model.AgentEnvStatusReady,
			IdleSuspendMinutes: 5,
		})
		require.NoError(t, bErr)
		require.NoError(t, hs.TouchEnvironmentActivity(rctx, busyEnv.Id, baseTime))
		busyThread, tErr := hs.SaveThread(rctx, &model.AgentThread{
			OwnerUserId:   busyEnv.OwnerUserId,
			EnvironmentId: busyEnv.Id,
			ChannelId:     model.NewId(),
			RootPostId:    model.NewId(),
			BotUserId:     model.NewId(),
			DriverKind:    model.AgentDriverCodex,
		})
		require.NoError(t, tErr)
		_, rErr := hs.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: busyThread.Id,
			DriverKind:    model.AgentDriverCodex,
			Status:        st,
		})
		require.NoError(t, rErr)
		busyEnvIDs = append(busyEnvIDs, busyEnv.Id)
	}

	// At baseTime + 15min + 1s: env (idleSuspend=15) is idle; activeEnv, suspendedEnv, and all busyEnvs are NOT
	idle, err := hs.ListIdleEnvironments(rctx, baseTime+15*60_000+1_000)
	require.NoError(t, err)
	idleIDs := make([]string, 0, len(idle))
	for _, e := range idle {
		idleIDs = append(idleIDs, e.Id)
	}
	assert.Contains(t, idleIDs, env.Id)
	assert.NotContains(t, idleIDs, activeEnv.Id)
	assert.NotContains(t, idleIDs, suspendedEnv.Id)
	for i, busyID := range busyEnvIDs {
		assert.NotContains(t, idleIDs, busyID, "env with active run status %s must not be returned as idle", busyStatuses[i])
	}

	// ClaimIdleEnvironmentForSuspend:
	// 1) Stale expectedLastActivityAt == 0 fails once TouchEnvironmentActivity has run.
	zeroEnv, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:        model.NewId(),
		ProvisionerKind:    model.AgentProvisionerK8s,
		Status:             model.AgentEnvStatusReady,
		IdleSuspendMinutes: 15,
		CreateAt:           baseTime,
	})
	require.NoError(t, err)
	claimTime := baseTime + 20*60_000
	require.NoError(t, hs.TouchEnvironmentActivity(rctx, zeroEnv.Id, baseTime+1_000))
	claimed, err := hs.ClaimIdleEnvironmentForSuspend(rctx, zeroEnv.Id, 0, claimTime)
	require.NoError(t, err)
	assert.False(t, claimed, "expectedLastActivityAt=0 must fail after TouchEnvironmentActivity bumped lastactivityat")

	// 2) Increasing IdleSuspendMinutes prevents claiming an environment that is no longer past threshold.
	zeroEnv.IdleSuspendMinutes = 60
	zeroEnv, err = hs.UpdateEnvironment(rctx, zeroEnv)
	require.NoError(t, err)
	claimed, err = hs.ClaimIdleEnvironmentForSuspend(rctx, zeroEnv.Id, baseTime+1_000, claimTime)
	require.NoError(t, err)
	assert.False(t, claimed, "increasing IdleSuspendMinutes must reject claim before new threshold")

	// 3) Active run rejects claim even when activity matches and threshold elapsed.
	claimed, err = hs.ClaimIdleEnvironmentForSuspend(rctx, busyEnvIDs[0], baseTime, claimTime)
	require.NoError(t, err)
	assert.False(t, claimed, "active run must prevent ClaimIdleEnvironmentForSuspend")

	// 4) Eligible idle environment is claimed atomically and transitions to suspended; second claim returns false.
	zeroEnv.IdleSuspendMinutes = 15
	zeroEnv, err = hs.UpdateEnvironment(rctx, zeroEnv)
	require.NoError(t, err)
	claimed, err = hs.ClaimIdleEnvironmentForSuspend(rctx, zeroEnv.Id, baseTime+1_000, claimTime)
	require.NoError(t, err)
	assert.True(t, claimed)
	claimedEnv, err := hs.GetEnvironment(rctx, zeroEnv.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusSuspended, claimedEnv.Status)
	assert.Empty(t, claimedEnv.ConnectedNodeId)

	claimedAgain, err := hs.ClaimIdleEnvironmentForSuspend(rctx, zeroEnv.Id, baseTime+1_000, claimTime)
	require.NoError(t, err)
	assert.False(t, claimedAgain)

	// DeleteEnvironment soft-deletes and allows recreating an env for the same owner
	delAt := model.GetMillis()
	require.NoError(t, hs.DeleteEnvironment(rctx, env.Id, delAt))

	_, err = hs.GetEnvironment(rctx, env.Id)
	require.ErrorAs(t, err, &nfErr)
	_, err = hs.GetEnvironmentByOwner(rctx, ownerID)
	require.ErrorAs(t, err, &nfErr)
	_, err = hs.GetEnvironmentByTokenHash(rctx, rotatedHash)
	require.ErrorAs(t, err, &nfErr)

	// New environment for the same owner succeeds after soft delete
	recreated, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
	})
	require.NoError(t, err)
	assert.NotEqual(t, env.Id, recreated.Id)
}

func testAgentHarnessProviderInstances(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	env1, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusReady,
	})
	require.NoError(t, err)

	env2, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusReady,
	})
	require.NoError(t, err)

	err = hs.UpsertProviderInstancesForEnv(rctx, env1.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverOpenCode,
			InstanceKey: "default",
			DisplayName: "OpenCode",
			Enabled:     true,
			Status:      "ready",
			Version:     "1.2.0",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsInterrupt: true,
				SupportsResume:    true,
			},
			Models: []model.AgentProviderModel{
				{ID: "anthropic/claude-sonnet-4-5", DisplayName: "Claude Sonnet 4.5", IsDefault: true},
			},
		},
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			Version:     "0.40.0",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     true,
				SupportsInterrupt: true,
				SupportsPlanMode:  true,
				RuntimeModes:      []model.AgentRuntimeMode{model.AgentRuntimeModeApprovalRequired, model.AgentRuntimeModeAuto},
			},
			Models: []model.AgentProviderModel{
				{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", ContextWindow: 200000, IsDefault: true},
			},
		},
	})
	require.NoError(t, err)

	// Separate env2 provider should not be affected by env1 upserts
	err = hs.UpsertProviderInstancesForEnv(rctx, env2.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude Code",
			Enabled:     true,
			Status:      "ready",
		},
	})
	require.NoError(t, err)

	list1, err := hs.ListProviderInstancesByEnv(rctx, env1.Id)
	require.NoError(t, err)
	require.Len(t, list1, 2)
	// Sorted by driverkind ASC, instancekey ASC -> codex before opencode
	assert.Equal(t, model.AgentDriverCodex, list1[0].DriverKind)
	assert.Equal(t, model.AgentDriverOpenCode, list1[1].DriverKind)
	assert.True(t, list1[0].Capabilities.SupportsSteer)
	require.Len(t, list1[0].Models, 1)
	assert.Equal(t, "gpt-5-codex", list1[0].Models[0].ID)

	originalCodexID := list1[0].Id

	// Re-probe env1: update codex version, drop opencode, add claude -> codex ID MUST stay stable!
	err = hs.UpsertProviderInstancesForEnv(rctx, env1.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex Updated",
			Enabled:     true,
			Status:      "ready",
			Version:     "0.41.0",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
		},
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude Code",
			Enabled:     true,
			Status:      "ready",
			Version:     "1.0.5",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
		},
	})
	require.NoError(t, err)

	list1After, err := hs.ListProviderInstancesByEnv(rctx, env1.Id)
	require.NoError(t, err)
	require.Len(t, list1After, 2)
	assert.Equal(t, model.AgentDriverClaude, list1After[0].DriverKind)
	assert.Equal(t, model.AgentDriverCodex, list1After[1].DriverKind)
	assert.Equal(t, originalCodexID, list1After[1].Id, "re-probing must preserve existing provider instance ID")
	assert.Equal(t, "0.41.0", list1After[1].Version)

	// env2 untouched
	list2, err := hs.ListProviderInstancesByEnv(rctx, env2.Id)
	require.NoError(t, err)
	require.Len(t, list2, 1)

	// Invalid / nil element rolls back without clearing existing provider instances (Item #6)
	err = hs.UpsertProviderInstancesForEnv(rctx, env1.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverOpenCode,
			InstanceKey: "default",
		},
		nil,
	})
	var invalidErr *store.ErrInvalidInput
	require.ErrorAs(t, err, &invalidErr)

	list1StillIntact, err := hs.ListProviderInstancesByEnv(rctx, env1.Id)
	require.NoError(t, err)
	require.Len(t, list1StillIntact, 2)
	assert.Equal(t, originalCodexID, list1StillIntact[1].Id)

	// Missing / deleted environment returns ErrNotFound (Item #6)
	var nfErr *store.ErrNotFound
	err = hs.UpsertProviderInstancesForEnv(rctx, model.NewId(), []*model.AgentProviderInstance{})
	require.ErrorAs(t, err, &nfErr)
}

func testAgentHarnessThreads(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	ownerID := model.NewId()
	otherOwnerID := model.NewId()
	envRec, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		Name:            "Threads Test Env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	envID := envRec.Id
	channelID := model.NewId()
	botID := model.NewId()

	t1, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: envID,
		ChannelId:     channelID,
		RootPostId:    model.NewId(),
		BotUserId:     botID,
		Title:         "Thread One",
		DriverKind:    model.AgentDriverCodex,
		Model:         "gpt-5-codex",
		CreateAt:      1000,
	})
	require.NoError(t, err)

	// Duplicate active RootPostId returns ErrConflict
	_, err = hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: envID,
		ChannelId:     channelID,
		RootPostId:    t1.RootPostId,
		BotUserId:     botID,
		DriverKind:    model.AgentDriverCodex,
	})
	var conflictErr *store.ErrConflict
	require.ErrorAs(t, err, &conflictErr)

	t2, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: envID,
		ChannelId:     channelID,
		RootPostId:    model.NewId(),
		BotUserId:     botID,
		Title:         "Thread Two",
		DriverKind:    model.AgentDriverClaude,
		Model:         "claude-sonnet-4-5",
		CreateAt:      2000,
	})
	require.NoError(t, err)

	t3, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: envID,
		ChannelId:     channelID,
		RootPostId:    model.NewId(),
		BotUserId:     botID,
		Title:         "Thread Three",
		DriverKind:    model.AgentDriverOpenCode,
		CreateAt:      3000,
	})
	require.NoError(t, err)

	// Other owner's thread should never leak into ownerID listings
	_, err = hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   otherOwnerID,
		EnvironmentId: envID,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     botID,
		Title:         "Other Owner Thread",
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	// GetThread & GetThreadByRootPostID
	got, err := hs.GetThread(rctx, t1.Id)
	require.NoError(t, err)
	assert.Equal(t, "Thread One", got.Title)

	gotByRoot, err := hs.GetThreadByRootPostID(rctx, t2.RootPostId)
	require.NoError(t, err)
	assert.Equal(t, t2.Id, gotByRoot.Id)

	// ListThreadsByOwner ordered by updateat DESC
	allThreads, err := hs.ListThreadsByOwner(rctx, ownerID, model.AgentThreadListOptions{Page: 0, PerPage: 10})
	require.NoError(t, err)
	require.Len(t, allThreads, 3)
	assert.Equal(t, []string{t3.Id, t2.Id, t1.Id}, []string{allThreads[0].Id, allThreads[1].Id, allThreads[2].Id})

	// Pagination
	page1, err := hs.ListThreadsByOwner(rctx, ownerID, model.AgentThreadListOptions{Page: 1, PerPage: 2})
	require.NoError(t, err)
	require.Len(t, page1, 1)
	assert.Equal(t, t1.Id, page1[0].Id)

	// UpdateThread bumps UpdateAt and persists switch to Claude + TokenUsage
	t1Updated := got.Clone()
	t1Updated.Title = "Renamed Thread"
	t1Updated.TitleSource = model.AgentTitleSourceUser
	t1Updated.DriverKind = model.AgentDriverClaude
	t1Updated.NativeThreadId = "claude-sess-1"
	t1Updated.TokenUsage = model.AgentTokenUsage{InputTokens: 500, OutputTokens: 120, TotalTokens: 620}
	t1Saved, err := hs.UpdateThread(rctx, t1Updated)
	require.NoError(t, err)
	assert.Equal(t, "Renamed Thread", t1Saved.Title)
	assert.Equal(t, model.AgentTitleSourceUser, t1Saved.TitleSource)
	assert.Equal(t, int64(620), t1Saved.TokenUsage.TotalTokens)

	// Archive t2 -> archived filter works
	require.NoError(t, hs.SetThreadArchived(rctx, t2.Id, model.GetMillis()))
	archivedFalse := false
	archivedTrue := true
	activeOnly, err := hs.ListThreadsByOwner(rctx, ownerID, model.AgentThreadListOptions{Archived: &archivedFalse, Page: 0, PerPage: 10})
	require.NoError(t, err)
	require.Len(t, activeOnly, 2)
	archivedOnly, err := hs.ListThreadsByOwner(rctx, ownerID, model.AgentThreadListOptions{Archived: &archivedTrue, Page: 0, PerPage: 10})
	require.NoError(t, err)
	require.Len(t, archivedOnly, 1)
	assert.Equal(t, t2.Id, archivedOnly[0].Id)

	// UpdateThread with a stale snapshot (ArchivedAt == 0) must NEVER clear archivedat in Postgres!
	t2Stale := t2.Clone()
	t2Stale.ArchivedAt = 0
	t2Stale.Title = "Updated While Archived"
	t2AfterUpdate, err := hs.UpdateThread(rctx, t2Stale)
	require.NoError(t, err)
	assert.Equal(t, "Updated While Archived", t2AfterUpdate.Title)
	assert.NotZero(t, t2AfterUpdate.ArchivedAt, "sqlstore UpdateThread must preserve archivedat")

	// ListEnvironmentsByNode must return ONLY environments connected to nodeID (never connectednodeid == "")
	unattachedEnv, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "unattached-env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   "tok-unattached-" + model.NewId(),
	})
	require.NoError(t, err)
	attachedEnv, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "attached-env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "tok-attached-" + model.NewId(),
	})
	require.NoError(t, err)
	nodeTag := "node-" + model.NewId()[:6]
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, attachedEnv.Id, model.AgentEnvStatusReady, nodeTag, model.GetMillis()))
	byNode, err := hs.ListEnvironmentsByNode(rctx, nodeTag, model.GetMillis())
	require.NoError(t, err)
	require.Len(t, byNode, 1)
	assert.Equal(t, attachedEnv.Id, byNode[0].Id)
	assert.NotEqual(t, unattachedEnv.Id, byNode[0].Id)
	emptyNode, err := hs.ListEnvironmentsByNode(rctx, "", model.GetMillis())
	require.NoError(t, err)
	assert.Empty(t, emptyNode)

	// ListQueuedRunsByEnvironment, InterruptAllActiveRunsForNode, ExpireAllPendingRequestsForNode,
	// and ClearEnvironmentConnectedNodeIfMatches SQL fencing against Postgres!
	fencedThread, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   attachedEnv.OwnerUserId,
		EnvironmentId: attachedEnv.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         "Fenced thread",
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	fencedRun, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: fencedThread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusQueued,
	})
	require.NoError(t, err)
	fencedRunningRun, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: fencedThread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	fencedReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:         fencedRun.Id,
		AgentThreadId: fencedThread.Id,
		Kind:          model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	queuedForEnv, err := hs.ListQueuedRunsByEnvironment(rctx, attachedEnv.Id)
	require.NoError(t, err)
	require.Len(t, queuedForEnv, 1)
	assert.Equal(t, fencedRun.Id, queuedForEnv[0].Id)

	// Wrong expectedNodeID must affect 0 rows across all fenced methods!
	updWrong, wrongRev, err := hs.UpdateEnvironmentStatusIfNodeMatches(rctx, attachedEnv.Id, "other-node", model.AgentEnvStatusDegraded, 0)
	require.NoError(t, err)
	assert.False(t, updWrong)
	assert.Zero(t, wrongRev)
	nExecWrong, err := hs.InterruptExecutingRunsForNode(rctx, attachedEnv.Id, "other-node", "server_restarted", "msg", model.GetMillis())
	require.NoError(t, err)
	assert.Zero(t, nExecWrong)
	nWrong, err := hs.InterruptAllActiveRunsForNode(rctx, attachedEnv.Id, "other-node", "server_restarted", "msg", model.GetMillis())
	require.NoError(t, err)
	assert.Zero(t, nWrong)
	mWrong, err := hs.ExpireAllPendingRequestsForNode(rctx, attachedEnv.Id, "other-node", model.GetMillis())
	require.NoError(t, err)
	assert.Zero(t, mWrong)
	clearedWrong, err := hs.ClearEnvironmentConnectedNodeIfMatches(rctx, attachedEnv.Id, "other-node", model.AgentEnvStatusDegraded, model.GetMillis())
	require.NoError(t, err)
	assert.False(t, clearedWrong)

	// UpdateEnvironmentStatusIfNodeAndTokenMatch fences on BOTH connectednodeid and auth_token_hash.
	tokenMatch, readyRev, err := hs.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, attachedEnv.Id, nodeTag, attachedEnv.AuthTokenHash, model.AgentEnvStatusReady, model.GetMillis())
	require.NoError(t, err)
	assert.True(t, tokenMatch)
	assert.Greater(t, readyRev, int64(0))

	tokenMismatch, mismatchRev, err := hs.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, attachedEnv.Id, nodeTag, "wrong_token_hash", model.AgentEnvStatusDegraded, model.GetMillis())
	require.NoError(t, err)
	assert.False(t, tokenMismatch, "stale token hash must never update environment status")
	assert.Zero(t, mismatchRev)

	// UpdateEnvironmentStatusIfNodeMatches updates status while preserving connectednodeid and advancing updateat monotonically.
	updMatch, degradedRev, err := hs.UpdateEnvironmentStatusIfNodeMatches(rctx, attachedEnv.Id, nodeTag, model.AgentEnvStatusDegraded, 0)
	require.NoError(t, err)
	assert.True(t, updMatch)
	assert.Greater(t, degradedRev, readyRev)
	envAfterUpd, err := hs.GetEnvironment(rctx, attachedEnv.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, envAfterUpd.Status)
	assert.Equal(t, nodeTag, envAfterUpd.ConnectedNodeId)
	assert.Equal(t, degradedRev, envAfterUpd.UpdateAt)

	// InterruptExecutingRunsForNode interrupts ONLY executing runs and preserves queued runs!
	nExecMatch, err := hs.InterruptExecutingRunsForNode(rctx, attachedEnv.Id, nodeTag, "server_restarted", "msg", model.GetMillis())
	require.NoError(t, err)
	assert.Equal(t, int64(1), nExecMatch)
	gotRunningRun, err := hs.GetRun(rctx, fencedRunningRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, gotRunningRun.Status)
	gotStillQueued, err := hs.GetRun(rctx, fencedRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, gotStillQueued.Status)

	// Matching expectedNodeID interrupts remaining queued run, expires request, and clears connectednodeid!
	nMatch, err := hs.InterruptAllActiveRunsForNode(rctx, attachedEnv.Id, nodeTag, "runner_disconnected", "msg", model.GetMillis())
	require.NoError(t, err)
	assert.Equal(t, int64(1), nMatch)
	mMatch, err := hs.ExpireAllPendingRequestsForNode(rctx, attachedEnv.Id, nodeTag, model.GetMillis())
	require.NoError(t, err)
	assert.Equal(t, int64(1), mMatch)
	clearedMatch, err := hs.ClearEnvironmentConnectedNodeIfMatches(rctx, attachedEnv.Id, nodeTag, model.AgentEnvStatusDegraded, model.GetMillis())
	require.NoError(t, err)
	assert.True(t, clearedMatch)

	gotFencedReq, err := hs.GetRuntimeRequest(rctx, fencedReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotFencedReq.Status)
	gotFencedEnv, err := hs.GetEnvironment(rctx, attachedEnv.Id)
	require.NoError(t, err)
	assert.Empty(t, gotFencedEnv.ConnectedNodeId)
	assert.Equal(t, model.AgentEnvStatusDegraded, gotFencedEnv.Status)

	// Unarchive t2
	require.NoError(t, hs.SetThreadArchived(rctx, t2.Id, 0))
	activeAfterUnarchive, err := hs.ListThreadsByOwner(rctx, ownerID, model.AgentThreadListOptions{Archived: &archivedFalse, Page: 0, PerPage: 10})
	require.NoError(t, err)
	require.Len(t, activeAfterUnarchive, 3)

	// DeleteThread atomically interrupts active runs and cancels pending requests (Item #7)
	activeRunOnT3, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: t3.Id,
		DriverKind:    model.AgentDriverOpenCode,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	pendingReqOnT3, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:         activeRunOnT3.Id,
		AgentThreadId: t3.Id,
		Kind:          model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	delThreadAt := model.GetMillis()
	require.NoError(t, hs.DeleteThread(rctx, t3.Id, delThreadAt))
	var nfErr *store.ErrNotFound
	_, err = hs.GetThread(rctx, t3.Id)
	require.ErrorAs(t, err, &nfErr)
	_, err = hs.GetThreadByRootPostID(rctx, t3.RootPostId)
	require.ErrorAs(t, err, &nfErr)

	runAfterDelete, err := hs.GetRun(rctx, activeRunOnT3.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, runAfterDelete.Status)
	assert.Equal(t, "thread_deleted", runAfterDelete.ErrorCode)
	assert.Equal(t, delThreadAt, runAfterDelete.CompletedAt)

	reqAfterDelete, err := hs.GetRuntimeRequest(rctx, pendingReqOnT3.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusCancelled, reqAfterDelete.Status)
	assert.Equal(t, delThreadAt, reqAfterDelete.ResolvedAt)

	envActiveRuns, err := hs.CountActiveRunsByEnv(rctx, envID)
	require.NoError(t, err)
	assert.Equal(t, int64(0), envActiveRuns)
}

func testAgentHarnessRuns(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	envRec1, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "Runs Test Env 1",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	envRec2, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "Runs Test Env 2",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	env1 := envRec1.Id
	env2 := envRec2.Id

	th1, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   model.NewId(),
		EnvironmentId: env1,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	th2, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   model.NewId(),
		EnvironmentId: env2,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverClaude,
	})
	require.NoError(t, err)

	respPost1 := model.NewId()
	r1, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th1.Id,
		TriggerPostId:  model.NewId(),
		ResponsePostId: respPost1,
		DriverKind:     model.AgentDriverCodex,
		Model:          "gpt-5-codex",
		Status:         model.AgentRunStatusQueued,
		CreateAt:       1000,
	})
	require.NoError(t, err)

	r2, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th1.Id,
		TriggerPostId:  model.NewId(),
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Model:          "gpt-5-codex",
		Status:         model.AgentRunStatusWaitingApproval,
		CreateAt:       2000,
	})
	require.NoError(t, err)

	r3, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th1.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusCompleted,
		CreateAt:      3000,
	})
	require.NoError(t, err)

	// Run on env2 should remain unaffected by env1 operations
	rOther, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th2.Id,
		DriverKind:    model.AgentDriverClaude,
		Status:        model.AgentRunStatusRunning,
		CreateAt:      4000,
	})
	require.NoError(t, err)

	gotByID, err := hs.GetRun(rctx, r1.Id)
	require.NoError(t, err)
	assert.Equal(t, r1.Id, gotByID.Id)

	gotByResp, err := hs.GetRunByResponsePostID(rctx, respPost1)
	require.NoError(t, err)
	assert.Equal(t, r1.Id, gotByResp.Id)

	runs, err := hs.ListRunsByThread(rctx, th1.Id, 0)
	require.NoError(t, err)
	require.Len(t, runs, 3)
	assert.Equal(t, []string{r1.Id, r2.Id, r3.Id}, []string{runs[0].Id, runs[1].Id, runs[2].Id})

	limited, err := hs.ListRunsByThread(rctx, th1.Id, 2)
	require.NoError(t, err)
	require.Len(t, limited, 2)

	// UpdateRunStatus: queued -> running sets StartedAt & NativeTurnId
	require.NoError(t, hs.UpdateRunStatus(rctx, r1.Id, model.AgentRunStatusRunning, "turn-native-1", "", "", nil, 0))
	r1Running, err := hs.GetRun(rctx, r1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, r1Running.Status)
	assert.Equal(t, "turn-native-1", r1Running.NativeTurnId)
	assert.Greater(t, r1Running.StartedAt, int64(0))

	// CountActiveRunsByEnv counts r1 (running) and r2 (waiting_approval), excludes r3 (completed)
	activeCount, err := hs.CountActiveRunsByEnv(rctx, env1)
	require.NoError(t, err)
	assert.Equal(t, int64(2), activeCount)

	// InterruptAllActiveRuns interrupts r1 & r2 on env1 only
	interruptedAt := model.GetMillis()
	interrupted, err := hs.InterruptAllActiveRuns(rctx, env1, "runner_disconnected", "Runner connection lost", interruptedAt)
	require.NoError(t, err)
	assert.Equal(t, int64(2), interrupted)

	activeAfter, err := hs.CountActiveRunsByEnv(rctx, env1)
	require.NoError(t, err)
	assert.Equal(t, int64(0), activeAfter)

	r1After, err := hs.GetRun(rctx, r1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, r1After.Status)
	assert.Equal(t, "runner_disconnected", r1After.ErrorCode)
	assert.Equal(t, interruptedAt, r1After.CompletedAt)

	// Reopening a terminal run must fail with ErrConflict without mutating status or completedat (Item #4)
	err = hs.UpdateRunStatus(rctx, r1.Id, model.AgentRunStatusRunning, "late-turn-id", "", "", nil, 0)
	var conflictErr *store.ErrConflict
	require.ErrorAs(t, err, &conflictErr)
	r1StillInterrupted, err := hs.GetRun(rctx, r1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, r1StillInterrupted.Status)
	assert.Equal(t, interruptedAt, r1StillInterrupted.CompletedAt)
	assert.Equal(t, "turn-native-1", r1StillInterrupted.NativeTurnId)

	// r3 stays completed; rOther on env2 stays running
	r3After, err := hs.GetRun(rctx, r3.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusCompleted, r3After.Status)

	rOtherAfter, err := hs.GetRun(rctx, rOther.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, rOtherAfter.Status)

	// UpdateRunStatus with usage
	usage := &model.AgentTokenUsage{InputTokens: 100, OutputTokens: 50, TotalTokens: 150}
	doneAt := model.GetMillis()
	require.NoError(t, hs.UpdateRunStatus(rctx, rOther.Id, model.AgentRunStatusCompleted, "", "", "", usage, doneAt))
	rOtherDone, err := hs.GetRun(rctx, rOther.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusCompleted, rOtherDone.Status)
	assert.Equal(t, int64(150), rOtherDone.Usage.TotalTokens)
	assert.Equal(t, doneAt, rOtherDone.CompletedAt)

	// InterruptAllActiveRuns rejects oversized errorCode before writing to DB
	var invErr *store.ErrInvalidInput
	_, err = hs.InterruptAllActiveRuns(rctx, env1, strings.Repeat("e", model.AgentRunErrorCodeMaxRunes+1), "too long", model.GetMillis())
	require.ErrorAs(t, err, &invErr)

	// SaveRun on a deleted thread is rejected with ErrNotFound (coordinates with DeleteThread)
	require.NoError(t, hs.DeleteThread(rctx, th1.Id, model.GetMillis()))
	var nfErr *store.ErrNotFound
	_, err = hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th1.Id,
		DriverKind:    model.AgentDriverClaude,
		Status:        model.AgentRunStatusQueued,
	})
	require.ErrorAs(t, err, &nfErr)
}

func testAgentHarnessTurnItems(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	runID := model.NewId()

	// Insert item with nativeitemid
	i1, err := hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        runID,
		Ordinal:      2,
		NativeItemId: "call_abc",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusRunning,
		Title:        "Running tests",
		Payload:      json.RawMessage(`{"cmd":"go test"}`),
	})
	require.NoError(t, err)

	// Insert item without nativeitemid at earlier ordinal
	i0, err := hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:   runID,
		Ordinal: 1,
		Kind:    model.AgentTurnItemKindReasoning,
		Status:  model.AgentTurnItemStatusCompleted,
		Title:   "Thinking",
		Payload: json.RawMessage(`{"summary":"checking store layer"}`),
	})
	require.NoError(t, err)

	// Upsert again with same (runid, nativeitemid) and DIFFERENT id -> updates existing row, preserves ID & CreateAt
	i1Updated, err := hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        runID,
		Ordinal:      2,
		NativeItemId: "call_abc",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Tests passed",
		Payload:      json.RawMessage(`{"cmd":"go test","exit_code":0}`),
	})
	require.NoError(t, err)
	assert.Equal(t, i1.Id, i1Updated.Id)
	assert.Equal(t, i1.CreateAt, i1Updated.CreateAt)

	// Upsert i0 by its explicit ID (nativeitemid == "")
	i0.Title = "Thinking done"
	i0Updated, err := hs.UpsertTurnItem(rctx, i0)
	require.NoError(t, err)
	assert.Equal(t, i0.Id, i0Updated.Id)

	// Same-run item initially inserted without NativeItemId can acquire its first NativeItemId
	i0WithNative, err := hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		Id:           i0.Id,
		RunId:        runID,
		Ordinal:      1,
		NativeItemId: "reasoning_native_1",
		Kind:         model.AgentTurnItemKindReasoning,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Thinking done",
		Payload:      json.RawMessage(`{"summary":"acquired native id"}`),
	})
	require.NoError(t, err)
	assert.Equal(t, i0.Id, i0WithNative.Id)
	assert.Equal(t, "reasoning_native_1", i0WithNative.NativeItemId)

	items, err := hs.ListTurnItemsByRun(rctx, runID)
	require.NoError(t, err)
	require.Len(t, items, 2)
	assert.Equal(t, i0.Id, items[0].Id)
	assert.Equal(t, "Thinking done", items[0].Title)
	assert.Equal(t, i1.Id, items[1].Id)
	assert.Equal(t, model.AgentTurnItemStatusCompleted, items[1].Status)
	assert.JSONEq(t, `{"cmd":"go test","exit_code":0}`, string(items[1].Payload))

	// Upserting by explicit ID with empty NativeItemId on SAME run preserves existing NativeItemId (Item #1)
	i1SameRunEmptyNative, err := hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		Id:      i1.Id,
		RunId:   runID,
		Ordinal: 2,
		Kind:    model.AgentTurnItemKindToolCall,
		Status:  model.AgentTurnItemStatusCompleted,
		Title:   "Tests passed (preserved native id)",
	})
	require.NoError(t, err)
	assert.Equal(t, "call_abc", i1SameRunEmptyNative.NativeItemId)

	// Cross-run UpsertTurnItem with colliding explicit ID must fail with ErrConflict and leave original untouched (Item #1)
	otherRunID := model.NewId()
	var conflictErr *store.ErrConflict
	_, err = hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		Id:      i0.Id,
		RunId:   otherRunID,
		Ordinal: 1,
		Kind:    model.AgentTurnItemKindText,
		Title:   "Hijack attempt",
	})
	require.ErrorAs(t, err, &conflictErr)

	_, err = hs.UpsertTurnItem(rctx, &model.AgentTurnItem{
		Id:           i1.Id,
		RunId:        otherRunID,
		Ordinal:      1,
		NativeItemId: "other_native_id",
		Kind:         model.AgentTurnItemKindText,
		Title:        "Hijack attempt with native id",
	})
	require.ErrorAs(t, err, &conflictErr)

	itemsStillIntact, err := hs.ListTurnItemsByRun(rctx, runID)
	require.NoError(t, err)
	require.Len(t, itemsStillIntact, 2)
	assert.Equal(t, "Thinking done", itemsStillIntact[0].Title)
	assert.Equal(t, "call_abc", itemsStillIntact[1].NativeItemId)
}

func testAgentHarnessRuntimeRequests(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	envReq1, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "RuntimeReq Test Env 1",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	envReq2, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "RuntimeReq Test Env 2",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	env1 := envReq1.Id
	env2 := envReq2.Id

	th1, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   model.NewId(),
		EnvironmentId: env1,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverClaude,
	})
	require.NoError(t, err)

	th2, err := hs.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   model.NewId(),
		EnvironmentId: env2,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run1ID := model.NewId()
	run2ID := model.NewId()

	req1, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "toolu_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"tool":"bash","command":"rm -rf tmp"}`),
		CreateAt:        1000,
	})
	require.NoError(t, err)

	// Replayed request.opened with same (run_id, native_request_id) is idempotent and returns existing row (Item #10)
	req1Replay, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "toolu_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"tool":"bash","command":"rm -rf tmp"}`),
		CreateAt:        1500,
	})
	require.NoError(t, err)
	assert.Equal(t, req1.Id, req1Replay.Id)
	assert.Equal(t, req1.CreateAt, req1Replay.CreateAt)

	req2, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "toolu_2",
		Kind:            model.AgentRuntimeRequestKindUserInput,
		Payload:         json.RawMessage(`{"question":"Which branch?"}`),
		CreateAt:        2000,
	})
	require.NoError(t, err)

	reqOtherEnv, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:         run2ID,
		AgentThreadId: th2.Id,
		Kind:          model.AgentRuntimeRequestKindPlanReview,
		Payload:       json.RawMessage(`{"plan":"step 1"}`),
		CreateAt:      3000,
	})
	require.NoError(t, err)

	got, err := hs.GetRuntimeRequest(rctx, req1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, got.Status)

	pending, err := hs.ListPendingRequestsByThread(rctx, th1.Id)
	require.NoError(t, err)
	require.Len(t, pending, 2)
	assert.Equal(t, []string{req1.Id, req2.Id}, []string{pending[0].Id, pending[1].Id})

	byRun, err := hs.ListRequestsByRun(rctx, run1ID)
	require.NoError(t, err)
	require.Len(t, byRun, 2)

	// Resolve req1
	resolvedAt := model.GetMillis()
	require.NoError(t, hs.ResolveRuntimeRequest(rctx, req1.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"allow":true}`), resolvedAt))

	req1After, err := hs.GetRuntimeRequest(rctx, req1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, req1After.Status)
	assert.JSONEq(t, `{"allow":true}`, string(req1After.Response))
	assert.Equal(t, resolvedAt, req1After.ResolvedAt)

	// Re-resolving an already-resolved request returns ErrConflict
	err = hs.ResolveRuntimeRequest(rctx, req1.Id, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{}`), model.GetMillis())
	var conflictErr *store.ErrConflict
	require.True(t, errors.As(err, &conflictErr), "expected ErrConflict on double-resolve, got: %v", err)

	// Resolving non-existent request returns ErrNotFound
	err = hs.ResolveRuntimeRequest(rctx, model.NewId(), model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{}`), model.GetMillis())
	var nfErr *store.ErrNotFound
	require.True(t, errors.As(err, &nfErr), "expected ErrNotFound for unknown request, got: %v", err)

	// Pending list now only has req2
	pendingAfterResolve, err := hs.ListPendingRequestsByThread(rctx, th1.Id)
	require.NoError(t, err)
	require.Len(t, pendingAfterResolve, 1)
	assert.Equal(t, req2.Id, pendingAfterResolve[0].Id)

	// ResolveRuntimeRequestIfEnvNodeMatches fences on connectednodeid and RevertRuntimeRequestToPending resets cleanly.
	envOwnerNode := "node-owner-" + model.NewId()[:6]
	require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env1, model.AgentEnvStatusReady, envOwnerNode, model.GetMillis()))
	reqFenced, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "nat_fenced",
		Kind:            model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	claim1Token := model.NewId()
	claimedWrong, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, reqFenced.Id, env1, "other-node", true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`), claim1Token, model.GetMillis())
	require.NoError(t, err)
	assert.False(t, claimedWrong, "wrong connectednodeid must not claim pending request")

	fencedResolvedAt := model.GetMillis()
	claimedRight, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, reqFenced.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`), claim1Token, fencedResolvedAt)
	require.NoError(t, err)
	assert.True(t, claimedRight, "matching connectednodeid must atomically claim pending request")

	// External GetRuntimeRequest strips internal __bm_delivery metadata from Response while exposing DeliveryState.
	loadedClaim1, err := hs.GetRuntimeRequest(rctx, reqFenced.Id)
	require.NoError(t, err)
	assert.JSONEq(t, `{"decision":"acceptForSession"}`, string(loadedClaim1.Response))
	assert.Equal(t, model.RuntimeRequestDeliveryPending, loadedClaim1.DeliveryState)
	assert.Equal(t, claim1Token, loadedClaim1.DeliveryClaimToken)

	// Reverting with wrong resolvedAt or wrong claimToken is a no-op; reverting with exact status+resolvedAt+claimToken restores pending!
	revertedWrong, err := hs.RevertRuntimeRequestToPending(rctx, reqFenced.Id, model.AgentRuntimeRequestStatusApproved, fencedResolvedAt+1, claim1Token)
	require.NoError(t, err)
	assert.False(t, revertedWrong)
	revertedWrongTok, err := hs.RevertRuntimeRequestToPending(rctx, reqFenced.Id, model.AgentRuntimeRequestStatusApproved, fencedResolvedAt, "wrong-tok")
	require.NoError(t, err)
	assert.False(t, revertedWrongTok)

	revertedRight, err := hs.RevertRuntimeRequestToPending(rctx, reqFenced.Id, model.AgentRuntimeRequestStatusApproved, fencedResolvedAt, claim1Token)
	require.NoError(t, err)
	assert.True(t, revertedRight)

	reqFencedAfter, err := hs.GetRuntimeRequest(rctx, reqFenced.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, reqFencedAfter.Status)
	assert.Equal(t, int64(0), reqFencedAfter.ResolvedAt)
	assert.Empty(t, reqFencedAfter.DeliveryState)

	// Critical Finding 1 (same-millisecond ABA): re-claim in the EXACT SAME millisecond fencedResolvedAt
	// with the same status (approved) but a DIFFERENT payload ("accept" vs "acceptForSession").
	// A stale replay attempt carrying claim1Token + "acceptForSession" MUST match 0 rows!
	claim2Token := model.NewId()
	claimed2, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, reqFenced.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), claim2Token, fencedResolvedAt)
	require.NoError(t, err)
	assert.True(t, claimed2)

	staleABAReplay, err := hs.ClaimResolvedRuntimeRequestReplay(rctx, reqFenced.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`), fencedResolvedAt, claim1Token, model.NewId(), fencedResolvedAt+10)
	require.NoError(t, err)
	assert.False(t, staleABAReplay, "same-ms ABA with stale acceptForSession payload/token must NOT match")

	stalePayloadReplay, err := hs.ClaimResolvedRuntimeRequestReplay(rctx, reqFenced.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`), fencedResolvedAt, claim2Token, model.NewId(), fencedResolvedAt+10)
	require.NoError(t, err)
	assert.False(t, stalePayloadReplay, "mismatched response payload must NOT match even with current claimToken")

	replayWrongNode, err := hs.ClaimResolvedRuntimeRequestReplay(rctx, reqFenced.Id, env1, "other-node", true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), fencedResolvedAt, claim2Token, model.NewId(), fencedResolvedAt+10)
	require.NoError(t, err)
	assert.False(t, replayWrongNode)

	replayToken := model.NewId()
	replayClaimed, err := hs.ClaimResolvedRuntimeRequestReplay(rctx, reqFenced.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), fencedResolvedAt, claim2Token, replayToken, fencedResolvedAt+10)
	require.NoError(t, err)
	assert.True(t, replayClaimed)

	// Stale rollback after replay_claimed must match 0 rows!
	staleRevertAfterReplay, err := hs.RevertRuntimeRequestToPending(rctx, reqFenced.Id, model.AgentRuntimeRequestStatusApproved, fencedResolvedAt, claim2Token)
	require.NoError(t, err)
	assert.False(t, staleRevertAfterReplay, "stale rollback must match 0 rows after replay advanced state")

	// MarkRuntimeRequestDelivered strips __bm_delivery cleanly and marks the request delivered.
	markedDelivered, err := hs.MarkRuntimeRequestDelivered(rctx, reqFenced.Id, model.AgentRuntimeRequestStatusApproved, replayToken)
	require.NoError(t, err)
	assert.True(t, markedDelivered)

	loadedDelivered, err := hs.GetRuntimeRequest(rctx, reqFenced.Id)
	require.NoError(t, err)
	assert.JSONEq(t, `{"decision":"accept"}`, string(loadedDelivered.Response))
	assert.True(t, loadedDelivered.IsDelivered())
	assert.False(t, loadedDelivered.IsDeliveryPending())

	// Verify InterruptRunIfEnvNodeMatches fences on connectednodeid (via FOR UPDATE against MVCC
	// snapshot races!) and atomically expires pending requests in the same transaction.
	fencedRun, err := hs.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th1.Id,
		DriverKind:     model.AgentDriverCodex,
		Model:          "gpt-5",
		Status:         model.AgentRunStatusQueued,
		TriggerPostId:  model.NewId(),
		ResponsePostId: model.NewId(),
	})
	require.NoError(t, err)
	require.NoError(t, hs.UpdateRunStatus(rctx, fencedRun.Id, model.AgentRunStatusRunning, "", "", "", nil, 0))
	fencedRunPendingReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           fencedRun.Id,
		AgentThreadId:   th1.Id,
		NativeRequestId: "nat_fenced_run_pending",
		Kind:            model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	// Major Finding 2 (Postgres MVCC FOR UPDATE proof): hold a FOR UPDATE lock on agentenvironments
	// in an overlapping transaction while updating connectednodeid -> "pod-new", launch
	// InterruptRunIfEnvNodeMatches expecting envOwnerNode concurrently, then commit the ownership
	// transfer; InterruptRunIfEnvNodeMatches MUST see "pod-new" and return false (0 rows)!
	if rawDB := ss.GetInternalMasterDB(); rawDB != nil {
		tx, txErr := rawDB.Begin()
		require.NoError(t, txErr)
		defer func() { _ = tx.Rollback() }()
		var holderPID int
		require.NoError(t, tx.QueryRow("SELECT pg_backend_pid()").Scan(&holderPID))
		var lockedNode string
		require.NoError(t, tx.QueryRow("SELECT connectednodeid FROM agentenvironments WHERE id = $1 FOR UPDATE", env1).Scan(&lockedNode))
		require.Equal(t, envOwnerNode, lockedNode)

		intResCh := make(chan struct {
			ok  bool
			err error
		}, 1)
		go func() {
			ok, iErr := hs.InterruptRunIfEnvNodeMatches(rctx, fencedRun.Id, env1, envOwnerNode, true, "runner_disconnected", "lost", model.GetMillis())
			intResCh <- struct {
				ok  bool
				err error
			}{ok: ok, err: iErr}
		}()

		// Poll pg_blocking_pids(pid) until our exact holding transaction backend PID is
		// deterministically blocking the concurrent InterruptRunIfEnvNodeMatches query.
		require.Eventually(t, func() bool {
			var waiters int
			qErr := rawDB.QueryRow(`
				SELECT COUNT(*)
				FROM pg_stat_activity
				WHERE $1 = ANY(pg_blocking_pids(pid))
			`, holderPID).Scan(&waiters)
			return qErr == nil && waiters > 0
		}, 3*time.Second, 5*time.Millisecond, "expected concurrent InterruptRunIfEnvNodeMatches to be blocked by our FOR UPDATE backend PID")
		_, updErr := tx.Exec("UPDATE agentenvironments SET connectednodeid = $1 WHERE id = $2", "pod-new", env1)
		require.NoError(t, updErr)
		require.NoError(t, tx.Commit())

		res := <-intResCh
		require.NoError(t, res.err)
		assert.False(t, res.ok, "FOR UPDATE ownership check must observe committed handoff to pod-new instead of stale MVCC snapshot")

		stillRunning, gErr := hs.GetRun(rctx, fencedRun.Id)
		require.NoError(t, gErr)
		assert.Equal(t, model.AgentRunStatusRunning, stillRunning.Status)

		// Restore envOwnerNode for the remaining assertions below.
		require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env1, model.AgentEnvStatusReady, envOwnerNode, model.GetMillis()))
	}

	intWrongNode, err := hs.InterruptRunIfEnvNodeMatches(rctx, fencedRun.Id, env1, "other-node", true, "runner_disconnected_post_pending", "lost", model.GetMillis())
	require.NoError(t, err)
	assert.False(t, intWrongNode)
	intRightNode, err := hs.InterruptRunIfEnvNodeMatches(rctx, fencedRun.Id, env1, envOwnerNode, true, "runner_disconnected_post_pending", "lost", model.GetMillis())
	require.NoError(t, err)
	assert.True(t, intRightNode)
	// Pending request on fencedRun MUST have been atomically expired in the same transaction!
	expiredInTx, err := hs.GetRuntimeRequest(rctx, fencedRunPendingReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, expiredInTx.Status)
	intAlreadyTerminal, err := hs.InterruptRunIfEnvNodeMatches(rctx, fencedRun.Id, env1, envOwnerNode, true, "runner_disconnected_post_pending", "lost", model.GetMillis())
	require.NoError(t, err)
	assert.False(t, intAlreadyTerminal)

	// Durable orphan post repair query, cursor pagination, and CAS transition (Major #7).
	pendingPostRuns, err := hs.ListRunsPendingPostFinalization(rctx, "runner_disconnected_post_pending", 0, "", 50)
	require.NoError(t, err)
	var foundPendingPost bool
	for _, r := range pendingPostRuns {
		if r.Id == fencedRun.Id {
			foundPendingPost = true
			break
		}
	}
	assert.True(t, foundPendingPost, "ListRunsPendingPostFinalization must find orphan run with pending post error code")
	// Advancing cursor past fencedRun excludes fencedRun (no starvation on failing head rows).
	fencedRow, err := hs.GetRun(rctx, fencedRun.Id)
	require.NoError(t, err)
	afterCursorRuns, err := hs.ListRunsPendingPostFinalization(rctx, "runner_disconnected_post_pending", fencedRow.CompletedAt, fencedRow.Id, 50)
	require.NoError(t, err)
	for _, r := range afterCursorRuns {
		assert.NotEqual(t, fencedRun.Id, r.Id, "cursor-paginated query must skip runs at or before cursor")
	}
	finalizedPost, err := hs.FinalizeOrphanPostPersisted(rctx, fencedRun.Id, "runner_disconnected_post_pending", "runner_disconnected")
	require.NoError(t, err)
	assert.True(t, finalizedPost)
	finalizedPostAgain, err := hs.FinalizeOrphanPostPersisted(rctx, fencedRun.Id, "runner_disconnected_post_pending", "runner_disconnected")
	require.NoError(t, err)
	assert.False(t, finalizedPostAgain, "second FinalizeOrphanPostPersisted must CAS-miss cleanly")
	fencedRunFinal, err := hs.GetRun(rctx, fencedRun.Id)
	require.NoError(t, err)
	assert.Equal(t, "runner_disconnected", fencedRunFinal.ErrorCode)

	// ConfirmRuntimeRequestDeliveryFenced (Major #1): verifies ownership + token under FOR UPDATE
	// AND passes a bounded writeCtx derived from txCtx with reserved confirmation headroom.
	fencedReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "toolu_fenced_confirm",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"tool":"bash"}`),
	})
	require.NoError(t, err)
	fencedTok := model.NewId()
	okClaim, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, fencedReq.Id, env1, envOwnerNode, true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`), fencedTok, model.GetMillis())
	require.NoError(t, err)
	require.True(t, okClaim)
	deliverCalls := 0
	wrongOwnerRes, err := hs.ConfirmRuntimeRequestDeliveryFenced(rctx, model.ConfirmRuntimeRequestDeliveryOptions{
		EnvID:              env1,
		ExpectedNodeID:     "other-node",
		RequireNodeMatch:   true,
		ThreadID:           th1.Id,
		RunID:              run1ID,
		RequestID:          fencedReq.Id,
		ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
		ExpectedClaimToken: fencedTok,
	}, func(_ context.Context) error {
		deliverCalls++
		return nil
	})
	require.NoError(t, err)
	assert.False(t, wrongOwnerRes.Confirmed)
	assert.Equal(t, 0, deliverCalls, "ConfirmRuntimeRequestDeliveryFenced must not invoke deliverFn when ownership does not match")
	// Tight parent context (< 750ms -> remaining write budget < 250ms after 500ms headroom) MUST
	// abort cleanly BEFORE invoking deliverFn!
	tightCtx, tightCancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer tightCancel()
	tightRes, tightErr := hs.ConfirmRuntimeRequestDeliveryFenced(rctx.WithContext(tightCtx), model.ConfirmRuntimeRequestDeliveryOptions{
		EnvID:              env1,
		ExpectedNodeID:     envOwnerNode,
		RequireNodeMatch:   true,
		ThreadID:           th1.Id,
		RunID:              run1ID,
		RequestID:          fencedReq.Id,
		ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
		ExpectedClaimToken: fencedTok,
	}, func(_ context.Context) error {
		deliverCalls++
		return nil
	})
	assert.ErrorIs(t, tightErr, context.DeadlineExceeded)
	assert.Nil(t, tightRes)
	assert.Equal(t, 0, deliverCalls, "tight tx budget without confirmation headroom must abort before invoking deliverFn")

	var gotWriteDeadline time.Time
	var hasWriteDeadline bool
	rightOwnerRes, err := hs.ConfirmRuntimeRequestDeliveryFenced(rctx, model.ConfirmRuntimeRequestDeliveryOptions{
		EnvID:              env1,
		ExpectedNodeID:     envOwnerNode,
		RequireNodeMatch:   true,
		ThreadID:           th1.Id,
		RunID:              run1ID,
		RequestID:          fencedReq.Id,
		ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
		ExpectedClaimToken: fencedTok,
	}, func(writeCtx context.Context) error {
		deliverCalls++
		gotWriteDeadline, hasWriteDeadline = writeCtx.Deadline()
		return nil
	})
	require.NoError(t, err)
	assert.True(t, rightOwnerRes.Confirmed)
	assert.Equal(t, 1, deliverCalls)
	assert.True(t, hasWriteDeadline && time.Until(gotWriteDeadline) > 0 && time.Until(gotWriteDeadline) <= 2100*time.Millisecond,
		"deliverFn writeCtx must carry a bounded write deadline")
	fencedReqAfter, err := hs.GetRuntimeRequest(rctx, fencedReq.Id)
	require.NoError(t, err)
	assert.True(t, fencedReqAfter.IsDelivered())

	// ExpireAllPendingRequests expires req2 on env1, leaves req1 (approved) and reqOtherEnv (env2) intact
	expiredAt := model.GetMillis()
	expiredCount, err := hs.ExpireAllPendingRequests(rctx, env1, expiredAt)
	require.NoError(t, err)
	assert.Equal(t, int64(1), expiredCount)

	req2After, err := hs.GetRuntimeRequest(rctx, req2.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, req2After.Status)
	assert.Equal(t, expiredAt, req2After.ResolvedAt)

	reqOtherAfter, err := hs.GetRuntimeRequest(rctx, reqOtherEnv.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, reqOtherAfter.Status)

	// SaveRuntimeRequest on a deleted thread is rejected with ErrNotFound (coordinates with DeleteThread)
	require.NoError(t, hs.DeleteThread(rctx, th1.Id, model.GetMillis()))
	_, err = hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run1ID,
		AgentThreadId:   th1.Id,
		NativeRequestId: "toolu_after_delete",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"tool":"bash"}`),
	})
	require.ErrorAs(t, err, &nfErr)
}

func testAgentHarnessSchedules(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	userA := model.NewId()
	userB := model.NewId()
	botID := model.NewId()
	now := model.GetMillis()

	// Save due schedule for userA.
	schedA, err := hs.SaveSchedule(rctx, &model.AgentSchedule{
		UserId:      userA,
		BotUserId:   botID,
		Title:       "Morning digest",
		Prompt:      "Summarize overnight alerts",
		CronExpr:    "0 9 * * *",
		NextRunAt:   now - 1000,
		Driver:      model.AgentDriverCodex,
		RuntimeMode: model.AgentRuntimeModeAuto,
		Enabled:     true,
	})
	require.NoError(t, err)
	require.NotEmpty(t, schedA.Id)

	// Save future schedule for userB.
	schedB, err := hs.SaveSchedule(rctx, &model.AgentSchedule{
		UserId:          userB,
		BotUserId:       botID,
		Title:           "Hourly check",
		Prompt:          "Check CI status",
		IntervalSeconds: 3600,
		NextRunAt:       now + 3600_000,
		Enabled:         true,
	})
	require.NoError(t, err)

	gotA, err := hs.GetSchedule(rctx, schedA.Id)
	require.NoError(t, err)
	assert.Equal(t, schedA.Prompt, gotA.Prompt)

	listA, err := hs.ListSchedulesByUser(rctx, userA)
	require.NoError(t, err)
	require.Len(t, listA, 1)
	assert.Equal(t, schedA.Id, listA[0].Id)

	cntA, err := hs.CountSchedulesByUser(rctx, userA)
	require.NoError(t, err)
	assert.Equal(t, int64(1), cntA)

	// ListDueSchedules returns only due enabled schedules (schedA, not schedB).
	due, err := hs.ListDueSchedules(rctx, now, 50)
	require.NoError(t, err)
	foundA, foundB := false, false
	for _, s := range due {
		if s.Id == schedA.Id {
			foundA = true
		}
		if s.Id == schedB.Id {
			foundB = true
		}
	}
	assert.True(t, foundA)
	assert.False(t, foundB)

	// Atomic ClaimDueSchedule: first node wins, second node gets claimed=false!
	nextFire := now + 86400_000
	claimed1, err := hs.ClaimDueSchedule(rctx, schedA.Id, schedA.NextRunAt, nextFire, now)
	require.NoError(t, err)
	assert.True(t, claimed1)

	claimed2, err := hs.ClaimDueSchedule(rctx, schedA.Id, schedA.NextRunAt, nextFire, now)
	require.NoError(t, err)
	assert.False(t, claimed2, "second concurrent claim with stale expectedNextRunAt must fail")

	// Record run result.
	runID := model.NewId()
	require.NoError(t, hs.RecordScheduleRunResult(rctx, schedA.Id, now+50, runID, ""))
	afterRec, err := hs.GetSchedule(rctx, schedA.Id)
	require.NoError(t, err)
	assert.Equal(t, runID, afterRec.LastRunId)
	assert.Equal(t, nextFire, afterRec.NextRunAt)

	// Update schedule.
	afterRec.Title = "Updated digest"
	afterRec.Enabled = false
	updated, err := hs.UpdateSchedule(rctx, afterRec)
	require.NoError(t, err)
	assert.Equal(t, "Updated digest", updated.Title)
	assert.False(t, updated.Enabled)

	// Soft-delete schedule -> GetSchedule returns ErrNotFound and count drops to 0.
	require.NoError(t, hs.DeleteSchedule(rctx, schedA.Id, now+100))
	_, err = hs.GetSchedule(rctx, schedA.Id)
	var nf *store.ErrNotFound
	assert.ErrorAs(t, err, &nf)

	cntAfterDel, err := hs.CountSchedulesByUser(rctx, userA)
	require.NoError(t, err)
	assert.Equal(t, int64(0), cntAfterDel)
}

func testAgentHarnessProviderAuthAttempts(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()
	ownerID := model.NewId()
	sessionID := model.NewId()
	envRec, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		Name:            "Threads Test Env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   "hash_" + model.NewId(),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)
	envID := envRec.Id
	providerID := model.NewId()
	now := model.GetMillis()

	attempt1 := &model.AgentProviderAuthAttempt{
		Id:                 "auth_" + model.NewId(),
		OwnerUserId:        ownerID,
		SessionId:          sessionID,
		EnvironmentId:      envID,
		ProviderInstanceId: providerID,
		DriverKind:         model.AgentDriverCodex,
		InstanceKey:        "default",
		Method:             model.ProviderAuthMethodDeviceCode,
		ConnectedNodeId:    "pod-a",
		ConnGen:            11,
		State:              "starting",
		ExpiresAt:          now + 60_000,
		CreateAt:           now,
		UpdateAt:           now,
	}

	saved, reserved, err := hs.ReserveProviderAuthAttempt(rctx, attempt1, now, now-300_000)
	require.NoError(t, err)
	require.True(t, reserved)
	require.Equal(t, attempt1.Id, saved.Id)

	// Second active attempt for the same (env, driver, instance) must be rejected by the partial unique index.
	attemptConflict := attempt1.Clone()
	attemptConflict.Id = "auth_" + model.NewId()
	attemptConflict.ConnectedNodeId = "pod-b"
	_, reserved2, err := hs.ReserveProviderAuthAttempt(rctx, attemptConflict, now+1000, now-300_000)
	require.NoError(t, err)
	assert.False(t, reserved2)

	// Active lookup returns the attempt while non-terminal and unexpired.
	active, err := hs.GetActiveProviderAuthAttempt(rctx, ownerID, sessionID, envID, providerID, now+1000)
	require.NoError(t, err)
	assert.Equal(t, attempt1.Id, active.Id)

	// Update with encrypted challenge bytes.
	active.State = "awaiting_device_code"
	active.ChallengeCiphertext = []byte("encrypted-challenge-blob")
	active.UpdateAt = now + 2000
	updated, err := hs.UpdateProviderAuthAttempt(rctx, active)
	require.NoError(t, err)
	assert.True(t, updated)

	got, err := hs.GetProviderAuthAttempt(rctx, attempt1.Id)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_device_code", got.State)
	assert.Equal(t, []byte("encrypted-challenge-blob"), got.ChallengeCiphertext)

	// Node-fenced invalidation for a different node must not touch pod-a's attempt.
	n, err := hs.InvalidateProviderAuthAttemptsForEnv(rctx, envID, "pod-b", 11, 0, now+3000)
	require.NoError(t, err)
	assert.Equal(t, int64(0), n)

	// Node-fenced invalidation matching pod-a/gen=11 expires it and wipes ciphertext.
	n, err = hs.InvalidateProviderAuthAttemptsForEnv(rctx, envID, "pod-a", 11, 0, now+3000)
	require.NoError(t, err)
	assert.Equal(t, int64(1), n)

	expired, err := hs.GetProviderAuthAttempt(rctx, attempt1.Id)
	require.NoError(t, err)
	assert.Equal(t, "expired", expired.State)
	assert.Empty(t, expired.ChallengeCiphertext)

	// Terminal rows are immutable against late UpdateProviderAuthAttempt calls.
	expired.State = "succeeded"
	expired.UpdateAt = now + 4000
	updatedAfterTerminal, err := hs.UpdateProviderAuthAttempt(rctx, expired)
	require.NoError(t, err)
	assert.False(t, updatedAfterTerminal)

	// After terminal state, a new attempt can immediately acquire the active lock.
	attempt2 := attempt1.Clone()
	attempt2.Id = "auth_" + model.NewId()
	attempt2.ConnectedNodeId = "pod-b"
	attempt2.ConnGen = 12
	attempt2.ExpiresAt = now + 5000
	_, reserved3, err := hs.ReserveProviderAuthAttempt(rctx, attempt2, now+4000, now-300_000)
	require.NoError(t, err)
	assert.True(t, reserved3)

	// ExpireStaleProviderAuthAttempts transitions expired attempts and purges old terminal rows.
	expiredCount, err := hs.ExpireStaleProviderAuthAttempts(rctx, now+10_000, now+3500)
	require.NoError(t, err)
	assert.Equal(t, int64(1), expiredCount)

	_, err = hs.GetProviderAuthAttempt(rctx, attempt1.Id)
	var nf *store.ErrNotFound
	assert.ErrorAs(t, err, &nf, "terminal row older than retention cutoff must be purged")

	// DeleteProviderAuthAttempt removes an attempt cleanly.
	require.NoError(t, hs.DeleteProviderAuthAttempt(rctx, attempt2.Id))
	_, err = hs.GetProviderAuthAttempt(rctx, attempt2.Id)
	assert.ErrorAs(t, err, &nf)
}

// staleOwnerFixture is the per-environment work seeded for stale-owner reclaim tests.
type staleOwnerFixture struct {
	execRun   *model.AgentRun
	queuedRun *model.AgentRun
	request   *model.AgentRuntimeRequest
	attempt   *model.AgentProviderAuthAttempt
}

func testAgentHarnessStaleOwnerReclaim(t *testing.T, rctx request.CTX, ss store.Store) {
	hs := ss.AgentHarness()

	const (
		reclaimErrCode = "server_restarted"
		reclaimErrMsg  = "The server restarted while this turn was running."
		listLimit      = 10_000
	)

	// seedEnv saves an environment owned by nodeID whose updateat (= createat) and
	// lastheartbeatat are set explicitly so staleness is controlled without raw SQL.
	seedEnv := func(t *testing.T, nodeID string, updateAt, heartbeatAt int64) *model.AgentEnvironment {
		t.Helper()
		env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
			OwnerUserId:     model.NewId(),
			ProvisionerKind: model.AgentProvisionerK8s,
			Status:          model.AgentEnvStatusReady,
			ConnectedNodeId: nodeID,
			LastHeartbeatAt: heartbeatAt,
			CreateAt:        updateAt,
		})
		require.NoError(t, err)
		require.Equal(t, updateAt, env.UpdateAt)
		return env
	}

	// seedWork creates an executing run, a queued run, a pending request and an active
	// provider-auth attempt (connected through nodeID) on envID.
	seedWork := func(t *testing.T, envID, nodeID string) staleOwnerFixture {
		t.Helper()
		th, err := hs.SaveThread(rctx, &model.AgentThread{
			OwnerUserId:   model.NewId(),
			EnvironmentId: envID,
			ChannelId:     model.NewId(),
			RootPostId:    model.NewId(),
			BotUserId:     model.NewId(),
			DriverKind:    model.AgentDriverCodex,
		})
		require.NoError(t, err)
		execRun, err := hs.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id,
			DriverKind:    model.AgentDriverCodex,
			Status:        model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		queuedRun, err := hs.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id,
			DriverKind:    model.AgentDriverCodex,
			Status:        model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		req, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId:           execRun.Id,
			AgentThreadId:   th.Id,
			NativeRequestId: "req_" + model.NewId(),
			Kind:            model.AgentRuntimeRequestKindApproval,
			Payload:         json.RawMessage(`{}`),
		})
		require.NoError(t, err)
		now := model.GetMillis()
		attempt, reserved, err := hs.ReserveProviderAuthAttempt(rctx, &model.AgentProviderAuthAttempt{
			Id:                 "auth_" + model.NewId(),
			OwnerUserId:        model.NewId(),
			SessionId:          model.NewId(),
			EnvironmentId:      envID,
			ProviderInstanceId: model.NewId(),
			DriverKind:         model.AgentDriverCodex,
			InstanceKey:        "key-" + model.NewId(),
			Method:             model.ProviderAuthMethodDeviceCode,
			ConnectedNodeId:    nodeID,
			ConnGen:            7,
			State:              "starting",
			ExpiresAt:          now + 600_000,
			CreateAt:           now,
			UpdateAt:           now,
		}, now, now-300_000)
		require.NoError(t, err)
		require.True(t, reserved)
		return staleOwnerFixture{execRun: execRun, queuedRun: queuedRun, request: req, attempt: attempt}
	}

	assertWorkUntouched := func(t *testing.T, f staleOwnerFixture) {
		t.Helper()
		execRun, err := hs.GetRun(rctx, f.execRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, execRun.Status)
		queuedRun, err := hs.GetRun(rctx, f.queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, queuedRun.Status)
		req, err := hs.GetRuntimeRequest(rctx, f.request.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, req.Status)
		attempt, err := hs.GetProviderAuthAttempt(rctx, f.attempt.Id)
		require.NoError(t, err)
		assert.Equal(t, "starting", attempt.State)
	}

	listedIDs := func(t *testing.T, excludeNodeID string, staleBefore int64) map[string]bool {
		t.Helper()
		envs, err := hs.ListStaleOwnedEnvironments(rctx, excludeNodeID, staleBefore, listLimit)
		require.NoError(t, err)
		ids := make(map[string]bool, len(envs))
		for _, e := range envs {
			ids[e.Id] = true
		}
		return ids
	}

	t.Run("lists_only_stale_foreign_owners", func(t *testing.T) {
		now := model.GetMillis()
		staleBefore := now - 90_000
		old := now - 300_000
		ghost := seedEnv(t, "ghost", old, old)
		ghost2Fresh := seedEnv(t, "ghost2", old, now)
		self := seedEnv(t, "self", old, old)
		unowned := seedEnv(t, "", old, old)

		ids := listedIDs(t, "self", staleBefore)
		assert.True(t, ids[ghost.Id], "stale foreign owner must be listed")
		assert.False(t, ids[ghost2Fresh.Id], "fresh foreign owner must not be listed")
		assert.False(t, ids[self.Id], "excluded node must not be listed")
		assert.False(t, ids[unowned.Id], "unowned env must not be listed")

		// excludeNodeID == "" excludes nothing extra: self's stale row is listed too.
		ids = listedIDs(t, "", staleBefore)
		assert.True(t, ids[ghost.Id])
		assert.True(t, ids[self.Id])
		assert.False(t, ids[unowned.Id])

		// limit bounds the result.
		envs, err := hs.ListStaleOwnedEnvironments(rctx, "", staleBefore, 1)
		require.NoError(t, err)
		assert.Len(t, envs, 1)
	})

	t.Run("stale_by_heartbeat_but_recently_claimed_is_not_stale", func(t *testing.T) {
		// Given an old-version pod claimed E just now without stamping the heartbeat
		now := model.GetMillis()
		env := seedEnv(t, "old-pod", now, 0)
		work := seedWork(t, env.Id, "old-pod")

		// Then E is neither listed nor reclaimable
		assert.False(t, listedIDs(t, "self", now-90_000)[env.Id])
		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "old-pod", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		assertWorkUntouched(t, work)
		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "old-pod", got.ConnectedNodeId)
	})

	t.Run("reclaims_stale_env", func(t *testing.T) {
		// Given E owned by ghost with a stale heartbeat and executing/queued runs, a pending request and an active auth attempt
		now := model.GetMillis()
		old := now - 300_000
		env := seedEnv(t, "ghost", old, old)
		work := seedWork(t, env.Id, "ghost")

		// When it is reclaimed
		reclaimAt := model.GetMillis()
		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, reclaimAt, reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)

		// Then all of ghost's work is cleaned up exactly once
		require.True(t, res.Reclaimed)
		assert.Equal(t, int64(1), res.InterruptedRuns)
		assert.Equal(t, int64(1), res.ExpiredRequests)
		assert.Equal(t, int64(1), res.InvalidatedAuthAttempts)

		execRun, err := hs.GetRun(rctx, work.execRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, execRun.Status)
		assert.Equal(t, reclaimErrCode, execRun.ErrorCode)
		assert.Equal(t, reclaimErrMsg, execRun.ErrorMessage)
		assert.Equal(t, reclaimAt, execRun.CompletedAt)

		queuedRun, err := hs.GetRun(rctx, work.queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, queuedRun.Status)

		req, err := hs.GetRuntimeRequest(rctx, work.request.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusExpired, req.Status)

		attempt, err := hs.GetProviderAuthAttempt(rctx, work.attempt.Id)
		require.NoError(t, err)
		assert.Equal(t, "expired", attempt.State)

		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "", got.ConnectedNodeId)
		assert.Equal(t, model.AgentEnvStatusDegraded, got.Status)
		assert.GreaterOrEqual(t, got.UpdateAt, reclaimAt)

		// And it is no longer listed; a second reclaim is a no-op
		assert.False(t, listedIDs(t, "", now-90_000)[env.Id])
		res, err = hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
	})

	t.Run("fresh_owner_untouched", func(t *testing.T) {
		now := model.GetMillis()
		env := seedEnv(t, "ghost", now-300_000, now)
		work := seedWork(t, env.Id, "ghost")

		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		assert.Zero(t, res.InterruptedRuns)
		assert.Zero(t, res.ExpiredRequests)
		assert.Zero(t, res.InvalidatedAuthAttempts)
		assertWorkUntouched(t, work)

		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "ghost", got.ConnectedNodeId)
		assert.Equal(t, model.AgentEnvStatusReady, got.Status)
		assert.Equal(t, env.UpdateAt, got.UpdateAt)
	})

	t.Run("legacy_local", func(t *testing.T) {
		now := model.GetMillis()
		old := now - 300_000
		fresh := seedEnv(t, "local", old, now)
		freshWork := seedWork(t, fresh.Id, "local")
		stale := seedEnv(t, "local", old, old)
		staleWork := seedWork(t, stale.Id, "local")

		ids := listedIDs(t, "self", now-90_000)
		assert.False(t, ids[fresh.Id])
		assert.True(t, ids[stale.Id])

		res, err := hs.ReclaimStaleEnvironment(rctx, fresh.Id, "local", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		assertWorkUntouched(t, freshWork)

		res, err = hs.ReclaimStaleEnvironment(rctx, stale.Id, "local", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.True(t, res.Reclaimed)
		assert.Equal(t, int64(1), res.InterruptedRuns)
		run, err := hs.GetRun(rctx, staleWork.execRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, run.Status)
		got, err := hs.GetEnvironment(rctx, stale.Id)
		require.NoError(t, err)
		assert.Equal(t, "", got.ConnectedNodeId)
		assert.Equal(t, model.AgentEnvStatusDegraded, got.Status)
	})

	t.Run("reclaimed_by_other_node_after_list", func(t *testing.T) {
		// Given E stale-owned by ghost and listed by the sweeper
		now := model.GetMillis()
		staleBefore := now - 90_000
		old := now - 300_000
		env := seedEnv(t, "ghost", old, old)
		require.True(t, listedIDs(t, "self", staleBefore)[env.Id])

		// When pod B claims E before the reclaim and starts work on it
		require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusWaking, "B", model.GetMillis()))
		bWork := seedWork(t, env.Id, "B")

		// Then the reclaim for ghost touches nothing
		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", staleBefore, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		assertWorkUntouched(t, bWork)
		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "B", got.ConnectedNodeId)
		assert.Equal(t, model.AgentEnvStatusWaking, got.Status)
	})

	t.Run("owner_fence_rejects_mismatched_stale_node", func(t *testing.T) {
		// Given E is stale but owned by ghost2, not by the node the sweeper names
		now := model.GetMillis()
		old := now - 300_000
		env := seedEnv(t, "ghost2", old, old)
		work := seedWork(t, env.Id, "ghost2")

		// Then reclaiming it as ghost touches nothing
		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		assertWorkUntouched(t, work)
		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "ghost2", got.ConnectedNodeId)
	})

	t.Run("exactly_once", func(t *testing.T) {
		now := model.GetMillis()
		old := now - 300_000
		env := seedEnv(t, "ghost", old, old)
		seedWork(t, env.Id, "ghost")

		const workers = 2
		results := make([]*model.AgentEnvironmentReclaimResult, workers)
		errs := make([]error, workers)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := range workers {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				<-start
				results[i], errs[i] = hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
			}(i)
		}
		close(start)
		wg.Wait()

		reclaimed := 0
		var interrupted int64
		for i := range workers {
			require.NoError(t, errs[i])
			if results[i].Reclaimed {
				reclaimed++
			}
			interrupted += results[i].InterruptedRuns
		}
		assert.Equal(t, 1, reclaimed, "exactly one concurrent reclaim must win")
		assert.Equal(t, int64(1), interrupted)
	})

	t.Run("deleted_between_list_and_reclaim", func(t *testing.T) {
		now := model.GetMillis()
		old := now - 300_000
		env := seedEnv(t, "ghost", old, old)
		require.True(t, listedIDs(t, "self", now-90_000)[env.Id])

		require.NoError(t, hs.DeleteEnvironment(rctx, env.Id, model.GetMillis()))

		res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, model.GetMillis(), reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		require.NotNil(t, res)
		assert.False(t, res.Reclaimed)
		assert.False(t, listedIDs(t, "self", now-90_000)[env.Id])
	})

	t.Run("input_guards", func(t *testing.T) {
		now := model.GetMillis()
		res, err := hs.ReclaimStaleEnvironment(rctx, "", "ghost", now, now, reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)
		res, err = hs.ReclaimStaleEnvironment(rctx, model.NewId(), "", now, now, reclaimErrCode, reclaimErrMsg)
		require.NoError(t, err)
		assert.False(t, res.Reclaimed)

		old := now - 300_000
		env := seedEnv(t, "ghost", old, old)
		var invErr *store.ErrInvalidInput
		_, err = hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", now-90_000, now, strings.Repeat("e", model.AgentRunErrorCodeMaxRunes+1), reclaimErrMsg)
		require.ErrorAs(t, err, &invErr)
		got, err := hs.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "ghost", got.ConnectedNodeId, "invalid input must not reclaim")

		// limit <= 0 falls back to a default instead of returning nothing
		envs, err := hs.ListStaleOwnedEnvironments(rctx, "self", now-90_000, 0)
		require.NoError(t, err)
		assert.NotEmpty(t, envs)
	})
}
