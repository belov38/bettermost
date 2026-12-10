// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

var _ LocalRunnerCommandHandler = (*Orchestrator)(nil)

func (o *Orchestrator) remoteMasterCtx(ctx context.Context) request.CTX {
	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))
}

func (o *Orchestrator) streamSnapshotBudget() time.Duration {
	if o != nil && o.runnerRouter != nil {
		if d := o.runnerRouter.StreamSnapshotBudget(); d > 0 {
			return d
		}
	}
	return defaultStreamSnapshotRPCTimeout
}

// isEnvConnected reports whether env's runner WebSocket is connected either locally
// or on a live remote cluster peer (including a live pre-Slice-1B peer during a rolling upgrade,
// so WakeEnvironment never marks a healthy runner as waking). When runnerRouter is nil
// (non-clustered), this strictly checks the local RunnerGateway.
func (o *Orchestrator) isEnvConnected(env *model.AgentEnvironment) bool {
	if env == nil {
		return false
	}
	if o.gateway != nil && o.gateway.IsConnected(env.Id) {
		return true
	}
	return o.resolvePresentPeerFromEnv(env) != ""
}

// isEnvConnectedByID checks local RunnerGateway first, falling back to a master DB
// lookup against live cluster peers only when a RunnerCommandRouter is configured.
func (o *Orchestrator) isEnvConnectedByID(masterCtx request.CTX, envID string) bool {
	if envID == "" {
		return false
	}
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		return true
	}
	return o.resolvePresentPeerForEnv(masterCtx, envID) != ""
}

func (o *Orchestrator) resolvePresentPeerFromEnv(env *model.AgentEnvironment) string {
	if env == nil || o.runnerRouter == nil {
		return ""
	}
	if o.gateway != nil && o.gateway.IsConnected(env.Id) {
		return ""
	}
	if env.Status != model.AgentEnvStatusReady {
		return ""
	}
	target := strings.TrimSpace(env.ConnectedNodeId)
	if target == "" || target == o.nodeID {
		return ""
	}
	if !o.runnerRouter.IsPeerPresent(target) {
		return ""
	}
	return target
}

func (o *Orchestrator) resolvePresentPeerForEnv(masterCtx request.CTX, envID string) string {
	if envID == "" || o.runnerRouter == nil {
		return ""
	}
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		return ""
	}
	env, err := o.store.GetEnvironment(store.RequestContextWithMaster(masterCtx), envID)
	if err != nil || env == nil {
		return ""
	}
	return o.resolvePresentPeerFromEnv(env)
}

// resolveRemoteOwnerForEnv resolves the remote owner node ID for single-writer forwarding.
//   - Returns ("", nil) when the environment is connected locally, clustering is disabled,
//     or no remote peer currently owns the environment.
//   - Returns (target, nil) when a live Slice-1B-capable remote peer owns the environment.
//   - Returns ("", ErrPeerRoutingUnsupported) when a live pre-Slice-1B peer owns the environment.
//   - When strictUnavailable is true and Postgres names a remote ConnectedNodeId that is not yet
//     in local discovery (e.g. cold start / partition), returns ("", ErrPeerUnavailable).
func (o *Orchestrator) resolveRemoteOwnerForEnv(masterCtx request.CTX, envID string, strictUnavailable bool) (string, error) {
	if envID == "" || o.runnerRouter == nil {
		return "", nil
	}
	env, err := o.store.GetEnvironment(store.RequestContextWithMaster(masterCtx), envID)
	if err != nil {
		if isStoreNotFound(err) {
			return "", nil
		}
		return "", err
	}
	if env == nil {
		return "", nil
	}
	if env.Status != model.AgentEnvStatusReady {
		return "", nil
	}
	target := strings.TrimSpace(env.ConnectedNodeId)
	if target == "" || target == o.nodeID {
		return "", nil
	}
	if o.runnerRouter.IsPeerLive(target) {
		return target, nil
	}
	if o.runnerRouter.IsPeerPresent(target) {
		return "", ErrPeerRoutingUnsupported
	}
	if strictUnavailable {
		return "", ErrPeerUnavailable
	}
	return "", nil
}

func (o *Orchestrator) closeEnvironmentAcrossCluster(masterCtx request.CTX, env *model.AgentEnvironment, intentionalSuspend bool, cancelReason string) (bool, error) {
	if env == nil {
		return true, nil
	}
	return o.closeEnvironmentAcrossClusterWithFence(masterCtx, env, intentionalSuspend, cancelReason, strings.TrimSpace(env.AuthTokenHash), env.OwnerEpoch)
}

