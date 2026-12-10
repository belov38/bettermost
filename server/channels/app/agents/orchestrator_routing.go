// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const remoteCancelInterruptTimeout = 2 * time.Second

var _ LocalRunnerCommandHandler = (*Orchestrator)(nil)

// isEnvConnected reports whether env's runner WebSocket is connected either locally
// or on a live remote cluster peer (including a live pre-Slice-1B peer during a rolling upgrade,
// so WakeEnvironment never marks a healthy runner as waking). When RunnerRouter is nil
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

// resolvePresentPeerFromEnv returns the live owning peer node ID for a Ready environment
// regardless of whether that peer advertises Slice 1B agent routing support.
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

func (o *Orchestrator) resolveLivePeerFromEnv(env *model.AgentEnvironment) string {
	target := o.resolvePresentPeerFromEnv(env)
	if target == "" || !o.runnerRouter.IsPeerLive(target) {
		return ""
	}
	return target
}

// resolveLivePeerForSnapshot resolves the owning live peer node even during a short disconnect grace
// window (Degraded), where the peer's Projector may still hold an active stream snapshot.
func (o *Orchestrator) resolveLivePeerForSnapshot(masterCtx request.CTX, envID string) string {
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
	if env.Status == model.AgentEnvStatusSuspended || env.Status == model.AgentEnvStatusError {
		return ""
	}
	target := strings.TrimSpace(env.ConnectedNodeId)
	if target == "" || target == o.nodeID || !o.runnerRouter.IsPeerLive(target) {
		return ""
	}
	return target
}

func (o *Orchestrator) resolveLivePeerForEnv(masterCtx request.CTX, envID string) string {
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
	return o.resolveLivePeerFromEnv(env)
}

func (o *Orchestrator) streamSnapshotBudget() time.Duration {
	if o != nil && o.runnerRouter != nil {
		if d := o.runnerRouter.StreamSnapshotBudget(); d > 0 {
			return d
		}
	}
	return defaultStreamSnapshotRPCTimeout
}

// isRunExecutingOnConnectedRunner reports whether a DB-active run (running / waiting_approval / waiting_input)
// is currently executing on a connected runner (either locally or on a live remote peer).
func (o *Orchestrator) isRunExecutingOnConnectedRunner(masterCtx request.CTX, envID string, run *model.AgentRun, checkConnGen bool) bool {
	if run == nil {
		return false
	}
	if run.Status != model.AgentRunStatusRunning &&
		run.Status != model.AgentRunStatusWaitingApproval &&
		run.Status != model.AgentRunStatusWaitingInput {
		return false
	}
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		if checkConnGen {
			return o.isRunDispatchedOnConn(envID, run.Id)
		}
		return o.isRunDispatched(run.Id)
	}
	if o.resolveLivePeerForEnv(masterCtx, envID) != "" {
		return true
	}
	if checkConnGen {
		return o.isRunDispatchedOnConn(envID, run.Id)
	}
	return o.isRunDispatched(run.Id)
}

func (o *Orchestrator) releaseRemoteRunTracking(envID, runID string) {
	o.mu.Lock()
	delete(o.activeRunMeta, runID)
	delete(o.queuedRunPrompt, runID)
	delete(o.dispatchedRuns, runID)
	delete(o.admittedOnGen, runID)
	delete(o.admittedEnvRevByRun, runID)
	delete(o.admittedOwnerByRun, runID)
	delete(o.pendingRemoteAdmission, runID)
	delete(o.dispatchedHandoff, runID)
	if set := o.activeEnvRuns[envID]; set != nil {
		delete(set, runID)
		if len(set) == 0 {
			delete(o.activeEnvRuns, envID)
		}
	}
	o.mu.Unlock()
}

// --- Outbound routed command helpers (local fast-path -> live remote peer -> ErrRunnerNotConnected) ---

// sendLocalStartTurnVerified enforces atomic claim/dispatch reservation and verified-absence
// admission at the exact start_turn send boundary pinned to curGen under envMu + o.mu:
//  1. If payload.RunID is already claimed (hello.active_runs) or dispatched/reserved on curGen,
//     returns (curGen, nil) WITHOUT writing a duplicate server.start_turn!
//  2. If freshlyAdmittedRemote is true and curGen completed its runner.hello handshake, atomically
//     records admittedOnGen[runID] = curGen ONLY IF payload.RunID was NEVER dispatched on a prior
//     generation (prevGen == 0) AND observedEnvRev >= curGen's helloStatusRev (so a delayed RPC
//     from gen 1 can NEVER grant fresh admission on a later incomplete gen 2, Major #3).
//  3. Otherwise, pre-existing/recovered queued runs require a verified complete hello on curGen.
//  4. Atomically reserves dispatchedRuns[runID] = curGen BEFORE releasing envMu, and rolls back
//     the reservation ONLY on a definite CommandRejectedPreWrite error.
func (o *Orchestrator) sendLocalStartTurnVerified(ctx context.Context, envID string, payload ServerStartTurnPayload, freshlyAdmittedRemote bool, capturedOwnerNodeID string, observedEnvRev int64) (uint64, error) {
	if o.gateway == nil {
		return 0, ErrRunnerNotConnected
	}
	capturedOwnerNodeID = strings.TrimSpace(capturedOwnerNodeID)
	if capturedOwnerNodeID != "" && capturedOwnerNodeID != o.nodeID {
		return 0, ErrRunnerNotConnected
	}
	var (
		targetGen     uint64
		alreadyActive bool
		reserved      bool
	)
	_, reserveErr := o.gateway.WithEnvConnGenAndRev(envID, func(curGen uint64, helloRev int64) (bool, error) {
		if curGen == 0 {
			return false, ErrRunnerNotConnected
		}
		o.mu.Lock()
		defer o.mu.Unlock()

		prevGen := o.dispatchedRuns[payload.RunID]
		if payload.RunID != "" && prevGen == curGen {
			targetGen = curGen
			alreadyActive = true
			return true, nil
		}

		verifiedHello := o.helloCompletedGen[envID] == curGen
		helloAccepted := o.helloAcceptedGen[envID] == curGen || o.incompleteHelloGen[envID] == curGen
		locallyAdmitted := payload.RunID != "" && o.admittedOnGen[payload.RunID] == curGen
		if freshlyAdmittedRemote && helloAccepted && payload.RunID != "" && prevGen == 0 {
			// On an incomplete/legacy hello socket (!verifiedHello), strictly REQUIRE a positive
			// observedEnvRev captured atomically inside SaveRun that is >= this socket's helloRev
			// so an unversioned (0) or delayed gen-1 RPC can NEVER grant fresh admission on a
			// later incomplete gen-2 socket (Major #3).
			if verifiedHello || (observedEnvRev > 0 && helloRev > 0 && observedEnvRev >= helloRev) {
				o.admittedOnGen[payload.RunID] = curGen
				locallyAdmitted = true
			} else if !verifiedHello && observedEnvRev > 0 && helloRev > 0 && observedEnvRev < helloRev {
				// Definite fence rejection: runner already reconnected past the captured SaveRun revision (Major #5).
				return false, ErrRunnerConnChanged
			}
		}
		if !verifiedHello && !locallyAdmitted {
			return false, ErrRunnerNotConnected
		}

		targetGen = curGen
		if payload.RunID != "" {
			o.dispatchedRuns[payload.RunID] = curGen
			reserved = true
		}
		return true, nil
	})
	if reserveErr != nil {
		return 0, reserveErr
	}
	if alreadyActive {
		return targetGen, nil
	}

	outcome, err := o.gateway.SendCommandSyncForGenWithOutcome(ctx, envID, targetGen, MsgServerStartTurn, payload)
	if err != nil {
		if reserved && outcome == CommandRejectedPreWrite && payload.RunID != "" {
			o.mu.Lock()
			if o.dispatchedRuns[payload.RunID] == targetGen {
				delete(o.dispatchedRuns, payload.RunID)
			}
			o.mu.Unlock()
		}
		if errors.Is(err, ErrRunnerConnChanged) {
			return 0, ErrRunnerNotConnected
		}
		return 0, err
	}
	return targetGen, nil
}

