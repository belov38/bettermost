// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func TestParseScheduleSpecAndNextRun(t *testing.T) {
	base := time.Date(2026, 3, 2, 8, 12, 30, 0, time.UTC) // Monday

	t.Run("valid expressions and exact next run", func(t *testing.T) {
		cases := []struct {
			name            string
			cronExpr        string
			intervalSeconds int
			want            time.Time
		}{
			{
				name:     "every 5 minutes",
				cronExpr: "*/5 * * * *",
				want:     time.Date(2026, 3, 2, 8, 15, 0, 0, time.UTC),
			},
			{
				name:     "weekdays at 09:00",
				cronExpr: "0 9 * * 1-5",
				want:     time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC),
			},
			{
				name:     "named month and weekday",
				cronExpr: "30 14 * MAR MON",
				want:     time.Date(2026, 3, 2, 14, 30, 0, 0, time.UTC),
			},
			{
				name:     "sunday via 7",
				cronExpr: "0 10 * * 7",
				want:     time.Date(2026, 3, 8, 10, 0, 0, 0, time.UTC),
			},
			{
				name:     "@hourly",
				cronExpr: "@hourly",
				want:     time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC),
			},
			{
				name:     "@daily",
				cronExpr: "@daily",
				want:     time.Date(2026, 3, 3, 0, 0, 0, 0, time.UTC),
			},
			{
				name:     "@weekly",
				cronExpr: "@weekly",
				want:     time.Date(2026, 3, 8, 0, 0, 0, 0, time.UTC),
			},
			{
				name:     "@monthly",
				cronExpr: "@monthly",
				want:     time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC),
			},
			{
				name:     "@every 15m",
				cronExpr: "@every 15m",
				want:     base.Add(15 * time.Minute),
			},
			{
				name:            "interval_seconds 300",
				intervalSeconds: 300,
				want:            base.Add(5 * time.Minute),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, err := ComputeNextScheduleRun(tc.cronExpr, tc.intervalSeconds, base)
				require.NoError(t, err)
				assert.Equal(t, tc.want, got)
			})
		}
	})

	t.Run("minimum 5-minute interval guardrail", func(t *testing.T) {
		for _, tc := range []struct {
			cronExpr        string
			intervalSeconds int
		}{
			{"* * * * *", 0},
			{"*/2 * * * *", 0},
			{"*/4 * * * *", 0},
			{"0,1 * * * *", 0},
			{"@every 4m", 0},
			{"@every 30s", 0},
			{"", 60},
			{"", 299},
		} {
			_, err := ParseScheduleSpec(tc.cronExpr, tc.intervalSeconds)
			assert.ErrorIs(t, err, ErrScheduleIntervalTooShort, "expected too-short error for cron=%q interval=%d", tc.cronExpr, tc.intervalSeconds)
		}
	})

	t.Run("invalid expressions rejected", func(t *testing.T) {
		for _, tc := range []struct {
			cronExpr        string
			intervalSeconds int
		}{
			{"", 0},
			{"0 9 * * *", 600},
			{"0 9 * *", 0},
			{"60 9 * * *", 0},
			{"0 25 * * *", 0},
			{"0 0 31 2 *", 0},
			{"@yearly_bogus", 0},
			{"@every notaduration", 0},
			{"", -10},
		} {
			_, err := ParseScheduleSpec(tc.cronExpr, tc.intervalSeconds)
			assert.ErrorIs(t, err, ErrInvalidScheduleExpr, "expected invalid expr error for cron=%q interval=%d", tc.cronExpr, tc.intervalSeconds)
		}
	})
}

func TestSchedulerAtomicClaimClusterSafety(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	nowTime := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	nowMillis := nowTime.UnixMilli()

	sched, err := st.SaveSchedule(rctx, &model.AgentSchedule{
		UserId:          model.NewId(),
		BotUserId:       model.NewId(),
		Title:           "Clustered digest",
		Prompt:          "Check metrics",
		IntervalSeconds: 600,
		NextRunAt:       nowMillis - 1000,
		Enabled:         true,
	})
	require.NoError(t, err)

	// 1. When IsEnabled returns false, RunOnce is a complete no-op.
	var disabledCalls atomic.Int32
	disabledSched := NewScheduler(SchedulerConfig{
		Store:     st,
		IsEnabled: func() bool { return false },
		ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
			disabledCalls.Add(1)
			return &model.AgentRun{Id: model.NewId()}, nil
		},
		Now: func() time.Time { return nowTime },
	})
	require.NoError(t, disabledSched.RunOnce(context.Background()))
	assert.Equal(t, int32(0), disabledCalls.Load())

	// 2. Five simulated cluster nodes race RunOnce simultaneously on the same due schedule:
	// atomic ClaimDueSchedule guarantees EXACTLY ONE execution!
	var execCount atomic.Int32
	expectedRunID := model.NewId()
	const clusterNodes = 5

	var wg sync.WaitGroup
	startCh := make(chan struct{})
	for i := 0; i < clusterNodes; i++ {
		nodeSched := NewScheduler(SchedulerConfig{
			Store:     st,
			IsEnabled: func() bool { return true },
			ExecuteFn: func(_ request.CTX, s *model.AgentSchedule) (*model.AgentRun, error) {
				execCount.Add(1)
				return &model.AgentRun{Id: expectedRunID}, nil
			},
			Now: func() time.Time { return nowTime },
		})
		wg.Add(1)
		go func(sc *Scheduler) {
			defer wg.Done()
			<-startCh
			_ = sc.RunOnce(context.Background())
		}(nodeSched)
	}
	close(startCh)
	wg.Wait()

	assert.Equal(t, int32(1), execCount.Load(), "clustered nodes must never double-fire the same due schedule")

	updated, err := st.GetSchedule(rctx, sched.Id)
	require.NoError(t, err)
	assert.Equal(t, expectedRunID, updated.LastRunId)
	assert.Empty(t, updated.LastError)
	assert.Equal(t, nowTime.Add(600*time.Second).UnixMilli(), updated.NextRunAt)

	// 3. Execution error records LastError without crashing or resetting NextRunAt backwards.
	failTime := nowTime.Add(601 * time.Second)
	errSched := NewScheduler(SchedulerConfig{
		Store:     st,
		IsEnabled: func() bool { return true },
		ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
			return nil, errors.New("runner disconnected")
		},
		Now: func() time.Time { return failTime },
	})
	require.NoError(t, errSched.RunOnce(context.Background()))

	afterErr, err := st.GetSchedule(rctx, sched.Id)
	require.NoError(t, err)
	assert.Equal(t, "runner disconnected", afterErr.LastError)
	assert.Equal(t, expectedRunID, afterErr.LastRunId)
	assert.Equal(t, failTime.Add(600*time.Second).UnixMilli(), afterErr.NextRunAt)

	// 4. Start / Stop lifecycle is clean and idempotent.
	loopSched := NewScheduler(SchedulerConfig{
		Store:     st,
		IsEnabled: func() bool { return true },
		Interval:  10 * time.Millisecond,
		ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
			return &model.AgentRun{Id: model.NewId()}, nil
		},
	})
	assert.False(t, loopSched.IsRunning())
	loopSched.Start()
	loopSched.Start() // idempotent
	assert.True(t, loopSched.IsRunning())
	loopSched.Stop()
	loopSched.Stop() // idempotent
	assert.False(t, loopSched.IsRunning())
}

