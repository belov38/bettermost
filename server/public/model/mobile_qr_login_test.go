// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBuildMobileQRLoginLink(t *testing.T) {
	testCases := []struct {
		name      string
		siteURL   string
		token     string
		expected  string
		expectErr bool
	}{
		{name: "plain host", siteURL: "https://chat.example.com", token: "abc", expected: "bettermost://chat.example.com/login/mobile_qr?t=abc"},
		{name: "trailing slash", siteURL: "https://chat.example.com/", token: "abc", expected: "bettermost://chat.example.com/login/mobile_qr?t=abc"},
		{name: "subpath with trailing slash", siteURL: "https://chat.example.com/mm/", token: "abc", expected: "bettermost://chat.example.com/mm/login/mobile_qr?t=abc"},
		{name: "nested subpath", siteURL: "https://chat.example.com/a/b", token: "abc", expected: "bettermost://chat.example.com/a/b/login/mobile_qr?t=abc"},
		{name: "port is kept", siteURL: "http://localhost:8065", token: "abc", expected: "bettermost://localhost:8065/login/mobile_qr?t=abc"},
		{name: "surrounding whitespace", siteURL: " https://chat.example.com/mm/ ", token: "abc", expected: "bettermost://chat.example.com/mm/login/mobile_qr?t=abc"},
		{name: "token is query escaped", siteURL: "https://chat.example.com", token: "a b&c=d", expected: "bettermost://chat.example.com/login/mobile_qr?t=a+b%26c%3Dd"},
		{name: "empty site URL", siteURL: "", token: "abc", expectErr: true},
		{name: "site URL without host", siteURL: "/mm", token: "abc", expectErr: true},
		{name: "invalid site URL", siteURL: "https://[::1", token: "abc", expectErr: true},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			link, err := BuildMobileQRLoginLink(tc.siteURL, tc.token)
			if tc.expectErr {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.expected, link)
		})
	}
}

func TestMobileQRLoginTokenIsExpired(t *testing.T) {
	token := NewToken(TokenTypeMobileQRLogin, "{}")
	assert.False(t, token.IsExpired())

	token.CreateAt = GetMillis() - MobileQRLoginMaxExpiryTime - 1000
	assert.True(t, token.IsExpired())
}

func TestMobileQRLoginConfig(t *testing.T) {
	for _, isUpdate := range []bool{false, true} {
		t.Run(fmt.Sprintf("defaults (isUpdate=%v)", isUpdate), func(t *testing.T) {
			s := &ServiceSettings{}
			s.SetDefaults(isUpdate)
			require.NotNil(t, s.EnableMobileQRLogin)
			assert.True(t, *s.EnableMobileQRLogin)
			require.NotNil(t, s.MobileQRLoginTokenExpirySeconds)
			assert.Equal(t, 90, *s.MobileQRLoginTokenExpirySeconds)
		})
	}

	for _, tc := range []struct {
		seconds int
		valid   bool
	}{
		{seconds: 0, valid: false},
		{seconds: 59, valid: false},
		{seconds: 60, valid: true},
		{seconds: 90, valid: true},
		{seconds: 120, valid: true},
		{seconds: 121, valid: false},
	} {
		t.Run(fmt.Sprintf("expiry %d seconds", tc.seconds), func(t *testing.T) {
			c := &Config{}
			c.SetDefaults()
			*c.ServiceSettings.MobileQRLoginTokenExpirySeconds = tc.seconds

			appErr := c.ServiceSettings.isValid()
			if tc.valid {
				assert.Nil(t, appErr)
				return
			}
			require.NotNil(t, appErr)
			assert.Equal(t, "model.config.is_valid.service_settings.mobile_qr_login_token_expiry_seconds.app_error", appErr.Id)
		})
	}
}

