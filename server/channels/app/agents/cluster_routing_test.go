// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

type countingTestProvisioner struct {
	kind              model.AgentProvisionerKind
	wakeCalls         atomic.Int32
	hardRecreateCalls atomic.Int32
	suspendCalls      atomic.Int32
	destroyCalls      atomic.Int32
}

func (p *countingTestProvisioner) Kind() model.AgentProvisionerKind {
	if p.kind == "" {
		return model.AgentProvisionerK8s
	}
	return p.kind
}

func (p *countingTestProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	return nil
}

func (p *countingTestProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment, opts ...WakeOption) error {
	p.wakeCalls.Add(1)
	if resolveWakeOptions(opts).HardRecreate {
		p.hardRecreateCalls.Add(1)
	}
	return nil
}

func (p *countingTestProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	p.suspendCalls.Add(1)
	return nil
}

func (p *countingTestProvisioner) Destroy(_ context.Context, _ *model.AgentEnvironment) error {
	p.destroyCalls.Add(1)
	return nil
}

func (p *countingTestProvisioner) SyncSecrets(_ context.Context, _ *model.AgentEnvironment, _ map[string]string, _ []string) ([]string, error) {
	return nil, nil
}

type twoPodHarness struct {
	t      *testing.T
	rctx   request.CTX
	store  *memHarnessStore
	host   *fakeAppHost
	bus    *fakeClusterBus
	provA  *countingTestProvisioner
	provB  *countingTestProvisioner
	podA   *Orchestrator
	podB   *Orchestrator
	rA     *ClusterRunnerRouter
	rB     *ClusterRunnerRouter
	wsSrvA *httptest.Server
	wsSrvB *httptest.Server
	owner  string
	env    *model.AgentEnvironment
	token  string
	provID string
}

func newTwoPodHarness(t *testing.T, gracePeriod time.Duration) *twoPodHarness {
	t.Helper()
	st := newMemHarnessStore()
	host := newFakeAppHost()
	bus := newFakeClusterBus()
	tA := bus.addNode("pod-a", true)
	tB := bus.addNode("pod-b", true)
	keyFn := func() []byte { return []byte("two-pod-shared-signing-key-32bytes") }
	clusterFn := func() string { return "ha-test" }

	rA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             tA,
		KeyFn:                 keyFn,
		ClusterNameFn:         clusterFn,
		Logger:                host.Logger(),
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 300 * time.Millisecond,
	})
	rB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             tB,
		KeyFn:                 keyFn,
		ClusterNameFn:         clusterFn,
		Logger:                host.Logger(),
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 300 * time.Millisecond,
	})
	sharedSigner := newEphemeralScopedTokenSigner(DefaultScopedRunTokenTTL)
	provA := &countingTestProvisioner{kind: model.AgentProvisionerK8s}
	provB := &countingTestProvisioner{kind: model.AgentProvisionerK8s}

	podA := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		TokenSigner:           sharedSigner,
		Host:                  host,
		Provisioner:           provA,
		RunnerRouter:          rA,
		NodeID:                "pod-a",
		DisconnectGracePeriod: gracePeriod,
		PostCheckpointEvery:   time.Hour, // keep live tokens in memory until explicit finalize
	})
	podB := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		TokenSigner:           sharedSigner,
		Host:                  host,
		Provisioner:           provB,
		RunnerRouter:          rB,
		NodeID:                "pod-b",
		DisconnectGracePeriod: gracePeriod,
		PostCheckpointEvery:   time.Hour,
	})
	rA.BindLocalHandler(podA)
	rB.BindLocalHandler(podB)
	tA.register(ClusterEventAgentRunnerCommand, rA.HandleClusterCommand)
	tA.register(ClusterEventAgentRunnerReply, rA.HandleClusterReply)
	tB.register(ClusterEventAgentRunnerCommand, rB.HandleClusterCommand)
	tB.register(ClusterEventAgentRunnerReply, rB.HandleClusterReply)

	wsSrvA := httptest.NewServer(http.HandlerFunc(podA.Gateway().ServeRunnerWS))
	wsSrvB := httptest.NewServer(http.HandlerFunc(podB.Gateway().ServeRunnerWS))

	t.Cleanup(func() {
		wsSrvA.Close()
		wsSrvB.Close()
		rA.Close()
		rB.Close()
		podA.Shutdown()
		podB.Shutdown()
	})

	owner := model.NewId()
	host.mu.Lock()
	host.users[owner] = &model.User{Id: owner, Username: "alice"}
	host.mu.Unlock()

	rctx := request.EmptyContext(host.Logger())
	env, rawTok, err := podA.EnsureUserEnvironment(rctx, owner)
	require.NoError(t, err)

	return &twoPodHarness{
		t:      t,
		rctx:   rctx,
		store:  st,
		host:   host,
		bus:    bus,
		provA:  provA,
		provB:  provB,
		podA:   podA,
		podB:   podB,
		rA:     rA,
		rB:     rB,
		wsSrvA: wsSrvA,
		wsSrvB: wsSrvB,
		owner:  owner,
		env:    env,
		token:  rawTok,
	}
}

