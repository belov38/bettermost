// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"io"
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

	readErrID := func(t *testing.T, resp *http.Response) string {
		t.Helper()
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		var appErr model.AppError
		require.NoError(t, json.Unmarshal(body, &appErr), "expected localized AppError JSON, got: %s", string(body))
		return appErr.Id
	}

	t.Run("rejects missing Authorization header with localized 401 AppError", func(t *testing.T) {
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, nil)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Equal(t, "api.agent_harness.runner_auth.missing_token.app_error", readErrID(t, resp))
	})

	t.Run("rejects missing X-Bettermost-Environment-Id header with localized 401 AppError", func(t *testing.T) {
		hdr := http.Header{"Authorization": []string{"Bearer " + rawToken}}
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Equal(t, "api.agent_harness.runner_auth.missing_env_id.app_error", readErrID(t, resp))
	})

	t.Run("rejects invalid bearer token with localized 401 AppError", func(t *testing.T) {
		hdr := http.Header{
			"Authorization":               []string{"Bearer invalid-token"},
			"X-Bettermost-Environment-Id": []string{env.Id},
		}
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		assert.Equal(t, "api.agent_harness.runner_auth.invalid_token.app_error", readErrID(t, resp))
	})

	t.Run("rejects mismatched X-Bettermost-Environment-Id with localized 403 AppError", func(t *testing.T) {
		hdr := http.Header{
			"Authorization":               []string{"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": []string{model.NewId()},
		}
		_, resp, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.Error(t, dialErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusForbidden, resp.StatusCode)
		assert.Equal(t, "api.agent_harness.runner_auth.env_mismatch.app_error", readErrID(t, resp))
	})

	t.Run("accepts valid bearer token and matching environment header", func(t *testing.T) {
		hdr := http.Header{
			"Authorization":               []string{"Bearer " + rawToken},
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

func TestRunnerGatewayHelloTouchesActivityFromNonReady(t *testing.T) {
	st := newMemHarnessStore()
	pub := &fakeEventPublisher{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	tok, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerK8s,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		LastActivityAt:  0,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Publisher:             pub,
		Logger:                logger,
		NodeID:                "node-1",
		DisconnectGracePeriod: 100 * time.Millisecond,
	})
	defer gw.Shutdown()

	srv := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	hdr := http.Header{
		"Authorization":               []string{"Bearer " + tok},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	c, resp, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)
	defer resp.Body.Close()
	defer c.Close()

	helloEnv, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
		EnvironmentID: env.Id,
		RunnerVersion: "0.2.0",
	})
	require.NoError(t, err)
	require.NoError(t, c.WriteJSON(helloEnv))

	require.Eventually(t, func() bool {
		cur, getErr := st.GetEnvironment(rctx, env.Id)
		return getErr == nil && cur.Status == model.AgentEnvStatusReady && cur.LastActivityAt > 0
	}, 2*time.Second, 10*time.Millisecond)
}

func TestRunnerGatewayCrossEnvironmentIsolation(t *testing.T) {
	st := newMemHarnessStore()
	pub := &fakeEventPublisher{}
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	tok1, hash1, err := GenerateToken()
	require.NoError(t, err)
	tok2, hash2, err := GenerateToken()
	require.NoError(t, err)

	owner1, owner2 := model.NewId(), model.NewId()
	env1, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     owner1,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash1,
	})
	require.NoError(t, err)

	env2, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     owner2,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash2,
	})
	require.NoError(t, err)

	th1, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   owner1,
		EnvironmentId: env1.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		Title:         "Env1 Secret Thread",
		TitleSource:   model.AgentTitleSourceFallback,
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run1, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th1.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	var onEventCalls atomic.Int32
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Publisher:             pub,
		Logger:                logger,
		NodeID:                "node-1",
		DisconnectGracePeriod: 100 * time.Millisecond,
		OnEvent: func(_ context.Context, envID string, evt *RunnerEventPayload, _ int64) error {
			onEventCalls.Add(1)
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	dial := func(tok, envID string) *websocket.Conn {
		hdr := http.Header{
			"Authorization":               []string{"Bearer " + tok},
			"X-Bettermost-Environment-Id": []string{envID},
		}
		c, _, dialErr := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.NoError(t, dialErr)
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
		raw, _ := json.Marshal(payload)
		require.NoError(t, c.WriteJSON(Envelope{
			ID:      model.NewId(),
			Type:    typ,
			TS:      model.GetMillis(),
			Seq:     seq,
			Payload: raw,
		}))
	}

	// Legitimately advance run1 cursor from env1 so it's in seqTracker.
	c1 := dial(tok1, env1.Id)
	defer c1.Close()
	sendEnvelope(c1, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: th1.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"legit"}`),
	})
	ackLegit := readAck(c1)
	assert.Empty(t, ackLegit.Error)
	assert.Equal(t, int64(1), ackLegit.AckSeq)

	// Now malicious env2 connects and attempts to probe env1's cursor via runner.hello.active_runs
	// and mutate env1's thread/run via text.delta, title.generated, and run.completed!
	c2 := dial(tok2, env2.Id)
	defer c2.Close()

	sendEnvelope(c2, MsgRunnerHello, 0, RunnerHelloPayload{
		EnvironmentID:   env2.Id,
		RunnerVersion:   "0.1.0",
		ProtocolVersion: 1,
		ActiveRuns:      []ActiveRunCursor{{RunID: run1.Id, LastSeq: 1}},
	})
	helloAck := readAck(c2)
	assert.Empty(t, helloAck.AckedRuns, "env2 must NEVER receive replay cursors for env1 runs")

	// 1. Cross-env text.delta
	sendEnvelope(c2, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: th1.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"hijacked"}`),
	})
	ack1 := readAck(c2)
	assert.NotEmpty(t, ack1.Error)
	assert.Zero(t, ack1.AckSeq)

	// 2. Cross-env title.generated
	sendEnvelope(c2, MsgRunnerEvent, 0, RunnerEventPayload{
		Kind:     EventTitleGenerated,
		ThreadID: th1.Id,
		Data:     json.RawMessage(`{"title":"Hacked Title"}`),
	})
	ack2 := readAck(c2)
	assert.NotEmpty(t, ack2.Error)

	// 3. Cross-env run.completed
	sendEnvelope(c2, MsgRunnerEvent, 2, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: th1.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	ack3 := readAck(c2)
	assert.NotEmpty(t, ack3.Error)
	assert.Zero(t, ack3.AckSeq)

	// Verify OnEvent was ONLY called once (for env1's legit seq=1) and env1 data is untouched.
	assert.Equal(t, int32(1), onEventCalls.Load())
	gotTh1, err := st.GetThread(rctx, th1.Id)
	require.NoError(t, err)
	assert.Equal(t, "Env1 Secret Thread", gotTh1.Title)
	gotRun1, err := st.GetRun(rctx, run1.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, gotRun1.Status)
}

