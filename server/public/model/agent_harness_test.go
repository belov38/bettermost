// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package model

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAgentHarnessEnums(t *testing.T) {
	t.Run("AgentDriverKind", func(t *testing.T) {
		assert.True(t, AgentDriverCodex.IsValid())
		assert.True(t, AgentDriverClaude.IsValid())
		assert.True(t, AgentDriverOpenCode.IsValid())
		assert.True(t, AgentDriverAntigravity.IsValid())
		assert.True(t, AgentDriverACP.IsValid())
		assert.False(t, AgentDriverKind("").IsValid())
		assert.False(t, AgentDriverKind("unknown").IsValid())
	})

	t.Run("AgentProvisionerKind", func(t *testing.T) {
		assert.True(t, AgentProvisionerK8s.IsValid())
		assert.True(t, AgentProvisionerDocker.IsValid())
		assert.True(t, AgentProvisionerExternal.IsValid())
		assert.False(t, AgentProvisionerKind("").IsValid())
		assert.False(t, AgentProvisionerKind("nomad").IsValid())
	})

	t.Run("AgentEnvironmentStatus", func(t *testing.T) {
		for _, s := range []AgentEnvironmentStatus{
			AgentEnvStatusProvisioning,
			AgentEnvStatusSuspended,
			AgentEnvStatusWaking,
			AgentEnvStatusReady,
			AgentEnvStatusDegraded,
			AgentEnvStatusError,
		} {
			assert.True(t, s.IsValid(), "expected valid status: %s", s)
		}
		assert.False(t, AgentEnvironmentStatus("").IsValid())
		assert.False(t, AgentEnvironmentStatus("offline").IsValid())
	})

	t.Run("AgentTitleSource", func(t *testing.T) {
		assert.True(t, AgentTitleSourceFallback.IsValid())
		assert.True(t, AgentTitleSourceAuto.IsValid())
		assert.True(t, AgentTitleSourceUser.IsValid())
		assert.False(t, AgentTitleSource("").IsValid())
		assert.False(t, AgentTitleSource("llm").IsValid())
	})

	t.Run("AgentRuntimeMode", func(t *testing.T) {
		for _, m := range []AgentRuntimeMode{
			AgentRuntimeModeApprovalRequired,
			AgentRuntimeModeAutoAcceptEdits,
			AgentRuntimeModeAuto,
			AgentRuntimeModeFullAccess,
		} {
			assert.True(t, m.IsValid(), "expected valid runtime mode: %s", m)
		}
		assert.False(t, AgentRuntimeMode("yolo").IsValid())
	})

	t.Run("AgentInteractionMode", func(t *testing.T) {
		assert.True(t, AgentInteractionModeDefault.IsValid())
		assert.True(t, AgentInteractionModePlan.IsValid())
		assert.False(t, AgentInteractionMode("chat").IsValid())
	})

	t.Run("AgentRunStatus", func(t *testing.T) {
		assert.True(t, AgentRunStatusQueued.IsActive())
		assert.True(t, AgentRunStatusProvisioningEnvironment.IsActive())
		assert.True(t, AgentRunStatusRunning.IsActive())
		assert.True(t, AgentRunStatusWaitingApproval.IsActive())
		assert.True(t, AgentRunStatusWaitingInput.IsActive())
		assert.False(t, AgentRunStatusCompleted.IsActive())
		assert.False(t, AgentRunStatusInterrupted.IsActive())
		assert.False(t, AgentRunStatusFailed.IsActive())

		assert.True(t, AgentRunStatusProvisioningEnvironment.IsValid())
		assert.True(t, AgentRunStatusWaitingInput.IsValid())
		assert.True(t, AgentRunStatusCompleted.IsTerminal())
		assert.True(t, AgentRunStatusInterrupted.IsTerminal())
		assert.True(t, AgentRunStatusFailed.IsTerminal())
		assert.False(t, AgentRunStatusRunning.IsTerminal())
		assert.False(t, AgentRunStatus("bogus").IsValid())
	})

	t.Run("AgentProviderAuthStatus and AgentTurnItemStatus", func(t *testing.T) {
		for _, st := range []AgentProviderAuthStatus{
			AgentAuthStatusUnknown,
			AgentAuthStatusAuthenticated,
			AgentAuthStatusUnauthenticated,
			AgentAuthStatusError,
		} {
			assert.True(t, st.IsValid(), "expected valid auth status: %s", st)
		}
		assert.False(t, AgentProviderAuthStatus("expired").IsValid())

		for _, st := range []AgentTurnItemStatus{
			AgentTurnItemStatusPending,
			AgentTurnItemStatusRunning,
			AgentTurnItemStatusCompleted,
			AgentTurnItemStatusFailed,
			AgentTurnItemStatusRejected,
		} {
			assert.True(t, st.IsValid(), "expected valid item status: %s", st)
		}
		assert.False(t, AgentTurnItemStatus("bogus").IsValid())
	})

	t.Run("AgentTurnItemKind", func(t *testing.T) {
		for _, k := range []AgentTurnItemKind{
			AgentTurnItemKindText,
			AgentTurnItemKindReasoning,
			AgentTurnItemKindToolCall,
			AgentTurnItemKindCommand,
			AgentTurnItemKindFileChange,
			AgentTurnItemKindPlan,
			AgentTurnItemKindAnnotation,
			AgentTurnItemKindError,
		} {
			assert.True(t, k.IsValid(), "expected valid turn item kind: %s", k)
		}
		assert.False(t, AgentTurnItemKind("invalid").IsValid())
	})

	t.Run("AgentRuntimeRequestKind and Status", func(t *testing.T) {
		assert.True(t, AgentRuntimeRequestKindApproval.IsValid())
		assert.True(t, AgentRuntimeRequestKindUserInput.IsValid())
		assert.True(t, AgentRuntimeRequestKindPlanReview.IsValid())
		assert.False(t, AgentRuntimeRequestKind("other").IsValid())

		for _, st := range []AgentRuntimeRequestStatus{
			AgentRuntimeRequestStatusPending,
			AgentRuntimeRequestStatusApproved,
			AgentRuntimeRequestStatusRejected,
			AgentRuntimeRequestStatusAnswered,
			AgentRuntimeRequestStatusExpired,
			AgentRuntimeRequestStatusCancelled,
		} {
			assert.True(t, st.IsValid(), "expected valid request status: %s", st)
		}
		assert.False(t, AgentRuntimeRequestStatus("bogus").IsValid())
	})
}

