// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app"
	"github.com/mattermost/mattermost/server/v8/channels/app/agents"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func (api *API) InitAgentHarness() {
	// Runner WSS endpoint: authenticated via Authorization: Bearer <runner_token>, NOT user session cookies.
	api.BaseRoutes.Harness.HandleFunc("/runner/ws", api.connectHarnessRunnerWS).Methods(http.MethodGet)

	// Per-run scoped-token endpoints (authenticated via Authorization: Bearer bmrt_..., NOT user session cookies).
	api.BaseRoutes.Harness.HandleFunc("/runs/{run_id:[A-Za-z0-9]+}/attachments/{file_id:[A-Za-z0-9]+}", api.downloadHarnessRunAttachment).Methods(http.MethodGet)
	api.BaseRoutes.Harness.HandleFunc("/runs/{run_id:[A-Za-z0-9]+}/attachments", api.uploadHarnessRunAttachment).Methods(http.MethodPost)
	api.BaseRoutes.Harness.HandleFunc("/mcp", api.handleHarnessMCP).Methods(http.MethodPost)

	// Environment & Providers
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(getHarnessEnvironment)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(updateHarnessEnvironment)).Methods(http.MethodPut)
	api.BaseRoutes.Harness.Handle("/environment", api.APISessionRequired(deleteHarnessEnvironment)).Methods(http.MethodDelete)
	api.BaseRoutes.Harness.Handle("/environment/token/rotate", api.APISessionRequired(rotateHarnessEnvironmentToken)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/secrets", api.APISessionRequired(getHarnessEnvironmentSecrets)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment/secrets", api.APISessionRequired(syncHarnessEnvironmentSecrets)).Methods(http.MethodPut)
	api.BaseRoutes.Harness.Handle("/environment/wake", api.APISessionRequired(wakeHarnessEnvironment)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/suspend", api.APISessionRequired(suspendHarnessEnvironment)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/providers", api.APISessionRequired(listHarnessProviders)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment/providers/probe", api.APISessionRequired(probeHarnessProviders)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/providers/{provider_id:[A-Za-z0-9]+}/auth/start", api.APISessionRequired(startHarnessProviderAuth)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/providers/{provider_id:[A-Za-z0-9]+}/auth/active", api.APISessionRequired(getActiveHarnessProviderAuth)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment/providers/{provider_id:[A-Za-z0-9]+}/auth/attempts/{attempt_id:[A-Za-z0-9_]+}", api.APISessionRequired(getHarnessProviderAuthAttempt)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/environment/providers/{provider_id:[A-Za-z0-9]+}/auth/attempts/{attempt_id:[A-Za-z0-9_]+}/submit", api.APISessionRequired(submitHarnessProviderAuthCallback)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/environment/providers/{provider_id:[A-Za-z0-9]+}/auth/attempts/{attempt_id:[A-Za-z0-9_]+}/cancel", api.APISessionRequired(cancelHarnessProviderAuthAttempt)).Methods(http.MethodPost)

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
	api.BaseRoutes.Harness.Handle("/runs/{run_id:[A-Za-z0-9]+}/stream", api.APISessionRequired(getHarnessRunStreamSnapshot)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/requests/{request_id:[A-Za-z0-9]+}/respond", api.APISessionRequired(respondHarnessRuntimeRequest)).Methods(http.MethodPost)

	// Interactive HTML Deliverables (A3) & Zero-Leak Secret Requests (A4)
	api.RegisterHarnessHTMLRenderRoutes()
	api.registerHarnessSecretRequestRoutes()

	// Schedules
	api.BaseRoutes.Harness.Handle("/schedules", api.APISessionRequired(listHarnessSchedules)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/schedules", api.APISessionRequired(createHarnessSchedule)).Methods(http.MethodPost)
	api.BaseRoutes.Harness.Handle("/schedules/{schedule_id:[A-Za-z0-9]+}", api.APISessionRequired(updateHarnessSchedule)).Methods(http.MethodPatch)
	api.BaseRoutes.Harness.Handle("/schedules/{schedule_id:[A-Za-z0-9]+}", api.APISessionRequired(deleteHarnessSchedule)).Methods(http.MethodDelete)
	api.BaseRoutes.Harness.Handle("/schedules/{schedule_id:[A-Za-z0-9]+}/run", api.APISessionRequired(runHarnessScheduleNow)).Methods(http.MethodPost)

	// System Admin per-user AI Agents access management
	api.BaseRoutes.Harness.Handle("/admin/users/access", api.APISessionRequired(listAdminUsersHarnessAccess)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/admin/users/{user_id:[A-Za-z0-9]+}/access", api.APISessionRequired(getAdminUserHarnessAccess)).Methods(http.MethodGet)
	api.BaseRoutes.Harness.Handle("/admin/users/{user_id:[A-Za-z0-9]+}/access", api.APISessionRequired(setAdminUserHarnessAccess)).Methods(http.MethodPut)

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
		agents.WriteLocalizedAppError(w, r, "connectHarnessRunnerWS", "api.agent_harness.disabled.app_error", http.StatusNotFound)
		return
	}
	orch := api.srv.Channels().AgentHarness()
	if orch == nil {
		agents.WriteLocalizedAppError(w, r, "connectHarnessRunnerWS", "api.agent_harness.internal.app_error", http.StatusServiceUnavailable)
		return
	}
	orch.Gateway().ServeRunnerWS(w, r)
}

const defaultMaxHarnessAttachmentBytes int64 = 50 * 1024 * 1024 // 50 MiB

func sanitizeHarnessAttachmentFilename(raw string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	base := filepath.Base(normalized)
	base = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '"' {
			return -1
		}
		return r
	}, base)
	base = strings.TrimSpace(base)
	if base == "" || base == "." || base == ".." || base == "/" {
		return "attachment.bin"
	}
	return base
}