func TestRunnerGatewayContiguousSeqNoSkipOnFailure(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	ownerID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash,
	})
	require.NoError(t, err)
	th, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: th.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	var failSeq2 atomic.Bool
	failSeq2.Store(true)
	var processed []int64

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		OnEvent: func(_ context.Context, _ string, _ *RunnerEventPayload, seq int64) error {
			if seq == 2 && failSeq2.Load() {
				return errors.New("transient persistence failure")
			}
			processed = append(processed, seq)
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hdr := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	c, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)
	defer c.Close()

	sendAndRead := func(seq int64) ServerAckPayload {
		raw, _ := json.Marshal(RunnerEventPayload{
			Kind:     EventTextDelta,
			ThreadID: th.Id,
			RunID:    run.Id,
			Data:     json.RawMessage(`{"delta":"x"}`),
		})
		require.NoError(t, c.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: raw}))
		var envMsg Envelope
		require.NoError(t, c.SetReadDeadline(time.Now().Add(2*time.Second)))
		require.NoError(t, c.ReadJSON(&envMsg))
		var ack ServerAckPayload
		require.NoError(t, json.Unmarshal(envMsg.Payload, &ack))
		return ack
	}

	// seq 1 succeeds -> ACK 1.
	a1 := sendAndRead(1)
	assert.Empty(t, a1.Error)
	assert.Equal(t, int64(1), a1.AckSeq)

	// seq 2 fails -> error ACK, cursor stays at 1.
	a2Fail := sendAndRead(2)
	assert.NotEmpty(t, a2Fail.Error)
	assert.Zero(t, a2Fail.AckSeq)

	// seq 3 arrives before seq 2 succeeded -> MUST be rejected (out_of_order_seq), NOT ACK 3!
	a3Skip := sendAndRead(3)
	assert.Equal(t, "out_of_order_seq", a3Skip.Error)
	assert.Zero(t, a3Skip.AckSeq)

	// Now seq 2 succeeds on retry, followed by seq 3.
	failSeq2.Store(false)
	a2OK := sendAndRead(2)
	assert.Empty(t, a2OK.Error)
	assert.Equal(t, int64(2), a2OK.AckSeq)

	a3OK := sendAndRead(3)
	assert.Empty(t, a3OK.Error)
	assert.Equal(t, int64(3), a3OK.AckSeq)
	assert.Equal(t, []int64{1, 2, 3}, processed)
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
			"Authorization":               []string{"Bearer " + rawToken},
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
	assert.Equal(t, int64(7), helloAck.AckedRuns[0].LastAckedSeq)

	gotEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusReady, gotEnv.Status)
	assert.Equal(t, "node-1", gotEnv.ConnectedNodeId)

	providers, err := st.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.Len(t, providers, 1)
	assert.Equal(t, model.AgentDriverCodex, providers[0].DriverKind)

	sendEnvelope(c1, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"hello"}`),
	})
	ack1 := readAck(c1)
	assert.Equal(t, run1.Id, ack1.RunID)
	assert.Equal(t, int64(1), ack1.AckSeq)

	sendEnvelope(c1, MsgRunnerEvent, 1, RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{"delta":"hello"}`),
	})
	ackDup := readAck(c1)
	assert.Equal(t, run1.Id, ackDup.RunID)
	assert.Equal(t, int64(1), ackDup.AckSeq)

	sendEnvelope(c1, MsgRunnerEvent, 2, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	ack2 := readAck(c1)
	assert.Equal(t, run1.Id, ack2.RunID)
	assert.Equal(t, int64(2), ack2.AckSeq)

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

	sendEnvelope(c2, MsgRunnerEvent, 2, RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: thread.Id,
		RunID:    run1.Id,
		Data:     json.RawMessage(`{}`),
	})
	ackReplay := readAck(c2)
	assert.Equal(t, run1.Id, ackReplay.RunID)
	assert.Equal(t, int64(2), ackReplay.AckSeq)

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
	assert.Equal(t, []int64{1, 2}, handledSeqs)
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

	hdr := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)

	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// Reconnect immediately before grace expires -> generation fencing must prevent old close from breaking active run!
	conn2, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)
	require.NoError(t, conn.Close())
	time.Sleep(100 * time.Millisecond)

	stillRunning, err := st.GetRun(rctx, run.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusWaitingApproval, stillRunning.Status, "superseded socket close must not trigger grace cleanup")
	assert.Zero(t, expiredCalled.Load())

	// Now drop the active conn2 unexpectedly -> grace expires and cleans up run + pending request.
	require.NoError(t, conn2.Close())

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

	events := pub.Events()
	foundDegraded := false
	for _, ev := range events {
		if ev.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated && ev.UserID == ownerID {
			foundDegraded = true
		}
	}
	assert.True(t, foundDegraded)
}

