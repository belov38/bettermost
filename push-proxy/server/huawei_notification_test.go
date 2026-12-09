// Copyright (c) 2015 Mattermost, Inc. All Rights Reserved.
// See License.txt for license information.

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newTestHuaweiLogger(t *testing.T) *mlog.Logger {
	t.Helper()
	logger, err := mlog.NewLogger()
	require.NoError(t, err)
	return logger
}

func newTestHuaweiServerForTLS(t *testing.T, ts *httptest.Server, settings HuaweiPushSettings, logger *mlog.Logger, m *metrics, st *stats, sendTimeout, retryTimeout int) *HuaweiNotificationServer {
	t.Helper()
	srv := NewHuaweiNotificationServer(settings, logger, m, st, sendTimeout, retryTimeout)
	srv.httpTransport = ts.Client().Transport
	require.NoError(t, srv.Initialize())
	return srv
}

func TestHuaweiInitializeValidation(t *testing.T) {
	logger := newTestHuaweiLogger(t)

	t.Run("rejects missing required fields and insecure URLs", func(t *testing.T) {
		cases := []struct {
			name     string
			settings HuaweiPushSettings
		}{
			{
				name:     "missing Type",
				settings: HuaweiPushSettings{ClientID: "cid", ClientSecret: "sec"},
			},
			{
				name:     "missing ClientID",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientSecret: "sec"},
			},
			{
				name:     "missing ClientSecret",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid"},
			},
			{
				name:     "invalid Urgency",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", Urgency: "URGENT"},
			},
			{
				name:     "http AuthURL rejected",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", AuthURL: "http://oauth-login.cloud.huawei.com/oauth2/v3/token"},
			},
			{
				name:     "http APIURL rejected",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", APIURL: "http://push-api.cloud.huawei.com"},
			},
			{
				name:     "relative AuthURL rejected",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", AuthURL: "/oauth2/v3/token"},
			},
			{
				name:     "schemeless APIURL rejected",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", APIURL: "https:///missing-host"},
			},
			{
				name:     "AuthURL with userinfo rejected",
				settings: HuaweiPushSettings{Type: "huawei_rn", ClientID: "cid", ClientSecret: "sec", AuthURL: "https://user:pass@oauth-login.cloud.huawei.com/oauth2/v3/token"},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				srv := NewHuaweiNotificationServer(tc.settings, logger, nil, nil, 30, 8)
				require.Error(t, srv.Initialize())
			})
		}
	})

	t.Run("uses OAuth ClientID in v1 send URL even when AppID differs", func(t *testing.T) {
		srv := NewHuaweiNotificationServer(HuaweiPushSettings{
			Type:         "huawei_rn",
			AppID:        "app-id-different",
			ClientID:     "oauth-client-id-123",
			ClientSecret: "secret-value",
			Urgency:      "high",
			Category:     "IM",
			TTL:          "86400s",
		}, logger, nil, nil, 30, 8)
		require.NoError(t, srv.Initialize())
		assert.Equal(t, defaultHuaweiAuthURL, srv.authURL)
		assert.Equal(t, defaultHuaweiAPIURL+"/v1/oauth-client-id-123/messages:send", srv.sendURL)
		assert.Equal(t, "HIGH", srv.urgency)
		assert.Equal(t, "IM", srv.category)
		assert.Equal(t, "86400s", srv.ttl)
	})
}

