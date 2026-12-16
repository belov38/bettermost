// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package api4

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/web"
)

const mobileQRTestSiteURL = "https://chat.example.com"

func setupMobileQRLogin(t *testing.T) *TestHelper {
	t.Helper()

	th := Setup(t).InitBasic(t)
	th.App.UpdateConfig(func(cfg *model.Config) {
		*cfg.ServiceSettings.EnableMobileQRLogin = true
		*cfg.ServiceSettings.SiteURL = mobileQRTestSiteURL
		*cfg.ServiceSettings.EnableUserAccessTokens = true
		*cfg.ServiceSettings.EnableBotAccountCreation = true
	})
	return th
}

func mobileQRTestDeviceId() string {
	return model.PushNotifyAndroidReactNative + ":" + model.NewId()
}

// newSessionClient returns a client authenticated with a freshly created session for user.
func newSessionClient(t *testing.T, th *TestHelper, user *model.User, session *model.Session) (*model.Client4, *model.Session) {
	t.Helper()

	session.UserId = user.Id
	session.Roles = user.GetRawRoles()
	created, appErr := th.App.CreateSession(th.Context, session)
	require.Nil(t, appErr)

	client := th.CreateClient()
	client.SetToken(created.Token)
	return client, created
}

func mobileQRTokenFromLink(t *testing.T, link string) string {
	t.Helper()

	parsed, err := url.Parse(link)
	require.NoError(t, err)
	token := parsed.Query().Get("t")
	require.Len(t, token, model.TokenSize)
	return token
}

func saveMobileQRToken(t *testing.T, th *TestHelper, user *model.User, sourceSessionId string, createAt, expiresAt int64) string {
	t.Helper()

	extra, err := json.Marshal(model.MobileQRLoginTokenExtra{
		UserId:          user.Id,
		SourceSessionId: sourceSessionId,
		ExpiresAt:       expiresAt,
	})
	require.NoError(t, err)

	token := model.NewToken(model.TokenTypeMobileQRLogin, string(extra))
	token.CreateAt = createAt
	require.NoError(t, th.App.Srv().Store().Token().Save(token))
	return token.Token
}

