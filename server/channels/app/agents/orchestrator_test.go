// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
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
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type fakeAppHost struct {
	mu       sync.Mutex
	cfg      *model.Config
	logger   mlog.LoggerIFace
	pub      *fakeEventPublisher
	bot      *model.Bot
	channels map[string]*model.Channel
	posts    map[string]*model.Post
}

func newFakeAppHost() *fakeAppHost {
	cfg := &model.Config{}
	cfg.SetDefaults()
	cfg.HarnessSettings.Enable = new(true)
	logger, _ := mlog.NewLogger()
	return &fakeAppHost{
		cfg:      cfg,
		logger:   logger,
		pub:      &fakeEventPublisher{},
		channels: make(map[string]*model.Channel),
		posts:    make(map[string]*model.Post),
	}
}

func (h *fakeAppHost) Config() *model.Config          { return h.cfg }
func (h *fakeAppHost) Logger() mlog.LoggerIFace       { return h.logger }
func (h *fakeAppHost) Publish(e *model.WebSocketEvent) { h.pub.Publish(e) }

func (h *fakeAppHost) EnsureSystemAgentBot(_ request.CTX, username, displayName string) (*model.Bot, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.bot == nil {
		h.bot = &model.Bot{
			UserId:      model.NewId(),
			Username:    username,
			DisplayName: displayName,
			IsAgent:     true,
		}
	}
	return h.bot.Clone(), nil
}

func (h *fakeAppHost) GetOrCreateDirectChannel(_ request.CTX, userID, botUserID string) (*model.Channel, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	key := userID + "__" + botUserID
	if ch, ok := h.channels[key]; ok {
		return ch, nil
	}
	ch := &model.Channel{
		Id:   model.NewId(),
		Type: model.ChannelTypeDirect,
		Name: key,
	}
	h.channels[key] = ch
	return ch, nil
}

func (h *fakeAppHost) CreatePost(_ request.CTX, post *model.Post) (*model.Post, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	cp := post.Clone()
	if cp.Id == "" {
		cp.Id = model.NewId()
	}
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}
	cp.UpdateAt = cp.CreateAt
	h.posts[cp.Id] = cp
	return cp.Clone(), nil
}

func (h *fakeAppHost) GetPost(_ request.CTX, postID string) (*model.Post, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.posts[postID]
	if !ok {
		return nil, store.NewErrNotFound("Post", postID)
	}
	return p.Clone(), nil
}

func (h *fakeAppHost) UpdateResponsePost(_ request.CTX, postID string, message string, props model.StringInterface, _ bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.posts[postID]
	if !ok {
		return store.NewErrNotFound("Post", postID)
	}
	p.Message = message
	for k, v := range props {
		p.AddProp(k, v)
	}
	p.UpdateAt = model.GetMillis()
	return nil
}

func (h *fakeAppHost) GetReplyCount(_ request.CTX, rootPostID string) (int64, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var count int64
	for _, p := range h.posts {
		if p.RootId == rootPostID {
			count++
		}
	}
	return count, nil
}

func (h *fakeAppHost) GetFileInfo(_ request.CTX, fileID string) (*model.FileInfo, error) {
	return &model.FileInfo{Id: fileID, Name: "file.txt", MimeType: "text/plain", Size: 12}, nil
}

func connectTestRunner(t *testing.T, gw *RunnerGateway, rawToken, envID string, providers []*model.AgentProviderInstance) (*websocket.Conn, *httptest.Server, chan Envelope) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	t.Cleanup(ts.Close)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	hdr := http.Header{
		"Authorization":              []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{envID},
	}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	require.NoError(t, err)
	t.Cleanup(func() { conn.Close() })

	helloRaw, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:   envID,
		RunnerVersion:   "test-1",
		ProtocolVersion: 1,
		WorkspaceRoot:   "/workspace",
		Providers:       providers,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: helloRaw,
	}))

	// Read hello ACK
	var ackEnv Envelope
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))
	require.NoError(t, conn.ReadJSON(&ackEnv))
	require.Equal(t, MsgServerAck, ackEnv.Type)
	_ = conn.SetReadDeadline(time.Time{})

	cmds := make(chan Envelope, 32)
	go func() {
		for {
			var envMsg Envelope
			if err := conn.ReadJSON(&envMsg); err != nil {
				close(cmds)
				return
			}
			cmds <- envMsg
		}
	}()

	return conn, ts, cmds
}