func (h *twoPodHarness) connectRunnerTo(srv *httptest.Server, token string, supportsSteer bool) *websocket.Conn {
	h.t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	hdr := http.Header{
		"Authorization":               []string{"Bearer " + token},
		"X-Bettermost-Environment-Id": []string{h.env.Id},
	}
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(h.t, err)
	if resp != nil {
		_ = resp.Body.Close()
	}
	h.t.Cleanup(func() { _ = conn.Close() })

	authNotReq := false
	helloPayload, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID: h.env.Id,
		RunnerVersion: "1.0.0",
		WorkspaceRoot: "/workspace",
		Providers: []*model.AgentProviderInstance{
			{
				Id:          model.NewId(),
				DriverKind:  model.AgentDriverCodex,
				InstanceKey: "default",
				DisplayName: "Codex",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
				Capabilities: model.ProviderCapabilities{
					SupportsSteer:     supportsSteer,
					SupportsInterrupt: true,
					SupportsApprovals: true,
					AuthRequired:      &authNotReq,
					AuthMethods:       []model.ProviderAuthMethod{model.ProviderAuthMethodBrowserCallback, model.ProviderAuthMethodDeviceCode},
					RuntimeModes:      []model.AgentRuntimeMode{model.AgentRuntimeModeApprovalRequired, model.AgentRuntimeModeFullAccess},
				},
				Models: []model.AgentProviderModel{{ID: "gpt-5", DisplayName: "GPT-5", IsDefault: true}},
			},
		},
	})
	require.NoError(h.t, err)
	require.NoError(h.t, conn.WriteJSON(Envelope{
		Type:    MsgRunnerHello,
		ID:      model.NewId(),
		Payload: helloPayload,
	}))
	ack := readRunnerEnvelope(h.t, conn)
	require.Equal(h.t, MsgServerAck, ack.Type)

	providers, err := h.store.ListProviderInstancesByEnv(h.rctx, h.env.Id)
	require.NoError(h.t, err)
	require.NotEmpty(h.t, providers)
	h.provID = providers[0].Id
	return conn
}

func readRunnerEnvelope(t *testing.T, conn *websocket.Conn) Envelope {
	t.Helper()
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))
	var env Envelope
	require.NoError(t, conn.ReadJSON(&env))
	return env
}

func sendRunnerEvent(t *testing.T, conn *websocket.Conn, seq int64, evt RunnerEventPayload) {
	t.Helper()
	raw, err := json.Marshal(evt)
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		Type:    MsgRunnerEvent,
		ID:      model.NewId(),
		Seq:     seq,
		Payload: raw,
	}))
	ack := readRunnerEnvelope(t, conn)
	require.Equal(t, MsgServerAck, ack.Type)
}

