// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package mockrunner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type stubStore struct {
	store.AgentHarnessStore
	mu        sync.Mutex
	env       *model.AgentEnvironment
	providers []*model.AgentProviderInstance
	threads   map[string]*model.AgentThread
	runs      map[string]*model.AgentRun
}

func (s *stubStore) GetThread(_ request.CTX, id string) (*model.AgentThread, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if th, ok := s.threads[id]; ok {
		return th.Clone(), nil
	}
	return nil, store.NewErrNotFound("AgentThread", id)
}

func (s *stubStore) GetEnvironmentByTokenHash(_ request.CTX, tokenHash string) (*model.AgentEnvironment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env != nil && s.env.AuthTokenHash == tokenHash {
		return s.env.Clone(), nil
	}
	return nil, store.NewErrNotFound("AgentEnvironment", "token")
}

func (s *stubStore) GetEnvironment(_ request.CTX, id string) (*model.AgentEnvironment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env != nil && s.env.Id == id {
		return s.env.Clone(), nil
	}
	return nil, store.NewErrNotFound("AgentEnvironment", id)
}

func (s *stubStore) UpdateEnvironment(_ request.CTX, env *model.AgentEnvironment) (*model.AgentEnvironment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env != nil && env != nil && s.env.Id == env.Id {
		s.env = env.Clone()
		return s.env.Clone(), nil
	}
	return nil, store.NewErrNotFound("AgentEnvironment", "")
}

func (s *stubStore) UpdateEnvironmentStatus(_ request.CTX, _ string, status model.AgentEnvironmentStatus, nodeID string, hb int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.env.Status = status
	s.env.ConnectedNodeId = nodeID
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	return nil
}

func (s *stubStore) ClaimEnvironmentOwnership(_ request.CTX, envID string, nodeID string, expectedTokenHash string, status model.AgentEnvironmentStatus, hb int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env == nil || s.env.Id != envID || (expectedTokenHash != "" && s.env.AuthTokenHash != expectedTokenHash) {
		return 0, store.NewErrNotFound("AgentEnvironment", envID)
	}
	s.env.Status = status
	s.env.ConnectedNodeId = nodeID
	s.env.OwnerEpoch++
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	return s.env.OwnerEpoch, nil
}

func (s *stubStore) UpdateEnvironmentStatusIfOwnerMatches(_ request.CTX, envID string, expectedNodeID string, expectedEpoch int64, status model.AgentEnvironmentStatus, hb int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env == nil || s.env.Id != envID || s.env.ConnectedNodeId != expectedNodeID || s.env.OwnerEpoch != expectedEpoch {
		return false, nil
	}
	s.env.Status = status
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	return true, nil
}

func (s *stubStore) ExpireEnvironmentGraceIfOwnerMatches(_ request.CTX, envID string, expectedNodeID string, expectedEpoch int64, _ string, _ string, _ int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env == nil || s.env.Id != envID || s.env.ConnectedNodeId != expectedNodeID || s.env.OwnerEpoch != expectedEpoch {
		return false, nil
	}
	s.env.ConnectedNodeId = ""
	s.env.Status = model.AgentEnvStatusDegraded
	s.env.OwnerEpoch++
	return true, nil
}

func (s *stubStore) UpdateEnvironmentStatusIfNodeMatches(_ request.CTX, envID string, expectedNodeID string, status model.AgentEnvironmentStatus, hb int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env == nil || s.env.Id != envID || s.env.ConnectedNodeId != expectedNodeID {
		return false, nil
	}
	s.env.Status = status
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	return true, nil
}

func (s *stubStore) TouchEnvironmentActivity(_ request.CTX, id string, at int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env != nil && s.env.Id == id && at > s.env.LastActivityAt {
		s.env.LastActivityAt = at
	}
	return nil
}

func (s *stubStore) UpdateEnvironmentWorkspaceRoot(_ request.CTX, _ string, workspaceRoot string, _ int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.env.WorkspaceRoot = workspaceRoot
	return nil
}

func (s *stubStore) UpsertProviderInstancesForEnv(_ request.CTX, envID string, instances []*model.AgentProviderInstance) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.providers = append([]*model.AgentProviderInstance(nil), instances...)
	return nil
}

func (s *stubStore) ListProviderInstancesByEnv(_ request.CTX, _ string) ([]*model.AgentProviderInstance, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*model.AgentProviderInstance(nil), s.providers...), nil
}

func (s *stubStore) GetRun(_ request.CTX, id string) (*model.AgentRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.runs[id]; ok {
		return r.Clone(), nil
	}
	return nil, store.NewErrNotFound("AgentRun", id)
}

