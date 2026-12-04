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
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

func TestRunnerGatewayAuth(t *testing.T) {
	st := newMemHarnessStore()
	pub := &fakeEventPublisher{}
	logger, _ := mlog.NewLogger()

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	require.Equal(t, HashToken(rawToken), tokenHash)

	rctx := request.EmptyContext(logger)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "dev-env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Publisher:             pub,
		Logger:                logger,
		NodeID:                "node-1",
		DisconnectGracePeriod: 50 * time.Millisecond,
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	t.Run("rejects missing Authorization header with 401", func(t *testing.T) {
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, nil)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	t.Run("rejects invalid bearer token with 401", func(t *testing.T) {
		hdr := http.Header{"Authorization": []string{"Bearer invalid-token"}}
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	})

	t.Run("rejects mismatched X-Bettermost-Environment-Id with 403", func(t *testing.T) {
		hdr := http.Header{
			"Authorization":              []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{model.NewId()},
		}
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	})

	t.Run("accepts valid bearer token and matching environment header", func(t *testing.T) {
		hdr := http.Header{
			"Authorization":              []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{env.Id},
		}
		conn, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.NoError(t, dialErr)
		require.Equal(t, http.StatusSwitchingProtocols, resp.StatusCode)
		defer conn.Close()

		require.Eventually(t, func() bool {
			return gw.IsConnected(env.Id)
		}, time.Second, 10*time.Millisecond)
	})
}

func TestRunnerGatewayHelloSeqDedupAndTerminalReplayAck(t *testing.T) {
	st := newMemHarnessStore()
	pub := &fakeEventPublisher{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)

	ownerID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		Name:            "env-seq",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run1, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	// Pre-existing terminal run in Postgres (simulating eviction from in-memory cache).
	runEvicted, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusCompleted,
		CompletedAt:   model.GetMillis(),
	})
	require.NoError(t, err)

	var handledMu sync.Mutex
	handledSeqs := make([]int64, 0)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Publisher:             pub,
		Logger:                logger,
		NodeID:                "node-1",
		DisconnectGracePeriod: 200 * time.Millisecond,
		TerminalSeqTTL:        15 * time.Minute,
		OnEvent: func(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error {
			handledMu.Lock()
			handledSeqs = append(handledSeqs, seq)
			handledMu.Unlock()
			if evt.Kind == EventRunCompleted {
				return st.UpdateRunStatus(rctx, evt.RunID, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis())
			}
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	dial := func() *websocket.Conn {
		hdr := http.Header{
			"Authorization":              []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{env.Id},
		}
		c, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.NoError(t, err)
		return c
	}

	readAck := func(c *websocket.Conn) ServerAckPayload {
		require.NoError(t, c.SetReadDeadline(time.Now().Add(2*time.Second)))
		var envMsg Envelope
		require.NoError(t, c.ReadJSON(&envMsg))
		require.Equal(t, MsgServerAck, envMsg.Type)
		var ack ServerAckPayload
		require.NoError(t, json.Unmarshal(envMsg.Payload, &ack))
		return ack
	}

	sendEnvelope := func(c *websocket.Conn, typ MessageType, seq int64, payload any) {
		raw, err := json.Marshal(payload)
		require.NoError(t, err)
		require.NoError(t, c.WriteJSON(Envelope{
			ID:      model.NewId(),
			Type:    typ,
			TS:      model.GetMillis(),
			Seq:     seq,
			Payload: raw,
		}))
	}

	c1 := dial()
	defer c1.Close()

	// 1. Send runner.hello with providers + evicted terminal run in active_runs.
	sendEnvelope(c1, MsgRunnerHello, 0, RunnerHelloPayload{
		EnvironmentID:   env.Id,
		RunnerVersion:   "0.1.0",
		ProtocolVersion: 1,
		WorkspaceRoot:   "/workspace",
		PodName:         "runner-pod-1",
		Providers: []*model.AgentProviderInstance{
			{
				DriverKind:  model.AgentDriverCodex,
				InstanceKey: "default",
				DisplayName: "Codex",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
			},
		},
		ActiveRuns: []ActiveRunCursor{
			{RunID: runEvicted.Id, LastSeq: 7},
		},
	})

	helloAck := readAck(c1)
	require.Len(t, helloAck.AckedRuns, 1)
	assert.Equal(t, runEvicted.Id, helloAck.AckedRuns[0].RunID)
	assert.Equal(t, int64(7), helloAck.AckedRuns[0].LastAckedSeq, "terminal run in Postgres must ACK runner's last_seq")

	gotEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, gotEnv.Status)
	assert.Equal(t, "node-1", gotEnv.ConnectedNodeId)

	providers, err := st.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.Len(t, providers, 1)
	assert.Equal(t, model.AgentDriverCodex, providers[0].DriverKind)

	// 2. Send seq 1 (text.delta), duplicate seq 1, seq 2 (run.completed).
	sendEnvelope(c1, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"hello"}`),
	})
	ack1 := readAck(c1)
	assert.Equal(t, run1.Id, ack1.RunID)
	assert.Equal(t, int64(1), ack1.AckSeq)

	// Duplicate seq 1 must be ignored by OnEvent yet still ACKed.
	sendEnvelope(c1, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"hello"}`),
	})
	ackDup := readAck(c1)
	assert.Equal(t, run1.Id, ackDup.RunID)
	assert.Equal(t, int64(1), ackDup.AckSeq)

	// Terminal seq 2 (run.completed).
	sendEnvelope(c1, MsgRunnerEvent, 2, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	ack2 := readAck(c1)
	assert.Equal(t, run1.Id, ack2.RunID)
	assert.Equal(t, int64(2), ack2.AckSeq)

	// 3. Reconnect and replay lost ACK for run1 (terminal) & runEvicted (terminal in DB).
	c1.Close()
	c2 := dial()
	defer c2.Close()

	sendEnvelope(c2, MsgRunnerHello, 0, RunnerHelloPayload{
		EnvironmentID:   env.Id,
		RunnerVersion:   "0.1.0",
		ProtocolVersion: 1,
		ActiveRuns: []ActiveRunCursor{
			{RunID: run1.Id, LastSeq: 2},
		},
	})
	reHelloAck := readAck(c2)
	require.Len(t, reHelloAck.AckedRuns, 1)
	assert.Equal(t, run1.Id, reHelloAck.AckedRuns[0].RunID)
	assert.Equal(t, int64(2), reHelloAck.AckedRuns[0].LastAckedSeq)

	// Direct replay of run.completed seq=2 must still receive server.ack as no-op.
	sendEnvelope(c2, MsgRunnerEvent, 2, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	ackReplay := readAck(c2)
	assert.Equal(t, run1.Id, ackReplay.RunID)
	assert.Equal(t, int64(2), ackReplay.AckSeq)

	// Direct replay of evicted terminal run seq=8 must also receive server.ack as no-op via Postgres fallback.
	sendEnvelope(c2, MsgRunnerEvent, 8, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    runEvicted.Id,
		Data:     json.RawMessage(`{}`),
	})
	ackEvictedReplay := readAck(c2)
	assert.Equal(t, runEvicted.Id, ackEvictedReplay.RunID)
	assert.Equal(t, int64(8), ackEvictedReplay.AckSeq)

	handledMu.Lock()
	assert.Equal(t, []int64{1, 2}, handledSeqs, "only non-duplicate non-terminal events should invoke OnEvent")
	handledMu.Unlock()
}