func TestAgentEnvironmentPreSaveAndIsValid(t *testing.T) {
	validEnv := func() *AgentEnvironment {
		env := &AgentEnvironment{
			OwnerUserId:        NewId(),
			Name:               "alice-env",
			ProvisionerKind:    AgentProvisionerK8s,
			Status:             AgentEnvStatusProvisioning,
			WorkspaceRoot:      "/workspace",
			IdleSuspendMinutes: 30,
		}
		env.PreSave()
		return env
	}

	t.Run("valid environment", func(t *testing.T) {
		env := validEnv()
		require.Nil(t, env.IsValid())
		assert.True(t, IsValidId(env.Id))
		assert.Greater(t, env.CreateAt, int64(0))
		assert.Equal(t, env.CreateAt, env.UpdateAt)
		assert.Equal(t, int64(0), env.DeleteAt)
		assert.NotNil(t, env.Metadata)
	})

	t.Run("PreSave fills defaults for empty provisioner, status, idle minutes, metadata", func(t *testing.T) {
		env := &AgentEnvironment{OwnerUserId: NewId()}
		env.PreSave()
		assert.Equal(t, AgentProvisionerK8s, env.ProvisionerKind)
		assert.Equal(t, AgentEnvStatusProvisioning, env.Status)
		assert.Equal(t, AgentEnvDefaultIdleSuspendMinutes, env.IdleSuspendMinutes)
		assert.Equal(t, json.RawMessage(`{}`), env.Metadata)
		require.Nil(t, env.IsValid())
	})

	t.Run("PreUpdate bumps UpdateAt", func(t *testing.T) {
		env := validEnv()
		env.UpdateAt = 1
		env.PreUpdate()
		assert.Greater(t, env.UpdateAt, int64(1))
	})

	t.Run("AuthTokenHash omitted from JSON", func(t *testing.T) {
		env := validEnv()
		env.AuthTokenHash = "secret-sha256-hash"
		raw, err := json.Marshal(env)
		require.NoError(t, err)
		assert.NotContains(t, string(raw), "secret-sha256-hash")
	})

	cases := []struct {
		name   string
		mutate func(*AgentEnvironment)
		errID  string
	}{
		{
			name:   "invalid id",
			mutate: func(e *AgentEnvironment) { e.Id = "bad" },
			errID:  "model.agent_environment.is_valid.id.app_error",
		},
		{
			name:   "invalid owner_user_id",
			mutate: func(e *AgentEnvironment) { e.OwnerUserId = "bad" },
			errID:  "model.agent_environment.is_valid.owner_user_id.app_error",
		},
		{
			name:   "name too long",
			mutate: func(e *AgentEnvironment) { e.Name = strings.Repeat("a", AgentEnvNameMaxRunes+1) },
			errID:  "model.agent_environment.is_valid.name.app_error",
		},
		{
			name:   "invalid provisioner kind",
			mutate: func(e *AgentEnvironment) { e.ProvisionerKind = "invalid" },
			errID:  "model.agent_environment.is_valid.provisioner_kind.app_error",
		},
		{
			name:   "invalid status",
			mutate: func(e *AgentEnvironment) { e.Status = "invalid" },
			errID:  "model.agent_environment.is_valid.status.app_error",
		},
		{
			name:   "negative idle suspend minutes",
			mutate: func(e *AgentEnvironment) { e.IdleSuspendMinutes = -1 },
			errID:  "model.agent_environment.is_valid.idle_suspend_minutes.app_error",
		},
		{
			name:   "missing create_at",
			mutate: func(e *AgentEnvironment) { e.CreateAt = 0 },
			errID:  "model.agent_environment.is_valid.create_at.app_error",
		},
		{
			name:   "missing update_at",
			mutate: func(e *AgentEnvironment) { e.UpdateAt = 0 },
			errID:  "model.agent_environment.is_valid.update_at.app_error",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := validEnv()
			tc.mutate(env)
			appErr := env.IsValid()
			require.NotNil(t, appErr)
			assert.Equal(t, tc.errID, appErr.Id)
		})
	}
}

