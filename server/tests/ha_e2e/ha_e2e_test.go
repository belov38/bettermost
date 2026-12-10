// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

//go:build e2e_ha

package hae2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents/mockrunner"
)

func TestTwoPodHA(t *testing.T) {
	ctx := context.Background()
	cluster := startTwoPodCluster(t)

	// Bootstrap system admin (User A) on Pod A, regular user (User B) on Pod B,
	// plus a shared team and public channel.
	unauthA := cluster.podA.newClient("")
	adminUser, _, err := unauthA.CreateUser(ctx, &model.User{
		Email:    "admin@ha-e2e.local",
		Username: "haadmin",
		Password: "StrongPassword123!",
	})
	require.NoError(t, err, "create first (system admin) user on Pod A")

	_, resp, err := unauthA.Login(ctx, adminUser.Username, "StrongPassword123!")
	require.NoError(t, err, "login admin on Pod A")
	adminToken := resp.Header.Get(model.HeaderToken)
	require.NotEmpty(t, adminToken)

	adminA := cluster.podA.newClient(adminToken)
	adminB := cluster.podB.newClient(adminToken)

	team, _, err := adminA.CreateTeam(ctx, &model.Team{
		Name:        "ha-team",
		DisplayName: "HA Team",
		Type:        model.TeamOpen,
	})
	require.NoError(t, err, "create team on Pod A")

	channel, _, err := adminA.CreateChannel(ctx, &model.Channel{
		TeamId:      team.Id,
		Name:        "ha-chat",
		DisplayName: "HA Chat",
		Type:        model.ChannelTypeOpen,
	})
	require.NoError(t, err, "create channel on Pod A")

	userB, _, err := adminB.CreateUser(ctx, &model.User{
		Email:    "userb@ha-e2e.local",
		Username: "hauserb",
		Password: "StrongPassword123!",
	})
	require.NoError(t, err, "create user B on Pod B")
	_, _, err = adminB.AddTeamMember(ctx, team.Id, userB.Id)
	require.NoError(t, err, "add user B to team")
	_, _, err = adminB.AddChannelMember(ctx, channel.Id, userB.Id)
	require.NoError(t, err, "add user B to channel")

	unauthB := cluster.podB.newClient("")
	_, respB, err := unauthB.Login(ctx, userB.Username, "StrongPassword123!")
	require.NoError(t, err, "login user B on Pod B")
	userBToken := respB.Header.Get(model.HeaderToken)
	require.NotEmpty(t, userBToken)
	clientB := cluster.podB.newClient(userBToken)

	t.Run("PeerDiscovery", func(t *testing.T) {
		wantIDs := []string{cluster.podA.name, cluster.podB.name}
		for _, pod := range []struct {
			label  string
			client *model.Client4
		}{
			{"Pod A", adminA},
			{"Pod B", adminB},
		} {
			require.Eventually(t, func() bool {
				infos, _, statusErr := pod.client.GetClusterStatus(ctx)
				if statusErr != nil || len(infos) != 2 {
					return false
				}
				seen := make(map[string]bool, len(infos))
				for _, info := range infos {
					seen[info.Id] = true
				}
				for _, id := range wantIDs {
					if !seen[id] {
						return false
					}
				}
				return true
			}, 20*time.Second, 250*time.Millisecond, "%s did not discover both live cluster peers %v", pod.label, wantIDs)
		}
	})

	t.Run("CrossPodChatAndWebSocket", func(t *testing.T) {
		wsA, wsErr := model.NewWebSocketClient4(cluster.podA.wsURL, adminToken)
		require.NoError(t, wsErr, "connect User A WS to Pod A")
		wsA.Listen()
		t.Cleanup(wsA.Close)

		wsB, wsErr := model.NewWebSocketClient4(cluster.podB.wsURL, userBToken)
		require.NoError(t, wsErr, "connect User B WS to Pod B")
		wsB.Listen()
		t.Cleanup(wsB.Close)

		// Wait until both WebSockets are authenticated and receiving events.
		waitForWSEvent(t, wsA, model.WebsocketEventHello, 10*time.Second, nil)
		waitForWSEvent(t, wsB, model.WebsocketEventHello, 10*time.Second, nil)

		// 1. User A posts on Pod A -> User B receives live over Pod B WS.
		rootPost, _, postErr := adminA.CreatePost(ctx, &model.Post{
			ChannelId: channel.Id,
			Message:   "hello from pod A",
		})
		require.NoError(t, postErr, "create root post on Pod A")

		evtOnB := waitForWSEvent(t, wsB, model.WebsocketEventPosted, 10*time.Second, func(ev *model.WebSocketEvent) bool {
			raw, _ := ev.GetData()["post"].(string)
			return strings.Contains(raw, rootPost.Id)
		})
		var gotRoot model.Post
		require.NoError(t, json.Unmarshal([]byte(evtOnB.GetData()["post"].(string)), &gotRoot))
		assert.Equal(t, rootPost.Id, gotRoot.Id)
		assert.Equal(t, "hello from pod A", gotRoot.Message)

		// 2. User B replies on Pod B -> User A receives live over Pod A WS.
		replyPost, _, replyErr := clientB.CreatePost(ctx, &model.Post{
			ChannelId: channel.Id,
			RootId:    rootPost.Id,
			Message:   "reply from pod B",
		})
		require.NoError(t, replyErr, "create reply post on Pod B")

		evtOnA := waitForWSEvent(t, wsA, model.WebsocketEventPosted, 10*time.Second, func(ev *model.WebSocketEvent) bool {
			raw, _ := ev.GetData()["post"].(string)
			return strings.Contains(raw, replyPost.Id)
		})
		var gotReply model.Post
		require.NoError(t, json.Unmarshal([]byte(evtOnA.GetData()["post"].(string)), &gotReply))
		assert.Equal(t, replyPost.Id, gotReply.Id)
		assert.Equal(t, rootPost.Id, gotReply.RootId)
		assert.Equal(t, "reply from pod B", gotReply.Message)

		// 3. User A reacts to User B's reply on Pod A -> User B receives reaction_added over Pod B WS.
		_, _, reactErr := adminA.SaveReaction(ctx, &model.Reaction{
			UserId:    adminUser.Id,
			PostId:    replyPost.Id,
			EmojiName: "thumbsup",
		})
		require.NoError(t, reactErr, "save reaction on Pod A")

		reactEvt := waitForWSEvent(t, wsB, model.WebsocketEventReactionAdded, 10*time.Second, func(ev *model.WebSocketEvent) bool {
			raw, _ := ev.GetData()["reaction"].(string)
			return strings.Contains(raw, replyPost.Id)
		})
		var gotReaction model.Reaction
		require.NoError(t, json.Unmarshal([]byte(reactEvt.GetData()["reaction"].(string)), &gotReaction))
		assert.Equal(t, replyPost.Id, gotReaction.PostId)
		assert.Equal(t, "thumbsup", gotReaction.EmojiName)
		assert.Equal(t, adminUser.Id, gotReaction.UserId)
	})

	t.Run("CrossPodS3FileUploadAndDownload", func(t *testing.T) {
		require.NotEqual(t, cluster.podA.pluginsDir, cluster.podB.pluginsDir, "pods must not share local plugin directories")
		require.NotEqual(t, cluster.podA.clientDir, cluster.podB.clientDir, "pods must not share local client plugin directories")

		payload := bytes.Repeat([]byte("bettermost-ha-s3-payload-0123456789\n"), 256)
		uploadResp, _, upErr := adminA.UploadFile(ctx, payload, channel.Id, "ha-artifact.txt")
		require.NoError(t, upErr, "upload file on Pod A")
		require.Len(t, uploadResp.FileInfos, 1)
		fileID := uploadResp.FileInfos[0].Id

		// Attach to a post so User B has channel-scoped read access.
		_, _, postErr := adminA.CreatePost(ctx, &model.Post{
			ChannelId: channel.Id,
			Message:   "attached via S3",
			FileIds:   model.StringArray{fileID},
		})
		require.NoError(t, postErr, "create post with attachment on Pod A")

		assert.GreaterOrEqual(t, cluster.s3.ObjectCount(testS3Bucket), 1, "S3 store must hold the uploaded file")

		downloaded, _, dlErr := clientB.GetFile(ctx, fileID)
		require.NoError(t, dlErr, "download file on Pod B")
		assert.Equal(t, payload, downloaded, "file downloaded from Pod B must match bytes uploaded to Pod A")
	})

	t.Run("CrossPodDBConfigReload", func(t *testing.T) {
		newSiteName := "Bettermost HA E2E " + randomHex(t, 4)

		patch := &model.Config{
			TeamSettings: model.TeamSettings{
				SiteName: model.NewPointer(newSiteName),
			},
		}
		updated, _, patchErr := adminA.PatchConfig(ctx, patch)
		require.NoError(t, patchErr, "patch DB-backed config on Pod A")
		require.Equal(t, newSiteName, model.SafeDereference(updated.TeamSettings.SiteName))

		require.Eventually(t, func() bool {
			cfgB, _, getErr := adminB.GetConfig(ctx)
			if getErr != nil || cfgB == nil {
				return false
			}
			return model.SafeDereference(cfgB.TeamSettings.SiteName) == newSiteName
		}, 15*time.Second, 200*time.Millisecond, "Pod B did not reload DB-backed TeamSettings.SiteName=%q after Pod A updated it", newSiteName)
	})

	t.Run("CrossPodAIAgentsAndFailover", func(t *testing.T) {
		// 1. Provision user's BYO environment token on Pod A and connect runner to Pod A.
		var rotResp struct {
			Environment *model.AgentEnvironment `json:"environment"`
			Token       string                  `json:"token"`
		}
		doHarnessJSON(t, cluster.podA.baseURL, adminToken, http.MethodPost, "/api/v4/harness/environment/token/rotate", nil, http.StatusOK, &rotResp)
		require.NotNil(t, rotResp.Environment)
		require.NotEmpty(t, rotResp.Token)
		envID := rotResp.Environment.Id

		runnerA := mockrunner.New(mockrunner.Config{
			WSSURL:          cluster.podA.wsURL + "/api/v4/harness/runner/ws",
			Token:           rotResp.Token,
			EnvironmentID:   envID,
			RequireApproval: true,
			ChunkDelay:      50 * time.Millisecond,
			ResponseChunks:  []string{"Cross-pod ", "turn completed."},
		})
		require.NoError(t, runnerA.Connect(ctx), "connect mockrunner to Pod A")
		t.Cleanup(runnerA.Close)

		// 2. Verify Pod B sees the runner owned by Pod A with owner_epoch >= 1.
		var envOnB model.AgentEnvironment
		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, "/api/v4/harness/environment", nil)
			if status != http.StatusOK {
				return false
			}
			if json.Unmarshal(body, &envOnB) != nil {
				return false
			}
			return envOnB.Status == model.AgentEnvStatusReady &&
				envOnB.ConnectedNodeId == cluster.podA.name &&
				envOnB.OwnerEpoch >= 1
		}, 15*time.Second, 150*time.Millisecond, "Pod B did not observe ready environment owned by %s with owner_epoch >= 1 (last=%+v)", cluster.podA.name, envOnB)
		epochOnA := envOnB.OwnerEpoch

		// 3. Create thread and StartTurn on Pod B (cross-pod RPC to Pod A -> runnerA).
		var thread model.AgentThread
		doHarnessJSON(t, cluster.podB.baseURL, adminToken, http.MethodPost, "/api/v4/harness/threads", agents.CreateThreadRequest{
			Title:      "HA E2E Thread",
			DriverKind: model.AgentDriverCodex,
		}, http.StatusCreated, &thread)
		require.NotEmpty(t, thread.Id)

		var run model.AgentRun
		doHarnessJSON(t, cluster.podB.baseURL, adminToken, http.MethodPost, fmt.Sprintf("/api/v4/harness/threads/%s/turns", thread.Id), agents.StartTurnRequest{
			Prompt: "Verify cross-pod execution",
		}, http.StatusOK, &run)
		require.NotEmpty(t, run.Id)

		// 4. Wait until Pod B reports the pending approval runtime request.
		var detail agents.RunDetail
		var pendingReqID string
		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, fmt.Sprintf("/api/v4/harness/runs/%s", run.Id), nil)
			if status != http.StatusOK || json.Unmarshal(body, &detail) != nil || detail.Run == nil {
				return false
			}
			for _, req := range detail.Requests {
				if req.Status == model.AgentRuntimeRequestStatusPending {
					pendingReqID = req.Id
					return true
				}
			}
			return false
		}, 15*time.Second, 150*time.Millisecond, "pending approval request did not appear on Pod B (last run=%+v)", detail.Run)

		// 5. Fetch live /stream snapshot from Pod B (cross-pod snapshot RPC from Pod A).
		var snap agents.RunStreamSnapshot
		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, fmt.Sprintf("/api/v4/harness/runs/%s/stream", run.Id), nil)
			if status != http.StatusOK {
				return false
			}
			if json.Unmarshal(body, &snap) != nil {
				return false
			}
			return snap.RunID == run.Id && (snap.ReasoningText != "" || len(snap.ToolCalls) > 0)
		}, 10*time.Second, 150*time.Millisecond, "live /stream snapshot on Pod B did not return active state from Pod A (last=%+v)", snap)
		assert.Equal(t, run.Id, snap.RunID)
		assert.NotEmpty(t, snap.ReasoningText)

		// 6. SteerThread from Pod B (queued deterministically while runner awaits approval).
		doHarnessJSON(t, cluster.podB.baseURL, adminToken, http.MethodPost, fmt.Sprintf("/api/v4/harness/threads/%s/steer", thread.Id), map[string]string{
			"message": "keep it concise",
		}, http.StatusAccepted, nil)

		// 7. RespondRuntimeRequest (approve) from Pod B -> runner completes turn.
		doHarnessJSON(t, cluster.podB.baseURL, adminToken, http.MethodPost, fmt.Sprintf("/api/v4/harness/requests/%s/respond", pendingReqID), map[string]any{
			"status":   model.AgentRuntimeRequestStatusApproved,
			"response": json.RawMessage(`{"approved":true}`),
		}, http.StatusOK, nil)

		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, fmt.Sprintf("/api/v4/harness/runs/%s", run.Id), nil)
			if status != http.StatusOK || json.Unmarshal(body, &detail) != nil || detail.Run == nil {
				return false
			}
			return detail.Run.Status == model.AgentRunStatusCompleted
		}, 15*time.Second, 150*time.Millisecond, "turn %s did not complete (last=%+v)", run.Id, detail.Run)

		assert.Contains(t, runnerA.SteeredMessages(), "keep it concise")
		require.NotEmpty(t, detail.Run.ResponsePostId)
		respPost, _, postErr := adminB.GetPost(ctx, detail.Run.ResponsePostId, "")
		require.NoError(t, postErr, "fetch projected response post from Pod B")
		assert.Contains(t, respPost.Message, "keep it concise")
		assert.Contains(t, respPost.Message, "Cross-pod turn completed.")

		// 8. Failover: send SIGTERM to Pod A -> readiness returns 503 DRAINING, liveness stays 200,
		// runner WS closes with 1001 GoingAway, Pod A exits cleanly.
		require.NoError(t, cluster.podA.sendSIGTERM(), "send SIGTERM to Pod A")

		require.Eventually(t, func() bool {
			code, payload, pingErr := cluster.podA.ping(ctx, true)
			return pingErr == nil && code == http.StatusServiceUnavailable && payload["status"] == "DRAINING"
		}, 5*time.Second, 50*time.Millisecond, "Pod A readiness probe did not transition to 503 DRAINING after SIGTERM")

		liveCode, livePayload, liveErr := cluster.podA.ping(ctx, false)
		require.NoError(t, liveErr, "Pod A liveness probe should stay reachable while draining")
		assert.Equal(t, http.StatusOK, liveCode)
		assert.Equal(t, "OK", livePayload["status"])

		select {
		case discErr := <-runnerA.Disconnected():
			assert.True(t, websocket.IsCloseError(discErr, websocket.CloseGoingAway), "expected runner WS close 1001 GoingAway on Pod A shutdown, got %v", discErr)
		case <-time.After(15 * time.Second):
			t.Fatal("runnerA did not observe WebSocket close after Pod A SIGTERM")
		}

		select {
		case <-cluster.podA.done():
			assert.NoError(t, cluster.podA.waitErr(), "Pod A should exit cleanly on SIGTERM")
		case <-time.After(15 * time.Second):
			t.Fatal("Pod A did not exit within timeout after SIGTERM")
		}

		// 9. Reconnect runner to Pod B and verify ownership failover + follow-up turn completion.
		runnerB := mockrunner.New(mockrunner.Config{
			WSSURL:          cluster.podB.wsURL + "/api/v4/harness/runner/ws",
			Token:           rotResp.Token,
			EnvironmentID:   envID,
			RequireApproval: false,
			ChunkDelay:      20 * time.Millisecond,
			ResponseChunks:  []string{"Failover ", "succeeded on Pod B."},
		})
		require.NoError(t, runnerB.Connect(ctx), "reconnect mockrunner to Pod B")
		t.Cleanup(runnerB.Close)

		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, "/api/v4/harness/environment", nil)
			if status != http.StatusOK || json.Unmarshal(body, &envOnB) != nil {
				return false
			}
			return envOnB.Status == model.AgentEnvStatusReady &&
				envOnB.ConnectedNodeId == cluster.podB.name &&
				envOnB.OwnerEpoch > epochOnA
		}, 15*time.Second, 150*time.Millisecond, "environment did not fail over to Pod B with bumped owner_epoch (prev=%d, last=%+v)", epochOnA, envOnB)

		var followUpRun model.AgentRun
		doHarnessJSON(t, cluster.podB.baseURL, adminToken, http.MethodPost, fmt.Sprintf("/api/v4/harness/threads/%s/turns", thread.Id), agents.StartTurnRequest{
			Prompt: "Confirm post-failover turn on Pod B",
		}, http.StatusOK, &followUpRun)
		require.NotEmpty(t, followUpRun.Id)

		var followUpDetail agents.RunDetail
		require.Eventually(t, func() bool {
			status, body := doHarnessRaw(t, cluster.podB.baseURL, adminToken, http.MethodGet, fmt.Sprintf("/api/v4/harness/runs/%s", followUpRun.Id), nil)
			if status != http.StatusOK || json.Unmarshal(body, &followUpDetail) != nil || followUpDetail.Run == nil {
				return false
			}
			return followUpDetail.Run.Status == model.AgentRunStatusCompleted
		}, 15*time.Second, 150*time.Millisecond, "post-failover turn %s did not complete (last=%+v)", followUpRun.Id, followUpDetail.Run)

		require.NotEmpty(t, followUpDetail.Run.ResponsePostId)
		followUpPost, _, postErr := adminB.GetPost(ctx, followUpDetail.Run.ResponsePostId, "")
		require.NoError(t, postErr, "fetch post-failover response post from Pod B")
		assert.Contains(t, followUpPost.Message, "Failover succeeded on Pod B.")
	})
}

