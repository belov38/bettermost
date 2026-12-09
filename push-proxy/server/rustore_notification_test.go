// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See License.txt for license information.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
)

func TestRuStoreInitialize(t *testing.T) {
	logger, err := mlog.NewLogger()
	require.NoError(t, err)

	t.Run("missing Type fails", func(t *testing.T) {
		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			ProjectID:    "proj-1",
			ServiceToken: "secret-token",
		}, logger, nil, nil, 30, 8)
		require.Error(t, srv.Initialize())
	})

	t.Run("missing ProjectId fails", func(t *testing.T) {
		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ServiceToken: "secret-token",
		}, logger, nil, nil, 30, 8)
		require.Error(t, srv.Initialize())
	})

	t.Run("missing ServiceToken and ServiceTokenFile fails", func(t *testing.T) {
		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:      pushNotifyRuStoreReactNative,
			ProjectID: "proj-1",
		}, logger, nil, nil, 30, 8)
		require.Error(t, srv.Initialize())
	})

	t.Run("loads token from ServiceTokenFile and trims whitespace", func(t *testing.T) {
		f, err := os.CreateTemp(t.TempDir(), "rustore-token-*")
		require.NoError(t, err)
		_, err = f.WriteString("  file-service-token\n")
		require.NoError(t, err)
		require.NoError(t, f.Close())

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:             pushNotifyRuStoreReactNative,
			ProjectID:        "proj-1",
			ServiceTokenFile: f.Name(),
		}, logger, nil, nil, 30, 8)
		require.NoError(t, srv.Initialize())
		assert.Equal(t, "file-service-token", srv.serviceToken)
		assert.Equal(t, defaultRuStoreEndpoint, srv.endpoint)
	})

	t.Run("empty ServiceTokenFile fails", func(t *testing.T) {
		f, err := os.CreateTemp(t.TempDir(), "rustore-empty-*")
		require.NoError(t, err)
		_, err = f.WriteString("   \n")
		require.NoError(t, err)
		require.NoError(t, f.Close())

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:             pushNotifyRuStoreReactNative,
			ProjectID:        "proj-1",
			ServiceTokenFile: f.Name(),
		}, logger, nil, nil, 30, 8)
		require.Error(t, srv.Initialize())
	})

	t.Run("non-HTTPS and malformed Endpoints fail", func(t *testing.T) {
		for _, badEndpoint := range []string{
			"ftp://invalid",
			"http://vkpns.rustore.ru",
			"https://user:pass@vkpns.rustore.ru",
			"https://vkpns.rustore.ru?foo=bar",
			"https://vkpns.rustore.ru#frag",
			"/relative/path",
		} {
			srv := NewRuStoreNotificationServer(RuStorePushSettings{
				Type:         pushNotifyRuStoreReactNative,
				ProjectID:    "proj-1",
				ServiceToken: "secret-token",
				Endpoint:     badEndpoint,
			}, logger, nil, nil, 30, 8)
			require.Error(t, srv.Initialize(), "expected endpoint %q to be rejected", badEndpoint)
		}
	})
}

func newTestRuStoreServer(
	t *testing.T,
	handler http.HandlerFunc,
	m *metrics,
	st *stats,
) (*RuStoreNotificationServer, *httptest.Server) {
	t.Helper()

	ts := httptest.NewTLSServer(handler)
	t.Cleanup(ts.Close)

	logger, err := mlog.NewLogger()
	require.NoError(t, err)

	srv := NewRuStoreNotificationServer(RuStorePushSettings{
		Type:         pushNotifyRuStoreReactNative,
		ProjectID:    "project-42",
		ServiceToken: "s2s-secret-token",
		Endpoint:     ts.URL,
	}, logger, m, st, 30, 8)
	srv.httpClient = ts.Client()
	require.NoError(t, srv.Initialize())
	return srv, ts
}

