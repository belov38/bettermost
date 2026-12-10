// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"net/http"

	"github.com/gorilla/mux"

	"github.com/mattermost/mattermost/server/public/model"
)

// getHarnessRunStreamSnapshot returns the live in-memory streaming snapshot for an active
// agent run so reconnecting clients can resync mid-stream without losing state.
//
// Route registration (for agent_harness.go InitAgentHarness):
//
//	api.BaseRoutes.Harness.Handle("/runs/{run_id:[A-Za-z0-9]+}/stream", api.APISessionRequired(getHarnessRunStreamSnapshot)).Methods(http.MethodGet)
func getHarnessRunStreamSnapshot(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	runID := mux.Vars(r)["run_id"]
	if runID == "" {
		c.Err = model.NewAppError("Api4.getHarnessRunStreamSnapshot", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}

	detail, err := c.App.AgentHarness().GetRunDetail(c.AppContext, runID)
	if err != nil {
		c.Err = mapHarnessError("Api4.getHarnessRunStreamSnapshot", err)
		return
	}

	userID := c.AppContext.Session().UserId
	if detail.Thread == nil || detail.Thread.OwnerUserId != userID {
		c.Err = model.NewAppError("Api4.getHarnessRunStreamSnapshot", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}

	if detail.Thread.ChannelId != "" {
		ch, chErr := c.App.GetChannel(c.AppContext, detail.Thread.ChannelId)
		if chErr != nil || ch == nil || !c.App.CanOwnerReadChannel(c.AppContext, userID, ch) {
			c.Err = model.NewAppError("Api4.getHarnessRunStreamSnapshot", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
			return
		}
	}

	snapshot, ok := c.App.AgentHarness().GetRunStreamSnapshotWithContext(c.AppContext, runID)
	if !ok || snapshot == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSONResponse(c, w, http.StatusOK, snapshot)
}