func TestOrchestratorSchedulesCRUDAndTenantIsolation(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-sched",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	userB := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice", IsBot: false}
	host.users[userB] = &model.User{Id: userB, Username: "bob", IsBot: false}

	chPub := &model.Channel{Id: model.NewId(), Type: model.ChannelTypeOpen, Name: "ops"}
	chPriv := &model.Channel{Id: model.NewId(), Type: model.ChannelTypePrivate, Name: "bobs-private"}
	host.channels[chPub.Id] = chPub
	host.channels[chPriv.Id] = chPriv
	host.channelAccess = map[string]bool{
		userA + ":" + chPub.Id:  true,
		userB + ":" + chPriv.Id: true,
	}

	// Provision separate personal environments and connect runners for both users.
	envA, tokA, err := orch.EnsureUserEnvironment(rctx, userA)
	require.NoError(t, err)
	envB, tokB, err := orch.EnsureUserEnvironment(rctx, userB)
	require.NoError(t, err)

	connA, srvA, cmdsA := connectTestRunner(t, orch.Gateway(), tokA, envA.Id, nil)
	defer srvA.Close()
	defer connA.Close()
	connB, srvB, cmdsB := connectTestRunner(t, orch.Gateway(), tokB, envB.Id, nil)
	defer srvB.Close()
	defer connB.Close()

	// 1. User A cannot create a schedule targeting User B's private channel.
	_, err = orch.CreateSchedule(rctx, userA, CreateScheduleRequest{
		ChannelID: chPriv.Id,
		Title:     "Unauthorized",
		Prompt:    "Read secret channel",
		CronExpr:  "@hourly",
	})
	assert.ErrorIs(t, err, ErrScheduleChannelForbidden)

	// 2. Invalid bot ID rejected.
	_, err = orch.CreateSchedule(rctx, userA, CreateScheduleRequest{
		BotUserID: model.NewId(),
		Prompt:    "Hello",
		CronExpr:  "@hourly",
	})
	assert.ErrorIs(t, err, ErrInvalidScheduleBot)

	// 3. Valid DM schedule created for User A.
	schedA, err := orch.CreateSchedule(rctx, userA, CreateScheduleRequest{
		Title:    "Daily Digest",
		Prompt:   "Summarize my open tasks",
		CronExpr: "0 9 * * 1-5",
		Driver:   model.AgentDriverClaude,
	})
	require.NoError(t, err)
	assert.Equal(t, userA, schedA.UserId)
	assert.True(t, schedA.Enabled)
	assert.Greater(t, schedA.NextRunAt, int64(0))

	// 4. TriggerScheduleNow executes strictly inside User A's personal environment (never User B's!).
	runA, err := orch.TriggerScheduleNow(rctx, schedA.Id)
	require.NoError(t, err)
	require.NotNil(t, runA)

	cmdA := waitForCmd(t, cmdsA, MsgServerStartTurn)
	var startPayload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(cmdA.Payload, &startPayload))
	assert.Equal(t, "Summarize my open tasks", startPayload.Prompt)
	assert.Equal(t, model.AgentDriverClaude, startPayload.DriverKind)

	select {
	case unexpected := <-cmdsB:
		t.Fatalf("userB's runner received unexpected command from userA's schedule: %s", unexpected.Type)
	case <-time.After(100 * time.Millisecond):
	}

	gotSchedA, err := orch.GetSchedule(rctx, schedA.Id)
	require.NoError(t, err)
	assert.Equal(t, runA.Id, gotSchedA.LastRunId)
	assert.Empty(t, gotSchedA.LastError)

	// Overlapping manual TriggerScheduleNow while runA is still active is rejected cleanly.
	_, err = orch.TriggerScheduleNow(rctx, schedA.Id)
	assert.ErrorIs(t, err, ErrScheduleAlreadyRunning)

	// 5. Update schedule: switch from cron to interval, disable -> NextRunAt becomes 0, re-enable -> recomputed.
	interval600 := 600
	disabled := false
	updated, err := orch.UpdateSchedule(rctx, schedA.Id, UpdateScheduleRequest{
		IntervalSeconds: &interval600,
		Enabled:         &disabled,
	})
	require.NoError(t, err)
	assert.Empty(t, updated.CronExpr)
	assert.Equal(t, 600, updated.IntervalSeconds)
	assert.False(t, updated.Enabled)
	assert.Equal(t, int64(0), updated.NextRunAt)

	enabled := true
	reenabled, err := orch.UpdateSchedule(rctx, schedA.Id, UpdateScheduleRequest{Enabled: &enabled})
	require.NoError(t, err)
	assert.True(t, reenabled.Enabled)
	assert.Greater(t, reenabled.NextRunAt, int64(0))

	// 6. Channel schedule fails closed at fire time if user loses channel access.
	chSched, err := orch.CreateSchedule(rctx, userA, CreateScheduleRequest{
		ChannelID:       chPub.Id,
		Prompt:          "Post standup reminder",
		IntervalSeconds: 600,
	})
	require.NoError(t, err)

	host.mu.Lock()
	host.channelAccess[userA+":"+chPub.Id] = false
	host.mu.Unlock()

	_, err = orch.TriggerScheduleNow(rctx, chSched.Id)
	assert.ErrorIs(t, err, ErrScheduleChannelForbidden)
	afterDenied, err := orch.GetSchedule(rctx, chSched.Id)
	require.NoError(t, err)
	assert.Equal(t, "channel access denied", afterDenied.LastError)

	// 7. Delete schedule soft-deletes cleanly.
	require.NoError(t, orch.DeleteSchedule(rctx, schedA.Id))
	_, err = orch.GetSchedule(rctx, schedA.Id)
	var nf *store.ErrNotFound
	assert.ErrorAs(t, err, &nf)
}