// sendLocalStartTurnFenced is the shared clustered local start_turn helper used by BOTH
// local clustered dispatch (StartTurn / tryDispatchNextQueuedWithDelay) and remote receiver
// dispatch (HandleRemoteStartTurnWithAdmission). It holds ExecuteFencedForEnvAndRun
// (AgentEnvironments FOR UPDATE + AgentRuns FOR UPDATE, requiring exact non-empty
// ConnectedNodeId == o.nodeID) through the generation-pinned gateway write so an ownership
// transfer to another pod can NEVER race with local start_turn dispatch (Majors #1 & #2).
// Strict canonical lock order: lockThread -> SQL (ExecuteFencedForEnvAndRun) -> g.mu -> o.mu
// (NEVER acquires envMu while holding SQL!).
func (o *Orchestrator) sendLocalStartTurnFenced(
	ctx context.Context,
	masterCtx request.CTX,
	envID string,
	payload ServerStartTurnPayload,
	freshlyAdmitted bool,
	observedEnvRev int64,
) (uint64, error) {
	if o.gateway == nil {
		return 0, ErrRunnerNotConnected
	}
	if o.store == nil || payload.RunID == "" {
		return o.sendLocalStartTurnVerified(ctx, envID, payload, freshlyAdmitted, o.nodeID, observedEnvRev)
	}
	var gen uint64
	fenced, fenceErr := o.store.ExecuteFencedForEnvAndRun(masterCtx, envID, payload.RunID, o.nodeID, true, func(fenceCtx context.Context) error {
		curGen, helloRev := o.gateway.CurrentConnGenAndRev(envID)
		if curGen == 0 {
			return ErrRunnerNotConnected
		}
		o.mu.Lock()
		prevGen := o.dispatchedRuns[payload.RunID]
		if prevGen == curGen {
			gen = curGen
			o.mu.Unlock()
			return nil
		}
		verifiedHello := o.helloCompletedGen[envID] == curGen
		helloAccepted := o.helloAcceptedGen[envID] == curGen || o.incompleteHelloGen[envID] == curGen
		locallyAdmitted := o.admittedOnGen[payload.RunID] == curGen
		if freshlyAdmitted && helloAccepted && prevGen == 0 {
			if verifiedHello || (observedEnvRev > 0 && helloRev > 0 && observedEnvRev >= helloRev) {
				o.admittedOnGen[payload.RunID] = curGen
				locallyAdmitted = true
			} else if !verifiedHello && observedEnvRev > 0 && helloRev > 0 && observedEnvRev < helloRev {
				o.mu.Unlock()
				return ErrRunnerConnChanged
			}
		}
		if !verifiedHello && !locallyAdmitted {
			o.mu.Unlock()
			return ErrRunnerNotConnected
		}
		o.dispatchedRuns[payload.RunID] = curGen
		o.mu.Unlock()

		// Clamp write context to the earlier of fenceCtx and caller ctx so neither outlives the fence.
		writeCtx := fenceCtx
		var cancelWrite context.CancelFunc
		if callerDL, hasCallerDL := ctx.Deadline(); hasCallerDL {
			writeCtx, cancelWrite = context.WithDeadline(fenceCtx, callerDL)
			defer cancelWrite()
		}
		outcome, sendErr := o.gateway.SendCommandSyncForGenWithOutcome(writeCtx, envID, curGen, MsgServerStartTurn, payload)
		if sendErr != nil {
			if outcome == CommandRejectedPreWrite {
				o.mu.Lock()
				if o.dispatchedRuns[payload.RunID] == curGen {
					delete(o.dispatchedRuns, payload.RunID)
				}
				o.mu.Unlock()
			}
			if errors.Is(sendErr, ErrRunnerConnChanged) {
				return ErrRunnerNotConnected
			}
			return sendErr
		}
		gen = curGen
		return nil
	})
	if fenceErr != nil {
		return 0, fenceErr
	}
	if !fenced {
		return 0, ErrRunnerNotConnected
	}
	return gen, nil
}

