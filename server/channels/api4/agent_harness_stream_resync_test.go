// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gorilla/mux"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

func TestGetHarnessRunStreamSnapshot(t *testing.T) {
	th := Setup(t).InitBasic(t)

	invokeHandler := func(userID, runID string) (*Context, *httptest.ResponseRecorder) {
		req := httptest.NewRequest(http.MethodGet, "/api/v4/harness/runs/"+runID+"/stream", nil)
		if runID != "" {
			req = mux.SetURLVars(req, map[string]string{"run_id": runID})
		}
		rec := httptest.NewRecorder()
		c := &Context{
			App:        th.App,
			AppContext: th.Context.WithSession(&model.Session{UserId: userID}),
			Logger:     th.App.Log(),
		}
		getHarnessRunStreamSnapshot(c, rec, req)
		return c, rec
	}

	// 1. Harness disabled by default -> 404.
	c, _ := invokeHandler(th.BasicUser.Id, model.NewId())
	require.NotNil(t, c.Err)
	assert.Equal(t, http.StatusNotFound, c.Err.StatusCode)

	// Enable agent harness.
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// 2. Unknown run -> 404.
	c, _ = invokeHandler(th.BasicUser.Id, model.NewId())
	require.NotNil(t, c.Err)
	assert.Equal(t, http.StatusNotFound, c.Err.StatusCode)

	// 3. Create an owned thread and persisted run directly via orchestrator + store.
	orch := th.App.AgentHarness()
	require.NotNil(t, orch)

	thread, _, err := orch.CreateThread(th.Context, th.BasicUser.Id, agents.CreateThreadRequest{
		Title:      "Resync Test Thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	require.NotNil(t, thread)

	respPost := th.CreatePost(t)
	run := &model.AgentRun{
		Id:             model.NewId(),
		AgentThreadId:  thread.Id,
		DriverKind:     model.AgentDriverCodex,
		ResponsePostId: respPost.Id,
		Status:         model.AgentRunStatusRunning,
		StartedAt:      model.GetMillis(),
		CreateAt:       model.GetMillis(),
	}
	_, err = th.App.Srv().Store().AgentHarness().SaveRun(th.Context, run)
	require.NoError(t, err)

	// 4. Before any live projector stream exists -> 204 No Content.
	c, rec := invokeHandler(th.BasicUser.Id, run.Id)
	assert.Nil(t, c.Err)
	assert.Equal(t, http.StatusNoContent, rec.Code)

	// 5. Populate live stream state on the projector -> 200 OK with snapshot JSON.
	meta := agents.RunProjectionMeta{
		RunID:          run.Id,
		ThreadID:       thread.Id,
		OwnerUserID:    th.BasicUser.Id,
		ResponsePostID: respPost.Id,
	}
	proj := orch.Projector()
	proj.HandleRunStarted(meta)
	proj.HandleReasoningDelta(meta, "Inspecting budget sheet")
	proj.HandleTextDelta(th.Context, meta, "Here is ")
	proj.HandleTextDelta(th.Context, meta, "your Q3 summary.")
	proj.HandleItemUpsert(meta, &model.AgentTurnItem{
		Id:           model.NewId(),
		RunId:        run.Id,
		Ordinal:      1,
		NativeItemId: "call_1",
		Kind:         model.AgentTurnItemKindToolCall,
		Status:       model.AgentTurnItemStatusCompleted,
		Title:        "read_file",
		Payload:      json.RawMessage(`{"name":"read_file","arguments":{"path":"Q3.xlsx"}}`),
	})

	c, rec = invokeHandler(th.BasicUser.Id, run.Id)
	assert.Nil(t, c.Err)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))

	var snap agents.RunStreamSnapshot
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	assert.Equal(t, run.Id, snap.RunID)
	assert.Equal(t, respPost.Id, snap.PostID)
	assert.Equal(t, int64(5), snap.Seq)
	assert.Equal(t, "Here is your Q3 summary.", snap.FullText)
	assert.Equal(t, "Inspecting budget sheet", snap.ReasoningText)
	assert.Equal(t, model.AgentRunStatusRunning, snap.Status)
	assert.True(t, snap.IsStreaming)
	require.Len(t, snap.WorkLogEntries, 1)
	assert.Equal(t, "read_file", snap.WorkLogEntries[0].Name)

	// 6. Non-owner user -> 403 Forbidden.
	c, _ = invokeHandler(th.BasicUser2.Id, run.Id)
	require.NotNil(t, c.Err)
	assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)

	// 7. After stream completes -> 204 No Content.
	proj.PublishRunTerminal(meta, model.AgentRunStatusCompleted, "Here is your Q3 summary.")
	c, rec = invokeHandler(th.BasicUser.Id, run.Id)
	assert.Nil(t, c.Err)
	assert.Equal(t, http.StatusNoContent, rec.Code)
}