func waitForCmd(t *testing.T, cmds <-chan Envelope, want MessageType) Envelope {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case msg, ok := <-cmds:
			require.True(t, ok, "runner ws closed while waiting for %s", want)
			if msg.Type == want {
				return msg
			}
		case <-deadline:
			t.Fatalf("timed out waiting for runner command %s", want)
		}
	}
}

func TestOrchestratorThreadLifecycleTitleAndArchive(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           NewBYOProvisioner(),
		DisconnectGracePeriod: 100 * time.Millisecond,
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	require.NotEmpty(t, rawToken)

	conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     false,
				SupportsInterrupt: true,
			},
		},
	})

	// Create thread with initial prompt -> fallback title + starts first run.
	longPrompt := "Please analyze the Go build pipeline and identify why integration tests are flaky on CI"
	thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: longPrompt,
	})
	require.NoError(t, err)
	require.NotNil(t, run)
	assert.Equal(t, model.AgentTitleSourceFallback, thread.TitleSource)
	assert.LessOrEqual(t, len([]rune(thread.Title)), 63)

	// Verify placeholder bot post has custom_llmbot type and harness props.
	respPost, err := host.GetPost(rctx, run.ResponsePostId)
	require.NoError(t, err)
	assert.Equal(t, model.PostTypeLLMBot, respPost.Type)
	assert.Equal(t, thread.Id, respPost.GetProp("conversation_id"))
	assert.Equal(t, run.Id, respPost.GetProp("harness_run_id"))
	assert.Equal(t, ownerID, respPost.GetProp("llm_requester_user_id"))

	// Runner receives server.start_turn.
	startCmd := waitForCmd(t, cmds, MsgServerStartTurn)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startCmd.Payload, &startPayload))
	assert.Equal(t, run.Id, startPayload.RunID)
	assert.Equal(t, longPrompt, startPayload.Prompt)

	// Runner emits run.started, text.delta, run.completed -> triggers server.generate_title!
	emitEvent := func(seq int64, kind RunnerEventKind, data any) {
		rawData, err := json.Marshal(data)
		require.NoError(t, err)
		evtRaw, err := json.Marshal(RunnerEventPayload{
			Kind:           kind,
			ThreadID:       thread.Id,
			RunID:          run.Id,
			NativeThreadID: "native-th-1",
			NativeTurnID:   "native-turn-1",
			Data:           rawData,
		})
		require.NoError(t, err)
		require.NoError(t, conn.WriteJSON(Envelope{
			ID:      model.NewId(),
			Type:    MsgRunnerEvent,
			TS:      model.GetMillis(),
			Seq:     seq,
			Payload: evtRaw,
		}))
	}

	emitEvent(1, EventRunStarted, map[string]any{})
	emitEvent(2, EventTextDelta, TextDeltaData{Delta: "Found the root cause."})
	emitEvent(3, EventRunCompleted, RunCompletedData{
		Usage: &model.AgentTokenUsage{InputTokens: 50, OutputTokens: 20, TotalTokens: 70},
	})

	genTitleCmd := waitForCmd(t, cmds, MsgServerGenerateTitle)
	var genTitlePayload ServerGenerateTitlePayload
	require.NoError(t, json.Unmarshal(genTitleCmd.Payload, &genTitlePayload))
	assert.Equal(t, thread.Id, genTitlePayload.ThreadID)

	// Runner responds with title.generated -> updates thread title with title_source=auto.
	titleRaw, _ := json.Marshal(TitleGeneratedData{Title: "Flaky CI Integration Tests"})
	titleEvtRaw, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventTitleGenerated,
		ThreadID: thread.Id,
		Data:     titleRaw,
	})
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Payload: titleEvtRaw,
	}))

	require.Eventually(t, func() bool {
		got, err := st.GetThread(rctx, thread.Id)
		return err == nil && got.Title == "Flaky CI Integration Tests" && got.TitleSource == model.AgentTitleSourceAuto
	}, 2*time.Second, 15*time.Millisecond)

	// User renames thread -> title_source becomes user; switching driver clears native_thread_id.
	newTitle := "My Custom Title"
	newDriver := model.AgentDriverClaude
	updated, err := orch.UpdateThread(rctx, thread.Id, UpdateThreadRequest{
		Title:      &newTitle,
		DriverKind: &newDriver,
	})
	require.NoError(t, err)
	assert.Equal(t, "My Custom Title", updated.Title)
	assert.Equal(t, model.AgentTitleSourceUser, updated.TitleSource)
	assert.Equal(t, model.AgentDriverClaude, updated.DriverKind)
	assert.Empty(t, updated.NativeThreadId, "switching driver_kind must clear native_thread_id for Context Handoff")

	// Archive thread -> sends server.unload_thread and sets archived_at > 0.
	archived, err := orch.ArchiveThread(rctx, thread.Id)
	require.NoError(t, err)
	assert.Greater(t, archived.ArchivedAt, int64(0))
	unloadCmd := waitForCmd(t, cmds, MsgServerUnloadThread)
	var unloadPayload ServerUnloadThreadPayload
	require.NoError(t, json.Unmarshal(unloadCmd.Payload, &unloadPayload))
	assert.Equal(t, thread.Id, unloadPayload.ThreadID)

	// Unarchive thread -> clears archived_at.
	unarchived, err := orch.UnarchiveThread(rctx, thread.Id)
	require.NoError(t, err)
	assert.Equal(t, int64(0), unarchived.ArchivedAt)
}

