// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode"

	"github.com/gorilla/mux"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

// RegisterHarnessHTMLRenderRoutes mounts the declarative HTML deliverable route under /api/v4/harness.
// Wire into InitAgentHarness() in api4/agent_harness.go with: api.RegisterHarnessHTMLRenderRoutes()
func (api *API) RegisterHarnessHTMLRenderRoutes() {
	api.BaseRoutes.Harness.Handle(
		"/artifacts/{artifact_id:[A-Za-z0-9_-]+}",
		api.APISessionRequiredTrustRequester(getHarnessHTMLArtifact),
	).Methods(http.MethodGet)
}

func sanitizeHTMLArtifactDownloadFilename(rawTitle string) string {
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		switch r {
		case '/', '\\', ':', '*', '?', '"', '<', '>', '|':
			return ' '
		default:
			return r
		}
	}, strings.TrimSpace(rawTitle))

	cleaned = strings.Join(strings.Fields(cleaned), "-")
	cleaned = strings.Trim(cleaned, ".-_ ")
	if runes := []rune(cleaned); len(runes) > 100 {
		cleaned = strings.Trim(string(runes[:100]), ".-_ ")
	}
	if cleaned == "" {
		cleaned = "deliverable"
	}
	if !strings.HasSuffix(strings.ToLower(cleaned), ".html") {
		cleaned += ".html"
	}
	return cleaned
}

func isDownloadRequest(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func getHarnessHTMLArtifact(c *Context, w http.ResponseWriter, r *http.Request) {
	const where = "Api4.getHarnessHTMLArtifact"
	if !requireHarnessServerEnabled(c) {
		return
	}

	userID := strings.TrimSpace(c.AppContext.Session().UserId)
	if userID == "" {
		c.Err = model.NewAppError(where, "api.context.session_expired.app_error", nil, "", http.StatusUnauthorized)
		return
	}

	artifactID := strings.TrimSpace(mux.Vars(r)["artifact_id"])
	if artifactID == "" {
		c.Err = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "missing artifact_id", http.StatusBadRequest)
		return
	}

	var persistentStore store.AgentHarnessStore
	if c.App.Srv() != nil && c.App.Srv().Store() != nil {
		persistentStore = c.App.Srv().Store().AgentHarness()
	}
	var fallbackStore *agents.HTMLArtifactStore
	if persistentStore == nil {
		if mcpSrv := c.App.AgentHarnessMCP(); mcpSrv != nil {
			fallbackStore = mcpSrv.HTMLArtifacts()
		}
	}
	if persistentStore == nil && fallbackStore == nil {
		c.Err = model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "html artifact store unavailable", http.StatusServiceUnavailable)
		return
	}

	canReadChannel := func(channelID string) bool {
		if strings.TrimSpace(channelID) == "" {
			return false
		}
		ch, chErr := c.App.GetChannel(c.AppContext, channelID)
		if chErr != nil || ch == nil {
			return false
		}
		return c.App.CanOwnerReadChannel(c.AppContext, userID, ch)
	}

	artifact, err := agents.GetHTMLArtifactForUser(c.AppContext, persistentStore, fallbackStore, artifactID, userID, canReadChannel)
	if err != nil {
		switch {
		case errors.Is(err, agents.ErrHTMLArtifactNotFound):
			c.Err = model.NewAppError(where, "api.agent_harness.not_found.app_error", nil, "", http.StatusNotFound)
		case errors.Is(err, agents.ErrHTMLArtifactForbidden):
			c.Err = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		default:
			c.Err = model.NewAppError(where, "api.agent_harness.internal.app_error", nil, "", http.StatusInternalServerError).Wrap(err)
		}
		return
	}

	theme := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("theme")))
	if theme != "dark" {
		theme = "light"
	}
	doc := agents.BuildSandboxedHTMLDocument(artifact, theme)

	w.Header().Del("Expires")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", agents.HTMLArtifactResponseCSP)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Vary", "Cookie, Authorization")

	if isDownloadRequest(r.URL.Query().Get("download")) {
		safeName := sanitizeHTMLArtifactDownloadFilename(artifact.Title)
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, safeName))
	}

	w.WriteHeader(http.StatusOK)
	if _, writeErr := w.Write([]byte(doc)); writeErr != nil {
		c.Logger.Warn("Failed to write HTML artifact response",
			mlog.String("artifact_id", artifact.ID),
			mlog.Err(writeErr),
		)
	}
}