func (o *Orchestrator) sendStartTurnToRunner(ctx context.Context, masterCtx request.CTX, envID string, payload ServerStartTurnPayload, freshlyAdmitted bool, capturedOwnerNodeID string, observedEnvRev int64) (uint64, bool, error) {
	capturedOwnerNodeID = strings.TrimSpace(capturedOwnerNodeID)
	// Require exact recipient match against capturedOwnerNodeID: if SaveRun captured ownership
	// on another pod (capturedOwnerNodeID != o.nodeID), NEVER dispatch locally to a surviving
	// stale socket on this pod (Major #3).
	if capturedOwnerNodeID == "" || capturedOwnerNodeID == o.nodeID {
		if o.gateway != nil && o.gateway.IsConnected(envID) {
			if o.runnerRouter != nil && o.store != nil && payload.RunID != "" {
				gen, err := o.sendLocalStartTurnFenced(ctx, masterCtx, envID, payload, freshlyAdmitted, observedEnvRev)
				return gen, false, err
			}
			gen, err := o.sendLocalStartTurnVerified(ctx, envID, payload, freshlyAdmitted, capturedOwnerNodeID, observedEnvRev)
			return gen, false, err
		}
	}
	if o.runnerRouter == nil {
		return 0, false, ErrRunnerNotConnected
	}
	target := capturedOwnerNodeID
	if target == "" || target == o.nodeID {
		target = o.resolvePresentPeerForEnv(masterCtx, envID)
	}
	if target != "" && target != o.nodeID {
		if !o.runnerRouter.IsPeerPresent(target) {
			return 0, true, ErrPeerUnavailable
		}
		if !o.runnerRouter.IsPeerLive(target) {
			return 0, true, ErrPeerRoutingUnsupported
		}
		gen, err := o.runnerRouter.StartTurnWithAdmission(ctx, target, envID, payload, freshlyAdmitted, observedEnvRev)
		return gen, true, err
	}
	return 0, false, ErrRunnerNotConnected
}

func (o *Orchestrator) sendInterruptTurnSyncToRunner(ctx context.Context, masterCtx request.CTX, env *model.AgentEnvironment, payload ServerInterruptTurnPayload) error {
	if env == nil {
		return ErrRunnerNotConnected
	}
	if o.gateway != nil && o.gateway.IsConnected(env.Id) {
		return o.gateway.SendCommandSync(ctx, env.Id, MsgServerInterruptTurn, payload)
	}
	target := o.resolvePresentPeerFromEnv(env)
	if target == "" {
		target = o.resolvePresentPeerForEnv(masterCtx, env.Id)
	}
	if target != "" {
		if !o.runnerRouter.IsPeerLive(target) {
			return ErrPeerRoutingUnsupported
		}
		return o.runnerRouter.InterruptTurnSync(ctx, target, env.Id, payload)
	}
	return ErrRunnerNotConnected
}

func (o *Orchestrator) sendSteerTurnToRunner(ctx context.Context, masterCtx request.CTX, envID string, payload ServerSteerTurnPayload) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		gen := o.dispatchedGenForRun(envID, payload.RunID)
		if gen == 0 {
			return ErrRunnerConnChanged
		}
		return o.gateway.SendCommandSyncForGen(ctx, envID, gen, MsgServerSteerTurn, payload)
	}
	if target := o.resolvePresentPeerForEnv(masterCtx, envID); target != "" {
		if !o.runnerRouter.IsPeerLive(target) {
			return ErrPeerRoutingUnsupported
		}
		return o.runnerRouter.SteerTurn(ctx, target, envID, payload)
	}
	return ErrRunnerNotConnected
}

// sendInterruptTurnForCancel delivers server.interrupt_turn synchronously (waiting until
// writePump finishes ws.WriteMessage on the current local connection generation, or via bounded
// InterruptTurnSync across pods) so ArchiveThread, DeleteThread, and InterruptThread NEVER
// expire approvals or archive/delete a thread if the socket closed before the interrupt frame
// was actually written.
//
// Returns attemptedLiveGen == true whenever a live local or remote runner generation was selected
// for delivery so callers (even in single-node mode) propagate write failures instead of falling
// back to unilateral offline cancellation while the runner may still be executing (Major #6).
func (o *Orchestrator) sendInterruptTurnForCancelGen(masterCtx request.CTX, envID string, requiredGen uint64, payload ServerInterruptTurnPayload) (bool, error) {
	baseCtx := context.Background()
	if masterCtx != nil && masterCtx.Context() != nil {
		baseCtx = masterCtx.Context()
	}
	if o.gateway != nil {
		connGen := o.gateway.CurrentConnGen(envID)
		if requiredGen > 0 {
			// Bind live interrupt strictly to the verified dispatch generation so an unverified
			// replacement socket registering before generation selection NEVER receives a stray
			// interrupt_turn or falsely marks the run covered (Major #3).
			if connGen != requiredGen {
				return true, ErrRunnerNotConnected
			}
			intCtx, cancel := context.WithTimeout(baseCtx, remoteCancelInterruptTimeout)
			defer cancel()
			_, err := o.gateway.SendCommandSyncForGenWithOutcome(intCtx, envID, requiredGen, MsgServerInterruptTurn, payload)
			if errors.Is(err, ErrRunnerConnChanged) {
				return true, ErrRunnerNotConnected
			}
			return true, err
		}
		if connGen != 0 {
			// NEVER send interrupt_turn to a live local socket that has not verified ownership
			// of this run on connGen (e.g. an unverified replacement socket registered before
			// hello claims the run, Major #3).
			if o.verifiedInterruptGenForRun(envID, nil, payload.RunID) != connGen {
				return true, ErrRunnerNotConnected
			}
			intCtx, cancel := context.WithTimeout(baseCtx, remoteCancelInterruptTimeout)
			defer cancel()
			_, err := o.gateway.SendCommandSyncForGenWithOutcome(intCtx, envID, connGen, MsgServerInterruptTurn, payload)
			if errors.Is(err, ErrRunnerConnChanged) {
				return true, ErrRunnerNotConnected
			}
			return true, err
		}
	} else if requiredGen > 0 {
		return true, ErrRunnerNotConnected
	}
	if target := o.resolveLivePeerForEnv(masterCtx, envID); target != "" {
		intCtx, cancel := context.WithTimeout(baseCtx, remoteCancelInterruptTimeout)
		defer cancel()
		return true, o.runnerRouter.InterruptTurnSync(intCtx, target, envID, payload)
	}
	return false, ErrRunnerNotConnected
}