func (o *Orchestrator) closeEnvironmentAcrossClusterWithFence(masterCtx request.CTX, env *model.AgentEnvironment, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxEpoch int64) (bool, error) {
	if env == nil {
		return true, nil
	}
	expectedTokenHash = strings.TrimSpace(expectedTokenHash)

	localApplied := true
	if o.gateway != nil {
		localApplied = o.gateway.CloseEnvironmentFenced(env.Id, intentionalSuspend, expectedTokenHash, expectedMaxEpoch)
	}
	if o.runnerRouter == nil {
		return localApplied, nil
	}

	target := strings.TrimSpace(env.ConnectedNodeId)
	fresh, err := o.store.GetEnvironment(store.RequestContextWithMaster(masterCtx), env.Id)
	if err != nil {
		if !isStoreNotFound(err) {
			return false, err
		}
	} else if fresh != nil {
		if freshNode := strings.TrimSpace(fresh.ConnectedNodeId); freshNode != "" {
			target = freshNode
		}
		if expectedTokenHash == "" {
			expectedTokenHash = strings.TrimSpace(fresh.AuthTokenHash)
		}
	}
	if target == "" || target == o.nodeID {
		return localApplied, nil
	}
	if !o.runnerRouter.IsPeerLive(target) {
		if o.runnerRouter.IsPeerPresent(target) {
			return false, ErrPeerRoutingUnsupported
		}
		return false, ErrPeerUnavailable
	}

	baseCtx := context.Background()
	if masterCtx != nil && masterCtx.Context() != nil {
		baseCtx = masterCtx.Context()
	}
	applied, err := o.runnerRouter.CloseEnvironment(baseCtx, target, env.Id, intentionalSuspend, cancelReason, expectedTokenHash, expectedMaxEpoch)
	if err != nil {
		if o.host != nil && o.host.Logger() != nil {
			o.host.Logger().Warn("Failed to route CloseEnvironment to peer node",
				mlog.String("env_id", env.Id),
				mlog.String("target_node_id", target),
				mlog.Err(err),
			)
		}
		return false, err
	}
	return localApplied && applied, nil
}

// GetRunStreamSnapshotWithContext returns the live stream snapshot from the local Projector
// first (when single-node or confirmed current owner in PostgreSQL), evicting any stale local
// snapshot if ownership moved, and falling back to a bounded cross-pod RPC to the owning peer.
func (o *Orchestrator) GetRunStreamSnapshotWithContext(rctx request.CTX, runID string) (*RunStreamSnapshot, bool) {
	if o == nil || runID == "" {
		return nil, false
	}
	if o.runnerRouter == nil {
		if o.projector == nil {
			return nil, false
		}
		return o.projector.GetRunStreamSnapshot(runID)
	}
	if o.store == nil {
		return nil, false
	}
	baseCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		baseCtx = rctx.Context()
	}
	snapCtx, cancel := context.WithTimeout(baseCtx, o.streamSnapshotBudget())
	defer cancel()

	masterCtx := o.remoteMasterCtx(snapCtx)
	run, err := o.store.GetRun(masterCtx, runID)
	if err != nil {
		return nil, false
	}
	if run == nil || !run.Status.IsActive() {
		if o.projector != nil {
			o.projector.EvictRuns([]string{runID})
		}
		return nil, false
	}
	thread, err := o.store.GetThread(masterCtx, run.AgentThreadId)
	if err != nil || thread == nil {
		return nil, false
	}
	return o.getRunStreamSnapshotForEnv(snapCtx, masterCtx, thread.EnvironmentId, runID)
}