func (api *API) authenticateScopedRunRequest(w http.ResponseWriter, r *http.Request, where, requiredScope string) (*agents.VerifiedRunToken, request.CTX, *app.App, *agents.Orchestrator) {
	if !model.SafeDereference(api.srv.Config().HarnessSettings.Enable) {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.disabled.app_error", http.StatusNotFound)
		return nil, nil, nil, nil
	}
	orch := api.srv.Channels().AgentHarness()
	if orch == nil {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", http.StatusServiceUnavailable)
		return nil, nil, nil, nil
	}

	rawToken := agents.ExtractBearerToken(r.Header.Get("Authorization"))
	if rawToken == "" {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.scoped_token.missing.app_error", http.StatusUnauthorized)
		return nil, nil, nil, nil
	}

	rctx := request.EmptyContext(api.srv.Log()).WithContext(r.Context())
	verified, err := orch.VerifyScopedRunToken(rctx, rawToken, requiredScope)
	if err != nil {
		switch {
		case errors.Is(err, agents.ErrScopedTokenInvalid), errors.Is(err, agents.ErrScopedTokenExpired), errors.Is(err, agents.ErrScopedTokenRevoked):
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.scoped_token.invalid.app_error", http.StatusUnauthorized)
		case errors.Is(err, agents.ErrScopedTokenScope), errors.Is(err, agents.ErrScopedTokenMismatch):
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.scoped_token.forbidden.app_error", http.StatusForbidden)
		default:
			api.srv.Log().Error("Failed to verify scoped run token", mlog.Err(err))
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		}
		return nil, nil, nil, nil
	}

	a := app.New(app.ServerConnector(api.srv.Channels()))
	if !a.IsUserAgentHarnessEnabled(rctx, verified.Claims.OwnerUserID) {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.user_access_disabled.app_error", http.StatusForbidden)
		return nil, nil, nil, nil
	}
	return verified, rctx, a, orch
}

func (api *API) downloadHarnessRunAttachment(w http.ResponseWriter, r *http.Request) {
	const where = "Api4.downloadHarnessRunAttachment"
	verified, rctx, a, _ := api.authenticateScopedRunRequest(w, r, where, agents.ScopeAttachmentsRead)
	if verified == nil {
		return
	}

	vars := mux.Vars(r)
	runID := vars["run_id"]
	fileID := vars["file_id"]

	auditRec := a.MakeAuditRecord(rctx, model.AuditEventGetFile, model.AuditStatusFail)
	auditRec.Actor.UserId = verified.Claims.OwnerUserID
	auditRec.Actor.IpAddress = r.RemoteAddr
	auditRec.Meta[model.AuditKeyAPIPath] = r.URL.Path
	model.AddEventParameterToAuditRec(auditRec, "channel_id", verified.Claims.ChannelID)
	model.AddEventParameterToAuditRec(auditRec, "run_id", runID)
	model.AddEventParameterToAuditRec(auditRec, "thread_id", verified.Claims.ThreadID)
	model.AddEventParameterToAuditRec(auditRec, "file_id", fileID)
	model.AddEventParameterToAuditRec(auditRec, "via", "agent_harness_download")
	var auditErr *model.AppError
	defer func() {
		if auditErr != nil {
			a.LogAuditRec(rctx, auditRec, auditErr)
		} else {
			a.LogAuditRec(rctx, auditRec, nil)
		}
	}()

	if !model.SafeDereference(a.Config().FileSettings.EnableFileAttachments) {
		auditErr = model.NewAppError(where, "api.file.attachments.disabled.app_error", nil, "", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.file.attachments.disabled.app_error", http.StatusForbidden)
		return
	}

	if verified.Claims.RunID != runID || !verified.Claims.AllowsFileID(fileID) {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "file not allowed for run", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}

	fi, appErr := a.GetFileInfo(rctx, fileID)
	if appErr != nil {
		status := appErr.StatusCode
		if status == 0 {
			status = http.StatusInternalServerError
		}
		id := "api.agent_harness.internal.app_error"
		if status == http.StatusNotFound {
			id = "api.agent_harness.not_found.app_error"
		}
		auditErr = appErr
		agents.WriteLocalizedAppError(w, r, where, id, status)
		return
	}
	if fi == nil || fi.DeleteAt != 0 {
		auditErr = model.NewAppError(where, "api.agent_harness.not_found.app_error", nil, "", http.StatusNotFound)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.not_found.app_error", http.StatusNotFound)
		return
	}
	model.AddEventParameterAuditableToAuditRec(auditRec, "file", fi)

	// Verify file belongs to the run's channel/post AND owner_user_id has full channel read-content permission.
	effectiveChannelID := fi.ChannelId
	if fi.PostId != "" {
		post, pErr := a.GetSinglePost(rctx, fi.PostId, false)
		if pErr != nil || post == nil || post.DeleteAt != 0 {
			auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "post missing or deleted", http.StatusForbidden)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
			return
		}
		effectiveChannelID = post.ChannelId
	}
	if effectiveChannelID != "" && effectiveChannelID != verified.Claims.ChannelID {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "channel mismatch", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}
	if effectiveChannelID == "" {
		if fi.CreatorId != verified.Claims.OwnerUserID {
			auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "orphan file creator mismatch", http.StatusForbidden)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
			return
		}
		effectiveChannelID = verified.Claims.ChannelID
	}

	ch, chErr := a.GetChannel(rctx, effectiveChannelID)
	if chErr != nil || ch == nil || !a.CanOwnerReadChannel(rctx, verified.Claims.OwnerUserID, ch) {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "owner cannot read channel", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}

	owner, ownerErr := a.GetUser(rctx, verified.Claims.OwnerUserID)
	if ownerErr != nil || owner == nil || owner.DeleteAt != 0 {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "owner unavailable or deactivated", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}
	if !a.HasPermissionToChannelAction(rctx, owner.Id, owner.Roles, effectiveChannelID, model.AccessControlPolicyActionDownloadFileAttachment) {
		auditErr = model.NewAppError(where, "api.file.get_file.abac_denied.app_error", nil, "", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.file.get_file.abac_denied.app_error", http.StatusForbidden)
		return
	}
	if rejectionReason := a.RunFileWillBeDownloadedHook(rctx, fi, owner.Id, r.Header.Get(model.ConnectionId), model.FileDownloadTypeFile); rejectionReason != "" {
		w.Header().Set(model.HeaderRejectReason, rejectionReason)
		auditErr = model.NewAppError(where, "api.file.get_file.rejected_by_plugin", map[string]any{"Reason": rejectionReason}, "", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.file.get_file.rejected_by_plugin", http.StatusForbidden)
		return
	}

	reader, appErr := a.FileReader(fi.Path)
	if appErr != nil {
		auditErr = appErr
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		return
	}
	defer reader.Close()

	contentType := strings.TrimSpace(fi.MimeType)
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	safeName := sanitizeHarnessAttachmentFilename(fi.Name)
	disposition := mime.FormatMediaType("attachment", map[string]string{"filename": safeName})
	if disposition == "" {
		disposition = `attachment; filename="attachment.bin"`
	}

	auditRec.Success()

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", disposition)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if _, copyErr := io.Copy(w, reader); copyErr != nil {
		api.srv.Log().Warn("Failed while streaming harness run attachment",
			mlog.String("run_id", runID),
			mlog.String("file_id", fileID),
			mlog.Err(copyErr),
		)
	}
}