func TestBYOProvisioner(t *testing.T) {
	p := NewBYOProvisioner()
	assert.Equal(t, model.AgentProvisionerExternal, p.Kind())

	env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}
	ctx := context.Background()

	require.NoError(t, p.EnsureEnvironment(ctx, env, "raw-token"))
	require.NoError(t, p.Wake(ctx, env))
	require.NoError(t, p.Suspend(ctx, env))

	keys, err := p.SyncSecrets(ctx, env, map[string]string{"OPENAI_API_KEY": "sk-1"}, nil)
	assert.ErrorIs(t, err, ErrSecretsNotSupported)
	assert.Nil(t, keys)

	require.NoError(t, p.Destroy(ctx, env))
}

func TestRunnerGatewayRegisterRejectedWhenDisabled(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-disabled",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	var enabled atomic.Bool
	enabled.Store(false)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:     st,
		Logger:    logger,
		NodeID:    "node-1",
		IsEnabled: func() bool { return enabled.Load() },
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hdr := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	if err == nil {
		defer conn.Close()
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
		_, _, readErr := conn.ReadMessage()
		assert.Error(t, readErr, "disabled gateway must close socket immediately")
	} else {
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusNotFound, resp.StatusCode)
	}
	assert.False(t, gw.IsConnected(env.Id))
}