func TestOrchestratorQueueVsSteerAndApprovals(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           NewBYOProvisioner(),
		DisconnectGracePeriod: 100 * time.Millisecond,
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			Capabilities: model.ProviderCapabilities{
				SupportsSteer: true,
			},
		},
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude",
			Enabled:     true,
			Status:      "ready",
			Capabilities: model.ProviderCapabilities{
				SupportsSteer: false,
			},
		},
	})

	// 1. Provider with SupportsSteer=true -> second message sends server.steer_turn.
	thSteer, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverCodex,
		InitialPrompt: "Start task",
	})
	require.NoError(t, err)
	_ = waitForCmd(t, cmds, MsgServerStartTurn)

	// Simulate run.started so run1 is running.
	evtRaw, _ := json.Marshal(RunnerEventPayload{Kind: EventRunStarted, ThreadID: thSteer.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: evtRaw}))
	require.Eventually(t, func() bool {
		r, err := st.GetRun(rctx, run1.Id)
		return err == nil && r.Status == model.AgentRunStatusRunning
	}, time.Second, 10*time.Millisecond)

	steeredRun, err := orch.StartTurn(rctx, thSteer.Id, StartTurnRequest{Prompt: "Also check edge cases"})
	require.NoError(t, err)
	assert.Equal(t, run1.Id, steeredRun.Id)
	steerCmd := waitForCmd(t, cmds, MsgServerSteerTurn)
	var steerPayload ServerSteerTurnPayload
	require.NoError(t, json.Unmarshal(steerCmd.Payload, &steerPayload))
	assert.Equal(t, "Also check edge cases", steerPayload.Message)

	// 2. Approval request opened & resolved via RespondRuntimeRequest.
	reqOpenData, _ := json.Marshal(RequestOpenedData{
		NativeRequestID: "toolu_99",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Payload:         json.RawMessage(`{"name":"bash","arguments":{"cmd":"ls"}}`),
	})
	reqOpenRaw, _ := json.Marshal(RunnerEventPayload{Kind: EventRequestOpened, ThreadID: thSteer.Id, RunID: run1.Id, Data: reqOpenData})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 2, Payload: reqOpenRaw}))

	var pending []*model.AgentRuntimeRequest
	require.Eventually(t, func() bool {
		pending, err = st.ListPendingRequestsByThread(rctx, thSteer.Id)
		return err == nil && len(pending) == 1
	}, time.Second, 10*time.Millisecond)

	resolved, err := orch.RespondRuntimeRequest(rctx, pending[0].Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, resolved.Status)

	respCmd := waitForCmd(t, cmds, MsgServerRespondRequest)
	var respPayload ServerRespondRequestPayload
	require.NoError(t, json.Unmarshal(respCmd.Payload, &respPayload))
	assert.Equal(t, "toolu_99", respPayload.NativeRequestID)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, respPayload.Status)

	// 3. Provider with SupportsSteer=false -> second turn is queued and auto-dispatched on completion of first!
	thQueue, qRun1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverClaude,
		InitialPrompt: "First queued prompt",
	})
	require.NoError(t, err)
	_ = waitForCmd(t, cmds, MsgServerStartTurn)

	qStartRaw, _ := json.Marshal(RunnerEventPayload{Kind: EventRunStarted, ThreadID: thQueue.Id, RunID: qRun1.Id, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: qStartRaw}))
	require.Eventually(t, func() bool {
		r, err := st.GetRun(rctx, qRun1.Id)
		return err == nil && r.Status == model.AgentRunStatusRunning
	}, time.Second, 10*time.Millisecond)

	qRun2, err := orch.StartTurn(rctx, thQueue.Id, StartTurnRequest{Prompt: "Second prompt"})
	require.NoError(t, err)
	assert.NotEqual(t, qRun1.Id, qRun2.Id)
	assert.Equal(t, model.AgentRunStatusQueued, qRun2.Status)

	// Complete qRun1 -> qRun2 must be automatically dispatched!
	qDoneRaw, _ := json.Marshal(RunnerEventPayload{Kind: EventRunCompleted, ThreadID: thQueue.Id, RunID: qRun1.Id, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 2, Payload: qDoneRaw}))

	nextStart := waitForCmd(t, cmds, MsgServerStartTurn)
	var nextPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(nextStart.Payload, &nextPayload))
	assert.Equal(t, qRun2.Id, nextPayload.RunID)
	assert.Equal(t, "Second prompt", nextPayload.Prompt)
}