func TestRuStoreSendNotificationFullAndIdLoadedPayloads(t *testing.T) {
	t.Run("sends data-only message with Bearer auth and FCM-parity fields", func(t *testing.T) {
		var gotPath, gotAuth, gotContentType string
		var gotBody map[string]any

		m := newMetrics()
		defer m.shutdown()
		st := &stats{}

		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			gotAuth = r.Header.Get("Authorization")
			gotContentType = r.Header.Get("Content-Type")
			raw, err := io.ReadAll(r.Body)
			require.NoError(t, err)
			require.NoError(t, json.Unmarshal(raw, &gotBody))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"OK"}`))
		}, m, st)

		msg := &model.PushNotification{
			AckId:            "ack-1",
			Platform:         pushNotifyRuStoreReactNative,
			ServerId:         "srv-1",
			DeviceId:         "rustore-device-token-1234567890",
			PostId:           "post-1",
			RootId:           "root-1",
			ChannelId:        "chan-1",
			ChannelName:      "Town Square",
			TeamId:           "team-1",
			Type:             model.PushTypeMessage,
			SubType:          model.PushSubTypeCalls,
			SenderId:         "user-1",
			SenderName:       "Alice",
			Message:          "Hello :smile:",
			Badge:            3,
			Category:         model.CategoryCanReply,
			Version:          "2",
			IsCRTEnabled:     true,
			Signature:        "signed-jwt",
			OverrideUsername: "bot",
			OverrideIconURL:  "https://example.com/icon.png",
			FromWebhook:      "true",
		}

		resp := srv.SendNotification(2, msg)
		require.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])

		assert.Equal(t, "/v1/projects/project-42/messages:send", gotPath)
		assert.Equal(t, "Bearer s2s-secret-token", gotAuth)
		assert.Equal(t, "application/json", gotContentType)

		messageMap, ok := gotBody["message"].(map[string]any)
		require.True(t, ok)
		assert.Equal(t, "rustore-device-token-1234567890", messageMap["token"])
		assert.NotContains(t, messageMap, "notification", "must send data-only payload so client controls rendering and visibility")

		dataMap, ok := messageMap["data"].(map[string]any)
		require.True(t, ok)
		assert.Equal(t, "ack-1", dataMap["ack_id"])
		assert.Equal(t, model.PushTypeMessage, dataMap["type"])
		assert.Equal(t, string(model.PushSubTypeCalls), dataMap["sub_type"])
		assert.Equal(t, "2", dataMap["version"])
		assert.Equal(t, "chan-1", dataMap["channel_id"])
		assert.Equal(t, "true", dataMap["is_crt_enabled"])
		assert.Equal(t, "srv-1", dataMap["server_id"])
		assert.Equal(t, model.CategoryCanReply, dataMap["category"])
		assert.Equal(t, "3", dataMap["badge"])
		assert.Equal(t, "root-1", dataMap["root_id"])
		assert.Equal(t, "signed-jwt", dataMap["signature"])
		assert.Equal(t, "team-1", dataMap["team_id"])
		assert.Equal(t, "user-1", dataMap["sender_id"])
		assert.Equal(t, "Alice", dataMap["sender_name"])
		assert.Equal(t, "Town Square", dataMap["channel_name"])
		assert.Equal(t, "post-1", dataMap["post_id"])
		assert.Equal(t, "bot", dataMap["override_username"])
		assert.Equal(t, "https://example.com/icon.png", dataMap["override_icon_url"])
		assert.Equal(t, "true", dataMap["from_webhook"])
		assert.NotContains(t, dataMap, "id_loaded")

		androidSends, _, _ := st.swap()
		assert.Equal(t, int64(1), androidSends)
		assert.Equal(t, float64(1), testutil.ToFloat64(m.metricSuccessWithAck.WithLabelValues(pushNotifyRuStore, model.PushTypeMessage, "")))
	})

	t.Run("preserves ID-loaded payload without leaking message body or channel name", func(t *testing.T) {
		var gotBody map[string]any
		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, r *http.Request) {
			require.NoError(t, json.NewDecoder(r.Body).Decode(&gotBody))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"OK"}`))
		}, nil, nil)

		msg := &model.PushNotification{
			AckId:       "ack-id-loaded",
			ServerId:    "srv-1",
			DeviceId:    "rustore-token",
			PostId:      "post-99",
			ChannelId:   "chan-99",
			ChannelName: "Secret Channel",
			TeamId:      "team-99",
			Type:        model.PushTypeMessage,
			SenderId:    "user-99",
			SenderName:  "Bob",
			Message:     "You have a new message",
			Badge:       -1,
			IsIdLoaded:  true,
		}

		resp := srv.SendNotification(2, msg)
		require.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])

		dataMap := gotBody["message"].(map[string]any)["data"].(map[string]any)
		assert.Equal(t, "true", dataMap["id_loaded"])
		assert.Equal(t, "Someone", dataMap["sender_name"])
		assert.Equal(t, "post-99", dataMap["post_id"])
		assert.Equal(t, "You have a new message", dataMap["message"])
		assert.Equal(t, "NO_SIGNATURE", dataMap["signature"])
		assert.NotContains(t, dataMap, "channel_name")
		assert.NotContains(t, dataMap, "badge")
	})

	t.Run("sends clear notification without message fields", func(t *testing.T) {
		var gotBody map[string]any
		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, r *http.Request) {
			require.NoError(t, json.NewDecoder(r.Body).Decode(&gotBody))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"OK"}`))
		}, nil, nil)

		msg := &model.PushNotification{
			ServerId:  "srv-1",
			DeviceId:  "rustore-token",
			ChannelId: "chan-1",
			Type:      model.PushTypeClear,
			Badge:     0,
		}

		resp := srv.SendNotification(2, msg)
		require.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])

		dataMap := gotBody["message"].(map[string]any)["data"].(map[string]any)
		assert.Equal(t, model.PushTypeClear, dataMap["type"])
		assert.Equal(t, "0", dataMap["badge"])
		assert.NotContains(t, dataMap, "message")
	})
}

func TestRuStoreErrorAndRemovalSemantics(t *testing.T) {
	testCases := []struct {
		name           string
		httpStatus     int
		body           string
		expectedStatus string
		expectedCalls  int32
		expectRemoval  bool
	}{
		{
			name:           "404 structured RuStore NOT_FOUND removes expired token without retry",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found."}}`,
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
			expectRemoval:  true,
		},
		{
			name:           "plain 404 page not found from reverse proxy fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `404 page not found`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "HTML 404 from wrong endpoint fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `<html><body><h1>404 Not Found</h1></body></html>`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "empty body 404 fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           ``,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "unstructured flat 404 JSON without RuStore error envelope fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `{"code":404,"status":"NOT_FOUND","message":"route not found"}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "UNREGISTERED errorCode in details removes stale token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"UNREGISTERED"}]}}`,
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
			expectRemoval:  true,
		},
		{
			name:           "404 missing error.code fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"status":"NOT_FOUND"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "404 generic NOT_FOUND no matching route fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":"No matching route"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "404 NOT_FOUND with empty message fails without removing token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":""}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "404 project not found mentioning push token fails without wiping healthy token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":"Project for this push token not found"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "404 project not found fails without wiping user token",
			httpStatus:     http.StatusNotFound,
			body:           `{"error":{"code":404,"status":"NOT_FOUND","message":"Project project-42 not found"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "400 documented invalid registration token removes malformed token",
			httpStatus:     http.StatusBadRequest,
			body:           `{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"The registration token is not a valid FCM registration token"}}`,
			expectedStatus: PUSH_STATUS_REMOVE,
			expectedCalls:  1,
			expectRemoval:  true,
		},
		{
			name:           "401 UNAUTHENTICATED fails without retry or removal",
			httpStatus:     http.StatusUnauthorized,
			body:           `{"error":{"code":401,"status":"UNAUTHENTICATED","message":"Invalid service token"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "403 PERMISSION_DENIED fails without retry or removal",
			httpStatus:     http.StatusForbidden,
			body:           `{"error":{"code":403,"status":"PERMISSION_DENIED","message":"Service token forbidden"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "400 payload TTL error mentioning device token fails without removing healthy token",
			httpStatus:     http.StatusBadRequest,
			body:           `{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Invalid payload TTL supplied for this device token"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "400 generic payload INVALID_ARGUMENT fails without retry or removal",
			httpStatus:     http.StatusBadRequest,
			body:           `{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"Invalid payload field ttl"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
		{
			name:           "429 TOO_MANY_REQUESTS fails without retry or removal",
			httpStatus:     http.StatusTooManyRequests,
			body:           `{"error":{"code":429,"status":"TOO_MANY_REQUESTS","message":"Rate limit exceeded"}}`,
			expectedStatus: PUSH_STATUS_FAIL,
			expectedCalls:  1,
			expectRemoval:  false,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			m := newMetrics()
			defer m.shutdown()

			srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.httpStatus)
				_, _ = w.Write([]byte(tc.body))
			}, m, nil)

			start := time.Now()
			resp := srv.SendNotification(2, &model.PushNotification{
				ServerId: "srv-1",
				DeviceId: "token-1234567890abcdef1234",
				Type:     model.PushTypeMessage,
			})

			assert.Equal(t, tc.expectedStatus, resp[PUSH_STATUS])
			assert.Equal(t, tc.expectedCalls, calls.Load())
			assert.Less(t, time.Since(start), 900*time.Millisecond)

			if tc.expectRemoval {
				assert.Equal(t, float64(1), testutil.ToFloat64(m.metricRemoval.WithLabelValues(pushNotifyRuStore, "", unregistered)))
			} else {
				assert.Equal(t, float64(0), testutil.ToFloat64(m.metricRemoval.WithLabelValues(pushNotifyRuStore, "", unregistered)))
			}
		})
	}
}

func TestRuStoreRetryOnInternalServerError(t *testing.T) {
	var calls atomic.Int32
	srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
		n := calls.Add(1)
		if n < 2 {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":{"code":500,"status":"INTERNAL","message":"Temporary error"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"OK"}`))
	}, nil, nil)

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "token-retry",
		Type:     model.PushTypeMessage,
	})

	assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	assert.EqualValues(t, 2, calls.Load())
}

