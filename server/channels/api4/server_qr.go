// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/mattermost/rsc/qr"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

const qrSVGQuietZone = 4

type serverQRCacheKey struct {
	mode   string
	format string
}

type serverQRCache struct {
	mu      sync.RWMutex
	siteURL string
	entries map[serverQRCacheKey][]byte
}

var (
	publicServerQRCache = &serverQRCache{
		entries: make(map[serverQRCacheKey][]byte),
	}
	renderPublicServerQRImage = renderQRImage
)

func (c *serverQRCache) get(siteURL, mode, format string) ([]byte, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()

	if c.siteURL != siteURL {
		return nil, false
	}
	data, ok := c.entries[serverQRCacheKey{mode: mode, format: format}]
	return data, ok
}

func (c *serverQRCache) set(siteURL, mode, format string, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.siteURL != siteURL {
		c.siteURL = siteURL
		c.entries = make(map[serverQRCacheKey][]byte, 4)
	}
	c.entries[serverQRCacheKey{mode: mode, format: format}] = data
}

func (api *API) InitServerQR() {
	api.BaseRoutes.APIRoot.Handle("/server_qr", api.APIHandlerTrustRequester(getServerQR)).Methods(http.MethodGet)
}

func parseQRFormat(r *http.Request) (string, bool) {
	format := r.URL.Query().Get("format")
	if format == "" {
		return model.ServerQRFormatPNG, true
	}
	if format != model.ServerQRFormatPNG && format != model.ServerQRFormatSVG {
		return "", false
	}
	return format, true
}

func qrContentType(format string) string {
	if format == model.ServerQRFormatSVG {
		return "image/svg+xml"
	}
	return "image/png"
}

func renderQRSVG(code *qr.Code) []byte {
	total := code.Size + 2*qrSVGQuietZone
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>`)
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="256" height="256" shape-rendering="crispEdges" role="img">`, total, total)
	fmt.Fprintf(&b, `<rect width="%d" height="%d" fill="#ffffff"/>`, total, total)
	b.WriteString(`<path fill="#000000" d="`)
	for y := 0; y < code.Size; y++ {
		x := 0
		for x < code.Size {
			if !code.Black(x, y) {
				x++
				continue
			}
			runStart := x
			for x < code.Size && code.Black(x, y) {
				x++
			}
			runLen := x - runStart
			fmt.Fprintf(&b, "M%d %dh%dv1h-%dz", runStart+qrSVGQuietZone, y+qrSVGQuietZone, runLen, runLen)
		}
	}
	b.WriteString(`"/></svg>`)
	return []byte(b.String())
}

func renderQRImage(content, format string) ([]byte, string, error) {
	code, err := qr.Encode(content, qr.M)
	if err != nil {
		return nil, "", err
	}

	if format == model.ServerQRFormatSVG {
		return renderQRSVG(code), "image/svg+xml", nil
	}

	return code.PNG(), "image/png", nil
}

func getServerQR(c *Context, w http.ResponseWriter, r *http.Request) {
	mode := r.URL.Query().Get("mode")
	if mode == "" {
		mode = model.ServerQRModeLanding
	}
	if mode != model.ServerQRModeLanding && mode != model.ServerQRModeApp {
		c.SetInvalidParam("mode")
		return
	}

	format, ok := parseQRFormat(r)
	if !ok {
		c.SetInvalidParam("format")
		return
	}

	siteURL := strings.TrimSpace(*c.App.Config().ServiceSettings.SiteURL)
	if siteURL == "" {
		c.Err = model.NewAppError("getServerQR", "api.server_qr.site_url_not_set.app_error", nil, "", http.StatusNotImplemented)
		return
	}

	var data []byte
	contentType := qrContentType(format)
	if cached, hit := publicServerQRCache.get(siteURL, mode, format); hit {
		data = cached
	} else {
		targetURL, err := model.BuildServerOnboardingURL(siteURL, mode)
		if err != nil {
			c.Err = model.NewAppError("getServerQR", "api.server_qr.site_url_not_set.app_error", nil, "", http.StatusNotImplemented).Wrap(err)
			return
		}

		data, contentType, err = renderPublicServerQRImage(targetURL, format)
		if err != nil {
			c.Err = model.NewAppError("getServerQR", "api.server_qr.encode.app_error", nil, "", http.StatusInternalServerError).Wrap(err)
			return
		}
		publicServerQRCache.set(siteURL, mode, format, data)
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	if _, err := w.Write(data); err != nil {
		c.Logger.Warn("Error while writing response", mlog.Err(err))
	}
}

func getTeamInviteQR(c *Context, w http.ResponseWriter, r *http.Request) {
	c.RequireTeamId()
	if c.Err != nil {
		return
	}

	format, ok := parseQRFormat(r)
	if !ok {
		c.SetInvalidParam("format")
		return
	}

	if !c.App.SessionHasPermissionToTeam(*c.AppContext.Session(), c.Params.TeamId, model.PermissionInviteUser) {
		c.SetPermissionError(model.PermissionInviteUser)
		return
	}

	siteURL := strings.TrimSpace(*c.App.Config().ServiceSettings.SiteURL)
	if siteURL == "" {
		c.Err = model.NewAppError("getTeamInviteQR", "api.server_qr.site_url_not_set.app_error", nil, "", http.StatusNotImplemented)
		return
	}

	team, appErr := c.App.GetTeam(c.Params.TeamId)
	if appErr != nil {
		c.Err = appErr
		return
	}

	if team.IsGroupConstrained() {
		c.Err = model.NewAppError("getTeamInviteQR", "app.team.invite_id.group_constrained.error", nil, "team_id="+team.Id, http.StatusForbidden)
		return
	}

	if team.Type != model.TeamOpen {
		c.Err = model.NewAppError("getTeamInviteQR", "api.team.get_invite_info.not_open_team", nil, "team_id="+team.Id, http.StatusForbidden)
		return
	}

	if strings.TrimSpace(team.InviteId) == "" {
		c.Err = model.NewAppError("getTeamInviteQR", "api.team.invite_qr.invite_id_missing.app_error", nil, "team_id="+team.Id, http.StatusNotFound)
		return
	}

	inviteURL, err := model.BuildTeamInviteURL(siteURL, team.InviteId)
	if err != nil {
		c.Err = model.NewAppError("getTeamInviteQR", "api.server_qr.site_url_not_set.app_error", nil, "", http.StatusNotImplemented).Wrap(err)
		return
	}

	data, contentType, err := renderQRImage(inviteURL, format)
	if err != nil {
		c.Err = model.NewAppError("getTeamInviteQR", "api.server_qr.encode.app_error", nil, "", http.StatusInternalServerError).Wrap(err)
		return
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	if _, err := w.Write(data); err != nil {
		c.Logger.Warn("Error while writing response", mlog.Err(err))
	}
}
