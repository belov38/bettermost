// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
)

// inMemoryClusterBus simulates multi-node point-to-point ClusterInterface messaging in unit tests
// and captures raw wire ClusterMessages for confidentiality assertions.
type inMemoryClusterBus struct {
	mu             sync.RWMutex
	nodes          map[string]*inMemoryClusterNode
	captured       []*model.ClusterMessage
	dropNext       bool
	dropNextReply  bool
	onReplyDropped func()
}

func newInMemoryClusterBus() *inMemoryClusterBus {
	return &inMemoryClusterBus{
		nodes: make(map[string]*inMemoryClusterNode),
	}
}

type inMemoryClusterNode struct {
	bus      *inMemoryClusterBus
	nodeID   string
	live     atomic.Bool
	legacy   atomic.Bool
	handlers map[model.ClusterEvent]func(*model.ClusterMessage)
	mu       sync.RWMutex
	hidden   map[string]bool
}

func (b *inMemoryClusterBus) addNode(nodeID string) *inMemoryClusterNode {
	n := &inMemoryClusterNode{
		bus:      b,
		nodeID:   nodeID,
		handlers: make(map[model.ClusterEvent]func(*model.ClusterMessage)),
	}
	n.live.Store(true)
	b.mu.Lock()
	b.nodes[nodeID] = n
	b.mu.Unlock()
	return n
}

func (b *inMemoryClusterBus) snapshotCaptured() []*model.ClusterMessage {
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := make([]*model.ClusterMessage, len(b.captured))
	copy(out, b.captured)
	return out
}

func (n *inMemoryClusterNode) setLive(v bool) {
	n.live.Store(v)
}

func (n *inMemoryClusterNode) setLegacy(v bool) {
	n.legacy.Store(v)
}

func (n *inMemoryClusterNode) setPeerHidden(peerID string, hidden bool) {
	n.mu.Lock()
	if n.hidden == nil {
		n.hidden = make(map[string]bool)
	}
	if hidden {
		n.hidden[peerID] = true
	} else {
		delete(n.hidden, peerID)
	}
	n.mu.Unlock()
}

func (n *inMemoryClusterNode) isPeerHidden(peerID string) bool {
	n.mu.RLock()
	h := n.hidden[peerID]
	n.mu.RUnlock()
	return h
}

func (n *inMemoryClusterNode) HasLivePeer(nodeID string) bool {
	if nodeID == "" || nodeID == n.nodeID || n.isPeerHidden(nodeID) {
		return false
	}
	n.bus.mu.RLock()
	peer := n.bus.nodes[nodeID]
	n.bus.mu.RUnlock()
	return peer != nil && peer.live.Load()
}

func (n *inMemoryClusterNode) PeerSupportsCapability(nodeID, capName string) bool {
	if !n.HasLivePeer(nodeID) {
		return false
	}
	n.bus.mu.RLock()
	peer := n.bus.nodes[nodeID]
	n.bus.mu.RUnlock()
	if peer == nil || !peer.live.Load() {
		return false
	}
	if peer.legacy.Load() && (capName == clusterCapAgentRunnerRouter || capName == "p2p_enc") {
		return false
	}
	return true
}

func (n *inMemoryClusterNode) register(event model.ClusterEvent, h func(*model.ClusterMessage)) {
	n.mu.Lock()
	n.handlers[event] = h
	n.mu.Unlock()
}

func (n *inMemoryClusterNode) GetClusterId() string { return n.nodeID }

func (n *inMemoryClusterNode) GetClusterInfos() ([]*model.ClusterInfo, error) {
	n.bus.mu.RLock()
	defer n.bus.mu.RUnlock()
	infos := make([]*model.ClusterInfo, 0, len(n.bus.nodes))
	for _, peer := range n.bus.nodes {
		if peer.live.Load() && !n.isPeerHidden(peer.nodeID) {
			infos = append(infos, &model.ClusterInfo{
				Id:        peer.nodeID,
				IPAddress: "10.0.0.1",
			})
		}
	}
	return infos, nil
}

