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
	"slices"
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
	mu                     sync.Mutex
	afterCreatePost        func()
	cfg                    *model.Config
	logger                 mlog.LoggerIFace
	pub                    *fakeEventPublisher
	bot                    *model.Bot
	channels               map[string]*model.Channel
	channelAccess          map[string]bool // key: "userID:channelID"; if nil/absent defaults to true when channel exists
	channelErr             error
	userErr                error
	posts                  map[string]*model.Post
	users                  map[string]*model.User
	files                  map[string]*model.FileInfo
	harnessAccessOverrides map[string]string
	updatePostErr          error
	getPostErr             error
	getPostCalls           int
	unboundFileID          string // CreatePost saves the post without this file
}

func newFakeAppHost() *fakeAppHost {
	cfg := &model.Config{}
	cfg.SetDefaults()
	cfg.HarnessSettings.Enable = new(true)
	logger, _ := mlog.NewLogger()
	return &fakeAppHost{
		cfg:                    cfg,
		logger:                 logger,
		pub:                    &fakeEventPublisher{},
		channels:               make(map[string]*model.Channel),
		posts:                  make(map[string]*model.Post),
		users:                  make(map[string]*model.User),
		files:                  make(map[string]*model.FileInfo),
		harnessAccessOverrides: make(map[string]string),
	}
}

func (f *fakeAppHost) GetUserAgentHarnessAccessOverride(_ request.CTX, userID string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.harnessAccessOverrides == nil {
		return model.UserAgentHarnessAccessInherit, nil
	}
	return model.NormalizeUserAgentHarnessAccess(f.harnessAccessOverrides[userID]), nil
}

func (h *fakeAppHost) Config() *model.Config           { return h.cfg }
func (h *fakeAppHost) Logger() mlog.LoggerIFace        { return h.logger }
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
	key := model.GetDMNameFromIds(userID, botUserID)
	if ch, ok := h.channels[key]; ok {
		return ch, nil
	}
	ch := &model.Channel{
		Id:   model.NewId(),
		Type: model.ChannelTypeDirect,
		Name: key,
	}
	h.channels[key] = ch
	h.channels[ch.Id] = ch
	return ch, nil
}

func (h *fakeAppHost) GetChannel(_ request.CTX, channelID string) (*model.Channel, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch, ok := h.channels[channelID]; ok {
		return ch, nil
	}
	return nil, store.NewErrNotFound("Channel", channelID)
}

func (h *fakeAppHost) GetUser(_ request.CTX, userID string) (*model.User, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.userErr != nil {
		return nil, h.userErr
	}
	if u, ok := h.users[userID]; ok {
		return u, nil
	}
	return &model.User{Id: userID, IsBot: false}, nil
}

func (h *fakeAppHost) CreatePost(_ request.CTX, post *model.Post) (*model.Post, error) {
	h.mu.Lock()
	if h.afterCreatePost != nil {
		defer h.afterCreatePost()
	}
	defer h.mu.Unlock()
	cp := post.Clone()
	if cp.Id == "" {
		cp.Id = model.NewId()
	}
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}
	cp.UpdateAt = cp.CreateAt
	cp.FileIds = slices.DeleteFunc(slices.Clone(cp.FileIds), func(id string) bool { return id == h.unboundFileID })
	h.posts[cp.Id] = cp
	return cp.Clone(), nil
}

func (h *fakeAppHost) GetPost(_ request.CTX, postID string) (*model.Post, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.getPostCalls++
	if h.getPostErr != nil {
		return nil, h.getPostErr
	}
	p, ok := h.posts[postID]
	if !ok {
		return nil, store.NewErrNotFound("Post", postID)
	}
	return p.Clone(), nil
}

func (h *fakeAppHost) UpdateResponsePost(_ request.CTX, postID string, message string, props model.StringInterface, _ bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.updatePostErr != nil {
		return h.updatePostErr
	}
	p, ok := h.posts[postID]
	if !ok {
		return store.NewErrNotFound("Post", postID)
	}
	if message != "" || p.Message == "" {
		p.Message = message
	}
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
	h.mu.Lock()
	defer h.mu.Unlock()
	if fi, ok := h.files[fileID]; ok {
		return fi, nil
	}
	return &model.FileInfo{Id: fileID, Name: "file.txt", MimeType: "text/plain", Size: 12}, nil
}

func (h *fakeAppHost) CanUserInvokeChannelAgent(_ request.CTX, userID, channelID string) (bool, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.channelErr != nil {
		return false, h.channelErr
	}
	ch, ok := h.channels[channelID]
	if !ok || ch == nil || ch.DeleteAt != 0 {
		return false, nil
	}
	if h.channelAccess != nil {
		allowed, found := h.channelAccess[userID+":"+channelID]
		return found && allowed, nil
	}
	return true, nil
}

func connectTestRunner(t *testing.T, gw *RunnerGateway, rawToken, envID string, providers []*model.AgentProviderInstance) (*websocket.Conn, *httptest.Server, chan Envelope) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
	t.Cleanup(ts.Close)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	hdr := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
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
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude",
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
			AuthStatus:  model.AgentAuthStatusAuthenticated,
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
			AuthStatus:  model.AgentAuthStatusAuthenticated,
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

func TestOrchestratorAnswerFiles(t *testing.T) {
	st, host := newMemHarnessStore(), newFakeAppHost()
	host.cfg.ServiceSettings.SiteURL = model.NewPointer("https://chat.example.com")
	orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner(), DisconnectGracePeriod: 100 * time.Millisecond})
	t.Cleanup(orch.Shutdown)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{{
		DriverKind: model.AgentDriverCodex, InstanceKey: "default", DisplayName: "Codex", Enabled: true,
		Status: "ready", AuthStatus: model.AgentAuthStatusAuthenticated,
	}})
	thread, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex, InitialPrompt: "Start"})
	require.NoError(t, err)
	_ = waitForCmd(t, cmds, MsgServerStartTurn)

	addSizedFile := func(creatorID, channelID, postID string, size int64) string {
		id := model.NewId()
		host.mu.Lock()
		defer host.mu.Unlock()
		host.files[id] = &model.FileInfo{Id: id, CreatorId: creatorID, ChannelId: channelID, PostId: postID, Name: "shot.png", MimeType: "image/png", Size: size}
		return id
	}
	addFile := func(creatorID, channelID, postID string) string {
		return addSizedFile(creatorID, channelID, postID, 6)
	}
	ask := func() string {
		req, cErr := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId: run.Id, AgentThreadId: thread.Id, NativeRequestId: model.NewId(),
			Kind: model.AgentRuntimeRequestKindUserInput, Status: model.AgentRuntimeRequestStatusPending,
			Payload: json.RawMessage(`{"questions":[{"id":"q1","question":"Which one?"}]}`),
		})
		require.NoError(t, cErr)
		return req.Id
	}
	answer := func(reqID string, fileIDs ...string) error {
		raw, mErr := json.Marshal(map[string]any{"answers": map[string]any{"q1": map[string]any{"custom": "This one", "file_ids": fileIDs}}})
		require.NoError(t, mErr)
		_, rErr := orch.RespondRuntimeRequest(rctx, reqID, model.AgentRuntimeRequestStatusAnswered, raw)
		return rErr
	}

	// Only the owner's own files from this conversation may reach the agent.
	otherPost, err := host.CreatePost(rctx, &model.Post{UserId: ownerID, ChannelId: thread.ChannelId, RootId: model.NewId()})
	require.NoError(t, err)
	reqID := ask()
	for name, fileID := range map[string]string{
		"other author":  addFile(model.NewId(), thread.ChannelId, ""),
		"other channel": addFile(ownerID, model.NewId(), ""),
		"other thread":  addFile(ownerID, thread.ChannelId, otherPost.Id),
	} {
		require.ErrorIs(t, answer(reqID, fileID), ErrInvalidAnswerFiles, name)
	}

	// The runner downloads all files or none, so files over its limits would all be lost.
	sized := func(mb int64) string { return addSizedFile(ownerID, thread.ChannelId, "", mb<<20) }
	require.ErrorIs(t, answer(reqID, sized(26)), ErrInvalidAnswerFiles)
	require.ErrorIs(t, answer(reqID, sized(20), sized(20), sized(20)), ErrInvalidAnswerFiles)

	fileID := addFile(ownerID, thread.ChannelId, "")
	require.NoError(t, answer(reqID, fileID))
	var sent ServerRespondRequestPayload
	require.NoError(t, json.Unmarshal(waitForCmd(t, cmds, MsgServerRespondRequest).Payload, &sent))
	assert.Equal(t, reqID, sent.RequestID)
	assert.Equal(t, []TurnAttachment{{ID: fileID, Name: "shot.png", MimeType: "image/png", Size: 6}}, sent.Attachments)
	assert.NotEmpty(t, sent.APIBaseURL)
	verified, err := orch.VerifyScopedRunToken(rctx, sent.ScopedRunToken, ScopeAttachmentsRead)
	require.NoError(t, err)
	assert.Equal(t, []string{fileID}, verified.Claims.AllowedFileIDs)

	// The files stay in the conversation as the owner's reply.
	var saved []*model.Post
	host.mu.Lock()
	for _, post := range host.posts {
		if slices.Contains(post.FileIds, fileID) {
			saved = append(saved, post)
		}
	}
	host.mu.Unlock()
	require.Len(t, saved, 1)
	assert.Equal(t, ownerID, saved[0].UserId)
	assert.Equal(t, thread.RootPostId, saved[0].RootId)
	assert.Equal(t, "This one", saved[0].Message)

	// A retry after a failed send finds the file already in the owner's reply here.
	retry := addFile(ownerID, thread.ChannelId, saved[0].Id)
	require.NoError(t, answer(ask(), retry))
	_ = waitForCmd(t, cmds, MsgServerRespondRequest)

	// A file missing from the saved reply must not reach the agent unseen; the question stays open.
	reqID = ask()
	lost := addFile(ownerID, thread.ChannelId, "")
	host.mu.Lock()
	host.unboundFileID = lost
	host.mu.Unlock()
	require.Error(t, answer(reqID, lost))
	req, err := st.GetRuntimeRequest(rctx, reqID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, req.Status)
}

func TestOrchestratorSteerDelivery(t *testing.T) {
	type fixture struct {
		st     *memHarnessStore
		host   *fakeAppHost
		orch   *Orchestrator
		rctx   request.CTX
		conn   *websocket.Conn
		cmds   chan Envelope
		thread *model.AgentThread
		run    *model.AgentRun
	}
	sendEvent := func(t *testing.T, f *fixture, seq int64, evt RunnerEventPayload) {
		t.Helper()
		if evt.Data == nil {
			evt.Data = json.RawMessage(`{}`)
		}
		raw, err := json.Marshal(evt)
		require.NoError(t, err)
		require.NoError(t, f.conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: raw}))
	}
	setup := func(t *testing.T) *fixture {
		t.Helper()
		f := &fixture{st: newMemHarnessStore(), host: newFakeAppHost()}
		f.orch = NewOrchestrator(OrchestratorConfig{
			Store:                 f.st,
			Host:                  f.host,
			Provisioner:           NewBYOProvisioner(),
			DisconnectGracePeriod: 100 * time.Millisecond,
		})
		t.Cleanup(f.orch.Shutdown)
		f.rctx = request.EmptyContext(f.host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := f.orch.EnsureUserEnvironment(f.rctx, ownerID)
		require.NoError(t, err)
		f.conn, _, f.cmds = connectTestRunner(t, f.orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{{
			DriverKind:   model.AgentDriverCodex,
			InstanceKey:  "default",
			DisplayName:  "Codex",
			Enabled:      true,
			Status:       "ready",
			AuthStatus:   model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{SupportsSteer: true},
		}})
		f.thread, f.run, err = f.orch.CreateThread(f.rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Start task",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, f.cmds, MsgServerStartTurn)
		sendEvent(t, f, 1, RunnerEventPayload{Kind: EventRunStarted, ThreadID: f.thread.Id, RunID: f.run.Id})
		require.Eventually(t, func() bool {
			r, gErr := f.st.GetRun(f.rctx, f.run.Id)
			return gErr == nil && r.Status == model.AgentRunStatusRunning
		}, time.Second, 10*time.Millisecond)
		return f
	}
	steerPayload := func(t *testing.T, f *fixture) ServerSteerTurnPayload {
		t.Helper()
		var p ServerSteerTurnPayload
		require.NoError(t, json.Unmarshal(waitForCmd(t, f.cmds, MsgServerSteerTurn).Payload, &p))
		return p
	}
	requireThreadPost := func(t *testing.T, f *fixture, postID, message string) {
		t.Helper()
		post, err := f.host.GetPost(f.rctx, postID)
		require.NoError(t, err)
		assert.Equal(t, message, post.Message)
		assert.Equal(t, f.thread.OwnerUserId, post.UserId)
		assert.Equal(t, f.thread.RootPostId, post.RootId)
	}
	undelivered := func(steerID string) json.RawMessage {
		return json.RawMessage(`{"steer_id":"` + steerID + `"}`)
	}

	t.Run("a steer stays in the conversation", func(t *testing.T) {
		f := setup(t)
		require.NoError(t, f.orch.SteerThread(f.rctx, f.thread.Id, "Use euros"))
		p := steerPayload(t, f)
		assert.Equal(t, "Use euros", p.Message)
		requireThreadPost(t, f, p.SteerID, "Use euros")

		_, err := f.orch.StartTurn(f.rctx, f.thread.Id, StartTurnRequest{Prompt: "And dollars"})
		require.NoError(t, err)
		requireThreadPost(t, f, steerPayload(t, f).SteerID, "And dollars")
	})

	t.Run("queue waits for the current run instead of steering it", func(t *testing.T) {
		f := setup(t)
		queued, err := f.orch.StartTurn(f.rctx, f.thread.Id, StartTurnRequest{Prompt: "Next task", Queue: true})
		require.NoError(t, err)
		assert.NotEqual(t, f.run.Id, queued.Id)
		assert.Equal(t, model.AgentRunStatusQueued, queued.Status)

		sendEvent(t, f, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: f.thread.Id, RunID: f.run.Id})
		var start ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(waitForCmd(t, f.cmds, MsgServerStartTurn).Payload, &start))
		assert.Equal(t, queued.Id, start.RunID)
	})

	t.Run("an undelivered steer runs once as the next turn", func(t *testing.T) {
		f := setup(t)
		require.NoError(t, f.orch.SteerThread(f.rctx, f.thread.Id, "Use euros"))
		steerID := steerPayload(t, f).SteerID
		evt := RunnerEventPayload{Kind: EventSteerUndelivered, ThreadID: f.thread.Id, Data: undelivered(steerID)}
		sendEvent(t, f, 0, evt)
		sendEvent(t, f, 0, evt)
		sendEvent(t, f, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: f.thread.Id, RunID: f.run.Id})

		var start ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(waitForCmd(t, f.cmds, MsgServerStartTurn).Payload, &start))
		assert.Equal(t, "Use euros", start.Prompt)
		runs, err := f.st.ListRunsByThread(f.rctx, f.thread.Id, 0)
		require.NoError(t, err)
		require.Len(t, runs, 2)
	})

	t.Run("an undelivered steer follows the rules of a reply in its channel", func(t *testing.T) {
		f := setup(t)
		bot, err := f.orch.EnsureSystemAgentBot(f.rctx)
		require.NoError(t, err)
		text := "@" + bot.Username + " use euros"
		post, err := f.host.CreatePost(f.rctx, &model.Post{
			UserId: f.thread.OwnerUserId, ChannelId: f.thread.ChannelId, RootId: f.thread.RootPostId, Message: text,
		})
		require.NoError(t, err)
		runs := func() []*model.AgentRun {
			list, lErr := f.st.ListRunsByThread(f.rctx, f.thread.Id, 0)
			require.NoError(t, lErr)
			return list
		}
		requeue := func() error {
			return f.orch.onRunnerEvent(f.rctx.Context(), f.thread.EnvironmentId, &RunnerEventPayload{
				Kind: EventSteerUndelivered, ThreadID: f.thread.Id, Data: undelivered(post.Id),
			}, 0)
		}
		nextPrompt := func() string {
			sendEvent(t, f, 2, RunnerEventPayload{Kind: EventRunCompleted, ThreadID: f.thread.Id, RunID: f.run.Id})
			var start ServerStartTurnPayload
			require.NoError(t, json.Unmarshal(waitForCmd(t, f.cmds, MsgServerStartTurn).Payload, &start))
			return start.Prompt
		}

		// A failed lookup is not a refusal: the runner has to send the event again.
		f.host.mu.Lock()
		f.host.userErr = errors.New("db down")
		f.host.mu.Unlock()
		require.Error(t, requeue())
		f.host.mu.Lock()
		f.host.userErr = nil
		f.host.channels[f.thread.ChannelId] = &model.Channel{Id: f.thread.ChannelId, Type: model.ChannelTypeOpen}
		f.host.mu.Unlock()

		require.NoError(t, requeue())
		require.Len(t, runs(), 1, "channel mentions are off")

		f.host.cfg.HarnessSettings.EnableChannelMentions = new(true)
		f.host.mu.Lock()
		f.host.channelAccess = map[string]bool{}
		f.host.mu.Unlock()
		require.NoError(t, requeue())
		require.Len(t, runs(), 1, "the owner left the channel")

		f.host.mu.Lock()
		f.host.channelAccess = nil
		f.host.mu.Unlock()
		require.NoError(t, requeue())
		require.Len(t, runs(), 2)
		assert.Equal(t, "use euros", nextPrompt())

		// In a private conversation the text is the prompt as written.
		f = setup(t)
		require.NoError(t, f.orch.SteerThread(f.rctx, f.thread.Id, text))
		post.Id = steerPayload(t, f).SteerID
		require.NoError(t, requeue())
		assert.Equal(t, text, nextPrompt())
	})

	t.Run("Stop drops the steers sent before it, but not the ones sent after", func(t *testing.T) {
		for name, stop := range map[string]func(*fixture) error{
			"thread": func(f *fixture) error { return f.orch.InterruptThread(f.rctx, f.thread.Id, "user_interrupted") },
			"post":   func(f *fixture) error { return f.orch.InterruptByResponsePost(f.rctx, f.run.ResponsePostId) },
			"runner offline": func(f *fixture) error {
				_ = f.conn.Close()
				require.Eventually(t, func() bool { return !f.orch.Gateway().IsConnected(f.thread.EnvironmentId) }, time.Second, 5*time.Millisecond)
				return f.orch.InterruptThread(f.rctx, f.thread.Id, "user_interrupted")
			},
		} {
			t.Run(name, func(t *testing.T) {
				f := setup(t)
				require.NoError(t, stop(f))
				now := model.GetMillis()
				requeue := func(createAt int64) int {
					post, err := f.host.CreatePost(f.rctx, &model.Post{
						UserId: f.thread.OwnerUserId, ChannelId: f.thread.ChannelId, RootId: f.thread.RootPostId,
						Message: "x", CreateAt: createAt,
					})
					require.NoError(t, err)
					require.NoError(t, f.orch.onRunnerEvent(f.rctx.Context(), f.thread.EnvironmentId, &RunnerEventPayload{
						Kind: EventSteerUndelivered, ThreadID: f.thread.Id, Data: undelivered(post.Id),
					}, 0))
					runs, err := f.st.ListRunsByThread(f.rctx, f.thread.Id, 0)
					require.NoError(t, err)
					return len(runs)
				}
				assert.Equal(t, 1, requeue(now-60_000))
				assert.Equal(t, 2, requeue(now+1))
			})
		}
	})

	t.Run("the runner is asked to repeat an event only when its thread could not be loaded", func(t *testing.T) {
		st := &failingAgentStoreWrapper{memHarnessStore: newMemHarnessStore()}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		t.Cleanup(orch.Shutdown)
		rctx := request.EmptyContext(host.Logger())
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, model.NewId())
		require.NoError(t, err)
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		ackError := func() string {
			raw, mErr := json.Marshal(RunnerEventPayload{Kind: EventSteerUndelivered, ThreadID: model.NewId(), Data: undelivered(model.NewId())})
			require.NoError(t, mErr)
			id := model.NewId()
			require.NoError(t, conn.WriteJSON(Envelope{ID: id, Type: MsgRunnerEvent, TS: model.GetMillis(), Payload: raw}))
			for {
				var ack ServerAckPayload
				require.NoError(t, json.Unmarshal(waitForCmd(t, cmds, MsgServerAck).Payload, &ack))
				if ack.RefID == id {
					return ack.Error
				}
			}
		}
		st.mu.Lock()
		st.getThreadFailCount = 1
		st.mu.Unlock()
		assert.Equal(t, "event processing failed", ackError())
		assert.Equal(t, "unauthorized thread", ackError())
	})

	t.Run("a steer that could not be sent does not run after a Stop that followed it", func(t *testing.T) {
		f := setup(t)
		f.host.afterCreatePost = func() {
			f.host.afterCreatePost = nil
			time.Sleep(2 * time.Millisecond) // Post times are in milliseconds.
			require.NoError(t, f.orch.InterruptThread(f.rctx, f.thread.Id, "user_interrupted"))
			_ = f.conn.Close()
			require.Eventually(t, func() bool { return !f.orch.Gateway().IsConnected(f.thread.EnvironmentId) }, time.Second, 5*time.Millisecond)
		}
		require.NoError(t, f.orch.SteerThread(f.rctx, f.thread.Id, "Use euros"))
		runs, err := f.st.ListRunsByThread(f.rctx, f.thread.Id, 0)
		require.NoError(t, err)
		require.Len(t, runs, 1)
	})

	t.Run("a runner cannot start a turn from a post the owner did not write in this thread", func(t *testing.T) {
		f := setup(t)
		for name, post := range map[string]*model.Post{
			"other author": {UserId: model.NewId(), ChannelId: f.thread.ChannelId, RootId: f.thread.RootPostId, Message: "x"},
			"other thread": {UserId: f.thread.OwnerUserId, ChannelId: f.thread.ChannelId, RootId: model.NewId(), Message: "x"},
			"edited":       {UserId: f.thread.OwnerUserId, ChannelId: f.thread.ChannelId, RootId: f.thread.RootPostId, Message: "x", EditAt: 1},
			"deleted":      {UserId: f.thread.OwnerUserId, ChannelId: f.thread.ChannelId, RootId: f.thread.RootPostId, Message: "x", DeleteAt: 1},
		} {
			saved, err := f.host.CreatePost(f.rctx, post)
			require.NoError(t, err)
			_ = f.orch.onRunnerEvent(f.rctx.Context(), f.thread.EnvironmentId, &RunnerEventPayload{
				Kind: EventSteerUndelivered, ThreadID: f.thread.Id, Data: undelivered(saved.Id),
			}, 0)
			runs, err := f.st.ListRunsByThread(f.rctx, f.thread.Id, 0)
			require.NoError(t, err)
			require.Len(t, runs, 1, name)
		}
	})
}