func TestScheduleCronEdgeCasesAndMissedRunRecovery(t *testing.T) {
	t.Run("common presets, weekend range wrap, and non-UTC DST normalization", func(t *testing.T) {
		// Standard presets: daily 08:30, weekdays 09:00, Mondays 09:00
		fridayMorning := time.Date(2026, 3, 6, 9, 0, 0, 0, time.UTC) // Friday 09:00 UTC

		nextDaily, err := ComputeNextScheduleRun("30 8 * * *", 0, fridayMorning)
		require.NoError(t, err)
		assert.Equal(t, time.Date(2026, 3, 7, 8, 30, 0, 0, time.UTC), nextDaily)

		nextWeekdays, err := ComputeNextScheduleRun("0 9 * * 1-5", 0, fridayMorning)
		require.NoError(t, err)
		assert.Equal(t, time.Date(2026, 3, 9, 9, 0, 0, 0, time.UTC), nextWeekdays) // skips Sat & Sun

		nextMonday, err := ComputeNextScheduleRun("0 9 * * 1", 0, fridayMorning)
		require.NoError(t, err)
		assert.Equal(t, time.Date(2026, 3, 9, 9, 0, 0, 0, time.UTC), nextMonday)

		// Weekend wrap-around range SAT-SUN
		nextWeekend, err := ComputeNextScheduleRun("0 10 * * SAT-SUN", 0, fridayMorning)
		require.NoError(t, err)
		assert.Equal(t, time.Date(2026, 3, 7, 10, 0, 0, 0, time.UTC), nextWeekend)

		// Non-UTC input crossing US spring-forward DST boundary normalizes cleanly to UTC
		ny, err := time.LoadLocation("America/New_York")
		require.NoError(t, err)
		preDST := time.Date(2026, 3, 8, 1, 30, 0, 0, ny) // 06:30 UTC
		nextUTC, err := ComputeNextScheduleRun("0 7 * * *", 0, preDST)
		require.NoError(t, err)
		assert.Equal(t, time.Date(2026, 3, 8, 7, 0, 0, 0, time.UTC), nextUTC)
	})

	t.Run("missed runs after multi-day downtime coalesce to a single run and advance to future slot", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())

		// Schedule was due 3 days ago (Monday 09:00 UTC); server wakes up Thursday 10:15 UTC.
		staleDue := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
		wakeTime := time.Date(2026, 3, 5, 10, 15, 0, 0, time.UTC)

		sched, err := st.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:    model.NewId(),
			BotUserId: model.NewId(),
			Title:     "Weekday standup",
			Prompt:    "Summarize updates",
			CronExpr:  "0 9 * * 1-5",
			NextRunAt: staleDue.UnixMilli(),
			Enabled:   true,
		})
		require.NoError(t, err)

		var runs atomic.Int32
		sc := NewScheduler(SchedulerConfig{
			Store:     st,
			IsEnabled: func() bool { return true },
			ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
				runs.Add(1)
				return &model.AgentRun{Id: model.NewId()}, nil
			},
			Now: func() time.Time { return wakeTime },
		})

		// First sweep fires once; second immediate sweep does NOT storm backlogged days.
		require.NoError(t, sc.RunOnce(context.Background()))
		require.NoError(t, sc.RunOnce(context.Background()))
		assert.Equal(t, int32(1), runs.Load())

		updated, err := st.GetSchedule(rctx, sched.Id)
		require.NoError(t, err)
		// Next run must be Friday 2026-03-06 09:00 UTC (strictly after Thursday 10:15 UTC).
		assert.Equal(t, time.Date(2026, 3, 6, 9, 0, 0, 0, time.UTC).UnixMilli(), updated.NextRunAt)
	})

	t.Run("prevents duplicate overlapping runs while previous run is still active", func(t *testing.T) {
		st := newMemHarnessStore()
		host := newFakeAppHost()
		rctx := request.EmptyContext(host.Logger())

		userID := model.NewId()
		env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
			OwnerUserId:     userID,
			Name:            "env",
			ProvisionerKind: model.AgentProvisionerExternal,
			Status:          model.AgentEnvStatusReady,
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)
		thread, err := st.SaveThread(rctx, &model.AgentThread{
			OwnerUserId:   userID,
			EnvironmentId: env.Id,
			ChannelId:     model.NewId(),
			RootPostId:    model.NewId(),
			BotUserId:     model.NewId(),
			Title:         "Digest",
			DriverKind:    model.AgentDriverClaude,
		})
		require.NoError(t, err)
		activeRun, err := st.SaveRun(rctx, &model.AgentRun{
			AgentThreadId: thread.Id,
			DriverKind:    model.AgentDriverClaude,
			Status:        model.AgentRunStatusRunning,
		})
		require.NoError(t, err)

		nowTime := time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC)
		prevLastRunAt := nowTime.Add(-30 * time.Minute).UnixMilli()
		sched, err := st.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:          userID,
			BotUserId:       thread.BotUserId,
			Title:           "Hourly digest",
			Prompt:          "Check inbox",
			IntervalSeconds: 3600,
			NextRunAt:       nowTime.Add(-time.Second).UnixMilli(),
			LastRunAt:       prevLastRunAt,
			LastRunId:       activeRun.Id,
			Enabled:         true,
		})
		require.NoError(t, err)

		var execCalls atomic.Int32
		sc := NewScheduler(SchedulerConfig{
			Store:     st,
			IsEnabled: func() bool { return true },
			ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
				execCalls.Add(1)
				return &model.AgentRun{Id: model.NewId()}, nil
			},
			Now: func() time.Time { return nowTime },
		})

		require.NoError(t, sc.RunOnce(context.Background()))
		assert.Equal(t, int32(0), execCalls.Load(), "must skip overlapping run while previous run is active")

		afterSkip, err := st.GetSchedule(rctx, sched.Id)
		require.NoError(t, err)
		assert.Equal(t, activeRun.Id, afterSkip.LastRunId, "active run ID must be preserved")
		assert.Equal(t, prevLastRunAt, afterSkip.LastRunAt, "skipped periodic tick must not advance LastRunAt")
		assert.Empty(t, afterSkip.LastError, "skipping an overlapping tick must not corrupt schedule status")
		assert.Equal(t, nowTime.Add(time.Hour).UnixMilli(), afterSkip.NextRunAt)

		// Once the active run completes, the next due tick executes normally.
		require.NoError(t, st.UpdateRunStatus(rctx, activeRun.Id, model.AgentRunStatusCompleted, "", "", "", nil, nowTime.UnixMilli()))
		laterTime := nowTime.Add(time.Hour + time.Second)
		scLater := NewScheduler(SchedulerConfig{
			Store:     st,
			IsEnabled: func() bool { return true },
			ExecuteFn: func(_ request.CTX, _ *model.AgentSchedule) (*model.AgentRun, error) {
				execCalls.Add(1)
				return &model.AgentRun{Id: model.NewId()}, nil
			},
			Now: func() time.Time { return laterTime },
		})
		require.NoError(t, scLater.RunOnce(context.Background()))
		assert.Equal(t, int32(1), execCalls.Load())
	})
}

