// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

func startMockTailscaleUnixServer(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	// Keep Unix socket path short (< 104 bytes on macOS sun_path limit).
	dir, err := os.MkdirTemp("/tmp", "bm-ts-")
	require.NoError(t, err)
	sockPath := filepath.Join(dir, "ts.sock")
	ln, err := net.Listen("unix", sockPath)
	require.NoError(t, err)
	srv := &http.Server{Handler: handler}
	go func() {
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
		_ = os.RemoveAll(dir)
	})
	return sockPath
}

func TestLocalAPITailscaleVerifierUnixSocketAndPolicies(t *testing.T) {
	var lastAddrQuery string
	var lastHost string
	sockPath := startMockTailscaleUnixServer(t, func(w http.ResponseWriter, r *http.Request) {
		lastHost = r.Host
		// Real tailscaled LocalAPI strictly requires Host: local-tailscaled.sock!
		if r.Host != "local-tailscaled.sock" {
			http.Error(w, "invalid localapi request", http.StatusForbidden)
			return
		}
		if r.URL.Path != "/localapi/v0/whois" {
			http.NotFound(w, r)
			return
		}
		lastAddrQuery = r.URL.Query().Get("addr")
		switch lastAddrQuery {
		case "100.64.0.10:51234":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"Node": {
					"StableID": "node-stable-1",
					"Name": "bettermost-runner-alice.tailnet.ts.net.",
					"ComputedName": "bettermost-runner-alice",
					"Tags": ["tag:bettermost-runner", "tag:prod"]
				},
				"UserProfile": {
					"LoginName": "alice@example.com"
				}
			}`))
		case "100.64.0.99:51234":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"Node": {
					"StableID": "node-rogue",
					"Name": "rogue-laptop.tailnet.ts.net.",
					"ComputedName": "rogue-laptop",
					"Tags": ["tag:personal"]
				}
			}`))
		case "100.64.0.77:51234":
			http.Redirect(w, r, "http://127.0.0.1/redirected", http.StatusFound)
		case "100.64.0.88:51234":
			http.Error(w, "access denied", http.StatusForbidden)
		default:
			http.Error(w, "not found", http.StatusNotFound)
		}
	})

	prefix := "bettermost-runner"
	verifier := NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
		SocketPathFunc: func() string { return sockPath },
		HostnamePrefix: func() string { return prefix },
	})

	envWithPolicy := &model.AgentEnvironment{
		Id: model.NewId(),
		Metadata: json.RawMessage(`{
			"tailscale_node_name": "bettermost-runner-alice",
			"tailscale_node_id": "node-stable-1",
			"tailscale_allowed_tags": ["tag:bettermost-runner"]
		}`),
	}

	// Valid peer matching HostnamePrefix + all env.Metadata policies, verifying exact tailscaled Host header.
	id, err := verifier.VerifyPeer(context.Background(), "100.64.0.10:51234", envWithPolicy)
	require.NoError(t, err)
	require.NotNil(t, id)
	assert.Equal(t, "local-tailscaled.sock", lastHost)
	assert.Equal(t, "node-stable-1", id.NodeID)
	assert.Equal(t, "bettermost-runner-alice", id.ComputedName)
	assert.Equal(t, "alice@example.com", id.LoginName)
	assert.Equal(t, "100.64.0.10:51234", lastAddrQuery)

	// tailscaled LocalAPI 403 -> ErrTailscaleWhoIsUnavailable (not peer forbidden)
	_, err = verifier.VerifyPeer(context.Background(), "100.64.0.88:51234", nil)
	assert.ErrorIs(t, err, ErrTailscaleWhoIsUnavailable)

	// Fail-closed when admin configured neither HostnamePrefix nor AllowedTags (even if env.Metadata has keys!)
	emptyPolicyVerifier := NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
		SocketPath: sockPath,
	})
	_, err = emptyPolicyVerifier.VerifyPeer(context.Background(), "100.64.0.10:51234", envWithPolicy)
	assert.ErrorIs(t, err, ErrTailscalePeerForbidden)

	// Admin AllowedTags policy works even when HostnamePrefix is empty.
	tagOnlyVerifier := NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
		SocketPath:  sockPath,
		AllowedTags: func() []string { return []string{"tag:bettermost-runner"} },
	})
	_, err = tagOnlyVerifier.VerifyPeer(context.Background(), "100.64.0.10:51234", nil)
	require.NoError(t, err)
	_, err = tagOnlyVerifier.VerifyPeer(context.Background(), "100.64.0.99:51234", nil)
	assert.ErrorIs(t, err, ErrTailscalePeerForbidden)

	// HostnamePrefix mismatch -> forbidden
	_, err = verifier.VerifyPeer(context.Background(), "100.64.0.99:51234", nil)
	assert.ErrorIs(t, err, ErrTailscalePeerForbidden)

	// Redirect from LocalAPI -> rejected
	_, err = verifier.VerifyPeer(context.Background(), "100.64.0.77:51234", nil)
	assert.Error(t, err)

	// Unknown peer (404) -> rejected
	_, err = verifier.VerifyPeer(context.Background(), "100.64.0.42:1234", nil)
	assert.Error(t, err)

	// env.Metadata mismatch cases (fail closed)
	for _, tc := range []struct {
		name string
		meta string
	}{
		{"wrong_node_name", `{"tailscale_node_name":"bettermost-runner-bob"}`},
		{"wrong_node_id", `{"tailscale_node_id":"node-other"}`},
		{"wrong_tags", `{"tailscale_allowed_tags":["tag:admin-only"]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := &model.AgentEnvironment{Id: model.NewId(), Metadata: json.RawMessage(tc.meta)}
			_, err := verifier.VerifyPeer(context.Background(), "100.64.0.10:51234", env)
			assert.ErrorIs(t, err, ErrTailscalePeerForbidden)
		})
	}

	// Unavailable tailscaled socket -> fail closed
	brokenVerifier := NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
		SocketPath: filepath.Join(t.TempDir(), "does-not-exist.sock"),
	})
	_, err = brokenVerifier.VerifyPeer(context.Background(), "100.64.0.10:51234", nil)
	assert.ErrorIs(t, err, ErrTailscaleWhoIsUnavailable)
}

func TestRunnerGatewayTailscaleEnforcement(t *testing.T) {
	st := newMemHarnessStore()
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		Name:            "TS Env",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusProvisioning,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	})
	require.NoError(t, err)

	t.Run("fail_closed_503_when_enabled_without_verifier", func(t *testing.T) {
		gw := NewRunnerGateway(RunnerGatewayConfig{
			Store:              st,
			Logger:             mlog.CreateConsoleTestLogger(t),
			IsTailscaleEnabled: func() bool { return true },
			TailscaleVerifier:  nil,
		})
		defer gw.Shutdown()

		srv := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
		defer srv.Close()

		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		req.Header.Set("Authorization", "Bearer "+rawToken)
		req.Header.Set("X-Bettermost-Environment-Id", env.Id)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusServiceUnavailable, resp.StatusCode)
	})

	t.Run("rejects_403_when_whois_denies_peer", func(t *testing.T) {
		whoIsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"Node":{"StableID":"n2","Name":"untrusted.ts.net.","ComputedName":"untrusted"}}`))
		}))
		defer whoIsSrv.Close()

		gw := NewRunnerGateway(RunnerGatewayConfig{
			Store:              st,
			Logger:             mlog.CreateConsoleTestLogger(t),
			IsTailscaleEnabled: func() bool { return true },
			TailscaleVerifier: NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
				EndpointURL:    whoIsSrv.URL,
				HostnamePrefix: func() string { return "bettermost-runner" },
			}),
		})
		defer gw.Shutdown()

		srv := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
		defer srv.Close()

		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		req.Header.Set("Authorization", "Bearer "+rawToken)
		req.Header.Set("X-Bettermost-Environment-Id", env.Id)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusForbidden, resp.StatusCode)
	})

	t.Run("returns_503_when_tailscaled_returns_403_localapi_error", func(t *testing.T) {
		whoIsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "invalid localapi request", http.StatusForbidden)
		}))
		defer whoIsSrv.Close()

		gw := NewRunnerGateway(RunnerGatewayConfig{
			Store:              st,
			Logger:             mlog.CreateConsoleTestLogger(t),
			IsTailscaleEnabled: func() bool { return true },
			TailscaleVerifier: NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
				EndpointURL:    whoIsSrv.URL,
				HostnamePrefix: func() string { return "bettermost-runner" },
			}),
		})
		defer gw.Shutdown()

		srv := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
		defer srv.Close()

		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		req.Header.Set("Authorization", "Bearer "+rawToken)
		req.Header.Set("X-Bettermost-Environment-Id", env.Id)
		resp, err := srv.Client().Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()
		assert.Equal(t, http.StatusServiceUnavailable, resp.StatusCode)
	})

	t.Run("allows_ws_upgrade_when_whois_verifies_peer", func(t *testing.T) {
		whoIsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"Node":{"StableID":"n1","Name":"bettermost-runner-1.ts.net.","ComputedName":"bettermost-runner-1"}}`))
		}))
		defer whoIsSrv.Close()

		gw := NewRunnerGateway(RunnerGatewayConfig{
			Store:              st,
			Logger:             mlog.CreateConsoleTestLogger(t),
			IsTailscaleEnabled: func() bool { return true },
			TailscaleVerifier: NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
				EndpointURL:    whoIsSrv.URL,
				HostnamePrefix: func() string { return "bettermost-runner" },
			}),
		})
		defer gw.Shutdown()

		srv := httptest.NewServer(http.HandlerFunc(gw.ServeRunnerWS))
		defer srv.Close()

		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		hdr := http.Header{
			"Authorization":               {"Bearer " + rawToken},
			"X-Bettermost-Environment-Id": {env.Id},
		}
		conn, resp, err := websocket.DefaultDialer.Dial(wsURL, hdr)
		require.NoError(t, err)
		require.Equal(t, http.StatusSwitchingProtocols, resp.StatusCode)
		_ = conn.Close()
	})
}

func TestTailscaleMetadataUnicodeCaseFoldProtection(t *testing.T) {
	// P2-1: Unicode case-folded keys like "tail\u017fcale_node_name" (U+017F Latin Small Letter Long S)
	// MUST be rejected by isReservedTailscaleMetadataKey and MUST NOT bypass checkPolicy exact-key matching.
	assert.True(t, isReservedTailscaleMetadataKey("tailscale_node_name"))
	assert.True(t, isReservedTailscaleMetadataKey("TAILSCALE_NODE_ID"))
	assert.True(t, isReservedTailscaleMetadataKey("tail\u017fcale_node_name"))
	assert.True(t, isReservedTailscaleMetadataKey("  tail\u017fcale_allowed_tags  "))
	assert.False(t, isReservedTailscaleMetadataKey("custom_key"))

	// Even if raw JSON already contains both an admin binding and a Unicode-folded lookalike,
	// checkPolicy uses exact-key lookup so the admin binding still enforces strict node matching.
	v := NewLocalAPITailscaleVerifier(LocalAPITailscaleConfig{
		HostnamePrefix: func() string { return "bettermost-runner" },
	})
	env := &model.AgentEnvironment{
		Id:       "env1",
		Metadata: json.RawMessage(`{"tailscale_node_name":"bettermost-runner-admin","tail\u017fcale_node_name":""}`),
	}
	err := v.checkPolicy(&TailscalePeerIdentity{
		NodeID:       "n1",
		NodeName:     "bettermost-runner-other.ts.net",
		ComputedName: "bettermost-runner-other",
	}, env)
	require.ErrorIs(t, err, ErrTailscalePeerForbidden)

	// preserveAdminTailscaleMetadata drops Unicode-folded incoming keys while preserving admin keys.
	merged, mErr := preserveAdminTailscaleMetadata(
		json.RawMessage(`{"tailscale_node_name":"bettermost-runner-admin"}`),
		json.RawMessage(`{"tail\u017fcale_node_name":"","user_label":"ok"}`),
	)
	require.NoError(t, mErr)
	var m map[string]any
	require.NoError(t, json.Unmarshal(merged, &m))
	assert.Equal(t, "bettermost-runner-admin", m["tailscale_node_name"])
	assert.Equal(t, "ok", m["user_label"])
	_, hasFolded := m["tail\u017fcale_node_name"]
	assert.False(t, hasFolded)
}
