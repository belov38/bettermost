// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

func makeSecretRequestTestContext(t *testing.T, userID string) *Context {
	t.Helper()
	logger := mlog.CreateConsoleTestLogger(t)
	rctx := request.EmptyContext(logger).WithSession(&model.Session{
		Id:     "sess_" + userID,
		UserId: userID,
	})
	return &Context{
		AppContext: rctx,
		Logger:     logger,
	}
}

func makeSecretRequestTestDeps(mgr *agents.SecretRequestManager, enabled bool, requireTLS bool) secretRequestHandlerDeps {
	return secretRequestHandlerDeps{
		checkEnabled: func(c *Context) bool {
			if !enabled {
				c.Err = model.NewAppError("AgentHarness", "api.agent_harness.disabled.app_error", nil, "", http.StatusNotFound)
				return false
			}
			return true
		},
		checkTransport: func(c *Context, r *http.Request, where string) bool {
			if requireTLS {
				if r != nil && r.TLS != nil {
					return requireSecureProviderAuthTransport(c, r, where)
				}
				c.Err = model.NewAppError(where, "api.agent_harness.provider_auth.https_required.app_error", nil, "provider auth endpoints require HTTPS", http.StatusForbidden)
				return false
			}
			return true
		},
		manager: func(*Context) *agents.SecretRequestManager {
			return mgr
		},
	}
}

func TestSecretRequestHandlers_ListSubmitAndOwnershipIsolation(t *testing.T) {
	mgr := agents.NewSecretRequestManager()
	deps := makeSecretRequestTestDeps(mgr, true, true)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reqMeta, waitCh, err := mgr.CreateRequest(ctx, agents.CreateSecretRequestParams{
		ThreadID:    "thread123",
		RunID:       "run123",
		OwnerUserID: "user_alice",
		Title:       "Stripe API Key",
		Description: "Used to fetch invoice status.",
		FieldLabel:  "API Key",
		Placeholder: "sk_live_...",
		SecretName:  "STRIPE_API_KEY",
	})
	require.NoError(t, err)

	// 1. Owner lists pending requests over TLS -> sees request + Cache-Control: no-store.
	{
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/api/v4/harness/threads/thread123/secret-requests", nil)
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"thread_id": "thread123"})

		listHarnessSecretRequestsWithDeps(c, w, r, deps)
		require.Nil(t, c.Err)
		assert.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))

		var list []*agents.SecretRequest
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &list))
		require.Len(t, list, 1)
		assert.Equal(t, reqMeta.ID, list[0].ID)
		assert.Equal(t, "Stripe API Key", list[0].Title)
	}

	// 2. Teammate in same thread lists pending requests -> sees empty array [].
	{
		c := makeSecretRequestTestContext(t, "user_bob")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/api/v4/harness/threads/thread123/secret-requests", nil)
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"thread_id": "thread123"})

		listHarnessSecretRequestsWithDeps(c, w, r, deps)
		require.Nil(t, c.Err)
		assert.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
		assert.Equal(t, "[]", strings.TrimSpace(w.Body.String()))
	}

	// 3. Teammate attempts to submit -> 403 Forbidden + Cache-Control: no-store.
	{
		c := makeSecretRequestTestContext(t, "user_bob")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(`{"value":"attacker_val"}`))
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	}

	// 4. Owner submits secret -> 200 {"status":"submitted"} with ZERO secret or secretRef echo.
	const rawSecret = "sk_live_never_echo_this_secret_42"
	{
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(`{"value":"`+rawSecret+`"}`))
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.Nil(t, c.Err)
		assert.Equal(t, http.StatusOK, w.Code)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))

		bodyStr := w.Body.String()
		assert.NotContains(t, bodyStr, rawSecret, "HTTP response must NEVER echo the secret value")
		assert.NotContains(t, bodyStr, agents.SecretRefPrefix, "HTTP response must NOT expose secretRef")

		var resp map[string]string
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &resp))
		assert.Equal(t, map[string]string{"status": "submitted"}, resp)
	}

	// 5. Blocked MCP waiter receives secretRef and trusted consumer recovers exact secret once.
	outcome := <-waitCh
	assert.Equal(t, agents.SecretRequestStateSubmitted, outcome.Status)
	consumed, err := mgr.ConsumeSecretRef(nil, outcome.SecretRef, "thread123", "user_alice")
	require.NoError(t, err)
	assert.Equal(t, rawSecret, consumed)

	// 6. Duplicate submit returns 409 Conflict.
	{
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(`{"value":"duplicate"}`))
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusConflict, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	}
}