func TestHuaweiSendNotificationPayloadAndOAuthCaching(t *testing.T) {
	var oauthCalls atomic.Int32
	var receivedBody huaweiSendRequest
	var receivedAuth string
	var receivedPath string

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/v3/token":
			oauthCalls.Add(1)
			require.NoError(t, r.ParseForm())
			assert.Equal(t, "client_credentials", r.Form.Get("grant_type"))
			assert.Equal(t, "test-client-id", r.Form.Get("client_id"))
			assert.Equal(t, "test-client-secret", r.Form.Get("client_secret"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{
				AccessToken: "cached-access-token",
				ExpiresIn:   3600,
				TokenType:   "Bearer",
			})
		case "/v1/test-client-id/messages:send":
			receivedAuth = r.Header.Get("Authorization")
			receivedPath = r.URL.Path
			require.NoError(t, json.NewDecoder(r.Body).Decode(&receivedBody))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(huaweiSendResponse{
				Code:      huaweiCodeSuccess,
				Msg:       "Success",
				RequestID: "req-1",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	logger := newTestHuaweiLogger(t)
	st := &stats{}
	srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
		Type:         "huawei_rn",
		AppID:        "distinct-app-id",
		ClientID:     "test-client-id",
		ClientSecret: "test-client-secret",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
		Urgency:      "HIGH",
		Category:     "IM",
		TTL:          "86400s",
	}, logger, nil, st, 10, 5)

	// Full message notification with emoji and signature
	msg := &model.PushNotification{
		AckId:            "ack-123",
		Platform:         "huawei_rn",
		ServerId:         "srv-1",
		DeviceId:         "IQAAAACy0:hms-token-1",
		Type:             model.PushTypeMessage,
		Version:          model.PushMessageV2,
		ChannelId:        "ch-1",
		ChannelName:      "Town Square",
		TeamId:           "team-1",
		PostId:           "post-1",
		RootId:           "root-1",
		SenderId:         "user-1",
		SenderName:       "alice",
		Message:          "Hello :smile:",
		Badge:            3,
		Category:         model.CategoryCanReply,
		IsCRTEnabled:     true,
		Signature:        "jwt-sig-1",
		OverrideUsername: "bot",
		OverrideIconURL:  "https://example.com/icon.png",
		FromWebhook:      "true",
	}

	resp := srv.SendNotification(2, msg)
	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, int32(1), oauthCalls.Load())
	assert.Equal(t, "Bearer cached-access-token", receivedAuth)
	assert.Equal(t, "/v1/test-client-id/messages:send", receivedPath)
	assert.False(t, receivedBody.ValidateOnly)
	assert.Equal(t, []string{"IQAAAACy0:hms-token-1"}, receivedBody.Message.Token)
	require.NotNil(t, receivedBody.Message.Android)
	assert.Equal(t, "HIGH", receivedBody.Message.Android.Urgency)
	assert.Equal(t, "IM", receivedBody.Message.Android.Category)
	assert.Equal(t, "86400s", receivedBody.Message.Android.TTL)

	var data map[string]string
	require.NoError(t, json.Unmarshal([]byte(receivedBody.Message.Data), &data))
	assert.Equal(t, "ack-123", data["ack_id"])
	assert.Equal(t, model.PushTypeMessage, data["type"])
	assert.Equal(t, "v2", data["version"])
	assert.Equal(t, "ch-1", data["channel_id"])
	assert.Equal(t, "Town Square", data["channel_name"])
	assert.Equal(t, "root-1", data["root_id"])
	assert.Equal(t, "3", data["badge"])
	assert.Equal(t, "true", data["is_crt_enabled"])
	assert.Equal(t, "jwt-sig-1", data["signature"])
	assert.Equal(t, "alice", data["sender_name"])
	assert.NotContains(t, data["message"], ":smile:")

	// ID-loaded notification must reuse cached OAuth token and preserve ID-loaded semantics
	idLoadedMsg := &model.PushNotification{
		AckId:      "ack-456",
		Platform:   "huawei_rn",
		ServerId:   "srv-1",
		DeviceId:   "IQAAAACy0:hms-token-1",
		Type:       model.PushTypeMessage,
		ChannelId:  "ch-1",
		PostId:     "post-2",
		TeamId:     "team-1",
		SenderId:   "user-2",
		SenderName: "should-not-leak",
		Message:    "You have a new message",
		Badge:      -1,
		IsIdLoaded: true,
	}

	resp = srv.SendNotification(2, idLoadedMsg)
	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, int32(1), oauthCalls.Load(), "OAuth token should remain cached across sends")

	var idData map[string]string
	require.NoError(t, json.Unmarshal([]byte(receivedBody.Message.Data), &idData))
	assert.Equal(t, "true", idData["id_loaded"])
	assert.Equal(t, "Someone", idData["sender_name"])
	assert.Equal(t, "NO_SIGNATURE", idData["signature"])
	assert.Equal(t, "post-2", idData["post_id"])
	_, hasBadge := idData["badge"]
	assert.False(t, hasBadge)
	_, hasChannelName := idData["channel_name"]
	assert.False(t, hasChannelName)

	androidSends, _, _ := st.swap()
	assert.Equal(t, int64(2), androidSends)
}

