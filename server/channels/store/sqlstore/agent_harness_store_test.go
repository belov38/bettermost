// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	sq "github.com/mattermost/squirrel"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
)

func TestAgentHarnessStore(t *testing.T) {
	StoreTest(t, storetest.TestAgentHarnessStore)
}

func TestAgentProviderInstanceRowUsageLimitsRoundTrip(t *testing.T) {
	// Legacy capabilities JSONB without usage_limits hydrates cleanly with nil UsageLimits.
	legacyRow := &agentProviderInstanceRow{
		Id:            model.NewId(),
		EnvironmentId: model.NewId(),
		DriverKind:    string(model.AgentDriverCodex),
		InstanceKey:   "default",
		DisplayName:   "Codex",
		Enabled:       true,
		Status:        "ready",
		AuthStatus:    string(model.AgentAuthStatusAuthenticated),
		Capabilities:  []byte(`{"supports_steer":true,"supports_interrupt":true}`),
		Models:        []byte(`[]`),
		UpdateAt:      model.GetMillis(),
	}
	legacyModel, err := legacyRow.toModel()
	require.NoError(t, err)
	assert.True(t, legacyModel.Capabilities.SupportsSteer)
	assert.Nil(t, legacyModel.UsageLimits)

	// New capabilities JSONB envelope preserves UsageLimits alongside ProviderCapabilities.
	limits := &model.ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:00:00Z",
		Windows: []model.ProviderUsageWindow{
			{
				ID:                 "gemini-5h",
				Kind:               model.ProviderUsageWindowKindSession,
				Label:              "Session",
				ModelFamily:        "Gemini",
				UsedPercent:        40,
				RemainingPercent:   60,
				ResetsAt:           "2026-12-15T15:00:00Z",
				WindowDurationMins: 300,
			},
		},
	}
	encodedCaps, err := json.Marshal(storedProviderCapabilities{
		ProviderCapabilities: model.ProviderCapabilities{SupportsSteer: true, SupportsResume: true},
		UsageLimits:          limits,
	})
	require.NoError(t, err)

	row := &agentProviderInstanceRow{
		Id:            model.NewId(),
		EnvironmentId: model.NewId(),
		DriverKind:    string(model.AgentDriverAntigravity),
		InstanceKey:   "default",
		DisplayName:   "Antigravity",
		Enabled:       true,
		Status:        "ready",
		AuthStatus:    string(model.AgentAuthStatusAuthenticated),
		Capabilities:  encodedCaps,
		Models:        []byte(`[]`),
		UpdateAt:      model.GetMillis(),
	}
	hydrated, err := row.toModel()
	require.NoError(t, err)
	assert.True(t, hydrated.Capabilities.SupportsSteer)
	assert.True(t, hydrated.Capabilities.SupportsResume)
	require.NotNil(t, hydrated.UsageLimits)
	assert.Equal(t, limits, hydrated.UsageLimits)

	// Top-level API JSON exposes usage_limits cleanly outside capabilities.
	apiJSON, err := json.Marshal(hydrated)
	require.NoError(t, err)
	var apiMap map[string]any
	require.NoError(t, json.Unmarshal(apiJSON, &apiMap))
	assert.Contains(t, apiMap, "usage_limits")
	capsMap, ok := apiMap["capabilities"].(map[string]any)
	require.True(t, ok)
	assert.NotContains(t, capsMap, "usage_limits")
}