func TestOrchestratorStartCrashRecoveryAndBridgeAdapter(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	ownerID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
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

	staleRun, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	staleReq, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           staleRun.Id,
		AgentThreadId:   thread.Id,
		NativeRequestId: "stale_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
	})
	require.NoError(t, err)

	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
	})
	defer orch.Shutdown()

	require.NoError(t, orch.Start(rctx))

	gotRun, err := st.GetRun(rctx, staleRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
	assert.Equal(t, "server_restarted", gotRun.ErrorCode)

	gotReq, err := st.GetRuntimeRequest(rctx, staleReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReq.Status)

	// BridgeAdapter when HarnessSettings.Enable == true
	adapter := NewBridgeAdapter(orch)
	avail, reason := adapter.Status(rctx)
	assert.True(t, avail)
	assert.Empty(t, reason)

	agentsList, err := adapter.GetAgents(rctx, ownerID)
	require.NoError(t, err)
	require.Len(t, agentsList, 1)
	assert.True(t, agentsList[0].IsDefault)
	assert.Equal(t, "bettermost-agent", agentsList[0].Username)

	// Verify context handoff is populated when driver changed and prior completed runs exist.
	_, _ = st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusCompleted,
		CompletedAt:   model.GetMillis(),
	})
	handoff := orch.buildContextHandoff(rctx, thread, "driver_switch")
	require.NotNil(t, handoff)
	assert.Equal(t, "driver_switch", handoff.Reason)
	assert.NotEmpty(t, handoff.Summary)
}