func TestOrchestratorStartCrashRecoveryAndBridgeAdapter(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	ownerID := model.NewId()
	staleEnv, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     ownerID,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		ConnectedNodeId: "node-1",
	})
	require.NoError(t, err)

	otherOwner := model.NewId()
	otherNodeEnv, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     otherOwner,
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		ConnectedNodeId: "node-2",
		LastHeartbeatAt: model.GetMillis(),
	})
	require.NoError(t, err)

	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   ownerID,
		EnvironmentId: staleEnv.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)

	otherNodeThread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   otherOwner,
		EnvironmentId: otherNodeEnv.Id,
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

	otherNodeRun, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: otherNodeThread.Id,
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

	// A dead pod's env (node-3, last active long ago) is recovered by any pod via the
	// heartbeat-fenced stale-owner sweep.
	deadNode := newSweepFixture(t, st, rctx, "node-3")
	backdateEnv(t, st, deadNode.env.Id, 5*time.Minute)

	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
		NodeID:      "node-1",
	})
	defer orch.Shutdown()

	// Disabled harness must NOT run crash recovery on Start.
	host.cfg.HarnessSettings.Enable = new(false)
	require.NoError(t, orch.Start(rctx))
	stillActiveWhenDisabled, err := st.GetRun(rctx, staleRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, stillActiveWhenDisabled.Status)
	deadNodeRunWhenDisabled, err := st.GetRun(rctx, deadNode.run.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, deadNodeRunWhenDisabled.Status)

	// Enabled harness recovers node-1's own rows unconditionally and node-3's stale rows, and
	// leaves node-2's live (fresh heartbeat) run untouched!
	host.cfg.HarnessSettings.Enable = new(true)
	require.NoError(t, orch.Start(rctx))

	gotRun, err := st.GetRun(rctx, staleRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, gotRun.Status)
	assert.Equal(t, "server_restarted", gotRun.ErrorCode)

	gotOtherNodeRun, err := st.GetRun(rctx, otherNodeRun.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, gotOtherNodeRun.Status, "startup recovery must not interrupt runs on another live cluster node")

	gotReq, err := st.GetRuntimeRequest(rctx, staleReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReq.Status)

	gotOwnEnv, err := st.GetEnvironment(rctx, staleEnv.Id)
	require.NoError(t, err)
	assert.Empty(t, gotOwnEnv.ConnectedNodeId)
	assert.Equal(t, model.AgentEnvStatusDegraded, gotOwnEnv.Status)

	gotOtherNodeEnv, err := st.GetEnvironment(rctx, otherNodeEnv.Id)
	require.NoError(t, err)
	assert.Equal(t, "node-2", gotOtherNodeEnv.ConnectedNodeId, "a live node keeps its environment")

	assertReclaimed(t, st, rctx, deadNode)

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

	// Verify context handoff is populated when driver changed and prior completed runs with content exist.
	trigPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    ownerID,
		ChannelId: thread.ChannelId,
		RootId:    thread.RootPostId,
		Message:   "Prior user prompt",
	})
	require.NoError(t, err)
	respPost, err := host.CreatePost(rctx, &model.Post{
		Type:      model.PostTypeLLMBot,
		UserId:    thread.BotUserId,
		ChannelId: thread.ChannelId,
		RootId:    thread.RootPostId,
		Message:   "Prior assistant response",
	})
	require.NoError(t, err)
	_, err = st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  thread.Id,
		TriggerPostId:  trigPost.Id,
		ResponsePostId: respPost.Id,
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusCompleted,
		CompletedAt:    model.GetMillis(),
	})
	require.NoError(t, err)
	handoff := orch.buildContextHandoff(rctx, thread, "driver_switch")
	require.NotNil(t, handoff)
	assert.Equal(t, "driver_switch", handoff.Reason)
	assert.NotEmpty(t, handoff.Summary)
	require.Len(t, handoff.RecentTurns, 2)
}

func TestOrchestratorReviewRegressions(t *testing.T) {
	t.Run("attachments use saved post scope and id JSON field", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		validFileID := model.NewId()
		foreignFileID := model.NewId()
		otherChannelID := model.NewId()

		host.files[validFileID] = &model.FileInfo{Id: validFileID, CreatorId: ownerID, Name: "allowed.txt", MimeType: "text/plain", Size: 42}
		host.files[foreignFileID] = &model.FileInfo{Id: foreignFileID, PostId: model.NewId(), ChannelId: otherChannelID, CreatorId: model.NewId(), Name: "secret-other-user.txt", MimeType: "text/plain", Size: 99}

		_, _, err = orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Inspect attachment",
			FileIDs:       []string{validFileID, foreignFileID},
		})
		require.NoError(t, err)

		startCmd := waitForCmd(t, cmds, MsgServerStartTurn)
		// Verify wire JSON uses "id" (not "file_id") and excludes foreignFileID.
		assert.Contains(t, string(startCmd.Payload), `"id":"`+validFileID+`"`)
		assert.NotContains(t, string(startCmd.Payload), `"file_id"`)
		assert.NotContains(t, string(startCmd.Payload), foreignFileID)
		assert.NotContains(t, string(startCmd.Payload), "secret-other-user.txt")
	})

	t.Run("no steer on queued run, stop targets single run, and archive never interrupts queued runs", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Runner NOT connected yet: first turn stays queued (not dispatched).
		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Queued prompt 1",
		})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, run1.Status)

		// Second prompt while run1 is queued must NOT steer run1 -> queues run2.
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Queued prompt 2"})
		require.NoError(t, err)
		assert.NotEqual(t, run1.Id, run2.Id)
		assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

		// Stop ONLY run2 by its response_post_id -> run1 MUST remain queued!
		require.NoError(t, orch.InterruptByResponsePost(rctx, run2.ResponsePostId))
		gotRun1, err := st.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, gotRun1.Status, "stopping run2 must not interrupt run1")
		gotRun2, err := st.GetRun(rctx, run2.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotRun2.Status)

		// Archive while run1 is queued -> cancels run1 locally; connecting runner afterward must NOT dispatch it!
		_, err = orch.ArchiveThread(rctx, th.Id)
		require.NoError(t, err)
		gotRun1AfterArchive, err := st.GetRun(rctx, run1.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotRun1AfterArchive.Status)

		// Connect runner now -> no start_turn or interrupt_turn should be sent for the archived queued run.
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		select {
		case msg := <-cmds:
			t.Fatalf("unexpected command sent after archive: %s", msg.Type)
		case <-time.After(60 * time.Millisecond):
		}
	})

	t.Run("approval fails with ErrRunnerNotConnected when runner offline without burning pending request", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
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
			Status:        model.AgentRunStatusWaitingApproval,
		})
		require.NoError(t, err)
		req, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId:           run.Id,
			AgentThreadId:   th.Id,
			NativeRequestId: "offline_req_1",
			Kind:            model.AgentRuntimeRequestKindApproval,
		})
		require.NoError(t, err)

		// Runner is offline -> MUST fail with ErrRunnerNotConnected and keep request pending in DB!
		_, err = orch.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
		require.ErrorIs(t, err, ErrRunnerNotConnected)

		stillPending, err := st.GetRuntimeRequest(rctx, req.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillPending.Status)
	})

	t.Run("runner error paths sanitized and completed text turn item is not duplicated in conversation", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		// Part A: completed text item + text.delta + run.completed -> no duplicate text!
		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Say hello once",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		sendEvt := func(runID string, seq int64, kind RunnerEventKind, data any) {
			rawData, _ := json.Marshal(data)
			rawEvt, _ := json.Marshal(RunnerEventPayload{Kind: kind, ThreadID: th.Id, RunID: runID, Data: rawData})
			require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: rawEvt}))
		}
		sendEvt(run1.Id, 1, EventRunStarted, map[string]any{})
		sendEvt(run1.Id, 2, EventTextDelta, TextDeltaData{Delta: "Hello once!"})
		sendEvt(run1.Id, 3, EventItemUpsert, ItemUpsertData{
			NativeItemID: "txt_1",
			Ordinal:      1,
			Kind:         model.AgentTurnItemKindText,
			Status:       model.AgentTurnItemStatusCompleted,
			Payload:      json.RawMessage(`{"text":"Hello once!"}`),
		})
		sendEvt(run1.Id, 4, EventRunCompleted, RunCompletedData{})

		require.Eventually(t, func() bool {
			r, err := st.GetRun(rctx, run1.Id)
			return err == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		conv, err := orch.GetConversation(rctx, th.Id)
		require.NoError(t, err)
		require.Len(t, conv.Rounds, 1)
		assert.Equal(t, "Hello once!", conv.Rounds[0].Text, "completed text turn item must not be duplicated by finalizeRun")

		// Part B: run.failed with internal filesystem path -> sanitized in DB & post!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Trigger workspace error"})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		sendEvt(run2.Id, 1, EventRunStarted, map[string]any{})
		sendEvt(run2.Id, 2, EventRunFailed, RunFailedData{
			ErrorCode:    "workspace_error",
			ErrorMessage: "EACCES: open /workspace/private/repo/.git/config failed",
		})

		require.Eventually(t, func() bool {
			r, err := st.GetRun(rctx, run2.Id)
			return err == nil && r.Status == model.AgentRunStatusFailed
		}, 2*time.Second, 15*time.Millisecond)

		failedRun, err := st.GetRun(rctx, run2.Id)
		require.NoError(t, err)
		assert.NotContains(t, failedRun.ErrorMessage, "/workspace")
		assert.Equal(t, "A workspace configuration error occurred while running the agent.", failedRun.ErrorMessage)

		respPost, err := host.GetPost(rctx, run2.ResponsePostId)
		require.NoError(t, err)
		assert.NotContains(t, respPost.Message, "/workspace")
	})
}

type faultyHarnessStore struct {
	*memHarnessStore
	fmu                sync.Mutex
	updateRunStatusErr error
	upsertTurnItemErr  error
	resolveRequestErr  error
	updateThreadErr    error
}

func (f *faultyHarnessStore) UpdateRunStatus(rctx request.CTX, id string, status model.AgentRunStatus, nativeTurnID string, errorCode string, errorMessage string, usage *model.AgentTokenUsage, completedAt int64) error {
	f.fmu.Lock()
	err := f.updateRunStatusErr
	f.fmu.Unlock()
	if err != nil {
		return err
	}
	return f.memHarnessStore.UpdateRunStatus(rctx, id, status, nativeTurnID, errorCode, errorMessage, usage, completedAt)
}

func (f *faultyHarnessStore) UpsertTurnItem(rctx request.CTX, item *model.AgentTurnItem) (*model.AgentTurnItem, error) {
	f.fmu.Lock()
	err := f.upsertTurnItemErr
	f.fmu.Unlock()
	if err != nil {
		return nil, err
	}
	return f.memHarnessStore.UpsertTurnItem(rctx, item)
}

func (f *faultyHarnessStore) ResolveRuntimeRequest(rctx request.CTX, id string, status model.AgentRuntimeRequestStatus, response json.RawMessage, resolvedAt int64) error {
	f.fmu.Lock()
	err := f.resolveRequestErr
	f.fmu.Unlock()
	if err != nil {
		return err
	}
	return f.memHarnessStore.ResolveRuntimeRequest(rctx, id, status, response, resolvedAt)
}

func (f *faultyHarnessStore) UpdateThread(rctx request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	f.fmu.Lock()
	err := f.updateThreadErr
	f.fmu.Unlock()
	if err != nil {
		return nil, err
	}
	return f.memHarnessStore.UpdateThread(rctx, thread)
}

func TestOrchestratorReviewRound2Regressions(t *testing.T) {
	t.Run("finalization persists post, item, and thread BEFORE UpdateRunStatus commit and recovers idempotently on replay", func(t *testing.T) {
		st := &faultyHarnessStore{memHarnessStore: newMemHarnessStore()}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Explain finalization",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{"delta":"Final accumulated answer"}`),
		}, 2))

		usagePayload := json.RawMessage(`{"usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30}}`)

		// 1. UpdateResponsePost fails -> error returned, run stays running (NOT terminal!), NO WS end!
		host.pub.Reset()
		host.mu.Lock()
		host.updatePostErr = errors.New("transient post update failure")
		host.mu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: usagePayload,
		}, 3)
		require.Error(t, err)
		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "run must stay active in Postgres when post write fails")
		for _, ev := range host.pub.Events() {
			assert.NotEqual(t, "end", ev.Event.GetData()["control"], "WS end must NOT fire when post write fails")
		}

		// 2. Post succeeds, but UpdateThread fails -> error returned, run STILL active in Postgres, NO WS end!
		host.mu.Lock()
		host.updatePostErr = nil
		host.mu.Unlock()
		st.fmu.Lock()
		st.updateThreadErr = errors.New("transient thread update failure")
		st.fmu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: usagePayload,
		}, 3)
		require.Error(t, err)
		gotRun, err = st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status, "run must stay active when thread update fails")

		// 3. Thread update succeeds, UpdateRunStatus fails -> error returned, run STILL active, NO WS end!
		st.fmu.Lock()
		st.updateThreadErr = nil
		st.updateRunStatusErr = errors.New("transient status commit failure")
		st.fmu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: usagePayload,
		}, 3)
		require.Error(t, err)
		gotRun, err = st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusRunning, gotRun.Status)
		for _, ev := range host.pub.Events() {
			assert.NotEqual(t, "end", ev.Event.GetData()["control"], "WS end must NOT fire when UpdateRunStatus fails")
		}

		// 4. Replay after DB recovers -> succeeds, post has full accumulated text, TokenUsage NOT double-counted, WS end emitted!
		st.fmu.Lock()
		st.updateRunStatusErr = nil
		st.fmu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: usagePayload,
		}, 3)
		require.NoError(t, err)

		gotRun, err = st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, gotRun.Status)

		respPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "Final accumulated answer", respPost.Message)

		gotThread, err := st.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.Equal(t, int64(30), gotThread.TokenUsage.TotalTokens, "replayed finalize must not double-count thread token usage")

		foundEnd := false
		for _, ev := range host.pub.Events() {
			if ev.Event.EventType() == model.WebsocketEventAgentsPostUpdate && ev.Event.GetData()["control"] == "end" {
				foundEnd = true
			}
		}
		assert.True(t, foundEnd)
	})

	t.Run("concurrent interrupt winning UpdateRunStatus blocks late run.completed from overwriting post or emitting end", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Cancel race",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))

		// Interrupt wins UpdateRunStatus while runner is offline.
		require.NoError(t, orch.InterruptByResponsePost(rctx, run.ResponsePostId))
		host.pub.Reset()

		// Late run.completed must see ErrConflict without pendingFinalPost and MUST NOT touch post or emit end.
		require.NoError(t, orch.finalizeRun(rctx, env.Id, th, run, RunProjectionMeta{
			RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: run.ResponsePostId,
		}, model.AgentRunStatusCompleted, "", "", nil, "SHOULD NOT OVERWRITE"))

		respPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.NotEqual(t, "SHOULD NOT OVERWRITE", respPost.Message)
		assert.Equal(t, string(model.AgentRunStatusInterrupted), respPost.GetProp("harness_status"))
		for _, ev := range host.pub.Events() {
			assert.NotEqual(t, "end", ev.Event.GetData()["control"])
		}
	})

	t.Run("reasoning.done and request.expired propagate DB errors to withhold ACK", func(t *testing.T) {
		st := &faultyHarnessStore{memHarnessStore: newMemHarnessStore()}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "DB errors",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))

		// reasoning.done DB error propagates
		st.fmu.Lock()
		st.upsertTurnItemErr = errors.New("upsert failed")
		st.fmu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventReasoningDone, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"summary":"thinking","signature":"sig1"}`),
		}, 2)
		require.Error(t, err)
		st.fmu.Lock()
		st.upsertTurnItemErr = nil
		st.fmu.Unlock()

		// request.expired DB error propagates
		req, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "exp_req_1", Kind: model.AgentRuntimeRequestKindApproval,
		})
		require.NoError(t, err)

		st.fmu.Lock()
		st.resolveRequestErr = errors.New("resolve failed")
		st.fmu.Unlock()
		err = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"exp_req_1"}`),
		}, 3)
		require.Error(t, err)

		// Once DB recovers, request.expired succeeds and replay is idempotent.
		st.fmu.Lock()
		st.resolveRequestErr = nil
		st.fmu.Unlock()
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRequestExpired, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_request_id":"exp_req_1"}`),
		}, 3))
		gotReq, err := st.GetRuntimeRequest(rctx, req.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReq.Status)
	})

	t.Run("finalization does not clobber archived_at and archive propagates cancel DB errors", func(t *testing.T) {
		st := &faultyHarnessStore{memHarnessStore: newMemHarnessStore()}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Archive race",
		})
		require.NoError(t, err)
		staleThreadSnapshot := th.Clone()

		// Archive thread first via SetThreadArchived.
		require.NoError(t, st.SetThreadArchived(rctx, th.Id, model.GetMillis()))

		// Finalize run using staleThreadSnapshot (which has ArchivedAt == 0).
		require.NoError(t, orch.finalizeRun(rctx, env.Id, staleThreadSnapshot, run, RunProjectionMeta{
			RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: run.ResponsePostId,
		}, model.AgentRunStatusCompleted, "", "", &model.AgentTokenUsage{TotalTokens: 42}, "done"))

		reloaded, err := st.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.NotZero(t, reloaded.ArchivedAt, "finalizeRun must never reset archived_at back to 0")
		assert.Equal(t, int64(42), reloaded.TokenUsage.TotalTokens)

		// ArchiveThread propagates DB errors from UpdateRunStatus on queued runs.
		th2, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Archive DB error",
		})
		require.NoError(t, err)
		st.fmu.Lock()
		st.updateRunStatusErr = errors.New("status db error")
		st.fmu.Unlock()
		_, err = orch.ArchiveThread(rctx, th2.Id)
		require.Error(t, err)
	})

	t.Run("startup recovery ignores unattached environments and only interrupts own node", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Host:        host,
			Provisioner: NewBYOProvisioner(),
			NodeID:      "node-A",
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())

		// Unattached env (ConnectedNodeId == "") with a queued run waiting for first connect.
		envUnattached, _, err := orch.EnsureUserEnvironment(rctx, model.NewId())
		require.NoError(t, err)
		_, runUnattached, err := orch.CreateThread(rctx, envUnattached.OwnerUserId, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Wait for first connect",
		})
		require.NoError(t, err)

		// Env previously attached to node-A (crash recovery target):
		// has BOTH an executing (running) turn and a queued follow-up turn.
		envOwned, _, err := orch.EnsureUserEnvironment(rctx, model.NewId())
		require.NoError(t, err)
		require.NoError(t, st.UpdateEnvironmentStatus(rctx, envOwned.Id, model.AgentEnvStatusReady, "node-A", model.GetMillis()))
		thOwned, runOwned, err := orch.CreateThread(rctx, envOwned.OwnerUserId, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Was running before crash",
		})
		require.NoError(t, err)
		require.NoError(t, st.UpdateRunStatus(rctx, runOwned.Id, model.AgentRunStatusRunning, "turn_1", "", "", nil, 0))
		runQueuedBehind, err := orch.StartTurn(rctx, thOwned.Id, StartTurnRequest{
			Prompt: "Queued behind executing turn",
		})
		require.NoError(t, err)

		require.NoError(t, orch.Start(rctx))

		gotUnattached, err := st.GetRun(rctx, runUnattached.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, gotUnattached.Status, "startup recovery must NOT interrupt unattached environments")

		gotOwned, err := st.GetRun(rctx, runOwned.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, gotOwned.Status)
		assert.Equal(t, "server_restarted", gotOwned.ErrorCode)

		gotQueuedBehind, err := st.GetRun(rctx, runQueuedBehind.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, gotQueuedBehind.Status, "startup recovery must preserve queued turns for reconnect dispatch")
	})

	t.Run("reconnect re-dispatches queued run missing from runner.hello.active_runs", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 st,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			DisconnectGracePeriod: 5 * time.Second,
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		conn1, _, cmds1 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		_, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Do not get stuck",
		})
		require.NoError(t, err)
		firstCmd := waitForCmd(t, cmds1, MsgServerStartTurn)
		var p1 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(firstCmd.Payload, &p1))
		assert.Equal(t, run.Id, p1.RunID)

		// Simulate lost server.start_turn: runner disconnects before sending run.started,
		// then reconnects with active_runs: [] -> server must clear dispatchedRuns and re-dispatch!
		require.NoError(t, conn1.Close())
		require.Eventually(t, func() bool { return !orch.Gateway().IsConnected(env.Id) }, time.Second, 10*time.Millisecond)

		_, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		reDispatched := waitForCmd(t, cmds2, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(reDispatched.Payload, &p2))
		assert.Equal(t, run.Id, p2.RunID)
		assert.Equal(t, "Do not get stuck", p2.Prompt)
	})

	t.Run("DM root post retry recovers when thread exists with 0 runs and is idempotent afterward", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		bot, err := orch.EnsureSystemAgentBot(rctx)
		require.NoError(t, err)
		dm, err := host.GetOrCreateDirectChannel(rctx, ownerID, bot.UserId)
		require.NoError(t, err)

		rootPost, err := host.CreatePost(rctx, &model.Post{
			UserId:    ownerID,
			ChannelId: dm.Id,
			Message:   "Recover my first turn",
		})
		require.NoError(t, err)

		// Simulate partial failure: thread was saved, but 0 runs exist.
		th, err := st.SaveThread(rctx, &model.AgentThread{
			OwnerUserId:   ownerID,
			EnvironmentId: env.Id,
			ChannelId:     dm.Id,
			RootPostId:    rootPost.Id,
			BotUserId:     bot.UserId,
			Title:         "Recover my first turn",
			TitleSource:   model.AgentTitleSourceFallback,
			DriverKind:    model.AgentDriverCodex,
		})
		require.NoError(t, err)

		// Retry HandleUserPost -> must recover and create the first run!
		orch.HandleUserPost(rctx, rootPost)
		runs, err := st.ListRunsByThread(rctx, th.Id, 0)
		require.NoError(t, err)
		require.Len(t, runs, 1)
		assert.Equal(t, rootPost.Id, runs[0].TriggerPostId)

		// Second retry -> idempotent, must NOT create a duplicate run!
		orch.HandleUserPost(rctx, rootPost)
		runs, err = st.ListRunsByThread(rctx, th.Id, 0)
		require.NoError(t, err)
		require.Len(t, runs, 1)
	})
}