func TestMobileQRLoginCreateToken(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("works by default when SiteURL is configured", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := Setup(t).InitBasic(t)
		th.App.UpdateConfig(func(cfg *model.Config) {
			*cfg.ServiceSettings.SiteURL = mobileQRTestSiteURL
		})
		require.True(t, *th.App.Config().ServiceSettings.EnableMobileQRLogin)

		result, resp, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		CheckOKStatus(t, resp)
		assert.True(t, strings.HasPrefix(result.Link, "bettermost://chat.example.com/login/mobile_qr?t="), result.Link)
	})

	t.Run("works for a regular session", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		before := model.GetMillis()
		result, resp, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		CheckOKStatus(t, resp)

		assert.True(t, strings.HasPrefix(result.Link, "bettermost://chat.example.com/login/mobile_qr?t="), result.Link)
		token := mobileQRTokenFromLink(t, result.Link)

		assert.GreaterOrEqual(t, result.ExpiresAt, before+int64(*th.App.Config().ServiceSettings.MobileQRLoginTokenExpirySeconds)*1000)
		assert.LessOrEqual(t, result.ExpiresAt, model.GetMillis()+int64(*th.App.Config().ServiceSettings.MobileQRLoginTokenExpirySeconds)*1000)
		assert.Equal(t, *th.App.Config().ServiceSettings.MobileQRLoginTokenExpirySeconds, result.ExpiresIn)

		img, err := base64.StdEncoding.DecodeString(result.QRCode)
		require.NoError(t, err)
		decoded, err := png.Decode(bytes.NewReader(img))
		require.NoError(t, err)
		assert.Positive(t, decoded.Bounds().Dx())

		stored, err := th.App.Srv().Store().Token().GetByToken(token)
		require.NoError(t, err)
		assert.Equal(t, model.TokenTypeMobileQRLogin, stored.Type)

		var extra model.MobileQRLoginTokenExtra
		require.NoError(t, json.Unmarshal([]byte(stored.Extra), &extra))
		session, appErr := th.App.GetSession(th.Client.AuthToken)
		require.Nil(t, appErr)
		assert.Equal(t, th.BasicUser.Id, extra.UserId)
		assert.Equal(t, session.Id, extra.SourceSessionId)
		assert.True(t, model.IsValidId(result.CodeId))
		assert.Equal(t, result.CodeId, extra.CodeId)
		assert.NotContains(t, result.Link, result.CodeId)
		assert.Equal(t, result.ExpiresAt, extra.ExpiresAt)
		assert.Equal(t, session.Id, result.SessionId)
	})

	t.Run("honors the configured expiry", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)
		th.App.UpdateConfig(func(cfg *model.Config) { *cfg.ServiceSettings.MobileQRLoginTokenExpirySeconds = 60 })

		before := model.GetMillis()
		result, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		assert.GreaterOrEqual(t, result.ExpiresAt, before+60*1000)
		assert.LessOrEqual(t, result.ExpiresAt, model.GetMillis()+60*1000)
		assert.Equal(t, 60, result.ExpiresIn)
	})

	t.Run("rejects when the user is not the session user", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		r, err := th.Client.DoAPIPost(context.Background(), "/users/"+th.BasicUser2.Id+"/mobile_login_token", "")
		require.Error(t, err)
		assert.Equal(t, http.StatusForbidden, r.StatusCode)
	})

	t.Run("requires a session", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		_, resp, err := th.CreateClient().CreateMobileQRLoginToken(context.Background())
		require.Error(t, err)
		CheckUnauthorizedStatus(t, resp)
	})

	t.Run("rejected when the feature is disabled", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)
		th.App.UpdateConfig(func(cfg *model.Config) { *cfg.ServiceSettings.EnableMobileQRLogin = false })

		_, resp, err := th.Client.CreateMobileQRLoginToken(context.Background())
		CheckErrorID(t, err, "api.user.mobile_qr_login.disabled.app_error")
		CheckNotImplementedStatus(t, resp)
	})

	t.Run("rejected without a site URL", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)
		th.App.UpdateConfig(func(cfg *model.Config) { *cfg.ServiceSettings.SiteURL = "" })

		_, resp, err := th.Client.CreateMobileQRLoginToken(context.Background())
		CheckErrorID(t, err, "api.user.mobile_qr_login.site_url.app_error")
		CheckNotImplementedStatus(t, resp)
	})

	t.Run("rejected for sessions that are not interactive workstation sessions", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		oAuthApp, appErr := th.App.CreateOAuthApp(&model.OAuthApp{
			CreatorId:    th.SystemAdminUser.Id,
			Name:         "name",
			CallbackUrls: []string{"http://test.com"},
			Homepage:     "http://test.com",
		})
		require.Nil(t, appErr)

		bot := th.CreateBotWithSystemAdminClient(t)
		botToken, _, err := th.SystemAdminClient.CreateUserAccessToken(context.Background(), bot.UserId, "bot token", 0)
		require.NoError(t, err)

		patToken, _, err := th.SystemAdminClient.CreateUserAccessToken(context.Background(), th.BasicUser.Id, "pat", 0)
		require.NoError(t, err)

		mobileClient := th.CreateClient()
		_, _, err = mobileClient.LoginWithDevice(context.Background(), th.BasicUser.Email, th.BasicUser.Password, mobileQRTestDeviceId())
		require.NoError(t, err)

		oAuthSession, appErr := th.App.CreateSession(th.Context, &model.Session{
			UserId:  th.BasicUser.Id,
			IsOAuth: true,
			Props:   model.StringMap{model.SessionPropOAuthAppID: oAuthApp.Id},
		})
		require.Nil(t, appErr)
		oAuthClient := th.CreateClient()
		oAuthClient.SetOAuthToken(oAuthSession.Token)

		patClient := th.CreateClient()
		patClient.SetToken(patToken.Token)

		botClient := th.CreateClient()
		botClient.SetToken(botToken.Token)

		mobilePropClient, _ := newSessionClient(t, th, th.BasicUser, &model.Session{Props: model.StringMap{model.UserAuthServiceIsMobile: "true"}})

		for name, client := range map[string]*model.Client4{
			"mobile app session (device id)": mobileClient,
			"mobile app session (prop)":      mobilePropClient,
			"personal access token":          patClient,
			"oauth app":                      oAuthClient,
			"bot":                            botClient,
		} {
			t.Run(name, func(t *testing.T) {
				_, resp, err := client.CreateMobileQRLoginToken(context.Background())
				CheckErrorID(t, err, "api.user.mobile_qr_login.session_not_allowed.app_error")
				CheckForbiddenStatus(t, resp)
			})
		}
	})
}

