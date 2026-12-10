// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type fakeClusterBus struct {
	mu       sync.RWMutex
	nodes    map[string]*fakeClusterTransport
	caps     map[string]map[string]bool
	lastSent []*model.ClusterMessage
	dropNext bool
}

func newFakeClusterBus() *fakeClusterBus {
	return &fakeClusterBus{
		nodes: make(map[string]*fakeClusterTransport),
		caps:  make(map[string]map[string]bool),
	}
}

func (b *fakeClusterBus) addNode(id string, supportsRouter bool) *fakeClusterTransport {
	b.mu.Lock()
	defer b.mu.Unlock()
	t := &fakeClusterTransport{
		bus:    b,
		nodeID: id,
		ip:     "10.0.0.1",
	}
	b.nodes[id] = t
	b.caps[id] = map[string]bool{clusterCapAgentRunnerRouter: supportsRouter}
	return t
}

type fakeClusterTransport struct {
	bus      *fakeClusterBus
	nodeID   string
	ip       string
	mu       sync.RWMutex
	handlers map[model.ClusterEvent]func(*model.ClusterMessage)
}

func (t *fakeClusterTransport) register(ev model.ClusterEvent, h func(*model.ClusterMessage)) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.handlers == nil {
		t.handlers = make(map[model.ClusterEvent]func(*model.ClusterMessage))
	}
	t.handlers[ev] = h
}

func (t *fakeClusterTransport) GetClusterId() string { return t.nodeID }

func (t *fakeClusterTransport) GetClusterInfos() ([]*model.ClusterInfo, error) {
	t.bus.mu.RLock()
	defer t.bus.mu.RUnlock()
	out := make([]*model.ClusterInfo, 0, len(t.bus.nodes))
	for id, n := range t.bus.nodes {
		out = append(out, &model.ClusterInfo{Id: id, IPAddress: n.ip})
	}
	return out, nil
}

func (t *fakeClusterTransport) HasLivePeer(nodeID string) bool {
	if nodeID == "" || nodeID == t.nodeID {
		return false
	}
	t.bus.mu.RLock()
	defer t.bus.mu.RUnlock()
	n, ok := t.bus.nodes[nodeID]
	return ok && n.ip != ""
}

func (t *fakeClusterTransport) PeerSupportsCapability(nodeID, capability string) bool {
	if !t.HasLivePeer(nodeID) {
		return false
	}
	t.bus.mu.RLock()
	defer t.bus.mu.RUnlock()
	return t.bus.caps[nodeID][capability]
}

func (t *fakeClusterTransport) SendClusterMessageToNode(nodeID string, msg *model.ClusterMessage) error {
	return t.SendClusterMessageToNodeContext(context.Background(), nodeID, msg)
}

func (t *fakeClusterTransport) SendClusterMessageToNodeContext(ctx context.Context, nodeID string, msg *model.ClusterMessage) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	t.bus.mu.Lock()
	cp := *msg
	cp.Data = append([]byte(nil), msg.Data...)
	t.bus.lastSent = append(t.bus.lastSent, &cp)
	if t.bus.dropNext {
		t.bus.dropNext = false
		t.bus.mu.Unlock()
		return nil
	}
	target := t.bus.nodes[nodeID]
	t.bus.mu.Unlock()
	if target == nil {
		return ErrPeerUnavailable
	}
	target.mu.RLock()
	h := target.handlers[msg.Event]
	target.mu.RUnlock()
	if h != nil {
		go h(&cp)
	}
	return nil
}

