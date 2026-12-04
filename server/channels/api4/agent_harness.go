// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/gorilla/mux"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func (api *API) InitAgentHarness() {
	// Runner WSS endpoint: authenticated via Authorization: Bearer <runner_token>, NOT user session cookies.
	api.BaseRoutes.Harness.HandleFunc("/runner/ws", api.connectHarnessRunnerWS).Methods(http.MethodGet)

	// Environment & Providers
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(getHarnessEnvironment)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(updateHarnessEnvironment)).Methods(http.MethodPut)
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(deleteHarnessEnvironment)).Methods(http.MethodDelete)
	api.BaseRoutes.Harness.Handle("/environment/token/rotate", api.APISessionRequired(rotateHarnessEnvironmentToken)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/secrets", api.APISessionRequired(syncHarnessEnvironmentSecrets)).Methods(http.MethodPut)
	api.BaseRoutes.Harness.Handle("/environment/wake", api.APISessionRequired(wakeHarnessEnvironment)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/suspend", api.APISessionRequired(suspendHarnessEnvironment)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/providers", api.APISessionRequired(listHarnessProviders)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment/providers/probe", api.APISessionRequired(probeHarnessProviders)).Methods(http.MethodPost)

	// Threads
	api.BaseRoutes.Harness.Handle("/threads", api.APISessionRequired(listHarnessThreads)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/threads", api.APISessionRequired(createHarnessThread)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}", api.APISessionRequired(getHarnessThread)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}", api.APISessionRequired(updateHarnessThread)).Methods(http.MethodPatch)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}", api.APISessionRequired(deleteHarnessThread)).Methods(http.MethodDelete)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/archive", api.APISessionRequired(archiveHarnessThread)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/unarchive", api.APISessionRequired(unarchiveHarnessThread)).Methods(http.MethodPost)

	// Turns, Runs & Runtime Requests
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/turns", api.APISessionRequired(startHarnessTurn)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/messages", api.APISessionRequired(startHarnessTurn)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/interrupt", api.APISessionRequired(interruptHarnessThread)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/steer", api.APISessionRequired(steerHarnessThread)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/runs/{run_id:[A-Za-z0-9]+}", api.APISessionRequired(getHarnessRun)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/requests/{request_id:[A-Za-z0-9]+}/respond", api.APISessionRequired(respondHarnessRuntimeRequest)).Methods(http.MethodPost)

	// Agents 2.x native compatibility routes mounted on /api/v4/agents/...
	api.registerAgentsCompatRoutes(api.BaseRoutes.Agents)

	// Agents 2.x native compatibility alias on /(subpath/)?plugins/mattermost-ai/...
	// ServePluginRequest rewrites the request path to path.Join(subpath, "/api/v4/agents", subroute)
	// so web.Handler recognizes IsAPICall (JSON errors) for both root and subpath SiteURLs.
	pluginCompatRouter := mux.NewRouter()
	api.registerAgentsCompatRoutes(pluginCompatRouter.PathPrefix("/api/v4/agents").Subrouter())
	api.srv.Channels().SetNativeAgentsPluginHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		matchReq := r.Clone(r.Context())
		if idx := strings.Index(matchReq.URL.Path, "/api/v4/agents"); idx > 0 {
			matchReq.URL.Path = matchReq.URL.Path[idx:]
		}
		var match mux.RouteMatch
		if pluginCompatRouter.Match(matchReq, &match) && match.Handler != nil {
			r = mux.SetURLVars(r, match.Vars)
			match.Handler.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	}))
}

func (api *API) registerAgentsCompatRoutes(r *mux.Router) {
	r.Handle("/ai_bots", api.APISessionRequired(getCompatAIBots)).Methods(http.MethodGet)
	r.Handle("/ai_threads", api.APISessionRequired(getCompatAIThreads)).Methods(http.MethodGet)
	r.Handle("/conversations/{conversation_id:[A-Za-z0-9]+}", api.APISessionRequired(getCompatConversation)).Methods(http.MethodGet)
	r.Handle("/post/{post_id:[A-Za-z0-9]+}/stop", api.APISessionRequired(stopCompatPost)).Methods(http.MethodPost)
	r.Handle("/post/{post_id:[A-Za-z0-9]+}/regenerate", api.APISessionRequired(regenerateCompatPost)).Methods(http.MethodPost)
	r.Handle("/post/{post_id:[A-Za-z0-9]+}/tool_call", api.APISessionRequired(respondCompatToolCall)).Methods(http.MethodPost)
}

