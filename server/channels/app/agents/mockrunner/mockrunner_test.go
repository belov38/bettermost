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

func (s *stubStore) UpdateEnvironmentStatus(rctx request.CTX, id string, status model.AgentEnvironmentStatus, nodeID string, hb int64) error {
	_, err := s.UpdateEnvironmentStatusReturning(rctx, id, status, nodeID, hb)
	return err
}

func (s *stubStore) UpdateEnvironmentStatusReturning(_ request.CTX, _ string, status model.AgentEnvironmentStatus, nodeID string, hb int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.env.Status = status
	s.env.ConnectedNodeId = nodeID
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	now := model.GetMillis()
	if now <= s.env.UpdateAt {
		now = s.env.UpdateAt + 1
	}
	s.env.UpdateAt = now
	return now, nil
}

func (s *stubStore) UpdateEnvironmentStatusIfNodeMatches(rctx request.CTX, envID string, expectedNodeID string, status model.AgentEnvironmentStatus, hb int64) (bool, int64, error) {
	return s.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, envID, expectedNodeID, "", status, hb)
}

func (s *stubStore) UpdateEnvironmentStatusIfNodeAndTokenMatch(_ request.CTX, envID string, expectedNodeID string, expectedTokenHash string, status model.AgentEnvironmentStatus, hb int64) (bool, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.env == nil || s.env.Id != envID || s.env.ConnectedNodeId != expectedNodeID {
		return false, 0, nil
	}
	if expectedTokenHash != "" && s.env.AuthTokenHash != expectedTokenHash {
		return false, 0, nil
	}
	s.env.Status = status
	if hb > 0 {
		s.env.LastHeartbeatAt = hb
	}
	now := model.GetMillis()
	if now <= s.env.UpdateAt {
		now = s.env.UpdateAt + 1
	}
	s.env.UpdateAt = now
	return true, now, nil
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

func TestMockRunner_SimulateDisconnectAndReplayLastIncludesAllActiveRunsWithAckedSeq(t *testing.T) {
	logger := mlog.CreateConsoleTestLogger(t)
	envID := model.NewId()
	rawToken, _, err := agents.GenerateToken()
	require.NoError(t, err)

	var helloMu sync.Mutex
	var writeMu sync.Mutex
	var recordedHellos []agents.RunnerHelloPayload
	serverConnCh := make(chan *websocket.Conn, 4)
	run1 := model.NewId()
	run2 := model.NewId()
	thread1 := model.NewId()
	thread2 := model.NewId()

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, uErr := upgrader.Upgrade(w, r, nil)
		if uErr != nil {
			return
		}
		defer ws.Close()
		serverConnCh <- ws
		for {
			var envMsg agents.Envelope
			if rErr := ws.ReadJSON(&envMsg); rErr != nil {
				return
			}
			switch envMsg.Type {
			case agents.MsgRunnerHello:
				var h agents.RunnerHelloPayload
				if json.Unmarshal(envMsg.Payload, &h) == nil {
					helloMu.Lock()
					recordedHellos = append(recordedHellos, h)
					helloMu.Unlock()
				}
				ack, _ := agents.NewEnvelope(agents.MsgServerAck, agents.ServerAckPayload{RefID: envMsg.ID})
				writeMu.Lock()
				_ = ws.WriteJSON(ack)
				writeMu.Unlock()
			case agents.MsgRunnerEvent:
				var ev agents.RunnerEventPayload
				if json.Unmarshal(envMsg.Payload, &ev) == nil {
					// Acknowledge run1 up to seq 2 and run2 up to seq 4 independently.
					maxAck := int64(2)
					if ev.RunID == run2 {
						maxAck = 4
					}
					if envMsg.Seq <= maxAck {
						ack, _ := agents.NewEnvelope(agents.MsgServerAck, agents.ServerAckPayload{
							RefID:  envMsg.ID,
							RunID:  ev.RunID,
							AckSeq: envMsg.Seq,
						})
						writeMu.Lock()
						_ = ws.WriteJSON(ack)
						writeMu.Unlock()
					}
				}
			}
		}
	}))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	runner := New(Config{
		WSSURL:          wsURL,
		EnvironmentID:   envID,
		Token:           rawToken,
		RequireApproval: true,
		ChunkDelay:      5 * time.Millisecond,
	})
	_ = logger
	require.NoError(t, runner.Connect(ctx))
	defer runner.Close()

	ws1 := <-serverConnCh
	require.Eventually(t, func() bool {
		helloMu.Lock()
		defer helloMu.Unlock()
		return len(recordedHellos) >= 1
	}, 2*time.Second, 10*time.Millisecond)

	// Start two concurrent turns that both pause waiting for approval (so both remain active),
	// with run1 acked at seq=2 and run2 acked at seq=4!
	start1, err := agents.NewEnvelope(agents.MsgServerStartTurn, agents.ServerStartTurnPayload{
		RunID: run1, ThreadID: thread1, DriverKind: model.AgentDriverCodex, Prompt: "first run",
	})
	require.NoError(t, err)
	start2, err := agents.NewEnvelope(agents.MsgServerStartTurn, agents.ServerStartTurnPayload{
		RunID: run2, ThreadID: thread2, DriverKind: model.AgentDriverCodex, Prompt: "second run",
	})
	require.NoError(t, err)
	writeMu.Lock()
	require.NoError(t, ws1.WriteJSON(start1))
	require.NoError(t, ws1.WriteJSON(start2))
	writeMu.Unlock()

	// Wait until both turns have emitted frames and received their independent ACKs.
	require.Eventually(t, func() bool {
		runner.mu.Lock()
		defer runner.mu.Unlock()
		return runner.ackedSeq[run1] == 2 && runner.ackedSeq[run2] == 4 && runner.runSeq[run1] >= 4 && runner.runSeq[run2] >= 4
	}, 3*time.Second, 15*time.Millisecond)

	require.NoError(t, runner.SimulateDisconnectAndReplayLast(ctx, run1))

	require.Eventually(t, func() bool {
		helloMu.Lock()
		defer helloMu.Unlock()
		return len(recordedHellos) >= 2
	}, 2*time.Second, 10*time.Millisecond)

	helloMu.Lock()
	reconnectHello := recordedHellos[len(recordedHellos)-1]
	helloMu.Unlock()
	assert.True(t, reconnectHello.ActiveRunsComplete)
	byRun := make(map[string]agents.ActiveRunCursor, len(reconnectHello.ActiveRuns))
	for _, ar := range reconnectHello.ActiveRuns {
		byRun[ar.RunID] = ar
	}
	require.Contains(t, byRun, run1)
	require.Contains(t, byRun, run2)
	assert.GreaterOrEqual(t, byRun[run1].LastSeq, int64(4))
	assert.Equal(t, int64(2), byRun[run1].LastAckedSeq)
	assert.GreaterOrEqual(t, byRun[run2].LastSeq, int64(4))
	assert.Equal(t, int64(4), byRun[run2].LastAckedSeq)
}