func TestAgentProviderInstancePreSaveAndIsValid(t *testing.T) {
	validInst := func() *AgentProviderInstance {
		p := &AgentProviderInstance{
			EnvironmentId: NewId(),
			DriverKind:    AgentDriverCodex,
			InstanceKey:   "default",
			DisplayName:   "Codex",
			Enabled:       true,
			Status:        "ready",
			Version:       "0.42.0",
			AuthStatus:    AgentAuthStatusAuthenticated,
			Capabilities: ProviderCapabilities{
				SupportsSteer:     true,
				SupportsInterrupt: true,
				SupportsPlanMode:  true,
				RuntimeModes:      []AgentRuntimeMode{AgentRuntimeModeApprovalRequired, AgentRuntimeModeAuto},
			},
			Models: []AgentProviderModel{
				{ID: "gpt-5-codex", DisplayName: "GPT-5 Codex", IsDefault: true},
			},
		}
		p.PreSave()
		return p
	}

	t.Run("valid provider instance", func(t *testing.T) {
		p := validInst()
		require.Nil(t, p.IsValid())
		assert.True(t, IsValidId(p.Id))
		assert.Greater(t, p.UpdateAt, int64(0))
	})

	t.Run("antigravity provider instance with installing status is valid", func(t *testing.T) {
		p := validInst()
		p.DriverKind = AgentDriverAntigravity
		p.Status = "installing"
		require.Nil(t, p.IsValid())
	})

	t.Run("acp provider instance with registry instance key is valid", func(t *testing.T) {
		p := validInst()
		p.DriverKind = AgentDriverACP
		p.InstanceKey = "github-copilot-cli"
		p.DisplayName = "GitHub Copilot"
		require.Nil(t, p.IsValid())
	})

	t.Run("rejects invalid driver and missing instance key", func(t *testing.T) {
		p := validInst()
		p.DriverKind = "invalid"
		appErr := p.IsValid()
		require.NotNil(t, appErr)
		assert.Equal(t, "model.agent_provider_instance.is_valid.driver_kind.app_error", appErr.Id)

		p2 := validInst()
		p2.InstanceKey = ""
		appErr2 := p2.IsValid()
		require.NotNil(t, appErr2)
		assert.Equal(t, "model.agent_provider_instance.is_valid.instance_key.app_error", appErr2.Id)
	})
}