func (o *Orchestrator) sendProbeProvidersToRunner(masterCtx request.CTX, env *model.AgentEnvironment, payload ServerProbeProvidersPayload) error {
	if env == nil {
		return ErrRunnerNotConnected
	}
	if o.gateway != nil && o.gateway.IsConnected(env.Id) {
		return o.gateway.SendCommand(env.Id, MsgServerProbeProviders, payload)
	}
	target := o.resolveLivePeerFromEnv(env)
	if target == "" {
		target = o.resolveLivePeerForEnv(masterCtx, env.Id)
	}
	if target != "" {
		return o.runnerRouter.ProbeProviders(target, env.Id, payload)
	}
	if o.resolvePresentPeerFromEnv(env) != "" || o.resolvePresentPeerForEnv(masterCtx, env.Id) != "" {
		return ErrPeerRoutingUnsupported
	}
	return ErrRunnerNotConnected
}

func (o *Orchestrator) sendUnloadThreadToRunner(masterCtx request.CTX, envID string, payload ServerUnloadThreadPayload) error {
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		return o.gateway.SendCommand(envID, MsgServerUnloadThread, payload)
	}
	if target := o.resolveLivePeerForEnv(masterCtx, envID); target != "" {
		return o.runnerRouter.UnloadThread(target, envID, payload)
	}
	return ErrRunnerNotConnected
}

func (o *Orchestrator) sendGenerateTitleToRunner(masterCtx request.CTX, envID string, payload ServerGenerateTitlePayload) error {
	if o.gateway != nil && o.gateway.IsConnected(envID) {
		return o.gateway.SendCommand(envID, MsgServerGenerateTitle, payload)
	}
	if target := o.resolveLivePeerForEnv(masterCtx, envID); target != "" {
		return o.runnerRouter.GenerateTitle(target, envID, payload)
	}
	return ErrRunnerNotConnected
}

func (o *Orchestrator) closeEnvironmentAcrossCluster(masterCtx request.CTX, env *model.AgentEnvironment, intentionalSuspend bool, cancelReason string) (bool, error) {
	applied, _, _, err := o.closeEnvironmentAcrossClusterWithSnapshots(masterCtx, env, intentionalSuspend, cancelReason, false, nil)
	return applied, err
}

func (o *Orchestrator) closeEnvironmentAcrossClusterWithSnapshots(masterCtx request.CTX, env *model.AgentEnvironment, intentionalSuspend bool, cancelReason string, detachOnly bool, runIDs []string) (bool, map[string]*DetachedRunSnapshot, string, error) {
	if env == nil {
		return true, nil, "", nil
	}
	// Always fence socket closure to BOTH the intended environment credential hash AND the
	// monotonic connection-establishment revision ceiling (env.UpdateAt) so a delayed close RPC
	// can NEVER kill a healthy replacement runner even after a same-token reconnect (Majors #7 & #8).
	// Reject an operation missing its initial revision (<= 0) BEFORE attempting a fenced close
	// rather than falling back to a fresh revision (Minor #7).
	expectedTokenHash := strings.TrimSpace(env.AuthTokenHash)
	expectedMaxConnRev := env.UpdateAt
	if expectedMaxConnRev <= 0 {
		return false, nil, "", nil
	}
	localApplied := true
	if o.gateway != nil {
		localApplied = o.gateway.CloseEnvironmentFencedWithRev(env.Id, intentionalSuspend, expectedTokenHash, expectedMaxConnRev)
	}
	if o.runnerRouter == nil {
		return localApplied, nil, "", nil
	}
	// Route CloseEnvironment to any remote peer named in ConnectedNodeId regardless of env.Status
	// (including Provisioning/Waking sockets mid-hello and Degraded environments with active
	// disconnect/grace state on the peer). Keep expectedMaxConnRev strictly immutable across
	// owner rediscovery so ownership moving to a replacement socket with a higher revision
	// can never authorize closing that replacement (Major #7 / Minor #7).
	target := strings.TrimSpace(env.ConnectedNodeId)
	if target == "" || target == o.nodeID {
		fresh, gErr := o.store.GetEnvironment(store.RequestContextWithMaster(masterCtx), env.Id)
		if gErr != nil {
			return false, nil, "", gErr
		}
		if fresh != nil {
			target = strings.TrimSpace(fresh.ConnectedNodeId)
			if expectedTokenHash == "" {
				expectedTokenHash = strings.TrimSpace(fresh.AuthTokenHash)
			}
		}
	}
	if target == "" || target == o.nodeID {
		return localApplied, nil, "", nil
	}
	if !o.runnerRouter.IsPeerLive(target) {
		if o.runnerRouter.IsPeerPresent(target) {
			return false, nil, target, ErrPeerRoutingUnsupported
		}
		return false, nil, target, ErrPeerUnavailable
	}
	baseCtx := context.Background()
	if masterCtx != nil && masterCtx.Context() != nil {
		baseCtx = masterCtx.Context()
	}
	applied, remoteSnaps, err := o.runnerRouter.CloseEnvironmentWithSnapshots(baseCtx, target, env.Id, intentionalSuspend, cancelReason, expectedTokenHash, expectedMaxConnRev, detachOnly, false, runIDs)
	if err != nil {
		if o.host != nil && o.host.Logger() != nil {
			o.host.Logger().Warn("Failed to route CloseEnvironment to peer node",
				mlog.String("env_id", env.Id),
				mlog.String("target_node_id", target),
				mlog.Err(err),
			)
		}
		return false, nil, target, err
	}
	if !applied && o.host != nil && o.host.Logger() != nil {
		o.host.Logger().Debug("Remote CloseEnvironment fenced out by newer runner connection on peer",
			mlog.String("env_id", env.Id),
			mlog.String("target_node_id", target),
		)
	}
	var snapMap map[string]*DetachedRunSnapshot
	if len(remoteSnaps) > 0 {
		snapMap = make(map[string]*DetachedRunSnapshot, len(remoteSnaps))
		for _, s := range remoteSnaps {
			if s != nil && s.RunID != "" {
				snapMap[s.RunID] = s
			}
		}
	}
	return localApplied && applied, snapMap, target, nil
}