func TestHuaweiOAuthTokenRefreshOnExpiredCode(t *testing.T) {
	var oauthCalls atomic.Int32
	var sendCalls atomic.Int32

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/oauth2/v3/token":
			n := oauthCalls.Add(1)
			token := "stale-token"
			if n > 1 {
				token = "fresh-token"
			}
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{
				AccessToken: token,
				ExpiresIn:   3600,
				TokenType:   "Bearer",
			})
		case "/v1/cid/messages:send":
			sendCalls.Add(1)
			if r.Header.Get("Authorization") == "Bearer stale-token" {
				_ = json.NewEncoder(w).Encode(huaweiSendResponse{
					Code:      huaweiCodeOAuthTokenExpired,
					Msg:       "OAuth Token expired",
					RequestID: "req-exp",
				})
				return
			}
			assert.Equal(t, "Bearer fresh-token", r.Header.Get("Authorization"))
			_ = json.NewEncoder(w).Encode(huaweiSendResponse{
				Code:      huaweiCodeSuccess,
				Msg:       "Success",
				RequestID: "req-ok",
			})
		}
	}))
	defer ts.Close()

	srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
		Type:         "huawei_rn",
		ClientID:     "cid",
		ClientSecret: "sec",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
	}, newTestHuaweiLogger(t), nil, nil, 10, 5)

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "hms-device-1",
		Type:     model.PushTypeMessage,
	})
	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, int32(2), oauthCalls.Load())
	assert.Equal(t, int32(2), sendCalls.Load())
}

func TestHuaweiOAuthRetriesOnTransient503Html(t *testing.T) {
	var oauthCalls atomic.Int32
	var sendCalls atomic.Int32

	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/v3/token":
			n := oauthCalls.Add(1)
			if n == 1 {
				w.Header().Set("Content-Type", "text/html")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte("<html><body>503 Service Unavailable sensitive-gateway-detail</body></html>"))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{
				AccessToken: "recovered-token",
				ExpiresIn:   3600,
				TokenType:   "Bearer",
			})
		case "/v1/cid/messages:send":
			sendCalls.Add(1)
			assert.Equal(t, "Bearer recovered-token", r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(huaweiSendResponse{
				Code:      huaweiCodeSuccess,
				Msg:       "Success",
				RequestID: "req-ok",
			})
		}
	}))
	defer ts.Close()

	logger, logs := newCapturingLogger(t)
	srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
		Type:         "huawei_rn",
		ClientID:     "cid",
		ClientSecret: "sec",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
	}, logger, nil, nil, 15, 5)

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "hms-device-1",
		Type:     model.PushTypeMessage,
	})
	require.NoError(t, logger.Flush())

	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, int32(2), oauthCalls.Load(), "503 HTML from OAuth must be retried")
	assert.Equal(t, int32(1), sendCalls.Load())
	assert.NotContains(t, logs.String(), "sensitive-gateway-detail")
}

