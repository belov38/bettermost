// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"image/png"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/mattermost/rsc/qr"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
)

func TestGetServerQR(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("returns landing PNG unauthenticated with expected headers and exact payload", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com/"
		})

		req, err := http.NewRequest(http.MethodGet, th.Client.URL+"/api/v4/server_qr", nil)
		require.NoError(t, err)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		require.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "image/png", resp.Header.Get("Content-Type"))
		assert.Equal(t, "public, max-age=300", resp.Header.Get("Cache-Control"))
		assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
		assert.Equal(t, "cross-origin", resp.Header.Get("Cross-Origin-Resource-Policy"))

		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)
		_, err = png.Decode(bytes.NewReader(body))
		require.NoError(t, err)

		expectedCode, err := qr.Encode("https://chat.example.com/landing", qr.M)
		require.NoError(t, err)
		assert.Equal(t, expectedCode.PNG(), body)
	})

	t.Run("ignores arbitrary url query parameter to prevent open QR oracle", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		req, err := http.NewRequest(http.MethodGet, th.Client.URL+"/api/v4/server_qr?url=https://evil.example.com", nil)
		require.NoError(t, err)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		require.Equal(t, http.StatusOK, resp.StatusCode)
		body, err := io.ReadAll(resp.Body)
		require.NoError(t, err)

		expectedCode, err := qr.Encode("https://chat.example.com/landing", qr.M)
		require.NoError(t, err)
		assert.Equal(t, expectedCode.PNG(), body)
	})

	t.Run("supports app mode and subpath SiteURL", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com/mm/"
		})

		unauthClient := th.CreateClient()
		data, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeApp, model.ServerQRFormatPNG)
		require.NoError(t, err)
		CheckOKStatus(t, resp)

		expectedCode, err := qr.Encode("bettermost://chat.example.com/mm", qr.M)
		require.NoError(t, err)
		assert.Equal(t, expectedCode.PNG(), data)
	})

	t.Run("renders valid SVG with white background and 4-module quiet zone", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		unauthClient := th.CreateClient()
		data, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatSVG)
		require.NoError(t, err)
		CheckOKStatus(t, resp)
		assert.Equal(t, "image/svg+xml", resp.Header.Get("Content-Type"))
		assert.Equal(t, "public, max-age=300", resp.Header.Get("Cache-Control"))
		assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
		assert.Equal(t, "cross-origin", resp.Header.Get("Cross-Origin-Resource-Policy"))

		var svg struct {
			XMLName xml.Name `xml:"svg"`
			ViewBox string   `xml:"viewBox,attr"`
			Rect    struct {
				Width  int    `xml:"width,attr"`
				Height int    `xml:"height,attr"`
				Fill   string `xml:"fill,attr"`
			} `xml:"rect"`
			Path struct {
				Fill string `xml:"fill,attr"`
				D    string `xml:"d,attr"`
			} `xml:"path"`
		}
		require.NoError(t, xml.Unmarshal(data, &svg))

		expectedCode, err := qr.Encode("https://chat.example.com/landing", qr.M)
		require.NoError(t, err)
		expectedTotal := expectedCode.Size + 8
		assert.Equal(t, fmt.Sprintf("0 0 %d %d", expectedTotal, expectedTotal), svg.ViewBox)
		assert.Equal(t, expectedTotal, svg.Rect.Width)
		assert.Equal(t, expectedTotal, svg.Rect.Height)
		assert.Equal(t, "#ffffff", svg.Rect.Fill)
		assert.Equal(t, "#000000", svg.Path.Fill)
		assert.NotEmpty(t, svg.Path.D)
	})

	t.Run("returns 501 when SiteURL is empty or contains userinfo", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = ""
		})

		unauthClient := th.CreateClient()
		_, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckNotImplementedStatus(t, resp)

		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://user:secret@chat.example.com"
		})

		_, resp, err = unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckNotImplementedStatus(t, resp)

		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://@chat.example.com"
		})

		_, resp, err = unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckNotImplementedStatus(t, resp)
	})

	t.Run("returns 400 on invalid mode or format", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		unauthClient := th.CreateClient()
		_, resp, err := unauthClient.GetServerQR(context.Background(), "invalid", model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)

		_, resp, err = unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, "gif")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)
	})
}

func TestGetServerQRCacheReuse(t *testing.T) {
	th := Setup(t)
	unauthClient := th.CreateClient()

	var renderCalls atomic.Int32
	origRender := renderPublicServerQRImage
	renderPublicServerQRImage = func(content, format string) ([]byte, string, error) {
		renderCalls.Add(1)
		return origRender(content, format)
	}
	t.Cleanup(func() {
		renderPublicServerQRImage = origRender
	})

	th.App.UpdateConfig(func(cfg *model.Config) {
		*cfg.ServiceSettings.SiteURL = "https://cache-first.example.com"
	})

	first1, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
	require.NoError(t, err)
	CheckOKStatus(t, resp)
	require.Equal(t, int32(1), renderCalls.Load())

	first2, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
	require.NoError(t, err)
	CheckOKStatus(t, resp)
	assert.Equal(t, first1, first2)
	assert.Equal(t, int32(1), renderCalls.Load(), "second identical request should be served from cache without re-encoding")

	th.App.UpdateConfig(func(cfg *model.Config) {
		*cfg.ServiceSettings.SiteURL = "https://cache-second.example.com"
	})
	second, resp, err := unauthClient.GetServerQR(context.Background(), model.ServerQRModeLanding, model.ServerQRFormatPNG)
	require.NoError(t, err)
	CheckOKStatus(t, resp)
	assert.Equal(t, int32(2), renderCalls.Load(), "changing SiteURL should invalidate cache and re-encode")

	expectedSecond, err := qr.Encode("https://cache-second.example.com/landing", qr.M)
	require.NoError(t, err)
	assert.Equal(t, expectedSecond.PNG(), second)
	assert.NotEqual(t, first1, second)
}

