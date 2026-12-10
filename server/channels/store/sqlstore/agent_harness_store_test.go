// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package sqlstore

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jmoiron/sqlx"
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
			assert.Equal(t, delMarker, afterDel.PostRepairRawCode)
		})

		t.Run("round10_major1_save_run_and_confirm_delivery_acceptForSession_no_deadlock", func(t *testing.T) {
			// Major #1: Concurrent SaveRun (AgentEnvironments FOR SHARE -> AgentThreads FOR SHARE)
			// and ConfirmRuntimeRequestDeliveryFenced with acceptForSession (AgentEnvironments
			// FOR UPDATE -> AgentThreads FOR UPDATE) share ONE canonical lock order -> ZERO deadlocks!
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Lock Order No Deadlock Env",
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
			activeRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)

			for iter := range 12 {
				now := model.GetMillis()
				req, rErr := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
					RunId: activeRun.Id, AgentThreadId: th.Id,
					NativeRequestId: "nat_dl_" + model.NewId(),
					Kind:            model.AgentRuntimeRequestKindApproval,
					Status:          model.AgentRuntimeRequestStatusPending,
					Payload:         json.RawMessage(`{}`),
				})
				require.NoError(t, rErr)
				tok := model.NewId()
				resp := json.RawMessage(`{"decision":"acceptForSession"}`)
				claimed, cErr := hs.ResolveRuntimeRequestIfEnvNodeMatches(
					rctx, req.Id, env.Id, "pod-a", true,
					model.AgentRuntimeRequestStatusApproved, resp, tok, now,
				)
				require.NoError(t, cErr)
				require.True(t, claimed)

				startGate := make(chan struct{})
				var wg sync.WaitGroup
				errCh := make(chan error, 3)

				wg.Go(func() {
					<-startGate
					_, confirmErr := hs.ConfirmRuntimeRequestDeliveryFenced(
						rctx,
						model.ConfirmRuntimeRequestDeliveryOptions{
							EnvID: env.Id, ExpectedNodeID: "pod-a", RequireNodeMatch: true,
							ThreadID: th.Id, RunID: activeRun.Id, RequestID: req.Id,
							ExpectedStatus: model.AgentRuntimeRequestStatusApproved, ExpectedClaimToken: tok,
							PromoteThreadMode: model.AgentRuntimeModeFullAccess, PromoteResponse: resp, ResolvedAt: now,
						},
						func(context.Context) error {
							time.Sleep(5 * time.Millisecond)
							return nil
						},
					)
					if confirmErr != nil {
						errCh <- confirmErr
					}
				})

				for range 2 {
					wg.Go(func() {
						<-startGate
						_, saveErr := hs.SaveRun(rctx, &model.AgentRun{
							AgentThreadId: th.Id,
							DriverKind:    model.AgentDriverCodex,
							Status:        model.AgentRunStatusQueued,
						})
						if saveErr != nil {
							errCh <- saveErr
						}
					})
				}

				close(startGate)
				wg.Wait()
				close(errCh)
				for e := range errCh {
					require.NoError(t, e, "iteration %d hit deadlock or store error", iter)
				}
			}
		})

		t.Run("round10_major2_patch_thread_preserves_promoted_runtime_mode", func(t *testing.T) {
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "PatchThread Env",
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
				Title:         "Initial Title",
				RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
			})
			require.NoError(t, err)

			// Promote RuntimeMode to full-access.
			fullMode := model.AgentRuntimeModeFullAccess
			_, err = hs.PatchThread(rctx, th.Id, &model.AgentThreadPatch{RuntimeMode: &fullMode})
			require.NoError(t, err)

			// Apply a title-only patch -> RuntimeMode MUST remain full-access!
			newTitle := "Renamed Title"
			userSrc := model.AgentTitleSourceUser
			patched, err := hs.PatchThread(rctx, th.Id, &model.AgentThreadPatch{
				Title:       &newTitle,
				TitleSource: &userSrc,
			})
			require.NoError(t, err)
			assert.Equal(t, "Renamed Title", patched.Title)
			assert.Equal(t, model.AgentTitleSourceUser, patched.TitleSource)
			assert.Equal(t, model.AgentRuntimeModeFullAccess, patched.RuntimeMode)
		})

		t.Run("round10_major3_and_major4_revert_terminal_confirm_claimed_expiry_and_plan_review", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Major3/4 PG Env",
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

			// (a) Rollback after sibling expiry restores pending AND reconciles AgentRuns.Status back to waiting_approval!
			run1, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			openA, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: run1.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_a",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			openB, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: run1.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_b",
				Kind: model.AgentRuntimeRequestKindUserInput, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, openB.DerivedRunStatus, "approval must take precedence over user_input")

			tokA := model.NewId()
			claimedA, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(
				rctx, openA.Request.Id, env.Id, "pod-a", true,
				model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tokA, now,
			)
			require.NoError(t, err)
			require.True(t, claimedA)

			// Sibling B expires while A is claimed -> run transitions to running!
			expB, err := hs.ExpireRuntimeRequestAndReconcileRun(rctx, run1.Id, openB.Request.Id, "nat_m3_b", now)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, expB.DerivedRunStatus)

			// Now A's pre-write delivery fails and rolls back -> A returns to pending AND run1 reconciles back to waiting_approval!
			revertedA, err := hs.RevertRuntimeRequestToPending(rctx, openA.Request.Id, model.AgentRuntimeRequestStatusApproved, now, tokA)
			require.NoError(t, err)
			assert.True(t, revertedA)
			run1AfterRevert, err := hs.GetRun(rctx, run1.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, run1AfterRevert.Status,
				"reverting claimed approval after sibling expiry must reconcile run status back to waiting_approval")

			// (b) Terminal UpdateRunStatusFromExpected expires BOTH pending AND undelivered claimed requests,
			// AND reverting a claimed request after run cancellation retires it instead of resurrecting pending!
			run2, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req2Pend, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run2.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_2p",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			req2Claimed, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run2.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_2c",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok2 := model.NewId()
			ok2, err := hs.ResolveRuntimeRequestIfEnvNodeMatches(
				rctx, req2Claimed.Id, env.Id, "pod-a", true,
				model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok2, now,
			)
			require.NoError(t, err)
			require.True(t, ok2)
			updated2, err := hs.UpdateRunStatusFromExpected(rctx, run2.Id, env.Id, "pod-a", true, model.AgentRunStatusWaitingApproval, model.AgentRunStatusInterrupted, "user_stopped", "Stopped", now)
			require.NoError(t, err)
			require.True(t, updated2)
			got2P, _ := hs.GetRuntimeRequest(rctx, req2Pend.Id)
			got2C, _ := hs.GetRuntimeRequest(rctx, req2Claimed.Id)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, got2P.Status)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, got2C.Status, "terminal cancel must also expire undelivered claimed requests")
			assert.Empty(t, got2C.DeliveryState)

			// (c) Direct RevertRuntimeRequestToPending AND ConfirmRuntimeRequestDeliveryFenced on an already-terminal run:
			run3, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req3Rev, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run3.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_3r",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			req3Conf, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run3.Id, AgentThreadId: th.Id, NativeRequestId: "nat_m3_3c",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok3R, tok3C := model.NewId(), model.NewId()
			_, err = hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, req3Rev.Id, env.Id, "pod-a", true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok3R, now)
			require.NoError(t, err)
			_, err = hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, req3Conf.Id, env.Id, "pod-a", true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`), tok3C, now)
			require.NoError(t, err)
			// Mark run3 terminal via UpdateRunStatus (simulating runner.completed/interrupted racing with in-flight claim).
			require.NoError(t, hs.UpdateRunStatus(rctx, run3.Id, model.AgentRunStatusInterrupted, "", "user_stopped", "Stopped", nil, now))

			// Revert on terminal run3 MUST retire/expire instead of resurrecting pending!
			reverted3, err := hs.RevertRuntimeRequestToPending(rctx, req3Rev.Id, model.AgentRuntimeRequestStatusApproved, now, tok3R)
			require.NoError(t, err)
			assert.False(t, reverted3, "revert on terminal run must NOT restore pending")
			got3R, err := hs.GetRuntimeRequest(rctx, req3Rev.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, got3R.Status)
			assert.Empty(t, got3R.DeliveryState)

			// ConfirmRuntimeRequestDeliveryFenced on terminal run3 MUST NOT call deliverFn or promote RuntimeMode!
			deliverCalled3 := false
			res3, err := hs.ConfirmRuntimeRequestDeliveryFenced(
				rctx,
				model.ConfirmRuntimeRequestDeliveryOptions{
					EnvID: env.Id, ExpectedNodeID: "pod-a", RequireNodeMatch: true,
					ThreadID: th.Id, RunID: run3.Id, RequestID: req3Conf.Id,
					ExpectedStatus: model.AgentRuntimeRequestStatusApproved, ExpectedClaimToken: tok3C,
					PromoteThreadMode: model.AgentRuntimeModeFullAccess,
					PromoteResponse:   json.RawMessage(`{"decision":"acceptForSession"}`),
					ResolvedAt:        now,
				},
				func(context.Context) error {
					deliverCalled3 = true
					return nil
				},
			)
			require.NoError(t, err)
			assert.False(t, deliverCalled3, "ConfirmRuntimeRequestDeliveryFenced on terminal run must NEVER call deliverFn")
			assert.False(t, res3.Confirmed)
			thAfter3, err := hs.GetThread(rctx, th.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeModeApprovalRequired, thAfter3.RuntimeMode, "terminal run confirm must NOT promote RuntimeMode")
			got3C, err := hs.GetRuntimeRequest(rctx, req3Conf.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, got3C.Status)
			assert.Empty(t, got3C.DeliveryState)

			// (d) Major #4: Standalone plan_review derives waiting_approval in SQL!
			runPlan, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			planRes, err := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId: runPlan.Id, AgentThreadId: th.Id, NativeRequestId: "nat_plan_1",
				Kind: model.AgentRuntimeRequestKindPlanReview, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, planRes.DerivedRunStatus,
				"standalone plan_review request must derive waiting_approval in SQL")
		})

		t.Run("round10_major6_confirm_delivery_fence_fails_fast_on_exhausted_pool", func(t *testing.T) {
			// Major #6: When the master DB pool is exhausted, ConfirmRuntimeRequestDeliveryFenced
			// fails fast within the bounded acquisition timeout instead of hanging indefinitely!
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Pool Exhaustion Env",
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
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			req, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_pool_exh",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)
			tok := model.NewId()
			_, err = hs.ResolveRuntimeRequestIfEnvNodeMatches(rctx, req.Id, env.Id, "pod-a", true, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok, now)
			require.NoError(t, err)

			// Exhaust master pool with MaxOpenConns=1 and hold the lone connection open!
			masterDB := sqlStore.GetMaster().DB().DB
			prevMaxOpen := masterDB.Stats().MaxOpenConnections
			masterDB.SetMaxOpenConns(1)
			defer masterDB.SetMaxOpenConns(prevMaxOpen)

			heldConn, err := masterDB.Conn(context.Background())
			require.NoError(t, err)
			defer func() { _ = heldConn.Close() }()

			start := time.Now()
			poolCtx, poolCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer poolCancel()
			_, poolErr := hs.ConfirmRuntimeRequestDeliveryFenced(
				rctx.WithContext(poolCtx),
				model.ConfirmRuntimeRequestDeliveryOptions{
					EnvID: env.Id, ExpectedNodeID: "pod-a", RequireNodeMatch: true,
					ThreadID: th.Id, RunID: run.Id, RequestID: req.Id,
					ExpectedStatus: model.AgentRuntimeRequestStatusApproved, ExpectedClaimToken: tok,
					ResolvedAt:   now,
					WriteTimeout: 500 * time.Millisecond,
				},
				func(context.Context) error { return nil },
			)
			elapsed := time.Since(start)
			require.Error(t, poolErr)
			assert.ErrorIs(t, poolErr, context.DeadlineExceeded)
			assert.Less(t, elapsed, 1500*time.Millisecond, "pool acquisition must fail fast instead of hanging")
		})

		t.Run("round10_minor9_exact_marker_equality_and_legacy_bare_marker", func(t *testing.T) {
			// Minor #9: No LIKE '_' wildcard matching in list/finalize, and legacy bare marker
			// preserves empty decoded reason so callers can inspect ErrorMessage!
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Minor9 Exact Marker Env",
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

			// Run with a lookalike code where '_' in LIKE would have wrongly matched!
			lookalikeRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: "XXbmXpostXrepair:fake",
				CompletedAt: 100,
			})
			require.NoError(t, err)

			realMarker := model.EncodePostRepairMarker("user_interrupted")
			realRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: realMarker,
				CompletedAt: 101,
			})
			require.NoError(t, err)

			legacyRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: model.LegacyOrphanPostPendingErrorCode,
				ErrorMessage: "Thread was deleted",
				CompletedAt:  102,
			})
			require.NoError(t, err)

			pendingList, err := hs.ListRunsPendingPostFinalization(rctx, model.LegacyOrphanPostPendingErrorCode, 0, "", 100)
			require.NoError(t, err)
			foundIDs := make(map[string]*model.AgentRun, len(pendingList))
			for _, r := range pendingList {
				foundIDs[r.Id] = r
			}
			assert.NotContains(t, foundIDs, lookalikeRun.Id, "lookalike code must NOT match via SQL LIKE '_' wildcard")
			require.Contains(t, foundIDs, realRun.Id)
			assert.Equal(t, "user_interrupted", foundIDs[realRun.Id].ErrorCode)
			assert.Equal(t, realMarker, foundIDs[realRun.Id].PostRepairRawCode)
			require.Contains(t, foundIDs, legacyRun.Id)
			assert.Empty(t, foundIDs[legacyRun.Id].ErrorCode, "legacy bare marker must decode empty reason so ErrorMessage fallback applies")
			assert.Equal(t, model.LegacyOrphanPostPendingErrorCode, foundIDs[legacyRun.Id].PostRepairRawCode)

			// Exact equality CAS rejects mismatched raw marker and succeeds only with exact raw marker!
			wrongClear, err := hs.FinalizeOrphanPostPersisted(rctx, realRun.Id, model.LegacyOrphanPostPendingErrorCode, "user_interrupted")
			require.NoError(t, err)
			assert.False(t, wrongClear, "FinalizeOrphanPostPersisted must require exact raw marker equality")
			rightClear, err := hs.FinalizeOrphanPostPersisted(rctx, realRun.Id, realMarker, "user_interrupted")
			require.NoError(t, err)
			assert.True(t, rightClear)
			legacyClear, err := hs.FinalizeOrphanPostPersisted(rctx, legacyRun.Id, model.LegacyOrphanPostPendingErrorCode, "thread_deleted")
			require.NoError(t, err)
			assert.True(t, legacyClear)
		})

		t.Run("round11_major3_withheld_commit_proxy_times_out_and_discards_poisoned_conn", func(t *testing.T) {
			if sqlStore.DriverName() != model.DatabaseDriverPostgres {
				t.Skip("TCP proxy commit-deadline test requires PostgreSQL")
			}

			origDSN := *sqlStore.settings.DataSource
			targetHostPort, rewriteDSN := parseAndRewritePostgresDSN(t, origDSN)

			type proxyScenario struct {
				name               string
				matchSubstring     string
				useLockTimeout     bool
				expectCommitted    bool
				expectDeliverCalls int
			}
			scenarios := []proxyScenario{
				{
					// Minor #5: forward COMMIT to PostgreSQL, suppress ONLY the server's reply,
					// verify PostgreSQL actually committed on a separate connection, verify the
					// client socket closes promptly, and verify pg_backend_pid() changes!
					name:               "forwarded_commit_suppressed_reply",
					matchSubstring:     "COMMIT",
					useLockTimeout:     false,
					expectCommitted:    true,
					expectDeliverCalls: 1,
				},
				{
					// Major #3: suppress server reply on post-delivery confirmation UPDATE SQL!
					name:               "confirmation_update_suppressed_reply",
					matchSubstring:     "UPDATE agentruntimerequests",
					useLockTimeout:     false,
					expectCommitted:    false,
					expectDeliverCalls: 1,
				},
				{
					// Major #3: suppress server reply on Phase 1 FOR UPDATE lock query!
					name:               "lock_phase_for_update_suppressed_reply",
					matchSubstring:     "FOR UPDATE",
					useLockTimeout:     true,
					expectCommitted:    false,
					expectDeliverCalls: 0,
				},
			}

			for _, sc := range scenarios {
				t.Run(sc.name, func(t *testing.T) {
					var (
						armMatch        atomic.Bool
						matchedWire     atomic.Bool
						clientClosedCh  = make(chan struct{})
						clientCloseOnce sync.Once
					)
					releaseProxy := make(chan struct{})
					ln, err := net.Listen("tcp", "127.0.0.1:0")
					require.NoError(t, err)
					var proxyWG sync.WaitGroup
					t.Cleanup(func() {
						close(releaseProxy)
						_ = ln.Close()
						proxyWG.Wait()
					})

					proxyWG.Go(func() {
						for {
							clientConn, acceptErr := ln.Accept()
							if acceptErr != nil {
								return
							}
							cc := clientConn
							proxyWG.Go(func() {
								defer cc.Close()
								serverConn, dialErr := net.DialTimeout("tcp", targetHostPort, 5*time.Second)
								if dialErr != nil {
									return
								}
								defer serverConn.Close()

								var suppressReply atomic.Bool
								var connTriggered atomic.Bool

								// Server -> Client copy: forwards transparently until suppressReply
								// is armed for a matched frontend message, then withholds ONLY the
								// server reply while leaving the client TCP socket open until the
								// client's net.Conn deadline fires and closes the socket!
								proxyWG.Go(func() {
									buf := make([]byte, 4096)
									for {
										n, rErr := serverConn.Read(buf)
										if n > 0 && !suppressReply.Load() {
											if _, wErr := cc.Write(buf[:n]); wErr != nil {
												return
											}
										}
										if rErr != nil {
											if !suppressReply.Load() {
												_ = cc.Close()
											}
											return
										}
									}
								})

								// Client -> Server: parse PostgreSQL v3 startup packet(s), then
								// parse framed v3 frontend messages (1-byte type + 4-byte length).
								// Forward every message cleanly (handling split TCP reads via io.ReadFull!).
								var hdr4 [4]byte
								for {
									if _, rErr := io.ReadFull(cc, hdr4[:]); rErr != nil {
										return
									}
									pktLen := int(binary.BigEndian.Uint32(hdr4[:]))
									if pktLen < 4 || pktLen > 1<<20 {
										return
									}
									body := make([]byte, pktLen-4)
									if _, rErr := io.ReadFull(cc, body); rErr != nil {
										return
									}
									pkt := append(hdr4[:], body...)
									if _, wErr := serverConn.Write(pkt); wErr != nil {
										return
									}
									// SSLRequest (8 bytes, code 80877103) is followed by another startup packet.
									if pktLen == 8 && binary.BigEndian.Uint32(body) == 80877103 {
										continue
									}
									break
								}

								// Track extended-protocol pipeline (Parse -> Bind -> Execute -> Sync)
								// so parameterized queries (FOR UPDATE / UPDATE) are forwarded in full
								// to PostgreSQL for execution and ONLY the backend reply is suppressed
								// right before forwarding Sync (Minor #7).
								matchedStmts := make(map[string]bool)
								matchedPortals := make(map[string]bool)
								armedExtendedExec := false

								var msgHdr [5]byte
								for {
									if _, rErr := io.ReadFull(cc, msgHdr[:]); rErr != nil {
										if connTriggered.Load() {
											clientCloseOnce.Do(func() { close(clientClosedCh) })
										}
										return
									}
									msgType := msgHdr[0]
									msgLen := int(binary.BigEndian.Uint32(msgHdr[1:5]))
									if msgLen < 4 || msgLen > 16<<20 {
										return
									}
									payload := make([]byte, msgLen-4)
									if _, rErr := io.ReadFull(cc, payload); rErr != nil {
										if connTriggered.Load() {
											clientCloseOnce.Do(func() { close(clientClosedCh) })
										}
										return
									}

									shouldSuppress := false
									if armMatch.Load() {
										switch msgType {
										case 'Q':
											// Simple Query (e.g. COMMIT): forward and suppress reply immediately.
											if strings.Contains(string(payload), sc.matchSubstring) {
												shouldSuppress = true
											}
										case 'P':
											// Extended Parse: stmtName\0query\0...
											if stmtBytes, rest, ok := bytes.Cut(payload, []byte{0}); ok && len(rest) > 0 {
												if strings.Contains(string(rest), sc.matchSubstring) {
													matchedStmts[string(stmtBytes)] = true
												} else {
													delete(matchedStmts, string(stmtBytes))
												}
											}
										case 'B':
											// Extended Bind: portalName\0stmtName\0...
											if portalBytes, rest, ok := bytes.Cut(payload, []byte{0}); ok && len(rest) > 0 {
												if stmtBytes, _, ok2 := bytes.Cut(rest, []byte{0}); ok2 {
													if matchedStmts[string(stmtBytes)] {
														matchedPortals[string(portalBytes)] = true
													} else {
														delete(matchedPortals, string(portalBytes))
													}
												}
											}
										case 'E':
											// Extended Execute: portalName\0maxRows(4 bytes)
											if portalBytes, _, ok := bytes.Cut(payload, []byte{0}); ok {
												if matchedPortals[string(portalBytes)] {
													armedExtendedExec = true
												}
											}
										case 'S':
											// Extended Sync: full Parse->Bind->Execute->Sync pipeline
											// is now forwarded to Postgres; suppress ONLY the backend reply!
											if armedExtendedExec {
												shouldSuppress = true
												armedExtendedExec = false
											}
										}
									}

									if shouldSuppress {
										// Arm reply suppression BEFORE forwarding so PostgreSQL
										// actually receives and executes the message while ONLY the
										// server's reply back to the client is withheld!
										suppressReply.Store(true)
										connTriggered.Store(true)
										matchedWire.Store(true)
									}

									fullMsg := append(msgHdr[:], payload...)
									if _, wErr := serverConn.Write(fullMsg); wErr != nil {
										return
									}

									if shouldSuppress {
										// Keep draining clientConn until client closes its socket
										// (proving net.Conn.SetDeadline + poisonAndClose actually
										// tore down the TCP connection) or test ends!
										drainDone := make(chan struct{})
										go func() {
											defer close(drainDone)
											buf := make([]byte, 256)
											for {
												if _, dErr := cc.Read(buf); dErr != nil {
													return
												}
											}
										}()
										select {
										case <-drainDone:
											clientCloseOnce.Do(func() { close(clientClosedCh) })
										case <-releaseProxy:
										}
										return
									}
								}
							})
						}
					})

					proxiedDSN := rewriteDSN(ln.Addr().String())
					proxiedSettings := *sqlStore.settings
					proxiedSettings.DataSource = &proxiedDSN
					// MaxOpenConns=1 so SELECT pg_backend_pid() before vs after proves the
					// poisoned connection was discarded and replaced by a fresh backend PID!
					maxOpen := 1
					maxIdle := 1
					proxiedSettings.MaxOpenConns = &maxOpen
					proxiedSettings.MaxIdleConns = &maxIdle
					proxiedRawDB, err := openTrackedPostgresMasterDB(sqlStore.logger, proxiedDSN, &proxiedSettings, 1)
					require.NoError(t, err)
					t.Cleanup(func() { _ = proxiedRawDB.Close() })

					proxiedSqlStore := &SqlStore{
						masterX: newSqlxDBWrapper(
							sqlx.NewDb(proxiedRawDB, sqlStore.DriverName()),
							time.Duration(*sqlStore.settings.QueryTimeout)*time.Second,
							*sqlStore.settings.Trace,
						),
						settings:       &proxiedSettings,
						logger:         sqlStore.logger,
						lockedToMaster: true,
					}
					proxiedHS := &SqlAgentHarnessStore{SqlStore: proxiedSqlStore}

					now := model.GetMillis()
					env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
						OwnerUserId:     model.NewId(),
						Name:            "Round11 Proxy " + sc.name,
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
						NativeRequestId: "nat_proxy_" + model.NewId(),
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

					// Capture the lone pooled connection's PostgreSQL backend PID BEFORE triggering timeout.
					var pidBefore int
					require.NoError(t, proxiedRawDB.QueryRowContext(context.Background(), "SELECT pg_backend_pid()").Scan(&pidBefore))
					require.Greater(t, pidBefore, 0)

					opts := model.ConfirmRuntimeRequestDeliveryOptions{
						EnvID:              env.Id,
						ExpectedNodeID:     "pod-a",
						RequireNodeMatch:   true,
						ThreadID:           th.Id,
						RunID:              run.Id,
						RequestID:          req.Id,
						ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
						ExpectedClaimToken: tok,
						ResolvedAt:         now,
					}
					if sc.useLockTimeout {
						opts.LockTimeout = 250 * time.Millisecond
					} else {
						opts.CommitTimeout = 250 * time.Millisecond
					}

					var deliverCalls atomic.Int32
					armMatch.Store(true)
					start := time.Now()
					_, fencedErr := proxiedHS.ConfirmRuntimeRequestDeliveryFenced(
						rctx,
						opts,
						func(context.Context) error {
							deliverCalls.Add(1)
							return nil
						},
					)
					elapsed := time.Since(start)
					armMatch.Store(false)

					require.True(t, matchedWire.Load(), "wire v3 proxy must have matched %q", sc.matchSubstring)
					require.Error(t, fencedErr, "suppressed server reply on %q must return a transport deadline error", sc.matchSubstring)
					assert.Less(t, elapsed, 2*time.Second, "transport deadline must bound %q promptly", sc.matchSubstring)
					assert.Equal(t, int32(sc.expectDeliverCalls), deliverCalls.Load())

					// Directly observe that the timed-out client TCP socket was closed by poisonAndClose!
					select {
					case <-clientClosedCh:
					case <-time.After(2 * time.Second):
						t.Fatalf("timed-out client TCP socket was not closed promptly for %s", sc.name)
					}

					// For forwarded COMMIT with suppressed reply, verify on the independent hs DB
					// connection that PostgreSQL actually committed the confirmation!
					if sc.expectCommitted {
						require.Eventually(t, func() bool {
							gotReq, gErr := hs.GetRuntimeRequest(rctx, req.Id)
							return gErr == nil && gotReq != nil && gotReq.IsDelivered()
						}, 2*time.Second, 20*time.Millisecond,
							"forwarded COMMIT with suppressed reply must actually commit in PostgreSQL")
						gotRun, rErr := hs.GetRun(rctx, run.Id)
						require.NoError(t, rErr)
						assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)
					}

					// With MaxOpenConns=1, assert the next query executes on a brand-new physical
					// PostgreSQL backend PID (proving the poisoned socket was discarded!).
					var pidAfter int
					require.NoError(t, proxiedRawDB.QueryRowContext(context.Background(), "SELECT pg_backend_pid()").Scan(&pidAfter))
					assert.Greater(t, pidAfter, 0)
					assert.NotEqual(t, pidBefore, pidAfter,
						"poisoned connection must be discarded from MaxOpenConns=1 pool and replaced by a fresh backend PID")
				})
			}
		})

		t.Run("round11_major5_deleted_environment_rejects_run_and_request_admission", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "Round11 Deleted Env Guard",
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

			// Seed one active run before soft-deleting the environment so we can also assert
			// request admission rejects deleted environments.
			existingRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)

			// Soft-delete the parent environment!
			require.NoError(t, hs.DeleteEnvironment(rctx, env.Id, model.GetMillis()))

			// SaveRun on a thread whose parent environment was soft-deleted MUST return ErrNotFound!
			_, saveRunErr := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusQueued,
			})
			var notFoundErr *store.ErrNotFound
			require.ErrorAs(t, saveRunErr, &notFoundErr, "SaveRun must reject threads whose parent environment is deleted")
			assert.Contains(t, notFoundErr.Error(), "AgentEnvironment")

			// SaveRunIfScheduleClaimHeld MUST also reject threads whose parent environment is deleted!
			schedClaimToken := model.NewId()
			sched, err := hs.SaveSchedule(rctx, &model.AgentSchedule{
				UserId:          env.OwnerUserId,
				BotUserId:       th.BotUserId,
				Title:           "Deleted env schedule",
				Prompt:          "Should fail admission",
				IntervalSeconds: 3600,
				NextRunAt:       now + 3600_000,
				Driver:          model.AgentDriverCodex,
				RuntimeMode:     model.AgentRuntimeModeAuto,
				Enabled:         true,
			})
			require.NoError(t, err)
			_, err = sqlStore.GetMaster().ExecBuilder(sqlStore.getQueryBuilder().
				Update(agentSchedulesTable).
				Set("lastrunclaimtoken", schedClaimToken).
				Where(sq.Eq{"id": sched.Id}))
			require.NoError(t, err)
			_, schedSaveErr := hs.SaveRunIfScheduleClaimHeld(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusQueued,
			}, sched.Id, schedClaimToken)
			require.ErrorAs(t, schedSaveErr, &notFoundErr, "SaveRunIfScheduleClaimHeld must reject deleted parent environment")
			assert.Contains(t, notFoundErr.Error(), "AgentEnvironment")

			// SaveRuntimeRequest and SaveRuntimeRequestAndReconcileRun MUST also reject deleted environments!
			_, saveReqErr := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId:           existingRun.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "del_env_req_1",
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{}`),
			})
			require.ErrorAs(t, saveReqErr, &notFoundErr, "SaveRuntimeRequest must reject deleted parent environment")
			assert.Contains(t, notFoundErr.Error(), "AgentEnvironment")

			_, reconcileReqErr := hs.SaveRuntimeRequestAndReconcileRun(rctx, &model.AgentRuntimeRequest{
				RunId:           existingRun.Id,
				AgentThreadId:   th.Id,
				NativeRequestId: "del_env_req_2",
				Kind:            model.AgentRuntimeRequestKindApproval,
				Status:          model.AgentRuntimeRequestStatusPending,
				Payload:         json.RawMessage(`{}`),
			})
			require.ErrorAs(t, reconcileReqErr, &notFoundErr, "SaveRuntimeRequestAndReconcileRun must reject deleted parent environment")
			assert.Contains(t, notFoundErr.Error(), "AgentEnvironment")

			// Confirm zero extra runs or requests were persisted after DeleteEnvironment!
			runs, err := hs.ListRunsByThread(rctx, th.Id, 0)
			require.NoError(t, err)
			assert.Len(t, runs, 1)
			reqs, err := hs.ListRequestsByRun(rctx, existingRun.Id)
			require.NoError(t, err)
			assert.Empty(t, reqs)
		})

		t.Run("ExecuteFencedForEnvAndRun_SerializesWithForceSuspendAndOwnershipTransfer", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "R15 M4 PG Fence Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   model.NewId(),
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

			// 1) Pod A holds ExecuteFencedForEnvAndRun (AgentEnvironments FOR UPDATE -> AgentRuns FOR UPDATE);
			// Pod B's InterruptAllActiveRuns MUST block on Postgres row lock until Pod A finishes fn and commits!
			insideFn := make(chan struct{})
			releaseFn := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseFn) }) }
			t.Cleanup(release)
			var orderMu sync.Mutex
			var order []string

			fenceDone := make(chan error, 1)
			go func() {
				executed, fErr := hs.ExecuteFencedForEnvAndRun(rctx, env.Id, run.Id, "pod-a", true, func(_ context.Context) error {
					close(insideFn)
					<-releaseFn
					orderMu.Lock()
					order = append(order, "podA_continue_published")
					orderMu.Unlock()
					return nil
				})
				if fErr != nil {
					fenceDone <- fErr
					return
				}
				if !executed {
					fenceDone <- errors.New("expected ExecuteFencedForEnvAndRun to execute while pod-a owns active run")
					return
				}
				fenceDone <- nil
			}()
			select {
			case <-insideFn:
			case fErr := <-fenceDone:
				t.Fatalf("ExecuteFencedForEnvAndRun exited before entering callback: %v", fErr)
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for ExecuteFencedForEnvAndRun to enter callback")
			}

			suspendDone := make(chan error, 1)
			go func() {
				_, iErr := hs.InterruptAllActiveRuns(rctx, env.Id, "environment_suspended", "Suspended", now+10)
				orderMu.Lock()
				order = append(order, "podB_interrupt_committed")
				orderMu.Unlock()
				suspendDone <- iErr
			}()

			// Confirm directly in PostgreSQL pg_stat_activity that InterruptAllActiveRuns is waiting
			// specifically on the AgentEnvironments FOR UPDATE lock (independent of any AgentRuns row lock)!
			require.Eventually(t, func() bool {
				var waitingCount int
				qErr := sqlStore.GetMaster().Get(&waitingCount, `
					SELECT COUNT(*)
					FROM pg_stat_activity
					WHERE datname = current_database()
					  AND wait_event_type = 'Lock'
					  AND query ILIKE '%AgentEnvironments%'
					  AND query ILIKE '%FOR UPDATE%'
				`)
				return qErr == nil && waitingCount > 0
			}, 2*time.Second, 15*time.Millisecond, "InterruptAllActiveRuns must block on AgentEnvironments FOR UPDATE before touching AgentRuns")

			select {
			case iErr := <-suspendDone:
				t.Fatalf("InterruptAllActiveRuns completed BEFORE ExecuteFencedForEnvAndRun released row lock (err=%v)", iErr)
			default:
			}

			release()
			require.NoError(t, <-fenceDone)
			require.NoError(t, <-suspendDone)

			orderMu.Lock()
			assert.Equal(t, []string{"podA_continue_published", "podB_interrupt_committed"}, order)
			orderMu.Unlock()

			// 2) After InterruptAllActiveRuns committed terminal status, ExecuteFencedForEnvAndRun MUST abort!
			calledAfterCancel := false
			executedAfterCancel, err := hs.ExecuteFencedForEnvAndRun(rctx, env.Id, run.Id, "pod-a", true, func(_ context.Context) error {
				calledAfterCancel = true
				return nil
			})
			require.NoError(t, err)
			assert.False(t, executedAfterCancel)
			assert.False(t, calledAfterCancel)

			// 3) After ownership transfers to pod-b on a fresh active run, pod-a's ExecuteFencedForEnvAndRun MUST abort!
			run2, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			require.NoError(t, hs.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-b", now+20))
			calledAfterHandoff := false
			executedAfterHandoff, err := hs.ExecuteFencedForEnvAndRun(rctx, env.Id, run2.Id, "pod-a", true, func(_ context.Context) error {
				calledAfterHandoff = true
				return nil
			})
			require.NoError(t, err)
			assert.False(t, executedAfterHandoff)
			assert.False(t, calledAfterHandoff)

			// 4) Stalled publication callback hits bounded pubCtx deadline and releases PG locks promptly!
			startStall := time.Now()
			executedStalled, stallErr := hs.ExecuteFencedForEnvAndRun(rctx, env.Id, run2.Id, "pod-b", true, func(pubCtx context.Context) error {
				<-pubCtx.Done()
				return pubCtx.Err()
			})
			elapsedStall := time.Since(startStall)
			assert.False(t, executedStalled)
			assert.ErrorIs(t, stallErr, context.DeadlineExceeded)
			assert.Less(t, elapsedStall, 2*time.Second, "stalled callback must abort promptly via bounded pubCtx")

			// Verify PG row lock was released cleanly by running InterruptAllActiveRunsReturning immediately!
			completedRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusCompleted,
			})
			require.NoError(t, err)
			returnedRuns, err := hs.InterruptAllActiveRunsReturning(rctx, env.Id, "environment_suspended", "Suspended", now+30)
			require.NoError(t, err)
			require.Len(t, returnedRuns, 1, "InterruptAllActiveRunsReturning must return ONLY runs transitioned from active -> interrupted")
			assert.Equal(t, run2.Id, returnedRuns[0].Id)
			stillCompleted, err := hs.GetRun(rctx, completedRun.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusCompleted, stillCompleted.Status)
		})

		t.Run("ExpireDisconnectedEnvironmentForNode_AtomicReturningAndCompletedRunPreserved", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "R16 M1 Atomic Grace Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusDegraded,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   model.NewId(),
			})
			require.NoError(t, err)
			initialUpdateAt := env.UpdateAt

			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)

			activeRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusWaitingApproval,
			})
			require.NoError(t, err)
			completedRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusCompleted,
			})
			require.NoError(t, err)
			pendReq, err := hs.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
				RunId: activeRun.Id, AgentThreadId: th.Id, NativeRequestId: "r16_m1_pend",
				Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
				Payload: json.RawMessage(`{}`),
			})
			require.NoError(t, err)

			// Wrong node MUST NOT clear ownership, interrupt runs, or expire requests!
			wrongRes, err := hs.ExpireDisconnectedEnvironmentForNode(rctx, env.Id, "wrong-pod", model.EncodePostRepairMarker("runner_disconnected"), "Disconnected", now+10)
			require.NoError(t, err)
			assert.False(t, wrongRes.Cleared)
			assert.Empty(t, wrongRes.InterruptedRuns)
			gotActiveBefore, _ := hs.GetRun(rctx, activeRun.Id)
			assert.Equal(t, model.AgentRunStatusWaitingApproval, gotActiveBefore.Status)
			gotReqBefore, _ := hs.GetRuntimeRequest(rctx, pendReq.Id)
			assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReqBefore.Status)

			// Matching node commits all 4 steps atomically: returns ONLY activeRun (NEVER completedRun),
			// expires pendReq, clears ConnectedNodeId, and advances UpdateAt monotonically!
			res, err := hs.ExpireDisconnectedEnvironmentForNode(rctx, env.Id, "pod-a", model.EncodePostRepairMarker("runner_disconnected"), "Disconnected", now+20)
			require.NoError(t, err)
			require.True(t, res.Cleared)
			assert.Greater(t, res.StatusRevision, initialUpdateAt)
			require.Len(t, res.InterruptedRuns, 1)
			assert.Equal(t, activeRun.Id, res.InterruptedRuns[0].Id)

			gotCompleted, err := hs.GetRun(rctx, completedRun.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusCompleted, gotCompleted.Status)
			gotReqAfter, err := hs.GetRuntimeRequest(rctx, pendReq.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReqAfter.Status)
			gotEnvAfter, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			assert.Empty(t, gotEnvAfter.ConnectedNodeId)
			assert.Equal(t, model.AgentEnvStatusDegraded, gotEnvAfter.Status)
			assert.Equal(t, res.StatusRevision, gotEnvAfter.UpdateAt)
		})

		t.Run("Round17_GraceOpRecoveryMonotonicConfigAndColdStartupStall", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     model.NewId(),
				Name:            "R17 GraceOp & Monotonic Env",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-a",
				AuthTokenHash:   model.NewId(),
			})
			require.NoError(t, err)

			// Major #2c: UpdateEnvironment config updates MUST advance UpdateAt monotonically (never move backward!).
			rev1, err := hs.UpdateEnvironmentStatusReturning(rctx, env.Id, model.AgentEnvStatusReady, "pod-a", now+50)
			require.NoError(t, err)
			staleCfg := env.Clone()
			staleCfg.Name = "Renamed Config"
			staleCfg.UpdateAt = rev1 - 100
			updatedCfg, err := hs.UpdateEnvironment(rctx, staleCfg)
			require.NoError(t, err)
			assert.Greater(t, updatedCfg.UpdateAt, rev1, "UpdateEnvironment must strictly advance updateat monotonically")

			// Major #1: ExpireDisconnectedEnvironmentForNode with graceOpID commits interrupts + clears owner;
			// retry after a simulated lost COMMIT reply MUST recover the exact committed run set via graceOpID
			// even if Pod B already reconnected and claimed ownership!
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			activeRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			graceOpID := model.NewId()
			opMarker := model.EncodePostRepairMarkerWithOp("runner_disconnected", graceOpID)
			firstRes, err := hs.ExpireDisconnectedEnvironmentForNode(rctx, env.Id, "pod-a", opMarker, "Disconnected", now+100)
			require.NoError(t, err)
			require.True(t, firstRes.Cleared)
			require.Len(t, firstRes.InterruptedRuns, 1)
			assert.Equal(t, activeRun.Id, firstRes.InterruptedRuns[0].Id)

			// Simulate Pod B taking ownership before Pod A retries after a lost COMMIT reply!
			_, err = hs.UpdateEnvironmentStatusReturning(rctx, env.Id, model.AgentEnvStatusReady, "pod-b", now+200)
			require.NoError(t, err)

			retryRes, err := hs.ExpireDisconnectedEnvironmentForNode(rctx, env.Id, "pod-a", opMarker, "Disconnected", now+250)
			require.NoError(t, err)
			require.True(t, retryRes.Cleared, "retry with same graceOpID must recover already-committed run set")
			require.True(t, retryRes.Recovered)
			require.Len(t, retryRes.InterruptedRuns, 1)
			assert.Equal(t, activeRun.Id, retryRes.InterruptedRuns[0].Id)
			assert.Equal(t, opMarker, retryRes.InterruptedRuns[0].PostRepairRawCode)

			// Major #4: Brand-new pooled connection whose TCP Connect succeeds immediately and then stalls
			// during TLS/PostgreSQL startup MUST abort within BeginBounded's acquisition deadline!
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			var acceptedConns []net.Conn
			var connMu sync.Mutex
			t.Cleanup(func() {
				_ = ln.Close()
				connMu.Lock()
				for _, c := range acceptedConns {
					_ = c.Close()
				}
				connMu.Unlock()
			})
			go func() {
				for {
					c, aErr := ln.Accept()
					if aErr != nil {
						return
					}
					connMu.Lock()
					acceptedConns = append(acceptedConns, c)
					connMu.Unlock()
					// Deliberately read startup bytes and never reply (simulating hung TLS/PG startup).
					go func(nc net.Conn) {
						buf := make([]byte, 512)
						for {
							if _, rErr := nc.Read(buf); rErr != nil {
								return
							}
						}
					}(c)
				}
			}()

			_, rewriteDSN := parseAndRewritePostgresDSN(t, *sqlStore.settings.DataSource)
			stallDSN := rewriteDSN(ln.Addr().String())
			connFactory, err := newTrackedPQConnector(stallDSN)
			require.NoError(t, err)
			rawStallDB := sql.OpenDB(connFactory)
			t.Cleanup(func() { _ = rawStallDB.Close() })
			rawStallDB.SetMaxOpenConns(2)
			stallWrapper := newSqlxDBWrapper(sqlx.NewDb(rawStallDB, model.DatabaseDriverPostgres), 5*time.Second, false)

			acquireCtx, acquireCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer acquireCancel()
			txCtx, txCancel := context.WithCancel(context.Background())
			defer txCancel()

			start := time.Now()
			tx, closeConn, beginErr := stallWrapper.BeginBounded(acquireCtx, txCtx, nil)
			elapsed := time.Since(start)
			if closeConn != nil {
				closeConn()
			}
			if tx != nil {
				_ = tx.Rollback()
			}
			require.Error(t, beginErr, "BeginBounded must fail promptly when cold TLS/PG startup stalls")
			assert.Less(t, elapsed, 1500*time.Millisecond, "cold startup stall must abort within acquisition deadline, not connect_timeout")
		})

		t.Run("Round18_Major2_Major3_Major4_MonotonicWritersSaveRunRevAndCheckTSAStall", func(t *testing.T) {
			now := model.GetMillis()
			env, err := hs.SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:        model.NewId(),
				Name:               "Round18 PG Env",
				ProvisionerKind:    model.AgentProvisionerExternal,
				Status:             model.AgentEnvStatusReady,
				ConnectedNodeId:    "pod-a",
				AuthTokenHash:      model.NewId(),
				WorkspaceRoot:      "/workspace",
				IdleSuspendMinutes: 10,
				LastActivityAt:     now - 20*60*1000,
				LastHeartbeatAt:    now - 20*60*1000,
				CreateAt:           now - 30*60*1000,
				UpdateAt:           now,
			})
			require.NoError(t, err)

			// Major #2c: TouchEnvironmentActivityReturning advances updateat strictly monotonically
			// even when passed an older timestamp (at <= env.UpdateAt).
			touchRev, err := hs.TouchEnvironmentActivityReturning(rctx, env.Id, env.UpdateAt-500)
			require.NoError(t, err)
			assert.Greater(t, touchRev, env.UpdateAt, "TouchEnvironmentActivity must monotonically advance updateat")

			// Major #2c: UpsertProviderInstancesForEnvReturning advances updateat strictly monotonically
			// and returns the exact committed row fields from the same SQL statement.
			provEnv, err := hs.UpsertProviderInstancesForEnvReturning(rctx, env.Id, []*model.AgentProviderInstance{{
				DriverKind:  model.AgentDriverCodex,
				InstanceKey: "default",
				DisplayName: "Codex",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
			}})
			require.NoError(t, err)
			require.NotNil(t, provEnv)
			assert.Equal(t, env.OwnerUserId, provEnv.OwnerUserId)
			assert.Equal(t, model.AgentEnvStatusReady, provEnv.Status)
			assert.Greater(t, provEnv.UpdateAt, touchRev, "UpsertProviderInstancesForEnv must monotonically advance updateat")

			// Major #3: SaveRun atomically captures parent environment's committed owner & revision inside SQL tx.
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   env.OwnerUserId,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				Title:         "R18 SaveRun Rev",
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			savedRun, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId:  th.Id,
				ResponsePostId: model.NewId(),
				DriverKind:     model.AgentDriverCodex,
				Status:         model.AgentRunStatusQueued,
			})
			require.NoError(t, err)
			assert.Equal(t, "pod-a", savedRun.AdmittedEnvNodeID, "SaveRun must capture parent ConnectedNodeId atomically")
			assert.Equal(t, provEnv.UpdateAt, savedRun.AdmittedEnvRevision, "SaveRun must capture parent UpdateAt revision atomically")
			require.NoError(t, hs.UpdateRunStatus(rctx, savedRun.Id, model.AgentRunStatusCompleted, "", "", "", nil, now+10))

			// Major #2: ReclaimStaleEnvironment returns monotonic StatusRevision from RETURNING updateat.
			reclaimRes, err := hs.ReclaimStaleEnvironment(rctx, env.Id, "pod-a", provEnv.UpdateAt+1000, now+20, "server_restarted", "restarted")
			require.NoError(t, err)
			require.True(t, reclaimRes.Reclaimed)
			assert.Greater(t, reclaimRes.StatusRevision, provEnv.UpdateAt, "ReclaimStaleEnvironment must populate monotonic StatusRevision")

			// Major #2: ClaimIdleEnvironmentForSuspendReturning returns monotonic statusRev.
			freshEnv, err := hs.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			claimed, claimRev, err := hs.ClaimIdleEnvironmentForSuspendReturning(rctx, env.Id, freshEnv.LastActivityAt, freshEnv.LastActivityAt+20*60*1000)
			require.NoError(t, err)
			require.True(t, claimed)
			assert.Greater(t, claimRev, reclaimRes.StatusRevision, "ClaimIdleEnvironmentForSuspendReturning must return monotonic statusRev")

			// Major #4: Real TCP server completing the PostgreSQL startup/auth handshake WITHOUT sending
			// default_transaction_read_only ParameterStatus, then withholding the target_session_attrs
			// (show transaction_read_only / checkTSA) response with connect_timeout=30 configured
			// (which causes pq/conn.go:301 to call cn.c.SetDeadline(time.Time{}) right before checkTSA).
			// acquiringNetConn MUST clamp that clear so BeginBounded aborts promptly within acquireCtx!
			_, rewriteDSN := parseAndRewritePostgresDSN(t, *sqlStore.settings.DataSource)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			var sawCheckTSA atomic.Bool
			var proxyMu sync.Mutex
			var proxyConns []net.Conn
			t.Cleanup(func() {
				_ = ln.Close()
				proxyMu.Lock()
				for _, c := range proxyConns {
					_ = c.Close()
				}
				proxyMu.Unlock()
			})

			go func() {
				for {
					clientConn, aErr := ln.Accept()
					if aErr != nil {
						return
					}
					proxyMu.Lock()
					proxyConns = append(proxyConns, clientConn)
					proxyMu.Unlock()

					go func(nc net.Conn) {
						defer func() { _ = nc.Close() }()
						// Read initial PostgreSQL StartupMessage (or SSLRequest followed by StartupMessage).
						var hdr [8]byte
						if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
							return
						}
						msgLen := int(binary.BigEndian.Uint32(hdr[0:4]))
						protoCode := binary.BigEndian.Uint32(hdr[4:8])
						if protoCode == 80877103 { // SSLRequest
							if _, wErr := nc.Write([]byte{'N'}); wErr != nil {
								return
							}
							if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
								return
							}
							msgLen = int(binary.BigEndian.Uint32(hdr[0:4]))
						}
						if msgLen > 8 && msgLen < 64*1024 {
							rem := make([]byte, msgLen-8)
							if _, rErr := io.ReadFull(nc, rem); rErr != nil {
								return
							}
						}
						// Send AuthenticationOk ('R', len=8, status=0) + ReadyForQuery ('Z', len=5, 'I')
						// omitting default_transaction_read_only ParameterStatus so pq runs checkTSA!
						startupResp := []byte{
							'R', 0, 0, 0, 8, 0, 0, 0, 0,
							'Z', 0, 0, 0, 5, 'I',
						}
						if _, wErr := nc.Write(startupResp); wErr != nil {
							return
						}
						// Read pq's checkTSA query ("show transaction_read_only") and stall indefinitely!
						buf := make([]byte, 4096)
						for {
							n, rErr := nc.Read(buf)
							if n > 0 && bytes.Contains(bytes.ToLower(buf[:n]), []byte("transaction_read_only")) {
								sawCheckTSA.Store(true)
							}
							if rErr != nil {
								return
							}
						}
					}(clientConn)
				}
			}()

			baseProxyDSN := rewriteDSN(ln.Addr().String())
			var checkTSADSN string
			if strings.HasPrefix(baseProxyDSN, "postgres://") || strings.HasPrefix(baseProxyDSN, "postgresql://") {
				u, uErr := url.Parse(baseProxyDSN)
				require.NoError(t, uErr)
				q := u.Query()
				q.Set("sslmode", "disable")
				q.Set("connect_timeout", "30")
				q.Set("target_session_attrs", "read-write")
				u.RawQuery = q.Encode()
				checkTSADSN = u.String()
			} else {
				checkTSADSN = baseProxyDSN + " sslmode=disable connect_timeout=30 target_session_attrs=read-write"
			}

			tsaConnector, err := newTrackedPQConnector(checkTSADSN)
			require.NoError(t, err)
			rawTSADB := sql.OpenDB(tsaConnector)
			t.Cleanup(func() { _ = rawTSADB.Close() })
			rawTSADB.SetMaxOpenConns(2)
			tsaWrapper := newSqlxDBWrapper(sqlx.NewDb(rawTSADB, model.DatabaseDriverPostgres), 5*time.Second, false)

			acquireCtx, acquireCancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
			defer acquireCancel()
			txCtx, txCancel := context.WithCancel(context.Background())
			defer txCancel()

			start := time.Now()
			tx, closeConn, beginErr := tsaWrapper.BeginBounded(acquireCtx, txCtx, nil)
			elapsed := time.Since(start)
			if tx != nil {
				_ = tx.Rollback()
			}
			if closeConn != nil {
				closeConn()
			}
			require.True(t, sawCheckTSA.Load(), "server must have completed PostgreSQL startup and intercepted pq checkTSA (show transaction_read_only)")
			require.Error(t, beginErr, "BeginBounded must abort promptly when pq checkTSA stalls even with connect_timeout=30")
			assert.Less(t, elapsed, 1500*time.Millisecond, "checkTSA stall must abort within acquireCtx budget, never hang past pq deadline clear")
		})

		t.Run("Round19_ConditionalPostUpdate_TouchReady_PendingRevoked", func(t *testing.T) {
			ownerID := model.NewId()
			env := &model.AgentEnvironment{
				OwnerUserId:        ownerID,
				Name:               "Round19 SQL Test",
				ProvisionerKind:    model.AgentProvisionerK8s,
				Status:             model.AgentEnvStatusReady,
				ConnectedNodeId:    "pod-a",
				LastHeartbeatAt:    model.GetMillis(),
				LastActivityAt:     1000,
				WorkspaceRoot:      "/workspace",
				IdleSuspendMinutes: 15,
			}
			savedEnv, err := hs.SaveEnvironment(rctx, env)
			require.NoError(t, err)

			// Major #3: TouchReadyEnvironmentActivity succeeds when ready returning authoritative (status, lastActivityAt, updateAt),
			// and returns updated=false once another pod concurrently transitions env away from ready (e.g. suspended).
			st, lastAct, rev1, ok, err := hs.TouchReadyEnvironmentActivity(rctx, savedEnv.Id, 2000)
			require.NoError(t, err)
			require.True(t, ok)
			assert.Equal(t, model.AgentEnvStatusReady, st)
			assert.Equal(t, int64(2000), lastAct)
			assert.Greater(t, rev1, savedEnv.UpdateAt)

			suspRev, err := hs.UpdateEnvironmentStatusReturning(rctx, savedEnv.Id, model.AgentEnvStatusSuspended, "", 0)
			require.NoError(t, err)
			assert.Greater(t, suspRev, rev1)

			_, _, _, okAfterSuspend, err := hs.TouchReadyEnvironmentActivity(rctx, savedEnv.Id, 3000)
			require.NoError(t, err)
			assert.False(t, okAfterSuspend, "TouchReadyEnvironmentActivity must return updated=false once env is suspended")

			// Major #8: ListPendingRevokedRunsByEnvironment returns ONLY interrupted access_revoked_pending rows
			// (NEVER active running/queued rows or completed rows), and TransitionPendingRevokedRunsToCode
			// stamps a durable post-repair marker cleanly.
			th, err := hs.SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   ownerID,
				EnvironmentId: savedEnv.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)

			rRevoked, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: "access_revoked_pending",
				CompletedAt: model.GetMillis(),
			})
			require.NoError(t, err)
			rActive, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			rDone, err := hs.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusCompleted, CompletedAt: model.GetMillis(),
			})
			require.NoError(t, err)

			pendingRevoked, err := hs.ListPendingRevokedRunsByEnvironment(rctx, savedEnv.Id)
			require.NoError(t, err)
			require.Len(t, pendingRevoked, 1, "ListPendingRevokedRunsByEnvironment must exclude active and completed runs")
			assert.Equal(t, rRevoked.Id, pendingRevoked[0].Id)

			repairMarker := model.EncodePostRepairMarker("access_revoked")
			require.NoError(t, hs.TransitionPendingRevokedRunsToCode(rctx, savedEnv.Id, []string{rRevoked.Id, rActive.Id, rDone.Id}, repairMarker))
			gotRevoked, err := hs.GetRun(rctx, rRevoked.Id)
			require.NoError(t, err)
			assert.Equal(t, "access_revoked", gotRevoked.ErrorCode)
			assert.True(t, gotRevoked.PostRepairPending)
			assert.Equal(t, repairMarker, gotRevoked.PostRepairRawCode)
			gotActive, err := hs.GetRun(rctx, rActive.Id)
			require.NoError(t, err)
			assert.Equal(t, model.AgentRunStatusRunning, gotActive.Status)

			// Round 20 Major #8: PostStore.UpdateIfUnmodified succeeds on matching UpdateAt + nonterminal status,
			// creates an edit-history archive row, bumps root-post UpdateAt, and rejects with *store.ErrConflict
			// on stale UpdateAt or already-terminal harness_status without creating extra archive rows!
			ch := &model.Channel{TeamId: model.NewId(), DisplayName: "R20", Name: "r20-" + model.NewId(), Type: model.ChannelTypeOpen}
			savedCh, err := ss.Channel().Save(rctx, ch, -1)
			require.NoError(t, err)
			rootPost, err := ss.Post().Save(rctx, &model.Post{
				UserId:    ownerID,
				ChannelId: savedCh.Id,
				Message:   "root prompt",
			})
			require.NoError(t, err)
			rootUpdateBefore := rootPost.UpdateAt
			savedPost, err := ss.Post().Save(rctx, &model.Post{
				UserId:    ownerID,
				ChannelId: savedCh.Id,
				RootId:    rootPost.Id,
				Message:   "prefix",
				Props:     model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
			})
			require.NoError(t, err)
			staleUpdateAt := savedPost.UpdateAt

			// Pod A writes "prefix + tail" and marks interrupted cleanly.
			newPostA := savedPost.Clone()
			newPostA.Message = "prefix + tail"
			newPostA.AddProp("harness_status", string(model.AgentRunStatusInterrupted))
			winner, err := ss.Post().UpdateIfUnmodified(rctx, newPostA, savedPost, staleUpdateAt, true)
			require.NoError(t, err)
			assert.Equal(t, "prefix + tail", winner.Message)
			assert.Greater(t, winner.UpdateAt, staleUpdateAt)

			// Verify edit-history archive row was created AND root-post UpdateAt was bumped.
			var historyCount int
			err = sqlStore.GetMaster().Get(&historyCount, `SELECT COUNT(*) FROM Posts WHERE OriginalId = $1 AND DeleteAt > 0`, savedPost.Id)
			require.NoError(t, err)
			assert.Equal(t, 1, historyCount, "UpdateIfUnmodified must archive the pre-edit post version")
			updatedRoot, err := ss.Post().GetSingle(rctx, rootPost.Id, false)
			require.NoError(t, err)
			assert.GreaterOrEqual(t, updatedRoot.UpdateAt, rootUpdateBefore, "UpdateIfUnmodified must update root post timestamp")

			// Pod B retries with staleUpdateAt OR even winner.UpdateAt (now terminal) -> MUST fail with ErrConflict!
			var conflict *store.ErrConflict
			loserStale := savedPost.Clone()
			loserStale.Message = "prefix"
			loserStale.AddProp("harness_status", string(model.AgentRunStatusInterrupted))
			_, err = ss.Post().UpdateIfUnmodified(rctx, loserStale, savedPost, staleUpdateAt, true)
			require.Error(t, err)
			require.ErrorAs(t, err, &conflict)

			loserTerminal := winner.Clone()
			loserTerminal.Message = "prefix"
			loserTerminal.AddProp("harness_status", string(model.AgentRunStatusInterrupted))
			_, err = ss.Post().UpdateIfUnmodified(rctx, loserTerminal, winner, winner.UpdateAt, true)
			require.Error(t, err)
			require.ErrorAs(t, err, &conflict)

			// Conflicting updates must NOT create extra edit-history rows or overwrite winner.
			err = sqlStore.GetMaster().Get(&historyCount, `SELECT COUNT(*) FROM Posts WHERE OriginalId = $1 AND DeleteAt > 0`, savedPost.Id)
			require.NoError(t, err)
			assert.Equal(t, 1, historyCount, "conflicting UpdateIfUnmodified must not create extra archive rows")

			persisted, err := ss.Post().GetSingle(rctx, savedPost.Id, false)
			require.NoError(t, err)
			assert.Equal(t, "prefix + tail", persisted.Message, "competing update must never overwrite finalized post")

			// Round 20 Major #9 + Round 21 Minor #9: deadline-free outer context (context.Background())
			// + connect_timeout=1 where startup succeeds quickly and checkTSA stalls forever -> MUST
			// confirm receipt of the TSA query and abort promptly via dialCtx deadline, with an
			// independent socket-closing watchdog so a regression fails fast instead of hanging!
			_, rewriteStallDSN := parseAndRewritePostgresDSN(t, *sqlStore.settings.DataSource)
			lnStall, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			t.Cleanup(func() { _ = lnStall.Close() })
			stallDone := make(chan struct{})
			tsaReceived := make(chan struct{})
			var closeAcceptedMu sync.Mutex
			var acceptedConn net.Conn
			t.Cleanup(func() {
				close(stallDone)
				closeAcceptedMu.Lock()
				if acceptedConn != nil {
					_ = acceptedConn.Close()
				}
				closeAcceptedMu.Unlock()
			})
			go func() {
				nc, aErr := lnStall.Accept()
				if aErr != nil {
					return
				}
				closeAcceptedMu.Lock()
				acceptedConn = nc
				closeAcceptedMu.Unlock()
				defer func() { _ = nc.Close() }()
				var hdr [8]byte
				if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
					return
				}
				msgLen := int(binary.BigEndian.Uint32(hdr[0:4]))
				protoCode := binary.BigEndian.Uint32(hdr[4:8])
				if protoCode == 80877103 {
					_, _ = nc.Write([]byte{'N'})
					if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
						return
					}
					msgLen = int(binary.BigEndian.Uint32(hdr[0:4]))
				}
				if msgLen > 8 && msgLen < 64*1024 {
					rem := make([]byte, msgLen-8)
					if _, rErr := io.ReadFull(nc, rem); rErr != nil {
						return
					}
				}
				// Startup completes fast; read the incoming checkTSA query to confirm pq reached checkTSA,
				// then intentionally NEVER reply.
				_, _ = nc.Write([]byte{'R', 0, 0, 0, 8, 0, 0, 0, 0, 'Z', 0, 0, 0, 5, 'I'})
				qBuf := make([]byte, 512)
				if n, rErr := nc.Read(qBuf); rErr == nil && n > 0 && qBuf[0] == 'Q' {
					close(tsaReceived)
				}
				<-stallDone
			}()
			baseStallDSN := rewriteStallDSN(lnStall.Addr().String())
			stallDSN := overridePostgresDSNParams(t, baseStallDSN, map[string]string{
				"sslmode":              "disable",
				"connect_timeout":      "1",
				"target_session_attrs": "read-write",
			})
			stallConnector, err := newTrackedPQConnector(stallDSN)
			require.NoError(t, err)
			type stallResult struct {
				conn    driver.Conn
				err     error
				elapsed time.Duration
			}
			stallResCh := make(chan stallResult, 1)
			go func() {
				t0 := time.Now()
				c, cErr := stallConnector.Connect(context.Background())
				stallResCh <- stallResult{conn: c, err: cErr, elapsed: time.Since(t0)}
			}()
			select {
			case <-tsaReceived:
			case <-time.After(3 * time.Second):
				closeAcceptedMu.Lock()
				if acceptedConn != nil {
					_ = acceptedConn.Close()
				}
				closeAcceptedMu.Unlock()
				t.Fatal("proxy never received checkTSA query from pq")
			}
			select {
			case res := <-stallResCh:
				if res.conn != nil {
					_ = res.conn.Close()
				}
				require.Error(t, res.err, "deadline-free Connect(context.Background()) with connect_timeout=1 must abort stalled checkTSA")
				assert.Less(t, res.elapsed, 3*time.Second, "stalled checkTSA with connect_timeout=1 must abort promptly, not hang indefinitely")
			case <-time.After(4 * time.Second):
				closeAcceptedMu.Lock()
				if acceptedConn != nil {
					_ = acceptedConn.Close()
				}
				closeAcceptedMu.Unlock()
				t.Fatal("Connect(context.Background()) hung past watchdog timeout during stalled checkTSA")
			}

			// CodeRabbit #4875560059: verify the reverse timeout ordering (connect_timeout=1 shorter than
			// outer Connect deadline=4s): startup succeeds quickly, pq clears its deadline before checkTSA,
			// and checkTSA completes after 1.3s (> connect_timeout=1s, < outer 4s) without prematurely timing out!
			_, rewriteRevDSN := parseAndRewritePostgresDSN(t, *sqlStore.settings.DataSource)
			lnRev, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			t.Cleanup(func() { _ = lnRev.Close() })
			go func() {
				nc, aErr := lnRev.Accept()
				if aErr != nil {
					return
				}
				defer func() { _ = nc.Close() }()
				var hdr [8]byte
				if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
					return
				}
				msgLen := int(binary.BigEndian.Uint32(hdr[0:4]))
				protoCode := binary.BigEndian.Uint32(hdr[4:8])
				if protoCode == 80877103 {
					_, _ = nc.Write([]byte{'N'})
					if _, rErr := io.ReadFull(nc, hdr[:]); rErr != nil {
						return
					}
					msgLen = int(binary.BigEndian.Uint32(hdr[0:4]))
				}
				if msgLen > 8 && msgLen < 64*1024 {
					rem := make([]byte, msgLen-8)
					if _, rErr := io.ReadFull(nc, rem); rErr != nil {
						return
					}
				}
				// Startup completes fast (without default_transaction_read_only so pq runs checkTSA).
				_, _ = nc.Write([]byte{'R', 0, 0, 0, 8, 0, 0, 0, 0, 'Z', 0, 0, 0, 5, 'I'})
				// Answer pq's checkTSA simple queries ("show transaction_read_only", "select pg_catalog.pg_is_in_recovery()").
				// Delay the first query reply to 1.25s (> connect_timeout=1s, < outer deadline=4s).
				qBuf := make([]byte, 512)
				first := true
				for {
					n, rErr := nc.Read(qBuf)
					if rErr != nil || n == 0 || qBuf[0] == 'X' {
						return
					}
					if first {
						first = false
						time.Sleep(1250 * time.Millisecond)
					}
					val := []byte("off")
					if strings.Contains(string(qBuf[:n]), "pg_is_in_recovery") {
						val = []byte("f")
					}
					rowDescBody := []byte{
						0, 1,
						'c', 'o', 'l', 0,
						0, 0, 0, 0, 0, 0, 0, 0, 0, 25, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0,
					}
					rowDesc := make([]byte, 5+len(rowDescBody))
					rowDesc[0] = 'T'
					binary.BigEndian.PutUint32(rowDesc[1:5], uint32(4+len(rowDescBody)))
					copy(rowDesc[5:], rowDescBody)

					dataRow := make([]byte, 5+2+4+len(val))
					dataRow[0] = 'D'
					binary.BigEndian.PutUint32(dataRow[1:5], uint32(4+2+4+len(val)))
					binary.BigEndian.PutUint16(dataRow[5:7], 1)
					binary.BigEndian.PutUint32(dataRow[7:11], uint32(len(val)))
					copy(dataRow[11:], val)

					cmdDone := []byte{'C', 0, 0, 0, 9, 'S', 'H', 'O', 'W', 0}
					ready := []byte{'Z', 0, 0, 0, 5, 'I'}
					_, _ = nc.Write(rowDesc)
					_, _ = nc.Write(dataRow)
					_, _ = nc.Write(cmdDone)
					_, _ = nc.Write(ready)
				}
			}()

			baseRevDSN := rewriteRevDSN(lnRev.Addr().String())
			revDSN := overridePostgresDSNParams(t, baseRevDSN, map[string]string{
				"sslmode":              "disable",
				"connect_timeout":      "1",
				"target_session_attrs": "read-write",
			})
			revConnector, err := newTrackedPQConnector(revDSN)
			require.NoError(t, err)
			outerCtx, outerCancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer outerCancel()
			conn, connErr := revConnector.Connect(outerCtx)
			require.NoError(t, connErr, "checkTSA taking 1.25s (> connect_timeout=1s, < outer 4s) must succeed using outer Connect deadline")
			if conn != nil {
				_ = conn.Close()
			}
		})

		t.Run("Round22_Major6_UpdateIfUnmodified_StalledBeginProxyBoundsWithQueryTimeout", func(t *testing.T) {
			if sqlStore.DriverName() != model.DatabaseDriverPostgres {
				t.Skip("TCP proxy BEGIN-deadline test requires PostgreSQL")
			}

			origDSN := *sqlStore.settings.DataSource
			targetHostPort, rewriteDSN := parseAndRewritePostgresDSN(t, origDSN)

			var armSuppress atomic.Bool
			beginSeenCh := make(chan struct{}, 1)
			releaseProxy := make(chan struct{})
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			var proxyWG sync.WaitGroup
			t.Cleanup(func() {
				close(releaseProxy)
				_ = ln.Close()
				proxyWG.Wait()
			})

			proxyWG.Go(func() {
				for {
					cc, acceptErr := ln.Accept()
					if acceptErr != nil {
						return
					}
					clientConn := cc
					proxyWG.Go(func() {
						defer clientConn.Close()
						serverConn, dialErr := net.DialTimeout("tcp", targetHostPort, 5*time.Second)
						if dialErr != nil {
							return
						}
						defer serverConn.Close()

						var suppressReply atomic.Bool
						proxyWG.Go(func() {
							buf := make([]byte, 4096)
							for {
								n, rErr := serverConn.Read(buf)
								if n > 0 && !suppressReply.Load() {
									if _, wErr := clientConn.Write(buf[:n]); wErr != nil {
										return
									}
								}
								if rErr != nil {
									if !suppressReply.Load() {
										_ = clientConn.Close()
									}
									return
								}
							}
						})

						// Forward startup packet(s).
						var hdr4 [4]byte
						for {
							if _, rErr := io.ReadFull(clientConn, hdr4[:]); rErr != nil {
								return
							}
							pktLen := int(binary.BigEndian.Uint32(hdr4[:]))
							if pktLen < 4 || pktLen > 1<<20 {
								return
							}
							body := make([]byte, pktLen-4)
							if _, rErr := io.ReadFull(clientConn, body); rErr != nil {
								return
							}
							if _, wErr := serverConn.Write(append(hdr4[:], body...)); wErr != nil {
								return
							}
							if pktLen == 8 && binary.BigEndian.Uint32(body) == 80877103 {
								continue
							}
							break
						}

						// Forward framed frontend messages; suppress server reply on BEGIN when armed!
						var msgHdr [5]byte
						for {
							if _, rErr := io.ReadFull(clientConn, msgHdr[:]); rErr != nil {
								return
							}
							msgType := msgHdr[0]
							msgLen := int(binary.BigEndian.Uint32(msgHdr[1:5]))
							if msgLen < 4 || msgLen > 4<<20 {
								return
							}
							payload := make([]byte, msgLen-4)
							if _, rErr := io.ReadFull(clientConn, payload); rErr != nil {
								return
							}
							if armSuppress.Load() && msgType == 'Q' && bytes.Contains(bytes.ToUpper(payload), []byte("BEGIN")) {
								suppressReply.Store(true)
								select {
								case beginSeenCh <- struct{}{}:
								default:
								}
								_, _ = serverConn.Write(append(msgHdr[:], payload...))
								<-releaseProxy
								return
							}
							if _, wErr := serverConn.Write(append(msgHdr[:], payload...)); wErr != nil {
								return
							}
						}
					})
				}
			})

			// Open a tracked SqlStore through the proxy with QueryTimeout=1s.
			proxyDSN := rewriteDSN(ln.Addr().String())
			proxySettings := *sqlStore.settings
			proxySettings.DataSource = &proxyDSN
			proxySettings.DataSourceReplicas = []string{}
			proxySettings.DataSourceSearchReplicas = []string{}
			proxySettings.MaxOpenConns = model.NewPointer(2)
			proxySettings.MaxIdleConns = model.NewPointer(1)
			proxySettings.QueryTimeout = model.NewPointer(1)

			proxyStore, err := New(proxySettings, rctx.Logger(), nil)
			require.NoError(t, err)
			t.Cleanup(proxyStore.Close)

			// Seed a post cleanly BEFORE arming BEGIN suppression.
			ownerID := model.NewId()
			ch := &model.Channel{TeamId: model.NewId(), DisplayName: "R22 M6", Name: "r22-m6-" + model.NewId(), Type: model.ChannelTypeOpen}
			savedCh, err := proxyStore.Channel().Save(rctx, ch, -1)
			require.NoError(t, err)
			savedPost, err := proxyStore.Post().Save(rctx, &model.Post{
				UserId:    ownerID,
				ChannelId: savedCh.Id,
				Message:   "prefix",
				Props:     model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
			})
			require.NoError(t, err)

			// Arm BEGIN reply suppression and call UpdateIfUnmodified with a LONGER caller deadline (10s)
			// than QueryTimeout (1s) -> MUST abort promptly via BeginBounded + QueryTimeout (~1s, <3s)!
			armSuppress.Store(true)
			longCtx, longCancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer longCancel()
			newPost := savedPost.Clone()
			newPost.Message = "prefix + tail"
			newPost.AddProp("harness_status", string(model.AgentRunStatusInterrupted))

			start := time.Now()
			_, updErr := proxyStore.Post().UpdateIfUnmodified(rctx.WithContext(longCtx), newPost, savedPost, savedPost.UpdateAt, true)
			elapsed := time.Since(start)
			armSuppress.Store(false)

			select {
			case <-beginSeenCh:
			default:
				t.Fatal("proxy did not observe BEGIN for UpdateIfUnmodified")
			}
			require.Error(t, updErr, "UpdateIfUnmodified must fail when BEGIN reply is withheld")
			assert.Less(t, elapsed, 3*time.Second, "UpdateIfUnmodified must clamp longer caller deadline to QueryTimeout (1s) and abort stalled BEGIN promptly")
		})

		t.Run("Round23_Major4_UpdateIfUnmodified_early_caller_cancel_with_stalled_ROLLBACK_does_not_hang", func(t *testing.T) {
			dsn := model.SafeDereference(sqlStore.settings.DataSource)
			require.NotEmpty(t, dsn)
			targetHostPort, rewriteDSN := parseAndRewritePostgresDSN(t, dsn)

			var armRollbackSuppress atomic.Bool
			forUpdateSeenCh := make(chan struct{}, 1)
			rollbackSeenCh := make(chan struct{}, 1)
			releaseProxy := make(chan struct{})

			ln, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			var proxyWG sync.WaitGroup
			t.Cleanup(func() {
				close(releaseProxy)
				_ = ln.Close()
				proxyWG.Wait()
			})

			proxyWG.Go(func() {
				for {
					clientConn, aErr := ln.Accept()
					if aErr != nil {
						return
					}
					proxyWG.Go(func() {
						defer clientConn.Close()
						serverConn, dialErr := net.DialTimeout("tcp", targetHostPort, 5*time.Second)
						if dialErr != nil {
							return
						}
						defer serverConn.Close()

						var suppressReply atomic.Bool
						proxyWG.Go(func() {
							buf := make([]byte, 4096)
							for {
								n, rErr := serverConn.Read(buf)
								if n > 0 && !suppressReply.Load() {
									if _, wErr := clientConn.Write(buf[:n]); wErr != nil {
										return
									}
								}
								if rErr != nil {
									if !suppressReply.Load() {
										_ = clientConn.Close()
									}
									return
								}
							}
						})

						// Forward startup packet(s).
						var hdr4 [4]byte
						for {
							if _, rErr := io.ReadFull(clientConn, hdr4[:]); rErr != nil {
								return
							}
							pktLen := int(binary.BigEndian.Uint32(hdr4[:]))
							if pktLen < 4 || pktLen > 1<<20 {
								return
							}
							body := make([]byte, pktLen-4)
							if _, rErr := io.ReadFull(clientConn, body); rErr != nil {
								return
							}
							if _, wErr := serverConn.Write(append(hdr4[:], body...)); wErr != nil {
								return
							}
							if pktLen == 8 && binary.BigEndian.Uint32(body) == 80877103 {
								continue
							}
							break
						}

						// Forward framed frontend messages; signal on FOR UPDATE and withhold reply on ROLLBACK.
						var msgHdr [5]byte
						for {
							if _, rErr := io.ReadFull(clientConn, msgHdr[:]); rErr != nil {
								return
							}
							msgType := msgHdr[0]
							msgLen := int(binary.BigEndian.Uint32(msgHdr[1:5]))
							if msgLen < 4 || msgLen > 4<<20 {
								return
							}
							payload := make([]byte, msgLen-4)
							if _, rErr := io.ReadFull(clientConn, payload); rErr != nil {
								return
							}
							upper := bytes.ToUpper(payload)
							if (msgType == 'Q' || msgType == 'P') && bytes.Contains(upper, []byte("FOR UPDATE")) {
								select {
								case forUpdateSeenCh <- struct{}{}:
								default:
								}
							}
							if armRollbackSuppress.Load() && (msgType == 'Q' || msgType == 'P') && bytes.Contains(upper, []byte("ROLLBACK")) {
								suppressReply.Store(true)
								select {
								case rollbackSeenCh <- struct{}{}:
								default:
								}
								_, _ = serverConn.Write(append(msgHdr[:], payload...))
								<-releaseProxy
								return
							}
							if _, wErr := serverConn.Write(append(msgHdr[:], payload...)); wErr != nil {
								return
							}
						}
					})
				}
			})

			proxyDSN := rewriteDSN(ln.Addr().String())
			proxySettings := *sqlStore.settings
			proxySettings.DataSource = &proxyDSN
			proxySettings.DataSourceReplicas = []string{}
			proxySettings.DataSourceSearchReplicas = []string{}
			proxySettings.MaxOpenConns = model.NewPointer(2)
			proxySettings.MaxIdleConns = model.NewPointer(1)
			proxySettings.QueryTimeout = model.NewPointer(5)

			proxyStore, err := New(proxySettings, rctx.Logger(), nil)
			require.NoError(t, err)
			t.Cleanup(proxyStore.Close)

			ownerID := model.NewId()
			ch := &model.Channel{TeamId: model.NewId(), DisplayName: "R23 M4", Name: "r23-m4-" + model.NewId(), Type: model.ChannelTypeOpen}
			savedCh, err := proxyStore.Channel().Save(rctx, ch, -1)
			require.NoError(t, err)
			savedPost, err := proxyStore.Post().Save(rctx, &model.Post{
				UserId:    ownerID,
				ChannelId: savedCh.Id,
				Message:   "prefix",
				Props:     model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
			})
			require.NoError(t, err)

			// (a) Deterministic sql.ErrTxDone test: start an in-flight rollback on detTx (just like
			// database/sql's async awaitDone goroutine) that sends ROLLBACK and blocks on the proxy's
			// withheld reply while holding tx.dc.Lock(), THEN invoke RollbackWithAbsoluteDeadline with
			// a still-future deadline (and non-cancelled ctx!) followed by closeConn().
			// RollbackWithAbsoluteDeadline MUST observe sql.ErrTxDone AND poison/close the socket
			// instead of clearing its TCP deadline and hanging closeConn()!
			armRollbackSuppress.Store(true)
			detCtx, detCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer detCancel()
			detTx, detCloseConn, detErr := proxyStore.GetMaster().BeginBounded(detCtx, detCtx, nil)
			require.NoError(t, detErr)
			detTx.SetTransportDeadline(time.Now().Add(5 * time.Second))
			inFlightRollbackDone := make(chan error, 1)
			go func() {
				inFlightRollbackDone <- detTx.tx.Rollback()
			}()
			select {
			case <-rollbackSeenCh:
			case <-time.After(3 * time.Second):
				t.Fatal("proxy did not observe in-flight ROLLBACK")
			}
			rbStart := time.Now()
			rbErr := detTx.RollbackWithAbsoluteDeadline(time.Now().Add(5 * time.Second))
			detCloseConn()
			assert.ErrorIs(t, rbErr, sql.ErrTxDone, "RollbackWithAbsoluteDeadline must observe sql.ErrTxDone when another goroutine already claimed rollback")
			assert.Less(t, time.Since(rbStart), 2*time.Second, "RollbackWithAbsoluteDeadline + closeConn must return promptly after sql.ErrTxDone with withheld ROLLBACK reply")
			select {
			case inFlightErr := <-inFlightRollbackDone:
				require.Error(t, inFlightErr, "in-flight ROLLBACK goroutine must unblock with error after poisonAndClose")
			case <-time.After(2 * time.Second):
				t.Fatal("in-flight ROLLBACK goroutine did not unblock after poisonAndClose")
			}

			// (b) End-to-end UpdateIfUnmodified early caller cancel while blocked on FOR UPDATE
			// with withheld ROLLBACK replies.
			holderTx, err := sqlStore.GetMaster().Begin()
			require.NoError(t, err)
			defer func() { _ = holderTx.Rollback() }()
			var lockedID string
			require.NoError(t, holderTx.Get(&lockedID, "SELECT Id FROM Posts WHERE Id = $1 FOR UPDATE", savedPost.Id))

			callerCtx, callerCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer callerCancel()

			newPost := savedPost.Clone()
			newPost.Message = "prefix + tail"
			newPost.AddProp("harness_status", string(model.AgentRunStatusInterrupted))

			doneCh := make(chan error, 1)
			go func() {
				_, uErr := proxyStore.Post().UpdateIfUnmodified(rctx.WithContext(callerCtx), newPost, savedPost, savedPost.UpdateAt, true)
				doneCh <- uErr
			}()

			// Wait until UpdateIfUnmodified's FOR UPDATE is in flight, then cancel early!
			select {
			case <-forUpdateSeenCh:
			case <-time.After(3 * time.Second):
				t.Fatal("proxy did not observe FOR UPDATE from UpdateIfUnmodified")
			}
			time.Sleep(40 * time.Millisecond)
			cancelStart := time.Now()
			callerCancel()

			select {
			case updErr := <-doneCh:
				require.Error(t, updErr, "cancelled UpdateIfUnmodified must return an error")
				assert.Less(t, time.Since(cancelStart), 2*time.Second,
					"UpdateIfUnmodified must poison/close the connection and return promptly when ROLLBACK reply is withheld after early caller cancel")
			case <-time.After(4 * time.Second):
				t.Fatal("UpdateIfUnmodified hung during uncommitted rollback cleanup / closeConn after early caller cancel")
			}
		})

		t.Run("Round23_Major5_UpdateIfUnmodified_cold_maxPostSize_succeeds_with_MaxOpenConns_1", func(t *testing.T) {
			dsn := model.SafeDereference(sqlStore.settings.DataSource)
			require.NotEmpty(t, dsn)

			// Seed a post via the outer sqlStore so coldStore's maxPostSizeCached remains completely cold (0).
			ownerID := model.NewId()
			ch := &model.Channel{TeamId: model.NewId(), DisplayName: "R23 M5", Name: "r23-m5-" + model.NewId(), Type: model.ChannelTypeOpen}
			savedCh, err := sqlStore.Channel().Save(rctx, ch, -1)
			require.NoError(t, err)
			savedPost, err := sqlStore.Post().Save(rctx, &model.Post{
				UserId:    ownerID,
				ChannelId: savedCh.Id,
				Message:   "cold prefix",
				Props:     model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
			})
			require.NoError(t, err)

			// Open a fresh SqlStore with zero replicas, let New() finish schema checks, then clamp
			// MaxOpenConns=1 so any second pool checkout while holding tx would immediately self-deadlock!
			coldSettings := *sqlStore.settings
			coldSettings.DataSource = &dsn
			coldSettings.DataSourceReplicas = []string{}
			coldSettings.DataSourceSearchReplicas = []string{}
			coldSettings.MaxOpenConns = model.NewPointer(2)
			coldSettings.MaxIdleConns = model.NewPointer(1)
			coldSettings.QueryTimeout = model.NewPointer(3)

			coldStore, err := New(coldSettings, rctx.Logger(), nil)
			require.NoError(t, err)
			t.Cleanup(coldStore.Close)
			coldStore.GetMaster().DB().SetMaxOpenConns(1)
			coldStore.GetMaster().DB().SetMaxIdleConns(1)

			coldPostStore, ok := coldStore.Post().(*SqlPostStore)
			require.True(t, ok, "expected *SqlPostStore")
			require.Zero(t, coldPostStore.maxPostSizeCached.Load(), "maxPostSizeCached must start cold (0)")

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			newPost := savedPost.Clone()
			newPost.Message = "cold prefix + tail"
			newPost.AddProp("harness_status", string(model.AgentRunStatusInterrupted))

			start := time.Now()
			updated, err := coldStore.Post().UpdateIfUnmodified(rctx.WithContext(ctx), newPost, savedPost, savedPost.UpdateAt, true)
			require.NoError(t, err, "UpdateIfUnmodified must compute cold maxPostSize inside tx without deadlocking a MaxOpenConns=1 pool")
			assert.Less(t, time.Since(start), 2*time.Second)
			assert.Equal(t, "cold prefix + tail", updated.Message)
			assert.Greater(t, coldPostStore.maxPostSizeCached.Load(), int64(0), "successful in-tx maxPostSize query must populate cache")
		})

		t.Run("Round24_Minor4_ExecuteFencedForEnvAndRun_owner_mismatch_reuses_healthy_pg_backend_pid", func(t *testing.T) {
			dsn := model.SafeDereference(sqlStore.settings.DataSource)
			require.NotEmpty(t, dsn)

			ownerID := model.NewId()
			env, err := sqlStore.AgentHarness().SaveEnvironment(rctx, &model.AgentEnvironment{
				OwnerUserId:     ownerID,
				Name:            "R24 Minor4 PID Reuse",
				ProvisionerKind: model.AgentProvisionerExternal,
				Status:          model.AgentEnvStatusReady,
				ConnectedNodeId: "pod-owner",
				WorkspaceRoot:   "/workspace",
			})
			require.NoError(t, err)
			th, err := sqlStore.AgentHarness().SaveThread(rctx, &model.AgentThread{
				OwnerUserId:   ownerID,
				EnvironmentId: env.Id,
				ChannelId:     model.NewId(),
				RootPostId:    model.NewId(),
				BotUserId:     model.NewId(),
				DriverKind:    model.AgentDriverCodex,
			})
			require.NoError(t, err)
			run, err := sqlStore.AgentHarness().SaveRun(rctx, &model.AgentRun{
				AgentThreadId:  th.Id,
				ResponsePostId: model.NewId(),
				DriverKind:     model.AgentDriverCodex,
				Status:         model.AgentRunStatusRunning,
			})
			require.NoError(t, err)

			pidSettings := *sqlStore.settings
			pidSettings.DataSource = &dsn
			pidSettings.DataSourceReplicas = []string{}
			pidSettings.DataSourceSearchReplicas = []string{}
			pidSettings.MaxOpenConns = model.NewPointer(2)
			pidSettings.MaxIdleConns = model.NewPointer(1)
			pidSettings.QueryTimeout = model.NewPointer(3)

			pidStore, err := New(pidSettings, rctx.Logger(), nil)
			require.NoError(t, err)
			t.Cleanup(pidStore.Close)
			pidStore.GetMaster().DB().SetMaxOpenConns(1)
			pidStore.GetMaster().DB().SetMaxIdleConns(1)

			var pidBefore int
			require.NoError(t, pidStore.GetMaster().Get(&pidBefore, "SELECT pg_backend_pid()"))
			require.Greater(t, pidBefore, 0)

			// Consecutive ordinary owner mismatches MUST roll back cleanly and return the healthy
			// connection to the pool (keeping the exact same pg_backend_pid, zero re-handshake!).
			for i := range 2 {
				called := false
				fenced, fErr := pidStore.AgentHarness().ExecuteFencedForEnvAndRun(rctx, env.Id, run.Id, "pod-wrong", true, func(_ context.Context) error {
					called = true
					return nil
				})
				require.NoError(t, fErr)
				assert.False(t, fenced)
				assert.False(t, called)

				var pidAfter int
				require.NoError(t, pidStore.GetMaster().Get(&pidAfter, "SELECT pg_backend_pid()"))
				assert.Equal(t, pidBefore, pidAfter, "owner mismatch #%d must reuse healthy PG connection (same pg_backend_pid)", i+1)
			}

			// Matching owner call also reuses the exact same healthy connection.
			called := false
			fenced, fErr := pidStore.AgentHarness().ExecuteFencedForEnvAndRun(rctx, env.Id, run.Id, "pod-owner", true, func(_ context.Context) error {
				called = true
				return nil
			})
			require.NoError(t, fErr)
			assert.True(t, fenced)
			assert.True(t, called)

			var pidFinal int
			require.NoError(t, pidStore.GetMaster().Get(&pidFinal, "SELECT pg_backend_pid()"))
			assert.Equal(t, pidBefore, pidFinal, "subsequent matching ExecuteFencedForEnvAndRun must keep reusing the same healthy PG connection")
		})

		t.Run("Round24_Minor5_idle_tx_automatic_ROLLBACK_with_withheld_reply_poisons_and_returns_promptly", func(t *testing.T) {
			// Self-contained plaintext PostgreSQL v3 loopback responder (sslmode=disable) so this
			// wire-level test is completely immune to TLS-required base DSNs (Round 25 Minor #5).
			autoRollbackSeenCh := make(chan struct{}, 1)
			releaseServer := make(chan struct{})

			ln, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			var srvWG sync.WaitGroup
			t.Cleanup(func() {
				close(releaseServer)
				_ = ln.Close()
				srvWG.Wait()
			})

			writePGMsg := func(conn net.Conn, msgType byte, body []byte) error {
				hdr := make([]byte, 5+len(body))
				hdr[0] = msgType
				binary.BigEndian.PutUint32(hdr[1:5], uint32(4+len(body)))
				copy(hdr[5:], body)
				_, wErr := conn.Write(hdr)
				return wErr
			}

			srvWG.Go(func() {
				for {
					clientConn, aErr := ln.Accept()
					if aErr != nil {
						return
					}
					srvWG.Go(func() {
						defer clientConn.Close()
						var hdr4 [4]byte
						for {
							if _, rErr := io.ReadFull(clientConn, hdr4[:]); rErr != nil {
								return
							}
							pktLen := int(binary.BigEndian.Uint32(hdr4[:]))
							if pktLen < 4 || pktLen > 1<<20 {
								return
							}
							body := make([]byte, pktLen-4)
							if _, rErr := io.ReadFull(clientConn, body); rErr != nil {
								return
							}
							// Reject SSLRequest cleanly if ever probed.
							if pktLen == 8 && binary.BigEndian.Uint32(body) == 80877103 {
								if _, wErr := clientConn.Write([]byte{'N'}); wErr != nil {
									return
								}
								continue
							}
							break
						}
						// AuthenticationOk + ReadyForQuery('I')
						if wErr := writePGMsg(clientConn, 'R', []byte{0, 0, 0, 0}); wErr != nil {
							return
						}
						if wErr := writePGMsg(clientConn, 'Z', []byte{'I'}); wErr != nil {
							return
						}

						var msgHdr [5]byte
						for {
							if _, rErr := io.ReadFull(clientConn, msgHdr[:]); rErr != nil {
								return
							}
							msgType := msgHdr[0]
							msgLen := int(binary.BigEndian.Uint32(msgHdr[1:5]))
							if msgLen < 4 || msgLen > 4<<20 {
								return
							}
							payload := make([]byte, msgLen-4)
							if _, rErr := io.ReadFull(clientConn, payload); rErr != nil {
								return
							}
							if msgType == 'X' {
								return
							}
							upper := bytes.ToUpper(payload)
							if msgType == 'Q' && bytes.Contains(upper, []byte("BEGIN")) {
								if wErr := writePGMsg(clientConn, 'C', []byte("BEGIN\x00")); wErr != nil {
									return
								}
								if wErr := writePGMsg(clientConn, 'Z', []byte{'T'}); wErr != nil {
									return
								}
								continue
							}
							if (msgType == 'Q' || msgType == 'P') && bytes.Contains(upper, []byte("ROLLBACK")) {
								select {
								case autoRollbackSeenCh <- struct{}{}:
								default:
								}
								// Withhold ROLLBACK reply until cleanup closes/poisons the socket!
								<-releaseServer
								return
							}
						}
					})
				}
			})

			loopbackDSN := "postgres://test:test@" + ln.Addr().String() + "/test?sslmode=disable"
			baseConn, err := newTrackedPQConnector(loopbackDSN)
			require.NoError(t, err)

			// Wrap trackedPQConnector so BeginTx passes a non-cancelled ctx to lib/pq's watchCancel
			// while database/sql's sql.Tx still receives the cancelable txCtx for awaitDone(),
			// deterministically driving database/sql's automatic ROLLBACK frame on cancel!
			connWrap := &idleAutoRollbackTestConnector{inner: baseConn}
			db := sql.OpenDB(connWrap)
			t.Cleanup(func() { _ = db.Close() })
			db.SetMaxOpenConns(2)
			db.SetMaxIdleConns(1)
			wrapper := newSqlxDBWrapper(sqlx.NewDb(db, model.DatabaseDriverPostgres), 5*time.Second, false)

			acquireCtx, acquireCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer acquireCancel()
			txCtx, txCancel := context.WithCancel(context.Background())
			defer txCancel()

			tx, closeConn, err := wrapper.BeginBounded(acquireCtx, txCtx, nil)
			require.NoError(t, err)
			tx.trackedConn = connWrap.lastTracked.Load()
			require.NotNil(t, tx.trackedConn)
			tx.SetTransportDeadline(time.Now().Add(5 * time.Second))

			// Cancel the idle transaction's lifetime context -> wait for loopback PG responder to
			// explicitly observe database/sql's automatic ROLLBACK frame while withholding its reply!
			txCancel()
			select {
			case <-autoRollbackSeenCh:
			case <-time.After(3 * time.Second):
				t.Fatal("loopback PG responder did not observe automatic ROLLBACK frame after cancelling idle tx lifetime context")
			}

			// Now invoke deferred cleanup while the automatic ROLLBACK reply is withheld:
			// MUST poison the tracked connection and return promptly (zero hang in closeConn)!
			cleanupStart := time.Now()
			rbErr := tx.RollbackWithAbsoluteDeadline(time.Now().Add(5 * time.Second))
			closeConn()
			assert.ErrorIs(t, rbErr, sql.ErrTxDone, "deferred cleanup must observe sql.ErrTxDone after automatic ROLLBACK")
			assert.True(t, tx.trackedConn.poisoned.Load(), "tracked connection must be poisoned after withheld automatic ROLLBACK")
			assert.Less(t, time.Since(cleanupStart), 2*time.Second, "deferred cleanup + closeConn must return promptly within deadline")
		})
	})
}