func TestClusterRouting_CrossPodStartTurnStreamSnapshotAndComplete(t *testing.T) {
	h := newTwoPodHarness(t, 5*time.Second)
	connA := h.connectRunnerTo(h.wsSrvA, h.token, true)

	// Create thread on Pod B (non-owning pod) without initial prompt, then StartTurn on Pod B.
	th, _, err := h.podB.CreateThread(h.rctx, h.owner, CreateThreadRequest{
		Title:      "cross-pod turn",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run, err := h.podB.StartTurn(h.rctx, th.Id, StartTurnRequest{Prompt: "hello across pods"})
	require.NoError(t, err)
	require.NotNil(t, run)

	// Runner connected on Pod A receives server.start_turn.
	cmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerStartTurn, cmd.Type)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmd.Payload, &startPayload))
	require.Equal(t, run.Id, startPayload.RunID)
	require.Equal(t, "hello across pods", startPayload.Prompt)

	// Runner streams partial tokens on Pod A (kept in Pod A's Projector memory because checkpoint is 1h).
	sendRunnerEvent(t, connA, 1, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunStarted})
	d1, _ := json.Marshal(TextDeltaData{Delta: "Hello live "})
	d2, _ := json.Marshal(TextDeltaData{Delta: "from Pod A!"})
	sendRunnerEvent(t, connA, 2, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventTextDelta, Data: d1})
	sendRunnerEvent(t, connA, 3, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventTextDelta, Data: d2})

	// Pod B reads live stream snapshot via bounded cross-pod RPC.
	snap, ok := h.podB.GetRunStreamSnapshotWithContext(h.rctx, run.Id)
	require.True(t, ok)
	require.NotNil(t, snap)
	require.Equal(t, "Hello live from Pod A!", snap.FullText)
	require.True(t, snap.IsStreaming)

	// Pod B GetConversation overlays live text from Pod A.
	conv, err := h.podB.GetConversation(h.rctx, th.Id)
	require.NoError(t, err)
	require.NotEmpty(t, conv.Turns)
	foundLive := false
	for _, turn := range conv.Turns {
		for _, blk := range turn.Content {
			if strings.Contains(blk.Text, "Hello live from Pod A!") {
				foundLive = true
				break
			}
		}
	}
	require.True(t, foundLive, "GetConversation on Pod B should overlay live stream text from Pod A")

	// Complete run on Pod A.
	sendRunnerEvent(t, connA, 4, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunCompleted})
	gotRun, err := h.store.GetRun(h.rctx, run.Id)
	require.NoError(t, err)
	require.Equal(t, model.AgentRunStatusCompleted, gotRun.Status)
}