func TestGetTeamInviteQR(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("requires authentication", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		unauthClient := th.CreateClient()
		_, resp, err := unauthClient.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckUnauthorizedStatus(t, resp)
	})

	t.Run("returns team invite PNG and SVG for authorized member with private no-store headers", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com/mm/"
		})

		data, resp, err := th.Client.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatPNG)
		require.NoError(t, err)
		CheckOKStatus(t, resp)
		assert.Equal(t, "image/png", resp.Header.Get("Content-Type"))
		assert.Equal(t, "private, no-store", resp.Header.Get("Cache-Control"))
		assert.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
		assert.Equal(t, "same-origin", resp.Header.Get("Cross-Origin-Resource-Policy"))

		expectedURL := "https://chat.example.com/mm/signup_user_complete/?id=" + th.BasicTeam.InviteId
		expectedCode, err := qr.Encode(expectedURL, qr.M)
		require.NoError(t, err)
		assert.Equal(t, expectedCode.PNG(), data)

		svgData, resp, err := th.Client.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatSVG)
		require.NoError(t, err)
		CheckOKStatus(t, resp)
		assert.Equal(t, "image/svg+xml", resp.Header.Get("Content-Type"))
		assert.Equal(t, "private, no-store", resp.Header.Get("Cache-Control"))
		assert.Equal(t, "same-origin", resp.Header.Get("Cross-Origin-Resource-Policy"))
		assert.True(t, strings.Contains(string(svgData), "<svg "))

		// Also verify browser-style cookie request without X-Requested-With works (for <img> tags).
		req, err := http.NewRequest(http.MethodGet, th.Client.URL+"/api/v4/teams/"+th.BasicTeam.Id+"/invite_qr", nil)
		require.NoError(t, err)
		req.AddCookie(&http.Cookie{Name: model.SessionCookieToken, Value: th.Client.AuthToken})
		httpResp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer httpResp.Body.Close()
		require.Equal(t, http.StatusOK, httpResp.StatusCode)
		assert.Equal(t, "same-origin", httpResp.Header.Get("Cross-Origin-Resource-Policy"))
	})

	t.Run("returns 403 for group-constrained and invite-only teams while allowing open teams", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		// Open team (TeamOpen) succeeds.
		require.Equal(t, model.TeamOpen, th.BasicTeam.Type)
		_, resp, err := th.SystemAdminClient.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatPNG)
		require.NoError(t, err)
		CheckOKStatus(t, resp)

		// Invite-only team (TeamInvite) is rejected because getInviteInfo rejects non-open teams.
		inviteOnlyTeam, _, err := th.SystemAdminClient.CreateTeam(context.Background(), &model.Team{
			DisplayName: "Invite Only Team",
			Name:        "invonly-" + model.NewId()[:10],
			Type:        model.TeamInvite,
		})
		require.NoError(t, err)
		_, resp, err = th.SystemAdminClient.GetTeamInviteQR(context.Background(), inviteOnlyTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckForbiddenStatus(t, resp)

		// Group-constrained open team is rejected because both signup and join reject its invite ID.
		constrainedTeam, _, err := th.SystemAdminClient.CreateTeam(context.Background(), &model.Team{
			DisplayName: "Group Constrained Team",
			Name:        "grpcon-" + model.NewId()[:10],
			Type:        model.TeamOpen,
		})
		require.NoError(t, err)
		constrainedTeam.GroupConstrained = new(true)
		_, appErr := th.App.Srv().Store().Team().Update(constrainedTeam)
		require.NoError(t, appErr)

		_, resp, err = th.SystemAdminClient.GetTeamInviteQR(context.Background(), constrainedTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckForbiddenStatus(t, resp)
	})

	t.Run("returns 403 without PermissionInviteUser", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		otherTeam, _, err := th.SystemAdminClient.CreateTeam(context.Background(), &model.Team{
			DisplayName: "Other Team",
			Name:        "other-" + model.NewId()[:10],
			Type:        model.TeamInvite,
		})
		require.NoError(t, err)

		// User who is not a member of the team cannot fetch its invite QR.
		_, resp, err := th.Client.GetTeamInviteQR(context.Background(), otherTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckForbiddenStatus(t, resp)

		// Member of the team whose role lacks PermissionInviteUser also gets 403.
		th.RemovePermissionFromRole(t, model.PermissionInviteUser.Id, model.TeamUserRoleId)
		th.RemovePermissionFromRole(t, model.PermissionInviteUser.Id, model.TeamAdminRoleId)
		_, resp, err = th.Client.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckForbiddenStatus(t, resp)
	})

	t.Run("returns 501 when SiteURL is empty", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = ""
		})

		_, resp, err := th.Client.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckNotImplementedStatus(t, resp)
	})

	t.Run("returns 400 on invalid format", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		_, resp, err := th.Client.GetTeamInviteQR(context.Background(), th.BasicTeam.Id, "webp")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)
	})

	t.Run("returns 404 for nonexistent team as system admin", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		_, resp, err := th.SystemAdminClient.GetTeamInviteQR(context.Background(), model.NewId(), model.ServerQRFormatPNG)
		require.Error(t, err)
		CheckNotFoundStatus(t, resp)
	})
}