func TestServerRoutesRuStoreV2ToRuStoreTarget(t *testing.T) {
	var gotToken string
	var gotPath string

	ruStoreTarget, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		var payload ruStoreSendRequest
		require.NoError(t, json.NewDecoder(r.Body).Decode(&payload))
		gotToken = payload.Message.Token
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"OK"}`))
	}, nil, nil)

	logger, err := mlog.NewLogger()
	require.NoError(t, err)

	srv := New(&ConfigPushProxy{}, logger)
	srv.pushTargets[pushNotifyRuStoreReactNative] = ruStoreTarget

	msg := model.PushNotification{
		ServerId: "srv-1",
		Platform: pushNotifyRuStoreReactNative + "-v2",
		DeviceId: "rustore-token-abc",
		Type:     model.PushTypeMessage,
		Message:  "hello",
	}
	buf, err := json.Marshal(msg)
	require.NoError(t, err)

	req := httptest.NewRequest(http.MethodPost, "/api/v1/send_push", bytes.NewReader(buf))
	rec := httptest.NewRecorder()
	srv.handleSendNotification(rec, req)

	require.Equal(t, http.StatusOK, rec.Code)
	pr := PushResponseFromJson(rec.Body)
	assert.Equal(t, PUSH_STATUS_OK, pr[PUSH_STATUS])
	assert.Equal(t, "/v1/projects/project-42/messages:send", gotPath)
	assert.Equal(t, "rustore-token-abc", gotToken)
}

func TestRuStoreLogsAndErrorsNeverExposeServiceTokenOrRawDeviceToken(t *testing.T) {
	rawDeviceToken := "0123456789abcdef-sensitive-tail-secret"

	t.Run("remove path redacts device token and omits raw upstream message", func(t *testing.T) {
		logger, buf := newCapturingLogger(t)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found: ` + rawDeviceToken + `","details":[{"errorCode":"UNREGISTERED"}]}}`))
		}))
		defer ts.Close()

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ProjectID:    "project-42",
			ServiceToken: "super-secret-rustore-s2s-token",
			Endpoint:     ts.URL,
		}, logger, nil, nil, 30, 8)
		srv.httpClient = ts.Client()
		require.NoError(t, srv.Initialize())

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: rawDeviceToken,
			Type:     model.PushTypeMessage,
		})
		require.Equal(t, PUSH_STATUS_REMOVE, resp[PUSH_STATUS])

		_ = flushLogs(t, logger, buf)
		allLogs := buf.String()
		assert.NotContains(t, allLogs, "super-secret-rustore-s2s-token")
		assert.NotContains(t, allLogs, rawDeviceToken)
		assert.Contains(t, allLogs, "0123456789abcdef…")
	})

	t.Run("failure path strips echoed device token from both PushResponse error and logs", func(t *testing.T) {
		logger, buf := newCapturingLogger(t)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"payload rejected for ` + rawDeviceToken + `"}}`))
		}))
		defer ts.Close()

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ProjectID:    "project-42",
			ServiceToken: "super-secret-rustore-s2s-token",
			Endpoint:     ts.URL,
		}, logger, nil, nil, 30, 8)
		srv.httpClient = ts.Client()
		require.NoError(t, srv.Initialize())

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: rawDeviceToken,
			Type:     model.PushTypeMessage,
		})
		require.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=400 status=INVALID_ARGUMENT)", resp[PUSH_STATUS_ERROR_MSG])
		assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], rawDeviceToken)

		_ = flushLogs(t, logger, buf)
		allLogs := buf.String()
		assert.NotContains(t, allLogs, "super-secret-rustore-s2s-token")
		assert.NotContains(t, allLogs, rawDeviceToken)
		assert.Contains(t, allLogs, "0123456789abcdef…")
	})

	t.Run("arbitrary status and detailErrorCode echoing secrets are normalized to UNKNOWN", func(t *testing.T) {
		logger, buf := newCapturingLogger(t)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":400,"status":"BAD_` + rawDeviceToken + `","message":"super-secret-rustore-s2s-token ` + rawDeviceToken + `","details":[{"errorCode":"DETAIL_` + rawDeviceToken + `"}]}}`))
		}))
		defer ts.Close()

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ProjectID:    "project-42",
			ServiceToken: "super-secret-rustore-s2s-token",
			Endpoint:     ts.URL,
		}, logger, nil, nil, 30, 8)
		srv.httpClient = ts.Client()
		require.NoError(t, srv.Initialize())

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: rawDeviceToken,
			Type:     model.PushTypeMessage,
		})
		require.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=400 status=UNKNOWN)", resp[PUSH_STATUS_ERROR_MSG])
		assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], rawDeviceToken)
		assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], "super-secret-rustore-s2s-token")

		_ = flushLogs(t, logger, buf)
		allLogs := buf.String()
		assert.NotContains(t, allLogs, "super-secret-rustore-s2s-token")
		assert.NotContains(t, allLogs, rawDeviceToken)
		assert.NotContains(t, allLogs, "DETAIL_")
		assert.NotContains(t, allLogs, "BAD_")
	})

	t.Run("unstructured proxy 404 body echoing token never leaks into PushResponse or logs", func(t *testing.T) {
		logger, buf := newCapturingLogger(t)

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte("404 page not found: " + rawDeviceToken))
		}))
		defer ts.Close()

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ProjectID:    "project-42",
			ServiceToken: "super-secret-rustore-s2s-token",
			Endpoint:     ts.URL,
		}, logger, nil, nil, 30, 8)
		srv.httpClient = ts.Client()
		require.NoError(t, srv.Initialize())

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: rawDeviceToken,
			Type:     model.PushTypeMessage,
		})
		require.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=404 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
		assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], rawDeviceToken)

		_ = flushLogs(t, logger, buf)
		allLogs := buf.String()
		assert.NotContains(t, allLogs, rawDeviceToken)
	})
}