func TestAgentThreadPreSaveAndIsValid(t *testing.T) {
	validThread := func() *AgentThread {
		th := &AgentThread{
			OwnerUserId:   NewId(),
			EnvironmentId: NewId(),
			ChannelId:     NewId(),
			RootPostId:    NewId(),
			BotUserId:     NewId(),
			Title:         "Fix login timeout",
			DriverKind:    AgentDriverClaude,
			Model:         "claude-sonnet-4-5",
		}
		th.PreSave()
		return th
	}

	t.Run("valid thread with defaults", func(t *testing.T) {
		th := validThread()
		require.Nil(t, th.IsValid())
		assert.Equal(t, AgentTitleSourceFallback, th.TitleSource)
		assert.Equal(t, AgentRuntimeModeFullAccess, th.RuntimeMode)
		assert.Equal(t, AgentInteractionModeDefault, th.InteractionMode)
	})

	cases := []struct {
		name   string
		mutate func(*AgentThread)
		errID  string
	}{
		{
			name:   "invalid owner_user_id",
			mutate: func(th *AgentThread) { th.OwnerUserId = "x" },
			errID:  "model.agent_thread.is_valid.owner_user_id.app_error",
		},
		{
			name:   "invalid environment_id",
			mutate: func(th *AgentThread) { th.EnvironmentId = "" },
			errID:  "model.agent_thread.is_valid.environment_id.app_error",
		},
		{
			name:   "invalid channel_id",
			mutate: func(th *AgentThread) { th.ChannelId = "" },
			errID:  "model.agent_thread.is_valid.channel_id.app_error",
		},
		{
			name:   "invalid root_post_id",
			mutate: func(th *AgentThread) { th.RootPostId = "" },
			errID:  "model.agent_thread.is_valid.root_post_id.app_error",
		},
		{
			name:   "invalid bot_user_id",
			mutate: func(th *AgentThread) { th.BotUserId = "" },
			errID:  "model.agent_thread.is_valid.bot_user_id.app_error",
		},
		{
			name:   "invalid title_source",
			mutate: func(th *AgentThread) { th.TitleSource = "invalid" },
			errID:  "model.agent_thread.is_valid.title_source.app_error",
		},
		{
			name:   "invalid driver_kind",
			mutate: func(th *AgentThread) { th.DriverKind = "invalid" },
			errID:  "model.agent_thread.is_valid.driver_kind.app_error",
		},
		{
			name:   "invalid runtime_mode",
			mutate: func(th *AgentThread) { th.RuntimeMode = "invalid" },
			errID:  "model.agent_thread.is_valid.runtime_mode.app_error",
		},
		{
			name:   "invalid interaction_mode",
			mutate: func(th *AgentThread) { th.InteractionMode = "invalid" },
			errID:  "model.agent_thread.is_valid.interaction_mode.app_error",
		},
		{
			name:   "title exceeds max runes",
			mutate: func(th *AgentThread) { th.Title = strings.Repeat("x", AgentThreadTitleMaxRunes+1) },
			errID:  "model.agent_thread.is_valid.title.app_error",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			th := validThread()
			tc.mutate(th)
			appErr := th.IsValid()
			require.NotNil(t, appErr)
			assert.Equal(t, tc.errID, appErr.Id)
		})
	}
}

func TestAgentRunTurnItemAndRuntimeRequest(t *testing.T) {
	t.Run("AgentRun PreSave and IsValid", func(t *testing.T) {
		run := &AgentRun{
			AgentThreadId: NewId(),
			DriverKind:    AgentDriverOpenCode,
			Model:         "gpt-5",
		}
		run.PreSave()
		assert.Equal(t, AgentRunStatusQueued, run.Status)
		require.Nil(t, run.IsValid())

		run.Status = "bad"
		appErr := run.IsValid()
		require.NotNil(t, appErr)
		assert.Equal(t, "model.agent_run.is_valid.status.app_error", appErr.Id)
	})

	t.Run("AgentTurnItem PreSave and IsValid", func(t *testing.T) {
		item := &AgentTurnItem{
			RunId:   NewId(),
			Ordinal: 1,
			Kind:    AgentTurnItemKindToolCall,
			Status:  AgentTurnItemStatusRunning,
			Title:   "Run tests",
		}
		item.PreSave()
		assert.Equal(t, json.RawMessage(`{}`), item.Payload)
		require.Nil(t, item.IsValid())

		item.Kind = "bad"
		appErr := item.IsValid()
		require.NotNil(t, appErr)
		assert.Equal(t, "model.agent_turn_item.is_valid.kind.app_error", appErr.Id)
	})

	t.Run("AgentRuntimeRequest PreSave and IsValid", func(t *testing.T) {
		req := &AgentRuntimeRequest{
			RunId:         NewId(),
			AgentThreadId: NewId(),
			Kind:          AgentRuntimeRequestKindApproval,
		}
		req.PreSave()
		assert.Equal(t, AgentRuntimeRequestStatusPending, req.Status)
		assert.Equal(t, json.RawMessage(`{}`), req.Payload)
		assert.Equal(t, json.RawMessage(`{}`), req.Response)
		require.Nil(t, req.IsValid())

		req.Kind = "bad"
		appErr := req.IsValid()
		require.NotNil(t, appErr)
		assert.Equal(t, "model.agent_runtime_request.is_valid.kind.app_error", appErr.Id)
	})

	t.Run("websocket event constants", func(t *testing.T) {
		assert.Equal(t, WebsocketEventType("agent_thread_updated"), WebsocketEventAgentThreadUpdated)
		assert.Equal(t, WebsocketEventType("agent_environment_status_updated"), WebsocketEventAgentEnvironmentStatusUpdated)
		assert.Equal(t, WebsocketEventType("agent_runtime_request_opened"), WebsocketEventAgentRuntimeRequestOpened)
		assert.Equal(t, WebsocketEventType("agent_runtime_request_resolved"), WebsocketEventAgentRuntimeRequestResolved)
		assert.Equal(t, WebsocketEventType("custom_mattermost-ai_postupdate"), WebsocketEventAgentsPostUpdate)
		assert.Equal(t, WebsocketEventType("custom_mattermost-ai_tool_call_status_updated"), WebsocketEventAgentsToolCallStatusUpdated)
		assert.Equal(t, "custom_llmbot", PostTypeLLMBot)
	})
}