func TestSecretRequestHandlers_HTTPSAndBodyCapEnforcement(t *testing.T) {
	mgr := agents.NewSecretRequestManager()
	deps := makeSecretRequestTestDeps(mgr, true, true)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	reqMeta, _, err := mgr.CreateRequest(ctx, agents.CreateSecretRequestParams{
		ThreadID:    "thread456",
		RunID:       "run456",
		OwnerUserID: "user_alice",
		Title:       "Webhook Secret",
		SecretName:  "WEBHOOK_SECRET",
	})
	require.NoError(t, err)

	// Plain HTTP (r.TLS == nil) rejected with 403 + Cache-Control: no-store across all 3 endpoints.
	t.Run("list rejects plain HTTP", func(t *testing.T) {
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/api/v4/harness/threads/thread456/secret-requests", nil)
		r = mux.SetURLVars(r, map[string]string{"thread_id": "thread456"})

		listHarnessSecretRequestsWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})

	t.Run("submit rejects plain HTTP", func(t *testing.T) {
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(`{"value":"abc"}`))
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})

	t.Run("decline rejects plain HTTP", func(t *testing.T) {
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/decline", nil)
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		declineHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})

	// Strict 16 KB body size cap enforced -> 413 Request Entity Too Large.
	t.Run("submit rejects body larger than 16 KB", func(t *testing.T) {
		oversized := `{"value":"` + strings.Repeat("a", int(maxSecretRequestBodyBytes)+64) + `"}`
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(oversized))
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusRequestEntityTooLarge, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})

	// Disabled harness returns 404 + Cache-Control: no-store.
	t.Run("disabled harness returns 404", func(t *testing.T) {
		disabledDeps := makeSecretRequestTestDeps(mgr, false, true)
		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, "/api/v4/harness/threads/thread456/secret-requests", nil)
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"thread_id": "thread456"})

		listHarnessSecretRequestsWithDeps(c, w, r, disabledDeps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusNotFound, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})
}

func TestSecretRequestHandlers_DeclineAndExpiry(t *testing.T) {
	mgr := agents.NewSecretRequestManager(agents.WithSecretRequestDefaultTTL(50 * time.Millisecond))
	deps := makeSecretRequestTestDeps(mgr, true, true)

	// Decline happy path + non-owner rejection.
	t.Run("decline enforces ownership and returns declined status", func(t *testing.T) {
		reqMeta, waitCh, err := mgr.CreateRequest(context.Background(), agents.CreateSecretRequestParams{
			ThreadID:    "thread789",
			RunID:       "run789",
			OwnerUserID: "user_alice",
			Title:       "Slack Webhook",
			SecretName:  "SLACK_WEBHOOK",
			TTL:         5 * time.Second,
		})
		require.NoError(t, err)

		// Non-owner decline -> 403.
		cBob := makeSecretRequestTestContext(t, "user_bob")
		wBob := httptest.NewRecorder()
		rBob := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/decline", nil)
		rBob.TLS = &tls.ConnectionState{}
		rBob = mux.SetURLVars(rBob, map[string]string{"request_id": reqMeta.ID})
		declineHarnessSecretRequestWithDeps(cBob, wBob, rBob, deps)
		require.NotNil(t, cBob.Err)
		assert.Equal(t, http.StatusForbidden, cBob.Err.StatusCode)
		assert.Equal(t, "no-store", wBob.Header().Get("Cache-Control"))

		// Owner decline -> 200 {"status":"declined"}.
		cAlice := makeSecretRequestTestContext(t, "user_alice")
		wAlice := httptest.NewRecorder()
		rAlice := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/decline", nil)
		rAlice.TLS = &tls.ConnectionState{}
		rAlice = mux.SetURLVars(rAlice, map[string]string{"request_id": reqMeta.ID})
		declineHarnessSecretRequestWithDeps(cAlice, wAlice, rAlice, deps)
		require.Nil(t, cAlice.Err)
		assert.Equal(t, http.StatusOK, wAlice.Code)
		assert.Equal(t, "no-store", wAlice.Header().Get("Cache-Control"))

		var resp map[string]string
		require.NoError(t, json.Unmarshal(wAlice.Body.Bytes(), &resp))
		assert.Equal(t, map[string]string{"status": "declined"}, resp)

		outcome := <-waitCh
		assert.Equal(t, agents.SecretRequestStateDeclined, outcome.Status)
	})

	// Expired request returns 410 Gone.
	t.Run("expired request submit returns 410 Gone", func(t *testing.T) {
		reqMeta, waitCh, err := mgr.CreateRequest(context.Background(), agents.CreateSecretRequestParams{
			ThreadID:    "thread_exp",
			RunID:       "run_exp",
			OwnerUserID: "user_alice",
			Title:       "Expired Key",
			SecretName:  "EXPIRED_KEY",
		})
		require.NoError(t, err)

		outcome := <-waitCh
		assert.Equal(t, agents.SecretRequestStateExpired, outcome.Status)

		c := makeSecretRequestTestContext(t, "user_alice")
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v4/harness/secret-requests/"+reqMeta.ID+"/submit", strings.NewReader(`{"value":"late"}`))
		r.TLS = &tls.ConnectionState{}
		r = mux.SetURLVars(r, map[string]string{"request_id": reqMeta.ID})

		submitHarnessSecretRequestWithDeps(c, w, r, deps)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusGone, c.Err.StatusCode)
		assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	})
}