func TestRunnerGatewayRunLocksBoundedAndSendCommandSync(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-locks",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)
	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   env.OwnerUserId,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-1",
		OnEvent: func(ctx context.Context, envID string, evt *RunnerEventPayload, seq int64) error {
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hdr := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)
	defer conn.Close()

	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// 1. Unauthorized events with bogus run IDs must NEVER allocate runLocks entries.
	for i := 0; i < 5; i++ {
		rawEvt, _ := json.Marshal(RunnerEventPayload{
			Kind:  EventTextDelta,
			RunID: "nonexistent-" + model.NewId(),
			Data:  json.RawMessage(`{"delta":"x"}`),
		})
		require.NoError(t, conn.WriteJSON(Envelope{
			ID:      model.NewId(),
			Type:    MsgRunnerEvent,
			TS:      model.GetMillis(),
			Seq:     1,
			Payload: rawEvt,
		}))
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
		var ackEnv Envelope
		require.NoError(t, conn.ReadJSON(&ackEnv))
		var ack ServerAckPayload
		require.NoError(t, json.Unmarshal(ackEnv.Payload, &ack))
		assert.Equal(t, "unauthorized run", ack.Error)
	}
	gw.mu.Lock()
	assert.Empty(t, gw.runLocks, "unauthorized events must not allocate runLocks")
	gw.mu.Unlock()

	// 2. Authorized event acquires and releases its ref-counted lock, leaving runLocks empty afterward.
	rawValid, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"hi"}`),
	})
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Seq:     1,
		Payload: rawValid,
	}))
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
	var validAckEnv Envelope
	require.NoError(t, conn.ReadJSON(&validAckEnv))
	var validAck ServerAckPayload
	require.NoError(t, json.Unmarshal(validAckEnv.Payload, &validAck))
	assert.Empty(t, validAck.Error)
	assert.Equal(t, int64(1), validAck.AckSeq)

	require.Eventually(t, func() bool {
		gw.mu.Lock()
		defer gw.mu.Unlock()
		return len(gw.runLocks) == 0
	}, time.Second, 10*time.Millisecond, "ref-counted runLocks must be cleaned up once no goroutine holds the lock")

	// 3. SendCommandSync succeeds while connected and returns ErrRunnerNotConnected after disconnect.
	require.NoError(t, gw.SendCommandSync(context.Background(), env.Id, MsgServerInterruptTurn, ServerInterruptTurnPayload{
		RunID:    run.Id,
		ThreadID: thread.Id,
		Reason:   "test",
	}))
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
	var cmdEnv Envelope
	require.NoError(t, conn.ReadJSON(&cmdEnv))
	assert.Equal(t, MsgServerInterruptTurn, cmdEnv.Type)

	require.NoError(t, conn.Close())
	require.Eventually(t, func() bool { return !gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)
	err = gw.SendCommandSync(context.Background(), env.Id, MsgServerInterruptTurn, ServerInterruptTurnPayload{RunID: run.Id})
	assert.ErrorIs(t, err, ErrRunnerNotConnected)
}

func TestWriteLocalizedAppError(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/v4/harness/runner/ws", nil)
	req.Header.Set("Accept-Language", "en")
	rec := httptest.NewRecorder()
	WriteLocalizedAppError(rec, req, "connectHarnessRunnerWS", "api.agent_harness.disabled.app_error", http.StatusNotFound)

	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Contains(t, rec.Header().Get("Content-Type"), "application/json")
	var appErr model.AppError
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &appErr))
	assert.Equal(t, "api.agent_harness.disabled.app_error", appErr.Id)
	assert.Equal(t, http.StatusNotFound, appErr.StatusCode)
}

func TestRunnerGatewaySendCommandSyncAbortedNeverWritesToSocket(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-abort",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{Store: st, Logger: logger, NodeID: "node-1"})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()
	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// 1. Pre-canceled ctx returns context.Canceled immediately and writes nothing.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	err = gw.SendCommandSync(canceledCtx, env.Id, MsgServerRespondRequest, ServerRespondRequestPayload{RequestID: "ghost-1"})
	require.ErrorIs(t, err, context.Canceled)

	// 2. An already-aborted outboundMsg queued in sendCh is skipped by writePump and NEVER written to socket.
	gw.mu.Lock()
	rc := gw.conns[env.Id]
	gw.mu.Unlock()
	require.NotNil(t, rc)

	abortedState := &atomic.Int32{}
	abortedState.Store(outboundStateAborted)
	ghostEnv, _ := NewEnvelope(MsgServerRespondRequest, ServerRespondRequestPayload{RequestID: "ghost-2"})
	ghostBytes, _ := json.Marshal(ghostEnv)
	require.NoError(t, rc.enqueue(outboundMsg{data: ghostBytes, done: make(chan error, 1), state: abortedState}))

	// 3. Follow with a real command -> socket must receive ONLY the real command, never ghost-1 or ghost-2!
	require.NoError(t, gw.SendCommandSync(context.Background(), env.Id, MsgServerRespondRequest, ServerRespondRequestPayload{RequestID: "real-ok"}))

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(time.Second)))
	var received Envelope
	require.NoError(t, conn.ReadJSON(&received))
	assert.Equal(t, MsgServerRespondRequest, received.Type)
	var payload ServerRespondRequestPayload
	require.NoError(t, json.Unmarshal(received.Payload, &payload))
	assert.Equal(t, "real-ok", payload.RequestID)
}

func TestRunnerGatewayDisconnectKeepsNodeAndFencesHANode(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-ha-fence",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)
	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   env.OwnerUserId,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	var expiredCalled atomic.Int32
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Logger:                logger,
		NodeID:                "node-A",
		DisconnectGracePeriod: 120 * time.Millisecond,
		OnDisconnectExpired: func(ctx context.Context, envID string) {
			expiredCalled.Add(1)
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// Drop connection -> during grace window, connectednodeid MUST stay "node-A" (not cleared!).
	require.NoError(t, conn.Close())
	require.Eventually(t, func() bool {
		e, err := st.GetEnvironment(rctx, env.Id)
		return err == nil && e.Status == model.AgentEnvStatusDegraded && e.ConnectedNodeId == "node-A"
	}, time.Second, 10*time.Millisecond)

	// Simulate HA failover: node-B claims the environment BEFORE node-A's grace timer expires.
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-B", model.GetMillis()))

	// Wait past node-A's grace window -> node-A's SQL-fenced cleanup MUST NOT interrupt node-B's live run!
	time.Sleep(180 * time.Millisecond)

	gotRun, err := st.GetRun(rctx, run.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "node-A grace expiry must not interrupt run owned by node-B")
	gotEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "node-B", gotEnv.ConnectedNodeId)
	assert.Zero(t, expiredCalled.Load(), "node-A must not fire OnDisconnectExpired after node-B took ownership")
}

func TestRunnerGatewayMalformedWSUpgradeReturnsJSONAppError(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-bad-ws",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{Store: st, Logger: logger, NodeID: "node-1"})
	defer gw.Shutdown()

	// Valid auth headers, but NOT a valid WebSocket upgrade request -> Upgrader.Error must emit JSON AppError.
	req := httptest.NewRequest(http.MethodGet, "/api/v4/harness/runner/ws", nil)
	req.Header.Set("Authorization", "Bearer "+rawToken)
	req.Header.Set("X-Bettermost-Environment-Id", env.Id)
	rec := httptest.NewRecorder()
	gw.ServeRunnerWS(rec, req)

	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Contains(t, rec.Header().Get("Content-Type"), "application/json")
	var appErr model.AppError
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &appErr))
	assert.Equal(t, "api.agent_harness.ws_upgrade.app_error", appErr.Id)
	assert.Equal(t, http.StatusBadRequest, appErr.StatusCode)
}

// S12: Shutdown sends 1001 Going Away to runners and leaves ownership rows untouched.
func TestRunnerGatewayShutdownSendsGoingAwayAndKeepsOwnership(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-going-away",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-A",
	})

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()
	require.Eventually(t, func() bool {
		if !gw.IsConnected(env.Id) {
			return false
		}
		got, gerr := st.GetEnvironment(rctx, env.Id)
		return gerr == nil && got.ConnectedNodeId == "node-A"
	}, time.Second, 10*time.Millisecond)

	gw.Shutdown()

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))
	var readErr error
	for readErr == nil {
		_, _, readErr = conn.ReadMessage()
	}
	var closeErr *websocket.CloseError
	require.ErrorAs(t, readErr, &closeErr)
	assert.Equal(t, websocket.CloseGoingAway, closeErr.Code)

	got, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "node-A", got.ConnectedNodeId)
	assert.NotEqual(t, model.AgentEnvStatusDegraded, got.Status)
}

// Heartbeat writes are fenced on ConnectedNodeId: if another pod reclaimed or claimed the
// environment while the old socket remained open, the heartbeat does not overwrite DB ownership
// and retires the stale connection instead.
func TestHeartbeatRetiresConnWhenOwnershipLost(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-heartbeat-fenced",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	var onHeartbeatCalls atomic.Int32
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-A",
		OnHeartbeat: func(context.Context, string, *RunnerHeartbeatPayload) {
			onHeartbeatCalls.Add(1)
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	require.Eventually(t, func() bool {
		if !gw.IsConnected(env.Id) {
			return false
		}
		got, gerr := st.GetEnvironment(rctx, env.Id)
		return gerr == nil && got.ConnectedNodeId == "node-A"
	}, 2*time.Second, 10*time.Millisecond)

	// Simulate pod B taking over ownership (or a foreign sweep reclaiming it) while A's socket is open.
	podBHeartbeat := model.GetMillis() + 5000
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-B", podBHeartbeat))

	// When the stale connection on node-A sends a heartbeat
	hbPayload, err := json.Marshal(RunnerHeartbeatPayload{EnvironmentID: env.Id})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		Type:    MsgRunnerHeartbeat,
		ID:      "hb-1",
		Payload: hbPayload,
	}))

	// Then node-A retires the stale connection and leaves pod B's ownership untouched
	require.Eventually(t, func() bool { return !gw.IsConnected(env.Id) }, 2*time.Second, 10*time.Millisecond)
	got, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "node-B", got.ConnectedNodeId, "stale heartbeat must not overwrite successor owner")
	assert.Equal(t, podBHeartbeat, got.LastHeartbeatAt)
	assert.Zero(t, onHeartbeatCalls.Load(), "OnHeartbeat must not fire after losing ownership")
}

// S19: claiming ownership on runner connect also stamps the heartbeat, so a just-connected
// runner never looks stale to another pod's sweep.
func TestRegisterConnStampsHeartbeat(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-heartbeat-stamp",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)
	require.Zero(t, env.LastHeartbeatAt)

	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-A",
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	require.Eventually(t, func() bool {
		got, gerr := st.GetEnvironment(rctx, env.Id)
		return gerr == nil && got.ConnectedNodeId == "node-A"
	}, 2*time.Second, 10*time.Millisecond)

	got, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "node-A", got.ConnectedNodeId)
	assert.InDelta(t, model.GetMillis(), got.LastHeartbeatAt, 2000, "claim must stamp lastheartbeatat ~ now")
}

// Regression test for cross-pod mid-turn failover: when pod A dies after ACKing seq 1..5
// and the runner reconnects to pod B (empty in-memory seqTracker), pod B must seed seqTracker
// from runner.hello active_runs.last_acked_seq (and fallback cleanly for older runners on non-queued runs)
// without rejecting subsequent frames with out_of_order_seq, while still enforcing strict ordering afterwards.
func TestCrossPodFailoverSeqContinuity(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	userID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "env-failover-seq",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   userID,
		BotUserId:     model.NewId(),
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		DriverKind:    model.AgentDriverCodex,
		Title:         "failover-thread",
	})
	require.NoError(t, err)

	// Two already-running turns (simulating Pod A already processed seq 1..5 and died)
	// plus one queued turn (must still enforce seq == 1).
	runSeeded, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	runLegacy, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	runQueued, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusQueued,
	})
	require.NoError(t, err)

	var seenSeqs []int64
	var seenMu sync.Mutex
	gwB := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-B",
		OnEvent: func(_ context.Context, _ string, evt *RunnerEventPayload, seq int64) error {
			seenMu.Lock()
			seenSeqs = append(seenSeqs, seq)
			seenMu.Unlock()
			return nil
		},
	})
	defer gwB.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gwB.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	helloPayload, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:   env.Id,
		RunnerVersion:   "0.1.0",
		ProtocolVersion: ProtocolVersion,
		ActiveRuns: []ActiveRunCursor{
			{RunID: runSeeded.Id, LastSeq: 5, LastAckedSeq: 5},
			{RunID: runLegacy.Id, LastSeq: 4}, // older runner omitting LastAckedSeq
		},
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      "hello-b",
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: helloPayload,
	}))

	var helloAckEnv Envelope
	require.NoError(t, conn.ReadJSON(&helloAckEnv))
	var helloAck ServerAckPayload
	require.NoError(t, json.Unmarshal(helloAckEnv.Payload, &helloAck))
	require.Empty(t, helloAck.Error)
	ackedByRun := map[string]int64{}
	for _, a := range helloAck.AckedRuns {
		ackedByRun[a.RunID] = a.LastAckedSeq
	}
	assert.Equal(t, int64(5), ackedByRun[runSeeded.Id], "pod B must seed seqTracker from last_acked_seq")
	assert.Equal(t, int64(0), ackedByRun[runLegacy.Id])

	sendEventAndReadAck := func(runID string, seq int64) ServerAckPayload {
		t.Helper()
		payload, mErr := json.Marshal(RunnerEventPayload{
			Kind:     EventTextDelta,
			ThreadID: thread.Id,
			RunID:    runID,
			Data:     json.RawMessage(`{"delta":"ok"}`),
		})
		require.NoError(t, mErr)
		require.NoError(t, conn.WriteJSON(Envelope{
			ID:      model.NewId(),
			Type:    MsgRunnerEvent,
			TS:      model.GetMillis(),
			Seq:     seq,
			Payload: payload,
		}))
		var ackEnv Envelope
		require.NoError(t, conn.ReadJSON(&ackEnv))
		var ack ServerAckPayload
		require.NoError(t, json.Unmarshal(ackEnv.Payload, &ack))
		return ack
	}

	// Seeded run accepts seq=6 and seq=7, then strictly rejects out-of-order seq=9!
	ack6 := sendEventAndReadAck(runSeeded.Id, 6)
	assert.Empty(t, ack6.Error)
	assert.Equal(t, int64(6), ack6.AckSeq)

	ack7 := sendEventAndReadAck(runSeeded.Id, 7)
	assert.Empty(t, ack7.Error)
	assert.Equal(t, int64(7), ack7.AckSeq)

	ack9 := sendEventAndReadAck(runSeeded.Id, 9)
	assert.Equal(t, "out_of_order_seq", ack9.Error)

	// Legacy runner without last_acked_seq on an already-running run succeeds on first failover frame (seq=5),
	// then strictly enforces seq=6 and rejects seq=8.
	ackLeg5 := sendEventAndReadAck(runLegacy.Id, 5)
	assert.Empty(t, ackLeg5.Error)
	assert.Equal(t, int64(5), ackLeg5.AckSeq)

	ackLeg8 := sendEventAndReadAck(runLegacy.Id, 8)
	assert.Equal(t, "out_of_order_seq", ackLeg8.Error)

	// Queued run must STILL reject seq=2 if seq=1 was never processed.
	ackQueued2 := sendEventAndReadAck(runQueued.Id, 2)
	assert.Equal(t, "out_of_order_seq", ackQueued2.Error)

	// A -> B -> A ping-pong failover: runner returns to Pod B after another pod ACKed through seq=10.
	// Pod B holds retained cursor 7 and must advance monotonically to 10 so seq=11 succeeds.
	helloPingPong, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:           env.Id,
		RunnerVersion:           "0.1.0",
		ProtocolVersion:         ProtocolVersion,
		ActiveRunsAuthoritative: true,
		ActiveRuns: []ActiveRunCursor{
			{RunID: runSeeded.Id, LastSeq: 10, LastAckedSeq: 10},
		},
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      "hello-pingpong",
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: helloPingPong,
	}))
	var ppAckEnv Envelope
	require.NoError(t, conn.ReadJSON(&ppAckEnv))
	var ppAck ServerAckPayload
	require.NoError(t, json.Unmarshal(ppAckEnv.Payload, &ppAck))
	require.Len(t, ppAck.AckedRuns, 1)
	assert.Equal(t, int64(10), ppAck.AckedRuns[0].LastAckedSeq)

	ack11 := sendEventAndReadAck(runSeeded.Id, 11)
	assert.Empty(t, ack11.Error)
	assert.Equal(t, int64(11), ack11.AckSeq)

	seenMu.Lock()
	defer seenMu.Unlock()
	assert.Equal(t, []int64{6, 7, 5, 11}, seenSeqs)
}

// Regression test: if the first continuation event on a failover pod (seq=6) fails in OnEvent,
// the gateway must retain the baseline cursor (5) so seq=7 is rejected with out_of_order_seq
// while retrying seq=6 still succeeds.
func TestFailoverFirstEventFailureRetainsBaselineCursor(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	userID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "env-fail-first-seq",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)
	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   userID,
		BotUserId:     model.NewId(),
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		DriverKind:    model.AgentDriverCodex,
		Title:         "fail-first-seq",
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	var attempts atomic.Int32
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		Logger: logger,
		NodeID: "node-B",
		OnEvent: func(_ context.Context, _ string, _ *RunnerEventPayload, seq int64) error {
			if seq == 6 && attempts.Add(1) == 1 {
				return errors.New("transient db write error")
			}
			return nil
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	helloPayload, _ := json.Marshal(RunnerHelloPayload{
		EnvironmentID:   env.Id,
		RunnerVersion:   "0.1.0",
		ProtocolVersion: ProtocolVersion,
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "h1", Type: MsgRunnerHello, TS: model.GetMillis(), Payload: helloPayload}))
	var helloAck Envelope
	require.NoError(t, conn.ReadJSON(&helloAck))

	sendSeq := func(seq int64) ServerAckPayload {
		t.Helper()
		payload, _ := json.Marshal(RunnerEventPayload{
			Kind:     EventTextDelta,
			ThreadID: thread.Id,
			RunID:    run.Id,
			Data:     json.RawMessage(`{"delta":"x"}`),
		})
		require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: payload}))
		var envResp Envelope
		require.NoError(t, conn.ReadJSON(&envResp))
		var ack ServerAckPayload
		require.NoError(t, json.Unmarshal(envResp.Payload, &ack))
		return ack
	}

	// First attempt at seq=6 fails in OnEvent.
	ack6Fail := sendSeq(6)
	assert.Equal(t, "event processing failed", ack6Fail.Error)

	// seq=7 MUST be rejected rather than re-seeding baseline to 6 and bypassing failed seq=6!
	ack7 := sendSeq(7)
	assert.Equal(t, "out_of_order_seq", ack7.Error)

	// Retrying seq=6 succeeds, and then seq=7 succeeds.
	ack6Retry := sendSeq(6)
	assert.Empty(t, ack6Retry.Error)
	assert.Equal(t, int64(6), ack6Retry.AckSeq)

	ack7OK := sendSeq(7)
	assert.Empty(t, ack7OK.Error)
	assert.Equal(t, int64(7), ack7OK.AckSeq)
}

func TestRunnerGatewayDisconnectAfterRemoteOwnershipTakeoverDoesNotDeadlock(t *testing.T) {
	st := newMemHarnessStore()
	logger, _ := mlog.NewLogger()
	rctx := request.EmptyContext(logger)

	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "env-disconnect-ownership-lost",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	var lostCount atomic.Int32
	lostCh := make(chan string, 1)
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:                 st,
		Logger:                logger,
		NodeID:                "node-A",
		DisconnectGracePeriod: 5 * time.Second,
		OnOwnershipLost: func(envID string) {
			lostCount.Add(1)
			select {
			case lostCh <- envID:
			default:
			}
		},
	})
	defer gw.Shutdown()

	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	require.Eventually(t, func() bool { return gw.IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

	// Record an active sequence cursor on node-A so we can verify ownership-loss clears it.
	gw.seqs.record(env.Id, "run-active-1", 4, false, time.Now())

	// Node-B claims ownership in PostgreSQL BEFORE node-A's socket closes.
	_, err = st.ClaimEnvironmentOwnership(rctx, env.Id, "node-B", tokenHash, model.AgentEnvStatusReady, model.GetMillis())
	require.NoError(t, err)

	// Closing node-A's socket triggers handleDisconnect while holding envMutex(env.Id).
	// UpdateEnvironmentStatusIfOwnerMatches returns updated=false -> must call notifyOwnershipLostLocked
	// without self-deadlocking envMutex, cancel the grace timer, clear active seqs, and fire OnOwnershipLost.
	require.NoError(t, conn.Close())

	select {
	case lostEnvID := <-lostCh:
		assert.Equal(t, env.Id, lostEnvID)
	case <-time.After(2 * time.Second):
		t.Fatal("handleDisconnect deadlocked or failed to invoke OnOwnershipLost after remote takeover")
	}

	assert.Equal(t, int32(1), lostCount.Load())

	// Verify envMutex(env.Id) is released (can be acquired immediately) and grace timer + active seqs are cleared.
	lockAcquired := make(chan struct{})
	go func() {
		emu := gw.envMutex(env.Id)
		emu.Lock()
		emu.Unlock()
		close(lockAcquired)
	}()
	select {
	case <-lockAcquired:
	case <-time.After(2 * time.Second):
		t.Fatal("envMutex remained locked after handleDisconnect")
	}

	gw.mu.Lock()
	_, hasGraceTimer := gw.graceTimers[env.Id]
	gw.mu.Unlock()
	assert.False(t, hasGraceTimer, "grace timer must be canceled when ownership was already lost")

	gw.seqs.mu.Lock()
	_, hasActiveSeq := gw.seqs.active[envRunKey{envID: env.Id, runID: "run-active-1"}]
	gw.seqs.mu.Unlock()
	assert.False(t, hasActiveSeq, "stale active seq cursor must be cleared when ownership was lost")
}