type stubLocalHandler struct {
	startTurnFn       func(ctx context.Context, threadID string, req StartTurnRequest) (*model.AgentRun, error)
	respondReqFn      func(ctx context.Context, reqID string, status model.AgentRuntimeRequestStatus, response json.RawMessage) (*model.AgentRuntimeRequest, error)
	interruptThreadFn func(ctx context.Context, threadID, reason string) error
	interruptByPostFn func(ctx context.Context, responsePostID string) error
	steerThreadFn     func(ctx context.Context, threadID, message string) error
	archiveThreadFn   func(ctx context.Context, threadID string) (*model.AgentThread, error)
	deleteThreadFn    func(ctx context.Context, threadID string) error
	probeProvidersFn  func(ctx context.Context, envID string, drivers []string) error
	closeEnvFn        func(ctx context.Context, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxOwnerEpoch int64) bool
	startAuthFn       func(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error)
	submitAuthFn      func(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error
	cancelAuthFn      func(ctx context.Context, envID string, expectedGen uint64, attemptID string) error
	streamSnapFn      func(runID string) (*RunStreamSnapshot, bool)
}

func (s *stubLocalHandler) HandleRemoteStartTurn(ctx context.Context, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
	if s.startTurnFn != nil {
		return s.startTurnFn(ctx, threadID, req)
	}
	return &model.AgentRun{Id: "run1", AgentThreadId: threadID}, nil
}

func (s *stubLocalHandler) HandleRemoteRespondRuntimeRequest(ctx context.Context, reqID string, status model.AgentRuntimeRequestStatus, response json.RawMessage) (*model.AgentRuntimeRequest, error) {
	if s.respondReqFn != nil {
		return s.respondReqFn(ctx, reqID, status, response)
	}
	return &model.AgentRuntimeRequest{Id: reqID, Status: status, Response: response}, nil
}

func (s *stubLocalHandler) HandleRemoteInterruptThread(ctx context.Context, threadID, reason string) error {
	if s.interruptThreadFn != nil {
		return s.interruptThreadFn(ctx, threadID, reason)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteInterruptByResponsePost(ctx context.Context, responsePostID string) error {
	if s.interruptByPostFn != nil {
		return s.interruptByPostFn(ctx, responsePostID)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteSteerThread(ctx context.Context, threadID, message string) error {
	if s.steerThreadFn != nil {
		return s.steerThreadFn(ctx, threadID, message)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteArchiveThread(ctx context.Context, threadID string) (*model.AgentThread, error) {
	if s.archiveThreadFn != nil {
		return s.archiveThreadFn(ctx, threadID)
	}
	return &model.AgentThread{Id: threadID, ArchivedAt: 123}, nil
}

func (s *stubLocalHandler) HandleRemoteDeleteThread(ctx context.Context, threadID string) error {
	if s.deleteThreadFn != nil {
		return s.deleteThreadFn(ctx, threadID)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteProbeProviders(ctx context.Context, envID string, drivers []string) error {
	if s.probeProvidersFn != nil {
		return s.probeProvidersFn(ctx, envID, drivers)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteCloseEnvironment(ctx context.Context, envID string, intentionalSuspend bool, cancelReason, expectedTokenHash string, expectedMaxOwnerEpoch int64) bool {
	if s.closeEnvFn != nil {
		return s.closeEnvFn(ctx, envID, intentionalSuspend, cancelReason, expectedTokenHash, expectedMaxOwnerEpoch)
	}
	return true
}

func (s *stubLocalHandler) HandleRemoteStartProviderAuth(ctx context.Context, userID, sessionID, envID, providerID string, req StartProviderAuthRequest) (*ProviderAuthAttemptView, error) {
	if s.startAuthFn != nil {
		return s.startAuthFn(ctx, userID, sessionID, envID, providerID, req)
	}
	return &ProviderAuthAttemptView{AttemptID: "att1", State: "pending"}, nil
}

func (s *stubLocalHandler) HandleRemoteSubmitProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	if s.submitAuthFn != nil {
		return s.submitAuthFn(ctx, envID, expectedGen, attemptID, callbackURL)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteCancelProviderAuth(ctx context.Context, envID string, expectedGen uint64, attemptID string) error {
	if s.cancelAuthFn != nil {
		return s.cancelAuthFn(ctx, envID, expectedGen, attemptID)
	}
	return nil
}

func (s *stubLocalHandler) HandleRemoteGetRunStreamSnapshot(runID string) (*RunStreamSnapshot, bool) {
	if s.streamSnapFn != nil {
		return s.streamSnapFn(runID)
	}
	return nil, false
}

func wireTestRouterPair(t *testing.T, key []byte, handlerA LocalRunnerCommandHandler) (*fakeClusterBus, *ClusterRunnerRouter, *ClusterRunnerRouter) {
	t.Helper()
	bus := newFakeClusterBus()
	tA := bus.addNode("node-a", true)
	tB := bus.addNode("node-b", true)
	logger := mlog.CreateConsoleTestLogger(t)

	keyFn := func() []byte { return key }
	clusterFn := func() string { return "test-cluster" }

	rA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             tA,
		KeyFn:                 keyFn,
		ClusterNameFn:         clusterFn,
		Logger:                logger,
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 300 * time.Millisecond,
	})
	rB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             tB,
		KeyFn:                 keyFn,
		ClusterNameFn:         clusterFn,
		Logger:                logger,
		CommandRPCTimeout:     2 * time.Second,
		StreamSnapshotTimeout: 300 * time.Millisecond,
	})
	rA.BindLocalHandler(handlerA)
	tA.register(ClusterEventAgentRunnerCommand, rA.HandleClusterCommand)
	tA.register(ClusterEventAgentRunnerReply, rA.HandleClusterReply)
	tB.register(ClusterEventAgentRunnerCommand, rB.HandleClusterCommand)
	tB.register(ClusterEventAgentRunnerReply, rB.HandleClusterReply)

	t.Cleanup(func() {
		rA.Close()
		rB.Close()
	})
	return bus, rA, rB
}

func TestClusterRunnerRouter_EncryptedRoundTripAndInternalFields(t *testing.T) {
	var capturedReq StartTurnRequest
	var capturedCloseEpoch int64
	var capturedCloseHash string
	handlerA := &stubLocalHandler{
		startTurnFn: func(_ context.Context, threadID string, req StartTurnRequest) (*model.AgentRun, error) {
			capturedReq = req
			return &model.AgentRun{Id: "run-99", AgentThreadId: threadID, Status: model.AgentRunStatusQueued}, nil
		},
		closeEnvFn: func(_ context.Context, _ string, _ bool, _, expectedTokenHash string, expectedMaxOwnerEpoch int64) bool {
			capturedCloseHash = expectedTokenHash
			capturedCloseEpoch = expectedMaxOwnerEpoch
			return true
		},
		streamSnapFn: func(runID string) (*RunStreamSnapshot, bool) {
			return &RunStreamSnapshot{RunID: runID, FullText: "live stream delta", Seq: 7, IsStreaming: true}, true
		},
	}

	bus, _, rB := wireTestRouterPair(t, []byte("super-secret-cluster-signing-key"), handlerA)

	run, err := rB.StartTurn(context.Background(), "node-a", "thread-1", StartTurnRequest{
		Prompt:                "secret-prompt-token-xyz",
		TriggerPostID:         "post-trig-1",
		AllowDuplicateTrigger: true,
		PreallocatedRunID:     "prealloc-1",
		ScheduleID:            "sched-1",
		ScheduleClaimToken:    "claim-secret-1",
	})
	require.NoError(t, err)
	require.Equal(t, "run-99", run.Id)
	require.Equal(t, "post-trig-1", capturedReq.TriggerPostID)
	require.True(t, capturedReq.AllowDuplicateTrigger)
	require.Equal(t, "prealloc-1", capturedReq.PreallocatedRunID)
	require.Equal(t, "sched-1", capturedReq.ScheduleID)
	require.Equal(t, "claim-secret-1", capturedReq.ScheduleClaimToken)

	// Wire ciphertext must NEVER contain plaintext prompt or claim tokens.
	bus.mu.RLock()
	require.NotEmpty(t, bus.lastSent)
	for _, sent := range bus.lastSent {
		require.NotContains(t, string(sent.Data), "secret-prompt-token-xyz")
		require.NotContains(t, string(sent.Data), "claim-secret-1")
	}
	bus.mu.RUnlock()

	applied, err := rB.CloseEnvironment(context.Background(), "node-a", "env-1", true, "environment_suspended", "hash-abc", 42)
	require.NoError(t, err)
	require.True(t, applied)
	require.Equal(t, "hash-abc", capturedCloseHash)
	require.Equal(t, int64(42), capturedCloseEpoch)

	snap, ok, err := rB.GetRunStreamSnapshot(context.Background(), "node-a", "run-99")
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, "live stream delta", snap.FullText)
	require.Equal(t, int64(7), snap.Seq)
}

func TestClusterRunnerRouter_TypedErrorRoundTrip(t *testing.T) {
	testCases := []struct {
		name   string
		err    error
		assert func(t *testing.T, got error)
	}{
		{
			name: "runner not connected",
			err:  ErrRunnerNotConnected,
			assert: func(t *testing.T, got error) {
				require.ErrorIs(t, got, ErrRunnerNotConnected)
			},
		},
		{
			name: "thread archived",
			err:  ErrThreadArchived,
			assert: func(t *testing.T, got error) {
				require.ErrorIs(t, got, ErrThreadArchived)
			},
		},
		{
			name: "steer not supported",
			err:  ErrSteerNotSupported,
			assert: func(t *testing.T, got error) {
				require.ErrorIs(t, got, ErrSteerNotSupported)
			},
		},
		{
			name: "provider eligibility error",
			err:  &ProviderEligibilityError{Reason: "unauthenticated", ProviderID: "p1", DriverKind: model.AgentDriverCodex, Message: "Sign in to codex"},
			assert: func(t *testing.T, got error) {
				var elig *ProviderEligibilityError
				require.ErrorAs(t, got, &elig)
				require.Equal(t, "unauthenticated", elig.Reason)
				require.Equal(t, "p1", elig.ProviderID)
				require.Equal(t, model.AgentDriverCodex, elig.DriverKind)
			},
		},
		{
			name: "store conflict",
			err:  store.NewErrConflict("AgentRuntimeRequest", errors.New("already resolved"), "id=req1"),
			assert: func(t *testing.T, got error) {
				var c *store.ErrConflict
				require.ErrorAs(t, got, &c)
			},
		},
		{
			name: "store not found",
			err:  store.NewErrNotFound("AgentThread", "th1"),
			assert: func(t *testing.T, got error) {
				var nf *store.ErrNotFound
				require.ErrorAs(t, got, &nf)
			},
		},
		{
			name: "store invalid input",
			err:  store.NewErrInvalidInput("AgentThread", "reasoning_effort", "bad"),
			assert: func(t *testing.T, got error) {
				var inv *store.ErrInvalidInput
				require.ErrorAs(t, got, &inv)
			},
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			handlerA := &stubLocalHandler{
				startTurnFn: func(_ context.Context, _ string, _ StartTurnRequest) (*model.AgentRun, error) {
					return nil, tc.err
				},
			}
			_, _, rB := wireTestRouterPair(t, []byte("cluster-key-12345"), handlerA)
			_, got := rB.StartTurn(context.Background(), "node-a", "th1", StartTurnRequest{Prompt: "hi"})
			require.Error(t, got)
			tc.assert(t, got)
		})
	}
}

func TestClusterRunnerRouter_SecurityFailClosedAndPeerLiveness(t *testing.T) {
	bus := newFakeClusterBus()
	tA := bus.addNode("node-a", true)
	tB := bus.addNode("node-b", true)
	_ = bus.addNode("node-legacy", false)

	// Missing key fails closed.
	rNoKey := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: tB,
		KeyFn:     func() []byte { return nil },
	})
	defer rNoKey.Close()
	_, err := rNoKey.StartTurn(context.Background(), "node-a", "th1", StartTurnRequest{Prompt: "hi"})
	require.Error(t, err)

	// Legacy peer without agent_router_v1 capability returns ErrPeerRoutingUnsupported.
	rB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:         tB,
		KeyFn:             func() []byte { return []byte("key-1") },
		CommandRPCTimeout: 250 * time.Millisecond,
	})
	defer rB.Close()
	require.True(t, rB.IsPeerPresent("node-legacy"))
	require.False(t, rB.IsPeerLive("node-legacy"))
	_, err = rB.StartTurn(context.Background(), "node-legacy", "th1", StartTurnRequest{Prompt: "hi"})
	require.ErrorIs(t, err, ErrPeerRoutingUnsupported)

	// Missing peer returns ErrPeerUnavailable immediately without waiting for timeout.
	start := time.Now()
	_, err = rB.StartTurn(context.Background(), "node-dead", "th1", StartTurnRequest{Prompt: "hi"})
	require.ErrorIs(t, err, ErrPeerUnavailable)
	require.Less(t, time.Since(start), 100*time.Millisecond)

	// Mismatched key drops inbound command silently and caller times out.
	var invoked atomic.Bool
	rA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport: tA,
		KeyFn:     func() []byte { return []byte("different-key") },
	})
	defer rA.Close()
	rA.BindLocalHandler(&stubLocalHandler{
		startTurnFn: func(_ context.Context, _ string, _ StartTurnRequest) (*model.AgentRun, error) {
			invoked.Store(true)
			return &model.AgentRun{Id: "x"}, nil
		},
	})
	tA.register(ClusterEventAgentRunnerCommand, rA.HandleClusterCommand)
	tA.register(ClusterEventAgentRunnerReply, rA.HandleClusterReply)
	tB.register(ClusterEventAgentRunnerReply, rB.HandleClusterReply)

	_, err = rB.StartTurn(context.Background(), "node-a", "th1", StartTurnRequest{Prompt: "hi"})
	require.ErrorIs(t, err, ErrRunnerWriteTimeout)
	require.False(t, invoked.Load())
}