func TestOrchestratorReviewRound3Regressions(t *testing.T) {
	t.Run("respond runtime request rejects terminal run and serializes with EventRequestExpired", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Approval race",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		req, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId: run.Id, AgentThreadId: th.Id, NativeRequestId: "nat_req_term", Kind: model.AgentRuntimeRequestKindApproval,
		})
		require.NoError(t, err)

		// Mark run terminal -> RespondRuntimeRequest must return ErrConflict and send NO WS command!
		require.NoError(t, st.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis()))
		_, err = orch.RespondRuntimeRequest(rctx, req.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
		var conflict *store.ErrConflict
		require.ErrorAs(t, err, &conflict)

		// Concurrent RespondRuntimeRequest vs EventRequestExpired on a fresh active run -> strictly one wins!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Concurrent expiry"})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)
		req2, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
			RunId: run2.Id, AgentThreadId: th.Id, NativeRequestId: "nat_req_race", Kind: model.AgentRuntimeRequestKindApproval,
		})
		require.NoError(t, err)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = orch.RespondRuntimeRequest(rctx, req2.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
		}()
		go func() {
			defer wg.Done()
			_ = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
				Kind:     EventRequestExpired,
				ThreadID: th.Id,
				RunID:    run2.Id,
				Data:     json.RawMessage(`{"native_request_id":"nat_req_race"}`),
			}, 1)
		}()
		wg.Wait()

		finalReq, err := st.GetRuntimeRequest(rctx, req2.Id)
		require.NoError(t, err)
		assert.Contains(t, []model.AgentRuntimeRequestStatus{
			model.AgentRuntimeRequestStatusApproved,
			model.AgentRuntimeRequestStatusExpired,
		}, finalReq.Status)
	})

	t.Run("onRunnerReady two-phase drain clears all stale dispatchedRuns and preserves connGen fresh turns", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Queue TWO turns on the same thread while offline (distinct CreateAt timestamps for deterministic FIFO).
		th, r1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "First queued turn",
		})
		require.NoError(t, err)
		time.Sleep(2 * time.Millisecond)
		r2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Second queued turn"})
		require.NoError(t, err)

		// Simulate BOTH having stale dispatchedRuns from an older connection gen=1,
		// while the gateway's next reconnect will get gen=2.
		orch.Gateway().mu.Lock()
		orch.Gateway().nextConnGen = 1
		orch.Gateway().mu.Unlock()
		orch.markRunDispatched(r1.Id, 1)
		orch.markRunDispatched(r2.Id, 1)

		// Connect runner on a newer connection (gen=2, runner.hello.active_runs = empty).
		// Two-phase onRunnerReady clears BOTH stale flags BEFORE draining, so r1 dispatches immediately!
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		assert.Equal(t, r1.Id, p.RunID)

		// Now verify connGen fencing: a fresh run dispatched on currentGen is NOT cleared by onRunnerReady(currentGen, empty)!
		currentGen := orch.Gateway().CurrentConnGen(env.Id)
		require.NotZero(t, currentGen)
		th2, rFresh, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Fresh turn on new conn",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)
		_ = th2

		// Simulate delayed onRunnerReady firing for the SAME currentGen with empty active_runs:
		// must NOT clear rFresh's dispatchedRuns[rFresh] == currentGen and must NOT double-dispatch!
		orch.onRunnerReady(context.Background(), env.Id, currentGen, map[string]struct{}{}, true)
		assert.True(t, orch.isRunDispatched(rFresh.Id))
		select {
		case dup := <-cmds:
			if dup.Type == MsgServerStartTurn {
				var dp ServerStartTurnPayload
				_ = json.Unmarshal(dup.Payload, &dp)
				assert.NotEqual(t, rFresh.Id, dp.RunID, "fresh turn on connGen must not be double-dispatched")
			}
		case <-time.After(60 * time.Millisecond):
		}
	})

	t.Run("persisted queued runs are recovered from DB after full server restart", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()

		// Server instance 1 creates a queued turn while runner is offline, then shuts down (in-memory maps lost).
		orch1 := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch1.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		_, queuedRun, err := orch1.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Survive server restart",
		})
		require.NoError(t, err)
		orch1.Shutdown()

		// Brand new Server instance 2 (completely empty in-memory maps!) starts up and runner connects.
		orch2 := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch2.Shutdown()

		_, _, cmds := connectTestRunner(t, orch2.Gateway(), rawToken, env.Id, nil)
		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		assert.Equal(t, queuedRun.Id, p.RunID)
		assert.Equal(t, "Survive server restart", p.Prompt)
	})

	t.Run("local interrupt keeps run active when post update fails and succeeds on retry", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		_, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		_, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Local cancel failure",
		})
		require.NoError(t, err)

		// Inject post update failure -> InterruptByResponsePost must return error, keep run queued, emit NO cancel!
		host.pub.Reset()
		host.mu.Lock()
		host.updatePostErr = errors.New("post write failed")
		host.mu.Unlock()
		err = orch.InterruptByResponsePost(rctx, run.ResponsePostId)
		require.Error(t, err)

		stillQueued, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, stillQueued.Status, "run must stay active when local cancel post update fails")
		for _, ev := range host.pub.Events() {
			assert.NotEqual(t, "cancel", ev.Event.GetData()["control"])
		}

		// Clear post error and retry -> succeeds cleanly!
		host.mu.Lock()
		host.updatePostErr = nil
		host.mu.Unlock()
		require.NoError(t, orch.InterruptByResponsePost(rctx, run.ResponsePostId))

		canceledRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusInterrupted, canceledRun.Status)
		respPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, string(model.AgentRunStatusInterrupted), respPost.GetProp("harness_status"))
	})

	t.Run("finalize preserves user rename from master thread and ref-counted lock maps clean up", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Original fallback title",
		})
		require.NoError(t, err)
		staleThread := th.Clone()

		// User renames thread while run is active.
		customTitle := "My User Chosen Title"
		_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{Title: &customTitle})
		require.NoError(t, err)

		// Finalize using staleThread snapshot -> user title must be preserved!
		require.NoError(t, orch.finalizeRun(rctx, env.Id, staleThread, run, RunProjectionMeta{
			RunID: run.Id, ThreadID: th.Id, OwnerUserID: ownerID, ResponsePostID: run.ResponsePostId,
		}, model.AgentRunStatusCompleted, "", "", &model.AgentTokenUsage{TotalTokens: 77}, "final answer"))

		reloaded, err := st.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.Equal(t, "My User Chosen Title", reloaded.Title)
		assert.Equal(t, model.AgentTitleSourceUser, reloaded.TitleSource)
		assert.Equal(t, int64(77), reloaded.TokenUsage.TotalTokens)

		// Verify ref-counted lock maps are completely empty after operations complete!
		orch.mu.Lock()
		assert.Empty(t, orch.threadLocks, "threadLocks must evict entries when refs == 0")
		assert.Empty(t, orch.runLocks, "runLocks must evict entries when refs == 0")
		assert.Empty(t, orch.requestLocks, "requestLocks must evict entries when refs == 0")
		orch.mu.Unlock()
	})

	t.Run("concurrent StartTurn calls deduplicate by TriggerPostID under thread lock", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		_, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind: model.AgentDriverCodex,
		})
		require.NoError(t, err)

		triggerPost, err := host.CreatePost(rctx, &model.Post{
			UserId:    ownerID,
			ChannelId: th.ChannelId,
			RootId:    th.RootPostId,
			Message:   "Concurrent DM retry",
		})
		require.NoError(t, err)

		const workers = 5
		results := make([]*model.AgentRun, workers)
		errs := make([]error, workers)
		var wg sync.WaitGroup
		wg.Add(workers)
		for i := 0; i < workers; i++ {
			go func(idx int) {
				defer wg.Done()
				results[idx], errs[idx] = orch.StartTurn(rctx, th.Id, StartTurnRequest{
					Prompt:        triggerPost.Message,
					TriggerPostID: triggerPost.Id,
				})
			}(i)
		}
		wg.Wait()

		firstID := ""
		for i := 0; i < workers; i++ {
			require.NoError(t, errs[i])
			require.NotNil(t, results[i])
			if firstID == "" {
				firstID = results[i].Id
			} else {
				assert.Equal(t, firstID, results[i].Id, "concurrent retries with same TriggerPostID must return same run")
			}
		}

		runs, err := st.ListRunsByThread(rctx, th.Id, 0)
		require.NoError(t, err)
		assert.Len(t, runs, 1, "only one run may be created for concurrent identical TriggerPostID")
	})
}

type failingAgentStoreWrapper struct {
	*memHarnessStore
	mu                    sync.Mutex
	interruptFailCount    int
	updateThreadFailError error
	getThreadFailCount    int
	listRunsFailCount     int
	listRunsCalls         int
}

func (w *failingAgentStoreWrapper) GetThread(rctx request.CTX, id string) (*model.AgentThread, error) {
	w.mu.Lock()
	if w.getThreadFailCount > 0 {
		w.getThreadFailCount--
		w.mu.Unlock()
		return nil, errors.New("transient get thread db error")
	}
	w.mu.Unlock()
	return w.memHarnessStore.GetThread(rctx, id)
}

func (w *failingAgentStoreWrapper) ListRunsByThread(rctx request.CTX, agentThreadID string, limit int) ([]*model.AgentRun, error) {
	w.mu.Lock()
	w.listRunsCalls++
	if w.listRunsFailCount > 0 {
		w.listRunsFailCount--
		w.mu.Unlock()
		return nil, errors.New("transient list runs db error")
	}
	w.mu.Unlock()
	return w.memHarnessStore.ListRunsByThread(rctx, agentThreadID, limit)
}

func (w *failingAgentStoreWrapper) InterruptAllActiveRunsForNode(rctx request.CTX, envID, expectedNodeID, errorCode, errorMessage string, completedAt int64) (int64, error) {
	w.mu.Lock()
	if w.interruptFailCount > 0 {
		w.interruptFailCount--
		w.mu.Unlock()
		return 0, errors.New("transient db error")
	}
	w.mu.Unlock()
	return w.memHarnessStore.InterruptAllActiveRunsForNode(rctx, envID, expectedNodeID, errorCode, errorMessage, completedAt)
}

func (w *failingAgentStoreWrapper) UpdateThread(rctx request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	w.mu.Lock()
	err := w.updateThreadFailError
	w.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return w.memHarnessStore.UpdateThread(rctx, thread)
}

func TestOrchestratorReviewRound4Regressions(t *testing.T) {
	t.Run("stale disconnect never overwrites node-B ownership and grace expiry retries transient DB error and updates queued post", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		st := &failingAgentStoreWrapper{memHarnessStore: baseStore, interruptFailCount: 1}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 st,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			NodeID:                "node-A",
			DisconnectGracePeriod: 40 * time.Millisecond,
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Connect runner on node-A, create a queued run (no in-memory stream!), then disconnect.
		ws, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		_, queuedRun, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Queued turn never started",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		// Drop socket without sending run.started -> run stays queued with NO projector stream!
		// First InterruptAllActiveRunsForNode fails transiently -> retry timer must succeed and update the queued post!
		require.NoError(t, ws.Close())

		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, queuedRun.Id)
			p, pErr := host.GetPost(rctx, queuedRun.ResponsePostId)
			return rErr == nil && r.Status == model.AgentRunStatusInterrupted &&
				pErr == nil && p.GetProp("harness_status") == string(model.AgentRunStatusInterrupted)
		}, 2*time.Second, 20*time.Millisecond, "grace retry must interrupt queued run AND update its response post")

		// Now verify stale disconnect on node-A cannot steal ownership back from node-B!
		ws2, _, _ := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		// Simulate node-B claiming environment BEFORE node-A disconnects.
		require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-B", model.GetMillis()))
		require.NoError(t, ws2.Close())
		time.Sleep(120 * time.Millisecond)

		gotEnv, err := st.GetEnvironment(rctx, env.Id)
		require.NoError(t, err)
		assert.Equal(t, "node-B", gotEnv.ConnectedNodeId, "stale node-A disconnect must never overwrite node-B")
		assert.Equal(t, model.AgentEnvStatusReady, gotEnv.Status)
	})

	t.Run("late old-gen dispatch marker does not block reconnect drain and full send queue retries automatically", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 st,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			DisconnectGracePeriod: 5 * time.Second,
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Connect gen 1, then reconnect gen 2 so CurrentConnGen == 2.
		ws1, _, _ := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		ws2, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		defer ws1.Close()
		defer ws2.Close()
		curGen := orch.Gateway().CurrentConnGen(env.Id)
		require.GreaterOrEqual(t, curGen, uint64(2))

		// Create thread with a queued run (without dispatching via StartTurn), then record a stale gen=1 marker.
		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		trig, err := host.CreatePost(rctx, &model.Post{UserId: ownerID, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "Recover me"})
		require.NoError(t, err)
		resp, err := host.CreatePost(rctx, &model.Post{Type: model.PostTypeLLMBot, UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId})
		require.NoError(t, err)
		queuedRun, err := st.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:  th.Id,
			TriggerPostId:  trig.Id,
			ResponsePostId: resp.Id,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		// Late stale marker for gen 1 MUST be rejected by markRunDispatchedForEnv AND ignored by isRunDispatchedOnConn!
		orch.markRunDispatchedForEnv(env.Id, queuedRun.Id, 1)
		assert.False(t, orch.isRunDispatchedOnConn(env.Id, queuedRun.Id))
		// Even if a stale marker was already stored directly, isRunDispatchedOnConn must treat it as stale!
		orch.markRunDispatched(queuedRun.Id, 1)
		assert.False(t, orch.isRunDispatchedOnConn(env.Id, queuedRun.Id))

		orch.tryDispatchNextQueued(rctx, th.Id)
		cmd := waitForCmd(t, cmds2, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		assert.Equal(t, queuedRun.Id, p.RunID)
		assert.Equal(t, "Recover me", p.Prompt)
	})

	t.Run("prompt recovery never dispatches empty turn on missing trigger post and UpdateThread errors propagate", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		st := &failingAgentStoreWrapper{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		ws, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		defer ws.Close()

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)

		// 1. Persisted queued run pointing to a missing trigger post after restart -> must NOT dispatch empty turn!
		resp, err := host.CreatePost(rctx, &model.Post{Type: model.PostTypeLLMBot, UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId})
		require.NoError(t, err)
		_, err = st.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:  th.Id,
			TriggerPostId:  model.NewId(),
			ResponsePostId: resp.Id,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		orch.tryDispatchNextQueued(rctx, th.Id)
		select {
		case got := <-cmds:
			t.Fatalf("unexpected command dispatched when trigger post lookup failed: %s", got.Type)
		case <-time.After(80 * time.Millisecond):
		}

		// 2. StartTurn with model override must propagate UpdateThread error!
		st.mu.Lock()
		st.updateThreadFailError = errors.New("thread update db failure")
		st.mu.Unlock()
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "hello", Model: "gpt-5.4"})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "thread update db failure")

		// 3. onRunnerEvent persisting NativeThreadID must propagate UpdateThread error (withholding ACK)!
		st.mu.Lock()
		st.updateThreadFailError = nil
		st.mu.Unlock()
		run2, err := st.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:  th.Id,
			ResponsePostId: resp.Id,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusQueued,
		})
		require.NoError(t, err)
		st.mu.Lock()
		st.updateThreadFailError = errors.New("native thread save failure")
		st.mu.Unlock()
		evErr := orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			RunID:          run2.Id,
			ThreadID:       th.Id,
			NativeThreadID: "native_sess_123",
			Kind:           EventRunStarted,
		}, 1)
		require.Error(t, evErr)
		assert.Contains(t, evErr.Error(), "native thread save failure")
	})
}