func TestMobileQRLoginCreateTokenAudit(t *testing.T) {
	logFile, err := os.CreateTemp("", "mobile_qr_login_audit.log")
	require.NoError(t, err)
	t.Cleanup(func() {
		_ = logFile.Close()
		_ = os.Remove(logFile.Name())
	})

	th := SetupWithServerOptionsAndConfig(t, nil, func(cfg *model.Config) {
		cfg.ExperimentalAuditSettings.FileEnabled = new(true)
		cfg.ExperimentalAuditSettings.FileName = new(logFile.Name())
		*cfg.ServiceSettings.EnableMobileQRLogin = true
		*cfg.ServiceSettings.SiteURL = mobileQRTestSiteURL
	}).InitBasic(t)

	readAudit := func(t *testing.T) string {
		t.Helper()
		require.NoError(t, th.Server.Audit.Flush())
		require.NoError(t, logFile.Sync())
		_, seekErr := logFile.Seek(0, 0)
		require.NoError(t, seekErr)
		data, readErr := io.ReadAll(logFile)
		require.NoError(t, readErr)
		return string(data)
	}
	resetAudit := func(t *testing.T) {
		t.Helper()
		require.NoError(t, th.Server.Audit.Flush())
		require.NoError(t, logFile.Truncate(0))
		_, seekErr := logFile.Seek(0, 0)
		require.NoError(t, seekErr)
	}

	t.Run("audits local session 403 rejection without downgrading to 400", func(t *testing.T) {
		resetAudit(t)

		c := &Context{
			App:        th.App,
			AppContext: request.EmptyContext(th.TestLogger).WithSession(&model.Session{Local: true}),
			Logger:     th.TestLogger,
			Params:     &web.Params{UserId: model.Me},
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/v4/users/me/mobile_login_token", nil)

		createMobileQRLoginToken(c, rec, req)
		require.NotNil(t, c.Err)
		assert.Equal(t, http.StatusForbidden, c.Err.StatusCode)
		assert.Equal(t, "api.user.mobile_qr_login.session_not_allowed.app_error", c.Err.Id)

		entry := FindAuditEntry(readAudit(t), model.AuditEventCreateMobileQRLoginToken, "")
		require.NotNil(t, entry, "expected audit record for rejected local-mode attempt")
		assert.Equal(t, model.AuditStatusFail, entry.Status)
	})

	t.Run("audits cross-user 403 rejection", func(t *testing.T) {
		resetAudit(t)

		resp, postErr := th.Client.DoAPIPost(context.Background(), "/users/"+th.BasicUser2.Id+"/mobile_login_token", "")
		if resp != nil {
			defer resp.Body.Close()
		}
		require.Error(t, postErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusForbidden, resp.StatusCode)
		CheckErrorID(t, postErr, "api.user.mobile_qr_login.session_not_allowed.app_error")

		entry := FindAuditEntry(readAudit(t), model.AuditEventCreateMobileQRLoginToken, th.BasicUser.Id)
		require.NotNil(t, entry, "expected audit record for rejected cross-user attempt")
		assert.Equal(t, model.AuditStatusFail, entry.Status)
	})

	t.Run("audits successful token creation", func(t *testing.T) {
		resetAudit(t)

		_, resp, createErr := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, createErr)
		CheckOKStatus(t, resp)

		entry := FindAuditEntry(readAudit(t), model.AuditEventCreateMobileQRLoginToken, th.BasicUser.Id)
		require.NotNil(t, entry, "expected audit record for successful creation")
		assert.Equal(t, model.AuditStatusSuccess, entry.Status)
	})
	t.Run("audits cancellation without recording the one-time code", func(t *testing.T) {
		ctx := context.Background()
		created, _, createErr := th.Client.CreateMobileQRLoginToken(ctx)
		require.NoError(t, createErr)
		code := mobileQRTokenFromLink(t, created.Link)
		resetAudit(t)

		_, cancelErr := th.Client.RevokeMobileQRLoginToken(ctx, code)
		require.NoError(t, cancelErr)
		log := readAudit(t)
		entry := FindAuditEntry(log, model.AuditEventRevokeMobileQRLoginToken, th.BasicUser.Id)
		require.NotNil(t, entry)
		assert.Equal(t, model.AuditStatusSuccess, entry.Status)
		assert.False(t, strings.Contains(log, code), "one-time code appeared in the audit log")
	})
}