func TestClient4MobileQRLogin(t *testing.T) {
	t.Run("CreateMobileQRLoginToken", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, http.MethodPost, r.Method)
			assert.Equal(t, APIURLSuffix+"/users/me/mobile_login_token", r.URL.Path)
			require.NoError(t, json.NewEncoder(w).Encode(&MobileQRLoginToken{
				Link:      "bettermost://chat.example.com/login/mobile_qr?t=abc",
				QRCode:    "cXI=",
				ExpiresAt: 123456,
				ExpiresIn: 90,
				SessionId: "sess1",
			}))
		}))
		defer srv.Close()

		client := NewAPIv4Client(srv.URL)
		token, resp, err := client.CreateMobileQRLoginToken(context.Background())
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, &MobileQRLoginToken{
			Link:      "bettermost://chat.example.com/login/mobile_qr?t=abc",
			QRCode:    "cXI=",
			ExpiresAt: 123456,
			ExpiresIn: 90,
			SessionId: "sess1",
		}, token)
	})

	t.Run("PreviewMobileQRLoginToken", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, http.MethodPost, r.Method)
			assert.Equal(t, APIURLSuffix+"/users/login/mobile_qr/preview", r.URL.Path)
			var body map[string]string
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			assert.Equal(t, "tok1", body["token"])
			require.NoError(t, json.NewEncoder(w).Encode(&MobileQRLoginPreview{
				Username:    "ada",
				DisplayName: "Ada Lovelace",
				SiteName:    "Bettermost",
			}))
		}))
		defer srv.Close()

		client := NewAPIv4Client(srv.URL)
		preview, resp, err := client.PreviewMobileQRLoginToken(context.Background(), "tok1")
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, &MobileQRLoginPreview{
			Username:    "ada",
			DisplayName: "Ada Lovelace",
			SiteName:    "Bettermost",
		}, preview)
	})

	t.Run("LoginWithMobileQRToken", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, http.MethodPost, r.Method)
			assert.Equal(t, APIURLSuffix+"/users/login/mobile_qr", r.URL.Path)
			var body map[string]string
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			assert.Equal(t, map[string]string{
				"token":          "tok1",
				"device_id":      "android_rn:dev1",
				"voip_device_id": "apple_rn:voip1",
			}, body)
			w.Header().Set(HeaderToken, "session_tok")
			require.NoError(t, json.NewEncoder(w).Encode(&MobileQRLoginResponse{
				Token: "session_tok",
				Csrf:  "csrf_tok",
			}))
		}))
		defer srv.Close()

		client := NewAPIv4Client(srv.URL)
		res, resp, err := client.LoginWithMobileQRToken(context.Background(), "tok1", "android_rn:dev1", "apple_rn:voip1")
		require.NoError(t, err)
		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Equal(t, "session_tok", client.AuthToken)
		assert.Equal(t, HeaderBearer, client.AuthType)
		assert.Equal(t, &MobileQRLoginResponse{
			Token: "session_tok",
			Csrf:  "csrf_tok",
		}, res)
	})

	t.Run("LoginWithMobileQRToken leaves auth state unchanged on invalid 200 responses", func(t *testing.T) {
		cases := []struct {
			name        string
			headerToken string
			body        string
		}{
			{name: "truncated json", headerToken: "session_tok", body: `{"token":"session_tok"`},
			{name: "empty body", headerToken: "session_tok", body: ""},
			{name: "null body", headerToken: "session_tok", body: "null"},
			{name: "empty token", headerToken: "session_tok", body: `{"token":"","csrf":"csrf_tok"}`},
			{name: "mismatched header token", headerToken: "header_tok", body: `{"token":"body_tok","csrf":"csrf_tok"}`},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if tc.headerToken != "" {
						w.Header().Set(HeaderToken, tc.headerToken)
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(tc.body))
				}))
				defer srv.Close()

				client := NewAPIv4Client(srv.URL)
				client.AuthToken = "existing_tok"
				client.AuthType = HeaderBearer

				res, _, err := client.LoginWithMobileQRToken(context.Background(), "tok1", "", "")
				require.Error(t, err)
				assert.Nil(t, res)
				assert.Equal(t, "existing_tok", client.AuthToken)
				assert.Equal(t, HeaderBearer, client.AuthType)
			})
		}
	})
}