// resolveOwnerNodeID resolves a post-repair ownerRef (either a verbatim node ID or a compact
// "oh:<16-hex>" SHA-256 owner tag produced for long 128-rune node IDs) against self and live
// cluster discovery node IDs (Major #2).
func (o *Orchestrator) resolveOwnerNodeID(ownerRef string) string {
	ownerRef = strings.TrimSpace(ownerRef)
	if ownerRef == "" {
		return ""
	}
	hash, isHash := model.ParsePostRepairOwnerHash(ownerRef)
	if !isHash {
		return ownerRef
	}
	if o.nodeID != "" && model.PostRepairOwnerHash(o.nodeID) == hash {
		return o.nodeID
	}
	if o.runnerRouter != nil {
		return o.runnerRouter.ResolvePeerNodeIDByHash(hash)
	}
	return ""
}

// fetchRemoteOwnerDetachedSnapshot idempotently retrieves a warm owner node's cached detached
// snapshot for runID via the dedicated run-scoped FetchDetachedRunSnapshots RPC with ZERO
// socket-close / connection-lifecycle side effects so a healthy replacement runner connected to
// ownerNodeID is NEVER disconnected by a repair retry or competing sweep (Major #8).
func (o *Orchestrator) fetchRemoteOwnerDetachedSnapshot(masterCtx request.CTX, ownerNodeID, envID, runID, _ string) (*DetachedRunSnapshot, bool, error) {
	if o.runnerRouter == nil || ownerNodeID == "" || ownerNodeID == o.nodeID || runID == "" {
		return nil, false, nil
	}
	if !o.runnerRouter.IsPeerLive(ownerNodeID) {
		// Owner pod is no longer live in cluster discovery; safe to proceed with persisted checkpoint.
		return nil, false, nil
	}
	baseCtx := context.Background()
	if masterCtx != nil && masterCtx.Context() != nil {
		baseCtx = masterCtx.Context()
	}
	snaps, err := o.runnerRouter.FetchDetachedRunSnapshots(baseCtx, ownerNodeID, envID, []string{runID})
	if err != nil {
		return nil, true, err
	}
	for _, s := range snaps {
		if s != nil && s.RunID == runID {
			return s, true, nil
		}
	}
	return nil, true, nil
}

func (o *Orchestrator) ackRemoteOwnerDetachedSnapshots(ownerNodeID, envID string, runIDs []string) {
	if o.runnerRouter == nil || ownerNodeID == "" || ownerNodeID == o.nodeID || len(runIDs) == 0 {
		return
	}
	if !o.runnerRouter.IsPeerLive(ownerNodeID) {
		return
	}
	idsCopy := append([]string(nil), runIDs...)
	if err := o.runnerRouter.AckDetachedSnapshots(ownerNodeID, envID, idsCopy); err != nil {
		// Bounded async retry on transient ACK send failure so Pod A evicts snapshots promptly;
		// Pod A's periodic reconciliation also reclaims any ACK lost in transit (Major #9).
		o.scheduleAckDetachedSnapshotsRetry(ownerNodeID, envID, idsCopy, 100*time.Millisecond, 1)
	}
}

func (o *Orchestrator) scheduleAckDetachedSnapshotsRetry(ownerNodeID, envID string, runIDs []string, delay time.Duration, attempt int) {
	const maxAckRetries = 3
	if attempt > maxAckRetries || len(runIDs) == 0 || o.runnerRouter == nil {
		return
	}
	timerKey := "ack_snap:" + ownerNodeID + ":" + runIDs[0]
	o.mu.Lock()
	if o.closed {
		o.mu.Unlock()
		return
	}
	if existing, ok := o.drainTimers[timerKey]; ok {
		existing.Stop()
	}
	o.drainTimers[timerKey] = time.AfterFunc(delay, func() {
		o.mu.Lock()
		delete(o.drainTimers, timerKey)
		closed := o.closed
		o.mu.Unlock()
		if closed || o.runnerRouter == nil || !o.runnerRouter.IsPeerLive(ownerNodeID) {
			return
		}
		if err := o.runnerRouter.AckDetachedSnapshots(ownerNodeID, envID, runIDs); err != nil && attempt < maxAckRetries {
			o.scheduleAckDetachedSnapshotsRetry(ownerNodeID, envID, runIDs, min(delay*4, 2*time.Second), attempt+1)
		}
	})
	o.mu.Unlock()
}

