// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package mockrunner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

// Config configures a MockRunner client instance.
type Config struct {
	WSSURL          string
	Token           string
	EnvironmentID   string
	WorkspaceRoot   string
	Providers       []*model.AgentProviderInstance
	RequireApproval bool
	ChunkDelay      time.Duration
	ResponseChunks  []string
}

type runControl struct {
	cancel    context.CancelFunc
	steerCh   chan string
	respondCh chan agents.ServerRespondRequestPayload
}

// MockRunner is an in-process Go test harness client implementing the bettermost-runner WSS protocol.
type MockRunner struct {
	cfg Config

	mu            sync.Mutex
	conn          *websocket.Conn
	writeMu       sync.Mutex
	closed        bool
	runSeq        map[string]int64
	lastFrame     map[string]agents.Envelope
	ackedSeq      map[string]int64
	activeRuns    map[string]*runControl
	loadedThreads map[string]struct{}
	unloadedLog   []string
	steeredLog    []string
	startedAt     time.Time
}

func New(cfg Config) *MockRunner {
	if cfg.WorkspaceRoot == "" {
		cfg.WorkspaceRoot = "/workspace"
	}
	if len(cfg.Providers) == 0 {
		cfg.Providers = DefaultProviders()
	}
	if cfg.ChunkDelay <= 0 {
		cfg.ChunkDelay = 5 * time.Millisecond
	}
	if len(cfg.ResponseChunks) == 0 {
		cfg.ResponseChunks = []string{"Mock response: ", "task completed successfully."}
	}
	return &MockRunner{
		cfg:           cfg,
		runSeq:        make(map[string]int64),
		lastFrame:     make(map[string]agents.Envelope),
		ackedSeq:      make(map[string]int64),
		activeRuns:    make(map[string]*runControl),
		loadedThreads: make(map[string]struct{}),
		startedAt:     time.Now(),
	}
}

// DefaultProviders returns realistic Wave 1 provider inventory for codex, claude, and opencode.
func DefaultProviders() []*model.AgentProviderInstance {
	return []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			Version:     "0.1.0-mock",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:       true,
				SupportsInterrupt:   true,
				SupportsPlanMode:    true,
				SupportsApprovals:   true,
				SupportsUserInput:   true,
				SupportsReasoning:   true,
				SupportsResume:      true,
				SupportsAttachments: true,
				RuntimeModes: []model.AgentRuntimeMode{
					model.AgentRuntimeModeApprovalRequired,
					model.AgentRuntimeModeAutoAcceptEdits,
					model.AgentRuntimeModeAuto,
					model.AgentRuntimeModeFullAccess,
				},
				InteractionModes: []model.AgentInteractionMode{
					model.AgentInteractionModeDefault,
					model.AgentInteractionModePlan,
				},
			},
			Models: []model.AgentProviderModel{
				{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", ContextWindow: 200000, SupportsReasoning: true, IsDefault: true},
			},
		},
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude Code",
			Enabled:     true,
			Status:      "ready",
			Version:     "1.0.0-mock",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     false,
				SupportsInterrupt: true,
				SupportsPlanMode:  true,
				SupportsApprovals: true,
				SupportsUserInput: true,
				SupportsReasoning: true,
				SupportsResume:    true,
			},
			Models: []model.AgentProviderModel{
				{ID: "claude-sonnet-4-5", DisplayName: "Claude Sonnet 4.5", ContextWindow: 200000, SupportsReasoning: true, IsDefault: true},
			},
		},
		{
			DriverKind:  model.AgentDriverOpenCode,
			InstanceKey: "default",
			DisplayName: "OpenCode",
			Enabled:     true,
			Status:      "ready",
			Version:     "0.9.0-mock",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
			Capabilities: model.ProviderCapabilities{
				SupportsSteer:     false,
				SupportsInterrupt: true,
				SupportsApprovals: true,
				SupportsResume:    true,
			},
			Models: []model.AgentProviderModel{
				{ID: "opencode-default", DisplayName: "OpenCode Default", ContextWindow: 128000, IsDefault: true},
			},
		},
	}
}

