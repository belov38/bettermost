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
		assert.False(t, AgentDriverKind("").IsValid())
		assert.False(t, AgentDriverKind("unknown").IsValid())
	})

	t.Run("AgentProvisionerKind", func(t *testing.T) {
		assert.True(t, AgentProvisionerK8s.IsValid())
		assert.True(t, AgentProvisionerExternal.IsValid())
		assert.False(t, AgentProvisionerKind("").IsValid())
		assert.False(t, AgentProvisionerKind("docker").IsValid())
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
		assert.True(t, AgentRunStatusRunning.IsActive())
		assert.True(t, AgentRunStatusWaitingApproval.IsActive())
		assert.False(t, AgentRunStatusCompleted.IsActive())
		assert.False(t, AgentRunStatusInterrupted.IsActive())
		assert.False(t, AgentRunStatusFailed.IsActive())

		assert.True(t, AgentRunStatusCompleted.IsTerminal())
		assert.True(t, AgentRunStatusInterrupted.IsTerminal())
		assert.True(t, AgentRunStatusFailed.IsTerminal())
		assert.False(t, AgentRunStatusRunning.IsTerminal())
		assert.False(t, AgentRunStatus("bogus").IsValid())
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
		} {
			assert.True(t, st.IsValid(), "expected valid request status: %s", st)
		}
		assert.False(t, AgentRuntimeRequestStatus("cancelled").IsValid())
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
		assert.Equal(t, AgentRuntimeModeApprovalRequired, th.RuntimeMode)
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
