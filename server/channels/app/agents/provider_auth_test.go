// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
)

const validCodexTestAuthorizeURL = "https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=abc123&code_challenge_method=S256&state=secret_state"

func connectMockAuthRunner(t *testing.T, orch *Orchestrator, env *model.AgentEnvironment, rawToken string, providers []*model.AgentProviderInstance) (*websocket.Conn, chan Envelope) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		orch.Gateway().ServeRunnerWS(w, r)
	}))
	t.Cleanup(ts.Close)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	headers := http.Header{
		"Authorization":               []string{"Bearer " + rawToken},
		"X-Bettermost-Environment-Id": []string{env.Id},
	}
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	require.NoError(t, err)
	t.Cleanup(func() { _ = ws.Close() })

	hello, err := NewEnvelope(MsgRunnerHello, RunnerHelloPayload{
		EnvironmentID:      env.Id,
		RunnerVersion:      "0.2.0",
		ProtocolVersion:    ProtocolVersion,
		WorkspaceRoot:      env.WorkspaceRoot,
		Providers:          providers,
		ActiveRunsComplete: true,
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(hello))

	frames := make(chan Envelope, 32)
	go func() {
		defer close(frames)
		for {
			var frame Envelope
			if err := ws.ReadJSON(&frame); err != nil {
				return
			}
			frames <- frame
		}
	}()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if orch.Gateway().IsConnected(env.Id) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	require.True(t, orch.Gateway().IsConnected(env.Id))
	select {
	case <-frames:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hello server.ack")
	}
	// Wait for onRunnerReadyWithInfo to record helloCompletedGen so immediate StartTurn/RPC calls
	// do not race with hello completion on the server goroutine.
	require.Eventually(t, func() bool {
		gen := orch.Gateway().CurrentConnGen(env.Id)
		if gen == 0 {
			return false
		}
		orch.mu.Lock()
		ready := orch.helloCompletedGen[env.Id] == gen
		orch.mu.Unlock()
		return ready
	}, 2*time.Second, 5*time.Millisecond)

	return ws, frames
}