func TestRuStoreDisallowsRedirects(t *testing.T) {
	var redirectTargetHits atomic.Int32
	redirectTarget := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	var primaryHits atomic.Int32
	srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, r *http.Request) {
		primaryHits.Add(1)
		http.Redirect(w, r, redirectTarget.URL+"/steal", http.StatusFound)
	}, nil, nil)

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "rustore-token-redirect",
		Type:     model.PushTypeMessage,
	})

	assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
	assert.Equal(t, "rustore push API error (http=302 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
	assert.EqualValues(t, 1, primaryHits.Load(), "redirects must not be retried")
	assert.EqualValues(t, 0, redirectTargetHits.Load(), "redirect target must never be contacted or receive Bearer token")
}

type ruStoreFailingBodyReader struct {
	prefix []byte
	read   bool
}

func (r *ruStoreFailingBodyReader) Read(p []byte) (int, error) {
	if !r.read {
		r.read = true
		n := copy(p, r.prefix)
		return n, nil
	}
	return 0, io.ErrUnexpectedEOF
}

func (r *ruStoreFailingBodyReader) Close() error { return nil }

type ruStoreRoundTripFunc func(*http.Request) (*http.Response, error)

func (f ruStoreRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestRuStoreOversizedOrTruncatedErrorBodyNeverRemovesToken(t *testing.T) {
	validPrefix := `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"UNREGISTERED"}]}}`

	t.Run("oversized body exceeding limit fails without REMOVE", func(t *testing.T) {
		oversized := validPrefix + strings.Repeat(" ", ruStoreMaxErrorBodyBytes)
		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(oversized))
		}, nil, nil)

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "healthy-token-oversized",
			Type:     model.PushTypeMessage,
		})
		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=404 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
	})

	t.Run("mid-read error after valid JSON prefix fails without REMOVE", func(t *testing.T) {
		logger, err := mlog.NewLogger()
		require.NoError(t, err)

		srv := NewRuStoreNotificationServer(RuStorePushSettings{
			Type:         pushNotifyRuStoreReactNative,
			ProjectID:    "project-42",
			ServiceToken: "s2s-secret-token",
			Endpoint:     "https://vkpns.rustore.ru",
		}, logger, nil, nil, 30, 8)
		srv.httpClient = &http.Client{
			Transport: ruStoreRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusNotFound,
					Body:       &ruStoreFailingBodyReader{prefix: []byte(validPrefix)},
					Header:     make(http.Header),
				}, nil
			}),
		}
		require.NoError(t, srv.Initialize())

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "healthy-token-midread",
			Type:     model.PushTypeMessage,
		})
		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=404 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
	})

	t.Run("trailing garbage after valid JSON object fails without REMOVE", func(t *testing.T) {
		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(validPrefix + ` {"extra":"garbage"}`))
		}, nil, nil)

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "healthy-token-trailing",
			Type:     model.PushTypeMessage,
		})
		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=404 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
	})
}