func TestHuaweiErrorCodeClassification(t *testing.T) {
	const rawDeviceToken = "IQAAAACy0:raw-device-token-secret-999999"

	cases := []struct {
		name           string
		httpStatus     int
		resp           huaweiSendResponse
		expectedStatus string
		expectedCalls  int32
	}{
		{
			name:           "80300007 invalid token returns REMOVE without retry",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeAllTokensInvalid, Msg: "Invalid tokens: " + rawDeviceToken},
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
		},
		{
			name:           "80100000 partial success with matching illegal token returns REMOVE",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodePartialSuccess, Msg: `{"success":0,"failure":1,"illegal_tokens":["` + rawDeviceToken + `"]}`},
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
		},
		{
			name:           "80100000 partial failure without matching illegal token returns FAIL (not REMOVE)",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodePartialSuccess, Msg: `{"success":0,"failure":1,"illegal_tokens":["some-other-token"]}`},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "80100000 partial failure with empty illegal_tokens returns FAIL (not REMOVE)",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodePartialSuccess, Msg: `{"success":0,"failure":1}`},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "80300011 high-priority unauthorized returns FAIL without REMOVE",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeHighPriorityDenied, Msg: "High priority permission required"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "80300002 no push permission returns FAIL without REMOVE",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeNoPermission, Msg: "No permission"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "80300005 quota exceeded returns FAIL without retry",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeQuotaExceeded, Msg: "Quota exceeded"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "80300008 message too large returns FAIL without retry",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeMessageTooLarge, Msg: "Payload too large"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
		},
		{
			name:           "81000001 internal error retries MAX_RETRIES times",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodeInternalError, Msg: "Internal error raw-leak-check"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  MAX_RETRIES,
		},
		{
			name:           "HTTP 503 retries MAX_RETRIES times",
			httpStatus:     http.StatusServiceUnavailable,
			resp:           huaweiSendResponse{Code: "", Msg: "Unavailable raw-leak-check"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  MAX_RETRIES,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var sendCalls atomic.Int32
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/oauth2/v3/token" {
					_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{AccessToken: "tok", ExpiresIn: 3600})
					return
				}
				sendCalls.Add(1)
				w.WriteHeader(tc.httpStatus)
				_ = json.NewEncoder(w).Encode(tc.resp)
			}))
			defer ts.Close()

			logger, logs := newCapturingLogger(t)
			srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
				Type:         "huawei_rn",
				ClientID:     "cid",
				ClientSecret: "sec",
				AuthURL:      ts.URL + "/oauth2/v3/token",
				APIURL:       ts.URL,
			}, logger, nil, nil, 15, 5)

			resp := srv.SendNotification(2, &model.PushNotification{
				ServerId: "srv-1",
				DeviceId: rawDeviceToken,
				Type:     model.PushTypeMessage,
			})
			require.NoError(t, logger.Flush())

			assert.Equal(t, tc.expectedStatus, resp[PUSH_STATUS])
			assert.Equal(t, tc.expectedCalls, sendCalls.Load())
			// Never log raw device tokens (e.g. from illegal_tokens) or raw upstream resp.Msg text.
			assert.NotContains(t, logs.String(), rawDeviceToken)
			assert.NotContains(t, logs.String(), "raw-leak-check")
			assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], rawDeviceToken)
			assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], "raw-leak-check")
		})
	}
}

func TestServerRoutesHuaweiPlatformWithVersionSuffixAndAckPlatform(t *testing.T) {
	var receivedToken string
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/oauth2/v3/token" {
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{AccessToken: "tok", ExpiresIn: 3600})
			return
		}
		assert.Equal(t, "/v1/cid/messages:send", r.URL.Path)
		var body huaweiSendRequest
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		if len(body.Message.Token) > 0 {
			receivedToken = body.Message.Token[0]
		}
		_ = json.NewEncoder(w).Encode(huaweiSendResponse{Code: huaweiCodeSuccess, Msg: "Success"})
	}))
	defer ts.Close()

	logger := newTestHuaweiLogger(t)
	m := newMetrics()
	defer m.shutdown()

	huaweiTarget := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
		Type:         "huawei_rn",
		ClientID:     "cid",
		ClientSecret: "sec",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
	}, logger, m, &stats{}, 10, 5)

	srv := New(&ConfigPushProxy{}, logger)
	srv.metrics = m
	srv.pushTargets["huawei_rn"] = huaweiTarget

	payload, err := json.Marshal(model.PushNotification{
		AckId:    "ack-hms-1",
		ServerId: "srv-1",
		Platform: "huawei_rn-v2",
		DeviceId: "IQAAAACy0:target-token",
		Type:     model.PushTypeMessage,
		Message:  "hello",
	})
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/send_push", bytes.NewReader(payload))
	rec := httptest.NewRecorder()
	srv.handleSendNotification(rec, req)

	resp := PushResponseFromJson(rec.Body)
	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, "IQAAAACy0:target-token", receivedToken)

	// ACK sent with platform="huawei" must align with send-with-ack metrics under platform="huawei".
	ackPayload, err := json.Marshal(model.PushNotificationAck{
		Id:               "ack-hms-1",
		ClientPlatform:   pushNotifyHuawei,
		NotificationType: model.PushTypeMessage,
	})
	require.NoError(t, err)
	ackReq := httptest.NewRequest(http.MethodPost, "/api/v1/ack", bytes.NewReader(ackPayload))
	ackRec := httptest.NewRecorder()
	srv.handleAckNotification(ackRec, ackReq)
	ackResp := PushResponseFromJson(ackRec.Body)
	assert.Equal(t, PUSH_STATUS_OK, ackResp[PUSH_STATUS])
}