// TestAgentHarnessStoreStaleOwnerReclaimRowLock lives in sqlstore (not storetest) because it
// needs raw transactions to interleave with ReclaimStaleEnvironment's row lock (S23/S24).
func TestAgentHarnessStoreStaleOwnerReclaimRowLock(t *testing.T) {
	const (
		blockedFor      = 200 * time.Millisecond
		completeTimeout = 10 * time.Second
	)

	StoreTestWithSqlStore(t, func(t *testing.T, rctx request.CTX, ss store.Store, s storetest.SqlStore) {
		hs := ss.AgentHarness()
		sqlStore := s.(*StoreTestWrapper).orig
		harnessSQL := &SqlAgentHarnessStore{SqlStore: sqlStore}

		seedStaleGhostEnv := func(t *testing.T, old int64) *model.AgentEnvironment {
			t.Helper()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				ProvisionerKind: model.AgentProvisionerK8s,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "ghost",
				LastHeartbeatAt: old,
				CreateAt:        old,
			})
			require.NoError(t, err)
			return env
		}

		t.Run("concurrent_claim_blocks_until_commit", func(t *testing.T) {
			// Given E stale-owned by ghost
			now := model.GetMillis()
			staleBefore := now - 90_000
			env := seedStaleGhostEnv(t, now-300_000)

			// And a transaction holding ReclaimStaleEnvironment's own fenced row lock on E
			tx, err := sqlStore.GetMaster().Begin()
			require.NoError(t, err)
			committed := false
			defer func() {
				if !committed {
					_ = tx.Rollback()
				}
			}()
			var lockedID string
			require.NoError(t, tx.GetBuilder(&lockedID, harnessSQL.staleOwnerLockQuery(env.Id, "ghost", staleBefore)))
			require.Equal(t, env.Id, lockedID)

			// When pod B's claim UPDATE arrives
			claimHeartbeat := model.GetMillis()
			claimDone := make(chan error, 1)
			go func() {
				claimDone <- hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusWaking, "B", claimHeartbeat)
			}()

			// Then it waits on the row lock
			select {
			case claimErr := <-claimDone:
				t.Fatalf("claim returned while the reclaim lock was held: err=%v", claimErr)
			case <-time.After(blockedFor):
			}

			// And proceeds once the lock holder commits, leaving E owned by B with a fresh heartbeat
			require.NoError(t, tx.Commit())
			committed = true
			select {
			case claimErr := <-claimDone:
				require.NoError(t, claimErr)
			case <-time.After(completeTimeout):
				t.Fatal("claim did not complete after the reclaim lock was released")
			}

			got, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			assert.Equal(t, "B", got.ConnectedNodeId)
			assert.Equal(t, model.AgentEnvStatusWaking, got.Status)
			assert.Equal(t, claimHeartbeat, got.LastHeartbeatAt)
		})

		t.Run("reclaim_blocks_behind_uncommitted_claim", func(t *testing.T) {
			// Given E stale-owned by ghost, with committed work of the node that is about to claim it (B)
			now := model.GetMillis()
			staleBefore := now - 90_000
			env := seedStaleGhostEnv(t, now-300_000)

			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   model.NewId(),
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			bRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			bReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId:           bRun.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "req_" + model.NewId(),
				Kind:            model.AgentRuntimeRequestKindApproval,
				Payload:         json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			bAttempt, reserved, err := hs.ReserveProviderAuthAttempt(rctx, &model.AgentProviderAuthAttempt{
				Id:                 "auth_" + model.NewId(),
				OwnerUserId:        model.NewId(),
				SessionId:          model.NewId(),
				EnvironmentId:      env.Id,
				ProviderInstanceId: model.NewId(),
				DriverKind:         model.AgentDriverCodex,
				InstanceKey:        "key-" + model.NewId(),
				Method:             model.ProviderAuthMethodDeviceCode,
				ConnectedNodeId:    "B",
				ConnGen:            1,
				State:              "starting",
				ExpiresAt:          now + 600_000,
				CreateAt:           now,
				UpdateAt:           now,
			}, now, now-300_000)
			require.NoError(t, err)
			require.True(t, reserved)

			// And pod B's claim UPDATE on E is in flight (uncommitted)
			claimAt := model.GetMillis()
			tx, err := sqlStore.GetMaster().Begin()
			require.NoError(t, err)
			committed := false
			defer func() {
				if !committed {
					_ = tx.Rollback()
				}
			}()
			_, err = tx.ExecBuilder(sqlStore.getQueryBuilder().
				Update(agentEnvironmentsTable).
				SetMap(map[string]any{
					"connectednodeid": "B",
					"lastheartbeatat": claimAt,
					"updateat":        claimAt,
				}).
				Where(sq.Eq{"id": env.Id}))
			require.NoError(t, err)

			// When the sweeper reclaims E from ghost
			type reclaimOutcome struct {
				res *model.AgentEnvironmentReclaimResult
				err error
			}
			reclaimDone := make(chan reclaimOutcome, 1)
			go func() {
				res, reclaimErr := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", staleBefore, model.GetMillis(), "server_restarted", "Server restarted")
				reclaimDone <- reclaimOutcome{res, reclaimErr}
			}()

			// Then the reclaim waits on the row lock held by the claim
			select {
			case out := <-reclaimDone:
				t.Fatalf("reclaim returned while the claim held the row lock: res=%+v err=%v", out.res, out.err)
			case <-time.After(blockedFor):
			}

			// And after the claim commits it reclaims nothing
			require.NoError(t, tx.Commit())
			committed = true
			var out reclaimOutcome
			select {
			case out = <-reclaimDone:
			case <-time.After(completeTimeout):
				t.Fatal("reclaim did not complete after the claim committed")
			}
			require.NoError(t, out.err)
			require.NotNil(t, out.res)
			assert.False(t, out.res.Reclaimed)
			assert.Zero(t, out.res.InterruptedRuns)
			assert.Zero(t, out.res.ExpiredRequests)
			assert.Zero(t, out.res.InvalidatedAuthAttempts)

			// And B's ownership, heartbeat and work are untouched
			got, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			assert.Equal(t, "B", got.ConnectedNodeId)
			assert.Equal(t, model.AgentEnvStatusReady, got.Status)
			assert.Equal(t, claimAt, got.LastHeartbeatAt)

			gotRun, err := hs.GetRun(rctx, bRun.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)
			gotReq, err := hs.GetRuntimeRequest(rctx, bReq.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status)
			gotAttempt, err := hs.GetProviderAuthAttempt(rctx, bAttempt.Id)
			require.NoError(t, err)
			assert.Equal(t, "starting", gotAttempt.State)
		})

		t.Run("reclaim_cancels_promptly_on_context_cancel", func(t *testing.T) {
			now := model.GetMillis()
			staleBefore := now - 90_000
			env := seedStaleGhostEnv(t, now-300_000)

			// Hold FOR UPDATE on the env so ReclaimStaleEnvironment blocks waiting for the lock.
			tx, err := sqlStore.GetMaster().Begin()
			require.NoError(t, err)
			defer func() { _ = tx.Rollback() }()

			var lockedID string
			require.NoError(t, tx.GetBuilder(&lockedID, harnessSQL.staleOwnerLockQuery(env.Id, "ghost", staleBefore)))

			cancelCtx, cancel := context.WithCancel(context.Background())
			defer cancel()
			reclaimCtx := rctx.WithContext(cancelCtx)

			errCh := make(chan error, 1)
			go func() {
				_, reclaimErr := hs.ReclaimStaleEnvironment(reclaimCtx, env.Id, "ghost", staleBefore, model.GetMillis(), "server_restarted", "Server restarted")
				errCh <- reclaimErr
			}()

			// Confirm reclaim is blocked on the row lock, then cancel its context.
			select {
			case reclaimErr := <-errCh:
				t.Fatalf("reclaim returned before context cancellation: %v", reclaimErr)
			case <-time.After(blockedFor):
			}

			cancelStart := time.Now()
			cancel()

			select {
			case reclaimErr := <-errCh:
				require.Error(t, reclaimErr)
				assert.Less(t, time.Since(cancelStart), 3*time.Second, "cancelled reclaim must abort promptly instead of waiting for query timeout")
			case <-time.After(completeTimeout):
				t.Fatal("reclaim did not abort after context cancellation")
			}

			// Releasing the lock leaves the stale row intact so a later sweep can still reclaim it.
			require.NoError(t, tx.Rollback())
			got, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			assert.Equal(t, "ghost", got.ConnectedNodeId)
			assert.Equal(t, model.AgentEnvStatusReady, got.Status)
		})

		t.Run("save_runtime_request_rejected_after_reclaim", func(t *testing.T) {
			now := model.GetMillis()
			staleBefore := now - 90_000
			env := seedStaleGhostEnv(t, now-300_000)

			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   model.NewId(),
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			run, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)

			// Reclaim interrupts the executing run and clears ownership.
			res, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "ghost", staleBefore, model.GetMillis(), "server_restarted", "Server restarted")
			require.NoError(t, err)
			require.True(t, res.Reclaimed)
			assert.Equal(t, int64(1), res.InterruptedRuns)

			// A delayed request.opened event from the former owner must be rejected rather than
			// leaving a pending request attached to the interrupted run.
			_, err = hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId:           run.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "late_req_" + model.NewId(),
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{}`),
			})
			var conflictErr *store.ErrConflict
			require.ErrorAs(t, err, &conflictErr)

			pending, err := hs.ListPendingRequestsByThread(rctx, th.Id)
			require.NoError(t, err)
			assert.Empty(t, pending)
		})
	})
}