func TestRuStoreSanitizesTransportErrors(t *testing.T) {
	sensitiveSecret := "secret-location-header-token-xyz"
	logger, buf := newCapturingLogger(t)

	srv := NewRuStoreNotificationServer(RuStorePushSettings{
		Type:         pushNotifyRuStoreReactNative,
		ProjectID:    "project-42",
		ServiceToken: "super-secret-rustore-s2s-token",
		Endpoint:     "https://vkpns.rustore.ru",
	}, logger, nil, nil, 10, 5)
	srv.httpClient = &http.Client{
		Transport: ruStoreRoundTripFunc(func(_ *http.Request) (*http.Response, error) {
			return nil, errors.New("failed to parse Location header: http://[::1]:" + sensitiveSecret)
		}),
	}
	require.NoError(t, srv.Initialize())

	err := srv.sendOnce(context.Background(), []byte(`{}`))
	require.Error(t, err)
	assert.Equal(t, "rustore push transport error", err.Error())
	assert.NotContains(t, err.Error(), sensitiveSecret)

	resp := srv.SendNotification(2, &model.PushNotification{
		ServerId: "srv-1",
		DeviceId: "token-transport-err",
		Type:     model.PushTypeMessage,
	})
	assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
	assert.Equal(t, "rustore push transport error", resp[PUSH_STATUS_ERROR_MSG])
	assert.NotContains(t, resp[PUSH_STATUS_ERROR_MSG], sensitiveSecret)

	_ = flushLogs(t, logger, buf)
	assert.NotContains(t, buf.String(), sensitiveSecret)

	// Preserves context timeout & cancellation classification.
	assert.True(t, errors.Is(sanitizeRuStoreTransportError(context.DeadlineExceeded), context.DeadlineExceeded))
	assert.True(t, isRuStoreRetryable(sanitizeRuStoreTransportError(context.DeadlineExceeded)))
	assert.True(t, errors.Is(sanitizeRuStoreTransportError(context.Canceled), context.Canceled))
	assert.False(t, isRuStoreRetryable(sanitizeRuStoreTransportError(context.Canceled)))
}