func TestOrchestratorContextHandoff(t *testing.T) {
	t.Run("driver switch attaches handoff and preserves reason when initial dispatch fails offline", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 st,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			DisconnectGracePeriod: 5 * time.Second,
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		conn1, _, cmds1 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		// Turn 1 on codex completes with a tool item and native thread ID.
		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Analyze database schema",
		})
		require.NoError(t, err)
		firstCmd := waitForCmd(t, cmds1, MsgServerStartTurn)
		var firstPayload ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(firstCmd.Payload, &firstPayload))
		assert.Nil(t, firstPayload.Handoff, "brand new thread must not send handoff")

		emit := func(c *websocket.Conn, runID, nativeThreadID string, seq int64, kind RunnerEventKind, data any) {
			rawData, err := json.Marshal(data)
			require.NoError(t, err)
			evtRaw, err := json.Marshal(RunnerEventPayload{
				Kind:           kind,
				ThreadID:       th.Id,
				RunID:          runID,
				NativeThreadID: nativeThreadID,
				NativeTurnID:   "nt_" + runID,
				Data:           rawData,
			})
			require.NoError(t, err)
			require.NoError(t, c.WriteJSON(Envelope{
				ID:      model.NewId(),
				Type:    MsgRunnerEvent,
				TS:      model.GetMillis(),
				Seq:     seq,
				Payload: evtRaw,
			}))
		}

		emit(conn1, run1.Id, "codex-native-1", 1, EventRunStarted, RunStartedData{})
		longPsqlOut := "LEADING_PSQL_NOISE\n" + strings.Repeat(" public | extra_row | table | postgres\n", 120) + "FINAL_SCHEMA_VERDICT: 6 harness tables"
		psqlPayload, _ := json.Marshal(map[string]any{
			"command":   `psql -c '\dt'`,
			"exit_code": 0,
			"output":    longPsqlOut,
		})
		emit(conn1, run1.Id, "codex-native-1", 2, EventItemUpsert, ItemUpsertData{
			NativeItemID: "cmd_schema",
			Ordinal:      1,
			Kind:         model.AgentTurnItemKindCommand,
			Status:       model.AgentTurnItemStatusCompleted,
			Title:        "psql -c '\\dt'",
			Payload:      psqlPayload,
		})
		emit(conn1, run1.Id, "codex-native-1", 3, EventTextDelta, TextDeltaData{Delta: "Found 6 harness tables in schema."})
		emit(conn1, run1.Id, "codex-native-1", 4, EventRunCompleted, RunCompletedData{})

		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Take runner offline BEFORE switching driver & starting turn 2.
		orch.Gateway().CloseEnvironment(env.Id, true)
		require.False(t, orch.Gateway().IsConnected(env.Id))

		// Switch driver codex -> claude and start turn 2 while runner is offline.
		// Initial dispatch fails with ErrRunnerNotConnected; handoffReason MUST NOT be lost!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{
			Prompt:     "Continue refactoring with Claude",
			DriverKind: model.AgentDriverClaude,
		})
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

		// Reconnect runner -> queued run2 auto-dispatches with driver_switch handoff intact!
		conn2, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		secondCmd := waitForCmd(t, cmds2, MsgServerStartTurn)
		var secondPayload ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(secondCmd.Payload, &secondPayload))
		assert.Equal(t, run2.Id, secondPayload.RunID)
		assert.Equal(t, model.AgentDriverClaude, secondPayload.DriverKind)
		assert.Empty(t, secondPayload.NativeThreadID)
		require.NotNil(t, secondPayload.Handoff, "driver_switch handoff must survive offline dispatch failure")
		assert.Equal(t, HandoffReasonDriverSwitch, secondPayload.Handoff.Reason)
		require.Len(t, secondPayload.Handoff.RecentTurns, 2)
		assert.Equal(t, "Analyze database schema", secondPayload.Handoff.RecentTurns[0].Content)
		assert.Contains(t, secondPayload.Handoff.RecentTurns[1].Content, "Found 6 harness tables in schema.")
		assert.Contains(t, secondPayload.Handoff.RecentTurns[1].Content, "psql")
		assert.Contains(t, secondPayload.Handoff.RecentTurns[1].Content, "[truncated]\n")
		assert.Contains(t, secondPayload.Handoff.RecentTurns[1].Content, "FINAL_SCHEMA_VERDICT: 6 harness tables")
		assert.NotContains(t, secondPayload.Handoff.RecentTurns[1].Content, "LEADING_PSQL_NOISE")

		// Complete turn 2 on Claude with new native thread ID.
		emit(conn2, run2.Id, "claude-native-2", 1, EventRunStarted, RunStartedData{HandoffUsed: true, HandoffReason: HandoffReasonDriverSwitch})
		emit(conn2, run2.Id, "claude-native-2", 2, EventTextDelta, TextDeltaData{Delta: "Refactored successfully."})
		emit(conn2, run2.Id, "claude-native-2", 3, EventRunCompleted, RunCompletedData{})
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run2.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 3 on healthy Claude session resumes with NativeThreadID AND attaches a compact fallback
		// session_lost handoff (driver_switch was consumed on turn 2; fallback protects against unexpected resume miss).
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Third turn on same session"})
		require.NoError(t, err)
		thirdCmd := waitForCmd(t, cmds2, MsgServerStartTurn)
		var thirdPayload ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(thirdCmd.Payload, &thirdPayload))
		assert.Equal(t, "claude-native-2", thirdPayload.NativeThreadID)
		require.NotNil(t, thirdPayload.Handoff, "resumed turn with history must attach compact fallback handoff")
		assert.Equal(t, HandoffReasonSessionLost, thirdPayload.Handoff.Reason, "driver_switch must already be consumed")
		assert.NotEmpty(t, thirdPayload.Handoff.RecentTurns)
	})

	t.Run("missing NativeThreadId with history attaches session_lost handoff", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "First turn without native id",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		// Complete run1 without setting NativeThreadID.
		for seq, pair := range []struct {
			kind RunnerEventKind
			data any
		}{
			{EventRunStarted, RunStartedData{}},
			{EventTextDelta, TextDeltaData{Delta: "Initial response"}},
			{EventRunCompleted, RunCompletedData{}},
		} {
			rawData, _ := json.Marshal(pair.data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{Kind: pair.kind, ThreadID: th.Id, RunID: run1.Id, Data: rawData})
			require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: int64(seq + 1), Payload: evtRaw}))
		}
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 2: NativeThreadId is still "" while history exists -> session_lost handoff!
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Second turn after lost session"})
		require.NoError(t, err)

		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var payload ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &payload))
		assert.Empty(t, payload.NativeThreadID)
		require.NotNil(t, payload.Handoff)
		assert.Equal(t, HandoffReasonSessionLost, payload.Handoff.Reason)
		require.Len(t, payload.Handoff.RecentTurns, 2)
		assert.Equal(t, "First turn without native id", payload.Handoff.RecentTurns[0].Content)
		assert.Equal(t, "Initial response", payload.Handoff.RecentTurns[1].Content)
	})

	t.Run("pod recreation attaches fallback handoff and EventRunStarted session_lost saves new NativeThreadId", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		conn1, _, cmds1 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Remember secret code alpha-42",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds1, MsgServerStartTurn)

		sendEvt := func(c *websocket.Conn, runID, nativeThreadID string, seq int64, kind RunnerEventKind, data any) {
			rawData, _ := json.Marshal(data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{
				Kind:           kind,
				ThreadID:       th.Id,
				RunID:          runID,
				NativeThreadID: nativeThreadID,
				Data:           rawData,
			})
			require.NoError(t, c.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: evtRaw}))
		}

		sendEvt(conn1, run1.Id, "codex-pod1-session", 1, EventRunStarted, RunStartedData{})
		sendEvt(conn1, run1.Id, "codex-pod1-session", 2, EventTextDelta, TextDeltaData{Delta: "Noted alpha-42."})
		sendEvt(conn1, run1.Id, "codex-pod1-session", 3, EventRunCompleted, RunCompletedData{})
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			gotTh, thErr := st.GetThread(rctx, th.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted && thErr == nil && gotTh.NativeThreadId == "codex-pod1-session"
		}, 2*time.Second, 15*time.Millisecond)

		// Suspend + Wake simulates StatefulSet 1 -> 0 -> 1 (pod recreated!).
		_, err = orch.SuspendEnvironment(rctx, ownerID, false)
		require.NoError(t, err)
		_, err = orch.WakeEnvironment(rctx, ownerID)
		require.NoError(t, err)

		conn2, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		// Turn 2 after pod recreation attaches fallback handoff alongside NativeThreadID so
		// runner can resume natively if PVC kept session OR inject handoff immediately on not-found!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "What was the code?"})
		require.NoError(t, err)
		cmd2 := waitForCmd(t, cmds2, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd2.Payload, &p2))
		assert.Equal(t, "codex-pod1-session", p2.NativeThreadID)
		require.NotNil(t, p2.Handoff, "pod recreation must attach fallback handoff")
		assert.Equal(t, HandoffReasonSessionLost, p2.Handoff.Reason)
		assert.Contains(t, p2.Handoff.Summary, HandoffTriggerPodRecreated)
		require.Len(t, p2.Handoff.RecentTurns, 2)

		// Runner reports session_lost in EventRunStarted with brand-new NativeThreadID -> must persist!
		sendEvt(conn2, run2.Id, "codex-pod2-fresh", 1, EventRunStarted, RunStartedData{SessionLost: true, HandoffUsed: true})
		sendEvt(conn2, run2.Id, "codex-pod2-fresh", 2, EventTextDelta, TextDeltaData{Delta: "The code is alpha-42."})
		sendEvt(conn2, run2.Id, "codex-pod2-fresh", 3, EventRunCompleted, RunCompletedData{})

		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run2.Id)
			gotTh, thErr := st.GetThread(rctx, th.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted && thErr == nil && gotTh.NativeThreadId == "codex-pod2-fresh"
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 3 on the recovered session attaches compact generic session_lost fallback (pod_recreated was already consumed).
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Thanks"})
		require.NoError(t, err)
		cmd3 := waitForCmd(t, cmds2, MsgServerStartTurn)
		var p3 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd3.Payload, &p3))
		assert.Equal(t, "codex-pod2-fresh", p3.NativeThreadID)
		require.NotNil(t, p3.Handoff)
		assert.Equal(t, HandoffReasonSessionLost, p3.Handoff.Reason)
		assert.NotContains(t, p3.Handoff.Summary, HandoffTriggerPodRecreated, "pod_recreated trigger must have been consumed after turn 2 started")
	})

	t.Run("driver switch inferred across server restart when NativeThreadId is empty", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()

		orch1 := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		env, rawToken, err := orch1.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, _, err := orch1.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)

		// Completed run on codex with real posts.
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Build feature", "Feature built on codex")

		// User switches driver to claude (persisted in Postgres, clears NativeThreadId), then server restarts!
		newDriver := model.AgentDriverClaude
		_, err = orch1.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &newDriver})
		require.NoError(t, err)
		orch1.Shutdown()

		// Brand new Orchestrator (empty in-memory handoffReason map).
		orch2 := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch2.Shutdown()
		_, _, cmds := connectTestRunner(t, orch2.Gateway(), rawToken, env.Id, nil)

		_, err = orch2.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Continue on claude after restart"})
		require.NoError(t, err)
		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		require.NotNil(t, p.Handoff)
		assert.Equal(t, HandoffReasonDriverSwitch, p.Handoff.Reason, "driver_switch must be inferred from prior run driver even after server restart")
	})

	t.Run("run.failed session_lost clears stale NativeThreadId and triggers handoff on next turn", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Initial context",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		sendEvt := func(runID, nativeThreadID string, seq int64, kind RunnerEventKind, data any) {
			rawData, _ := json.Marshal(data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{
				Kind:           kind,
				ThreadID:       th.Id,
				RunID:          runID,
				NativeThreadID: nativeThreadID,
				Data:           rawData,
			})
			require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: seq, Payload: evtRaw}))
		}

		sendEvt(run1.Id, "stale-native-1", 1, EventRunStarted, RunStartedData{})
		sendEvt(run1.Id, "stale-native-1", 2, EventTextDelta, TextDeltaData{Delta: "Saved context"})
		sendEvt(run1.Id, "stale-native-1", 3, EventRunCompleted, RunCompletedData{})
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 2 fails with error_code=session_lost -> NativeThreadId must be cleared in Postgres!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Trigger session lost failure"})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)
		sendEvt(run2.Id, "", 1, EventRunFailed, RunFailedData{ErrorCode: "session_lost", ErrorMessage: "native session gone"})

		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run2.Id)
			gotTh, thErr := st.GetThread(rctx, th.Id)
			return rErr == nil && r.Status == model.AgentRunStatusFailed && thErr == nil && gotTh.NativeThreadId == ""
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 3 automatically recovers with session_lost handoff and empty NativeThreadId!
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Recover automatically"})
		require.NoError(t, err)
		cmd3 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p3 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd3.Payload, &p3))
		assert.Empty(t, p3.NativeThreadID)
		require.NotNil(t, p3.Handoff)
		assert.Equal(t, HandoffReasonSessionLost, p3.Handoff.Reason)
	})

	t.Run("disconnect grace expiry triggers environment_reset fallback handoff after reconnect", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:                 st,
			Host:                  host,
			Provisioner:           NewBYOProvisioner(),
			DisconnectGracePeriod: 40 * time.Millisecond,
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		conn1, _, cmds1 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Work before pod crash",
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds1, MsgServerStartTurn)

		for seq, pair := range []struct {
			kind RunnerEventKind
			data any
		}{
			{EventRunStarted, RunStartedData{}},
			{EventTextDelta, TextDeltaData{Delta: "Done before crash"}},
			{EventRunCompleted, RunCompletedData{}},
		} {
			rawData, _ := json.Marshal(pair.data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{
				Kind:           pair.kind,
				ThreadID:       th.Id,
				RunID:          run1.Id,
				NativeThreadID: "native-before-crash",
				Data:           rawData,
			})
			require.NoError(t, conn1.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: int64(seq + 1), Payload: evtRaw}))
		}
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Unexpected disconnect exceeds grace window -> triggers environment_reset.
		require.NoError(t, conn1.Close())
		require.Eventually(t, func() bool {
			gotEnv, eErr := st.GetEnvironment(rctx, env.Id)
			return eErr == nil && gotEnv.Status == model.AgentEnvStatusDegraded && gotEnv.ConnectedNodeId == ""
		}, 2*time.Second, 20*time.Millisecond)

		// Reconnect runner and send turn 2 -> fallback handoff with environment_reset attached!
		_, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Continue after crash"})
		require.NoError(t, err)
		cmd2 := waitForCmd(t, cmds2, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd2.Payload, &p2))
		assert.Equal(t, "native-before-crash", p2.NativeThreadID)
		require.NotNil(t, p2.Handoff)
		assert.Equal(t, HandoffReasonSessionLost, p2.Handoff.Reason)
		assert.Contains(t, p2.Handoff.Summary, HandoffTriggerEnvironmentReset)
	})

	t.Run("old-driver queued run cannot consume new driver_switch or overwrite new NativeThreadId", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Prior codex prompt", "Prior codex reply")

		// Queue Run A on codex while runner is offline.
		runA, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Queued codex turn"})
		require.NoError(t, err)
		require.Equal(t, model.AgentDriverCodex, runA.DriverKind)

		// User switches thread to claude BEFORE runner reconnects!
		claudeDriver := model.AgentDriverClaude
		_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &claudeDriver})
		require.NoError(t, err)

		// Runner connects -> dispatches queued Run A (codex).
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		cmdA := waitForCmd(t, cmds, MsgServerStartTurn)
		var pA ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmdA.Payload, &pA))
		assert.Equal(t, runA.Id, pA.RunID)
		assert.Equal(t, model.AgentDriverCodex, pA.DriverKind)
		assert.Empty(t, pA.NativeThreadID)

		// Run A starts and completes reporting a codex native thread ID -> MUST NOT write into claude thread or consume claude's driver_switch!
		for seq, pair := range []struct {
			kind RunnerEventKind
			data any
		}{
			{EventRunStarted, RunStartedData{}},
			{EventTextDelta, TextDeltaData{Delta: "Codex finished"}},
			{EventRunCompleted, RunCompletedData{}},
		} {
			rawData, _ := json.Marshal(pair.data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{
				Kind:           pair.kind,
				ThreadID:       th.Id,
				RunID:          runA.Id,
				NativeThreadID: "codex-stale-id",
				Data:           rawData,
			})
			require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: int64(seq + 1), Payload: evtRaw}))
		}
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, runA.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		reloadedTh, err := st.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.Empty(t, reloadedTh.NativeThreadId, "old codex run must never overwrite NativeThreadId of a thread switched to claude")

		// Next turn on claude MUST still receive driver_switch handoff!
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "First claude turn"})
		require.NoError(t, err)
		cmdB := waitForCmd(t, cmds, MsgServerStartTurn)
		var pB ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmdB.Payload, &pB))
		assert.Equal(t, model.AgentDriverClaude, pB.DriverKind)
		require.NotNil(t, pB.Handoff)
		assert.Equal(t, HandoffReasonDriverSwitch, pB.Handoff.Reason)
	})

	t.Run("run.failed before EventRunStarted does not consume driver_switch or pod_recreated handoff", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Work 1", "Reply 1")

		// Switch driver to claude.
		claudeDriver := model.AgentDriverClaude
		_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &claudeDriver})
		require.NoError(t, err)

		// Turn 2 dispatches with driver_switch, but runner fails BEFORE EventRunStarted (workspace_error)!
		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Turn 2 hits workspace error"})
		require.NoError(t, err)
		cmd2 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd2.Payload, &p2))
		require.NotNil(t, p2.Handoff)
		assert.Equal(t, HandoffReasonDriverSwitch, p2.Handoff.Reason)

		failData, _ := json.Marshal(RunFailedData{ErrorCode: "workspace_error", ErrorMessage: "bad cwd"})
		failEvt, _ := json.Marshal(RunnerEventPayload{Kind: EventRunFailed, ThreadID: th.Id, RunID: run2.Id, Data: failData})
		require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: failEvt}))
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run2.Id)
			return rErr == nil && r.Status == model.AgentRunStatusFailed
		}, 2*time.Second, 15*time.Millisecond)

		// Turn 3 MUST still receive driver_switch handoff because turn 2 never started the driver!
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Turn 3 retries after workspace fix"})
		require.NoError(t, err)
		cmd3 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p3 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd3.Payload, &p3))
		require.NotNil(t, p3.Handoff)
		assert.Equal(t, HandoffReasonDriverSwitch, p3.Handoff.Reason, "driver_switch must not be consumed by a run that failed before EventRunStarted")
	})

	t.Run("operational DB error during handoff build retries without dispatching empty handoff or losing reason", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Important context", "Important answer")

		claudeDriver := model.AgentDriverClaude
		_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &claudeDriver})
		require.NoError(t, err)

		// Inject transient DB error on GetPost -> StartTurn MUST NOT dispatch without handoff!
		host.mu.Lock()
		host.getPostErr = errors.New("transient postgres read timeout")
		host.mu.Unlock()

		run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Wait for DB recovery"})
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

		select {
		case msg := <-cmds:
			t.Fatalf("must not dispatch server.start_turn when handoff DB read failed: got %s", msg.Type)
		case <-time.After(80 * time.Millisecond):
		}

		// Clear transient DB error -> scheduled drain retry MUST dispatch with driver_switch handoff intact!
		host.mu.Lock()
		host.getPostErr = nil
		host.mu.Unlock()

		cmd2 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd2.Payload, &p2))
		assert.Equal(t, run2.Id, p2.RunID)
		require.NotNil(t, p2.Handoff)
		assert.Equal(t, HandoffReasonDriverSwitch, p2.Handoff.Reason)
		require.Len(t, p2.Handoff.RecentTurns, 2)
		assert.Equal(t, "Important context", p2.Handoff.RecentTurns[0].Content)
	})

	t.Run("NativeThreadId clearing propagates DB errors and never clobbers newer driver_switch", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		st := &failingAgentStoreWrapper{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		th.NativeThreadId = "codex-live-1"
		th, err = st.UpdateThread(rctx, th)
		require.NoError(t, err)

		resp, err := host.CreatePost(rctx, &model.Post{Type: model.PostTypeLLMBot, UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId})
		require.NoError(t, err)
		run1, err := st.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:  th.Id,
			ResponsePostId: resp.Id,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		// 1. EventRunStarted{SessionLost: true} with empty NativeThreadID propagates UpdateThread DB error!
		st.mu.Lock()
		st.updateThreadFailError = errors.New("db write fail on run.started clear")
		st.mu.Unlock()
		startData, _ := json.Marshal(RunStartedData{SessionLost: true})
		evErr := orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind:     EventRunStarted,
			ThreadID: th.Id,
			RunID:    run1.Id,
			Data:     startData,
		}, 1)
		require.Error(t, evErr)
		assert.Contains(t, evErr.Error(), "db write fail on run.started clear")

		// 2. EventRunFailed{ErrorCode: "session_lost"} propagates UpdateThread DB error!
		st.mu.Lock()
		st.updateThreadFailError = errors.New("db write fail on run.failed clear")
		st.mu.Unlock()
		failData, _ := json.Marshal(RunFailedData{ErrorCode: "session_lost"})
		evErr = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind:     EventRunFailed,
			ThreadID: th.Id,
			RunID:    run1.Id,
			Data:     failData,
		}, 2)
		require.Error(t, evErr)
		assert.Contains(t, evErr.Error(), "db write fail on run.failed clear")

		// 3. Old codex run failing with session_lost after thread switched to claude MUST NOT clobber claude NativeThreadId or driver_switch!
		st.mu.Lock()
		st.updateThreadFailError = nil
		st.mu.Unlock()
		claudeDriver := model.AgentDriverClaude
		th, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &claudeDriver})
		require.NoError(t, err)
		th.NativeThreadId = "claude-fresh-9"
		_, err = st.UpdateThread(rctx, th)
		require.NoError(t, err)

		evErr = orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind:     EventRunFailed,
			ThreadID: th.Id,
			RunID:    run1.Id,
			Data:     failData,
		}, 3)
		require.NoError(t, evErr)

		gotTh, err := st.GetThread(rctx, th.Id)
		require.NoError(t, err)
		assert.Equal(t, "claude-fresh-9", gotTh.NativeThreadId, "old codex session_lost must not clear claude NativeThreadId")
		orch.mu.Lock()
		assert.Equal(t, HandoffTriggerDriverSwitch, orch.handoffReason[th.Id].reason, "old codex session_lost must not clobber newer driver_switch")
		orch.mu.Unlock()
	})

	t.Run("offline post edits/deletes are never leaked via stale cache, empty NativeThreadId preserves pod_recreated, and Delete purges maps", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		run1 := seedHandoffRunWithPosts(t, st, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Original prompt text", "Secret draft to delete")

		// Mark pod_recreated while thread has empty NativeThreadId -> must preserve pod_recreated in Summary!
		orch.MarkEnvironmentReset(env.Id, HandoffTriggerPodRecreated)

		// First attempt while offline fails dispatch.
		runQueued, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Queued across retries"})
		require.NoError(t, err)
		require.Equal(t, model.AgentRunStatusQueued, runQueued.Status)

		// While runner is offline, user edits trigger post and deletes response post!
		host.mu.Lock()
		host.posts[run1.TriggerPostId].Message = "Edited safe prompt text"
		delete(host.posts, run1.ResponsePostId)
		host.mu.Unlock()

		// Reconnect runner -> dispatches runQueued with FRESH post state (edited text present, deleted text absent)!
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)
		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		require.NotNil(t, p.Handoff)
		assert.Equal(t, HandoffReasonSessionLost, p.Handoff.Reason)
		assert.Contains(t, p.Handoff.Summary, HandoffTriggerPodRecreated, "empty NativeThreadId must preserve active pod_recreated cause before generic session_lost")
		rawHandoff, _ := json.Marshal(p.Handoff)
		assert.Contains(t, string(rawHandoff), "Edited safe prompt text")
		assert.NotContains(t, string(rawHandoff), "Original prompt text", "stale pre-edit post content must not be sent")
		assert.NotContains(t, string(rawHandoff), "Secret draft to delete", "deleted post content must not leak after retry")

		// DeleteThread must clean up per-thread maps!
		orch.MarkThreadHandoff(th.Id, HandoffTriggerDriverSwitch)
		require.NoError(t, orch.DeleteThread(rctx, th.Id))
		orch.mu.Lock()
		_, hasReason := orch.handoffReason[th.Id]
		_, hasResetGen := orch.threadResetGen[th.Id]
		orch.mu.Unlock()
		assert.False(t, hasReason, "DeleteThread must purge handoffReason")
		assert.False(t, hasResetGen, "DeleteThread must purge threadResetGen")

		// Create a second thread, call MarkThreadHandoff (empty envID), then DeleteUserEnvironment WITHOUT DeleteThread!
		th2, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		orch.MarkThreadHandoff(th2.Id, HandoffTriggerSessionLost)

		require.NoError(t, orch.DeleteUserEnvironment(rctx, ownerID))
		orch.mu.Lock()
		_, hasEnvReset := orch.envReset[env.Id]
		_, hasTh2Reason := orch.handoffReason[th2.Id]
		orch.mu.Unlock()
		assert.False(t, hasEnvReset, "DeleteUserEnvironment must purge envReset")
		assert.False(t, hasTh2Reason, "DeleteUserEnvironment must also purge MarkThreadHandoff entries for environment threads")
	})

	t.Run("deriveFallbackTitle redacts quoted secrets before truncating", func(t *testing.T) {
		prompt := `Configure PASSWORD="super_long_secret_password_value_that_exceeds_sixty_runes_limit_123456"`
		title := deriveFallbackTitle(prompt)
		assert.NotContains(t, title, "super_long_secret_password")
		assert.Contains(t, title, "[REDACTED]")
	})

	t.Run("tryDispatchNextQueuedWithDelay reschedules on transient GetThread and ListRunsByThread DB errors", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		st := &failingAgentStoreWrapper{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Connect runner first, then create a queued run directly and trigger tryDispatchNextQueued
		// with transient GetThread AND ListRunsByThread failures to prove both reschedule the drain timer!
		_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		trig, err := host.CreatePost(rctx, &model.Post{UserId: ownerID, ChannelId: th.ChannelId, RootId: th.RootPostId, Message: "Must not stick on DB blip"})
		require.NoError(t, err)
		resp, err := host.CreatePost(rctx, &model.Post{Type: model.PostTypeLLMBot, UserId: th.BotUserId, ChannelId: th.ChannelId, RootId: th.RootPostId})
		require.NoError(t, err)
		runQueued, err := baseStore.SaveRun(rctx, &model.AgentRun{
			AgentThreadId:  th.Id,
			TriggerPostId:  trig.Id,
			ResponsePostId: resp.Id,
			DriverKind:     model.AgentDriverCodex,
			Status:         model.AgentRunStatusQueued,
		})
		require.NoError(t, err)

		// Inject 1 transient GetThread failure + 1 transient ListRunsByThread failure into tryDispatchNextQueued!
		st.mu.Lock()
		st.getThreadFailCount = 1
		st.listRunsFailCount = 1
		st.mu.Unlock()

		orch.tryDispatchNextQueued(rctx, th.Id)
		cmd := waitForCmd(t, cmds, MsgServerStartTurn)
		var p ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd.Payload, &p))
		assert.Equal(t, runQueued.Id, p.RunID)
		assert.Equal(t, "Must not stick on DB blip", p.Prompt)

		// Confirm both injected transient errors were actually exercised and recovered.
		st.mu.Lock()
		assert.Equal(t, 0, st.getThreadFailCount)
		assert.Equal(t, 0, st.listRunsFailCount)
		st.mu.Unlock()
	})

	t.Run("old-driver run.started after driver switch does not consume threadResetGen, single ListRunsByThread per dispatch, and envReset beats stale session_lost", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		st := &failingAgentStoreWrapper{memHarnessStore: baseStore}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{DriverKind: model.AgentDriverCodex})
		require.NoError(t, err)
		seedHandoffRunWithPosts(t, baseStore, host, rctx, th, model.AgentRunStatusCompleted, 1000, "Prior prompt", "Prior reply")

		// 1. Stale pending session_lost + newer pod_recreated -> pod_recreated MUST win (not be masked by session_lost)!
		orch.MarkThreadHandoff(th.Id, HandoffTriggerSessionLost)
		orch.MarkEnvironmentReset(env.Id, HandoffTriggerPodRecreated)

		// Reset ListRunsByThread counter right before StartTurn to verify exactly 1 ListRunsByThread call!
		st.mu.Lock()
		st.listRunsCalls = 0
		st.mu.Unlock()

		run1, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Check reset priority and single query"})
		require.NoError(t, err)

		st.mu.Lock()
		listCalls := st.listRunsCalls
		st.mu.Unlock()
		assert.Equal(t, 1, listCalls, "StartTurn + dispatchRunToRunner must call ListRunsByThread exactly once")

		cmd1 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p1 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd1.Payload, &p1))
		require.NotNil(t, p1.Handoff)
		assert.Contains(t, p1.Handoff.Summary, HandoffTriggerPodRecreated, "newer pod_recreated must take precedence over stale session_lost")

		// 2. Switch thread driver codex -> claude BEFORE run1's EventRunStarted arrives!
		claudeDriver := model.AgentDriverClaude
		_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &claudeDriver})
		require.NoError(t, err)

		// Now run1 (codex) emits EventRunStarted -> MUST NOT consume claude's threadResetGen or driver_switch!
		startData, _ := json.Marshal(RunStartedData{})
		startEvt, _ := json.Marshal(RunnerEventPayload{
			Kind:           EventRunStarted,
			ThreadID:       th.Id,
			RunID:          run1.Id,
			NativeThreadID: "codex-late-after-switch",
			Data:           startData,
		})
		require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: startEvt}))
		require.Eventually(t, func() bool {
			r, rErr := baseStore.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusRunning
		}, 2*time.Second, 15*time.Millisecond)

		orch.mu.Lock()
		syncedGen := orch.threadResetGen[th.Id].gen
		pendingReason := orch.handoffReason[th.Id].reason
		orch.mu.Unlock()
		assert.Equal(t, uint64(0), syncedGen, "old codex run.started after driver switch must not advance threadResetGen")
		assert.Equal(t, HandoffTriggerDriverSwitch, pendingReason, "old codex run.started must not consume claude driver_switch")
	})

	t.Run("dispatchRunToRunner applies target model context_window and attachment allowance to handoff budget", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)

		// Seed probed providers: codex (200k) and opencode local small model (8,192 tokens).
		err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{
			{
				Id:            model.NewId(),
				EnvironmentId: env.Id,
				DriverKind:    model.AgentDriverCodex,
				InstanceKey:   "codex",
				DisplayName:   "Codex",
				Enabled:       true,
				Status:        "ready",
				AuthStatus:    model.AgentAuthStatusAuthenticated,
				Models: []model.AgentProviderModel{
					{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", ContextWindow: 200000, IsDefault: true},
				},
			},
			{
				Id:            model.NewId(),
				EnvironmentId: env.Id,
				DriverKind:    model.AgentDriverOpenCode,
				InstanceKey:   "opencode",
				DisplayName:   "OpenCode",
				Enabled:       true,
				Status:        "ready",
				AuthStatus:    model.AgentAuthStatusAuthenticated,
				Models: []model.AgentProviderModel{
					{ID: "local-8k", DisplayName: "Local 8K", ContextWindow: 8192, IsDefault: true},
				},
			},
		})
		require.NoError(t, err)

		conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, nil)

		th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			Model:         "gpt-5-codex",
			InitialPrompt: "First turn: " + strings.Repeat("context ", 150),
		})
		require.NoError(t, err)
		_ = waitForCmd(t, cmds, MsgServerStartTurn)

		// Complete run1 on codex with verbose output.
		for seq, pair := range []struct {
			kind RunnerEventKind
			data any
		}{
			{EventRunStarted, RunStartedData{}},
			{EventTextDelta, TextDeltaData{Delta: "Long codex response: " + strings.Repeat("analysis ", 250)}},
			{EventRunCompleted, RunCompletedData{}},
		} {
			rawData, _ := json.Marshal(pair.data)
			evtRaw, _ := json.Marshal(RunnerEventPayload{
				Kind:           pair.kind,
				ThreadID:       th.Id,
				RunID:          run1.Id,
				NativeThreadID: "codex-native-win",
				Data:           rawData,
			})
			require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: int64(seq + 1), Payload: evtRaw}))
		}
		require.Eventually(t, func() bool {
			r, rErr := st.GetRun(rctx, run1.Id)
			return rErr == nil && r.Status == model.AgentRunStatusCompleted
		}, 2*time.Second, 15*time.Millisecond)

		// Switch to opencode local-8k model WITH an image attachment (8,192 tokens):
		// window (8,192) - workReserve (4,096) - image (8,192) <= 0, so handoff must be suppressed cleanly (nil)!
		imgID := model.NewId()
		host.files[imgID] = &model.FileInfo{
			Id:        imgID,
			CreatorId: ownerID,
			ChannelId: th.ChannelId,
			Name:      "screenshot.png",
			MimeType:  "image/png",
			Size:      12345,
		}
		_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{
			Prompt:     "Inspect this screenshot",
			DriverKind: model.AgentDriverOpenCode,
			Model:      "local-8k",
			FileIDs:    []string{imgID},
		})
		require.NoError(t, err)

		cmd2 := waitForCmd(t, cmds, MsgServerStartTurn)
		var p2 ServerStartTurnPayload
		require.NoError(t, json.Unmarshal(cmd2.Payload, &p2))
		assert.Equal(t, model.AgentDriverOpenCode, p2.DriverKind)
		assert.Equal(t, "local-8k", p2.Model)
		assert.Nil(t, p2.Handoff, "image attachment (8192) + workReserve (4096) exhausts 8192 model window so handoff must be omitted")
	})
}

