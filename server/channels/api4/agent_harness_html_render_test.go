// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
)

func newHTMLArtifactTestRouter(th *TestHelper) *mux.Router {
	root := mux.NewRouter()
	harnessRouter := root.PathPrefix("/api/v4/harness").Subrouter()
	testAPI := &API{
		srv: th.Server,
		BaseRoutes: &Routes{
			Root:    root,
			Harness: harnessRouter,
		},
	}
	testAPI.RegisterHarnessHTMLRenderRoutes()
	return root
}

func doHTMLArtifactRequest(router http.Handler, path, authToken string, useCookie bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if authToken != "" {
		if useCookie {
			req.AddCookie(&http.Cookie{Name: model.SessionCookieToken, Value: authToken})
		} else {
			req.Header.Set("Authorization", "Bearer "+authToken)
		}
	}
	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)
	return rr
}

func TestHTMLArtifactEndpointSecurityHeadersDownloadAndAccessControl(t *testing.T) {
	th := Setup(t).InitBasic(t)
	th.LoginBasic(t)

	router := newHTMLArtifactTestRouter(th)

	mcpSrv := th.App.AgentHarnessMCP()
	require.NotNil(t, mcpSrv)

	owner := th.BasicUser
	privateChan := th.CreatePrivateChannel(t)

	// Persist an artifact owned by BasicUser inside privateChan via authoritative Store
	privateArtifact, err := mcpSrv.SaveHTMLArtifact(th.Context, &agents.HTMLArtifact{
		ThreadID:    model.NewId(),
		RunID:       model.NewId(),
		OwnerUserID: owner.Id,
		ChannelID:   privateChan.Id,
		Title:       `../Q3: "Executive" / KPI <Report>`,
		HTML:        `<section><h1>Q3 KPIs</h1><p>Net retention 124%</p></section>`,
	})
	require.NoError(t, err)

	// Confirm the artifact was persisted in SQL Store (multi-node / restart durability)
	dbArtifact, dbErr := th.App.Srv().Store().AgentHarness().GetHTMLArtifact(th.Context, privateArtifact.ID)
	require.NoError(t, dbErr)
	assert.Equal(t, privateArtifact.ID, dbArtifact.Id)
	assert.Equal(t, privateChan.Id, dbArtifact.ChannelId)

	// Persist an owner-only artifact (no channel)
	ownerOnlyArtifact, err := mcpSrv.SaveHTMLArtifact(th.Context, &agents.HTMLArtifact{
		ThreadID:    model.NewId(),
		RunID:       model.NewId(),
		OwnerUserID: owner.Id,
		Title:       "Private Scratchpad",
		HTML:        `<p>Owner only notes</p>`,
	})
	require.NoError(t, err)

	// 1. Unauthenticated request -> 401 Unauthorized (fail-closed)
	rr := doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, "", false)
	assert.Equal(t, http.StatusUnauthorized, rr.Code)

	// 2. Harness disabled by default -> 404 Not Found even when authenticated
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, th.Client.AuthToken, false)
	assert.Equal(t, http.StatusNotFound, rr.Code)

	// Enable harness at runtime
	th.App.UpdateConfig(func(cfg *model.Config) {
		cfg.HarnessSettings.Enable = new(true)
	})

	// 3. Missing artifact -> 404 Not Found
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/nonexistent123", th.Client.AuthToken, false)
	assert.Equal(t, http.StatusNotFound, rr.Code)

	// 4. Owner fetches via session cookie (as browser <iframe src=...> does) with dark theme
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID+"?theme=dark", th.Client.AuthToken, true)
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	assert.Equal(t, "text/html; charset=utf-8", rr.Header().Get("Content-Type"))
	assert.Equal(t, agents.HTMLArtifactResponseCSP, rr.Header().Get("Content-Security-Policy"))
	assert.NotContains(t, rr.Header().Get("Content-Security-Policy"), "allow-scripts")
	assert.NotContains(t, rr.Header().Get("Content-Security-Policy"), "script-src")
	assert.NotContains(t, rr.Header().Get("Content-Security-Policy"), "blob:")
	assert.Contains(t, rr.Header().Get("Content-Security-Policy"), "sandbox;")
	assert.Contains(t, rr.Header().Get("Content-Security-Policy"), "form-action 'none'")
	assert.Contains(t, rr.Header().Get("Content-Security-Policy"), "base-uri 'none'")
	assert.Contains(t, rr.Header().Get("Content-Security-Policy"), "frame-ancestors 'self'")
	assert.Equal(t, "nosniff", rr.Header().Get("X-Content-Type-Options"))
	assert.Equal(t, "private, no-store", rr.Header().Get("Cache-Control"))
	assert.Equal(t, "SAMEORIGIN", rr.Header().Get("X-Frame-Options"))
	assert.Equal(t, "no-referrer", rr.Header().Get("Referrer-Policy"))
	assert.Empty(t, rr.Header().Get("Content-Disposition"))
	body := rr.Body.String()
	assert.Contains(t, body, `http-equiv="Content-Security-Policy"`)
	assert.Contains(t, body, `--bm-bg:#161922`)
	assert.Contains(t, body, `Net retention 124%`)
	assert.NotContains(t, strings.ToLower(body), `<script`)
	assert.NotContains(t, body, `bm-html-height`)

	// 5. ?download=1 adds sanitized attachment Content-Disposition header
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID+"?theme=light&download=1", th.Client.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, agents.HTMLArtifactResponseCSP, rr.Header().Get("Content-Security-Policy"))
	assert.Equal(t, "nosniff", rr.Header().Get("X-Content-Type-Options"))
	assert.Equal(t, "private, no-store", rr.Header().Get("Cache-Control"))
	disp := rr.Header().Get("Content-Disposition")
	assert.Equal(t, `attachment; filename="Q3-Executive-KPI-Report.html"`, disp)
	assert.Contains(t, rr.Body.String(), `--bm-bg:#ffffff`)

	// 6. Non-member user (BasicUser2 before joining private channel) -> 403 Forbidden
	clientB := th.CreateClient()
	th.LoginBasic2WithClient(t, clientB)

	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, clientB.AuthToken, false)
	assert.Equal(t, http.StatusForbidden, rr.Code, "non-member of private channel must be denied")

	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+ownerOnlyArtifact.ID, clientB.AuthToken, false)
	assert.Equal(t, http.StatusForbidden, rr.Code, "non-owner of channel-less artifact must be denied")

	// 7. System Admin who is NOT a member of privateChan -> 403 Forbidden (CanOwnerReadChannel fail-closed)
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, th.SystemAdminClient.AuthToken, false)
	assert.Equal(t, http.StatusForbidden, rr.Code, "non-member system admin must not bypass private channel isolation")

	// 8. Once BasicUser2 is added to privateChan -> 200 OK
	th.AddUserToChannel(t, th.BasicUser2, privateChan)
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, clientB.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	assert.Contains(t, rr.Body.String(), `Q3 KPIs`)

	// BasicUser2 still cannot access owner-only artifact without channel
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+ownerOnlyArtifact.ID, clientB.AuthToken, false)
	assert.Equal(t, http.StatusForbidden, rr.Code)

	// 9. P1 Finding 1 regression: creator (BasicUser) removed from privateChan -> 403 Forbidden!
	th.RemoveUserFromChannel(t, th.BasicUser, privateChan)
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, th.Client.AuthToken, false)
	assert.Equal(t, http.StatusForbidden, rr.Code, "creator removed from private channel must receive 403 Forbidden")

	// BasicUser2 (still a member of privateChan) continues to have access -> 200 OK
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, clientB.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code)

	// Creator still accesses their channel-less artifact -> 200 OK
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+ownerOnlyArtifact.ID, th.Client.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code)
	assert.Contains(t, rr.Body.String(), `Owner only notes`)

	// 10. P1 Finding 3 regression: wiping local in-memory MCPServer cache (simulating restart / HA node B)
	// still serves persisted artifacts from SQL Store!
	mcpSrv.SetHTMLArtifacts(nil)
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+privateArtifact.ID, clientB.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code, "persisted artifact must remain readable after clearing in-memory cache")
	assert.Contains(t, rr.Body.String(), `Q3 KPIs`)

	// 11. P1 Finding 2 defense-in-depth: even if a legacy DB row contains <script> or external links,
	// serving the artifact sanitizes them out before writing the response.
	legacyID := model.NewId()
	_, err = th.App.Srv().Store().AgentHarness().SaveHTMLArtifact(th.Context, &model.AgentHTMLArtifact{
		Id:          legacyID,
		OwnerUserId: owner.Id,
		Title:       "Legacy Artifact",
		HTML:        `<div><script>window.location="https://evil.test"</script><a href="https://evil.test/steal" onclick="x()">Steal</a><p>Safe Content</p></div>`,
	})
	require.NoError(t, err)
	rr = doHTMLArtifactRequest(router, "/api/v4/harness/artifacts/"+legacyID, th.Client.AuthToken, false)
	require.Equal(t, http.StatusOK, rr.Code)
	legacyBody := rr.Body.String()
	assert.Contains(t, legacyBody, "Safe Content")
	assert.NotContains(t, strings.ToLower(legacyBody), "<script")
	assert.NotContains(t, legacyBody, "https://evil.test")
	assert.NotContains(t, legacyBody, "onclick")
}

func TestHTMLArtifactDownloadFilenameSanitization(t *testing.T) {
	assert.Equal(t, "Q3-KPI-Dashboard.html", sanitizeHTMLArtifactDownloadFilename("  Q3 KPI Dashboard  "))
	assert.Equal(t, "deliverable.html", sanitizeHTMLArtifactDownloadFilename("///...   "))
	assert.Equal(t, "report.html", sanitizeHTMLArtifactDownloadFilename("report.html"))
	assert.Equal(t, "etc-passwd.html", sanitizeHTMLArtifactDownloadFilename("../../etc/passwd\r\n"))
}
