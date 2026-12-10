// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package app

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	emailmocks "github.com/mattermost/mattermost/server/v8/channels/app/email/mocks"
)

func TestMobileQRLoginCreateSessionChecks(t *testing.T) {
	mainHelper.Parallel(t)

	setup := func(t *testing.T) *TestHelper {
		t.Helper()

		th := Setup(t).InitBasic(t)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})
		return th
	}

	assertAppError := func(t *testing.T, err error, expectedID string, expectedStatus int) {
		t.Helper()
		var appErr *model.AppError
		require.ErrorAs(t, err, &appErr)
		assert.Equal(t, expectedID, appErr.Id)
		assert.Equal(t, expectedStatus, appErr.StatusCode)
	}

	t.Run("enabled by default when SiteURL is configured", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setup(t)

		require.True(t, *th.App.Config().ServiceSettings.EnableMobileQRLogin)
		source := &model.Session{Id: model.NewId(), UserId: th.BasicUser.Id, Roles: th.BasicUser.GetRawRoles()}
		token, err := th.App.CreateMobileQRLoginToken(th.Context, source)
		require.NoError(t, err)
		assert.Contains(t, token.Link, "bettermost://chat.example.com/login/mobile_qr?t=")
		assert.Equal(t, 90, token.ExpiresIn)
		assert.Equal(t, source.Id, token.SessionId)
	})

	t.Run("rejects disabled feature with 501", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setup(t)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.EnableMobileQRLogin = false
		})

		_, err := th.App.CreateMobileQRLoginToken(th.Context, &model.Session{Id: model.NewId(), UserId: th.BasicUser.Id})
		assertAppError(t, err, "api.user.mobile_qr_login.disabled.app_error", http.StatusNotImplemented)
	})

	t.Run("rejects empty SiteURL with 501", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setup(t)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = ""
		})

		_, err := th.App.CreateMobileQRLoginToken(th.Context, &model.Session{Id: model.NewId(), UserId: th.BasicUser.Id})
		assertAppError(t, err, "api.user.mobile_qr_login.site_url.app_error", http.StatusNotImplemented)
	})

	t.Run("rejects nil, local, mobile, and integration sessions with 403", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setup(t)

		cases := map[string]*model.Session{
			"nil session":        nil,
			"local session":      {Id: model.NewId(), UserId: th.BasicUser.Id, Local: true},
			"mobile device id":   {Id: model.NewId(), UserId: th.BasicUser.Id, DeviceId: "android_rn:token"},
			"mobile prop":        {Id: model.NewId(), UserId: th.BasicUser.Id, Props: model.StringMap{model.UserAuthServiceIsMobile: "true"}},
			"oauth app":          {Id: model.NewId(), UserId: th.BasicUser.Id, IsOAuth: true},
			"personal access":    {Id: model.NewId(), UserId: th.BasicUser.Id, Props: model.StringMap{model.SessionPropType: model.SessionTypeUserAccessToken}},
			"bot session prop":   {Id: model.NewId(), UserId: th.BasicUser.Id, Props: model.StringMap{model.SessionPropIsBot: model.SessionPropIsBotValue}},
		}

		for name, sess := range cases {
			t.Run(name, func(t *testing.T) {
				_, err := th.App.CreateMobileQRLoginToken(th.Context, sess)
				assertAppError(t, err, "api.user.mobile_qr_login.session_not_allowed.app_error", http.StatusForbidden)
			})
		}
	})

	t.Run("rejects remote and deactivated users with 403", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setup(t)

		remoteId := model.NewId()
		remoteUser := &model.User{
			Email:         "remote-" + remoteId + "@example.com",
			Username:      "remote_" + remoteId,
			Password:      model.NewTestPassword(),
			EmailVerified: true,
			RemoteId:      new(model.NewId()),
		}
		createdRemote, appErr := th.App.CreateUser(th.Context, remoteUser)
		require.Nil(t, appErr)

		_, err := th.App.CreateMobileQRLoginToken(th.Context, &model.Session{Id: model.NewId(), UserId: createdRemote.Id})
		assertAppError(t, err, "api.user.mobile_qr_login.session_not_allowed.app_error", http.StatusForbidden)

		deactivated := th.CreateUser(t)
		_, appErr = th.App.UpdateActive(th.Context, deactivated, false)
		require.Nil(t, appErr)

		_, err = th.App.CreateMobileQRLoginToken(th.Context, &model.Session{Id: model.NewId(), UserId: deactivated.Id})
		assertAppError(t, err, "api.user.mobile_qr_login.session_not_allowed.app_error", http.StatusForbidden)
	})
}