func TestRuStoreDuplicateJSONKeysNeverRemoveToken(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{
			name:   "duplicate top-level error object",
			status: http.StatusNotFound,
			body:   `{"error":{"code":500,"status":"INTERNAL"},"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"UNREGISTERED"}]}}`,
		},
		{
			name:   "duplicate error.code field",
			status: http.StatusNotFound,
			body:   `{"error":{"code":500,"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"UNREGISTERED"}]}}`,
		},
		{
			name:   "duplicate error.status field",
			status: http.StatusNotFound,
			body:   `{"error":{"code":404,"status":"INTERNAL","status":"NOT_FOUND","message":"Requested entity was not found."}}`,
		},
		{
			name:   "duplicate error.message field",
			status: http.StatusNotFound,
			body:   `{"error":{"code":404,"status":"NOT_FOUND","message":"Project not found","message":"Requested entity was not found."}}`,
		},
		{
			name:   "duplicate details errorCode field",
			status: http.StatusNotFound,
			body:   `{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"INTERNAL","errorCode":"UNREGISTERED"}]}}`,
		},
		{
			name:   "case-insensitive duplicate Code/code field",
			status: http.StatusNotFound,
			body:   `{"error":{"Code":500,"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}`,
		},
		{
			name:   "Unicode EqualFold long-s alias colliding with error.status",
			status: http.StatusNotFound,
			body:   "{\"error\":{\"code\":404,\"status\":\"INTERNAL\",\"\u017ftatus\":\"NOT_FOUND\",\"message\":\"Requested entity was not found.\"}}",
		},
		{
			name:   "Unicode EqualFold long-s alias colliding with error.message",
			status: http.StatusNotFound,
			body:   "{\"error\":{\"code\":404,\"status\":\"NOT_FOUND\",\"message\":\"Project not found\",\"me\u017f\u017fage\":\"Requested entity was not found.\"}}",
		},
		{
			name:   "Unicode EqualFold long-s alias colliding with error.details",
			status: http.StatusNotFound,
			body:   "{\"error\":{\"code\":404,\"status\":\"NOT_FOUND\",\"details\":[],\"detail\u017f\":[{\"errorCode\":\"UNREGISTERED\"}]}}",
		},
		{
			name:   "standalone non-ASCII long-s spelling for status and message",
			status: http.StatusNotFound,
			body:   "{\"error\":{\"code\":404,\"\u017ftatus\":\"NOT_FOUND\",\"me\u017f\u017fage\":\"Requested entity was not found.\"}}",
		},
		{
			name:   "Unicode EqualFold Kelvin-sign non-ASCII key inside details object",
			status: http.StatusNotFound,
			body:   "{\"error\":{\"code\":404,\"status\":\"NOT_FOUND\",\"details\":[{\"errorCode\":\"UNREGISTERED\",\"\u212aey\":\"v\"}]}}",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			apiErr := parseRuStoreAPIError(tc.status, []byte(tc.body))
			assert.False(t, isRuStoreInvalidToken(apiErr), "duplicate or non-ASCII JSON keys must never trigger REMOVE")
			assert.False(t, apiErr.Structured)
			assert.Equal(t, "", apiErr.Status)
			assert.Equal(t, "", apiErr.ErrorCode)
		})
	}

	// Valid single-key documented responses (including UTF-8 string values) continue to trigger REMOVE.
	validUnregistered := parseRuStoreAPIError(http.StatusNotFound, []byte(`{"error":{"code":404,"status":"NOT_FOUND","message":"Токен не найден","details":[{"errorCode":"UNREGISTERED"}]}}`))
	assert.True(t, isRuStoreInvalidToken(validUnregistered))

	validExact400 := parseRuStoreAPIError(http.StatusBadRequest, []byte(`{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"The registration token is not a valid FCM registration token"}}`))
	assert.True(t, isRuStoreInvalidToken(validExact400))
}