func TestExtractBotMentionPrompt(t *testing.T) {
	tests := []struct {
		name        string
		message     string
		botUsername string
		wantPrompt  string
		wantMatched bool
	}{
		{
			name:        "leading mention",
			message:     "@bettermost-agent summarize this PR",
			botUsername: "bettermost-agent",
			wantPrompt:  "summarize this PR",
			wantMatched: true,
		},
		{
			name:        "leading mention with colon and mixed case",
			message:     "@Bettermost-Agent: review the diff",
			botUsername: "bettermost-agent",
			wantPrompt:  "review the diff",
			wantMatched: true,
		},
		{
			name:        "leading mention with comma",
			message:     "@bettermost-agent, check tests",
			botUsername: "bettermost-agent",
			wantPrompt:  "check tests",
			wantMatched: true,
		},
		{
			name:        "mid-sentence mention",
			message:     "Hey @bettermost-agent can you inspect the logs?",
			botUsername: "bettermost-agent",
			wantPrompt:  "Hey can you inspect the logs?",
			wantMatched: true,
		},
		{
			name:        "multiline preserves body lines",
			message:     "@bettermost-agent\nline one\nline two",
			botUsername: "bettermost-agent",
			wantPrompt:  "line one\nline two",
			wantMatched: true,
		},
		{
			name:        "email address does not match",
			message:     "contact ops@bettermost-agent.com please",
			botUsername: "bettermost-agent",
			wantPrompt:  "",
			wantMatched: false,
		},
		{
			name:        "username prefix collision does not match",
			message:     "@bettermost-agent2 do something",
			botUsername: "bettermost-agent",
			wantPrompt:  "",
			wantMatched: false,
		},
		{
			name:        "inline code ignored",
			message:     "use `@bettermost-agent` to invoke",
			botUsername: "bettermost-agent",
			wantPrompt:  "",
			wantMatched: false,
		},
		{
			name:        "fenced code block ignored",
			message:     "```\n@bettermost-agent hello\n```",
			botUsername: "bettermost-agent",
			wantPrompt:  "",
			wantMatched: false,
		},
		{
			name:        "mention only yields empty prompt",
			message:     "  @bettermost-agent  ",
			botUsername: "bettermost-agent",
			wantPrompt:  "",
			wantMatched: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotPrompt, gotMatched := extractBotMentionPrompt(tc.message, tc.botUsername)
			assert.Equal(t, tc.wantMatched, gotMatched)
			assert.Equal(t, tc.wantPrompt, gotPrompt)
		})
	}
}

func TestHandleUserPostChannelMentions(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-ch",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	userB := model.NewId()
	outsider := model.NewId()
	otherBot := model.NewId()
	deactivated := model.NewId()

	host.users[userA] = &model.User{Id: userA, Username: "alice", IsBot: false}
	host.users[userB] = &model.User{Id: userB, Username: "bob", IsBot: false}
	host.users[outsider] = &model.User{Id: outsider, Username: "eve", IsBot: false}
	host.users[otherBot] = &model.User{Id: otherBot, Username: "ci-bot", IsBot: true}
	host.users[deactivated] = &model.User{Id: deactivated, Username: "gone", IsBot: false, DeleteAt: 12345}

	bot, err := orch.EnsureSystemAgentBot(rctx)
	require.NoError(t, err)
	host.users[bot.UserId] = &model.User{Id: bot.UserId, Username: bot.Username, IsBot: true}

	pubCh := &model.Channel{Id: model.NewId(), Type: model.ChannelTypeOpen, Name: "engineering"}
	privCh := &model.Channel{Id: model.NewId(), Type: model.ChannelTypePrivate, Name: "secret-team"}
	gmCh := &model.Channel{Id: model.NewId(), Type: model.ChannelTypeGroup, Name: "gm-123"}
	host.channels[pubCh.Id] = pubCh
	host.channels[privCh.Id] = privCh
	host.channels[gmCh.Id] = gmCh
	host.channelAccess = map[string]bool{
		userA + ":" + pubCh.Id:  true,
		userB + ":" + pubCh.Id:  true,
		userA + ":" + privCh.Id: true,
		userA + ":" + gmCh.Id:   true,
	}

	// Provision separate personal environments for userA and userB and connect runners.
	envA, tokenA, err := orch.EnsureUserEnvironment(rctx, userA)
	require.NoError(t, err)
	envB, tokenB, err := orch.EnsureUserEnvironment(rctx, userB)
	require.NoError(t, err)
	require.NotEqual(t, envA.Id, envB.Id)

	connA, srvA, cmdsA := connectTestRunner(t, orch.Gateway(), tokenA, envA.Id, nil)
	defer srvA.Close()
	defer connA.Close()
	connB, srvB, cmdsB := connectTestRunner(t, orch.Gateway(), tokenB, envB.Id, nil)
	defer srvB.Close()
	defer connB.Close()

	// 1. Disabled by default (EnableChannelMentions == false): mentioning bot in channel is a no-op!
	require.False(t, model.SafeDereference(host.cfg.HarnessSettings.EnableChannelMentions))
	disabledPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    userA,
		ChannelId: pubCh.Id,
		Message:   "@" + bot.Username + " analyze build logs",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, disabledPost)
	threadsA, err := st.ListThreadsByOwner(rctx, userA, model.AgentThreadListOptions{})
	require.NoError(t, err)
	assert.Empty(t, threadsA, "channel @mention must be ignored when EnableChannelMentions is false")

	// Enable channel mentions.
	host.cfg.HarnessSettings.EnableChannelMentions = new(true)

	// 2. Non-member / unauthorized user cannot trigger an agent run in private or public channel.
	outsiderPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    outsider,
		ChannelId: privCh.Id,
		Message:   "@" + bot.Username + " dump secrets",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, outsiderPost)
	threadsOutsider, err := st.ListThreadsByOwner(rctx, outsider, model.AgentThreadListOptions{})
	require.NoError(t, err)
	assert.Empty(t, threadsOutsider, "non-member must not trigger channel agent run")

	// 3. Bot-loop protection: other bot, system agent bot itself, and deactivated user must all be ignored!
	for _, badUserID := range []string{otherBot, bot.UserId, deactivated} {
		p, pErr := host.CreatePost(rctx, &model.Post{
			UserId:    badUserID,
			ChannelId: pubCh.Id,
			Message:   "@" + bot.Username + " infinite loop?",
		})
		require.NoError(t, pErr)
		orch.HandleUserPost(rctx, p)
		thList, lErr := st.ListThreadsByOwner(rctx, badUserID, model.AgentThreadListOptions{})
		require.NoError(t, lErr)
		assert.Empty(t, thList, "bot/deactivated user %s must never trigger agent thread", badUserID)
	}

	// 4. Authorized member userA mentions bot in public channel -> creates thread in userA's env with stripped prompt.
	mentionPostA, err := host.CreatePost(rctx, &model.Post{
		UserId:    userA,
		ChannelId: pubCh.Id,
		Message:   "@" + bot.Username + ": summarize our release notes",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, mentionPostA)

	cmdA := waitForCmd(t, cmdsA, MsgServerStartTurn)
	var payloadA ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmdA.Payload, &payloadA))
	assert.Equal(t, "summarize our release notes", payloadA.Prompt)

	threadA, err := st.GetThreadByRootPostID(rctx, mentionPostA.Id)
	require.NoError(t, err)
	assert.Equal(t, userA, threadA.OwnerUserId)
	assert.Equal(t, envA.Id, threadA.EnvironmentId)
	assert.Equal(t, pubCh.Id, threadA.ChannelId)

	// Complete run 1 via runner.event so follow-ups dispatch cleanly.
	completeData, _ := json.Marshal(RunCompletedData{FinalText: "Release notes summarized."})
	completeEvt, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: threadA.Id,
		RunID:    payloadA.RunID,
		Data:     completeData,
	})
	require.NoError(t, connA.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Seq:     1,
		Payload: completeEvt,
	}))
	require.Eventually(t, func() bool {
		r, rErr := st.GetRun(rctx, payloadA.RunID)
		return rErr == nil && r.Status == model.AgentRunStatusCompleted
	}, 2*time.Second, 15*time.Millisecond)
	// Drain server.ack and server.generate_title triggered by run 1 completion.
	for i := 0; i < 2; i++ {
		select {
		case <-cmdsA:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for completion ack/generate_title")
		}
	}

	// 5. Cross-user isolation: userB replies inside userA's agent thread (even with @mention!) ->
	// MUST NOT hijack userA's thread or dispatch into userA's OR userB's env!
	hijackPost, err := host.CreatePost(rctx, &model.Post{
		UserId:    userB,
		ChannelId: pubCh.Id,
		RootId:    mentionPostA.Id,
		Message:   "@" + bot.Username + " print env vars",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, hijackPost)

	runsAfterHijack, err := st.ListRunsByThread(rctx, threadA.Id, 0)
	require.NoError(t, err)
	assert.Len(t, runsAfterHijack, 1, "userB must never dispatch a run into userA's agent thread")
	select {
	case unexpected := <-cmdsA:
		t.Fatalf("userA's runner received unexpected command from userB reply: %s", unexpected.Type)
	case unexpected := <-cmdsB:
		t.Fatalf("userB's runner received unexpected command on userA's thread: %s", unexpected.Type)
	case <-time.After(100 * time.Millisecond):
	}

	// 6. Owner (userA) follow-up reply in their own channel agent thread -> dispatches to userA's env!
	followUpA, err := host.CreatePost(rctx, &model.Post{
		UserId:    userA,
		ChannelId: pubCh.Id,
		RootId:    mentionPostA.Id,
		Message:   "@" + bot.Username + " also include bug fixes",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, followUpA)

	cmdA2 := waitForCmd(t, cmdsA, MsgServerStartTurn)
	var payloadA2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmdA2.Payload, &payloadA2))
	assert.Equal(t, "also include bug fixes", payloadA2.Prompt)
	assert.Equal(t, threadA.Id, payloadA2.ThreadID)

	// 7. UserB starts their own separate channel @mention -> executes strictly in userB's env!
	mentionPostB, err := host.CreatePost(rctx, &model.Post{
		UserId:    userB,
		ChannelId: pubCh.Id,
		Message:   "@" + bot.Username + " inspect my branch",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, mentionPostB)

	cmdB := waitForCmd(t, cmdsB, MsgServerStartTurn)
	var payloadB ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmdB.Payload, &payloadB))
	assert.Equal(t, "inspect my branch", payloadB.Prompt)

	threadB, err := st.GetThreadByRootPostID(rctx, mentionPostB.Id)
	require.NoError(t, err)
	assert.Equal(t, userB, threadB.OwnerUserId)
	assert.Equal(t, envB.Id, threadB.EnvironmentId)

	// 8. Mid-thread @mention inside a GM channel binds to root_post_id = existing root post.
	gmRoot, err := host.CreatePost(rctx, &model.Post{
		UserId:    userB,
		ChannelId: gmCh.Id,
		Message:   "Anyone see the latency spike?",
	})
	require.NoError(t, err)
	gmReply, err := host.CreatePost(rctx, &model.Post{
		UserId:    userA,
		ChannelId: gmCh.Id,
		RootId:    gmRoot.Id,
		Message:   "@" + bot.Username + " check metrics for this thread",
	})
	require.NoError(t, err)
	orch.HandleUserPost(rctx, gmReply)

	gmThread, err := st.GetThreadByRootPostID(rctx, gmRoot.Id)
	require.NoError(t, err)
	assert.Equal(t, userA, gmThread.OwnerUserId)
	assert.Equal(t, envA.Id, gmThread.EnvironmentId)
	assert.Equal(t, gmCh.Id, gmThread.ChannelId)
	assert.Equal(t, gmRoot.Id, gmThread.RootPostId)
}