func TestMockRunnerTurnApprovalAndReconnectReplay(t *testing.T) {
	rawToken, hash, err := agents.GenerateToken()
	require.NoError(t, err)

	envID := model.NewId()
	runID := model.NewId()
	threadID := model.NewId()

	st := &stubStore{
		env: &model.AgentEnvironment{
			Id:            envID,
			OwnerUserId:   model.NewId(),
			AuthTokenHash: hash,
			Status:        model.AgentEnvStatusProvisioning,
		},
		threads: map[string]*model.AgentThread{
			threadID: {
				Id:            threadID,
				EnvironmentId: envID,
				DriverKind:    model.AgentDriverCodex,
			},
		},
		runs: map[string]*model.AgentRun{
			runID: {
				Id:            runID,
				AgentThreadId: threadID,
				DriverKind:    model.AgentDriverCodex,
				Status:        model.AgentRunStatusQueued,
			},
		},
	}

	var mu sync.Mutex
	var events []agents.RunnerEventKind
	var openedReq agents.RequestOpenedData
	var completedCount int

	logger, _ := mlog.NewLogger()
	gw := agents.NewRunnerGateway(agents.RunnerGatewayConfig{
		Store:                 st,
		Logger:                logger,
		NodeID:                "test-node",
		DisconnectGracePeriod: 500 * time.Millisecond,
		OnEvent: func(_ context.Context, _ string, evt *agents.RunnerEventPayload, _ int64) error {
			mu.Lock()
			events = append(events, evt.Kind)
			if evt.Kind == agents.EventRequestOpened {
				_ = json.Unmarshal(evt.Data, &openedReq)
			}
			if evt.Kind == agents.EventRunCompleted {
				completedCount++
				st.mu.Lock()
				st.runs[evt.RunID].Status = model.AgentRunStatusCompleted
				st.mu.Unlock()
			}
			mu.Unlock()
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	runner := New(Config{
		WSSURL:          wsURL,
		Token:           rawToken,
		EnvironmentID:   envID,
		RequireApproval: true,
		ChunkDelay:      5 * time.Millisecond,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	require.NoError(t, runner.Connect(ctx))
	defer runner.Close()

	// Verify 3 default Wave-1 providers (codex, claude, opencode) were reported in runner.hello.
	require.Eventually(t, func() bool {
		provs, _ := st.ListProviderInstancesByEnv(request.EmptyContext(logger), envID)
		return len(provs) == 3
	}, 2*time.Second, 10*time.Millisecond)

	// Trigger a turn requiring approval.
	require.NoError(t, gw.SendCommand(envID, agents.MsgServerStartTurn, agents.ServerStartTurnPayload{
		RunID:      runID,
		ThreadID:   threadID,
		DriverKind: model.AgentDriverCodex,
		Prompt:     "Run tests and summarize",
	}))

	// Wait until request.opened arrives.
	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return openedReq.NativeRequestID != ""
	}, 2*time.Second, 10*time.Millisecond)

	// Approve the runtime request.
	require.NoError(t, gw.SendCommand(envID, agents.MsgServerRespondRequest, agents.ServerRespondRequestPayload{
		RequestID:       model.NewId(),
		RunID:           runID,
		ThreadID:        threadID,
		NativeRequestID: openedReq.NativeRequestID,
		Status:          model.AgentRuntimeRequestStatusApproved,
		Response:        json.RawMessage(`{"approved":true}`),
	}))

	// Wait for run.completed.
	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return completedCount == 1
	}, 2*time.Second, 10*time.Millisecond)

	mu.Lock()
	assert.Contains(t, events, agents.EventRunStarted)
	assert.Contains(t, events, agents.EventReasoningDelta)
	assert.Contains(t, events, agents.EventItemUpsert)
	assert.Contains(t, events, agents.EventRequestOpened)
	assert.Contains(t, events, agents.EventTextDelta)
	assert.Contains(t, events, agents.EventRunCompleted)
	mu.Unlock()

	// Simulate reconnect replay with lost terminal ACK -> server must ACK as no-op (completedCount stays 1!).
	require.NoError(t, runner.SimulateDisconnectAndReplayLast(ctx, runID))
	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	assert.Equal(t, 1, completedCount, "replayed terminal frame must be deduplicated as no-op")
	mu.Unlock()
}

func TestMockRunnerReportsServerCloseCode(t *testing.T) {
	upgrader := websocket.Upgrader{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		// Read runner.hello, then go away the way a draining server pod does.
		_, _, _ = conn.ReadMessage()
		_ = conn.WriteControl(websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down"),
			time.Now().Add(time.Second))
	}))
	defer srv.Close()

	r := New(Config{WSSURL: "ws" + strings.TrimPrefix(srv.URL, "http"), Token: "t", EnvironmentID: "env"})
	require.NoError(t, r.Connect(context.Background()))
	defer r.Close()

	select {
	case err := <-r.Disconnected():
		assert.True(t, websocket.IsCloseError(err, websocket.CloseGoingAway), "want close 1001, got %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("runner did not report the server close")
	}
}