func TestClusterRunnerRouter_BoundedSemaphoreDoesNotBlockCaller(t *testing.T) {
	blockCh := make(chan struct{})
	startedCh := make(chan struct{}, 2)
	handlerA := &stubLocalHandler{
		interruptThreadFn: func(ctx context.Context, _, _ string) error {
			startedCh <- struct{}{}
			select {
			case <-blockCh:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
	}

	bus := newFakeClusterBus()
	tA := bus.addNode("node-a", true)
	tB := bus.addNode("node-b", true)
	keyFn := func() []byte { return []byte("sem-test-key") }

	rA := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:             tA,
		KeyFn:                 keyFn,
		MaxConcurrentCommands: 1,
		CommandRPCTimeout:     2 * time.Second,
	})
	rA.BindLocalHandler(handlerA)
	rB := NewClusterRunnerRouter(ClusterRunnerRouterConfig{
		Transport:         tB,
		KeyFn:             keyFn,
		CommandRPCTimeout: 2 * time.Second,
	})
	tA.register(ClusterEventAgentRunnerCommand, rA.HandleClusterCommand)
	tA.register(ClusterEventAgentRunnerReply, rA.HandleClusterReply)
	tB.register(ClusterEventAgentRunnerReply, rB.HandleClusterReply)
	defer rA.Close()
	defer rB.Close()

	firstDone := make(chan error, 1)
	go func() {
		firstDone <- rB.InterruptThread(context.Background(), "node-a", "th1", "stop")
	}()
	<-startedCh

	// Second command hits saturated semaphore: HandleClusterCommand must return immediately
	// without blocking the transport worker, and caller times out cleanly.
	shortCtx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	err := rB.InterruptThread(shortCtx, "node-a", "th2", "stop")
	require.ErrorIs(t, err, ErrRunnerWriteTimeout)

	close(blockCh)
	require.NoError(t, <-firstDone)
}