func (o *Orchestrator) getRunStreamSnapshotForEnv(ctx context.Context, masterCtx request.CTX, envID, runID string) (*RunStreamSnapshot, bool) {
	if o == nil || runID == "" {
		return nil, false
	}
	if o.projector != nil {
		if snap, ok := o.projector.GetRunStreamSnapshot(runID); ok && snap != nil {
			return snap, true
		}
	}
	if o.runnerRouter == nil || envID == "" {
		return nil, false
	}
	if ctx == nil {
		ctx = context.Background()
	}
	// Ensure a single end-to-end bounded deadline covers both the environment lookup and RPC.
	snapCtx, cancel := context.WithTimeout(ctx, o.streamSnapshotBudget())
	defer cancel()
	if masterCtx == nil {
		var logger mlog.LoggerIFace
		if o.host != nil {
			logger = o.host.Logger()
		}
		masterCtx = request.EmptyContext(logger)
	}
	boundedMasterCtx := store.RequestContextWithMaster(masterCtx.WithContext(snapCtx))

	target := o.resolveLivePeerForSnapshot(boundedMasterCtx, envID)
	if target == "" || snapCtx.Err() != nil {
		return nil, false
	}
	snap, ok, err := o.runnerRouter.GetRunStreamSnapshot(snapCtx, target, runID)
	if err != nil {
		if o.host != nil && o.host.Logger() != nil {
			o.host.Logger().Debug("Cross-pod live stream snapshot RPC failed; falling back to persisted DB checkpoint",
				mlog.String("run_id", runID),
				mlog.String("env_id", envID),
				mlog.String("target_node_id", target),
				mlog.Err(err),
			)
		}
		return nil, false
	}
	return snap, ok && snap != nil
}

// --- LocalRunnerCommandHandler implementation (strictly single-hop local execution) ---

func (o *Orchestrator) HandleRemoteStartTurn(ctx context.Context, envID string, payload ServerStartTurnPayload) (uint64, error) {
	return o.HandleRemoteStartTurnWithAdmission(ctx, envID, payload, false, 0)
}

func (o *Orchestrator) HandleRemoteStartTurnWithAdmission(ctx context.Context, envID string, payload ServerStartTurnPayload, freshlyAdmitted bool, observedEnvRev int64) (uint64, error) {
	if o.gateway == nil {
		return 0, ErrRunnerNotConnected
	}
	if payload.ThreadID != "" {
		unlockThread := o.lockThread(payload.ThreadID)
		defer unlockThread()
	}

	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))

	// Helper to acknowledge an already-active run ONLY while verifying exact ownership under
	// ExecuteFencedForEnvAndRun AND verified (runID, gen) evidence (dispatched or claimed on
	// that exact generation) so an unverified replacement socket before hello completes cannot
	// falsely acknowledge a run and cause Pod A to release tracking (Round 24 Major #1).
	ackActiveRunFenced := func(runID string) (uint64, error) {
		if o.store == nil || runID == "" {
			curGen, _ := o.gateway.CurrentConnGenAndRev(envID)
			if curGen == 0 {
				return 0, ErrRunnerNotConnected
			}
			if runID != "" {
				o.mu.Lock()
				dispatchedGen := o.dispatchedRuns[runID]
				o.mu.Unlock()
				if dispatchedGen != curGen {
					return 0, ErrRunnerNotConnected
				}
			}
			return curGen, nil
		}
		var ackGen uint64
		fenced, fenceErr := o.store.ExecuteFencedForEnvAndRun(masterCtx, envID, runID, o.nodeID, true, func(_ context.Context) error {
			curGen, _ := o.gateway.CurrentConnGenAndRev(envID)
			if curGen == 0 {
				return ErrRunnerNotConnected
			}
			o.mu.Lock()
			dispatchedGen := o.dispatchedRuns[runID]
			o.mu.Unlock()
			if dispatchedGen != curGen {
				return ErrRunnerNotConnected
			}
			ackGen = curGen
			return nil
		})
		if fenceErr != nil {
			return 0, fenceErr
		}
		if !fenced || ackGen == 0 {
			return 0, ErrRunnerNotConnected
		}
		return ackGen, nil
	}

	var run *model.AgentRun
	var thread *model.AgentThread
	if o.store != nil && (payload.RunID != "" || payload.ThreadID != "") {
		if payload.RunID != "" {
			r, err := o.store.GetRun(masterCtx, payload.RunID)
			if err != nil {
				return 0, err
			}
			if r == nil {
				return 0, store.NewErrNotFound("AgentRun", payload.RunID)
			}
			run = r
			if r.Status != model.AgentRunStatusQueued {
				if r.Status.IsActive() {
					return ackActiveRunFenced(r.Id)
				}
				return 0, store.NewErrConflict("AgentRun", nil, "run is no longer queued: "+r.Id)
			}
			th, thErr := o.store.GetThread(masterCtx, r.AgentThreadId)
			if thErr != nil {
				return 0, thErr
			}
			if th == nil {
				return 0, store.NewErrNotFound("AgentThread", r.AgentThreadId)
			}
			thread = th
		}
		threadID := payload.ThreadID
		if threadID == "" && run != nil {
			threadID = run.AgentThreadId
		}
		if threadID != "" {
			runs, listErr := o.store.ListRunsByThread(masterCtx, threadID, 0)
			if listErr != nil {
				return 0, listErr
			}
			foundTarget := payload.RunID == ""
			for _, r := range runs {
				if r == nil {
					continue
				}
				if r.Id == payload.RunID {
					foundTarget = true
					if r.Status != model.AgentRunStatusQueued {
						if r.Status.IsActive() {
							return ackActiveRunFenced(r.Id)
						}
						return 0, store.NewErrConflict("AgentRun", nil, "run is no longer queued: "+r.Id)
					}
					continue
				}
				if r.Status == model.AgentRunStatusRunning ||
					r.Status == model.AgentRunStatusWaitingApproval ||
					r.Status == model.AgentRunStatusWaitingInput ||
					(r.Status == model.AgentRunStatusQueued && o.isRunDispatchedOnConn(envID, r.Id)) {
					// Another run is already executing or in-flight on this thread.
					// Execute ALL ownership-dependent acknowledgements, fresh admission stamps,
					// and thread handoff mutations STRICTLY INSIDE ExecuteFencedForEnvAndRun
					// requiring exact non-empty ConnectedNodeId == o.nodeID so a rejected RPC
					// after takeover to Pod C NEVER mutates handoff or returns false success (Majors #1 & #2).
					if freshlyAdmitted && payload.RunID != "" {
						// Lock order: lockThread -> envMu (WithEnvConnGenAndRev) -> SQL (ExecuteFencedForEnvAndRun) -> o.mu.
						_, admitErr := o.gateway.WithEnvConnGenAndRev(envID, func(curGen uint64, helloRev int64) (bool, error) {
							if curGen == 0 {
								return false, ErrRunnerNotConnected
							}
							o.mu.Lock()
							verifiedHello := o.helloCompletedGen[envID] == curGen
							helloAccepted := o.helloAcceptedGen[envID] == curGen || o.incompleteHelloGen[envID] == curGen
							prevDispatched := o.dispatchedRuns[payload.RunID]
							o.mu.Unlock()
							if !helloAccepted {
								return false, ErrRunnerNotConnected
							}
							if !verifiedHello && (prevDispatched != 0 || observedEnvRev <= 0 || helloRev <= 0 || observedEnvRev < helloRev) {
								return false, ErrRunnerConnChanged
							}
							if o.store != nil {
								fenced, fenceErr := o.store.ExecuteFencedForEnvAndRun(masterCtx, envID, payload.RunID, o.nodeID, true, func(_ context.Context) error {
									if payload.Handoff != nil && payload.Handoff.Reason != "" {
										o.setThreadHandoff(threadID, envID, payload.Handoff.Reason, payload.DriverKind)
									}
									o.mu.Lock()
									defer o.mu.Unlock()
									if o.dispatchedRuns[payload.RunID] == 0 {
										o.admittedOnGen[payload.RunID] = curGen
									}
									return nil
								})
								if fenceErr != nil {
									return false, fenceErr
								}
								if !fenced {
									return false, ErrRunnerNotConnected
								}
								return true, nil
							}
							if payload.Handoff != nil && payload.Handoff.Reason != "" {
								o.setThreadHandoff(threadID, envID, payload.Handoff.Reason, payload.DriverKind)
							}
							o.mu.Lock()
							defer o.mu.Unlock()
							if o.dispatchedRuns[payload.RunID] == 0 {
								o.admittedOnGen[payload.RunID] = curGen
							}
							return true, nil
						})
						if admitErr != nil {
							return 0, admitErr
						}
					} else if o.store != nil {
						fenceRunID := payload.RunID
						if fenceRunID == "" {
							fenceRunID = r.Id
						}
						fenced, fenceErr := o.store.ExecuteFencedForEnvAndRun(masterCtx, envID, fenceRunID, o.nodeID, true, func(_ context.Context) error {
							curGen, _ := o.gateway.CurrentConnGenAndRev(envID)
							if curGen == 0 {
								return ErrRunnerNotConnected
							}
							if payload.Handoff != nil && payload.Handoff.Reason != "" {
								o.setThreadHandoff(threadID, envID, payload.Handoff.Reason, payload.DriverKind)
							}
							return nil
						})
						if fenceErr != nil {
							return 0, fenceErr
						}
						if !fenced {
							return 0, ErrRunnerNotConnected
						}
					} else if payload.Handoff != nil && payload.Handoff.Reason != "" {
						o.setThreadHandoff(threadID, envID, payload.Handoff.Reason, payload.DriverKind)
					}
					return 0, nil
				}
			}
			if !foundTarget {
				return 0, store.NewErrNotFound("AgentRun", payload.RunID)
			}
		}
	}

	// Route immediate dispatch (including already-dispatched idempotency checks!) through the
	// shared ownership-fenced local send helper (Majors #1 & #2).
	var (
		gen uint64
		err error
	)
	if o.store != nil && payload.RunID != "" {
		gen, err = o.sendLocalStartTurnFenced(ctx, masterCtx, envID, payload, freshlyAdmitted, observedEnvRev)
	} else {
		if o.store != nil {
			env, envErr := o.store.GetEnvironment(masterCtx, envID)
			if envErr != nil {
				if isStoreNotFound(envErr) {
					return 0, ErrRunnerNotConnected
				}
				return 0, envErr
			}
			if env == nil || env.DeleteAt != 0 || strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
				return 0, ErrRunnerNotConnected
			}
		}
		gen, err = o.sendLocalStartTurnVerified(ctx, envID, payload, freshlyAdmitted, o.nodeID, observedEnvRev)
	}
	if err != nil {
		return 0, err
	}
	if run != nil && thread != nil {
		o.trackRun(envID, RunProjectionMeta{
			RunID:          run.Id,
			ThreadID:       thread.Id,
			OwnerUserID:    thread.OwnerUserId,
			ResponsePostID: run.ResponsePostId,
		})
	} else {
		o.trackRun(envID, RunProjectionMeta{
			RunID:    payload.RunID,
			ThreadID: payload.ThreadID,
		})
	}
	o.markRunDispatchedForEnv(envID, payload.RunID, gen)
	return gen, nil
}