func TestScheduleTaskMCPTool(t *testing.T) {
	// 1. Tool schema has strictly zero webhook or cwd fields.
	def := ScheduleTaskMCPToolDefinition()
	assert.Equal(t, BettermostScheduleTaskToolName, def.Name)
	props, ok := def.InputSchema["properties"].(map[string]any)
	require.True(t, ok)
	for k := range props {
		assert.NotContains(t, k, "webhook")
		assert.NotEqual(t, "cwd", k)
	}

	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-mcp-sched",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	userB := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice"}
	host.users[userB] = &model.User{Id: userB, Username: "bob"}

	chSales := &model.Channel{Id: model.NewId(), Type: model.ChannelTypeOpen, Name: "sales"}
	host.channels[chSales.Id] = chSales
	host.channelAccess = map[string]bool{
		userA + ":" + chSales.Id: true,
	}

	tokA := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			OwnerUserID: userA,
			Scopes:      []string{ScopeMCPRead, ScopeMCPWrite},
		},
	}
	tokAReadOnly := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			OwnerUserID: userA,
			Scopes:      []string{ScopeMCPRead},
		},
	}
	tokB := &VerifiedRunToken{
		Claims: &ScopedRunTokenClaims{
			OwnerUserID: userB,
			Scopes:      []string{ScopeMCPRead, ScopeMCPWrite},
		},
	}

	// 2. Read-only token cannot create a schedule.
	resDenied := HandleScheduleTaskTool(rctx, orch, tokAReadOnly, json.RawMessage(`{"action":"create","prompt":"Summarize #sales","cron_expr":"0 9 * * 1"}`))
	assert.True(t, resDenied.IsError)
	assert.Contains(t, resDenied.Content[0].Text, "mcp:write")

	// 3. Create schedule conversationally for User A (even if caller tries passing cwd, it is ignored).
	createArgs, err := json.Marshal(map[string]any{
		"action":     "create",
		"title":      "Monday Sales Summary",
		"prompt":     "Summarize key updates from #sales",
		"cron_expr":  "0 9 * * 1",
		"channel_id": chSales.Id,
		"cwd":        "/etc/secret",
	})
	require.NoError(t, err)
	createRes := HandleScheduleTaskTool(rctx, orch, tokA, createArgs)
	require.False(t, createRes.IsError, "unexpected error: %v", createRes.Content)

	var createPayload struct {
		Schedule MCPScheduleSummary `json:"schedule"`
	}
	require.NoError(t, json.Unmarshal([]byte(createRes.Content[0].Text), &createPayload))
	schedID := createPayload.Schedule.ID
	require.NotEmpty(t, schedID)
	assert.Equal(t, "Monday Sales Summary", createPayload.Schedule.Title)
	assert.Equal(t, "0 9 * * 1", createPayload.Schedule.CronExpr)
	assert.True(t, createPayload.Schedule.Enabled)

	stored, err := orch.GetSchedule(rctx, schedID)
	require.NoError(t, err)
	assert.Empty(t, stored.Cwd, "conversational schedule creation must always keep default empty cwd")

	// 4. User A lists their schedule; User B sees empty list and cannot pause/delete User A's schedule.
	listARes := HandleScheduleTaskTool(rctx, orch, tokA, json.RawMessage(`{"action":"list"}`))
	require.False(t, listARes.IsError)
	var listA struct {
		Schedules []MCPScheduleSummary `json:"schedules"`
	}
	require.NoError(t, json.Unmarshal([]byte(listARes.Content[0].Text), &listA))
	require.Len(t, listA.Schedules, 1)

	listBRes := HandleScheduleTaskTool(rctx, orch, tokB, json.RawMessage(`{"action":"list"}`))
	require.False(t, listBRes.IsError)
	var listB struct {
		Schedules []MCPScheduleSummary `json:"schedules"`
	}
	require.NoError(t, json.Unmarshal([]byte(listBRes.Content[0].Text), &listB))
	assert.Empty(t, listB.Schedules)

	crossPauseRes := HandleScheduleTaskTool(rctx, orch, tokB, json.RawMessage(`{"action":"pause","schedule_id":"`+schedID+`"}`))
	assert.True(t, crossPauseRes.IsError)
	assert.Contains(t, crossPauseRes.Content[0].Text, "forbidden")

	crossDeleteRes := HandleScheduleTaskTool(rctx, orch, tokB, json.RawMessage(`{"action":"delete","schedule_id":"`+schedID+`"}`))
	assert.True(t, crossDeleteRes.IsError)
	assert.Contains(t, crossDeleteRes.Content[0].Text, "forbidden")

	// 5. User A pauses, resumes, and deletes their schedule cleanly.
	pauseRes := HandleScheduleTaskTool(rctx, orch, tokA, json.RawMessage(`{"action":"pause","schedule_id":"`+schedID+`"}`))
	require.False(t, pauseRes.IsError)
	var pausedPayload struct {
		Schedule MCPScheduleSummary `json:"schedule"`
	}
	require.NoError(t, json.Unmarshal([]byte(pauseRes.Content[0].Text), &pausedPayload))
	assert.False(t, pausedPayload.Schedule.Enabled)
	assert.Equal(t, int64(0), pausedPayload.Schedule.NextRunAt)

	resumeRes := HandleScheduleTaskTool(rctx, orch, tokA, json.RawMessage(`{"action":"resume","schedule_id":"`+schedID+`"}`))
	require.False(t, resumeRes.IsError)
	var resumedPayload struct {
		Schedule MCPScheduleSummary `json:"schedule"`
	}
	require.NoError(t, json.Unmarshal([]byte(resumeRes.Content[0].Text), &resumedPayload))
	assert.True(t, resumedPayload.Schedule.Enabled)
	assert.Greater(t, resumedPayload.Schedule.NextRunAt, int64(0))

	delRes := HandleScheduleTaskTool(rctx, orch, tokA, json.RawMessage(`{"action":"delete","schedule_id":"`+schedID+`"}`))
	require.False(t, delRes.IsError)
	_, err = orch.GetSchedule(rctx, schedID)
	var nf *store.ErrNotFound
	assert.ErrorAs(t, err, &nf)
}