func (n *inMemoryClusterNode) SendClusterMessageToNode(targetNodeID string, msg *model.ClusterMessage) error {
	n.bus.mu.Lock()
	target := n.bus.nodes[targetNodeID]
	cloned := &model.ClusterMessage{
		Event:    msg.Event,
		SendType: msg.SendType,
		Data:     append([]byte(nil), msg.Data...),
	}
	if len(msg.Props) > 0 {
		cloned.Props = make(map[string]string, len(msg.Props))
		maps.Copy(cloned.Props, msg.Props)
	}
	n.bus.captured = append(n.bus.captured, cloned)
	drop := false
	var replyDroppedCb func()
	if n.bus.dropNext {
		drop = true
		n.bus.dropNext = false
	} else if n.bus.dropNextReply && msg.Event == ClusterEventAgentRunnerReply {
		drop = true
		n.bus.dropNextReply = false
		replyDroppedCb = n.bus.onReplyDropped
	}
	n.bus.mu.Unlock()

	if target == nil || !target.live.Load() {
		return fmt.Errorf("target peer %q is offline", targetNodeID)
	}
	if drop {
		if replyDroppedCb != nil {
			replyDroppedCb()
		}
		return nil
	}

	target.mu.RLock()
	h := target.handlers[msg.Event]
	target.mu.RUnlock()
	if h != nil {
		// Deliver asynchronously (mimicking pgcluster fastLaneWorker).
		go h(cloned)
	}
	return nil
}