func TestAgentHarnessValidationBoundariesAndOptionalIDs(t *testing.T) {
	t.Run("AgentEnvironment bounded string lengths", func(t *testing.T) {
		mk := func() *AgentEnvironment {
			e := &AgentEnvironment{OwnerUserId: NewId()}
			e.PreSave()
			return e
		}

		// Exact limits pass
		ok := mk()
		ok.Name = strings.Repeat("a", AgentEnvNameMaxRunes)
		ok.K8sStatefulSetName = strings.Repeat("b", AgentEnvK8sNameMaxRunes)
		ok.K8sSecretName = strings.Repeat("c", AgentEnvK8sNameMaxRunes)
		ok.K8sPVCName = strings.Repeat("d", AgentEnvK8sNameMaxRunes)
		ok.AuthTokenHash = strings.Repeat("e", AgentEnvAuthTokenHashMaxRunes)
		ok.WorkspaceRoot = strings.Repeat("f", AgentEnvWorkspaceRootMaxRunes)
		ok.ConnectedNodeId = strings.Repeat("g", AgentEnvConnectedNodeIdMaxRunes)
		require.Nil(t, ok.IsValid())

		// Limit + 1 fails
		for _, tc := range []struct {
			name   string
			mutate func(*AgentEnvironment)
			errID  string
		}{
			{"k8s_statefulset_name", func(e *AgentEnvironment) { e.K8sStatefulSetName = strings.Repeat("a", AgentEnvK8sNameMaxRunes+1) }, "model.agent_environment.is_valid.k8s_statefulset_name.app_error"},
			{"k8s_secret_name", func(e *AgentEnvironment) { e.K8sSecretName = strings.Repeat("a", AgentEnvK8sNameMaxRunes+1) }, "model.agent_environment.is_valid.k8s_secret_name.app_error"},
			{"k8s_pvc_name", func(e *AgentEnvironment) { e.K8sPVCName = strings.Repeat("a", AgentEnvK8sNameMaxRunes+1) }, "model.agent_environment.is_valid.k8s_pvc_name.app_error"},
			{"auth_token_hash", func(e *AgentEnvironment) { e.AuthTokenHash = strings.Repeat("a", AgentEnvAuthTokenHashMaxRunes+1) }, "model.agent_environment.is_valid.auth_token_hash.app_error"},
			{"connected_node_id", func(e *AgentEnvironment) { e.ConnectedNodeId = strings.Repeat("a", AgentEnvConnectedNodeIdMaxRunes+1) }, "model.agent_environment.is_valid.connected_node_id.app_error"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				e := mk()
				tc.mutate(e)
				appErr := e.IsValid()
				require.NotNil(t, appErr)
				assert.Equal(t, tc.errID, appErr.Id)
			})
		}
	})

	t.Run("AgentProviderInstance status, version, auth_status boundaries", func(t *testing.T) {
		mk := func() *AgentProviderInstance {
			p := &AgentProviderInstance{
				EnvironmentId: NewId(),
				DriverKind:    AgentDriverCodex,
				InstanceKey:   "default",
			}
			p.PreSave()
			return p
		}

		ok := mk()
		ok.Status = strings.Repeat("s", AgentProviderStatusMaxRunes)
		ok.Version = strings.Repeat("v", AgentProviderVersionMaxRunes)
		require.Nil(t, ok.IsValid())

		badStatus := mk()
		badStatus.Status = strings.Repeat("s", AgentProviderStatusMaxRunes+1)
		require.NotNil(t, badStatus.IsValid())
		assert.Equal(t, "model.agent_provider_instance.is_valid.status.app_error", badStatus.IsValid().Id)

		badVer := mk()
		badVer.Version = strings.Repeat("v", AgentProviderVersionMaxRunes+1)
		require.NotNil(t, badVer.IsValid())
		assert.Equal(t, "model.agent_provider_instance.is_valid.version.app_error", badVer.IsValid().Id)

		badAuth := mk()
		badAuth.AuthStatus = "bogus"
		require.NotNil(t, badAuth.IsValid())
		assert.Equal(t, "model.agent_provider_instance.is_valid.auth_status.app_error", badAuth.IsValid().Id)
	})

	t.Run("AgentThread optional ProviderInstanceId and string boundaries", func(t *testing.T) {
		mk := func() *AgentThread {
			th := &AgentThread{
				OwnerUserId:   NewId(),
				EnvironmentId: NewId(),
				ChannelId:     NewId(),
				RootPostId:    NewId(),
				BotUserId:     NewId(),
				DriverKind:    AgentDriverCodex,
			}
			th.PreSave()
			return th
		}

		ok := mk()
		ok.ProviderInstanceId = NewId()
		ok.NativeThreadId = strings.Repeat("n", AgentNativeIdMaxRunes)
		ok.Model = strings.Repeat("m", AgentModelNameMaxRunes)
		require.Nil(t, ok.IsValid())

		badProv := mk()
		badProv.ProviderInstanceId = "not-a-valid-id"
		require.NotNil(t, badProv.IsValid())
		assert.Equal(t, "model.agent_thread.is_valid.provider_instance_id.app_error", badProv.IsValid().Id)

		badNative := mk()
		badNative.NativeThreadId = strings.Repeat("n", AgentNativeIdMaxRunes+1)
		require.NotNil(t, badNative.IsValid())
		assert.Equal(t, "model.agent_thread.is_valid.native_thread_id.app_error", badNative.IsValid().Id)

		badModel := mk()
		badModel.Model = strings.Repeat("m", AgentModelNameMaxRunes+1)
		require.NotNil(t, badModel.IsValid())
		assert.Equal(t, "model.agent_thread.is_valid.model.app_error", badModel.IsValid().Id)
	})

	t.Run("AgentRun optional post IDs and string boundaries", func(t *testing.T) {
		mk := func() *AgentRun {
			r := &AgentRun{
				AgentThreadId: NewId(),
				DriverKind:    AgentDriverClaude,
			}
			r.PreSave()
			return r
		}

		ok := mk()
		ok.TriggerPostId = NewId()
		ok.ResponsePostId = NewId()
		ok.NativeTurnId = strings.Repeat("t", AgentNativeIdMaxRunes)
		ok.Model = strings.Repeat("m", AgentModelNameMaxRunes)
		ok.ErrorCode = strings.Repeat("e", AgentRunErrorCodeMaxRunes)
		require.Nil(t, ok.IsValid())

		badTrigger := mk()
		badTrigger.TriggerPostId = "bad"
		require.NotNil(t, badTrigger.IsValid())
		assert.Equal(t, "model.agent_run.is_valid.trigger_post_id.app_error", badTrigger.IsValid().Id)

		badResp := mk()
		badResp.ResponsePostId = "bad"
		require.NotNil(t, badResp.IsValid())
		assert.Equal(t, "model.agent_run.is_valid.response_post_id.app_error", badResp.IsValid().Id)

		badNative := mk()
		badNative.NativeTurnId = strings.Repeat("t", AgentNativeIdMaxRunes+1)
		require.NotNil(t, badNative.IsValid())
		assert.Equal(t, "model.agent_run.is_valid.native_turn_id.app_error", badNative.IsValid().Id)

		badModel := mk()
		badModel.Model = strings.Repeat("m", AgentModelNameMaxRunes+1)
		require.NotNil(t, badModel.IsValid())
		assert.Equal(t, "model.agent_run.is_valid.model.app_error", badModel.IsValid().Id)

		badErrCode := mk()
		badErrCode.ErrorCode = strings.Repeat("e", AgentRunErrorCodeMaxRunes+1)
		require.NotNil(t, badErrCode.IsValid())
		assert.Equal(t, "model.agent_run.is_valid.error_code.app_error", badErrCode.IsValid().Id)
	})

	t.Run("AgentTurnItem and AgentRuntimeRequest boundaries", func(t *testing.T) {
		item := &AgentTurnItem{
			RunId:        NewId(),
			Kind:         AgentTurnItemKindText,
			NativeItemId: strings.Repeat("i", AgentNativeIdMaxRunes),
			Status:       AgentTurnItemStatusCompleted,
		}
		item.PreSave()
		require.Nil(t, item.IsValid())

		itemBadStatus := item.Clone()
		itemBadStatus.Status = "bogus"
		require.NotNil(t, itemBadStatus.IsValid())
		assert.Equal(t, "model.agent_turn_item.is_valid.status.app_error", itemBadStatus.IsValid().Id)

		itemBadNative := item.Clone()
		itemBadNative.NativeItemId = strings.Repeat("i", AgentNativeIdMaxRunes+1)
		require.NotNil(t, itemBadNative.IsValid())
		assert.Equal(t, "model.agent_turn_item.is_valid.native_item_id.app_error", itemBadNative.IsValid().Id)

		req := &AgentRuntimeRequest{
			RunId:           NewId(),
			AgentThreadId:   NewId(),
			Kind:            AgentRuntimeRequestKindApproval,
			NativeRequestId: strings.Repeat("r", AgentNativeIdMaxRunes),
		}
		req.PreSave()
		require.Nil(t, req.IsValid())

		reqBadNative := req.Clone()
		reqBadNative.NativeRequestId = strings.Repeat("r", AgentNativeIdMaxRunes+1)
		require.NotNil(t, reqBadNative.IsValid())
		assert.Equal(t, "model.agent_runtime_request.is_valid.native_request_id.app_error", reqBadNative.IsValid().Id)
	})
}