func (api *API) connectHarnessRunnerWS(w http.ResponseWriter, r *http.Request) {
	if !model.SafeDereference(api.srv.Config().HarnessSettings.Enable) {
		appErr := model.NewAppError("connectHarnessRunnerWS", "api.agent_harness.disabled.app_error", nil, "", http.StatusNotFound)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(appErr.StatusCode)
		_, _ = w.Write([]byte(appErr.ToJSON()))
		return
	}
	orch := api.srv.Channels().AgentHarness()
	if orch == nil {
		http.Error(w, "agent harness not initialized", http.StatusServiceUnavailable)
		return
	}
	orch.Gateway().ServeRunnerWS(w, r)
}

func requireHarnessEnabled(c *Context) bool {
	if !model.SafeDereference(c.App.Config().HarnessSettings.Enable) || c.App.AgentHarness() == nil {
		c.Err = model.NewAppError("AgentHarness", "api.agent_harness.disabled.app_error", nil, "", http.StatusNotFound)
		return false
	}
	return true
}

func writeJSONResponse(c *Context, w http.ResponseWriter, statusCode int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		c.Err = model.NewAppError("AgentHarness", "api.marshal_error", nil, "", http.StatusInternalServerError).Wrap(err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(statusCode)
	if _, err := w.Write(data); err != nil {
		c.Logger.Warn("Error while writing response", mlog.Err(err))
	}
}

func mapHarnessError(where string, err error) *model.AppError {
	if err == nil {
		return nil
	}
	var appErr *model.AppError
	if errors.As(err, &appErr) {
		return appErr
	}
	var nf *store.ErrNotFound
	if errors.As(err, &nf) {
		return model.NewAppError(where, "api.agent_harness.not_found.app_error", nil, "", http.StatusNotFound)
	}
	var conflict *store.ErrConflict
	if errors.As(err, &conflict) {
		return model.NewAppError(where, "api.agent_harness.conflict.app_error", nil, "", http.StatusConflict)
	}
	var inv *store.ErrInvalidInput
	if errors.As(err, &inv) {
		return model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
	}
	switch {
	case errors.Is(err, agents.ErrRunnerNotConnected):
		return model.NewAppError(where, "api.agent_harness.runner_not_connected.app_error", nil, "", http.StatusServiceUnavailable)
	case errors.Is(err, agents.ErrSteerNotSupported):
		return model.NewAppError(where, "api.agent_harness.steer_not_supported.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrActiveRunsExist):
		return model.NewAppError(where, "api.agent_harness.active_runs.app_error", nil, "", http.StatusConflict)
	case errors.Is(err, agents.ErrNoActiveRun):
		return model.NewAppError(where, "api.agent_harness.not_found.app_error", nil, "", http.StatusNotFound)
	case errors.Is(err, agents.ErrThreadArchived):
		return model.NewAppError(where, "api.agent_harness.conflict.app_error", nil, "", http.StatusConflict)
	case errors.Is(err, agents.ErrInvalidRuntimeStatus):
		return model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrSecretsNotSupported):
		return model.NewAppError(where, "api.agent_harness.secrets_not_supported.app_error", nil, "", http.StatusNotImplemented)
	case errors.Is(err, agents.ErrSystemBotCollision):
		return model.NewAppError(where, "api.agent_harness.system_bot_collision.app_error", nil, "", http.StatusInternalServerError)
	default:
		return model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusInternalServerError)
	}
}

func requireOwnedThread(c *Context, threadID string) *model.AgentThread {
	thread, err := c.App.AgentHarness().GetThread(c.AppContext, threadID)
	if err != nil {
		c.Err = mapHarnessError("requireOwnedThread", err)
		return nil
	}
	if thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("requireOwnedThread", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return nil
	}
	return thread
}

// --- Environment & Providers Handlers ---

func getHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	env, err := c.App.AgentHarness().GetUserEnvironment(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.getHarnessEnvironment", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, env)
}

func updateHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	var patch agents.EnvironmentPatch
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		c.Err = model.NewAppError("Api4.updateHarnessEnvironment", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	env, err := c.App.AgentHarness().UpdateUserEnvironment(c.AppContext, c.AppContext.Session().UserId, patch)
	if err != nil {
		c.Err = mapHarnessError("Api4.updateHarnessEnvironment", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, env)
}

func deleteHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	if err := c.App.AgentHarness().DeleteUserEnvironment(c.AppContext, c.AppContext.Session().UserId); err != nil {
		c.Err = mapHarnessError("Api4.deleteHarnessEnvironment", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func rotateHarnessEnvironmentToken(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	env, rawToken, err := c.App.AgentHarness().RotateEnvironmentToken(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.rotateHarnessEnvironmentToken", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, map[string]any{
		"environment": env,
		"token":       rawToken,
	})
}

func syncHarnessEnvironmentSecrets(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	var body struct {
		Set    map[string]string `json:"set"`
		Delete []string          `json:"delete"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		c.Err = model.NewAppError("Api4.syncHarnessEnvironmentSecrets", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	keys, err := c.App.AgentHarness().SyncEnvironmentSecrets(c.AppContext, c.AppContext.Session().UserId, body.Set, body.Delete)
	if err != nil {
		c.Err = mapHarnessError("Api4.syncHarnessEnvironmentSecrets", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, map[string]any{"keys": keys})
}

func wakeHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	env, err := c.App.AgentHarness().WakeEnvironment(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.wakeHarnessEnvironment", err)
		return
	}
	writeJSONResponse(c, w, http.StatusAccepted, env)
}

func suspendHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	force, _ := strconv.ParseBool(r.URL.Query().Get("force"))
	if !force && r.Body != nil {
		var body struct {
			Force bool `json:"force"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
			force = body.Force
		}
	}
	env, err := c.App.AgentHarness().SuspendEnvironment(c.AppContext, c.AppContext.Session().UserId, force)
	if err != nil {
		c.Err = mapHarnessError("Api4.suspendHarnessEnvironment", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, env)
}

func listHarnessProviders(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	providers, err := c.App.AgentHarness().ListProviders(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.listHarnessProviders", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, providers)
}

func probeHarnessProviders(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	var body struct {
		Drivers []string `json:"drivers"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			c.Err = model.NewAppError("Api4.probeHarnessProviders", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
			return
		}
	}
	if err := c.App.AgentHarness().ProbeProviders(c.AppContext, c.AppContext.Session().UserId, body.Drivers); err != nil {
		c.Err = mapHarnessError("Api4.probeHarnessProviders", err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// --- Threads Handlers ---

func listHarnessThreads(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	opts := model.AgentThreadListOptions{
		Page:    c.Params.Page,
		PerPage: c.Params.PerPage,
	}
	if archParam := r.URL.Query().Get("archived"); archParam != "" {
		val, err := strconv.ParseBool(archParam)
		if err != nil {
			c.Err = model.NewAppError("Api4.listHarnessThreads", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
			return
		}
		opts.Archived = &val
	}
	threads, err := c.App.AgentHarness().ListThreads(c.AppContext, c.AppContext.Session().UserId, opts)
	if err != nil {
		c.Err = mapHarnessError("Api4.listHarnessThreads", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, threads)
}

func createHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	var req agents.CreateThreadRequest
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			c.Err = model.NewAppError("Api4.createHarnessThread", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
			return
		}
	}
	thread, _, err := c.App.AgentHarness().CreateThread(c.AppContext, c.AppContext.Session().UserId, req)
	if err != nil {
		c.Err = mapHarnessError("Api4.createHarnessThread", err)
		return
	}
	writeJSONResponse(c, w, http.StatusCreated, thread)
}

func getHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	detail, err := c.App.AgentHarness().GetThreadDetail(c.AppContext, threadID)
	if err != nil {
		c.Err = mapHarnessError("Api4.getHarnessThread", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, detail)
}

func updateHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	var patch agents.UpdateThreadRequest
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		c.Err = model.NewAppError("Api4.updateHarnessThread", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	updated, err := c.App.AgentHarness().UpdateThread(c.AppContext, threadID, patch)
	if err != nil {
		c.Err = mapHarnessError("Api4.updateHarnessThread", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, updated)
}

func deleteHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	if err := c.App.AgentHarness().DeleteThread(c.AppContext, threadID); err != nil {
		c.Err = mapHarnessError("Api4.deleteHarnessThread", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func archiveHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	archived, err := c.App.AgentHarness().ArchiveThread(c.AppContext, threadID)
	if err != nil {
		c.Err = mapHarnessError("Api4.archiveHarnessThread", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, archived)
}

func unarchiveHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	unarchived, err := c.App.AgentHarness().UnarchiveThread(c.AppContext, threadID)
	if err != nil {
		c.Err = mapHarnessError("Api4.unarchiveHarnessThread", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, unarchived)
}

// --- Turns, Runs & Runtime Requests Handlers ---

func startHarnessTurn(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	var req agents.StartTurnRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		c.Err = model.NewAppError("Api4.startHarnessTurn", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Prompt) == "" {
		c.Err = model.NewAppError("Api4.startHarnessTurn", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	run, err := c.App.AgentHarness().StartTurn(c.AppContext, threadID, req)
	if err != nil {
		c.Err = mapHarnessError("Api4.startHarnessTurn", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, run)
}

func interruptHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	if err := c.App.AgentHarness().InterruptThread(c.AppContext, threadID, "user_interrupted"); err != nil {
		c.Err = mapHarnessError("Api4.interruptHarnessThread", err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func steerHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireOwnedThread(c, threadID) == nil {
		return
	}
	var body struct {
		Message string `json:"message"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Message) == "" {
		c.Err = model.NewAppError("Api4.steerHarnessThread", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	if err := c.App.AgentHarness().SteerThread(c.AppContext, threadID, body.Message); err != nil {
		c.Err = mapHarnessError("Api4.steerHarnessThread", err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func getHarnessRun(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	runID := mux.Vars(r)["run_id"]
	detail, err := c.App.AgentHarness().GetRunDetail(c.AppContext, runID)
	if err != nil {
		c.Err = mapHarnessError("Api4.getHarnessRun", err)
		return
	}
	if detail.Thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("Api4.getHarnessRun", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, detail)
}

func respondHarnessRuntimeRequest(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	reqID := mux.Vars(r)["request_id"]
	_, thread, err := c.App.AgentHarness().GetRuntimeRequestWithThread(c.AppContext, reqID)
	if err != nil {
		c.Err = mapHarnessError("Api4.respondHarnessRuntimeRequest", err)
		return
	}
	if thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("Api4.respondHarnessRuntimeRequest", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}

	var body struct {
		Status   model.AgentRuntimeRequestStatus `json:"status"`
		Response json.RawMessage                 `json:"response"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		c.Err = model.NewAppError("Api4.respondHarnessRuntimeRequest", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	resolved, err := c.App.AgentHarness().RespondRuntimeRequest(c.AppContext, reqID, body.Status, body.Response)
	if err != nil {
		c.Err = mapHarnessError("Api4.respondHarnessRuntimeRequest", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, resolved)
}

// --- Agents 2.x Compatibility Handlers ---

func getCompatAIBots(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	resp, err := c.App.AgentHarness().GetAIBotsResponse(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.getCompatAIBots", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, resp)
}

func getCompatAIThreads(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threads, err := c.App.AgentHarness().GetAIThreads(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.getCompatAIThreads", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, threads)
}

func getCompatConversation(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	convID := mux.Vars(r)["conversation_id"]
	if requireOwnedThread(c, convID) == nil {
		return
	}
	conv, err := c.App.AgentHarness().GetConversation(c.AppContext, convID)
	if err != nil {
		c.Err = mapHarnessError("Api4.getCompatConversation", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, conv)
}

func stopCompatPost(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	postID := mux.Vars(r)["post_id"]
	_, thread, err := c.App.AgentHarness().GetRunWithThreadByResponsePostID(c.AppContext, postID)
	if err != nil {
		c.Err = mapHarnessError("Api4.stopCompatPost", err)
		return
	}
	if thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("Api4.stopCompatPost", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}
	if err := c.App.AgentHarness().InterruptByResponsePost(c.AppContext, postID); err != nil {
		c.Err = mapHarnessError("Api4.stopCompatPost", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func regenerateCompatPost(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	postID := mux.Vars(r)["post_id"]
	_, thread, err := c.App.AgentHarness().GetRunWithThreadByResponsePostID(c.AppContext, postID)
	if err != nil {
		c.Err = mapHarnessError("Api4.regenerateCompatPost", err)
		return
	}
	if thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("Api4.regenerateCompatPost", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}
	run, err := c.App.AgentHarness().RegenerateResponsePost(c.AppContext, postID)
	if err != nil {
		c.Err = mapHarnessError("Api4.regenerateCompatPost", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, run)
}

func respondCompatToolCall(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	postID := mux.Vars(r)["post_id"]
	_, thread, err := c.App.AgentHarness().GetRunWithThreadByResponsePostID(c.AppContext, postID)
	if err != nil {
		c.Err = mapHarnessError("Api4.respondCompatToolCall", err)
		return
	}
	if thread.OwnerUserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("Api4.respondCompatToolCall", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return
	}

	var body struct {
		AcceptedToolIDs []string                          `json:"accepted_tool_ids"`
		ToolAnswers     map[string]agents.ToolAnswerInput `json:"tool_answers"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		c.Err = model.NewAppError("Api4.respondCompatToolCall", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	if err := c.App.AgentHarness().RespondToolCallsForPost(c.AppContext, postID, body.AcceptedToolIDs, body.ToolAnswers); err != nil {
		c.Err = mapHarnessError("Api4.respondCompatToolCall", err)
		return
	}
	ReturnStatusOK(w)
}