func TestClusterRouting_CrossPodApprovalSteerInterruptArchiveAndProbe(t *testing.T) {
	h := newTwoPodHarness(t, 5*time.Second)
	connA := h.connectRunnerTo(h.wsSrvA, h.token, true)

	// Peer-aware WakeEnvironment on Pod B does NOT call provisioner.Wake while Pod A is Ready.
	env, err := h.podB.WakeEnvironment(h.rctx, h.owner)
	require.NoError(t, err)
	require.Equal(t, model.AgentEnvStatusReady, env.Status)
	require.Equal(t, int32(0), h.provB.wakeCalls.Load())

	// ProbeProviders on Pod B forwards to Pod A.
	require.NoError(t, h.podB.ProbeProviders(h.rctx, h.owner, []string{"codex"}))
	probeCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerProbeProviders, probeCmd.Type)

	th, _, err := h.podB.CreateThread(h.rctx, h.owner, CreateThreadRequest{
		Title:       "approval-and-controls",
		DriverKind:  model.AgentDriverCodex,
		RuntimeMode: model.AgentRuntimeModeApprovalRequired,
	})
	require.NoError(t, err)

	run, err := h.podB.StartTurn(h.rctx, th.Id, StartTurnRequest{Prompt: "run command"})
	require.NoError(t, err)
	_ = readRunnerEnvelope(t, connA) // server.start_turn

	sendRunnerEvent(t, connA, 1, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunStarted})
	reqData, _ := json.Marshal(RequestOpenedData{
		NativeRequestID: "native-req-1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"tool":"bash","command":"ls"}`),
	})
	sendRunnerEvent(t, connA, 2, RunnerEventPayload{
		RunID:    run.Id,
		ThreadID: th.Id,
		Kind:     EventRequestOpened,
		Data:     reqData,
	})

	reqs, err := h.store.ListRequestsByRun(h.rctx, run.Id)
	require.NoError(t, err)
	require.Len(t, reqs, 1)

	// RespondRuntimeRequest on Pod B forwards single-hop to Pod A -> runner gets server.respond_request.
	respErrCh := make(chan error, 1)
	go func() {
		_, rErr := h.podB.RespondRuntimeRequest(h.rctx, reqs[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"accept"}`))
		respErrCh <- rErr
	}()
	respondCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerRespondRequest, respondCmd.Type)
	require.NoError(t, <-respErrCh)

	gotReq, err := h.store.GetRuntimeRequest(h.rctx, reqs[0].Id)
	require.NoError(t, err)
	require.Equal(t, model.AgentRuntimeRequestStatusApproved, gotReq.Status)

	// SteerThread on Pod B forwards single-hop to Pod A -> runner gets server.steer_turn.
	require.NoError(t, h.podB.SteerThread(h.rctx, th.Id, "actually list /tmp"))
	steerCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerSteerTurn, steerCmd.Type)

	// InterruptByResponsePost on Pod B forwards single-hop to Pod A -> runner gets server.interrupt_turn.
	require.NoError(t, h.podB.InterruptByResponsePost(h.rctx, run.ResponsePostId))
	intCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerInterruptTurn, intCmd.Type)

	// ArchiveThread on Pod B forwards single-hop to Pod A -> unloads thread and marks archived.
	archived, err := h.podB.ArchiveThread(h.rctx, th.Id)
	require.NoError(t, err)
	require.NotZero(t, archived.ArchivedAt)
}

func TestClusterRouting_CrossPodProviderAuthAndRollingUpgradeSafety(t *testing.T) {
	h := newTwoPodHarness(t, 5*time.Second)
	connA := h.connectRunnerTo(h.wsSrvA, h.token, false)

	// StartProviderAuth on Pod B forwards to Pod A -> runner receives server.provider_auth_start.
	sessionID := model.NewId()
	startDone := make(chan *ProviderAuthAttemptView, 1)
	startErr := make(chan error, 1)
	go func() {
		v, err := h.podB.StartProviderAuth(h.rctx, h.owner, sessionID, h.provID, StartProviderAuthRequest{
			Method: model.ProviderAuthMethodBrowserCallback,
		})
		startDone <- v
		startErr <- err
	}()
	authCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerProviderAuthStart, authCmd.Type)
	require.NoError(t, <-startErr)
	view := <-startDone
	require.NotNil(t, view)

	// Runner reports challenge progress to Pod A.
	progPayload, err := json.Marshal(RunnerProviderAuthProgressPayload{
		AttemptID:      view.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validCodexTestAuthorizeURL,
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, connA.WriteJSON(Envelope{
		Type:    MsgRunnerProviderAuthProgress,
		ID:      model.NewId(),
		Payload: progPayload,
	}))
	require.Eventually(t, func() bool {
		v, gErr := h.podB.GetProviderAuthAttempt(h.rctx, h.owner, sessionID, h.provID, view.AttemptID)
		return gErr == nil && v != nil && v.State == "awaiting_callback"
	}, 2*time.Second, 20*time.Millisecond)

	// SubmitProviderAuthCallback on Pod B forwards to Pod A.
	submitErrCh := make(chan error, 1)
	go func() {
		_, subErr := h.podB.SubmitProviderAuthCallback(h.rctx, h.owner, sessionID, h.provID, view.AttemptID, SubmitProviderAuthRequest{
			CallbackURL: "http://127.0.0.1:1455/auth/callback?code=xyz",
		})
		submitErrCh <- subErr
	}()
	submitCmd := readRunnerEnvelope(t, connA)
	require.Equal(t, MsgServerProviderAuthSubmit, submitCmd.Type)
	require.NoError(t, <-submitErrCh)

	// Rolling upgrade: if Pod A is a live pre-Slice-1B peer without agent_router_v1 capability,
	// Pod B returns ErrPeerRoutingUnsupported instead of waking or failing over.
	h.bus.mu.Lock()
	h.bus.caps["pod-a"][clusterCapAgentRunnerRouter] = false
	h.bus.mu.Unlock()

	err = h.podB.ProbeProviders(h.rctx, h.owner, []string{"codex"})
	require.ErrorIs(t, err, ErrPeerRoutingUnsupported)
	// Peer-aware WakeEnvironment still sees Pod A is present & Ready, so it does NOT call Wake.
	_, err = h.podB.WakeEnvironment(h.rctx, h.owner)
	require.NoError(t, err)
	require.Equal(t, int32(0), h.provB.wakeCalls.Load())
}

func TestClusterRouting_OwnerEpochFencingOnFailoverAndFencedClose(t *testing.T) {
	h := newTwoPodHarness(t, 120*time.Millisecond)
	connA := h.connectRunnerTo(h.wsSrvA, h.token, false)

	envAfterA, err := h.store.GetEnvironment(h.rctx, h.env.Id)
	require.NoError(t, err)
	require.Equal(t, "pod-a", envAfterA.ConnectedNodeId)
	epochA := envAfterA.OwnerEpoch
	require.GreaterOrEqual(t, epochA, int64(1))

	// Runner disconnects from Pod A (starting Pod A's 120ms grace timer) and reconnects to Pod B.
	require.NoError(t, connA.Close())
	connB := h.connectRunnerTo(h.wsSrvB, h.token, false)
	defer connB.Close()

	envAfterB, err := h.store.GetEnvironment(h.rctx, h.env.Id)
	require.NoError(t, err)
	require.Equal(t, "pod-b", envAfterB.ConnectedNodeId)
	require.Greater(t, envAfterB.OwnerEpoch, epochA)

	// Start a run on Pod B while Pod A's grace timer is about to fire.
	th, _, err := h.podB.CreateThread(h.rctx, h.owner, CreateThreadRequest{
		Title:      "post-failover",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	runB, err := h.podB.StartTurn(h.rctx, th.Id, StartTurnRequest{Prompt: "run on pod B"})
	require.NoError(t, err)
	_ = readRunnerEnvelope(t, connB) // server.start_turn
	sendRunnerEvent(t, connB, 1, RunnerEventPayload{RunID: runB.Id, ThreadID: th.Id, Kind: EventRunStarted})

	// Wait past Pod A's 120ms grace period: Pod A's stale grace expiry MUST be fenced out by ownerEpoch.
	time.Sleep(250 * time.Millisecond)

	gotEnv, err := h.store.GetEnvironment(h.rctx, h.env.Id)
	require.NoError(t, err)
	assert.Equal(t, "pod-b", gotEnv.ConnectedNodeId)
	assert.Equal(t, model.AgentEnvStatusReady, gotEnv.Status)

	gotRun, err := h.store.GetRun(h.rctx, runB.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "Pod A stale grace expiry must never interrupt Pod B run")

	// Delayed CloseEnvironment RPC fenced with old epochA must NOT kill Pod B's newer connection.
	applied, err := h.rA.CloseEnvironment(context.Background(), "pod-b", h.env.Id, true, "stale_suspend", h.env.AuthTokenHash, epochA)
	require.NoError(t, err)
	assert.False(t, applied, "stale ownerEpoch close must be fenced out")
	assert.True(t, h.podB.Gateway().IsConnected(h.env.Id))

	// Valid SuspendEnvironment from Pod A with current epoch DOES close Pod B's runner socket.
	_, err = h.podA.SuspendEnvironment(h.rctx, h.owner, true)
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		return !h.podB.Gateway().IsConnected(h.env.Id)
	}, 2*time.Second, 20*time.Millisecond)
}

func TestClusterRouting_SingleNodeUnchangedWhenRouterNil(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: &countingTestProvisioner{kind: model.AgentProvisionerK8s},
		NodeID:      "solo-node",
	})
	defer orch.Shutdown()

	owner := model.NewId()
	host.mu.Lock()
	host.users[owner] = &model.User{Id: owner, Username: "solo"}
	host.mu.Unlock()
	rctx := request.EmptyContext(host.Logger())
	env, _, err := orch.EnsureUserEnvironment(rctx, owner)
	require.NoError(t, err)

	// Even if DB row mentions another node, single-node mode (RunnerRouter == nil) stays strictly local.
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "ghost-node", model.GetMillis()))
	assert.False(t, orch.isEnvConnected(env))
	err = orch.ProbeProviders(rctx, owner, nil)
	require.ErrorIs(t, err, ErrRunnerNotConnected)
}

func TestClusterRouting_HardeningInvariants(t *testing.T) {
	h := newTwoPodHarness(t, 5*time.Second)
	connA := h.connectRunnerTo(h.wsSrvA, h.token, false)

	// Start a live run on Pod A and stream partial text into Pod A's Projector.
	th, _, err := h.podA.CreateThread(h.rctx, h.owner, CreateThreadRequest{
		Title:      "hardening",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := h.podA.StartTurn(h.rctx, th.Id, StartTurnRequest{Prompt: "live work"})
	require.NoError(t, err)
	_ = readRunnerEnvelope(t, connA)
	sendRunnerEvent(t, connA, 1, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunStarted})
	d1, _ := json.Marshal(TextDeltaData{Delta: "stale text on pod A"})
	sendRunnerEvent(t, connA, 2, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventTextDelta, Data: d1})

	// Confirm Pod A holds the live stream snapshot.
	snapA, ok := h.podA.GetRunStreamSnapshotWithContext(h.rctx, run.Id)
	require.True(t, ok)
	require.Equal(t, "stale text on pod A", snapA.FullText)

	// 1. Discovery lag on Pod B: Pod A is temporarily absent from discovery, yet Postgres names pod-a.
	// InterruptThread / ArchiveThread / DeleteThread MUST return ErrPeerUnavailable and NEVER cancel run.
	h.bus.mu.Lock()
	savedPodA := h.bus.nodes["pod-a"]
	delete(h.bus.nodes, "pod-a")
	h.bus.mu.Unlock()

	require.ErrorIs(t, h.podB.InterruptThread(h.rctx, th.Id, "user_stopped"), ErrPeerUnavailable)
	_, err = h.podB.ArchiveThread(h.rctx, th.Id)
	require.ErrorIs(t, err, ErrPeerUnavailable)
	require.ErrorIs(t, h.podB.DeleteThread(h.rctx, th.Id), ErrPeerUnavailable)

	stillRunning, err := h.store.GetRun(h.rctx, run.Id)
	require.NoError(t, err)
	require.Equal(t, model.AgentRunStatusRunning, stillRunning.Status)

	h.bus.mu.Lock()
	h.bus.nodes["pod-a"] = savedPodA
	h.bus.mu.Unlock()

	// 2. Ownership transfers to Pod B while Pod A still holds its stale connA open.
	// Both forwarded AND direct InterruptThread calls on former owner Pod A MUST consult Postgres:
	// - HandleRemoteInterruptThread rejects with ErrPeerUnavailable (never cancels).
	// - Direct InterruptThread on Pod A routes to Pod B (connB receives server.interrupt_turn).
	connB := h.connectRunnerTo(h.wsSrvB, h.token, false)
	defer connB.Close()

	require.ErrorIs(t, h.podA.HandleRemoteInterruptThread(context.Background(), th.Id, "stale_in_flight"), ErrPeerUnavailable)
	stillRunning, err = h.store.GetRun(h.rctx, run.Id)
	require.NoError(t, err)
	require.Equal(t, model.AgentRunStatusRunning, stillRunning.Status)

	// 2b. Remote snapshot RPC arriving at former owner Pod A MUST NOT serve stale buffer after failover.
	remoteSnap, remoteOK := h.podA.HandleRemoteGetRunStreamSnapshot(run.Id)
	assert.False(t, remoteOK, "HandleRemoteGetRunStreamSnapshot must not serve former owner's stale buffer")
	assert.Nil(t, remoteSnap)

	// 2c. Direct InterruptThread on former owner Pod A forwards to new owner Pod B instead of stale connA.
	interruptErrCh := make(chan error, 1)
	go func() {
		interruptErrCh <- h.podA.InterruptThread(h.rctx, th.Id, "direct_on_former_owner")
	}()
	intCmd := readRunnerEnvelope(t, connB)
	require.Equal(t, MsgServerInterruptTurn, intCmd.Type)
	require.NoError(t, <-interruptErrCh)

	// 3. Stale stream snapshot on former owner Pod A MUST be evicted and NOT served after failover.
	snapAfterFailover, ok := h.podA.GetRunStreamSnapshotWithContext(h.rctx, run.Id)
	assert.False(t, ok, "former owner must not serve stale local snapshot after failover")
	assert.Nil(t, snapAfterFailover)
	_, stillCachedLocally := h.podA.Projector().GetRunStreamSnapshot(run.Id)
	assert.False(t, stillCachedLocally, "stale local stream buffer must be evicted")

	// 3b. A runner.event sent on superseded connA MUST retire connA instead of projecting events.
	dStale, _ := json.Marshal(TextDeltaData{Delta: "must be dropped"})
	stalePayload, _ := json.Marshal(RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventTextDelta, Data: dStale})
	_ = connA.WriteJSON(Envelope{Type: MsgRunnerEvent, ID: model.NewId(), Seq: 3, Payload: stalePayload})
	require.Eventually(t, func() bool {
		return !h.podA.Gateway().IsConnected(h.env.Id)
	}, 2*time.Second, 20*time.Millisecond, "superseded socket must self-retire on next runner.event")
	_ = connA.Close()

	// 4. Token rotation after epoch bump: rotate token from Pod A while runner is on Pod B.
	// RotateEnvironmentToken MUST bump owner_epoch, close Pod B's revoked-token socket,
	// and reject any subsequent ClaimEnvironmentOwnership with the old token hash.
	oldHash := h.env.AuthTokenHash
	envBeforeRotate, err := h.store.GetEnvironment(h.rctx, h.env.Id)
	require.NoError(t, err)
	epochBeforeRotate := envBeforeRotate.OwnerEpoch

	_, newToken, err := h.podA.RotateEnvironmentToken(h.rctx, h.owner)
	require.NoError(t, err)
	require.NotEmpty(t, newToken)

	envAfterRotate, err := h.store.GetEnvironment(h.rctx, h.env.Id)
	require.NoError(t, err)
	assert.Greater(t, envAfterRotate.OwnerEpoch, epochBeforeRotate, "token rotation must bump owner_epoch")
	require.Eventually(t, func() bool {
		return !h.podB.Gateway().IsConnected(h.env.Id)
	}, 2*time.Second, 20*time.Millisecond, "revoked old-token socket on Pod B must be closed")

	// Old token hash claim must be rejected by ClaimEnvironmentOwnership.
	_, err = h.store.ClaimEnvironmentOwnership(h.rctx, h.env.Id, "pod-a", oldHash, model.AgentEnvStatusReady, model.GetMillis())
	require.Error(t, err, "claim with revoked token hash must fail")
	assert.True(t, isStoreNotFound(err))
}

func TestOrchestrator_WakeEnvironmentHardRecreate(t *testing.T) {
	h := newTwoPodHarness(t, 5*time.Second)
	connB := h.connectRunnerTo(h.wsSrvB, h.token, true)

	// Normal wake on a ready+connected environment is a no-op (no provisioner Wake).
	got, err := h.podA.WakeEnvironment(h.rctx, h.owner)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, got.Status)
	assert.Equal(t, int32(0), h.provA.wakeCalls.Load())

	// Active run blocks hard_recreate with ErrActiveRunsExist.
	th, _, err := h.podA.CreateThread(h.rctx, h.owner, CreateThreadRequest{
		Title:      "busy",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := h.podA.StartTurn(h.rctx, th.Id, StartTurnRequest{Prompt: "working"})
	require.NoError(t, err)
	cmd := readRunnerEnvelope(t, connB)
	require.Equal(t, MsgServerStartTurn, cmd.Type)
	sendRunnerEvent(t, connB, 1, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunStarted})

	_, err = h.podA.WakeEnvironmentWithOptions(h.rctx, h.owner, true)
	require.ErrorIs(t, err, ErrActiveRunsExist)
	assert.Equal(t, int32(0), h.provA.hardRecreateCalls.Load())

	// Finish the active run -> hard_recreate succeeds, closes the live runner socket, and calls Wake(WithHardRecreate()).
	sendRunnerEvent(t, connB, 2, RunnerEventPayload{RunID: run.Id, ThreadID: th.Id, Kind: EventRunCompleted})

	recreated, err := h.podA.WakeEnvironmentWithOptions(h.rctx, h.owner, true)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusWaking, recreated.Status)
	assert.Empty(t, recreated.ConnectedNodeId)
	assert.Equal(t, int32(1), h.provA.hardRecreateCalls.Load())
	require.Eventually(t, func() bool {
		return !h.podB.Gateway().IsConnected(h.env.Id)
	}, 2*time.Second, 20*time.Millisecond, "hard_recreate must close existing runner socket")
}