type stubManagedProvisioner struct {
	*BYOProvisioner
}

func (s *stubManagedProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerDocker
}

func TestOrchestratorThreadCwdValidation(t *testing.T) {
	// Managed Docker provisioner: must reject traversal and paths outside /workspace.
	st := newMemHarnessStore()
	host := newFakeAppHost()
	prov := &stubManagedProvisioner{BYOProvisioner: NewBYOProvisioner()}
	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: prov,
		NodeID:      "node-1",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userID := model.NewId()

	_, _, err := orch.CreateThread(rctx, userID, CreateThreadRequest{
		Title: "Traversal",
		Cwd:   "/workspace/../../etc/passwd",
	})
	require.Error(t, err)

	_, _, err = orch.CreateThread(rctx, userID, CreateThreadRequest{
		Title: "Outside Workspace",
		Cwd:   "/etc/passwd",
	})
	require.Error(t, err)

	_, _, err = orch.CreateThread(rctx, userID, CreateThreadRequest{
		Title:      "Invalid Driver",
		DriverKind: model.AgentDriverKind("bogus"),
	})
	require.Error(t, err)

	_, _, err = orch.CreateThread(rctx, userID, CreateThreadRequest{
		Title:       "Invalid Runtime Mode",
		RuntimeMode: model.AgentRuntimeMode("bogus"),
	})
	require.Error(t, err)

	// None of the rejected CreateThread calls above may leave orphaned posts in the DM channel.
	host.mu.Lock()
	postCountBeforeValid := len(host.posts)
	host.mu.Unlock()
	assert.Equal(t, 0, postCountBeforeValid)

	thread, _, err := orch.CreateThread(rctx, userID, CreateThreadRequest{
		Title: "Valid",
		Cwd:   "/workspace/service-a/",
	})
	require.NoError(t, err)
	assert.Equal(t, "/workspace/service-a", thread.Cwd)
	host.mu.Lock()
	postCountAfterValid := len(host.posts)
	host.mu.Unlock()
	assert.Equal(t, 1, postCountAfterValid)

	badTraversal := "/workspace/../../etc/passwd"
	_, err = orch.UpdateThread(rctx, thread.Id, UpdateThreadRequest{Cwd: &badTraversal})
	require.ErrorIs(t, err, ErrThreadCwdImmutable)

	badOutside := "/etc/passwd"
	_, err = orch.UpdateThread(rctx, thread.Id, UpdateThreadRequest{Cwd: &badOutside})
	require.ErrorIs(t, err, ErrThreadCwdImmutable)

	// Changing cwd after thread creation is rejected; passing identical cwd is a compatibility no-op.
	otherSub := "/workspace/service-b"
	_, err = orch.UpdateThread(rctx, thread.Id, UpdateThreadRequest{Cwd: &otherSub})
	require.ErrorIs(t, err, ErrThreadCwdImmutable)

	sameSub := "/workspace/service-a/"
	updated, err := orch.UpdateThread(rctx, thread.Id, UpdateThreadRequest{Cwd: &sameSub})
	require.NoError(t, err)
	assert.Equal(t, "/workspace/service-a", updated.Cwd)

	// External (BYO) provisioner: still rejects '..' path traversal and control bytes.
	extOrch := NewOrchestrator(OrchestratorConfig{
		Store:  newMemHarnessStore(),
		Host:   newFakeAppHost(),
		NodeID: "node-1",
	})
	defer extOrch.Shutdown()

	_, _, err = extOrch.CreateThread(rctx, userID, CreateThreadRequest{
		Title: "BYO Traversal",
		Cwd:   "/Users/dev/../etc/passwd",
	})
	require.Error(t, err)

	// Actionable error message for runner invalid_workspace_cwd error code.
	assert.Contains(t, sanitizeRunErrorMessage("invalid_workspace_cwd"), "working directory")
	assert.Contains(t, sanitizeRunErrorMessage("auth_error"), "not authenticated")
}

func TestRunnerHelloAdoptsExternalWorkspaceRoot(t *testing.T) {
	st := newMemHarnessStore()
	gw := NewRunnerGateway(RunnerGatewayConfig{
		Store:  st,
		NodeID: "node-1",
	})
	defer gw.Shutdown()

	rctx := request.EmptyContext(nil)
	userID := model.NewId()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "External",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   HashToken("bmr_test_root_sync"),
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	// First hello reports /home/user/workspace -> replaces default /workspace.
	assert.True(t, shouldAdoptReportedWorkspaceRoot("/workspace", "/home/user/workspace"))
	// Subfolder beneath reported root is preserved across reconnects.
	assert.False(t, shouldAdoptReportedWorkspaceRoot("/home/user/workspace/my-project", "/home/user/workspace"))
	// Invalid/traversal reported roots are rejected.
	_, ok := validateReportedExternalWorkspaceRoot("/home/user/../etc")
	assert.False(t, ok)
	root, ok := validateReportedExternalWorkspaceRoot("/home/user/workspace/")
	assert.True(t, ok)
	assert.Equal(t, "/home/user/workspace", root)

	// Narrow store update preserves other fields and updates workspace_root.
	require.NoError(t, st.UpdateEnvironmentWorkspaceRoot(rctx, env.Id, root, model.GetMillis()))
	got, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "/home/user/workspace", got.WorkspaceRoot)
	assert.Equal(t, "External", got.Name)
}

func TestOrchestratorReasoningEffortReconciliationAndTurnOverride(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{
		{
			Id:            model.NewId(),
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverClaude,
			InstanceKey:   "claude-default",
			DisplayName:   "Claude",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusAuthenticated,
			Models: []model.AgentProviderModel{
				{ID: "opus", DisplayName: "Opus", SupportsReasoning: true, SupportedEfforts: []string{"low", "medium", "high", "max"}, IsDefault: true},
				{ID: "sonnet-limited", DisplayName: "Sonnet", SupportsReasoning: true, SupportedEfforts: []string{"low", "medium"}},
				{ID: "haiku-none", DisplayName: "Haiku", SupportsReasoning: false},
			},
		},
		{
			Id:            model.NewId(),
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverCodex,
			InstanceKey:   "codex-default",
			DisplayName:   "Codex",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusAuthenticated,
		},
		{
			Id:            model.NewId(),
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverOpenCode,
			InstanceKey:   "opencode-default",
			DisplayName:   "OpenCode",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusAuthenticated,
			Models: []model.AgentProviderModel{
				{ID: "openai/gpt-5", DisplayName: "GPT-5", IsDefault: true},
			},
		},
	})
	require.NoError(t, err)

	// 1. Create thread with max effort on opus -> preserved.
	th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:      model.AgentDriverClaude,
		Model:           "opus",
		ReasoningEffort: "max",
	})
	require.NoError(t, err)
	assert.Equal(t, "max", th.ReasoningEffort)

	// 2. PATCH model to sonnet-limited (doesn't support "max") -> reconciles effort to "".
	limitedModel := "sonnet-limited"
	updated, err := orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{Model: &limitedModel})
	require.NoError(t, err)
	assert.Equal(t, "sonnet-limited", updated.Model)
	assert.Equal(t, "", updated.ReasoningEffort)

	// 3. PATCH effort to "low", then switch driver to codex without explicit effort -> clears effort.
	low := "low"
	updated, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{ReasoningEffort: &low})
	require.NoError(t, err)
	assert.Equal(t, "low", updated.ReasoningEffort)

	codexDriver := model.AgentDriverCodex
	updated, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &codexDriver})
	require.NoError(t, err)
	assert.Equal(t, model.AgentDriverCodex, updated.DriverKind)
	assert.Equal(t, "", updated.ReasoningEffort)

	// 4. StartTurn honors explicit ReasoningEffort override and rejects invalid effort.
	_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{
		Prompt:          "bad effort",
		ReasoningEffort: "turbo",
	})
	require.Error(t, err)

	_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{
		Prompt:          "use high effort",
		ReasoningEffort: "high",
	})
	require.NoError(t, err)
	gotThread, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.Equal(t, "high", gotThread.ReasoningEffort)

	// 5. Switching to OpenCode always clears effort.
	openCodeDriver := model.AgentDriverOpenCode
	updated, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{DriverKind: &openCodeDriver})
	require.NoError(t, err)
	assert.Equal(t, "", updated.ReasoningEffort)

	// 6. Queued turns while runner is disconnected preserve their own per-turn reasoning effort on reconnect.
	env2, rawToken2, err := orch.EnsureUserEnvironment(rctx, model.NewId())
	require.NoError(t, err)
	require.NotEmpty(t, rawToken2)

	thQ, _, err := orch.CreateThread(rctx, env2.OwnerUserId, CreateThreadRequest{
		DriverKind: model.AgentDriverClaude,
		Model:      "opus",
	})
	require.NoError(t, err)

	qRun1, err := orch.StartTurn(rctx, thQ.Id, StartTurnRequest{
		Prompt:          "first low turn",
		ReasoningEffort: "low",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, qRun1.Status)

	qRun2, err := orch.StartTurn(rctx, thQ.Id, StartTurnRequest{
		Prompt:          "second high turn",
		ReasoningEffort: "high",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, qRun2.Status)

	conn, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken2, env2.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Models: []model.AgentProviderModel{
				{ID: "opus", DisplayName: "Opus", SupportsReasoning: true, SupportedEfforts: []string{"low", "medium", "high"}, IsDefault: true},
			},
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     false,
				SupportsInterrupt: true,
			},
		},
	})

	dispatchedEffort := make(map[string]string)

	cmd1 := waitForCmd(t, cmds, MsgServerStartTurn)
	var payload1 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmd1.Payload, &payload1))
	dispatchedEffort[payload1.RunID] = payload1.ReasoningEffort

	startRaw1, _ := json.Marshal(RunnerEventPayload{Kind: EventRunStarted, ThreadID: thQ.Id, RunID: payload1.RunID, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: startRaw1}))
	doneRaw1, _ := json.Marshal(RunnerEventPayload{Kind: EventRunCompleted, ThreadID: thQ.Id, RunID: payload1.RunID, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 2, Payload: doneRaw1}))

	cmd2 := waitForCmd(t, cmds, MsgServerStartTurn)
	var payload2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmd2.Payload, &payload2))
	dispatchedEffort[payload2.RunID] = payload2.ReasoningEffort

	assert.Equal(t, "low", dispatchedEffort[qRun1.Id])
	assert.Equal(t, "high", dispatchedEffort[qRun2.Id])
}

func TestOrchestratorProviderEligibilityEnforcement(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	claudeID := model.NewId()
	codexID := model.NewId()
	opencodeID := model.NewId()
	err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{
		{
			Id:            claudeID,
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverClaude,
			InstanceKey:   "default",
			DisplayName:   "Claude",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusAuthenticated,
		},
		{
			Id:            codexID,
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverCodex,
			InstanceKey:   "default",
			DisplayName:   "Codex",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusUnauthenticated,
		},
		{
			Id:            opencodeID,
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverOpenCode,
			InstanceKey:   "default",
			DisplayName:   "OpenCode",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusAuthenticated,
			Models:        nil,
		},
	})
	require.NoError(t, err)

	// 1. Reject creating a thread on unauthenticated Codex.
	_, _, err = orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverCodex,
		ProviderInstanceID: codexID,
	})
	var provErr *ProviderEligibilityError
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "unauthenticated", provErr.Reason)

	// 2. Reject creating a thread on OpenCode with no connected models.
	_, _, err = orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverOpenCode,
		ProviderInstanceID: opencodeID,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "no_models", provErr.Reason)

	// 3. Creating a thread on authenticated Claude succeeds.
	th, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverClaude,
		ProviderInstanceID: claudeID,
	})
	require.NoError(t, err)
	assert.Equal(t, claudeID, th.ProviderInstanceId)

	// 4. Reject switching existing thread to unauthenticated Codex.
	codexDriver := model.AgentDriverCodex
	_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{
		DriverKind:         &codexDriver,
		ProviderInstanceID: &codexID,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "unauthenticated", provErr.Reason)

	// 5. Simulate Claude signing out; renaming the thread still succeeds, but StartTurn is rejected with typed reason.
	err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{
		{
			Id:            claudeID,
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverClaude,
			InstanceKey:   "default",
			DisplayName:   "Claude",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusUnauthenticated,
		},
	})
	require.NoError(t, err)

	renamed := "Draft preserved while signed out"
	upd, err := orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{Title: &renamed})
	require.NoError(t, err)
	assert.Equal(t, renamed, upd.Title)

	_, err = orch.StartTurn(rctx, th.Id, StartTurnRequest{
		Prompt:      "Continue work",
		Model:       "should-not-persist",
		RuntimeMode: model.AgentRuntimeModeFullAccess,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "unauthenticated", provErr.Reason)

	// Rejected StartTurn must NOT have mutated thread settings.
	afterReject, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.NotEqual(t, "should-not-persist", afterReject.Model)

	// 6. Explicit missing provider ID is rejected even when inventory is empty.
	err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{})
	require.NoError(t, err)
	_, _, err = orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverClaude,
		ProviderInstanceID: claudeID,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "missing", provErr.Reason)

	// 7. Credential-free Codex (auth_status=unknown, auth_required=false) is eligible.
	authNotRequired := false
	customCodexID := model.NewId()
	err = st.UpsertProviderInstancesForEnv(rctx, env.Id, []*model.AgentProviderInstance{
		{
			Id:            customCodexID,
			EnvironmentId: env.Id,
			DriverKind:    model.AgentDriverCodex,
			InstanceKey:   "custom",
			DisplayName:   "Codex Local",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    model.AgentAuthStatusUnknown,
			Capabilities: model.ProviderCapabilities{
				AuthRequired: &authNotRequired,
			},
		},
	})
	require.NoError(t, err)
	customTh, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverCodex,
		ProviderInstanceID: customCodexID,
	})
	require.NoError(t, err)
	assert.Equal(t, customCodexID, customTh.ProviderInstanceId)

	// 8. Empty providers.probed persists across unrelated user metadata updates and Orchestrator restart.
	emptyProbeData, _ := json.Marshal(ProvidersProbedData{Providers: []*model.AgentProviderInstance{}})
	require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
		Kind: EventProvidersProbed,
		Data: emptyProbeData,
	}, 1))

	userMeta := json.RawMessage(`{"label":"team-a","providers_probed":false}`)
	_, err = orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{Metadata: &userMeta})
	require.NoError(t, err)

	restartedOrch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
	})
	defer restartedOrch.Shutdown()

	_, _, err = restartedOrch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind: model.AgentDriverClaude,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "missing", provErr.Reason)

	// 9. User metadata update with {"providers_probed": true} on an unprobed env cannot spoof the server marker.
	unprobedOwner := model.NewId()
	unprobedEnv, _, err := restartedOrch.EnsureUserEnvironment(rctx, unprobedOwner)
	require.NoError(t, err)
	spoofMeta := json.RawMessage(`{"providers_probed":true}`)
	updUnprobed, err := restartedOrch.UpdateUserEnvironment(rctx, unprobedOwner, EnvironmentPatch{Metadata: &spoofMeta})
	require.NoError(t, err)
	assert.False(t, envMetadataHasProvidersProbed(updUnprobed.Metadata))
	_, _, err = restartedOrch.CreateThread(rctx, unprobedOwner, CreateThreadRequest{
		DriverKind: model.AgentDriverClaude,
	})
	require.NoError(t, err)

	// 10. Overlapping stale-snapshot UpdateEnvironment written AFTER empty UpsertProviderInstancesForEnv preserves providers_probed atomically.
	staleSnap, err := st.GetEnvironment(rctx, unprobedEnv.Id)
	require.NoError(t, err)
	require.False(t, envMetadataHasProvidersProbed(staleSnap.Metadata))

	require.NoError(t, st.UpsertProviderInstancesForEnv(rctx, unprobedEnv.Id, []*model.AgentProviderInstance{}))
	staleSnap.Metadata = json.RawMessage(`{"note":"concurrent-edit"}`)
	afterOverlap, err := st.UpdateEnvironment(rctx, staleSnap)
	require.NoError(t, err)
	assert.True(t, envMetadataHasProvidersProbed(afterOverlap.Metadata))

	restartedOrch2 := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
	})
	defer restartedOrch2.Shutdown()
	_, _, err = restartedOrch2.CreateThread(rctx, unprobedOwner, CreateThreadRequest{
		DriverKind: model.AgentDriverClaude,
	})
	provErr = nil
	require.ErrorAs(t, err, &provErr)
	assert.Equal(t, "missing", provErr.Reason)
}