func TestRunnerGatewayDisconnectGraceCleanup(t *testing.T) {
	st := newMemHarnessStore()
	pub := &fakeEventPublisher{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)

	ownerID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		Name:            "env-grace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverClaude,
	})
	require.NoError(t, err)

	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverClaude,
		Status:        model.AgentRunStatusWaitingApproval,
	})
	require.NoError(t, err)

	req, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           run.Id,
		AgentThreadId:   thread.Id,
		NativeRequestId: "toolu_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	var expiredCalled atomic.Int32
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Publisher:             pub,
		Logger:                logger,
		NodeID:                "node-1",
		DisconnectGracePeriod: 60 * time.Millisecond,
		OnDisconnectExpired: func(ctx context.Context, envID string) {
			expiredCalled.Add(1)
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hdr := http.Header{"Authorization": []string{"Bearer " + rawToken}}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)

	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// Drop connection unexpectedly.
	require.NoError(t, conn.Close())

	// Environment should immediately move to degraded, then after grace period runs interrupted & requests expired.
	require.Eventually(t, func() bool {
		e, err := st.GetEnvironment(rctx, env.Id)
		return err == nil && e.Status == model.AgentEnvStatusDegraded
	}, time.Second, 10*time.Millisecond)

	require.Eventually(t, func() bool {
		r, err := st.GetRun(rctx, run.Id)
		return err == nil && r.Status == model.AgentRunStatusInterrupted
	}, time.Second, 15*time.Millisecond)

	gotReq, err := st.GetRuntimeRequest(rctx, req.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReq.Status)
	assert.Equal(t, int32(1), expiredCalled.Load())

	// Status WS events should have been published to ownerUserID.
	events := pub.Events()
	foundDegraded := false
	for _, ev := range events {
		if ev.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && ev.UserID == ownerID {
			foundDegraded = true
		}
	}
	assert.True(t, foundDegraded, "expected agent_environment_status_updated WS event")
}

func TestBYOProvisioner(t *testing.T) {
	p := NewBYOProvisioner()
	assert.Equal(t, model.AgentProvisionerExternal, p.Kind())

	env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}
	ctx := context.Background()

	require.NoError(t, p.EnsureEnvironment(ctx, env, "raw-token"))
	require.NoError(t, p.Wake(ctx, env))
	require.NoError(t, p.Suspend(ctx, env))

	keys, err := p.SyncSecrets(ctx, env, map[string]string{"OPENAI_API_KEY": "sk-1", "ANTHROPIC_API_KEY": "sk-2"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY"}, keys)

	keys, err = p.SyncSecrets(ctx, env, nil, []string{"OPENAI_API_KEY"})
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY"}, keys)

	require.NoError(t, p.Destroy(ctx, env))
	keys, err = p.SyncSecrets(ctx, env, nil, nil)
	require.NoError(t, err)
	assert.Empty(t, keys)
}
