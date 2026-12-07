// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/gorilla/mux"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

const maxSecretRequestBodyBytes int64 = 16 * 1024 // 16 KiB strict body cap

type secretRequestHandlerDeps struct {
	checkEnabled   func(c *Context) bool
	checkTransport func(c *Context, r *http.Request, where string) bool
	manager        func(c *Context) *agents.SecretRequestManager
}

var defaultSecretRequestHandlerDeps = secretRequestHandlerDeps{
	checkEnabled:   requireHarnessEnabled,
	checkTransport: requireSecureProviderAuthTransport,
	manager: func(c *Context) *agents.SecretRequestManager {
		if c == nil || c.App == nil || c.App.AgentHarness() == nil {
			return nil
		}
		return c.App.AgentHarness().SecretRequests()
	},
}

// registerHarnessSecretRequestRoutes registers the HTTPS-enforced human-in-the-loop
// secret request endpoints on /api/v4/harness/...
func (api *API) registerHarnessSecretRequestRoutes() {
	api.BaseRoutes.Harness.Handle("/threads/{thread_id:[A-Za-z0-9]+}/secret-requests", api.APISessionRequired(listHarnessSecretRequests)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/secret-requests/{request_id:[A-Za-z0-9_]+}/submit", api.APISessionRequired(submitHarnessSecretRequest)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/secret-requests/{request_id:[A-Za-z0-9_]+}/decline", api.APISessionRequired(declineHarnessSecretRequest)).Methods(http.MethodPost)
}

func mapSecretRequestError(where string, err error) *model.AppError {
	switch {
	case errors.Is(err, agents.ErrSecretRequestNotFound):
		return model.NewAppError(where, "api.agent_harness.not_found.app_error", nil, "", http.StatusNotFound)
	case errors.Is(err, agents.ErrSecretRequestForbidden):
		return model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
	case errors.Is(err, agents.ErrSecretRequestAlreadyResolved):
		return model.NewAppError(where, "api.agent_harness.conflict.app_error", nil, "", http.StatusConflict)
	case errors.Is(err, agents.ErrSecretRequestExpired):
		return model.NewAppError(where, "api.agent_harness.secret_request.expired.app_error", nil, "", http.StatusGone)
	case errors.Is(err, agents.ErrSecretRequestTooLarge):
		return model.NewAppError(where, "api.agent_harness.secret_request.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
	case errors.Is(err, agents.ErrSecretRequestInvalidInput):
		return model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
	default:
		return model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusInternalServerError)
	}
}

func secretRequestSessionUserID(c *Context, where string) (string, bool) {
	if c == nil || c.AppContext == nil || c.AppContext.Session() == nil {
		if c != nil {
			c.Err = model.NewAppError(where, "api.context.session_expired.app_error", nil, "", http.StatusUnauthorized)
		}
		return "", false
	}
	userID := strings.TrimSpace(c.AppContext.Session().UserId)
	if userID == "" {
		c.Err = model.NewAppError(where, "api.context.session_expired.app_error", nil, "", http.StatusUnauthorized)
		return "", false
	}
	return userID, true
}

// listHarnessSecretRequests handles GET /api/v4/harness/threads/{thread_id}/secret-requests.
// Returns ONLY pending secret requests owned by the authenticated session user.
func listHarnessSecretRequests(c *Context, w http.ResponseWriter, r *http.Request) {
	listHarnessSecretRequestsWithDeps(c, w, r, defaultSecretRequestHandlerDeps)
}

func listHarnessSecretRequestsWithDeps(c *Context, w http.ResponseWriter, r *http.Request, deps secretRequestHandlerDeps) {
	const where = "Api4.listHarnessSecretRequests"
	w.Header().Set("Cache-Control", "no-store")
	if !deps.checkEnabled(c) || !deps.checkTransport(c, r, where) {
		return
	}
	userID, ok := secretRequestSessionUserID(c, where)
	if !ok {
		return
	}
	threadID := strings.TrimSpace(mux.Vars(r)["thread_id"])
	if threadID == "" {
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	mgr := deps.manager(c)
	if mgr == nil {
		c.Err = model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusServiceUnavailable)
		return
	}
	pending, err := mgr.ListPendingForUser(c.AppContext, threadID, userID)
	if err != nil {
		c.Err = mapSecretRequestError(where, err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, pending)
}

// submitHarnessSecretRequest handles POST /api/v4/harness/secret-requests/{request_id}/submit.
// Enforces HTTPS, Cache-Control: no-store, a strict 16 KB body cap, ownership verification,
// immediate raw-buffer scrubbing, and NEVER echoes the secret value or secretRef.
func submitHarnessSecretRequest(c *Context, w http.ResponseWriter, r *http.Request) {
	submitHarnessSecretRequestWithDeps(c, w, r, defaultSecretRequestHandlerDeps)
}

func submitHarnessSecretRequestWithDeps(c *Context, w http.ResponseWriter, r *http.Request, deps secretRequestHandlerDeps) {
	const where = "Api4.submitHarnessSecretRequest"
	w.Header().Set("Cache-Control", "no-store")
	if !deps.checkEnabled(c) || !deps.checkTransport(c, r, where) {
		return
	}
	userID, ok := secretRequestSessionUserID(c, where)
	if !ok {
		return
	}
	requestID := strings.TrimSpace(mux.Vars(r)["request_id"])
	if requestID == "" {
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	mgr := deps.manager(c)
	if mgr == nil {
		c.Err = model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusServiceUnavailable)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxSecretRequestBodyBytes)
	rawBody, err := io.ReadAll(r.Body)
	defer clear(rawBody)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			c.Err = model.NewAppError(where, "api.agent_harness.secret_request.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
			return
		}
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}

	var payload struct {
		Value string `json:"value"`
	}
	if err := json.Unmarshal(rawBody, &payload); err != nil {
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	clear(rawBody)

	_, err = mgr.SubmitSecret(c.AppContext, requestID, userID, payload.Value)
	payload.Value = ""
	if err != nil {
		c.Err = mapSecretRequestError(where, err)
		return
	}

	writeJSONResponse(c, w, http.StatusOK, map[string]string{
		"status": string(agents.SecretRequestStateSubmitted),
	})
}

// declineHarnessSecretRequest handles POST /api/v4/harness/secret-requests/{request_id}/decline.
func declineHarnessSecretRequest(c *Context, w http.ResponseWriter, r *http.Request) {
	declineHarnessSecretRequestWithDeps(c, w, r, defaultSecretRequestHandlerDeps)
}

func declineHarnessSecretRequestWithDeps(c *Context, w http.ResponseWriter, r *http.Request, deps secretRequestHandlerDeps) {
	const where = "Api4.declineHarnessSecretRequest"
	w.Header().Set("Cache-Control", "no-store")
	if !deps.checkEnabled(c) || !deps.checkTransport(c, r, where) {
		return
	}
	userID, ok := secretRequestSessionUserID(c, where)
	if !ok {
		return
	}
	requestID := strings.TrimSpace(mux.Vars(r)["request_id"])
	if requestID == "" {
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	mgr := deps.manager(c)
	if mgr == nil {
		c.Err = model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusServiceUnavailable)
		return
	}

	if err := mgr.DeclineRequest(c.AppContext, requestID, userID); err != nil {
		c.Err = mapSecretRequestError(where, err)
		return
	}

	writeJSONResponse(c, w, http.StatusOK, map[string]string{
		"status": string(agents.SecretRequestStateDeclined),
	})
}