func (o *Orchestrator) getRunStreamSnapshotForEnv(ctx context.Context, masterCtx request.CTX, envID, runID string) (*RunStreamSnapshot, bool) {
	if o == nil || runID == "" {
		return nil, false
	}
	if o.runnerRouter == nil {
		if o.projector == nil {
			return nil, false
		}
		return o.projector.GetRunStreamSnapshot(runID)
	}
	if envID == "" || o.store == nil {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	snapCtx, cancel := context.WithTimeout(ctx, o.streamSnapshotBudget())
	defer cancel()

	boundedMasterCtx := o.remoteMasterCtx(snapCtx)
	if masterCtx != nil {
		boundedMasterCtx = store.RequestContextWithMaster(masterCtx.WithContext(snapCtx))
	}
	env, err := o.store.GetEnvironment(boundedMasterCtx, envID)
	if err != nil || env == nil {
		return nil, false
	}
	owner := strings.TrimSpace(env.ConnectedNodeId)
	if owner == o.nodeID {
		if o.projector == nil {
			return nil, false
		}
		return o.projector.GetRunStreamSnapshot(runID)
	}
	if o.projector != nil {
		o.projector.EvictRuns([]string{runID})
	}
	if env.Status == model.AgentEnvStatusSuspended || env.Status == model.AgentEnvStatusError {
		return nil, false
	}
	if owner == "" || !o.runnerRouter.IsPeerLive(owner) || snapCtx.Err() != nil {
		return nil, false
	}
	snap, ok, err := o.runnerRouter.GetRunStreamSnapshot(snapCtx, owner, runID)
	if err != nil {
		if o.host != nil && o.host.Logger() != nil {
			o.host.Logger().Debug("Cross-pod live stream snapshot RPC failed; falling back to persisted checkpoint",
				mlog.String("run_id", runID),
				mlog.String("env_id", envID),
				mlog.String("target_node_id", owner),
				mlog.Err(err),
			)
		}
		return nil, false
	}
	return snap, ok && snap != nil
}

// verifyRemoteHandlerOwnership confirms this pod still matches the authoritative PostgreSQL
// owner (and local owner_epoch when connected) before executing a forwarded single-writer mutation.
func (o *Orchestrator) verifyRemoteHandlerOwnership(masterCtx request.CTX, envID string) error {
	if envID == "" {
		return ErrPeerUnavailable
	}
	env, err := o.store.GetEnvironment(store.RequestContextWithMaster(masterCtx), envID)
	if err != nil {
		return err
	}
	if env == nil || strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
		return ErrPeerUnavailable
	}
	if o.gateway != nil {
		if localEpoch, connected := o.gateway.LocalOwnerEpoch(envID); connected && localEpoch > 0 && env.OwnerEpoch > 0 && localEpoch != env.OwnerEpoch {
			return ErrPeerUnavailable
		}
	}
	return nil
}

func (o *Orchestrator) verifyRemoteHandlerOwnershipForThread(masterCtx request.CTX, threadID string) error {
	thread, err := o.store.GetThread(store.RequestContextWithMaster(masterCtx), threadID)
	if err != nil {
		return err
	}
	if thread == nil {
		return ErrPeerUnavailable
	}
	return o.verifyRemoteHandlerOwnership(masterCtx, thread.EnvironmentId)
}

// --- LocalRunnerCommandHandler implementation (strictly single-hop local execution) ---

func (o *Orchestrator) HandleRemoteStartTurn(ctx context.Context, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, threadID); err != nil {
		return nil, err
	}
	return o.startTurnLocal(masterCtx, threadID, req)
}

func (o *Orchestrator) HandleRemoteRespondRuntimeRequest(ctx context.Context, reqID string, status model.AgentRuntimeRequestStatus, response json.RawMessage) (*model.AgentRuntimeRequest, error) {
	masterCtx := o.remoteMasterCtx(ctx)
	rtReq, err := o.store.GetRuntimeRequest(masterCtx, reqID)
	if err != nil {
		return nil, err
	}
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, rtReq.AgentThreadId); err != nil {
		return nil, err
	}
	return o.respondRuntimeRequestLocal(masterCtx, reqID, status, response)
}

func (o *Orchestrator) HandleRemoteInterruptThread(ctx context.Context, threadID, reason string) error {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, threadID); err != nil {
		return err
	}
	return o.interruptThreadLocal(masterCtx, threadID, reason)
}

func (o *Orchestrator) HandleRemoteInterruptByResponsePost(ctx context.Context, responsePostID string) error {
	masterCtx := o.remoteMasterCtx(ctx)
	run, err := o.store.GetRunByResponsePostID(masterCtx, responsePostID)
	if err != nil {
		return err
	}
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, run.AgentThreadId); err != nil {
		return err
	}
	return o.interruptByResponsePostLocal(masterCtx, responsePostID)
}

func (o *Orchestrator) HandleRemoteSteerThread(ctx context.Context, threadID, message string) error {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, threadID); err != nil {
		return err
	}
	return o.steerThreadLocal(masterCtx, threadID, message)
}

func (o *Orchestrator) HandleRemoteArchiveThread(ctx context.Context, threadID string) (*model.AgentThread, error) {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, threadID); err != nil {
		return nil, err
	}
	return o.archiveThreadLocal(masterCtx, threadID)
}