func TestProviderAuth_SessionIsolationLifecycleAndDisconnect(t *testing.T) {
	memStore := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store: memStore,
		Host:  host,
	})
	t.Cleanup(func() { orch.Shutdown() })
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	otherUserID := model.NewId()
	sessionA := model.NewId()
	sessionB := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Test Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	}
	env, err = memStore.SaveEnvironment(rctx, env)
	require.NoError(t, err)

	runnerProviders := []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusUnauthenticated,
			Capabilities: model.ProviderCapabilities{
				AuthMethods: []model.ProviderAuthMethod{
					model.ProviderAuthMethodDeviceCode,
					model.ProviderAuthMethodBrowserCallback,
					model.ProviderAuthMethodAPIKey,
				},
			},
		},
		{
			DriverKind:  model.AgentDriverClaude,
			InstanceKey: "default",
			DisplayName: "Claude",
			Enabled:     false,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusUnauthenticated,
			Capabilities: model.ProviderCapabilities{
				AuthMethods: []model.ProviderAuthMethod{model.ProviderAuthMethodAPIKey},
			},
		},
	}

	ws, serverFrames := connectMockAuthRunner(t, orch, env, rawToken, runnerProviders)

	providers, err := memStore.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	var codexProvider, claudeProvider *model.AgentProviderInstance
	for _, p := range providers {
		if p.DriverKind == model.AgentDriverCodex {
			codexProvider = p
		}
		if p.DriverKind == model.AgentDriverClaude {
			claudeProvider = p
		}
	}
	require.NotNil(t, codexProvider)
	require.NotNil(t, claudeProvider)

	// 1. Disabled provider rejects auth start
	_, err = orch.StartProviderAuth(rctx, ownerID, sessionA, claudeProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodAPIKey,
		APIKey: "sk-ant-123",
	})
	require.ErrorIs(t, err, ErrProviderAuthDisabled)

	// 2. Unsupported method rejected
	_, err = orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodSignOut,
	})
	require.ErrorIs(t, err, ErrProviderAuthUnsupported)

	// 3. Start browser_callback on Codex
	attempt, err := orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	require.Equal(t, "starting", attempt.State)

	var startFrame Envelope
	select {
	case startFrame = <-serverFrames:
	case <-time.After(2 * time.Second):
		t.Fatal("expected server.provider_auth.start frame")
	}
	require.Equal(t, MsgServerProviderAuthStart, startFrame.Type)
	var startPayload ServerProviderAuthStartPayload
	require.NoError(t, json.Unmarshal(startFrame.Payload, &startPayload))
	require.Equal(t, attempt.AttemptID, startPayload.AttemptID)

	// 4. Busy lock rejects concurrent second attempt for same provider
	_, err = orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodDeviceCode,
	})
	require.ErrorIs(t, err, ErrProviderAuthBusy)

	// 5. Runner emits valid awaiting_callback progress
	progEnv, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      attempt.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validCodexTestAuthorizeURL,
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(progEnv))

	require.Eventually(t, func() bool {
		v, gErr := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attempt.AttemptID)
		return gErr == nil && v.State == "awaiting_callback" && v.AuthorizeURL == validCodexTestAuthorizeURL
	}, 2*time.Second, 15*time.Millisecond)

	// 6. Another session of the same user AND another user CANNOT view, submit, or cancel
	_, err = orch.GetProviderAuthAttempt(rctx, ownerID, sessionB, codexProvider.Id, attempt.AttemptID)
	require.ErrorIs(t, err, ErrProviderAuthNotFound)

	_, err = orch.GetProviderAuthAttempt(rctx, otherUserID, sessionA, codexProvider.Id, attempt.AttemptID)
	require.ErrorIs(t, err, ErrProviderAuthNotFound)

	activeOtherSession, err := orch.GetActiveProviderAuthAttempt(rctx, ownerID, sessionB, codexProvider.Id)
	require.NoError(t, err)
	require.Nil(t, activeOtherSession)

	activeSameSession, err := orch.GetActiveProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id)
	require.NoError(t, err)
	require.NotNil(t, activeSameSession)

	// 7. Cancel delivers frame to runner and ignores late succeeded frame
	canceledView, err := orch.CancelProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attempt.AttemptID)
	require.NoError(t, err)
	require.Equal(t, "canceled", canceledView.State)
	require.Empty(t, canceledView.AuthorizeURL)

	select {
	case cancelFrame := <-serverFrames:
		require.Equal(t, MsgServerProviderAuthCancel, cancelFrame.Type)
	case <-time.After(2 * time.Second):
		t.Fatal("expected server.provider_auth.cancel frame")
	}

	lateSuccess, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:   attempt.AttemptID,
		DriverKind:  model.AgentDriverCodex,
		InstanceKey: "default",
		Method:      model.ProviderAuthMethodBrowserCallback,
		State:       "succeeded",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(lateSuccess))
	time.Sleep(50 * time.Millisecond)

	afterLate, err := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attempt.AttemptID)
	require.NoError(t, err)
	require.Equal(t, "canceled", afterLate.State)

	// 8. P2-1: Untrusted runner-supplied AuthorizeURL fails attempt on server and is NEVER exposed to browser
	untrustedAttempt, err := orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	<-serverFrames

	evilProg, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      untrustedAttempt.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   "https://evil.example.com/phish?state=abc",
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(evilProg))

	require.Eventually(t, func() bool {
		v, gErr := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, untrustedAttempt.AttemptID)
		return gErr == nil && v.State == "failed" && v.AuthorizeURL == ""
	}, 2*time.Second, 15*time.Millisecond)

	// 9. P2-3: CloseEnvironment immediately expires active challenge (suspend / token rotation)
	attemptClose, err := orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodDeviceCode,
	})
	require.NoError(t, err)
	<-serverFrames

	devProg, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:       attemptClose.AttemptID,
		DriverKind:      model.AgentDriverCodex,
		InstanceKey:     "default",
		Method:          model.ProviderAuthMethodDeviceCode,
		State:           "awaiting_device_code",
		VerificationURI: "https://auth.openai.com/codex/device",
		UserCode:        "NJ3D-5WV0P",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(devProg))

	require.Eventually(t, func() bool {
		v, gErr := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attemptClose.AttemptID)
		return gErr == nil && v.UserCode == "NJ3D-5WV0P"
	}, 2*time.Second, 15*time.Millisecond)

	orch.Gateway().CloseEnvironment(env.Id, true)
	afterClose, err := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attemptClose.AttemptID)
	require.NoError(t, err)
	require.Equal(t, "expired", afterClose.State)
	require.Equal(t, "session_ended", afterClose.ErrorCode)
	require.Empty(t, afterClose.UserCode)
	require.Empty(t, afterClose.VerificationURI)

	// 10. P1-3: Replacement runner connection NEVER receives a callback bound to the previous generation
	ws1, frames1 := connectMockAuthRunner(t, orch, env, rawToken, runnerProviders)
	defer ws1.Close()

	attemptGen, err := orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	<-frames1

	progGen, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      attemptGen.AttemptID,
		DriverKind:     model.AgentDriverCodex,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validCodexTestAuthorizeURL,
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws1.WriteJSON(progGen))
	require.Eventually(t, func() bool {
		v, gErr := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attemptGen.AttemptID)
		return gErr == nil && v.State == "awaiting_callback"
	}, 2*time.Second, 15*time.Millisecond)

	// Connect replacement runner (new connGen)
	ws2, frames2 := connectMockAuthRunner(t, orch, env, rawToken, runnerProviders)
	defer ws2.Close()

	// Callback submit must NOT reach replacement runner ws2
	resView, err := orch.SubmitProviderAuthCallback(rctx, ownerID, sessionA, codexProvider.Id, attemptGen.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: "http://127.0.0.1:1455/auth/callback?code=once&state=secret_state",
	})
	require.NoError(t, err)
	require.Equal(t, "expired", resView.State)
	select {
	case unexpected := <-frames2:
		t.Fatalf("replacement runner unexpectedly received frame: %s", unexpected.Type)
	case <-time.After(100 * time.Millisecond):
		// Good: replacement runner received nothing!
	}

	// 11. Round-2 P2-3: Starting an attempt on ws2 is NOT expired by a late disconnect callback for ws1's departing generation
	attemptNew, err := orch.StartProviderAuth(rctx, ownerID, sessionA, codexProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodDeviceCode,
	})
	require.NoError(t, err)
	<-frames2
	newGen := orch.Gateway().CurrentConnGen(env.Id)
	require.Greater(t, newGen, uint64(1))
	orch.providerAuth.invalidateEnvGen(env.Id, newGen-1)

	stillLive, err := orch.GetProviderAuthAttempt(rctx, ownerID, sessionA, codexProvider.Id, attemptNew.AttemptID)
	require.NoError(t, err)
	require.Equal(t, "starting", stillLive.State)
}

