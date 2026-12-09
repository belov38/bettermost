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
	"time"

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

func TestHuaweiInitializeValidation(t *testing.T) {
	logger := newTestHuaweiLogger(t)

	t.Run("rejects missing required fields", func(t *testing.T) {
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
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				srv := NewHuaweiNotificationServer(tc.settings, logger, nil, nil, 30, 8)
				require.Error(t, srv.Initialize())
			})
		}
	})

	t.Run("defaults AppID to ClientID and normalizes urgency", func(t *testing.T) {
		srv := NewHuaweiNotificationServer(HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "109999999",
			ClientSecret: "secret-value",
			Urgency:      "high",
			Category:     "IM",
			TTL:          "86400s",
		}, logger, nil, nil, 30, 8)
		require.NoError(t, srv.Initialize())
		assert.Equal(t, defaultHuaweiAuthURL, srv.authURL)
		assert.Equal(t, defaultHuaweiAPIURL+"/v1/109999999/messages:send", srv.sendURL)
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

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		case "/v1/test-app-id/messages:send":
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
	srv := NewHuaweiNotificationServer(HuaweiPushSettings{
		Type:         "huawei_rn",
		AppID:        "test-app-id",
		ClientID:     "test-client-id",
		ClientSecret: "test-client-secret",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
		Urgency:      "HIGH",
		Category:     "IM",
		TTL:          "86400s",
	}, logger, nil, st, 10, 5)
	require.NoError(t, srv.Initialize())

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
	assert.Equal(t, "/v1/test-app-id/messages:send", receivedPath)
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

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		case "/v1/app-1/messages:send":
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

	srv := NewHuaweiNotificationServer(HuaweiPushSettings{
		Type:         "huawei_rn",
		AppID:        "app-1",
		ClientID:     "cid",
		ClientSecret: "sec",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
	}, newTestHuaweiLogger(t), nil, nil, 10, 5)
	require.NoError(t, srv.Initialize())

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "hms-device-1",
		Type:     model.PushTypeMessage,
	})
	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.Equal(t, int32(2), oauthCalls.Load())
	assert.Equal(t, int32(2), sendCalls.Load())
}

func TestHuaweiErrorCodeClassification(t *testing.T) {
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
			resp:           huaweiSendResponse{Code: huaweiCodeAllTokensInvalid, Msg: "Invalid tokens"},
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
		},
		{
			name:           "80100000 partial success with illegal token returns REMOVE",
			httpStatus:     http.StatusOK,
			resp:           huaweiSendResponse{Code: huaweiCodePartialSuccess, Msg: `{"success":0,"failure":1,"illegal_tokens":["hms-device-1"]}`},
			expectedStatus: PUSH_STATUS_REMOVE,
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
			resp:           huaweiSendResponse{Code: huaweiCodeInternalError, Msg: "Internal error"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  MAX_RETRIES,
		},
		{
			name:           "HTTP 503 retries MAX_RETRIES times",
			httpStatus:     http.StatusServiceUnavailable,
			resp:           huaweiSendResponse{Code: "", Msg: "Unavailable"},
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  MAX_RETRIES,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var sendCalls atomic.Int32
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

			srv := NewHuaweiNotificationServer(HuaweiPushSettings{
				Type:         "huawei_rn",
				AppID:        "app-1",
				ClientID:     "cid",
				ClientSecret: "sec",
				AuthURL:      ts.URL + "/oauth2/v3/token",
				APIURL:       ts.URL,
			}, newTestHuaweiLogger(t), nil, nil, 15, 5)
			require.NoError(t, srv.Initialize())

			resp := srv.SendNotification(2, &model.PushNotification{
				ServerId: "srv-1",
				DeviceId: "hms-device-1",
				Type:     model.PushTypeMessage,
			})
			assert.Equal(t, tc.expectedStatus, resp[PUSH_STATUS])
			assert.Equal(t, tc.expectedCalls, sendCalls.Load())
		})
	}
}

func TestServerRoutesHuaweiPlatformWithVersionSuffix(t *testing.T) {
	var receivedToken string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/oauth2/v3/token" {
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{AccessToken: "tok", ExpiresIn: 3600})
			return
		}
		var body huaweiSendRequest
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		if len(body.Message.Token) > 0 {
			receivedToken = body.Message.Token[0]
		}
		_ = json.NewEncoder(w).Encode(huaweiSendResponse{Code: huaweiCodeSuccess, Msg: "Success"})
	}))
	defer ts.Close()

	logger := newTestHuaweiLogger(t)
	huaweiTarget := NewHuaweiNotificationServer(HuaweiPushSettings{
		Type:         "huawei_rn",
		AppID:        "app-1",
		ClientID:     "cid",
		ClientSecret: "sec",
		AuthURL:      ts.URL + "/oauth2/v3/token",
		APIURL:       ts.URL,
	}, logger, nil, &stats{}, 10, 5)
	require.NoError(t, huaweiTarget.Initialize())

	srv := New(&ConfigPushProxy{}, logger)
	srv.pushTargets["huawei_rn"] = huaweiTarget

	payload, err := json.Marshal(model.PushNotification{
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
}

func TestHuaweiCheckCredentialExpiry(t *testing.T) {
	t.Run("logs error when OAuth credentials are rejected", func(t *testing.T) {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(huaweiOAuthResponse{
				Error:            1101,
				SubError:         20001,
				ErrorDescription: "invalid client_secret",
			})
		}))
		defer ts.Close()

		logger, logs := newCapturingLogger(t)
		srv := NewHuaweiNotificationServer(HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "super-secret-value",
			AuthURL:      ts.URL,
		}, logger, nil, nil, 5, 5)
		require.NoError(t, srv.Initialize())

		srv.checkCredentialExpiry()
		require.NoError(t, logger.Flush())

		output := logs.String()
		assert.Contains(t, output, "Huawei OAuth credentials rejected")
		assert.NotContains(t, output, "super-secret-value")
	})

	t.Run("logs warn when credential check times out", func(t *testing.T) {
		block := make(chan struct{})
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-block:
			case <-r.Context().Done():
			}
		}))
		defer func() {
			close(block)
			ts.Close()
		}()

		logger, logs := newCapturingLogger(t)
		srv := NewHuaweiNotificationServer(HuaweiPushSettings{
			Type:         "huawei_rn",
			ClientID:     "cid",
			ClientSecret: "sec",
			AuthURL:      ts.URL,
		}, logger, nil, nil, 1, 1)
		require.NoError(t, srv.Initialize())
		srv.sendTimeout = 100 * time.Millisecond

		srv.checkCredentialExpiry()
		require.NoError(t, logger.Flush())

		assert.Contains(t, logs.String(), "Huawei credential check timed out")
	})
}