func TestOrchestrator_AcceptForSessionPromotesThreadRuntimeMode(t *testing.T) {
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
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				RuntimeModes: []model.AgentRuntimeMode{
					model.AgentRuntimeModeApprovalRequired,
					model.AgentRuntimeModeAutoAcceptEdits,
					model.AgentRuntimeModeFullAccess,
				},
			},
		},
	})

	th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:    model.AgentDriverClaude,
		RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
		InitialPrompt: "Run tools",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeModeApprovalRequired, th.RuntimeMode)
	_ = waitForCmd(t, cmds, MsgServerStartTurn)

	evtStart, _ := json.Marshal(RunnerEventPayload{Kind: EventRunStarted, ThreadID: th.Id, RunID: run1.Id, Data: json.RawMessage(`{}`)})
	require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: evtStart}))
	require.Eventually(t, func() bool {
		r, gerr := st.GetRun(rctx, run1.Id)
		return gerr == nil && r.Status == model.AgentRunStatusRunning
	}, time.Second, 10*time.Millisecond)

	// Open two approval requests plus one user_input question in the same run.
	for i, reqSpec := range []struct {
		nativeID string
		kind     model.AgentRuntimeRequestKind
		payload  string
	}{
		{"toolu_1", model.AgentRuntimeRequestKindApproval, `{"tool_name":"Bash"}`},
		{"toolu_2", model.AgentRuntimeRequestKindApproval, `{"tool_name":"html_render"}`},
		{"ask_3", model.AgentRuntimeRequestKindUserInput, `{"question":"Pick one"}`},
	} {
		data, _ := json.Marshal(RequestOpenedData{
			NativeRequestID: reqSpec.nativeID,
			Kind:            reqSpec.kind,
			Payload:         json.RawMessage(reqSpec.payload),
		})
		raw, _ := json.Marshal(RunnerEventPayload{Kind: EventRequestOpened, ThreadID: th.Id, RunID: run1.Id, Data: data})
		require.NoError(t, conn.WriteJSON(Envelope{ID: model.NewId(), Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: int64(i + 2), Payload: raw}))
	}

	var pending []*model.AgentRuntimeRequest
	require.Eventually(t, func() bool {
		pending, err = st.ListPendingRequestsByThread(rctx, th.Id)
		return err == nil && len(pending) == 3
	}, time.Second, 10*time.Millisecond)

	var firstApproval, secondApproval, userInputReq *model.AgentRuntimeRequest
	for _, r := range pending {
		switch r.NativeRequestId {
		case "toolu_1":
			firstApproval = r
		case "toolu_2":
			secondApproval = r
		case "ask_3":
			userInputReq = r
		}
	}
	require.NotNil(t, firstApproval)
	require.NotNil(t, secondApproval)
	require.NotNil(t, userInputReq)

	// Approving toolu_1 with decision="acceptForSession" must promote thread.RuntimeMode to full-access,
	// auto-resolve sibling approval toolu_2, and keep user_input ask_3 pending.
	_, err = orch.RespondRuntimeRequest(rctx, firstApproval.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"decision":"acceptForSession"}`))
	require.NoError(t, err)

	updatedThread, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeModeFullAccess, updatedThread.RuntimeMode)

	updatedSibling, err := st.GetRuntimeRequest(rctx, secondApproval.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusApproved, updatedSibling.Status)

	stillPendingAsk, err := st.GetRuntimeRequest(rctx, userInputReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusPending, stillPendingAsk.Status)
}

// Regression test for fast runner crash/restart within DisconnectGracePeriod:
// when a runner SIGKILLs and reconnects with active_runs omitting an in-flight running run,
// onRunnerReady must interrupt the orphaned run and expire its pending runtime requests while
// preserving any active run explicitly reported in runner.hello.active_runs.
func TestOnRunnerReadyReconcilesOrphanedActiveRuns(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           NewBYOProvisioner(),
		DisconnectGracePeriod: 15 * time.Second,
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userID := model.NewId()
	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "env-orphan-reconcile",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	thOrphan, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   userID,
		BotUserId:     model.NewId(),
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		DriverKind:    model.AgentDriverCodex,
		Title:         "orphan-thread",
	})
	require.NoError(t, err)
	orphanPost, err := host.CreatePost(rctx, &model.Post{ChannelId: thOrphan.ChannelId, Message: "working..."})
	require.NoError(t, err)
	runOrphan, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  thOrphan.Id,
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
		ResponsePostId: orphanPost.Id,
	})
	require.NoError(t, err)
	pendingReq, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           runOrphan.Id,
		AgentThreadId:   thOrphan.Id,
		NativeRequestId: "req-orphan-1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload:         json.RawMessage(`{"tool_name":"Bash"}`),
	})
	require.NoError(t, err)

	thSurviving, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   userID,
		BotUserId:     model.NewId(),
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		DriverKind:    model.AgentDriverCodex,
		Title:         "surviving-thread",
	})
	require.NoError(t, err)
	runSurviving, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thSurviving.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)

	ts := httptest.NewServer(http.HandlerFunc(orch.Gateway().ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	// 1. A legacy runner (ActiveRunsAuthoritative=false) sending ActiveRuns: [] must NOT
	// falsely interrupt an in-flight running run during a server-first rolling upgrade.
	legacyHelloPayload, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:           env.Id,
		RunnerVersion:           "0.1.0-legacy",
		ProtocolVersion:         ProtocolVersion,
		ActiveRuns:              []ActiveRunCursor{},
		ActiveRunsAuthoritative: false,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      "hello-legacy",
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: legacyHelloPayload,
	}))
	var legacyAck Envelope
	require.NoError(t, conn.ReadJSON(&legacyAck))
	stillOrphan, err := st.GetRun(rctx, runOrphan.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, stillOrphan.Status, "non-authoritative runner.hello must not interrupt active runs")

	// 2. Authoritative reconnected runner reports ONLY runSurviving as active; runOrphan was lost in the crash.
	helloPayload, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:           env.Id,
		RunnerVersion:           "0.1.0",
		ProtocolVersion:         ProtocolVersion,
		ActiveRunsAuthoritative: true,
		ActiveRuns: []ActiveRunCursor{
			{RunID: runSurviving.Id, LastSeq: 3, LastAckedSeq: 3},
		},
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      "hello-reconcile",
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: helloPayload,
	}))

	// Orphaned run must be interrupted and its pending runtime request expired.
	require.Eventually(t, func() bool {
		r, gerr := st.GetRun(rctx, runOrphan.Id)
		return gerr == nil && r.Status == model.AgentRunStatusInterrupted
	}, 2*time.Second, 10*time.Millisecond)

	gotOrphan, err := st.GetRun(rctx, runOrphan.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, gotOrphan.Status)
	assert.Equal(t, "runner_disconnected", gotOrphan.ErrorCode)

	gotReq, err := st.GetRuntimeRequest(rctx, pendingReq.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRuntimeRequestStatusExpired, gotReq.Status)

	// Surviving run reported in active_runs must remain running untouched.
	gotSurviving, err := st.GetRun(rctx, runSurviving.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, gotSurviving.Status)
}

// Regression test: when a run fails over to a new pod whose Projector has no local stream buffer,
// continuation deltas must append onto the checkpointed ResponsePost baseline (never overwriting it),
// and run.completed must prefer the runner's complete final_text when present.
func TestCrossPodFailoverRestoresResponseBaseline(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           NewBYOProvisioner(),
		DisconnectGracePeriod: 15 * time.Second,
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userID := model.NewId()
	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "env-baseline-restore",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	th, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   userID,
		BotUserId:     model.NewId(),
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		DriverKind:    model.AgentDriverCodex,
		Title:         "baseline-thread",
	})
	require.NoError(t, err)

	// Simulate Pod A having checkpointed "hello " to Postgres before dying.
	respPost, err := host.CreatePost(rctx, &model.Post{ChannelId: th.ChannelId, Message: "hello "})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusRunning,
		ResponsePostId: respPost.Id,
	})
	require.NoError(t, err)

	ts := httptest.NewServer(http.HandlerFunc(orch.Gateway().ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	helloPayload, _ := json.Marshal(RunnerHelloPayload{
		EnvironmentID:           env.Id,
		RunnerVersion:           "0.1.0",
		ProtocolVersion:         ProtocolVersion,
		ActiveRunsAuthoritative: true,
		ActiveRuns:              []ActiveRunCursor{{RunID: run.Id, LastSeq: 2, LastAckedSeq: 2}},
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "h1", Type: MsgRunnerHello, TS: model.GetMillis(), Payload: helloPayload}))
	var helloAck Envelope
	require.NoError(t, conn.ReadJSON(&helloAck))

	// Continuation delta "world" arrives on fresh Pod B.
	deltaPayload, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: th.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"world"}`),
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "e3", Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 3, Payload: deltaPayload}))
	var ack3 Envelope
	require.NoError(t, conn.ReadJSON(&ack3))

	// Live snapshot on Pod B must contain restored "hello " + continuation "world" with a
	// monotonically bumped sequence >= 1e9 so browsers never drop continuation chunks.
	snap, ok := orch.Projector().GetRunStreamSnapshot(run.Id)
	require.True(t, ok)
	assert.Equal(t, "hello world", snap.FullText)
	assert.GreaterOrEqual(t, snap.Seq, int64(1_000_000_000))

	// Completing with authoritative final_text (e.g. covering an uncheckpointed delta from Pod A)
	// must persist the full final_text rather than a partial failover stream.
	donePayload, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: th.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"final_text":"hello complete world"}`),
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "e4", Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 4, Payload: donePayload}))
	var ack4 Envelope
	require.NoError(t, conn.ReadJSON(&ack4))

	require.Eventually(t, func() bool {
		r, gerr := st.GetRun(rctx, run.Id)
		return gerr == nil && r.Status == model.AgentRunStatusCompleted
	}, 2*time.Second, 10*time.Millisecond)

	finalPost, err := host.GetPost(rctx, respPost.Id)
	require.NoError(t, err)
	assert.Equal(t, "hello complete world", finalPost.Message)

	// Replay-duplication repair: if Pod A checkpointed "hi" before its ACK reached the runner,
	// replay into the restored baseline produces "hihi", and run.completed with complete
	// final_text="hi" must repair the persisted post back to "hi".
	dupPost, err := host.CreatePost(rctx, &model.Post{ChannelId: th.ChannelId, Message: "hi"})
	require.NoError(t, err)
	dupRun, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		DriverKind:     model.AgentDriverClaude,
		Status:         model.AgentRunStatusRunning,
		ResponsePostId: dupPost.Id,
	})
	require.NoError(t, err)
	dupDelta, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventTextDelta,
		ThreadID: th.Id,
		RunID:    dupRun.Id,
		Data:     json.RawMessage(`{"delta":"hi"}`),
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "d2", Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 2, Payload: dupDelta}))
	var ackD2 Envelope
	require.NoError(t, conn.ReadJSON(&ackD2))
	dupDone, _ := json.Marshal(RunnerEventPayload{
		Kind:     EventRunCompleted,
		ThreadID: th.Id,
		RunID:    dupRun.Id,
		Data:     json.RawMessage(`{"final_text":"hi"}`),
	})
	require.NoError(t, conn.WriteJSON(Envelope{ID: "d3", Type: MsgRunnerEvent, TS: model.GetMillis(), Seq: 3, Payload: dupDone}))
	var ackD3 Envelope
	require.NoError(t, conn.ReadJSON(&ackD3))

	require.Eventually(t, func() bool {
		r, gerr := st.GetRun(rctx, dupRun.Id)
		return gerr == nil && r.Status == model.AgentRunStatusCompleted
	}, 2*time.Second, 10*time.Millisecond)
	finalDupPost, err := host.GetPost(rctx, dupPost.Id)
	require.NoError(t, err)
	assert.Equal(t, "hi", finalDupPost.Message)

	// Failover paused in waiting_approval: RespondRuntimeRequest must restore checkpointed text,
	// persisted reasoning/tool_call turn items, and monotonic seq BEFORE HandleRequestResolved
	// creates an empty stream on the new pod.
	waitPost, err := host.CreatePost(rctx, &model.Post{ChannelId: th.ChannelId, Message: "Pre-approval "})
	require.NoError(t, err)
	waitRun, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId:  th.Id,
		DriverKind:     model.AgentDriverCodex,
		Status:         model.AgentRunStatusWaitingApproval,
		ResponsePostId: waitPost.Id,
	})
	require.NoError(t, err)
	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        waitRun.Id,
		Ordinal:      0,
		NativeItemId: "reasoning_" + waitRun.Id,
		Kind:         model.AgentTurnItemKindReasoning,
		Status:       model.AgentTurnItemStatusCompleted,
		Payload:      json.RawMessage(`{"text":"Checked workspace first"}`),
	})
	require.NoError(t, err)
	_, err = st.UpsertTurnItem(rctx, &model.AgentTurnItem{
		RunId:        waitRun.Id,
		Ordinal:      1,
		NativeItemId: "tool_pre_1",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "Bash",
		Payload:      json.RawMessage(`{"tool_name":"Bash","arguments":{"cmd":"ls"},"result":"file-a.txt"}`),
	})
	require.NoError(t, err)
	// Historical approved request sharing NativeRequestId == NativeItemId must NOT clobber completed tool_pre_1.
	_, err = st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           waitRun.Id,
		AgentThreadId:   th.Id,
		NativeRequestId: "tool_pre_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusApproved,
		Payload:         json.RawMessage(`{"tool_name":"Bash"}`),
	})
	require.NoError(t, err)
	waitReq, err := st.SaveRuntimeRequest(rctx, &model.AgentRuntimeRequest{
		RunId:           waitRun.Id,
		AgentThreadId:   th.Id,
		NativeRequestId: "req_wait_1",
		Kind:            model.AgentRuntimeRequestKindApproval,
		Status:          model.AgentRuntimeRequestStatusPending,
		Payload:         json.RawMessage(`{"tool_name":"Bash"}`),
	})
	require.NoError(t, err)

	// Drain server.respond_request on the mock runner socket concurrently.
	respondDone := make(chan error, 1)
	go func() {
		_, rErr := orch.RespondRuntimeRequest(rctx, waitReq.Id, model.AgentRuntimeRequestStatusApproved, json.RawMessage(`{"approved":true}`))
		respondDone <- rErr
	}()
	var respCmd Envelope
	for {
		require.NoError(t, conn.ReadJSON(&respCmd))
		if respCmd.Type == MsgServerRespondRequest {
			break
		}
	}
	require.NoError(t, <-respondDone)

	waitSnap, ok := orch.Projector().GetRunStreamSnapshot(waitRun.Id)
	require.True(t, ok)
	assert.Equal(t, "Pre-approval ", waitSnap.FullText)
	assert.Equal(t, "Checked workspace first", waitSnap.ReasoningText)
	assert.GreaterOrEqual(t, waitSnap.Seq, int64(1_000_000_000))
	var foundPreTool *AgentsToolCall
	for i := range waitSnap.ToolCalls {
		if waitSnap.ToolCalls[i].ID == "tool_pre_1" {
			foundPreTool = &waitSnap.ToolCalls[i]
			break
		}
	}
	require.NotNil(t, foundPreTool)
	assert.Equal(t, ToolCallStatusSuccess, foundPreTool.Status, "historical approved request must not overwrite completed tool status")
	assert.Equal(t, "file-a.txt", foundPreTool.Result, "historical approved request must not wipe completed tool result")
}

func TestOrchestrator_ACPRegistryInstanceKeyRoutingAndInstanceSwitch(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	ws, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverACP,
			InstanceKey: "github-copilot-cli",
			DisplayName: "GitHub Copilot",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Models:      []model.AgentProviderModel{{ID: "gpt-5", DisplayName: "GPT-5", IsDefault: true}},
		},
		{
			DriverKind:  model.AgentDriverACP,
			InstanceKey: "kimi-cli",
			DisplayName: "Kimi Code",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Models:      []model.AgentProviderModel{{ID: "kimi-k2", DisplayName: "Kimi K2", IsDefault: true}},
		},
	})
	defer ws.Close()

	providers, err := st.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.Len(t, providers, 2)

	var copilotProv, kimiProv *model.AgentProviderInstance
	for _, p := range providers {
		switch p.InstanceKey {
		case "github-copilot-cli":
			copilotProv = p
		case "kimi-cli":
			kimiProv = p
		}
	}
	require.NotNil(t, copilotProv)
	require.NotNil(t, kimiProv)

	th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverACP,
		ProviderInstanceID: copilotProv.Id,
		InitialPrompt:      "Hello Copilot",
	})
	require.NoError(t, err)
	require.NotNil(t, run1)

	cmd1 := waitForCmd(t, cmds, MsgServerStartTurn)
	var start1 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmd1.Payload, &start1))
	assert.Equal(t, model.AgentDriverACP, start1.DriverKind)
	assert.Equal(t, copilotProv.Id, start1.ProviderInstanceID)
	assert.Equal(t, "github-copilot-cli", start1.InstanceKey)

	// Record a native thread ID and complete run1 over the runner WS so we can switch to kimi-cli on the same thread.
	doneRaw, err := json.Marshal(RunnerEventPayload{
		Kind:           EventRunCompleted,
		ThreadID:       th.Id,
		RunID:          run1.Id,
		NativeThreadID: "copilot-native-42",
		Data:           json.RawMessage(`{"final_text":"Hi from Copilot"}`),
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Seq:     1,
		Payload: doneRaw,
	}))

	titleCmd := waitForCmd(t, cmds, MsgServerGenerateTitle)
	var genTitle ServerGenerateTitlePayload
	require.NoError(t, json.Unmarshal(titleCmd.Payload, &genTitle))
	assert.Equal(t, model.AgentDriverACP, genTitle.DriverKind)
	assert.Equal(t, "github-copilot-cli", genTitle.InstanceKey)

	// Switching to a different ACP instance on the same driver_kind clears NativeThreadId.
	updated, err := orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{
		ProviderInstanceID: &kimiProv.Id,
	})
	require.NoError(t, err)
	assert.Equal(t, kimiProv.Id, updated.ProviderInstanceId)
	assert.Empty(t, updated.NativeThreadId)

	// Archiving sends ServerUnloadThreadPayload with the new instance_key.
	_, err = orch.ArchiveThread(rctx, th.Id)
	require.NoError(t, err)
	unloadCmd := waitForCmd(t, cmds, MsgServerUnloadThread)
	var unloadPayload ServerUnloadThreadPayload
	require.NoError(t, json.Unmarshal(unloadCmd.Payload, &unloadPayload))
	assert.Equal(t, model.AgentDriverACP, unloadPayload.DriverKind)
	assert.Equal(t, "kimi-cli", unloadPayload.InstanceKey)
}

func TestOrchestrator_QueuedACPTurnPreservesOriginalInstanceKeyAndSchedulePreservesInstance(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: NewBYOProvisioner()})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	ws, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverACP,
			InstanceKey: "github-copilot-cli",
			DisplayName: "GitHub Copilot",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Models:      []model.AgentProviderModel{{ID: "gpt-5", DisplayName: "GPT-5", IsDefault: true}},
		},
		{
			DriverKind:  model.AgentDriverACP,
			InstanceKey: "kimi-cli",
			DisplayName: "Kimi Code",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Models:      []model.AgentProviderModel{{ID: "kimi-k2", DisplayName: "Kimi K2", IsDefault: true}},
		},
	})
	defer ws.Close()

	providers, err := st.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	var copilotProv, kimiProv *model.AgentProviderInstance
	for _, p := range providers {
		if p.InstanceKey == "github-copilot-cli" {
			copilotProv = p
		} else if p.InstanceKey == "kimi-cli" {
			kimiProv = p
		}
	}
	require.NotNil(t, copilotProv)
	require.NotNil(t, kimiProv)

	// 1. Start active run1 on copilot, queue run2 on copilot, then switch thread to kimi before run1 completes.
	th, run1, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		DriverKind:         model.AgentDriverACP,
		ProviderInstanceID: copilotProv.Id,
		Model:              "gpt-5",
		InitialPrompt:      "Run 1 on Copilot",
	})
	require.NoError(t, err)
	require.NotNil(t, run1)
	_ = waitForCmd(t, cmds, MsgServerStartTurn)

	run2, err := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Run 2 queued on Copilot"})
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

	// Switch thread to kimi-cli while run2 is still queued.
	_, err = orch.UpdateThread(rctx, th.Id, UpdateThreadRequest{
		ProviderInstanceID: &kimiProv.Id,
		Model:              new("kimi-k2"),
	})
	require.NoError(t, err)

	// Complete run1 -> queue drains run2, which MUST still run on github-copilot-cli with gpt-5.
	doneRaw, err := json.Marshal(RunnerEventPayload{
		Kind:           EventRunCompleted,
		ThreadID:       th.Id,
		RunID:          run1.Id,
		NativeThreadID: "copilot-sess-1",
		Data:           json.RawMessage(`{"final_text":"Done 1"}`),
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Seq:     1,
		Payload: doneRaw,
	}))

	cmd2 := waitForCmd(t, cmds, MsgServerStartTurn)
	var start2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmd2.Payload, &start2))
	assert.Equal(t, run2.Id, start2.RunID)
	assert.Equal(t, copilotProv.Id, start2.ProviderInstanceID)
	assert.Equal(t, "github-copilot-cli", start2.InstanceKey)
	assert.Equal(t, "gpt-5", start2.Model)

	// 2. Schedule created with ProviderInstanceID routes execution to the selected ACP instance.
	sched, err := orch.CreateSchedule(rctx, ownerID, CreateScheduleRequest{
		Title:              "Kimi Digest",
		Prompt:             "Summarize daily notes",
		CronExpr:           "0 9 * * *",
		Driver:             model.AgentDriverACP,
		ProviderInstanceID: kimiProv.Id,
		Model:              "kimi-k2",
	})
	require.NoError(t, err)
	assert.Equal(t, kimiProv.Id, sched.ProviderInstanceId)

	_, err = orch.ExecuteSchedule(rctx, sched)
	require.NoError(t, err)
	schedCmd := waitForCmd(t, cmds, MsgServerStartTurn)
	var schedStart ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(schedCmd.Payload, &schedStart))
	assert.Equal(t, model.AgentDriverACP, schedStart.DriverKind)
	assert.Equal(t, kimiProv.Id, schedStart.ProviderInstanceID)
	assert.Equal(t, "kimi-cli", schedStart.InstanceKey)
	assert.Equal(t, "kimi-k2", schedStart.Model)
}

func TestBackgroundCompactionHandoffAndSettingPropagation(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	host.cfg.HarnessSettings.EnableBackgroundCompaction = new(true)
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           NewBYOProvisioner(),
		DisconnectGracePeriod: 15 * time.Second,
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userID := model.NewId()
	rawToken, tokenHash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     userID,
		Name:            "env-bg-compact",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   tokenHash,
	})
	require.NoError(t, err)

	th, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:    userID,
		BotUserId:      model.NewId(),
		EnvironmentId:  env.Id,
		ChannelId:      model.NewId(),
		RootPostId:     model.NewId(),
		DriverKind:     model.AgentDriverClaude,
		NativeThreadId: "claude-native-src",
		Title:          "compaction-thread",
	})
	require.NoError(t, err)

	// 1. thread.compacted swaps NativeThreadId cleanly in agentthreads when CAS matches,
	// without setting a session_lost handoff.
	compactedData, err := json.Marshal(ThreadCompactedData{
		DriverKind:             model.AgentDriverClaude,
		PreviousNativeThreadID: "claude-native-src",
		AfterTokenCount:        11500,
	})
	require.NoError(t, err)
	require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
		Kind:           EventThreadCompacted,
		ThreadID:       th.Id,
		NativeThreadID: "claude-native-fork-1",
		Data:           compactedData,
	}, 0))

	updated, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.Equal(t, "claude-native-fork-1", updated.NativeThreadId)

	orch.mu.Lock()
	_, hasPendingHandoff := orch.handoffReason[th.Id]
	orch.mu.Unlock()
	assert.False(t, hasPendingHandoff, "compacted fork swap must never trigger a false session_lost handoff")

	// 2. Stale CAS (mismatched PreviousNativeThreadID) and wrong driver are safely ignored.
	staleCASData, err := json.Marshal(ThreadCompactedData{
		DriverKind:             model.AgentDriverClaude,
		PreviousNativeThreadID: "claude-native-src", // already moved to claude-native-fork-1!
	})
	require.NoError(t, err)
	require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
		Kind:           EventThreadCompacted,
		ThreadID:       th.Id,
		NativeThreadID: "claude-native-stale-fork",
		Data:           staleCASData,
	}, 0))

	wrongDriverData, err := json.Marshal(ThreadCompactedData{
		DriverKind:             model.AgentDriverCodex,
		PreviousNativeThreadID: "claude-native-fork-1",
	})
	require.NoError(t, err)
	require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
		Kind:           EventThreadCompacted,
		ThreadID:       th.Id,
		NativeThreadID: "codex-should-not-overwrite",
		Data:           wrongDriverData,
	}, 0))

	stillCurrent, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.Equal(t, "claude-native-fork-1", stillCurrent.NativeThreadId)

	// 3. Unauthorized environment is rejected.
	require.Error(t, orch.onRunnerEvent(context.Background(), model.NewId(), &RunnerEventPayload{
		Kind:           EventThreadCompacted,
		ThreadID:       th.Id,
		NativeThreadID: "claude-native-hijack",
		Data:           compactedData,
	}, 0))

	// 4. Connected runner receives background_compaction_enabled=true on server.start_turn,
	// and run.started with compacted=true updates NativeThreadId cleanly without session_lost.
	ts := httptest.NewServer(http.HandlerFunc(orch.Gateway().ServeRunnerWS))
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	defer conn.Close()

	helloPayload, err := json.Marshal(RunnerHelloPayload{
		EnvironmentID:           env.Id,
		RunnerVersion:           "0.1.0",
		ProtocolVersion:         ProtocolVersion,
		ActiveRunsAuthoritative: true,
	})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      "hello-bg",
		Type:    MsgRunnerHello,
		TS:      model.GetMillis(),
		Payload: helloPayload,
	}))
	var helloAck Envelope
	require.NoError(t, conn.ReadJSON(&helloAck))

	startDone := make(chan *model.AgentRun, 1)
	go func() {
		r, sErr := orch.StartTurn(rctx, th.Id, StartTurnRequest{Prompt: "Continue after compaction"})
		require.NoError(t, sErr)
		startDone <- r
	}()

	var startCmd Envelope
	for {
		require.NoError(t, conn.ReadJSON(&startCmd))
		if startCmd.Type == MsgServerStartTurn {
			break
		}
	}
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startCmd.Payload, &startPayload))
	require.NotNil(t, startPayload.BackgroundCompactionEnabled)
	assert.True(t, *startPayload.BackgroundCompactionEnabled)
	assert.Equal(t, "claude-native-fork-1", startPayload.NativeThreadID)

	startedRun := <-startDone
	runStartData, err := json.Marshal(RunStartedData{
		Compacted:                   true,
		CompactedFromNativeThreadID: "claude-native-fork-1",
	})
	require.NoError(t, err)
	require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
		Kind:           EventRunStarted,
		ThreadID:       th.Id,
		RunID:          startedRun.Id,
		NativeThreadID: "claude-native-fork-2",
		Data:           runStartData,
	}, 1))

	afterRunStart, err := st.GetThread(rctx, th.Id)
	require.NoError(t, err)
	assert.Equal(t, "claude-native-fork-2", afterRunStart.NativeThreadId)

	orch.mu.Lock()
	_, hasHandoffAfterStart := orch.handoffReason[th.Id]
	orch.mu.Unlock()
	assert.False(t, hasHandoffAfterStart, "run.started with Compacted=true must not trigger session_lost")
}

func TestOrchestrator_ProviderUsageLimitsPersistAndScopeToOwner(t *testing.T) {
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
	ownerA := model.NewId()
	ownerB := model.NewId()

	envA, tokenA, err := orch.EnsureUserEnvironment(rctx, ownerA)
	require.NoError(t, err)
	_, _, err = orch.EnsureUserEnvironment(rctx, ownerB)
	require.NoError(t, err)

	helloLimits := &model.ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:00:00Z",
		Windows: []model.ProviderUsageWindow{
			{
				ID:                 "gemini-5h",
				Kind:               model.ProviderUsageWindowKindSession,
				Label:              "Session",
				ModelFamily:        "Gemini",
				UsedPercent:        20,
				RemainingPercent:   80,
				ResetsAt:           "2026-12-15T15:00:00Z",
				WindowDurationMins: 300,
			},
		},
	}

	conn, _, _ := connectTestRunner(t, orch.Gateway(), tokenA, envA.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverAntigravity,
			InstanceKey: "default",
			DisplayName: "Antigravity",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			UsageLimits: helloLimits,
		},
	})
	defer conn.Close()

	// Owner A sees usage_limits from runner.hello.
	providersA, err := orch.ListProviders(rctx, ownerA)
	require.NoError(t, err)
	require.Len(t, providersA, 1)
	require.NotNil(t, providersA[0].UsageLimits)
	assert.Equal(t, helloLimits, providersA[0].UsageLimits)

	// Owner B cannot see Owner A's provider or usage limits.
	providersB, err := orch.ListProviders(rctx, ownerB)
	require.NoError(t, err)
	assert.Empty(t, providersB)

	// Updated usage_limits via providers.probed persist and broadcast only to Owner A.
	probedLimits := &model.ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:05:00Z",
		Windows: []model.ProviderUsageWindow{
			{
				ID:                 "gemini-5h",
				Kind:               model.ProviderUsageWindowKindSession,
				Label:              "Session",
				ModelFamily:        "Gemini",
				UsedPercent:        55,
				RemainingPercent:   45,
				ResetsAt:           "2026-12-15T15:00:00Z",
				WindowDurationMins: 300,
			},
			{
				ID:                 "3p-weekly",
				Kind:               model.ProviderUsageWindowKindWeekly,
				Label:              "Claude and GPT weekly",
				ModelFamily:        "Claude and GPT",
				UsedPercent:        10,
				RemainingPercent:   90,
				WindowDurationMins: 10080,
			},
		},
	}
	probedData, err := json.Marshal(ProvidersProbedData{
		Providers: []*model.AgentProviderInstance{
			{
				DriverKind:  model.AgentDriverAntigravity,
				InstanceKey: "default",
				DisplayName: "Antigravity",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
				UsageLimits: probedLimits,
			},
		},
	})
	require.NoError(t, err)
	evtPayload, err := json.Marshal(RunnerEventPayload{
		Kind: EventProvidersProbed,
		Data: probedData,
	})
	require.NoError(t, err)
	eventCountBeforeProbed := len(host.pub.Events())
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Payload: evtPayload,
	}))

	require.Eventually(t, func() bool {
		list, listErr := orch.ListProviders(rctx, ownerA)
		return listErr == nil &&
			len(list) == 1 &&
			list[0].UsageLimits != nil &&
			len(list[0].UsageLimits.Windows) == 2 &&
			list[0].UsageLimits.Windows[0].UsedPercent == 55
	}, 3*time.Second, 25*time.Millisecond)

	// Verify newly broadcast WS events after providers.probed only targeted ownerA.
	sawStatusEvent := false
	for _, rec := range host.pub.Events()[eventCountBeforeProbed:] {
		if rec.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated {
			assert.Equal(t, ownerA, rec.UserID)
			sawStatusEvent = true
		}
	}
	assert.True(t, sawStatusEvent)
}

func TestOrchestrator_InvalidUsageLimitsDroppedWithoutBlockingHelloOrProbed(t *testing.T) {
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
	env, token, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	oversizedWindows := make([]model.ProviderUsageWindow, model.AgentUsageLimitsMaxWindows+5)
	for i := range oversizedWindows {
		oversizedWindows[i] = model.ProviderUsageWindow{
			ID:               fmt.Sprintf("win-%d", i),
			Kind:             model.ProviderUsageWindowKindSession,
			Label:            "Session",
			UsedPercent:      10,
			RemainingPercent: 90,
		}
	}
	validLimits := &model.ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:00:00Z",
		Windows: []model.ProviderUsageWindow{
			{
				ID:               "primary",
				Kind:             model.ProviderUsageWindowKindSession,
				Label:            "Session",
				UsedPercent:      25,
				RemainingPercent: 75,
			},
		},
	}

	// 1. runner.hello with oversized usage_limits on one provider still registers the runner
	//    and persists all providers, dropping ONLY the invalid usage_limits.
	conn, _, _ := connectTestRunner(t, orch.Gateway(), token, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverAntigravity,
			InstanceKey: "default",
			DisplayName: "Antigravity",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			UsageLimits: &model.ProviderUsageLimitsSnapshot{
				CheckedAt: "2026-12-15T10:00:00Z",
				Windows:   oversizedWindows,
			},
		},
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			UsageLimits: validLimits,
		},
	})
	defer conn.Close()

	providers, err := orch.ListProviders(rctx, ownerID)
	require.NoError(t, err)
	require.Len(t, providers, 2)
	byDriver := map[model.AgentDriverKind]*model.AgentProviderInstance{}
	for _, p := range providers {
		byDriver[p.DriverKind] = p
	}
	require.Contains(t, byDriver, model.AgentDriverAntigravity)
	assert.Nil(t, byDriver[model.AgentDriverAntigravity].UsageLimits, "invalid usage_limits must be dropped on runner.hello")
	require.Contains(t, byDriver, model.AgentDriverCodex)
	assert.Equal(t, validLimits, byDriver[model.AgentDriverCodex].UsageLimits, "valid sibling provider usage_limits must be preserved")

	// 2. providers.probed with invalid usage_limits on one provider still persists and publishes all providers.
	updatedCodexLimits := &model.ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:05:00Z",
		Windows: []model.ProviderUsageWindow{
			{
				ID:               "primary",
				Kind:             model.ProviderUsageWindowKindSession,
				Label:            "Session",
				UsedPercent:      40,
				RemainingPercent: 60,
			},
		},
	}
	probedData, err := json.Marshal(ProvidersProbedData{
		Providers: []*model.AgentProviderInstance{
			{
				DriverKind:  model.AgentDriverAntigravity,
				InstanceKey: "default",
				DisplayName: "Antigravity",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
				UsageLimits: &model.ProviderUsageLimitsSnapshot{
					CheckedAt: "2026-12-15T10:05:00Z",
					Windows: []model.ProviderUsageWindow{
						{
							ID:               "bad",
							Kind:             model.ProviderUsageWindowKind("bogus"),
							Label:            "Bad",
							UsedPercent:      150,
							RemainingPercent: -50,
						},
					},
				},
			},
			{
				DriverKind:  model.AgentDriverCodex,
				InstanceKey: "default",
				DisplayName: "Codex",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
				UsageLimits: updatedCodexLimits,
			},
		},
	})
	require.NoError(t, err)
	evtPayload, err := json.Marshal(RunnerEventPayload{
		Kind: EventProvidersProbed,
		Data: probedData,
	})
	require.NoError(t, err)

	eventCountBeforeProbed := len(host.pub.Events())
	require.NoError(t, conn.WriteJSON(Envelope{
		ID:      model.NewId(),
		Type:    MsgRunnerEvent,
		TS:      model.GetMillis(),
		Payload: evtPayload,
	}))

	require.Eventually(t, func() bool {
		list, listErr := orch.ListProviders(rctx, ownerID)
		if listErr != nil || len(list) != 2 {
			return false
		}
		for _, p := range list {
			if p.DriverKind == model.AgentDriverCodex &&
				p.UsageLimits != nil &&
				len(p.UsageLimits.Windows) == 1 &&
				p.UsageLimits.Windows[0].UsedPercent == 40 {
				return true
			}
		}
		return false
	}, 3*time.Second, 25*time.Millisecond)

	afterProviders, err := orch.ListProviders(rctx, ownerID)
	require.NoError(t, err)
	for _, p := range afterProviders {
		if p.DriverKind == model.AgentDriverAntigravity {
			assert.Nil(t, p.UsageLimits, "invalid usage_limits must be dropped on providers.probed")
		} else if p.DriverKind == model.AgentDriverCodex {
			assert.Equal(t, updatedCodexLimits, p.UsageLimits)
		}
	}

	sawProbedStatus := false
	for _, rec := range host.pub.Events()[eventCountBeforeProbed:] {
		if rec.Event.EventType() == model.WebsocketEventAgentEnvironmentStatusUpdated {
			assert.Equal(t, ownerID, rec.UserID)
			sawProbedStatus = true
		}
	}
	assert.True(t, sawProbedStatus, "providers.probed must still broadcast environment status update")
}

func TestOrchestratorEmptyCompletedRunHandling(t *testing.T) {
	setup := func(t *testing.T) (*Orchestrator, *memHarnessStore, *fakeAppHost, request.CTX, *model.AgentEnvironment, *model.AgentThread, *model.AgentRun) {
		t.Helper()
		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Host:        host,
			Provisioner: NewBYOProvisioner(),
		})
		t.Cleanup(orch.Shutdown)

		rctx := request.EmptyContext(host.Logger())
		ownerID := model.NewId()
		env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
		require.NoError(t, err)
		th, run, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
			DriverKind:    model.AgentDriverCodex,
			InitialPrompt: "Analyze this issue",
		})
		require.NoError(t, err)
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunStarted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 1))
		return orch, st, host, rctx, env, th, run
	}

	t.Run("fails run with retryable empty_response when completed with reasoning only and zero output", func(t *testing.T) {
		orch, st, host, rctx, env, th, run := setup(t)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventReasoningDelta, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"delta":"Investigating logs..."}`),
		}, 2))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 3))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusFailed, gotRun.Status)
		assert.Equal(t, string(AgentErrorCodeEmptyResponse), gotRun.ErrorCode)
		assert.Equal(t, sanitizeRunErrorMessage(string(AgentErrorCodeEmptyResponse)), gotRun.ErrorMessage)

		respPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, string(model.AgentRunStatusFailed), respPost.GetProp("harness_status"))
		assert.Equal(t, string(AgentErrorCodeEmptyResponse), respPost.GetProp("agent_error_code"))
		assert.Equal(t, "Investigating logs...", respPost.GetProp("reasoning_summary"))
		structured, ok := respPost.GetProp("agent_error_structured").(map[string]any)
		require.True(t, ok)
		assert.Equal(t, string(AgentRecoveryRetry), structured["recovery_action"])

		items, err := st.ListTurnItemsByRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Empty(t, items, "must not synthesize a fake text turn item for an empty_response failure")
	})

	t.Run("fails run with empty_response when text is whitespace only and zero items", func(t *testing.T) {
		orch, st, _, rctx, env, th, run := setup(t)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventTextDelta, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"delta":"   \n\t  "}`),
		}, 2))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 3))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusFailed, gotRun.Status)
		assert.Equal(t, string(AgentErrorCodeEmptyResponse), gotRun.ErrorCode)
	})

	t.Run("preserves completed status when empty text has non-reasoning turn item", func(t *testing.T) {
		orch, st, _, rctx, env, th, run := setup(t)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventItemUpsert, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"native_item_id":"cmd_1","ordinal":1,"kind":"command","status":"completed","title":"ls","payload":{"command":"ls","exit_code":0}}`),
		}, 2))
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 3))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, gotRun.Status)
		assert.Empty(t, gotRun.ErrorCode)
	})

	t.Run("preserves completed status when empty text post has file attachments", func(t *testing.T) {
		orch, st, host, rctx, env, th, run := setup(t)

		host.mu.Lock()
		host.posts[run.ResponsePostId].FileIds = model.StringArray{"file_report_1"}
		host.mu.Unlock()

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 2))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, gotRun.Status)
		assert.Empty(t, gotRun.ErrorCode)
	})

	t.Run("replayed empty run.completed after post write failure still commits as empty_response failure", func(t *testing.T) {
		orch, st, host, rctx, env, th, run := setup(t)

		// Simulate a prior finalizeRun attempt that wrote the empty_response error message to the
		// response post, failed before UpdateRunStatus committed, and evicted in-memory stream state.
		errMsg := sanitizeRunErrorMessage(string(AgentErrorCodeEmptyResponse))
		require.NoError(t, host.UpdateResponsePost(rctx, run.ResponsePostId, errMsg, model.StringInterface{
			"harness_status":   string(model.AgentRunStatusFailed),
			"agent_error":      errMsg,
			"agent_error_code": string(AgentErrorCodeEmptyResponse),
		}, true))
		orch.projector.EvictRuns([]string{run.Id})

		// Replaying run.completed with empty output must NOT treat the persisted error text as assistant output.
		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id, Data: json.RawMessage(`{}`),
		}, 2))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusFailed, gotRun.Status)
		assert.Equal(t, string(AgentErrorCodeEmptyResponse), gotRun.ErrorCode)
	})

	t.Run("preserves completed status when final_text is present", func(t *testing.T) {
		orch, st, host, rctx, env, th, run := setup(t)

		require.NoError(t, orch.onRunnerEvent(context.Background(), env.Id, &RunnerEventPayload{
			Kind: EventRunCompleted, ThreadID: th.Id, RunID: run.Id,
			Data: json.RawMessage(`{"final_text":"All set."}`),
		}, 2))

		gotRun, err := st.GetRun(rctx, run.Id)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRunStatusCompleted, gotRun.Status)
		respPost, err := host.GetPost(rctx, run.ResponsePostId)
		require.NoError(t, err)
		assert.Equal(t, "All set.", respPost.Message)
	})
}