type idleAutoRollbackTestConnector struct {
	inner       driver.Connector
	lastTracked atomic.Pointer[trackedDriverConn]
}

func (c *idleAutoRollbackTestConnector) Connect(ctx context.Context) (driver.Conn, error) {
	dc, err := c.inner.Connect(ctx)
	if err != nil {
		return nil, err
	}
	if tc, ok := dc.(*trackedDriverConn); ok {
		c.lastTracked.Store(tc)
		return &idleAutoRollbackTestConn{trackedDriverConn: tc}, nil
	}
	return dc, nil
}

func (c *idleAutoRollbackTestConnector) Driver() driver.Driver {
	return c.inner.Driver()
}

type idleAutoRollbackTestConn struct {
	*trackedDriverConn
}

func (c *idleAutoRollbackTestConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	return c.trackedDriverConn.BeginTx(context.WithoutCancel(ctx), opts)
}

func parseAndRewritePostgresDSN(t *testing.T, dsn string) (string, func(proxyAddr string) string) {
	t.Helper()
	if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		u, err := url.Parse(dsn)
		require.NoError(t, err)
		host := u.Hostname()
		port := u.Port()
		if port == "" {
			port = "5432"
		}
		target := net.JoinHostPort(host, port)
		return target, func(proxyAddr string) string {
			uCopy := *u
			uCopy.Host = proxyAddr
			return uCopy.String()
		}
	}
	// Key=value DSN fallback
	host := "127.0.0.1"
	port := "5432"
	parts := strings.Fields(dsn)
	for _, p := range parts {
		if v, ok := strings.CutPrefix(p, "host="); ok {
			host = v
		} else if v, ok := strings.CutPrefix(p, "port="); ok {
			port = v
		}
	}
	target := net.JoinHostPort(host, port)
	return target, func(proxyAddr string) string {
		ph, pp, err := net.SplitHostPort(proxyAddr)
		require.NoError(t, err)
		out := make([]string, 0, len(parts)+2)
		hasHost, hasPort := false, false
		for _, p := range parts {
			if strings.HasPrefix(p, "host=") {
				out = append(out, "host="+ph)
				hasHost = true
			} else if strings.HasPrefix(p, "port=") {
				out = append(out, "port="+pp)
				hasPort = true
			} else {
				out = append(out, p)
			}
		}
		if !hasHost {
			out = append(out, "host="+ph)
		}
		if !hasPort {
			out = append(out, "port="+pp)
		}
		return strings.Join(out, " ")
	}
}

func overridePostgresDSNParams(t *testing.T, dsn string, overrides map[string]string) string {
	t.Helper()
	if strings.HasPrefix(dsn, "postgres://") || strings.HasPrefix(dsn, "postgresql://") {
		u, err := url.Parse(dsn)
		require.NoError(t, err)
		q := u.Query()
		for k, v := range overrides {
			q.Set(k, v)
		}
		u.RawQuery = q.Encode()
		return u.String()
	}
	parts := strings.Fields(dsn)
	seen := make(map[string]bool, len(overrides))
	out := make([]string, 0, len(parts)+len(overrides))
	for _, p := range parts {
		if k, _, ok := strings.Cut(p, "="); ok {
			if v, replace := overrides[k]; replace {
				if !seen[k] {
					out = append(out, k+"="+v)
					seen[k] = true
				}
				continue
			}
		}
		out = append(out, p)
	}
	for k, v := range overrides {
		if !seen[k] {
			out = append(out, k+"="+v)
		}
	}
	return strings.Join(out, " ")
}