func (o *Orchestrator) HandleRemoteRespondRequest(ctx context.Context, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error) {
	if o.gateway == nil || !o.gateway.IsConnected(envID) {
		return nil, ErrRunnerNotConnected
	}
	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))
	return o.respondRuntimeRequestLocal(masterCtx, payload.RequestID, payload.Status, payload.Response)
}

func (o *Orchestrator) HandleRemoteInterruptTurnSync(ctx context.Context, envID string, payload ServerInterruptTurnPayload) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
	}
	var run *model.AgentRun
	if o.store != nil && payload.RunID != "" {
		var logger mlog.LoggerIFace
		if o.host != nil {
			logger = o.host.Logger()
		}
		masterCtx := store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))
		if r, gErr := o.store.GetRun(masterCtx, payload.RunID); gErr == nil {
			run = r
		}
	}
	verifiedGen := o.verifiedInterruptGenForRun(envID, run, payload.RunID)
	if verifiedGen == 0 {
		return ErrRunnerNotConnected
	}
	_, err := o.gateway.SendCommandSyncForGenWithOutcome(ctx, envID, verifiedGen, MsgServerInterruptTurn, payload)
	if errors.Is(err, ErrRunnerConnChanged) {
		return ErrRunnerNotConnected
	}
	return err
}