// Connect dials the server's /api/v4/harness/runner/ws endpoint and sends runner.hello.
func (r *MockRunner) Connect(ctx context.Context) error {
	return r.connectWithActiveRuns(ctx, nil)
}

func (r *MockRunner) connectWithActiveRuns(ctx context.Context, activeRuns []agents.ActiveRunCursor) error {
	hdr := http.Header{
		"Authorization": []string{"Bearer " + r.cfg.Token},
	}
	if r.cfg.EnvironmentID != "" {
		hdr.Set("X-Bettermost-Environment-Id", r.cfg.EnvironmentID)
	}

	conn, _, err := websocket.DefaultDialer.DialContext(ctx, r.cfg.WSSURL, hdr)
	if err != nil {
		return fmt.Errorf("mockrunner dial: %w", err)
	}

	r.mu.Lock()
	r.conn = conn
	r.closed = false
	r.mu.Unlock()

	if err := r.sendMessage(agents.MsgRunnerHello, 0, agents.RunnerHelloPayload{
		EnvironmentID:      r.cfg.EnvironmentID,
		RunnerVersion:      "mock-0.1.0",
		ProtocolVersion:    agents.ProtocolVersion,
		WorkspaceRoot:      r.cfg.WorkspaceRoot,
		PodName:            "mock-runner-0",
		Providers:          r.cfg.Providers,
		ActiveRuns:         activeRuns,
		ActiveRunsComplete: true,
	}); err != nil {
		_ = conn.Close()
		return err
	}

	go r.readLoop(ctx, conn)
	return nil
}

// Close terminates the runner connection and cancels any in-flight turns.
func (r *MockRunner) Close() {
	r.mu.Lock()
	r.closed = true
	conn := r.conn
	r.conn = nil
	for _, rc := range r.activeRuns {
		rc.cancel()
	}
	r.activeRuns = make(map[string]*runControl)
	r.mu.Unlock()

	if conn != nil {
		_ = conn.Close()
	}
}

// UnloadedThreads returns thread IDs received via server.unload_thread.
func (r *MockRunner) UnloadedThreads() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.unloadedLog...)
}

// SteeredMessages returns steering messages received via server.steer_turn.
func (r *MockRunner) SteeredMessages() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.steeredLog...)
}

// SimulateDisconnectAndReplayLast drops the WSS connection, reconnects with active_runs reporting
// all active turns (including the last seq for runID), and replays that last frame (simulating a dropped ACK).
func (r *MockRunner) SimulateDisconnectAndReplayLast(ctx context.Context, runID string) error {
	r.mu.Lock()
	oldConn := r.conn
	lastEnv, hasFrame := r.lastFrame[runID]
	lastSeq := r.runSeq[runID]
	active := make([]agents.ActiveRunCursor, 0, len(r.activeRuns)+1)
	includedTarget := false
	for activeRunID := range r.activeRuns {
		active = append(active, agents.ActiveRunCursor{
			RunID:        activeRunID,
			LastSeq:      r.runSeq[activeRunID],
			LastAckedSeq: r.ackedSeq[activeRunID],
		})
		if activeRunID == runID {
			includedTarget = true
		}
	}
	if !includedTarget {
		active = append(active, agents.ActiveRunCursor{
			RunID:        runID,
			LastSeq:      lastSeq,
			LastAckedSeq: r.ackedSeq[runID],
		})
	}
	r.mu.Unlock()

	if !hasFrame {
		return errors.New("no recorded frame to replay for run " + runID)
	}
	if oldConn != nil {
		_ = oldConn.Close()
	}

	if err := r.connectWithActiveRuns(ctx, active); err != nil {
		return err
	}

	// Replay the last frame verbatim to verify server dedup + ACK.
	return r.writeEnvelope(lastEnv)
}