func TestHuaweiCheckCredentialExpiry(t *testing.T) {
	t.Run("logs error when OAuth credentials are rejected without leaking secret or description", func(t *testing.T) {
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":1101,"sub_error":20001,"error_description":"sensitive-oauth-description"}`))
		}))
		defer ts.Close()

		logger, logs := newCapturingLogger(t)
		srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "super-secret-value",
			AuthURL:      ts.URL,
		}, logger, nil, nil, 5, 5)

		srv.checkCredentialExpiry()
		require.NoError(t, logger.Flush())

		output := logs.String()
		assert.Contains(t, output, "Huawei OAuth credentials rejected")
		assert.NotContains(t, output, "super-secret-value")
		assert.NotContains(t, output, "sensitive-oauth-description")
	})

	t.Run("logs warn when credential check times out or hits transient 503", func(t *testing.T) {
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("<html>503 temporary</html>"))
		}))
		defer ts.Close()

		logger, logs := newCapturingLogger(t)
		srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "sec",
			AuthURL:      ts.URL,
		}, logger, nil, nil, 1, 1)

		srv.checkCredentialExpiry()
		require.NoError(t, logger.Flush())

		assert.Contains(t, logs.String(), "Huawei credential check failed with transient error")
		assert.NotContains(t, logs.String(), "503 temporary")
	})
}

func TestHuaweiRejectsRedirects(t *testing.T) {
	t.Run("rejects OAuth downgrade redirect without following", func(t *testing.T) {
		var redirectTargetCalls atomic.Int32
		plainTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			redirectTargetCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer plainTarget.Close()

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, plainTarget.URL+"/steal-creds", http.StatusFound)
		}))
		defer ts.Close()

		logger, logs := newCapturingLogger(t)
		srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "top-secret-value",
			AuthURL:      ts.URL + "/oauth2/v3/token",
			APIURL:       ts.URL,
		}, logger, nil, nil, 10, 5)

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "hms-device-1",
			Type:     model.PushTypeMessage,
		})
		require.NoError(t, logger.Flush())

		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, int32(0), redirectTargetCalls.Load(), "OAuth redirect target must never be called")
		assert.NotContains(t, logs.String(), "steal-creds")
		assert.NotContains(t, logs.String(), "top-secret-value")
	})

	t.Run("rejects push send redirect without forwarding bearer token", func(t *testing.T) {
		var redirectTargetCalls atomic.Int32
		plainTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			redirectTargetCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer plainTarget.Close()

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/oauth2/v3/token" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{AccessToken: "bearer-secret", ExpiresIn: 3600})
				return
			}
			http.Redirect(w, r, plainTarget.URL+"/steal-bearer", http.StatusTemporaryRedirect)
		}))
		defer ts.Close()

		logger, logs := newCapturingLogger(t)
		srv := newTestHuaweiServerForTLS(t, ts, HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "sec",
			AuthURL:      ts.URL + "/oauth2/v3/token",
			APIURL:       ts.URL,
		}, logger, nil, nil, 10, 5)

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "hms-device-1",
			Type:     model.PushTypeMessage,
		})
		require.NoError(t, logger.Flush())

		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, int32(0), redirectTargetCalls.Load(), "push redirect target must never be called")
		assert.NotContains(t, logs.String(), "steal-bearer")
		assert.NotContains(t, logs.String(), "bearer-secret")
	})
}