func (o *Orchestrator) HandleRemoteDeleteThread(ctx context.Context, threadID string) error {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnershipForThread(masterCtx, threadID); err != nil {
		return err
	}
	return o.deleteThreadLocal(masterCtx, threadID)
}

func (o *Orchestrator) HandleRemoteProbeProviders(ctx context.Context, envID string, drivers []string) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
	}
	if err := o.verifyRemoteHandlerOwnership(o.remoteMasterCtx(ctx), envID); err != nil {
		return err
	}
	return o.gateway.SendCommandSync(ctx, envID, MsgServerProbeProviders, ServerProbeProvidersPayload{Drivers: drivers})
}

func (o *Orchestrator) HandleRemoteCloseEnvironment(ctx context.Context, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxOwnerEpoch int64) bool {
	if expectedTokenHash == "" && expectedMaxOwnerEpoch <= 0 {
		return false
	}
	masterCtx := o.remoteMasterCtx(ctx)
	applied := true
	if o.gateway != nil {
		if matchedGen := o.gateway.MatchingConnGen(envID, expectedTokenHash, expectedMaxOwnerEpoch); matchedGen != 0 {
			if intentionalSuspend && cancelReason != "" {
				if env, err := o.store.GetEnvironment(masterCtx, envID); err == nil && env != nil {
					deliveredIDs, _ := o.interruptConnectedRunsForEnvGen(masterCtx, env, matchedGen, cancelReason)
					if cancelReason == "access_revoked" && len(deliveredIDs) > 0 {
						_ = o.store.FinalizePendingRevokedRuns(masterCtx, envID, deliveredIDs)
					}
				}
			}
			applied = o.gateway.CloseEnvironmentForGen(envID, matchedGen, intentionalSuspend)
		} else {
			applied = o.gateway.CloseEnvironmentFenced(envID, intentionalSuspend, expectedTokenHash, expectedMaxOwnerEpoch)
		}
	}
	if applied && intentionalSuspend && cancelReason != "" {
		o.cancelTrackedEnvStreams(masterCtx, envID, sanitizeRunErrorMessage(cancelReason))
	}
	return applied
}

func (o *Orchestrator) HandleRemoteStartProviderAuth(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
	masterCtx := o.remoteMasterCtx(ctx)
	if err := o.verifyRemoteHandlerOwnership(masterCtx, envID); err != nil {
		return nil, err
	}
	return o.startProviderAuthLocal(masterCtx, userID, sessionID, envID, providerID, req)
}

func (o *Orchestrator) HandleRemoteSubmitProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
	}
	if err := o.verifyRemoteHandlerOwnership(o.remoteMasterCtx(ctx), envID); err != nil {
		return err
	}
	return o.gateway.SendCommandSyncForGen(ctx, envID, expectedGen, MsgServerProviderAuthSubmit, ServerProviderAuthSubmitPayload{
		AttemptID:   attemptID,
		CallbackURL: callbackURL,
	})
}

func (o *Orchestrator) HandleRemoteCancelProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID string) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
	}
	if err := o.verifyRemoteHandlerOwnership(o.remoteMasterCtx(ctx), envID); err != nil {
		return err
	}
	return o.gateway.SendCommandSyncForGen(ctx, envID, expectedGen, MsgServerProviderAuthCancel, ServerProviderAuthCancelPayload{
		AttemptID: attemptID,
	})
}

func (o *Orchestrator) HandleRemoteGetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if o.projector == nil || runID == "" {
		return nil, false
	}
	snap, ok := o.projector.GetRunStreamSnapshot(runID)
	if !ok || snap == nil {
		return nil, false
	}
	if o.store != nil {
		snapCtx, cancel := context.WithTimeout(context.Background(), o.streamSnapshotBudget())
		defer cancel()
		masterCtx := o.remoteMasterCtx(snapCtx)
		run, err := o.store.GetRun(masterCtx, runID)
		if err != nil {
			return nil, false
		}
		if run == nil || !run.Status.IsActive() {
			o.projector.EvictRuns([]string{runID})
			return nil, false
		}
		thread, err := o.store.GetThread(masterCtx, run.AgentThreadId)
		if err != nil || thread == nil {
			return nil, false
		}
		env, err := o.store.GetEnvironment(masterCtx, thread.EnvironmentId)
		if err != nil || env == nil || strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
			if err == nil {
				o.projector.EvictRuns([]string{runID})
			}
			return nil, false
		}
	}
	return snap, true
}

func isRoutingRetryablePeerErr(err error) bool {
	return errors.Is(err, ErrPeerUnavailable) || errors.Is(err, ErrPeerRoutingUnsupported)
}