func (r *MockRunner) readLoop(ctx context.Context, conn *websocket.Conn) {
	for {
		var envMsg agents.Envelope
		if err := conn.ReadJSON(&envMsg); err != nil {
			return
		}

		switch envMsg.Type {
		case agents.MsgServerAck:
			var ack agents.ServerAckPayload
			if json.Unmarshal(envMsg.Payload, &ack) == nil {
				r.mu.Lock()
				if ack.RunID != "" && ack.AckSeq > r.ackedSeq[ack.RunID] {
					r.ackedSeq[ack.RunID] = ack.AckSeq
				}
				for _, ar := range ack.AckedRuns {
					if ar.LastAckedSeq > r.ackedSeq[ar.RunID] {
						r.ackedSeq[ar.RunID] = ar.LastAckedSeq
					}
				}
				r.mu.Unlock()
			}

		case agents.MsgServerStartTurn:
			var payload agents.ServerStartTurnPayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				go r.executeTurn(ctx, payload)
			}

		case agents.MsgServerSteerTurn:
			var payload agents.ServerSteerTurnPayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				r.mu.Lock()
				r.steeredLog = append(r.steeredLog, payload.Message)
				rc := r.activeRuns[payload.RunID]
				r.mu.Unlock()
				if rc != nil {
					select {
					case rc.steerCh <- payload.Message:
					default:
					}
				}
			}

		case agents.MsgServerInterruptTurn:
			var payload agents.ServerInterruptTurnPayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				r.mu.Lock()
				rc := r.activeRuns[payload.RunID]
				r.mu.Unlock()
				if rc != nil {
					rc.cancel()
				}
			}

		case agents.MsgServerRespondRequest:
			var payload agents.ServerRespondRequestPayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				r.mu.Lock()
				rc := r.activeRuns[payload.RunID]
				r.mu.Unlock()
				if rc != nil {
					select {
					case rc.respondCh <- payload:
					default:
					}
				}
			}

		case agents.MsgServerUnloadThread:
			var payload agents.ServerUnloadThreadPayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				r.mu.Lock()
				delete(r.loadedThreads, payload.ThreadID)
				r.unloadedLog = append(r.unloadedLog, payload.ThreadID)
				r.mu.Unlock()
			}

		case agents.MsgServerGenerateTitle:
			var payload agents.ServerGenerateTitlePayload
			if err := json.Unmarshal(envMsg.Payload, &payload); err == nil {
				title := "Auto: " + strings.TrimSpace(payload.PromptExcerpt)
				if len(title) > 48 {
					title = title[:48]
				}
				rawData, _ := json.Marshal(agents.TitleGeneratedData{Title: title})
				_ = r.sendMessage(agents.MsgRunnerEvent, 0, agents.RunnerEventPayload{
					Kind:     agents.EventTitleGenerated,
					ThreadID: payload.ThreadID,
					Data:     rawData,
				})
			}

		case agents.MsgServerProbeProviders:
			rawData, _ := json.Marshal(agents.ProvidersProbedData{Providers: r.cfg.Providers})
			_ = r.sendMessage(agents.MsgRunnerEvent, 0, agents.RunnerEventPayload{
				Kind: agents.EventProvidersProbed,
				Data: rawData,
			})
		}
	}
}

