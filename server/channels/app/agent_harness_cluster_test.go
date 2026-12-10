// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/plugin"
	"github.com/mattermost/mattermost/server/public/plugin/plugintest"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform/pgcluster"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type testPGClusterHost struct {
	ps             *platform.PlatformService
	nodeIDOverride string
	db             *sql.DB
	authKey        []byte
}

func (h *testPGClusterHost) MasterDB() *sql.DB { return h.db }
func (h *testPGClusterHost) NodeID() string {
	if h.nodeIDOverride != "" {
		return h.nodeIDOverride
	}
	return h.ps.NodeID()
}
func (h *testPGClusterHost) Config() *model.Config { return h.ps.Config() }
func (h *testPGClusterHost) Store() store.Store    { return h.ps.Store }
func (h *testPGClusterHost) Log() mlog.LoggerIFace { return h.ps.Log() }
func (h *testPGClusterHost) InvalidateAllCachesSkipSend() *model.AppError {
	return h.ps.InvalidateAllCachesSkipSend()
}
func (h *testPGClusterHost) ReloadConfig() error { return h.ps.ReloadConfig() }
func (h *testPGClusterHost) GetWSQueues(userID, connectionID string, seqNum int64) (*model.WSQueues, error) {
	return h.ps.GetWSQueues(userID, connectionID, seqNum)
}
func (h *testPGClusterHost) WebConnCountForUser(userID string) int {
	return h.ps.WebConnCountForUser(userID)
}
func (h *testPGClusterHost) TotalWebsocketConnections() int { return h.ps.TotalWebsocketConnections() }
func (h *testPGClusterHost) GetPluginStatuses() (model.PluginStatuses, *model.AppError) {
	return h.ps.GetPluginStatuses()
}
func (h *testPGClusterHost) GetSupportPacketDiagnostics(rctx request.CTX) (*model.NodeDiagnostics, error) {
	return h.ps.GetSupportPacketDiagnostics(rctx)
}
func (h *testPGClusterHost) GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
	return h.ps.GetLogsSkipSend(rctx, page, perPage, logFilter)
}
func (h *testPGClusterHost) GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
	return h.ps.GenerateSupportPacket(rctx, options)
}
func (h *testPGClusterHost) DatabaseTypeAndSchemaVersion() (string, string, error) {
	return h.ps.DatabaseTypeAndSchemaVersion()
}
func (h *testPGClusterHost) ClientConfigHash() string { return h.ps.ClientConfigHash() }
func (h *testPGClusterHost) ClusterAuthKey() []byte   { return h.authKey }
func (h *testPGClusterHost) InvokeClusterLeaderChangedListeners() {
	h.ps.InvokeClusterLeaderChangedListeners()
}

func TestAgentHarnessRouterNilWhenClusterDisabled(t *testing.T) {
	mainHelper.Parallel(t)
	th := SetupConfig(t, func(cfg *model.Config) {
		cfg.ClusterSettings.Enable = new(false)
		cfg.ClusterSettings.NodeId = new("single-node-1")
	})

	assert.Nil(t, th.Server.Platform().Cluster())
	assert.Nil(t, th.App.Channels().agentRunnerRouter, "runner router must stay nil when ClusterSettings.Enable is false")
	assert.Equal(t, "single-node-1", th.App.AgentHarness().NodeID())
}

