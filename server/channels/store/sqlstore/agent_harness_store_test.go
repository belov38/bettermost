// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"context"
	"encoding/json"
	"errors"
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

		t.Run("confirm_delivery_fence_survives_caller_cancel_during_write", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Cancel Fence Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				LastHeartbeatAt: now,
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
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
				Status:        model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId:           run.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "nat_cancel_fence",
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok := model.NewId()
			claimed, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(
				rctx, req.Id, env.Id, "pod-a", true,
				model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok, now,
			)
			require.NoError(t, err)
			require.True(t, claimed)

			callerCtx, callerCancel := context.WithCancel(context.Background())
			defer callerCancel()

			inDeliver := make(chan struct{})
			releaseDeliver := make(chan struct{})
			confirmDone := make(chan struct {
				confirmed bool
				err       error
			}, 1)
			go func() {
				res, cErr := hs.ConfirmRuntimeRequestDeliveryFenced(
					rctx.WithContext(callerCtx),
					model.ConfirmRuntimeRequestDeliveryOptions{
						EnvID:              env.Id,
						ExpectedNodeID:     "pod-a",
						RequireNodeMatch:   true,
						ThreadID:           th.Id,
						RunID:              run.Id,
						RequestID:          req.Id,
						ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
						ExpectedClaimToken: tok,
						ResolvedAt:         now,
					},
					func(writeCtx context.Context) error {
						close(inDeliver)
						// Caller cancels mid-write: writeCtx observes cancellation, while deliverFn
						// waits for the simulated in-progress socket write to finish before returning.
						<-writeCtx.Done()
						<-releaseDeliver
						return nil
					},
				)
				confirmDone <- struct {
					confirmed bool
					err       error
				}{confirmed: res != nil && res.Confirmed, err: cErr}
			}()

			select {
			case <-inDeliver:
			case <-time.After(completeTimeout):
				t.Fatal("timed out waiting for deliverFn to enter")
			}

			// Cancel caller context WHILE deliverFn is mid-write!
			callerCancel()

			// Start a second Postgres connection trying to claim ownership on the same env row.
			// Because txCtx is detached from caller cancellation, the FOR UPDATE fence MUST remain
			// held until deliverFn returns!
			takeoverDone := make(chan error, 1)
			go func() {
				takeoverDone <- hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-b", model.GetMillis())
			}()

			select {
			case tkErr := <-takeoverDone:
				t.Fatalf("second connection bypassed delivery fence after caller cancellation mid-write: %v", tkErr)
			case <-time.After(blockedFor):
			}

			// Release deliverFn -> detached tx commits cleanly, then second connection unblocks!
			close(releaseDeliver)
			res := <-confirmDone
			require.NoError(t, res.err)
			assert.True(t, res.confirmed, "detached tx must confirm delivery once deliverFn succeeds")
			require.NoError(t, <-takeoverDone)

			gotReq, err := hs.GetRuntimeRequest(rctx, req.Id)
			require.NoError(t, err)
			assert.True(t, gotReq.IsDelivered())
		})

		t.Run("confirm_delivery_fence_survives_write_budget_expiry_past_timeout", func(t *testing.T) {
			// Major #7: Because BeginWithContext uses a no-deadline context, even if deliverFn
			// overruns WriteTimeout (e.g., 250ms > 100ms budget while writePump finishes/aborts
			// ws.WriteMessage), PostgreSQL NEVER asynchronously rolls back the FOR UPDATE fence
			// before deliverFn returns!
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Write Budget Fence Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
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
				Status:        model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId:           run.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "nat_overrun_fence",
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok := model.NewId()
			claimed, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(
				rctx, req.Id, env.Id, "pod-a", true,
				model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok, now,
			)
			require.NoError(t, err)
			require.True(t, claimed)

			inDeliver := make(chan struct{})
			writeExpired := make(chan struct{})
			releaseDeliver := make(chan struct{})
			confirmDone := make(chan error, 1)
			go func() {
				_, cErr := hs.ConfirmRuntimeRequestDeliveryFenced(
					rctx,
					model.ConfirmRuntimeRequestDeliveryOptions{
						EnvID:              env.Id,
						ExpectedNodeID:     "pod-a",
						RequireNodeMatch:   true,
						ThreadID:           th.Id,
						RunID:              run.Id,
						RequestID:          req.Id,
						ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
						ExpectedClaimToken: tok,
						ResolvedAt:         now,
						WriteTimeout:       100 * time.Millisecond,
					},
					func(writeCtx context.Context) error {
						close(inDeliver)
						<-writeCtx.Done()
						close(writeExpired)
						<-releaseDeliver
						return nil
					},
				)
				confirmDone <- cErr
			}()

			<-inDeliver
			// Wait until writeCtx's 100ms budget has completely expired while deliverFn is still held!
			select {
			case <-writeExpired:
			case <-time.After(completeTimeout):
				t.Fatal("writeCtx did not expire within expected budget")
			}

			takeoverDone := make(chan error, 1)
			go func() {
				takeoverDone <- hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-b", model.GetMillis())
			}()

			// Hold past 250ms (> 2.5x WriteTimeout): second connection MUST stay blocked on FOR UPDATE!
			select {
			case tkErr := <-takeoverDone:
				t.Fatalf("second connection bypassed delivery fence after write budget expired while deliverFn still held: %v", tkErr)
			case <-time.After(250 * time.Millisecond):
			}

			close(releaseDeliver)
			require.NoError(t, <-confirmDone)
			require.NoError(t, <-takeoverDone)

			gotReq, err := hs.GetRuntimeRequest(rctx, req.Id)
			require.NoError(t, err)
			assert.True(t, gotReq.IsDelivered())
			gotRun, err := hs.GetRun(rctx, run.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)
		})

		t.Run("confirm_delivery_fenced_atomic_mode_siblings_and_status", func(t *testing.T) {
			// Major #1: acceptForSession approval commits delivery clear, sibling auto-approval,
			// thread runtime_mode promotion, and run status reconciliation in ONE Postgres tx,
			// and rolls ALL of them back on error!
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Atomic Delivery Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
				RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
			})
			require.NoError(t, err)
			run, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req1, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_atom_1",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			req2, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_atom_2",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok := model.NewId()
			resp := json.RawMessage(`{"decision":"acceptForSession"}`)
			claimed, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(
				rctx, req1.Id, env.Id, "pod-a", true,
				model.AgentRuntimeRequestStatusApproved, resp, tok, now,
			)
			require.NoError(t, err)
			require.True(t, claimed)

			// 1. If deliverFn fails, NOTHING commits (sibling stays pending, mode stays ask, run stays waiting_approval).
			_, err = hs.ConfirmRuntimeRequestDeliveryFenced(
				rctx,
				model.ConfirmRuntimeRequestDeliveryOptions{
					EnvID: env.Id, ExpectedNodeID: "pod-a", RequireNodeMatch: true,
					ThreadID: th.Id, RunID: run.Id, RequestID: req1.Id,
					ExpectedStatus: model.AgentRuntimeRequestStatusApproved, ExpectedClaimToken: tok,
					PromoteThreadMode: model.AgentRuntimeModeFullAccess, PromoteResponse: resp, ResolvedAt: now,
				},
				func(context.Context) error { return errors.New("socket broken") },
			)
			require.Error(t, err)
			r2AfterFail, err := hs.GetRuntimeRequest(rctx, req2.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusPending, r2AfterFail.Status)
			thAfterFail, err := hs.GetThread(rctx, th.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeModeApprovalRequired, thAfterFail.RuntimeMode)
			runAfterFail, err := hs.GetRun(rctx, run.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfterFail.Status)

			// 2. When deliverFn succeeds, ALL four mutations commit atomically!
			res, err := hs.ConfirmRuntimeRequestDeliveryFenced(
				rctx,
				model.ConfirmRuntimeRequestDeliveryOptions{
					EnvID: env.Id, ExpectedNodeID: "pod-a", RequireNodeMatch: true,
					ThreadID: th.Id, RunID: run.Id, RequestID: req1.Id,
					ExpectedStatus: model.AgentRuntimeRequestStatusApproved, ExpectedClaimToken: tok,
					PromoteThreadMode: model.AgentRuntimeModeFullAccess, PromoteResponse: resp, ResolvedAt: now,
				},
				func(context.Context) error { return nil },
			)
			require.NoError(t, err)
			require.NotNil(t, res)
			assert.True(t, res.Confirmed)
			assert.Equal(t, model.AgentRunStatusRunning, res.DerivedRunStatus)
			assert.Len(t, res.ResolvedSiblings, 1)
			assert.Equal(t, req2.Id, res.ResolvedSiblings[0].Id)
			assert.Empty(t, res.RemainingPending)
			require.NotNil(t, res.UpdatedThread)
			assert.Equal(t, model.AgentRuntimeModeFullAccess, res.UpdatedThread.RuntimeMode)

			r1Done, err := hs.GetRuntimeRequest(rctx, req1.Id)
			require.NoError(t, err)
			assert.True(t, r1Done.IsDelivered())
			r2Done, err := hs.GetRuntimeRequest(rctx, req2.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusApproved, r2Done.Status)
			thDone, err := hs.GetThread(rctx, th.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeModeFullAccess, thDone.RuntimeMode)
			runDone, err := hs.GetRun(rctx, run.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, runDone.Status)
		})

		t.Run("save_and_expire_runtime_request_reconcile_atomic", func(t *testing.T) {
			// Major #2: SaveRuntimeRequestAndReconcileRun and ExpireRuntimeRequestAndReconcileRun
			// serialize under AgentRuns FOR UPDATE with ConfirmRuntimeRequestDeliveryFenced so a
			// replayed request.opened NEVER regresses an already-resolved run back to waiting_approval!
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Atomic Reconcile Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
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

			// Save approval -> atomically moves run to waiting_approval.
			openRes, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_rec_1",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			require.NotNil(t, openRes)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, openRes.DerivedRunStatus)

			// Save user_input sibling -> run stays waiting_approval (or waiting_input), 2 pending.
			openRes2, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_rec_2",
				Kind: model.AgentRuntimeRequestKindUserInput, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			assert.Len(t, openRes2.RemainingPending, 2)

			// Expire req1 -> atomically transitions run to waiting_input (for req2).
			exp1, err := hs.ExpireRuntimeRequestAndReconcileRun(rctx, run.Id, openRes.Request.Id, "nat_rec_1", now)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, exp1.Request.Status)
			assert.Equal(t, model.AgentRunStatusWaitingInput, exp1.DerivedRunStatus)
			assert.Len(t, exp1.RemainingPending, 1)

			// Expire req2 -> atomically transitions run back to running!
			exp2, err := hs.ExpireRuntimeRequestAndReconcileRun(rctx, run.Id, "", "nat_rec_2", now)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, exp2.Request.Status)
			assert.Equal(t, model.AgentRunStatusRunning, exp2.DerivedRunStatus)
			assert.Empty(t, exp2.RemainingPending)

			// Replaying request.opened for already-expired nat_rec_1 MUST NOT regress run to waiting_approval!
			replayRes, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_rec_1",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, replayRes.Request.Status)
			assert.Equal(t, model.AgentRunStatusRunning, replayRes.DerivedRunStatus)
			gotRun, err := hs.GetRun(rctx, run.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)
		})

		t.Run("update_run_status_from_expected_and_legacy_dispatched_suppression", func(t *testing.T) {
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "CAS & Legacy Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)

			// Expected-status CAS succeeds when status matches and rejects when already advanced.
			runProv, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusProvisioningEnvironment,
			})
			require.NoError(t, err)
			require.NoError(t, hs.UpdateRunStatus(rctx, runProv.Id, model.AgentRunStatusRunning, "", "", "", nil, 0))
			updated, err := hs.UpdateRunStatusFromExpected(rctx, runProv.Id, env.Id, "pod-a", true, model.AgentRunStatusProvisioningEnvironment, model.AgentRunStatusInterrupted, "user_stopped", "Stopped", model.GetMillis())
			require.NoError(t, err)
			assert.False(t, updated, "CAS from provisioning_environment must fail once run advanced to running")
			gotRun, err := hs.GetRun(rctx, runProv.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)

			// Ownership mismatch rejects UpdateRunStatusFromExpected even when status matches (Major #3),
			// while matching owner + terminal status atomically expires pending requests in the same tx (Major #5)!
			pendReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: runProv.Id, AgentThreadId: th.Id, NativeRequestId: "nat_cas_exp",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			updatedWrongNode, err := hs.UpdateRunStatusFromExpected(rctx, runProv.Id, env.Id, "pod-other", true, model.AgentRunStatusRunning, model.AgentRunStatusInterrupted, "user_stopped", "Stopped", model.GetMillis())
			require.NoError(t, err)
			assert.False(t, updatedWrongNode, "wrong owner node must not transition run")
			updatedOwnNode, err := hs.UpdateRunStatusFromExpected(rctx, runProv.Id, env.Id, "pod-a", true, model.AgentRunStatusRunning, model.AgentRunStatusInterrupted, "user_stopped", "Stopped", model.GetMillis())
			require.NoError(t, err)
			assert.True(t, updatedOwnNode)
			afterPendReq, err := hs.GetRuntimeRequest(rctx, pendReq.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, afterPendReq.Status,
				"terminal UpdateRunStatusFromExpected must atomically expire pending requests in the same tx")

			// Legacy __bm_dispatched error_code written in Postgres must be stripped on read (Minor #9).
			_, err = sqlStore.GetMaster().Exec(`UPDATE agentruns SET errorcode = '__bm_dispatched' WHERE id = $1`, runProv.Id)
			require.NoError(t, err)
			gotCleaned, err := hs.GetRun(rctx, runProv.Id)
			require.NoError(t, err)
			assert.Empty(t, gotCleaned.ErrorCode, "legacy __bm_dispatched error_code must never be exposed on read")
		})

		t.Run("fenced_archive_delete_and_save_run_archived_guard", func(t *testing.T) {
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Thread Admission Fence",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   "h-" + model.NewId(),
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th1, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			activeRun1, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th1.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)

			// Uncovered active run rejects ArchiveThreadIfNoUncoveredActiveRuns.
			err = hs.ArchiveThreadIfNoUncoveredActiveRuns(rctx, th1.Id, model.GetMillis(), nil)
			assert.ErrorIs(t, err, store.ErrAgentThreadHasActiveRuns)

			// Covering activeRun1 commits ArchivedAt, and subsequent SaveRun is rejected under FOR SHARE!
			require.NoError(t, hs.ArchiveThreadIfNoUncoveredActiveRuns(rctx, th1.Id, model.GetMillis(), []string{activeRun1.Id}))
			_, err = hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th1.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusQueued,
			})
			assert.ErrorIs(t, err, store.ErrAgentThreadArchived)

			// DeleteThreadIfNoUncoveredActiveRuns rejects uncovered active run, and when covered
			// stamps the durable post-repair error code on remaining active runs!
			th2, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			activeRun2, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th2.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			delMarker := model.EncodePostRepairMarker("thread_deleted")
			err = hs.DeleteThreadIfNoUncoveredActiveRuns(rctx, th2.Id, model.GetMillis(), nil, delMarker)
			assert.ErrorIs(t, err, store.ErrAgentThreadHasActiveRuns)
			require.NoError(t, hs.DeleteThreadIfNoUncoveredActiveRuns(rctx, th2.Id, model.GetMillis(), []string{activeRun2.Id}, delMarker))
			afterDel, err := hs.GetRun(rctx, activeRun2.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusInterrupted, afterDel.Status)
			assert.True(t, afterDel.PostRepairPending)
			assert.Equal(t, "thread_deleted", afterDel.ErrorCode)
		})
	})
}