func TestAgentSchedulePreSaveAndIsValid(t *testing.T) {
	mk := func() *AgentSchedule {
		s := &AgentSchedule{
			UserId:    NewId(),
			BotUserId: NewId(),
			Title:     "Daily standup digest",
			Prompt:    "Summarize open PRs",
			CronExpr:  "0 9 * * 1-5",
			Driver:    AgentDriverCodex,
			Enabled:   true,
		}
		s.PreSave()
		return s
	}

	valid := mk()
	require.Nil(t, valid.IsValid())
	assert.NotEmpty(t, valid.Id)
	assert.Greater(t, valid.CreateAt, int64(0))

	intervalValid := mk()
	intervalValid.CronExpr = ""
	intervalValid.IntervalSeconds = AgentScheduleMinIntervalSeconds
	require.Nil(t, intervalValid.IsValid())

	cases := []struct {
		name   string
		mutate func(*AgentSchedule)
		errID  string
	}{
		{"invalid id", func(s *AgentSchedule) { s.Id = "bad" }, "model.agent_schedule.is_valid.id.app_error"},
		{"invalid user_id", func(s *AgentSchedule) { s.UserId = "bad" }, "model.agent_schedule.is_valid.user_id.app_error"},
		{"invalid bot_user_id", func(s *AgentSchedule) { s.BotUserId = "bad" }, "model.agent_schedule.is_valid.bot_user_id.app_error"},
		{"invalid channel_id", func(s *AgentSchedule) { s.ChannelId = "bad" }, "model.agent_schedule.is_valid.channel_id.app_error"},
		{"empty prompt", func(s *AgentSchedule) { s.Prompt = "   " }, "model.agent_schedule.is_valid.prompt.app_error"},
		{"missing timing", func(s *AgentSchedule) { s.CronExpr = ""; s.IntervalSeconds = 0 }, "model.agent_schedule.is_valid.schedule.app_error"},
		{"short interval", func(s *AgentSchedule) { s.CronExpr = ""; s.IntervalSeconds = 60 }, "model.agent_schedule.is_valid.interval_seconds.app_error"},
		{"invalid driver", func(s *AgentSchedule) { s.Driver = "bogus" }, "model.agent_schedule.is_valid.driver.app_error"},
		{"invalid runtime_mode", func(s *AgentSchedule) { s.RuntimeMode = "bogus" }, "model.agent_schedule.is_valid.runtime_mode.app_error"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := mk()
			tc.mutate(s)
			err := s.IsValid()
			require.NotNil(t, err)
			assert.Equal(t, tc.errID, err.Id)
		})
	}
}