func TestValidateServerChallengePayload_Antigravity(t *testing.T) {
	const validGoogleURL = "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=S4XnHtXzPP7_eqAiJyvSqA"
	const validPrefix = "https://antigravity.google/oauth-callback"

	tests := []struct {
		name    string
		driver  model.AgentDriverKind
		method  model.ProviderAuthMethod
		payload RunnerProviderAuthProgressPayload
		wantErr bool
	}{
		{
			name:   "valid Google authorize URL and antigravity callback prefix",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validGoogleURL,
				CallbackPrefix: validPrefix,
			},
			wantErr: false,
		},
		{
			name:   "rejects /o/oauth2/v2/auth path",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects loopback redirect_uri",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&response_type=code&state=abc",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects duplicate state parameter",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=a&state=b",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects missing response_type",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects wrong response_type",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=token&state=abc",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects whitespace in state",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=a%20b",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects custom port or userinfo or fragment on Google URL",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   "https://accounts.google.com:8443/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=abc",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects bare trailing # fragment on Google URL",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validGoogleURL + "#",
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
		{
			name:   "rejects any other callback_prefix for antigravity",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validGoogleURL,
				CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
			},
			wantErr: true,
		},
		{
			name:   "rejects callback_prefix with trailing slash or query for antigravity",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validGoogleURL,
				CallbackPrefix: "https://antigravity.google/oauth-callback/",
			},
			wantErr: true,
		},
		{
			name:   "rejects Codex-only verification_uri for antigravity",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodDeviceCode,
			payload: RunnerProviderAuthProgressPayload{
				VerificationURI: "https://auth.openai.com/codex/device",
			},
			wantErr: true,
		},
		{
			name:   "rejects antigravity authorize_url on non-browser_callback method",
			driver: model.AgentDriverAntigravity,
			method: model.ProviderAuthMethodUpstreamAPIKey,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL: validGoogleURL,
			},
			wantErr: true,
		},
		{
			name:   "keeps Codex browser_callback validation unchanged",
			driver: model.AgentDriverCodex,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validCodexTestAuthorizeURL,
				CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
			},
			wantErr: false,
		},
		{
			name:   "rejects antigravity callback_prefix when driver is Codex",
			driver: model.AgentDriverCodex,
			method: model.ProviderAuthMethodBrowserCallback,
			payload: RunnerProviderAuthProgressPayload{
				AuthorizeURL:   validCodexTestAuthorizeURL,
				CallbackPrefix: validPrefix,
			},
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := validateServerChallengePayload(tc.driver, tc.method, &tc.payload)
			if tc.wantErr {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
		})
	}
}