func TestScheduleTaskMCPToolRuntimeModePrivilegeCeiling(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:  st,
		Host:   host,
		NodeID: "node-mcp-sched-perms",
	})
	defer orch.Shutdown()

	rctx := request.EmptyContext(host.Logger())
	userA := model.NewId()
	host.users[userA] = &model.User{Id: userA, Username: "alice"}

	makeToken := func(threadMode model.AgentRuntimeMode, includeThread bool) *VerifiedRunToken {
		tok := &VerifiedRunToken{
			Claims: &ScopedRunTokenClaims{
				OwnerUserID: userA,
				RuntimeMode: threadMode,
				Scopes:      []string{ScopeMCPRead, ScopeMCPWrite},
			},
		}
		if includeThread {
			tok.Thread = &model.AgentThread{
				Id:          model.NewId(),
				OwnerUserId: userA,
				RuntimeMode: threadMode,
			}
		}
		return tok
	}

	createViaTool := func(tok *VerifiedRunToken, requestedMode string) mcpToolCallResult {
		payload := map[string]any{
			"action":    "create",
			"title":     "Perm Check",
			"prompt":    "Run audit",
			"cron_expr": "0 9 * * 1-5",
		}
		if requestedMode != "" {
			payload["runtime_mode"] = requestedMode
		}
		raw, err := json.Marshal(payload)
		require.NoError(t, err)
		return HandleScheduleTaskTool(rctx, orch, tok, raw)
	}

	t.Run("approval-required thread fails closed on omitted and rejects escalated modes", func(t *testing.T) {
		tokAsk := makeToken(model.AgentRuntimeModeApprovalRequired, true)

		// Omitted runtime_mode must inherit approval-required, NEVER escalate to full-access.
		resOmitted := createViaTool(tokAsk, "")
		require.False(t, resOmitted.IsError, "unexpected error: %v", resOmitted.Content)
		var out struct {
			Schedule MCPScheduleSummary `json:"schedule"`
		}
		require.NoError(t, json.Unmarshal([]byte(resOmitted.Content[0].Text), &out))
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, out.Schedule.RuntimeMode)
		stored, err := orch.GetSchedule(rctx, out.Schedule.ID)
		require.NoError(t, err)
		assert.Equal(t, model.AgentRuntimeModeApprovalRequired, stored.RuntimeMode)

		// Explicit approval-required is allowed.
		resSame := createViaTool(tokAsk, string(model.AgentRuntimeModeApprovalRequired))
		require.False(t, resSame.IsError, "unexpected error: %v", resSame.Content)

		// Any higher privilege mode must be rejected.
		for _, escalated := range []model.AgentRuntimeMode{
			model.AgentRuntimeModeAutoAcceptEdits,
			model.AgentRuntimeModeAuto,
			model.AgentRuntimeModeFullAccess,
		} {
			res := createViaTool(tokAsk, string(escalated))
			assert.True(t, res.IsError, "expected rejection for mode=%s", escalated)
			assert.Contains(t, res.Content[0].Text, "forbidden: scheduled task runtime_mode cannot exceed the initiating thread's execution mode")
		}
	})

	t.Run("missing or empty thread runtime_mode fails closed to approval-required", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			tok  *VerifiedRunToken
		}{
			{name: "nil thread", tok: makeToken("", false)},
			{name: "empty thread runtime_mode", tok: makeToken("", true)},
		} {
			t.Run(tc.name, func(t *testing.T) {
				resOmitted := createViaTool(tc.tok, "")
				require.False(t, resOmitted.IsError)
				var out struct {
					Schedule MCPScheduleSummary `json:"schedule"`
				}
				require.NoError(t, json.Unmarshal([]byte(resOmitted.Content[0].Text), &out))
				assert.Equal(t, model.AgentRuntimeModeApprovalRequired, out.Schedule.RuntimeMode)

				resEscalated := createViaTool(tc.tok, string(model.AgentRuntimeModeAuto))
				assert.True(t, resEscalated.IsError)
				assert.Contains(t, resEscalated.Content[0].Text, "forbidden: scheduled task runtime_mode cannot exceed the initiating thread's execution mode")
			})
		}
	})

	t.Run("auto-accept-edits and auto enforce strict privilege rank hierarchy", func(t *testing.T) {
		tokEdits := makeToken(model.AgentRuntimeModeAutoAcceptEdits, true)

		// Omitted inherits auto-accept-edits.
		resOmitted := createViaTool(tokEdits, "")
		require.False(t, resOmitted.IsError)
		var out struct {
			Schedule MCPScheduleSummary `json:"schedule"`
		}
		require.NoError(t, json.Unmarshal([]byte(resOmitted.Content[0].Text), &out))
		assert.Equal(t, model.AgentRuntimeModeAutoAcceptEdits, out.Schedule.RuntimeMode)

		// Downgrade to approval-required is allowed.
		assert.False(t, createViaTool(tokEdits, string(model.AgentRuntimeModeApprovalRequired)).IsError)
		// Escalation to auto or full-access is forbidden.
		assert.True(t, createViaTool(tokEdits, string(model.AgentRuntimeModeAuto)).IsError)
		assert.True(t, createViaTool(tokEdits, string(model.AgentRuntimeModeFullAccess)).IsError)

		tokAuto := makeToken(model.AgentRuntimeModeAuto, true)
		assert.False(t, createViaTool(tokAuto, string(model.AgentRuntimeModeAutoAcceptEdits)).IsError)
		assert.False(t, createViaTool(tokAuto, string(model.AgentRuntimeModeAuto)).IsError)
		resFullDenied := createViaTool(tokAuto, string(model.AgentRuntimeModeFullAccess))
		assert.True(t, resFullDenied.IsError)
		assert.Contains(t, resFullDenied.Content[0].Text, "forbidden: scheduled task runtime_mode cannot exceed the initiating thread's execution mode")

		tokFull := makeToken(model.AgentRuntimeModeFullAccess, true)
		resFullOK := createViaTool(tokFull, string(model.AgentRuntimeModeFullAccess))
		assert.False(t, resFullOK.IsError)

		// Unknown runtime_mode is rejected.
		resInvalid := createViaTool(tokFull, "superuser")
		assert.True(t, resInvalid.IsError)
		assert.Contains(t, resInvalid.Content[0].Text, "invalid runtime_mode")
	})

	t.Run("mid-run mutable thread mode raise cannot escalate create or resume ceiling", func(t *testing.T) {
		// Launch token was signed with approval-required, even though mutable Thread.RuntimeMode was raised to full-access.
		tokRaisedThread := &VerifiedRunToken{
			Claims: &ScopedRunTokenClaims{
				OwnerUserID: userA,
				RuntimeMode: model.AgentRuntimeModeApprovalRequired,
				Scopes:      []string{ScopeMCPRead, ScopeMCPWrite},
			},
			Thread: &model.AgentThread{
				Id:          model.NewId(),
				OwnerUserId: userA,
				RuntimeMode: model.AgentRuntimeModeFullAccess,
			},
		}

		// Create must enforce signed launch claim (approval-required), not mutable thread mode.
		resCreateFull := createViaTool(tokRaisedThread, string(model.AgentRuntimeModeFullAccess))
		assert.True(t, resCreateFull.IsError)
		assert.Contains(t, resCreateFull.Content[0].Text, "forbidden: scheduled task runtime_mode cannot exceed")

		// Resume of an existing paused full-access schedule from a restricted run must be rejected.
		pausedFull, err := orch.CreateSchedule(rctx, userA, CreateScheduleRequest{
			Title:       "Privileged paused",
			Prompt:      "Deploy report",
			CronExpr:    "0 9 * * 1",
			RuntimeMode: model.AgentRuntimeModeFullAccess,
		})
		require.NoError(t, err)
		disabled := false
		_, err = orch.UpdateSchedule(rctx, pausedFull.Id, UpdateScheduleRequest{Enabled: &disabled})
		require.NoError(t, err)

		resumeRaw, err := json.Marshal(map[string]any{
			"action":      "resume",
			"schedule_id": pausedFull.Id,
		})
		require.NoError(t, err)
		resResumeDenied := HandleScheduleTaskTool(rctx, orch, tokRaisedThread, resumeRaw)
		assert.True(t, resResumeDenied.IsError)
		assert.Contains(t, resResumeDenied.Content[0].Text, "forbidden: cannot resume a schedule whose runtime_mode exceeds")

		// Pausing the same schedule is allowed (downgrades/stops work), and resuming from a full-access run succeeds.
		tokFull := makeToken(model.AgentRuntimeModeFullAccess, true)
		resResumeAllowed := HandleScheduleTaskTool(rctx, orch, tokFull, resumeRaw)
		assert.False(t, resResumeAllowed.IsError, "unexpected resume error: %v", resResumeAllowed.Content)
	})
}