func TestIsValidAgentReasoningEffort(t *testing.T) {
	for _, v := range []string{"", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"} {
		assert.True(t, IsValidAgentReasoningEffort(v), "expected valid effort: %q", v)
	}
	for _, v := range []string{"super", "LOW", " extreme", "bogus"} {
		assert.False(t, IsValidAgentReasoningEffort(v), "expected invalid effort: %q", v)
	}

	th := &AgentThread{
		Id:            NewId(),
		OwnerUserId:   NewId(),
		BotUserId:     NewId(),
		EnvironmentId: NewId(),
		ChannelId:     NewId(),
		RootPostId:    NewId(),
		DriverKind:    AgentDriverCodex,
		RuntimeMode:   AgentRuntimeModeFullAccess,
		TitleSource:   AgentTitleSourceFallback,
		CreateAt:      GetMillis(),
		UpdateAt:      GetMillis(),
	}
	th.PreSave()
	th.ReasoningEffort = "ultra"
	require.Nil(t, th.IsValid())

	th.ReasoningEffort = "invalid"
	err := th.IsValid()
	require.NotNil(t, err)
	assert.Equal(t, "model.agent_thread.is_valid.reasoning_effort.app_error", err.Id)
}

func TestAgentProviderInstanceUsageLimits(t *testing.T) {
	mk := func() *AgentProviderInstance {
		p := &AgentProviderInstance{
			EnvironmentId: NewId(),
			DriverKind:    AgentDriverAntigravity,
			InstanceKey:   "default",
			DisplayName:   "Antigravity",
			Enabled:       true,
			Status:        "ready",
			AuthStatus:    AgentAuthStatusAuthenticated,
			UsageLimits: &ProviderUsageLimitsSnapshot{
				CheckedAt: "2026-12-15T10:00:00Z",
				Windows: []ProviderUsageWindow{
					{
						ID:                 "gemini-5h",
						Kind:               ProviderUsageWindowKindSession,
						Label:              "Session",
						ModelFamily:        "Gemini",
						ModelIDs:           []string{"gemini-2.5-pro"},
						UsedPercent:        25,
						RemainingPercent:   75,
						ResetsAt:           "2026-12-15T15:00:00Z",
						WindowDurationMins: 300,
					},
				},
			},
		}
		p.PreSave()
		return p
	}

	valid := mk()
	require.Nil(t, valid.IsValid())

	// Deep copy isolates UsageLimits mutations
	cloned := valid.Clone()
	require.NotNil(t, cloned.UsageLimits)
	cloned.UsageLimits.Windows[0].UsedPercent = 99
	cloned.UsageLimits.Windows[0].ModelIDs[0] = "mutated"
	assert.Equal(t, float64(25), valid.UsageLimits.Windows[0].UsedPercent)
	assert.Equal(t, "gemini-2.5-pro", valid.UsageLimits.Windows[0].ModelIDs[0])

	// PreSave normalizes nil windows slice to empty slice
	emptyWin := mk()
	emptyWin.UsageLimits = &ProviderUsageLimitsSnapshot{
		CheckedAt: "2026-12-15T10:00:00Z",
		Unavailable: &ProviderUsageLimitsUnavailable{
			Reason:  ProviderUsageLimitsUnavailableUnsupported,
			Message: "No subscription limits.",
		},
	}
	emptyWin.PreSave()
	require.NotNil(t, emptyWin.UsageLimits.Windows)
	require.Nil(t, emptyWin.IsValid())

	// Validation boundaries
	badPercent := mk()
	badPercent.UsageLimits.Windows[0].UsedPercent = 101
	require.NotNil(t, badPercent.IsValid())
	assert.Equal(t, "model.agent_provider_instance.is_valid.usage_limits.app_error", badPercent.IsValid().Id)

	badKind := mk()
	badKind.UsageLimits.Windows[0].Kind = "bogus"
	require.NotNil(t, badKind.IsValid())
	assert.Equal(t, "model.agent_provider_instance.is_valid.usage_limits.app_error", badKind.IsValid().Id)

	badReason := mk()
	badReason.UsageLimits.Unavailable = &ProviderUsageLimitsUnavailable{Reason: "unknown"}
	require.NotNil(t, badReason.IsValid())
	assert.Equal(t, "model.agent_provider_instance.is_valid.usage_limits.app_error", badReason.IsValid().Id)
}