func (r *MockRunner) executeTurn(parentCtx context.Context, req agents.ServerStartTurnPayload) {
	turnCtx, cancel := context.WithCancel(parentCtx)
	rc := &runControl{
		cancel:    cancel,
		steerCh:   make(chan string, 8),
		respondCh: make(chan agents.ServerRespondRequestPayload, 4),
	}

	nativeThreadID := req.NativeThreadID
	if nativeThreadID == "" {
		nativeThreadID = "mock_th_" + model.NewId()
	}
	nativeTurnID := "mock_turn_" + model.NewId()

	r.mu.Lock()
	r.activeRuns[req.RunID] = rc
	r.loadedThreads[req.ThreadID] = struct{}{}
	r.mu.Unlock()

	defer func() {
		cancel()
		r.mu.Lock()
		delete(r.activeRuns, req.RunID)
		r.mu.Unlock()
	}()

	emit := func(kind agents.RunnerEventKind, data any) error {
		rawData, _ := json.Marshal(data)
		r.mu.Lock()
		r.runSeq[req.RunID]++
		seq := r.runSeq[req.RunID]
		r.mu.Unlock()

		return r.sendMessage(agents.MsgRunnerEvent, seq, agents.RunnerEventPayload{
			Kind:           kind,
			ThreadID:       req.ThreadID,
			RunID:          req.RunID,
			NativeThreadID: nativeThreadID,
			NativeTurnID:   nativeTurnID,
			Data:           rawData,
		})
	}

	// 1. run.started
	_ = emit(agents.EventRunStarted, map[string]any{})

	// 2. reasoning.delta -> reasoning.done
	_ = emit(agents.EventReasoningDelta, agents.ReasoningDeltaData{Delta: "Analyzing prompt..."})
	if !r.sleepOrCancel(turnCtx, r.cfg.ChunkDelay) {
		_ = emit(agents.EventRunInterrupted, agents.RunInterruptedData{Reason: "interrupted"})
		return
	}
	_ = emit(agents.EventReasoningDone, agents.ReasoningDoneData{Summary: "Analyzing prompt...", Signature: "mock-sig"})

	// 3. item.upsert (tool_call)
	_ = emit(agents.EventItemUpsert, agents.ItemUpsertData{
		NativeItemID: "tool_" + req.RunID,
		Ordinal:      1,
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "inspect_workspace",
		Payload:      json.RawMessage(`{"name":"inspect_workspace","arguments":{"cwd":"/workspace"},"result":"ok"}`),
	})

	// 4. Optional approval request
	if r.cfg.RequireApproval {
		nativeReqID := "req_" + req.RunID
		_ = emit(agents.EventRequestOpened, agents.RequestOpenedData{
			NativeRequestID: nativeReqID,
			Kind:            model.AgentRuntimeRequestKindApproval,
			Payload:         json.RawMessage(`{"name":"run_command","arguments":{"cmd":"go test ./..."}}`),
		})
		select {
		case resp := <-rc.respondCh:
			if resp.Status == model.AgentRuntimeRequestStatusRejected {
				_ = emit(agents.EventTextDelta, agents.TextDeltaData{Delta: "Command execution rejected by user."})
				_ = emit(agents.EventRunCompleted, agents.RunCompletedData{
					Usage: &model.AgentTokenUsage{InputTokens: 25, OutputTokens: 10, TotalTokens: 35},
				})
				return
			}
		case <-turnCtx.Done():
			_ = emit(agents.EventRunInterrupted, agents.RunInterruptedData{Reason: "interrupted while waiting approval"})
			return
		}
	}

	// 5. Stream text.delta chunks (incorporating any steering inputs).
	for _, chunk := range r.cfg.ResponseChunks {
		select {
		case steerMsg := <-rc.steerCh:
			_ = emit(agents.EventTextDelta, agents.TextDeltaData{Delta: " [steered: " + steerMsg + "] "})
		default:
		}
		_ = emit(agents.EventTextDelta, agents.TextDeltaData{Delta: chunk})
		if !r.sleepOrCancel(turnCtx, r.cfg.ChunkDelay) {
			_ = emit(agents.EventRunInterrupted, agents.RunInterruptedData{Reason: "interrupted"})
			return
		}
	}

	// 6. run.completed
	_ = emit(agents.EventRunCompleted, agents.RunCompletedData{
		Usage: &model.AgentTokenUsage{InputTokens: 42, OutputTokens: 18, TotalTokens: 60},
	})
}

func (r *MockRunner) sleepOrCancel(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (r *MockRunner) sendMessage(msgType agents.MessageType, seq int64, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	envMsg := agents.Envelope{
		ID:      "msg_" + model.NewId(),
		Type:    msgType,
		TS:      model.GetMillis(),
		Seq:     seq,
		Payload: raw,
	}

	if msgType == agents.MsgRunnerEvent && seq > 0 {
		if evt, ok := payload.(agents.RunnerEventPayload); ok && evt.RunID != "" {
			r.mu.Lock()
			r.lastFrame[evt.RunID] = envMsg
			r.mu.Unlock()
		}
	}

	return r.writeEnvelope(envMsg)
}

func (r *MockRunner) writeEnvelope(envMsg agents.Envelope) error {
	r.mu.Lock()
	conn := r.conn
	r.mu.Unlock()
	if conn == nil {
		return errors.New("mockrunner not connected")
	}

	r.writeMu.Lock()
	defer r.writeMu.Unlock()
	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return conn.WriteJSON(envMsg)
}
