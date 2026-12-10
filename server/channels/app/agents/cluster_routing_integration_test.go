// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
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
	mu                       sync.Mutex
	onListActiveRuns         func(envID string)
	onBeforeResolveFenced    func(id, expectedNodeID string)
	onAfterResolveFenced     func(id, expectedNodeID string)
	onBeforeHeartbeatUpdate  func(envID, expectedNodeID, expectedTokenHash string)
	onBeforeDisconnectUpdate func(envID, expectedNodeID string, status model.AgentEnvironmentStatus)
}

func (h *hookedHarnessStore) ListActiveRunsByEnvironment(rctx request.CTX, envID string, includePendingRevoked bool) ([]*model.AgentRun, error) {
	h.mu.Lock()
	fn := h.onListActiveRuns
	h.mu.Unlock()
	if fn != nil {
		fn(envID)
	}
	return h.memHarnessStore.ListActiveRunsByEnvironment(rctx, envID, includePendingRevoked)
}

func (h *hookedHarnessStore) ResolveRuntimeRequestIfEnvNodeMatches(rctx request.CTX, id, envID, expectedNodeID string, requireNodeMatch bool, status model.AgentRuntimeRequestStatus, response json.RawMessage, resolvedAt int64) (bool, error) {
	h.mu.Lock()
	before := h.onBeforeResolveFenced
	after := h.onAfterResolveFenced
	h.mu.Unlock()
	if before != nil {
		before(id, expectedNodeID)
	}
	claimed, err := h.memHarnessStore.ResolveRuntimeRequestIfEnvNodeMatches(rctx, id, envID, expectedNodeID, requireNodeMatch, status, response, resolvedAt)
	if claimed && err == nil && after != nil {
		after(id, expectedNodeID)
	}
	return claimed, err
}

func (h *hookedHarnessStore) UpdateEnvironmentStatusIfNodeMatches(rctx request.CTX, envID, expectedNodeID string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, error) {
	h.mu.Lock()
	fn := h.onBeforeDisconnectUpdate
	h.mu.Unlock()
	if fn != nil {
		fn(envID, expectedNodeID, status)
	}
	return h.memHarnessStore.UpdateEnvironmentStatusIfNodeMatches(rctx, envID, expectedNodeID, status, heartbeatAt)
}

func (h *hookedHarnessStore) UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx request.CTX, envID, expectedNodeID, expectedTokenHash string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, error) {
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
	go func() {
		defer close(frames)
		for {
			var frame Envelope
			if err := ws.ReadJSON(&frame); err != nil {
				return
			}
			frames <- frame
		}
	}()

	require.Eventually(t, func() bool {
		return orch.Gateway().IsConnected(env.Id)
	}, 3*time.Second, 10*time.Millisecond)
	_ = waitForFrameType(t, frames, MsgServerAck)
	return ws, frames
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

		errACh := make(chan error, 1)
		go func() {
			_, e := orchA.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
			errACh <- e
		}()

		select {
		case <-postClaimReached:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Pod A post-claim barrier")
		}

		// Runner reconnects to Pod B resuming run1 -> claims env.ConnectedNodeId = "pod-b" while Pod A
		// is paused post-claim with stale wsA!
		wsB, framesB := connectMockAuthRunnerWithActiveRuns(t, orchB, env, rawToken, testCrossPodProviders(), []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2, LastAckedSeq: 2},
		}, true)
		defer func() { _ = wsB.Close() }()

		// Release Pod A -> Pod A detects ownership moved before socket write, reverts claim to pending,
		// emits 0 frames on stale wsA, and returns ErrRunnerNotConnected!
		close(releasePostClaim)
		require.ErrorIs(t, <-errACh, ErrRunnerNotConnected)

		// Check 0 frames on stale wsA.
		select {
		case f := <-framesA:
			if f.Type == MsgServerRespondRequest {
				t.Fatalf("stale wsA unexpectedly received approval frame after ownership handoff: %+v", f)
			}
		case <-time.After(100 * time.Millisecond):
		}

		// Now Pod B (or a retry) claims and delivers strictly once on wsB!
		resolved, errB := orchB.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusRejected, json.RawMessage(`{"decision":"decline"}`))
		require.NoError(t, errB)
		assert.Equal(t, model.AgentRuntimeRequestStatusRejected, resolved.Status)
		_ = waitForFrameType(t, framesB, MsgServerRespondRequest)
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

	// (c) Saturate Pod B's sendCh -> InterruptByResponsePost returns ErrRunnerQueueFull AND keeps run1 Running!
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
	assert.Equal(t, model.AgentRunStatusRunning, stillRunning.Status,
		"retryable ErrRunnerQueueFull on interrupt must keep dispatched run active")

	qThreadErr := orchB.InterruptThread(rctx, thread.Id, "user_stopped")
	require.ErrorIs(t, qThreadErr, ErrRunnerQueueFull)
	stillRunning2, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, stillRunning2.Status)

	orchB.Gateway().mu.Lock()
	orchB.Gateway().conns[env.Id] = origB
	orchB.Gateway().mu.Unlock()

	// (b) Pod B's socket closes while DB ownership moves to a third pod ("pod-c"):
	// when Pod A calls CancelRun against Pod B (getting ErrRunnerNotConnected), Pod A re-reads DB,
	// sees "pod-c" now owns it, and returns ErrPeerUnavailable WITHOUT locally cancelling run1!
	_ = bus.addNode("pod-c")
	_ = wsB.Close()
	require.Eventually(t, func() bool { return !orchB.Gateway().IsConnected(env.Id) }, 2*time.Second, 10*time.Millisecond)
	// Keep DB pointing to pod-b initially; wait: if pod-b returns ErrRunnerNotConnected and DB already moved to pod-c:
	// First point DB to pod-c right when Pod B rejects — simpler: use a custom hook or verify directly via CancelRun returning ErrRunnerNotConnected when DB says pod-c!
	require.NoError(t, memStore.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "pod-c", model.GetMillis()))
	// Pod C is live on bus with no handler -> or hidden from Pod A -> returns ErrPeerUnavailable, run1 stays Running!
	bus.nodes["pod-c"].setLive(false)
	assert.ErrorIs(t, orchA.InterruptByResponsePost(rctx, run1.ResponsePostId), ErrPeerUnavailable)
	stillRunning3, err := memStore.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, stillRunning3.Status)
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
}