type fakeLocalRunnerHandler struct {
	startTurnFn          func(ctx context.Context, envID string, payload ServerStartTurnPayload) (uint64, error)
	steerTurnFn          func(ctx context.Context, envID string, payload ServerSteerTurnPayload) error
	respondRequestFn     func(ctx context.Context, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error)
	interruptTurnSyncFn  func(ctx context.Context, envID string, payload ServerInterruptTurnPayload) error
	cancelRunFn          func(ctx context.Context, envID, threadID, runID, reason string, skipDrain bool) error
	startProviderAuthFn  func(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error)
	submitProviderAuthFn func(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error
	cancelProviderAuthFn func(ctx context.Context, envID string, expectedGen uint64, attemptID string) error
	streamSnapshotFn     func(runID string) (*RunStreamSnapshot, bool)

	mu         sync.Mutex
	steers     []ServerSteerTurnPayload
	interrupts []ServerInterruptTurnPayload
	probes     []ServerProbeProvidersPayload
	unloads    []ServerUnloadThreadPayload
	titles     []ServerGenerateTitlePayload
	closes     []struct {
		envID             string
		suspend           bool
		reason            string
		expectedTokenHash string
	}
	asyncNotifyCh chan string
}

func newFakeLocalRunnerHandler() *fakeLocalRunnerHandler {
	return &fakeLocalRunnerHandler{
		asyncNotifyCh: make(chan string, 32),
	}
}

func (f *fakeLocalRunnerHandler) HandleRemoteStartTurn(ctx context.Context, envID string, payload ServerStartTurnPayload) (uint64, error) {
	if f.startTurnFn != nil {
		return f.startTurnFn(ctx, envID, payload)
	}
	return 42, nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteStartTurnWithAdmission(ctx context.Context, envID string, payload ServerStartTurnPayload, _ bool, _ int64) (uint64, error) {
	return f.HandleRemoteStartTurn(ctx, envID, payload)
}

func (f *fakeLocalRunnerHandler) HandleRemoteSteerTurn(ctx context.Context, envID string, payload ServerSteerTurnPayload) error {
	f.mu.Lock()
	f.steers = append(f.steers, payload)
	f.mu.Unlock()
	if f.steerTurnFn != nil {
		return f.steerTurnFn(ctx, envID, payload)
	}
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteRespondRequest(ctx context.Context, envID string, payload ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error) {
	if f.respondRequestFn != nil {
		return f.respondRequestFn(ctx, envID, payload)
	}
	return &model.AgentRuntimeRequest{
		Id:     payload.RequestID,
		RunId:  payload.RunID,
		Status: payload.Status,
	}, nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteInterruptTurnSync(ctx context.Context, envID string, payload ServerInterruptTurnPayload) error {
	if f.interruptTurnSyncFn != nil {
		return f.interruptTurnSyncFn(ctx, envID, payload)
	}
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteCancelRun(ctx context.Context, envID, threadID, runID, reason string, skipDrain bool) error {
	if f.cancelRunFn != nil {
		return f.cancelRunFn(ctx, envID, threadID, runID, reason, skipDrain)
	}
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteStartProviderAuth(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
	if f.startProviderAuthFn != nil {
		return f.startProviderAuthFn(ctx, userID, sessionID, envID, providerID, req)
	}
	return &ProviderAuthAttemptView{AttemptID: "auth_1", State: "starting"}, nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteSubmitProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	if f.submitProviderAuthFn != nil {
		return f.submitProviderAuthFn(ctx, envID, expectedGen, attemptID, callbackURL)
	}
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteCancelProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID string) error {
	if f.cancelProviderAuthFn != nil {
		return f.cancelProviderAuthFn(ctx, envID, expectedGen, attemptID)
	}
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteGetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if f.streamSnapshotFn != nil {
		return f.streamSnapshotFn(runID)
	}
	return nil, false
}

func (f *fakeLocalRunnerHandler) HandleRemoteInterruptTurnAsync(_ string, p ServerInterruptTurnPayload) {
	f.mu.Lock()
	f.interrupts = append(f.interrupts, p)
	f.mu.Unlock()
	f.asyncNotifyCh <- routerOpInterruptTurnAsync
}

func (f *fakeLocalRunnerHandler) HandleRemoteProbeProviders(_ string, p ServerProbeProvidersPayload) {
	f.mu.Lock()
	f.probes = append(f.probes, p)
	f.mu.Unlock()
	f.asyncNotifyCh <- routerOpProbeProviders
}

func (f *fakeLocalRunnerHandler) HandleRemoteUnloadThread(_ string, p ServerUnloadThreadPayload) {
	f.mu.Lock()
	f.unloads = append(f.unloads, p)
	f.mu.Unlock()
	f.asyncNotifyCh <- routerOpUnloadThread
}

func (f *fakeLocalRunnerHandler) HandleRemoteGenerateTitle(_ string, p ServerGenerateTitlePayload) {
	f.mu.Lock()
	f.titles = append(f.titles, p)
	f.mu.Unlock()
	f.asyncNotifyCh <- routerOpGenerateTitle
}

func (f *fakeLocalRunnerHandler) HandleRemoteCloseEnvironment(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string) bool {
	f.mu.Lock()
	f.closes = append(f.closes, struct {
		envID             string
		suspend           bool
		reason            string
		expectedTokenHash string
	}{envID: envID, suspend: intentionalSuspend, reason: cancelReason, expectedTokenHash: expectedTokenHash})
	f.mu.Unlock()
	return true
}

func (f *fakeLocalRunnerHandler) HandleRemoteCloseEnvironmentWithSnapshots(envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, _ int64, _ bool, _ bool, _ []string) (bool, []*DetachedRunSnapshot) {
	return f.HandleRemoteCloseEnvironment(envID, intentionalSuspend, cancelReason, expectedTokenHash), nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteFetchDetachedSnapshots(_ string, _ []string) []*DetachedRunSnapshot {
	return nil
}

func (f *fakeLocalRunnerHandler) HandleRemoteAckDetachedSnapshots(_ string, _ []string) {}

func testRouterKey() []byte {
	sum := sha256.Sum256([]byte("test-runner-router-signing-key-v1"))
	return sum[:]
}

func setupTwoNodeRouters(t *testing.T, handlerA *fakeLocalRunnerHandler) (*inMemoryClusterBus, *inMemoryClusterNode, *inMemoryClusterNode, *ClusterRunnerRouter, *ClusterRunnerRouter) {
	t.Helper()
	bus := newInMemoryClusterBus()
	nodeA := bus.addNode("pod-a")
	nodeB := bus.addNode("pod-b")

	routerA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             nodeA,
		KeyFn:                 testRouterKey,
		ClusterNameFn:         func() string { return "test-ha" },
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	routerA.BindLocalHandler(handlerA)
	nodeA.register(ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	nodeA.register(ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	t.Cleanup(routerA.Close)

	routerB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             nodeB,
		KeyFn:                 testRouterKey,
		ClusterNameFn:         func() string { return "test-ha" },
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 250 * time.Millisecond,
	})
	nodeB.register(ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	nodeB.register(ClusterEventAgentRunnerReply, routerB.HandleClusterReply)
	t.Cleanup(routerB.Close)

	return bus, nodeA, nodeB, routerA, routerB
}

func TestClusterRunnerRouterSyncRPCsAndConfidentiality(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	bus, _, _, _, routerB := setupTwoNodeRouters(t, handlerA)

	const (
		secretPrompt   = "SECRET-USER-PROMPT-42"
		secretToken    = "bmrt_secret_scoped_token_99"
		secretAPIKey   = "sk-ant-super-secret-key-88"
		secretCallback = "http://127.0.0.1:41234/callback?code=SECRET_OAUTH_CODE_77"
		secretStream   = "LIVE-STREAM-SENSITIVE-OUTPUT-66"
	)

	handlerA.startTurnFn = func(_ context.Context, envID string, p ServerStartTurnPayload) (uint64, error) {
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, secretPrompt, p.Prompt)
		assert.Equal(t, secretToken, p.ScopedRunToken)
		return 777, nil
	}
	handlerA.respondRequestFn = func(_ context.Context, envID string, p ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error) {
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, "req_1", p.RequestID)
		return &model.AgentRuntimeRequest{
			Id:     p.RequestID,
			RunId:  p.RunID,
			Status: p.Status,
		}, nil
	}
	handlerA.interruptTurnSyncFn = func(_ context.Context, envID string, p ServerInterruptTurnPayload) error {
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, "run_1", p.RunID)
		return nil
	}
	handlerA.startProviderAuthFn = func(_ context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
		assert.Equal(t, "user_1", userID)
		assert.Equal(t, "sess_1", sessionID)
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, "prov_1", providerID)
		assert.Equal(t, secretAPIKey, req.APIKey)
		return &ProviderAuthAttemptView{
			AttemptID:          "auth_xyz",
			ProviderInstanceID: providerID,
			State:              "starting",
		}, nil
	}
	handlerA.submitProviderAuthFn = func(_ context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error {
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, uint64(777), expectedGen)
		assert.Equal(t, "auth_xyz", attemptID)
		assert.Equal(t, secretCallback, callbackURL)
		return nil
	}
	handlerA.cancelProviderAuthFn = func(_ context.Context, envID string, expectedGen uint64, attemptID string) error {
		assert.Equal(t, "env_1", envID)
		assert.Equal(t, uint64(777), expectedGen)
		assert.Equal(t, "auth_xyz", attemptID)
		return nil
	}
	handlerA.streamSnapshotFn = func(runID string) (*RunStreamSnapshot, bool) {
		assert.Equal(t, "run_1", runID)
		return &RunStreamSnapshot{
			RunID:       runID,
			PostID:      "post_1",
			Seq:         12,
			FullText:    secretStream,
			IsStreaming: true,
			Status:      model.AgentRunStatusRunning,
		}, true
	}

	ctx := context.Background()

	gen, err := routerB.StartTurn(ctx, "pod-a", "env_1", ServerStartTurnPayload{
		RunID:          "run_1",
		ThreadID:       "th_1",
		Prompt:         secretPrompt,
		ScopedRunToken: secretToken,
	})
	require.NoError(t, err)
	assert.Equal(t, uint64(777), gen)

	committedReq, err := routerB.RespondRequest(ctx, "pod-a", "env_1", ServerRespondRequestPayload{
		RequestID: "req_1",
		RunID:     "run_1",
		Status:    model.AgentRuntimeRequestStatusApproved,
		Response:  json.RawMessage(`{"decision":"accept"}`),
	})
	require.NoError(t, err)
	require.NotNil(t, committedReq)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, committedReq.Status)

	require.NoError(t, routerB.InterruptTurnSync(ctx, "pod-a", "env_1", ServerInterruptTurnPayload{
		RunID:    "run_1",
		ThreadID: "th_1",
		Reason:   "access_revoked",
	}))

	view, err := routerB.StartProviderAuth(ctx, "pod-a", "user_1", "sess_1", "env_1", "prov_1", StartProviderAuthRequest{
		Method: model.ProviderAuthMethodAPIKey,
		APIKey: secretAPIKey,
	})
	require.NoError(t, err)
	require.NotNil(t, view)
	assert.Equal(t, "auth_xyz", view.AttemptID)

	require.NoError(t, routerB.SubmitProviderAuth(ctx, "pod-a", "env_1", 777, "auth_xyz", secretCallback))
	require.NoError(t, routerB.CancelProviderAuth(ctx, "pod-a", "env_1", 777, "auth_xyz"))

	snap, found, err := routerB.GetRunStreamSnapshot(ctx, "pod-a", "run_1")
	require.NoError(t, err)
	require.True(t, found)
	require.NotNil(t, snap)
	assert.Equal(t, secretStream, snap.FullText)
	assert.Equal(t, int64(12), snap.Seq)

	// Confidentiality invariant: zero plaintext secrets in captured ClusterMessage.Data or Props.
	captured := bus.snapshotCaptured()
	require.NotEmpty(t, captured)
	for _, msg := range captured {
		assert.Empty(t, msg.Props, "ClusterMessage.Props must stay empty to avoid plaintext metadata leakage")
		for _, secret := range []string{secretPrompt, secretToken, secretAPIKey, secretCallback, secretStream} {
			assert.False(t, bytes.Contains(msg.Data, []byte(secret)), "wire payload must never contain plaintext secret %q", secret)
		}
	}
}

func TestClusterRunnerRouterPreservesTypedErrors(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	_, _, _, _, routerB := setupTwoNodeRouters(t, handlerA)

	cases := []struct {
		name string
		err  error
	}{
		{"ErrRunnerNotConnected", ErrRunnerNotConnected},
		{"ErrRunnerConnChanged", ErrRunnerConnChanged},
		{"ErrRunnerQueueFull", ErrRunnerQueueFull},
		{"ErrRunnerWriteTimeout", ErrRunnerWriteTimeout},
		{"ErrProviderAuthNotFound", ErrProviderAuthNotFound},
		{"ErrProviderAuthBusy", ErrProviderAuthBusy},
		{"ErrProviderAuthUnsupported", ErrProviderAuthUnsupported},
		{"ErrProviderAuthDisabled", ErrProviderAuthDisabled},
		{"ErrProviderAuthInvalidReq", ErrProviderAuthInvalidReq},
		{"ErrProviderAuthSessionEnd", ErrProviderAuthSessionEnd},
		{"ErrProviderAuthCancelFailed", ErrProviderAuthCancelFailed},
		{"ErrProviderAuthNodeMismatch", ErrProviderAuthNodeMismatch},
		{"ErrNoActiveRun", ErrNoActiveRun},
		{"ErrPeerUnavailable", ErrPeerUnavailable},
		{"ErrPeerRoutingUnsupported", ErrPeerRoutingUnsupported},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			handlerA.startTurnFn = func(_ context.Context, _ string, _ ServerStartTurnPayload) (uint64, error) {
				return 0, fmt.Errorf("wrapped: %w", tc.err)
			}
			_, got := routerB.StartTurn(context.Background(), "pod-a", "env_1", ServerStartTurnPayload{RunID: "r1"})
			require.Error(t, got)
			assert.True(t, errors.Is(got, tc.err), "expected errors.Is(%v, %v)", got, tc.err)
		})
	}
}

func TestClusterRunnerRouterFireAndForgetAndSyncSteerCloseCommands(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	_, _, _, _, routerB := setupTwoNodeRouters(t, handlerA)

	ctx := context.Background()
	require.NoError(t, routerB.SteerTurn(ctx, "pod-a", "env_1", ServerSteerTurnPayload{RunID: "r1", ThreadID: "t1", Message: "focus on tests"}))
	require.NoError(t, routerB.InterruptTurnAsync("pod-a", "env_1", ServerInterruptTurnPayload{RunID: "r1", ThreadID: "t1", Reason: "user_stopped"}))
	require.NoError(t, routerB.ProbeProviders("pod-a", "env_1", ServerProbeProvidersPayload{Drivers: []string{"codex"}}))
	require.NoError(t, routerB.UnloadThread("pod-a", "env_1", ServerUnloadThreadPayload{ThreadID: "t1", DriverKind: model.AgentDriverCodex}))
	require.NoError(t, routerB.GenerateTitle("pod-a", "env_1", ServerGenerateTitlePayload{ThreadID: "t1", PromptExcerpt: "hello"}))
	applied, closeErr := routerB.CloseEnvironment(ctx, "pod-a", "env_1", true, "environment_suspended", "tokhash_old", 100)
	require.NoError(t, closeErr)
	assert.True(t, applied)

	received := make(map[string]bool)
	for range 4 {
		select {
		case op := <-handlerA.asyncNotifyCh:
			received[op] = true
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for async commands; received so far: %v", received)
		}
	}

	handlerA.mu.Lock()
	require.Len(t, handlerA.steers, 1)
	assert.Equal(t, "focus on tests", handlerA.steers[0].Message)
	require.Len(t, handlerA.interrupts, 1)
	assert.Equal(t, "user_stopped", handlerA.interrupts[0].Reason)
	require.Len(t, handlerA.probes, 1)
	assert.Equal(t, []string{"codex"}, handlerA.probes[0].Drivers)
	require.Len(t, handlerA.unloads, 1)
	assert.Equal(t, "t1", handlerA.unloads[0].ThreadID)
	require.Len(t, handlerA.titles, 1)
	assert.Equal(t, "hello", handlerA.titles[0].PromptExcerpt)
	require.Len(t, handlerA.closes, 1)
	assert.Equal(t, "env_1", handlerA.closes[0].envID)
	assert.True(t, handlerA.closes[0].suspend)
	assert.Equal(t, "environment_suspended", handlerA.closes[0].reason)
	assert.Equal(t, "tokhash_old", handlerA.closes[0].expectedTokenHash)
	handlerA.mu.Unlock()

	// Sync SteerTurn propagates ErrRunnerQueueFull back to the caller.
	handlerA.steerTurnFn = func(_ context.Context, _ string, _ ServerSteerTurnPayload) error {
		return ErrRunnerQueueFull
	}
	err := routerB.SteerTurn(ctx, "pod-a", "env_1", ServerSteerTurnPayload{RunID: "r1", Message: "queue full"})
	assert.ErrorIs(t, err, ErrRunnerQueueFull)
}

func TestClusterRunnerRouterRejectsExpiredCommandBeforeExecution(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	_, _, _, routerA, routerB := setupTwoNodeRouters(t, handlerA)

	var called atomic.Bool
	handlerA.respondRequestFn = func(_ context.Context, _ string, _ ServerRespondRequestPayload) (*model.AgentRuntimeRequest, error) {
		called.Store(true)
		return nil, nil
	}

	expiredCmd := runnerClusterCommandWire{
		Version:        runnerRouterWireVersion,
		ReqID:          "req_expired_1",
		SourceNodeID:   "pod-b",
		Op:             routerOpRespondRequest,
		EnvID:          "env_1",
		TimeoutMS:      5000,
		DeadlineUnixMS: time.Now().Add(-100 * time.Millisecond).UnixMilli(),
		Payload:        json.RawMessage(`{"request_id":"req_1"}`),
	}
	ct, err := routerB.sealEnvelope(ClusterEventAgentRunnerCommand, "pod-a", &expiredCmd)
	require.NoError(t, err)
	routerA.HandleClusterCommand(&model.ClusterMessage{
		Event: ClusterEventAgentRunnerCommand,
		Data:  ct,
	})
	time.Sleep(100 * time.Millisecond)
	assert.False(t, called.Load(), "command already past DeadlineUnixMS must be rejected before executing handler")
}

func TestClusterRunnerRouterDeadPeerTimeoutFailClosedAndTampering(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	bus, nodeA, nodeB, routerA, routerB := setupTwoNodeRouters(t, handlerA)

	// 1. Dead/unknown peer returns ErrPeerUnavailable immediately without timeout wait
	// (distinct from owner-confirmed ErrRunnerNotConnected so callers do not terminalize live peer state).
	assert.True(t, routerB.IsPeerLive("pod-a"))
	assert.False(t, routerB.IsPeerLive("pod-b")) // self is not a remote peer
	assert.False(t, routerB.IsPeerLive("pod-unknown"))

	start := time.Now()
	_, err := routerB.StartTurn(context.Background(), "pod-unknown", "env_1", ServerStartTurnPayload{RunID: "r1"})
	assert.ErrorIs(t, err, ErrPeerUnavailable)
	assert.Less(t, time.Since(start), 200*time.Millisecond)

	// 2. Bounded timeout when live peer drops message (stream snapshot respects 250ms timeout).
	bus.mu.Lock()
	bus.dropNext = true
	bus.mu.Unlock()
	start = time.Now()
	_, found, err := routerB.GetRunStreamSnapshot(context.Background(), "pod-a", "run_timeout")
	assert.False(t, found)
	assert.ErrorIs(t, err, ErrRunnerWriteTimeout)
	assert.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Less(t, time.Since(start), time.Second)

	// 3. Peer goes offline -> immediately ErrPeerUnavailable.
	nodeA.setLive(false)
	assert.False(t, routerB.IsPeerLive("pod-a"))
	err = routerB.SubmitProviderAuth(context.Background(), "pod-a", "env_1", 1, "auth_1", "http://127.0.0.1:9/cb")
	assert.ErrorIs(t, err, ErrPeerUnavailable)
	nodeA.setLive(true)

	// 4. Fail closed when encryption key is unavailable.
	noKeyRouter := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: nodeB,
		KeyFn:     func() []byte { return nil },
	})
	t.Cleanup(noKeyRouter.Close)
	_, err = noKeyRouter.StartTurn(context.Background(), "pod-a", "env_1", ServerStartTurnPayload{RunID: "r1"})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "encryption key")

	// 5. Tampered ciphertext or cross-node replay is rejected cleanly without invoking handler.
	var called atomic.Bool
	handlerA.startTurnFn = func(_ context.Context, _ string, _ ServerStartTurnPayload) (uint64, error) {
		called.Store(true)
		return 1, nil
	}
	// Encrypt for wrong target node ("pod-c") and deliver to routerA ("pod-a").
	ctWrongTarget, err := routerB.sealEnvelope(ClusterEventAgentRunnerCommand, "pod-c", &runnerClusterCommandWire{
		Version:      runnerRouterWireVersion,
		ReqID:        "req_spoof",
		SourceNodeID: "pod-b",
		Op:           routerOpStartTurn,
		EnvID:        "env_1",
	})
	require.NoError(t, err)
	routerA.HandleClusterCommand(&model.ClusterMessage{
		Event: ClusterEventAgentRunnerCommand,
		Data:  ctWrongTarget,
	})
	time.Sleep(100 * time.Millisecond)
	assert.False(t, called.Load(), "envelope sealed for another target node must be rejected by GCM AAD")
}

func TestClusterRunnerRouterInboundConcurrencyIsolation(t *testing.T) {
	handlerA := newFakeLocalRunnerHandler()
	_, _, _, _, routerB := setupTwoNodeRouters(t, handlerA)

	unblock := make(chan struct{})
	slowStarted := make(chan struct{})

	handlerA.startTurnFn = func(ctx context.Context, _ string, p ServerStartTurnPayload) (uint64, error) {
		if p.RunID == "slow" {
			close(slowStarted)
			select {
			case <-unblock:
				return 1, nil
			case <-ctx.Done():
				return 0, ctx.Err()
			}
		}
		return 2, nil
	}

	slowDone := make(chan error, 1)
	go func() {
		_, err := routerB.StartTurn(context.Background(), "pod-a", "env_1", ServerStartTurnPayload{RunID: "slow"})
		slowDone <- err
	}()

	<-slowStarted

	// While "slow" is blocked on Pod A, a concurrent fast RPC must complete immediately.
	gen, err := routerB.StartTurn(context.Background(), "pod-a", "env_1", ServerStartTurnPayload{RunID: "fast"})
	require.NoError(t, err)
	assert.Equal(t, uint64(2), gen)

	close(unblock)
	require.NoError(t, <-slowDone)
}