func TestMobileQRLoginRevoke(t *testing.T) {
	mainHelper.Parallel(t)
	th := setupMobileQRLogin(t)
	ctx := context.Background()
	source, sourceSession := newSessionClient(t, th, th.BasicUser, &model.Session{})
	other, _ := newSessionClient(t, th, th.BasicUser, &model.Session{})
	created, _, err := source.CreateMobileQRLoginToken(ctx)
	require.NoError(t, err)
	require.True(t, created.CanRevoke)
	code := mobileQRTokenFromLink(t, created.Link)
	body, err := json.Marshal(map[string]string{"token": code})
	require.NoError(t, err)

	post := func(client *model.Client4, userID string, payload string, expected int) {
		t.Helper()
		r, postErr := client.DoAPIPost(ctx, "/users/"+userID+"/mobile_login_token/revoke", payload)
		require.NotNil(t, r)
		defer r.Body.Close()
		assert.Equal(t, expected, r.StatusCode)
		if expected == http.StatusOK {
			require.NoError(t, postErr)
		} else {
			require.Error(t, postErr)
		}
	}

	post(th.CreateClient(), "me", string(body), http.StatusUnauthorized)
	post(source, th.BasicUser2.Id, string(body), http.StatusForbidden)
	post(other, "me", string(body), http.StatusForbidden)
	post(source, "me", "{}", http.StatusBadRequest)
	_, _, err = th.CreateClient().PreviewMobileQRLoginToken(ctx, code)
	require.NoError(t, err, "an unrelated session must not consume the code")

	resp, err := source.RevokeMobileQRLoginToken(ctx, code)
	require.NoError(t, err)
	CheckOKStatus(t, resp)
	post(source, "me", string(body), http.StatusConflict)

	now := model.GetMillis()
	for _, expired := range []string{
		saveMobileQRToken(t, th, th.BasicUser, sourceSession.Id, now, now-1000),
		saveMobileQRToken(t, th, th.BasicUser, sourceSession.Id, now-model.MobileQRLoginMaxExpiryTime-1000, now+60000),
	} {
		conflict, revokeErr := source.RevokeMobileQRLoginToken(ctx, expired)
		require.Error(t, revokeErr)
		CheckErrorID(t, revokeErr, "api.user.mobile_qr_login.invalid_token.app_error")
		assert.Equal(t, http.StatusConflict, conflict.StatusCode)
	}

	_, resp, err = th.CreateClient().PreviewMobileQRLoginToken(ctx, code)
	require.Error(t, err)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	_, resp, err = th.CreateClient().LoginWithMobileQRToken(ctx, code, mobileQRTestDeviceId(), "")
	require.Error(t, err)
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestMobileQRLoginRevokeAndSignIn(t *testing.T) {
	mainHelper.Parallel(t)
	th := setupMobileQRLogin(t)
	ctx := context.Background()
	created, _, err := th.Client.CreateMobileQRLoginToken(ctx)
	require.NoError(t, err)
	code := mobileQRTokenFromLink(t, created.Link)
	phone := th.CreateClient()
	deviceID := mobileQRTestDeviceId()
	start := make(chan struct{})
	cancelResult := make(chan error, 1)
	go func() {
		<-start
		_, cancelErr := th.Client.RevokeMobileQRLoginToken(ctx, code)
		cancelResult <- cancelErr
	}()
	close(start)
	_, _, loginErr := phone.LoginWithMobileQRToken(ctx, code, deviceID, "")
	cancelErr := <-cancelResult
	require.NotEqual(t, loginErr == nil, cancelErr == nil, "exactly one operation must succeed")
	if loginErr == nil {
		user, _, userErr := phone.GetMe(ctx, "")
		require.NoError(t, userErr)
		assert.Equal(t, th.BasicUser.Id, user.Id)
	} else {
		CheckErrorID(t, loginErr, "api.user.mobile_qr_login.invalid_token.app_error")
	}
	_, _, previewErr := th.CreateClient().PreviewMobileQRLoginToken(ctx, code)
	require.Error(t, previewErr)
}

func TestMobileQRLoginRevokeAfterSignIn(t *testing.T) {
	mainHelper.Parallel(t)
	th := setupMobileQRLogin(t)
	ctx := context.Background()
	created, _, err := th.Client.CreateMobileQRLoginToken(ctx)
	require.NoError(t, err)
	code := mobileQRTokenFromLink(t, created.Link)
	phone := th.CreateClient()
	_, _, err = phone.LoginWithMobileQRToken(ctx, code, mobileQRTestDeviceId(), "")
	require.NoError(t, err)

	resp, err := th.Client.RevokeMobileQRLoginToken(ctx, code)
	require.Error(t, err)
	assert.Equal(t, http.StatusConflict, resp.StatusCode)
	user, _, err := phone.GetMe(ctx, "")
	require.NoError(t, err)
	assert.Equal(t, th.BasicUser.Id, user.Id)
}

func TestMobileQRLoginRedeem(t *testing.T) {
	mainHelper.Parallel(t)

	authCases := []struct {
		name        string
		authService string
		props       model.StringMap
		expectSaml  string
		expectOAuth string
	}{
		{name: "email and password", props: model.StringMap{}, expectSaml: "false", expectOAuth: "false"},
		{name: "ldap", authService: model.UserAuthServiceLdap, props: model.StringMap{}, expectSaml: "false", expectOAuth: "false"},
		{name: "saml", authService: model.UserAuthServiceSaml, props: model.StringMap{model.UserAuthServiceIsSaml: "true"}, expectSaml: "true", expectOAuth: "false"},
		{name: "oauth", authService: model.ServiceGitlab, props: model.StringMap{model.UserAuthServiceIsOAuth: "true"}, expectSaml: "false", expectOAuth: "true"},
		{name: "guest", authService: "", props: model.StringMap{model.SessionPropIsGuest: "true"}, expectSaml: "false", expectOAuth: "false"},
	}

	for _, tc := range authCases {
		t.Run("redeem succeeds for "+tc.name+" users", func(t *testing.T) {
			mainHelper.Parallel(t)
			th := setupMobileQRLogin(t)

			var user *model.User
			switch {
			case tc.name == "email and password":
				user = th.BasicUser
			case tc.name == "guest":
				user = th.CreateGuestUser(t)
			default:
				user = th.CreateUserWithAuth(t, tc.authService)
			}

			sourceClient, sourceSession := newSessionClient(t, th, user, &model.Session{Props: tc.props})
			ws := th.CreateConnectedWebSocketClientWithClient(t, sourceClient)

			created, _, err := sourceClient.CreateMobileQRLoginToken(context.Background())
			require.NoError(t, err)
			code := mobileQRTokenFromLink(t, created.Link)

			mobileClient := th.CreateClient()
			mobileClient.HTTPHeader = map[string]string{"User-Agent": "Bettermost Mobile/2.30.0 (Android; 14)"}
			deviceId := mobileQRTestDeviceId()
			voipDeviceId := model.PushNotifyAppleReactNative + ":" + model.NewId()
			result, resp, err := mobileClient.LoginWithMobileQRToken(context.Background(), code, deviceId, voipDeviceId)
			require.NoError(t, err)
			CheckOKStatus(t, resp)

			require.NotEmpty(t, result.Token)
			require.NotEmpty(t, result.Csrf)
			assert.Equal(t, result.Token, resp.Header.Get(model.HeaderToken))
			assert.Empty(t, resp.Header.Values("Set-Cookie"))

			session, appErr := th.App.GetSession(result.Token)
			require.Nil(t, appErr)
			assert.Equal(t, user.Id, session.UserId)
			assert.NotEqual(t, sourceSession.Id, session.Id)
			assert.True(t, session.IsMobileApp())
			assert.Equal(t, deviceId, session.DeviceId)
			assert.Equal(t, voipDeviceId, session.VoIPDeviceId)
			assert.Equal(t, result.Csrf, session.GetCSRF())
			assert.Equal(t, tc.expectSaml, session.Props[model.UserAuthServiceIsSaml])
			assert.Equal(t, tc.expectOAuth, session.Props[model.UserAuthServiceIsOAuth])
			assert.Equal(t, sourceSession.Id, session.Props[model.SessionPropMobileQRSourceSessionId])

			stored, appErr := th.App.GetSessionById(th.Context, session.Id)
			require.Nil(t, appErr)
			assert.Equal(t, sourceSession.Id, stored.Props[model.SessionPropMobileQRSourceSessionId])

			me, _, err := mobileClient.GetMe(context.Background(), "")
			require.NoError(t, err)
			assert.Equal(t, user.Id, me.Id)

			timeout := time.After(5 * time.Second)
			for received := false; !received; {
				select {
				case ev := <-ws.EventChannel:
					if ev.EventType() != model.WebsocketEventMobileQRLoginRedeemed {
						continue
					}
					assert.Equal(t, map[string]any{
						"source_session_id": sourceSession.Id,
						"code_id":           created.CodeId,
						"session_id":        session.Id,
						"platform":          "Android",
						"os":                "Android",
					}, ev.GetData())
					received = true
				case <-timeout:
					require.FailNow(t, "did not receive the redeemed websocket event")
				}
			}
		})
	}

	t.Run("redeem without a device id still creates a mobile session", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)

		result, _, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), mobileQRTokenFromLink(t, created.Link), "", "")
		require.NoError(t, err)

		session, appErr := th.App.GetSession(result.Token)
		require.Nil(t, appErr)
		assert.True(t, session.IsMobile())
	})

	t.Run("rejects an empty token and an invalid device id", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		_, resp, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), "", "", "")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)
		_, resp, err = th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "not a device id", "")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)

		_, resp, err = th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "not a voip device id")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)

		_, _, err = th.CreateClient().LoginWithMobileQRToken(context.Background(), code, mobileQRTestDeviceId(), "")
		require.NoError(t, err, "a rejected device id must not consume the code")
	})

	t.Run("rejects malformed or wrong-type JSON body without consuming the code", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)

		body, err := json.Marshal(map[string]any{"token": code, "device_id": 42})
		require.NoError(t, err)
		resp, postErr := th.CreateClient().DoAPIPost(context.Background(), "/users/login/mobile_qr", string(body))
		if resp != nil {
			defer resp.Body.Close()
		}
		require.Error(t, postErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

		result, _, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), code, mobileQRTestDeviceId(), "")
		require.NoError(t, err, "a JSON decode error must not consume the code")
		require.NotEmpty(t, result.Token)
	})

	t.Run("a code can only be redeemed once", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)

		_, _, err = th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "")
		require.NoError(t, err)

		_, resp, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "")
		CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
		CheckUnauthorizedStatus(t, resp)
		assert.NotContains(t, err.Error(), code)
	})

	t.Run("concurrent redemption succeeds at most once", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)

		const workers = 4
		var wg sync.WaitGroup
		wg.Add(workers)
		results := make(chan error, workers)
		for range workers {
			go func() {
				defer wg.Done()
				_, _, loginErr := th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "")
				results <- loginErr
			}()
		}
		wg.Wait()
		close(results)

		successes := 0
		for loginErr := range results {
			if loginErr == nil {
				successes++
			} else {
				CheckErrorID(t, loginErr, "api.user.mobile_qr_login.invalid_token.app_error")
			}
		}
		assert.Equal(t, 1, successes)
	})

	t.Run("an unknown code is rejected", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		unknown := model.NewRandomString(model.TokenSize)
		_, resp, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), unknown, "", "")
		CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
		CheckUnauthorizedStatus(t, resp)
		assert.NotContains(t, err.Error(), unknown)
	})

	t.Run("a code of another type is rejected", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		session, appErr := th.App.GetSession(th.Client.AuthToken)
		require.Nil(t, appErr)
		extra, err := json.Marshal(model.MobileQRLoginTokenExtra{UserId: th.BasicUser.Id, SourceSessionId: session.Id, ExpiresAt: model.GetMillis() + 60000})
		require.NoError(t, err)
		other := model.NewToken(model.TokenTypeSSOCodeExchange, string(extra))
		require.NoError(t, th.App.Srv().Store().Token().Save(other))

		_, resp, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), other.Token, "", "")
		CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
		CheckUnauthorizedStatus(t, resp)
		assert.NotContains(t, err.Error(), other.Token)
	})

	rejectedCases := []struct {
		name  string
		setup func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string
	}{
		{
			name: "expired by the configured expiry",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				return saveMobileQRToken(t, th, user, sourceSession.Id, model.GetMillis(), model.GetMillis()-1000)
			},
		},
		{
			name: "expired by the token ceiling",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				createAt := model.GetMillis() - model.MobileQRLoginMaxExpiryTime - 1000
				return saveMobileQRToken(t, th, user, sourceSession.Id, createAt, model.GetMillis()+60000)
			},
		},
		{
			name: "source session revoked",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				require.Nil(t, th.App.RevokeSession(th.Context, sourceSession))
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
		{
			name: "source session expired",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				require.NoError(t, th.App.Srv().Store().Session().UpdateExpiresAt(sourceSession.Id, model.GetMillis()-1000))
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
		{
			name: "source session belongs to another user",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				_, otherSession := newSessionClient(t, th, th.BasicUser2, &model.Session{})
				return saveMobileQRToken(t, th, user, otherSession.Id, model.GetMillis(), model.GetMillis()+60000)
			},
		},
		{
			name: "source session does not exist",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				return saveMobileQRToken(t, th, user, model.NewId(), model.GetMillis(), model.GetMillis()+60000)
			},
		},
		{
			name: "user deactivated",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				th.UpdateActiveUser(t, user, false)
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
		{
			name: "feature disabled after the code was created",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				th.App.UpdateConfig(func(cfg *model.Config) { *cfg.ServiceSettings.EnableMobileQRLogin = false })
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
	}

	for _, tc := range rejectedCases {
		t.Run("redeem rejected: "+tc.name, func(t *testing.T) {
			mainHelper.Parallel(t)
			th := setupMobileQRLogin(t)

			sourceSession, appErr := th.App.GetSession(th.Client.AuthToken)
			require.Nil(t, appErr)

			code := tc.setup(t, th, th.BasicUser, sourceSession)

			beforeSessions, err := th.App.Srv().Store().Session().GetSessions(th.Context, th.BasicUser.Id)
			require.NoError(t, err)
			beforeIds := make([]string, len(beforeSessions))
			for i, session := range beforeSessions {
				beforeIds[i] = session.Id
			}

			mobileClient := th.CreateClient()
			_, resp, err := mobileClient.LoginWithMobileQRToken(context.Background(), code, mobileQRTestDeviceId(), "")
			CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
			CheckUnauthorizedStatus(t, resp)
			assert.NotContains(t, err.Error(), code)

			sessions, err := th.App.Srv().Store().Session().GetSessions(th.Context, th.BasicUser.Id)
			require.NoError(t, err)
			afterIds := make([]string, len(sessions))
			for i, session := range sessions {
				afterIds[i] = session.Id
			}
			assert.ElementsMatch(t, beforeIds, afterIds, "no session should have been created")
		})
	}

	t.Run("redeem rejected for a bot user", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		bot := th.CreateBotWithSystemAdminClient(t)
		botUser, appErr := th.App.GetUser(th.Context, bot.UserId)
		require.Nil(t, appErr)
		_, botSession := newSessionClient(t, th, botUser, &model.Session{})

		code := saveMobileQRToken(t, th, botUser, botSession.Id, model.GetMillis(), model.GetMillis()+60000)
		_, resp, err := th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "")
		CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
		CheckUnauthorizedStatus(t, resp)
		assert.NotContains(t, err.Error(), code)
	})
}