func TestProviderAuth_AntigravityBareCodeCallbackForwarding(t *testing.T) {
	memStore := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store: memStore,
		Host:  host,
	})
	t.Cleanup(func() { orch.Shutdown() })
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()
	sessionID := model.NewId()

	rawToken, hash, err := GenerateToken()
	require.NoError(t, err)
	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		Name:            "Antigravity Workspace",
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		AuthTokenHash:   hash,
		WorkspaceRoot:   "/workspace",
	}
	env, err = memStore.SaveEnvironment(rctx, env)
	require.NoError(t, err)

	runnerProviders := []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverAntigravity,
			InstanceKey: "default",
			DisplayName: "Antigravity",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusUnauthenticated,
			Capabilities: model.ProviderCapabilities{
				AuthMethods: []model.ProviderAuthMethod{
					model.ProviderAuthMethodBrowserCallback,
					model.ProviderAuthMethodUpstreamAPIKey,
					model.ProviderAuthMethodSignOut,
				},
			},
		},
	}

	ws, serverFrames := connectMockAuthRunner(t, orch, env, rawToken, runnerProviders)
	providers, err := memStore.ListProviderInstancesByEnv(rctx, env.Id)
	require.NoError(t, err)
	require.Len(t, providers, 1)
	agyProvider := providers[0]

	attempt, err := orch.StartProviderAuth(rctx, ownerID, sessionID, agyProvider.Id, StartProviderAuthRequest{
		Method: model.ProviderAuthMethodBrowserCallback,
	})
	require.NoError(t, err)
	<-serverFrames

	const validGoogleURL = "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=state_123"
	progEnv, err := NewEnvelope(MsgRunnerProviderAuthProgress, RunnerProviderAuthProgressPayload{
		AttemptID:      attempt.AttemptID,
		DriverKind:     model.AgentDriverAntigravity,
		InstanceKey:    "default",
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		AuthorizeURL:   validGoogleURL,
		CallbackPrefix: "https://antigravity.google/oauth-callback",
	})
	require.NoError(t, err)
	require.NoError(t, ws.WriteJSON(progEnv))

	require.Eventually(t, func() bool {
		v, gErr := orch.GetProviderAuthAttempt(rctx, ownerID, sessionID, agyProvider.Id, attempt.AttemptID)
		return gErr == nil && v.State == "awaiting_callback" && v.AuthorizeURL == validGoogleURL && v.CallbackPrefix == "https://antigravity.google/oauth-callback"
	}, 2*time.Second, 15*time.Millisecond)

	// Submit bare code (not a URL) -> must forward to runner
	_, err = orch.SubmitProviderAuthCallback(rctx, ownerID, sessionID, agyProvider.Id, attempt.AttemptID, SubmitProviderAuthRequest{
		CallbackURL: "4/0Ab-x_y.z",
	})
	require.NoError(t, err)

	select {
	case frame := <-serverFrames:
		require.Equal(t, MsgServerProviderAuthSubmit, frame.Type)
		var sub ServerProviderAuthSubmitPayload
		require.NoError(t, json.Unmarshal(frame.Payload, &sub))
		require.Equal(t, attempt.AttemptID, sub.AttemptID)
		require.Equal(t, "4/0Ab-x_y.z", sub.CallbackURL)
	case <-time.After(2 * time.Second):
		t.Fatal("expected server.provider_auth.submit frame")
	}
}