func waitForWSEvent(t *testing.T, ws *model.WebSocketClient, eventType model.WebsocketEventType, timeout time.Duration, match func(*model.WebSocketEvent) bool) *model.WebSocketEvent {
	t.Helper()
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	for {
		select {
		case ev, ok := <-ws.EventChannel:
			if !ok {
				t.Fatalf("websocket closed while waiting for event %q", eventType)
			}
			if ev == nil || ev.EventType() != eventType {
				continue
			}
			if match == nil || match(ev) {
				return ev
			}
		case <-timer.C:
			t.Fatalf("timed out after %s waiting for websocket event %q", timeout, eventType)
		}
	}
}

func doHarnessRaw(t *testing.T, baseURL, token, method, path string, reqBody any) (int, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if reqBody != nil {
		raw, err := json.Marshal(reqBody)
		require.NoError(t, err)
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(context.Background(), method, baseURL+path, bodyReader)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	require.NoError(t, err, "%s %s", method, path)
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp.StatusCode, respBytes
}

func doHarnessJSON(t *testing.T, baseURL, token, method, path string, reqBody any, wantStatus int, out any) {
	t.Helper()
	status, body := doHarnessRaw(t, baseURL, token, method, path, reqBody)
	require.Equal(t, wantStatus, status, "%s %s unexpected status %d: %s", method, path, status, string(body))
	if out != nil {
		require.NoError(t, json.Unmarshal(body, out), "%s %s unmarshal body: %s", method, path, string(body))
	}
}