func TestRuStoreHardenedErrorClassificationAndEndpointRedaction(t *testing.T) {
	t.Run("invalid raw UTF-8 bytes in JSON error body never trigger REMOVE", func(t *testing.T) {
		invalidUTF8 := append(
			[]byte(`{"error":{"code":404,"status":"NOT_FOUND","message":"bad `),
			0xff, 0xfe,
		)
		invalidUTF8 = append(invalidUTF8, []byte(`","details":[{"errorCode":"UNREGISTERED"}]}}`)...)

		srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write(invalidUTF8)
		}, nil, nil)

		resp := srv.SendNotification(2, &model.PushNotification{
			ServerId: "srv-1",
			DeviceId: "healthy-token-invalid-utf8",
			Type:     model.PushTypeMessage,
		})
		assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
		assert.Equal(t, "rustore push API error (http=404 status=UNSTRUCTURED)", resp[PUSH_STATUS_ERROR_MSG])
	})

	t.Run("arbitrary large metadata numbers succeed key scan via UseNumber", func(t *testing.T) {
		body := `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","metadata":{"hugeFloat":1e309,"hugeInt":999999999999999999999999999999999999999999},"details":[{"errorCode":"UNREGISTERED"}]}}`
		apiErr := parseRuStoreAPIError(http.StatusNotFound, []byte(body))
		assert.True(t, apiErr.Structured)
		assert.True(t, isRuStoreInvalidToken(apiErr))
	})

	t.Run("contradictory nonempty detail errorCodes in either order never trigger REMOVE", func(t *testing.T) {
		contradictoryCases := []struct {
			name   string
			status int
			body   string
		}{
			{
				name:   "UNREGISTERED then INTERNAL",
				status: http.StatusNotFound,
				body:   `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"UNREGISTERED"},{"errorCode":"INTERNAL"}]}}`,
			},
			{
				name:   "INTERNAL then UNREGISTERED",
				status: http.StatusNotFound,
				body:   `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"INTERNAL"},{"errorCode":"UNREGISTERED"}]}}`,
			},
			{
				name:   "UNREGISTERED then unknown custom code",
				status: http.StatusNotFound,
				body:   `{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"},{"errorCode":"CUSTOM_RETRYABLE"}]}}`,
			},
			{
				name:   "single INTERNAL detail contradicts NOT_FOUND message fallback",
				status: http.StatusNotFound,
				body:   `{"error":{"code":404,"status":"NOT_FOUND","message":"Requested entity was not found.","details":[{"errorCode":"INTERNAL"}]}}`,
			},
			{
				name:   "single QUOTA_EXCEEDED detail contradicts INVALID_ARGUMENT message fallback",
				status: http.StatusBadRequest,
				body:   `{"error":{"code":400,"status":"INVALID_ARGUMENT","message":"The registration token is not a valid FCM registration token","details":[{"errorCode":"QUOTA_EXCEEDED"}]}}`,
			},
		}

		for _, tc := range contradictoryCases {
			t.Run(tc.name, func(t *testing.T) {
				srv, _ := newTestRuStoreServer(t, func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(tc.body))
				}, nil, nil)

				resp := srv.SendNotification(2, &model.PushNotification{
					ServerId: "srv-1",
					DeviceId: "healthy-token-contradictory",
					Type:     model.PushTypeMessage,
				})
				assert.Equal(t, PUSH_STATUS_FAIL, resp[PUSH_STATUS])
			})
		}

		// Non-contradictory details (metadata entry without errorCode + single UNREGISTERED, or repeated UNREGISTERED) still REMOVE.
		withMetadata := parseRuStoreAPIError(http.StatusNotFound, []byte(`{"error":{"code":404,"status":"NOT_FOUND","details":[{"@type":"type.googleapis.com/google.rpc.DebugInfo"},{"errorCode":"UNREGISTERED"}]}}`))
		assert.True(t, isRuStoreInvalidToken(withMetadata))

		sameRepeated := parseRuStoreAPIError(http.StatusNotFound, []byte(`{"error":{"code":404,"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"},{"errorCode":"unregistered"}]}}`))
		assert.True(t, isRuStoreInvalidToken(sameRepeated))
	})

	t.Run("invalid configured Endpoint is redacted from startup error including userinfo and query", func(t *testing.T) {
		logger, err := mlog.NewLogger()
		require.NoError(t, err)

		invalidEndpoints := []struct {
			endpoint string
			secrets  []string
		}{
			{
				endpoint: "https://admin:super-secret-pass@vkpns.rustore.ru",
				secrets:  []string{"admin", "super-secret-pass", "vkpns.rustore.ru"},
			},
			{
				endpoint: "https://vkpns.rustore.ru?api_key=query-secret-123",
				secrets:  []string{"query-secret-123", "api_key", "vkpns.rustore.ru"},
			},
			{
				endpoint: "http://internal-proxy.local/secret-path",
				secrets:  []string{"internal-proxy.local", "secret-path"},
			},
			{
				endpoint: "https://vkpns.rustore.ru#fragment-secret",
				secrets:  []string{"fragment-secret", "vkpns.rustore.ru"},
			},
		}

		for _, tc := range invalidEndpoints {
			srv := NewRuStoreNotificationServer(RuStorePushSettings{
				Type:         pushNotifyRuStoreReactNative,
				ProjectID:    "project-42",
				ServiceToken: "s2s-secret-token",
				Endpoint:     tc.endpoint,
			}, logger, nil, nil, 30, 8)
			initErr := srv.Initialize()
			require.Error(t, initErr)
			for _, secret := range tc.secrets {
				assert.NotContains(t, initErr.Error(), secret)
			}
		}
	})
}