func TestProviderAuthManager_PersistentMultiPodAndEncryption(t *testing.T) {
	memStore := newMemHarnessStore()
	sharedSigner := newEphemeralScopedTokenSigner(DefaultScopedRunTokenTTL)

	podA := newPersistentProviderAuthManager(memStore, sharedSigner, "pod-a", nil)
	podB := newPersistentProviderAuthManager(memStore, sharedSigner, "pod-b", nil)

	now := time.Unix(1_750_000_000, 0)
	podA.now = func() time.Time { return now }
	podB.now = func() time.Time { return now }

	ownerID := model.NewId()
	sessionID := model.NewId()
	envID := model.NewId()
	provider := &model.AgentProviderInstance{
		Id:          model.NewId(),
		DriverKind:  model.AgentDriverCodex,
		InstanceKey: "default",
	}

	// Pod A reserves an active attempt.
	rec, err := podA.reserveAttempt(ownerID, sessionID, envID, 7, provider, model.ProviderAuthMethodDeviceCode, 300)
	require.NoError(t, err)
	require.NotEmpty(t, rec.attemptID)

	// Pod B cannot reserve a conflicting active attempt for the same (env, driver, instance).
	_, err = podB.reserveAttempt(ownerID, sessionID, envID, 1, provider, model.ProviderAuthMethodDeviceCode, 300)
	require.ErrorIs(t, err, ErrProviderAuthBusy)

	// Pod A receives device-code challenge progress from the runner.
	const verificationURI = "https://auth.openai.com/codex/device"
	const userCode = "ABCD-9876"
	podA.handleProgress(envID, 7, &RunnerProviderAuthProgressPayload{
		AttemptID:       rec.attemptID,
		DriverKind:      model.AgentDriverCodex,
		InstanceKey:     "default",
		Method:          model.ProviderAuthMethodDeviceCode,
		State:           "awaiting_device_code",
		VerificationURI: verificationURI,
		UserCode:        userCode,
	})

	// Stored ciphertext must be encrypted at rest (no plaintext URL/code in raw bytes).
	rawRow, err := memStore.GetProviderAuthAttempt(request.EmptyContext(nil), rec.attemptID)
	require.NoError(t, err)
	require.NotEmpty(t, rawRow.ChallengeCiphertext)
	require.NotContains(t, string(rawRow.ChallengeCiphertext), verificationURI)
	require.NotContains(t, string(rawRow.ChallengeCiphertext), userCode)

	// Pod B reads both active and specific attempt views and decrypts with the shared cluster key.
	viewByID, err := podB.getAttemptForSession(ownerID, sessionID, envID, provider.Id, rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_device_code", viewByID.State)
	assert.Equal(t, verificationURI, viewByID.VerificationURI)
	assert.Equal(t, userCode, viewByID.UserCode)

	activeView := podB.getActiveAttemptForSession(ownerID, sessionID, envID, provider.Id)
	require.NotNil(t, activeView)
	assert.Equal(t, rec.attemptID, activeView.AttemptID)
	assert.Equal(t, userCode, activeView.UserCode)

	// Wrong session cannot read the attempt on Pod B.
	_, err = podB.getAttemptForSession(ownerID, model.NewId(), envID, provider.Id, rec.attemptID)
	require.ErrorIs(t, err, ErrProviderAuthNotFound)

	// A stale disconnect on Pod B must NOT invalidate Pod A's connection gen.
	podB.invalidateEnvGen(envID, 7)
	stillActive, err := podB.getAttemptForSession(ownerID, sessionID, envID, provider.Id, rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_device_code", stillActive.State)

	// Terminal progress on Pod A wipes ChallengeCiphertext at rest.
	podA.handleProgress(envID, 7, &RunnerProviderAuthProgressPayload{
		AttemptID:          rec.attemptID,
		DriverKind:         model.AgentDriverCodex,
		InstanceKey:        "default",
		Method:             model.ProviderAuthMethodDeviceCode,
		State:              "succeeded",
		VerificationStatus: "verified",
	})
	terminalRow, err := memStore.GetProviderAuthAttempt(request.EmptyContext(nil), rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "succeeded", terminalRow.State)
	assert.Empty(t, terminalRow.ChallengeCiphertext, "terminal state must wipe encrypted challenge payload")

	// After terminal state, Pod B can immediately start a new attempt and invalidate stale pods on runner ready.
	rec2, err := podB.reserveAttempt(ownerID, sessionID, envID, 2, provider, model.ProviderAuthMethodDeviceCode, 300)
	require.NoError(t, err)
	// Pod A accepts a replacement runner connection (connGen=9) -> invalidates Pod B's attempt (node=pod-b, gen=2).
	podA.invalidateEnv(envID, 9)
	expiredView, err := podA.getAttemptForSession(ownerID, sessionID, envID, provider.Id, rec2.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "expired", expiredView.State)
}

type flakyProviderAuthStore struct {
	*memHarnessStore
	mu              sync.Mutex
	getFailsLeft    int
	updateFailsLeft int
}

func (s *flakyProviderAuthStore) GetProviderAuthAttempt(rctx request.CTX, id string) (*model.AgentProviderAuthAttempt, error) {
	s.mu.Lock()
	if s.getFailsLeft > 0 {
		s.getFailsLeft--
		s.mu.Unlock()
		return nil, errors.New("transient db read error")
	}
	s.mu.Unlock()
	return s.memHarnessStore.GetProviderAuthAttempt(rctx, id)
}

func (s *flakyProviderAuthStore) UpdateProviderAuthAttempt(rctx request.CTX, attempt *model.AgentProviderAuthAttempt) (bool, error) {
	s.mu.Lock()
	if s.updateFailsLeft > 0 {
		s.updateFailsLeft--
		s.mu.Unlock()
		return false, errors.New("transient db write error")
	}
	s.mu.Unlock()
	return s.memHarnessStore.UpdateProviderAuthAttempt(rctx, attempt)
}

type stubProviderAuthRouter struct {
	mu          sync.Mutex
	submitCalls []string
	cancelCalls []string
	submitErr   error
	cancelErr   error
}

func (r *stubProviderAuthRouter) SubmitProviderAuth(_ context.Context, targetNodeID, envID string, expectedGen uint64, attemptID, callbackURL string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.submitCalls = append(r.submitCalls, fmt.Sprintf("%s:%s:%d:%s", targetNodeID, envID, expectedGen, attemptID))
	return r.submitErr
}

func (r *stubProviderAuthRouter) CancelProviderAuth(_ context.Context, targetNodeID, envID string, expectedGen uint64, attemptID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cancelCalls = append(r.cancelCalls, fmt.Sprintf("%s:%s:%d:%s", targetNodeID, envID, expectedGen, attemptID))
	return r.cancelErr
}

func TestProviderAuthManager_ProgressRetriesAndCrossNodeSafety(t *testing.T) {
	baseStore := newMemHarnessStore()
	flakyStore := &flakyProviderAuthStore{memHarnessStore: baseStore}
	signer := newEphemeralScopedTokenSigner(time.Hour)
	logger := mlog.CreateTestLogger(t)

	ownerID := model.NewId()
	sessionID := model.NewId()
	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     ownerID,
		ConnectedNodeId: "pod-a",
		Status:          model.AgentEnvStatusReady,
	}
	_, err := baseStore.SaveEnvironment(request.EmptyContext(nil), env)
	require.NoError(t, err)

	provider := &model.AgentProviderInstance{
		Id:            model.NewId(),
		EnvironmentId: env.Id,
		DriverKind:    model.AgentDriverCodex,
		InstanceKey:   strings.Repeat("k", 100), // >64 chars, <=128 chars
		Enabled:       true,
	}
	require.NoError(t, baseStore.UpsertProviderInstancesForEnv(request.EmptyContext(nil), env.Id, []*model.AgentProviderInstance{provider}))

	podA := newPersistentProviderAuthManager(flakyStore, signer, "pod-a", logger)
	rec, err := podA.reserveAttempt(ownerID, sessionID, env.Id, 42, provider, model.ProviderAuthMethodBrowserCallback, 300)
	require.NoError(t, err)

	// 1. Transient DB read + write errors during handleProgress recover via bounded retries.
	flakyStore.getFailsLeft = 1
	flakyStore.updateFailsLeft = 1
	podA.handleProgress(env.Id, 42, &RunnerProviderAuthProgressPayload{
		AttemptID:      rec.attemptID,
		DriverKind:     provider.DriverKind,
		InstanceKey:    provider.InstanceKey,
		Method:         model.ProviderAuthMethodBrowserCallback,
		State:          "awaiting_callback",
		CallbackPrefix: "http://127.0.0.1:1455/auth/callback",
	})
	view, err := podA.getAttemptForSession(ownerID, sessionID, env.Id, provider.Id, rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_callback", view.State)

	// 2. Non-owning Pod B without a router must NOT corrupt or cancel Pod A's live attempt.
	orchB := NewOrchestrator(OrchestratorConfig{
		Store:       baseStore,
		TokenSigner: signer,
		Host:        newFakeAppHost(),
		NodeID:      "pod-b",
	})
	_, err = orchB.SubmitProviderAuthCallback(request.EmptyContext(nil), ownerID, sessionID, provider.Id, rec.attemptID, SubmitProviderAuthRequest{
		CallbackURL: "http://127.0.0.1:1455/auth/callback?code=abc",
	})
	require.ErrorIs(t, err, ErrProviderAuthNodeMismatch)

	_, err = orchB.CancelProviderAuthAttempt(request.EmptyContext(nil), ownerID, sessionID, provider.Id, rec.attemptID)
	require.ErrorIs(t, err, ErrProviderAuthCancelFailed)

	// Attempt must remain active and uncorrupted on Pod A.
	stillActive, err := podA.getAttemptForSession(ownerID, sessionID, env.Id, provider.Id, rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "awaiting_callback", stillActive.State)

	// 3. Non-owning Pod B WITH a router forwards submit and cancel to pod-a with exact gen.
	router := &stubProviderAuthRouter{}
	orchBWithRouter := NewOrchestrator(OrchestratorConfig{
		Store:              baseStore,
		TokenSigner:        signer,
		Host:               newFakeAppHost(),
		NodeID:             "pod-b",
		ProviderAuthRouter: router,
	})
	_, err = orchBWithRouter.SubmitProviderAuthCallback(request.EmptyContext(nil), ownerID, sessionID, provider.Id, rec.attemptID, SubmitProviderAuthRequest{
		CallbackURL: "http://127.0.0.1:1455/auth/callback?code=abc",
	})
	require.NoError(t, err)
	require.Len(t, router.submitCalls, 1)
	assert.Equal(t, fmt.Sprintf("pod-a:%s:42:%s", env.Id, rec.attemptID), router.submitCalls[0])

	// 4. Once runner disconnects from pod-a, Pod B without router can safely commit cancel.
	require.NoError(t, baseStore.UpdateEnvironmentStatus(request.EmptyContext(nil), env.Id, model.AgentEnvStatusDegraded, "", 0))
	canceledView, err := orchB.CancelProviderAuthAttempt(request.EmptyContext(nil), ownerID, sessionID, provider.Id, rec.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "canceled", canceledView.State)

	// 5. Startup recovery on pod-a (invalidateEnv with exceptConnGen=0) must only expire pod-a's
	// own attempts and never expire a live takeover attempt created on pod-b.
	podB := newPersistentProviderAuthManager(flakyStore, signer, "pod-b", logger)
	recB, err := podB.reserveAttempt(ownerID, sessionID, env.Id, 99, provider, model.ProviderAuthMethodDeviceCode, 300)
	require.NoError(t, err)
	podA.invalidateEnv(env.Id, 0)
	stillLiveB, err := podB.getAttemptForSession(ownerID, sessionID, env.Id, provider.Id, recB.attemptID)
	require.NoError(t, err)
	assert.Equal(t, "starting", stillLiveB.State, "pod-a startup invalidation must not expire pod-b's live attempt")
}