func TestMobileQRLoginRedeemSendsEmail(t *testing.T) {
	mainHelper.Parallel(t)

	const androidUserAgent = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"

	setup := func(t *testing.T) (*TestHelper, *model.Session, string) {
		t.Helper()

		th := Setup(t).InitBasic(t)
		th.UpdateConfig(t, func(cfg *model.Config) {
			*cfg.ServiceSettings.EnableMobileQRLogin = true
			*cfg.ServiceSettings.SiteURL = "https://chat.example.com"
		})

		source, appErr := th.App.CreateSession(th.Context, &model.Session{UserId: th.BasicUser.Id, Roles: th.BasicUser.GetRawRoles()})
		require.Nil(t, appErr)

		created, err := th.App.CreateMobileQRLoginToken(th.Context, source)
		require.NoError(t, err)
		parsed, err := url.Parse(created.Link)
		require.NoError(t, err)
		return th, source, parsed.Query().Get("t")
	}

	redeem := func(th *TestHelper, token string) (*model.Session, error) {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header.Set("User-Agent", androidUserAgent)
		return th.App.RedeemMobileQRLoginToken(th.Context, httptest.NewRecorder(), r, token, "", "")
	}

	t.Run("sends the email with a description of the device", func(t *testing.T) {
		mainHelper.Parallel(t)
		th, _, token := setup(t)

		sent := make(chan struct{})
		emailMock := &emailmocks.ServiceInterface{}
		emailMock.On("Stop").Maybe().Return()
		emailMock.On("SendMobileQRLoginEmail",
			th.BasicUser.Email,
			th.BasicUser.Locale,
			"https://chat.example.com",
			mock.MatchedBy(func(device string) bool { return assert.Contains(t, device, "Android") }),
			mock.MatchedBy(func(loginTime time.Time) bool { return time.Since(loginTime) < time.Minute }),
		).Once().Return(nil).Run(func(mock.Arguments) { close(sent) })
		originalEmailService := th.App.Srv().EmailService
		th.App.Srv().EmailService = emailMock
		t.Cleanup(func() { th.App.Srv().EmailService = originalEmailService })

		session, err := redeem(th, token)
		require.NoError(t, err)
		require.NotNil(t, session)
		select {
		case <-sent:
		case <-time.After(5 * time.Second):
			require.FailNow(t, "the mobile QR login email was not sent")
		}
	})

	t.Run("a failure to send the email does not fail the login", func(t *testing.T) {
		mainHelper.Parallel(t)
		th, _, token := setup(t)

		sent := make(chan struct{})
		emailMock := &emailmocks.ServiceInterface{}
		emailMock.On("Stop").Maybe().Return()
		emailMock.On("SendMobileQRLoginEmail", mock.Anything, mock.Anything, mock.Anything, mock.Anything, mock.Anything).Once().Return(errors.New("smtp down")).Run(func(mock.Arguments) { close(sent) })
		originalEmailService := th.App.Srv().EmailService
		th.App.Srv().EmailService = emailMock
		t.Cleanup(func() { th.App.Srv().EmailService = originalEmailService })

		session, err := redeem(th, token)
		require.NoError(t, err)
		require.NotNil(t, session)
		select {
		case <-sent:
		case <-time.After(5 * time.Second):
			require.FailNow(t, "the mobile QR login email was not sent")
		}
	})

	t.Run("no email is sent when the code is rejected", func(t *testing.T) {
		mainHelper.Parallel(t)
		th, source, token := setup(t)

		emailMock := &emailmocks.ServiceInterface{}
		emailMock.On("Stop").Maybe().Return()
		originalEmailService := th.App.Srv().EmailService
		th.App.Srv().EmailService = emailMock
		t.Cleanup(func() { th.App.Srv().EmailService = originalEmailService })

		require.Nil(t, th.App.RevokeSession(th.Context, source))

		_, err := redeem(th, token)
		require.Error(t, err)
		emailMock.AssertNotCalled(t, "SendMobileQRLoginEmail", mock.Anything, mock.Anything, mock.Anything, mock.Anything, mock.Anything)
	})
}

func TestMobileQRLoginDescribeDevice(t *testing.T) {
	mainHelper.Parallel(t)

	tests := []struct {
		name     string
		props    model.StringMap
		expected string
	}{
		{name: "platform and os", props: model.StringMap{model.SessionPropPlatform: "Android", model.SessionPropOs: "Android 14"}, expected: "Android, Android 14"},
		{name: "same platform and os", props: model.StringMap{model.SessionPropPlatform: "Android", model.SessionPropOs: "Android"}, expected: "Android"},
		{name: "platform only", props: model.StringMap{model.SessionPropPlatform: "iPhone"}, expected: "iPhone"},
		{name: "os only", props: model.StringMap{model.SessionPropOs: "iOS 17"}, expected: "iOS 17"},
		{name: "neither", props: model.StringMap{}, expected: "unknown device"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.expected, describeMobileQRLoginDevice(&model.Session{Props: tc.props}, "en"))
		})
	}
}