func (api *API) uploadHarnessRunAttachment(w http.ResponseWriter, r *http.Request) {
	const where = "Api4.uploadHarnessRunAttachment"
	verified, rctx, a, orch := api.authenticateScopedRunRequest(w, r, where, agents.ScopeAttachmentsWrite)
	if verified == nil {
		return
	}

	runID := mux.Vars(r)["run_id"]
	if verified.Claims.RunID != runID {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}

	auditRec := a.MakeAuditRecord(rctx, model.AuditEventUploadFileSimple, model.AuditStatusFail)
	auditRec.Actor.UserId = verified.Claims.OwnerUserID
	auditRec.Actor.IpAddress = r.RemoteAddr
	auditRec.Meta[model.AuditKeyAPIPath] = r.URL.Path
	model.AddEventParameterToAuditRec(auditRec, "channel_id", verified.Claims.ChannelID)
	model.AddEventParameterToAuditRec(auditRec, "run_id", runID)
	model.AddEventParameterToAuditRec(auditRec, "thread_id", verified.Claims.ThreadID)
	model.AddEventParameterToAuditRec(auditRec, "bot_user_id", verified.Thread.BotUserId)
	var auditErr *model.AppError
	defer func() {
		if auditErr != nil {
			a.LogAuditRec(rctx, auditRec, auditErr)
		} else {
			a.LogAuditRec(rctx, auditRec, nil)
		}
	}()

	if !model.SafeDereference(a.Config().FileSettings.EnableFileAttachments) {
		auditErr = model.NewAppError(where, "api.file.attachments.disabled.app_error", nil, "", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.file.attachments.disabled.app_error", http.StatusForbidden)
		return
	}

	ch, chErr := a.GetChannel(rctx, verified.Claims.ChannelID)
	if chErr != nil || ch == nil {
		status := http.StatusNotFound
		id := "api.agent_harness.not_found.app_error"
		if chErr != nil && chErr.StatusCode != http.StatusNotFound {
			status = chErr.StatusCode
			id = "api.agent_harness.internal.app_error"
		}
		if chErr != nil {
			auditErr = chErr
		} else {
			auditErr = model.NewAppError(where, id, nil, "", status)
		}
		agents.WriteLocalizedAppError(w, r, where, id, status)
		return
	}
	if ch.DeleteAt != 0 {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "channel is archived", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}

	restrictDM, rdmErr := a.CheckIfChannelIsRestrictedDM(rctx, ch)
	if rdmErr != nil {
		auditErr = rdmErr
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		return
	}
	if restrictDM {
		auditErr = model.NewAppError(where, "api.file.upload_file.restricted_dm.error", nil, "", http.StatusBadRequest)
		agents.WriteLocalizedAppError(w, r, where, "api.file.upload_file.restricted_dm.error", http.StatusBadRequest)
		return
	}

	// Enforce owner PermissionUploadFile + ABAC upload_file_attachment policy + bot PermissionUploadFile.
	if ok, _ := a.HasPermissionToChannel(rctx, verified.Claims.OwnerUserID, ch.Id, model.PermissionUploadFile); !ok {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "owner lacks upload_file permission", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}
	owner, ownerErr := a.GetUser(rctx, verified.Claims.OwnerUserID)
	if ownerErr != nil || owner == nil || owner.DeleteAt != 0 {
		if ownerErr != nil {
			auditErr = ownerErr
		} else {
			auditErr = model.NewAppError(where, "api.agent_harness.scoped_token.invalid.app_error", nil, "owner unavailable or deactivated", http.StatusUnauthorized)
		}
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.scoped_token.invalid.app_error", http.StatusUnauthorized)
		return
	}
	if !a.HasPermissionToChannelAction(rctx, owner.Id, owner.Roles, ch.Id, model.AccessControlPolicyActionUploadFileAttachment) {
		auditErr = model.NewAppError(where, "api.file.upload_file.abac_denied.app_error", nil, "", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.file.upload_file.abac_denied.app_error", http.StatusForbidden)
		return
	}
	if botOK, _ := a.HasPermissionToChannel(rctx, verified.Thread.BotUserId, ch.Id, model.PermissionUploadFile); !botOK {
		auditErr = model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "bot lacks upload_file permission", http.StatusForbidden)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.permission.app_error", http.StatusForbidden)
		return
	}

	maxBytes := defaultMaxHarnessAttachmentBytes
	if cfg := api.srv.Config(); cfg != nil && cfg.FileSettings.MaxFileSize != nil && *cfg.FileSettings.MaxFileSize > 0 && *cfg.FileSettings.MaxFileSize < maxBytes {
		maxBytes = *cfg.FileSettings.MaxFileSize
	}

	var (
		fileBytes []byte
		filename  string
	)

	ct := r.Header.Get("Content-Type")
	mediaType, _, _ := mime.ParseMediaType(ct)
	if strings.EqualFold(mediaType, "multipart/form-data") {
		const multipartOverhead int64 = 1 << 20
		r.Body = http.MaxBytesReader(w, r.Body, maxBytes+multipartOverhead)
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				auditErr = model.NewAppError(where, "api.agent_harness.attachment.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
				agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
				return
			}
			auditErr = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, err.Error(), http.StatusBadRequest)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.invalid_input.app_error", http.StatusBadRequest)
			return
		}
		defer func() {
			if r.MultipartForm != nil {
				_ = r.MultipartForm.RemoveAll()
			}
		}()

		mpFile, header, err := r.FormFile("file")
		if err != nil {
			auditErr = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, err.Error(), http.StatusBadRequest)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.invalid_input.app_error", http.StatusBadRequest)
			return
		}
		defer mpFile.Close()

		if header != nil && header.Size > maxBytes {
			auditErr = model.NewAppError(where, "api.agent_harness.attachment.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
			return
		}

		limited, readErr := io.ReadAll(io.LimitReader(mpFile, maxBytes+1))
		if readErr != nil {
			auditErr = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, readErr.Error(), http.StatusBadRequest)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.invalid_input.app_error", http.StatusBadRequest)
			return
		}
		if int64(len(limited)) > maxBytes {
			auditErr = model.NewAppError(where, "api.agent_harness.attachment.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
			return
		}

		filename = r.FormValue("filename")
		if strings.TrimSpace(filename) == "" && header != nil {
			filename = header.Filename
		}
		fileBytes = limited
	} else {
		r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
		data, err := io.ReadAll(r.Body)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				auditErr = model.NewAppError(where, "api.agent_harness.attachment.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
				agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
				return
			}
			auditErr = model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, err.Error(), http.StatusBadRequest)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.invalid_input.app_error", http.StatusBadRequest)
			return
		}
		if int64(len(data)) > maxBytes {
			auditErr = model.NewAppError(where, "api.agent_harness.attachment.too_large.app_error", nil, "", http.StatusRequestEntityTooLarge)
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
			return
		}
		filename = r.Header.Get("X-Bettermost-Filename")
		fileBytes = data
	}

	releaseQuota, quotaOK := orch.ReserveAttachmentUploadQuota(runID, int64(len(fileBytes)))
	if !quotaOK {
		auditErr = model.NewAppError(where, "api.agent_harness.attachment.quota_exceeded.app_error", nil, "", http.StatusTooManyRequests)
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.quota_exceeded.app_error", http.StatusTooManyRequests)
		return
	}

	safeName := sanitizeHarnessAttachmentFilename(filename)
	fi, appErr := a.UploadFileX(
		rctx,
		verified.Claims.ChannelID,
		safeName,
		bytes.NewReader(fileBytes),
		app.UploadFileSetUserId(verified.Thread.BotUserId),
		app.UploadFileSetTimestamp(time.Now()),
	)
	if appErr != nil {
		releaseQuota()
		auditErr = appErr
		status := appErr.StatusCode
		if status == http.StatusRequestEntityTooLarge {
			agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.attachment.too_large.app_error", http.StatusRequestEntityTooLarge)
			return
		}
		if status == 0 {
			status = http.StatusInternalServerError
		}
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", status)
		return
	}

	model.AddEventParameterToAuditRec(auditRec, "file_id", fi.Id)
	model.AddEventParameterToAuditRec(auditRec, "size", fi.Size)
	auditRec.Success()

	respBody, err := json.Marshal(map[string]any{
		"file_id":   fi.Id,
		"name":      fi.Name,
		"mime_type": fi.MimeType,
		"size":      fi.Size,
	})
	if err != nil {
		agents.WriteLocalizedAppError(w, r, where, "api.agent_harness.internal.app_error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(respBody)
}

func (api *API) handleHarnessMCP(w http.ResponseWriter, r *http.Request) {
	if !model.SafeDereference(api.srv.Config().HarnessSettings.Enable) {
		agents.WriteLocalizedAppError(w, r, "handleHarnessMCP", "api.agent_harness.disabled.app_error", http.StatusNotFound)
		return
	}
	mcpSrv := api.srv.Channels().AgentHarnessMCP()
	if mcpSrv == nil {
		agents.WriteLocalizedAppError(w, r, "handleHarnessMCP", "api.agent_harness.internal.app_error", http.StatusServiceUnavailable)
		return
	}
	mcpSrv.ServeHTTP(w, r)
}

func requireHarnessServerEnabled(c *Context) bool {
	if !model.SafeDereference(c.App.Config().HarnessSettings.Enable) || c.App.AgentHarness() == nil {
		c.Err = model.NewAppError("AgentHarness", "api.agent_harness.disabled.app_error", nil, "", http.StatusNotFound)
		return false
	}
	return true
}

func requireHarnessEnabled(c *Context) bool {
	if !requireHarnessServerEnabled(c) {
		return false
	}
	if !c.App.IsUserAgentHarnessEnabled(c.AppContext, c.AppContext.Session().UserId) {
		c.Err = model.NewAppError("AgentHarness", "api.agent_harness.user_access_disabled.app_error", nil, "", http.StatusForbidden)
		return false
	}
	return true
}

type adminUserHarnessAccessResponse struct {
	UserID           string `json:"user_id"`
	Access           string `json:"access"`
	AccessMode       string `json:"access_mode"`
	ServerEnabled    bool   `json:"server_enabled"`
	EffectiveEnabled bool   `json:"effective_enabled"`
}

type adminUserHarnessAccessEntry struct {
	UserID           string `json:"user_id"`
	Username         string `json:"username"`
	Email            string `json:"email"`
	FirstName        string `json:"first_name"`
	LastName         string `json:"last_name"`
	Nickname         string `json:"nickname"`
	Access           string `json:"access"`
	EffectiveEnabled bool   `json:"effective_enabled"`
}

type adminUsersHarnessAccessListResponse struct {
	Users         []adminUserHarnessAccessEntry `json:"users"`
	AccessMode    string                        `json:"access_mode"`
	ServerEnabled bool                          `json:"server_enabled"`
	Page          int                           `json:"page"`
	PerPage       int                           `json:"per_page"`
	HasMore       bool                          `json:"has_more"`
}

func matchesAdminHarnessUserSearch(user *model.User, lowerSearch string) bool {
	if lowerSearch == "" {
		return true
	}
	fullName := strings.TrimSpace(user.FirstName + " " + user.LastName)
	return strings.Contains(strings.ToLower(user.Username), lowerSearch) ||
		strings.Contains(strings.ToLower(user.Email), lowerSearch) ||
		strings.Contains(strings.ToLower(user.FirstName), lowerSearch) ||
		strings.Contains(strings.ToLower(user.LastName), lowerSearch) ||
		strings.Contains(strings.ToLower(fullName), lowerSearch) ||
		strings.Contains(strings.ToLower(user.Nickname), lowerSearch)
}

func listAdminUsersHarnessAccess(c *Context, w http.ResponseWriter, r *http.Request) {
	if !c.App.SessionHasPermissionTo(*c.AppContext.Session(), model.PermissionManageSystem) {
		c.SetPermissionError(model.PermissionManageSystem)
		return
	}

	q := r.URL.Query()
	filter := strings.ToLower(strings.TrimSpace(q.Get("filter")))
	if filter == "" {
		filter = "all"
	}
	if filter != "all" && filter != model.UserAgentHarnessAccessEnabled && filter != model.UserAgentHarnessAccessDisabled {
		c.SetInvalidParam("filter")
		return
	}

	search := strings.TrimSpace(q.Get("search"))
	lowerSearch := strings.ToLower(search)

	page := 0
	if rawPage := strings.TrimSpace(q.Get("page")); rawPage != "" {
		if parsed, err := strconv.Atoi(rawPage); err == nil && parsed >= 0 {
			page = parsed
		}
	}
	perPage := 50
	if rawPerPage := strings.TrimSpace(q.Get("per_page")); rawPerPage != "" {
		if parsed, err := strconv.Atoi(rawPerPage); err == nil && parsed > 0 {
			perPage = parsed
		}
	}
	if perPage > 200 {
		perPage = 200
	}

	overrides, appErr := c.App.ListUserAgentHarnessAccessOverrides(c.AppContext)
	if appErr != nil {
		c.Err = appErr
		return
	}

	cfg := c.App.Config()
	serverEnabled := model.SafeDereference(cfg.HarnessSettings.Enable)
	accessMode := model.NormalizeHarnessAccessMode(model.SafeDereference(cfg.HarnessSettings.AccessMode))

	var pageUsers []*model.User
	hasMore := false

	if filter == model.UserAgentHarnessAccessEnabled || filter == model.UserAgentHarnessAccessDisabled {
		matchingIDs := make([]string, 0, len(overrides))
		for uid, ov := range overrides {
			if ov == filter {
				matchingIDs = append(matchingIDs, uid)
			}
		}
		var loaded []*model.User
		if len(matchingIDs) > 0 {
			var loadErr *model.AppError
			loaded, loadErr = c.App.GetUsers(c.AppContext, matchingIDs)
			if loadErr != nil {
				c.Err = loadErr
				return
			}
		}
		filtered := make([]*model.User, 0, len(loaded))
		for _, u := range loaded {
			if u == nil || u.IsBot || u.DeleteAt != 0 {
				continue
			}
			if !matchesAdminHarnessUserSearch(u, lowerSearch) {
				continue
			}
			filtered = append(filtered, u)
		}
		sort.Slice(filtered, func(i, j int) bool {
			li := strings.ToLower(filtered[i].Username)
			lj := strings.ToLower(filtered[j].Username)
			if li != lj {
				return li < lj
			}
			return filtered[i].Id < filtered[j].Id
		})
		start := page * perPage
		if start < len(filtered) {
			end := start + perPage
			if end < len(filtered) {
				hasMore = true
			} else {
				end = len(filtered)
			}
			pageUsers = filtered[start:end]
		}
	} else {
		// Scan active profiles in batches while filtering out bots and applying optional search
		// BEFORE computing page offset and has_more, avoiding bot undercounting and hard caps.
		skip := page * perPage
		need := perPage + 1
		collected := make([]*model.User, 0, need)
		batchSize := perPage
		if batchSize < 100 {
			batchSize = 100
		}
		for rawPage := 0; len(collected) < need; rawPage++ {
			batch, batchErr := c.App.Srv().Store().User().GetAllProfiles(&model.UserGetOptions{
				Page:    rawPage,
				PerPage: batchSize,
				Active:  true,
			})
			if batchErr != nil {
				c.Err = model.NewAppError("listAdminUsersHarnessAccess", "api.agent_harness.internal.app_error", nil, batchErr.Error(), http.StatusInternalServerError)
				return
			}
			for _, u := range batch {
				if u == nil || u.IsBot || u.DeleteAt != 0 {
					continue
				}
				if !matchesAdminHarnessUserSearch(u, lowerSearch) {
					continue
				}
				if skip > 0 {
					skip--
					continue
				}
				collected = append(collected, u)
				if len(collected) >= need {
					break
				}
			}
			if len(batch) < batchSize {
				break
			}
		}
		if len(collected) > perPage {
			hasMore = true
			pageUsers = collected[:perPage]
		} else {
			pageUsers = collected
		}
	}

	entries := make([]adminUserHarnessAccessEntry, 0, len(pageUsers))
	for _, u := range pageUsers {
		override := model.UserAgentHarnessAccessInherit
		if ov, ok := overrides[u.Id]; ok {
			override = ov
		}
		entries = append(entries, adminUserHarnessAccessEntry{
			UserID:           u.Id,
			Username:         u.Username,
			Email:            u.Email,
			FirstName:        u.FirstName,
			LastName:         u.LastName,
			Nickname:         u.Nickname,
			Access:           override,
			EffectiveEnabled: model.ResolveAgentHarnessAccess(cfg, u, override),
		})
	}

	writeJSONResponse(c, w, http.StatusOK, adminUsersHarnessAccessListResponse{
		Users:         entries,
		AccessMode:    accessMode,
		ServerEnabled: serverEnabled,
		Page:          page,
		PerPage:       perPage,
		HasMore:       hasMore,
	})
}

func getAdminUserHarnessAccess(c *Context, w http.ResponseWriter, r *http.Request) {
	if !c.App.SessionHasPermissionTo(*c.AppContext.Session(), model.PermissionManageSystem) {
		c.SetPermissionError(model.PermissionManageSystem)
		return
	}
	userID := strings.TrimSpace(mux.Vars(r)["user_id"])
	if !model.IsValidId(userID) {
		c.SetInvalidParam("user_id")
		return
	}
	user, appErr := c.App.GetUser(c.AppContext, userID)
	if appErr != nil {
		c.Err = appErr
		return
	}
	override, ovErr := c.App.GetUserAgentHarnessAccessOverride(c.AppContext, user.Id)
	if ovErr != nil {
		c.Err = ovErr
		return
	}
	cfg := c.App.Config()
	writeJSONResponse(c, w, http.StatusOK, adminUserHarnessAccessResponse{
		UserID:           user.Id,
		Access:           override,
		AccessMode:       model.NormalizeHarnessAccessMode(model.SafeDereference(cfg.HarnessSettings.AccessMode)),
		ServerEnabled:    model.SafeDereference(cfg.HarnessSettings.Enable),
		EffectiveEnabled: model.ResolveAgentHarnessAccess(cfg, user, override),
	})
}

func setAdminUserHarnessAccess(c *Context, w http.ResponseWriter, r *http.Request) {
	if !c.App.SessionHasPermissionTo(*c.AppContext.Session(), model.PermissionManageSystem) {
		c.SetPermissionError(model.PermissionManageSystem)
		return
	}
	userID := strings.TrimSpace(mux.Vars(r)["user_id"])
	if !model.IsValidId(userID) {
		c.SetInvalidParam("user_id")
		return
	}

	var req struct {
		Access string `json:"access"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		c.SetInvalidParamWithErr("access", err)
		return
	}

	auditRec := c.MakeAuditRecord("setAdminUserHarnessAccess", model.AuditStatusFail)
	auditRec.AddMeta("target_user_id", userID)
	auditRec.AddMeta("access", req.Access)
	defer c.LogAuditRec(auditRec)

	user, normalized, effective, appErr := c.App.SetUserAgentHarnessAccess(c.AppContext, userID, req.Access)
	if appErr != nil {
		c.Err = appErr
		return
	}

	auditRec.Success()
	auditRec.AddMeta("effective_enabled", effective)

	cfg := c.App.Config()
	writeJSONResponse(c, w, http.StatusOK, adminUserHarnessAccessResponse{
		UserID:           user.Id,
		Access:           normalized,
		AccessMode:       model.NormalizeHarnessAccessMode(model.SafeDereference(cfg.HarnessSettings.AccessMode)),
		ServerEnabled:    model.SafeDereference(cfg.HarnessSettings.Enable),
		EffectiveEnabled: effective,
	})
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
	var provErr *agents.ProviderEligibilityError
	if errors.As(err, &provErr) {
		switch provErr.Reason {
		case "auth_error":
			return model.NewAppError(where, "api.agent_harness.provider_auth_error.app_error", nil, provErr.Message, http.StatusConflict)
		case "disabled":
			return model.NewAppError(where, "api.agent_harness.provider_disabled.app_error", nil, provErr.Message, http.StatusConflict)
		case "error":
			return model.NewAppError(where, "api.agent_harness.provider_error.app_error", nil, provErr.Message, http.StatusConflict)
		case "missing":
			return model.NewAppError(where, "api.agent_harness.provider_missing.app_error", nil, provErr.Message, http.StatusConflict)
		case "no_models":
			return model.NewAppError(where, "api.agent_harness.provider_no_models.app_error", nil, provErr.Message, http.StatusConflict)
		case "unauthenticated":
			return model.NewAppError(where, "api.agent_harness.provider_unauthenticated.app_error", nil, provErr.Message, http.StatusConflict)
		case "unavailable":
			return model.NewAppError(where, "api.agent_harness.provider_unavailable.app_error", nil, provErr.Message, http.StatusConflict)
		default:
			return model.NewAppError(where, "api.agent_harness.provider_unknown.app_error", nil, provErr.Message, http.StatusConflict)
		}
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
	case errors.Is(err, agents.ErrPeerUnavailable):
		return model.NewAppError(where, "api.agent_harness.peer_unavailable.app_error", nil, "", http.StatusServiceUnavailable)
	case errors.Is(err, agents.ErrPeerRoutingUnsupported):
		return model.NewAppError(where, "api.agent_harness.peer_routing_unsupported.app_error", nil, "", http.StatusServiceUnavailable)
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
	case errors.Is(err, agents.ErrThreadCwdImmutable):
		return model.NewAppError(where, "api.agent_harness.thread_cwd_immutable.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrInvalidRuntimeStatus), errors.Is(err, agents.ErrInvalidAnswerFiles):
		return model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrSecretsNotSupported):
		return model.NewAppError(where, "api.agent_harness.secrets_not_supported.app_error", nil, "", http.StatusNotImplemented)
	case errors.Is(err, agents.ErrSystemBotCollision):
		return model.NewAppError(where, "api.agent_harness.system_bot_collision.app_error", nil, "", http.StatusInternalServerError)
	case errors.Is(err, agents.ErrInvalidScheduleExpr), errors.Is(err, agents.ErrScheduleIntervalTooShort), errors.Is(err, agents.ErrInvalidScheduleBot):
		return model.NewAppError(where, "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrScheduleLimitReached):
		return model.NewAppError(where, "api.agent_harness.schedule_limit.app_error", nil, "", http.StatusBadRequest)
	case errors.Is(err, agents.ErrScheduleChannelForbidden):
		return model.NewAppError(where, "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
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

// requireThreadForMessage also checks that the owner may still post where the message will appear.
func requireThreadForMessage(c *Context, threadID string) *model.AgentThread {
	thread := requireOwnedThread(c, threadID)
	if thread == nil {
		return nil
	}
	userCreatePostPermissionCheckWithContext(c, thread.ChannelId)
	if c.Err != nil {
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
	auditRec := c.MakeAuditRecord("syncHarnessEnvironmentSecrets", model.AuditStatusFail)
	defer c.LogAuditRec(auditRec)
	// Keys only: values must never reach the audit log.
	setKeys := make([]string, 0, len(body.Set))
	for k := range body.Set {
		setKeys = append(setKeys, k)
	}
	sort.Strings(setKeys)
	auditRec.AddMeta("set_keys", setKeys)
	auditRec.AddMeta("delete_keys", body.Delete)

	keys, err := c.App.AgentHarness().SyncEnvironmentSecrets(c.AppContext, c.AppContext.Session().UserId, body.Set, body.Delete)
	if err != nil {
		c.Err = mapHarnessError("Api4.syncHarnessEnvironmentSecrets", err)
		return
	}
	auditRec.Success()
	writeJSONResponse(c, w, http.StatusOK, map[string]any{"keys": keys})
}

func getHarnessEnvironmentSecrets(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) {
		return
	}
	keys, err := c.App.AgentHarness().ListEnvironmentSecretKeys(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.getHarnessEnvironmentSecrets", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, model.NewAgentEnvironmentSecrets(keys, c.App.Config().HarnessSettings))
}

func wakeHarnessEnvironment(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	hardRecreate, _ := strconv.ParseBool(r.URL.Query().Get("hard_recreate"))
	if !hardRecreate && r.Body != nil {
		var body struct {
			HardRecreate bool `json:"hard_recreate"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err == nil {
			hardRecreate = body.HardRecreate
		}
	}
	env, err := c.App.AgentHarness().WakeEnvironmentWithOptions(c.AppContext, c.AppContext.Session().UserId, hardRecreate)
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
	writeJSONResponse(c, w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

const maxProviderAuthBodyBytes int64 = 16 * 1024

// isHTTPToken reports whether s is a valid RFC 9110 §5.6.2 / RFC 7230 HTTP token (1*tchar).
func isHTTPToken(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if isAlphaNum {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

// parseRFC7239ForwardedProtos parses RFC 7239 §4 Forwarded header values with strict
// HTTP token validation and quoted-string/escape handling. Returns ok=false on malformed syntax.
func parseRFC7239ForwardedProtos(headerVal string) (protos []string, ok bool) {
	splitUnquoted := func(s string, sep byte) ([]string, bool) {
		var parts []string
		start := 0
		inQuotes := false
		escaped := false
		for i := 0; i < len(s); i++ {
			ch := s[i]
			if escaped {
				escaped = false
				continue
			}
			if inQuotes {
				if ch == '\\' {
					escaped = true
				} else if ch == '"' {
					inQuotes = false
				}
				continue
			}
			if ch == '"' {
				inQuotes = true
				continue
			}
			if ch == sep {
				parts = append(parts, s[start:i])
				start = i + 1
			}
		}
		if inQuotes || escaped {
			return nil, false
		}
		parts = append(parts, s[start:])
		return parts, true
	}

	trimOWS := func(s string) string {
		return strings.Trim(s, " \t")
	}

	unquoteRFC7239Value := func(v string) (string, bool) {
		if v == "" {
			return "", false
		}
		if v[0] != '"' {
			if !isHTTPToken(v) {
				return "", false
			}
			return v, true
		}
		if len(v) < 2 || v[len(v)-1] != '"' {
			return "", false
		}
		var b strings.Builder
		escaped := false
		for i := 1; i < len(v)-1; i++ {
			ch := v[i]
			if escaped {
				b.WriteByte(ch)
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				// Unescaped quote before end -> trailing garbage / malformed
				return "", false
			}
			b.WriteByte(ch)
		}
		if escaped {
			return "", false
		}
		return b.String(), true
	}

	elements, valid := splitUnquoted(headerVal, ',')
	if !valid {
		return nil, false
	}
	for _, elem := range elements {
		trimmedElem := trimOWS(elem)
		if trimmedElem == "" {
			continue
		}
		pairs, validPairs := splitUnquoted(trimmedElem, ';')
		if !validPairs {
			return nil, false
		}
		for _, pair := range pairs {
			if pair == "" {
				continue
			}
			eqIdx := strings.IndexByte(pair, '=')
			if eqIdx <= 0 {
				return nil, false
			}
			// RFC 7239 §4: forwarded-pair = token "=" value (no whitespace permitted adjacent to '=')
			key := pair[:eqIdx]
			if !isHTTPToken(key) {
				return nil, false
			}
			val, valOK := unquoteRFC7239Value(pair[eqIdx+1:])
			if !valOK {
				return nil, false
			}
			if strings.EqualFold(key, "proto") {
				protos = append(protos, val)
			}
		}
	}
	return protos, true
}

func isForwardedHTTPS(r *http.Request) bool {
	if r == nil {
		return false
	}
	sawHTTPS := false
	sawNonHTTPS := false

	for _, hdr := range r.Header.Values("X-Forwarded-Proto") {
		for _, rawProto := range strings.Split(hdr, ",") {
			proto := strings.TrimSpace(rawProto)
			if proto == "" {
				continue
			}
			if strings.EqualFold(proto, "https") {
				sawHTTPS = true
			} else {
				sawNonHTTPS = true
			}
		}
	}

	for _, hdr := range r.Header.Values("Forwarded") {
		protos, ok := parseRFC7239ForwardedProtos(hdr)
		if !ok {
			// Fail closed on malformed Forwarded header syntax
			return false
		}
		for _, val := range protos {
			if strings.EqualFold(val, "https") {
				sawHTTPS = true
			} else {
				sawNonHTTPS = true
			}
		}
	}

	return sawHTTPS && !sawNonHTTPS
}

func isExplicitTrustedProxyPeer(remoteAddr string, trustedEntries []string) bool {
	if len(trustedEntries) == 0 {
		return false
	}
	host := strings.TrimSpace(remoteAddr)
	if host == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	peerIP := net.ParseIP(host)
	if peerIP == nil {
		return false
	}
	for _, rawEntry := range trustedEntries {
		entry := strings.TrimSpace(rawEntry)
		if entry == "" {
			continue
		}
		if strings.Contains(entry, "/") {
			if _, network, err := net.ParseCIDR(entry); err == nil && network.Contains(peerIP) {
				return true
			}
			continue
		}
		if allowedIP := net.ParseIP(entry); allowedIP != nil && allowedIP.Equal(peerIP) {
			return true
		}
	}
	return false
}

// requireSecureProviderAuthTransport enforces HTTPS on all interactive provider credential endpoints.
// Forwarding headers are honored ONLY from explicitly configured HarnessSettings.TrustedProxyCIDRs peers
// when SiteURL is configured for https://; otherwise direct TLS (r.TLS != nil) is required (Round-3 P1).
func requireSecureProviderAuthTransport(c *Context, r *http.Request, where string) bool {
	if r != nil && r.TLS != nil {
		return true
	}
	cfg := c.App.Config()
	siteURL := strings.TrimSpace(model.SafeDereference(cfg.ServiceSettings.SiteURL))
	if strings.HasPrefix(strings.ToLower(siteURL), "https://") &&
		isExplicitTrustedProxyPeer(r.RemoteAddr, cfg.HarnessSettings.TrustedProxyCIDRs) &&
		isForwardedHTTPS(r) {
		return true
	}
	c.Err = model.NewAppError(where, "api.agent_harness.provider_auth.https_required.app_error", nil, "provider auth endpoints require HTTPS", http.StatusForbidden)
	return false
}

func startHarnessProviderAuth(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) || !requireSecureProviderAuthTransport(c, r, "Api4.startHarnessProviderAuth") {
		return
	}
	vars := mux.Vars(r)
	providerID := vars["provider_id"]
	if providerID == "" {
		c.Err = model.NewAppError("Api4.startHarnessProviderAuth", "api.agent_harness.provider_auth.invalid_request.app_error", nil, "", http.StatusBadRequest)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxProviderAuthBodyBytes)
	var req agents.StartProviderAuthRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		c.Err = model.NewAppError("Api4.startHarnessProviderAuth", "api.agent_harness.provider_auth.invalid_request.app_error", nil, "", http.StatusBadRequest)
		return
	}
	sess := c.AppContext.Session()
	view, err := c.App.AgentHarness().StartProviderAuth(c.AppContext, sess.UserId, sess.Id, providerID, req)
	if err != nil {
		c.Err = agents.ProviderAuthErrorToAppError("Api4.startHarnessProviderAuth", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, view)
}

func getActiveHarnessProviderAuth(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) || !requireSecureProviderAuthTransport(c, r, "Api4.getActiveHarnessProviderAuth") {
		return
	}
	providerID := mux.Vars(r)["provider_id"]
	sess := c.AppContext.Session()
	view, err := c.App.AgentHarness().GetActiveProviderAuthAttempt(c.AppContext, sess.UserId, sess.Id, providerID)
	if err != nil {
		c.Err = agents.ProviderAuthErrorToAppError("Api4.getActiveHarnessProviderAuth", err)
		return
	}
	if view == nil {
		writeJSONResponse(c, w, http.StatusOK, map[string]any{})
		return
	}
	writeJSONResponse(c, w, http.StatusOK, view)
}

func getHarnessProviderAuthAttempt(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) || !requireSecureProviderAuthTransport(c, r, "Api4.getHarnessProviderAuthAttempt") {
		return
	}
	vars := mux.Vars(r)
	providerID := vars["provider_id"]
	attemptID := vars["attempt_id"]
	sess := c.AppContext.Session()
	view, err := c.App.AgentHarness().GetProviderAuthAttempt(c.AppContext, sess.UserId, sess.Id, providerID, attemptID)
	if err != nil {
		c.Err = agents.ProviderAuthErrorToAppError("Api4.getHarnessProviderAuthAttempt", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, view)
}

func submitHarnessProviderAuthCallback(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) || !requireSecureProviderAuthTransport(c, r, "Api4.submitHarnessProviderAuthCallback") {
		return
	}
	vars := mux.Vars(r)
	providerID := vars["provider_id"]
	attemptID := vars["attempt_id"]
	r.Body = http.MaxBytesReader(w, r.Body, maxProviderAuthBodyBytes)
	var req agents.SubmitProviderAuthRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		c.Err = model.NewAppError("Api4.submitHarnessProviderAuthCallback", "api.agent_harness.provider_auth.invalid_request.app_error", nil, "", http.StatusBadRequest)
		return
	}
	sess := c.AppContext.Session()
	view, err := c.App.AgentHarness().SubmitProviderAuthCallback(c.AppContext, sess.UserId, sess.Id, providerID, attemptID, req)
	if err != nil {
		c.Err = agents.ProviderAuthErrorToAppError("Api4.submitHarnessProviderAuthCallback", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, view)
}

func cancelHarnessProviderAuthAttempt(c *Context, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !requireHarnessEnabled(c) || !requireSecureProviderAuthTransport(c, r, "Api4.cancelHarnessProviderAuthAttempt") {
		return
	}
	vars := mux.Vars(r)
	providerID := vars["provider_id"]
	attemptID := vars["attempt_id"]
	sess := c.AppContext.Session()
	view, err := c.App.AgentHarness().CancelProviderAuthAttempt(c.AppContext, sess.UserId, sess.Id, providerID, attemptID)
	if err != nil {
		c.Err = agents.ProviderAuthErrorToAppError("Api4.cancelHarnessProviderAuthAttempt", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, view)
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
	if requireThreadForMessage(c, threadID) == nil {
		return
	}
	var req agents.StartTurnRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		c.Err = model.NewAppError("Api4.startHarnessTurn", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Prompt) == "" && len(req.FileIDs) == 0 {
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
	writeJSONResponse(c, w, http.StatusAccepted, map[string]string{"status": "accepted"})
}

func steerHarnessThread(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	threadID := mux.Vars(r)["thread_id"]
	if requireThreadForMessage(c, threadID) == nil {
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
	writeJSONResponse(c, w, http.StatusAccepted, map[string]string{"status": "accepted"})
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
	if agents.AnswerHasFiles(body.Response) {
		userCreatePostPermissionCheckWithContext(c, thread.ChannelId)
		if c.Err != nil {
			return
		}
		checkUploadFileAttachmentPermission(c, "Api4.respondHarnessRuntimeRequest", thread.ChannelId)
		if c.Err != nil {
			return
		}
	}
	resolved, err := c.App.AgentHarness().RespondRuntimeRequest(c.AppContext, reqID, body.Status, body.Response)
	if err != nil {
		c.Err = mapHarnessError("Api4.respondHarnessRuntimeRequest", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, resolved)
}

// --- Schedules Handlers ---

func requireOwnedSchedule(c *Context, scheduleID string) *model.AgentSchedule {
	sched, err := c.App.AgentHarness().GetSchedule(c.AppContext, scheduleID)
	if err != nil {
		c.Err = mapHarnessError("requireOwnedSchedule", err)
		return nil
	}
	if sched.UserId != c.AppContext.Session().UserId {
		c.Err = model.NewAppError("requireOwnedSchedule", "api.agent_harness.permission.app_error", nil, "", http.StatusForbidden)
		return nil
	}
	return sched
}

func listHarnessSchedules(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	schedules, err := c.App.AgentHarness().ListSchedules(c.AppContext, c.AppContext.Session().UserId)
	if err != nil {
		c.Err = mapHarnessError("Api4.listHarnessSchedules", err)
		return
	}
	if schedules == nil {
		schedules = []*model.AgentSchedule{}
	}
	writeJSONResponse(c, w, http.StatusOK, schedules)
}

func createHarnessSchedule(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	var req agents.CreateScheduleRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		c.Err = model.NewAppError("Api4.createHarnessSchedule", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Prompt) == "" {
		c.Err = model.NewAppError("Api4.createHarnessSchedule", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	created, err := c.App.AgentHarness().CreateSchedule(c.AppContext, c.AppContext.Session().UserId, req)
	if err != nil {
		c.Err = mapHarnessError("Api4.createHarnessSchedule", err)
		return
	}
	writeJSONResponse(c, w, http.StatusCreated, created)
}

func updateHarnessSchedule(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	scheduleID := mux.Vars(r)["schedule_id"]
	if requireOwnedSchedule(c, scheduleID) == nil {
		return
	}
	var patch agents.UpdateScheduleRequest
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		c.Err = model.NewAppError("Api4.updateHarnessSchedule", "api.agent_harness.invalid_input.app_error", nil, "", http.StatusBadRequest)
		return
	}
	updated, err := c.App.AgentHarness().UpdateSchedule(c.AppContext, scheduleID, patch)
	if err != nil {
		c.Err = mapHarnessError("Api4.updateHarnessSchedule", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, updated)
}

func deleteHarnessSchedule(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	scheduleID := mux.Vars(r)["schedule_id"]
	if requireOwnedSchedule(c, scheduleID) == nil {
		return
	}
	if err := c.App.AgentHarness().DeleteSchedule(c.AppContext, scheduleID); err != nil {
		c.Err = mapHarnessError("Api4.deleteHarnessSchedule", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func runHarnessScheduleNow(c *Context, w http.ResponseWriter, r *http.Request) {
	if !requireHarnessEnabled(c) {
		return
	}
	scheduleID := mux.Vars(r)["schedule_id"]
	if requireOwnedSchedule(c, scheduleID) == nil {
		return
	}
	run, err := c.App.AgentHarness().TriggerScheduleNow(c.AppContext, scheduleID)
	if err != nil {
		c.Err = mapHarnessError("Api4.runHarnessScheduleNow", err)
		return
	}
	writeJSONResponse(c, w, http.StatusOK, run)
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