func TestMobileQRLoginPreview(t *testing.T) {
	mainHelper.Parallel(t)

	t.Run("returns who the code signs in and does not consume it", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		th.App.UpdateConfig(func(cfg *model.Config) { *cfg.TeamSettings.SiteName = "Preview Site" })
		_, appErr := th.App.PatchUser(th.Context, th.BasicUser.Id, &model.UserPatch{FirstName: new("Ada"), LastName: new("Lovelace")}, true)
		require.Nil(t, appErr)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)

		mobileClient := th.CreateClient()
		for range 2 {
			preview, resp, previewErr := mobileClient.PreviewMobileQRLoginToken(context.Background(), code)
			require.NoError(t, previewErr)
			CheckOKStatus(t, resp)
			assert.Equal(t, &model.MobileQRLoginPreview{
				Username:    th.BasicUser.Username,
				DisplayName: "Ada Lovelace",
				SiteName:    "Preview Site",
			}, preview)
		}

		result, _, err := mobileClient.LoginWithMobileQRToken(context.Background(), code, mobileQRTestDeviceId(), "")
		require.NoError(t, err, "previewing must not consume the code")
		require.NotEmpty(t, result.Token)

		_, resp, err := th.CreateClient().PreviewMobileQRLoginToken(context.Background(), code)
		CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
		CheckUnauthorizedStatus(t, resp)
	})

	t.Run("returns an empty display name when the user has no full name", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		_, appErr := th.App.PatchUser(th.Context, th.BasicUser.Id, &model.UserPatch{FirstName: new(""), LastName: new("")}, true)
		require.Nil(t, appErr)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)

		preview, _, err := th.CreateClient().PreviewMobileQRLoginToken(context.Background(), mobileQRTokenFromLink(t, created.Link))
		require.NoError(t, err)
		assert.Equal(t, th.BasicUser.Username, preview.Username)
		assert.Empty(t, preview.DisplayName)
	})

	t.Run("rejects an empty token", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		_, resp, err := th.CreateClient().PreviewMobileQRLoginToken(context.Background(), "")
		require.Error(t, err)
		CheckBadRequestStatus(t, resp)
	})

	t.Run("rejects malformed or wrong-type JSON body without consuming the code", func(t *testing.T) {
		mainHelper.Parallel(t)
		th := setupMobileQRLogin(t)

		created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		code := mobileQRTokenFromLink(t, created.Link)

		resp, postErr := th.CreateClient().DoAPIPost(context.Background(), "/users/login/mobile_qr/preview", `{"token":42}`)
		if resp != nil {
			defer resp.Body.Close()
		}
		require.Error(t, postErr)
		require.NotNil(t, resp)
		assert.Equal(t, http.StatusBadRequest, resp.StatusCode)

		preview, _, err := th.CreateClient().PreviewMobileQRLoginToken(context.Background(), code)
		require.NoError(t, err)
		assert.Equal(t, th.BasicUser.Username, preview.Username)
	})

	rejectedCases := []struct {
		name  string
		setup func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string
	}{
		{
			name: "unknown code",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				return model.NewRandomString(model.TokenSize)
			},
		},
		{
			name: "code of another type",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				extra, err := json.Marshal(model.MobileQRLoginTokenExtra{UserId: user.Id, SourceSessionId: sourceSession.Id, ExpiresAt: model.GetMillis() + 60000})
				require.NoError(t, err)
				other := model.NewToken(model.TokenTypeSSOCodeExchange, string(extra))
				require.NoError(t, th.App.Srv().Store().Token().Save(other))
				return other.Token
			},
		},
		{
			name: "expired code",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				return saveMobileQRToken(t, th, user, sourceSession.Id, model.GetMillis(), model.GetMillis()-1000)
			},
		},
		{
			name: "already redeemed code",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				code := mobileQRTokenFromLink(t, created.Link)
				_, _, err = th.CreateClient().LoginWithMobileQRToken(context.Background(), code, "", "")
				require.NoError(t, err)
				return code
			},
		},
		{
			name: "source session revoked",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				require.Nil(t, th.App.RevokeSession(th.Context, sourceSession))
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
		{
			name: "user deactivated",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				th.UpdateActiveUser(t, user, false)
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
		{
			name: "feature disabled",
			setup: func(t *testing.T, th *TestHelper, user *model.User, sourceSession *model.Session) string {
				created, _, err := th.Client.CreateMobileQRLoginToken(context.Background())
				require.NoError(t, err)
				th.App.UpdateConfig(func(cfg *model.Config) { *cfg.ServiceSettings.EnableMobileQRLogin = false })
				return mobileQRTokenFromLink(t, created.Link)
			},
		},
	}

	for _, tc := range rejectedCases {
		t.Run("rejected: "+tc.name, func(t *testing.T) {
			mainHelper.Parallel(t)
			th := setupMobileQRLogin(t)

			sourceSession, appErr := th.App.GetSession(th.Client.AuthToken)
			require.Nil(t, appErr)

			code := tc.setup(t, th, th.BasicUser, sourceSession)

			preview, resp, err := th.CreateClient().PreviewMobileQRLoginToken(context.Background(), code)
			CheckErrorID(t, err, "api.user.mobile_qr_login.invalid_token.app_error")
			CheckUnauthorizedStatus(t, resp)
			assert.Nil(t, preview)
			assert.NotContains(t, err.Error(), code)
		})
	}
}