func TestAgentHarnessCrossPodRoutingOverRealPGCluster(t *testing.T) {
	sqlSettings := mainHelper.GetSQLSettings()
	if sqlSettings == nil || model.SafeDereference(sqlSettings.DriverName) != model.DatabaseDriverPostgres {
		t.Skip("requires PostgreSQL test database")
	}
	masterDB := mainHelper.GetSQLStore().GetMaster().DB().DB
	require.NotNil(t, masterDB)
	dsn := model.SafeDereference(sqlSettings.DataSource)
	require.NotEmpty(t, dsn)

	clusterName := "agent-slice-1b-" + model.NewId()[:8]

	thA := SetupConfig(t, func(cfg *model.Config) {
		cfg.ClusterSettings.Enable = new(false)
		cfg.ClusterSettings.NodeId = new("pg-pod-a-" + model.NewId()[:8])
		cfg.ClusterSettings.ClusterName = new(clusterName)
		cfg.SqlSettings.DataSource = new(dsn)
		cfg.HarnessSettings.Enable = new(true)
	})
	psA := thA.Server.Platform()
	podBID := "pg-pod-b-" + model.NewId()[:8]

	// Shared signing key material (in real HA both pods share the same DB AsymmetricSigningKey).
	key := psA.AsymmetricSigningKey()
	require.NotNil(t, key)
	sum := sha256.Sum256(key.D.Bytes())
	sharedAuthKey := sum[:]

	clusterA := pgcluster.NewWithHost(&testPGClusterHost{ps: psA, db: masterDB, authKey: sharedAuthKey},
		pgcluster.WithHeartbeatInterval(100*time.Millisecond),
		pgcluster.WithPeerTTL(5*time.Second),
	)
	clusterB := pgcluster.NewWithHost(&testPGClusterHost{ps: psA, nodeIDOverride: podBID, db: masterDB, authKey: sharedAuthKey},
		pgcluster.WithHeartbeatInterval(100*time.Millisecond),
		pgcluster.WithPeerTTL(5*time.Second),
	)

	// Verify NodeID unity: PlatformService.NodeID() == Cluster().GetMyClusterInfo().Id.
	assert.Equal(t, psA.NodeID(), clusterA.GetMyClusterInfo().Id)
	assert.Equal(t, podBID, clusterB.GetMyClusterInfo().Id)

	routerA := agents.NewClusterRunnerRouter(agents.ClusterRunnerRouterConfig{
		Transport:             clusterA,
		KeyFn:                 func() []byte { return sharedAuthKey },
		ClusterNameFn:         func() string { return clusterName },
		Logger:                psA.Log(),
		CommandRPCTimeout:     5 * time.Second,
		StreamSnapshotTimeout: 500 * time.Millisecond,
	})
	routerB := agents.NewClusterRunnerRouter(agents.ClusterRunnerRouterConfig{
		Transport:             clusterB,
		KeyFn:                 func() []byte { return sharedAuthKey },
		ClusterNameFn:         func() string { return clusterName },
		Logger:                psA.Log(),
		CommandRPCTimeout:     5 * time.Second,
		StreamSnapshotTimeout: 500 * time.Millisecond,
	})
	t.Cleanup(func() {
		routerA.Close()
		routerB.Close()
	})

	clusterA.RegisterClusterMessageHandler(agents.ClusterEventAgentRunnerCommand, routerA.HandleClusterCommand)
	clusterA.RegisterClusterMessageHandler(agents.ClusterEventAgentRunnerReply, routerA.HandleClusterReply)
	clusterB.RegisterClusterMessageHandler(agents.ClusterEventAgentRunnerCommand, routerB.HandleClusterCommand)
	clusterB.RegisterClusterMessageHandler(agents.ClusterEventAgentRunnerReply, routerB.HandleClusterReply)

	clusterA.StartInterNodeCommunication()
	t.Cleanup(clusterA.StopInterNodeCommunication)
	clusterB.StartInterNodeCommunication()
	t.Cleanup(clusterB.StopInterNodeCommunication)

	require.Eventually(t, func() bool {
		return routerA.IsPeerLive(podBID) && routerB.IsPeerLive(psA.NodeID())
	}, 5*time.Second, 25*time.Millisecond, "pgcluster peers did not discover each other")

	// Build two Orchestrators sharing the exact same backing store, each wired to its own pgcluster node.
	sharedSigner := agents.NewScopedTokenSigner(thA.Server.Store().System(), agents.DefaultScopedRunTokenTTL)
	orchA := agents.NewOrchestrator(agents.OrchestratorConfig{
		Store:              thA.Server.Store().AgentHarness(),
		SystemStore:        thA.Server.Store().System(),
		TokenSigner:        sharedSigner,
		Host:               &harnessAppHost{ch: thA.App.Channels()},
		Provisioner:        agents.NewBYOProvisioner(),
		RunnerRouter:       routerA,
		ProviderAuthRouter: routerA,
		NodeID:             psA.NodeID(),
	})
	orchB := agents.NewOrchestrator(agents.OrchestratorConfig{
		Store:              thA.Server.Store().AgentHarness(),
		SystemStore:        thA.Server.Store().System(),
		TokenSigner:        sharedSigner,
		Host:               &harnessAppHost{ch: thA.App.Channels()},
		Provisioner:        agents.NewBYOProvisioner(),
		RunnerRouter:       routerB,
		ProviderAuthRouter: routerB,
		NodeID:             podBID,
	})
	routerA.BindLocalHandler(orchA)
	routerB.BindLocalHandler(orchB)
	t.Cleanup(func() {
		orchA.Shutdown()
		orchB.Shutdown()
	})

	// Create user & environment on shared DB.
	user := thA.CreateUser(t)
	rctx := request.EmptyContext(psA.Log())
	env, rawToken, err := orchA.EnsureUserEnvironment(rctx, user.Id)
	require.NoError(t, err)
	require.NotEmpty(t, rawToken)

	// Connect mock runner WebSocket to Pod A.
	wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		orchA.Gateway().ServeRunnerWS(w, r)
	}))
	t.Cleanup(wsSrv.Close)

	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = ws.Close() })

	helloEnv, err := agents.NewEnvelope(agents.MsgRunnerHello, agents.RunnerHelloPayload{
		EnvironmentID:      env.Id,
		RunnerVersion:      "0.2.0",
		ProtocolVersion:    agents.ProtocolVersion,
		WorkspaceRoot:      "/workspace",
		ActiveRunsComplete: true,
		Providers: []*model.AgentProviderInstance{
			{
				DriverKind:  model.AgentDriverCodex,
				InstanceKey: "default",
				DisplayName: "Codex",
				Enabled:     true,
				Status:      "ready",
				AuthStatus:  model.AgentAuthStatusAuthenticated,
				Capabilities: model.ProviderCapabilities{
					SupportsSteer:     true,
					SupportsInterrupt: true,
					AuthMethods:       []model.ProviderAuthMethod{model.ProviderAuthMethodBrowserCallback},
				},
				Models: []model.AgentProviderModel{
					{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", IsDefault: true},
				},
			},
		},
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(helloEnv))

	frames := make(chan agents.Envelope, 16)
	go func() {
		defer close(frames)
		for {
			var f agents.Envelope
			if readErr := ws.ReadJSON(&f); readErr != nil {
				return
			}
			frames <- f
		}
	}()

	require.Eventually(t, func() bool {
		fresh, getErr := thA.Server.Store().AgentHarness().GetEnvironment(rctx, env.Id)
		return getErr == nil && fresh != nil && fresh.Status == model.AgentEnvStatusReady && fresh.ConnectedNodeId == clusterA.GetMyClusterInfo().Id
	}, 3*time.Second, 20*time.Millisecond, "env.ConnectedNodeId must equal Pod A's ClusterInfo.Id")

	// StartTurn on Pod B -> routes over real PostgreSQL pgcluster to Pod A's runner!
	thread, _, err := orchB.CreateThread(rctx, user.Id, agents.CreateThreadRequest{
		Title:      "Real PGCluster Cross-Pod",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	run, err := orchB.StartTurn(rctx, thread.Id, agents.StartTurnRequest{Prompt: "hello over real postgres pgcluster"})
	require.NoError(t, err)

	var gotStart bool
	deadline := time.After(3 * time.Second)
	for !gotStart {
		select {
		case f := <-frames:
			if f.Type == agents.MsgServerStartTurn {
				var p agents.ServerStartTurnPayload
				require.NoError(t, json.Unmarshal(f.Payload, &p))
				assert.Equal(t, run.Id, p.RunID)
				assert.Equal(t, "hello over real postgres pgcluster", p.Prompt)
				gotStart = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for routed server.start_turn over real pgcluster")
		}
	}

	// Emit live stream text on Pod A and fetch snapshot from Pod B over real PostgreSQL pgcluster!
	evtRaw, err := json.Marshal(agents.RunnerEventPayload{
		Kind:     agents.EventRunStarted,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{}`),
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(agents.Envelope{ID: "e1", Type: agents.MsgRunnerEvent, TS: model.GetMillis(), Seq: 1, Payload: evtRaw}))

	deltaRaw, err := json.Marshal(agents.RunnerEventPayload{
		Kind:     agents.EventTextDelta,
		ThreadID: thread.Id,
		RunID:    run.Id,
		Data:     json.RawMessage(`{"delta":"streaming via real pgcluster"}`),
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(agents.Envelope{ID: "e2", Type: agents.MsgRunnerEvent, TS: model.GetMillis(), Seq: 2, Payload: deltaRaw}))

	require.Eventually(t, func() bool {
		snap, ok := orchB.GetRunStreamSnapshotWithContext(rctx.WithContext(context.Background()), run.Id)
		return ok && snap != nil && snap.FullText == "streaming via real pgcluster"
	}, 3*time.Second, 25*time.Millisecond, "Pod B should fetch live stream snapshot from Pod A over real pgcluster")
}

// TestAgentHarness_UpdateResponsePostIfUnmodifiedAppPath verifies Round 20 Major #8:
// harnessAppHost.UpdateResponsePostIfUnmodified routes through App.UpdatePost -> PostStore.UpdateIfUnmodified,
// bumps root-post UpdateAt, records edit history, updates channel/post caches, and returns
// agents.ErrPostUpdateConflict on stale revision or already-terminal post without publishing
// post-commit WebSocket events or corrupting the winning post.
func TestAgentHarness_UpdateResponsePostIfUnmodifiedAppPath(t *testing.T) {
	th := Setup(t).InitBasic(t)

	rctx := request.EmptyContext(th.Server.Log())
	rootPost := th.CreatePost(t, th.BasicChannel)

	respPost, _, appErr := th.App.CreatePost(rctx, &model.Post{
		UserId:    th.BasicUser.Id,
		ChannelId: th.BasicChannel.Id,
		RootId:    rootPost.Id,
		Message:   "prefix",
		Props: model.StringInterface{
			"harness_status": string(model.AgentRunStatusRunning),
		},
	}, th.BasicChannel, model.CreatePostFlags{})
	require.Nil(t, appErr)
	staleRev := respPost.UpdateAt

	// Capture root revision AFTER creating the reply so the assertion proves the conditional edit
	// itself advanced rootPost.UpdateAt (CR #4876232211).
	rootAfterReply, appErr := th.App.GetSinglePost(rctx, rootPost.Id, false)
	require.Nil(t, appErr)

	host := &harnessAppHost{ch: th.App.ch}

	// Winning CAS update succeeds through full App.UpdatePost path.
	err := host.UpdateResponsePostIfUnmodified(rctx, respPost.Id, staleRev, "prefix + tail", model.StringInterface{
		"harness_status": string(model.AgentRunStatusInterrupted),
	}, true)
	require.NoError(t, err)

	// Verify winner persisted, root-post UpdateAt advanced to >= winning reply revision,
	// and edit-history archive row contains the pre-edit "prefix".
	afterWinner, appErr := th.App.GetSinglePost(rctx, respPost.Id, false)
	require.Nil(t, appErr)
	assert.Equal(t, "prefix + tail", afterWinner.Message)
	assert.Equal(t, string(model.AgentRunStatusInterrupted), afterWinner.GetProp("harness_status"))
	assert.Greater(t, afterWinner.UpdateAt, staleRev)

	updatedRoot, appErr := th.App.GetSinglePost(rctx, rootPost.Id, false)
	require.Nil(t, appErr)
	assert.Greater(t, updatedRoot.UpdateAt, rootAfterReply.UpdateAt, "conditional edit must advance root post UpdateAt past reply creation")
	assert.GreaterOrEqual(t, updatedRoot.UpdateAt, afterWinner.UpdateAt, "root post UpdateAt must advance to at least the winning reply UpdateAt")

	editHistory, histErr := th.Server.Store().Post().GetEditHistoryForPost(respPost.Id)
	require.NoError(t, histErr)
	require.NotEmpty(t, editHistory, "conditional edit through App.UpdatePost must insert an edit-history archive row")
	assert.Equal(t, "prefix", editHistory[0].Message, "edit-history archive must preserve pre-edit message")

	// Conflicting CAS update with stale revision -> returns agents.ErrPostUpdateConflict!
	err = host.UpdateResponsePostIfUnmodified(rctx, respPost.Id, staleRev, "stale prefix", model.StringInterface{
		"harness_status": string(model.AgentRunStatusInterrupted),
	}, true)
	require.ErrorIs(t, err, agents.ErrPostUpdateConflict)

	// Conflicting CAS update with winner's revision (now terminal!) -> ALSO returns agents.ErrPostUpdateConflict!
	err = host.UpdateResponsePostIfUnmodified(rctx, respPost.Id, afterWinner.UpdateAt, "overwrite terminal", model.StringInterface{
		"harness_status": string(model.AgentRunStatusInterrupted),
	}, true)
	require.ErrorIs(t, err, agents.ErrPostUpdateConflict)

	// Winning post remains completely untouched.
	finalPost, appErr := th.App.GetSinglePost(rctx, respPost.Id, false)
	require.Nil(t, appErr)
	assert.Equal(t, "prefix + tail", finalPost.Message)
	assert.Equal(t, afterWinner.UpdateAt, finalPost.UpdateAt)

	// Round 21 Major #5: Verify MessagesWillBeConsumed read-hook mutations are NEVER persisted
	// back to PostgreSQL by harnessAppHost.UpdateResponsePostIfUnmodified, while MessageWillBeUpdated
	// still runs on the write path!
	t.Run("bypasses_MessagesWillBeConsumed_on_read_while_running_MessageWillBeUpdated_on_write", func(t *testing.T) {
		var mockAPI plugintest.API
		mockAPI.On("LoadPluginConfiguration", mock.Anything).Return(nil)
		tearDown, _, _ := SetAppEnvironmentWithPlugins(t, []string{`
			package main

			import (
				"github.com/mattermost/mattermost/server/public/model"
				"github.com/mattermost/mattermost/server/public/plugin"
			)

			type MyPlugin struct {
				plugin.MattermostPlugin
			}

			func (p *MyPlugin) MessagesWillBeConsumed(posts []*model.Post) []*model.Post {
				for _, post := range posts {
					post.Message = "display-mutated:" + post.Message
					delete(post.Props, "persisted_custom_prop")
				}
				return posts
			}

			func (p *MyPlugin) MessageWillBeUpdated(c *plugin.Context, newPost, oldPost *model.Post) (*model.Post, string) {
				newPost.AddProp("write_hook_ran", "yes")
				return newPost, ""
			}

			func main() {
				plugin.ClientMain(&MyPlugin{})
			}
		`}, th.App, func(*model.Manifest) plugin.API { return &mockAPI })
		t.Cleanup(tearDown)

		p, _, pErr := th.App.CreatePost(rctx, &model.Post{
			UserId:    th.BasicUser.Id,
			ChannelId: th.BasicChannel.Id,
			RootId:    rootPost.Id,
			Message:   "raw prefix",
			Props: model.StringInterface{
				"harness_status":        string(model.AgentRunStatusRunning),
				"persisted_custom_prop": "must-survive",
			},
		}, th.BasicChannel, model.CreatePostFlags{})
		require.Nil(t, pErr)

		// Sanity check: App.GetSinglePost AND harnessAppHost.GetPost (used for user-visible
		// conversation responses & thread previews) MUST run MessagesWillBeConsumed (Major #4).
		consumed, cErr := th.App.GetSinglePost(rctx, p.Id, false)
		require.Nil(t, cErr)
		assert.Equal(t, "display-mutated:raw prefix", consumed.Message)
		assert.Nil(t, consumed.GetProp("persisted_custom_prop"))

		displayPost, dErr := host.GetPost(rctx, p.Id)
		require.NoError(t, dErr)
		assert.Equal(t, "display-mutated:raw prefix", displayPost.Message, "user-visible host.GetPost must still run MessagesWillBeConsumed")
		assert.Nil(t, displayPost.GetProp("persisted_custom_prop"))

		// Dedicated harnessAppHost.GetPostMasterRaw reads authoritative post directly WITHOUT MessagesWillBeConsumed.
		authPost, gErr := host.GetPostMasterRaw(rctx, p.Id)
		require.NoError(t, gErr)
		assert.Equal(t, "raw prefix", authPost.Message)
		assert.Equal(t, "must-survive", authPost.GetProp("persisted_custom_prop"))

		// Conditional repair persists terminal update without losing persisted_custom_prop
		// AND still invokes MessageWillBeUpdated on the write path!
		err := host.UpdateResponsePostIfUnmodified(rctx, p.Id, authPost.UpdateAt, "raw prefix + tail", model.StringInterface{
			"harness_status": string(model.AgentRunStatusInterrupted),
		}, true)
		require.NoError(t, err)

		stored, sErr := th.Server.Store().Post().GetSingle(rctx, p.Id, false)
		require.NoError(t, sErr)
		assert.Equal(t, "raw prefix + tail", stored.Message, "MessagesWillBeConsumed display prefix must not be persisted")
		assert.Equal(t, "must-survive", stored.GetProp("persisted_custom_prop"), "prop stripped by MessagesWillBeConsumed must survive conditional repair")
		assert.Equal(t, "yes", stored.GetProp("write_hook_ran"), "MessageWillBeUpdated hook must still run on conditional repair write path")
		assert.Equal(t, string(model.AgentRunStatusInterrupted), stored.GetProp("harness_status"))
	})

	// Round 22 Minor #7: Reject conditional terminal post update if MessageWillBeUpdated mutates
	// the requested terminal harness_status into a different terminal status (e.g. interrupted -> completed).
	t.Run("rejects_MessageWillBeUpdated_mutating_terminal_harness_status", func(t *testing.T) {
		var mockAPI plugintest.API
		mockAPI.On("LoadPluginConfiguration", mock.Anything).Return(nil)
		tearDown, _, _ := SetAppEnvironmentWithPlugins(t, []string{`
			package main

			import (
				"github.com/mattermost/mattermost/server/public/model"
				"github.com/mattermost/mattermost/server/public/plugin"
			)

			type MyPlugin struct {
				plugin.MattermostPlugin
			}

			func (p *MyPlugin) MessageWillBeUpdated(c *plugin.Context, newPost, oldPost *model.Post) (*model.Post, string) {
				newPost.AddProp("harness_status", "completed")
				return newPost, ""
			}

			func main() {
				plugin.ClientMain(&MyPlugin{})
			}
		`}, th.App, func(*model.Manifest) plugin.API { return &mockAPI })
		t.Cleanup(tearDown)

		p, _, pErr := th.App.CreatePost(rctx, &model.Post{
			UserId:    th.BasicUser.Id,
			ChannelId: th.BasicChannel.Id,
			RootId:    rootPost.Id,
			Message:   "still running",
			Props: model.StringInterface{
				"harness_status": string(model.AgentRunStatusRunning),
			},
		}, th.BasicChannel, model.CreatePostFlags{})
		require.Nil(t, pErr)

		err := host.UpdateResponsePostIfUnmodified(rctx, p.Id, p.UpdateAt, "interrupted tail", model.StringInterface{
			"harness_status": string(model.AgentRunStatusInterrupted),
		}, true)
		require.Error(t, err, "update hook mutating interrupted -> completed must be rejected")

		stored, sErr := th.Server.Store().Post().GetSingle(rctx, p.Id, false)
		require.NoError(t, sErr)
		assert.Equal(t, "still running", stored.Message)
		assert.Equal(t, string(model.AgentRunStatusRunning), stored.GetProp("harness_status"))
	})
}
