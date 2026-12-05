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
	assert.Empty(t, afterErr.LastRunId)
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