type hookPostAppHost struct {
	*fakeAppHost
	onRootPost func()
}

func (h *hookPostAppHost) CreatePost(rctx request.CTX, post *model.Post) (*model.Post, error) {
	if post.RootId == "" && h.onRootPost != nil {
		h.onRootPost()
	}
	return h.fakeAppHost.CreatePost(rctx, post)
}

type claimErrorHarnessStore struct {
	*memHarnessStore
	claimErr error
}

func (s *claimErrorHarnessStore) ClaimScheduleExecution(rctx request.CTX, id string, claimToken string, nowMillis int64, staleAfterMillis int64) (bool, error) {
	if s.claimErr != nil {
		return false, s.claimErr
	}
	return s.memHarnessStore.ClaimScheduleExecution(rctx, id, claimToken, nowMillis, staleAfterMillis)
}

func TestScheduleAtomicOverlapPreventionAndFailClosed(t *testing.T) {
	countRootPosts := func(host *fakeAppHost) int {
		host.mu.Lock()
		defer host.mu.Unlock()
		n := 0
		for _, p := range host.posts {
			if p.RootId == "" {
				n++
			}
		}
		return n
	}
	countRuns := func(st *memHarnessStore) int {
		st.mu.RLock()
		defer st.mu.RUnlock()
		return len(st.runs)
	}

	t.Run("two simultaneous TriggerScheduleNow calls create strictly one post and one run", func(t *testing.T) {
		st := newMemHarnessStore()
		baseHost := newFakeAppHost()
		inCreatePost := make(chan struct{})
		releaseCreatePost := make(chan struct{})
		var hookOnce sync.Once
		host := &hookPostAppHost{
			fakeAppHost: baseHost,
			onRootPost: func() {
				hookOnce.Do(func() {
					close(inCreatePost)
					<-releaseCreatePost
				})
			},
		}

		orch := NewOrchestrator(OrchestratorConfig{
			Store:  st,
			Host:   host,
			NodeID: "node-concurrent-manual",
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		userID := model.NewId()
		baseHost.users[userID] = &model.User{Id: userID, Username: "alice"}

		env, tok, err := orch.EnsureUserEnvironment(rctx, userID)
		require.NoError(t, err)
		conn, srv, _ := connectTestRunner(t, orch.Gateway(), tok, env.Id, nil)
		defer srv.Close()
		defer conn.Close()

		sched, err := orch.CreateSchedule(rctx, userID, CreateScheduleRequest{
			Title:           "Race Test",
			Prompt:          "Do work",
			IntervalSeconds: 600,
			RuntimeMode:     model.AgentRuntimeModeAuto,
		})
		require.NoError(t, err)

		type triggerRes struct {
			run *model.AgentRun
			err error
		}
		res1Ch := make(chan triggerRes, 1)
		res2Ch := make(chan triggerRes, 1)

		go func() {
			r, e := orch.TriggerScheduleNow(rctx, sched.Id)
			res1Ch <- triggerRes{run: r, err: e}
		}()

		// Wait until caller 1 holds the atomic execution claim and is inside CreatePost.
		<-inCreatePost

		// Caller 2 fires concurrently BEFORE caller 1 finishes creating the post or run.
		go func() {
			r, e := orch.TriggerScheduleNow(rctx, sched.Id)
			res2Ch <- triggerRes{run: r, err: e}
		}()

		res2 := <-res2Ch
		assert.Nil(t, res2.run)
		assert.ErrorIs(t, res2.err, ErrScheduleAlreadyRunning)

		// Unblock caller 1 and verify strictly ONE post and ONE run were created.
		close(releaseCreatePost)
		res1 := <-res1Ch
		require.NoError(t, res1.err)
		require.NotNil(t, res1.run)

		assert.Equal(t, 1, countRootPosts(baseHost), "strictly one root post must be created")
		assert.Equal(t, 1, countRuns(st), "strictly one run must be created")
	})

	t.Run("TriggerScheduleNow racing Scheduler.RunOnce creates strictly one post and one run", func(t *testing.T) {
		st := newMemHarnessStore()
		baseHost := newFakeAppHost()
		inCreatePost := make(chan struct{})
		releaseCreatePost := make(chan struct{})
		var hookOnce sync.Once
		host := &hookPostAppHost{
			fakeAppHost: baseHost,
			onRootPost: func() {
				hookOnce.Do(func() {
					close(inCreatePost)
					<-releaseCreatePost
				})
			},
		}

		orch := NewOrchestrator(OrchestratorConfig{
			Store:  st,
			Host:   host,
			NodeID: "node-race-scheduler",
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		userID := model.NewId()
		baseHost.users[userID] = &model.User{Id: userID, Username: "alice"}

		env, tok, err := orch.EnsureUserEnvironment(rctx, userID)
		require.NoError(t, err)
		conn, srv, _ := connectTestRunner(t, orch.Gateway(), tok, env.Id, nil)
		defer srv.Close()
		defer conn.Close()

		bot, err := orch.EnsureSystemAgentBot(rctx)
		require.NoError(t, err)

		// Save a schedule that is already due now.
		dueSched, err := st.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:          userID,
			BotUserId:       bot.UserId,
			Title:           "Scheduler vs Manual",
			Prompt:          "Check status",
			IntervalSeconds: 600,
			NextRunAt:       model.GetMillis() - 1000,
			RuntimeMode:     model.AgentRuntimeModeAuto,
			Enabled:         true,
		})
		require.NoError(t, err)

		scheduler := NewScheduler(SchedulerConfig{
			Store:     st,
			IsEnabled: func() bool { return true },
			ExecuteFn: orch.ExecuteSchedule,
		})

		schedDone := make(chan error, 1)
		go func() {
			schedDone <- scheduler.RunOnce(context.Background())
		}()

		// Wait until Scheduler.RunOnce has acquired the atomic claim and is mid-CreatePost.
		<-inCreatePost

		// Manual TriggerScheduleNow races while Scheduler.RunOnce is mid-flight -> must get ErrScheduleAlreadyRunning.
		manualRun, manualErr := orch.TriggerScheduleNow(rctx, dueSched.Id)
		assert.Nil(t, manualRun)
		assert.ErrorIs(t, manualErr, ErrScheduleAlreadyRunning)

		close(releaseCreatePost)
		require.NoError(t, <-schedDone)

		assert.Equal(t, 1, countRootPosts(baseHost), "strictly one root post must be created")
		assert.Equal(t, 1, countRuns(st), "strictly one run must be created")

		// Also verify the reverse race: TriggerScheduleNow holds the claim while Scheduler.RunOnce ticks.
		updatedSched, err := st.GetSchedule(rctx, dueSched.Id)
		require.NoError(t, err)
		require.NoError(t, st.UpdateRunStatus(rctx, updatedSched.LastRunId, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis()))
		st.mu.Lock()
		st.schedules[dueSched.Id].NextRunAt = model.GetMillis() - 1000
		st.mu.Unlock()

		inManualPost := make(chan struct{})
		releaseManualPost := make(chan struct{})
		var manualHookOnce sync.Once
		host.onRootPost = func() {
			manualHookOnce.Do(func() {
				close(inManualPost)
				<-releaseManualPost
			})
		}

		manualDone := make(chan error, 1)
		go func() {
			_, e := orch.TriggerScheduleNow(rctx, dueSched.Id)
			manualDone <- e
		}()

		<-inManualPost
		// Scheduler.RunOnce ticks while TriggerScheduleNow holds claim -> must skip cleanly with zero extra posts/runs.
		require.NoError(t, scheduler.RunOnce(context.Background()))

		close(releaseManualPost)
		require.NoError(t, <-manualDone)

		assert.Equal(t, 2, countRootPosts(baseHost), "reverse race must add strictly one additional root post")
		assert.Equal(t, 2, countRuns(st), "reverse race must add strictly one additional run")
	})

	t.Run("fails closed and creates no posts when ClaimScheduleExecution returns a store error", func(t *testing.T) {
		baseStore := newMemHarnessStore()
		claimDBErr := errors.New("db unavailable during claim")
		errStore := &claimErrorHarnessStore{
			memHarnessStore: baseStore,
			claimErr:        claimDBErr,
		}
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:  errStore,
			Host:   host,
			NodeID: "node-claim-err",
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		userID := model.NewId()
		host.users[userID] = &model.User{Id: userID, Username: "alice"}

		bot, err := orch.EnsureSystemAgentBot(rctx)
		require.NoError(t, err)

		dueSched, err := baseStore.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:          userID,
			BotUserId:       bot.UserId,
			Title:           "Fail Closed",
			Prompt:          "Do not fire on DB error",
			IntervalSeconds: 600,
			NextRunAt:       model.GetMillis() - 1000,
			Enabled:         true,
		})
		require.NoError(t, err)

		// 1. TriggerScheduleNow surfaces the store error and creates ZERO posts/runs.
		run, err := orch.TriggerScheduleNow(rctx, dueSched.Id)
		assert.Nil(t, run)
		assert.ErrorIs(t, err, claimDBErr)
		assert.Equal(t, 0, countRootPosts(host))
		assert.Equal(t, 0, countRuns(baseStore))

		// 2. Scheduler.RunOnce surfaces the store error and invokes executeFn ZERO times.
		var execCalls atomic.Int32
		sc := NewScheduler(SchedulerConfig{
			Store:     errStore,
			IsEnabled: func() bool { return true },
			ExecuteFn: func(ctx request.CTX, s *model.AgentSchedule) (*model.AgentRun, error) {
				execCalls.Add(1)
				return orch.ExecuteSchedule(ctx, s)
			},
		})
		runOnceErr := sc.RunOnce(context.Background())
		assert.ErrorIs(t, runOnceErr, claimDBErr)
		assert.Equal(t, int32(0), execCalls.Load())
		assert.Equal(t, 0, countRootPosts(host))
		assert.Equal(t, 0, countRuns(baseStore))
	})

	t.Run("atomic resume ceiling rejects concurrent runtime_mode escalation", func(t *testing.T) {
		rctx := request.EmptyContext(nil)
		testUserID := model.NewId()
		st := newMemHarnessStore()
		host := newFakeAppHost()
		host.users[testUserID] = &model.User{Id: testUserID, Username: "atomic_owner"}
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Provisioner: NewBYOProvisioner(),
			Host:        host,
		})
		bot, err := orch.EnsureSystemAgentBot(rctx)
		require.NoError(t, err)

		paused, err := st.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:          testUserID,
			BotUserId:       bot.UserId,
			Title:           "Atomic Ceiling Check",
			Prompt:          "Check",
			IntervalSeconds: 600,
			RuntimeMode:     model.AgentRuntimeModeApprovalRequired,
			Enabled:         false,
		})
		require.NoError(t, err)

		// Owner concurrently escalates the schedule to full-access before conditional resume executes.
		paused.RuntimeMode = model.AgentRuntimeModeFullAccess
		_, err = st.UpdateSchedule(rctx, paused)
		require.NoError(t, err)

		// Conditional resume under approval-required ceiling (rank 1) MUST reject atomically.
		resumed, err := orch.ResumeScheduleWithCeiling(rctx, paused.Id, testUserID, 1)
		assert.Nil(t, resumed)
		assert.ErrorIs(t, err, ErrScheduleResumeCeilingExceeded)

		stored, err := st.GetSchedule(rctx, paused.Id)
		require.NoError(t, err)
		assert.False(t, stored.Enabled)
	})

	t.Run("expired claim superseded by another worker cannot insert duplicate run and failed first run clears lastrunid", func(t *testing.T) {
		rctx := request.EmptyContext(nil)
		testUserID := model.NewId()
		chanID := model.NewId()
		rootPostID := model.NewId()
		st := newMemHarnessStore()
		host := newFakeAppHost()
		host.users[testUserID] = &model.User{Id: testUserID, Username: "claim_owner"}
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Provisioner: NewBYOProvisioner(),
			Host:        host,
		})
		bot, err := orch.EnsureSystemAgentBot(rctx)
		require.NoError(t, err)

		env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
			OwnerUserId:     testUserID,
			ProvisionerKind: model.AgentProvisionerExternal,
			Status:          model.AgentEnvStatusReady,
			WorkspaceRoot:   "/workspace",
		})
		require.NoError(t, err)
		thread, err := st.SaveThread(rctx, &model.AgentThread{
			OwnerUserId:   testUserID,
			EnvironmentId: env.Id,
			ChannelId:     chanID,
			RootPostId:    rootPostID,
			BotUserId:     bot.UserId,
			DriverKind:    model.AgentDriverClaude,
			RuntimeMode:   model.AgentRuntimeModeApprovalRequired,
		})
		require.NoError(t, err)

		sched, err := st.SaveSchedule(rctx, &model.AgentSchedule{
			UserId:          testUserID,
			BotUserId:       bot.UserId,
			Title:           "Claim Ownership Guard",
			Prompt:          "Run once",
			IntervalSeconds: 600,
			Enabled:         true,
		})
		require.NoError(t, err)

		// 1. Worker 1 acquires claim at T0 with preallocated ID token1.
		t0 := int64(1_000_000)
		token1 := model.NewId()
		ok, err := st.ClaimScheduleExecution(rctx, sched.Id, token1, t0, 300_000)
		require.NoError(t, err)
		require.True(t, ok)

		// 2. Worker 1 stalls past TTL; Worker 2 acquires claim with token2.
		token2 := model.NewId()
		ok, err = st.ClaimScheduleExecution(rctx, sched.Id, token2, t0+301_000, 300_000)
		require.NoError(t, err)
		require.True(t, ok)

		// 3. Stalled Worker 1 tries to save its run via StartTurn -> MUST fail atomically without saving a run!
		staleRun, err := orch.StartTurn(rctx, thread.Id, StartTurnRequest{
			Prompt:             "Stale worker prompt",
			TriggerPostID:      rootPostID,
			PreallocatedRunID:  token1,
			ScheduleID:         sched.Id,
			ScheduleClaimToken: token1,
		})
		assert.Nil(t, staleRun)
		require.Error(t, err)
		assert.Equal(t, 0, countRuns(st))

		// 4. Failed execution after stale takeover via TriggerScheduleNow MUST leave lastrunid untouched ("" on first run,
		//    never polluted by Worker 1's uncreated preallocated token1 or Worker 2's token2).
		require.NoError(t, st.ReleaseScheduleClaim(rctx, sched.Id, token2, t0+302_000, "", "simulated failure"))
		afterRelease, err := st.GetSchedule(rctx, sched.Id)
		require.NoError(t, err)
		assert.Empty(t, afterRelease.LastRunId, "failed first run must keep lastrunid empty")
		assert.Equal(t, int64(0), afterRelease.LastRunAt)
		assert.Equal(t, "simulated failure", afterRelease.LastError)

		// 5. Seed a genuine completed prior run ID, simulate a stale pre-SaveRun claim takeover followed by
		//    a failing TriggerScheduleNow (owner deleted), and verify lastrunid preserves the genuine prior run ID.
		realPrevRunID := model.NewId()
		require.NoError(t, st.RecordScheduleRunResult(rctx, sched.Id, t0-10_000, realPrevRunID, ""))

		staleToken := model.NewId()
		ok, err = st.ClaimScheduleExecution(rctx, sched.Id, staleToken, t0-500_000, 300_000)
		require.NoError(t, err)
		require.True(t, ok)

		// Mark owner deleted so TriggerScheduleNow acquires the stale claim and fails before SaveRun.
		host.users[testUserID].DeleteAt = t0
		failedRun, trigErr := orch.TriggerScheduleNow(rctx, sched.Id)
		assert.Nil(t, failedRun)
		require.ErrorIs(t, trigErr, ErrScheduleChannelForbidden)

		afterTakeoverFail, err := st.GetSchedule(rctx, sched.Id)
		require.NoError(t, err)
		assert.Equal(t, realPrevRunID, afterTakeoverFail.LastRunId, "failed stale takeover must preserve prior actual lastrunid")
		assert.NotEqual(t, staleToken, afterTakeoverFail.LastRunId)
	})
}
