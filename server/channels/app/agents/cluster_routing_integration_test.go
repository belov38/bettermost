// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/pluginapi/cluster"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type countingManagedProvisioner struct {
	kind         model.AgentProvisionerKind
	ensureCalls  atomic.Int32
	wakeCalls    atomic.Int32
	suspendCalls atomic.Int32
	destroyCalls atomic.Int32
}

func (p *countingManagedProvisioner) Kind() model.AgentProvisionerKind { return p.kind }
func (p *countingManagedProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	p.ensureCalls.Add(1)
	return nil
}
func (p *countingManagedProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment) error {
	p.wakeCalls.Add(1)
	return nil
}
func (p *countingManagedProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	p.suspendCalls.Add(1)
	return nil
}
func (p *countingManagedProvisioner) Destroy(_ context.Context, _ *model.AgentEnvironment) error {
	p.destroyCalls.Add(1)
	return nil
}
func (p *countingManagedProvisioner) SyncSecrets(_ context.Context, _ *model.AgentEnvironment, _ map[string]string, _ []string) ([]string, error) {
	return nil, nil
}
func (p *countingManagedProvisioner) Status(_ context.Context, _ *model.AgentEnvironment) (model.AgentEnvironmentStatus, error) {
	return model.AgentEnvStatusReady, nil
}

func testCrossPodProviders() []*model.AgentProviderInstance {
	return []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			Version:     "0.2.0",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     true,
				SupportsInterrupt: true,
				SupportsApprovals: true,
				SupportsReasoning: true,
				SupportsResume:    true,
				AuthMethods: []model.ProviderAuthMethod{
					model.ProviderAuthMethodBrowserCallback,
					model.ProviderAuthMethodAPIKey,
				},
			},
			Models: []model.AgentProviderModel{
				{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", ContextWindow: 200000, IsDefault: true},
			},
		},
	}
}

func waitForFrameType(t *testing.T, frames <-chan Envelope, want MessageType) Envelope {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case frame, ok := <-frames:
			require.True(t, ok, "runner frame channel closed before receiving %s", want)
			if frame.Type == want {
				return frame
			}
		case <-deadline:
			t.Fatalf("timed out waiting for runner frame %s", want)
		}
	}
}

func sendRunnerEventFrame(t *testing.T, ws *websocket.Conn, seq int64, evt RunnerEventPayload) {
	t.Helper()
	raw, err := json.Marshal(evt)
	require.NoError(t, err)
	env := Envelope{
		ID:      "evt_" + model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Seq:     seq,
		Payload: raw,
	}
	require.NoError(t, ws.WriteJSON(env))
}

func setupTwoPodOrchestrators(t *testing.T, provKind model.AgentProvisionerKind) (
	*memHarnessStore,
	*fakeAppHost,
	*inMemoryClusterBus,
	*inMemoryClusterNode,
	*inMemoryClusterNode,
	*Orchestrator,
	*Orchestrator,
	*countingManagedProvisioner,
	*countingManagedProvisioner,
) {
	t.Helper()
	memStore := newMemHarnessStore()
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")

	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             nodeA,
		KeyFn:                 testRouterKey,
		ClusterNameFn:         func() string { return "ha-test" },
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             nodeB,
		KeyFn:                 testRouterKey,
		ClusterNameFn:         func() string { return "ha-test" },
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 250 * time.Millisecond,
	})

	provA := &countingManagedProvisioner{kind: provKind}
	provB := &countingManagedProvisioner{kind: provKind}

	sharedSigner := newEphemeralScopedTokenSigner(DefaultScopedRunTokenTTL)

	orchA := NewOrchestrator(OrchestratorConfig{
		Store:                 memStore,
		Host:                  host,
		TokenSigner:           sharedSigner,
		Provisioner:           provA,
		RunnerRouter:          routerA,
		ProviderAuthRouter:    routerA,
		NodeID:                "pod-a",
		DisconnectGracePeriod: 200 * time.Millisecond,
		PostCheckpointEvery:   30 * time.Second, // keep checkpoint long so live snapshot vs DB checkpoint is testable
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store:                 memStore,
		Host:                  host,
		TokenSigner:           sharedSigner,
		Provisioner:           provB,
		RunnerRouter:          routerB,
		ProviderAuthRouter:    routerB,
		NodeID:                "pod-b",
		DisconnectGracePeriod: 200 * time.Millisecond,
		PostCheckpointEvery:   30 * time.Second,
	})

	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

	t.Cleanup(func() {
		routerA.Close()
		routerB.Close()
		orchA.Shutdown()
		orchB.Shutdown()
	})

	return memStore, host, bus, nodeA, nodeB, orchA, orchB, provA, provB
}

func TestCrossPod_LocalFastPathIncursZeroClusterHops(t *testing.T) {
	memStore, host, bus, _, _, orchA, _, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Local Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	thread, _, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Local Fast Path",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run, err := orchA.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "hello local"})
	require.NoError(t, err)
	startFrame := waitForFrameType(t, frames, MsgServerStartTurn)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
	assert.Equal(t, run.Id, startPayload.RunID)

	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"local chunk"}`),
	})
	require.Eventually(t, func() bool {
		snap, ok := orchA.GetRunStreamSnapshotWithContext(rctx, run.Id)
		return ok && snap != nil && snap.FullText == "local chunk"
	}, 2*time.Second, 15*time.Millisecond)

	assert.Empty(t, bus.snapshotCaptured(), "local fast-path must send zero cluster messages")
}

func TestCrossPod_TurnSteerApprovalInterruptAndLiveStreamSnapshot(t *testing.T) {
	memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Pod A Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	// Runner connects to Pod A.
	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	// Verify DB ownership recorded Pod A's NodeID.
	freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "pod-a", freshEnv.ConnectedNodeId)
	assert.Equal(t, model.AgentEnvStatusReady, freshEnv.Status)

	// User creates thread and starts a turn on Pod B.
	thread, _, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Cross-Pod Thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "cross-pod prompt"})
	require.NoError(t, err)
	require.NotNil(t, run)

	// Runner on Pod A receives server.start_turn.
	startFrame := waitForFrameType(t, frames, MsgServerStartTurn)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
	assert.Equal(t, run.Id, startPayload.RunID)
	assert.Equal(t, "cross-pod prompt", startPayload.Prompt)

	// Pod B must not retain stale local activeRunMeta / queuedRunPrompt for remotely dispatched runs.
	orchB.mu.Lock()
	_, hasLocalMeta := orchB.activeRunMeta[run.Id]
	_, hasLocalPrompt := orchB.queuedRunPrompt[run.Id]
	orchB.mu.Unlock()
	assert.False(t, hasLocalMeta, "non-owning Pod B should release transient activeRunMeta after remote dispatch")
	assert.False(t, hasLocalPrompt, "non-owning Pod B should release transient queuedRunPrompt after remote dispatch")

	// Runner emits run.started + reasoning.delta + text.delta to Pod A (before 30s DB checkpoint).
	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventReasoningDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"Thinking on Pod A"}`),
	})
	sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"Live stream chunk from Pod A"}`),
	})

	// Wait until Pod A has projected the live stream state.
	require.Eventually(t, func() bool {
		s, ok := orchA.Projector().GetRunStreamSnapshot(run.Id)
		return ok && s != nil && s.FullText == "Live stream chunk from Pod A"
	}, 2*time.Second, 15*time.Millisecond)

	// Client polls Pod B's GetRunStreamSnapshotWithContext -> fetches live snapshot from Pod A!
	snapB, ok := orchB.GetRunStreamSnapshotWithContext(rctx, run.Id)
	require.True(t, ok)
	require.NotNil(t, snapB)
	assert.Equal(t, "Live stream chunk from Pod A", snapB.FullText)
	assert.Equal(t, "Thinking on Pod A", snapB.ReasoningText)
	assert.True(t, snapB.IsStreaming)

	// Client polls Pod B's GetConversation -> overlays live stream text & reasoning!
	convB, err := orchB.GetConversation(rctx, thread.Id)
	require.NoError(t, err)
	require.Len(t, convB.Rounds, 1)
	assert.Equal(t, "Live stream chunk from Pod A", convB.Rounds[0].Text)
	assert.Equal(t, "Thinking on Pod A", convB.Rounds[0].Reasoning.Summary)

	// Simulate snapshot RPC timeout -> graceful fallback (nil, false) and GetConversation falls back to DB checkpoint!
	bus.mu.Lock()
	bus.dropNext = true
	bus.mu.Unlock()
	snapTimeout, okTimeout := orchB.GetRunStreamSnapshotWithContext(rctx, run.Id)
	assert.False(t, okTimeout)
	assert.Nil(t, snapTimeout)

	bus.mu.Lock()
	bus.dropNext = true
	bus.mu.Unlock()
	convFallback, err := orchB.GetConversation(rctx, thread.Id)
	require.NoError(t, err)
	require.Len(t, convFallback.Rounds, 1)
	assert.Equal(t, "", convFallback.Rounds[0].Text, "timeout must fall back cleanly to persisted DB checkpoint")

	// Cross-pod SteerThread from Pod B reaches runner on Pod A.
	require.NoError(t, orchB.SteerThread(rctx, thread.Id, "steer from pod B"))
	steerFrame := waitForFrameType(t, frames, MsgServerSteerTurn)
	var steerPayload ServerSteerTurnPayload
	require.NoError(t, json.Unmarshal(steerFrame.Payload, &steerPayload))
	assert.Equal(t, run.Id, steerPayload.RunID)
	assert.Equal(t, "steer from pod B", steerPayload.Message)

	// Cross-pod auto-steer via StartTurn on Pod B also steers the executing run on Pod A.
	steeredRun, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "auto-steer from pod B"})
	require.NoError(t, err)
	assert.Equal(t, run.Id, steeredRun.Id)
	autoSteerFrame := waitForFrameType(t, frames, MsgServerSteerTurn)
	require.NoError(t, json.Unmarshal(autoSteerFrame.Payload, &steerPayload))
	assert.Equal(t, "auto-steer from pod B", steerPayload.Message)

	// Runner opens approval request on Pod A -> user approves on Pod B -> runner on Pod A receives RespondRequest.
	sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{
		Kind:     EventRequestOpened,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"native_request_id":"nat_req_1","kind":"approval","payload":{"name":"bash","arguments":{"cmd":"ls"}}}`),
	})
	var pendingReq *model.AgentRuntimeRequest
	require.Eventually(t, func() bool {
		reqs, lErr := memStore.ListRequestsByRun(rctx, run.Id)
		if lErr == nil && len(reqs) == 1 && reqs[0].Status == model.AgentRuntimeRequestStatusPending {
			pendingReq = reqs[0]
			return true
		}
		return false
	}, 2*time.Second, 15*time.Millisecond)

	resolvedReq, err := orchB.RespondRuntimeRequest(rctx, pendingReq.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, resolvedReq.Status)
	respFrame := waitForFrameType(t, frames, MsgServerRespondRequest)
	var respPayload ServerRespondRequestPayload
	require.NoError(t, json.Unmarshal(respFrame.Payload, &respPayload))
	assert.Equal(t, pendingReq.Id, respPayload.RequestID)
	assert.Equal(t, "nat_req_1", respPayload.NativeRequestID)

	// Non-owning Pod B must NOT create a phantom stream entry in its local Projector;
	// Pod B's GetRunStreamSnapshotWithContext must continue fetching Pod A's authoritative stream!
	localPhantom, hasPhantom := orchB.Projector().GetRunStreamSnapshot(run.Id)
	assert.False(t, hasPhantom, "Pod B must not create a phantom projector stream on remote RespondRuntimeRequest")
	assert.Nil(t, localPhantom)
	afterApproveSnap, ok := orchB.GetRunStreamSnapshotWithContext(rctx, run.Id)
	require.True(t, ok)
	assert.Equal(t, "Live stream chunk from Pod A", afterApproveSnap.FullText)
	assert.Equal(t, model.AgentRunStatusRunning, afterApproveSnap.Status)

	// Cross-pod InterruptThread from Pod B reaches runner on Pod A.
	require.NoError(t, orchB.InterruptThread(rctx, thread.Id, "user_stopped"))
	intFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
	var intPayload ServerInterruptTurnPayload
	require.NoError(t, json.Unmarshal(intFrame.Payload, &intPayload))
	assert.Equal(t, run.Id, intPayload.RunID)
	assert.Equal(t, "user_stopped", intPayload.Reason)

	// Complete/interrupt run on Pod A -> Pod B's GetRunStreamSnapshotWithContext must return (nil, false).
	sendRunnerEventFrame(t, ws, 5, RunnerEventPayload{
		Kind:     EventRunInterrupted,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"reason":"user_stopped"}`),
	})
	require.Eventually(t, func() bool {
		s, found := orchB.GetRunStreamSnapshotWithContext(rctx, run.Id)
		return !found && s == nil
	}, 2*time.Second, 15*time.Millisecond)
}

func TestCrossPod_DegradedGraceWindowDoesNotMisrouteCommandsButAllowsSnapshot(t *testing.T) {
	memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Grace Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	thread, _, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Grace Thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "grace prompt"})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerStartTurn)

	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"text before brief disconnect"}`),
	})
	require.Eventually(t, func() bool {
		snap, ok := orchA.Projector().GetRunStreamSnapshot(run.Id)
		return ok && snap != nil && snap.FullText == "text before brief disconnect"
	}, 2*time.Second, 15*time.Millisecond)

	// Simulate runner disconnect grace period: Status=Degraded while ConnectedNodeId still points to pod-a.
	require.NoError(t, memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusDegraded, "pod-a", model.GetMillis()))

	// SteerThread must NOT silently succeed while env is Degraded.
	err = orchB.SteerThread(rctx, thread.Id, "should not silently drop")
	assert.Error(t, err)

	// Snapshot lookup STILL succeeds during the grace period while Pod A holds the projector stream.
	snap, ok := orchB.GetRunStreamSnapshotWithContext(rctx, run.Id)
	require.True(t, ok)
	require.NotNil(t, snap)
	assert.Equal(t, "text before brief disconnect", snap.FullText)
}

func TestCrossPod_PeerAwareWakeScheduleFireAndForgetAndCloseEnvironment(t *testing.T) {
	memStore, host, _, _, _, orchA, orchB, _, provB := setupTwoPodOrchestrators(t, model.AgentProvisionerK8s)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "K8s Workspace",
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	// 1. Peer-aware WakeEnvironment on Pod B does NOT call provisioner.Wake() or clobber status to waking.
	woke, err := orchB.WakeEnvironment(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, woke.Status)
	assert.Equal(t, int32(0), provB.wakeCalls.Load(), "Pod B must not re-wake an env ready on live peer Pod A")

	// 2. Peer-aware ExecuteSchedule on Pod B routes turn to Pod A without waking.
	sched := &model.AgentSchedule{
		Id:          model.NewId(),
		UserId:      ownerID,
		Title:       "Morning Digest",
		Prompt:      "summarize overnight alerts",
		Driver:      model.AgentDriverCodex,
		RuntimeMode: model.AgentRuntimeModeFullAccess,
	}
	schedRun, err := orchB.ExecuteSchedule(rctx, sched)
	require.NoError(t, err)
	require.NotNil(t, schedRun)
	schedFrame := waitForFrameType(t, frames, MsgServerStartTurn)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(schedFrame.Payload, &startPayload))
	assert.Equal(t, schedRun.Id, startPayload.RunID)
	assert.Equal(t, int32(0), provB.wakeCalls.Load())

	// 3. Fire-and-forget ProbeProviders and UnloadThread from Pod B reach Pod A's runner.
	require.NoError(t, orchB.ProbeProviders(rctx, ownerID, []string{"codex"}))
	probeFrame := waitForFrameType(t, frames, MsgServerProbeProviders)
	var probePayload ServerProbeProvidersPayload
	require.NoError(t, json.Unmarshal(probeFrame.Payload, &probePayload))
	assert.Equal(t, []string{"codex"}, probePayload.Drivers)

	_, err = orchB.ArchiveThread(rctx, schedRun.AgentThreadId)
	require.NoError(t, err)
	unloadFrame := waitForFrameType(t, frames, MsgServerUnloadThread)
	var unloadPayload ServerUnloadThreadPayload
	require.NoError(t, json.Unmarshal(unloadFrame.Payload, &unloadPayload))
	assert.Equal(t, schedRun.AgentThreadId, unloadPayload.ThreadID)

	// 4. Start a fresh active run on Pod A, then force-suspend from Pod B -> Pod A receives sync InterruptTurn,
	// closes the runner WS with intentionalSuspend=true, and cancels Pod A's live projector stream.
	th2, _, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Suspend Target",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run2, err := orchB.StartTurn(rctx, th2.Id, StartTurnRequest{Prompt: "run before suspend"})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerStartTurn)
	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: th2.Id,
		RunID:    run2.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: th2.Id,
		RunID:    run2.Id,
		Data:     json.RawMessage(`{"delta":"partial before suspend"}`),
	})
	require.Eventually(t, func() bool {
		_, ok := orchA.Projector().GetRunStreamSnapshot(run2.Id)
		return ok
	}, 2*time.Second, 15*time.Millisecond)

	suspendedEnv, err := orchB.SuspendEnvironment(rctx, ownerID, true)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusSuspended, suspendedEnv.Status)
	assert.Equal(t, int32(1), provB.suspendCalls.Load())

	// Runner on Pod A should have received sync interrupt_turn and been disconnected cleanly.
	_ = waitForFrameType(t, frames, MsgServerInterruptTurn)
	require.Eventually(t, func() bool {
		return !orchA.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 15*time.Millisecond)
	require.Eventually(t, func() bool {
		_, ok := orchA.Projector().GetRunStreamSnapshot(run2.Id)
		return !ok
	}, 2*time.Second, 15*time.Millisecond)
}

func TestCrossPod_ProviderAuthStartSubmitCancelAndDisconnect(t *testing.T) {
	memStore, host, _, nodeA, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	sessionID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Auth Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	providers, err := memStore.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.Len(t, providers, 1)
	provID := providers[0].Id

	// 1. StartProviderAuth on Pod B routes to Pod A and binds (pod-a, connGen).
	view, err := orchB.StartProviderAuth(rctx, ownerID, sessionID, provID, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	require.NotNil(t, view)
	assert.Equal(t, "starting", view.State)

	startFrame := waitForFrameType(t, frames, MsgServerProviderAuthStart)
	var startPayload ServerProviderAuthStartPayload
	require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
	assert.Equal(t, view.AttemptID, startPayload.AttemptID)

	// Runner reports awaiting_callback progress to Pod A -> Pod B reads decrypted challenge from DB.
	progEnv, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      view.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validCodexTestAuthorizeURL,
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(progEnv))

	require.Eventually(t, func() bool {
		cur, gErr := orchB.GetProviderAuthAttempt(rctx, ownerID, sessionID, provID, view.AttemptID)
		return gErr == nil && cur != nil && cur.State == "awaiting_callback" && cur.AuthorizeURL == validCodexTestAuthorizeURL
	}, 2*time.Second, 15*time.Millisecond)

	// 2. SubmitProviderAuthCallback on Pod B routes to Pod A with strict expectedGen fencing.
	const cbURL = "http://127.0.0.1:1455/auth/callback?code=oauth_code_123&state=secret_state"
	_, err = orchB.SubmitProviderAuthCallback(rctx, ownerID, sessionID, provID, view.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: cbURL,
	})
	require.NoError(t, err)
	submitFrame := waitForFrameType(t, frames, MsgServerProviderAuthSubmit)
	var submitPayload ServerProviderAuthSubmitPayload
	require.NoError(t, json.Unmarshal(submitFrame.Payload, &submitPayload))
	assert.Equal(t, view.AttemptID, submitPayload.AttemptID)
	assert.Equal(t, cbURL, submitPayload.CallbackURL)

	// 3. CancelProviderAuthAttempt on Pod B routes cancel to Pod A and commits canceled.
	canceledView, err := orchB.CancelProviderAuthAttempt(rctx, ownerID, sessionID, provID, view.AttemptID)
	require.NoError(t, err)
	assert.Equal(t, "canceled", canceledView.State)
	cancelFrame := waitForFrameType(t, frames, MsgServerProviderAuthCancel)
	var cancelPayload ServerProviderAuthCancelPayload
	require.NoError(t, json.Unmarshal(cancelFrame.Payload, &cancelPayload))
	assert.Equal(t, view.AttemptID, cancelPayload.AttemptID)

	// 4. Start a second attempt, then disconnect runner on Pod A -> submit on Pod B returns ErrProviderAuthSessionEnd.
	view2, err := orchB.StartProviderAuth(rctx, ownerID, sessionID, provID, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerProviderAuthStart)

	orchA.Gateway().CloseEnvironment(env.Id, false)
	require.Eventually(t, func() bool {
		return !orchA.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 15*time.Millisecond)

	// Re-check: runner disconnected on Pod A, attempt invalidated/session ended -> ErrProviderAuthSessionEnd or already expired.
	submitView, submitErr := orchB.SubmitProviderAuthCallback(rctx, ownerID, sessionID, provID, view2.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: cbURL,
	})
	if submitErr != nil {
		assert.ErrorIs(t, submitErr, ErrProviderAuthSessionEnd)
	} else {
		require.NotNil(t, submitView)
		assert.Equal(t, "expired", submitView.State)
	}

	// 5. Dead peer (Pod A leaves cluster) -> StartProviderAuth on Pod B immediately returns ErrRunnerNotConnected.
	nodeA.setLive(false)
	_, err = orchB.StartProviderAuth(rctx, ownerID, sessionID, provID, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	assert.ErrorIs(t, err, ErrRunnerNotConnected)
}

func TestCrossPod_HandleRemoteStartTurnPreventsDoubleDispatchAndAcceptForSessionUpdatesSiblings(t *testing.T) {
	memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Double Dispatch & Sibling Approval Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	thread, _, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Concurrent Cross-Pod Thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	// 1. Start run1 via Pod B -> dispatched to Pod A runner.
	run1, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "first run"})
	require.NoError(t, err)
	startFrame1 := waitForFrameType(t, frames, MsgServerStartTurn)
	var sp1 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startFrame1.Payload, &sp1))
	assert.Equal(t, run1.Id, sp1.RunID)

	// Simulate a concurrent cross-pod StartTurn race where run2 was saved while run1 is already
	// dispatched/running on Pod A and HandleRemoteStartTurn is called directly for run2.
	run2, err := memStore.SaveRun(rctx, &model.AgentRun{
		Id:             model.NewId(),
		AgentThreadId:  thread.Id,
		DriverKind:     thread.DriverKind,
		Model:          thread.Model,
		Status:         model.AgentRunStatusQueued,
		TriggerPostId:  run1.TriggerPostId,
		ResponsePostId: model.NewId(),
	})
	require.NoError(t, err)

	gen2, err := orchA.HandleRemoteStartTurn(context.Background(), env.Id, ServerStartTurnPayload{
		RunID:    run2.Id,
		ThreadID: thread.Id,
		Prompt:   "second concurrent run",
	})
	require.NoError(t, err)
	assert.Equal(t, uint64(0), gen2, "HandleRemoteStartTurn must defer (gen=0) while run1 is active/dispatched")
	assert.False(t, orchA.isRunDispatchedOnConn(env.Id, run2.Id), "run2 must remain queued and not dispatched")

	select {
	case unexpected := <-frames:
		t.Fatalf("expected no double-dispatched start_turn frame for run2, got %s", unexpected.Type)
	case <-time.After(150 * time.Millisecond):
	}

	// 2. Open two approval requests on run1, respond to the first with acceptForSession from Pod B,
	// and verify Pod A's live stream snapshot marks BOTH tool calls approved (not just the primary).
	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventRequestOpened,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"native_request_id":"nat_sib_1","kind":"approval","payload":{"name":"bash","arguments":{"cmd":"ls"}}}`),
	})
	sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
		Kind:     EventRequestOpened,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"native_request_id":"nat_sib_2","kind":"approval","payload":{"name":"bash","arguments":{"cmd":"pwd"}}}`),
	})

	var reqs []*model.AgentRuntimeRequest
	require.Eventually(t, func() bool {
		list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
		if lErr != nil || len(list) < 2 {
			return false
		}
		snap, ok := orchA.Projector().GetRunStreamSnapshot(run1.Id)
		if !ok || snap == nil || len(snap.ToolCalls) < 2 {
			return false
		}
		reqs = list
		return true
	}, 2*time.Second, 15*time.Millisecond)

	_, err = orchB.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerRespondRequest)

	// A second concurrent/duplicate response on Pod B must be rejected with store.ErrConflict
	// without emitting a second runner frame.
	_, dupErr := orchB.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
	require.Error(t, dupErr)
	var conflictErr *store.ErrConflict
	assert.ErrorAs(t, dupErr, &conflictErr)

	snap, ok := orchB.GetRunStreamSnapshotWithContext(rctx, run1.Id)
	require.True(t, ok)
	require.NotNil(t, snap)
	require.Len(t, snap.ToolCalls, 2)
	for _, tc := range snap.ToolCalls {
		assert.Equal(t, ToolCallStatusAccepted, tc.Status, "acceptForSession must update sibling approval status in Pod A projector stream")
	}

	// 3. Complete run1 -> Pod A's finalizeRun -> tryDispatchNextQueued automatically drains run2 in FIFO order!
	sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	startFrame2 := waitForFrameType(t, frames, MsgServerStartTurn)
	var sp2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startFrame2.Payload, &sp2))
	assert.Equal(t, run2.Id, sp2.RunID)
}

func TestCrossPod_FencedCloseAndHeartbeatTokenRevocation(t *testing.T) {
	memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken1, hash1, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Fenced Close & Revocation Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash1,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	// Connect runner with token1 on Pod A.
	ws1, _ := connectMockAuthRunner(t, orchA, env, rawToken1, testCrossPodProviders())
	defer func() { _ = ws1.Close() }()
	require.True(t, orchA.Gateway().IsConnected(env.Id))

	// Rotate token on Pod B -> synchronous cross-pod fenced close disconnects ws1 on Pod A.
	rotatedEnv, rawToken2, err := orchB.RotateEnvironmentToken(rctx, ownerID)
	require.NoError(t, err)
	require.NotEmpty(t, rawToken2)
	require.NotEqual(t, hash1, rotatedEnv.AuthTokenHash)
	assert.False(t, orchA.Gateway().IsConnected(env.Id), "sync fenced CloseEnvironment must disconnect old runner before RotateEnvironmentToken returns")

	// Connect replacement runner with token2 on Pod A.
	ws2, _ := connectMockAuthRunner(t, orchA, rotatedEnv, rawToken2, testCrossPodProviders())
	defer func() { _ = ws2.Close() }()
	require.True(t, orchA.Gateway().IsConnected(env.Id))

	// A delayed close carrying the old hash1 must NOT disconnect the replacement token2 socket!
	assert.False(t, orchA.HandleRemoteCloseEnvironment(env.Id, false, "", hash1), "fenced close for old token hash must report applied=false")
	assert.True(t, orchA.Gateway().IsConnected(env.Id), "fenced close for old token hash must not disconnect replacement socket")

	// Now simulate a lost/dropped close during a second token rotation (update DB hash directly).
	_, hash3, err := GenerateToken()
	require.NoError(t, err)
	require.NoError(t, memStore.RotateEnvironmentTokenHash(rctx, env.Id, hash3, model.GetMillis()))

	// Next runner heartbeat on Pod A enforces DB token hash, closes the revoked socket, AND triggers
	// normal disconnect recovery (marking the environment degraded rather than silently dropping it).
	hbEnv, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{EnvironmentID: env.Id})
	require.NoError(t, err)
	require.NoError(t, ws2.WriteJSON(hbEnv))
	require.Eventually(t, func() bool {
		if orchA.Gateway().IsConnected(env.Id) {
			return false
		}
		curEnv, gErr := memStore.GetEnvironment(rctx, env.Id)
		return gErr == nil && curEnv != nil && curEnv.Status == model.AgentEnvStatusDegraded
	}, 2*time.Second, 15*time.Millisecond, "runner heartbeat must close revoked socket and run disconnect recovery")
}

// hookedHarnessStore wraps memHarnessStore with optional deterministic race hooks for
// concurrency regression tests.
type hookedHarnessStore struct {
	*memHarnessStore
	mu                                    sync.Mutex
	onListActiveRuns                      func(envID string)
	onListActiveRunsErr                   func(envID string) error
	onGetRun                              func(id string) error
	onAfterGetRun                         func(id string, run *model.AgentRun)
	onGetThread                           func(id string)
	onAfterGetThread                      func(id string, th *model.AgentThread)
	onGetThreadErr                        func(id string) error
	onBeforeResolveFenced                 func(id, expectedNodeID string)
	onAfterResolveFenced                  func(id, expectedNodeID string)
	onBeforeClaimReplay                   func(id, expectedNodeID string)
	onAfterClaimReplay                    func(id, expectedNodeID string, claimed bool)
	onBeforeConfirmDelivery               func(envID, expectedNodeID, reqID string)
	onInsideConfirmDelivery               func(envID, expectedNodeID, reqID string)
	onAfterConfirmDelivery                func(envID, expectedNodeID, reqID string, confirmed bool)
	onMarkDelivered                       func(id string, expectedStatus model.AgentRuntimeRequestStatus, expectedClaimToken string) (handled bool, marked bool, err error)
	onListRequestsByRun                   func(runID string) error
	onGetRuntimeRequest                   func(id string) error
	onBeforeInterruptOrphan               func(runID, envID, expectedNodeID string)
	onBeforeFinalizeOrphanPost            func(runID string)
	onBeforeUpdateEnvStatus               func(envID, nodeID string)
	onUpdateRunStatus                     func(id string, status model.AgentRunStatus) error
	onBeforeUpdateRunStatusExpected       func(id string, expected model.AgentRunStatus)
	onBeforeArchiveThreadFenced           func(id string)
	onBeforeDeleteThreadFenced            func(id string)
	onBeforeRevert                        func(id string)
	onBeforeHeartbeatUpdate               func(envID, expectedNodeID, expectedTokenHash string)
	onBeforeDisconnectUpdate              func(envID, expectedNodeID string, status model.AgentEnvironmentStatus)
	onSaveRuntimeRequestAndReconcile      func(req *model.AgentRuntimeRequest) error
	onAfterSaveRuntimeRequestAndReconcile func(res *model.RuntimeRequestReconcileResult)
	onExpireRuntimeRequestReconcile       func(runID, reqID, nativeReqID string) error
	onBeforeExecuteFenced                 func(envID, runID, expectedNodeID string)
	onInsideExecuteFenced                 func(envID, runID, expectedNodeID string)
	onExecuteFencedErr                    func(envID, runID, expectedNodeID string) error
	onInterruptAllActiveRunsReturning     func(envID string) error
	onExpireDisconnectedEnv               func(envID, expectedNodeID string) error
}

func (h *hookedHarnessStore) InterruptAllActiveRunsReturning(rctx request.CTX, envID string, errorCode string, errorMessage string, completedAt int64) ([]*model.AgentRun, error) {
	h.mu.Lock()
	errFn := h.onInterruptAllActiveRunsReturning
	h.mu.Unlock()
	if errFn != nil {
		if err := errFn(envID); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.InterruptAllActiveRunsReturning(rctx, envID, errorCode, errorMessage, completedAt)
}

func (h *hookedHarnessStore) ExpireDisconnectedEnvironmentForNode(rctx request.CTX, envID string, expectedNodeID string, errorCode string, errorMessage string, completedAt int64) (*model.GraceExpiryCleanupResult, error) {
	h.mu.Lock()
	errFn := h.onExpireDisconnectedEnv
	h.mu.Unlock()
	if errFn != nil {
		if err := errFn(envID, expectedNodeID); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.ExpireDisconnectedEnvironmentForNode(rctx, envID, expectedNodeID, errorCode, errorMessage, completedAt)
}

func (h *hookedHarnessStore) ExecuteFencedForEnvAndRun(rctx request.CTX, envID string, runID string, expectedNodeID string, requireNodeMatch bool, fn func(ctx context.Context) error) (bool, error) {
	h.mu.Lock()
	hook := h.onBeforeExecuteFenced
	insideHook := h.onInsideExecuteFenced
	errFn := h.onExecuteFencedErr
	h.mu.Unlock()
	if hook != nil {
		hook(envID, runID, expectedNodeID)
	}
	if errFn != nil {
		if err := errFn(envID, runID, expectedNodeID); err != nil {
			return false, err
		}
	}
	wrapped := fn
	if insideHook != nil {
		wrapped = func(ctx context.Context) error {
			insideHook(envID, runID, expectedNodeID)
			return fn(ctx)
		}
	}
	return h.memHarnessStore.ExecuteFencedForEnvAndRun(rctx, envID, runID, expectedNodeID, requireNodeMatch, wrapped)
}

func (h *hookedHarnessStore) UpdateRunStatus(rctx request.CTX, id string, status model.AgentRunStatus, nativeTurnID string, errorCode string, errorMessage string, usage *model.AgentTokenUsage, completedAt int64) error {
	h.mu.Lock()
	fn := h.onUpdateRunStatus
	h.mu.Unlock()
	if fn != nil {
		if err := fn(id, status); err != nil {
			return err
		}
	}
	return h.memHarnessStore.UpdateRunStatus(rctx, id, status, nativeTurnID, errorCode, errorMessage, usage, completedAt)
}

func (h *hookedHarnessStore) UpdateRunStatusFromExpected(rctx request.CTX, id string, envID string, expectedNodeID string, requireNodeMatch bool, expectedStatus model.AgentRunStatus, status model.AgentRunStatus, errorCode string, errorMessage string, completedAt int64) (bool, error) {
	h.mu.Lock()
	fn := h.onBeforeUpdateRunStatusExpected
	h.mu.Unlock()
	if fn != nil {
		fn(id, expectedStatus)
	}
	return h.memHarnessStore.UpdateRunStatusFromExpected(rctx, id, envID, expectedNodeID, requireNodeMatch, expectedStatus, status, errorCode, errorMessage, completedAt)
}

func (h *hookedHarnessStore) SaveRuntimeRequestAndReconcileRun(rctx request.CTX, req *model.AgentRuntimeRequest) (*model.RuntimeRequestReconcileResult, error) {
	h.mu.Lock()
	fn := h.onSaveRuntimeRequestAndReconcile
	afterFn := h.onAfterSaveRuntimeRequestAndReconcile
	h.mu.Unlock()
	if fn != nil {
		if err := fn(req); err != nil {
			return nil, err
		}
	}
	res, err := h.memHarnessStore.SaveRuntimeRequestAndReconcileRun(rctx, req)
	if err == nil && afterFn != nil {
		afterFn(res)
	}
	return res, err
}

func (h *hookedHarnessStore) ExpireRuntimeRequestAndReconcileRun(rctx request.CTX, runID string, requestID string, nativeRequestID string, resolvedAt int64) (*model.RuntimeRequestReconcileResult, error) {
	h.mu.Lock()
	fn := h.onExpireRuntimeRequestReconcile
	h.mu.Unlock()
	if fn != nil {
		if err := fn(runID, requestID, nativeRequestID); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.ExpireRuntimeRequestAndReconcileRun(rctx, runID, requestID, nativeRequestID, resolvedAt)
}

func (h *hookedHarnessStore) ArchiveThreadIfNoUncoveredActiveRuns(rctx request.CTX, id string, archivedAt int64, coveredRunIDs []string) error {
	h.mu.Lock()
	fn := h.onBeforeArchiveThreadFenced
	h.mu.Unlock()
	if fn != nil {
		fn(id)
	}
	return h.memHarnessStore.ArchiveThreadIfNoUncoveredActiveRuns(rctx, id, archivedAt, coveredRunIDs)
}

func (h *hookedHarnessStore) DeleteThreadIfNoUncoveredActiveRuns(rctx request.CTX, id string, deleteAt int64, coveredRunIDs []string, pendingPostErrorCode string) error {
	h.mu.Lock()
	fn := h.onBeforeDeleteThreadFenced
	h.mu.Unlock()
	if fn != nil {
		fn(id)
	}
	return h.memHarnessStore.DeleteThreadIfNoUncoveredActiveRuns(rctx, id, deleteAt, coveredRunIDs, pendingPostErrorCode)
}

func (h *hookedHarnessStore) ListRequestsByRun(rctx request.CTX, runID string) ([]*model.AgentRuntimeRequest, error) {
	h.mu.Lock()
	fn := h.onListRequestsByRun
	h.mu.Unlock()
	if fn != nil {
		if err := fn(runID); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.ListRequestsByRun(rctx, runID)
}

func (h *hookedHarnessStore) GetRuntimeRequest(rctx request.CTX, id string) (*model.AgentRuntimeRequest, error) {
	h.mu.Lock()
	fn := h.onGetRuntimeRequest
	h.mu.Unlock()
	if fn != nil {
		if err := fn(id); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.GetRuntimeRequest(rctx, id)
}

func (h *hookedHarnessStore) UpdateEnvironmentStatus(rctx request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) error {
	h.mu.Lock()
	fn := h.onBeforeUpdateEnvStatus
	h.mu.Unlock()
	if fn != nil {
		fn(id, connectedNodeID)
	}
	return h.memHarnessStore.UpdateEnvironmentStatus(rctx, id, status, connectedNodeID, heartbeatAt)
}

func (h *hookedHarnessStore) FinalizeOrphanPostPersisted(rctx request.CTX, runID string, expectedErrorCode string, finalErrorCode string) (bool, error) {
	h.mu.Lock()
	fn := h.onBeforeFinalizeOrphanPost
	h.mu.Unlock()
	if fn != nil {
		fn(runID)
	}
	return h.memHarnessStore.FinalizeOrphanPostPersisted(rctx, runID, expectedErrorCode, finalErrorCode)
}

func (h *hookedHarnessStore) MarkRuntimeRequestDelivered(rctx request.CTX, id string, expectedStatus model.AgentRuntimeRequestStatus, expectedClaimToken string) (bool, error) {
	h.mu.Lock()
	fn := h.onMarkDelivered
	h.mu.Unlock()
	if fn != nil {
		if handled, marked, err := fn(id, expectedStatus, expectedClaimToken); handled {
			return marked, err
		}
	}
	return h.memHarnessStore.MarkRuntimeRequestDelivered(rctx, id, expectedStatus, expectedClaimToken)
}

func (h *hookedHarnessStore) ConfirmRuntimeRequestDeliveryFenced(
	rctx request.CTX,
	opts model.ConfirmRuntimeRequestDeliveryOptions,
	deliverFn func(ctx context.Context) error,
) (*model.RuntimeRequestDeliveryResult, error) {
	h.mu.Lock()
	before := h.onBeforeConfirmDelivery
	inside := h.onInsideConfirmDelivery
	markHook := h.onMarkDelivered
	h.mu.Unlock()
	if before != nil {
		before(opts.EnvID, opts.ExpectedNodeID, opts.RequestID)
	}
	if markHook != nil {
		// Allow tests injecting MarkRuntimeRequestDelivered failures/zero-rows to intercept
		// confirmation right after deliverFn runs under the environment fence.
		wrappedDeliver := func(ctx context.Context) error {
			if inside != nil {
				inside(opts.EnvID, opts.ExpectedNodeID, opts.RequestID)
			}
			return deliverFn(ctx)
		}
		var markOverrideHandled bool
		var markOverrideRes bool
		var markOverrideErr error
		res, err := h.memHarnessStore.ConfirmRuntimeRequestDeliveryFenced(
			rctx, opts,
			func(ctx context.Context) error {
				if dErr := wrappedDeliver(ctx); dErr != nil {
					return dErr
				}
				if handled, m, mErr := markHook(opts.RequestID, opts.ExpectedStatus, opts.ExpectedClaimToken); handled {
					markOverrideHandled = true
					markOverrideRes = m
					markOverrideErr = mErr
					return errSimulatedConfirmAbort
				}
				return nil
			},
		)
		if markOverrideHandled {
			h.mu.Lock()
			after := h.onAfterConfirmDelivery
			h.mu.Unlock()
			if after != nil {
				after(opts.EnvID, opts.ExpectedNodeID, opts.RequestID, markOverrideRes)
			}
			if markOverrideErr != nil {
				return nil, markOverrideErr
			}
			return &model.RuntimeRequestDeliveryResult{Confirmed: markOverrideRes}, nil
		}
		confirmed := res != nil && res.Confirmed
		h.mu.Lock()
		after := h.onAfterConfirmDelivery
		h.mu.Unlock()
		if after != nil {
			after(opts.EnvID, opts.ExpectedNodeID, opts.RequestID, confirmed)
		}
		return res, err
	}

	wrappedDeliver := deliverFn
	if inside != nil {
		wrappedDeliver = func(ctx context.Context) error {
			inside(opts.EnvID, opts.ExpectedNodeID, opts.RequestID)
			return deliverFn(ctx)
		}
	}
	res, err := h.memHarnessStore.ConfirmRuntimeRequestDeliveryFenced(rctx, opts, wrappedDeliver)
	confirmed := res != nil && res.Confirmed
	h.mu.Lock()
	after := h.onAfterConfirmDelivery
	h.mu.Unlock()
	if after != nil {
		after(opts.EnvID, opts.ExpectedNodeID, opts.RequestID, confirmed)
	}
	return res, err
}

var errSimulatedConfirmAbort = errors.New("simulated mark delivered override")

func (h *hookedHarnessStore) InterruptRunIfEnvNodeMatches(rctx request.CTX, runID string, envID string, expectedNodeID string, requireNodeMatch bool, errorCode string, errorMessage string, completedAt int64) (bool, error) {
	h.mu.Lock()
	fn := h.onBeforeInterruptOrphan
	h.mu.Unlock()
	if fn != nil {
		fn(runID, envID, expectedNodeID)
	}
	return h.memHarnessStore.InterruptRunIfEnvNodeMatches(rctx, runID, envID, expectedNodeID, requireNodeMatch, errorCode, errorMessage, completedAt)
}

func (h *hookedHarnessStore) GetRun(rctx request.CTX, id string) (*model.AgentRun, error) {
	h.mu.Lock()
	fn := h.onGetRun
	afterFn := h.onAfterGetRun
	h.mu.Unlock()
	if fn != nil {
		if err := fn(id); err != nil {
			return nil, err
		}
	}
	run, err := h.memHarnessStore.GetRun(rctx, id)
	if err == nil && afterFn != nil {
		afterFn(id, run)
	}
	return run, err
}

func (h *hookedHarnessStore) GetThread(rctx request.CTX, id string) (*model.AgentThread, error) {
	h.mu.Lock()
	fn := h.onGetThread
	afterFn := h.onAfterGetThread
	errFn := h.onGetThreadErr
	h.mu.Unlock()
	if fn != nil {
		fn(id)
	}
	if errFn != nil {
		if err := errFn(id); err != nil {
			return nil, err
		}
	}
	th, err := h.memHarnessStore.GetThread(rctx, id)
	if err == nil && afterFn != nil {
		afterFn(id, th)
	}
	return th, err
}

func (h *hookedHarnessStore) ClaimResolvedRuntimeRequestReplay(rctx request.CTX, id, envID, expectedNodeID string, requireNodeMatch bool, expectedStatus model.AgentRuntimeRequestStatus, expectedResponse json.RawMessage, expectedResolvedAt int64, expectedClaimToken, nextClaimToken string, nextResolvedAt int64) (bool, error) {
	h.mu.Lock()
	before := h.onBeforeClaimReplay
	h.mu.Unlock()
	if before != nil {
		before(id, expectedNodeID)
	}
	claimed, err := h.memHarnessStore.ClaimResolvedRuntimeRequestReplay(rctx, id, envID, expectedNodeID, requireNodeMatch, expectedStatus, expectedResponse, expectedResolvedAt, expectedClaimToken, nextClaimToken, nextResolvedAt)
	h.mu.Lock()
	after := h.onAfterClaimReplay
	h.mu.Unlock()
	if err == nil && after != nil {
		after(id, expectedNodeID, claimed)
	}
	return claimed, err
}

func (h *hookedHarnessStore) RevertRuntimeRequestToPending(rctx request.CTX, id string, expectedStatus model.AgentRuntimeRequestStatus, expectedResolvedAt int64, expectedClaimToken string) (bool, error) {
	h.mu.Lock()
	fn := h.onBeforeRevert
	h.mu.Unlock()
	if fn != nil {
		fn(id)
	}
	return h.memHarnessStore.RevertRuntimeRequestToPending(rctx, id, expectedStatus, expectedResolvedAt, expectedClaimToken)
}

func (h *hookedHarnessStore) ListActiveRunsByEnvironment(rctx request.CTX, envID string, includePendingRevoked bool) ([]*model.AgentRun, error) {
	h.mu.Lock()
	fn := h.onListActiveRuns
	errFn := h.onListActiveRunsErr
	h.mu.Unlock()
	if fn != nil {
		fn(envID)
	}
	if errFn != nil {
		if err := errFn(envID); err != nil {
			return nil, err
		}
	}
	return h.memHarnessStore.ListActiveRunsByEnvironment(rctx, envID, includePendingRevoked)
}

func (h *hookedHarnessStore) ResolveRuntimeRequestIfEnvNodeMatches(rctx request.CTX, id, envID, expectedNodeID string, requireNodeMatch bool, status model.AgentRuntimeRequestStatus, response json.RawMessage, claimToken string, resolvedAt int64) (bool, error) {
	h.mu.Lock()
	before := h.onBeforeResolveFenced
	after := h.onAfterResolveFenced
	h.mu.Unlock()
	if before != nil {
		before(id, expectedNodeID)
	}
	claimed, err := h.memHarnessStore.ResolveRuntimeRequestIfEnvNodeMatches(rctx, id, envID, expectedNodeID, requireNodeMatch, status, response, claimToken, resolvedAt)
	if claimed && err == nil && after != nil {
		after(id, expectedNodeID)
	}
	return claimed, err
}

func (h *hookedHarnessStore) UpdateEnvironmentStatusReturning(rctx request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) (int64, error) {
	h.mu.Lock()
	fn := h.onBeforeUpdateEnvStatus
	h.mu.Unlock()
	if fn != nil {
		fn(id, connectedNodeID)
	}
	return h.memHarnessStore.UpdateEnvironmentStatusReturning(rctx, id, status, connectedNodeID, heartbeatAt)
}

func (h *hookedHarnessStore) UpdateEnvironmentStatusIfNodeMatches(rctx request.CTX, envID, expectedNodeID string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, int64, error) {
	h.mu.Lock()
	fn := h.onBeforeDisconnectUpdate
	h.mu.Unlock()
	if fn != nil {
		fn(envID, expectedNodeID, status)
	}
	return h.memHarnessStore.UpdateEnvironmentStatusIfNodeMatches(rctx, envID, expectedNodeID, status, heartbeatAt)
}

func (h *hookedHarnessStore) UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx request.CTX, envID, expectedNodeID, expectedTokenHash string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, int64, error) {
	h.mu.Lock()
	fn := h.onBeforeHeartbeatUpdate
	h.mu.Unlock()
	if fn != nil {
		fn(envID, expectedNodeID, expectedTokenHash)
	}
	return h.memHarnessStore.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, envID, expectedNodeID, expectedTokenHash, status, heartbeatAt)
}

func connectMockAuthRunnerWithActiveRuns(
	t *testing.T,
	orch *Orchestrator,
	env *model.AgentEnvironment,
	rawToken string,
	providers []*model.AgentProviderInstance,
	activeRuns []ActiveRunCursor,
	activeRunsComplete bool,
) (*websocket.Conn, chan Envelope) {
	ws, frames, _ := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, providers, activeRuns, activeRunsComplete)
	return ws, frames
}

func connectMockAuthRunnerWithCloseErr(
	t *testing.T,
	orch *Orchestrator,
	env *model.AgentEnvironment,
	rawToken string,
	providers []*model.AgentProviderInstance,
	activeRuns []ActiveRunCursor,
	activeRunsComplete bool,
) (*websocket.Conn, chan Envelope, <-chan error) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		orch.Gateway().ServeRunnerWS(w, r)
	}))
	t.Cleanup(ts.Close)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	headers := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	require.NoError(t, err)
	t.Cleanup(func() { _ = ws.Close() })

	hello, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
		EnvironmentID:      env.Id,
		RunnerVersion:      "0.2.0",
		ProtocolVersion:    ProtocolVersion,
		WorkspaceRoot:      env.WorkspaceRoot,
		Providers:          providers,
		ActiveRuns:         activeRuns,
		ActiveRunsComplete: activeRunsComplete,
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(hello))

	frames := make(chan Envelope, 64)
	closeErrCh := make(chan error, 1)
	go func() {
		defer close(frames)
		for {
			var frame Envelope
			if err := ws.ReadJSON(&frame); err != nil {
				closeErrCh <- err
				return
			}
			frames <- frame
		}
	}()

	require.Eventually(t, func() bool {
		return orch.Gateway().IsConnected(env.Id)
	}, 3*time.Second, 10*time.Millisecond)
	_ = waitForFrameType(t, frames, MsgServerAck)
	return ws, frames, closeErrCh
}

// Regression test for Findings 1 & 4: cross-pod auto-steer must check the dispatched connection
// generation on the owning pod so a prompt is never silently discarded by a replacement runner
// after reconnect; Pod B falls back to saving a new queued turn, and once onRunnerReady reconciles
// the stale running row omitted from hello.active_runs, the replacement runner receives run2's
// server.start_turn and prompt!
func TestCrossPod_AutoSteerFallsBackToNewTurnAfterRunnerReconnect(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")
	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-steer-rec" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-steer-rec" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	orchA := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a",
		DisconnectGracePeriod: 5 * time.Second,
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b",
		DisconnectGracePeriod: 5 * time.Second,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(func() {
		routerA.Close()
		routerB.Close()
		orchA.Shutdown()
		orchB.Shutdown()
	})

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Auto-Steer Reconnect Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws1, frames1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())

	thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "initial turn",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames1, MsgServerStartTurn)

	sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	require.Eventually(t, func() bool {
		r, gErr := baseStore.GetRun(rctx, run1.Id)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusRunning
	}, 2*time.Second, 15*time.Millisecond)

	// Disconnect ws1 and hold ws2's onRunnerReady reconciliation momentarily so Pod B hits the
	// exact auto-steer window while run1 is still running in Postgres and ws2 is gen 2!
	_ = ws1.Close()
	require.Eventually(t, func() bool {
		return !orchA.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 15*time.Millisecond)

	reconcileEntered := make(chan struct{})
	releaseReconcile := make(chan struct{})
	var enteredOnce sync.Once
	hookStore.mu.Lock()
	hookStore.onListActiveRuns = func(envID string) {
		if envID == env.Id {
			enteredOnce.Do(func() { close(reconcileEntered) })
			<-releaseReconcile
		}
	}
	hookStore.mu.Unlock()
	t.Cleanup(func() {
		select {
		case <-releaseReconcile:
		default:
			close(releaseReconcile)
		}
	})

	ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, testCrossPodProviders(), nil, true)
	defer func() { _ = ws2.Close() }()
	require.True(t, orchA.Gateway().IsConnected(env.Id))

	select {
	case <-reconcileEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for ws2 onRunnerReady reconciliation to start")
	}

	// While run1 is still running in Postgres, Pod B attempts cross-pod auto-steer.
	// Pod A must reject it with ErrRunnerConnChanged (gen 2 does not own run1), and Pod B
	// must fall back to saving a new queued turn instead of losing the prompt!
	const followUpPrompt = "follow-up prompt must not be lost"
	run2, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt: followUpPrompt,
	})
	require.NoError(t, err)
	require.NotNil(t, run2)
	assert.NotEqual(t, run1.Id, run2.Id, "auto-steer rejected after runner reconnect must save a new turn instead of returning run1")
	assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

	// Release onRunnerReady reconciliation -> stale run1 (omitted from active_runs) is finalized
	// interrupted AND queued run2 is drained and dispatched all the way to replacement runner ws2!
	hookStore.mu.Lock()
	hookStore.onListActiveRuns = nil
	hookStore.mu.Unlock()
	close(releaseReconcile)

	start2 := waitForFrameType(t, frames2, MsgServerStartTurn)
	var sp2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(start2.Payload, &sp2))
	assert.Equal(t, run2.Id, sp2.RunID, "replacement runner must receive server.start_turn for queued run2 after stale run1 reconciliation")
	assert.Equal(t, followUpPrompt, sp2.Prompt)

	finalRun1, err := baseStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, finalRun1.Status, "stale run1 omitted from hello.active_runs must be reconciled interrupted")
}

// Regression test for Findings 2 & 3: stopping a dispatched turn from Pod B during the post-dispatch /
// pre-run.started window (while DB status is still queued) must:
//   - return ErrPeerUnavailable without locally cancelling in Postgres when Pod A is missing from Pod B's discovery;
//   - once Pod A is discovered, route to Pod A under its thread lock, interrupt the runner without prematurely
//     marking DB terminal, and drain the next queued turn after run.interrupted arrives.
func TestCrossPod_InterruptByResponsePostPreRunStartedDrainsQueuedTurn(t *testing.T) {
	memStore, host, _, _, nodeB, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Pre-Start Interrupt Drain Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	// Dispatch run1 on Pod A, but do NOT send EventRunStarted yet: Postgres still says queued!
	thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "first turn pre-start",
	})
	require.NoError(t, err)
	start1 := waitForFrameType(t, frames, MsgServerStartTurn)
	var sp1 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(start1.Payload, &sp1))
	require.Equal(t, run1.Id, sp1.RunID)

	curRun1, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	require.Equal(t, model.AgentRunStatusQueued, curRun1.Status, "precondition: run1 is dispatched on Pod A but still queued in DB")

	// Queue run2 behind run1 from Pod B.
	run2, err := orchB.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt: "second queued turn must drain",
	})
	require.NoError(t, err)
	require.NotEqual(t, run1.Id, run2.Id)
	require.Equal(t, model.AgentRunStatusQueued, run2.Status)

	// Cold-peer guard (Finding 3): hide Pod A from Pod B's discovery. Both InterruptByResponsePost
	// and InterruptThread MUST return retryable ErrPeerUnavailable and MUST NOT locally mark run1
	// terminal in Postgres while Pod A still owns the environment in DB!
	nodeB.setPeerHidden("pod-a", true)
	assert.ErrorIs(t, orchB.InterruptByResponsePost(rctx, run1.ResponsePostId), ErrPeerUnavailable)
	assert.ErrorIs(t, orchB.InterruptThread(rctx, thread.Id, "user_stopped"), ErrPeerUnavailable)
	stillQueued, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status, "cold peer must never locally cancel a remote live run in Postgres")
	nodeB.setPeerHidden("pod-a", false)

	// Stop run1 by response post from Pod B during the post-dispatch / pre-run.started window.
	require.NoError(t, orchB.InterruptByResponsePost(rctx, run1.ResponsePostId))

	// Pod A must forward interrupt_turn to the runner WITHOUT prematurely marking run1 terminal in DB!
	intFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
	var intPayload ServerInterruptTurnPayload
	require.NoError(t, json.Unmarshal(intFrame.Payload, &intPayload))
	assert.Equal(t, run1.Id, intPayload.RunID)

	midRun1, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, midRun1.Status, "run1 must stay non-terminal until runner acknowledges interruption")

	// Runner reports run.interrupted -> Pod A runs finalizeRun -> tryDispatchNextQueued drains run2!
	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunInterrupted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"reason":"user_stopped"}`),
	})

	start2 := waitForFrameType(t, frames, MsgServerStartTurn)
	var sp2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(start2.Payload, &sp2))
	assert.Equal(t, run2.Id, sp2.RunID, "run2 must be dispatched after run1 finalizes interruption")
}

// Regression test for Findings 3 & 9: token rotation fenced close must run the disconnect path so
// Postgres transitions the environment to degraded, the returned environment reflects degraded
// (not stale ready), and Pod B's WakeEnvironment actually invokes the managed provisioner.
func TestCrossPod_RotateTokenTransitionsEnvDegradedAndAllowsManagedWake(t *testing.T) {
	memStore, host, _, _, _, orchA, orchB, _, provB := setupTwoPodOrchestrators(t, model.AgentProvisionerK8s)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken1, hash1, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Managed Token Rotate Degraded Test",
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash1,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws1, _ := connectMockAuthRunner(t, orchA, env, rawToken1, testCrossPodProviders())
	defer func() { _ = ws1.Close() }()
	require.True(t, orchA.Gateway().IsConnected(env.Id))
	require.True(t, orchB.isEnvConnectedByID(rctx, env.Id))

	// Rotate token from Pod B -> returned environment must reflect post-close degraded status (Finding 9)!
	rotatedEnv, _, err := orchB.RotateEnvironmentToken(rctx, ownerID)
	require.NoError(t, err)
	require.NotNil(t, rotatedEnv)
	assert.Equal(t, model.AgentEnvStatusDegraded, rotatedEnv.Status,
		"RotateEnvironmentToken response must reflect post-close degraded status rather than stale ready")
	assert.False(t, orchA.Gateway().IsConnected(env.Id))

	// Postgres must immediately reflect degraded status (not stale ready) and Pod B must see disconnected.
	afterRotate, err := memStore.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, afterRotate.Status,
		"token rotation fenced close must transition environment to degraded via handleDisconnect")
	assert.False(t, orchB.isEnvConnectedByID(rctx, env.Id),
		"Pod B must not see disconnected environment as connected after token rotation")

	// Managed WakeEnvironment on Pod B must actually invoke the provisioner rather than returning a ready no-op.
	wokenEnv, err := orchB.WakeEnvironment(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusWaking, wokenEnv.Status)
	assert.Equal(t, int32(1), provB.wakeCalls.Load(), "WakeEnvironment on Pod B must invoke managed provisioner after token-rotation disconnect")
}

// Regression test for Finding 5: missing peer presence on a cold-started Pod B must NOT expire or
// cancel a live provider OAuth attempt whose runner is still connected to Pod A in Postgres.
func TestCrossPod_ProviderAuthMissingPeerPresencePreservesLiveAttempt(t *testing.T) {
	memStore, host, _, _, nodeB, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	sessionID := "sess_" + model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Cold Peer OAuth Preservation Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	providers, err := memStore.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.NotEmpty(t, providers)
	providerID := providers[0].Id

	// Start interactive browser OAuth attempt on Pod A and advance to awaiting_callback.
	view, err := orchA.StartProviderAuth(rctx, ownerID, sessionID, providerID, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerProviderAuthStart)

	progEnv, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      view.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validCodexTestAuthorizeURL,
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(progEnv))

	require.Eventually(t, func() bool {
		cur, gErr := orchA.GetProviderAuthAttempt(rctx, ownerID, sessionID, providerID, view.AttemptID)
		return gErr == nil && cur != nil && cur.State == "awaiting_callback"
	}, 2*time.Second, 15*time.Millisecond)

	// Simulate a cold-started Pod B that has NOT yet discovered Pod A via presence beacons.
	// Pod A is still alive and owns the runner socket in Postgres.
	nodeB.setPeerHidden("pod-a", true)

	const cbURL = "http://127.0.0.1:1455/auth/callback?code=abc&state=xyz"
	// Submit on cold Pod B must return retryable ErrProviderAuthNodeMismatch and MUST NOT expire the attempt!
	_, submitErr := orchB.SubmitProviderAuthCallback(rctx, ownerID, sessionID, providerID, view.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: cbURL,
	})
	require.ErrorIs(t, submitErr, ErrProviderAuthNodeMismatch)

	stillLive, err := orchA.GetProviderAuthAttempt(rctx, ownerID, sessionID, providerID, view.AttemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_callback", stillLive.State,
		"missing peer presence on cold Pod B must never expire a live OAuth attempt on Pod A")

	// Cancel on cold Pod B must return retryable ErrProviderAuthCancelFailed and MUST NOT commit canceled!
	_, cancelErr := orchB.CancelProviderAuthAttempt(rctx, ownerID, sessionID, providerID, view.AttemptID)
	require.ErrorIs(t, cancelErr, ErrProviderAuthCancelFailed)

	stillLive2, err := orchA.GetProviderAuthAttempt(rctx, ownerID, sessionID, providerID, view.AttemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_callback", stillLive2.State,
		"missing peer presence on cold Pod B must never terminalize a live OAuth attempt as canceled")

	// Once Pod B discovers Pod A, Submit succeeds cleanly and reaches the runner!
	nodeB.setPeerHidden("pod-a", false)
	submitted, err := orchB.SubmitProviderAuthCallback(rctx, ownerID, sessionID, providerID, view.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: cbURL,
	})
	require.NoError(t, err)
	require.NotNil(t, submitted)
	assert.Equal(t, view.AttemptID, submitted.AttemptID)
	submitFrame := waitForFrameType(t, frames, MsgServerProviderAuthSubmit)
	var submitPayload ServerProviderAuthSubmitPayload
	require.NoError(t, json.Unmarshal(submitFrame.Payload, &submitPayload))
	assert.Equal(t, cbURL, submitPayload.CallbackURL)
}

// Regression test for Finding 6: during a rolling upgrade, a live pre-Slice-1B peer (present in
// cluster discovery without agent_router_v1 capability) must preserve Ready status on WakeEnvironment
// without invoking the provisioner, while returning ErrPeerRoutingUnsupported for routed commands.
func TestCrossPod_RollingUpgradeLegacyPeerPreservesReadyAndReturnsUnsupported(t *testing.T) {
	memStore, host, _, nodeA, _, orchA, orchB, _, provB := setupTwoPodOrchestrators(t, model.AgentProvisionerK8s)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Rolling Upgrade Legacy Owner Test",
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	providers, err := memStore.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.NotEmpty(t, providers)

	thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "legacy owner turn",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerStartTurn)
	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	require.Eventually(t, func() bool {
		r, gErr := memStore.GetRun(rctx, run1.Id)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusRunning
	}, 2*time.Second, 15*time.Millisecond)

	// Mark Pod A as a live pre-Slice-1B peer (present in cluster discovery, lacks agent_router_v1).
	nodeA.setLegacy(true)
	assert.True(t, orchB.runnerRouter.IsPeerPresent("pod-a"))
	assert.False(t, orchB.runnerRouter.IsPeerLive("pod-a"))

	// WakeEnvironment on Pod B MUST preserve Ready status and MUST NOT call the provisioner!
	woken, err := orchB.WakeEnvironment(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, woken.Status,
		"healthy runner on live legacy Slice 1A peer must stay Ready during rolling upgrade")
	assert.Equal(t, int32(0), provB.wakeCalls.Load(),
		"WakeEnvironment must not invoke provisioner when live legacy peer owns the runner")

	// Cross-pod routed commands (StartProviderAuth, Interrupt, SteerThread, ProbeProviders) must all
	// consistently return explicit ErrPeerRoutingUnsupported (Finding 8).
	_, authErr := orchB.StartProviderAuth(rctx, ownerID, "sess_legacy", providers[0].Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	assert.ErrorIs(t, authErr, ErrPeerRoutingUnsupported)

	intErr := orchB.InterruptByResponsePost(rctx, run1.ResponsePostId)
	assert.ErrorIs(t, intErr, ErrPeerRoutingUnsupported)

	steerErr := orchB.SteerThread(rctx, thread.Id, "steer legacy owner")
	assert.ErrorIs(t, steerErr, ErrPeerRoutingUnsupported)

	probeErr := orchB.sendProbeProvidersToRunner(rctx, woken, ServerProbeProvidersPayload{})
	assert.ErrorIs(t, probeErr, ErrPeerRoutingUnsupported)
}

// Regression test for Finding 1 (approval recovery) & Finding 2 (SQL-fenced ownership handoff +
// active-run generation check):
//   - Subtest A: definite pre-write rejection (ErrRunnerQueueFull) reverts the DB claim back to
//     pending so a subsequent retry succeeds and delivers the approval frame.
//   - Subtest B: with a deterministic barrier after Pod A reads ConnectedNodeId == "pod-a", Pod B's
//     replacement runner (which resumed run1 in hello.active_runs) claims ownership in Postgres;
//     Pod A's SQL-fenced claim fails cleanly without writing to stale wsA, and Pod B delivers strictly once.
//   - Subtest C: replacement runner on Pod B WITHOUT run1 in hello.active_runs never receives an
//     approval frame for unknown run1.
func TestCrossPod_ConcurrentApprovalsDuringOwnershipTransferDeliverAtMostOnce(t *testing.T) {
	countFrames := func(ch <-chan Envelope) int {
		n := 0
		for {
			select {
			case f, ok := <-ch:
				if !ok {
					return n
				}
				if f.Type == MsgServerRespondRequest {
					n++
				}
			case <-time.After(150 * time.Millisecond):
				return n
			}
		}
	}

	t.Run("definite pre-write ErrRunnerQueueFull reverts claim to pending and retry succeeds", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       memStore,
			Host:        host,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id:              model.NewId(),
			OwnerUserId:     ownerID,
			Name:            "Approval Retry Recovery Test",
			ProvisionerKind: model.AgentProvisionerExternal,
			Status:          model.AgentEnvStatusProvisioning,
			AuthTokenHash:   hash,
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "approval queue full test",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind:     EventRunStarted,
			ThreadID: thread.Id,
			RunID:    run1.Id,
			Data:     json.RawMessage(`{}`),
		})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind:     EventRequestOpened,
			ThreadID: thread.Id,
			RunID:    run1.Id,
			Data:     json.RawMessage(`{"native_request_id":"nat_qfull_1","kind":"approval","payload":{"name":"bash"}}`),
		})

		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Swap in a temporary runnerConn with the same gen and a saturated sendCh under gateway.mu
		// so SendCommandSyncForGen hits deterministic ErrRunnerQueueFull with zero data race against
		// writePump, then restore the real conn to verify retry succeeds!
		fullCh := make(chan outboundMsg, 1)
		fullCh <- outboundMsg{}
		orch.Gateway().mu.Lock()
		origConn := orch.Gateway().conns[env.Id]
		require.NotNil(t, origConn)
		fullConn := &runnerConn{
			envID:         origConn.envID,
			ownerUserID:   origConn.ownerUserID,
			authTokenHash: origConn.authTokenHash,
			gen:           origConn.gen,
			sendCh:        fullCh,
			doneCh:        origConn.doneCh,
		}
		orch.Gateway().conns[env.Id] = fullConn
		orch.Gateway().mu.Unlock()
		restoreOrigConn := func() {
			orch.Gateway().mu.Lock()
			if orch.Gateway().conns[env.Id] == fullConn {
				orch.Gateway().conns[env.Id] = origConn
			}
			orch.Gateway().mu.Unlock()
		}
		defer restoreOrigConn()

		_, qErr := orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.ErrorIs(t, qErr, ErrRunnerQueueFull)

		// Request MUST have reverted cleanly back to pending so retries succeed!
		afterReject, err := memStore.GetRuntimeRequest(rctx, reqID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, afterReject.Status,
			"definite pre-write rejection must revert DB claim back to pending")
		assert.Equal(t, int64(0), afterReject.ResolvedAt)

		// Restore live conn and retry -> succeeds and delivers the approval frame!
		orch.Gateway().mu.Lock()
		orch.Gateway().conns[env.Id] = origConn
		orch.Gateway().mu.Unlock()

		resolved, retryErr := orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, retryErr)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, resolved.Status)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)
	})

	t.Run("barrier after Pod A owner read prevents stale socket write when Pod B resumes active run", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-app-race" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-app-race" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a",
			DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b",
			DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() {
			routerA.Close()
			routerB.Close()
			orchA.Shutdown()
			orchB.Shutdown()
		})

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id:              model.NewId(),
			OwnerUserId:     ownerID,
			Name:            "Approval Ownership Barrier Test",
			ProvisionerKind: model.AgentProvisionerExternal,
			Status:          model.AgentEnvStatusProvisioning,
			AuthTokenHash:   hash,
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "needs approval with handoff",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`),
		})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_handoff_1","kind":"approval","payload":{"name":"bash"}}`),
		})

		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Pause Pod A right AFTER Pod A verified env.ConnectedNodeId == "pod-a" and BEFORE its SQL-fenced claim!
		podAAtBarrier := make(chan struct{})
		releasePodA := make(chan struct{})
		hookStore.mu.Lock()
		hookStore.onBeforeResolveFenced = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-a" {
				close(podAAtBarrier)
				<-releasePodA
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releasePodA:
			default:
				close(releasePodA)
			}
		})

		var (
			wg   sync.WaitGroup
			errA error
			errB error
		)
		wg.Go(func() {
			_, errA = orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		})

		select {
		case <-podAAtBarrier:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod A to reach approval SQL barrier")
		}

		// While Pod A is paused mid-approval holding stale wsA, replacement runner wsB connects to Pod B
		// reporting run1 in hello.active_runs (with last_acked_seq: 2) and claims env.ConnectedNodeId = "pod-b"!
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()
		require.Eventually(t, func() bool {
			return orchB.dispatchedGenForRun(env.Id, run1.Id) > 0
		}, 2*time.Second, 10*time.Millisecond)

		// Release Pod A while Pod B resolves concurrently -> Pod A's SQL fence MUST fail!
		wg.Go(func() {
			_, errB = orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		})
		close(releasePodA)
		wg.Wait()

		require.Error(t, errA, "stale Pod A must fail SQL-fenced approval claim after Pod B took ownership")
		require.NoError(t, errB, "authoritative Pod B holding resumed run1 must succeed")

		assert.Equal(t, 0, countFrames(framesA), "stale Pod A socket must receive ZERO approval frames")
		assert.Equal(t, 1, countFrames(framesB), "authoritative Pod B socket must receive strictly ONE approval frame")

		// Finding 2 verification: cold Pod B seeded seq=2 from hello.active_runs.last_acked_seq, so
		// wsB sending run.completed at seq=3 MUST be accepted/ACKed and finalize run1 in Postgres!
		sendRunnerEventFrame(t, wsB, 3, RunnerEventPayload{
			Kind:     EventRunCompleted,
			ThreadID: thread.Id,
			RunID:    run1.Id,
			Data:     json.RawMessage(`{"final_text":"resumed and completed on pod-b"}`),
		})
		ackFrame := waitForFrameType(t, framesB, MsgServerAck)
		var ackPayload ServerAckPayload
		require.NoError(t, json.Unmarshal(ackFrame.Payload, &ackPayload))
		assert.Empty(t, ackPayload.Error, "cold Pod B must accept seq=3 without out_of_order_seq")
		assert.Equal(t, int64(3), ackPayload.AckSeq)

		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond, "resumed run must reach terminal Completed status in Postgres on Pod B")
	})

	t.Run("replacement runner without active run in hello never receives approval frame", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()

		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id:              model.NewId(),
			OwnerUserId:     ownerID,
			Name:            "Approval Unresumed Runner Test",
			ProvisionerKind: model.AgentProvisionerExternal,
			Status:          model.AgentEnvStatusProvisioning,
			AuthTokenHash:   hash,
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "unresumed replacement test",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`),
		})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_unresumed_1","kind":"approval","payload":{"name":"bash"}}`),
		})

		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Replacement runner connects to Pod B WITHOUT run1 in hello.active_runs (active_runs_complete=true).
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = wsB.Close() }()

		_, errA := orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		_, errB := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		assert.Error(t, errA)
		assert.Error(t, errB)
		assert.Equal(t, 0, countFrames(framesA), "stale wsA must receive zero approval frames")
		assert.Equal(t, 0, countFrames(framesB), "replacement runner wsB without run1 in active_runs must receive zero approval frames")
	})
}

// Regression test for Finding 5: an in-flight heartbeat paused immediately before the DB status
// update must NEVER flip a token-rotated degraded environment back to ready.
func TestCrossPod_PausedHeartbeatCannotUndoTokenRotationDegraded(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")
	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-hb-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-hb-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	orchA := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a",
		DisconnectGracePeriod: 5 * time.Second,
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b",
		DisconnectGracePeriod: 5 * time.Second,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(func() {
		routerA.Close()
		routerB.Close()
		orchA.Shutdown()
		orchB.Shutdown()
	})

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken1, hash1, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Heartbeat Rotation Race Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash1,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, _ := connectMockAuthRunner(t, orchA, env, rawToken1, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	// Pause Pod A's heartbeat right after passing GetEnvironment token check and right before
	// UpdateEnvironmentStatusIfNodeAndTokenMatch executes!
	hbAtBarrier := make(chan struct{})
	releaseHB := make(chan struct{})
	var once sync.Once
	hookStore.mu.Lock()
	hookStore.onBeforeHeartbeatUpdate = func(envID, expectedNodeID, expectedTokenHash string) {
		if envID == env.Id && expectedNodeID == "pod-a" && expectedTokenHash == hash1 {
			once.Do(func() { close(hbAtBarrier) })
			<-releaseHB
		}
	}
	hookStore.mu.Unlock()
	t.Cleanup(func() {
		select {
		case <-releaseHB:
		default:
			close(releaseHB)
		}
	})

	hbEnv, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{EnvironmentID: env.Id})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(hbEnv))

	select {
	case <-hbAtBarrier:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for heartbeat to reach DB status update barrier")
	}

	// While heartbeat is paused right before the DB write, Pod B rotates the token in Postgres!
	// (Note: RotateEnvironmentToken on Pod B updates auth_token_hash in DB first, then sends
	// CloseEnvironment to Pod A, which blocks on emu until heartbeat releases it.)
	rotateDone := make(chan error, 1)
	var rotatedEnv *model.AgentEnvironment
	go func() {
		var rotErr error
		rotatedEnv, _, rotErr = orchB.RotateEnvironmentToken(rctx, ownerID)
		rotateDone <- rotErr
	}()

	// Wait until RotateEnvironmentToken has committed the new token hash in DB before releasing
	// the paused heartbeat so the heartbeat's SQL UPDATE executes against the rotated row!
	require.Eventually(t, func() bool {
		cur, gErr := baseStore.GetEnvironment(rctx, env.Id)
		return gErr == nil && cur != nil && cur.AuthTokenHash != hash1
	}, 2*time.Second, 10*time.Millisecond)

	// Release paused heartbeat -> SQL token-hash fence rejects the update (0 rows), releases emu,
	// and handleDisconnect transitions the environment cleanly to degraded without ever flipping back!
	close(releaseHB)

	select {
	case rotErr := <-rotateDone:
		require.NoError(t, rotErr)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RotateEnvironmentToken to complete")
	}

	require.NotNil(t, rotatedEnv)
	assert.Equal(t, model.AgentEnvStatusDegraded, rotatedEnv.Status)

	require.Eventually(t, func() bool {
		return !orchA.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 15*time.Millisecond)

	// Verify DB remains degraded (never flipped back to ready by the paused heartbeat).
	time.Sleep(100 * time.Millisecond)
	finalEnv, err := baseStore.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, finalEnv.Status,
		"paused in-flight heartbeat must never undo token-rotation degraded transition")
}

// slowContextStore wraps memHarnessStore and sleeps on GetRun while honoring rctx.Context().
type slowContextStore struct {
	*memHarnessStore
	delay    time.Duration
	called   atomic.Bool
	canceled atomic.Bool
}

func (s *slowContextStore) GetRun(rctx request.CTX, id string) (*model.AgentRun, error) {
	s.called.Store(true)
	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-time.After(s.delay):
		return s.memHarnessStore.GetRun(rctx, id)
	case <-ctx.Done():
		s.canceled.Store(true)
		return nil, ctx.Err()
	}
}

// Regression test for Finding 8: the single stream snapshot budget must bound DB lookups on a
// local miss (GetRun/GetThread/GetEnvironment) rather than starting only after DB work completes.
func TestCrossPod_StreamSnapshotBudgetBoundsSlowDatabaseLookup(t *testing.T) {
	baseStore := newMemHarnessStore()
	slowStore := &slowContextStore{
		memHarnessStore: baseStore,
		delay:           2 * time.Second,
	}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeB := bus.addNode("pod-b")
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             nodeB,
		KeyFn:                 testRouterKey,
		ClusterNameFn:         func() string { return "ha-budget" },
		StreamSnapshotTimeout: 150 * time.Millisecond,
	})
	t.Cleanup(routerB.Close)

	orchB := NewOrchestrator(OrchestratorConfig{
		Store:        slowStore,
		Host:         host,
		Provisioner:  NewBYOProvisioner(),
		NodeID:       "pod-b",
		RunnerRouter: routerB,
	})
	t.Cleanup(orchB.Shutdown)

	rctx := request.EmptyContext(host.Logger())
	start := time.Now()
	snap, ok := orchB.GetRunStreamSnapshotWithContext(rctx, "run_slow_lookup")
	elapsed := time.Since(start)

	assert.False(t, ok)
	assert.Nil(t, snap)
	assert.True(t, slowStore.called.Load(), "stream snapshot miss must invoke GetRun")
	assert.True(t, slowStore.canceled.Load(), "slow GetRun must observe context cancellation from the snapshot budget")
	assert.Less(t, elapsed, 600*time.Millisecond,
		"stream snapshot miss must cancel slow DB lookup within the 150ms snapshot budget (took %v)", elapsed)
}

// Regression test for Finding 9: when ClusterSettings.Enable == false (RunnerRouter == nil),
// GetConversation must preserve Scenario S1 single-node behavior and NOT overlay uncheckpointed
// live projector deltas onto the persisted conversation response.
func TestClusterDisabled_GetConversationDoesNotOverlayUncheckpointedStream(t *testing.T) {
	memStore := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:        memStore,
		Host:         host,
		Provisioner:  NewBYOProvisioner(),
		NodeID:       "local",
		RunnerRouter: nil, // cluster disabled
	})
	t.Cleanup(orch.Shutdown)

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Single Node S1 Test",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
	defer func() { _ = ws.Close() }()

	thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "single node prompt",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames, MsgServerStartTurn)

	sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
		Kind:     EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"uncheckpointed live delta"}`),
	})

	// Wait until local projector holds the live delta.
	require.Eventually(t, func() bool {
		snap, ok := orch.Projector().GetRunStreamSnapshot(run1.Id)
		return ok && snap != nil && snap.FullText == "uncheckpointed live delta"
	}, 2*time.Second, 15*time.Millisecond)

	// Because RunnerRouter == nil (cluster disabled), GetConversation must NOT overlay uncheckpointed live deltas.
	conv, err := orch.GetConversation(rctx, thread.Id)
	require.NoError(t, err)
	require.Len(t, conv.Rounds, 1)
	assert.NotEqual(t, "uncheckpointed live delta", conv.Rounds[0].Text,
		"cluster-disabled GetConversation must keep single-node behavior without overlaying uncheckpointed live projector deltas")
}

// Regression test for Findings 1 & 2:
//   - Subtest A: WS reconnect after request.opened was acknowledged (active_runs_complete=true with
//     run1 + last_acked_seq=2) preserves the waiting run, delivers approval, and completes at seq=3.
//   - Subtest B: an older runner (active_runs_complete=false, empty active_runs) reconnecting while
//     run1 is waiting_approval does NOT falsely finalize run1, and seq=3 on cold Pod B still completes!
func TestCrossPod_WaitingApprovalSurvivesReconnectAndOlderRunnerDoesNotFalselyFinalize(t *testing.T) {
	t.Run("reconnect with active_runs_complete preserves waiting approval and completes at seq 3", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()

		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Waiting Approval Reconnect",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "wait for approval across reconnect",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_wait_1","kind":"approval","payload":{"name":"bash"}}`),
		})
		// Wait for BOTH frames to be acknowledged (empty replay buffer on runner!).
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = waitForFrameType(t, frames1, MsgServerAck)

		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Drop ws1 and reconnect to cold Pod B with active_runs_complete=true and last_acked_seq=2.
		_ = ws1.Close()
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = ws2.Close() }()

		// Run and pending approval MUST stay live!
		curRun, err := memStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, curRun.Status)
		curReq, err := memStore.GetRuntimeRequest(rctx, reqID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, curReq.Status)

		// Approve from Pod A (routed cross-pod to Pod B) -> ws2 receives respond_request and finishes at seq 3!
		_, err = orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, err)
		_ = waitForFrameType(t, frames2, MsgServerRespondRequest)

		sendRunnerEventFrame(t, ws2, 3, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"final_text":"approved after reconnect"}`),
		})
		ack3 := waitForFrameType(t, frames2, MsgServerAck)
		var ackP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3.Payload, &ackP))
		assert.Empty(t, ackP.Error)
		assert.Equal(t, int64(3), ackP.AckSeq)

		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)
	})

	t.Run("older runner omitting active_runs_complete never falsely finalizes waiting run and seq 3 completes on cold pod", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()

		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Older Runner Reconnect",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "older runner waiting approval",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_old_1","kind":"approval","payload":{"name":"bash"}}`),
		})
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusWaitingApproval
		}, 2*time.Second, 15*time.Millisecond)

		// Older runner reconnects to cold Pod B with active_runs: nil and active_runs_complete: false.
		_ = ws1.Close()
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = ws2.Close() }()

		// Run MUST NOT be finalized!
		curRun, err := memStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, curRun.Status,
			"older runner without active_runs_complete must never falsely finalize a waiting run")

		// Finding 4 verification: an older runner waiting for approval after incomplete hello
		// (active_runs: nil, active_runs_complete: false) MUST actually receive server.respond_request
		// BEFORE run.completed (even prior to the first heartbeat!).
		reqs, err := memStore.ListRequestsByRun(rctx, run1.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)
		approved, approveErr := orchB.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, approveErr, "approval on legacy runner after incomplete hello must succeed")
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, approved.Status)

		respFrame := waitForFrameType(t, frames2, MsgServerRespondRequest)
		var respPayload ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(respFrame.Payload, &respPayload))
		assert.Equal(t, reqs[0].Id, respPayload.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, respPayload.Status)

		// Also verify runner.heartbeat with active_run_ids restores dispatchedGen on Pod B so
		// steering works on a legacy runner after heartbeat!
		hbEnv, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{
			EnvironmentID: env.Id,
			ActiveRunIDs:  []string{run1.Id},
		})
		require.NoError(t, err)
		require.NoError(t, ws2.WriteJSON(hbEnv))
		require.Eventually(t, func() bool {
			return orchB.dispatchedGenForRun(env.Id, run1.Id) == orchB.Gateway().CurrentConnGen(env.Id)
		}, 2*time.Second, 15*time.Millisecond)

		// Even without last_acked_seq in hello, cold Pod B accepts seq=3 for the already-started run!
		sendRunnerEventFrame(t, ws2, 3, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"final_text":"older runner completed on cold pod"}`),
		})
		ack3 := waitForFrameType(t, frames2, MsgServerAck)
		var ackP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3.Payload, &ackP))
		assert.Empty(t, ackP.Error)
		assert.Equal(t, int64(3), ackP.AckSeq)

		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)
	})
}

// Regression test for Findings 3 & 4:
//   - Subtest A: pre-write context cancellation rolls back DB claim to pending so retry succeeds;
//     post-write uncertain socket I/O error does NOT falsely roll back DB claim.
//   - Subtest B: post-claim ownership handoff barrier right AFTER ResolveRuntimeRequestIfEnvNodeMatches
//     causes stale Pod A to revert claim without writing to stale wsA, and Pod B delivers cleanly.
//   - Subtest C: stale-gen runner event from oldGen never registers run1 against replacement newGen.
func TestRespondRuntimeRequest_DeliveryOutcomeRollbackAndPostClaimOwnershipHandoff(t *testing.T) {
	t.Run("pre-write ctx cancel rolls back cleanly while post-write uncertain I/O error keeps claim", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a"})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Delivery Outcome Test",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "outcome test",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_ctx_1","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// 1. Pre-write canceled context -> CommandRejectedPreWrite -> DB claim reverts to pending!
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		_, cancelErr := orch.RespondRuntimeRequest(rctx.WithContext(canceledCtx), reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.ErrorIs(t, cancelErr, context.Canceled)

		afterCancel, err := memStore.GetRuntimeRequest(rctx, reqID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, afterCancel.Status,
			"pre-write context cancellation must revert DB claim back to pending")

		// 2. Retry with valid context succeeds!
		resolved, err := orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, resolved.Status)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		// 3. Open a second request and simulate an uncertain post-write WebSocket I/O error
		// (writePump returns an underlying net/ws write error, NOT errPreWriteClosed).
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_io_2","kind":"approval","payload":{"name":"bash"}}`),
		})
		var req2ID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			req2ID = list[1].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Inject a synthetic runnerConn whose consumer returns an uncertain post-write I/O error.
		ioCh := make(chan outboundMsg, 1)
		orch.Gateway().mu.Lock()
		origConn := orch.Gateway().conns[env.Id]
		ioConn := &runnerConn{
			envID: origConn.envID, ownerUserID: origConn.ownerUserID,
			authTokenHash: origConn.authTokenHash, gen: origConn.gen,
			sendCh: ioCh, doneCh: make(chan struct{}),
		}
		orch.Gateway().conns[env.Id] = ioConn
		orch.Gateway().mu.Unlock()
		defer func() {
			orch.Gateway().mu.Lock()
			if orch.Gateway().conns[env.Id] == ioConn {
				orch.Gateway().conns[env.Id] = origConn
			}
			orch.Gateway().mu.Unlock()
		}()
		go func() {
			msg := <-ioCh
			msg.state.CompareAndSwap(outboundStatePending, outboundStateWriting)
			msg.done <- context.DeadlineExceeded // non-errPreWriteClosed socket write error
		}()

		_, ioErr := orch.RespondRuntimeRequest(rctx, req2ID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.Error(t, ioErr)

		orch.Gateway().mu.Lock()
		orch.Gateway().conns[env.Id] = origConn
		orch.Gateway().mu.Unlock()

		afterIO, err := memStore.GetRuntimeRequest(rctx, req2ID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, afterIO.Status,
			"uncertain post-write I/O error must NOT falsely roll back committed approval claim")
	})

	t.Run("post-claim ownership handoff reverts stale Pod A claim and delivers once on Pod B", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-post-claim" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-post-claim" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Post-Claim Barrier",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "post-claim handoff",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_postclaim","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Pause Pod A right AFTER ResolveRuntimeRequestIfEnvNodeMatches succeeded!
		postClaimReached := make(chan struct{})
		releasePostClaim := make(chan struct{})
		hookStore.mu.Lock()
		hookStore.onAfterResolveFenced = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-a" {
				close(postClaimReached)
				<-releasePostClaim
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releasePostClaim:
			default:
				close(releasePostClaim)
			}
		})

		// Collect all MsgServerRespondRequest payloads received on a socket deterministically by
		// sending an ordered sentinel frame on the same FIFO WebSocket (no elapsed-time sleep!).
		drainRespondFrames := func(orch *Orchestrator, ch <-chan Envelope) []ServerRespondRequestPayload {
			sentinelID := "sentinel-" + model.NewId()
			sentSentinel := orch.Gateway().SendCommandSync(context.Background(), env.Id, MsgServerUnloadThread, ServerUnloadThreadPayload{
				ThreadID: sentinelID,
			}) == nil
			var out []ServerRespondRequestPayload
			deadline := time.After(3 * time.Second)
			for {
				select {
				case f, ok := <-ch:
					if !ok {
						return out
					}
					switch f.Type {
					case MsgServerRespondRequest:
						var p ServerRespondRequestPayload
						require.NoError(t, json.Unmarshal(f.Payload, &p))
						out = append(out, p)
					case MsgServerUnloadThread:
						if sentSentinel {
							var u ServerUnloadThreadPayload
							if json.Unmarshal(f.Payload, &u) == nil && u.ThreadID == sentinelID {
								return out
							}
						}
					}
				case <-deadline:
					t.Fatal("timed out waiting for ordered sentinel frame on runner socket")
				}
			}
		}

		resACh := make(chan struct {
			req *model.AgentRuntimeRequest
			err error
		}, 1)
		go func() {
			r, e := orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			resACh <- struct {
				req *model.AgentRuntimeRequest
				err error
			}{req: r, err: e}
		}()

		select {
		case <-postClaimReached:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod A post-claim barrier")
		}

		// Runner reconnects to Pod B resuming run1 -> claims env.ConnectedNodeId = "pod-b" AND
		// atomically advances resolvedat via ClaimResolvedRuntimeRequestReplay before replaying
		// Pod A's committed "approved" decision to wsB!
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()

		// Wait until Pod B has replayed the approved decision to wsB AND marked it delivered before releasing Pod A.
		replayedFrame := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var replayedPayload ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(replayedFrame.Payload, &replayedPayload))
		assert.Equal(t, reqID, replayedPayload.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, replayedPayload.Status)
		assert.JSONEq(t, `{"decision":"accept"}`, string(replayedPayload.Response))
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqID)
			return gErr == nil && r != nil && r.IsDelivered()
		}, 2*time.Second, 10*time.Millisecond)

		// Release Pod A -> Pod A detects ownership moved before socket write, attempts conditional
		// rollback (0 rows affected because Pod B's replay delivered it!), reloads the confirmed
		// delivered approved decision, and NEVER reverts Postgres back to pending!
		close(releasePostClaim)
		resA := <-resACh
		require.NoError(t, resA.err, "when Pod B already delivered our exact decision, zero-row rollback must return confirmed state")
		require.NotNil(t, resA.req)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, resA.req.Status)

		// A competing Rejected call on Pod B MUST now fail with Conflict — never delivering a
		// conflicting decision after Approved was already delivered to wsB!
		_, errB := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		var conflictErr *store.ErrConflict
		require.ErrorAs(t, errB, &conflictErr)

		// Minor Finding 9/10: collect all frames across BOTH sockets up to an ordered sentinel
		// frame (after joining Pod A's goroutine) and assert exact decision list and count == 1.
		allA := drainRespondFrames(orchA, framesA)
		allB := append([]ServerRespondRequestPayload{replayedPayload}, drainRespondFrames(orchB, framesB)...)
		assert.Empty(t, allA, "stale wsA must receive zero approval frames")
		require.Len(t, allB, 1, "strictly one approval decision must be delivered across both sockets")
		assert.Equal(t, reqID, allB[0].RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, allB[0].Status)
		assert.JSONEq(t, `{"decision":"accept"}`, string(allB[0].Response))

		finalReq, err := baseStore.GetRuntimeRequest(rctx, reqID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, finalReq.Status,
			"final DB row must match the single delivered decision")
		assert.JSONEq(t, `{"decision":"accept"}`, string(finalReq.Response))
	})

	t.Run("post-claim rollback winning CAS suppresses replay and allows clean retry on Pod B", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rb-wins" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rb-wins" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Rollback Wins CAS",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "rollback wins cas",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_rb_wins","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		postClaimReached := make(chan struct{})
		releasePostClaim := make(chan struct{})
		replayPaused := make(chan struct{})
		releaseReplay := make(chan struct{})
		hookStore.mu.Lock()
		hookStore.onAfterResolveFenced = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-a" {
				close(postClaimReached)
				<-releasePostClaim
			}
		}
		hookStore.onBeforeClaimReplay = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-b" {
				close(replayPaused)
				<-releaseReplay
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			for _, ch := range []chan struct{}{releasePostClaim, releaseReplay} {
				select {
				case <-ch:
				default:
					close(ch)
				}
			}
		})

		errACh := make(chan error, 1)
		go func() {
			_, e := orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			errACh <- e
		}()
		<-postClaimReached

		// Pod B connects, takes ownership, and pauses right BEFORE ClaimResolvedRuntimeRequestReplay!
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()
		<-replayPaused

		// Pod A wakes up and rolls back its claim to pending FIRST -> wins CAS!
		close(releasePostClaim)
		require.ErrorIs(t, <-errACh, ErrRunnerNotConnected)

		// Now release Pod B's replay -> ClaimResolvedRuntimeRequestReplay matches 0 rows and sends ZERO frames!
		replayClaimDone := make(chan struct{})
		var replayDoneOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onAfterClaimReplay = func(id, expectedNodeID string, claimed bool) {
			if id == reqID && expectedNodeID == "pod-b" {
				assert.False(t, claimed, "replay claim must CAS-miss after Pod A rolled back to pending")
				replayDoneOnce.Do(func() { close(replayClaimDone) })
			}
		}
		hookStore.mu.Unlock()
		close(releaseReplay)
		select {
		case <-replayClaimDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B replay claim check to finish")
		}

		// Subsequent retry with Rejected on Pod B succeeds and delivers strictly ONE frame (Rejected)!
		resolved, errB := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		require.NoError(t, errB)
		assert.Equal(t, model.AgentRuntimeRequestStatusRejected, resolved.Status)
		fB := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var pB ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(fB.Payload, &pB))

		// Minor Finding 9/10: verify exact wire frames across BOTH sockets using ordered sentinel frames.
		drain := func(orch *Orchestrator, ch <-chan Envelope) []ServerRespondRequestPayload {
			sentinelID := "sentinel-" + model.NewId()
			sentSentinel := orch.Gateway().SendCommandSync(context.Background(), env.Id, MsgServerUnloadThread, ServerUnloadThreadPayload{
				ThreadID: sentinelID,
			}) == nil
			var out []ServerRespondRequestPayload
			deadline := time.After(3 * time.Second)
			for {
				select {
				case f, ok := <-ch:
					if !ok {
						return out
					}
					switch f.Type {
					case MsgServerRespondRequest:
						var p ServerRespondRequestPayload
						require.NoError(t, json.Unmarshal(f.Payload, &p))
						out = append(out, p)
					case MsgServerUnloadThread:
						if sentSentinel {
							var u ServerUnloadThreadPayload
							if json.Unmarshal(f.Payload, &u) == nil && u.ThreadID == sentinelID {
								return out
							}
						}
					}
				case <-deadline:
					t.Fatal("timed out waiting for ordered sentinel frame on runner socket")
				}
			}
		}
		assert.Empty(t, drain(orchA, framesA), "stale wsA must receive zero approval frames")
		allB := append([]ServerRespondRequestPayload{pB}, drain(orchB, framesB)...)
		require.Len(t, allB, 1, "strictly one approval decision must be delivered across both sockets")
		assert.Equal(t, reqID, allB[0].RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusRejected, allB[0].Status)
		assert.JSONEq(t, `{"decision":"decline"}`, string(allB[0].Response))

		finalReq, err := baseStore.GetRuntimeRequest(rctx, reqID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusRejected, finalReq.Status)
		assert.JSONEq(t, `{"decision":"decline"}`, string(finalReq.Response))
	})

	t.Run("zero-row rollback after conflicting resolution returns ErrConflict", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a"})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Zero Row Rollback",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "zero row rollback",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_zero_rb","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Right before RevertRuntimeRequestToPending runs, mutate row to a different decision so rollback matches 0 rows.
		hookStore.mu.Lock()
		hookStore.onBeforeRevert = func(id string) {
			if id == reqID {
				baseStore.mu.Lock()
				if r, ok := baseStore.requests[id]; ok {
					r.Status = model.AgentRuntimeRequestStatusRejected
					r.Response = json.RawMessage(`{"decision":"decline"}`)
					r.ResolvedAt++
				}
				baseStore.mu.Unlock()
			}
		}
		hookStore.mu.Unlock()

		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err = orch.RespondRuntimeRequest(rctx.WithContext(canceledCtx), reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		var conflictErr *store.ErrConflict
		require.ErrorAs(t, err, &conflictErr, "zero-row rollback discovering conflicting status must surface ErrConflict")
	})

	t.Run("stale-gen runner event never registers old run against replacement connection generation", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a"})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Stale Gen Event Test",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		oldGen := orch.Gateway().CurrentConnGen(env.Id)
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "stale gen event",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusRunning
		}, 2*time.Second, 15*time.Millisecond)

		// Replace ws1 with ws2 (older runner without active_runs_complete so run1 stays running in DB,
		// but ws2 is newGen > oldGen and does NOT own run1).
		_ = ws1.Close()
		require.Eventually(t, func() bool { return !orch.Gateway().IsConnected(env.Id) }, 2*time.Second, 10*time.Millisecond)
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = ws2.Close() }()
		newGen := orch.Gateway().CurrentConnGen(env.Id)
		require.Greater(t, newGen, oldGen)

		// Inject an in-flight event carrying oldGen -> MUST NOT register run1 under newGen!
		require.NoError(t, orch.onRunnerEventWithGen(context.Background(), env.Id, oldGen, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"late chunk"}`),
		}, 2))
		assert.Equal(t, uint64(0), orch.dispatchedGenForRun(env.Id, run1.Id),
			"stale event from oldGen must never mark run1 as owned by replacement newGen")
	})
}

// Regression test for Finding 5:
//   - (a) Stale local socket on Pod A still consults master DB and routes stop to authoritative Pod B.
//   - (b) ErrRunnerNotConnected from old remote owner does not cancel locally if DB moved to Pod C.
//   - (c) Retryable ErrRunnerQueueFull on interrupt write keeps dispatched run active instead of terminalizing it.
func TestCrossPod_CancelAlwaysChecksDBOwnershipAndPreservesRunOnQueueFull(t *testing.T) {
	memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Cancel Ownership Test",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	defer func() { _ = wsA.Close() }()

	thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "stop ownership test",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, framesA, MsgServerStartTurn)
	sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	require.Eventually(t, func() bool {
		r, gErr := memStore.GetRun(rctx, run1.Id)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusRunning
	}, 2*time.Second, 15*time.Millisecond)

	// (a) Runner moves to Pod B (resuming run1) while Pod A still holds stale wsA locally.
	// InterruptByResponsePost on Pod A MUST consult master DB and route interrupt to Pod B, NOT wsA!
	wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
		{RunID: run1.Id, LastSeq: 1, LastAckedSeq: 1},
	}, true)
	defer func() { _ = wsB.Close() }()
	require.True(t, orchA.Gateway().IsConnected(env.Id), "precondition: stale wsA still connected on Pod A")

	require.NoError(t, orchA.InterruptByResponsePost(rctx, run1.ResponsePostId))
	_ = waitForFrameType(t, framesB, MsgServerInterruptTurn)
	select {
	case f := <-framesA:
		if f.Type == MsgServerInterruptTurn {
			t.Fatalf("stale wsA unexpectedly received interrupt after Pod B took DB ownership: %+v", f)
		}
	case <-time.After(100 * time.Millisecond):
	}

	// Open a pending approval request so we verify Finding 6(b): ErrRunnerQueueFull during stop
	// leaves BOTH the run active AND its pending approval pending (not expired!).
	sendRunnerEventFrame(t, wsB, 2, RunnerEventPayload{
		Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
		Data: json.RawMessage(`{"native_request_id":"nat_stop_qfull","kind":"approval","payload":{"name":"bash"}}`),
	})
	var stopReqID string
	require.Eventually(t, func() bool {
		list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
		if lErr != nil || len(list) == 0 {
			return false
		}
		stopReqID = list[0].Id
		return true
	}, 2*time.Second, 15*time.Millisecond)

	// (c) Saturate Pod B's sendCh -> InterruptByResponsePost & InterruptThread return ErrRunnerQueueFull
	// AND keep BOTH run1 active AND its pending approval pending!
	fullCh := make(chan outboundMsg, 1)
	fullCh <- outboundMsg{}
	orchB.Gateway().mu.Lock()
	origB := orchB.Gateway().conns[env.Id]
	fullB := &runnerConn{
		envID: origB.envID, ownerUserID: origB.ownerUserID, authTokenHash: origB.authTokenHash,
		gen: origB.gen, sendCh: fullCh, doneCh: origB.doneCh,
	}
	orchB.Gateway().conns[env.Id] = fullB
	orchB.Gateway().mu.Unlock()
	defer func() {
		orchB.Gateway().mu.Lock()
		if orchB.Gateway().conns[env.Id] == fullB {
			orchB.Gateway().conns[env.Id] = origB
		}
		orchB.Gateway().mu.Unlock()
	}()

	qErr := orchB.InterruptByResponsePost(rctx, run1.ResponsePostId)
	require.ErrorIs(t, qErr, ErrRunnerQueueFull)
	stillRunning, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.True(t, stillRunning.Status.IsActive(),
		"retryable ErrRunnerQueueFull on interrupt must keep dispatched run active")
	stillPending, err := memStore.GetRuntimeRequest(rctx, stopReqID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillPending.Status,
		"retryable ErrRunnerQueueFull on InterruptByResponsePost must NOT cancel pending approval")

	qThreadErr := orchB.InterruptThread(rctx, thread.Id, "user_stopped")
	require.ErrorIs(t, qThreadErr, ErrRunnerQueueFull)
	stillRunning2, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.True(t, stillRunning2.Status.IsActive())
	stillPending2, err := memStore.GetRuntimeRequest(rctx, stopReqID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillPending2.Status,
		"retryable ErrRunnerQueueFull on InterruptThread must NOT cancel pending approval")

	orchB.Gateway().mu.Lock()
	orchB.Gateway().conns[env.Id] = origB
	orchB.Gateway().mu.Unlock()

	// (d) Finding 6(a): Pod B disconnects and enters its grace window (master DB STILL names "pod-b"
	// with Status=degraded) while Pod A still holds stale wsA! Pod A calling InterruptByResponsePost
	// or InterruptThread MUST return ErrRunnerNotConnected and NEVER write to stale wsA or return nil!
	_ = wsB.Close()
	require.Eventually(t, func() bool {
		if orchB.Gateway().IsConnected(env.Id) {
			return false
		}
		cur, gErr := memStore.GetEnvironment(rctx, env.Id)
		return gErr == nil && cur != nil && cur.ConnectedNodeId == "pod-b" && cur.Status == model.AgentEnvStatusDegraded
	}, 2*time.Second, 15*time.Millisecond)
	require.True(t, orchA.Gateway().IsConnected(env.Id), "precondition: stale wsA still connected on Pod A during Pod B grace")

	graceErr1 := orchA.InterruptByResponsePost(rctx, run1.ResponsePostId)
	require.ErrorIs(t, graceErr1, ErrRunnerNotConnected,
		"stop during remote owner grace window must return ErrRunnerNotConnected, never succeed on stale local socket")
	graceErr2 := orchA.InterruptThread(rctx, thread.Id, "user_stopped")
	require.ErrorIs(t, graceErr2, ErrRunnerNotConnected,
		"thread stop during remote owner grace window must return ErrRunnerNotConnected, never succeed on stale local socket")
	select {
	case f := <-framesA:
		if f.Type == MsgServerInterruptTurn {
			t.Fatalf("stale wsA unexpectedly received interrupt during Pod B grace window: %+v", f)
		}
	case <-time.After(100 * time.Millisecond):
	}
	stillActiveGrace, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.True(t, stillActiveGrace.Status.IsActive())

	// (e) Finding 7: empty ConnectedNodeId in clustered mode while Pod A retains stale local wsA
	// MUST NOT write server.interrupt_turn to stale wsA and MUST keep pending approval intact!
	require.NoError(t, memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusDegraded, "", model.GetMillis()))
	require.True(t, orchA.Gateway().IsConnected(env.Id), "precondition: stale wsA still connected on Pod A")

	emptyOwnerErr1 := orchA.InterruptByResponsePost(rctx, run1.ResponsePostId)
	require.ErrorIs(t, emptyOwnerErr1, ErrRunnerNotConnected,
		"stop with empty ConnectedNodeId and stale local socket must return ErrRunnerNotConnected")
	emptyOwnerErr2 := orchA.InterruptThread(rctx, thread.Id, "user_stopped")
	require.ErrorIs(t, emptyOwnerErr2, ErrRunnerNotConnected,
		"thread stop with empty ConnectedNodeId and stale local socket must return ErrRunnerNotConnected")
	select {
	case f := <-framesA:
		if f.Type == MsgServerInterruptTurn {
			t.Fatalf("stale wsA unexpectedly received interrupt when ConnectedNodeId was empty: %+v", f)
		}
	case <-time.After(100 * time.Millisecond):
	}
	stillPendingEmpty, err := memStore.GetRuntimeRequest(rctx, stopReqID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillPendingEmpty.Status,
		"stop with empty ConnectedNodeId and stale local socket must NOT cancel pending approval")

	// (b) Ownership moves to a third unreachable pod ("pod-c") -> returns ErrPeerUnavailable, run stays active!
	_ = bus.addNode("pod-c")
	require.NoError(t, memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-c", model.GetMillis()))
	bus.nodes["pod-c"].setLive(false)
	assert.ErrorIs(t, orchA.InterruptByResponsePost(rctx, run1.ResponsePostId), ErrPeerUnavailable)
	stillRunning3, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.True(t, stillRunning3.Status.IsActive())
}

// Regression test for Finding 7: an in-flight runner.hello paused right before its DB status write
// must NEVER overwrite a token-rotated degraded environment back to ready.
func TestCrossPod_PausedHelloCannotUndoTokenRotationDegraded(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")
	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-hello-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-hello-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	orchA := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken1, hash1, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Hello Rotation Race",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash1, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	helloAtBarrier := make(chan struct{})
	releaseHello := make(chan struct{})
	var once sync.Once
	hookStore.mu.Lock()
	hookStore.onBeforeHeartbeatUpdate = func(envID, expectedNodeID, expectedTokenHash string) {
		if envID == env.Id && expectedNodeID == "pod-a" && expectedTokenHash == hash1 {
			once.Do(func() { close(helloAtBarrier) })
			<-releaseHello
		}
	}
	hookStore.mu.Unlock()
	t.Cleanup(func() {
		select {
		case <-releaseHello:
		default:
			close(releaseHello)
		}
	})

	// Dial runner WS and send runner.hello — handleHello pauses right before its token-fenced DB write!
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		orchA.Gateway().ServeRunnerWS(w, r)
	}))
	t.Cleanup(ts.Close)
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken1},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = ws.Close() })

	helloFrame, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
		EnvironmentID: env.Id, RunnerVersion: "0.2.0", ProtocolVersion: ProtocolVersion,
		WorkspaceRoot: "/workspace", Providers: testCrossPodProviders(), ActiveRunsComplete: true,
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(helloFrame))

	select {
	case <-helloAtBarrier:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for runner.hello to reach DB status update barrier")
	}

	// Rotate token on Pod B while runner.hello is paused right before its DB status update!
	rotateDone := make(chan error, 1)
	var rotatedEnv *model.AgentEnvironment
	go func() {
		var rotErr error
		rotatedEnv, _, rotErr = orchB.RotateEnvironmentToken(rctx, ownerID)
		rotateDone <- rotErr
	}()

	require.Eventually(t, func() bool {
		cur, gErr := baseStore.GetEnvironment(rctx, env.Id)
		return gErr == nil && cur != nil && cur.AuthTokenHash != hash1
	}, 2*time.Second, 10*time.Millisecond)

	// Release paused hello -> SQL auth_token_hash fence rejects ready write, closes revoked socket,
	// and handleDisconnect transitions env cleanly to degraded!
	close(releaseHello)

	select {
	case rotErr := <-rotateDone:
		require.NoError(t, rotErr)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RotateEnvironmentToken")
	}

	require.NotNil(t, rotatedEnv)
	assert.Equal(t, model.AgentEnvStatusDegraded, rotatedEnv.Status)

	require.Eventually(t, func() bool {
		return !orchA.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 15*time.Millisecond)

	finalEnv, err := baseStore.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, finalEnv.Status,
		"in-flight runner.hello must never overwrite token-rotation degraded back to ready")
}

// Regression test for Finding 8: a concurrent disconnect that already removed conn from g.conns
// before writing Degraded must be awaited by token rotation so RotateEnvironmentToken returns
// degraded (never stale ready).
func TestCrossPod_ConcurrentDisconnectAndTokenRotationReturnsDegraded(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")
	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-disc-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-disc-rot" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	orchA := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken1, hash1, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Concurrent Disconnect Rotation",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash1, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	ws, _ := connectMockAuthRunner(t, orchA, env, rawToken1, testCrossPodProviders())

	// Pause handleDisconnect right AFTER it deleted conn from g.conns and BEFORE writing Degraded!
	discAtBarrier := make(chan struct{})
	releaseDisc := make(chan struct{})
	var once sync.Once
	hookStore.mu.Lock()
	hookStore.onBeforeDisconnectUpdate = func(envID, expectedNodeID string, status model.AgentEnvironmentStatus) {
		if envID == env.Id && expectedNodeID == "pod-a" && status == model.AgentEnvStatusDegraded {
			once.Do(func() { close(discAtBarrier) })
			<-releaseDisc
		}
	}
	hookStore.mu.Unlock()
	t.Cleanup(func() {
		select {
		case <-releaseDisc:
		default:
			close(releaseDisc)
		}
	})

	// Trigger disconnect on Pod A; wait until handleDisconnect has removed conn from g.conns and paused.
	_ = ws.Close()
	select {
	case <-discAtBarrier:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for handleDisconnect to pause before writing Degraded")
	}
	require.False(t, orchA.Gateway().IsConnected(env.Id), "precondition: conn already removed from g.conns")

	// Start token rotation on Pod B while handleDisconnect is mid-write -> it MUST wait for
	// handleDisconnect to finish persisting Degraded before reloading and returning!
	type rotResult struct {
		env *model.AgentEnvironment
		tok string
		err error
	}
	rotCh := make(chan rotResult, 1)
	go func() {
		e, tok, rErr := orchB.RotateEnvironmentToken(rctx, ownerID)
		rotCh <- rotResult{env: e, tok: tok, err: rErr}
	}()

	// Give RotateEnvironmentToken time to reach CloseEnvironmentFenced's wait on disconnecting[envID].
	select {
	case res := <-rotCh:
		t.Fatalf("RotateEnvironmentToken returned prematurely before disconnect persisted Degraded: status=%s err=%v", res.env.Status, res.err)
	case <-time.After(100 * time.Millisecond):
	}

	// Release handleDisconnect -> Degraded commits -> RotateEnvironmentToken returns Degraded!
	close(releaseDisc)
	select {
	case res := <-rotCh:
		require.NoError(t, res.err)
		require.NotNil(t, res.env)
		assert.NotEmpty(t, res.tok)
		assert.Equal(t, model.AgentEnvStatusDegraded, res.env.Status,
			"RotateEnvironmentToken must wait for in-flight disconnect and return Degraded, not stale Ready")
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RotateEnvironmentToken after releasing disconnect")
	}

	// Finding 9: when remote close RPC times out past CommandRPCTimeout while Postgres still shows
	// Ready, RotateEnvironmentToken MUST preserve rawToken and return conservative Degraded (never Ready).
	t.Run("remote close RPC timeout preserves token and never returns stale Ready", func(t *testing.T) {
		baseStore2 := newMemHarnessStore()
		hookStore2 := &hookedHarnessStore{memHarnessStore: baseStore2}
		host2 := newFakeAppHost()
		bus2 := newInMemoryClusterBus()
		nodeA2 := bus2.addNode("pod-a")
		nodeB2 := bus2.addNode("pod-b")
		routerA2 := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA2, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rot-to" },
			CommandRPCTimeout: 150 * time.Millisecond, StreamSnapshotTimeout: 100 * time.Millisecond,
		})
		routerB2 := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB2, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rot-to" },
			CommandRPCTimeout: 150 * time.Millisecond, StreamSnapshotTimeout: 100 * time.Millisecond,
		})
		orchA2 := NewOrchestrator(OrchestratorConfig{
			Store: hookStore2, Host: host2, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA2, ProviderAuthRouter: routerA2, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB2 := NewOrchestrator(OrchestratorConfig{
			Store: hookStore2, Host: host2, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB2, ProviderAuthRouter: routerB2, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA2.BindLocalHandler(orchA2)
		routerB2.BindLocalHandler(orchB2)
		nodeA2.register(ClusterEventAgentRunnerCommand, routerA2.HandleClusterCommand)
		nodeA2.register(ClusterEventAgentRunnerReply, routerA2.HandleClusterReply)
		nodeB2.register(ClusterEventAgentRunnerCommand, routerB2.HandleClusterCommand)
		nodeB2.register(ClusterEventAgentRunnerReply, routerB2.HandleClusterReply)
		t.Cleanup(func() { routerA2.Close(); routerB2.Close(); orchA2.Shutdown(); orchB2.Shutdown() })

		rctx2 := request.EmptyContext(host2.Logger())
		ownerID2 := model.NewId()
		tok1, hash1, err := GenerateToken()
		require.NoError(t, err)
		env2, err := baseStore2.SaveEnvironment(rctx2, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID2, Name: "Close Timeout Rotation",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash1, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws2, _ := connectMockAuthRunner(t, orchA2, env2, tok1, testCrossPodProviders())
		defer func() { _ = ws2.Close() }()

		releaseSlowDisc := make(chan struct{})
		t.Cleanup(func() {
			select {
			case <-releaseSlowDisc:
			default:
				close(releaseSlowDisc)
			}
		})
		hookStore2.mu.Lock()
		hookStore2.onBeforeDisconnectUpdate = func(envID, expectedNodeID string, status model.AgentEnvironmentStatus) {
			if envID == env2.Id && expectedNodeID == "pod-a" && status == model.AgentEnvStatusDegraded {
				<-releaseSlowDisc
			}
		}
		hookStore2.mu.Unlock()

		// Rotate on Pod B: Pod A's disconnect update stays blocked past CommandRPCTimeout (150ms),
		// so CloseEnvironment RPC times out while Postgres still reads Ready!
		rotEnv, newTok, rotErr := orchB2.RotateEnvironmentToken(rctx2, ownerID2)
		require.NoError(t, rotErr)
		require.NotNil(t, rotEnv)
		assert.NotEmpty(t, newTok, "newly persisted rawToken must be preserved on unconfirmed remote close")
		assert.Equal(t, model.AgentEnvStatusDegraded, rotEnv.Status,
			"RotateEnvironmentToken must not return stale Ready when remote close RPC timed out")
		close(releaseSlowDisc)
	})
}

// Regression test for Finding 2: an orphan reconciliation scan paused at GetThread on Pod A
// must NOT interrupt the run, cancel its pending approval, or drain queued runs once Pod B
// takes ownership and resumes the run.
func TestCrossPod_ReconciliationFencedAgainstNewerOwnerMidScan(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")
	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rec-fence" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rec-fence" },
		CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	orchA := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
	})
	orchB := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
		RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Reconciliation Fence Test",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	wsA1, framesA1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
	thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "run1",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, framesA1, MsgServerStartTurn)
	sendRunnerEventFrame(t, wsA1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	sendRunnerEventFrame(t, wsA1, 2, RunnerEventPayload{
		Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
		Data: json.RawMessage(`{"native_request_id":"nat_rec_1","kind":"approval","payload":{"name":"bash"}}`),
	})
	var reqID string
	require.Eventually(t, func() bool {
		list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
		if lErr != nil || len(list) == 0 {
			return false
		}
		reqID = list[0].Id
		return true
	}, 2*time.Second, 15*time.Millisecond)

	// Queue a second turn behind run1 (using a persisted queued run so Codex auto-steer doesn't fold it into run1).
	run2, err := baseStore.SaveRun(rctx, &model.AgentRun{
		Id:             model.NewId(),
		AgentThreadId:  thread.Id,
		DriverKind:     thread.DriverKind,
		Model:          thread.Model,
		Status:         model.AgentRunStatusQueued,
		TriggerPostId:  model.NewId(),
		ResponsePostId: model.NewId(),
	})
	require.NoError(t, err)
	require.Equal(t, model.AgentRunStatusQueued, run2.Status)

	// Hook GetThread so Pod A's orphan reconciliation scan pauses right after checking env ownership!
	atGetThread := make(chan struct{})
	releaseGetThread := make(chan struct{})
	var pauseOnce sync.Once
	hookStore.mu.Lock()
	hookStore.onGetThread = func(id string) {
		if id == thread.Id {
			pauseOnce.Do(func() {
				close(atGetThread)
				<-releaseGetThread
			})
		}
	}
	hookStore.mu.Unlock()
	t.Cleanup(func() {
		select {
		case <-releaseGetThread:
		default:
			close(releaseGetThread)
		}
	})

	// Trigger a replacement runner hello on Pod A omitting run1 (active_runs_complete: true) in background.
	_ = wsA1.Close()
	go func() {
		_, _ = connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, testCrossPodProviders(), nil, true)
	}()

	select {
	case <-atGetThread:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for Pod A reconciliation scan to pause at GetThread")
	}

	// Clear GetThread hook for Pod B, then connect runner resuming run1 on Pod B (claiming DB ownership!).
	hookStore.mu.Lock()
	hookStore.onGetThread = nil
	hookStore.mu.Unlock()

	wsB, _ := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
		{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
	}, true)
	defer func() { _ = wsB.Close() }()
	require.Eventually(t, func() bool {
		cur, gErr := baseStore.GetEnvironment(rctx, env.Id)
		return gErr == nil && cur != nil && cur.ConnectedNodeId == "pod-b"
	}, 2*time.Second, 10*time.Millisecond)

	// Release paused Pod A reconciliation -> SQL fence MUST reject Pod A's orphan interrupt!
	close(releaseGetThread)
	time.Sleep(150 * time.Millisecond)

	curRun1, err := baseStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusWaitingApproval, curRun1.Status,
		"stale reconciliation on Pod A must not interrupt run1 resumed on Pod B")
	curReq, err := baseStore.GetRuntimeRequest(rctx, reqID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, curReq.Status,
		"stale reconciliation on Pod A must not expire run1's pending approval")
	curRun2, err := baseStore.GetRun(rctx, run2.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, curRun2.Status,
		"stale reconciliation on Pod A must not dispatch queued run2 behind live run1")
}

// Regression test for Finding 3: a transient GetRun error during runner.hello.active_runs
// validation must downgrade activeRunsComplete to false instead of finalizing the live run.
func TestCrossPod_HelloTransientGetRunErrorSuppressesOrphanReconciliation(t *testing.T) {
	baseStore := newMemHarnessStore()
	hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
	})
	t.Cleanup(orch.Shutdown)

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Transient GetRun Hello Test",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
	thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "transient getrun test",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames1, MsgServerStartTurn)
	sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
		Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
		Data: json.RawMessage(`{"native_request_id":"nat_trans_1","kind":"approval","payload":{"name":"bash"}}`),
	})
	require.Eventually(t, func() bool {
		r, gErr := baseStore.GetRun(rctx, run1.Id)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusWaitingApproval
	}, 2*time.Second, 15*time.Millisecond)

	// Create a second active waiting run (run2) on another thread, omitted from hello.active_runs,
	// to verify Finding 5: a transient GetRun error suppresses orphan reconciliation (reconcileEligible=false)
	// WITHOUT granting the modern complete-hello connection the legacy approval exception!
	thread2, run2, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "omitted waiting run2",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames1, MsgServerStartTurn)
	sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread2.Id, RunID: run2.Id, Data: json.RawMessage(`{}`)})
	sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
		Kind: EventRequestOpened, ThreadID: thread2.Id, RunID: run2.Id,
		Data: json.RawMessage(`{"native_request_id":"nat_trans_2","kind":"approval","payload":{"name":"bash"}}`),
	})
	var run2ReqID string
	require.Eventually(t, func() bool {
		list, lErr := baseStore.ListRequestsByRun(rctx, run2.Id)
		if lErr != nil || len(list) == 0 {
			return false
		}
		run2ReqID = list[0].Id
		r, gErr := baseStore.GetRun(rctx, run2.Id)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusWaitingApproval
	}, 2*time.Second, 15*time.Millisecond)

	// Close ws1 and wait for its disconnect cleanup to finish BEFORE arming the GetRun failure
	// hook so failOnce deterministically fires during ws2's runner.hello validation!
	_ = ws1.Close()
	require.Eventually(t, func() bool {
		return !orch.Gateway().IsConnected(env.Id)
	}, 2*time.Second, 10*time.Millisecond)

	// Fail GetRun with a transient error once during ws2's runner.hello validation for run1
	// (gate on IsConnected so ws1's asynchronous onRunnerDisconnect cannot consume failOnce!).
	var failOnce atomic.Bool
	failOnce.Store(true)
	hookStore.mu.Lock()
	hookStore.onGetRun = func(id string) error {
		if id == run1.Id && orch.Gateway().IsConnected(env.Id) && failOnce.CompareAndSwap(true, false) {
			return errors.New("transient postgres connection reset")
		}
		return nil
	}
	hookStore.mu.Unlock()

	ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
		{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
	}, true)
	defer func() { _ = ws2.Close() }()

	time.Sleep(150 * time.Millisecond)
	curRun, err := baseStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusWaitingApproval, curRun.Status,
		"transient GetRun lookup error during hello must suppress orphan reconciliation")
	curRun2, err := baseStore.GetRun(rctx, run2.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusWaitingApproval, curRun2.Status,
		"transient GetRun error suppresses reconciliation for the whole hello")

	// Finding 5: modern runner advertised active_runs_complete: true, so omitted run2 MUST still
	// be rejected for approval with ErrRunnerConnChanged (never granted the legacy approval exception!).
	_, approveOmittedErr := orch.RespondRuntimeRequest(rctx, run2ReqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
	require.ErrorIs(t, approveOmittedErr, ErrRunnerConnChanged,
		"transient GetRun error on modern complete hello must NOT grant legacy approval exception to omitted runs")
	select {
	case f := <-frames2:
		if f.Type == MsgServerRespondRequest {
			t.Fatalf("modern replacement socket unexpectedly received approval for omitted run2: %+v", f)
		}
	case <-time.After(100 * time.Millisecond):
	}

	// CodeRabbit Major: once the store recovers after a transient hello lookup error on a modern
	// connection, freshly admitted turns (both local and remote freshlyAdmitted=true) MUST still
	// dispatch without wedging the connection or enabling legacy approval fallback.
	_, freshLocalRun, freshErr := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "fresh local turn after transient hello lookup",
	})
	require.NoError(t, freshErr)
	freshLocalFrame := waitForFrameType(t, frames2, MsgServerStartTurn)
	var freshLocalPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(freshLocalFrame.Payload, &freshLocalPayload))
	assert.Equal(t, freshLocalRun.Id, freshLocalPayload.RunID,
		"fresh local turn must dispatch cleanly after transient hello GetRun lookup recovers")

	remoteThread, err := baseStore.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	remoteRun, err := baseStore.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  remoteThread.Id,
		ResponsePostId: model.NewId(),
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusQueued,
	})
	require.NoError(t, err)
	remoteGen, remoteErr := orch.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
		ThreadID: remoteThread.Id,
		RunID:    remoteRun.Id,
		Prompt:   "fresh remote turn after transient hello lookup",
	}, true, remoteRun.AdmittedEnvRevision)
	require.NoError(t, remoteErr)
	require.NotZero(t, remoteGen)
	freshRemoteFrame := waitForFrameType(t, frames2, MsgServerStartTurn)
	var freshRemotePayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(freshRemoteFrame.Payload, &freshRemotePayload))
	assert.Equal(t, remoteRun.Id, freshRemotePayload.RunID,
		"fresh cross-pod turn must dispatch cleanly after transient hello GetRun lookup recovers")
}

// Regression test for Finding 5:
//   - (a) A -> B -> A failover merges sequence cursors monotonically so Pod A advances from cached 2
//     to runner-acked 3 and accepts seq 4 cleanly.
//   - (b) Cold legacy connection persists the inferred baseline once before invoking the handler so
//     if seq 3 fails processing, seq 4 is rejected as out_of_order_seq instead of silently skipping seq 3.
func TestCrossPod_SequenceRecoveryABAAndColdLegacyFailedEvent(t *testing.T) {
	t.Run("A to B to A failover advances cursor monotonically and accepts seq 4", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "ABA Seq Test",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// 1. Pod A acks seq 1 and seq 2.
		wsA1, framesA1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "a-b-a seq",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA1, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA1, MsgServerAck)
		sendRunnerEventFrame(t, wsA1, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"part1"}`)})
		_ = waitForFrameType(t, framesA1, MsgServerAck)
		_ = wsA1.Close()

		// 2. Runner fails over to Pod B (last_acked_seq: 2); Pod B acks seq 3.
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		sendRunnerEventFrame(t, wsB, 3, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"part2"}`)})
		ack3 := waitForFrameType(t, framesB, MsgServerAck)
		var ack3P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3.Payload, &ack3P))
		require.Empty(t, ack3P.Error)
		require.Equal(t, int64(3), ack3P.AckSeq)
		_ = wsB.Close()

		// 3. Runner returns to Pod A (whose cached seq is stale 2!) reporting last_acked_seq: 3.
		wsA2, framesA2 := connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 3, LastAckedSeq: 3},
		}, true)
		defer func() { _ = wsA2.Close() }()

		// Pod A MUST accept seq 4 cleanly and complete the run!
		sendRunnerEventFrame(t, wsA2, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"final_text":"a-b-a completed"}`),
		})
		ack4 := waitForFrameType(t, framesA2, MsgServerAck)
		var ack4P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4.Payload, &ack4P))
		assert.Empty(t, ack4P.Error, "Pod A must monotonically advance cursor from 2 to 3 and accept seq 4")
		assert.Equal(t, int64(4), ack4P.AckSeq)

		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)
	})

	t.Run("cold legacy pod rejects seq 4 after seq 3 fails processing", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Cold Legacy Failed Event",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "cold legacy failed seq3",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"ok"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		_ = wsA.Close()

		// Connect legacy runner to cold Pod B with active_runs: nil, active_runs_complete: false.
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsB.Close() }()

		// Send malformed JSON data on seq 3 so onRunnerEventWithGen returns an error (withholding positive ACK).
		sendRunnerEventFrame(t, wsB, 3, RunnerEventPayload{
			Kind: EventItemUpsert, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`"not-an-object"`),
		})
		ack3Fail := waitForFrameType(t, framesB, MsgServerAck)
		var ack3FailP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3Fail.Payload, &ack3FailP))
		require.NotEmpty(t, ack3FailP.Error, "seq 3 must fail event processing")

		// Now send seq 4 WITHOUT retrying seq 3 -> cold Pod B MUST reject seq 4 as out_of_order_seq!
		sendRunnerEventFrame(t, wsB, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"skipped seq 3"}`),
		})
		ack4Reject := waitForFrameType(t, framesB, MsgServerAck)
		var ack4RejectP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4Reject.Payload, &ack4RejectP))
		assert.Equal(t, "out_of_order_seq", ack4RejectP.Error,
			"cold legacy pod must keep baseline=2 after failed seq 3 and reject seq 4")

		// Retry valid seq 3 -> ACKed, then seq 4 -> ACKed and completes run!
		sendRunnerEventFrame(t, wsB, 3, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"recovered"}`),
		})
		ack3OK := waitForFrameType(t, framesB, MsgServerAck)
		var ack3OKP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3OK.Payload, &ack3OKP))
		assert.Empty(t, ack3OKP.Error)
		assert.Equal(t, int64(3), ack3OKP.AckSeq)

		sendRunnerEventFrame(t, wsB, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"all done"}`),
		})
		ack4OK := waitForFrameType(t, framesB, MsgServerAck)
		var ack4OKP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4OK.Payload, &ack4OKP))
		assert.Empty(t, ack4OKP.Error)
		assert.Equal(t, int64(4), ack4OKP.AckSeq)
	})

	// Major Finding 4: transient ownership lookup error on seq 3 on a cold pod must NEVER ack a
	// pipelined seq 4 AND must close the connection cleanly so the runner reconnects and replays
	// seq 3 & seq 4 in strict order via hello (instead of stalling a healthy connection).
	t.Run("cold pod closes socket on transient ownership lookup error and recovers on reconnect", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-seq-err" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-seq-err" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Cold Lookup Err Seq",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "cold lookup fail seq3",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"ok"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		_ = wsA.Close()

		wsB, framesB, closeErrB := connectMockAuthRunnerWithCloseErr(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsB.Close() }()

		// Inject a transient GetRun error on seq 3's ownership verification on cold Pod B!
		var failSeq3 atomic.Bool
		failSeq3.Store(true)
		hookStore.mu.Lock()
		hookStore.onGetRun = func(id string) error {
			if id == run1.Id && failSeq3.CompareAndSwap(true, false) {
				return errors.New("transient postgres timeout")
			}
			return nil
		}
		hookStore.mu.Unlock()

		// Pipeline seq 3 AND seq 4 back-to-back on wsB!
		sendRunnerEventFrame(t, wsB, 3, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"must-not-skip"}`),
		})
		sendRunnerEventFrame(t, wsB, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"completed"}`),
		})

		// Server MUST close wsB cleanly with CloseTryAgainLater (1013) and NEVER positively ACK seq 3 or seq 4!
		deadline := time.After(3 * time.Second)
	drainOldConn:
		for {
			select {
			case f, ok := <-framesB:
				if !ok {
					break drainOldConn
				}
				if f.Type == MsgServerAck {
					var ackP ServerAckPayload
					require.NoError(t, json.Unmarshal(f.Payload, &ackP))
					assert.Equal(t, int64(0), ackP.AckSeq, "neither seq 3 nor pipelined seq 4 may be positively ACKed after transient lookup error")
				}
			case <-deadline:
				t.Fatal("timed out waiting for server to close socket after transient ownership lookup error")
			}
		}
		select {
		case closeErr := <-closeErrB:
			assert.True(t, websocket.IsCloseError(closeErr, websocket.CloseTryAgainLater),
				"expected clean WebSocket CloseTryAgainLater (1013), got: %v", closeErr)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for close error on wsB")
		}

		// Run must NOT have been completed prematurely by pipelined seq 4.
		stillActive, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, stillActive.Status)

		// Runner reconnects with hello and replays seq 3 and seq 4 in strict order -> both succeed!
		wsB2, framesB2 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 4, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB2.Close() }()

		sendRunnerEventFrame(t, wsB2, 3, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"replayed"}`),
		})
		ack3OK := waitForFrameType(t, framesB2, MsgServerAck)
		var ack3OKP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3OK.Payload, &ack3OKP))
		assert.Empty(t, ack3OKP.Error)
		assert.Equal(t, int64(3), ack3OKP.AckSeq)

		sendRunnerEventFrame(t, wsB2, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"completed"}`),
		})
		ack4OK := waitForFrameType(t, framesB2, MsgServerAck)
		var ack4OKP ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4OK.Payload, &ack4OKP))
		assert.Empty(t, ack4OKP.Error)
		assert.Equal(t, int64(4), ack4OKP.AckSeq)

		doneRun, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, doneRun.Status)
	})
}

// Regression tests for Findings 3 & 4:
//   - Finding 3: Request 1 resolved-undelivered + Request 2 pending -> reconnect delivers Request 1
//     while keeping run in WaitingApproval until Request 2 is also resolved.
//   - Finding 4(a): Pod B replay hitting ErrRunnerQueueFull keeps row immutable (replay_claimed,
//     not delivered) -> Pod A's zero-row rollback does NOT return false success -> subsequent retry
//     on Pod B delivers strictly once and marks delivered.
//   - Finding 4(b): Successful replay of acceptForSession runs normal side effects (promoting thread
//     runtime_mode to full-access).
func TestCrossPod_ApprovalReplaySiblingPendingQueueFullAndAcceptForSessionSideEffects(t *testing.T) {
	t.Run("undelivered request 1 replays while sibling request 2 stays pending", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Sibling Pending Replay",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "two approvals",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_sib_1","kind":"approval","payload":{"name":"bash"}}`),
		})
		sendRunnerEventFrame(t, wsA, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_sib_2","kind":"approval","payload":{"name":"write"}}`),
		})

		var req1ID, req2ID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			for _, r := range list {
				if r.NativeRequestId == "nat_sib_1" {
					req1ID = r.Id
				} else if r.NativeRequestId == "nat_sib_2" {
					req2ID = r.Id
				}
			}
			return req1ID != "" && req2ID != ""
		}, 2*time.Second, 15*time.Millisecond)

		// Commit req1 as pending_delivery (simulating prior owner failing before socket write),
		// while req2 stays pending!
		claimed, err := memStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, req1ID, env.Id, "pod-a", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimed)

		// Reconnect active run to cold Pod B -> Pod B MUST replay req1 even though req2 is still
		// pending, keep DB & live projector in WaitingApproval, hydrate pending sibling req2 in the
		// cold projector stream, and emit ZERO WS "continue" control events!
		host.pub.Reset()
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 3, LastAckedSeq: 3},
		}, true)
		defer func() { _ = wsB.Close() }()

		f1 := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var p1 ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(f1.Payload, &p1))
		assert.Equal(t, req1ID, p1.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, p1.Status)

		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRuntimeRequest(rctx, req1ID)
			return gErr == nil && r != nil && r.IsDelivered()
		}, 2*time.Second, 15*time.Millisecond)

		runAfter, err := memStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfter.Status,
			"run must remain WaitingApproval while sibling req2 is still pending")
		req2After, err := memStore.GetRuntimeRequest(rctx, req2ID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, req2After.Status)

		// Major #3: verify cold owner Pod B's live projector snapshot preserved WaitingApproval,
		// hydrated pending sibling req2, and emitted ZERO premature WS "continue" events!
		coldSnap, snapOK := orchB.Projector().GetRunStreamSnapshot(run1.Id)
		require.True(t, snapOK, "cold owner Pod B must have a hydrated live stream snapshot")
		assert.Equal(t, model.AgentRunStatusWaitingApproval, coldSnap.Status,
			"cold owner Pod B live snapshot must stay WaitingApproval (never default to Running)")
		var foundPendingSib bool
		for _, tc := range coldSnap.ToolCalls {
			if tc.ID == "nat_sib_2" || tc.ID == req2ID {
				foundPendingSib = true
				assert.Equal(t, ToolCallStatusPending, tc.Status, "hydrated sibling tool call must still be pending")
			}
		}
		assert.True(t, foundPendingSib, "cold owner Pod B live snapshot must hydrate pending sibling req2")
		for _, rec := range host.pub.Events() {
			if rec.Event != nil && rec.Event.EventType() == model.WebsocketEventAgentsPostUpdate {
				assert.NotEqual(t, "continue", rec.Event.GetData()["control"],
					"cold owner must NOT emit WS continue while sibling req2 is still pending")
			}
		}
	})

	t.Run("replay queue full never returns false success to Pod A and retry delivers with acceptForSession mode promotion", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rep-qf" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rep-qf" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Replay QueueFull Test",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "replay queue full",
			RuntimeMode: model.AgentRuntimeModeApprovalRequired,
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_rep_qf","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		postClaimReached := make(chan struct{})
		releasePostClaim := make(chan struct{})
		replayClaimEntered := make(chan struct{})
		releaseReplayClaim := make(chan struct{})
		var onceA, onceB sync.Once
		hookStore.mu.Lock()
		hookStore.onAfterResolveFenced = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-a" {
				onceA.Do(func() { close(postClaimReached) })
				<-releasePostClaim
			}
		}
		hookStore.onBeforeClaimReplay = func(id, expectedNodeID string) {
			if id == reqID && expectedNodeID == "pod-b" {
				onceB.Do(func() {
					close(replayClaimEntered)
					<-releaseReplayClaim
				})
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			for _, ch := range []chan struct{}{releasePostClaim, releaseReplayClaim} {
				select {
				case <-ch:
				default:
					close(ch)
				}
			}
		})

		acceptSessionPayload := json.RawMessage(`{"decision":"acceptForSession"}`)
		errACh := make(chan error, 1)
		go func() {
			_, e := orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, acceptSessionPayload)
			errACh <- e
		}()
		<-postClaimReached

		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()
		<-replayClaimEntered

		// Saturate Pod B's sendCh BEFORE releasing replay so ClaimResolvedRuntimeRequestReplay
		// succeeds (advancing row to replay_claimed) while socket write fails with ErrRunnerQueueFull!
		fullCh := make(chan outboundMsg, 1)
		fullCh <- outboundMsg{}
		orchB.Gateway().mu.Lock()
		origB := orchB.Gateway().conns[env.Id]
		fullB := &runnerConn{
			envID: origB.envID, ownerUserID: origB.ownerUserID, authTokenHash: origB.authTokenHash,
			gen: origB.gen, sendCh: fullCh, doneCh: origB.doneCh,
		}
		orchB.Gateway().conns[env.Id] = fullB
		orchB.Gateway().mu.Unlock()
		restoreB := func() {
			orchB.Gateway().mu.Lock()
			if orchB.Gateway().conns[env.Id] == fullB {
				orchB.Gateway().conns[env.Id] = origB
			}
			orchB.Gateway().mu.Unlock()
		}
		defer restoreB()

		close(releaseReplayClaim)
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqID)
			return gErr == nil && r != nil && r.DeliveryState == model.RuntimeRequestDeliveryReplayClaimed
		}, 2*time.Second, 15*time.Millisecond)

		// Now release Pod A -> rollback matches 0 rows, reload sees DeliveryState == replay_claimed
		// (NOT delivered!) -> Pod A MUST return an error (NEVER false 200 OK)!
		close(releasePostClaim)
		errA := <-errACh
		require.Error(t, errA, "Pod A must NOT return false success when Pod B's replay failed delivery")

		// Competing Rejected on Pod B MUST fail with Conflict because decision is immutable.
		_, conflictErr := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		var ce *store.ErrConflict
		require.ErrorAs(t, conflictErr, &ce)

		// Restore Pod B's socket queue and retry the same acceptForSession decision -> succeeds,
		// delivers strictly once, marks delivered, AND promotes thread RuntimeMode to full-access!
		restoreB()
		deliveredReq, retryErr := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, acceptSessionPayload)
		require.NoError(t, retryErr)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, deliveredReq.Status)
		assert.True(t, deliveredReq.IsDelivered())

		fB := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var pB ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(fB.Payload, &pB))
		assert.Equal(t, reqID, pB.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, pB.Status)
		assert.JSONEq(t, `{"decision":"acceptForSession"}`, string(pB.Response))

		updatedThread, err := baseStore.GetThread(rctx, thread.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeModeFullAccess, updatedThread.RuntimeMode,
			"confirmed replay delivery of acceptForSession must promote thread runtime_mode")
	})
}

type failingUpdatePostHost struct {
	*fakeAppHost
	failUpdateOnce atomic.Bool
	failAllUpdates atomic.Bool
}

func (h *failingUpdatePostHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, notify bool) error {
	if h.failAllUpdates.Load() || h.failUpdateOnce.CompareAndSwap(true, false) {
		return errors.New("transient post update failure")
	}
	return h.fakeAppHost.UpdateResponsePost(rctx, postID, message, props, notify)
}

func (h *failingUpdatePostHost) UpdateResponsePostIfUnmodified(rctx request.CTX, postID string, expectedUpdateAt int64, message string, props model.StringInterface, notify bool) error {
	if h.failAllUpdates.Load() || h.failUpdateOnce.CompareAndSwap(true, false) {
		return errors.New("transient post update failure")
	}
	return h.fakeAppHost.UpdateResponsePostIfUnmodified(rctx, postID, expectedUpdateAt, message, props, notify)
}

// Regression test for Finding 9: a transient response-post persistence error during orphan
// reconciliation must NOT be silently discarded — pending requests are still atomically expired
// in the SQL transaction, and post finalization retries until it succeeds and drains queued turns.
func TestCrossPod_OrphanReconciliationRetriesFailedPostPersistence(t *testing.T) {
	memStore := newMemHarnessStore()
	baseHost := newFakeAppHost()
	flakyHost := &failingUpdatePostHost{fakeAppHost: baseHost}
	orch := NewOrchestrator(OrchestratorConfig{
		Store: memStore, Host: flakyHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
	})
	t.Cleanup(orch.Shutdown)

	rctx := request.EmptyContext(baseHost.Logger())
	ownerID := model.NewId()
	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
		Id: model.NewId(), OwnerUserId: ownerID, Name: "Orphan Post Retry Test",
		ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
		AuthTokenHash: hash, WorkspaceRoot: "/workspace",
	})
	require.NoError(t, err)

	ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
	thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverCodex, InitialPrompt: "orphan post retry",
	})
	require.NoError(t, err)
	_ = waitForFrameType(t, frames1, MsgServerStartTurn)
	sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
		Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
		Data: json.RawMessage(`{"native_request_id":"nat_orph_post","kind":"approval","payload":{"name":"bash"}}`),
	})
	var reqID string
	require.Eventually(t, func() bool {
		list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
		if lErr != nil || len(list) == 0 {
			return false
		}
		reqID = list[0].Id
		return true
	}, 2*time.Second, 15*time.Millisecond)

	// Queue run2 behind run1.
	run2, err := memStore.SaveRun(rctx, &model.AgentRun{
		Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: thread.DriverKind,
		Model: thread.Model, Status: model.AgentRunStatusQueued,
		TriggerPostId: model.NewId(), ResponsePostId: model.NewId(),
	})
	require.NoError(t, err)
	orch.mu.Lock()
	orch.queuedRunPrompt[run2.Id] = StartTurnRequest{Prompt: "queued after orphan post retry"}
	orch.mu.Unlock()

	// Fail the first UpdatePost during orphan PersistRunTerminal!
	flakyHost.failUpdateOnce.Store(true)
	_ = ws1.Close()

	ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
	defer func() { _ = ws2.Close() }()

	// Pending approval must be expired immediately inside the SQL transaction, AND once the retry
	// succeeds, the terminal post is persisted and queued run2 is dispatched to ws2!
	require.Eventually(t, func() bool {
		r, gErr := memStore.GetRun(rctx, run1.Id)
		req, qErr := memStore.GetRuntimeRequest(rctx, reqID)
		return gErr == nil && r != nil && r.Status == model.AgentRunStatusInterrupted &&
			qErr == nil && req != nil && req.Status == model.AgentRuntimeRequestStatusExpired
	}, 2*time.Second, 15*time.Millisecond)

	startTurn2 := waitForFrameType(t, frames2, MsgServerStartTurn)
	var startP ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startTurn2.Payload, &startP))
	assert.Equal(t, run2.Id, startP.RunID, "after orphan post persistence retry succeeds, queued run2 must be dispatched")

	// Terminal response post must be persisted once the scheduled retry runs!
	require.Eventually(t, func() bool {
		post, pErr := baseHost.GetPost(rctx, run1.ResponsePostId)
		return pErr == nil && post != nil && post.GetProp("harness_status") == "interrupted"
	}, 2*time.Second, 15*time.Millisecond, "orphan post persistence retry must update response post harness_status to interrupted")
}

// Regression tests for Codex Round #5 findings (Major #1, #2, #3, #5, #6, #7 and Minor #8):
//   - Major #1a: Reconnect replay paused after ClaimResolvedRuntimeRequestReplay must NOT write to
//     a superseded socket after Pod C claims ownership and delivers the decision.
//   - Major #1b: MarkRuntimeRequestDelivered DB failure is surfaced & flagged for retry (never
//     silently discarded), and a zero-row (!marked) result skips duplicate side effects.
//   - Major #2a: Same-connection heartbeat recovers a replay_claimed approval after ErrRunnerQueueFull.
//   - Major #2b: Mobile RespondToolCallsForPost delivers a replay_claimed decision instead of
//     skipping it and returning false success.
//   - Major #3: Live projector snapshot and WS "continue" control event preserve waiting state
//     while a sibling request is pending AND when ListRequestsByRun fails.
//   - Major #5: Clustered offline stop with ConnectedNodeId == "" and NO local socket cancels a
//     queued run locally while returning ErrRunnerNotConnected for executing runs (preserving approvals).
//   - Major #6: Same-pod replacement connection triggered right before orphan reconciliation SQL
//     must NOT have its resumed run interrupted by the older hello.
//   - Major #7: Failed orphan response-post persistence repairs durably across pod Shutdown + restart.
//   - Minor #8: jsonBytesEqualCanonical uses lossless UseNumber() equality (>2^53 ints) and
//     interactive retry sends the persisted canonical req.Response on the wire.
func TestCrossPod_Round5CodexFindings(t *testing.T) {
	sendSentinelAndDrainRespond := func(t *testing.T, orch *Orchestrator, envID string, ch <-chan Envelope) []ServerRespondRequestPayload {
		t.Helper()
		sentinelID := "sentinel-" + model.NewId()
		sentSentinel := orch.Gateway().SendCommandSync(context.Background(), envID, MsgServerUnloadThread, ServerUnloadThreadPayload{
			ThreadID: sentinelID,
		}) == nil
		var out []ServerRespondRequestPayload
		deadline := time.After(3 * time.Second)
		for {
			select {
			case f, ok := <-ch:
				if !ok {
					return out
				}
				switch f.Type {
				case MsgServerRespondRequest:
					var p ServerRespondRequestPayload
					require.NoError(t, json.Unmarshal(f.Payload, &p))
					out = append(out, p)
				case MsgServerUnloadThread:
					if sentSentinel {
						var u ServerUnloadThreadPayload
						if json.Unmarshal(f.Payload, &u) == nil && u.ThreadID == sentinelID {
							return out
						}
					}
				}
			case <-deadline:
				t.Fatal("timed out waiting for ordered sentinel frame")
			}
		}
	}

	t.Run("Major1a_replay_paused_after_claim_never_writes_superseded_socket", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		nodeC := bus.addNode("pod-c")
		newRouter := func(n *inMemoryClusterNode) *ClusterRunnerRouter {
			return NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport: n, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-rep-fence" },
				CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
			})
		}
		routerA, routerB, routerC := newRouter(nodeA), newRouter(nodeB), newRouter(nodeC)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		orchC := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerC, ProviderAuthRouter: routerC, NodeID: "pod-c", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		routerC.BindLocalHandler(orchC)
		for _, pair := range []struct {
			n *inMemoryClusterNode
			r *ClusterRunnerRouter
		}{{nodeA, routerA}, {nodeB, routerB}, {nodeC, routerC}} {
			pair.n.register(ClusterEventAgentRunnerCommand, pair.r.HandleClusterCommand)
			pair.n.register(ClusterEventAgentRunnerReply, pair.r.HandleClusterReply)
		}
		t.Cleanup(func() {
			routerA.Close()
			routerB.Close()
			routerC.Close()
			orchA.Shutdown()
			orchB.Shutdown()
			orchC.Shutdown()
		})

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Replay Ownership Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "replay fence test",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_rep_fence","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Commit pending_delivery as Pod A without writing to wsA.
		claimed, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqID, env.Id, "pod-a", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimed)

		// Pause Pod B right AFTER ClaimResolvedRuntimeRequestReplay succeeds (and BEFORE wsB write)!
		podBClaimed := make(chan struct{})
		releasePodB := make(chan struct{})
		var onceB sync.Once
		hookStore.mu.Lock()
		hookStore.onAfterClaimReplay = func(id, expectedNodeID string, ok bool) {
			if id == reqID && expectedNodeID == "pod-b" && ok {
				onceB.Do(func() {
					close(podBClaimed)
					<-releasePodB
				})
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releasePodB:
			default:
				close(releasePodB)
			}
		})

		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()
		select {
		case <-podBClaimed:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B ClaimResolvedRuntimeRequestReplay hook")
		}

		// While Pod B is paused after committing its replay claim, runner reconnects to Pod C!
		// Pod C claims ownership, claims replay, delivers to wsC, and confirms delivery.
		wsC, framesC := connectMockAuthRunnerWithActiveRuns(t, orchC, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsC.Close() }()

		fC := waitForFrameType(t, framesC, MsgServerRespondRequest)
		var pC ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(fC.Payload, &pC))
		assert.Equal(t, reqID, pC.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, pC.Status)
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqID)
			return gErr == nil && r != nil && r.IsDelivered()
		}, 2*time.Second, 15*time.Millisecond)

		// Now release Pod B and JOIN Pod B's ConfirmRuntimeRequestDeliveryFenced completion before
		// draining its socket -> Pod B sees ownership moved and writes ZERO frames to superseded wsB!
		podBConfirmDone := make(chan struct{})
		var podBDoneOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onAfterConfirmDelivery = func(_, expectedNodeID, id string, confirmed bool) {
			if id == reqID && expectedNodeID == "pod-b" {
				assert.False(t, confirmed, "superseded Pod B must not confirm delivery after Pod C took ownership")
				podBDoneOnce.Do(func() { close(podBConfirmDone) })
			}
		}
		hookStore.mu.Unlock()
		close(releasePodB)
		select {
		case <-podBConfirmDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B replay goroutine to finish")
		}
		framesOnB := sendSentinelAndDrainRespond(t, orchB, env.Id, framesB)
		assert.Empty(t, framesOnB, "superseded Pod B must NOT write replay frame to wsB after Pod C took ownership")
	})

	t.Run("Major1b_mark_delivered_error_and_zero_row_side_effect_guard", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "MarkDelivered Checks",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "mark delivered checks",
			RuntimeMode: model.AgentRuntimeModeApprovalRequired,
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_md_err","kind":"approval","payload":{"name":"bash"}}`),
		})
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_md_zero","kind":"approval","payload":{"name":"write"}}`),
		})
		var reqErrID, reqZeroID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			for _, r := range list {
				if r.NativeRequestId == "nat_md_err" {
					reqErrID = r.Id
				} else if r.NativeRequestId == "nat_md_zero" {
					reqZeroID = r.Id
				}
			}
			return reqErrID != "" && reqZeroID != ""
		}, 2*time.Second, 15*time.Millisecond)

		// (1) Inject DB error on MarkRuntimeRequestDelivered -> RespondRuntimeRequest MUST return an
		// explicit error (NOT silently succeed!), flag run for replay retry, and skip side effects.
		hookStore.mu.Lock()
		hookStore.onMarkDelivered = func(id string, _ model.AgentRuntimeRequestStatus, _ string) (bool, bool, error) {
			if id == reqErrID {
				return true, false, errors.New("simulated mark-delivered db outage")
			}
			return false, false, nil
		}
		hookStore.mu.Unlock()

		_, mdErr := orch.RespondRuntimeRequest(rctx, reqErrID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
		require.Error(t, mdErr, "MarkRuntimeRequestDelivered DB failure must be surfaced explicitly")
		assert.Contains(t, mdErr.Error(), "delivery marker")
		assert.True(t, orch.hasPendingReplayRetry(run1.Id), "failed delivery marker write must schedule pending replay retry")
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)
		thCheck1, err := baseStore.GetThread(rctx, thread.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, thCheck1.RuntimeMode, "failed mark-delivered must not run acceptForSession side effects")

		// (2) Inject zero-row (!marked, nil error) -> must skip duplicate side effects (no mode promotion)!
		hookStore.mu.Lock()
		hookStore.onMarkDelivered = func(id string, _ model.AgentRuntimeRequestStatus, _ string) (bool, bool, error) {
			if id == reqZeroID {
				return true, false, nil
			}
			return false, false, nil
		}
		hookStore.mu.Unlock()

		_, zeroErr := orch.RespondRuntimeRequest(rctx, reqZeroID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
		require.ErrorIs(t, zeroErr, ErrRunnerNotConnected, "zero-row mark-delivered without confirmed row must not pretend success")
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)
		thCheck2, err := baseStore.GetThread(rctx, thread.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, thCheck2.RuntimeMode, "zero-row mark-delivered must skip duplicate side effects")
	})

	t.Run("Major2_queue_full_recovery_via_same_conn_heartbeat_and_mobile_retry", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-m2" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-m2" },
			CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() { routerA.Close(); routerB.Close(); orchA.Shutdown(); orchB.Shutdown() })

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M2 Recovery",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "queue full heartbeat and mobile retry",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_hb_rec","kind":"approval","payload":{"name":"bash"}}`),
		})
		sendRunnerEventFrame(t, wsA, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_mob_rec","kind":"approval","payload":{"name":"write"}}`),
		})
		var reqHBID, reqMobID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			for _, r := range list {
				if r.NativeRequestId == "nat_hb_rec" {
					reqHBID = r.Id
				} else if r.NativeRequestId == "nat_mob_rec" {
					reqMobID = r.Id
				}
			}
			return reqHBID != "" && reqMobID != ""
		}, 2*time.Second, 15*time.Millisecond)

		// Put reqHB into pending_delivery on Pod A so Pod B's hello tries to replay it.
		claimedHB, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqHBID, env.Id, "pod-a", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimedHB)

		replayEntered := make(chan struct{})
		releaseReplay := make(chan struct{})
		var onceRep sync.Once
		hookStore.mu.Lock()
		hookStore.onBeforeClaimReplay = func(id, expectedNodeID string) {
			if id == reqHBID && expectedNodeID == "pod-b" {
				onceRep.Do(func() {
					close(replayEntered)
					<-releaseReplay
				})
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseReplay:
			default:
				close(releaseReplay)
			}
		})

		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 3, LastAckedSeq: 3},
		}, true)
		defer func() { _ = wsB.Close() }()
		select {
		case <-replayEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B replay claim barrier")
		}

		// Saturate Pod B's sendCh so hello's replay fails with ErrRunnerQueueFull while
		// dispatchedRuns[run1.Id] is ALREADY equal to connGenB!
		fullCh := make(chan outboundMsg, 1)
		fullCh <- outboundMsg{}
		orchB.Gateway().mu.Lock()
		origB := orchB.Gateway().conns[env.Id]
		fullB := &runnerConn{
			envID: origB.envID, ownerUserID: origB.ownerUserID, authTokenHash: origB.authTokenHash,
			gen: origB.gen, sendCh: fullCh, doneCh: origB.doneCh,
		}
		orchB.Gateway().conns[env.Id] = fullB
		orchB.Gateway().mu.Unlock()
		restoreB := func() {
			orchB.Gateway().mu.Lock()
			if orchB.Gateway().conns[env.Id] == fullB {
				orchB.Gateway().conns[env.Id] = origB
			}
			orchB.Gateway().mu.Unlock()
		}
		defer restoreB()

		close(releaseReplay)
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqHBID)
			return gErr == nil && r != nil && r.DeliveryState == model.RuntimeRequestDeliveryReplayClaimed && orchB.hasPendingReplayRetry(run1.Id)
		}, 2*time.Second, 15*time.Millisecond)

		// (2a) Restore Pod B's sendCh on the SAME wsB connection and send an ordinary runner.heartbeat!
		restoreB()
		hbEnv, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{ActiveRunIDs: []string{run1.Id}})
		require.NoError(t, err)
		require.NoError(t, wsB.WriteJSON(hbEnv))

		fHB := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var pHB ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(fHB.Payload, &pHB))
		assert.Equal(t, reqHBID, pHB.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, pHB.Status)
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqHBID)
			return gErr == nil && r != nil && r.IsDelivered() && !orchB.hasPendingReplayRetry(run1.Id)
		}, 2*time.Second, 15*time.Millisecond, "same-connection heartbeat must recover failed replay and clear pendingReplayRuns")

		// (2b) Now place reqMob into replay_claimed with Web's {"decision":"accept"} payload and
		// retry via compat/mobile RespondToolCallsForPost -> must preserve stored {"decision":"accept"}!
		tok1 := model.NewId()
		t1 := model.GetMillis()
		claimedMob, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqMobID, env.Id, "pod-b", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), tok1, t1,
		)
		require.NoError(t, err)
		require.True(t, claimedMob)
		reclaimedMob, err := baseStore.ClaimResolvedRuntimeRequestReplay(
			rctx, reqMobID, env.Id, "pod-b", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), t1, tok1, model.NewId(), t1+1,
		)
		require.NoError(t, err)
		require.True(t, reclaimedMob)

		require.NoError(t, orchB.RespondToolCallsForPost(rctx, run1.ResponsePostId, []string{"nat_mob_rec"}, nil))
		fMob := waitForFrameType(t, framesB, MsgServerRespondRequest)
		var pMob ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(fMob.Payload, &pMob))
		assert.Equal(t, reqMobID, pMob.RequestID)
		assert.Equal(t, model.AgentRuntimeRequestStatusApproved, pMob.Status)
		assert.JSONEq(t, `{"decision":"accept"}`, string(pMob.Response),
			"compat RespondToolCallsForPost retry must preserve stored Web approval payload unchanged")
		mobAfter, err := baseStore.GetRuntimeRequest(rctx, reqMobID)
		require.NoError(t, err)
		assert.True(t, mobAfter.IsDelivered(), "mobile RespondToolCallsForPost must deliver replay_claimed decision instead of skipping it")
	})

	t.Run("Major3_live_projector_and_ws_continue_preserve_waiting_state", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Major3 Projector Waiting",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "two pending approvals projector check",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_p1","kind":"approval","payload":{"name":"bash"}}`),
		})
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_p2","kind":"approval","payload":{"name":"write"}}`),
		})

		var req1ID, req2ID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			for _, r := range list {
				if r.NativeRequestId == "nat_p1" {
					req1ID = r.Id
				} else if r.NativeRequestId == "nat_p2" {
					req2ID = r.Id
				}
			}
			snap, ok := orch.Projector().GetRunStreamSnapshot(run1.Id)
			return req1ID != "" && req2ID != "" && ok && snap.Status == model.AgentRunStatusWaitingApproval
		}, 2*time.Second, 15*time.Millisecond)

		countContinueEvents := func() int {
			n := 0
			for _, rec := range host.pub.Events() {
				if rec.Event != nil && rec.Event.EventType() == model.WebsocketEventAgentsPostUpdate {
					if ctrl, ok := rec.Event.GetData()["control"].(string); ok && ctrl == "continue" {
						n++
					}
				}
			}
			return n
		}

		// (a) Resolve req1 while req2 is still pending -> live projector stays WaitingApproval AND
		// zero WS "continue" control events are emitted!
		host.pub.Reset()
		_, err = orch.RespondRuntimeRequest(rctx, req1ID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		snapAfter1, ok := orch.Projector().GetRunStreamSnapshot(run1.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snapAfter1.Status,
			"live projector snapshot must remain WaitingApproval while sibling req2 is still pending")
		assert.Equal(t, 0, countContinueEvents(),
			"WS control:continue must NOT be emitted while sibling req2 is still pending")
		runAfter1, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfter1.Status)

		// (b) Now inject a transient DB failure inside atomic ConfirmRuntimeRequestDeliveryFenced while
		// resolving req2 -> transaction rolls back so BOTH live projector AND Postgres preserve
		// WaitingApproval with zero WS "continue" and the request remains retryable!
		host.pub.Reset()
		var failConfirmOnce atomic.Bool
		failConfirmOnce.Store(true)
		hookStore.mu.Lock()
		hookStore.onMarkDelivered = func(id string, _ model.AgentRuntimeRequestStatus, _ string) (bool, bool, error) {
			if id == req2ID && failConfirmOnce.CompareAndSwap(true, false) {
				return true, false, errors.New("transient atomic confirm failure")
			}
			return false, false, nil
		}
		hookStore.mu.Unlock()

		_, err = orch.RespondRuntimeRequest(rctx, req2ID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.Error(t, err)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		snapAfterListErr, ok := orch.Projector().GetRunStreamSnapshot(run1.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snapAfterListErr.Status,
			"live projector must preserve WaitingApproval when atomic confirm fails")
		assert.Equal(t, 0, countContinueEvents(),
			"WS control:continue must NOT be emitted when atomic confirm fails")
		runAfterListErr, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfterListErr.Status,
			"DB run status must preserve WaitingApproval when atomic confirm fails")
	})

	t.Run("Major5_clustered_offline_stop_empty_owner_no_socket", func(t *testing.T) {
		memStore, host, _, _, _, orchA, _, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)

		// Environment has ConnectedNodeId == "" AND NO local socket on Pod A!
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Empty Owner Offline",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			ConnectedNodeId: "", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		require.False(t, orchA.Gateway().IsConnected(env.Id))

		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)

		runWaiting, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusWaitingApproval, TriggerPostId: model.NewId(), ResponsePostId: model.NewId(),
		})
		require.NoError(t, err)
		pendingReq, err := memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: runWaiting.Id, AgentThreadId: thread.Id,
			NativeRequestId: "nat_offline_wait", Kind: model.AgentRuntimeRequestKindApproval,
			Status: model.AgentRuntimeRequestStatusPending, Payload: json.RawMessage(`{"name":"bash"}`),
		})
		require.NoError(t, err)
		queuedPostID := model.NewId()
		provPostID := model.NewId()
		host.mu.Lock()
		host.posts[queuedPostID] = &model.Post{Id: queuedPostID, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
		host.posts[provPostID] = &model.Post{Id: provPostID, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
		host.mu.Unlock()
		runQueued, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: queuedPostID,
		})
		require.NoError(t, err)
		runProvisioning, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusProvisioningEnvironment, TriggerPostId: model.NewId(), ResponsePostId: provPostID,
		})
		require.NoError(t, err)

		// Stopping the waiting_approval OR queued run when ConnectedNodeId == "" in clustered mode
		// MUST return retryable ErrRunnerNotConnected and preserve runs + pending approval!
		assert.ErrorIs(t, orchA.InterruptByResponsePost(rctx, runWaiting.ResponsePostId), ErrRunnerNotConnected)
		assert.ErrorIs(t, orchA.InterruptByResponsePost(rctx, runQueued.ResponsePostId), ErrRunnerNotConnected)
		gotWait, err := memStore.GetRun(rctx, runWaiting.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, gotWait.Status)
		gotQueued, err := memStore.GetRun(rctx, runQueued.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, gotQueued.Status)
		gotReq, err := memStore.GetRuntimeRequest(rctx, pendingReq.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status)

		// Only provisioning_environment (never dispatched to any runner) cancels cleanly offline!
		require.NoError(t, orchA.InterruptByResponsePost(rctx, runProvisioning.ResponsePostId))
		gotProv, err := memStore.GetRun(rctx, runProvisioning.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotProv.Status)

		// Thread-wide InterruptThread must likewise return ErrRunnerNotConnected and leave
		// runWaiting + pending approval + runQueued intact!
		assert.ErrorIs(t, orchA.InterruptThread(rctx, thread.Id, "user_stopped"), ErrRunnerNotConnected)
		gotWait2, err := memStore.GetRun(rctx, runWaiting.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, gotWait2.Status)
		gotReq2, err := memStore.GetRuntimeRequest(rctx, pendingReq.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq2.Status)
	})

	t.Run("Major6_same_pod_replacement_not_clobbered_by_older_hello_orphan_reconcile", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Same-Pod Replacement Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "same pod replacement",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = ws1.Close()

		// Pause ws2's modern hello (which omits run1) right AFTER onRunnerReadyWithInfo's
		// generation/dispatched check and right BEFORE reconcileOrphanedRun enters WithCurrentConnGen!
		oldHelloPaused := make(chan struct{})
		releaseOldHello := make(chan struct{})
		var pausedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onGetThread = func(id string) {
			if id == thread.Id && pausedOnce.CompareAndSwap(false, true) {
				close(oldHelloPaused)
				<-releaseOldHello
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseOldHello:
			default:
				close(releaseOldHello)
			}
		})

		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()
		select {
		case <-oldHelloPaused:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for old hello GetThread barrier")
		}

		// While ws2 is paused right before orphan SQL, replacement ws3 connects on the SAME pod
		// and advertises run1 in hello.active_runs!
		ws3, frames3 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 1, LastAckedSeq: 1},
		}, true)
		defer func() { _ = ws3.Close() }()

		// Release ws2 -> reconcileOrphanedRun checks WithCurrentConnGen under envMutex and MUST NOT
		// interrupt ws3's resumed run1!
		close(releaseOldHello)

		// Verify ws3 can send seq 2 (run.completed) and run1 completes cleanly (never interrupted!).
		sendRunnerEventFrame(t, ws3, 2, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"survived"}`),
		})
		ack2 := waitForFrameType(t, frames3, MsgServerAck)
		var ack2P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack2.Payload, &ack2P))
		assert.Empty(t, ack2P.Error)
		assert.Equal(t, int64(2), ack2P.AckSeq)

		finalRun, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, finalRun.Status,
			"same-pod replacement's resumed run must NOT be interrupted by older hello")
	})

	t.Run("Major7_orphan_response_post_repairs_durably_across_pod_restart", func(t *testing.T) {
		sharedStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		flakyHost := &failingUpdatePostHost{fakeAppHost: baseHost}
		orch1 := NewOrchestrator(OrchestratorConfig{
			Store: sharedStore, Host: flakyHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := sharedStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Durable Orphan Repair",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch1, env, rawToken, testCrossPodProviders())
		thread, run1, err := orch1.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "durable orphan post repair",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = ws1.Close()

		// Fail ALL response-post updates while orch1 reconciles the orphaned run!
		flakyHost.failAllUpdates.Store(true)
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch1, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()

		require.Eventually(t, func() bool {
			r, gErr := sharedStore.GetRun(rctx, run1.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusInterrupted && r.PostRepairPending
		}, 2*time.Second, 15*time.Millisecond, "orphaned run must carry durable pending-post repair marker when post update fails")

		// Shut down orch1 completely (destroying all in-memory drainTimers!).
		orch1.Shutdown()

		// Post is STILL unfinalized before restart.
		postBefore, err := baseHost.GetPost(rctx, run1.ResponsePostId)
		require.NoError(t, err)
		assert.NotEqual(t, "interrupted", postBefore.GetProp("harness_status"))

		// Restore post updates and start a brand-new Orchestrator against the same store!
		flakyHost.failAllUpdates.Store(false)
		orch2 := NewOrchestrator(OrchestratorConfig{
			Store: sharedStore, Host: flakyHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch2.Shutdown)
		require.NoError(t, orch2.Start(rctx))

		// Response post MUST be finalized AND durable error code cleared to "runner_disconnected"!
		postAfter, err := baseHost.GetPost(rctx, run1.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", postAfter.GetProp("harness_status"),
			"fresh Orchestrator startup/sweep must durably finalize orphaned response post after restart")
		runAfter, err := sharedStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, "runner_disconnected", runAfter.ErrorCode)
	})

	t.Run("Minor8_lossless_json_equality_and_canonical_retry_response", func(t *testing.T) {
		// 64-bit integers beyond float64 precision (2^53) MUST NOT falsely compare equal!
		assert.False(t, jsonBytesEqualCanonical(
			json.RawMessage(`{"id":9007199254740992}`),
			json.RawMessage(`{"id":9007199254740993}`),
		), "integers > 2^53 differing by 1 must not compare equal")
		assert.True(t, jsonBytesEqualCanonical(
			json.RawMessage(`{"id":9007199254740993,"ok":true,"n":1.0}`),
			json.RawMessage(`{ "n": 1, "ok": true, "id": 9007199254740993 }`),
		), "equivalent JSON with different key order/whitespace/numeric form must compare equal")

		// Verify interactive retry sends persisted canonical req.Response on the wire!
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Canonical Retry Wire",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "canonical retry wire",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_canon","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := memStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		canonicalPersisted := json.RawMessage(`{"decision":"accept","id":9007199254740993}`)
		claimed, err := memStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqID, env.Id, "pod-a", false,
			model.AgentRuntimeRequestStatusApproved, canonicalPersisted, model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimed)

		// Caller retries with different key order/whitespace -> wire frame must carry canonical persisted req.Response!
		callerReordered := json.RawMessage(`{ "id" : 9007199254740993 , "decision" : "accept" }`)
		_, err = orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, callerReordered)
		require.NoError(t, err)

		frame := waitForFrameType(t, frames, MsgServerRespondRequest)
		var p ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(frame.Payload, &p))
		assert.Equal(t, string(canonicalPersisted), string(p.Response),
			"interactive retry must send persisted canonical req.Response on the wire")
	})
}

// Regression tests for Codex Re-check v7 findings (Major #1-#7 and Minor #9-#10):
func TestCrossPod_Round6CodexFindings(t *testing.T) {
	sendSentinelAndDrainRespond := func(t *testing.T, orch *Orchestrator, envID string, ch <-chan Envelope) []ServerRespondRequestPayload {
		t.Helper()
		sentinelID := "sentinel-" + model.NewId()
		sentSentinel := orch.Gateway().SendCommandSync(context.Background(), envID, MsgServerUnloadThread, ServerUnloadThreadPayload{
			ThreadID: sentinelID,
		}) == nil
		var out []ServerRespondRequestPayload
		deadline := time.After(3 * time.Second)
		for {
			select {
			case f, ok := <-ch:
				if !ok {
					return out
				}
				switch f.Type {
				case MsgServerRespondRequest:
					var p ServerRespondRequestPayload
					require.NoError(t, json.Unmarshal(f.Payload, &p))
					out = append(out, p)
				case MsgServerUnloadThread:
					if sentSentinel {
						var u ServerUnloadThreadPayload
						if json.Unmarshal(f.Payload, &u) == nil && u.ThreadID == sentinelID {
							return out
						}
					}
				}
			case <-deadline:
				t.Fatal("timed out waiting for ordered sentinel frame")
			}
		}
	}

	t.Run("Major1_fenced_delivery_tx_serializes_concurrent_PodC_takeover_strictly_once", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA, nodeB, nodeC := bus.addNode("pod-a"), bus.addNode("pod-b"), bus.addNode("pod-c")
		newRouter := func(n *inMemoryClusterNode) *ClusterRunnerRouter {
			return NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport: n, KeyFn: testRouterKey, ClusterNameFn: func() string { return "ha-r6-m1" },
				CommandRPCTimeout: 2 * time.Second, StreamSnapshotTimeout: 250 * time.Millisecond,
			})
		}
		routerA, routerB, routerC := newRouter(nodeA), newRouter(nodeB), newRouter(nodeC)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, ProviderAuthRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, ProviderAuthRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		orchC := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerC, ProviderAuthRouter: routerC, NodeID: "pod-c", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		routerC.BindLocalHandler(orchC)
		for _, pair := range []struct {
			n *inMemoryClusterNode
			r *ClusterRunnerRouter
		}{{nodeA, routerA}, {nodeB, routerB}, {nodeC, routerC}} {
			pair.n.register(ClusterEventAgentRunnerCommand, pair.r.HandleClusterCommand)
			pair.n.register(ClusterEventAgentRunnerReply, pair.r.HandleClusterReply)
		}
		t.Cleanup(func() {
			routerA.Close()
			routerB.Close()
			routerC.Close()
			orchA.Shutdown()
			orchB.Shutdown()
			orchC.Shutdown()
		})

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Fenced Delivery Tx",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "fenced delivery serialization",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_fenced_tx","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) == 0 {
				return false
			}
			reqID = list[0].Id
			return true
		}, 2*time.Second, 15*time.Millisecond)

		// Commit pending_delivery on Pod A without writing.
		claimed, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqID, env.Id, "pod-a", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimed)

		// Pause Pod B INSIDE ConfirmRuntimeRequestDeliveryFenced (AFTER ownership check, holding the
		// environment lock, right BEFORE deliverFn writes to wsB!).
		insidePodB := make(chan struct{})
		releasePodB := make(chan struct{})
		podBConfirmDone := make(chan struct{})
		var insideOnce, doneOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onInsideConfirmDelivery = func(_, expectedNodeID, id string) {
			if id == reqID && expectedNodeID == "pod-b" {
				insideOnce.Do(func() {
					close(insidePodB)
					<-releasePodB
				})
			}
		}
		hookStore.onAfterConfirmDelivery = func(_, expectedNodeID, id string, _ bool) {
			if id == reqID && expectedNodeID == "pod-b" {
				doneOnce.Do(func() { close(podBConfirmDone) })
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releasePodB:
			default:
				close(releasePodB)
			}
		})

		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()
		select {
		case <-insidePodB:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B ConfirmRuntimeRequestDeliveryFenced barrier")
		}

		// Concurrently connect runner to Pod C -> deterministically prove Pod C enters
		// UpdateEnvironmentStatus contesting the environment lock BEFORE releasing Pod B, AND wait
		// on Pod C's own replay-completion channel signaled AFTER Pod C's replay callback returns
		// (scoped strictly to nodeID == "pod-c", Minor #8)!
		podCEnteredUpdate := make(chan struct{})
		podCReplayDone := make(chan struct{})
		var podCUpdateOnce, podCReplayOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onBeforeUpdateEnvStatus = func(eID, nodeID string) {
			if eID == env.Id && nodeID == "pod-c" {
				podCUpdateOnce.Do(func() { close(podCEnteredUpdate) })
			}
		}
		hookStore.mu.Unlock()
		orchC.mu.Lock()
		orchC.onReplayRunComplete = func(nodeID, rID string) {
			if nodeID == "pod-c" && rID == run1.Id {
				podCReplayOnce.Do(func() { close(podCReplayDone) })
			}
		}
		orchC.mu.Unlock()

		podCConnected := make(chan struct {
			ws     *websocket.Conn
			frames chan Envelope
		}, 1)
		go func() {
			wsC, framesC := connectMockAuthRunnerWithActiveRuns(t, orchC, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
				{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
			}, true)
			podCConnected <- struct {
				ws     *websocket.Conn
				frames chan Envelope
			}{ws: wsC, frames: framesC}
		}()

		select {
		case <-podCEnteredUpdate:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod C to enter UpdateEnvironmentStatus contesting env lock")
		}
		// While Pod B holds the fenced delivery lock, Pod C must stay blocked in UpdateEnvironmentStatus!
		select {
		case early := <-podCConnected:
			_ = early.ws.Close()
			t.Fatal("Pod C completed takeover while Pod B held ConfirmRuntimeRequestDeliveryFenced lock")
		case <-time.After(40 * time.Millisecond):
		}

		// Release Pod B -> Pod B writes to wsB and commits delivered BEFORE Pod C can take ownership!
		close(releasePodB)
		<-podBConfirmDone
		cRes := <-podCConnected
		defer func() { _ = cRes.ws.Close() }()
		select {
		case <-podCReplayDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod C replay callback to finish")
		}

		onB := sendSentinelAndDrainRespond(t, orchB, env.Id, framesB)
		onC := sendSentinelAndDrainRespond(t, orchC, env.Id, cRes.frames)
		assert.Equal(t, 1, len(onB)+len(onC), "strictly ONE approval frame may be delivered across Pod B and Pod C")
		assert.Len(t, onB, 1, "Pod B completed fenced delivery while holding env lock")
		assert.Empty(t, onC, "Pod C observed delivered decision after unblocking and wrote zero duplicate frames")
	})

	t.Run("Major2_monotonic_retry_version_and_failed_hello_lookup_recovery", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M2 Monotonic Version",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "hello failure and concurrent retry version",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_m2_a","kind":"approval","payload":{"name":"bash"}}`),
		})
		sendRunnerEventFrame(t, ws1, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_m2_b","kind":"approval","payload":{"name":"write"}}`),
		})
		var reqAID, reqBID string
		require.Eventually(t, func() bool {
			list, lErr := baseStore.ListRequestsByRun(rctx, run1.Id)
			if lErr != nil || len(list) < 2 {
				return false
			}
			for _, r := range list {
				if r.NativeRequestId == "nat_m2_a" {
					reqAID = r.Id
				} else if r.NativeRequestId == "nat_m2_b" {
					reqBID = r.Id
				}
			}
			return reqAID != "" && reqBID != ""
		}, 2*time.Second, 15*time.Millisecond)

		// Commit reqA as undelivered pending_delivery, close ws1.
		claimedA, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqAID, env.Id, "pod-a", false,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimedA)
		_ = ws1.Close()

		// (2b) Inject a transient ListActiveRunsByEnvironment error during runner.hello!
		// Even though dispatchedRuns[run1.Id] is marked at connGen, pendingReplayVersion[run1.Id]
		// MUST remain armed so the very next same-connection heartbeat delivers reqA!
		var failListActiveOnce atomic.Bool
		failListActiveOnce.Store(true)
		hookStore.mu.Lock()
		hookStore.onListActiveRunsErr = func(eID string) error {
			if eID == env.Id && failListActiveOnce.CompareAndSwap(true, false) {
				return errors.New("transient ListActiveRunsByEnvironment timeout")
			}
			return nil
		}
		hookStore.mu.Unlock()

		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 3, LastAckedSeq: 3},
		}, true)
		defer func() { _ = ws2.Close() }()

		require.Eventually(t, func() bool {
			return orch.hasPendingReplayRetry(run1.Id)
		}, 2*time.Second, 10*time.Millisecond, "failed hello ListActiveRunsByEnvironment must keep pendingReplayVersion armed")

		// (2a) While the first heartbeat scan is in flight (paused inside ListRequestsByRun),
		// concurrently mark reqB pending_delivery AND call markPendingReplayRetry(run1.Id)!
		// When the older scan finishes delivering reqA, it MUST NOT erase the newer retry version!
		scanStarted := make(chan struct{})
		releaseScan := make(chan struct{})
		var hookOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onListRequestsByRun = func(rID string) error {
			if rID == run1.Id && hookOnce.CompareAndSwap(false, true) {
				close(scanStarted)
				<-releaseScan
			}
			return nil
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseScan:
			default:
				close(releaseScan)
			}
		})

		hb1, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{ActiveRunIDs: []string{run1.Id}})
		require.NoError(t, err)
		require.NoError(t, ws2.WriteJSON(hb1))
		select {
		case <-scanStarted:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for heartbeat ListRequestsByRun scan barrier")
		}

		// Bump retry version while the heartbeat scan is in flight (simulating a concurrent
		// interactive failure on sibling reqB).
		claimedB, err := baseStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, reqBID, env.Id, "pod-a", false,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), model.NewId(), model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimedB)
		orch.markPendingReplayRetry(run1.Id)

		close(releaseScan)
		// First heartbeat delivers reqA (and possibly reqB if ListRequestsByRun ran after claimB);
		// either way, pendingReplayVersion MUST NOT be erased by the older scan!
		_ = waitForFrameType(t, frames2, MsgServerRespondRequest)
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqAID)
			return gErr == nil && r != nil && r.IsDelivered()
		}, 2*time.Second, 15*time.Millisecond)
		assert.True(t, orch.hasPendingReplayRetry(run1.Id),
			"older replay scan completing must NOT erase concurrent markPendingReplayRetry version bump")

		// Send second heartbeat on the same connection -> ensures reqB is delivered and version clears!
		hb2, err := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{ActiveRunIDs: []string{run1.Id}})
		require.NoError(t, err)
		require.NoError(t, ws2.WriteJSON(hb2))
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRuntimeRequest(rctx, reqBID)
			return gErr == nil && r != nil && r.IsDelivered() && !orch.hasPendingReplayRetry(run1.Id)
		}, 2*time.Second, 15*time.Millisecond, "subsequent heartbeat must deliver reqB and clear version once no concurrent bump occurs")
	})

	t.Run("Major3_request_expired_with_pending_sibling_preserves_waiting_state", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "RequestExpired Sibling",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "request expired sibling",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_1","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_2","kind":"approval","payload":{"name":"write"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Expire ONLY nat_exp_1 while nat_exp_2 stays pending!
		host.pub.Reset()
		sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_1"}`),
		})
		ack4 := waitForFrameType(t, frames, MsgServerAck)
		var ack4P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4.Payload, &ack4P))
		assert.Equal(t, int64(4), ack4P.AckSeq)

		snap, ok := orch.Projector().GetRunStreamSnapshot(run1.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snap.Status,
			"request.expired must preserve WaitingApproval in projector while sibling nat_exp_2 is still pending")
		runAfter, err := memStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfter.Status,
			"request.expired must preserve WaitingApproval in DB while sibling nat_exp_2 is still pending")
		for _, rec := range host.pub.Events() {
			if rec.Event != nil && rec.Event.EventType() == model.WebsocketEventAgentsPostUpdate {
				assert.NotEqual(t, "continue", rec.Event.GetData()["control"],
					"request.expired must NOT emit WS continue while sibling nat_exp_2 is pending")
			}
		}
	})

	t.Run("Major4_Minor10_transient_callback_lookup_closes_1013_and_recovers_on_reconnect", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Callback Transient 1013",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1, closeErr1 := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws1.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "callback lookup failure",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"ok"}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		// Let gateway's two verifyRunOwnedByEnv GetRun calls pass (calls #1 and #2), and fail
		// the 3rd GetRun call inside orchestrator's onRunnerEventWithGen callback!
		var getRunCount atomic.Int32
		hookStore.mu.Lock()
		hookStore.onGetRun = func(id string) error {
			if id == run1.Id {
				if getRunCount.Add(1) == 3 {
					return errors.New("transient callback GetRun timeout")
				}
			}
			return nil
		}
		hookStore.mu.Unlock()

		// Pipeline seq 3 and seq 4 on ws1!
		sendRunnerEventFrame(t, ws1, 3, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"seq3"}`),
		})
		sendRunnerEventFrame(t, ws1, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"done"}`),
		})

		// Neither seq 3 nor pipelined seq 4 may be positively ACKed, and server MUST close with 1013!
		deadline := time.After(3 * time.Second)
	drain1:
		for {
			select {
			case f, ok := <-frames1:
				if !ok {
					break drain1
				}
				if f.Type == MsgServerAck {
					var ackP ServerAckPayload
					require.NoError(t, json.Unmarshal(f.Payload, &ackP))
					assert.Equal(t, int64(0), ackP.AckSeq, "pipelined seq 4 must NOT be positively ACKed after transient callback lookup error")
				}
			case <-deadline:
				t.Fatal("timed out waiting for ws1 to close with 1013")
			}
		}
		select {
		case cErr := <-closeErr1:
			assert.True(t, websocket.IsCloseError(cErr, websocket.CloseTryAgainLater),
				"expected WebSocket CloseTryAgainLater (1013) on transient callback lookup failure, got: %v", cErr)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for closeErr1")
		}

		// Reconnect with hello and replay seq 3 and seq 4 -> both succeed and complete the run!
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 4, LastAckedSeq: 2},
		}, true)
		defer func() { _ = ws2.Close() }()

		sendRunnerEventFrame(t, ws2, 3, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"seq3"}`),
		})
		ack3 := waitForFrameType(t, frames2, MsgServerAck)
		var ack3P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3.Payload, &ack3P))
		assert.Empty(t, ack3P.Error)
		assert.Equal(t, int64(3), ack3P.AckSeq)

		sendRunnerEventFrame(t, ws2, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"done"}`),
		})
		ack4 := waitForFrameType(t, frames2, MsgServerAck)
		var ack4P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4.Payload, &ack4P))
		assert.Empty(t, ack4P.Error)
		assert.Equal(t, int64(4), ack4P.AckSeq)

		finalRun, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, finalRun.Status)
	})

	t.Run("Major5_clustered_offline_empty_owner_refuses_queued_and_allows_provisioning_only", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Clustered Offline Guard",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, runQueued, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "dispatched pre-run-started",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		// Save a pending approval on runQueued (simulating waiting_approval / active approval)
		// AND a separate provisioning_environment run on the same thread.
		pendingReq, err := memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: runQueued.Id, AgentThreadId: thread.Id,
			NativeRequestId: "nat_offline_guard", Kind: model.AgentRuntimeRequestKindApproval,
			Status: model.AgentRuntimeRequestStatusPending, Payload: json.RawMessage(`{"name":"bash"}`),
		})
		require.NoError(t, err)
		provPostID := model.NewId()
		host.mu.Lock()
		host.posts[provPostID] = &model.Post{Id: provPostID, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
		host.mu.Unlock()
		runProv, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusProvisioningEnvironment, TriggerPostId: model.NewId(), ResponsePostId: provPostID,
		})
		require.NoError(t, err)

		// Pod A disconnects and clears ConnectedNodeId (Pod B has no socket and ConnectedNodeId == "").
		_ = wsA.Close()
		require.NoError(t, memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusDegraded, "", model.GetMillis()))
		require.False(t, orchB.Gateway().IsConnected(env.Id))

		// Thread-wide InterruptThread, ArchiveThread, DeleteThread, and single-run
		// InterruptByResponsePost on Pod B MUST refuse queued/running/waiting runs with
		// ErrRunnerNotConnected and leave run, pending approval, and thread state untouched!
		assert.ErrorIs(t, orchB.InterruptByResponsePost(rctx, runQueued.ResponsePostId), ErrRunnerNotConnected)
		_, archErr := orchB.ArchiveThread(rctx, thread.Id)
		assert.ErrorIs(t, archErr, ErrRunnerNotConnected)
		assert.ErrorIs(t, orchB.DeleteThread(rctx, thread.Id), ErrRunnerNotConnected)

		stillQueued, err := memStore.GetRun(rctx, runQueued.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status)
		stillProv, err := memStore.GetRun(rctx, runProv.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusProvisioningEnvironment, stillProv.Status,
			"failed ArchiveThread/DeleteThread must not half-cancel sibling provisioning runs")
		stillReq, err := memStore.GetRuntimeRequest(rctx, pendingReq.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillReq.Status)
		stillThread, err := memStore.GetThread(rctx, thread.Id)
		require.NoError(t, err)
		assert.Zero(t, stillThread.ArchivedAt, "failed ArchiveThread must not mutate ArchivedAt")
		assert.Zero(t, stillThread.DeleteAt, "failed DeleteThread must not mutate DeleteAt")

		// Contrast: provisioning_environment cancels cleanly offline!
		require.NoError(t, orchB.InterruptByResponsePost(rctx, runProv.ResponsePostId))
		cancelledProv, err := memStore.GetRun(rctx, runProv.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, cancelledProv.Status)

		// Thread-wide InterruptThread still refuses runQueued with ErrRunnerNotConnected!
		assert.ErrorIs(t, orchB.InterruptThread(rctx, thread.Id, "user_stopped"), ErrRunnerNotConnected)
	})

	t.Run("Major6_overlapping_orphan_repairs_never_resurrect_live_projector_snapshot", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		flakyHost := &failingUpdatePostHost{fakeAppHost: baseHost}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: flakyHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Overlapping Repair",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "overlapping repair",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = ws1.Close()

		// Arm deterministic barrier proving the retry timer callback actually runs and finishes
		// before final assertions (Minor #11)!
		retryDone := make(chan struct{}, 4)
		orch.mu.Lock()
		orch.onOrphanRetryComplete = func(rID string) {
			if rID == run1.Id {
				select {
				case retryDone <- struct{}{}:
				default:
				}
			}
		}
		orch.mu.Unlock()

		// Fail initial post persistence during orphan reconciliation so an in-memory retry timer is armed.
		flakyHost.failAllUpdates.Store(true)
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()

		// Wait until BOTH the durable pending marker is persisted AND the retry timer is armed
		// before clearing failAllUpdates so the initial post write cannot race ahead and skip
		// scheduling the retry timer.
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			if gErr != nil || r == nil || r.Status != model.AgentRunStatusInterrupted || !r.PostRepairPending {
				return false
			}
			orch.mu.Lock()
			_, armed := orch.drainTimers["orphan_post:"+run1.Id]
			orch.mu.Unlock()
			return armed
		}, 2*time.Second, 15*time.Millisecond)

		// Even before repair succeeds, no stale live snapshot may exist for the terminal run!
		_, snapBefore := orch.GetRunStreamSnapshot(run1.Id)
		assert.False(t, snapBefore, "terminal orphan run must not expose a live projector snapshot during retry window")

		// Now allow post updates and race repairPendingOrphanPosts concurrently with the armed retry timer!
		flakyHost.failAllUpdates.Store(false)
		var wg sync.WaitGroup
		for range 3 {
			wg.Go(func() {
				orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
			})
		}
		wg.Wait()

		// Deterministically wait for the retry timer callback to execute and exit!
		select {
		case <-retryDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for orphan retry timer callback to run and finish")
		}

		// Verify terminal state + zero resurrected live stream after BOTH sweep and retry timer finished!
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run1.Id)
			post, pErr := baseHost.GetPost(rctx, run1.ResponsePostId)
			return gErr == nil && r != nil && r.ErrorCode == "runner_disconnected" &&
				pErr == nil && post != nil && post.GetProp("harness_status") == "interrupted"
		}, 2*time.Second, 15*time.Millisecond)

		_, snapLocal := orch.Projector().GetRunStreamSnapshot(run1.Id)
		_, snapOrch := orch.GetRunStreamSnapshot(run1.Id)
		assert.False(t, snapLocal, "overlapping orphan repairs must NEVER resurrect a live stream in Projector")
		assert.False(t, snapOrch, "Orchestrator.GetRunStreamSnapshot must return false after overlapping repairs")
	})

	t.Run("Major7_soft_deleted_thread_finalizes_post_and_cursor_pagination_prevents_starvation", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		// Fail UpdateResponsePost for the first 100 failing post IDs to prove batch 2 still repairs 101..105!
		failingPostIDs := make(map[string]bool)
		var failMu sync.Mutex
		selectiveHost := &selectiveFailPostHost{
			fakeAppHost: baseHost,
			shouldFail: func(postID string) bool {
				failMu.Lock()
				defer failMu.Unlock()
				return failingPostIDs[postID]
			},
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: selectiveHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Pagination & SoftDelete",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// (7a) Soft-deleted thread whose response post STILL exists with newer persisted text AND a
		// stale non-empty local projector stream buffer (Major #8): repair MUST preserve persisted text!
		deletedThread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		delPostID := model.NewId()
		baseHost.mu.Lock()
		baseHost.posts[delPostID] = &model.Post{
			Id: delPostID, ChannelId: deletedThread.ChannelId, UserId: deletedThread.BotUserId,
			Message: "authoritative deleted-thread persisted text",
			Props:   model.StringInterface{"harness_status": "running"},
		}
		baseHost.mu.Unlock()
		delRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: deletedThread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
			ResponsePostId: delPostID, CompletedAt: 1000,
		})
		require.NoError(t, err)
		orch.Projector().HandleTextDelta(rctx, RunProjectionMeta{
			RunID: delRun.Id, ThreadID: deletedThread.Id, OwnerUserID: ownerID, ResponsePostID: delPostID,
		}, "stale deleted-thread local buffer")
		require.NoError(t, memStore.DeleteThread(rctx, deletedThread.Id, model.GetMillis()))

		// (7b) Create 100 persistently failing oldest runs + 5 healthy newer runs (runs 101..105).
		liveThread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		for i := range 100 {
			pid := model.NewId()
			failMu.Lock()
			failingPostIDs[pid] = true
			failMu.Unlock()
			baseHost.mu.Lock()
			baseHost.posts[pid] = &model.Post{Id: pid, ChannelId: liveThread.ChannelId, UserId: liveThread.BotUserId}
			baseHost.mu.Unlock()
			_, err = memStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: liveThread.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
				ResponsePostId: pid, CompletedAt: int64(2000 + i),
			})
			require.NoError(t, err)
		}
		healthyRunIDs := make([]string, 0, 5)
		healthyPostIDs := make([]string, 0, 5)
		for i := range 5 {
			pid := model.NewId()
			baseHost.mu.Lock()
			baseHost.posts[pid] = &model.Post{Id: pid, ChannelId: liveThread.ChannelId, UserId: liveThread.BotUserId}
			baseHost.mu.Unlock()
			r, sErr := memStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: liveThread.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
				ResponsePostId: pid, CompletedAt: int64(5000 + i),
			})
			require.NoError(t, sErr)
			healthyRunIDs = append(healthyRunIDs, r.Id)
			healthyPostIDs = append(healthyPostIDs, pid)
		}

		// (7c) Live thread whose response post was permanently deleted MUST clear its marker cleanly,
		// AND a peer holding an older local stream MUST preserve authoritative persisted post text!
		missingPostRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: liveThread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
			ResponsePostId: model.NewId(), CompletedAt: 4000,
		})
		require.NoError(t, err)
		preservedPostID := model.NewId()
		baseHost.mu.Lock()
		baseHost.posts[preservedPostID] = &model.Post{
			Id: preservedPostID, ChannelId: liveThread.ChannelId, UserId: liveThread.BotUserId,
			Message: "authoritative newer persisted text",
			Props:   model.StringInterface{"harness_status": "running"},
		}
		baseHost.mu.Unlock()
		preservedRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: liveThread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
			ResponsePostId: preservedPostID, CompletedAt: 4500,
		})
		require.NoError(t, err)
		// Seed a stale local projector stream with older text on orch -> repair MUST NOT overwrite!
		orch.Projector().HandleTextDelta(rctx, RunProjectionMeta{
			RunID: preservedRun.Id, ThreadID: liveThread.Id, OwnerUserID: ownerID, ResponsePostID: preservedPostID,
		}, "stale older local stream")

		// One single repairPendingOrphanPosts sweep MUST finalize delRun's post, clear missingPostRun's
		// marker, preserve preservedRun's authoritative text, AND paginate past all 100 failing runs!
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))

		missingRunAfter, err := memStore.GetRun(rctx, missingPostRun.Id)
		require.NoError(t, err)
		assert.Equal(t, "runner_disconnected", missingRunAfter.ErrorCode,
			"permanently missing response post on a live thread must clear its durable repair marker")
		preservedPostAfter, err := baseHost.GetPost(rctx, preservedPostID)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", preservedPostAfter.GetProp("harness_status"))
		assert.Equal(t, "authoritative newer persisted text", preservedPostAfter.Message,
			"background repair must preserve authoritative persisted post text instead of overwriting with stale local stream")

		delPostAfter, err := baseHost.GetPost(rctx, delPostID)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", delPostAfter.GetProp("harness_status"),
			"soft-deleted thread's existing response post must be finalized before clearing durable marker")
		assert.Equal(t, "authoritative deleted-thread persisted text", delPostAfter.Message,
			"soft-deleted thread repair must preserve newer persisted post text verbatim over stale local stream")
		_, delSnap := orch.Projector().GetRunStreamSnapshot(delRun.Id)
		assert.False(t, delSnap, "soft-deleted thread repair must drop any stale local projector stream")
		delRunAfter, err := memStore.GetRun(rctx, delRun.Id)
		require.NoError(t, err)
		assert.Equal(t, "runner_disconnected", delRunAfter.ErrorCode)

		for i, runID := range healthyRunIDs {
			rAfter, gErr := memStore.GetRun(rctx, runID)
			require.NoError(t, gErr)
			assert.Equal(t, "runner_disconnected", rAfter.ErrorCode,
				"100 persistently failing oldest runs must NOT starve repair of later run %d", i)
			pAfter, pErr := baseHost.GetPost(rctx, healthyPostIDs[i])
			require.NoError(t, pErr)
			assert.Equal(t, "interrupted", pAfter.GetProp("harness_status"))
		}
	})

	t.Run("Minor9_env_mutex_blocks_same_pod_registerConn_until_orphan_sql_completes", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Minor9 Mutex Serialization",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "minor9 mutex",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = ws1.Close()

		// Pause ws2 INSIDE InterruptRunIfEnvNodeMatches (while WithCurrentConnGen holds envMutex!).
		inOrphanSQL := make(chan struct{})
		releaseOrphanSQL := make(chan struct{})
		var enteredOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onBeforeInterruptOrphan = func(rID, eID, _ string) {
			if rID == run1.Id && eID == env.Id && enteredOnce.CompareAndSwap(false, true) {
				close(inOrphanSQL)
				<-releaseOrphanSQL
			}
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseOrphanSQL:
			default:
				close(releaseOrphanSQL)
			}
		})

		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()
		select {
		case <-inOrphanSQL:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for InterruptRunIfEnvNodeMatches barrier")
		}
		gen2 := orch.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, gen2)

		// Start a same-pod replacement connection ws3 while ws2 holds envMutex inside orphan SQL!
		ws3Done := make(chan *websocket.Conn, 1)
		go func() {
			ws3, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
				{RunID: run1.Id, LastSeq: 1, LastAckedSeq: 1},
			}, true)
			ws3Done <- ws3
		}()

		// Give ws3's HTTP upgrade/registerConn a moment to reach envMutex and assert it stays
		// strictly blocked (CurrentConnGen remains gen2) until releaseOrphanSQL unblocks ws2!
		select {
		case ws3Early := <-ws3Done:
			_ = ws3Early.Close()
			t.Fatal("same-pod replacement registerConn completed while older hello held envMutex in orphan SQL")
		case <-time.After(75 * time.Millisecond):
		}
		assert.Equal(t, gen2, orch.Gateway().CurrentConnGen(env.Id),
			"same-pod replacement must remain blocked on envMutex until fenced orphan SQL returns")

		close(releaseOrphanSQL)
		ws3 := <-ws3Done
		defer func() { _ = ws3.Close() }()
		assert.Greater(t, orch.Gateway().CurrentConnGen(env.Id), gen2,
			"replacement connection must register cleanly after orphan SQL releases envMutex")
	})
}

type selectiveFailPostHost struct {
	*fakeAppHost
	shouldFail func(postID string) bool
}

func (h *selectiveFailPostHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, notify bool) error {
	if h.shouldFail != nil && h.shouldFail(postID) {
		return errors.New("persistent post update failure")
	}
	return h.fakeAppHost.UpdateResponsePost(rctx, postID, message, props, notify)
}

func (h *selectiveFailPostHost) UpdateResponsePostIfUnmodified(rctx request.CTX, postID string, expectedUpdateAt int64, message string, props model.StringInterface, notify bool) error {
	if h.shouldFail != nil && h.shouldFail(postID) {
		return errors.New("persistent post update failure")
	}
	return h.fakeAppHost.UpdateResponsePostIfUnmodified(rctx, postID, expectedUpdateAt, message, props, notify)
}

type hookedPostHost struct {
	*fakeAppHost
	mu             sync.Mutex
	onGetPost      func(postID string) error
	onAfterGetPost func(post *model.Post) error
	onUpdatePost   func(postID string, message string, props model.StringInterface) error
	conflictCount  atomic.Int32
}

func (h *hookedPostHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	h.mu.Lock()
	fn := h.onGetPost
	afterFn := h.onAfterGetPost
	h.mu.Unlock()
	if fn != nil {
		if err := fn(postID); err != nil {
			return nil, err
		}
	}
	post, err := h.fakeAppHost.GetPost(rctx, postID)
	if err == nil && afterFn != nil {
		if afterErr := afterFn(post); afterErr != nil {
			return nil, afterErr
		}
	}
	return post, err
}

func (h *hookedPostHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, notify bool) error {
	h.mu.Lock()
	fn := h.onUpdatePost
	h.mu.Unlock()
	if fn != nil {
		if err := fn(postID, message, props); err != nil {
			return err
		}
	}
	return h.fakeAppHost.UpdateResponsePost(rctx, postID, message, props, notify)
}

func (h *hookedPostHost) UpdateResponsePostIfUnmodified(rctx request.CTX, postID string, expectedUpdateAt int64, message string, props model.StringInterface, notify bool) error {
	h.mu.Lock()
	fn := h.onUpdatePost
	h.mu.Unlock()
	if fn != nil {
		if err := fn(postID, message, props); err != nil {
			return err
		}
	}
	err := h.fakeAppHost.UpdateResponsePostIfUnmodified(rctx, postID, expectedUpdateAt, message, props, notify)
	if errors.Is(err, ErrPostUpdateConflict) {
		h.conflictCount.Add(1)
	}
	return err
}

// TestCrossPod_Round7CodexFindings covers all 12 surgical findings from Codex Re-check v8:
//   - Major #1: delivery fence tx budget headroom aborts before deliverFn on tight context
//   - Major #2: orchestrator-wide monotonic nextReplaySeq prevents version-1 ABA on delete/re-add
//   - Major #3: transient store error below GetRun/GetThread preamble in EventRequestExpired closes 1013
//   - Major #5: remote-owned ArchiveThread & DeleteThread route cleanly to owning peer
//   - Major #6: transient post failure during clustered provisioning_environment offline cancel recovers cleanly
//   - Major #7a: orphan repair never exposes a bogus running projector snapshot during post I/O
//   - Major #7b: peer sweep winning marker-clear CAS prevents duplicate terminal WS events
//   - Minor #9: mixed pending siblings (approval + user_input) preserve waiting_approval in snapshot & DB
//   - Minor #10: bounded repair sweep advances persisted keyset cursor across sweeps and wraps cleanly
//   - Minor #12: retry timer reschedules on transient GetPost error instead of overwriting with empty text
func TestCrossPod_Round7CodexFindings(t *testing.T) {
	t.Run("Major1_delivery_fence_tx_budget_aborts_before_deliverFn", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: model.NewId(), Name: "Tight Budget",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: "h", WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: env.OwnerUserId, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		claimToken := model.NewId()
		req, err := memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: model.NewId(), AgentThreadId: thread.Id,
			NativeRequestId: "nat_tight", Kind: model.AgentRuntimeRequestKindApproval,
			Status: model.AgentRuntimeRequestStatusPending, Payload: json.RawMessage(`{}`),
		})
		require.NoError(t, err)
		claimed, err := memStore.ResolveRuntimeRequestIfEnvNodeMatches(
			rctx, req.Id, env.Id, "pod-a", true,
			model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`), claimToken, model.GetMillis(),
		)
		require.NoError(t, err)
		require.True(t, claimed)

		tightCtx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		defer cancel()
		deliverCalled := false
		res, err := memStore.ConfirmRuntimeRequestDeliveryFenced(
			rctx.WithContext(tightCtx),
			model.ConfirmRuntimeRequestDeliveryOptions{
				EnvID:              env.Id,
				ExpectedNodeID:     "pod-a",
				RequireNodeMatch:   true,
				RequestID:          req.Id,
				ExpectedStatus:     model.AgentRuntimeRequestStatusApproved,
				ExpectedClaimToken: claimToken,
			},
			func(_ context.Context) error {
				deliverCalled = true
				return nil
			},
		)
		assert.ErrorIs(t, err, context.DeadlineExceeded)
		assert.True(t, res == nil || !res.Confirmed)
		assert.False(t, deliverCalled, "ConfirmRuntimeRequestDeliveryFenced must abort BEFORE deliverFn when headroom < 250ms")
	})

	t.Run("Major2_replay_version_monotonic_counter_prevents_v1_ABA", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M2 ABA",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "ABA replay version",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Step 1: Arm initial version v1, start old scan that snapshots v1 and pauses inside ListRequestsByRun.
		orch.markPendingReplayRetry(run.Id)
		v1 := orch.currentPendingReplayVersion(run.Id)
		require.NotZero(t, v1)

		oldScanPaused := make(chan struct{})
		releaseOldScan := make(chan struct{})
		var pauseOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onListRequestsByRun = func(rID string) error {
			if rID == run.Id {
				pauseOnce.Do(func() {
					close(oldScanPaused)
					<-releaseOldScan
				})
			}
			return nil
		}
		hookStore.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseOldScan:
			default:
				close(releaseOldScan)
			}
		})

		connGen := orch.Gateway().CurrentConnGen(env.Id)
		oldScanDone := make(chan struct{})
		go func() {
			defer close(oldScanDone)
			orch.replayUndeliveredRequestsForRun(store.RequestContextWithMaster(rctx), env.Id, connGen, thread, run)
		}()
		select {
		case <-oldScanPaused:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for old scan to pause inside ListRequestsByRun")
		}

		// Step 2: Newer scan arms v2 and clears pendingReplayVersion[run.Id] (deleting the map key).
		orch.markPendingReplayRetry(run.Id)
		v2 := orch.currentPendingReplayVersion(run.Id)
		require.Greater(t, v2, v1)
		orch.clearPendingReplayRetryIfUnchanged(run.Id, v2)
		require.Zero(t, orch.currentPendingReplayVersion(run.Id), "map key was deleted by newer scan")

		// Step 3: Interactive delivery failure arms v3 — thanks to nextReplaySeq, v3 > v2 > v1 (NEVER reuses v1!).
		orch.markPendingReplayRetry(run.Id)
		v3 := orch.currentPendingReplayVersion(run.Id)
		require.Greater(t, v3, v2, "re-arming after delete must allocate a strictly higher monotonic version (never ABA v1)")

		// Step 4: Old scan unblocks and finishes cleanly with its snapshotted v1 -> MUST NOT delete v3!
		close(releaseOldScan)
		<-oldScanDone
		assert.Equal(t, v3, orch.currentPendingReplayVersion(run.Id),
			"paused older scan completing with v1 must NEVER delete newer retry version v3")
	})

	t.Run("Major3_transient_store_failure_below_preamble_in_request_expired_closes_1013", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M3 RequestExpired 1013",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1, closeErr1 := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws1.Close() }()
		thread, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "expired below preamble",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_1013","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		// Inject a transient store failure INSIDE EventRequestExpired (below GetRun/GetThread preamble!).
		var injected atomic.Bool
		hookStore.mu.Lock()
		hookStore.onExpireRuntimeRequestReconcile = func(rID, _, _ string) error {
			if rID == run1.Id && injected.CompareAndSwap(false, true) {
				return errors.New("postgres read timeout during expire runtime request")
			}
			return nil
		}
		hookStore.mu.Unlock()

		// Pipeline seq 3 (request.expired) + seq 4 (run.completed) on the same socket.
		sendRunnerEventFrame(t, ws1, 3, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_1013"}`),
		})
		sendRunnerEventFrame(t, ws1, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"final_text":"replayed after 1013"}`),
		})

		deadline := time.After(3 * time.Second)
	drainExp:
		for {
			select {
			case envFrame, ok := <-frames1:
				if !ok {
					break drainExp
				}
				if envFrame.Type == MsgServerAck {
					var ack ServerAckPayload
					require.NoError(t, json.Unmarshal(envFrame.Payload, &ack))
					assert.Equal(t, int64(0), ack.AckSeq, "pipelined seq 4 must never receive a positive ACK")
				}
			case <-deadline:
				t.Fatal("timed out waiting for ws1 to close with 1013")
			}
		}
		select {
		case cErr := <-closeErr1:
			assert.True(t, websocket.IsCloseError(cErr, websocket.CloseTryAgainLater),
				"transient ListRequestsByRun inside EventRequestExpired must close socket with RFC 6455 1013, got: %v", cErr)
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for RFC 6455 1013 close after transient EventRequestExpired store error")
		}

		midRun, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.False(t, midRun.Status.IsTerminal(), "run must stay active until clean ordered replay")

		// Reconnect and replay seq 3 + seq 4 cleanly -> both ACK and run completes!
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 4, LastAckedSeq: 2},
		}, true)
		defer func() { _ = ws2.Close() }()
		sendRunnerEventFrame(t, ws2, 3, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_1013"}`),
		})
		ack3Frame := waitForFrameType(t, frames2, MsgServerAck)
		var ack3 ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3Frame.Payload, &ack3))
		assert.Equal(t, int64(3), ack3.AckSeq)
		assert.Empty(t, ack3.Error)

		sendRunnerEventFrame(t, ws2, 4, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"final_text":"replayed after 1013"}`),
		})
		ack4Frame := waitForFrameType(t, frames2, MsgServerAck)
		var ack4 ServerAckPayload
		require.NoError(t, json.Unmarshal(ack4Frame.Payload, &ack4))
		assert.Equal(t, int64(4), ack4.AckSeq)
		assert.Empty(t, ack4.Error)

		doneRun, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, doneRun.Status)
	})

	t.Run("Major5_remote_archive_and_delete_thread_route_to_owning_peer", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Remote Archive/Delete",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		// Thread 1: remote ArchiveThread from Pod B while Pod A owns active running turn.
		thArchive, runArchive, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "archive remote",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thArchive.Id, RunID: runArchive.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		archived, err := orchB.ArchiveThread(rctx, thArchive.Id)
		require.NoError(t, err)
		assert.NotZero(t, archived.ArchivedAt)
		intArchive := waitForFrameType(t, framesA, MsgServerInterruptTurn)
		var intArchPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intArchive.Payload, &intArchPayload))
		assert.Equal(t, runArchive.Id, intArchPayload.RunID)
		assert.Equal(t, "thread_archived", intArchPayload.Reason)

		// Thread 2: remote DeleteThread from Pod B while Pod A owns active running turn.
		thDelete, runDelete, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "delete remote",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thDelete.Id, RunID: runDelete.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		require.NoError(t, orchB.DeleteThread(rctx, thDelete.Id))
		intDelete := waitForFrameType(t, framesA, MsgServerInterruptTurn)
		var intDelPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intDelete.Payload, &intDelPayload))
		assert.Equal(t, runDelete.Id, intDelPayload.RunID)
		assert.Equal(t, "thread_deleted", intDelPayload.Reason)
		_, gErr := memStore.GetThread(rctx, thDelete.Id)
		assert.Error(t, gErr, "deleted thread must be soft-deleted in store")
	})

	t.Run("Major6_transient_post_failure_during_clustered_provisioning_offline_cancel_recovers", func(t *testing.T) {
		memStore, baseHost, _, _, _, orchA, _, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M6 Provisioning Offline Cancel",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			ConnectedNodeId: "", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		postID := model.NewId()
		baseHost.mu.Lock()
		baseHost.posts[postID] = &model.Post{
			Id: postID, ChannelId: thread.ChannelId, UserId: thread.BotUserId,
			Message: "provisioning placeholder", Props: model.StringInterface{"harness_status": "provisioning_environment"},
		}
		baseHost.mu.Unlock()
		runProv, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusProvisioningEnvironment, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		// Inject transient post update failure -> commits interrupted WITH durable post-repair
		// marker, creates zero live projector stream, emits zero WS cancel yet, and schedules
		// automatic retry recovery WITHOUT requiring a second stop call (Major #5)!
		baseHost.pub.Reset()
		baseHost.mu.Lock()
		baseHost.updatePostErr = errors.New("transient post DB write failure")
		baseHost.mu.Unlock()
		require.NoError(t, orchA.InterruptByResponsePost(rctx, runProv.ResponsePostId))

		pendingRun, err := memStore.GetRun(rctx, runProv.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, pendingRun.Status)
		assert.True(t, pendingRun.PostRepairPending,
			"local offline cancel must persist durable repair marker when post update fails")
		assert.Equal(t, "user_stopped", pendingRun.ErrorCode)
		_, liveSnap := orchA.Projector().GetRunStreamSnapshot(runProv.Id)
		assert.False(t, liveSnap, "failed local offline cancel must not create a live projector stream")
		for _, ev := range baseHost.pub.Events() {
			assert.NotEqual(t, "cancel", ev.Event.GetData()["control"])
		}

		// Clear transient post failure -> retry timer / sweep recovers AUTOMATICALLY without a
		// second stop call, finalizes post, clears marker to user_stopped, and emits 1 WS cancel!
		baseHost.mu.Lock()
		baseHost.updatePostErr = nil
		baseHost.mu.Unlock()
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, runProv.Id)
			return gErr == nil && r != nil && !r.PostRepairPending && r.ErrorCode == "user_stopped"
		}, 3*time.Second, 15*time.Millisecond)

		finalPost, err := baseHost.GetPost(rctx, postID)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", finalPost.GetProp("harness_status"))
		assert.Equal(t, "provisioning placeholder", finalPost.Message)
		cancelCount := 0
		for _, ev := range baseHost.pub.Events() {
			if ev.Event.GetData()["control"] == "cancel" && ev.Event.GetData()["post_id"] == postID {
				cancelCount++
			}
		}
		assert.Equal(t, 1, cancelCount, "strictly ONE WS cancel event emitted on winning marker-clear CAS")
	})

	t.Run("Major7a_orphan_repair_never_exposes_running_snapshot_during_post_io", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		postHost := &hookedPostHost{fakeAppHost: baseHost}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: postHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M7a No Running Snapshot",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		postID := model.NewId()
		baseHost.mu.Lock()
		baseHost.posts[postID] = &model.Post{
			Id: postID, ChannelId: thread.ChannelId, UserId: thread.BotUserId,
			Message: "partial answer before crash", Props: model.StringInterface{"harness_status": "running"},
		}
		baseHost.mu.Unlock()
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
			ResponsePostId: postID, CompletedAt: 1000,
		})
		require.NoError(t, err)

		inUpdatePost := make(chan struct{})
		releaseUpdatePost := make(chan struct{})
		var pauseOnce sync.Once
		postHost.mu.Lock()
		postHost.onUpdatePost = func(pID string, _ string, _ model.StringInterface) error {
			if pID == postID {
				pauseOnce.Do(func() {
					close(inUpdatePost)
					<-releaseUpdatePost
				})
			}
			return nil
		}
		postHost.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseUpdatePost:
			default:
				close(releaseUpdatePost)
			}
		})

		sweepDone := make(chan struct{})
		go func() {
			defer close(sweepDone)
			orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		}()

		select {
		case <-inUpdatePost:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for repair to pause mid-UpdateResponsePost")
		}

		// While repair is paused mid-UpdateResponsePost, concurrent snapshot reads MUST NOT see a
		// bogus default-running stream!
		_, snapProj := orch.Projector().GetRunStreamSnapshot(run.Id)
		_, snapOrch := orch.GetRunStreamSnapshot(run.Id)
		assert.False(t, snapProj, "orphan repair must NEVER insert a live running stream into Projector during post I/O")
		assert.False(t, snapOrch, "Orchestrator.GetRunStreamSnapshot must return false while repair is in post I/O")

		close(releaseUpdatePost)
		<-sweepDone
		postAfter, err := baseHost.GetPost(rctx, postID)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", postAfter.GetProp("harness_status"))
		assert.Equal(t, "partial answer before crash", postAfter.Message)
	})

	t.Run("Major7b_peer_sweep_winning_marker_cas_prevents_duplicate_terminal_ws_event", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchA.Shutdown)
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
		})
		t.Cleanup(orchB.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M7b Single Terminal WS",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "single ws terminal",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		_ = ws1.Close()

		// Pause orchA's reconcileOrphanedRun right BEFORE FinalizeOrphanPostPersisted and arm a
		// deterministic completion channel signaled after Pod A finishes its losing CAS +
		// publication check (Minor #8 — no time.Sleep)!
		beforeClear := make(chan struct{})
		releaseClear := make(chan struct{})
		podAReconcileDone := make(chan struct{})
		var pauseOnce, doneOnce sync.Once
		hookStore.mu.Lock()
		hookStore.onBeforeFinalizeOrphanPost = func(rID string) {
			if rID == run1.Id {
				pauseOnce.Do(func() {
					close(beforeClear)
					<-releaseClear
				})
			}
		}
		hookStore.mu.Unlock()
		orchA.mu.Lock()
		orchA.onOrphanReconcileComplete = func(nodeID, rID string) {
			if nodeID == "pod-a" && rID == run1.Id {
				doneOnce.Do(func() { close(podAReconcileDone) })
			}
		}
		orchA.mu.Unlock()
		t.Cleanup(func() {
			select {
			case <-releaseClear:
			default:
				close(releaseClear)
			}
		})

		host.pub.Reset()
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()

		select {
		case <-beforeClear:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for reconcileOrphanedRun to reach FinalizeOrphanPostPersisted")
		}

		// Peer pod B runs repairPendingOrphanPosts and wins the FinalizeOrphanPostPersisted CAS!
		orchB.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))

		// Release pod A's reconcileOrphanedRun -> wait deterministically for pod A to complete its
		// losing CAS + publication check before asserting strictly 1 terminal WS cancel event!
		close(releaseClear)
		select {
		case <-podAReconcileDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod A reconcileOrphanedRun to finish after losing CAS")
		}
		r, gErr := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, gErr)
		assert.Equal(t, "runner_disconnected", r.ErrorCode)

		cancelCount := 0
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["control"] == "cancel" && ev.Event.GetData()["post_id"] == run1.ResponsePostId {
				cancelCount++
			}
		}
		assert.Equal(t, 1, cancelCount, "strictly ONE terminal WS cancel event may be published when peer sweep wins marker CAS")
	})

	t.Run("Minor9_mixed_siblings_preserve_remaining_waiting_status_in_snapshot_and_db", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Minor9 Mixed Siblings",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "mixed sibling kinds",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Open approval FIRST, then user_input SECOND (so run transitions waiting_approval -> waiting_input).
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_sib_approval","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_sib_input","kind":"user_input","payload":{"prompt":"choose"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Now expire the user_input request while the approval sibling remains pending!
		sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_sib_input"}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// BOTH live projector snapshot AND Postgres AgentRun row MUST report waiting_approval!
		snap, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok, "live stream snapshot must remain active while approval sibling is pending")
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snap.Status,
			"live projector snapshot must switch from waiting_input to remaining sibling's waiting_approval")

		dbRun, err := memStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, dbRun.Status,
			"persisted AgentRun row must update to remaining sibling's waiting_approval")
	})

	t.Run("Minor10_bounded_repair_sweep_advances_persisted_cursor_and_wraps_around", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		failingPostIDs := make(map[string]bool)
		selectiveHost := &selectiveFailPostHost{
			fakeAppHost: baseHost,
			shouldFail:  func(postID string) bool { return failingPostIDs[postID] },
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: selectiveHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)
		// Configure a tiny bounded sweep (1 batch of 2 rows per invocation) to exercise cursor
		// persistence across sweeps and clean wrap-around at end-of-set.
		orch.mu.Lock()
		orch.orphanRepairMaxBatches = 1
		orch.orphanRepairBatchSize = 2
		orch.mu.Unlock()

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Minor10 Persisted Cursor",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)

		// Create 3 persistently failing head runs + 2 healthy tail runs (5 total > 1*2 per-sweep cap).
		runIDs := make([]string, 5)
		postIDs := make([]string, 5)
		for i := range 5 {
			pid := model.NewId()
			postIDs[i] = pid
			if i < 3 {
				failingPostIDs[pid] = true
			}
			baseHost.mu.Lock()
			baseHost.posts[pid] = &model.Post{Id: pid, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
			baseHost.mu.Unlock()
			r, sErr := memStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
				ResponsePostId: pid, CompletedAt: int64(1000 + i),
			})
			require.NoError(t, sErr)
			runIDs[i] = r.Id
		}

		// Sweep 1: visits failing runs [0, 1], hits batch cap, persists cursor at run 1.
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		orch.mu.Lock()
		assert.Equal(t, int64(1001), orch.orphanRepairCursorCompletedAt)
		assert.Equal(t, runIDs[1], orch.orphanRepairCursorID)
		orch.mu.Unlock()
		r3, _ := memStore.GetRun(rctx, runIDs[3])
		assert.True(t, r3.PostRepairPending, "healthy run 3 not reached on sweep 1")

		// Sweep 2: advances past failing run 2 and repairs healthy run 3!
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		r3After, _ := memStore.GetRun(rctx, runIDs[3])
		assert.False(t, r3After.PostRepairPending)
		assert.Equal(t, "runner_disconnected", r3After.ErrorCode, "sweep 2 must advance cursor past failing rows and repair run 3")
		r4Before, _ := memStore.GetRun(rctx, runIDs[4])
		assert.True(t, r4Before.PostRepairPending)

		// Sweep 3: visits run 4 (repairs it!), sees len < batchSize -> wraps cursor back to (0, "")!
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		r4After, _ := memStore.GetRun(rctx, runIDs[4])
		assert.False(t, r4After.PostRepairPending)
		assert.Equal(t, "runner_disconnected", r4After.ErrorCode, "sweep 3 must repair tail run 4")
		orch.mu.Lock()
		assert.Zero(t, orch.orphanRepairCursorCompletedAt, "cursor must wrap around to 0 at end of result set")
		assert.Empty(t, orch.orphanRepairCursorID, "cursor ID must wrap around to empty at end of result set")
		orch.mu.Unlock()
	})

	t.Run("Minor12_retry_timer_transient_get_post_reschedules_and_preserves_message", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		postHost := &hookedPostHost{fakeAppHost: baseHost}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: postHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "Minor12 Retry GetPost",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		postID := model.NewId()
		baseHost.mu.Lock()
		baseHost.posts[postID] = &model.Post{
			Id: postID, ChannelId: thread.ChannelId, UserId: thread.BotUserId,
			Message: "preserved message across transient GetPost",
			Props:   model.StringInterface{"harness_status": "running"},
		}
		baseHost.mu.Unlock()
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: orphanPostPendingErrorCode,
			ResponsePostId: postID, CompletedAt: 1000,
		})
		require.NoError(t, err)

		// Fail the first 2 GetPost calls with a transient DB error -> retry timer MUST reschedule
		// (NEVER call UpdateResponsePost with empty text!) and then succeed preserving message!
		var getAttempts atomic.Int32
		postHost.mu.Lock()
		postHost.onGetPost = func(pID string) error {
			if pID == postID && getAttempts.Add(1) <= 2 {
				return errors.New("transient postgres GetPost error")
			}
			return nil
		}
		postHost.mu.Unlock()

		meta := RunProjectionMeta{
			RunID: run.Id, ThreadID: thread.Id, OwnerUserID: ownerID, ResponsePostID: postID,
		}
		orch.scheduleOrphanPostFinalizeRetry(env.Id, thread, run, meta, sanitizeRunErrorMessage("runner_disconnected"), 10*time.Millisecond)

		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, run.Id)
			return gErr == nil && r != nil && !r.PostRepairPending && r.ErrorCode == "runner_disconnected"
		}, 3*time.Second, 15*time.Millisecond)

		assert.GreaterOrEqual(t, getAttempts.Load(), int32(3), "retry timer must have rescheduled past the 2 transient GetPost failures")
		postAfter, err := baseHost.GetPost(rctx, postID)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", postAfter.GetProp("harness_status"))
		assert.Equal(t, "preserved message across transient GetPost", postAfter.Message,
			"retry timer must preserve original post message instead of overwriting with empty text")
	})
}

// TestCrossPod_Round8CodexFindings covers all remaining surgical findings from Codex Re-check v9:
//   - Major #3a: UpdateRunStatus failure in request.opened closes 1013 and reconciles on replay
//   - Major #3b: second ListRequestsByRun and UpdateRunStatus failures in request.expired close 1013
//     and reconcile durable run status on replay even when the request row is already expired
//   - Major #3c: UpdateRunStatus failure in interactive resolution avoids projecting divergent state
//   - Major #4a: expected-status CAS aborts offline provisioning cancel if peer advanced run to running
//   - Major #4b: stop arriving on newly connected owner BEFORE hello completes refuses local queued cancel
//   - Major #6: full 4-op x 4-status offline matrix, local socket close before writePump fails cleanly
//     without expiring approvals or archiving/deleting, and DeleteThread stamps repairable post marker
//   - Major #7: cross-pod peer run admission race between scan and ArchiveThread/DeleteThread triggers
//     bounded retry catching the new run, and SaveRun/StartTurn rejects archived threads
func TestCrossPod_Round8CodexFindings(t *testing.T) {
	t.Run("Major3a_request_opened_update_run_status_failure_closes_1013_and_replays_cleanly", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M3a RequestOpened",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1, closeErr1 := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws1.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "req opened update fail",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		// Fail atomic SaveRuntimeRequestAndReconcileRun once inside EventRequestOpened!
		var failedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onSaveRuntimeRequestAndReconcile = func(req *model.AgentRuntimeRequest) error {
			if req != nil && req.RunId == run.Id && failedOnce.CompareAndSwap(false, true) {
				return errors.New("transient postgres error saving and reconciling waiting_approval")
			}
			return nil
		}
		hookStore.mu.Unlock()

		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_open_fail","kind":"approval","payload":{"name":"bash"}}`),
		})
		for envFrame := range frames1 {
			if envFrame.Type == MsgServerAck {
				var ack ServerAckPayload
				require.NoError(t, json.Unmarshal(envFrame.Payload, &ack))
				assert.Equal(t, int64(0), ack.AckSeq, "request.opened with failed UpdateRunStatus must NOT be positively ACKed")
			}
		}
		select {
		case cErr := <-closeErr1:
			assert.True(t, websocket.IsCloseError(cErr, websocket.CloseTryAgainLater), "expected RFC 6455 1013 close, got: %v", cErr)
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 1013 close on request.opened UpdateRunStatus error")
		}

		// Projector and DB must stay consistent (both still running, not waiting_approval).
		snapMid, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusRunning, snapMid.Status, "projector must not diverge from Postgres when UpdateRunStatus fails")
		dbMid, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, dbMid.Status)

		// Reconnect and replay seq 2 (request row already exists!) -> reconciles BOTH DB and projector!
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run.Id, LastSeq: 2, LastAckedSeq: 1},
		}, true)
		defer func() { _ = ws2.Close() }()
		sendRunnerEventFrame(t, ws2, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_open_fail","kind":"approval","payload":{"name":"bash"}}`),
		})
		ack2 := waitForFrameType(t, frames2, MsgServerAck)
		var ack2P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack2.Payload, &ack2P))
		assert.Empty(t, ack2P.Error)
		assert.Equal(t, int64(2), ack2P.AckSeq)

		dbAfter, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, dbAfter.Status)
		snapAfter, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snapAfter.Status)
	})

	t.Run("Major3b_request_expired_sibling_list_and_status_update_failures_close_1013_and_reconcile_on_replay", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M3b RequestExpired Replay",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1, closeErr1 := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws1.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "req expired replay reconcile",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_replay","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		// Attempt 1: Fail atomic ExpireRuntimeRequestAndReconcileRun -> must close 1013!
		var expCalls atomic.Int32
		hookStore.mu.Lock()
		hookStore.onExpireRuntimeRequestReconcile = func(rID, _, _ string) error {
			if rID == run.Id {
				if expCalls.Add(1) <= 2 {
					return errors.New("transient expire/reconcile store failure")
				}
			}
			return nil
		}
		hookStore.mu.Unlock()

		sendRunnerEventFrame(t, ws1, 3, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_replay"}`),
		})
		for envFrame := range frames1 {
			if envFrame.Type == MsgServerAck {
				var ack ServerAckPayload
				require.NoError(t, json.Unmarshal(envFrame.Payload, &ack))
				assert.Equal(t, int64(0), ack.AckSeq)
			}
		}
		select {
		case cErr := <-closeErr1:
			assert.True(t, websocket.IsCloseError(cErr, websocket.CloseTryAgainLater))
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 1013 close on expire/reconcile store error")
		}

		// Both request and run stayed consistent (atomic rollback on error).
		runAfter1, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfter1.Status)

		// Attempt 2 (reconnect replay of seq 3): second transient failure -> must still close 1013!
		ws2, frames2, closeErr2 := connectMockAuthRunnerWithCloseErr(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run.Id, LastSeq: 3, LastAckedSeq: 2},
		}, true)
		defer func() { _ = ws2.Close() }()
		sendRunnerEventFrame(t, ws2, 3, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_replay"}`),
		})
		for envFrame := range frames2 {
			if envFrame.Type == MsgServerAck {
				var ack ServerAckPayload
				require.NoError(t, json.Unmarshal(envFrame.Payload, &ack))
				assert.Equal(t, int64(0), ack.AckSeq)
			}
		}
		select {
		case cErr := <-closeErr2:
			assert.True(t, websocket.IsCloseError(cErr, websocket.CloseTryAgainLater))
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for 1013 close on retry expire/reconcile error")
		}

		// Attempt 3: clear store failure -> replay of seq 3 reconciles BOTH DB and projector to running!
		hookStore.mu.Lock()
		hookStore.onExpireRuntimeRequestReconcile = nil
		hookStore.mu.Unlock()

		ws3, frames3 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run.Id, LastSeq: 3, LastAckedSeq: 2},
		}, true)
		defer func() { _ = ws3.Close() }()
		sendRunnerEventFrame(t, ws3, 3, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_exp_replay"}`),
		})
		ack3 := waitForFrameType(t, frames3, MsgServerAck)
		var ack3P ServerAckPayload
		require.NoError(t, json.Unmarshal(ack3.Payload, &ack3P))
		assert.Empty(t, ack3P.Error)
		assert.Equal(t, int64(3), ack3P.AckSeq)

		runFinal, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, runFinal.Status, "replay of already-expired request must still reconcile DB run status")
		snapFinal, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusRunning, snapFinal.Status)
	})

	t.Run("Major3c_interactive_resolution_update_run_status_failure_avoids_divergent_projection", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M3c Interactive Status Fail",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "interactive status fail",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_int_status_fail","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Inject atomic confirm/status commit failure during interactive approval!
		hookStore.mu.Lock()
		hookStore.onMarkDelivered = func(id string, _ model.AgentRuntimeRequestStatus, _ string) (bool, bool, error) {
			if id == reqs[0].Id {
				return true, false, errors.New("transient postgres error confirming delivery and updating running")
			}
			return false, false, nil
		}
		hookStore.mu.Unlock()

		_, respErr := orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.Error(t, respErr, "interactive resolution must surface UpdateRunStatus failure")

		// Projector MUST NOT diverge from Postgres (both still waiting_approval)!
		dbRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, dbRun.Status)
		snap, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snap.Status,
			"projector must NOT falsely project running when durable UpdateRunStatus failed")
	})

	t.Run("Major4a_provisioning_offline_cancel_cas_aborts_if_peer_advanced_to_running", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		bus.addNode("pod-b")
		router := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport:             nodeA,
			KeyFn:                 testRouterKey,
			ClusterNameFn:         func() string { return "ha-test" },
			CommandRPCTimeout:     2 * time.Second,
			StreamSnapshotTimeout: 250 * time.Millisecond,
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a", RunnerRouter: router,
		})
		t.Cleanup(orchA.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		_, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M4a Provisioning CAS",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			ConnectedNodeId: "", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
		host.mu.Unlock()
		runProv, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusProvisioningEnvironment, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		// Simulate a peer advancing provisioning_environment -> running RIGHT BEFORE Pod A's
		// expected-status CAS executes!
		var advancedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onBeforeUpdateRunStatusExpected = func(id string, expected model.AgentRunStatus) {
			if id == runProv.Id && expected == model.AgentRunStatusProvisioningEnvironment && advancedOnce.CompareAndSwap(false, true) {
				_ = baseStore.UpdateRunStatus(rctx, runProv.Id, model.AgentRunStatusRunning, "", "", "", nil, 0)
			}
		}
		hookStore.mu.Unlock()

		err = orchA.InterruptByResponsePost(rctx, runProv.ResponsePostId)
		assert.ErrorIs(t, err, ErrRunnerNotConnected, "CAS mismatch after peer advanced to running must return retryable error")
		gotRun, err := baseStore.GetRun(rctx, runProv.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "concurrently advanced running run must remain untouched")
	})

	t.Run("Major4b_pre_hello_stop_on_new_owner_refuses_local_queued_cancel", func(t *testing.T) {
		memStore, host, _, _, _, orchA, _, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M4b Pre-Hello Owner",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		thread, err := memStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
			DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
		})
		require.NoError(t, err)
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: thread.ChannelId, UserId: thread.BotUserId}
		host.mu.Unlock()
		runQueued, err := memStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thread.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		// Dial WebSocket to Pod A (registerConn sets ConnectedNodeId=pod-a & IsConnected=true!)
		// WITHOUT sending runner.hello yet -> helloCompletedGen[env.Id] is STILL 0!
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			orchA.Gateway().ServeRunnerWS(w, r)
		}))
		defer srv.Close()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		hdr := http.Header{
			"Authorization":               []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{env.Id},
		}
		ws, _, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.NoError(t, dialErr)
		defer func() { _ = ws.Close() }()

		require.Eventually(t, func() bool {
			return orchA.Gateway().IsConnected(env.Id)
		}, 2*time.Second, 10*time.Millisecond)
		require.False(t, orchA.isHelloCompletedForCurrentConn(env.Id))

		// Stop/archive/delete arriving BEFORE runner.hello completes MUST return ErrRunnerNotConnected
		// and NEVER cancel the queued run locally!
		assert.ErrorIs(t, orchA.InterruptByResponsePost(rctx, runQueued.ResponsePostId), ErrRunnerNotConnected)
		assert.ErrorIs(t, orchA.InterruptThread(rctx, thread.Id, "user_stopped"), ErrRunnerNotConnected)
		_, archErr := orchA.ArchiveThread(rctx, thread.Id)
		assert.ErrorIs(t, archErr, ErrRunnerNotConnected)
		assert.ErrorIs(t, orchA.DeleteThread(rctx, thread.Id), ErrRunnerNotConnected)

		stillQueued, err := memStore.GetRun(rctx, runQueued.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status)
	})

	t.Run("Major6_full_4x4_offline_matrix_and_local_socket_close_before_write_and_delete_repair_marker", func(t *testing.T) {
		memStore, host, _, _, _, orchA, _, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M6 4x4 Matrix",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			ConnectedNodeId: "", AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Part A: Full 4-op x 4-status clustered offline matrix (ConnectedNodeId == "", no socket).
		statuses := []model.AgentRunStatus{
			model.AgentRunStatusProvisioningEnvironment,
			model.AgentRunStatusQueued,
			model.AgentRunStatusRunning,
			model.AgentRunStatusWaitingApproval,
		}
		ops := []string{"InterruptThread", "InterruptByResponsePost", "ArchiveThread", "DeleteThread"}
		for _, st := range statuses {
			for _, op := range ops {
				th, sErr := memStore.SaveThread(rctx, &model.AgentThread{
					Id: model.NewId(), OwnerUserId: ownerID, BotUserId: model.NewId(), EnvironmentId: env.Id,
					DriverKind: model.AgentDriverCodex, ChannelId: model.NewId(), RootPostId: model.NewId(),
				})
				require.NoError(t, sErr)
				pID := model.NewId()
				host.mu.Lock()
				host.posts[pID] = &model.Post{Id: pID, ChannelId: th.ChannelId, UserId: th.BotUserId}
				host.mu.Unlock()
				run, rErr := memStore.SaveRun(rctx, &model.AgentRun{
					Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
					Status: st, TriggerPostId: model.NewId(), ResponsePostId: pID,
				})
				require.NoError(t, rErr)
				var pendingReq *model.AgentRuntimeRequest
				if st == model.AgentRunStatusWaitingApproval {
					pendingReq, err = memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
						Id: model.NewId(), RunId: run.Id, AgentThreadId: th.Id,
						NativeRequestId: "nat_mat_" + op, Kind: model.AgentRuntimeRequestKindApproval,
						Status: model.AgentRuntimeRequestStatusPending, Payload: json.RawMessage(`{}`),
					})
					require.NoError(t, err)
				}

				var opErr error
				switch op {
				case "InterruptThread":
					opErr = orchA.InterruptThread(rctx, th.Id, "user_stopped")
				case "InterruptByResponsePost":
					opErr = orchA.InterruptByResponsePost(rctx, run.ResponsePostId)
				case "ArchiveThread":
					_, opErr = orchA.ArchiveThread(rctx, th.Id)
				case "DeleteThread":
					opErr = orchA.DeleteThread(rctx, th.Id)
				}

				if st == model.AgentRunStatusProvisioningEnvironment {
					assert.NoError(t, opErr, "op=%s status=%s must succeed offline", op, st)
					gotRun, _ := memStore.GetRun(rctx, run.Id)
					assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
				} else {
					assert.ErrorIs(t, opErr, ErrRunnerNotConnected, "op=%s status=%s must return ErrRunnerNotConnected offline", op, st)
					gotRun, _ := memStore.GetRun(rctx, run.Id)
					assert.Equal(t, st, gotRun.Status, "op=%s status=%s must leave run intact", op, st)
					if pendingReq != nil {
						gotReq, _ := memStore.GetRuntimeRequest(rctx, pendingReq.Id)
						assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status)
					}
					gotTh, thErr := memStore.GetThread(rctx, th.Id)
					require.NoError(t, thErr)
					assert.Zero(t, gotTh.ArchivedAt)
					assert.Zero(t, gotTh.DeleteAt)
				}
			}
		}

		// Part B: Local ArchiveThread / DeleteThread MUST fail cleanly (without expiring approvals
		// or archiving/deleting) when socket closes before writePump writes server.interrupt_turn!
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thClosed, runClosed, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "closed before writePump",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thClosed.Id, RunID: runClosed.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thClosed.Id, RunID: runClosed.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_closed_write","kind":"approval","payload":{"name":"bash"}}`),
		})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		reqsClosed, err := memStore.ListRequestsByRun(rctx, runClosed.Id)
		require.NoError(t, err)
		require.Len(t, reqsClosed, 1)

		// Close underlying server-side websocket while keeping the runnerConn entry in g.conns
		// briefly (simulating socket broken before writePump writes server.interrupt_turn).
		orchA.Gateway().mu.Lock()
		rc := orchA.Gateway().conns[env.Id]
		orchA.Gateway().mu.Unlock()
		require.NotNil(t, rc)
		_ = rc.ws.Close()

		_, archErr := orchA.ArchiveThread(rctx, thClosed.Id)
		assert.Error(t, archErr, "ArchiveThread must fail when synchronous interrupt write fails on broken socket")
		delErr := orchA.DeleteThread(rctx, thClosed.Id)
		assert.Error(t, delErr, "DeleteThread must fail when synchronous interrupt write fails on broken socket")
		reqStillPending, err := memStore.GetRuntimeRequest(rctx, reqsClosed[0].Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, reqStillPending.Status,
			"failed synchronous interrupt write must NOT expire pending approval")
		thStillLive, err := memStore.GetThread(rctx, thClosed.Id)
		require.NoError(t, err)
		assert.Zero(t, thStillLive.ArchivedAt)
		assert.Zero(t, thStillLive.DeleteAt)

		// Part C: Successful local DeleteThread on a running turn stamps orphanPostPendingErrorCode
		// so repairPendingOrphanPosts finalizes the deleted thread's response post cleanly!
		wsA2, framesA2 := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA2.Close() }()
		thDelRep, runDelRep, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "delete repair marker",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA2, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA2, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thDelRep.Id, RunID: runDelRep.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA2, MsgServerAck)

		// Set persisted partial text on the response post before DeleteThread.
		host.mu.Lock()
		host.posts[runDelRep.ResponsePostId].Message = "persisted text before delete"
		host.posts[runDelRep.ResponsePostId].Props = model.StringInterface{"harness_status": "running"}
		host.mu.Unlock()

		require.NoError(t, orchA.DeleteThread(rctx, thDelRep.Id))
		_ = waitForFrameType(t, framesA2, MsgServerInterruptTurn)

		delRunBeforeSweep, err := memStore.GetRun(rctx, runDelRep.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, delRunBeforeSweep.Status)
		assert.True(t, delRunBeforeSweep.PostRepairPending,
			"DeleteThread SQL transition must stamp durable post-repair marker")
		assert.Equal(t, "thread_deleted", delRunBeforeSweep.ErrorCode)

		// Periodic repair sweep finalizes the soft-deleted thread's response post and clears marker!
		orchA.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		delRunAfterSweep, err := memStore.GetRun(rctx, runDelRep.Id)
		require.NoError(t, err)
		assert.False(t, delRunAfterSweep.PostRepairPending)
		assert.Equal(t, "thread_deleted", delRunAfterSweep.ErrorCode)
		delPostAfterSweep, err := host.GetPost(rctx, runDelRep.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", delPostAfterSweep.GetProp("harness_status"))
		assert.Equal(t, "persisted text before delete", delPostAfterSweep.Message)
	})

	t.Run("Major7_archive_and_delete_retry_when_peer_admits_new_run_and_save_run_rejects_archived", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M7 Admission Race",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		// Case 1: Peer injects a new active run right BEFORE ArchiveThreadIfNoUncoveredActiveRuns!
		thArch, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "initial completed",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		runs0, _ := baseStore.ListRunsByThread(rctx, thArch.Id, 0)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: thArch.Id, RunID: runs0[0].Id, Data: json.RawMessage(`{"final_text":"done"}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)

		var injectedArchRunID string
		var archInjected atomic.Bool
		hookStore.mu.Lock()
		hookStore.onBeforeArchiveThreadFenced = func(tID string) {
			if tID == thArch.Id && archInjected.CompareAndSwap(false, true) {
				pID := model.NewId()
				host.mu.Lock()
				host.posts[pID] = &model.Post{Id: pID, ChannelId: thArch.ChannelId, UserId: thArch.BotUserId}
				host.mu.Unlock()
				r, _ := baseStore.SaveRun(rctx, &model.AgentRun{
					Id: model.NewId(), AgentThreadId: thArch.Id, DriverKind: model.AgentDriverCodex,
					Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: pID,
				})
				if r != nil {
					injectedArchRunID = r.Id
					orch.markRunDispatchedForEnv(env.Id, r.Id, orch.Gateway().CurrentConnGen(env.Id))
				}
			}
		}
		hookStore.mu.Unlock()

		archived, err := orch.ArchiveThread(rctx, thArch.Id)
		require.NoError(t, err, "ArchiveThread must retry on ErrAgentThreadHasActiveRuns and cancel newly admitted run")
		assert.NotZero(t, archived.ArchivedAt)
		require.NotEmpty(t, injectedArchRunID)
		// Runner MUST have received server.interrupt_turn for the peer-admitted run!
		intFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
		var intPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intFrame.Payload, &intPayload))
		assert.Equal(t, injectedArchRunID, intPayload.RunID)

		// Subsequent SaveRun on the archived thread MUST be rejected!
		_, saveErr := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thArch.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: model.NewId(),
		})
		assert.ErrorIs(t, saveErr, store.ErrAgentThreadArchived)

		// Case 2: Peer injects a new active run right BEFORE DeleteThreadIfNoUncoveredActiveRuns!
		thDel, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "initial completed del",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		runsDel0, _ := baseStore.ListRunsByThread(rctx, thDel.Id, 0)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: thDel.Id, RunID: runsDel0[0].Id, Data: json.RawMessage(`{"final_text":"done"}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)

		var injectedDelRunID string
		var delInjected atomic.Bool
		hookStore.mu.Lock()
		hookStore.onBeforeDeleteThreadFenced = func(tID string) {
			if tID == thDel.Id && delInjected.CompareAndSwap(false, true) {
				pID := model.NewId()
				host.mu.Lock()
				host.posts[pID] = &model.Post{Id: pID, ChannelId: thDel.ChannelId, UserId: thDel.BotUserId}
				host.mu.Unlock()
				r, _ := baseStore.SaveRun(rctx, &model.AgentRun{
					Id: model.NewId(), AgentThreadId: thDel.Id, DriverKind: model.AgentDriverCodex,
					Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: pID,
				})
				if r != nil {
					injectedDelRunID = r.Id
					orch.markRunDispatchedForEnv(env.Id, r.Id, orch.Gateway().CurrentConnGen(env.Id))
				}
			}
		}
		hookStore.mu.Unlock()

		require.NoError(t, orch.DeleteThread(rctx, thDel.Id), "DeleteThread must retry on ErrAgentThreadHasActiveRuns and cancel newly admitted run")
		require.NotEmpty(t, injectedDelRunID)
		intDelFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
		var intDelPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intDelFrame.Payload, &intDelPayload))
		assert.Equal(t, injectedDelRunID, intDelPayload.RunID)
	})
}

func TestCrossPod_Round9CodexFindings(t *testing.T) {
	t.Run("Major1_acceptForSession_commits_delivery_siblings_mode_and_status_atomically_and_recovers_on_confirm_failure", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M1 Atomic Approval",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
			InitialPrompt: "Need approval",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Open two sibling approval requests.
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m1_req_1","kind":"approval","payload":{"command":"ls"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m1_req_2","kind":"approval","payload":{"command":"pwd"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 2)
		var req1, req2 *model.AgentRuntimeRequest
		for _, r := range reqs {
			if r.NativeRequestId == "m1_req_1" {
				req1 = r
			} else {
				req2 = r
			}
		}
		require.NotNil(t, req1)
		require.NotNil(t, req2)

		// 1. Simulate a confirm DB error right after socket write: NOTHING commits (req1 stays
		// delivery-pending, req2 stays pending, thread mode stays approval-required, run stays waiting_approval).
		var failOnce atomic.Bool
		failOnce.Store(true)
		hookStore.mu.Lock()
		hookStore.onMarkDelivered = func(_ string, _ model.AgentRuntimeRequestStatus, _ string) (bool, bool, error) {
			if failOnce.Swap(false) {
				return true, false, errors.New("simulated confirm commit failure")
			}
			return false, false, nil
		}
		hookStore.mu.Unlock()

		_, respErr := orch.RespondRuntimeRequest(rctx, req1.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
		require.Error(t, respErr)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		r1Mid, _ := baseStore.GetRuntimeRequest(rctx, req1.Id)
		r2Mid, _ := baseStore.GetRuntimeRequest(rctx, req2.Id)
		thMid, _ := baseStore.GetThread(rctx, th.Id)
		runMid, _ := baseStore.GetRun(rctx, run.Id)
		assert.True(t, r1Mid.IsDeliveryPending(), "failed confirm must keep request retryable")
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, r2Mid.Status, "sibling must NOT be resolved when confirm failed")
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, thMid.RuntimeMode, "thread mode must NOT promote when confirm failed")
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runMid.Status, "run status must NOT flip when confirm failed")

		// 2. Heartbeat replay recovers ALL four mutations atomically in ONE transaction!
		hbEnv, mErr := NewEnvelope(MsgRunnerHeartbeat, RunnerHeartbeatPayload{EnvironmentID: env.Id, ActiveRunIDs: []string{run.Id}})
		require.NoError(t, mErr)
		require.NoError(t, ws.WriteJSON(hbEnv))
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)
		require.Eventually(t, func() bool {
			r1Done, _ := baseStore.GetRuntimeRequest(rctx, req1.Id)
			r2Done, _ := baseStore.GetRuntimeRequest(rctx, req2.Id)
			thDone, _ := baseStore.GetThread(rctx, th.Id)
			runDone, _ := baseStore.GetRun(rctx, run.Id)
			return r1Done != nil && r1Done.IsDelivered() &&
				r2Done != nil && r2Done.Status == model.AgentRuntimeRequestStatusApproved &&
				thDone != nil && thDone.RuntimeMode == model.AgentRuntimeModeFullAccess &&
				runDone != nil && runDone.Status == model.AgentRunStatusRunning
		}, 3*time.Second, 15*time.Millisecond, "heartbeat replay must atomically commit delivery, sibling approval, thread mode, and run status")
	})

	t.Run("Major2_and_Minor9_atomic_request_reconcile_and_empty_native_request_id_fallback", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M2 M9 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Empty native id & replay",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// Minor #9: request.opened with empty native_request_id derives deterministic seq:<runID>:<seq>.
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"","kind":"approval","payload":{"command":"echo hi"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		// Replay of the exact same seq frame deduplicates cleanly (still 1 row!).
		require.NoError(t, orch.onRunnerEventWithGen(context.Background(), env.Id, orch.Gateway().CurrentConnGen(env.Id), &RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"","kind":"approval","payload":{"command":"echo hi"}}`),
		}, 2))

		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1, "empty native_request_id replay must deduplicate via seq:<runID>:<seq>")
		assert.Equal(t, fmt.Sprintf("seq:%s:2", run.Id), reqs[0].NativeRequestId)

		// Approve the request -> run transitions atomically to running.
		_, err = orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		runAfterApprove, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, runAfterApprove.Status)

		// Major #2: Replaying request.opened for the already-approved request MUST NOT regress
		// run status back to waiting_approval or reopen the request in the projector!
		require.NoError(t, orch.onRunnerEventWithGen(context.Background(), env.Id, orch.Gateway().CurrentConnGen(env.Id), &RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"","kind":"approval","payload":{"command":"echo hi"}}`),
		}, 2))

		runAfterReplay, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, runAfterReplay.Status,
			"replayed request.opened for an already-resolved request must never regress run status")
		snap, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusRunning, snap.Status)
		for _, tc := range snap.ToolCalls {
			assert.NotEqual(t, ToolCallStatusPending, tc.Status, "replayed request.opened must not reopen an already-approved tool call")
		}
	})

	t.Run("Major3_transient_hello_getrun_blocks_local_queued_cancel_and_strict_CAS_blocks_running_advance", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M3 Hello Guard",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Pre-create a queued run that the runner will advertise in hello.active_runs, then inject a
		// transient GetRun error during hello validation so reconcileEligible == false!
		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId}
		host.mu.Unlock()
		queuedRun, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		var failHelloGetRun atomic.Bool
		failHelloGetRun.Store(true)
		hookStore.mu.Lock()
		hookStore.onGetRun = func(id string) error {
			if id == queuedRun.Id && failHelloGetRun.Swap(false) {
				return errors.New("transient GetRun failure during hello validation")
			}
			return nil
		}
		hookStore.mu.Unlock()

		ws, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: queuedRun.Id}}, true)
		defer func() { _ = ws.Close() }()

		// Because reconcileEligible was false, helloCompletedGen MUST NOT be set for this connGen,
		// so stopping queuedRun locally (which is NOT in dispatchedRuns) MUST fail with
		// ErrRunnerNotConnected instead of silently canceling a potentially-executing run!
		require.Eventually(t, func() bool {
			return orch.Gateway().IsConnected(env.Id)
		}, 2*time.Second, 15*time.Millisecond)
		assert.False(t, orch.isHelloCompletedForCurrentConn(env.Id),
			"transient GetRun failure during hello must suppress helloCompletedGen")
		err = orch.InterruptByResponsePost(rctx, postID)
		assert.ErrorIs(t, err, ErrRunnerNotConnected,
			"queued run must not be locally canceled when hello validation had a transient GetRun error")
		stillQueued, err := baseStore.GetRun(rctx, queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status)

		// Part B: Reconnect cleanly (helloCompletedGen set), then inject a concurrent queued->running
		// advance right before UpdateRunStatusFromExpected -> strict CAS rejects local cancel!
		_ = ws.Close()
		require.Eventually(t, func() bool { return !orch.Gateway().IsConnected(env.Id) }, 2*time.Second, 15*time.Millisecond)
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()
		require.Eventually(t, func() bool { return orch.isHelloCompletedForCurrentConn(env.Id) }, 2*time.Second, 15*time.Millisecond)

		var racedRunning atomic.Bool
		hookStore.mu.Lock()
		hookStore.onBeforeUpdateRunStatusExpected = func(id string, expected model.AgentRunStatus) {
			if id == queuedRun.Id && expected == model.AgentRunStatusQueued && racedRunning.CompareAndSwap(false, true) {
				_ = baseStore.UpdateRunStatus(rctx, queuedRun.Id, model.AgentRunStatusRunning, "", "", "", nil, 0)
			}
		}
		hookStore.mu.Unlock()

		err = orch.InterruptByResponsePost(rctx, postID)
		require.Error(t, err, "strict queued CAS must fail when run concurrently transitioned to running")
		afterRace, err := baseStore.GetRun(rctx, queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, afterRace.Status, "concurrent running turn must NOT be clobbered by stale queued cancel")
	})

	t.Run("Major4_and_Minor11_sweep_winning_before_retry_timer_preserves_local_text_and_exact_reason", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Sweep wins local text",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))

		// Stream text into local projector buffer WITHOUT checkpointing to post store!
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"delta":"Uncheckpointed critical streamed output suffix"}`),
		}, 2))
		// Ensure post store only has an older shorter prefix, and inject transient failure
		// specifically on the post-CAS terminalization update (props["harness_status"]=="interrupted")
		// after the pre-CAS content flush persists the full text!
		host.mu.Lock()
		host.posts[run.ResponsePostId].Message = "Uncheckpointed"
		host.onUpdatePost = func(_ string, _ string, props model.StringInterface) error {
			if props != nil && props["harness_status"] == string(model.AgentRunStatusInterrupted) {
				return errors.New("transient post update failure")
			}
			return nil
		}
		host.mu.Unlock()

		// Stop with custom machine reason "user_interrupted" while runner is offline.
		require.NoError(t, orch.cancelRunLocallyLocked(store.RequestContextWithMaster(rctx), th, run, "user_interrupted", "", 0, "", 0, false))

		// Verify marker is pending and exposes clean "user_interrupted".
		pendingRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.True(t, pendingRun.PostRepairPending)
		assert.Equal(t, "user_interrupted", pendingRun.ErrorCode)

		// Cancel the in-memory retry timer so the PERIODIC SWEEP wins first!
		orch.mu.Lock()
		if tm, ok := orch.drainTimers["orphan_post:"+run.Id]; ok && tm != nil {
			tm.Stop()
			delete(orch.drainTimers, "orphan_post:"+run.Id)
		}
		orch.mu.Unlock()

		// Restore post updates and run repairPendingOrphanPosts!
		host.mu.Lock()
		host.onUpdatePost = nil
		host.mu.Unlock()
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))

		repairedRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.False(t, repairedRun.PostRepairPending)
		assert.Equal(t, "user_interrupted", repairedRun.ErrorCode,
			"Minor #11: periodic sweep must preserve exact machine reason verbatim (user_interrupted)")

		repairedPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", repairedPost.GetProp("harness_status"))
		assert.Equal(t, "Uncheckpointed critical streamed output suffix", repairedPost.Message,
			"Major #4: periodic sweep winning before retry timer must preserve captured un-checkpointed local text")
	})

	t.Run("Major5_offline_cancel_atomically_expires_pending_requests", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Waiting approval offline cancel",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m5_req","kind":"approval","payload":{"command":"rm"}}`),
		}, 2))

		// Interrupt while runner is offline -> run interrupted AND pending request atomically expired!
		require.NoError(t, orch.InterruptByResponsePost(rctx, run.ResponsePostId))
		gotRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)
		assert.Equal(t, model.AgentRuntimeRequestStatusExpired, reqs[0].Status,
			"offline terminal cancel must atomically expire pending requests in the same store transition")
	})

	t.Run("Major6_archive_and_delete_fail_on_mid_write_socket_close_in_single_node_and_clustered_modes", func(t *testing.T) {
		for _, clustered := range []bool{false, true} {
			name := "single_node"
			if clustered {
				name = "clustered"
			}
			t.Run(name, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				host := newFakeAppHost()
				var router RunnerCommandRouter
				if clustered {
					bus := newInMemoryClusterBus()
					nodeA := bus.addNode("pod-a")
					router = NewClusterRunnerRouter(ClusterRunnerRouterConfig{
						Transport:             nodeA,
						KeyFn:                 testRouterKey,
						ClusterNameFn:         func() string { return "ha-test" },
						CommandRPCTimeout:     2 * time.Second,
						StreamSnapshotTimeout: 250 * time.Millisecond,
					})
				}
				orch := NewOrchestrator(OrchestratorConfig{
					Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(),
					NodeID: "pod-a", RunnerRouter: router,
				})
				require.Equal(t, clustered, orch.runnerRouter != nil, "single_node mode must have untyped nil RunnerRouter")
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "M6 " + name,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)

				// Connect runner and start a waiting_approval run.
				ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				defer func() { _ = ws.Close() }()

				th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
					DriverKind: model.AgentDriverCodex, InitialPrompt: "Mid-write close " + name,
				})
				require.NoError(t, err)
				_ = waitForFrameType(t, frames, MsgServerStartTurn)
				sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
					Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
				})
				_ = waitForFrameType(t, frames, MsgServerAck)
				sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
					Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
					Data: json.RawMessage(`{"native_request_id":"m6_req","kind":"approval","payload":{"command":"test"}}`),
				})
				_ = waitForFrameType(t, frames, MsgServerAck)

				// Replace the live connection with a synchronized writer that receives the actual
				// server.interrupt_turn frame off sendCh and fails the write mid-flight with
				// ErrRunnerNotConnected (NOT ErrRunnerQueueFull!) so we test true mid-write drop (Minor #8).
				orch.Gateway().mu.Lock()
				origConn := orch.Gateway().conns[env.Id]
				orch.Gateway().mu.Unlock()
				require.NotNil(t, origConn)
				defer func() {
					orch.Gateway().mu.Lock()
					orch.Gateway().conns[env.Id] = origConn
					orch.Gateway().mu.Unlock()
				}()

				installMidWriteDisconnect := func() <-chan struct{} {
					sendCh := make(chan outboundMsg, 1)
					doneCh := make(chan struct{})
					sawInterrupt := make(chan struct{})
					orch.Gateway().conns[env.Id] = &runnerConn{
						envID:  origConn.envID,
						gen:    origConn.gen,
						ws:     origConn.ws,
						sendCh: sendCh,
						doneCh: doneCh,
					}
					go func() {
						msg := <-sendCh
						// Minor #7: transition msg.state from pending to writing BEFORE closing
						// doneCh so SendCommandSyncForGenWithOutcome takes the exact in-flight
						// mid-write path (waitTrueResult) rather than racing pre-write doneCh!
						if msg.state != nil && !msg.state.CompareAndSwap(outboundStatePending, outboundStateWriting) {
							return
						}
						var envFrame Envelope
						if json.Unmarshal(msg.data, &envFrame) == nil && envFrame.Type == MsgServerInterruptTurn {
							close(sawInterrupt)
						}
						// Simulate socket dying mid-write while writePump is flushing the frame!
						close(doneCh)
						if msg.done != nil {
							msg.done <- ErrRunnerNotConnected
						}
					}()
					return sawInterrupt
				}

				orch.Gateway().mu.Lock()
				sawArchInterrupt := installMidWriteDisconnect()
				orch.Gateway().mu.Unlock()

				_, archErr := orch.ArchiveThread(rctx, th.Id)
				<-sawArchInterrupt
				require.ErrorIs(t, archErr, ErrRunnerNotConnected,
					"ArchiveThread must return ErrRunnerNotConnected when runner socket drops mid-write (%s)", name)

				// Thread MUST stay unarchived, run MUST stay active, pending request MUST remain usable!
				thAfterArch, err := baseStore.GetThread(rctx, th.Id)
				require.NoError(t, err)
				assert.Zero(t, thAfterArch.ArchivedAt, "ArchiveThread must not archive after mid-write disconnect (%s)", name)
				runAfterArch, err := baseStore.GetRun(rctx, run.Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRunStatusWaitingApproval, runAfterArch.Status)
				reqsAfterArch, err := baseStore.ListRequestsByRun(rctx, run.Id)
				require.NoError(t, err)
				require.Len(t, reqsAfterArch, 1)
				assert.Equal(t, model.AgentRuntimeRequestStatusPending, reqsAfterArch[0].Status,
					"pending request must remain usable after failed ArchiveThread (%s)", name)

				// Same exact synchronized mid-write disconnect test for DeleteThread!
				orch.Gateway().mu.Lock()
				sawDelInterrupt := installMidWriteDisconnect()
				orch.Gateway().mu.Unlock()

				delErr := orch.DeleteThread(rctx, th.Id)
				<-sawDelInterrupt
				require.ErrorIs(t, delErr, ErrRunnerNotConnected,
					"DeleteThread must return ErrRunnerNotConnected when runner socket drops mid-write (%s)", name)
				thAfterDel, err := baseStore.GetThread(rctx, th.Id)
				require.NoError(t, err)
				assert.Zero(t, thAfterDel.DeleteAt, "DeleteThread must not delete after mid-write disconnect (%s)", name)
				reqsAfterDel, err := baseStore.ListRequestsByRun(rctx, run.Id)
				require.NoError(t, err)
				require.Len(t, reqsAfterDel, 1)
				assert.Equal(t, model.AgentRuntimeRequestStatusPending, reqsAfterDel[0].Status,
					"pending request must remain usable after failed DeleteThread (%s)", name)
			})
		}
	})

	t.Run("Minor8_start_turn_cleans_up_placeholder_post_on_archived_thread_race", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Archive the thread right BEFORE SaveRun executes by intercepting CreatePost on host!
		origPostsCount := len(host.posts)
		require.NoError(t, baseStore.SetThreadArchived(rctx, th.Id, model.GetMillis()))
		// Directly test the post-creation -> SaveRun archived race by temporarily unarchiving on GetThread
		// and archiving before SaveRun via a custom store wrapper!
		require.NoError(t, baseStore.SetThreadArchived(rctx, th.Id, 0))
		archiveBeforeSave := &archiveOnSaveRunStore{memHarnessStore: baseStore, targetThreadID: th.Id}
		orchRace := NewOrchestrator(OrchestratorConfig{
			Store: archiveBeforeSave, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchRace.Shutdown)

		_, err = orchRace.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "racing prompt"})
		require.Error(t, err)
		assert.ErrorIs(t, err, ErrThreadArchived)

		// Every newly created response placeholder post MUST have been soft-deleted (no orphan custom_llmbot post!).
		host.mu.Lock()
		newPosts := 0
		for _, p := range host.posts {
			if p.Type == "custom_llmbot" {
				newPosts++
				assert.NotZero(t, p.DeleteAt, "orphaned placeholder response post must be deleted when SaveRun hits ErrAgentThreadArchived")
			}
		}
		host.mu.Unlock()
		assert.Equal(t, 1, newPosts)
		_ = origPostsCount
	})
}

type archiveOnSaveRunStore struct {
	*memHarnessStore
	targetThreadID string
}

func (a *archiveOnSaveRunStore) SaveRun(rctx request.CTX, run *model.AgentRun) (*model.AgentRun, error) {
	if run != nil && run.AgentThreadId == a.targetThreadID {
		_ = a.memHarnessStore.SetThreadArchived(rctx, a.targetThreadID, model.GetMillis())
	}
	return a.memHarnessStore.SaveRun(rctx, run)
}

type indeterminateCommitStore struct {
	*memHarnessStore
	targetRunID string
	failOnce    atomic.Bool
}

func (s *indeterminateCommitStore) UpdateRunStatusFromExpected(
	rctx request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	expectedStatus model.AgentRunStatus,
	status model.AgentRunStatus,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (bool, error) {
	ok, err := s.memHarnessStore.UpdateRunStatusFromExpected(rctx, id, envID, expectedNodeID, requireNodeMatch, expectedStatus, status, errorCode, errorMessage, completedAt)
	if err == nil && ok && id == s.targetRunID && s.failOnce.CompareAndSwap(true, false) {
		return false, errors.New("connection reset by peer after Postgres commit")
	}
	return ok, err
}

func TestCrossPod_Round10CodexFindings(t *testing.T) {
	t.Run("Major2_title_edit_reading_before_acceptForSession_does_not_clobber_RuntimeMode", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M2 Title Edit Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
			InitialPrompt: "Ask before running",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m2_req","kind":"approval","payload":{"command":"ls"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Pause title UpdateThread strictly AFTER GetThread returns the stale approval-required
		// clone (Minor #6a), let acceptForSession commit full-access, then let UpdateThread resume!
		enteredGetThread := make(chan model.AgentRuntimeMode, 1)
		releaseGetThread := make(chan struct{})
		var hookedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onAfterGetThread = func(id string, got *model.AgentThread) {
			if id == th.Id && got != nil && hookedOnce.CompareAndSwap(false, true) {
				enteredGetThread <- got.RuntimeMode
				<-releaseGetThread
			}
		}
		hookStore.mu.Unlock()

		titleDone := make(chan error, 1)
		newTitle := "User Renamed Thread"
		go func() {
			_, uErr := orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{Title: &newTitle})
			titleDone <- uErr
		}()

		staleModeSeen := <-enteredGetThread
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, staleModeSeen,
			"UpdateThread must have already read the stale approval-required clone before acceptForSession commits")
		_, respErr := orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
		require.NoError(t, respErr)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		close(releaseGetThread)
		require.NoError(t, <-titleDone)

		finalThread, err := baseStore.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.Equal(t, "User Renamed Thread", finalThread.Title)
		assert.Equal(t, model.AgentRuntimeModeFullAccess, finalThread.RuntimeMode,
			"unrelated title edit must NEVER clobber RuntimeMode promoted by acceptForSession")
	})

	t.Run("Major4_serialized_request_projection_plus_user_input_and_plan_review", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M4 Projection Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Mixed requests and projection order",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		// (a) Barrier strictly AFTER the REAL SaveRuntimeRequestAndReconcileRun commits (while
		// EventRequestOpened still holds o.lockRun(run.Id) before projecting, Minor #6b): start
		// RespondRuntimeRequest against the real committed request ID, confirm it blocks on
		// o.lockRun(run.Id), then release EventRequestOpened -> interactive approval MUST project
		// AFTER request.opened so final snapshot is strictly running (never reopened)!
		openCommitted := make(chan string, 1)
		releaseOpen := make(chan struct{})
		var intercepted atomic.Bool
		hookStore.mu.Lock()
		hookStore.onAfterSaveRuntimeRequestAndReconcile = func(res *model.RuntimeRequestReconcileResult) {
			if res != nil && res.Request != nil && res.Request.NativeRequestId == "m4_race_open" && intercepted.CompareAndSwap(false, true) {
				openCommitted <- res.Request.Id
				<-releaseOpen
			}
		}
		hookStore.mu.Unlock()

		openDone := make(chan error, 1)
		go func() {
			openDone <- orch.onRunnerEventWithGen(context.Background(), env.Id, orch.Gateway().CurrentConnGen(env.Id), &RunnerEventPayload{
				Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"native_request_id":"m4_race_open","kind":"approval","payload":{"command":"ls"}}`),
			}, 2)
		}()
		committedReqID := <-openCommitted

		approveDone := make(chan error, 1)
		go func() {
			_, aErr := orch.RespondRuntimeRequest(rctx, committedReqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			approveDone <- aErr
		}()

		// Give RespondRuntimeRequest a moment to block on o.lockRun(run.Id), then release EventRequestOpened!
		select {
		case aErr := <-approveDone:
			t.Fatalf("RespondRuntimeRequest must serialize with in-flight EventRequestOpened under lockRun, finished early: %v", aErr)
		case <-time.After(60 * time.Millisecond):
		}
		close(releaseOpen)
		require.NoError(t, <-openDone)
		require.NoError(t, <-approveDone)
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		snapAfterRace, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusRunning, snapAfterRace.Status)
		for _, tc := range snapAfterRace.ToolCalls {
			assert.NotEqual(t, ToolCallStatusPending, tc.Status, "delayed request.opened must never leave tool call pending after approval")
		}

		// (b) Opening user_input alongside pending approval keeps waiting_approval in BOTH DB and projector!
		// (Use seq=2..6 on ws since part (a) invoked onRunnerEventWithGen directly without advancing gateway seq.)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m4_app","kind":"approval","payload":{"command":"make"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m4_ui","kind":"user_input","payload":{"questions":[{"id":"q1","question":"Pick?"}]}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		runMixed, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runMixed.Status)
		snapMixed, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snapMixed.Status,
			"opening user_input alongside pending approval must project waiting_approval matching SQL")

		// Expire both -> running, then open standalone plan_review -> waiting_approval in BOTH DB and projector!
		sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m4_app"}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 5, RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m4_ui"}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 6, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"m4_plan","kind":"plan_review","payload":{"plan":"step 1"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		runPlan, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, runPlan.Status)
		snapPlan, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, model.AgentRunStatusWaitingApproval, snapPlan.Status,
			"standalone plan_review must project waiting_approval matching SQL")
	})

	t.Run("Major5_legacy_incomplete_hello_and_disconnected_queued_stop_race", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M5 Queued Guard Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Pre-create a queued run and connect a LEGACY runner (active_runs_complete: false) that
		// omits it from active_runs -> connected runner without verified helloCompletedGen MUST NOT
		// allow a DB-only local queued cancel!
		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId}
		host.mu.Unlock()
		queuedRun, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		wsLegacy, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsLegacy.Close() }()
		require.Eventually(t, func() bool {
			gen := orch.Gateway().CurrentConnGen(env.Id)
			return gen > 0 && orch.isIncompleteHelloGen(env.Id, gen)
		}, 2*time.Second, 15*time.Millisecond)

		err = orch.InterruptByResponsePost(rctx, postID)
		assert.ErrorIs(t, err, ErrRunnerNotConnected,
			"connected legacy runner with incomplete hello must NOT permit DB-only local queued cancel")
		stillQueued, err := baseStore.GetRun(rctx, queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status)

		// Part B: Disconnect -> simulate a replacement runner registering concurrently right as
		// cancelRunLocallyLocked runs under WithEnvConnGen -> once registered, disconnected queued
		// cancel (fencedConnGen == 0) sees curGen > 0 under envMu and aborts cleanly!
		_ = wsLegacy.Close()
		require.Eventually(t, func() bool { return !orch.Gateway().IsConnected(env.Id) }, 2*time.Second, 15*time.Millisecond)

		wsRep, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: queuedRun.Id}}, true)
		defer func() { _ = wsRep.Close() }()
		require.Eventually(t, func() bool { return orch.isHelloCompletedForCurrentConn(env.Id) }, 2*time.Second, 15*time.Millisecond)

		// Calling cancelRunLocallyLocked with fencedConnGen=0 (stale disconnected observation) MUST
		// see curGen > 0 under WithEnvConnGen and abort with ErrRunnerNotConnected!
		staleCancelErr := orch.cancelRunLocallyLocked(store.RequestContextWithMaster(rctx), th, queuedRun, "user_stopped", "Stopped", model.GetMillis(), model.AgentRunStatusQueued, 0, false)
		assert.ErrorIs(t, staleCancelErr, ErrRunnerNotConnected,
			"stale disconnected queued cancel must abort under WithEnvConnGen once replacement registered")
		afterStale, err := baseStore.GetRun(rctx, queuedRun.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, afterStale.Status)
	})

	t.Run("Major7_indeterminate_terminal_commit_error_retains_local_suffix_for_sweep", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		indetStore := &indeterminateCommitStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: indetStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Indeterminate commit suffix",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"delta":"Checkpointed prefix + uncheckpointed critical tail"}`),
		}, 2))
		host.mu.Lock()
		host.posts[run.ResponsePostId].Message = "Checkpointed prefix"
		host.mu.Unlock()

		// Configure UpdateRunStatusFromExpected to commit the terminal run + repair marker in DB
		// AND return a synthetic connection-reset error (indeterminate commit acknowledgment)!
		indetStore.targetRunID = run.Id
		indetStore.failOnce.Store(true)

		cancelErr := orch.InterruptByResponsePost(rctx, run.ResponsePostId)
		require.Error(t, cancelErr)

		// Captured local suffix MUST still be retained because DB has PostRepairPending == true!
		assert.Equal(t, "Checkpointed prefix + uncheckpointed critical tail", orch.pendingFinalText(run.Id),
			"Major #7: indeterminate commit error must retain pendingFinalText when repair marker is persisted")

		// Next periodic sweep finalizes the post and preserves the exact un-checkpointed tail!
		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		repairedPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "interrupted", repairedPost.GetProp("harness_status"))
		assert.Equal(t, "Checkpointed prefix + uncheckpointed critical tail", repairedPost.Message)
		assert.Empty(t, orch.pendingFinalText(run.Id), "pendingFinalText cleared once sweep clears repair marker")
	})

	t.Run("Minor9_and_Minor10_legacy_bare_marker_fallback_and_verbatim_native_request_id", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "M9/10 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Minor #9 & #8: Save the thread first, seed the legacy bare repair-marker run, THEN
		// soft-delete the thread via DeleteThread and verify GetThread returns ErrNotFound so
		// repairPendingOrphanPosts exercises repairOrphanPostForDeletedThread and recovers
		// ErrorCode "thread_deleted" (NOT "runner_disconnected")!
		thDel, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		delPostID := model.NewId()
		host.mu.Lock()
		host.posts[delPostID] = &model.Post{Id: delPostID, ChannelId: thDel.ChannelId, UserId: thDel.BotUserId, Message: "partial"}
		host.mu.Unlock()
		legacyDelRun, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: thDel.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: model.LegacyOrphanPostPendingErrorCode,
			ErrorMessage: "Thread was deleted", ResponsePostId: delPostID, CompletedAt: 500,
		})
		require.NoError(t, err)
		require.NoError(t, baseStore.DeleteThread(rctx, thDel.Id, model.GetMillis()))
		_, getDelThErr := baseStore.GetThread(rctx, thDel.Id)
		var notFoundDelTh *store.ErrNotFound
		require.ErrorAs(t, getDelThErr, &notFoundDelTh, "deleted thread fixture must return ErrNotFound so repairOrphanPostForDeletedThread runs")

		orch.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))
		repairedLegacy, err := baseStore.GetRun(rctx, legacyDelRun.Id)
		require.NoError(t, err)
		assert.False(t, repairedLegacy.PostRepairPending)
		assert.Equal(t, "thread_deleted", repairedLegacy.ErrorCode,
			"Minor #9: legacy bare repair marker must still inspect ErrorMessage to recover thread_deleted")

		// Minor #10: Supplied nonempty native_request_id with leading/trailing whitespace is preserved
		// verbatim across request.opened, RespondRuntimeRequest, and request.expired!
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thLive, runLive, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Whitespace native_request_id",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: thLive.Id, RunID: runLive.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		wsID1 := "  nat_with_spaces_1  "
		wsID2 := "  nat_with_spaces_2  "
		open1Data, _ := json.Marshal(RequestOpenedData{NativeRequestID: wsID1, Kind: model.AgentRuntimeRequestKindApproval, Payload: json.RawMessage(`{"command":"echo 1"}`)})
		open2Data, _ := json.Marshal(RequestOpenedData{NativeRequestID: wsID2, Kind: model.AgentRuntimeRequestKindApproval, Payload: json.RawMessage(`{"command":"echo 2"}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{Kind: EventRequestOpened, ThreadID: thLive.Id, RunID: runLive.Id, Data: open1Data})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 3, RunnerEventPayload{Kind: EventRequestOpened, ThreadID: thLive.Id, RunID: runLive.Id, Data: open2Data})
		_ = waitForFrameType(t, frames, MsgServerAck)

		reqs, err := baseStore.ListRequestsByRun(rctx, runLive.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 2)
		var rWS1, rWS2 *model.AgentRuntimeRequest
		for _, r := range reqs {
			if r.NativeRequestId == wsID1 {
				rWS1 = r
			} else if r.NativeRequestId == wsID2 {
				rWS2 = r
			}
		}
		require.NotNil(t, rWS1, "whitespace native_request_id 1 must be stored verbatim")
		require.NotNil(t, rWS2, "whitespace native_request_id 2 must be stored verbatim")

		// Respond to wsID1 -> runner receives exact verbatim NativeRequestID!
		_, err = orch.RespondRuntimeRequest(rctx, rWS1.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		require.NoError(t, err)
		respFrame := waitForFrameType(t, frames, MsgServerRespondRequest)
		var respPayload ServerRespondRequestPayload
		require.NoError(t, json.Unmarshal(respFrame.Payload, &respPayload))
		assert.Equal(t, wsID1, respPayload.NativeRequestID)

		// Expire wsID2 by verbatim native_request_id -> matches and transitions run back to running!
		exp2Data, _ := json.Marshal(RequestExpiredData{NativeRequestID: wsID2})
		sendRunnerEventFrame(t, ws, 4, RunnerEventPayload{Kind: EventRequestExpired, ThreadID: thLive.Id, RunID: runLive.Id, Data: exp2Data})
		_ = waitForFrameType(t, frames, MsgServerAck)

		gotWS2, err := baseStore.GetRuntimeRequest(rctx, rWS2.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotWS2.Status)
		runLiveAfter, err := baseStore.GetRun(rctx, runLive.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, runLiveAfter.Status)
	})
}

func TestCrossPod_Round11CodexFindings(t *testing.T) {
	t.Run("Major1_single_node_dispatched_queued_run_never_falls_back_to_local_cancel_when_socket_disappears", func(t *testing.T) {
		ops := []string{"InterruptByResponsePost", "InterruptThread", "ArchiveThread", "DeleteThread"}
		for _, op := range ops {
			t.Run(op, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				host := newFakeAppHost()
				// Single-node mode (RunnerRouter == nil)
				orch := NewOrchestrator(OrchestratorConfig{
					Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "single-node",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "R11 M1 Env " + op,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)

				// Connect runner and dispatch a queued run (run.started has NOT arrived yet!).
				ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
					DriverKind: model.AgentDriverCodex, InitialPrompt: "Dispatched queued turn " + op,
				})
				require.NoError(t, err)
				_ = waitForFrameType(t, frames, MsgServerStartTurn)

				// Close the socket through the REAL handleDisconnect + onRunnerDisconnect path
				// (do NOT bypass onRunnerDisconnect!). Wait until the gateway finishes disconnect
				// cleanup and marks the environment Degraded while still in reconnect grace.
				_ = ws.Close()
				require.Eventually(t, func() bool {
					curEnv, gErr := baseStore.GetEnvironment(rctx, env.Id)
					return !orch.Gateway().IsConnected(env.Id) && gErr == nil && curEnv != nil && curEnv.Status == model.AgentEnvStatusDegraded
				}, 2*time.Second, 15*time.Millisecond)

				// Real onRunnerDisconnect MUST retain dispatch uncertainty for the queued run!
				require.True(t, orch.isRunDispatched(run.Id), "real onRunnerDisconnect must retain dispatch record for queued run")
				require.Equal(t, uint64(0), orch.Gateway().CurrentConnGen(env.Id), "socket must be absent during reconnect grace")

				var opErr error
				switch op {
				case "InterruptByResponsePost":
					opErr = orch.InterruptByResponsePost(rctx, run.ResponsePostId)
				case "InterruptThread":
					opErr = orch.InterruptThread(rctx, th.Id, "user_stopped")
				case "ArchiveThread":
					_, opErr = orch.ArchiveThread(rctx, th.Id)
				case "DeleteThread":
					opErr = orch.DeleteThread(rctx, th.Id)
				}
				require.ErrorIs(t, opErr, ErrRunnerNotConnected,
					"dispatched queued run must NEVER fall back to local offline cancel after real disconnect (%s)", op)

				// Run MUST remain queued (never unilaterally interrupted) and thread unarchived/undeleted!
				gotRun, err := baseStore.GetRun(rctx, run.Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRunStatusQueued, gotRun.Status,
					"dispatched queued run must stay queued after ErrRunnerNotConnected (%s)", op)
				gotTh, err := baseStore.GetThread(rctx, th.Id)
				require.NoError(t, err)
				assert.Zero(t, gotTh.ArchivedAt)
				assert.Zero(t, gotTh.DeleteAt)

				// Replacement runner reconnects reporting the still-executing queued run in
				// active_runs -> run stays intact and is now owned by the replacement connection!
				ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: run.Id}}, true)
				defer func() { _ = ws2.Close() }()
				require.Eventually(t, func() bool {
					return orch.isHelloCompletedForCurrentConn(env.Id)
				}, 2*time.Second, 15*time.Millisecond)
				gotRunAfterReconnect, err := baseStore.GetRun(rctx, run.Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRunStatusQueued, gotRunAfterReconnect.Status)
			})
		}
	})

	t.Run("Major2_approval_projection_and_terminal_finalization_serialize_under_lockRun", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R11 M2 LockRun Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Serialize approval projection vs finalizeRun",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"r11_m2_req","kind":"approval","payload":{"command":"echo hi"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Pause respondRuntimeRequestLocal right AFTER ConfirmRuntimeRequestDeliveryFenced commits
		// and BEFORE applyRuntimeRequestDeliveredSideEffects runs, while it holds o.lockRun(run.Id)!
		afterConfirm := make(chan struct{})
		releaseConfirm := make(chan struct{})
		var pausedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onAfterConfirmDelivery = func(_, _, reqID string, confirmed bool) {
			if reqID == reqs[0].Id && confirmed && pausedOnce.CompareAndSwap(false, true) {
				close(afterConfirm)
				<-releaseConfirm
			}
		}
		hookStore.mu.Unlock()

		host.pub.Reset()
		approveDone := make(chan error, 1)
		go func() {
			_, aErr := orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			approveDone <- aErr
		}()

		<-afterConfirm
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		// While respondRuntimeRequestLocal is paused between DB commit and projection, fire
		// EventRunCompleted (finalizeRun) concurrently! Because BOTH serialize on o.lockRun(run.Id),
		// finalizeRun MUST block until approval projection completes, so WS events arrive in strict
		// order (approval/continue BEFORE terminal end) and NO stale live stream is recreated!
		completeDone := make(chan error, 1)
		go func() {
			completeDone <- orch.onRunnerEventWithGen(context.Background(), env.Id, orch.Gateway().CurrentConnGen(env.Id), &RunnerEventPayload{
				Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"final_text":"Done cleanly"}`),
			}, 3)
		}()

		select {
		case cErr := <-completeDone:
			t.Fatalf("finalizeRun must wait on o.lockRun(run.Id) until approval projection finishes; returned early: %v", cErr)
		case <-time.After(60 * time.Millisecond):
		}

		close(releaseConfirm)
		require.NoError(t, <-approveDone)
		require.NoError(t, <-completeDone)

		// No live stream may remain after terminal completion!
		_, stillHasStream := orch.GetRunStreamSnapshot(run.Id)
		assert.False(t, stillHasStream, "delayed approval projection must NEVER recreate a live running stream after terminal end")

		// Verify strict WS ordering: last control event for ResponsePostId is "end" (never "continue" after "end")!
		var controls []string
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["post_id"] == run.ResponsePostId {
				if ctrl, ok := ev.Event.GetData()["control"].(string); ok && ctrl != "" {
					controls = append(controls, ctrl)
				}
			}
		}
		require.NotEmpty(t, controls)
		assert.Equal(t, "end", controls[len(controls)-1],
			"final WebSocket control event must strictly be 'end', got sequence: %v", controls)
	})

	t.Run("Major2_force_suspend_serializes_with_post_confirm_approval_projection_under_lockRun", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R12 M2 ForceSuspend Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Serialize approval projection vs force-suspend",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"r12_m2_susp","kind":"approval","payload":{"command":"echo suspend"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Pause RespondRuntimeRequest strictly AFTER ConfirmRuntimeRequestDeliveryFenced commits
		// and BEFORE applyRuntimeRequestDeliveredSideEffects projects (while holding o.lockRun)!
		afterConfirm := make(chan struct{})
		releaseConfirm := make(chan struct{})
		var pausedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onAfterConfirmDelivery = func(_, _, reqID string, confirmed bool) {
			if reqID == reqs[0].Id && confirmed && pausedOnce.CompareAndSwap(false, true) {
				close(afterConfirm)
				<-releaseConfirm
			}
		}
		hookStore.mu.Unlock()

		host.pub.Reset()
		approveDone := make(chan error, 1)
		go func() {
			_, aErr := orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			approveDone <- aErr
		}()

		<-afterConfirm
		_ = waitForFrameType(t, frames, MsgServerRespondRequest)

		// Concurrently force-suspend the environment! InterruptAllActiveRuns marks the run
		// interrupted in DB and cancelTrackedEnvStreams MUST block on o.lockRun(run.Id) so a
		// delayed approval projection NEVER recreates a running stream or emits "continue" after "cancel"!
		suspendDone := make(chan error, 1)
		go func() {
			suspendDone <- orch.SuspendEnvironmentByID(rctx, env.Id, 0, true)
		}()

		// Deterministic barrier (Minor #8): wait until force-suspend has actually committed
		// InterruptAllActiveRuns in Postgres (so run.Status == interrupted and force-suspend has
		// reached cancelTrackedEnvStreams waiting on o.lockRun(run.Id)), verify suspendDone has
		// NOT returned yet, then release the paused approval!
		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRun(rctx, run.Id)
			return gErr == nil && r != nil && r.Status == model.AgentRunStatusInterrupted
		}, 2*time.Second, 5*time.Millisecond, "force-suspend must commit terminal interrupted status in Postgres")
		select {
		case sErr := <-suspendDone:
			t.Fatalf("force-suspend cancelTrackedEnvStreams must wait on o.lockRun(run.Id); finished early: %v", sErr)
		default:
		}

		close(releaseConfirm)
		require.NoError(t, <-approveDone)
		require.NoError(t, <-suspendDone)

		// No live stream may be recreated after force-suspend!
		_, stillHasStream := orch.GetRunStreamSnapshot(run.Id)
		assert.False(t, stillHasStream, "delayed approval projection must NEVER recreate a live running stream after force-suspend")

		// Final control event for ResponsePostId must strictly be "cancel" and ZERO "continue"
		// controls may have been emitted after force-suspend committed terminal status!
		var controls []string
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["post_id"] == run.ResponsePostId {
				if ctrl, ok := ev.Event.GetData()["control"].(string); ok && ctrl != "" {
					controls = append(controls, ctrl)
				}
			}
		}
		require.NotEmpty(t, controls)
		assert.NotContains(t, controls, "continue",
			"delayed approval seeing terminal interrupted status must emit ZERO 'continue' controls, got: %v", controls)
		assert.Equal(t, "cancel", controls[len(controls)-1],
			"final WebSocket control event must strictly be 'cancel' after force-suspend, got sequence: %v", controls)
	})

	t.Run("Major4_pre_cas_flush_fails_safely_and_cross_pod_sweep_preserves_full_suffix", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		indetStoreA := &indeterminateCommitStore{memHarnessStore: baseStore}
		host := newFakeAppHost()

		// Pod A holds the live projector buffer; Pod B is a completely separate Orchestrator
		// sharing the same DB (baseStore) and shared post store (host) with ZERO local stream
		// buffer or pendingFinalTextByRun entry!
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: indetStoreA, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchA.Shutdown)
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
		})
		t.Cleanup(orchB.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orchA.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Cross-pod durable suffix flush",
		})
		require.NoError(t, err)
		require.NoError(t, orchA.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))
		const fullText = "Checkpointed prefix + uncheckpointed critical tail visible on Pod B"
		require.NoError(t, orchA.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"delta":"` + fullText + `"}`),
		}, 2))
		host.mu.Lock()
		host.posts[run.ResponsePostId].Message = "Checkpointed prefix"
		host.mu.Unlock()

		// (a) Pre-CAS content flush fails transiently -> InterruptByResponsePost MUST return the
		// error WITHOUT committing the terminal CAS (run stays running and retryable)!
		host.mu.Lock()
		host.updatePostErr = errors.New("pre-cas post store unavailable")
		host.mu.Unlock()

		preFlushErr := orchA.InterruptByResponsePost(rctx, run.ResponsePostId)
		require.Error(t, preFlushErr)
		runAfterPreFail, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, runAfterPreFail.Status,
			"pre-CAS content flush failure must leave run active and retryable instead of losing suffix")
		assert.False(t, runAfterPreFail.PostRepairPending)

		// (b) Restore post store, arm indeterminate terminal commit ACK loss on Pod A ->
		// pre-CAS flush persists fullText into shared Posts.Message (without marking terminal),
		// Pod A's terminal CAS commits with repair marker and returns synthetic connection reset,
		// and DIFFERENT Pod B (zero local pendingFinalText!) wins the first repairPendingOrphanPosts!
		host.mu.Lock()
		host.updatePostErr = nil
		host.mu.Unlock()
		indetStoreA.targetRunID = run.Id
		indetStoreA.failOnce.Store(true)

		indetErr := orchA.InterruptByResponsePost(rctx, run.ResponsePostId)
		require.Error(t, indetErr)

		// Confirm Pod B has zero local pendingFinalText for this run!
		assert.Empty(t, orchB.pendingFinalText(run.Id))

		// Pod B runs repairPendingOrphanPosts FIRST -> finalized post MUST preserve exact fullText!
		orchB.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))

		repairedRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, repairedRun.Status)
		assert.False(t, repairedRun.PostRepairPending)
		assert.Equal(t, "user_stopped", repairedRun.ErrorCode)

		repairedPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, string(model.AgentRunStatusInterrupted), repairedPost.GetProp("harness_status"))
		assert.Equal(t, fullText, repairedPost.Message,
			"Major #4: Pod B winning repairPendingOrphanPosts after Pod A's indeterminate commit must preserve full pre-CAS flushed suffix verbatim")
	})

	t.Run("Major4_cold_resuming_pod_preserves_persisted_prefix_for_short_long_and_unhydrated_tails", func(t *testing.T) {
		const persistedPrefix = "persisted-prefix-"
		cases := []struct {
			name              string
			tail              string
			failGetPostOnText bool
		}{
			{
				name: "short_tail_shorter_than_prefix",
				tail: "-tail",
			},
			{
				name: "long_tail_longer_than_prefix",
				tail: "-very-long-resumed-tail-longer-than-prefix",
			},
			{
				name:              "unhydrated_tail_when_getpost_failed_on_delta",
				tail:              "-unhydrated-tail",
				failGetPostOnText: true,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				indetStoreA := &indeterminateCommitStore{memHarnessStore: baseStore}
				host := newFakeAppHost()

				// Cold Pod A (NEVER saw EventRunStarted or earlier deltas) + separate Pod B (zero local state).
				orchA := NewOrchestrator(OrchestratorConfig{
					Store: indetStoreA, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
				})
				t.Cleanup(orchA.Shutdown)
				orchB := NewOrchestrator(OrchestratorConfig{
					Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
				})
				t.Cleanup(orchB.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				env, _, err := orchA.EnsureUserEnvironment(rctx, ownerID)
				require.NoError(t, err)

				// Seed an already-running turn and a persisted response post prefix in shared storage
				// WITHOUT touching orchA's local projector (simulating cold resuming Pod A after failover!).
				th, err := baseStore.SaveThread(rctx, &model.AgentThread{
					Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
					ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
					DriverKind: model.AgentDriverCodex,
				})
				require.NoError(t, err)
				postID := model.NewId()
				host.mu.Lock()
				host.posts[postID] = &model.Post{
					Id:        postID,
					ChannelId: th.ChannelId,
					UserId:    th.BotUserId,
					Message:   persistedPrefix,
				}
				host.mu.Unlock()
				run, err := baseStore.SaveRun(rctx, &model.AgentRun{
					Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
					Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
				})
				require.NoError(t, err)

				// Cold Pod A receives ONLY post-reconnect delta tail!
				if tc.failGetPostOnText {
					host.mu.Lock()
					host.getPostErr = errors.New("transient GetPost failure during delta")
					host.mu.Unlock()
				}
				require.NoError(t, orchA.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
					Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id,
					Data: json.RawMessage(`{"delta":"` + tc.tail + `"}`),
				}, 10))
				if tc.failGetPostOnText {
					host.mu.Lock()
					host.getPostErr = nil
					host.mu.Unlock()
				}

				// Pod A loses terminal CAS commit ACK -> Pod B wins the first repairPendingOrphanPosts!
				indetStoreA.targetRunID = run.Id
				indetStoreA.failOnce.Store(true)
				require.Error(t, orchA.InterruptByResponsePost(rctx, postID))

				assert.Empty(t, orchB.pendingFinalText(run.Id), "Pod B has zero local captured text")
				orchB.repairPendingOrphanPosts(store.RequestContextWithMaster(rctx))

				expected := persistedPrefix + tc.tail
				repairedPost, err := host.GetPost(rctx, postID)
				require.NoError(t, err)
				assert.Equal(t, string(model.AgentRunStatusInterrupted), repairedPost.GetProp("harness_status"))
				assert.Equal(t, expected, repairedPost.Message,
					"cold resuming pod must preserve BOTH persisted prefix and new tail verbatim (%s)", tc.name)
			})
		}
	})
}

func TestCrossPod_Round14CodexFindings(t *testing.T) {
	t.Run("Major1_grace_expiry_and_queued_cancel_do_not_ABBA_deadlock", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 hookStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 35 * time.Millisecond,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R14 M1 ABBA Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "ABBA deadlock check",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		// Create an undispatched queued run (run2) on the same thread so cancelRunLocallyLocked
		// takes lockRun(run2.Id) -> WithEnvConnGen(envMu) while grace expiry fires concurrently
		// and takes envMu -> release envMu -> cancelTrackedEnvStreams -> lockRun!
		post2ID := model.NewId()
		host.mu.Lock()
		host.posts[post2ID] = &model.Post{Id: post2ID, ChannelId: th.ChannelId, UserId: th.BotUserId}
		host.mu.Unlock()
		run2, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: post2ID,
		})
		require.NoError(t, err)
		orch.trackRun(env.Id, RunProjectionMeta{
			RunID: run2.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: post2ID,
		})

		// Pause queued cancel AFTER GetRun returns the active queued row while holding
		// lockRun(run2.Id) right BEFORE acquiring WithEnvConnGen(envMu) (Minor #9)!
		enteredLockRun := make(chan struct{})
		releaseLockRun := make(chan struct{})
		var pausedOnce atomic.Bool
		hookStore.mu.Lock()
		hookStore.onAfterGetRun = func(id string, got *model.AgentRun) {
			if id == run2.Id && got != nil && got.Status == model.AgentRunStatusQueued && pausedOnce.CompareAndSwap(false, true) {
				close(enteredLockRun)
				<-releaseLockRun
			}
		}
		hookStore.mu.Unlock()

		cancelDone := make(chan error, 1)
		go func() {
			cancelDone <- orch.cancelRunLocallyLocked(store.RequestContextWithMaster(rctx), th, run2, "user_stopped", "Stopped", model.GetMillis(), model.AgentRunStatusQueued, 0, false)
		}()
		<-enteredLockRun

		// Signal graceDone AFTER the grace-expiry callback returns so we assert BOTH cancelDone
		// AND graceDone complete cleanly without ABBA deadlock (Minor #10).
		graceDone := make(chan struct{})
		var graceSignaled atomic.Bool
		origOnExpired := orch.Gateway().cfg.OnDisconnectExpiredRuns
		orch.Gateway().mu.Lock()
		orch.Gateway().cfg.OnDisconnectExpiredRuns = func(ctx context.Context, envID string, expiredGen uint64, interruptedRuns []*model.AgentRun) {
			if origOnExpired != nil {
				origOnExpired(ctx, envID, expiredGen, interruptedRuns)
			}
			if envID == env.Id && graceSignaled.CompareAndSwap(false, true) {
				close(graceDone)
			}
		}
		orch.Gateway().mu.Unlock()

		// Disconnect ws -> grace timer expires in 35ms while queued cancel holds lockRun(run2.Id)!
		_ = ws.Close()
		require.Eventually(t, func() bool {
			r1, gErr := baseStore.GetRun(rctx, run.Id)
			return gErr == nil && r1 != nil && r1.Status == model.AgentRunStatusInterrupted
		}, 2*time.Second, 10*time.Millisecond, "grace expiry DB cleanup must complete without blocking on lockRun")

		// Release queued cancel so it acquires WithEnvConnGen(envMu) -> BOTH cancelDone AND
		// graceDone MUST complete cleanly with ZERO deadlock!
		close(releaseLockRun)
		select {
		case cErr := <-cancelDone:
			_ = cErr
		case <-time.After(2 * time.Second):
			t.Fatal("ABBA deadlock between queued cancel (lockRun -> envMu) and grace expiry (envMu -> lockRun)")
		}
		select {
		case <-graceDone:
		case <-time.After(2 * time.Second):
			t.Fatal("grace-expiry callback did not complete cleanly (ABBA deadlock on lockRun)")
		}
	})

	t.Run("Major2_incomplete_hello_and_transient_getrun_error_never_clear_dispatch_or_redispatch", func(t *testing.T) {
		for _, mode := range []string{"transient_getrun_error", "legacy_incomplete_hello"} {
			t.Run(mode, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
				host := newFakeAppHost()
				orch := NewOrchestrator(OrchestratorConfig{
					Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "R14 M2 " + mode,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)

				// Connect runner 1 and dispatch a queued run (before run.started arrives).
				ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				_, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
					DriverKind: model.AgentDriverCodex, InitialPrompt: "Never redispatch on " + mode,
				})
				require.NoError(t, err)
				_ = waitForFrameType(t, frames1, MsgServerStartTurn)

				// Disconnect runner 1 cleanly -> dispatch record MUST stay retained.
				_ = ws1.Close()
				require.Eventually(t, func() bool {
					return !orch.Gateway().IsConnected(env.Id)
				}, 2*time.Second, 10*time.Millisecond)
				require.True(t, orch.isRunDispatched(run.Id))

				var ws2 *websocket.Conn
				var frames2 chan Envelope
				if mode == "transient_getrun_error" {
					// Fail GetRun once during ws2's hello validation of run -> reconcileEligible=false!
					var failOnce atomic.Bool
					failOnce.Store(true)
					hookStore.mu.Lock()
					hookStore.onGetRun = func(id string) error {
						if id == run.Id && orch.Gateway().IsConnected(env.Id) && failOnce.CompareAndSwap(true, false) {
							return errors.New("transient getrun error during hello")
						}
						return nil
					}
					hookStore.mu.Unlock()
					ws2, frames2 = connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: run.Id}}, true)
				} else {
					// Legacy runner sends active_runs_complete: false omitting the queued run!
					ws2, frames2 = connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, false)
				}
				defer func() { _ = ws2.Close() }()

				// Assert ZERO duplicate server.start_turn arrives on ws2 AND prior dispatch record is retained!
				select {
				case f := <-frames2:
					if f.Type == MsgServerStartTurn {
						t.Fatalf("incomplete/unverified hello (%s) must NEVER re-dispatch executing queued run: %+v", mode, f)
					}
				case <-time.After(120 * time.Millisecond):
				}
				assert.True(t, orch.isRunDispatched(run.Id),
					"incomplete/unverified hello (%s) must NOT clear prior dispatchedRuns record", mode)
			})
		}
	})

	t.Run("Major3_unverified_replacement_socket_cannot_satisfy_cancel_across_all_four_ops", func(t *testing.T) {
		ops := []string{"InterruptByResponsePost", "InterruptThread", "ArchiveThread", "DeleteThread"}
		for _, op := range ops {
			t.Run(op, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
				host := newFakeAppHost()
				orch := NewOrchestrator(OrchestratorConfig{
					Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "single-node",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "R14 M3 " + op,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)

				// Dispatch a queued run on gen=1 (before run.started arrives).
				ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
					DriverKind: model.AgentDriverCodex, InitialPrompt: "Gen-bound cancel " + op,
				})
				require.NoError(t, err)
				_ = waitForFrameType(t, frames1, MsgServerStartTurn)

				// Pause the cancel operation BEFORE generation selection (on GetThread inside
				// thread lock), replace ws1 with an UNVERIFIED replacement socket ws2 (dialed
				// WITHOUT sending runner.hello yet so gen=2 has NOT claimed run!), then release!
				enteredOp := make(chan struct{})
				releaseOp := make(chan struct{})
				var pausedOnce atomic.Bool
				hookStore.mu.Lock()
				hookStore.onAfterGetThread = func(id string, _ *model.AgentThread) {
					if id == th.Id && pausedOnce.CompareAndSwap(false, true) {
						close(enteredOp)
						<-releaseOp
					}
				}
				hookStore.mu.Unlock()

				opErrCh := make(chan error, 1)
				go func() {
					switch op {
					case "InterruptByResponsePost":
						opErrCh <- orch.InterruptByResponsePost(rctx, run.ResponsePostId)
					case "InterruptThread":
						opErrCh <- orch.InterruptThread(rctx, th.Id, "user_stopped")
					case "ArchiveThread":
						_, aErr := orch.ArchiveThread(rctx, th.Id)
						opErrCh <- aErr
					case "DeleteThread":
						opErrCh <- orch.DeleteThread(rctx, th.Id)
					}
				}()
				<-enteredOp

				// Disconnect ws1 and connect an unverified replacement socket ws2 (NO runner.hello!).
				_ = ws1.Close()
				require.Eventually(t, func() bool {
					return !orch.Gateway().IsConnected(env.Id)
				}, 2*time.Second, 10*time.Millisecond)

				ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					orch.Gateway().ServeRunnerWS(w, r)
				}))
				t.Cleanup(ts2.Close)
				ws2, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts2.URL, "http"), http.Header{
					"Authorization":               []string{"Bearer " + rawToken},
					"X-Bettermost-Environment-Id": []string{env.Id},
				})
				require.NoError(t, err)
				t.Cleanup(func() { _ = ws2.Close() })
				require.Eventually(t, func() bool {
					return orch.Gateway().CurrentConnGen(env.Id) > 1
				}, 2*time.Second, 10*time.Millisecond)

				ws2Frames := make(chan Envelope, 8)
				go func() {
					for {
						var f Envelope
						if rErr := ws2.ReadJSON(&f); rErr != nil {
							return
						}
						ws2Frames <- f
					}
				}()

				close(releaseOp)
				opErr := <-opErrCh
				require.ErrorIs(t, opErr, ErrRunnerNotConnected,
					"unverified replacement socket must reject cancel with ErrRunnerNotConnected (%s)", op)

				// ZERO server.interrupt_turn frames may be sent to the unverified replacement!
				select {
				case f := <-ws2Frames:
					if f.Type == MsgServerInterruptTurn {
						t.Fatalf("unverified replacement socket must NEVER receive server.interrupt_turn (%s): %+v", op, f)
					}
				case <-time.After(80 * time.Millisecond):
				}

				// Run MUST stay queued and thread unarchived/undeleted!
				gotRun, err := baseStore.GetRun(rctx, run.Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRunStatusQueued, gotRun.Status)
				gotTh, err := baseStore.GetThread(rctx, th.Id)
				require.NoError(t, err)
				assert.Zero(t, gotTh.ArchivedAt)
				assert.Zero(t, gotTh.DeleteAt)
			})
		}
	})

	t.Run("Major4_cross_pod_handoff_and_failed_master_read_suppress_delayed_continue", func(t *testing.T) {
		t.Run("handoff_to_pod_b_cancels_before_pod_a_projects", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			hookStoreA := &hookedHarnessStore{memHarnessStore: baseStore}
			host := newFakeAppHost()

			// Clustered mode on Pod A & Pod B sharing baseStore + host over in-memory cluster bus.
			bus := newInMemoryClusterBus()
			nodeA := bus.addNode("pod-a")
			nodeB := bus.addNode("pod-b")
			routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport:             nodeA,
				KeyFn:                 testRouterKey,
				ClusterNameFn:         func() string { return "ha-r14-m4" },
				CommandRPCTimeout:     2 * time.Second,
				StreamSnapshotTimeout: 250 * time.Millisecond,
			})
			routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport:             nodeB,
				KeyFn:                 testRouterKey,
				ClusterNameFn:         func() string { return "ha-r14-m4" },
				CommandRPCTimeout:     2 * time.Second,
				StreamSnapshotTimeout: 250 * time.Millisecond,
			})
			orchA := NewOrchestrator(OrchestratorConfig{
				Store: hookStoreA, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a", RunnerRouter: routerA,
			})
			t.Cleanup(orchA.Shutdown)
			orchB := NewOrchestrator(OrchestratorConfig{
				Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b", RunnerRouter: routerB,
			})
			t.Cleanup(orchB.Shutdown)
			routerA.BindLocalHandler(orchA)
			routerB.BindLocalHandler(orchB)
			nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
			nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
			nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
			nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R14 M4 Handoff Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)

			wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsA.Close() }()

			th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Cross-pod delayed continue",
			})
			require.NoError(t, err)
			_ = waitForFrameType(t, framesA, MsgServerStartTurn)
			sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{
				Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
				Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"native_request_id":"r14_m4_req","kind":"approval","payload":{"command":"ls"}}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
			require.NoError(t, err)
			require.Len(t, reqs, 1)

			// Pause Pod A right BEFORE ExecuteFencedForEnvAndRun acquires the cross-pod row lock
			// (after ConfirmRuntimeRequestDeliveryFenced already committed!).
			var confirmCommitted atomic.Bool
			afterActiveRunRead := make(chan struct{})
			releasePodA := make(chan struct{})
			var pausedOnce atomic.Bool
			hookStoreA.mu.Lock()
			hookStoreA.onAfterConfirmDelivery = func(_, _, reqID string, confirmed bool) {
				if reqID == reqs[0].Id && confirmed {
					confirmCommitted.Store(true)
				}
			}
			hookStoreA.onBeforeExecuteFenced = func(_, rID, _ string) {
				if confirmCommitted.Load() && rID == run.Id && pausedOnce.CompareAndSwap(false, true) {
					close(afterActiveRunRead)
					<-releasePodA
				}
			}
			hookStoreA.mu.Unlock()

			host.pub.Reset()
			approveDone := make(chan error, 1)
			go func() {
				_, aErr := orchA.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
				approveDone <- aErr
			}()

			<-afterActiveRunRead
			_ = waitForFrameType(t, framesA, MsgServerRespondRequest)

			// Runner hands off to Pod B (ConnectedNodeId = "pod-b") and Pod B force-suspends/cancels the run!
			wsB, _ := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: run.Id}}, true)
			defer func() { _ = wsB.Close() }()
			require.Eventually(t, func() bool {
				curEnv, gErr := baseStore.GetEnvironment(rctx, env.Id)
				return gErr == nil && curEnv != nil && curEnv.ConnectedNodeId == "pod-b"
			}, 2*time.Second, 10*time.Millisecond)
			require.NoError(t, orchB.SuspendEnvironmentByID(rctx, env.Id, 0, true))

			// Release Pod A -> its GetEnvironment ownership check MUST abort projection so ZERO "continue" is published!
			close(releasePodA)
			require.NoError(t, <-approveDone)

			var controls []string
			for _, ev := range host.pub.Events() {
				if ev.Event.GetData()["post_id"] == run.ResponsePostId {
					if ctrl, ok := ev.Event.GetData()["control"].(string); ok && ctrl != "" {
						controls = append(controls, ctrl)
					}
				}
			}
			assert.NotContains(t, controls, "continue",
				"Pod A must NEVER publish delayed 'continue' after ownership moved to Pod B and Pod B cancelled, got: %v", controls)
		})

		t.Run("failed_master_read_aborts_approval_projection", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
			host := newFakeAppHost()
			orch := NewOrchestrator(OrchestratorConfig{
				Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
			})
			t.Cleanup(orch.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R14 M4 ReadErr Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
			defer func() { _ = ws.Close() }()

			th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Failed master read aborts continue",
			})
			require.NoError(t, err)
			_ = waitForFrameType(t, frames, MsgServerStartTurn)
			sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
				Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
			})
			_ = waitForFrameType(t, frames, MsgServerAck)
			sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
				Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"native_request_id":"r14_m4_err","kind":"approval","payload":{"command":"ls"}}`),
			})
			_ = waitForFrameType(t, frames, MsgServerAck)
			reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
			require.NoError(t, err)
			require.Len(t, reqs, 1)

			// Fail fenced master read inside applyRuntimeRequestDeliveredSideEffects right after commit!
			var confirmCommitted atomic.Bool
			hookStore.mu.Lock()
			hookStore.onAfterConfirmDelivery = func(_, _, reqID string, confirmed bool) {
				if reqID == reqs[0].Id && confirmed {
					confirmCommitted.Store(true)
				}
			}
			hookStore.onExecuteFencedErr = func(_, rID, _ string) error {
				if confirmCommitted.Load() && rID == run.Id {
					return errors.New("master postgres read failed")
				}
				return nil
			}
			hookStore.mu.Unlock()

			host.pub.Reset()
			_, err = orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			require.NoError(t, err)
			_ = waitForFrameType(t, frames, MsgServerRespondRequest)

			for _, ev := range host.pub.Events() {
				if ev.Event.GetData()["post_id"] == run.ResponsePostId {
					assert.NotEqual(t, "continue", ev.Event.GetData()["control"],
						"failed master GetRun must fail closed and NOT emit 'continue'")
				}
			}
		})
	})

	t.Run("Major5_exact_prefix_tail_merge_and_idempotent_retry_after_cas_failure", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// (a) Persisted "ha" + unhydrated tail "ha!" -> MUST merge to "haha!" (NO strings.HasPrefix bug!).
		th1, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		post1ID := model.NewId()
		host.mu.Lock()
		host.posts[post1ID] = &model.Post{Id: post1ID, ChannelId: th1.ChannelId, UserId: th1.BotUserId, Message: "ha"}
		host.getPostErr = errors.New("transient getpost error on delta")
		host.mu.Unlock()
		run1, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th1.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: post1ID,
		})
		require.NoError(t, err)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th1.Id, RunID: run1.Id, Data: json.RawMessage(`{"delta":"ha!"}`),
		}, 10))
		host.mu.Lock()
		host.getPostErr = nil
		host.mu.Unlock()

		require.NoError(t, orch.InterruptByResponsePost(rctx, post1ID))
		p1, err := host.GetPost(rctx, post1ID)
		require.NoError(t, err)
		assert.Equal(t, "haha!", p1.Message, "persisted 'ha' + unhydrated tail 'ha!' must produce 'haha!' verbatim")

		// (b) Pre-CAS flush succeeds, then UpdateRunStatusFromExpected fails WITHOUT committing ->
		// retry runs and tail MUST appear strictly ONCE (never duplicated!).
		failCASStore := &failCASOnceStore{memHarnessStore: baseStore}
		orchRetry := NewOrchestrator(OrchestratorConfig{
			Store: failCASStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchRetry.Shutdown)

		th2, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		post2ID := model.NewId()
		host.mu.Lock()
		host.posts[post2ID] = &model.Post{Id: post2ID, ChannelId: th2.ChannelId, UserId: th2.BotUserId, Message: "prefix-"}
		host.getPostErr = errors.New("transient getpost error on delta")
		host.mu.Unlock()
		run2, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th2.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: post2ID,
		})
		require.NoError(t, err)

		require.NoError(t, orchRetry.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th2.Id, RunID: run2.Id, Data: json.RawMessage(`{"delta":"tail"}`),
		}, 10))
		host.mu.Lock()
		host.getPostErr = nil
		host.mu.Unlock()

		failCASStore.targetRunID = run2.Id
		failCASStore.failOnce.Store(true)
		require.Error(t, orchRetry.InterruptByResponsePost(rctx, post2ID))
		// Pre-CAS flush already wrote "prefix-tail" and marked the stream hydrated!
		p2Mid, err := host.GetPost(rctx, post2ID)
		require.NoError(t, err)
		assert.Equal(t, "prefix-tail", p2Mid.Message)

		// Retry -> succeeds and MUST keep "prefix-tail" (NEVER "prefix-tailtail"!).
		require.NoError(t, orchRetry.InterruptByResponsePost(rctx, post2ID))
		p2Final, err := host.GetPost(rctx, post2ID)
		require.NoError(t, err)
		assert.Equal(t, "prefix-tail", p2Final.Message, "CAS-failure retry must NEVER duplicate flushed tail")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), p2Final.GetProp("harness_status"))
	})

	t.Run("Major6_failed_hydration_never_overwrites_on_checkpoint_or_terminal_and_paused_delta_never_recreates_stream", func(t *testing.T) {
		t.Run("checkpoint_and_terminal_preserve_prefix_across_transient_hydration_failure", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			host := newFakeAppHost()
			orch := NewOrchestrator(OrchestratorConfig{
				Store:               baseStore,
				Host:                host,
				Provisioner:         NewBYOProvisioner(),
				NodeID:              "pod-a",
				PostCheckpointEvery: 1 * time.Millisecond,
			})
			t.Cleanup(orch.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
			require.NoError(t, err)
			th, err := baseStore.SaveThread(rctx, &model.AgentThread{
				Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
				ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
				DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "persisted-prefix-"}
			host.getPostErr = errors.New("transient GetPost outage")
			host.mu.Unlock()
			run, err := baseStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
			})
			require.NoError(t, err)

			// Delta 1 fails hydration -> checkpoint interval elapses -> Delta 2 triggers checkpoint
			// while GetPost STILL fails -> checkpoint MUST NOT overwrite "persisted-prefix-"!
			require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"part1-"}`),
			}, 10))
			time.Sleep(5 * time.Millisecond)
			require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"part2"}`),
			}, 11))

			host.mu.Lock()
			assert.Equal(t, "persisted-prefix-", host.posts[postID].Message,
				"checkpoint must NEVER overwrite persisted prefix while stream is unhydrated")
			host.mu.Unlock()

			// PersistRunTerminal (via EventRunCompleted) while GetPost STILL fails MUST return an
			// error and leave persisted-prefix- intact!
			termErr := orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
			}, 12)
			require.Error(t, termErr)
			host.mu.Lock()
			assert.Equal(t, "persisted-prefix-", host.posts[postID].Message)
			host.getPostErr = nil
			host.mu.Unlock()

			// Once GetPost recovers, EventRunCompleted hydrates persisted-prefix- + part1-part2!
			require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
			}, 12))
			finalPost, err := host.GetPost(rctx, postID)
			require.NoError(t, err)
			assert.Equal(t, "persisted-prefix-part1-part2", finalPost.Message)
			assert.Equal(t, string(model.AgentRunStatusCompleted), finalPost.GetProp("harness_status"))
		})

		t.Run("cold_delta_paused_in_getpost_never_recreates_force_suspended_stream", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			host := newFakeAppHost()
			orch := NewOrchestrator(OrchestratorConfig{
				Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
			})
			t.Cleanup(orch.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
			require.NoError(t, err)
			th, err := baseStore.SaveThread(rctx, &model.AgentThread{
				Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
				ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
				DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "persisted-prefix-"}
			host.mu.Unlock()
			run, err := baseStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
			})
			require.NoError(t, err)

			// Pause cold EventTextDelta right inside GetPost!
			inGetPost := make(chan struct{})
			releaseGetPost := make(chan struct{})
			var pausedOnce atomic.Bool
			host.mu.Lock()
			host.onGetPost = func(id string) error {
				if id == postID && pausedOnce.CompareAndSwap(false, true) {
					close(inGetPost)
					<-releaseGetPost
				}
				return nil
			}
			host.mu.Unlock()

			deltaDone := make(chan error, 1)
			go func() {
				deltaDone <- orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
					Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"late-tail"}`),
				}, 10)
			}()
			<-inGetPost

			// Force-suspend cancels the run while EventTextDelta is paused inside GetPost!
			suspendDone := make(chan error, 1)
			go func() {
				suspendDone <- orch.SuspendEnvironmentByID(rctx, env.Id, 0, true)
			}()
			require.Eventually(t, func() bool {
				r, gErr := baseStore.GetRun(rctx, run.Id)
				return gErr == nil && r != nil && r.Status == model.AgentRunStatusInterrupted
			}, 2*time.Second, 5*time.Millisecond)

			close(releaseGetPost)
			require.NoError(t, <-deltaDone)
			require.NoError(t, <-suspendDone)

			_, hasStream := orch.GetRunStreamSnapshot(run.Id)
			assert.False(t, hasStream, "cold EventTextDelta paused in GetPost must NEVER recreate a stream after force-suspend")
		})
	})
}

func TestCrossPod_Round15CodexFindings(t *testing.T) {
	t.Run("Major1_grace_expiry_immutable_run_set_and_fenced_degraded_status", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 baseStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 35 * time.Millisecond,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M1 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		gen1 := orch.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, gen1)
		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "gen 1 run",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)

		// Pause gen-1 grace expiry right AFTER SQL cleanup releases envMu, BEFORE callback and
		// degraded status publication!
		afterDBCleanup := make(chan struct{})
		releaseGen1Callback := make(chan struct{})
		var pausedGen1 atomic.Bool
		orch.Gateway().mu.Lock()
		orch.Gateway().onAfterGraceDBCleanup = func(envID string, expiredGen uint64) {
			if envID == env.Id && expiredGen == gen1 && pausedGen1.CompareAndSwap(false, true) {
				close(afterDBCleanup)
				<-releaseGen1Callback
			}
		}
		orch.Gateway().mu.Unlock()

		// Disconnect gen 1 and wait until SQL cleanup finishes and pauses at afterDBCleanup.
		_ = ws1.Close()
		select {
		case <-afterDBCleanup:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for gen-1 grace DB cleanup barrier")
		}
		gotRun1, err := baseStore.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusInterrupted, gotRun1.Status)

		// Gen 2 connects, publishes "ready", and admits a queued run (tracked BEFORE dispatch so
		// it has NO dispatchedRuns entry yet — the exact Round 15 Major #1 window!).
		host.pub.Reset()
		ws2, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws2.Close() }()

		post2ID := model.NewId()
		host.mu.Lock()
		host.posts[post2ID] = &model.Post{Id: post2ID, ChannelId: th.ChannelId, UserId: th.BotUserId}
		host.mu.Unlock()
		run2, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued, TriggerPostId: model.NewId(), ResponsePostId: post2ID,
		})
		require.NoError(t, err)
		orch.trackRun(env.Id, RunProjectionMeta{
			RunID: run2.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: post2ID,
		})

		// Release gen-1 callback and wait for run1's cancel projection to finish.
		close(releaseGen1Callback)
		require.Eventually(t, func() bool {
			orch.mu.Lock()
			_, run1Tracked := orch.activeRunMeta[run1.Id]
			orch.mu.Unlock()
			return !run1Tracked
		}, 2*time.Second, 10*time.Millisecond)
		// Brief yield for publishEnvStatusForGen(degraded) to execute on the gen-1 goroutine.
		time.Sleep(40 * time.Millisecond)

		// Assert gen-2's queued run2 stayed tracked and queued, with ZERO cancel events for post2ID!
		orch.mu.Lock()
		_, run2Tracked := orch.activeRunMeta[run2.Id]
		_, run2InEnv := orch.activeEnvRuns[env.Id][run2.Id]
		orch.mu.Unlock()
		assert.True(t, run2Tracked, "gen-1 grace callback must NEVER untrack gen-2's newly admitted queued run")
		assert.True(t, run2InEnv, "gen-1 grace callback must NEVER remove gen-2's run from activeEnvRuns")

		gotRun2, err := baseStore.GetRun(rctx, run2.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, gotRun2.Status)

		var lastEnvStatus string
		for _, ev := range host.pub.Events() {
			data := ev.Event.GetData()
			if data["post_id"] == post2ID {
				assert.NotEqual(t, "cancel", data["control"], "gen-1 grace callback must NEVER project cancel for gen-2's run")
			}
			if data["environment_id"] == env.Id {
				if st, ok := data["status"].(string); ok && st != "" {
					lastEnvStatus = st
				}
			}
		}
		assert.Equal(t, string(model.AgentEnvStatusReady), lastEnvStatus,
			"delayed gen-1 degraded broadcast must NEVER overwrite gen-2 ready status")
	})

	t.Run("Major2_cold_pod_never_redispatches_preexisting_queued_run_on_incomplete_hello", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M2 Cold Pod Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Runner connects to Pod A; StartTurn dispatches server.start_turn (run remains queued before run.started).
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Already executing on runner",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		// Pod A drops socket BEFORE run.started hits Postgres; runner reconnects to COLD Pod B
		// (empty orchB.dispatchedRuns, empty orchB.admittedOnGen) with a legacy incomplete hello!
		_ = wsA.Close()
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsB.Close() }()

		// Explicitly exercise ALL three dispatch boundaries on cold Pod B:
		// 1) hello drain (already triggered on connectMockAuthRunnerWithActiveRuns)
		// 2) periodic timer / tryDispatchNextQueued drain
		orchB.tryDispatchNextQueued(store.RequestContextWithMaster(rctx), th.Id)
		// 3) cross-pod HandleRemoteStartTurn RPC
		_, remoteErr := orchB.HandleRemoteStartTurn(context.Background(), env.Id, ServerStartTurnPayload{
			RunID:      run.Id,
			ThreadID:   th.Id,
			DriverKind: model.AgentDriverCodex,
			Prompt:     "Already executing on runner",
		})
		assert.ErrorIs(t, remoteErr, ErrRunnerNotConnected,
			"cold Pod B must refuse HandleRemoteStartTurn for pre-existing queued run on incomplete hello")

		// Assert ZERO server.start_turn frames were sent to wsB!
		select {
		case frame := <-framesB:
			if frame.Type == MsgServerStartTurn {
				t.Fatalf("cold Pod B unexpectedly re-dispatched server.start_turn on incomplete hello: %s", string(frame.Payload))
			}
		case <-time.After(150 * time.Millisecond):
		}

		// Positive control: a brand-new turn freshly admitted ON Pod B after legacy hello DOES dispatch!
		_, freshRun, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Freshly admitted on Pod B",
		})
		require.NoError(t, err)
		startFrame := waitForFrameType(t, framesB, MsgServerStartTurn)
		var startPayload ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
		assert.Equal(t, freshRun.Id, startPayload.RunID)
	})

	t.Run("Major3_live_interrupt_bound_to_verified_gen_for_queued_running_and_waiting_approval", func(t *testing.T) {
		statuses := []model.AgentRunStatus{
			model.AgentRunStatusQueued,
			model.AgentRunStatusRunning,
			model.AgentRunStatusWaitingApproval,
		}
		ops := []string{"InterruptByResponsePost", "InterruptThread", "ArchiveThread", "DeleteThread"}

		for _, status := range statuses {
			for _, op := range ops {
				t.Run(string(status)+"_"+op, func(t *testing.T) {
					baseStore := newMemHarnessStore()
					hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
					host := newFakeAppHost()
					orch := NewOrchestrator(OrchestratorConfig{
						Store:                 hookStore,
						Host:                  host,
						Provisioner:           NewBYOProvisioner(),
						NodeID:                "pod-a",
						DisconnectGracePeriod: 5 * time.Second,
					})
					t.Cleanup(orch.Shutdown)

					rctx := request.EmptyContext(host.Logger())
					ownerID := model.NewId()
					rawToken, hash, err := GenerateToken()
					require.NoError(t, err)
					env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
						Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M3 " + string(status) + "_" + op,
						ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
						AuthTokenHash: hash, WorkspaceRoot: "/workspace",
					})
					require.NoError(t, err)

					ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
					gen1 := orch.Gateway().CurrentConnGen(env.Id)
					require.NotZero(t, gen1)
					th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
						DriverKind: model.AgentDriverCodex, InitialPrompt: "Verify gen binding for " + string(status),
					})
					require.NoError(t, err)
					_ = waitForFrameType(t, frames1, MsgServerStartTurn)

					var pendingReqID string
					if status == model.AgentRunStatusRunning || status == model.AgentRunStatusWaitingApproval {
						sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{
							Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
						})
						_ = waitForFrameType(t, frames1, MsgServerAck)
					}
					if status == model.AgentRunStatusWaitingApproval {
						sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{
							Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
							Data: json.RawMessage(`{"native_request_id":"r15_m3_req","kind":"approval","payload":{"command":"ls"}}`),
						})
						_ = waitForFrameType(t, frames1, MsgServerAck)
						reqs, lErr := baseStore.ListRequestsByRun(rctx, run.Id)
						require.NoError(t, lErr)
						require.Len(t, reqs, 1)
						pendingReqID = reqs[0].Id
					}

					// Pause the operation right BEFORE generation selection (after loading the thread),
					// swap in an UNVERIFIED replacement socket (gen 2, NO runner.hello sent), then release!
					beforeGenSelect := make(chan struct{})
					releaseOp := make(chan struct{})
					var pausedOnce atomic.Bool
					hookStore.mu.Lock()
					hookStore.onAfterGetThread = func(id string, got *model.AgentThread) {
						if id == th.Id && got != nil && pausedOnce.CompareAndSwap(false, true) {
							close(beforeGenSelect)
							<-releaseOp
						}
					}
					hookStore.mu.Unlock()

					opErrCh := make(chan error, 1)
					go func() {
						switch op {
						case "InterruptByResponsePost":
							opErrCh <- orch.InterruptByResponsePost(rctx, run.ResponsePostId)
						case "InterruptThread":
							opErrCh <- orch.InterruptThread(rctx, th.Id, "user_stopped")
						case "ArchiveThread":
							_, aErr := orch.ArchiveThread(rctx, th.Id)
							opErrCh <- aErr
						case "DeleteThread":
							opErrCh <- orch.DeleteThread(rctx, th.Id)
						}
					}()

					<-beforeGenSelect

					// Close gen 1 and open raw unverified replacement socket gen 2 (NO runner.hello!).
					_ = ws1.Close()
					ts2 := httptest.NewServer(http.HandlerFunc(orch.Gateway().ServeRunnerWS))
					defer ts2.Close()
					ws2, _, dialErr := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts2.URL, "http"), http.Header{
						"Authorization":               {"Bearer " + rawToken},
						"X-Bettermost-Environment-Id": {env.Id},
					})
					require.NoError(t, dialErr)
					defer func() { _ = ws2.Close() }()
					frames2 := make(chan Envelope, 16)
					go func() {
						defer close(frames2)
						for {
							var f Envelope
							if rErr := ws2.ReadJSON(&f); rErr != nil {
								return
							}
							frames2 <- f
						}
					}()
					require.Eventually(t, func() bool {
						return orch.Gateway().CurrentConnGen(env.Id) > gen1
					}, 2*time.Second, 5*time.Millisecond)

					close(releaseOp)
					opErr := <-opErrCh
					assert.ErrorIs(t, opErr, ErrRunnerNotConnected, "%s/%s must reject unverified replacement socket", status, op)

					// Assert ZERO server.interrupt_turn frames reached the unverified replacement socket!
					select {
					case frame, ok := <-frames2:
						if ok && frame.Type == MsgServerInterruptTurn {
							t.Fatalf("%s/%s unexpectedly sent server.interrupt_turn to unverified replacement socket", status, op)
						}
					case <-time.After(100 * time.Millisecond):
					}

					// Assert run status, thread lifecycle, and pending approval are ALL preserved!
					gotRun, gErr := baseStore.GetRun(rctx, run.Id)
					require.NoError(t, gErr)
					assert.Equal(t, status, gotRun.Status, "run status must be preserved")

					gotTh, thErr := baseStore.GetThread(rctx, th.Id)
					require.NoError(t, thErr)
					assert.Zero(t, gotTh.ArchivedAt, "thread must NOT be archived")
					assert.Zero(t, gotTh.DeleteAt, "thread must NOT be deleted")

					if pendingReqID != "" {
						gotReq, rqErr := baseStore.GetRuntimeRequest(rctx, pendingReqID)
						require.NoError(t, rqErr)
						assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status, "pending approval must NOT be expired")
					}
				})
			}
		}
	})

	t.Run("Major4_cross_pod_fenced_approval_projection_never_publishes_continue_after_pod_b_cancel", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStoreA := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		nodeA := bus.addNode("pod-a")
		nodeB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r15-m4" },
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: nodeB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r15-m4" },
		})
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStoreA, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerA, NodeID: "pod-a", DisconnectGracePeriod: 5 * time.Second,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(),
			RunnerRouter: routerB, NodeID: "pod-b", DisconnectGracePeriod: 5 * time.Second,
		})
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		t.Cleanup(func() {
			routerA.Close()
			routerB.Close()
			orchA.Shutdown()
			orchB.Shutdown()
		})

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M4 Fence Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Cross-pod fenced continue",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"r15_m4_req","kind":"approval","payload":{"command":"ls"}}`),
		})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Pause Pod A right BEFORE ExecuteFencedForEnvAndRun acquires the cross-pod row lock
		// (AFTER ConfirmRuntimeRequestDeliveryFenced already committed!).
		var confirmCommitted atomic.Bool
		beforeFence := make(chan struct{})
		releasePodA := make(chan struct{})
		var pausedOnce atomic.Bool
		hookStoreA.mu.Lock()
		hookStoreA.onAfterConfirmDelivery = func(_, _, reqID string, confirmed bool) {
			if reqID == reqs[0].Id && confirmed {
				confirmCommitted.Store(true)
			}
		}
		hookStoreA.onBeforeExecuteFenced = func(_, rID, _ string) {
			if confirmCommitted.Load() && rID == run.Id && pausedOnce.CompareAndSwap(false, true) {
				close(beforeFence)
				<-releasePodA
			}
		}
		hookStoreA.mu.Unlock()

		host.pub.Reset()
		approveDone := make(chan error, 1)
		go func() {
			_, aErr := orchA.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			approveDone <- aErr
		}()

		<-beforeFence
		_ = waitForFrameType(t, framesA, MsgServerRespondRequest)

		// Pod B claims ownership AND force-suspends/cancels the run while Pod A's local wsA is still open!
		wsB, _ := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: run.Id}}, true)
		defer func() { _ = wsB.Close() }()
		require.Eventually(t, func() bool {
			curEnv, gErr := baseStore.GetEnvironment(rctx, env.Id)
			return gErr == nil && curEnv != nil && curEnv.ConnectedNodeId == "pod-b"
		}, 2*time.Second, 10*time.Millisecond)
		require.NoError(t, orchB.SuspendEnvironmentByID(rctx, env.Id, 0, true))

		// Release Pod A -> ExecuteFencedForEnvAndRun acquires row lock, sees ownership moved to pod-b
		// and run is interrupted, and aborts BEFORE calling HandleRequestResolvedWithSiblings!
		close(releasePodA)
		require.NoError(t, <-approveDone)

		var controls []string
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["post_id"] == run.ResponsePostId {
				if ctrl, ok := ev.Event.GetData()["control"].(string); ok && ctrl != "" {
					controls = append(controls, ctrl)
				}
			}
		}
		assert.Contains(t, controls, "cancel", "Pod B force-suspend must emit cancel")
		assert.NotContains(t, controls, "continue", "Pod A must NOT emit continue after Pod B handoff + cancel")

		// Minor #10: Also place the barrier INSIDE the fenced SQL callback AFTER ownership validation,
		// launch Pod B's force-suspend while Pod A holds the row locks, assert Pod B blocks until
		// release, and verify Pod B completes ONLY AFTER Pod A's publication finishes!
		t.Run("inside_fenced_callback_blocks_pod_b_cancel_until_publication_released", func(t *testing.T) {
			owner2ID := model.NewId()
			rawToken2, hash2, err := GenerateToken()
			require.NoError(t, err)
			env2, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: owner2ID, Name: "R15 M4 Inside Fence Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash2, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			wsA2, framesA2 := connectMockAuthRunner(t, orchA, env2, rawToken2, testCrossPodProviders())
			defer func() { _ = wsA2.Close() }()
			th2, run2, err := orchA.CreateThread(rctx, owner2ID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Inside fence barrier",
			})
			require.NoError(t, err)
			_ = waitForFrameType(t, framesA2, MsgServerStartTurn)
			sendRunnerEventFrame(t, wsA2, 1, RunnerEventPayload{
				Kind: EventRunStarted, ThreadID: th2.Id, RunID: run2.Id, Data: json.RawMessage(`{}`),
			})
			_ = waitForFrameType(t, framesA2, MsgServerAck)
			sendRunnerEventFrame(t, wsA2, 2, RunnerEventPayload{
				Kind: EventRequestOpened, ThreadID: th2.Id, RunID: run2.Id,
				Data: json.RawMessage(`{"native_request_id":"r16_m10_req","kind":"approval","payload":{"command":"ls"}}`),
			})
			_ = waitForFrameType(t, framesA2, MsgServerAck)
			reqs2, err := baseStore.ListRequestsByRun(rctx, run2.Id)
			require.NoError(t, err)
			require.Len(t, reqs2, 1)

			insideFence := make(chan struct{})
			releaseFence := make(chan struct{})
			var pausedInside atomic.Bool
			hookStoreA.mu.Lock()
			hookStoreA.onBeforeExecuteFenced = nil
			hookStoreA.onInsideExecuteFenced = func(_, rID, _ string) {
				if rID == run2.Id && pausedInside.CompareAndSwap(false, true) {
					close(insideFence)
					<-releaseFence
				}
			}
			hookStoreA.mu.Unlock()

			host.pub.Reset()
			approve2Done := make(chan error, 1)
			go func() {
				_, aErr := orchA.RespondRuntimeRequest(rctx, reqs2[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
				approve2Done <- aErr
			}()
			<-insideFence
			_ = waitForFrameType(t, framesA2, MsgServerRespondRequest)

			// Launch Pod B force-suspend while Pod A holds the fenced row locks!
			suspendDone := make(chan error, 1)
			go func() {
				suspendDone <- orchB.SuspendEnvironmentByID(rctx, env2.Id, 0, true)
			}()

			// Pod B MUST block while Pod A holds the fenced row lock!
			select {
			case sErr := <-suspendDone:
				t.Fatalf("Pod B SuspendEnvironmentByID completed BEFORE Pod A released fenced lock (err=%v)", sErr)
			case <-time.After(100 * time.Millisecond):
			}

			close(releaseFence)
			require.NoError(t, <-approve2Done)
			require.NoError(t, <-suspendDone)

			var controls2 []string
			for _, ev := range host.pub.Events() {
				if ev.Event.GetData()["post_id"] == run2.ResponsePostId {
					if ctrl, ok := ev.Event.GetData()["control"].(string); ok && ctrl != "" {
						controls2 = append(controls2, ctrl)
					}
				}
			}
			contIdx := -1
			cancelIdx := -1
			for i, c := range controls2 {
				if c == "continue" && contIdx == -1 {
					contIdx = i
				}
				if c == "cancel" {
					cancelIdx = i
				}
			}
			assert.NotEqual(t, -1, contIdx, "Pod A must emit continue before releasing lock")
			assert.NotEqual(t, -1, cancelIdx, "Pod B must emit cancel after acquiring lock")
			assert.Less(t, contIdx, cancelIdx, "continue MUST strictly precede cancel when Pod A holds the fence first")
		})
	})

	t.Run("Major5_pre_cas_flush_idempotent_across_indeterminate_post_commit_error", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "ha"}
		host.getPostErr = errors.New("initial cold hydration unavailable")
		host.mu.Unlock()

		run, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		// Deliver unhydrated delta "ha!" so persisted is "ha" and unhydrated pendingTail is "ha!".
		meta := RunProjectionMeta{RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: postID}
		orch.Projector().HandleTextDelta(rctx, meta, "ha!")

		// Simulate app/post.go:1234 indeterminate error: PostgreSQL COMMITS "haha!", THEN UpdateResponsePost
		// returns an error!
		var failPostCommitOnce atomic.Bool
		failPostCommitOnce.Store(true)
		host.mu.Lock()
		host.getPostErr = nil
		host.onUpdatePost = func(pID string, message string, _ model.StringInterface) error {
			if pID == postID && failPostCommitOnce.CompareAndSwap(true, false) {
				// Persist the write to host.posts FIRST (simulating Postgres commit before post-commit error).
				host.posts[pID].Message = message
				return errors.New("simulated post-commit side-effect error after SQL UPDATE")
			}
			return nil
		}
		host.mu.Unlock()

		// 1st attempt: fails with indeterminate error AFTER writing "haha!" to host.posts!
		err1 := orch.InterruptByResponsePost(rctx, postID)
		require.Error(t, err1)
		host.mu.Lock()
		assert.Equal(t, "haha!", host.posts[postID].Message)
		host.mu.Unlock()

		// 2nd attempt (retry): PreparePreCASFlush MUST detect persistedMsg == flushTarget ("haha!")
		// and consume flushTail idempotently without appending "ha!" a second time!
		require.NoError(t, orch.InterruptByResponsePost(rctx, postID))
		host.mu.Lock()
		finalMsg := host.posts[postID].Message
		host.mu.Unlock()
		assert.Equal(t, "haha!", finalMsg, "retry after indeterminate post-commit error must produce exact 'haha!', NEVER 'haha!ha!'")
	})

	t.Run("Major6_cold_text_delta_transient_recheck_error_returns_transient_and_withholds_ack", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M6 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
			ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "base-"}
		host.mu.Unlock()
		run, err := baseStore.SaveRun(rctx, &model.AgentRun{
			Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
		})
		require.NoError(t, err)

		// Fail ONLY the 2nd GetRun call (the post-hydration stillActive recheck inside HandleTextDeltaWithActiveCheck!).
		var getRunCalls atomic.Int32
		var failSecondGetRun atomic.Bool
		failSecondGetRun.Store(true)
		hookStore.mu.Lock()
		hookStore.onGetRun = func(id string) error {
			if id == run.Id && failSecondGetRun.Load() {
				// On the gateway WS path:
				// 1st GetRun: gateway verifyRunOwnedByEnv
				// 2nd GetRun: onRunnerEventWithGen top-level load
				// 3rd GetRun: EventTextDelta pre-hydration load
				// 4th GetRun: HandleTextDeltaWithActiveCheck post-hydration recheck!
				n := getRunCalls.Add(1)
				if n == 4 {
					return errors.New("transient master timeout on recheck")
				}
			}
			return nil
		}
		hookStore.mu.Unlock()

		// Send seq 10 over WS -> gateway must withhold positive ACK and close with 1013 for ordered replay!
		sendRunnerEventFrame(t, ws, 10, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"world"}`),
		})
		deadline := time.After(2 * time.Second)
		for {
			select {
			case frame, ok := <-frames:
				if !ok {
					goto wsClosed
				}
				if frame.Type == MsgServerAck {
					var ack1 ServerAckPayload
					require.NoError(t, json.Unmarshal(frame.Payload, &ack1))
					assert.NotEmpty(t, ack1.Error, "gateway must NOT positively ACK a delta when post-hydration GetRun fails transiently")
					assert.Zero(t, ack1.AckSeq, "gateway must NOT record/advance AckSeq on transient GetRun failure")
				}
			case <-deadline:
				t.Fatal("timed out waiting for gateway to close connection on ErrTransientRunnerEvent")
			}
		}
	wsClosed:
		lastAcked, _, _ := orch.Gateway().seqs.get(env.Id, run.Id, time.Now())
		assert.Less(t, lastAcked, int64(10), "seq 10 must NOT be recorded in seqTracker on transient failure")

		// Also verify direct orchestrator error wraps ErrTransientRunnerEvent!
		failSecondGetRun.Store(false)
		var directCalls atomic.Int32
		hookStore.mu.Lock()
		hookStore.onGetRun = func(id string) error {
			if id == run.Id {
				// 1st: top-level GetRun, 2nd: pre-hydration GetRun, 3rd: post-hydration recheck
				if directCalls.Add(1) == 3 {
					return errors.New("transient master timeout on direct recheck")
				}
			}
			return nil
		}
		hookStore.mu.Unlock()
		directErr := orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"world"}`),
		}, 10)
		assert.ErrorIs(t, directErr, ErrTransientRunnerEvent)

		// Clear transient error, reconnect runner, and replay exact seq 10 over WS -> MUST succeed and deliver "base-world"!
		hookStore.mu.Lock()
		hookStore.onGetRun = nil
		hookStore.mu.Unlock()
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: run.Id}}, true)
		defer func() { _ = ws2.Close() }()
		sendRunnerEventFrame(t, ws2, 10, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"world"}`),
		})
		ack2Frame := waitForFrameType(t, frames2, MsgServerAck)
		var ack2 ServerAckPayload
		require.NoError(t, json.Unmarshal(ack2Frame.Payload, &ack2))
		assert.Empty(t, ack2.Error, "replayed seq 10 must be positively ACKed once DB recovers")
		assert.Equal(t, int64(10), ack2.AckSeq)

		snap, ok := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, ok)
		assert.Equal(t, "base-world", snap.FullText)
	})

	t.Run("Major7_cold_terminal_persistence_preserves_final_text_and_fails_closed_on_getpost_error", func(t *testing.T) {
		t.Run("cold_run_completed_prefers_authoritative_final_text_over_stale_checkpoint", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			host := newFakeAppHost()
			orchB := NewOrchestrator(OrchestratorConfig{
				Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
			})
			t.Cleanup(orchB.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			env, _, err := orchB.EnsureUserEnvironment(rctx, ownerID)
			require.NoError(t, err)
			th, err := baseStore.SaveThread(rctx, &model.AgentThread{
				Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
				ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
				DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "hel"}
			host.mu.Unlock()
			run, err := baseStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
			})
			require.NoError(t, err)

			// Cold Pod B has NO live stream in Projector; receives run.completed with final_text="hello"!
			require.NoError(t, orchB.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"final_text":"hello"}`),
			}, 1))

			host.mu.Lock()
			finalMsg := host.posts[postID].Message
			host.mu.Unlock()
			assert.Equal(t, "hello", finalMsg, "cold Pod B must persist authoritative final_text 'hello', NOT truncated checkpoint 'hel'")
		})

		t.Run("cold_terminal_persistence_fails_closed_on_getpost_error_with_empty_pending_tail", func(t *testing.T) {
			host := newFakeAppHost()
			proj := NewProjector(ProjectorConfig{
				Publisher: host, PostUpdater: host, PostReader: host,
			})
			rctx := request.EmptyContext(host.Logger())
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: model.NewId(), UserId: model.NewId(), Message: "hel"}
			host.getPostErr = errors.New("transient post store failure")
			host.mu.Unlock()

			meta := RunProjectionMeta{RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: postID}

			// Both empty fallback and non-empty fallback MUST fail closed when GetPost fails on an unhydrated cold stream!
			_, errEmpty := proj.PersistRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "", "", "")
			require.Error(t, errEmpty, "cold terminal persistence with GetPost error and empty fallback must return error")
			_, errFallback := proj.PersistRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "partial", "", "")
			require.Error(t, errFallback, "cold terminal persistence with GetPost error and unchecked fallback must return error")

			host.mu.Lock()
			assert.Equal(t, "hel", host.posts[postID].Message, "failed GetPost must NEVER overwrite persisted checkpoint 'hel'")
			host.mu.Unlock()
			_, hasStream := proj.GetRunStreamSnapshot(meta.RunID)
			assert.False(t, hasStream, "failed cold PersistRunTerminal must NEVER leave a phantom live stream")

			// Once GetPost recovers, terminal persistence succeeds with full text "hello"!
			host.mu.Lock()
			host.getPostErr = nil
			host.mu.Unlock()
			finalText, errOK := proj.PersistRunTerminal(rctx, meta, model.AgentRunStatusCompleted, "hello", "", "")
			require.NoError(t, errOK)
			assert.Equal(t, "hello", finalText)
			host.mu.Lock()
			assert.Equal(t, "hello", host.posts[postID].Message)
			host.mu.Unlock()
		})
	})

	t.Run("Major8_force_suspend_getpost_failure_drops_live_stream_publishes_cancel_and_repairs_post", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R15 M8 Force Suspend Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Force suspend with GetPost failure",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"partial output"}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		snapBefore, hasBefore := orch.GetRunStreamSnapshot(run.Id)
		require.True(t, hasBefore)
		require.Equal(t, "partial output", snapBefore.FullText)

		// Inject GetPost failure right BEFORE force-suspend!
		host.mu.Lock()
		host.getPostErr = errors.New("post store temporarily unavailable")
		host.mu.Unlock()
		host.pub.Reset()

		require.NoError(t, orch.SuspendEnvironmentByID(rctx, env.Id, 0, true))

		// 1) NO live stream (real or phantom) may remain in Projector.streams!
		_, hasAfter := orch.GetRunStreamSnapshot(run.Id)
		assert.False(t, hasAfter, "force-suspend with GetPost failure must NEVER leave a live stream in Projector.streams")

		// 2) "cancel" control event MUST have been published immediately!
		sawCancel := false
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["post_id"] == run.ResponsePostId && ev.Event.GetData()["control"] == "cancel" {
				sawCancel = true
				break
			}
		}
		assert.True(t, sawCancel, "force-suspend must still publish cancel control when GetPost fails")

		// 3) Run in DB must be interrupted with durable PostRepairPending == true!
		gotRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
		assert.True(t, gotRun.PostRepairPending, "force-suspend must retain durable PostRepairPending marker when GetPost fails")

		// 4) Once GetPost recovers, automatic retry finalizes the response post and clears PostRepairPending!
		host.mu.Lock()
		host.getPostErr = nil
		host.mu.Unlock()

		require.Eventually(t, func() bool {
			r, gErr := baseStore.GetRun(rctx, run.Id)
			if gErr != nil || r == nil || r.PostRepairPending {
				return false
			}
			host.mu.Lock()
			p := host.posts[run.ResponsePostId]
			statusProp, _ := p.GetProp("harness_status").(string)
			msg := p.Message
			host.mu.Unlock()
			return statusProp == string(model.AgentRunStatusInterrupted) && msg == "partial output"
		}, 3*time.Second, 20*time.Millisecond, "durable repair retry must finalize response post with 'partial output' and clear PostRepairPending")
	})
}

type blockingEventPublisher struct {
	blockCh   chan struct{}
	published atomic.Int32
}

func (b *blockingEventPublisher) Publish(_ *model.WebSocketEvent) {
	b.published.Add(1)
}

func (b *blockingEventPublisher) PublishWithContext(ctx context.Context, _ *model.WebSocketEvent) error {
	b.published.Add(1)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-b.blockCh:
		return nil
	}
}

func TestCrossPod_Round16CodexFindings(t *testing.T) {
	t.Run("Major1_atomic_grace_cleanup_excludes_completed_run_and_rolls_back_atomically", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 hookStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 35 * time.Millisecond,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M1 Atomic Grace Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		th1, runDone, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "completes before grace expiry",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th1.Id, RunID: runDone.Id, Data: json.RawMessage(`{"final_text":"finished cleanly"}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)

		th2, runActive, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "active when disconnected",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th2.Id, RunID: runActive.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th2.Id, RunID: runActive.Id,
			Data: json.RawMessage(`{"native_request_id":"r16_m1_req","kind":"approval","payload":{"command":"ls"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, runActive.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Fail the 1st atomic grace-expiry tx to verify rollback keeps run/request/ownership intact
		// and retry commits ALL three atomically!
		var failOnce atomic.Bool
		failOnce.Store(true)
		var failedAttemptObserved atomic.Bool
		hookStore.mu.Lock()
		hookStore.onExpireDisconnectedEnv = func(eID, _ string) error {
			if eID == env.Id && failOnce.CompareAndSwap(true, false) {
				failedAttemptObserved.Store(true)
				return errors.New("synthetic atomic grace tx timeout")
			}
			return nil
		}
		hookStore.mu.Unlock()

		host.pub.Reset()
		_ = ws.Close()

		require.Eventually(t, func() bool {
			return failedAttemptObserved.Load()
		}, 2*time.Second, 5*time.Millisecond)

		require.Eventually(t, func() bool {
			rAct, gErr := baseStore.GetRun(rctx, runActive.Id)
			rq, rqErr := baseStore.GetRuntimeRequest(rctx, reqs[0].Id)
			curEnv, eErr := baseStore.GetEnvironment(rctx, env.Id)
			return gErr == nil && rAct != nil && rAct.Status == model.AgentRunStatusInterrupted &&
				rqErr == nil && rq != nil && rq.Status == model.AgentRuntimeRequestStatusExpired &&
				eErr == nil && curEnv != nil && curEnv.ConnectedNodeId == "" && curEnv.Status == model.AgentEnvStatusDegraded
		}, 2*time.Second, 10*time.Millisecond, "retry after rolled-back grace tx must commit run interrupt, request expiry, and ownership clear atomically")

		// Assert completed runDone was NEVER interrupted and NEVER received a "cancel" control event!
		gotDone, err := baseStore.GetRun(rctx, runDone.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, gotDone.Status)
		for _, ev := range host.pub.Events() {
			if ev.Event.GetData()["post_id"] == runDone.ResponsePostId {
				assert.NotEqual(t, "cancel", ev.Event.GetData()["control"], "completed run must NEVER be cancelled by grace expiry")
			}
		}
	})

	t.Run("Major2_cross_pod_two_gateways_degraded_never_overwrites_pod_b_ready", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M2 Two Gateways Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect runner to Pod A (Gateway A).
		wsA, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		genA := orchA.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, genA)

		// Pause Pod A right AFTER ExpireDisconnectedEnvironmentForNode commits and BEFORE
		// Pod A broadcasts degraded status!
		afterCleanupA := make(chan struct{})
		releasePodA := make(chan struct{})
		var pausedA atomic.Bool
		orchA.Gateway().mu.Lock()
		orchA.Gateway().onAfterGraceDBCleanup = func(envID string, expiredGen uint64) {
			if envID == env.Id && expiredGen == genA && pausedA.CompareAndSwap(false, true) {
				close(afterCleanupA)
				<-releasePodA
			}
		}
		orchA.Gateway().mu.Unlock()

		// Disconnect Pod A -> wait until Pod A commits degraded + pauses before publishing!
		_ = wsA.Close()
		select {
		case <-afterCleanupA:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod A grace cleanup barrier")
		}

		// Runner now connects to Pod B (a DIFFERENT gateway!) and publishes "ready" with higher status_revision!
		host.pub.Reset()
		wsB, _ := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()

		// Release Pod A -> Pod A resumes publishEnvStatusForGen(degraded), MUST see Pod B's
		// ownership/ready/higher UpdateAt in DB and SUPPRESS stale degraded!
		close(releasePodA)
		time.Sleep(80 * time.Millisecond)

		var envStatuses []string
		var readyRev int64
		for _, ev := range host.pub.Events() {
			data := ev.Event.GetData()
			if data["environment_id"] == env.Id {
				if st, ok := data["status"].(string); ok && st != "" {
					envStatuses = append(envStatuses, st)
					if st == string(model.AgentEnvStatusReady) {
						if rev, okRev := data["status_revision"].(int64); okRev {
							readyRev = rev
						}
					}
				}
			}
		}
		require.NotEmpty(t, envStatuses)
		assert.Equal(t, string(model.AgentEnvStatusReady), envStatuses[len(envStatuses)-1],
			"Pod A's delayed degraded broadcast on a separate gateway must NEVER overwrite Pod B's ready status (got %v)", envStatuses)
		assert.NotZero(t, readyRev, "ready environment status broadcast must include monotonic status_revision")
	})

	t.Run("Major3_atomic_claim_dispatch_reservation_and_fresh_remote_start_on_legacy_socket", func(t *testing.T) {
		t.Run("complete_hello_claim_prevents_duplicate_start_turn", func(t *testing.T) {
			memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M3a Claim Race Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)

			// Seed a queued run R (already executing on runner before run.started hit DB).
			wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
			th, runR, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Claimed in complete hello",
			})
			require.NoError(t, err)
			_ = waitForFrameType(t, framesA, MsgServerStartTurn)
			_ = wsA.Close()

			// Runner reconnects to Pod B with complete hello claiming runR while runR is still queued in SQL!
			wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{{RunID: runR.Id}}, true)
			defer func() { _ = wsB.Close() }()
			require.Eventually(t, func() bool {
				gen := orchB.Gateway().CurrentConnGen(env.Id)
				if gen == 0 {
					return false
				}
				orchB.mu.Lock()
				ready := orchB.helloCompletedGen[env.Id] == gen && orchB.dispatchedRuns[runR.Id] == gen
				orchB.mu.Unlock()
				return ready
			}, 2*time.Second, 5*time.Millisecond)

			// Even if sendLocalStartTurnVerified / HandleRemoteStartTurn is called directly on Pod B
			// while runR is still queued in SQL, atomic reservation sees dispatchedRuns[runR.Id] == curGen
			// and MUST NOT write a duplicate server.start_turn!
			gen, sendErr := orchB.sendLocalStartTurnVerified(context.Background(), env.Id, ServerStartTurnPayload{
				RunID: runR.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex, Prompt: "Claimed in complete hello",
			}, false, "", 0)
			require.NoError(t, sendErr)
			assert.NotZero(t, gen)

			select {
			case f := <-framesB:
				if f.Type == MsgServerStartTurn {
					t.Fatalf("duplicate server.start_turn written for run already claimed in complete hello: %s", string(f.Payload))
				}
			case <-time.After(120 * time.Millisecond):
			}
		})

		t.Run("fresh_remote_start_from_non_owner_succeeds_on_legacy_incomplete_socket", func(t *testing.T) {
			memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M3b Legacy Remote Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)

			// Runner connects to Pod B with a LEGACY incomplete hello (ActiveRunsComplete: false)!
			wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
			defer func() { _ = wsB.Close() }()
			require.Eventually(t, func() bool {
				gen := orchB.Gateway().CurrentConnGen(env.Id)
				if gen == 0 {
					return false
				}
				orchB.mu.Lock()
				legacyReady := orchB.incompleteHelloGen[env.Id] == gen
				orchB.mu.Unlock()
				return legacyReady
			}, 2*time.Second, 5*time.Millisecond)

			// Fresh user turn lands on NON-OWNER Pod A -> routes to Pod B with freshlyAdmitted=true ->
			// Pod B MUST dispatch server.start_turn cleanly ONCE!
			_, freshRun, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Fresh remote turn on legacy socket",
			})
			require.NoError(t, err)

			startFrame := waitForFrameType(t, framesB, MsgServerStartTurn)
			var startPayload ServerStartTurnPayload
			require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
			assert.Equal(t, freshRun.Id, startPayload.RunID)

			// No duplicate start_turn frame!
			select {
			case extra := <-framesB:
				if extra.Type == MsgServerStartTurn {
					t.Fatalf("unexpected duplicate server.start_turn frame: %s", string(extra.Payload))
				}
			case <-time.After(100 * time.Millisecond):
			}
		})
	})

	t.Run("Major4_bounded_approval_publication_releases_locks_on_stalled_publisher", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M4 Stalled Pub Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "Stalled publisher bound test",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"r16_m4_stall","kind":"approval","payload":{"command":"ls"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		// Swap Projector publisher to a stalled/blocking publisher right before RespondRuntimeRequest!
		stalledPub := &blockingEventPublisher{blockCh: make(chan struct{})}
		defer close(stalledPub.blockCh)
		orch.Projector().setPublisher(stalledPub)

		start := time.Now()
		_, err = orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		elapsed := time.Since(start)
		require.NoError(t, err)
		assert.Greater(t, stalledPub.published.Load(), int32(0), "approval publication should have attempted to publish")
		assert.Less(t, elapsed, 2*time.Second, "stalled publisher must hit bounded pubCtx deadline and release locks promptly")

		// Verify store + env locks were released by force-suspending immediately!
		orch.Projector().setPublisher(host)
		require.NoError(t, orch.SuspendEnvironmentByID(rctx, env.Id, 0, true))
	})

	t.Run("Major5_cancel_carries_valid_seq_and_projector_treats_terminal_state_as_absorbing", func(t *testing.T) {
		host := newFakeAppHost()
		proj := NewProjector(ProjectorConfig{Publisher: host, PostUpdater: host, PostReader: host})
		rctx := request.EmptyContext(host.Logger())
		postID := model.NewId()
		host.mu.Lock()
		host.posts[postID] = &model.Post{Id: postID, ChannelId: model.NewId(), UserId: model.NewId()}
		host.mu.Unlock()

		meta := RunProjectionMeta{
			RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: postID,
		}
		proj.HandleRunStarted(meta)
		proj.HandleTextDelta(rctx, meta, "hello")
		host.pub.Reset()

		// Bulk cancel detaches the stream BEFORE post I/O, yet MUST still emit cancel with valid seq > 0!
		_, err := proj.CancelRunWithResult(rctx, meta, "Suspended")
		require.NoError(t, err)

		var cancelSeq int64
		for _, ev := range host.pub.Events() {
			data := ev.Event.GetData()
			if data["post_id"] == postID && data["control"] == "cancel" {
				if s, ok := data["seq"].(int64); ok {
					cancelSeq = s
				}
			}
		}
		assert.Greater(t, cancelSeq, int64(0), "bulk cancel MUST carry a valid monotonic seq >= 1 even after detaching stream")

		// Delayed HandleRequestResolvedWithSiblings ("continue") for the SAME runID MUST be suppressed!
		host.pub.Reset()
		proj.HandleRequestResolvedWithSiblings(meta, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: meta.RunID, AgentThreadId: meta.ThreadID,
			NativeRequestId: "nat_late", Kind: model.AgentRuntimeRequestKindApproval,
			Status: model.AgentRuntimeRequestStatusApproved,
		}, false, model.AgentRunStatusRunning, nil)
		for _, ev := range host.pub.Events() {
			data := ev.Event.GetData()
			if data["post_id"] == postID {
				assert.NotEqual(t, "continue", data["control"], "Projector must suppress delayed continue once runID is terminal")
			}
		}
	})

	t.Run("Major6_indeterminate_flush_reconciled_across_intervening_delta_and_terminal", func(t *testing.T) {
		t.Run("intervening_text_delta", func(t *testing.T) {
			host := newFakeAppHost()
			proj := NewProjector(ProjectorConfig{Publisher: host, PostUpdater: host, PostReader: host})
			rctx := request.EmptyContext(host.Logger())
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: model.NewId(), UserId: model.NewId(), Message: "ha"}
			host.getPostErr = errors.New("initial cold getpost failed")
			host.mu.Unlock()

			meta := RunProjectionMeta{RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: postID}
			proj.HandleTextDelta(rctx, meta, "ha!")

			// Prepare pre-CAS flush -> simulates UpdateResponsePost writing "haha!" then returning error!
			host.mu.Lock()
			host.getPostErr = nil
			host.mu.Unlock()
			target, needsWrite, ok := proj.PreparePreCASFlush(meta.RunID, "ha")
			require.True(t, ok && needsWrite)
			require.Equal(t, "haha!", target)
			// Persist "haha!" directly (simulating commit before error, so MarkStreamHydrated did NOT run).
			host.mu.Lock()
			host.posts[postID].Message = "haha!"
			host.mu.Unlock()

			// Intervening text delta "?" arrives BEFORE cancellation retry -> MUST reconcile flushTarget
			// and produce "haha!?" (NEVER "haha!ha!?")!
			require.NoError(t, proj.HandleTextDeltaWithActiveCheck(rctx, meta, "?", nil))
			snap, hasSnap := proj.GetRunStreamSnapshot(meta.RunID)
			require.True(t, hasSnap)
			assert.Equal(t, "haha!?", snap.FullText)
		})

		t.Run("intervening_terminal_event", func(t *testing.T) {
			host := newFakeAppHost()
			proj := NewProjector(ProjectorConfig{Publisher: host, PostUpdater: host, PostReader: host})
			rctx := request.EmptyContext(host.Logger())
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: model.NewId(), UserId: model.NewId(), Message: "ha"}
			host.getPostErr = errors.New("initial cold getpost failed")
			host.mu.Unlock()

			meta := RunProjectionMeta{RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: postID}
			proj.HandleTextDelta(rctx, meta, "ha!")

			host.mu.Lock()
			host.getPostErr = nil
			host.mu.Unlock()
			target, needsWrite, ok := proj.PreparePreCASFlush(meta.RunID, "ha")
			require.True(t, ok && needsWrite)
			require.Equal(t, "haha!", target)
			host.mu.Lock()
			host.posts[postID].Message = "haha!"
			host.mu.Unlock()

			// Intervening terminal persistence runs BEFORE cancellation retry -> MUST produce "haha!" (NEVER "haha!ha!")!
			finalText, err := proj.PersistRunTerminal(rctx, meta, model.AgentRunStatusInterrupted, "", "Interrupted")
			require.NoError(t, err)
			assert.Equal(t, "haha!", finalText)
			host.mu.Lock()
			assert.Equal(t, "haha!", host.posts[postID].Message)
			host.mu.Unlock()
		})
	})

	t.Run("Major7_cold_completion_shorter_final_text_overrides_longer_checkpoint", func(t *testing.T) {
		host := newFakeAppHost()
		proj := NewProjector(ProjectorConfig{Publisher: host, PostUpdater: host, PostReader: host})
		rctx := request.EmptyContext(host.Logger())

		// (a) Shorter, different authoritative final_text overrides longer stale checkpoint!
		post1 := model.NewId()
		host.mu.Lock()
		host.posts[post1] = &model.Post{Id: post1, ChannelId: model.NewId(), UserId: model.NewId(), Message: "long intermediate draft streamed by Pod A before final revision..."}
		host.mu.Unlock()
		meta1 := RunProjectionMeta{RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: post1}
		final1, err := proj.PersistRunTerminal(rctx, meta1, model.AgentRunStatusCompleted, "Final.", "")
		require.NoError(t, err)
		assert.Equal(t, "Final.", final1)
		host.mu.Lock()
		assert.Equal(t, "Final.", host.posts[post1].Message)
		host.mu.Unlock()

		// (b) Prefix-extension "hel" -> "hello" still persists "hello"!
		post2 := model.NewId()
		host.mu.Lock()
		host.posts[post2] = &model.Post{Id: post2, ChannelId: model.NewId(), UserId: model.NewId(), Message: "hel"}
		host.mu.Unlock()
		meta2 := RunProjectionMeta{RunID: model.NewId(), ThreadID: model.NewId(), OwnerUserID: model.NewId(), ResponsePostID: post2}
		final2, err := proj.PersistRunTerminal(rctx, meta2, model.AgentRunStatusCompleted, "hello", "")
		require.NoError(t, err)
		assert.Equal(t, "hello", final2)
		host.mu.Lock()
		assert.Equal(t, "hello", host.posts[post2].Message)
		host.mu.Unlock()
	})

	t.Run("Major8_bulk_repair_preserves_unhydrated_tail_nontext_and_cross_pod_warm_buffer", func(t *testing.T) {
		t.Run("unhydrated_tail_and_nontext_preserved_across_failed_getpost_retry", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			host := newFakeAppHost()
			orch := NewOrchestrator(OrchestratorConfig{
				Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
			})
			t.Cleanup(orch.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
			require.NoError(t, err)
			th, err := baseStore.SaveThread(rctx, &model.AgentThread{
				Id: model.NewId(), OwnerUserId: ownerID, EnvironmentId: env.Id,
				ChannelId: model.NewId(), RootPostId: model.NewId(), BotUserId: model.NewId(),
				DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			postID := model.NewId()
			host.mu.Lock()
			host.posts[postID] = &model.Post{Id: postID, ChannelId: th.ChannelId, UserId: th.BotUserId, Message: "hel"}
			host.getPostErr = errors.New("getpost down")
			host.mu.Unlock()
			run, err := baseStore.SaveRun(rctx, &model.AgentRun{
				Id: model.NewId(), AgentThreadId: th.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning, TriggerPostId: model.NewId(), ResponsePostId: postID,
			})
			require.NoError(t, err)

			meta := RunProjectionMeta{RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: postID}
			orch.trackRun(env.Id, meta)
			// Unhydrated tail "lo" (shorter than persisted "hel"!) + reasoning + tool call + annotation!
			orch.Projector().HandleTextDelta(rctx, meta, "lo")
			orch.Projector().HandleReasoningDone(meta, "deep thought", "")
			orch.Projector().HandleItemUpsert(meta, &model.AgentTurnItem{
				NativeItemId: "tc_r16_m8", Kind: model.AgentTurnItemKindToolCall, Status: model.AgentTurnItemStatusCompleted,
				Payload: json.RawMessage(`{"name":"read_file","arguments":{"path":"a.go"},"result":"ok"}`),
			})
			orch.Projector().mu.Lock()
			orch.Projector().streams[run.Id].annotations = []AgentsAnnotation{{
				Type: "url_citation", URL: "https://example.com/r16", Title: "R16 Ref", Index: 1,
			}}
			orch.Projector().mu.Unlock()

			// Force-suspend while GetPost fails -> repair marker stays pending with full detached snapshot!
			require.NoError(t, orch.SuspendEnvironmentByID(rctx, env.Id, 0, true))

			// Recover GetPost -> automatic retry MUST merge "hel" + "lo" = "hello" AND persist reasoning/tool_calls/annotations!
			host.mu.Lock()
			host.getPostErr = nil
			host.mu.Unlock()

			require.Eventually(t, func() bool {
				r, gErr := baseStore.GetRun(rctx, run.Id)
				if gErr != nil || r == nil || r.PostRepairPending {
					return false
				}
				host.mu.Lock()
				p := host.posts[postID]
				statusStr, _ := p.GetProp("harness_status").(string)
				host.mu.Unlock()
				return statusStr == string(model.AgentRunStatusInterrupted)
			}, 3*time.Second, 20*time.Millisecond)

			host.mu.Lock()
			p := host.posts[postID]
			msg := p.Message
			reasoningProp, _ := p.GetProp("reasoning_summary").(string)
			toolCallsProp, _ := p.GetProp("tool_calls").(string)
			annotationsProp, _ := p.GetProp("annotations").(string)
			host.mu.Unlock()
			assert.Equal(t, "hello", msg, "bulk repair retry must merge persisted 'hel' + unhydrated tail 'lo' -> 'hello'")
			assert.Equal(t, "deep thought", reasoningProp)
			assert.Contains(t, toolCallsProp, "tc_r16_m8")
			assert.Contains(t, annotationsProp, "https://example.com/r16")
		})

		t.Run("cross_pod_force_suspend_by_cold_pod_b_preserves_warm_pod_a_buffer_and_nontext", func(t *testing.T) {
			memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M8b Cross-Pod Warm Env",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)

			wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsA.Close() }()
			th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
				DriverKind: model.AgentDriverCodex, InitialPrompt: "Warm Pod A buffer",
			})
			require.NoError(t, err)
			_ = waitForFrameType(t, framesA, MsgServerStartTurn)
			sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{
				Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{
				Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"warm uncheckpointed text"}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			sendRunnerEventFrame(t, wsA, 3, RunnerEventPayload{
				Kind: EventReasoningDone, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"summary":"warm reasoning"}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			sendRunnerEventFrame(t, wsA, 4, RunnerEventPayload{
				Kind: EventItemUpsert, ThreadID: th.Id, RunID: run.Id,
				Data: json.RawMessage(`{"native_item_id":"tc_warm_a","kind":"tool_call","status":"completed","payload":{"name":"grep","result":"hit"}}`),
			})
			_ = waitForFrameType(t, framesA, MsgServerAck)
			orchA.Projector().mu.Lock()
			orchA.Projector().streams[run.Id].annotations = []AgentsAnnotation{{
				Type: "url_citation", URL: "https://warm.example.com/a", Title: "Warm Ref", Index: 1,
			}}
			orchA.Projector().mu.Unlock()

			// Confirm DB post is still empty (long checkpoint interval) while Pod A holds warm state!
			host.mu.Lock()
			assert.Empty(t, host.posts[run.ResponsePostId].Message)
			host.mu.Unlock()

			// COLD Pod B initiates force-suspend -> MUST detach warm Pod A's snapshot BEFORE finalizing!
			require.NoError(t, orchB.SuspendEnvironmentByID(rctx, env.Id, 0, true))

			host.mu.Lock()
			p := host.posts[run.ResponsePostId]
			msg := p.Message
			statusStr, _ := p.GetProp("harness_status").(string)
			reasoningProp, _ := p.GetProp("reasoning_summary").(string)
			toolCallsProp, _ := p.GetProp("tool_calls").(string)
			annotationsProp, _ := p.GetProp("annotations").(string)
			host.mu.Unlock()
			assert.Equal(t, string(model.AgentRunStatusInterrupted), statusStr)
			assert.Equal(t, "warm uncheckpointed text", msg, "cold Pod B force-suspend must preserve warm Pod A's buffered text")
			assert.Equal(t, "warm reasoning", reasoningProp)
			assert.Contains(t, toolCallsProp, "tc_warm_a")
			assert.Contains(t, annotationsProp, "https://warm.example.com/a")
		})
	})

	t.Run("Major9_force_suspend_and_delete_propagate_interrupt_error_and_suppress_cancel", func(t *testing.T) {
		for _, op := range []string{"force_suspend", "delete_env"} {
			t.Run(op, func(t *testing.T) {
				baseStore := newMemHarnessStore()
				hookStore := &hookedHarnessStore{memHarnessStore: baseStore}
				host := newFakeAppHost()
				orch := NewOrchestrator(OrchestratorConfig{
					Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "R16 M9 " + op,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)

				ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				defer func() { _ = ws.Close() }()
				th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
					DriverKind: model.AgentDriverCodex, InitialPrompt: "Bulk interrupt error must propagate",
				})
				require.NoError(t, err)
				_ = waitForFrameType(t, frames, MsgServerStartTurn)
				sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{
					Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
				})
				_ = waitForFrameType(t, frames, MsgServerAck)
				sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
					Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
					Data: json.RawMessage(`{"native_request_id":"r16_m9_req","kind":"approval","payload":{"command":"ls"}}`),
				})
				_ = waitForFrameType(t, frames, MsgServerAck)
				reqs, err := baseStore.ListRequestsByRun(rctx, run.Id)
				require.NoError(t, err)
				require.Len(t, reqs, 1)

				// Inject bulk-interrupt DB failure!
				hookStore.mu.Lock()
				hookStore.onInterruptAllActiveRunsReturning = func(eID string) error {
					if eID == env.Id {
						return errors.New("bulk interrupt transaction timed out")
					}
					return nil
				}
				hookStore.mu.Unlock()
				host.pub.Reset()

				var opErr error
				if op == "force_suspend" {
					opErr = orch.SuspendEnvironmentByID(rctx, env.Id, 0, true)
				} else {
					opErr = orch.DeleteUserEnvironment(rctx, ownerID)
				}
				require.Error(t, opErr, "%s MUST propagate bulk-interrupt DB error", op)

				// ZERO cancel events published!
				for _, ev := range host.pub.Events() {
					if ev.Event.GetData()["post_id"] == run.ResponsePostId {
						assert.NotEqual(t, "cancel", ev.Event.GetData()["control"], "%s must NOT publish cancel when bulk interrupt fails", op)
					}
				}
				// Post NOT marked interrupted, run still active, pending approval still pending, env NOT suspended/deleted!
				host.mu.Lock()
				postStatus, _ := host.posts[run.ResponsePostId].GetProp("harness_status").(string)
				host.mu.Unlock()
				assert.NotEqual(t, string(model.AgentRunStatusInterrupted), postStatus)

				gotRun, err := baseStore.GetRun(rctx, run.Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRunStatusWaitingApproval, gotRun.Status)

				gotReq, err := baseStore.GetRuntimeRequest(rctx, reqs[0].Id)
				require.NoError(t, err)
				assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status)

				gotEnv, err := baseStore.GetEnvironment(rctx, env.Id)
				require.NoError(t, err)
				assert.Zero(t, gotEnv.DeleteAt)
				assert.NotEqual(t, model.AgentEnvStatusSuspended, gotEnv.Status)
			})
		}
	})
}

type failCASOnceStore struct {
	*memHarnessStore
	targetRunID string
	failOnce    atomic.Bool
}

func (s *failCASOnceStore) UpdateRunStatusFromExpected(
	rctx request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	expectedStatus model.AgentRunStatus,
	status model.AgentRunStatus,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (bool, error) {
	if id == s.targetRunID && s.failOnce.CompareAndSwap(true, false) {
		return false, errors.New("synthetic pre-commit CAS failure")
	}
	return s.memHarnessStore.UpdateRunStatusFromExpected(rctx, id, envID, expectedNodeID, requireNodeMatch, expectedStatus, status, errorCode, errorMessage, completedAt)
}

type lostCommitReplyGraceStore struct {
	*memHarnessStore
	failAfterCommitOnce atomic.Bool
	onLostCommit        func()
}

func (s *lostCommitReplyGraceStore) ExpireDisconnectedEnvironmentForNode(
	rctx request.CTX,
	envID string,
	expectedNodeID string,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (*model.GraceExpiryCleanupResult, error) {
	res, err := s.memHarnessStore.ExpireDisconnectedEnvironmentForNode(rctx, envID, expectedNodeID, errorCode, errorMessage, completedAt)
	if err == nil && res != nil && res.Cleared && !res.Recovered && s.failAfterCommitOnce.CompareAndSwap(true, false) {
		if s.onLostCommit != nil {
			s.onLostCommit()
		}
		// Simulate PostgreSQL committing the transaction and the COMMIT reply being lost on the wire.
		return nil, errors.New("simulated lost COMMIT reply after grace cleanup commit")
	}
	return res, err
}

type failInterruptOnceStore struct {
	*memHarnessStore
	failErr error
}

func (s *failInterruptOnceStore) InterruptAllActiveRunsReturning(
	_ request.CTX,
	_ string,
	_ string,
	_ string,
	_ int64,
) ([]*model.AgentRun, error) {
	return nil, s.failErr
}

type blockingContextPublisherHost struct {
	*fakeAppHost
	blockContinue atomic.Bool
	unblockCh     chan struct{}
	postTimeout   atomic.Int32
}

func (h *blockingContextPublisherHost) PublishWithContext(ctx context.Context, evt *model.WebSocketEvent) error {
	if evt != nil && evt.EventType() == model.WebsocketEventAgentsPostUpdate && evt.GetData()["control"] == "continue" && h.blockContinue.Load() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-h.unblockCh:
			h.postTimeout.Add(1)
		}
	}
	h.fakeAppHost.Publish(evt)
	return nil
}

// TestCrossPod_Round17CodexFindings provides airtight regression coverage for Codex Re-check v17
// Majors #1-#10 (plus Minor #12).
func TestCrossPod_Round17CodexFindings(t *testing.T) {
	t.Run("Major1_GraceCleanupLostCommitReplyRecoversWarmStreamsViaGraceOpID", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		lostStore := &lostCommitReplyGraceStore{memHarnessStore: baseStore}
		lostStore.failAfterCommitOnce.Store(true)
		host := newFakeAppHost()

		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 lostStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 35 * time.Millisecond,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M1 GraceOp Recovery",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "warm grace op recovery",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"warm uncheckpointed buffer"}`)})
		require.Eventually(t, func() bool {
			snap, ok := orch.projector.GetRunStreamSnapshot(run.Id)
			return ok && snap != nil && snap.FullText == "warm uncheckpointed buffer"
		}, 2*time.Second, 10*time.Millisecond)

		// Disconnect socket; first grace cleanup commits in DB and loses COMMIT reply, then retry
		// recovers the exact committed run set via graceOpID and persists warm text!
		_ = ws.Close()

		require.Eventually(t, func() bool {
			host.mu.Lock()
			p := host.posts[run.ResponsePostId]
			host.mu.Unlock()
			if p == nil {
				return false
			}
			st, _ := p.GetProp("harness_status").(string)
			return st == string(model.AgentRunStatusInterrupted) && p.Message == "warm uncheckpointed buffer"
		}, 3*time.Second, 15*time.Millisecond, "retry via graceOpID must recover committed run set and finalize warm stream")

		gotRun, err := baseStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
		assert.False(t, gotRun.PostRepairPending, "durable repair marker carrying |op:<graceOpID> must clear after finalization")
		assert.Equal(t, "runner_disconnected", gotRun.ErrorCode)
	})

	t.Run("Major2_SingleNodeOrdinaryDisconnectEmitsDegradedDuringGraceAndReadyUsesExactCommittedRev", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 baseStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 2 * time.Second,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M2 Degraded Grace",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		var readyRev int64
		require.Eventually(t, func() bool {
			for _, rec := range host.pub.Events() {
				evt := rec.Event
				if evt.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && evt.GetData()["status"] == string(model.AgentEnvStatusReady) {
					if rev, ok := evt.GetData()["status_revision"].(int64); ok && rev > 0 {
						readyRev = rev
						return true
					}
				}
			}
			return false
		}, 2*time.Second, 10*time.Millisecond)

		// Ordinary disconnect keeps ConnectedNodeId == "pod-a" during grace and MUST still emit degraded
		// with a strictly greater status_revision!
		_ = ws.Close()
		var degradedRev int64
		require.Eventually(t, func() bool {
			for _, rec := range host.pub.Events() {
				evt := rec.Event
				if evt.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && evt.GetData()["status"] == string(model.AgentEnvStatusDegraded) {
					if rev, ok := evt.GetData()["status_revision"].(int64); ok && rev > readyRev {
						degradedRev = rev
						return true
					}
				}
			}
			return false
		}, 2*time.Second, 10*time.Millisecond, "ordinary disconnect during grace MUST emit degraded status event")
		assert.Greater(t, degradedRev, readyRev)

		// Verify DB kept ConnectedNodeId == "pod-a" during grace!
		curEnv, err := baseStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "pod-a", curEnv.ConnectedNodeId)
		assert.Equal(t, model.AgentEnvStatusDegraded, curEnv.Status)
		assert.Equal(t, degradedRev, curEnv.UpdateAt)
	})

	t.Run("Major3_RemoteFreshAdmissionBoundToConnGenForQueueDeferralAndDelayedGen1Rejection", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M3 Legacy Queue & Reconnect",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Part (a): Legacy incomplete socket on Pod B with R1 active (non-steerable provider so R2 queues);
		// Pod A admits R2 while R1 is active; when R1 finishes, Pod B's drain MUST dispatch R2 ONCE on that same legacy connGen!
		nonSteerProviders := testCrossPodProviders()
		for _, p := range nonSteerProviders {
			p.Capabilities.SupportsSteer = false
		}
		wsB1, framesB1 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, nonSteerProviders, nil, false)
		defer func() { _ = wsB1.Close() }()
		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			defer orchB.mu.Unlock()
			return orchB.incompleteHelloGen[env.Id] > 0
		}, 2*time.Second, 10*time.Millisecond)

		thread, run1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "R1 on legacy Pod B",
		})
		require.NoError(t, err)
		f1 := waitForFrameType(t, framesB1, MsgServerStartTurn)
		var p1 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f1.Payload, &p1))
		require.Equal(t, run1.Id, p1.RunID)
		sendRunnerEventFrame(t, wsB1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsB1, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run1.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_r17_m3","kind":"approval","payload":{"name":"bash"}}`),
		})
		require.Eventually(t, func() bool {
			r, _ := memStore.GetRun(rctx, run1.Id)
			return r != nil && r.Status == model.AgentRunStatusWaitingApproval
		}, 2*time.Second, 10*time.Millisecond)

		// Admit R2 on non-owner Pod A while R1 is active (waiting_approval -> queues R2, not auto-steer).
		run2, err := orchA.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "R2 queued behind R1"})
		require.NoError(t, err)
		require.NotEqual(t, run1.Id, run2.Id)

		// Complete R1 on Pod B -> Pod B MUST drain R2 cleanly on its legacy socket!
		sendRunnerEventFrame(t, wsB1, 3, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: thread.Id, RunID: run1.Id, Data: json.RawMessage(`{"final_text":"R1 done"}`)})
		f2 := waitForFrameType(t, framesB1, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, run2.Id, p2.RunID, "Pod B must drain R2 once R1 finishes on legacy socket")

		// Part (b): Pod B already dispatched run2 on gen 1 (still DB-queued before run.started).
		// Capture gen 1 env revision, reconnect Pod B on incomplete gen 2, then deliver a delayed
		// gen-1 freshlyAdmitted RPC -> MUST be rejected (ZERO duplicate start_turn on gen 2)!
		gen1Env, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		gen1Rev := gen1Env.UpdateAt

		_ = wsB1.Close()
		wsB2, framesB2 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsB2.Close() }()
		require.Eventually(t, func() bool {
			gen2 := orchB.Gateway().CurrentConnGen(env.Id)
			orchB.mu.Lock()
			defer orchB.mu.Unlock()
			return gen2 > 0 && orchB.incompleteHelloGen[env.Id] == gen2
		}, 2*time.Second, 10*time.Millisecond)

		_, delayedErr := orchB.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
			ThreadID: thread.Id, RunID: run2.Id, DriverKind: model.AgentDriverCodex, Prompt: "delayed gen-1 RPC",
		}, true, gen1Rev)
		require.ErrorIs(t, delayedErr, ErrRunnerNotConnected, "delayed gen-1 RPC must NOT grant fresh admission on incomplete gen 2")
		select {
		case dup := <-framesB2:
			if dup.Type == MsgServerStartTurn {
				t.Fatalf("unexpected duplicate server.start_turn on incomplete gen 2: %s", string(dup.Payload))
			}
		case <-time.After(100 * time.Millisecond):
		}
	})

	t.Run("Major5_StalledContextPublisherTimesOutReleasesLockAndSchedulesResync", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		stalledHost := &blockingContextPublisherHost{
			fakeAppHost: baseHost,
			unblockCh:   make(chan struct{}),
		}
		t.Cleanup(func() { close(stalledHost.unblockCh) })

		orch := NewOrchestrator(OrchestratorConfig{
			Store:       baseStore,
			Host:        stalledHost,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M5 Stalled Context Publisher",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "stalled publisher",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)

		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: thread.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"nat_r17_m5","kind":"approval","payload":{"name":"bash"}}`),
		})
		var reqID string
		require.Eventually(t, func() bool {
			reqs, _ := baseStore.ListRequestsByRun(rctx, run.Id)
			if len(reqs) > 0 {
				reqID = reqs[0].Id
				return true
			}
			return false
		}, 2*time.Second, 10*time.Millisecond)

		stalledHost.blockContinue.Store(true)
		start := time.Now()
		_, err = orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		elapsed := time.Since(start)
		require.NoError(t, err)
		assert.Less(t, elapsed, 2*time.Second, "stalled PublishWithContext must abort promptly within bounded pubCtx")
		assert.Zero(t, stalledHost.postTimeout.Load(), "timed-out publication must NEVER publish post-timeout")

		// Verify resync thread_updated event was emitted so clients refetch authoritative state without emitting continue!
		sawThreadUpdated := false
		for _, rec := range baseHost.pub.Events() {
			if rec.Event.EventType() == model.WebsocketEventAgentThreadUpdated {
				sawThreadUpdated = true
			}
		}
		assert.True(t, sawThreadUpdated, "fenced publication timeout must trigger thread-update resync")
	})

	t.Run("Major6_NonterminalProjectorGuardsAndDisconnectSerializedWithCurrentConnGen", func(t *testing.T) {
		host := newFakeAppHost()
		proj := NewProjector(ProjectorConfig{Publisher: host, PostUpdater: host, PostReader: host})
		meta := RunProjectionMeta{
			RunID:          model.NewId(),
			ThreadID:       model.NewId(),
			OwnerUserID:    model.NewId(),
			ResponsePostID: model.NewId(),
		}
		proj.HandleRunStarted(meta)
		proj.PublishRunTerminal(meta, model.AgentRunStatusInterrupted, "cancelled text")

		// Delayed nonterminal events after terminal MUST NOT recreate p.streams[meta.RunID]!
		proj.HandleRunStarted(meta)
		proj.HandleReasoningDelta(meta, "late thought")
		proj.HandleReasoningDone(meta, "late summary", "sig")
		proj.HandleItemUpsert(meta, &model.AgentTurnItem{
			Kind: model.AgentTurnItemKindToolCall, NativeItemId: "tc1", Title: "late tool", Status: model.AgentTurnItemStatusRunning,
		})
		proj.HandleItemUpsert(meta, &model.AgentTurnItem{
			Kind: model.AgentTurnItemKindAnnotation, Title: "late note",
		})
		proj.HandleRequestOpenedWithStatus(meta, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: meta.RunID, Kind: model.AgentRuntimeRequestKindApproval,
		}, model.AgentRunStatusWaitingApproval, nil)

		proj.mu.Lock()
		_, recreated := proj.streams[meta.RunID]
		proj.mu.Unlock()
		assert.False(t, recreated, "no nonterminal projector handler may recreate a stream after terminal")

		// Disconnect removal MUST serialize cleanly with WithCurrentConnGen (no mid-publication removal or deadlock)!
		baseStore := newMemHarnessStore()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)
		rctx := request.EmptyContext(host.Logger())
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: meta.OwnerUserID, Name: "R17 M6 Disconnect Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		gen := orch.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, gen)

		insideFence := make(chan struct{})
		releaseFence := make(chan struct{})
		fenceDone := make(chan error, 1)
		go func() {
			_, fErr := orch.Gateway().WithCurrentConnGen(env.Id, gen, func() (bool, error) {
				close(insideFence)
				<-releaseFence
				// Connection MUST still be registered at gen while WithCurrentConnGen holds envMu!
				if orch.Gateway().CurrentConnGen(env.Id) != gen {
					return false, errors.New("connection was removed mid-WithCurrentConnGen")
				}
				return true, nil
			})
			fenceDone <- fErr
		}()
		<-insideFence

		// Close socket while WithCurrentConnGen holds envMu; handleDisconnect must wait until releaseFence!
		_ = ws.Close()
		time.Sleep(80 * time.Millisecond)
		close(releaseFence)
		require.NoError(t, <-fenceDone)

		require.Eventually(t, func() bool {
			return !orch.Gateway().IsConnected(env.Id)
		}, 2*time.Second, 10*time.Millisecond)
	})

	t.Run("Major7_ConcurrentPeerThirdValueACPreservesUncommittedTailB", func(t *testing.T) {
		// Detached snapshot path: flushBase="A", flushTail="B", flushTarget="AB", concurrent peer wrote "AC".
		snap := &DetachedRunSnapshot{
			RunID:            model.NewId(),
			Text:             "B",
			IsUnhydratedTail: true,
			HasInflightFlush: true,
			FlushBase:        "A",
			FlushTail:        "B",
			FlushTarget:      "AB",
		}
		assert.Equal(t, "ACB", mergeDetachedSnapshotText("AC", snap), "detached merge must preserve uncommitted tail B when peer wrote AC")
		assert.Equal(t, "AB", mergeDetachedSnapshotText("AB", snap), "detached merge must not duplicate B when AB committed")
		assert.Equal(t, "AB", mergeDetachedSnapshotText("A", snap), "detached merge must append B when base A unchanged")
		assert.Equal(t, "ABD", mergeDetachedSnapshotText("ABD", snap), "detached merge must not duplicate B when AB committed and peer appended D")

		// Live stream hydration path uses the exact same unified helper!
		st := &runStreamState{
			hydratedFromPost: false,
			hasInflightFlush: true,
			flushBase:        "A",
			flushTail:        "B",
			flushTarget:      "AB",
		}
		st.pendingTail.WriteString("B")
		st.reconcileHydratedTextLocked("AC")
		assert.Equal(t, "ACB", st.text.String(), "live hydration must preserve uncommitted tail B when peer wrote AC")
		assert.True(t, st.hydratedFromPost)
		assert.False(t, st.hasInflightFlush)
	})

	t.Run("Major8_OwnerSnapshotLostReplySweepDeferenceAndStaleLocalPodB", func(t *testing.T) {
		memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M8 Owner Snapshot Handoff",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		thread, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "warm owner snapshot handoff",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)

		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: thread.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"authoritative warm text on Pod A"}`)})
		require.Eventually(t, func() bool {
			snap, ok := orchA.projector.GetRunStreamSnapshot(run.Id)
			return ok && snap != nil && snap.FullText == "authoritative warm text on Pod A"
		}, 2*time.Second, 10*time.Millisecond)

		// Also seed a STALE cold local stream on Pod B to prove Pod A's transferred snapshot beats it!
		orchB.projector.HandleRunStarted(RunProjectionMeta{
			RunID: run.Id, ThreadID: thread.Id, OwnerUserID: ownerID, ResponsePostID: run.ResponsePostId,
		})
		orchB.projector.HandleTextDelta(rctx, RunProjectionMeta{
			RunID: run.Id, ThreadID: thread.Id, OwnerUserID: ownerID, ResponsePostID: run.ResponsePostId,
		}, "stale")

		// Drop the NEXT cluster reply on the bus so CloseEnvironmentWithSnapshots's transfer reply is lost!
		// First call on Pod B: Pod A detaches & caches the snapshot, reply is dropped, Pod B MUST NOT
		// finalize the stale checkpoint or clear the repair marker!
		bus.mu.Lock()
		bus.dropNext = true
		bus.mu.Unlock()
		orchB.runnerRouter.(*ClusterRunnerRouter).commandRPCTimeout = 120 * time.Millisecond

		suspErr := orchB.SuspendEnvironmentByID(rctx, env.Id, 0, true)
		require.NoError(t, suspErr)

		// Even if a competing sweep runs immediately, Pod B's scheduled retry / sweep fetches Pod A's
		// idempotently cached snapshot, persists "authoritative warm text on Pod A", clears the marker,
		// and acks Pod A!
		require.Eventually(t, func() bool {
			host.mu.Lock()
			p := host.posts[run.ResponsePostId]
			host.mu.Unlock()
			if p == nil {
				return false
			}
			st, _ := p.GetProp("harness_status").(string)
			return st == string(model.AgentRunStatusInterrupted) && p.Message == "authoritative warm text on Pod A"
		}, 3*time.Second, 20*time.Millisecond, "retry/sweep must recover Pod A's cached warm snapshot after lost reply and beat stale local Pod B stream")

		require.Eventually(t, func() bool {
			r, _ := memStore.GetRun(rctx, run.Id)
			return r != nil && !r.PostRepairPending && r.ErrorCode == "environment_suspended"
		}, 2*time.Second, 15*time.Millisecond)

		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			_, stillCached := orchA.detachedSnapshots[run.Id]
			orchA.mu.Unlock()
			return !stillCached
		}, 2*time.Second, 15*time.Millisecond, "Pod A must evict cached detached snapshot after acknowledgement")
	})

	t.Run("Major9_AlreadyTerminalPostUsedVerbatimNeverDoubleMerges", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M9 Verbatim Terminal",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", AuthTokenHash: model.NewId(), WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
			Message: "hello",
			Props: model.StringInterface{
				"harness_status": string(model.AgentRunStatusInterrupted),
			},
		})
		require.NoError(t, err)
		run, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: model.EncodePostRepairMarker("runner_disconnected"),
		})
		require.NoError(t, err)

		// Seed a pending repair snapshot whose unhydrated tail "lo" was ALREADY committed into "hello"
		// before the prior UpdateResponsePost returned a lost-reply error!
		orch.setPendingRepairSnapshot(run.Id, &DetachedRunSnapshot{
			RunID:            run.Id,
			Text:             "lo",
			IsUnhydratedTail: true,
		})

		orch.repairPendingOrphanPosts(rctx)

		// Verify published cancel event carries "hello" verbatim (NEVER "hellolo")!
		var publishedNext string
		for _, rec := range host.pub.Events() {
			evt := rec.Event
			if evt.EventType() == model.WebsocketEventAgentsPostUpdate && evt.GetData()["control"] == "cancel" && evt.GetData()["run_id"] == run.Id {
				publishedNext, _ = evt.GetData()["next"].(string)
			}
		}
		assert.Equal(t, "hello", publishedNext, "repair of already-terminal post must publish persisted message verbatim, never 'hellolo'")
	})

	t.Run("Major10_RevocationAbortsOnInterruptFailureAndZeroActiveDoesNotCancelCompletedSibling", func(t *testing.T) {
		// Part (a): Provisioner-mismatch revocation with failing interrupt tx aborts immediately!
		baseStore := newMemHarnessStore()
		failStore := &failInterruptOnceStore{
			memHarnessStore: baseStore,
			failErr:         errors.New("postgres interrupt rollback"),
		}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       failStore,
			Host:        host,
			Provisioner: &countingManagedProvisioner{kind: model.AgentProvisionerK8s},
			NodeID:      "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		// External env vs Kubernetes provisioner -> triggers provisioner-mismatch revocation branch!
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R17 M10 Mismatch Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := host.CreatePost(rctx, &model.Post{UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "active"})
		require.NoError(t, err)
		run, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusWaitingApproval,
		})
		require.NoError(t, err)
		req, err := baseStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId: run.Id, AgentThreadId: th.Id, Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
		})
		require.NoError(t, err)

		host.harnessAccessOverrides[ownerID] = model.UserAgentHarnessAccessDisabled
		revokeErr := orch.SuspendExistingEnvironmentIfDisallowed(rctx, ownerID)
		require.ErrorIs(t, revokeErr, failStore.failErr)

		// ZERO request expiry, ZERO runner close, ZERO post finalization!
		gotReq, err := baseStore.GetRuntimeRequest(rctx, req.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, gotReq.Status, "pending approval must not expire after failed interrupt tx")
		assert.True(t, orch.Gateway().IsConnected(env.Id), "runner socket must remain open after failed interrupt tx")

		// Part (b): Zero-active matching-provisioner revocation MUST NOT cancel a locally tracked
		// sibling run that already completed on another pod!
		baseStore2 := newMemHarnessStore()
		host2 := newFakeAppHost()
		orch2 := NewOrchestrator(OrchestratorConfig{
			Store: baseStore2, Host: host2, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch2.Shutdown)
		owner2 := model.NewId()
		rawToken2, hash2, err := GenerateToken()
		require.NoError(t, err)
		env2, err := baseStore2.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: owner2, Name: "R17 M10 Completed Sibling",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash2, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws2, _ := connectMockAuthRunner(t, orch2, env2, rawToken2, testCrossPodProviders())
		defer func() { _ = ws2.Close() }()

		th2, err := baseStore2.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: owner2, EnvironmentId: env2.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		compPost, err := host2.CreatePost(rctx, &model.Post{
			UserId: th2.BotUserId, ChannelId: th2.ChannelId, RootId: th2.RootPostId,
			Message: "completed answer", Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		})
		require.NoError(t, err)
		compRun, err := baseStore2.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th2.Id, ResponsePostId: compPost.Id, DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusCompleted,
		})
		require.NoError(t, err)
		// Stale local tracking on Pod A for a run already completed on Pod B!
		orch2.trackRun(env2.Id, RunProjectionMeta{
			RunID: compRun.Id, ThreadID: th2.Id, OwnerUserID: owner2, ResponsePostID: compPost.Id,
		})
		orch2.projector.HandleRunStarted(RunProjectionMeta{
			RunID: compRun.Id, ThreadID: th2.Id, OwnerUserID: owner2, ResponsePostID: compPost.Id,
		})

		host2.harnessAccessOverrides[owner2] = model.UserAgentHarnessAccessDisabled
		require.NoError(t, orch2.SuspendExistingEnvironmentIfDisallowed(rctx, owner2))

		for _, rec := range host2.pub.Events() {
			evt := rec.Event
			if evt.EventType() == model.WebsocketEventAgentsPostUpdate && evt.GetData()["control"] == "cancel" && evt.GetData()["run_id"] == compRun.Id {
				t.Fatalf("zero-active revocation must NOT publish cancel for already-completed sibling run %s", compRun.Id)
			}
		}
	})
}

// nonContextPublisher implements ONLY EventPublisher (NOT ContextEventPublisher) to verify Major #5.
type nonContextPublisher struct {
	mu     sync.Mutex
	events []recordedWSEvent
}

func (p *nonContextPublisher) Publish(evt *model.WebSocketEvent) {
	p.mu.Lock()
	p.events = append(p.events, recordedWSEvent{Event: evt})
	p.mu.Unlock()
}

func (p *nonContextPublisher) Events() []recordedWSEvent {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]recordedWSEvent, len(p.events))
	copy(out, p.events)
	return out
}

// TestCrossPod_Round18CodexFindings covers all 11 Go Major findings from Codex Re-check v18.
func TestCrossPod_Round18CodexFindings(t *testing.T) {
	t.Run("Major1_grace_commit_recovery_survives_reconnect_and_competing_sweep", func(t *testing.T) {
		// Part (a): Lost-reply grace cleanup + immediate runner reconnect on Pod A (which cancels
		// graceTimers[envID]) MUST STILL recover the committed graceOpID run set via independent
		// graceRecoveries, flush Pod A's warm stream to the post, clear the marker, and NEVER
		// disrupt the reconnected runner or emit stale degraded.
		baseStore := newMemHarnessStore()
		committedLostCh := make(chan struct{})
		lostStore := &lostCommitReplyGraceStore{
			memHarnessStore: baseStore,
			onLostCommit: func() {
				select {
				case <-committedLostCh:
				default:
					close(committedLostCh)
				}
			},
		}
		lostStore.failAfterCommitOnce.Store(true)

		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 lostStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 30 * time.Millisecond,
			PostCheckpointEvery:   time.Hour, // keep streamed text warm & uncheckpointed
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M1a Grace Reconnect",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "grace reconnect recovery",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)
		sendRunnerEventFrame(t, ws1, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"warm grace text before reconnect"}`)})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		// Disconnect gen 1 -> wait until grace cleanup commits and loses the COMMIT reply.
		_ = ws1.Close()
		select {
		case <-committedLostCh:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for lost-reply grace cleanup commit")
		}

		// Immediately reconnect runner to Pod A (cancelling graceTimers[env.Id]!) BEFORE recovery runs.
		ws2, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, true)
		defer func() { _ = ws2.Close() }()

		// Independent graceRecoveries loop MUST still recover the committed graceOpID run,
		// flush Pod A's warm stream to the post, and clear the repair marker!
		var lastRunState string
		var lastPostMsg string
		ok := assert.Eventually(t, func() bool {
			r, gErr := baseStore.GetRun(rctx, run.Id)
			if gErr != nil || r == nil {
				lastRunState = fmt.Sprintf("err=%v", gErr)
				return false
			}
			host.mu.Lock()
			p := host.posts[run.ResponsePostId]
			msg := ""
			if p != nil {
				msg = p.Message
			}
			host.mu.Unlock()
			lastRunState = fmt.Sprintf("status=%s pending=%v raw=%q code=%q", r.Status, r.PostRepairPending, r.PostRepairRawCode, r.ErrorCode)
			lastPostMsg = msg
			return !r.PostRepairPending && msg == "warm grace text before reconnect"
		}, 1*time.Second, 15*time.Millisecond)
		require.True(t, ok, "independent grace recovery must flush warm stream even after runner reconnects on Pod A (run=%s post=%q)", lastRunState, lastPostMsg)
		assert.True(t, orch.Gateway().IsConnected(env.Id), "reconnected gen-2 runner must stay connected")

		// Part (b): Competing sweep on Pod B sees |owner:pod-a in the grace-expiry repair marker
		// and fetches Pod A's warm snapshot instead of clearing the marker with a cold checkpoint!
		memStore2, host2, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		owner2 := model.NewId()
		rawToken2, hash2, err := GenerateToken()
		require.NoError(t, err)
		env2, err := memStore2.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: owner2, Name: "R18 M1b Competing Sweep",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash2, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA, framesA := connectMockAuthRunner(t, orchA, env2, rawToken2, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		th2, run2, err := orchA.CreateThread(rctx, owner2, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "competing sweep grace marker",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th2.Id, RunID: run2.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th2.Id, RunID: run2.Id, Data: json.RawMessage(`{"delta":"warm pod-a grace buffer"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		// Commit grace expiry marker encoding BOTH opID and owner:pod-a (as Pod A's grace cleanup writes).
		graceMarker := model.EncodePostRepairMarkerWithOpAndOwner("runner_disconnected", model.NewId(), orchA.NodeID())
		_, opID, ownerNodeID, pending := model.DecodePostRepairMeta(graceMarker)
		assert.True(t, pending)
		assert.NotEmpty(t, opID)
		assert.Equal(t, orchA.NodeID(), ownerNodeID)

		res, err := memStore2.ExpireDisconnectedEnvironmentForNode(rctx, env2.Id, orchA.NodeID(), graceMarker, "disconnected", model.GetMillis())
		require.NoError(t, err)
		require.True(t, res.Cleared)

		// Competing sweep on cold Pod B runs BEFORE Pod A's callback -> MUST pull Pod A's warm snapshot!
		orchB.repairPendingOrphanPosts(rctx)
		gotRun2, err := memStore2.GetRun(rctx, run2.Id)
		require.NoError(t, err)
		assert.False(t, gotRun2.PostRepairPending, "competing sweep must clear marker after incorporating Pod A warm snapshot")
		host2.mu.Lock()
		gotPost2 := host2.posts[run2.ResponsePostId]
		host2.mu.Unlock()
		require.NotNil(t, gotPost2)
		assert.Equal(t, "warm pod-a grace buffer", gotPost2.Message, "competing sweep must preserve Pod A warm buffer instead of cold checkpoint")
	})

	t.Run("Major2_zero_reread_status_revisions_and_no_unversioned_events", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		prov := &countingManagedProvisioner{kind: model.AgentProvisionerK8s}
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       memStore,
			Host:        host,
			Provisioner: prov,
			NodeID:      "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M2 Rev Env",
			ProvisionerKind: model.AgentProvisionerK8s, Status: model.AgentEnvStatusSuspended,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// 1. publishEnvironmentStatusWithRevision(..., 0) MUST NOT emit an unversioned event!
		host.pub.Reset()
		orch.Gateway().publishEnvironmentStatusWithRevision(ownerID, env.Id, model.AgentEnvStatusDegraded, 0, nil, "", 0)
		assert.Empty(t, host.pub.Events(), "must never emit an unversioned environment status event")

		// 2. WakeEnvironment emits waking with the exact committed UpdateAt revision (same row!).
		host.pub.Reset()
		wokenEnv, err := orch.WakeEnvironment(rctx, ownerID)
		require.NoError(t, err)
		require.Greater(t, wokenEnv.UpdateAt, env.UpdateAt)
		var wakingRev int64
		for _, rec := range host.pub.Events() {
			if rec.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && rec.Event.GetData()["status"] == string(model.AgentEnvStatusWaking) {
				if rev, ok := rec.Event.GetData()["status_revision"].(int64); ok {
					wakingRev = rev
				}
			}
		}
		assert.Equal(t, wokenEnv.UpdateAt, wakingRev, "WakeEnvironment must emit exact committed status_revision without rereading")

		// 3. EventProvidersProbed emits providers with monotonic revision from UpsertProviderInstancesForEnvReturning.
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()
		afterHelloEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		host.pub.Reset()
		probedPayload, err := json.Marshal(ProvidersProbedData{Providers: testCrossPodProviders()})
		require.NoError(t, err)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventProvidersProbed, Data: probedPayload})
		_ = waitForFrameType(t, frames, MsgServerAck)
		var probedRev int64
		for _, rec := range host.pub.Events() {
			if rec.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && rec.Event.GetData()["providers"] != nil {
				if rev, ok := rec.Event.GetData()["status_revision"].(int64); ok {
					probedRev = rev
				}
			}
		}
		assert.Greater(t, probedRev, afterHelloEnv.UpdateAt, "EventProvidersProbed must advance and emit exact committed status_revision")
	})

	t.Run("Major3_positive_revision_fence_and_queued_admission_retry", func(t *testing.T) {
		memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M3 Admission Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect legacy/incomplete-hello runner to Pod B with SupportsSteer=false so R2 queues behind R1.
		noSteerProviders := testCrossPodProviders()
		noSteerProviders[0].Capabilities.SupportsSteer = false
		wsB1, framesB1 := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteerProviders, nil, false)
		defer func() { _ = wsB1.Close() }()

		// Start R1 on Pod A -> routed to Pod B -> running on gen 1.
		th, r1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "first run on legacy socket",
		})
		require.NoError(t, err)
		f1 := waitForFrameType(t, framesB1, MsgServerStartTurn)
		var p1 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f1.Payload, &p1))
		require.Equal(t, r1.Id, p1.RunID)
		sendRunnerEventFrame(t, wsB1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesB1, MsgServerAck)

		// Part (a): Receiver MUST reject observedEnvRev == 0 and stale revision on incomplete socket
		// for BOTH queued-admission deferral AND immediate dispatch!
		badRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		_, zeroErr := orchB.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
			ThreadID: th.Id, RunID: badRun.Id, Prompt: "zero rev rejected",
		}, true, 0)
		require.ErrorIs(t, zeroErr, ErrRunnerConnChanged, "queued admission must reject observedEnvRev==0 on incomplete socket")
		_, staleErr := orchB.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
			ThreadID: th.Id, RunID: badRun.Id, Prompt: "stale rev rejected",
		}, true, 1)
		require.ErrorIs(t, staleErr, ErrRunnerConnChanged, "queued admission must reject observedEnvRev < helloRev on incomplete socket")
		require.NoError(t, memStore.UpdateRunStatus(rctx, badRun.Id, model.AgentRunStatusInterrupted, "", "test_cleanup", "cleanup", nil, model.GetMillis()))

		// Part (b): Drop the initial queued-admission RPC in transit -> Pod A MUST retain the exact
		// original SaveRun revision and retry until Pod B records admittedOnGen[r2] = gen1, so when
		// R1 completes, Pod B drains R2 cleanly on the legacy incomplete socket!
		bus.mu.Lock()
		bus.dropNext = true
		bus.mu.Unlock()
		r2, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "second queued run after dropped admission RPC"})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, r2.Status)

		// Wait for Pod A's automatic bounded retry to register admittedOnGen[r2] on Pod B!
		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			gen := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			return gen > 0
		}, 3*time.Second, 15*time.Millisecond, "Pod A must retry failed queued-admission RPC against original positive fence")

		// Complete R1 -> Pod B drains R2 synchronously inside EventRunCompleted BEFORE sending
		// server.ack for seq 2, so server.start_turn for R2 arrives ahead of server.ack!
		sendRunnerEventFrame(t, wsB1, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{"final_text":"r1 done"}`)})
		f2 := waitForFrameType(t, framesB1, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, r2.Id, p2.RunID, "Pod B must drain R2 on legacy socket once R1 finishes after retried admission")
		_ = waitForFrameType(t, framesB1, MsgServerAck)

		// Part (c): If Pod B reconnects to a newer incomplete gen 2 (helloRev > original observedEnvRev),
		// immediate dispatch with observedEnvRev == 0 or older gen-1 rev MUST be rejected (ZERO duplicate start_turn).
		r3, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex, Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		oldRev := r3.AdmittedEnvRevision
		require.Positive(t, oldRev)
		// Complete R2 (per-run seq starts at 1) so thread is idle, then reconnect Pod B on a newer incomplete gen 2!
		sendRunnerEventFrame(t, wsB1, 1, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r2.Id, Data: json.RawMessage(`{"final_text":"r2 done"}`)})
		_ = waitForFrameType(t, framesB1, MsgServerAck)
		_ = wsB1.Close()
		wsB2, _ := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteerProviders, nil, false)
		defer func() { _ = wsB2.Close() }()

		_, immZeroErr := orchB.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
			ThreadID: th.Id, RunID: r3.Id, Prompt: "imm zero rejected",
		}, true, 0)
		require.ErrorIs(t, immZeroErr, ErrRunnerNotConnected, "immediate dispatch on incomplete gen-2 socket must reject observedEnvRev==0")
		_, immStaleErr := orchB.HandleRemoteStartTurnWithAdmission(rctx.Context(), env.Id, ServerStartTurnPayload{
			ThreadID: th.Id, RunID: r3.Id, Prompt: "imm stale rejected",
		}, true, oldRev)
		require.ErrorIs(t, immStaleErr, ErrRunnerConnChanged, "immediate dispatch on incomplete gen-2 socket must reject stale gen-1 observedEnvRev")
	})

	t.Run("Major5_non_context_publisher_fails_bounded_and_emits_conversation_updated", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		nonCtxPub := &nonContextPublisher{}

		// Verify projector.publishEventContext rejects non-ContextEventPublisher directly.
		plainProj := NewProjector(ProjectorConfig{
			Publisher:   nonCtxPub,
			PostUpdater: baseHost,
			PostReader:  baseHost,
		})
		err := plainProj.publishEventContext(context.Background(), model.NewWebSocketEvent(model.WebsocketEventAgentsPostUpdate, "", "", "u1", nil, ""))
		require.ErrorIs(t, err, ErrContextPublishUnsupported, "publishEventContext must reject non-ContextEventPublisher without synchronous fallback")
		assert.Empty(t, nonCtxPub.Events(), "non-context publisher must not be invoked synchronously inside fenced publishEventContext")

		// Verify Orchestrator emits WebsocketEventAgentsConversationUpdated when fenced approval publication fails!
		stalledHost := &blockingContextPublisherHost{
			fakeAppHost: baseHost,
			unblockCh:   make(chan struct{}),
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       memStore,
			Host:        stalledHost,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "pod-a",
		})
		t.Cleanup(func() {
			close(stalledHost.unblockCh)
			orch.Shutdown()
		})

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M5 Resync Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "resync on fenced pub timeout",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, frames, MsgServerAck)
		sendRunnerEventFrame(t, ws, 2, RunnerEventPayload{
			Kind: EventRequestOpened, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"r18_m5_req","kind":"approval","payload":{"command":"echo hi"}}`),
		})
		_ = waitForFrameType(t, frames, MsgServerAck)
		reqs, err := memStore.ListRequestsByRun(rctx, run.Id)
		require.NoError(t, err)
		require.Len(t, reqs, 1)

		baseHost.pub.Reset()
		stalledHost.blockContinue.Store(true)
		_, respErr := orch.RespondRuntimeRequest(rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
		require.NoError(t, respErr)

		// Verify WebsocketEventAgentsConversationUpdated was emitted asynchronously for th.Id as post-fence recovery!
		require.Eventually(t, func() bool {
			for _, rec := range baseHost.pub.Events() {
				if rec.Event.EventType() == model.WebsocketEventAgentsConversationUpdated && rec.Event.GetData()["conversation_id"] == th.Id {
					return true
				}
			}
			return false
		}, 2*time.Second, 10*time.Millisecond, "fenced approval publication failure must emit agent_conversation_updated resync event")
	})

	t.Run("Major6_DisconnectAll_and_Shutdown_serialize_under_envMu_with_WithCurrentConnGen", func(t *testing.T) {
		for _, mode := range []string{"DisconnectAll", "Shutdown"} {
			t.Run(mode, func(t *testing.T) {
				memStore := newMemHarnessStore()
				host := newFakeAppHost()
				orch := NewOrchestrator(OrchestratorConfig{
					Store:       memStore,
					Host:        host,
					Provisioner: NewBYOProvisioner(),
					NodeID:      "pod-a",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				rawToken, hash, err := GenerateToken()
				require.NoError(t, err)
				env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
					Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M6 " + mode,
					ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
					AuthTokenHash: hash, WorkspaceRoot: "/workspace",
				})
				require.NoError(t, err)
				ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
				defer func() { _ = ws.Close() }()

				curGen := orch.Gateway().CurrentConnGen(env.Id)
				require.NotZero(t, curGen)

				enteredFence := make(chan struct{})
				releaseFence := make(chan struct{})
				fenceDone := make(chan error, 1)
				var stillConnectedMidFence atomic.Bool

				go func() {
					_, fErr := orch.Gateway().WithCurrentConnGen(env.Id, curGen, func() (bool, error) {
						close(enteredFence)
						<-releaseFence
						// While inside WithCurrentConnGen, conn MUST still be present at curGen!
						stillConnectedMidFence.Store(orch.Gateway().CurrentConnGen(env.Id) == curGen)
						return true, nil
					})
					fenceDone <- fErr
				}()
				<-enteredFence

				teardownDone := make(chan struct{})
				go func() {
					defer close(teardownDone)
					if mode == "DisconnectAll" {
						orch.Gateway().DisconnectAll()
					} else {
						orch.Gateway().Shutdown()
					}
				}()

				// Teardown MUST block on envMu until WithCurrentConnGen releases!
				select {
				case <-teardownDone:
					t.Fatalf("%s bypassed envMu while WithCurrentConnGen was active", mode)
				case <-time.After(60 * time.Millisecond):
				}

				close(releaseFence)
				require.NoError(t, <-fenceDone)
				assert.True(t, stillConnectedMidFence.Load(), "connection generation must stay intact throughout WithCurrentConnGen")

				select {
				case <-teardownDone:
				case <-time.After(2 * time.Second):
					t.Fatalf("%s deadlocked after WithCurrentConnGen released", mode)
				}
				assert.False(t, orch.Gateway().IsConnected(env.Id), "%s must remove connection after envMu releases", mode)
			})
		}
	})

	t.Run("Major7_empty_confirmed_runIDs_is_strict_noop_never_detaches_siblings", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M7 Empty RunIDs",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		th, run, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "sibling stays untouched",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"sibling stream alive"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		// Empty RunIDs sent to FetchDetachedRunSnapshots AND HandleRemoteCloseEnvironmentWithSnapshots
		// MUST detach ZERO streams and leave sibling tracking & live projector stream intact!
		snaps, fetchErr := orchB.runnerRouter.FetchDetachedRunSnapshots(rctx.Context(), orchA.NodeID(), env.Id, nil)
		require.NoError(t, fetchErr)
		assert.Empty(t, snaps)

		_, closeSnaps := orchA.HandleRemoteCloseEnvironmentWithSnapshots(env.Id, true, "environment_suspended", hash, env.UpdateAt, true, false, nil)
		assert.Empty(t, closeSnaps, "empty RunIDs must NOT detach all tracked streams")

		liveSnap, ok := orchA.projector.GetRunStreamSnapshot(run.Id)
		require.True(t, ok, "sibling live projector stream must remain intact on empty RunIDs")
		assert.Equal(t, "sibling stream alive", liveSnap.FullText)
	})

	t.Run("Major8_FetchDetachedRunSnapshots_never_closes_replacement_runner", func(t *testing.T) {
		memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken1, hash1, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M8 Replacement Safe",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash1, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsA1, framesA1 := connectMockAuthRunner(t, orchA, env, rawToken1, testCrossPodProviders())
		th, r1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "warm r1 before replacement",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA1, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA1, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA1, MsgServerAck)
		sendRunnerEventFrame(t, wsA1, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{"delta":"warm r1 snapshot across replacement"}`)})
		_ = waitForFrameType(t, framesA1, MsgServerAck)

		// Drop the REPLY after Pod A executes CloseEnvironmentWithSnapshots & caches R1's snapshot!
		replyDroppedCh := make(chan struct{})
		bus.mu.Lock()
		bus.dropNextReply = true
		bus.onReplyDropped = func() {
			select {
			case <-replyDroppedCh:
			default:
				close(replyDroppedCh)
			}
		}
		bus.mu.Unlock()

		// Pod B calls force-suspend (CloseEnvironmentWithSnapshots detaches & caches R1 on Pod A, reply is lost!).
		require.NoError(t, orchB.SuspendEnvironmentByID(rctx, env.Id, 0, true))
		select {
		case <-replyDroppedCh:
		case <-time.After(3 * time.Second):
			t.Fatal("expected CloseEnvironmentWithSnapshots reply to be dropped after Pod A detached R1")
		}
		_ = wsA1.Close()

		// Rotate token and connect a healthy replacement runner to Pod A!
		rawToken2, hash2, err := GenerateToken()
		require.NoError(t, err)
		require.NoError(t, memStore.RotateEnvironmentTokenHash(rctx, env.Id, hash2, model.GetMillis()))
		wsA2, _ := connectMockAuthRunner(t, orchA, env, rawToken2, testCrossPodProviders())
		defer func() { _ = wsA2.Close() }()
		require.True(t, orchA.Gateway().IsConnected(env.Id))
		gen2 := orchA.Gateway().CurrentConnGen(env.Id)

		// Also verify unfenced CloseEnvironmentWithSnapshots (empty token hash) does NOT kill replacement runner!
		applied, _ := orchA.HandleRemoteCloseEnvironmentWithSnapshots(env.Id, true, "stale", "", 0, true, false, []string{r1.Id})
		assert.False(t, applied, "unfenced empty-token CloseEnvironmentWithSnapshots must NOT close replacement socket")
		assert.Equal(t, gen2, orchA.Gateway().CurrentConnGen(env.Id), "replacement socket must remain connected")

		// Pod B's repair retry / sweep fetches R1 via FetchDetachedRunSnapshots -> recovers R1's warm text
		// WITHOUT disconnecting the healthy replacement runner on Pod A!
		require.Eventually(t, func() bool {
			r, gErr := memStore.GetRun(rctx, r1.Id)
			if gErr != nil || r == nil || r.PostRepairPending {
				return false
			}
			host.mu.Lock()
			p := host.posts[r1.ResponsePostId]
			msg := ""
			if p != nil {
				msg = p.Message
			}
			host.mu.Unlock()
			return msg == "warm r1 snapshot across replacement"
		}, 3*time.Second, 15*time.Millisecond, "Pod B retry must recover R1 warm snapshot cleanly via FetchDetachedRunSnapshots")

		assert.True(t, orchA.Gateway().IsConnected(env.Id), "healthy replacement runner must remain connected")
		assert.Equal(t, gen2, orchA.Gateway().CurrentConnGen(env.Id), "replacement runner connGen must be unchanged")
	})

	t.Run("Major9_serialized_concurrent_fetch_owner_local_sweep_eviction_and_true_reply_drop", func(t *testing.T) {
		memStore, host, bus, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M9 Cache & Sweep",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		// (a) Concurrent fetches for the same run serialize under lockRun: BOTH receive the warm snapshot!
		th1, r1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "concurrent fetch",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th1.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th1.Id, RunID: r1.Id, Data: json.RawMessage(`{"delta":"serialized concurrent text"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		startGate := make(chan struct{})
		resCh := make(chan []*DetachedRunSnapshot, 2)
		for range 2 {
			go func() {
				<-startGate
				resCh <- orchA.HandleRemoteFetchDetachedSnapshots(env.Id, []string{r1.Id})
			}()
		}
		close(startGate)
		s1 := <-resCh
		s2 := <-resCh
		require.Len(t, s1, 1, "first concurrent fetch must get warm snapshot")
		require.Len(t, s2, 1, "second concurrent fetch must hit cache after lockRun instead of returning empty")
		assert.Equal(t, "serialized concurrent text", s1[0].Text)
		assert.Equal(t, "serialized concurrent text", s2[0].Text)

		// (b) Capacity pressure (> 1024 entries) MUST NEVER evict an unacknowledged snapshot!
		orchA.mu.Lock()
		for i := range 1100 {
			orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{
				RunID: fmt.Sprintf("filler_unacked_%d", i),
				Text:  "filler",
			})
		}
		orchA.mu.Unlock()
		preserved := orchA.cachedDetachedSnapshot(r1.Id)
		require.NotNil(t, preserved, "unacknowledged snapshot for r1 must NEVER be evicted under cache pressure")
		assert.Equal(t, "serialized concurrent text", preserved.Text)

		// (c) Owner-local sweep on Pod A MUST consult Pod A's detachedSnapshots cache when live stream was already detached!
		markerLocal := model.EncodePostRepairMarkerWithOwner("runner_disconnected", orchA.NodeID())
		require.NoError(t, memStore.UpdateRunStatus(rctx, r1.Id, model.AgentRunStatusInterrupted, "", markerLocal, "disconnected", nil, model.GetMillis()))
		orchA.repairPendingOrphanPosts(rctx)
		gotR1, err := memStore.GetRun(rctx, r1.Id)
		require.NoError(t, err)
		assert.False(t, gotR1.PostRepairPending, "owner-local sweep must clear marker")
		host.mu.Lock()
		p1 := host.posts[r1.ResponsePostId]
		host.mu.Unlock()
		require.NotNil(t, p1)
		assert.Equal(t, "serialized concurrent text", p1.Message, "owner-local sweep must use detachedSnapshots cache instead of cold post")
		assert.Nil(t, orchA.cachedDetachedSnapshot(r1.Id), "owner-local sweep must ack and clean up local cache entry after finalizing")

		// (d) True reply-drop AFTER owner detaches + synchronized competing sweep on Pod B recovers warm buffer!
		th2, r2, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "reply drop competing sweep",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesA, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsA, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th2.Id, RunID: r2.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)
		sendRunnerEventFrame(t, wsA, 2, RunnerEventPayload{Kind: EventTextDelta, ThreadID: th2.Id, RunID: r2.Id, Data: json.RawMessage(`{"delta":"warm text across true reply drop"}`)})
		_ = waitForFrameType(t, framesA, MsgServerAck)

		replyDropped := make(chan struct{})
		bus.mu.Lock()
		bus.dropNextReply = true
		bus.onReplyDropped = func() {
			select {
			case <-replyDropped:
			default:
				close(replyDropped)
			}
		}
		bus.mu.Unlock()

		// Trigger FetchDetachedRunSnapshots from Pod B -> Pod A detaches & caches, reply is dropped on the wire!
		fetchDone := make(chan error, 1)
		go func() {
			_, fErr := orchB.runnerRouter.FetchDetachedRunSnapshots(rctx.Context(), orchA.NodeID(), env.Id, []string{r2.Id})
			fetchDone <- fErr
		}()
		select {
		case <-replyDropped:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for true reply drop after owner detachment")
		}
		// Confirm owner already detached live stream AND cached snapshot!
		require.NotNil(t, orchA.cachedDetachedSnapshot(r2.Id), "owner must have detached & cached r2 before reply was dropped")

		// Mark r2 pending repair with owner=pod-a and run synchronized competing sweep on Pod B!
		markerRemote := model.EncodePostRepairMarkerWithOwner("environment_suspended", orchA.NodeID())
		require.NoError(t, memStore.UpdateRunStatus(rctx, r2.Id, model.AgentRunStatusInterrupted, "", markerRemote, "suspended", nil, model.GetMillis()))
		orchB.repairPendingOrphanPosts(rctx)

		gotR2, err := memStore.GetRun(rctx, r2.Id)
		require.NoError(t, err)
		assert.False(t, gotR2.PostRepairPending)
		host.mu.Lock()
		p2 := host.posts[r2.ResponsePostId]
		host.mu.Unlock()
		require.NotNil(t, p2)
		assert.Equal(t, "warm text across true reply drop", p2.Message, "competing sweep after true reply drop must recover cached warm buffer")
		require.Error(t, <-fetchDone, "initial FetchDetachedRunSnapshots RPC must time out after reply was dropped")
	})

	t.Run("Major10_deleted_thread_repair_preserves_completed_and_failed_posts", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       memStore,
			Host:        host,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M10 SoftDeleted",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			AuthTokenHash: model.NewId(), WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		for _, tc := range []struct {
			name   string
			status model.AgentRunStatus
			text   string
		}{
			{name: "completed", status: model.AgentRunStatusCompleted, text: "authoritative completed answer"},
			{name: "failed", status: model.AgentRunStatusFailed, text: "authoritative failed answer"},
		} {
			respPost, pErr := host.CreatePost(rctx, &model.Post{
				UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
				Message: tc.text,
				Props:   model.StringInterface{"harness_status": string(tc.status)},
			})
			require.NoError(t, pErr)
			run, rErr := memStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusInterrupted, ErrorCode: model.EncodePostRepairMarker("thread_deleted"),
				CompletedAt: model.GetMillis(),
			})
			require.NoError(t, rErr)
			// Soft-delete the thread before sweep.
			memStore.mu.Lock()
			memStore.threads[th.Id].DeleteAt = model.GetMillis()
			memStore.mu.Unlock()

			orch.repairPendingOrphanPosts(rctx)

			gotRun, gErr := memStore.GetRun(rctx, run.Id)
			require.NoError(t, gErr)
			assert.False(t, gotRun.PostRepairPending, "%s: repair marker must be cleared", tc.name)
			host.mu.Lock()
			gotPost := host.posts[respPost.Id]
			gotStatus, _ := gotPost.GetProp("harness_status").(string)
			gotMsg := gotPost.Message
			host.mu.Unlock()
			assert.Equal(t, string(tc.status), gotStatus, "%s: soft-deleted thread repair must preserve terminal status", tc.name)
			assert.Equal(t, tc.text, gotMsg, "%s: soft-deleted thread repair must preserve authoritative terminal message", tc.name)

			// Restore DeleteAt for next subcase.
			memStore.mu.Lock()
			memStore.threads[th.Id].DeleteAt = 0
			memStore.mu.Unlock()
		}
	})

	t.Run("Major11_zero_active_revocation_finalizes_pending_revoked_and_preserves_completed_sibling", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       memStore,
			Host:        host,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "pod-b",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R18 M11 ZeroActive Revoke",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// R1: already marked access_revoked_pending by Pod A (so activeCount == 0 on Pod B!),
		// still has a live warm stream on Pod B and non-terminal response post.
		r1Post, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "",
		})
		require.NoError(t, err)
		r1, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: r1Post.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: "access_revoked_pending",
			ErrorMessage: sanitizeRunErrorMessage("access_revoked"), CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		r1Meta := RunProjectionMeta{RunID: r1.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: r1Post.Id}
		orch.trackRun(env.Id, r1Meta)
		orch.markRunDispatchedForEnv(env.Id, r1.Id, orch.Gateway().CurrentConnGen(env.Id))
		orch.projector.HandleRunStarted(r1Meta)
		orch.projector.HandleTextDelta(rctx, r1Meta, "partial revoked output")

		// R2: sibling run already completed on another pod, still stale-tracked locally on Pod B.
		r2Post, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
			Message: "completed sibling text",
			Props:   model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		})
		require.NoError(t, err)
		r2, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: r2Post.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusCompleted, CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		r2Meta := RunProjectionMeta{RunID: r2.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: r2Post.Id}
		orch.trackRun(env.Id, r2Meta)
		orch.markRunDispatchedForEnv(env.Id, r2.Id, orch.Gateway().CurrentConnGen(env.Id))
		orch.projector.HandleRunStarted(r2Meta)

		host.pub.Reset()
		host.harnessAccessOverrides[ownerID] = model.UserAgentHarnessAccessDisabled
		require.NoError(t, orch.SuspendExistingEnvironmentIfDisallowed(rctx, ownerID))

		// R1 MUST have received server.interrupt_turn, flipped to access_revoked, finalized its post,
		// AND emitted cancel; R2 MUST NOT receive server.interrupt_turn or cancel and its post stays completed!
		intFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
		var intPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intFrame.Payload, &intPayload))
		assert.Equal(t, r1.Id, intPayload.RunID, "ONLY access_revoked_pending R1 must receive server.interrupt_turn")

		gotR1, err := memStore.GetRun(rctx, r1.Id)
		require.NoError(t, err)
		assert.Equal(t, "access_revoked", gotR1.ErrorCode, "R1 marker must be finalized to access_revoked")

		host.mu.Lock()
		gotR1Post := host.posts[r1Post.Id]
		r1Status, _ := gotR1Post.GetProp("harness_status").(string)
		r1Msg := gotR1Post.Message
		gotR2Post := host.posts[r2Post.Id]
		r2Status, _ := gotR2Post.GetProp("harness_status").(string)
		r2Msg := gotR2Post.Message
		host.mu.Unlock()
		assert.Equal(t, string(model.AgentRunStatusInterrupted), r1Status, "R1 post must be finalized as interrupted")
		assert.Equal(t, "partial revoked output", r1Msg, "R1 warm stream text must be preserved on finalization")
		assert.Equal(t, string(model.AgentRunStatusCompleted), r2Status, "completed sibling R2 post status must stay untouched")
		assert.Equal(t, "completed sibling text", r2Msg, "completed sibling R2 post text must stay untouched")

		sawR1Cancel := false
		for _, rec := range host.pub.Events() {
			evt := rec.Event
			if evt.EventType() == model.WebsocketEventAgentsPostUpdate && evt.GetData()["control"] == "cancel" {
				if evt.GetData()["run_id"] == r1.Id {
					sawR1Cancel = true
				}
				if evt.GetData()["run_id"] == r2.Id {
					t.Fatalf("zero-active revocation must NOT publish cancel for completed sibling R2")
				}
			}
		}
		assert.True(t, sawR1Cancel, "R1 must publish stream cancel event")
	})
}

// TestCrossPod_Round19CodexFindings covers all 11 findings (10 Major + 1 Minor) from Codex Re-check v19:
//   - Major #1: conditional terminal post write prevents competing sweep from overwriting "prefix + tail" back to "prefix"
//   - Major #2a: 128-char ownerNodeID + 26-char graceOpID encodes via compact resolvable owner hash and fetches warm snapshot
//   - Major #2b: soft-deleted thread after grace commit resolves stamped warm owner snapshot before clearing marker
//   - Major #3: wake fast path conditional on status='ready' never returns stale ready/rev after concurrent suspend
//   - Major #4: local admission stamp fenced under WithEnvConnGenAndRev against captured owner/revision across gen1->gen2 reconnect
//   - Major #5: unacknowledged queued-admission retries indefinitely past 20 transient failures until transport recovers
//   - Major #6: skipped fenced publish (false, nil) + saturated cross-pod queue drain + legacy publisher async resync
//   - Major #7: delayed CloseEnvironmentWithSnapshots fenced by monotonic connectStatusRev survives same-token reconnect
//   - Major #8: revocation never admits concurrently created active R2, and transient post failure retains durable repair marker for R1
//   - Major #9: aged unacknowledged detached snapshots reconcile against durable finalization and evict cleanly on lost ACK
//   - Major #10: DisconnectAll suppresses natural-disconnect grace arming atomically before releasing g.mu
//   - Minor #11: omitted detach_only + empty run_ids on close RPC never implicitly cancels all tracked streams
func TestCrossPod_Round19CodexFindings(t *testing.T) {
	t.Run("Major1_conditional_post_write_prevents_stale_sweep_overwrite", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		bus := newInMemoryClusterBus()

		// Pod B pauses right after reading the nonterminal checkpoint "prefix" before fetching Pod A's snapshot.
		podBReadPrefix := make(chan struct{})
		releasePodB := make(chan struct{})
		var pausedOnce atomic.Bool
		hostB := &hookedPostHost{fakeAppHost: baseHost}
		// Minor #10: pause AFTER GetPost has cloned the nonterminal "prefix" snapshot and captured
		// its UpdateAt so Pod B genuinely races UpdateResponsePostIfUnmodified and hits ErrPostUpdateConflict!
		hostB.onAfterGetPost = func(post *model.Post) error {
			if post != nil && post.Message == "prefix" && pausedOnce.CompareAndSwap(true, false) {
				close(podBReadPrefix)
				<-releasePodB
			}
			return nil
		}

		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r19-m1" }, Logger: baseHost.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r19-m1" }, Logger: baseHost.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: baseHost, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: hostB, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M1 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "prefix",
		})
		require.NoError(t, err)
		marker := model.EncodePostRepairMarkerWithOwner("runner_disconnected", "pod-a")
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: marker,
			ErrorMessage: sanitizeRunErrorMessage("runner_disconnected"), CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		// Cache Pod A's warm detached snapshot containing "prefix + tail".
		orchA.mu.Lock()
		orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{
			RunID:            run.Id,
			Text:             "prefix + tail",
			IsUnhydratedTail: false,
		})
		orchA.mu.Unlock()

		// Arm barrier so Pod B's sweep pauses right after reading nonterminal "prefix".
		pausedOnce.Store(true)
		podBDone := make(chan struct{})
		go func() {
			defer close(podBDone)
			orchB.repairPendingOrphanPosts(rctx)
		}()

		select {
		case <-podBReadPrefix:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B to read prefix")
		}

		// While Pod B is paused after reading "prefix", Pod A finishes repair: persists "prefix + tail",
		// clears the durable marker, and acknowledges/removes its cached snapshot!
		orchA.repairPendingOrphanPosts(rctx)
		gotAfterA, err := baseHost.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		require.Equal(t, "prefix + tail", gotAfterA.Message)
		require.Equal(t, string(model.AgentRunStatusInterrupted), gotAfterA.GetProp("harness_status"))
		require.Nil(t, orchA.cachedDetachedSnapshot(run.Id), "Pod A must have cleared its cached snapshot after repair")

		// Release Pod B: its fetch from Pod A returns empty, its conditional post write MUST hit
		// ErrPostUpdateConflict, re-read terminal "prefix + tail", and NEVER overwrite back to "prefix"!
		close(releasePodB)
		select {
		case <-podBDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B sweep to finish")
		}

		assert.GreaterOrEqual(t, hostB.conflictCount.Load(), int32(1), "Pod B must genuinely hit ErrPostUpdateConflict after cloning nonterminal prefix")
		finalPost, err := baseHost.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		assert.Equal(t, "prefix + tail", finalPost.Message, "Pod B competing sweep must NEVER overwrite already-repaired post with stale prefix")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))
	})

	t.Run("Major2_128char_node_id_compact_owner_hash_and_deleted_thread_recovery", func(t *testing.T) {
		longNodeA := "pod-a-" + strings.Repeat("x", model.AgentEnvConnectedNodeIdMaxRunes-6)
		require.Equal(t, model.AgentEnvConnectedNodeIdMaxRunes, len(longNodeA))
		graceOpID := model.NewId()

		marker := model.EncodePostRepairMarkerWithOpAndOwner("runner_disconnected", graceOpID, longNodeA)
		assert.LessOrEqual(t, len([]rune(marker)), model.AgentRunErrorCodeMaxRunes, "marker must always fit within 128 runes")
		decReason, decOp, decOwnerRef, pending := model.DecodePostRepairMeta(marker)
		assert.True(t, pending)
		assert.Equal(t, "runner_disconnected", decReason)
		assert.Equal(t, graceOpID, decOp)
		hash, isHash := model.ParsePostRepairOwnerHash(decOwnerRef)
		require.True(t, isHash, "128-char node ID + 26-char opID must encode compact resolvable owner hash")
		assert.Equal(t, model.PostRepairOwnerHash(longNodeA), hash)

		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		tA := bus.addNode(longNodeA)
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r19-m2" }, Logger: host.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r19-m2" }, Logger: host.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: longNodeA,
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M2 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Part (a): Live thread with 128-char ownerNodeID resolves compact hash and fetches Pod A's warm snapshot.
		thLive, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		postLive, err := host.CreatePost(rctx, &model.Post{
			UserId: thLive.BotUserId, ChannelId: thLive.ChannelId, RootId: thLive.RootPostId, Message: "base-",
		})
		require.NoError(t, err)
		runLive, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: thLive.Id, ResponsePostId: postLive.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: marker,
			ErrorMessage: sanitizeRunErrorMessage("runner_disconnected"), CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		orchA.mu.Lock()
		orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{RunID: runLive.Id, Text: "warm128", IsUnhydratedTail: true})
		orchA.mu.Unlock()

		// Part (b): Soft-deleted thread after grace commit ALSO resolves compact owner hash and fetches warm snapshot!
		thDel, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		postDel, err := host.CreatePost(rctx, &model.Post{
			UserId: thDel.BotUserId, ChannelId: thDel.ChannelId, RootId: thDel.RootPostId, Message: "delbase-",
		})
		require.NoError(t, err)
		runDel, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: thDel.Id, ResponsePostId: postDel.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: marker,
			ErrorMessage: sanitizeRunErrorMessage("runner_disconnected"), CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		require.NoError(t, memStore.DeleteThread(rctx, thDel.Id, model.GetMillis()))
		orchA.mu.Lock()
		orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{RunID: runDel.Id, Text: "deleted-warm-tail", IsUnhydratedTail: true})
		orchA.mu.Unlock()

		// Pod B runs sweep -> resolves 128-char owner hash for BOTH live and soft-deleted threads!
		orchB.repairPendingOrphanPosts(rctx)

		gotLive, err := host.GetPost(rctx, postLive.Id)
		require.NoError(t, err)
		assert.Equal(t, "base-warm128", gotLive.Message, "128-char ownerNodeID compact hash must resolve and merge warm snapshot")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), gotLive.GetProp("harness_status"))

		gotDel, err := host.GetPost(rctx, postDel.Id)
		require.NoError(t, err)
		assert.Equal(t, "delbase-deleted-warm-tail", gotDel.Message, "soft-deleted thread repair must resolve stamped owner snapshot before clearing marker")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), gotDel.GetProp("harness_status"))

		gotRunDel, err := memStore.GetRun(rctx, runDel.Id)
		require.NoError(t, err)
		assert.False(t, gotRunDel.PostRepairPending, "marker must be cleared after deleted-thread owner recovery succeeds")
	})

	t.Run("Major3_wake_fast_path_never_returns_stale_ready_after_concurrent_suspend", func(t *testing.T) {
		memStore := newMemHarnessStore()
		wakeAtReady := make(chan struct{})
		releaseWake := make(chan struct{})
		var hookedOnce atomic.Bool

		hookStore := &round19HookStore{
			memHarnessStore: memStore,
			onBeforeTouchReady: func() {
				if hookedOnce.CompareAndSwap(true, false) {
					close(wakeAtReady)
					<-releaseWake
				}
			},
		}
		host := newFakeAppHost()
		prov := &countingManagedProvisioner{kind: model.AgentProvisionerK8s}
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: prov, NodeID: "pod-a",
		})
		t.Cleanup(orchA.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M3 Wake Race",
			ProvisionerKind: model.AgentProvisionerK8s, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		readyEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		require.Equal(t, model.AgentEnvStatusReady, readyEnv.Status)

		// Arm barrier: Pod A reads ready/rev10 and pauses right before TouchReadyEnvironmentActivity.
		hookedOnce.Store(true)
		type wakeRes struct {
			env *model.AgentEnvironment
			err error
		}
		wakeDone := make(chan wakeRes, 1)
		go func() {
			e, wErr := orchA.WakeEnvironment(rctx, ownerID)
			wakeDone <- wakeRes{env: e, err: wErr}
		}()

		select {
		case <-wakeAtReady:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for WakeEnvironment to reach TouchReadyEnvironmentActivity")
		}

		// Pod B concurrently suspends the environment to suspended/rev11!
		suspRev, err := memStore.UpdateEnvironmentStatusReturning(rctx, env.Id, model.AgentEnvStatusSuspended, "", 0)
		require.NoError(t, err)
		require.Greater(t, suspRev, readyEnv.UpdateAt)

		// Release Pod A -> TouchReadyEnvironmentActivity MUST return updated=false, Pod A re-reads
		// suspended, wakes it to waking/rev12, and NEVER returns stale ready with revision >= suspRev!
		close(releaseWake)
		res := <-wakeDone
		require.NoError(t, res.err)
		require.NotNil(t, res.env)
		assert.Equal(t, model.AgentEnvStatusWaking, res.env.Status, "WakeEnvironment must NEVER return stale ready after concurrent suspend")
		assert.Greater(t, res.env.UpdateAt, suspRev)
	})

	t.Run("Major4_local_admission_stamp_fenced_across_incomplete_hello_reconnect", func(t *testing.T) {
		memStore := newMemHarnessStore()
		afterSaveRun := make(chan struct{})
		releaseSaveRun := make(chan struct{})
		var hookedOnce atomic.Bool

		hookStore := &round19HookStore{
			memHarnessStore: memStore,
			onAfterSaveRun: func(run *model.AgentRun) {
				if hookedOnce.CompareAndSwap(true, false) {
					close(afterSaveRun)
					<-releaseSaveRun
				}
			},
		}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M4 Local Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect gen 1 with incomplete hello (legacy runner).
		ws1, _ := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = ws1.Close() }()
		gen1 := orch.Gateway().CurrentConnGen(env.Id)

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Pause StartTurn right AFTER SaveRun SQL commits (under gen 1) and BEFORE local admission tracking.
		hookedOnce.Store(true)
		type turnRes struct {
			run *model.AgentRun
			err error
		}
		turnDone := make(chan turnRes, 1)
		go func() {
			r, sErr := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "gen1 run"})
			turnDone <- turnRes{run: r, err: sErr}
		}()

		select {
		case <-afterSaveRun:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for SaveRun commit")
		}

		// Reconnect gen 2 with an INCOMPLETE hello BEFORE StartTurn records local admission!
		ws2, frames2 := connectMockAuthRunnerWithActiveRuns(t, orch, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = ws2.Close() }()
		gen2 := orch.Gateway().CurrentConnGen(env.Id)
		require.Greater(t, gen2, gen1)

		close(releaseSaveRun)
		res := <-turnDone
		require.NoError(t, res.err)
		require.NotNil(t, res.run)

		// Verify run was NOT stamped onto gen 2 and NOT dispatched onto incomplete gen 2!
		orch.mu.Lock()
		stampedGen := orch.admittedOnGen[res.run.Id]
		dispatchedGen := orch.dispatchedRuns[res.run.Id]
		orch.mu.Unlock()
		assert.NotEqual(t, gen2, stampedGen, "gen-1 run must NOT be stamped onto incomplete gen-2 socket")
		assert.NotEqual(t, gen2, dispatchedGen, "gen-1 run must NOT be dispatched onto incomplete gen-2 socket")

		select {
		case f := <-frames2:
			if f.Type == MsgServerStartTurn {
				t.Fatalf("unexpected server.start_turn dispatched on incomplete gen 2 for gen-1 run")
			}
		case <-time.After(150 * time.Millisecond):
		}
	})

	t.Run("Major5_queued_admission_retries_past_20_transient_failures_until_recovery", func(t *testing.T) {
		memStore, host, _, nodeA, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		// Fast retry cap so >20 retries finish in well under a second.
		orchA.mu.Lock()
		orchA.remoteAdmissionMaxBackoff = 10 * time.Millisecond
		orchA.mu.Unlock()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M5 Retry >20",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Incomplete hello on Pod B with SupportsSteer=false so R2 queues behind R1.
		noSteer := testCrossPodProviders()
		noSteer[0].Capabilities.SupportsSteer = false
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteer, nil, false)
		defer func() { _ = wsB.Close() }()

		th, r1, err := orchA.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "first run",
		})
		require.NoError(t, err)
		f1 := waitForFrameType(t, framesB, MsgServerStartTurn)
		var p1 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f1.Payload, &p1))
		require.Equal(t, r1.Id, p1.RunID)
		sendRunnerEventFrame(t, wsB, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesB, MsgServerAck)

		// Partition Pod A from Pod B so >20 consecutive transient transport attempts fail (exceeding the old 20-attempt cutoff!).
		nodeA.setPeerHidden("pod-b", true)

		r2, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "second run past 20 retries"})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, r2.Status)

		// Wait until Pod A has attempted >=22 retries without giving up!
		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			entry, ok := orchA.pendingRemoteAdmission[r2.Id]
			orchA.mu.Unlock()
			return ok && entry.attempts >= 22
		}, 5*time.Second, 10*time.Millisecond, "queued-admission retry must NOT stop after 20 attempts")

		// Heal cluster partition -> retry MUST succeed and register admittedOnGen[r2] on Pod B!
		nodeA.setPeerHidden("pod-b", false)

		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			_, admitted := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			return admitted
		}, 3*time.Second, 10*time.Millisecond, "queued admission must succeed once transport recovers after >20 failures")

		// Complete R1 -> R2 MUST dispatch cleanly on Pod B's incomplete socket!
		compData, _ := json.Marshal(RunCompletedData{FinalText: "r1 done"})
		sendRunnerEventFrame(t, wsB, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r1.Id, Data: compData})
		f2 := waitForFrameType(t, framesB, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, r2.Id, p2.RunID, "R2 must dispatch when R1 completes after transport recovery")
	})

	t.Run("Major6_approval_recovery_skipped_fence_saturated_drain_and_legacy_async", func(t *testing.T) {
		// Part (a): Skipped fenced publish (false, nil) + saturated cross-pod queue delivering
		// agent_conversation_updated to a Pod B subscriber once the queue drains!
		memStore := newMemHarnessStore()
		podBSub := make(chan *model.WebSocketEvent, 16)
		var saturated atomic.Bool
		saturated.Store(true)
		var blockedAttempts atomic.Int32

		satHost := &round19SaturatedHost{
			fakeAppHost: newFakeAppHost(),
			onPublishCtx: func(ctx context.Context, evt *model.WebSocketEvent) error {
				if evt != nil && evt.EventType() == model.WebsocketEventAgentsConversationUpdated {
					if saturated.Load() {
						blockedAttempts.Add(1)
						return context.DeadlineExceeded
					}
					podBSub <- evt
					return nil
				}
				return nil
			},
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: satHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		orch.mu.Lock()
		orch.conversationResyncRetryDelay = 15 * time.Millisecond
		orch.mu.Unlock()
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(satHost.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M6 Sat Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-other", // Ownership moved -> ExecuteFencedForEnvAndRun returns (false, nil)!
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusWaitingApproval,
		})
		require.NoError(t, err)
		req := &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: run.Id, AgentThreadId: th.Id,
			Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusApproved,
		}
		// Enable router mode so ExecuteFencedForEnvAndRun enforces node ownership -> returns (false, nil)!
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		orch.runnerRouter = NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r19-m6" }, Logger: satHost.Logger(),
		})
		t.Cleanup(orch.runnerRouter.(*ClusterRunnerRouter).Close)

		// Invoke applyRuntimeRequestDeliveredSideEffects: fence returns (false, nil) -> MUST schedule
		// coalesced async resync (returns immediately without blocking on saturated queue!).
		start := time.Now()
		orch.applyRuntimeRequestDeliveredSideEffects(th, 0, run, req, &model.RuntimeRequestDeliveryResult{
			DerivedRunStatus: model.AgentRunStatusRunning,
		}, nil)
		assert.Less(t, time.Since(start), 200*time.Millisecond, "caller must not block on saturated resync retries")

		// Confirm at least 2 saturated retry attempts fired while queue was saturated.
		require.Eventually(t, func() bool {
			return blockedAttempts.Load() >= 2
		}, 2*time.Second, 10*time.Millisecond, "async resync loop must retry while queue is saturated")

		// Drain queue -> Pod B subscriber MUST receive agent_conversation_updated!
		saturated.Store(false)
		select {
		case evt := <-podBSub:
			assert.Equal(t, model.WebsocketEventAgentsConversationUpdated, evt.EventType())
			assert.Equal(t, th.Id, evt.GetData()["conversation_id"])
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for Pod B subscriber to receive agent_conversation_updated after queue drained")
		}

		// Part (b): Legacy non-context EventPublisher must run on background goroutine without hanging caller!
		legacyUnblock := make(chan struct{})
		legacyDelivered := make(chan *model.WebSocketEvent, 4)
		legacyHost := &round19LegacyHost{
			base: newFakeAppHost(),
			onLegacyPublish: func(evt *model.WebSocketEvent) {
				if evt != nil && evt.EventType() == model.WebsocketEventAgentsConversationUpdated {
					<-legacyUnblock
					legacyDelivered <- evt
				}
			},
		}
		// Ensure round19LegacyHost genuinely does NOT implement ContextEventPublisher!
		var _ AppHost = legacyHost
		_, implementsCtxPub := any(legacyHost).(ContextEventPublisher)
		require.False(t, implementsCtxPub, "test host must be a true legacy EventPublisher without PublishWithContext")
		orchLegacy := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: legacyHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchLegacy.Shutdown)

		legacyStart := time.Now()
		orchLegacy.applyRuntimeRequestDeliveredSideEffects(th, 0, run, req, &model.RuntimeRequestDeliveryResult{
			DerivedRunStatus: model.AgentRunStatusRunning,
		}, nil)
		assert.Less(t, time.Since(legacyStart), 200*time.Millisecond, "legacy synchronous Publish must NOT block HTTP caller")

		close(legacyUnblock)
		select {
		case evt := <-legacyDelivered:
			assert.Equal(t, th.Id, evt.GetData()["conversation_id"])
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for legacy async resync delivery")
		}
	})

	t.Run("Major7_delayed_close_fenced_across_same_token_reconnect", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M7 SameToken Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect gen 1 on Pod A and snapshot env (capturing gen-1 UpdateAt ceiling).
		ws1, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		gen1 := orchA.Gateway().CurrentConnGen(env.Id)
		staleEnvSnapshot, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)

		// Reconnect gen 2 on Pod A with the EXACT SAME unchanged token!
		ws2, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws2.Close() }()
		_ = ws1.Close()
		gen2 := orchA.Gateway().CurrentConnGen(env.Id)
		require.Greater(t, gen2, gen1)

		// Delayed CloseEnvironmentWithSnapshots from Pod B carrying staleEnvSnapshot.UpdateAt + SAME token hash!
		applied, _, err := orchB.runnerRouter.CloseEnvironmentWithSnapshots(
			rctx.Context(), "pod-a", env.Id, true, "stale_suspend", hash, staleEnvSnapshot.UpdateAt, true, false, nil,
		)
		require.NoError(t, err)
		assert.False(t, applied, "delayed close for gen 1 MUST be fenced out by gen 2's higher connectStatusRev even with identical token")
		assert.True(t, orchA.Gateway().IsConnected(env.Id), "healthy gen 2 must remain CONNECTED")
		assert.Equal(t, gen2, orchA.Gateway().CurrentConnGen(env.Id))
	})

	t.Run("Major8_revocation_excludes_newly_admitted_active_and_retains_post_repair_marker", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		failPost := &failingUpdatePostHost{fakeAppHost: baseHost}

		// Inject a concurrent newly-admitted active run R2 right AFTER InterruptAllActiveRunsReturning commits R1!
		var threadIDForR2 string
		var r2ID atomic.Value
		var injectedOnce atomic.Bool
		hookStore := &round19HookStore{
			memHarnessStore: memStore,
			onAfterInterruptAll: func() {
				if injectedOnce.CompareAndSwap(true, false) && threadIDForR2 != "" {
					r2, sErr := memStore.SaveRun(request.EmptyContext(baseHost.Logger()), &model.AgentRun{
						AgentThreadId:  threadIDForR2,
						ResponsePostId: model.NewId(),
						DriverKind:     model.AgentDriverCodex,
						Status:         model.AgentRunStatusRunning,
					})
					if sErr == nil && r2 != nil {
						r2ID.Store(r2.Id)
					}
				}
			},
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: failPost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M8 Revoke",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		threadIDForR2 = th.Id

		// Completed sibling R0.
		r0Post, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "done r0",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		})
		require.NoError(t, err)
		_, err = memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: r0Post.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusCompleted, CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		// Confirmed active run R1 with warm stream + transient post failure!
		r1Post, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "",
		})
		require.NoError(t, err)
		r1, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: r1Post.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		r1Meta := RunProjectionMeta{RunID: r1.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: r1Post.Id}
		orch.trackRun(env.Id, r1Meta)
		orch.markRunDispatchedForEnv(env.Id, r1.Id, orch.Gateway().CurrentConnGen(env.Id))
		orch.projector.HandleRunStarted(r1Meta)
		orch.projector.HandleTextDelta(rctx, r1Meta, "r1-")
		orch.projector.HandleTextDelta(rctx, r1Meta, "warm")

		// Fail ALL post updates during revocation so R1's post write fails transiently!
		failPost.failAllUpdates.Store(true)
		injectedOnce.Store(true)
		baseHost.pub.Reset()
		baseHost.harnessAccessOverrides[ownerID] = model.UserAgentHarnessAccessDisabled
		require.NoError(t, orch.SuspendExistingEnvironmentIfDisallowed(rctx, ownerID))

		// (a) Newly-admitted active R2 must NOT receive server.interrupt_turn or cancel!
		gotR2ID, _ := r2ID.Load().(string)
		require.NotEmpty(t, gotR2ID, "concurrent active R2 must have been created after bulk interrupt")
		intFrame := waitForFrameType(t, frames, MsgServerInterruptTurn)
		var intPayload ServerInterruptTurnPayload
		require.NoError(t, json.Unmarshal(intFrame.Payload, &intPayload))
		assert.Equal(t, r1.Id, intPayload.RunID, "ONLY confirmed R1 must receive interrupt_turn")
		for _, rec := range baseHost.pub.Events() {
			if rec.Event.EventType() == model.WebsocketEventAgentsPostUpdate && rec.Event.GetData()["control"] == "cancel" {
				assert.NotEqual(t, gotR2ID, rec.Event.GetData()["run_id"], "unconfirmed concurrent active R2 must NEVER be cancelled in projection")
			}
		}
		gotR2, err := memStore.GetRun(rctx, gotR2ID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotR2.Status)

		// (b) Confirmed R1 MUST retain durable post-repair marker while post write is failing!
		gotR1, err := memStore.GetRun(rctx, r1.Id)
		require.NoError(t, err)
		assert.Equal(t, "access_revoked", gotR1.ErrorCode, "client-visible ErrorCode must be clean access_revoked")
		assert.True(t, gotR1.PostRepairPending, "R1 must retain durable post-repair marker after transient post write failure")

		// Recover post writes and run sweeper -> R1's post MUST finalize and clear its marker!
		failPost.failAllUpdates.Store(false)
		orch.repairPendingOrphanPosts(rctx)

		finalR1, err := memStore.GetRun(rctx, r1.Id)
		require.NoError(t, err)
		assert.False(t, finalR1.PostRepairPending, "repair sweep must clear R1 post-repair marker once post write succeeds")
		assert.Equal(t, "access_revoked", finalR1.ErrorCode)
		finalPost, err := baseHost.GetPost(rctx, r1Post.Id)
		require.NoError(t, err)
		assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))
		assert.Equal(t, "r1-warm", finalPost.Message, "R1 warm stream text must be preserved on repair retry")
	})

	t.Run("Major9_lost_ack_detached_snapshots_evict_once_durably_finalized", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orchA.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M9 Evict",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Run 1: Pod B finalized post + cleared marker, but remote ACK was lost!
		p1, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "finalized text",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusInterrupted)},
		})
		require.NoError(t, err)
		r1, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: p1.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: "runner_disconnected", CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		// Run 2: Unfinalized run (marker still pending, post still nonterminal) -> MUST stay retained!
		p2, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "partial",
		})
		require.NoError(t, err)
		r2, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: p2.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: model.EncodePostRepairMarkerWithOwner("runner_disconnected", "pod-a"),
			CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		orchA.mu.Lock()
		orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{RunID: r1.Id, Text: "finalized text", IsUnhydratedTail: false})
		orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{RunID: r2.Id, Text: "partial+tail", IsUnhydratedTail: false})
		orchA.mu.Unlock()

		evicted := orchA.reconcileDetachedSnapshots(rctx, 0)
		assert.Equal(t, 1, evicted, "exactly the durably finalized run's snapshot must be evicted")
		assert.Nil(t, orchA.cachedDetachedSnapshot(r1.Id), "durably finalized run snapshot must be evicted after lost ACK")
		assert.NotNil(t, orchA.cachedDetachedSnapshot(r2.Id), "unfinalized run snapshot must stay retained")
	})

	t.Run("Major10_disconnect_all_races_natural_disconnect_leaves_zero_grace_timers", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		var expiredCalled atomic.Int32
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 memStore,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "pod-a",
			DisconnectGracePeriod: 40 * time.Millisecond,
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 M10 DisconnectAll Race",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)

		// Capture conn and wrap OnDisconnectExpiredRuns + OnRunnerDisconnect (Minor #12: invoked ONCE).
		var disconnectCalls atomic.Int32
		gw := orch.Gateway()
		gw.mu.Lock()
		conn := gw.conns[env.Id]
		origExpired := gw.cfg.OnDisconnectExpiredRuns
		gw.cfg.OnDisconnectExpiredRuns = func(ctx context.Context, envID string, expiredGen uint64, runs []*model.AgentRun) {
			expiredCalled.Add(1)
			if origExpired != nil {
				origExpired(ctx, envID, expiredGen, runs)
			}
		}
		origDisconnect := gw.cfg.OnRunnerDisconnect
		gw.cfg.OnRunnerDisconnect = func(ctx context.Context, envID string, disconnectedGen uint64) {
			disconnectCalls.Add(1)
			if origDisconnect != nil {
				origDisconnect(ctx, envID, disconnectedGen)
			}
		}
		// Barrier right after DisconnectAll clears graceTimers & snapshots conns and releases g.mu:
		// trigger a natural handleDisconnect(conn) synchronously BEFORE DisconnectAll acquires envMu!
		gw.onAfterDisconnectAllSnapshot = func() {
			gw.handleDisconnect(conn)
		}
		gw.mu.Unlock()

		orch.DisconnectAllRunners()

		// Minor #12: OnRunnerDisconnect MUST be invoked exactly ONCE by whichever path removes conn.
		assert.Equal(t, int32(1), disconnectCalls.Load(), "OnRunnerDisconnect must be invoked once even when natural disconnect beats DisconnectAll to map removal")

		// ZERO grace timer may survive, and waiting past grace period MUST NOT fire grace expiry!
		gw.mu.Lock()
		remainingTimers := len(gw.graceTimers)
		gw.mu.Unlock()
		assert.Equal(t, 0, remainingTimers, "no grace timer may survive DisconnectAll racing natural disconnect")

		time.Sleep(120 * time.Millisecond)
		assert.Equal(t, int32(0), expiredCalled.Load(), "grace expiry must NEVER fire after intentional DisconnectAll")
		gotRun, err := memStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "run must NOT be interrupted by a stray grace timer after DisconnectAll")
	})

	t.Run("Minor11_omitted_detach_only_never_implicitly_cancels_all_streams", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R19 Minor11 Env",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := host.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "keep me",
		})
		require.NoError(t, err)
		r1, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		r1Meta := RunProjectionMeta{RunID: r1.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: respPost.Id}
		orchA.trackRun(env.Id, r1Meta)
		orchA.projector.HandleRunStarted(r1Meta)
		orchA.projector.HandleTextDelta(rctx, r1Meta, "still live")

		host.pub.Reset()
		// CloseEnvironment omits detach_only (false) and cancel_all (false) with empty run_ids,
		// passing the environment's positive revision so the close RPC is revision-fenced (Major #5).
		freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		applied, err := orchB.runnerRouter.CloseEnvironment(rctx.Context(), "pod-a", env.Id, true, "environment_suspended", hash, freshEnv.UpdateAt)
		require.NoError(t, err)
		assert.True(t, applied)

		// Tracked stream must NOT have been implicitly cancelled or finalized!
		for _, rec := range host.pub.Events() {
			if rec.Event.EventType() == model.WebsocketEventAgentsPostUpdate && rec.Event.GetData()["control"] == "cancel" {
				t.Fatalf("omitted detach_only + omitted cancel_all must NEVER implicitly cancel tracked streams")
			}
		}
		gotPost, err := host.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		assert.Empty(t, gotPost.GetProp("harness_status"), "post must not be finalized by omitted-field close RPC")
	})
}

type round19HookStore struct {
	*memHarnessStore
	onBeforeTouchReady  func()
	onAfterSaveRun      func(run *model.AgentRun)
	onAfterInterruptAll func()
}

func (s *round19HookStore) TouchReadyEnvironmentActivity(rctx request.CTX, id string, at int64) (model.AgentEnvironmentStatus, int64, int64, bool, error) {
	if s.onBeforeTouchReady != nil {
		s.onBeforeTouchReady()
	}
	return s.memHarnessStore.TouchReadyEnvironmentActivity(rctx, id, at)
}

func (s *round19HookStore) SaveRun(rctx request.CTX, run *model.AgentRun) (*model.AgentRun, error) {
	saved, err := s.memHarnessStore.SaveRun(rctx, run)
	if err == nil && s.onAfterSaveRun != nil {
		s.onAfterSaveRun(saved)
	}
	return saved, err
}

func (s *round19HookStore) InterruptAllActiveRunsReturning(rctx request.CTX, envID, errorCode, errorMessage string, completedAt int64) ([]*model.AgentRun, error) {
	runs, err := s.memHarnessStore.InterruptAllActiveRunsReturning(rctx, envID, errorCode, errorMessage, completedAt)
	if err == nil && s.onAfterInterruptAll != nil {
		s.onAfterInterruptAll()
	}
	return runs, err
}

type round19SaturatedHost struct {
	*fakeAppHost
	onPublishCtx func(ctx context.Context, evt *model.WebSocketEvent) error
}

func (h *round19SaturatedHost) PublishWithContext(ctx context.Context, evt *model.WebSocketEvent) error {
	if h.onPublishCtx != nil {
		return h.onPublishCtx(ctx, evt)
	}
	h.fakeAppHost.Publish(evt)
	return nil
}

// round19LegacyHost explicitly implements AppHost WITHOUT ContextEventPublisher (no PublishWithContext).
type round19LegacyHost struct {
	base            *fakeAppHost
	onLegacyPublish func(evt *model.WebSocketEvent)
}

func (h *round19LegacyHost) Publish(evt *model.WebSocketEvent) {
	if h.onLegacyPublish != nil {
		h.onLegacyPublish(evt)
	}
	h.base.Publish(evt)
}
func (h *round19LegacyHost) UpdateResponsePost(rctx request.CTX, postID string, message string, props model.StringInterface, final bool) error {
	return h.base.UpdateResponsePost(rctx, postID, message, props, final)
}
func (h *round19LegacyHost) Config() *model.Config    { return h.base.Config() }
func (h *round19LegacyHost) Logger() mlog.LoggerIFace { return h.base.Logger() }
func (h *round19LegacyHost) EnsureSystemAgentBot(rctx request.CTX, username, displayName string) (*model.Bot, error) {
	return h.base.EnsureSystemAgentBot(rctx, username, displayName)
}
func (h *round19LegacyHost) GetOrCreateDirectChannel(rctx request.CTX, userID, botUserID string) (*model.Channel, error) {
	return h.base.GetOrCreateDirectChannel(rctx, userID, botUserID)
}
func (h *round19LegacyHost) GetChannel(rctx request.CTX, channelID string) (*model.Channel, error) {
	return h.base.GetChannel(rctx, channelID)
}
func (h *round19LegacyHost) GetUser(rctx request.CTX, userID string) (*model.User, error) {
	return h.base.GetUser(rctx, userID)
}
func (h *round19LegacyHost) CreatePost(rctx request.CTX, post *model.Post) (*model.Post, error) {
	return h.base.CreatePost(rctx, post)
}
func (h *round19LegacyHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	return h.base.GetPost(rctx, postID)
}
func (h *round19LegacyHost) GetReplyCount(rctx request.CTX, rootPostID string) (int64, error) {
	return h.base.GetReplyCount(rctx, rootPostID)
}
func (h *round19LegacyHost) GetFileInfo(rctx request.CTX, fileID string) (*model.FileInfo, error) {
	return h.base.GetFileInfo(rctx, fileID)
}
func (h *round19LegacyHost) CanUserInvokeChannelAgent(rctx request.CTX, userID, channelID string) (bool, error) {
	return h.base.CanUserInvokeChannelAgent(rctx, userID, channelID)
}

// TestCrossPod_Round20CodexFindings provides deterministic regression coverage for all
// server/cluster findings from Codex Re-check v20:
//   - Major #1: BOTH immediate finalizers (local offline cancel + reconcileOrphanedRun) use
//     observed UpdateAt CAS + IsTerminal() + reread-on-conflict and never overwrite a winning sweep
//   - Major #2: local revocation/suspend stamps self owner and serves pendingRepairSnapshots in fetch RPC
//   - Major #3: immediate dispatch ignores surviving stale local socket when SaveRun captured remote owner
//   - Major #4: managed K8s env registers pendingRemoteAdmission BEFORE wake so retry survives >20 transient errors
//   - Major #5: Accept-for-session approval (non-nil UpdatedThread) bounds PublishThreadUpdated on saturated hub
//   - Major #7: closeEnvironmentAcrossClusterWithSnapshots keeps expectedMaxConnRev immutable across rediscovery
//     and receiver rejects revision-fenced close when connRev <= 0
//   - Minor #11: runPeriodicStaleOwnerSweep reconciles pod-local detached snapshots even when global mutex is busy
func TestCrossPod_Round20CodexFindings(t *testing.T) {
	t.Run("Major1_immediate_finalizers_use_cas_and_never_overwrite_winning_sweep", func(t *testing.T) {
		t.Run("local_offline_cancel", func(t *testing.T) {
			memStore := newMemHarnessStore()
			baseHost := newFakeAppHost()
			hostB := &hookedPostHost{fakeAppHost: baseHost}
			bus := newInMemoryClusterBus()
			tA := bus.addNode("pod-a")
			tB := bus.addNode("pod-b")
			routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m1a" }, Logger: baseHost.Logger(),
			})
			routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
				Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m1a" }, Logger: baseHost.Logger(),
			})
			t.Cleanup(routerA.Close)
			t.Cleanup(routerB.Close)
			orchA := NewOrchestrator(OrchestratorConfig{
				Store: memStore, Host: baseHost, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
			})
			orchB := NewOrchestrator(OrchestratorConfig{
				Store: memStore, Host: hostB, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
			})
			t.Cleanup(orchA.Shutdown)
			t.Cleanup(orchB.Shutdown)
			routerA.BindLocalHandler(orchA)
			routerB.BindLocalHandler(orchB)
			tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
			tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
			tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
			tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

			rctx := request.EmptyContext(baseHost.Logger())
			ownerID := model.NewId()
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M1 Cancel",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
				WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			th, err := memStore.SaveThread(rctx, &model.AgentThread{
				OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
				RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			respPost, err := baseHost.CreatePost(rctx, &model.Post{
				UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
				Message: "prefix",
				Props:   model.StringInterface{"harness_status": string(model.AgentRunStatusProvisioningEnvironment)},
			})
			require.NoError(t, err)
			run, err := memStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusProvisioningEnvironment,
			})
			require.NoError(t, err)

			// Pause Pod B's local offline cancel AFTER GetPost clones nonterminal "prefix".
			paused := make(chan struct{})
			release := make(chan struct{})
			var armed atomic.Bool
			hostB.onAfterGetPost = func(post *model.Post) error {
				if post != nil && post.Message == "prefix" && armed.CompareAndSwap(true, false) {
					close(paused)
					<-release
				}
				return nil
			}
			armed.Store(true)

			cancelErrCh := make(chan error, 1)
			go func() {
				cancelErrCh <- orchB.InterruptThread(rctx, th.Id, "user_stop")
			}()
			select {
			case <-paused:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for local offline cancel GetPost barrier")
			}

			// While Pod B is paused with stale revision, Pod A's competing sweep wins and persists
			// "prefix + tail" with terminal status!
			orchA.mu.Lock()
			orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{
				RunID: run.Id, Text: "prefix + tail",
			})
			orchA.mu.Unlock()
			orchA.repairPendingOrphanPosts(rctx)
			afterWinner, err := baseHost.GetPost(rctx, respPost.Id)
			require.NoError(t, err)
			require.Equal(t, "prefix + tail", afterWinner.Message)
			require.Equal(t, string(model.AgentRunStatusInterrupted), afterWinner.GetProp("harness_status"))

			// Release Pod B: its CAS post update MUST hit ErrPostUpdateConflict, re-read terminal
			// "prefix + tail", and NEVER overwrite back to "prefix"!
			close(release)
			require.NoError(t, <-cancelErrCh)
			assert.GreaterOrEqual(t, hostB.conflictCount.Load(), int32(1), "local offline cancel must hit ErrPostUpdateConflict on stale revision")
			finalPost, err := baseHost.GetPost(rctx, respPost.Id)
			require.NoError(t, err)
			assert.Equal(t, "prefix + tail", finalPost.Message, "local offline cancel must never overwrite winning sweep post")
			assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))
		})

		t.Run("reconcile_orphaned_run", func(t *testing.T) {
			memStore := newMemHarnessStore()
			baseHost := newFakeAppHost()
			hostB := &hookedPostHost{fakeAppHost: baseHost}
			orchA := NewOrchestrator(OrchestratorConfig{
				Store: memStore, Host: baseHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
			})
			orchB := NewOrchestrator(OrchestratorConfig{
				Store: memStore, Host: hostB, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
			})
			t.Cleanup(orchA.Shutdown)
			t.Cleanup(orchB.Shutdown)

			rctx := request.EmptyContext(baseHost.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M1 Orphan",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			wsB, _ := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsB.Close() }()
			connGenB := orchB.Gateway().CurrentConnGen(env.Id)
			require.NotZero(t, connGenB)

			th, err := memStore.SaveThread(rctx, &model.AgentThread{
				OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
				RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			respPost, err := baseHost.CreatePost(rctx, &model.Post{
				UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
				Message: "prefix",
				Props:   model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
			})
			require.NoError(t, err)
			run, err := memStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning,
			})
			require.NoError(t, err)

			// Pause reconcileOrphanedRun on Pod B AFTER GetPost clones nonterminal "prefix".
			paused := make(chan struct{})
			release := make(chan struct{})
			var armed atomic.Bool
			hostB.onAfterGetPost = func(post *model.Post) error {
				if post != nil && post.Message == "prefix" && armed.CompareAndSwap(true, false) {
					close(paused)
					<-release
				}
				return nil
			}
			armed.Store(true)

			doneCh := make(chan error, 1)
			go func() {
				_, rErr := orchB.reconcileOrphanedRun(rctx, env.Id, connGenB, th, run)
				doneCh <- rErr
			}()
			select {
			case <-paused:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for reconcileOrphanedRun GetPost barrier")
			}

			// Competing sweep on Pod A wins with "prefix + tail".
			orchA.mu.Lock()
			orchA.cacheDetachedSnapshotLocked(&DetachedRunSnapshot{
				RunID: run.Id, Text: "prefix + tail",
			})
			orchA.mu.Unlock()
			orchA.repairPendingOrphanPosts(rctx)
			afterWinner, err := baseHost.GetPost(rctx, respPost.Id)
			require.NoError(t, err)
			require.Equal(t, "prefix + tail", afterWinner.Message)

			// Release Pod B: reconcileOrphanedRun MUST hit ErrPostUpdateConflict and preserve "prefix + tail"!
			close(release)
			require.NoError(t, <-doneCh)
			assert.GreaterOrEqual(t, hostB.conflictCount.Load(), int32(1), "reconcileOrphanedRun must hit ErrPostUpdateConflict on stale revision")
			finalPost, err := baseHost.GetPost(rctx, respPost.Id)
			require.NoError(t, err)
			assert.Equal(t, "prefix + tail", finalPost.Message, "reconcileOrphanedRun must never overwrite winning sweep post")
			assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))
		})
	})

	t.Run("Major2_local_revocation_stamps_self_and_serves_pending_repair_snapshots", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		hostA := &hookedPostHost{fakeAppHost: baseHost}
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m2" }, Logger: baseHost.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m2" }, Logger: baseHost.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: hostA, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: baseHost, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M2 Self Revoke",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		wsA, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "prefix",
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		meta := RunProjectionMeta{RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: respPost.Id}
		orchA.trackRun(env.Id, meta)
		orchA.projector.HandleRunStarted(meta)
		orchA.projector.HandleTextDelta(rctx, meta, "prefix + warm-tail")

		// Fail Pod A's post updates so Pod A keeps the warm snapshot in pendingRepairSnapshots.
		hostA.onUpdatePost = func(string, string, model.StringInterface) error {
			return errors.New("injected post store failure on pod-a")
		}

		// Local DeleteUserEnvironment on Pod A (owner == self): must stamp owner=pod-a in durable marker
		// AND retain warm snapshot in pendingRepairSnapshots so Pod B can fetch it!
		require.NoError(t, orchA.DeleteUserEnvironment(rctx, ownerID))

		gotRun, err := memStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		require.True(t, gotRun.PostRepairPending, "failed local post update must leave durable repair marker")
		_, _, ownerRef, isPending := model.DecodePostRepairMeta(gotRun.PostRepairRawCode)
		require.True(t, isPending)
		assert.Equal(t, "pod-a", ownerRef, "local revocation on owner pod must stamp self owner into durable marker")

		// Pod B's sweep fetches pendingRepairSnapshots from Pod A, persists full "prefix + warm-tail",
		// clears the durable marker, and ACKs Pod A which removes its pending snapshot!
		orchB.repairPendingOrphanPosts(rctx)

		finalPost, err := baseHost.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		assert.Equal(t, "prefix + warm-tail", finalPost.Message, "Pod B sweep must fetch warm snapshot from Pod A's pendingRepairSnapshots")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))

		gotRunAfter, err := memStore.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.False(t, gotRunAfter.PostRepairPending)

		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			_, stillPending := orchA.pendingRepairSnapshots[run.Id]
			orchA.mu.Unlock()
			return !stillPending
		}, 2*time.Second, 10*time.Millisecond, "Pod A must remove pendingRepairSnapshots entry after Pod B ACK")
	})

	t.Run("Major3_immediate_dispatch_ignores_stale_local_socket_when_save_run_captured_remote_owner", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M3 Stale Local Socket",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect legacy/incomplete-hello socket on Pod A first, then move ownership to Pod B while
		// Pod A's stale local socket stays connected in Pod A's gateway map!
		wsA, framesA := connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsA.Close() }()
		wsB, framesB := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()

		require.True(t, orchA.Gateway().IsConnected(env.Id), "stale local socket must still exist in Pod A gateway")
		freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		require.Equal(t, "pod-b", freshEnv.ConnectedNodeId, "DB ownership must belong to Pod B")

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// StartTurn on Pod A: SaveRun captures (owner="pod-b", rev=freshEnv.UpdateAt).
		// Pod A MUST NOT take its local gateway fast-path to the stale socket; it must route to Pod B!
		run, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "route to pod-b only"})
		require.NoError(t, err)
		require.NotNil(t, run)

		// Pod B MUST receive server.start_turn.
		var gotOnB bool
		deadlineB := time.After(2 * time.Second)
		for !gotOnB {
			select {
			case f := <-framesB:
				if f.Type == MsgServerStartTurn {
					var p ServerStartTurnPayload
					require.NoError(t, json.Unmarshal(f.Payload, &p))
					if p.RunID == run.Id {
						gotOnB = true
					}
				}
			case <-deadlineB:
				t.Fatal("timed out waiting for server.start_turn on authoritative owner Pod B")
			}
		}

		// Pod A's stale local socket MUST NEVER receive server.start_turn!
		select {
		case f := <-framesA:
			if f.Type == MsgServerStartTurn {
				t.Fatalf("stale local socket on Pod A must NEVER receive server.start_turn when SaveRun captured Pod B: %s", string(f.Payload))
			}
		case <-time.After(120 * time.Millisecond):
		}
	})

	t.Run("Major4_managed_env_wake_preserves_remote_admission_retry", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		host := newFakeAppHost()
		provA := &countingManagedProvisioner{kind: model.AgentProvisionerK8s}
		provB := &countingManagedProvisioner{kind: model.AgentProvisionerK8s}
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m4" }, Logger: host.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r20-m4" }, Logger: host.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: provA, RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: provB, RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M4 Managed Wake Retry",
			ProvisionerKind: model.AgentProvisionerK8s, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		// Connect legacy/incomplete-hello socket on Pod B with SupportsSteer=false so R2 queues behind R1.
		noSteer := testCrossPodProviders()
		noSteer[0].Capabilities.SupportsSteer = false
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteer, nil, false)
		defer func() { _ = wsB.Close() }()

		orchA.mu.Lock()
		orchA.remoteAdmissionMaxBackoff = 10 * time.Millisecond
		orchA.mu.Unlock()

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Start R1 directly so Pod B is actively executing R1.
		r1, err := orchB.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "R1 active on Pod B"})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesB, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsB, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesB, MsgServerAck)

		// Partition Pod A <-> Pod B while Pod A enqueues R2 on this managed K8s environment
		// (exercising the managed-env branch in StartTurn!).
		tA.setPeerHidden("pod-b", true)

		r2, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "R2 queued behind R1"})
		require.NoError(t, err)
		require.NotNil(t, r2)
		require.Equal(t, model.AgentRunStatusQueued, r2.Status)

		// Wait until Pod A has attempted >=22 real retries without giving up!
		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			entry, ok := orchA.pendingRemoteAdmission[r2.Id]
			orchA.mu.Unlock()
			return ok && entry.attempts >= 22
		}, 5*time.Second, 10*time.Millisecond, "pendingRemoteAdmission must be registered BEFORE managed wake branch and survive >20 consecutive transient errors")

		// Heal partition -> retry delivers R2 admission to Pod B!
		tA.setPeerHidden("pod-b", false)
		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			gen := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			return gen > 0
		}, 5*time.Second, 15*time.Millisecond, "remote admission retry must deliver R2 admission to Pod B once transport heals")

		// Complete R1 on Pod B -> Pod B MUST automatically drain and dispatch R2!
		compData, err := json.Marshal(RunCompletedData{FinalText: "R1 done"})
		require.NoError(t, err)
		sendRunnerEventFrame(t, wsB, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r1.Id, Data: compData})

		f2 := waitForFrameType(t, framesB, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, r2.Id, p2.RunID, "Pod B must drain and dispatch R2 after R1 completes")
	})

	t.Run("Major5_accept_for_session_approval_never_blocks_on_saturated_hub", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		var threadUpdateSaturated atomic.Bool
		var threadUpdateCtxAttempts atomic.Int32
		var threadUpdateHadDeadline atomic.Bool
		satHost := &round19SaturatedHost{
			fakeAppHost: baseHost,
			onPublishCtx: func(ctx context.Context, evt *model.WebSocketEvent) error {
				// Minor #8: let ordinary approval publication succeed, and saturate ONLY the
				// contextual PublishThreadUpdatedContext (agent_thread_updated) attempt so
				// reverting to unbounded Publish would fail the assertions below!
				if evt != nil && evt.EventType() == model.WebsocketEventAgentThreadUpdated {
					threadUpdateCtxAttempts.Add(1)
					if _, ok := ctx.Deadline(); ok {
						threadUpdateHadDeadline.Store(true)
					}
					if threadUpdateSaturated.Load() {
						<-ctx.Done()
						return ctx.Err()
					}
				}
				baseHost.Publish(evt)
				return nil
			},
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: satHost, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M5 Saturated Hub",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		ws, frames := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			RuntimeMode: model.AgentRuntimeModeApprovalRequired,
		})
		require.NoError(t, err)
		respPost, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "",
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusWaitingApproval,
		})
		require.NoError(t, err)
		orch.markRunDispatchedForEnv(env.Id, run.Id, orch.Gateway().CurrentConnGen(env.Id))
		req, err := memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			Id: model.NewId(), RunId: run.Id, AgentThreadId: th.Id,
			Kind: model.AgentRuntimeRequestKindApproval, Status: model.AgentRuntimeRequestStatusPending,
			Payload: json.RawMessage(`{"tool_name":"shell","command":"ls"}`),
		})
		require.NoError(t, err)

		// Now saturate ONLY contextual agent_thread_updated publication right before Accept-for-session!
		threadUpdateSaturated.Store(true)

		// Accept-for-session produces a non-nil UpdatedThread -> calls PublishThreadUpdatedContext!
		// Must attempt contextual publish WITH a finite deadline, return promptly, and schedule
		// an async agent_conversation_updated resync.
		start := time.Now()
		_, err = orch.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
		elapsed := time.Since(start)
		require.NoError(t, err)
		assert.Less(t, elapsed, 2500*time.Millisecond, "Accept-for-session approval must not block indefinitely on saturated WS hub")
		assert.GreaterOrEqual(t, threadUpdateCtxAttempts.Load(), int32(1), "Accept-for-session must invoke contextual PublishThreadUpdatedContext")
		assert.True(t, threadUpdateHadDeadline.Load(), "PublishThreadUpdatedContext must attach a bounded context deadline")

		// Verify runner still received the approval decision promptly.
		gotResp := false
		deadline := time.After(2 * time.Second)
		for !gotResp {
			select {
			case f := <-frames:
				if f.Type == MsgServerRespondRequest {
					gotResp = true
				}
			case <-deadline:
				t.Fatal("timed out waiting for server.respond_request on runner")
			}
		}

		// Drain hub -> async agent_conversation_updated resync MUST be delivered!
		threadUpdateSaturated.Store(false)
		require.Eventually(t, func() bool {
			for _, rec := range baseHost.pub.Events() {
				if rec.Event.EventType() == model.WebsocketEventAgentsConversationUpdated &&
					rec.Event.GetData()["conversation_id"] == th.Id {
					return true
				}
			}
			return false
		}, 3*time.Second, 20*time.Millisecond, "saturated thread-update publish must coalesce into async conversation resync")
	})

	t.Run("Major7_close_env_keeps_expected_max_conn_rev_immutable_and_rejects_zero_rev", func(t *testing.T) {
		t.Run("rediscovery_keeps_expected_max_conn_rev_immutable", func(t *testing.T) {
			memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M7 Immutable Rev",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)

			// Connect initially on Pod A (rev R1), snapshot that env state.
			wsA, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsA.Close() }()
			staleSnapshot, err := memStore.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			rev1 := staleSnapshot.UpdateAt

			// Ownership moves to Pod B with the SAME auth token at a newer revision (rev R2 > R1).
			wsB, _ := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsB.Close() }()
			freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)
			require.Greater(t, freshEnv.UpdateAt, rev1)
			require.Equal(t, "pod-b", freshEnv.ConnectedNodeId)

			genBefore := orchB.Gateway().CurrentConnGen(env.Id)
			require.NotZero(t, genBefore)

			// Calling closeEnvironmentAcrossClusterWithSnapshots on Pod A using the older snapshot
			// rediscovers target="pod-b" from DB, MUST keep expectedMaxConnRev immutable at rev1
			// (NOT overwrite with freshEnv.UpdateAt!), and therefore MUST fence out closing Pod B's newer socket
			// and preserve the false rejection outcome (Major #7 / Minor #7)!
			staleSnapshot.ConnectedNodeId = "" // force rediscovery from DB while keeping original UpdateAt=rev1
			closed, _, _, err := orchA.closeEnvironmentAcrossClusterWithSnapshots(rctx, staleSnapshot, true, "suspend", true, nil)
			require.NoError(t, err)
			assert.False(t, closed, "close with original expectedMaxConnRev=rev1 must preserve false rejection outcome")
			assert.True(t, orchB.Gateway().IsConnected(env.Id), "Pod B's newer socket must remain connected")
			assert.Equal(t, genBefore, orchB.Gateway().CurrentConnGen(env.Id), "Pod B's newer socket connGen must be unchanged")
		})

		t.Run("receiver_rejects_revision_fenced_close_when_conn_rev_zero", func(t *testing.T) {
			memStore := newMemHarnessStore()
			host := newFakeAppHost()
			orch := NewOrchestrator(OrchestratorConfig{
				Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
			})
			t.Cleanup(orch.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 M7 Zero Rev",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			ws, _ := connectMockAuthRunner(t, orch, env, rawToken, testCrossPodProviders())
			defer func() { _ = ws.Close() }()

			// Force connectStatusRev/helloStatusRev = 0 to simulate unknown/unrecorded connection revision.
			gw := orch.Gateway()
			gw.mu.Lock()
			conn := gw.conns[env.Id]
			require.NotNil(t, conn)
			conn.connectStatusRev = 0
			conn.helloStatusRev = 0
			gw.mu.Unlock()

			// Revision-fenced close (expectedMaxConnRev > 0) MUST reject unknown connRev == 0!
			applied := gw.CloseEnvironmentFencedWithRev(env.Id, true, hash, 12345)
			assert.False(t, applied, "CloseEnvironmentFencedWithRev must reject connRev <= 0 when expectedMaxConnRev > 0")
			assert.True(t, gw.IsConnected(env.Id), "connection with unknown connRev == 0 must stay alive under revision fence")
		})
	})

	t.Run("Minor11_periodic_sweep_reconciles_local_detached_snapshots_under_contended_mutex", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R20 Minor11 Contended Sweep",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		// Run is already finalized (PostRepairPending == false), simulating a lost remote ACK.
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: "runner_disconnected",
			CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		orch.mu.Lock()
		if orch.detachedSnapshots == nil {
			orch.detachedSnapshots = make(map[string]detachedSnapshotEntry)
		}
		orch.detachedSnapshots[run.Id] = detachedSnapshotEntry{
			snap: &DetachedRunSnapshot{
				RunID: run.Id,
				Text:  "stale lost-ack snapshot",
			},
			cachedAt: time.Now().Add(-2 * time.Minute),
		}
		orch.mu.Unlock()
		require.NotNil(t, orch.cachedDetachedSnapshot(run.Id))

		// Create a cluster.Mutex that ALWAYS reports locked by another pod (TryLock == false).
		api := &fakeSweepMutexAPI{}
		api.held.Store(true)
		mutex, err := cluster.NewMutex(api, staleOwnerSweepMutexKey)
		require.NoError(t, err)

		orch.runPeriodicStaleOwnerSweep(context.Background(), mutex)

		assert.GreaterOrEqual(t, api.acquires.Load(), int64(1), "sweep must have attempted and lost the global mutex")
		assert.Nil(t, orch.cachedDetachedSnapshot(run.Id), "pod-local detached snapshot reconciliation must still run and evict lost-ACK snapshot even when global sweep mutex is contended")
	})
}

// TestCrossPod_Round21CodexFindings provides deterministic regression coverage for all
// server/cluster findings from Codex Re-check v21:
//   - Major #1: cancelEnvStreamsWithRepair consults BOTH detachedSnapshots and pendingRepairSnapshots
//     under lockRun BEFORE CancelRunWithSnapshot so Pod A preserves full tail + tool calls + annotations
//     even after Pod B already fetched (and detached) Pod A's live stream!
//   - Major #2: scheduled drain retries preserve captured (ownerNodeID, revision) so a stale verified
//     local socket on Pod A can NEVER steal a queued turn after a transient Pod B queue-full error!
//   - Major #3a: busy thread with stale & reappearing local socket on Pod A NEVER suppresses or deletes
//     pendingRemoteAdmission targeting captured remote owner Pod B!
//   - Major #3b: idle thread hitting ErrPeerUnavailable on initial dispatch registers pendingRemoteAdmission
//     and delivers the turn once Pod B becomes visible again!
//   - Minor #7: closeEnvironmentAcrossClusterWithSnapshots preserves local/remote fence rejection
//     (so RotateEnvironmentToken returns conservative Degraded rather than Ready) and rejects missing
//     initial revision (expectedMaxConnRev <= 0) before attempting a fenced close!
func TestCrossPod_Round21CodexFindings(t *testing.T) {
	t.Run("Major1_cancel_env_streams_uses_cached_detached_snapshot_after_peer_fetch", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		hostB := &hookedPostHost{fakeAppHost: baseHost}
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r21-m1" }, Logger: baseHost.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r21-m1" }, Logger: baseHost.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: baseHost, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: hostB, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(baseHost.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R21 M1 Detached Cache",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusReady,
			ConnectedNodeId: "pod-a", WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		respPost, err := baseHost.CreatePost(rctx, &model.Post{
			UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId,
			Message: "prefix",
			Props:   model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
		})
		require.NoError(t, err)
		marker := model.EncodePostRepairMarkerWithOwner("environment_deleted", "pod-a")
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respPost.Id, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: marker,
			ErrorMessage: sanitizeRunErrorMessage("environment_deleted"), CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		// Seed live warm stream on Pod A with tail + tool call + annotation.
		meta := RunProjectionMeta{RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: respPost.Id}
		orchA.trackRun(env.Id, meta)
		orchA.projector.HandleRunStarted(meta)
		orchA.projector.HandleTextDelta(rctx, meta, "prefix + full-warm-tail")
		orchA.projector.HandleItemUpsert(meta, &model.AgentTurnItem{
			Id: model.NewId(), RunId: run.Id, Kind: model.AgentTurnItemKindToolCall,
			Title: "read_file", Status: model.AgentTurnItemStatusCompleted,
		})
		orchA.projector.HandleItemUpsert(meta, &model.AgentTurnItem{
			Id: model.NewId(), RunId: run.Id, Kind: model.AgentTurnItemKindAnnotation,
			Title:   "Design Spec",
			Payload: json.RawMessage(`{"type":"url_citation","title":"Design Spec","url":"https://example.com/spec"}`),
		})

		// Pause Pod B right BEFORE writing the post (AFTER Pod B has fetched & detached Pod A's
		// live stream into Pod A's detachedSnapshots cache!).
		podBPaused := make(chan struct{})
		releasePodB := make(chan struct{})
		var armed atomic.Bool
		hostB.onUpdatePost = func(string, string, model.StringInterface) error {
			if armed.CompareAndSwap(true, false) {
				close(podBPaused)
				<-releasePodB
			}
			return nil
		}
		armed.Store(true)

		podBDone := make(chan struct{})
		go func() {
			defer close(podBDone)
			orchB.repairPendingOrphanPosts(rctx)
		}()

		select {
		case <-podBPaused:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B to fetch Pod A's live stream and pause before post write")
		}

		// Confirm Pod A's live stream was detached into Pod A's detachedSnapshots cache by Pod B's fetch.
		require.NotNil(t, orchA.cachedDetachedSnapshot(run.Id), "Pod B fetch must have cached detached snapshot on Pod A")

		// Now Pod A enters cancelEnvStreamsWithRepair with remoteSnapshots=nil and wins the post CAS!
		// Pod A MUST consult detachedSnapshots (and pendingRepairSnapshots) under lockRun BEFORE
		// CancelRunWithSnapshot so Pod A persists full tail + tool calls + annotations!
		orchA.cancelEnvStreamsWithRepair(rctx, env.Id, []*model.AgentRun{run}, nil, "", false, "environment_deleted", marker, sanitizeRunErrorMessage("environment_deleted"))

		// Minor #8: Assert Pod A ALREADY persisted the full tail, tool calls, annotations, and
		// terminal status WHILE Pod B is still paused (proving Pod A wrote it, not Pod B!).
		postBeforePodB, err := baseHost.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		assert.Equal(t, "prefix + full-warm-tail", postBeforePodB.Message, "Pod A cancelEnvStreamsWithRepair must persist full detached tail BEFORE Pod B resumes")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), postBeforePodB.GetProp("harness_status"))
		toolCallsBefore, _ := postBeforePodB.GetProp("tool_calls").(string)
		assert.Contains(t, toolCallsBefore, "read_file", "Pod A cancelEnvStreamsWithRepair must persist detached tool calls BEFORE Pod B resumes")
		annotationsBefore, _ := postBeforePodB.GetProp("annotations").(string)
		assert.Contains(t, annotationsBefore, "Design Spec", "Pod A cancelEnvStreamsWithRepair must persist detached annotations BEFORE Pod B resumes")

		// Now release Pod B: Pod B's conditional update MUST observe ErrPostUpdateConflict!
		close(releasePodB)
		select {
		case <-podBDone:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod B repair sweep to finish")
		}
		assert.GreaterOrEqual(t, hostB.conflictCount.Load(), int32(1), "Pod B must observe ErrPostUpdateConflict after Pod A won the post CAS")

		finalPost, err := baseHost.GetPost(rctx, respPost.Id)
		require.NoError(t, err)
		assert.Equal(t, "prefix + full-warm-tail", finalPost.Message, "Pod B conflict must preserve Pod A's persisted tail")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), finalPost.GetProp("harness_status"))
	})

	t.Run("Major2_scheduled_drain_preserves_captured_owner_over_stale_local_socket", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R21 M2 Drain Stale Local",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect a VERIFIED (complete hello) socket on Pod A first, then move DB ownership to Pod B
		// while Pod A's stale verified socket stays connected in Pod A's gateway map!
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		wsB, framesB := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()

		require.True(t, orchA.Gateway().IsConnected(env.Id), "stale verified local socket must remain in Pod A gateway")
		freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		require.Equal(t, "pod-b", freshEnv.ConnectedNodeId)

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Temporarily swap a full-queue stub conn in gwB.conns[env.Id] (without mutating connB.sendCh
		// concurrently with writePump) so immediate dispatch from Pod A hits ErrRunnerQueueFull!
		gwB := orchB.Gateway()
		gwB.mu.Lock()
		connB := gwB.conns[env.Id]
		require.NotNil(t, connB)
		fullCh := make(chan outboundMsg, 1)
		fullCh <- outboundMsg{} // fill buffer completely
		stubConn := &runnerConn{
			gen:              connB.gen,
			envID:            connB.envID,
			ownerUserID:      connB.ownerUserID,
			authTokenHash:    connB.authTokenHash,
			sendCh:           fullCh,
			doneCh:           connB.doneCh,
			connectStatusRev: connB.connectStatusRev,
			helloStatusRev:   connB.helloStatusRev,
		}
		gwB.conns[env.Id] = stubConn
		gwB.mu.Unlock()

		run, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "drain to pod-b only"})
		require.NoError(t, err)
		require.NotNil(t, run)

		// Restore Pod B's real conn so the scheduled retry succeeds!
		gwB.mu.Lock()
		gwB.conns[env.Id] = connB
		gwB.mu.Unlock()

		// Pod B MUST receive server.start_turn via the scheduled drain / remote retry!
		fB := waitForFrameType(t, framesB, MsgServerStartTurn)
		var pB ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(fB.Payload, &pB))
		assert.Equal(t, run.Id, pB.RunID, "scheduled drain must deliver turn to captured remote owner Pod B")

		// Pod A's stale verified local socket MUST NEVER receive server.start_turn!
		select {
		case fA := <-framesA:
			if fA.Type == MsgServerStartTurn {
				t.Fatalf("stale verified local socket on Pod A must NEVER steal turn during scheduled drain: %s", string(fA.Payload))
			}
		case <-time.After(150 * time.Millisecond):
		}
	})

	t.Run("Major3a_busy_thread_stale_and_reappearing_local_socket_does_not_suppress_remote_retry", func(t *testing.T) {
		memStore, host, _, nodeA, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		orchA.mu.Lock()
		orchA.remoteAdmissionMaxBackoff = 10 * time.Millisecond
		orchA.mu.Unlock()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R21 M3a Busy Stale Local",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect a stale local socket on Pod A FIRST, then connect Pod B with incomplete hello
		// (SupportsSteer=false) so DB ownership belongs to Pod B while Pod A retains its stale local socket!
		noSteer := testCrossPodProviders()
		noSteer[0].Capabilities.SupportsSteer = false
		wsA, framesA := connectMockAuthRunnerWithActiveRuns(t, orchA, env, rawToken, noSteer, nil, false)
		defer func() { _ = wsA.Close() }()
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteer, nil, false)
		defer func() { _ = wsB.Close() }()
		require.True(t, orchA.Gateway().IsConnected(env.Id))

		th, r1, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "R1 active on Pod B",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesB, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsB, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesB, MsgServerAck)

		// Partition Pod A from Pod B while Pod A has a stale local socket connected!
		nodeA.setPeerHidden("pod-b", true)

		r2, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "R2 busy remote retry with stale local socket"})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, r2.Status)

		// Verify pendingRemoteAdmission WAS registered (NOT suppressed by Pod A's stale local socket!)
		// and keeps retrying without deleting itself while Pod A's local socket is connected!
		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			entry, ok := orchA.pendingRemoteAdmission[r2.Id]
			orchA.mu.Unlock()
			return ok && entry.ownerNodeID == "pod-b" && entry.attempts >= 5
		}, 3*time.Second, 10*time.Millisecond, "stale local socket must NOT suppress or delete remote admission retry for captured owner Pod B")

		// Heal partition -> Pod B MUST receive R2 admission and dispatch R2 when R1 finishes!
		nodeA.setPeerHidden("pod-b", false)
		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			gen := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			return gen > 0
		}, 3*time.Second, 10*time.Millisecond, "remote admission retry must deliver R2 admission to Pod B once visible")

		compData, err := json.Marshal(RunCompletedData{FinalText: "R1 finished"})
		require.NoError(t, err)
		sendRunnerEventFrame(t, wsB, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r1.Id, Data: compData})

		f2 := waitForFrameType(t, framesB, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, r2.Id, p2.RunID, "Pod B must dispatch R2 after R1 completes")

		select {
		case fA := <-framesA:
			if fA.Type == MsgServerStartTurn {
				t.Fatalf("Pod A stale local socket must NEVER receive R2: %s", string(fA.Payload))
			}
		case <-time.After(100 * time.Millisecond):
		}
	})

	t.Run("Major3b_idle_thread_peer_unavailable_on_initial_dispatch_retries_until_peer_visible", func(t *testing.T) {
		memStore, host, _, nodeA, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		orchA.mu.Lock()
		orchA.remoteAdmissionMaxBackoff = 10 * time.Millisecond
		orchA.mu.Unlock()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R21 M3b Idle Peer Unavail",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsB, framesB := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()

		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Hide Pod B from Pod A's discovery so initial idle-thread dispatch hits ErrPeerUnavailable!
		nodeA.setPeerHidden("pod-b", true)

		run, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "idle turn while pod-b hidden"})
		require.NoError(t, err)
		require.NotNil(t, run)

		// Idle thread MUST register pendingRemoteAdmission and keep retrying!
		require.Eventually(t, func() bool {
			orchA.mu.Lock()
			entry, ok := orchA.pendingRemoteAdmission[run.Id]
			orchA.mu.Unlock()
			return ok && entry.ownerNodeID == "pod-b" && entry.attempts >= 3
		}, 3*time.Second, 10*time.Millisecond, "idle thread hitting ErrPeerUnavailable must register and run pendingRemoteAdmission retry")

		// Make Pod B visible again -> retry MUST deliver server.start_turn to Pod B!
		nodeA.setPeerHidden("pod-b", false)
		fB := waitForFrameType(t, framesB, MsgServerStartTurn)
		var pB ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(fB.Payload, &pB))
		assert.Equal(t, run.Id, pB.RunID, "idle-thread turn must reach Pod B once peer becomes visible again")
	})

	t.Run("Minor7_close_env_preserves_rejection_and_rejects_missing_initial_rev", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R21 Minor7 Close Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		wsB, _ := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()
		genB := orchB.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, genB)

		// (a) Missing initial revision (UpdateAt <= 0): MUST return false BEFORE attempting a fenced close
		// and NEVER replace 0 with a fresh revision to close Pod B's live connection!
		zeroRevEnv := env.Clone()
		zeroRevEnv.UpdateAt = 0
		zeroRevEnv.ConnectedNodeId = "pod-b"
		closed, _, _, err := orchA.closeEnvironmentAcrossClusterWithSnapshots(rctx, zeroRevEnv, true, "suspend", false, nil)
		require.NoError(t, err)
		assert.False(t, closed, "close with missing initial revision (UpdateAt <= 0) must return false")
		assert.True(t, orchB.Gateway().IsConnected(env.Id), "runner must stay connected when close lacks initial revision")

		// (b) Token rotation when remote peer rejects closure (e.g. connRev == 0 / unconfirmed close):
		// RotateEnvironmentToken MUST receive closeConfirmed == false and return conservative Degraded
		// rather than falsely reporting Ready!
		gwB := orchB.Gateway()
		gwB.mu.Lock()
		connB := gwB.conns[env.Id]
		require.NotNil(t, connB)
		connB.connectStatusRev = 0
		connB.helloStatusRev = 0
		gwB.mu.Unlock()

		rotatedEnv, newRawToken, rotErr := orchA.RotateEnvironmentToken(rctx, ownerID)
		require.NoError(t, rotErr)
		require.NotEmpty(t, newRawToken)
		assert.Equal(t, model.AgentEnvStatusDegraded, rotatedEnv.Status, "RotateEnvironmentToken must return conservative Degraded when remote close is rejected/unconfirmed")
		assert.True(t, orchB.Gateway().IsConnected(env.Id), "fenced-out connection must not have been closed")
		assert.Equal(t, genB, orchB.Gateway().CurrentConnGen(env.Id))
	})
}

type round22HookStore struct {
	*memHarnessStore
	onGetEnv    func(envID string) error
	onListRuns  func(threadID string) error
	onBeforeFnc func(envID, runID string)
}

func (s *round22HookStore) GetEnvironment(rctx request.CTX, id string) (*model.AgentEnvironment, error) {
	if s.onGetEnv != nil {
		if err := s.onGetEnv(id); err != nil {
			return nil, err
		}
	}
	return s.memHarnessStore.GetEnvironment(rctx, id)
}

func (s *round22HookStore) ListRunsByThread(rctx request.CTX, agentThreadID string, limit int) ([]*model.AgentRun, error) {
	if s.onListRuns != nil {
		if err := s.onListRuns(agentThreadID); err != nil {
			return nil, err
		}
	}
	return s.memHarnessStore.ListRunsByThread(rctx, agentThreadID, limit)
}

func (s *round22HookStore) ExecuteFencedForEnvAndRun(rctx request.CTX, envID, runID, expectedNodeID string, requireNodeMatch bool, fn func(ctx context.Context) error) (bool, error) {
	if s.onBeforeFnc != nil {
		s.onBeforeFnc(envID, runID)
	}
	return s.memHarnessStore.ExecuteFencedForEnvAndRun(rctx, envID, runID, expectedNodeID, requireNodeMatch, fn)
}

// TestCrossPod_Round22CodexFindings provides deterministic regression coverage for all
// server/cluster findings from Codex Re-check v22:
//   - Major #1: receiver requires exact non-empty owner match (ConnectedNodeId == o.nodeID) and
//     serializes both busy-thread deferred admission and idle-thread start_turn write under
//     AgentEnvironments FOR UPDATE (rejecting cleared "" or transferred Pod C ownership!)
//   - Major #2: actual queued-drain timer verifies positive current master ownership before local
//     dispatch and reschedules on transient master lookup failure (never letting Pod A's stale
//     verified socket steal a turn!)
//   - Major #3: post-save ListRunsByThread recheck failure registers owner-pinned remote admission
//     retry so R2 reaches Pod B's incomplete socket cleanly after R1 completes!
//   - Major #5: remote CloseEnvironment RPC rejects nonpositive revision (expectedMaxConnRev <= 0)
//     and preserves the live socket!
//   - Minor #9: bulk cancellation cleanup clears admittedOwnerByRun and admittedEnvRevByRun!
func TestCrossPod_Round22CodexFindings(t *testing.T) {
	t.Run("Major1_receiver_requires_exact_owner_and_serializes_admission_and_dispatch", func(t *testing.T) {
		t.Run("busy_thread_deferred_admission_rejected_on_cleared_or_transferred_owner", func(t *testing.T) {
			memStore, host, _, _, _, _, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 M1a Busy Owner",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			wsB, _ := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
			defer func() { _ = wsB.Close() }()
			freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)

			th, err := memStore.SaveThread(rctx, &model.AgentThread{
				OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
				RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			_, err = memStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusRunning,
			})
			require.NoError(t, err)
			r2, err := memStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusQueued,
			})
			require.NoError(t, err)

			// (1) Cleared DB owner ("") -> deferred admission MUST be rejected and NOT stamp admittedOnGen!
			cleared, err := memStore.ClearEnvironmentConnectedNodeIfMatches(rctx, env.Id, "pod-b", model.AgentEnvStatusDegraded, model.GetMillis())
			require.NoError(t, err)
			require.True(t, cleared)

			_, admitErr := orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
				RunID: r2.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex, Prompt: "deferred while owner cleared",
			}, true, freshEnv.UpdateAt)
			require.ErrorIs(t, admitErr, ErrRunnerNotConnected)
			orchB.mu.Lock()
			_, stamped := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			assert.False(t, stamped, "cleared DB owner must NOT stamp admittedOnGen on Pod B")

			// (2) Ownership transferred to Pod C -> deferred admission MUST ALSO be rejected!
			err = memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-c", model.GetMillis())
			require.NoError(t, err)

			_, admitErr = orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
				RunID: r2.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex, Prompt: "deferred while owned by pod-c",
			}, true, freshEnv.UpdateAt)
			require.ErrorIs(t, admitErr, ErrRunnerNotConnected)
			orchB.mu.Lock()
			_, stamped = orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			assert.False(t, stamped, "transferred Pod C owner must NOT stamp admittedOnGen on Pod B")
		})

		t.Run("idle_thread_ownership_transfer_to_pod_c_blocks_pod_b_start_turn_write", func(t *testing.T) {
			baseStore := newMemHarnessStore()
			hookStore := &round22HookStore{memHarnessStore: baseStore}
			host := newFakeAppHost()
			orchB := NewOrchestrator(OrchestratorConfig{
				Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
			})
			t.Cleanup(orchB.Shutdown)

			rctx := request.EmptyContext(host.Logger())
			ownerID := model.NewId()
			rawToken, hash, err := GenerateToken()
			require.NoError(t, err)
			env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
				Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 M1b Idle Takeover",
				ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
				AuthTokenHash: hash, WorkspaceRoot: "/workspace",
			})
			require.NoError(t, err)
			wsB, framesB := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
			defer func() { _ = wsB.Close() }()
			freshEnv, err := baseStore.GetEnvironment(rctx, env.Id)
			require.NoError(t, err)

			th, err := baseStore.SaveThread(rctx, &model.AgentThread{
				OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
				RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			})
			require.NoError(t, err)
			r1, err := baseStore.SaveRun(rctx, &model.AgentRun{
				AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
				Status: model.AgentRunStatusQueued,
			})
			require.NoError(t, err)

			// Right before Pod B acquires ExecuteFencedForEnvAndRun, Pod C takes ownership in DB
			// while Pod B's local socket stays alive!
			var transferOnce atomic.Bool
			transferOnce.Store(true)
			hookStore.onBeforeFnc = func(envID, _ string) {
				if envID == env.Id && transferOnce.CompareAndSwap(true, false) {
					_ = baseStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-c", model.GetMillis())
				}
			}

			_, sendErr := orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
				RunID: r1.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex, Prompt: "must not write to superseded pod-b",
			}, true, freshEnv.UpdateAt)
			require.ErrorIs(t, sendErr, ErrRunnerNotConnected)

			// Pod B's surviving socket MUST NEVER receive server.start_turn!
			select {
			case f := <-framesB:
				if f.Type == MsgServerStartTurn {
					t.Fatalf("Pod B must NOT write server.start_turn after Pod C took ownership: %s", string(f.Payload))
				}
			case <-time.After(120 * time.Millisecond):
			}
		})
	})

	t.Run("Major2_queued_drain_timer_verifies_master_ownership_and_reschedules_on_transient_error", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &round22HookStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r22-m2" }, Logger: host.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r22-m2" }, Logger: host.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 M2 Drain Timer",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect a VERIFIED local socket on Pod A, capture Pod A as original owner for run rQ,
		// then transfer DB ownership to Pod B while Pod A's verified socket stays alive!
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		revA := env.UpdateAt
		if freshA, gErr := baseStore.GetEnvironment(rctx, env.Id); gErr == nil && freshA != nil {
			revA = freshA.UpdateAt
		}
		wsB, framesB := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsB.Close() }()
		require.True(t, orchA.Gateway().IsConnected(env.Id))

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		rQ, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		// Seed admittedOwnerByRun[rQ] = "pod-a" (the stale owner before Pod B took over!)
		// AND fail the first GetEnvironment lookup transiently during the actual queued-drain timer!
		orchA.mu.Lock()
		orchA.queuedRunPrompt[rQ.Id] = StartTurnRequest{Prompt: "drain must check master DB"}
		orchA.admittedOwnerByRun[rQ.Id] = "pod-a"
		orchA.admittedEnvRevByRun[rQ.Id] = revA
		orchA.mu.Unlock()

		var failOnce atomic.Bool
		failOnce.Store(true)
		var failedLookup atomic.Bool
		hookStore.onGetEnv = func(id string) error {
			if id == env.Id && failOnce.CompareAndSwap(true, false) {
				failedLookup.Store(true)
				return errors.New("transient master DB lookup failure during drain")
			}
			return nil
		}

		// Trigger the ACTUAL queued-drain timer on Pod A!
		orchA.scheduleQueuedDrain(th.Id, 10*time.Millisecond)

		// Drain MUST survive the transient master DB failure, reschedule, see Pod B owns env,
		// and deliver server.start_turn to Pod B (NEVER to Pod A's surviving verified socket!).
		fB := waitForFrameType(t, framesB, MsgServerStartTurn)
		var pB ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(fB.Payload, &pB))
		assert.Equal(t, rQ.Id, pB.RunID)
		assert.True(t, failedLookup.Load(), "transient master lookup failure must have been exercised during drain")

		select {
		case fA := <-framesA:
			if fA.Type == MsgServerStartTurn {
				t.Fatalf("stale verified local socket on Pod A must NEVER steal turn during queued drain: %s", string(fA.Payload))
			}
		case <-time.After(150 * time.Millisecond):
		}
	})

	t.Run("Major3_post_save_list_runs_failure_registers_owner_pinned_remote_admission_retry", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &round22HookStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		tB := bus.addNode("pod-b")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r22-m3" }, Logger: host.Logger(),
		})
		routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tB, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r22-m3" }, Logger: host.Logger(),
		})
		t.Cleanup(routerA.Close)
		t.Cleanup(routerB.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: baseStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerB, NodeID: "pod-b",
		})
		t.Cleanup(orchA.Shutdown)
		t.Cleanup(orchB.Shutdown)
		routerA.BindLocalHandler(orchA)
		routerB.BindLocalHandler(orchB)
		tA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
		tA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
		tB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
		tB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
		orchA.mu.Lock()
		orchA.remoteAdmissionMaxBackoff = 15 * time.Millisecond
		orchA.mu.Unlock()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 M3 Recheck Fail",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		noSteer := testCrossPodProviders()
		noSteer[0].Capabilities.SupportsSteer = false
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, noSteer, nil, false)
		defer func() { _ = wsB.Close() }()

		th, r1, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "R1 active on Pod B incomplete socket",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, framesB, MsgServerStartTurn)
		sendRunnerEventFrame(t, wsB, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: r1.Id, Data: json.RawMessage(`{}`)})
		_ = waitForFrameType(t, framesB, MsgServerAck)

		// Fail the 2nd ListRunsByThread call inside Pod A's StartTurn (the post-save recheck!).
		var listCalls atomic.Int32
		hookStore.onListRuns = func(tid string) error {
			if tid == th.Id && listCalls.Add(1) == 2 {
				return errors.New("injected transient post-save ListRunsByThread failure")
			}
			return nil
		}

		r2, err := orchA.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "R2 after post-save recheck failure"})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, r2.Status)

		// Wait for BOTH deterministic completion barriers while R1 is STILL active (Minor #6):
		// 1. Pod A's owner-pinned pendingRemoteAdmission retry stamps Pod B's admittedOnGen[r2], AND
		// 2. Pod A's 50ms generic drain timer actually fires, executes ListRunsByThread, and returns
		//    (proven by drainTimers[th.Id] == nil + acquiring/releasing lockThread(th.Id) + listCalls >= 4).
		require.Eventually(t, func() bool {
			orchB.mu.Lock()
			gen := orchB.admittedOnGen[r2.Id]
			orchB.mu.Unlock()
			orchA.mu.Lock()
			_, drainStillScheduled := orchA.drainTimers[th.Id]
			_, admissionStillPending := orchA.pendingRemoteAdmission[r2.Id]
			orchA.mu.Unlock()
			return gen > 0 && !admissionStillPending && !drainStillScheduled && listCalls.Load() >= 4
		}, 3*time.Second, 15*time.Millisecond, "both owner-pinned admission retry and first generic drain must run while R1 is still active")
		// Acquire and release Pod A's thread lock to prove tryDispatchNextQueuedWithDelay has fully returned.
		unlockA := orchA.lockThread(th.Id)
		unlockA()
		// Confirm R1 is still active and Pod B has NOT prematurely dispatched R2.
		r1Check, err := baseStore.GetRun(rctx, r1.Id)
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusRunning, r1Check.Status)

		// Now complete R1 -> Pod B drains and dispatches R2 on its incomplete socket!
		compData, err := json.Marshal(RunCompletedData{FinalText: "R1 complete"})
		require.NoError(t, err)
		sendRunnerEventFrame(t, wsB, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: th.Id, RunID: r1.Id, Data: compData})

		f2 := waitForFrameType(t, framesB, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(f2.Payload, &p2))
		assert.Equal(t, r2.Id, p2.RunID, "Pod B must dispatch R2 cleanly after R1 completes")
	})

	t.Run("Major5_remote_close_rpc_rejects_nonpositive_revision_and_preserves_socket", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 M5 Rev0 Close",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		wsA, _ := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()
		genA := orchA.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, genA)

		// Revisionless remote close (expectedMaxConnRev == 0) MUST be rejected and leave Pod A connected!
		applied, err := orchB.runnerRouter.CloseEnvironment(rctx.Context(), "pod-a", env.Id, true, "environment_suspended", hash, 0)
		require.NoError(t, err)
		assert.False(t, applied, "remote close RPC with expectedMaxConnRev == 0 must be rejected")
		assert.True(t, orchA.Gateway().IsConnected(env.Id), "runner must remain connected after revisionless close RPC")
		assert.Equal(t, genA, orchA.Gateway().CurrentConnGen(env.Id))

		// Positive original revision succeeds cleanly!
		freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		applied, err = orchB.runnerRouter.CloseEnvironment(rctx.Context(), "pod-a", env.Id, true, "environment_suspended", hash, freshEnv.UpdateAt)
		require.NoError(t, err)
		assert.True(t, applied)
		assert.False(t, orchA.Gateway().IsConnected(env.Id))
	})

	t.Run("Minor9_bulk_cancel_clears_admitted_owner_and_rev_maps", func(t *testing.T) {
		memStore := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R22 Minor9 Cleanup",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusDegraded,
			WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusInterrupted, ErrorCode: "environment_deleted",
			CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)

		orch.mu.Lock()
		orch.admittedOwnerByRun[run.Id] = "pod-b"
		orch.admittedEnvRevByRun[run.Id] = 12345
		orch.pendingRemoteAdmission[run.Id] = pendingRemoteAdmissionEntry{threadID: th.Id, envID: env.Id, ownerNodeID: "pod-b", observedEnvRev: 12345}
		orch.mu.Unlock()

		orch.cancelEnvStreamsWithRepair(rctx, env.Id, []*model.AgentRun{run}, nil, "", false, "environment_deleted", "environment_deleted", sanitizeRunErrorMessage("environment_deleted"))

		orch.mu.Lock()
		_, hasOwner := orch.admittedOwnerByRun[run.Id]
		_, hasRev := orch.admittedEnvRevByRun[run.Id]
		_, hasPending := orch.pendingRemoteAdmission[run.Id]
		orch.mu.Unlock()
		assert.False(t, hasOwner, "bulk cancellation must clear admittedOwnerByRun")
		assert.False(t, hasRev, "bulk cancellation must clear admittedEnvRevByRun")
		assert.False(t, hasPending, "bulk cancellation must clear pendingRemoteAdmission")
	})
}

// TestCrossPod_Round23CodexFindings provides deterministic regression coverage for the
// cluster/orchestrator findings from Codex Re-check v23:
//   - Major #1: queued drain (tryDispatchNextQueuedWithDelay) and immediate local dispatch
//     both route clustered local server.start_turn writes through the shared
//     ExecuteFencedForEnvAndRun helper so ownership transfer AFTER master GetEnvironment
//     still prevents Pod A's surviving verified socket from writing server.start_turn!
//   - Major #2: HandleRemoteStartTurnWithAdmission fences (a) busy-thread threadHandoff
//     mutation, (b) non-fresh busy-thread acknowledgement, (c) already-dispatched run
//     acknowledgement, and (d) already-active run acknowledgement under ExecuteFencedForEnvAndRun
//     so takeover to Pod C always rejects with ErrRunnerNotConnected and never mutates Pod B state!
func TestCrossPod_Round23CodexFindings(t *testing.T) {
	t.Run("Major1_queued_drain_fences_local_start_turn_write_against_ownership_transfer", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &round22HookStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		bus := newInMemoryClusterBus()
		tA := bus.addNode("pod-a")
		routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: tA, KeyFn: testRouterKey, ClusterNameFn: func() string { return "r23-m1" }, Logger: host.Logger(),
		})
		t.Cleanup(routerA.Close)
		orchA := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: routerA, NodeID: "pod-a",
		})
		t.Cleanup(orchA.Shutdown)
		routerA.BindLocalHandler(orchA)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R23 M1 Drain Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect a VERIFIED local socket on Pod A -> DB owner is "pod-a".
		wsA, framesA := connectMockAuthRunner(t, orchA, env, rawToken, testCrossPodProviders())
		defer func() { _ = wsA.Close() }()

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		rQ, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		orchA.mu.Lock()
		orchA.queuedRunPrompt[rQ.Id] = StartTurnRequest{Prompt: "must not write after takeover"}
		orchA.mu.Unlock()

		// Deterministic barrier: Pod A's queued drain reads env.ConnectedNodeId == "pod-a" from
		// master GetEnvironment, builds the start_turn payload, and enters sendLocalStartTurnFenced.
		// Right BEFORE ExecuteFencedForEnvAndRun acquires the row lock, transfer DB ownership to
		// "pod-b" while wsA remains alive and verified on Pod A!
		transferredCh := make(chan struct{})
		var transferOnce atomic.Bool
		transferOnce.Store(true)
		hookStore.onBeforeFnc = func(envID, runID string) {
			if envID == env.Id && runID == rQ.Id && transferOnce.CompareAndSwap(true, false) {
				_ = baseStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-b", model.GetMillis())
				close(transferredCh)
			}
		}

		orchA.scheduleQueuedDrain(th.Id, 5*time.Millisecond)

		select {
		case <-transferredCh:
		case <-time.After(2 * time.Second):
			t.Fatal("queued drain did not reach ExecuteFencedForEnvAndRun")
		}

		// Acquire/release thread lock so drain finishes cleanly before assertions.
		unlock := orchA.lockThread(th.Id)
		unlock()

		// Pod A's surviving verified socket MUST NEVER receive server.start_turn!
		select {
		case fA := <-framesA:
			if fA.Type == MsgServerStartTurn {
				t.Fatalf("Pod A must NOT write server.start_turn during queued drain after ownership transferred to Pod B: %s", string(fA.Payload))
			}
		case <-time.After(150 * time.Millisecond):
		}
		assert.False(t, orchA.isRunDispatched(rQ.Id), "fenced-out queued drain must NOT mark run as dispatched on Pod A")
	})

	t.Run("Major2_receiver_fences_busy_handoff_nonfresh_busy_and_already_dispatched_paths", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		hookStore := &round22HookStore{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orchB := NewOrchestrator(OrchestratorConfig{
			Store: hookStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-b",
		})
		t.Cleanup(orchB.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := baseStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R23 M2 Receiver Fence",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), nil, false)
		defer func() { _ = wsB.Close() }()
		genB := orchB.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, genB)
		freshEnv, err := baseStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)

		th, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		rActive, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		rQueued, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		handoffPayload := &ContextHandoff{Reason: HandoffTriggerDriverSwitch, Summary: "stale handoff"}

		// Transfer ownership to Pod C while Pod B's socket stays connected at genB!
		require.NoError(t, baseStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-c", model.GetMillis()))

		// (a) Rejected freshlyAdmitted busy-thread RPC MUST NOT mutate handoffReason or admittedOnGen!
		_, err = orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
			RunID: rQueued.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex,
			Prompt: "busy fresh rejected", Handoff: handoffPayload,
		}, true, freshEnv.UpdateAt)
		require.ErrorIs(t, err, ErrRunnerNotConnected)
		orchB.mu.Lock()
		_, hasHandoff := orchB.handoffReason[th.Id]
		_, hasAdmitted := orchB.admittedOnGen[rQueued.Id]
		orchB.mu.Unlock()
		assert.False(t, hasHandoff, "rejected busy-thread RPC must NOT mutate handoffReason")
		assert.False(t, hasAdmitted, "rejected busy-thread RPC must NOT stamp admittedOnGen")

		// (b) Non-fresh busy-thread RPC (freshlyAdmitted=false) after takeover to Pod C MUST be rejected!
		_, err = orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
			RunID: rQueued.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex,
			Prompt: "busy non-fresh rejected", Handoff: handoffPayload,
		}, false, freshEnv.UpdateAt)
		require.ErrorIs(t, err, ErrRunnerNotConnected, "non-fresh busy-thread RPC after takeover to Pod C must return ErrRunnerNotConnected")
		orchB.mu.Lock()
		_, hasHandoff = orchB.handoffReason[th.Id]
		orchB.mu.Unlock()
		assert.False(t, hasHandoff, "rejected non-fresh busy-thread RPC must NOT mutate handoffReason")

		// (c) Already-active run RPC after takeover to Pod C MUST be rejected (NOT acknowledged)!
		_, err = orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
			RunID: rActive.Id, ThreadID: th.Id, DriverKind: model.AgentDriverCodex,
			Prompt: "already active rejected after takeover",
		}, false, freshEnv.UpdateAt)
		require.ErrorIs(t, err, ErrRunnerNotConnected, "already-active run RPC after takeover to Pod C must return ErrRunnerNotConnected")

		// (d) Already-dispatched run RPC (dispatchedRuns[runID] == genB) after takeover to Pod C MUST be rejected!
		thIdle, err := baseStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: model.NewId(), BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)
		rDisp, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: thIdle.Id, ResponsePostId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		orchB.markRunDispatched(rDisp.Id, genB)

		_, err = orchB.HandleRemoteStartTurnWithAdmission(context.Background(), env.Id, ServerStartTurnPayload{
			RunID: rDisp.Id, ThreadID: thIdle.Id, DriverKind: model.AgentDriverCodex,
			Prompt: "already dispatched rejected after takeover",
		}, false, freshEnv.UpdateAt)
		require.ErrorIs(t, err, ErrRunnerNotConnected, "already-dispatched run RPC after takeover to Pod C must return ErrRunnerNotConnected")

		select {
		case fB := <-framesB:
			if fB.Type == MsgServerStartTurn {
				t.Fatalf("superseded Pod B socket must NEVER receive server.start_turn: %s", string(fB.Payload))
			}
		case <-time.After(120 * time.Millisecond):
		}
	})
}

type round24RawFailHost struct {
	*fakeAppHost
	failRawPostID string
}

func (h *round24RawFailHost) GetPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error) {
	if postID == h.failRawPostID {
		return nil, errors.New("injected raw master post read timeout")
	}
	return h.fakeAppHost.GetPost(rctx, postID)
}

func (h *round24RawFailHost) FilterPostForDisplay(_ request.CTX, post *model.Post) *model.Post {
	if post == nil {
		return nil
	}
	cp := post.Clone()
	return cp
}

// TestCrossPod_Round24CodexFindings provides deterministic regression coverage for the
// orchestrator findings from Codex Re-check v24:
//   - Major #1: ackActiveRunFenced requires verified (runID, gen) evidence on the current
//     socket generation so a replacement socket gen 2 registered BEFORE runner.hello completes
//     cannot falsely acknowledge an active run from gen 1 and cause Pod A to release tracking!
//   - Major #3: when host.GetPost returns an intentionally empty display root post ("") and
//     GetPostMasterRaw fails, BOTH GetAIThreads preview and GetConversation title fail closed
//     instead of leaking an unredacted prompt-derived thread.Title!
func TestCrossPod_Round24CodexFindings(t *testing.T) {
	t.Run("Major1_unverified_replacement_gen2_before_hello_rejects_active_run_ack_and_podA_retains_tracking", func(t *testing.T) {
		memStore, host, _, _, _, orchA, orchB, _, _ := setupTwoPodOrchestrators(t, model.AgentProvisionerExternal)
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		rawToken, hash, err := GenerateToken()
		require.NoError(t, err)
		env, err := memStore.SaveEnvironment(rctx, &model.AgentEnvironment{
			Id: model.NewId(), OwnerUserId: ownerID, Name: "R24 M1 Unverified Gen2",
			ProvisionerKind: model.AgentProvisionerExternal, Status: model.AgentEnvStatusProvisioning,
			AuthTokenHash: hash, WorkspaceRoot: "/workspace",
		})
		require.NoError(t, err)

		// Connect gen 1 on Pod B, start run R, and mark R running (dispatchedRuns[R] == 1).
		ws1, frames1 := connectMockAuthRunner(t, orchB, env, rawToken, testCrossPodProviders())
		defer func() { _ = ws1.Close() }()
		gen1 := orchB.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, gen1)

		th, runR, err := orchB.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex, InitialPrompt: "running on gen 1",
		})
		require.NoError(t, err)
		_ = waitForFrameType(t, frames1, MsgServerStartTurn)
		sendRunnerEventFrame(t, ws1, 1, RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: runR.Id, Data: json.RawMessage(`{}`),
		})
		_ = waitForFrameType(t, frames1, MsgServerAck)

		freshEnv, err := memStore.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		require.Equal(t, "pod-b", freshEnv.ConnectedNodeId)

		// Seed Pod A tracking + pending remote admission for runR (as if Pod A is retrying delivery).
		orchA.trackRun(env.Id, RunProjectionMeta{
			RunID: runR.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: runR.ResponsePostId,
		})
		orchA.mu.Lock()
		orchA.pendingRemoteAdmission[runR.Id] = pendingRemoteAdmissionEntry{
			threadID: th.Id, envID: env.Id, ownerNodeID: "pod-b", observedEnvRev: freshEnv.UpdateAt,
		}
		orchA.remoteAdmissionMaxBackoff = 15 * time.Millisecond
		orchA.mu.Unlock()

		// Register replacement socket gen 2 on Pod B BEFORE sending runner.hello!
		ts2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			orchB.Gateway().ServeRunnerWS(w, r)
		}))
		t.Cleanup(ts2.Close)
		ws2, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ts2.URL, "http"), http.Header{
			"Authorization":               []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{env.Id},
		})
		require.NoError(t, err)
		t.Cleanup(func() { _ = ws2.Close() })
		require.Eventually(t, func() bool {
			return orchB.Gateway().CurrentConnGen(env.Id) > gen1
		}, 2*time.Second, 10*time.Millisecond)
		gen2 := orchB.Gateway().CurrentConnGen(env.Id)

		// Retry from Pod A while gen 2 has NOT completed hello/claimed runR:
		// Pod B MUST reject acknowledgement with ErrRunnerNotConnected so Pod A retains tracking!
		runs, err := memStore.ListRunsByThread(rctx, th.Id, 0)
		require.NoError(t, err)
		ackGen, remote, retryErr := orchA.dispatchRunToRunnerWithAdmission(
			store.RequestContextWithMaster(rctx), th, runR, "running on gen 1", nil, runs, true, "pod-b", freshEnv.UpdateAt,
		)
		require.ErrorIs(t, retryErr, ErrRunnerNotConnected, "unverified replacement gen 2 before hello must NOT acknowledge active run from gen 1")
		assert.Zero(t, ackGen)
		if retryErr == nil && remote {
			orchA.releaseRemoteRunTracking(env.Id, runR.Id)
		}
		orchA.mu.Lock()
		_, stillPending := orchA.pendingRemoteAdmission[runR.Id]
		_, stillTracked := orchA.activeEnvRuns[env.Id][runR.Id]
		orchA.mu.Unlock()
		assert.True(t, stillPending, "Pod A must retain pendingRemoteAdmission while gen 2 has not claimed runR")
		assert.True(t, stillTracked, "Pod A must retain activeEnvRuns while gen 2 has not claimed runR")

		// Now complete runner.hello on gen 2 claiming runR -> Pod B records verified gen 2!
		helloEnv, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
			EnvironmentID:      env.Id,
			RunnerVersion:      "0.2.0",
			ProtocolVersion:    ProtocolVersion,
			WorkspaceRoot:      "/workspace",
			ActiveRunsComplete: true,
			ActiveRuns:         []ActiveRunCursor{{RunID: runR.Id}},
			Providers:          testCrossPodProviders(),
		})
		require.NoError(t, err)
		require.NoError(t, ws2.WriteJSON(helloEnv))

		require.Eventually(t, func() bool {
			return orchB.isRunDispatchedOnConn(env.Id, runR.Id)
		}, 3*time.Second, 15*time.Millisecond, "gen 2 hello must record verified (runR, gen2) evidence on Pod B")

		// Retry from Pod A now succeeds returning exact gen 2, allowing Pod A to release tracking!
		ackGen, remote, err = orchA.dispatchRunToRunnerWithAdmission(
			store.RequestContextWithMaster(rctx), th, runR, "running on gen 1", nil, runs, true, "pod-b", freshEnv.UpdateAt,
		)
		require.NoError(t, err)
		assert.True(t, remote)
		assert.Equal(t, gen2, ackGen)
		orchA.releaseRemoteRunTracking(env.Id, runR.Id)
		orchA.mu.Lock()
		_, stillPending = orchA.pendingRemoteAdmission[runR.Id]
		_, stillTracked = orchA.activeEnvRuns[env.Id][runR.Id]
		orchA.mu.Unlock()
		assert.False(t, stillPending)
		assert.False(t, stillTracked)
	})

	t.Run("Major3_empty_display_root_post_with_raw_master_read_failure_fails_closed", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		redactedRootID := model.NewId()
		attachOnlyRootID := model.NewId()
		host := &round24RawFailHost{
			fakeAppHost:   baseHost,
			failRawPostID: redactedRootID,
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Thread 1: display GetPost succeeds with "" (redacted), raw master read FAILS!
		baseHost.mu.Lock()
		baseHost.posts[redactedRootID] = &model.Post{
			Id: redactedRootID, ChannelId: model.NewId(), UserId: ownerID, Message: "",
		}
		// Thread 2 (contrast): display GetPost AND raw master read BOTH succeed with "" (attachment-only post).
		baseHost.posts[attachOnlyRootID] = &model.Post{
			Id: attachOnlyRootID, ChannelId: model.NewId(), UserId: ownerID, Message: "",
		}
		baseHost.mu.Unlock()

		thRedacted, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: redactedRootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "unredacted-secret-prompt-title",
		})
		require.NoError(t, err)
		thAttachOnly, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: attachOnlyRootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "Uploaded diagram",
		})
		require.NoError(t, err)

		aiThreads, err := orch.GetAIThreads(rctx, ownerID)
		require.NoError(t, err)
		byID := make(map[string]RawAIThread, len(aiThreads))
		for _, item := range aiThreads {
			byID[item.ID] = item
		}
		require.Contains(t, byID, thRedacted.Id, "expected thRedacted in GetAIThreads result")
		assert.Equal(t, "", byID[thRedacted.Id].Message,
			"GetAIThreads must fail closed and NOT fall back to thread.Title when display root post is empty and raw master read fails")
		assert.Equal(t, "", byID[thRedacted.Id].Title,
			"GetAIThreads must clear unredacted prompt-derived title when display root post is empty and raw master read fails")
		require.Contains(t, byID, thAttachOnly.Id, "expected thAttachOnly in GetAIThreads result")
		assert.Equal(t, "Uploaded diagram", byID[thAttachOnly.Id].Message,
			"genuinely empty attachment-only root post (confirmed by raw master read) may still fall back to title")
		assert.Equal(t, "Uploaded diagram", byID[thAttachOnly.Id].Title)

		convRedacted, err := orch.GetConversation(rctx, thRedacted.Id)
		require.NoError(t, err)
		assert.Equal(t, "", convRedacted.Title,
			"GetConversation must fail closed and NOT leak unredacted thread.Title when display root post is empty and raw master read fails")

		convAttachOnly, err := orch.GetConversation(rctx, thAttachOnly.Id)
		require.NoError(t, err)
		assert.Equal(t, "Uploaded diagram", convAttachOnly.Title)
	})
}

type round25DisplayHost struct {
	*fakeAppHost
	displayPostOverride map[string]*model.Post
	rawPostOverride     map[string]*model.Post
	failDisplayPostIDs  map[string]bool
	failRawPostIDs      map[string]bool
	rawPostErr          map[string]error
	filterFn            func(post *model.Post) *model.Post
}

func (h *round25DisplayHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	if h.failDisplayPostIDs[postID] {
		return nil, errors.New("injected display GetPost failure")
	}
	if p, ok := h.displayPostOverride[postID]; ok {
		return p.Clone(), nil
	}
	p, err := h.fakeAppHost.GetPost(rctx, postID)
	if err != nil {
		return nil, err
	}
	if h.filterFn != nil {
		return h.filterFn(p.Clone()), nil
	}
	return p, nil
}

func (h *round25DisplayHost) GetPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error) {
	if err, ok := h.rawPostErr[postID]; ok {
		return nil, err
	}
	if h.failRawPostIDs[postID] {
		return nil, errors.New("injected raw GetPostMasterRaw failure")
	}
	if p, ok := h.rawPostOverride[postID]; ok {
		return p.Clone(), nil
	}
	return h.fakeAppHost.GetPost(rctx, postID)
}

func (h *round25DisplayHost) FilterPostForDisplay(_ request.CTX, post *model.Post) *model.Post {
	if post == nil {
		return nil
	}
	cp := post.Clone()
	if h.filterFn != nil {
		return h.filterFn(cp)
	}
	return cp
}

// TestCrossPod_Round25CodexFindings provides deterministic regression coverage for all
// display-redaction findings from Codex Re-check v25:
//   - Major #1: source selection and FilterPostForDisplay are bound to the EXACT SAME post
//     revision (when GetPost returns earlier "prefix" and GetPostMasterRaw returns newer
//     "prefix CLEAR_ALL", both round and turn return "" rather than stale "prefix").
//   - Major #2: a confirmed terminal response post takes strict precedence over longer older
//     text turn items (so a shorter authoritative final_text containing CLEAR_ALL always wins),
//     while single-node (runnerRouter == nil) non-terminal runs preserve text-item precedence.
//   - Major #3: empty redacted display root fails closed UNCONDITIONALLY even with a non-identity
//     title filter ("[LABEL] " + title), and when BOTH display and raw post reads fail transiently,
//     both GetAIThreads and GetConversation fail closed with empty title/preview.
func TestCrossPod_Round25CodexFindings(t *testing.T) {
	clearAllFilter := func(post *model.Post) *model.Post {
		if strings.Contains(post.Message, "CLEAR_ALL") {
			post.Message = ""
			return post
		}
		post.Message = strings.ReplaceAll(post.Message, "TOP_SECRET", "[REDACTED]")
		return post
	}

	t.Run("Major1_binds_display_filtering_to_winning_raw_master_revision", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		rootID := model.NewId()
		respID := model.NewId()
		host := &round25DisplayHost{
			fakeAppHost: baseHost,
			displayPostOverride: map[string]*model.Post{
				respID: {
					Id: respID, UpdateAt: 100, Message: "visible prefix",
					Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
				},
			},
			rawPostOverride: map[string]*model.Post{
				respID: {
					Id: respID, UpdateAt: 200, Message: "visible prefix CLEAR_ALL",
					Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
				},
			},
			filterFn: clearAllFilter,
		}
		baseHost.mu.Lock()
		baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "user prompt"}
		baseHost.mu.Unlock()

		bus := newInMemoryClusterBus()
		router := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: bus.addNode("pod-a"), KeyFn: testRouterKey, ClusterNameFn: func() string { return "r25-m1" }, Logger: host.Logger(),
		})
		t.Cleanup(router.Close)
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), RunnerRouter: router, NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "user prompt",
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		require.Len(t, conv.Rounds, 1)
		assert.Equal(t, "", conv.Rounds[0].Text,
			"when raw master post wins selection at newer rev 200 with CLEAR_ALL, round must NOT return stale rev 100 GetPost prefix")
		foundTurn := false
		for _, turn := range conv.Turns {
			if turn.ID == run.Id {
				foundTurn = true
				for _, blk := range turn.Content {
					assert.Equal(t, "", blk.Text, "assistant turn must NOT return stale rev 100 GetPost prefix")
				}
			}
		}
		require.True(t, foundTurn, "expected assistant turn for run")
	})

	t.Run("Major2_confirmed_terminal_post_overrides_longer_older_text_item_and_single_node_preserved", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		rootID := model.NewId()
		termRespID := model.NewId()
		singleNodeRespID := model.NewId()
		host := &round25DisplayHost{
			fakeAppHost: baseHost,
			filterFn:    clearAllFilter,
		}
		baseHost.mu.Lock()
		baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "hello"}
		// Shorter authoritative final_text containing CLEAR_ALL persisted to confirmed terminal post.
		baseHost.posts[termRespID] = &model.Post{
			Id: termRespID, UpdateAt: 300, Message: "CLEAR_ALL",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		}
		// Non-terminal single-node post longer than completed text item.
		baseHost.posts[singleNodeRespID] = &model.Post{
			Id: singleNodeRespID, UpdateAt: 100, Message: "longer nonterminal checkpoint text",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
		}
		baseHost.mu.Unlock()

		// Single-node orchestrator (RunnerRouter == nil) exercises BOTH:
		//   (a) confirmed terminal post overrides longer older text item, AND
		//   (b) non-terminal single-node run preserves explicit text item precedence!
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "single-node",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "hello",
		})
		require.NoError(t, err)

		termRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: termRespID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusCompleted, CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId: termRun.Id, NativeItemId: "txt_old_long", Ordinal: 1,
			Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
			Payload: json.RawMessage(`{"text":"very long TOP_SECRET older draft text item persisted before final_text"}`),
		})
		require.NoError(t, err)

		activeRun, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: singleNodeRespID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId: activeRun.Id, NativeItemId: "txt_single_node", Ordinal: 1,
			Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
			Payload: json.RawMessage(`{"text":"explicit item text"}`),
		})
		require.NoError(t, err)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		roundsByID := make(map[string]ConversationRound, len(conv.Rounds))
		for _, r := range conv.Rounds {
			roundsByID[r.ID] = r
		}
		require.Contains(t, roundsByID, termRun.Id, "expected round for terminal run")
		assert.Equal(t, "", roundsByID[termRun.Id].Text,
			"confirmed terminal post with shorter CLEAR_ALL final_text must override longer older text turn item")
		foundTermTurn := false
		for _, turn := range conv.Turns {
			if turn.ID == termRun.Id {
				foundTermTurn = true
				for _, blk := range turn.Content {
					assert.Equal(t, "", blk.Text, "assistant turn must not resurrect older longer text item over confirmed terminal post")
				}
			}
		}
		require.True(t, foundTermTurn, "expected assistant turn for terminal run")

		require.Contains(t, roundsByID, activeRun.Id, "expected round for single-node active run")
		assert.Equal(t, "explicit item text", roundsByID[activeRun.Id].Text,
			"single-node (runnerRouter == nil) non-terminal run must preserve original explicit text-item precedence")
	})

	t.Run("Major3_unconditional_fail_closed_with_non_identity_title_filter_and_double_read_failure", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		emptyDisplayRootID := model.NewId()
		bothFailRootID := model.NewId()
		host := &round25DisplayHost{
			fakeAppHost: baseHost,
			displayPostOverride: map[string]*model.Post{
				emptyDisplayRootID: {Id: emptyDisplayRootID, Message: ""},
			},
			failRawPostIDs: map[string]bool{
				emptyDisplayRootID: true,
				bothFailRootID:     true,
			},
			failDisplayPostIDs: map[string]bool{
				bothFailRootID: true,
			},
			// Non-identity filter that mutates every non-empty title while keeping sensitive words!
			filterFn: func(post *model.Post) *model.Post {
				if post.Message != "" {
					post.Message = "[LABEL] " + post.Message
				}
				return post
			},
		}
		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		thEmptyDisplay, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: emptyDisplayRootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "sensitive secret prompt",
		})
		require.NoError(t, err)
		thBothFail, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: bothFailRootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "another sensitive prompt",
		})
		require.NoError(t, err)

		aiThreads, err := orch.GetAIThreads(rctx, ownerID)
		require.NoError(t, err)
		byID := make(map[string]RawAIThread, len(aiThreads))
		for _, item := range aiThreads {
			byID[item.ID] = item
		}
		require.Contains(t, byID, thEmptyDisplay.Id, "expected thEmptyDisplay in GetAIThreads result")
		assert.Equal(t, "", byID[thEmptyDisplay.Id].Message,
			"GetAIThreads preview must be empty when display root is empty and raw read fails")
		assert.Equal(t, "", byID[thEmptyDisplay.Id].Title,
			"GetAIThreads title must fail closed unconditionally even when title filter returns non-identity labeled string")
		require.Contains(t, byID, thBothFail.Id, "expected thBothFail in GetAIThreads result")
		assert.Equal(t, "", byID[thBothFail.Id].Message,
			"GetAIThreads preview must fail closed when both display and raw post reads fail")
		assert.Equal(t, "", byID[thBothFail.Id].Title,
			"GetAIThreads title must fail closed when both display and raw post reads fail")

		convEmptyDisplay, err := orch.GetConversation(rctx, thEmptyDisplay.Id)
		require.NoError(t, err)
		assert.Equal(t, "", convEmptyDisplay.Title,
			"GetConversation title must fail closed unconditionally even with non-identity title filter")

		convBothFail, err := orch.GetConversation(rctx, thBothFail.Id)
		require.NoError(t, err)
		assert.Equal(t, "", convBothFail.Title,
			"GetConversation title must fail closed when both display and raw post reads fail")
	})
}

// round26RawOnlyHost implements RawPostReader WITHOUT DisplayPostFilter (Round 26 Major #4).
type round26RawOnlyHost struct {
	*fakeAppHost
	displayPostOverride map[string]*model.Post
	rawPostOverride     map[string]*model.Post
	rawPostErr          map[string]error
}

func (h *round26RawOnlyHost) GetPost(rctx request.CTX, postID string) (*model.Post, error) {
	if p, ok := h.displayPostOverride[postID]; ok {
		return p.Clone(), nil
	}
	return h.fakeAppHost.GetPost(rctx, postID)
}

func (h *round26RawOnlyHost) GetPostMasterRaw(rctx request.CTX, postID string) (*model.Post, error) {
	if err, ok := h.rawPostErr[postID]; ok {
		return nil, err
	}
	if p, ok := h.rawPostOverride[postID]; ok {
		return p.Clone(), nil
	}
	return h.fakeAppHost.GetPost(rctx, postID)
}

// TestCrossPod_Round26CodexFindings provides deterministic regression coverage for all 4
// GetConversation edge cases from Codex Re-check v26:
//   - Major #1: GetPost succeeds then GetPostMasterRaw returns ErrNotFound (or DeleteAt > 0) ->
//     respAccessible = false, suppressing ALL text, snapshots, and older turn items.
//   - Major #2: confirmed terminal post (harness_status terminal) is unconditionally decisive
//     regardless of run.Status (even while run.Status == running) AND including empty "" text!
//   - Major #3: while PostRepairPending / repair marker is set on an interrupted run, a longer
//     nonterminal checkpoint containing CLEAR_ALL takes precedence over an older draft text item.
//   - Major #4: a host implementing RawPostReader WITHOUT DisplayPostFilter fails closed instead
//     of returning unfiltered raw master bytes when master revision differs from GetPost.
func TestCrossPod_Round26CodexFindings(t *testing.T) {
	clearAllFilter := func(post *model.Post) *model.Post {
		if strings.Contains(post.Message, "CLEAR_ALL") {
			post.Message = ""
			return post
		}
		post.Message = strings.ReplaceAll(post.Message, "TOP_SECRET", "[REDACTED]")
		return post
	}

	assertRunEmpty := func(t *testing.T, conv *ConversationResponse, runID string, msg string) {
		t.Helper()
		roundsByID := make(map[string]ConversationRound, len(conv.Rounds))
		for _, r := range conv.Rounds {
			roundsByID[r.ID] = r
		}
		require.Contains(t, roundsByID, runID, "expected round for run %s (%s)", runID, msg)
		assert.Equal(t, "", roundsByID[runID].Text, "round text must be empty (%s)", msg)
		foundTurn := false
		for _, turn := range conv.Turns {
			if turn.ID == runID {
				foundTurn = true
				for _, blk := range turn.Content {
					assert.Equal(t, "", blk.Text, "assistant turn must be empty (%s)", msg)
				}
			}
		}
		require.True(t, foundTurn, "expected assistant turn for run %s (%s)", runID, msg)
	}

	t.Run("Major1_master_raw_not_found_or_soft_deleted_suppresses_all_response_payloads", func(t *testing.T) {
		for _, mode := range []string{"err_not_found", "soft_deleted"} {
			t.Run(mode, func(t *testing.T) {
				memStore := newMemHarnessStore()
				baseHost := newFakeAppHost()
				rootID := model.NewId()
				respID := model.NewId()
				liveRespPost := &model.Post{Id: respID, UpdateAt: 100, Message: "visible live post"}
				// Pass-through DisplayPostFilter host so a live-post control proves all persisted
				// payloads (text, reasoning, tool call/result, and runtime request) ARE visible
				// before deletion and ALL disappear once master reports deletion (Round 27 Major #1 & Minor #2).
				host := &round25DisplayHost{
					fakeAppHost: baseHost,
					displayPostOverride: map[string]*model.Post{
						respID: liveRespPost,
					},
					rawPostOverride: map[string]*model.Post{
						respID: liveRespPost,
					},
					rawPostErr: map[string]error{},
					filterFn:   func(p *model.Post) *model.Post { return p },
				}
				baseHost.mu.Lock()
				baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "prompt"}
				baseHost.mu.Unlock()

				orch := NewOrchestrator(OrchestratorConfig{
					Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
				})
				t.Cleanup(orch.Shutdown)

				rctx := request.EmptyContext(host.Logger())
				ownerID := model.NewId()
				env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
				require.NoError(t, err)
				th, err := memStore.SaveThread(rctx, &model.AgentThread{
					OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
					RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
					Title: "prompt",
				})
				require.NoError(t, err)
				run, err := memStore.SaveRun(rctx, &model.AgentRun{
					AgentThreadId: th.Id, ResponsePostId: respID, DriverKind: model.AgentDriverCodex,
					Status: model.AgentRunStatusWaitingApproval,
				})
				require.NoError(t, err)
				_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
					RunId: run.Id, NativeItemId: "txt_deleted", Ordinal: 1,
					Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
					Payload: json.RawMessage(`{"text":"visible draft text"}`),
				})
				require.NoError(t, err)
				_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
					RunId: run.Id, NativeItemId: "rsn_deleted", Ordinal: 2,
					Kind: model.AgentTurnItemKindReasoning, Status: model.AgentTurnItemStatusCompleted,
					Payload: json.RawMessage(`{"text":"secret reasoning trace"}`),
				})
				require.NoError(t, err)
				_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
					RunId: run.Id, NativeItemId: "tool_deleted", Ordinal: 3,
					Kind: model.AgentTurnItemKindToolCall, Status: model.AgentTurnItemStatusCompleted,
					Payload: json.RawMessage(`{"name":"shell","arguments":{"cmd":"cat /etc/secret"},"result":"secret tool output"}`),
				})
				require.NoError(t, err)
				_, err = memStore.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
					AgentThreadId: th.Id, RunId: run.Id, NativeRequestId: "req_deleted", Kind: model.AgentRuntimeRequestKindApproval,
					Status:  model.AgentRuntimeRequestStatusPending,
					Payload: json.RawMessage(`{"title":"Approve secret cmd","command":"rm -rf /tmp/x"}`),
				})
				require.NoError(t, err)

				// Control check (live post): text, reasoning, tool call/result, and pending request MUST all be visible!
				convLive, err := orch.GetConversation(rctx, th.Id)
				require.NoError(t, err)
				require.Len(t, convLive.Rounds, 1)
				assert.Equal(t, "visible draft text", convLive.Rounds[0].Text, "live-post control must expose draft text")
				assert.Equal(t, "secret reasoning trace", convLive.Rounds[0].Reasoning.Summary, "live-post control must expose reasoning")
				assert.NotEmpty(t, convLive.Rounds[0].ToolCalls, "live-post control must expose tool calls & requests")
				foundLiveToolResult := false
				foundLiveAssistant := false
				for _, turn := range convLive.Turns {
					if turn.ID == run.Id {
						foundLiveAssistant = true
						assert.Equal(t, "call", turn.ApprovalState, "live-post control must expose pending runtime request")
						assert.NotEmpty(t, turn.Content)
					}
					if turn.ID == run.Id+"_tool_result" {
						foundLiveToolResult = true
						assert.NotEmpty(t, turn.Content)
					}
				}
				require.True(t, foundLiveAssistant, "live-post control must include assistant turn")
				require.True(t, foundLiveToolResult, "live-post control must include tool_result turn")

				// Now trigger authoritative master deletion signal while GetPost still returns earlier live post:
				if mode == "err_not_found" {
					delete(host.rawPostOverride, respID)
					host.rawPostErr[respID] = store.NewErrNotFound("Post", respID)
				} else {
					host.rawPostOverride[respID] = &model.Post{Id: respID, UpdateAt: 200, DeleteAt: 200, Message: "deleted post text"}
				}

				convDeleted, err := orch.GetConversation(rctx, th.Id)
				require.NoError(t, err)
				assertRunEmpty(t, convDeleted, run.Id, mode)
				require.Len(t, convDeleted.Rounds, 1)
				assert.Equal(t, "", convDeleted.Rounds[0].Reasoning.Summary, "deleted post must suppress reasoning (%s)", mode)
				assert.Empty(t, convDeleted.Rounds[0].ToolCalls, "deleted post must suppress tool calls & runtime requests (%s)", mode)
				assert.Empty(t, convDeleted.Rounds[0].Annotations, "deleted post must suppress annotations (%s)", mode)
				for _, turn := range convDeleted.Turns {
					if turn.ID == run.Id {
						assert.Empty(t, turn.Content, "deleted post assistant turn must have zero content blocks (%s)", mode)
						assert.Equal(t, "done", turn.ApprovalState, "deleted post must suppress pending runtime requests (%s)", mode)
					}
					assert.NotEqual(t, run.Id+"_tool_result", turn.ID, "deleted post must NOT emit tool_result turn (%s)", mode)
				}
			})
		}
	})

	t.Run("Major2_confirmed_terminal_post_unconditionally_decisive_while_running_and_when_empty", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		rootID := model.NewId()
		runningWindowRespID := model.NewId()
		shortFinalRespID := model.NewId()
		emptyTerminalRespID := model.NewId()
		host := &round25DisplayHost{
			fakeAppHost: baseHost,
			filterFn:    clearAllFilter,
		}
		baseHost.mu.Lock()
		baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "prompt"}
		// (a) Terminal post with CLEAR_ALL written BEFORE AgentRuns.Status flips from running -> completed:
		baseHost.posts[runningWindowRespID] = &model.Post{
			Id: runningWindowRespID, UpdateAt: 200, Message: "CLEAR_ALL",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		}
		// (b) Shorter non-empty confirmed terminal post while AgentRuns.Status is STILL running and
		//     a competing RunnerRouter live snapshot has much longer FullText (Round 27 Minor #3):
		baseHost.posts[shortFinalRespID] = &model.Post{
			Id: shortFinalRespID, UpdateAt: 250, Message: "short authoritative final",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		}
		// (c) Terminal run with empty "" authoritative terminal post:
		baseHost.posts[emptyTerminalRespID] = &model.Post{
			Id: emptyTerminalRespID, UpdateAt: 300, Message: "",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusCompleted)},
		}
		baseHost.mu.Unlock()

		// Wire a real RunnerRouter so live projector snapshots are actively queried during GetConversation!
		bus := newInMemoryClusterBus()
		router := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
			Transport: bus.addNode("pod-a"), KeyFn: testRouterKey, ClusterNameFn: func() string { return "r27-m3" }, Logger: host.Logger(),
		})
		t.Cleanup(router.Close)
		orch := NewOrchestrator(OrchestratorConfig{
			Store:               memStore,
			Host:                host,
			Provisioner:         NewBYOProvisioner(),
			RunnerRouter:        router,
			NodeID:              "pod-a",
			PostCheckpointEvery: time.Hour,
		})
		t.Cleanup(orch.Shutdown)
		router.BindLocalHandler(orch)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "prompt",
		})
		require.NoError(t, err)

		// (a) run.Status is STILL running while confirmed terminal post has shorter CLEAR_ALL
		//     AND a competing live snapshot has much longer FullText!
		runWindow, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: runningWindowRespID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId: runWindow.Id, NativeItemId: "txt_long_draft", Ordinal: 1,
			Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
			Payload: json.RawMessage(`{"text":"very long TOP_SECRET draft persisted before finalization"}`),
		})
		require.NoError(t, err)
		windowMeta := RunProjectionMeta{RunID: runWindow.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: runningWindowRespID}
		orch.projector.HandleRunStarted(windowMeta)
		orch.projector.HandleTextDelta(rctx, windowMeta, "very long live snapshot text that must NEVER override confirmed CLEAR_ALL terminal post")

		// (b) run.Status is STILL running while confirmed terminal post has shorter non-empty
		//     "short authoritative final" AND a competing live snapshot has much longer FullText!
		runShortFinal, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: shortFinalRespID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)
		shortMeta := RunProjectionMeta{RunID: runShortFinal.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: shortFinalRespID}
		orch.projector.HandleRunStarted(shortMeta)
		orch.projector.HandleTextDelta(rctx, shortMeta, "much longer competing live snapshot text that must NEVER override short authoritative final")

		// Sanity check: confirm BOTH live snapshots are actively returned and strictly longer than their terminal posts!
		snapWin, okWin := orch.getRunStreamSnapshotForEnv(rctx.Context(), store.RequestContextWithMaster(rctx), env.Id, runWindow.Id)
		require.True(t, okWin && snapWin != nil)
		require.Greater(t, len(snapWin.FullText), len("CLEAR_ALL"))
		snapShort, okShort := orch.getRunStreamSnapshotForEnv(rctx.Context(), store.RequestContextWithMaster(rctx), env.Id, runShortFinal.Id)
		require.True(t, okShort && snapShort != nil)
		require.Greater(t, len(snapShort.FullText), len("short authoritative final"))

		// (c) Terminal run with empty "" terminal post + nonempty older draft item!
		runEmpty, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: emptyTerminalRespID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusCompleted, CompletedAt: model.GetMillis(),
		})
		require.NoError(t, err)
		_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId: runEmpty.Id, NativeItemId: "txt_nonempty_draft", Ordinal: 1,
			Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
			Payload: json.RawMessage(`{"text":"nonempty draft that must NOT override empty terminal post"}`),
		})
		require.NoError(t, err)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		assertRunEmpty(t, conv, runWindow.Id, "running status with confirmed terminal CLEAR_ALL post and longer live snapshot")
		assertRunEmpty(t, conv, runEmpty.Id, "terminal run with empty authoritative terminal post")

		// Assert shorter non-empty terminal post wins over the competing longer live snapshot in BOTH round and assistant turn!
		roundsByID := make(map[string]ConversationRound, len(conv.Rounds))
		for _, r := range conv.Rounds {
			roundsByID[r.ID] = r
		}
		require.Contains(t, roundsByID, runShortFinal.Id, "expected round for runShortFinal")
		assert.Equal(t, "short authoritative final", roundsByID[runShortFinal.Id].Text,
			"confirmed terminal post must beat longer competing live snapshot in round")
		foundShortTurn := false
		for _, turn := range conv.Turns {
			if turn.ID == runShortFinal.Id {
				foundShortTurn = true
				require.Len(t, turn.Content, 1)
				assert.Equal(t, "short authoritative final", turn.Content[0].Text,
					"confirmed terminal post must beat longer competing live snapshot in assistant turn")
			}
		}
		require.True(t, foundShortTurn, "expected assistant turn for runShortFinal")
	})

	t.Run("Major3_repair_pending_interrupted_run_preserves_longer_checkpoint_precedence", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		rootID := model.NewId()
		respID := model.NewId()
		host := &round25DisplayHost{
			fakeAppHost: baseHost,
			filterFn:    clearAllFilter,
		}
		baseHost.mu.Lock()
		baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "prompt"}
		// Nonterminal response post with longer checkpoint containing CLEAR_ALL (repair not yet finalized):
		baseHost.posts[respID] = &model.Post{
			Id: respID, UpdateAt: 200, Message: "sensitive prefix CLEAR_ALL",
			Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
		}
		baseHost.mu.Unlock()

		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "prompt",
		})
		require.NoError(t, err)

		runRepair, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:     th.Id,
			ResponsePostId:    respID,
			DriverKind:        model.AgentDriverCodex,
			Status:            model.AgentRunStatusInterrupted,
			ErrorCode:         model.EncodePostRepairMarker("user_stopped"),
			PostRepairPending: true,
			CompletedAt:       model.GetMillis(),
		})
		require.NoError(t, err)
		_, err = memStore.UpsertTurnItem(rctx, &model.AgentTurnItem{
			RunId: runRepair.Id, NativeItemId: "txt_older_prefix", Ordinal: 1,
			Kind: model.AgentTurnItemKindText, Status: model.AgentTurnItemStatusCompleted,
			Payload: json.RawMessage(`{"text":"sensitive prefix"}`),
		})
		require.NoError(t, err)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		assertRunEmpty(t, conv, runRepair.Id, "interrupted repair-pending run with longer CLEAR_ALL checkpoint")
	})

	t.Run("Major4_raw_only_host_without_display_filter_fails_closed_on_revision_mismatch", func(t *testing.T) {
		memStore := newMemHarnessStore()
		baseHost := newFakeAppHost()
		rootID := model.NewId()
		respID := model.NewId()
		host := &round26RawOnlyHost{
			fakeAppHost: baseHost,
			displayPostOverride: map[string]*model.Post{
				respID: {
					Id: respID, UpdateAt: 100, Message: "[REDACTED] prefix",
					Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
				},
			},
			rawPostOverride: map[string]*model.Post{
				respID: {
					Id: respID, UpdateAt: 200, Message: "UNFILTERED TOP_SECRET newer master bytes",
					Props: model.StringInterface{"harness_status": string(model.AgentRunStatusRunning)},
				},
			},
		}
		baseHost.mu.Lock()
		baseHost.posts[rootID] = &model.Post{Id: rootID, Message: "prompt"}
		baseHost.mu.Unlock()

		orch := NewOrchestrator(OrchestratorConfig{
			Store: memStore, Host: host, Provisioner: NewBYOProvisioner(), NodeID: "pod-a",
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, err := memStore.SaveThread(rctx, &model.AgentThread{
			OwnerUserId: ownerID, EnvironmentId: env.Id, ChannelId: model.NewId(),
			RootPostId: rootID, BotUserId: model.NewId(), DriverKind: model.AgentDriverCodex,
			Title: "prompt",
		})
		require.NoError(t, err)
		run, err := memStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: th.Id, ResponsePostId: respID, DriverKind: model.AgentDriverCodex,
			Status: model.AgentRunStatusRunning,
		})
		require.NoError(t, err)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		assertRunEmpty(t, conv, run.Id, "raw-only host without DisplayPostFilter must fail closed on revision mismatch")
	})
}