func (o *Orchestrator) HandleRemoteCancelRun(ctx context.Context, envID, threadID, runID, reason string, skipDrain bool) error {
	if o.gateway == nil || !o.gateway.IsConnected(envID) {
		return ErrRunnerNotConnected
	}
	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	masterCtx := store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))
	// Re-verify authoritative DB ownership before sending to our local socket so a stale socket
	// after ownership moved to another pod returns ErrPeerUnavailable rather than writing locally.
	if o.store != nil {
		env, envErr := o.store.GetEnvironment(masterCtx, envID)
		if envErr != nil {
			return envErr
		}
		if env != nil && strings.TrimSpace(env.ConnectedNodeId) != "" && strings.TrimSpace(env.ConnectedNodeId) != o.nodeID {
			return ErrPeerUnavailable
		}
	}
	return o.cancelSingleRunLocal(masterCtx, threadID, runID, reason, skipDrain)
}

func (o *Orchestrator) HandleRemoteStartProviderAuth(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
	var logger mlog.LoggerIFace
	if o.host != nil {
		logger = o.host.Logger()
	}
	rctx := store.RequestContextWithMaster(request.EmptyContext(logger).WithContext(ctx))
	return o.startProviderAuthLocal(rctx, userID, sessionID, envID, providerID, req)
}

func (o *Orchestrator) HandleRemoteSubmitProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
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
	return o.gateway.SendCommandSyncForGen(ctx, envID, expectedGen, MsgServerProviderAuthCancel, ServerProviderAuthCancelPayload{
		AttemptID: attemptID,
	})
}

func (o *Orchestrator) HandleRemoteGetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if o.projector == nil {
		return nil, false
	}
	return o.projector.GetRunStreamSnapshot(runID)
}

func (o *Orchestrator) HandleRemoteSteerTurn(ctx context.Context, envID string, payload ServerSteerTurnPayload) error {
	if o.gateway == nil {
		return ErrRunnerNotConnected
	}
	gen := o.dispatchedGenForRun(envID, payload.RunID)
	if gen == 0 {
		// Current runner connection on this pod does not own payload.RunID (e.g. runner reconnected
		// without this run); reject definitely so the caller queues a fresh turn instead of losing it.
		return ErrRunnerConnChanged
	}
	return o.gateway.SendCommandSyncForGen(ctx, envID, gen, MsgServerSteerTurn, payload)
}

func (o *Orchestrator) HandleRemoteInterruptTurnAsync(envID string, payload ServerInterruptTurnPayload) {
	if o.gateway != nil {
		_ = o.gateway.SendCommand(envID, MsgServerInterruptTurn, payload)
	}
}

func (o *Orchestrator) HandleRemoteProbeProviders(envID string, payload ServerProbeProvidersPayload) {
	if o.gateway != nil {
		_ = o.gateway.SendCommand(envID, MsgServerProbeProviders, payload)
	}
}

func (o *Orchestrator) HandleRemoteUnloadThread(envID string, payload ServerUnloadThreadPayload) {
	if o.gateway != nil {
		_ = o.gateway.SendCommand(envID, MsgServerUnloadThread, payload)
	}
}

func (o *Orchestrator) HandleRemoteGenerateTitle(envID string, payload ServerGenerateTitlePayload) {
	if o.gateway != nil {
		_ = o.gateway.SendCommand(envID, MsgServerGenerateTitle, payload)
	}
}

func (o *Orchestrator) HandleRemoteCloseEnvironment(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string) bool {
	applied, _ := o.HandleRemoteCloseEnvironmentWithSnapshots(envID, intentionalSuspend, cancelReason, expectedTokenHash, 0, false, false, nil)
	return applied
}

func (o *Orchestrator) HandleRemoteCloseEnvironmentWithSnapshots(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxConnRev int64, detachOnly bool, cancelAll bool, runIDs []string) (bool, []*DetachedRunSnapshot) {
	// Reject unfenced remote socket closure (empty expectedTokenHash OR nonpositive expectedMaxConnRev)
	// so a stale or revisionless close RPC can NEVER kill a healthy replacement runner (Majors #5 & #8).
	// Still return explicitly requested confirmed run snapshots when detachOnly is set.
	if expectedTokenHash == "" || expectedMaxConnRev <= 0 {
		if detachOnly && len(runIDs) > 0 {
			return false, o.detachTrackedEnvStreamsForRuns(envID, runIDs)
		}
		return false, nil
	}
	applied := true
	if o.gateway != nil {
		applied = o.gateway.CloseEnvironmentFencedWithRev(envID, intentionalSuspend, expectedTokenHash, expectedMaxConnRev)
	}
	if intentionalSuspend && detachOnly {
		// Always return snapshots ONLY for the explicitly confirmed runIDs (empty runIDs is a strict
		// no-op, Major #7), even if socket closure was fenced out by a newer replacement runner (Major #8).
		return applied, o.detachTrackedEnvStreamsForRuns(envID, runIDs)
	}
	// Require explicit CancelAll=true to cancel all tracked streams; NEVER treat omitted
	// detach_only + empty run_ids as an implicit cancel-all fallback (Minor #11).
	if applied && intentionalSuspend && cancelAll && cancelReason != "" {
		var logger mlog.LoggerIFace
		if o.host != nil {
			logger = o.host.Logger()
		}
		o.cancelTrackedEnvStreams(store.RequestContextWithMaster(request.EmptyContext(logger)), envID, sanitizeRunErrorMessage(cancelReason))
	}
	return applied, nil
}

// HandleRemoteFetchDetachedSnapshots retrieves/detaches warm snapshots strictly for the requested
// confirmed runIDs with ZERO socket-close or connection-lifecycle side effects (Majors #7 & #8).
func (o *Orchestrator) HandleRemoteFetchDetachedSnapshots(envID string, runIDs []string) []*DetachedRunSnapshot {
	if len(runIDs) == 0 {
		return nil
	}
	return o.detachTrackedEnvStreamsForRuns(envID, runIDs)
}

func (o *Orchestrator) HandleRemoteAckDetachedSnapshots(_ string, runIDs []string) {
	o.ackDetachedSnapshots(runIDs)
}