func TestServerRoutesRuStoreHuaweiFcmAndApnsIndependently(t *testing.T) {
	logger, err := mlog.NewLogger()
	require.NoError(t, err)
	s := New(&ConfigPushProxy{}, logger)

	var routed []string
	makeStub := func(label string) NotificationServer {
		return stubNotificationServer(func(appVersion int, msg *model.PushNotification) PushResponse {
			routed = append(routed, fmt.Sprintf("%s:v%d:%s", label, appVersion, msg.DeviceId))
			return NewOkPushResponse()
		})
	}
	s.pushTargets[pushNotifyRuStoreReactNative] = makeStub("rustore")
	s.pushTargets["huawei_rn"] = makeStub("huawei")
	s.pushTargets[model.PushNotifyAndroidReactNative] = makeStub("fcm")
	s.pushTargets[model.PushNotifyAppleReactNative] = makeStub("apns")

	inputs := []model.PushNotification{
		{ServerId: "srv-1", Platform: "rustore_rn-v2", DeviceId: "rs-tok", Type: model.PushTypeMessage},
		{ServerId: "srv-1", Platform: "huawei_rn-v2", DeviceId: "hw-tok", Type: model.PushTypeMessage},
		{ServerId: "srv-1", Platform: "android_rn-v2", DeviceId: "fcm-tok", Type: model.PushTypeMessage},
		{ServerId: "srv-1", Platform: "apple_rn-v2", DeviceId: "apns-tok", Type: model.PushTypeMessage},
	}

	for _, msg := range inputs {
		body, err := json.Marshal(msg)
		require.NoError(t, err)
		req := httptest.NewRequest(http.MethodPost, "/api/v1/send_push", bytes.NewReader(body))
		rec := httptest.NewRecorder()
		s.handleSendNotification(rec, req)
		require.Equal(t, http.StatusOK, rec.Code)

		var resp PushResponse
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))
		assert.Equal(t, PUSH_STATUS_OK, resp[PUSH_STATUS])
	}

	assert.Equal(t, []string{
		"rustore:v2:rs-tok",
		"huawei:v2:hw-tok",
		"fcm:v2:fcm-tok",
		"apns:v2:apns-tok",
	}, routed)
}

type stubNotificationServer func(appVersion int, msg *model.PushNotification) PushResponse

func (f stubNotificationServer) SendNotification(appVersion int, msg *model.PushNotification) PushResponse {
	return f(appVersion, msg)
}

func (f stubNotificationServer) Initialize() error { return nil }
