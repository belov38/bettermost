// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func seedTestEnv(t *testing.T, st *memHarnessStore, ownerID string, kind model.AgentProvisionerKind, status model.AgentEnvironmentStatus, idleMin int, lastActivity int64) *model.AgentEnvironment {
	t.Helper()
	rctx := request.EmptyContext(mlog.CreateConsoleTestLogger(t))
	saved, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:        ownerID,
		Name:               "ws-" + ownerID,
		ProvisionerKind:    kind,
		Status:             status,
		IdleSuspendMinutes: idleMin,
		LastActivityAt:     lastActivity,
		CreateAt:           lastActivity,
	})
	require.NoError(t, err)
	return saved
}

func TestIdleReaper_RunOnce_SuspendsIdleK8sAndSkipsExternal(t *testing.T) {
	st := newMemHarnessStore()
	now := int64(1_700_000_000_000)

	uK8sIdle := model.NewId()
	uExtIdle := model.NewId()
	uK8sFresh := model.NewId()

	seedTestEnv(t, st, uK8sIdle, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 30, now-31*60_000)
	seedTestEnv(t, st, uExtIdle, model.AgentProvisionerExternal, model.AgentEnvStatusReady, 30, now-60*60_000)
	seedTestEnv(t, st, uK8sFresh, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 30, now-5*60_000)

	var mu sync.Mutex
	var suspended []string
	var sawForce bool

	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendFn: func(_ request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error) {
			mu.Lock()
			defer mu.Unlock()
			suspended = append(suspended, ownerUserID)
			if force {
				sawForce = true
			}
			return nil, nil
		},
		IsEnabled: func() bool { return true },
		Logger:    mlog.CreateConsoleTestLogger(t),
		Now:       func() int64 { return now },
	})

	require.NoError(t, reaper.RunOnce(context.Background()))

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{uK8sIdle}, suspended)
	assert.False(t, sawForce, "idle reaper must call SuspendEnvironment with force=false")
}

func TestIdleReaper_RunOnce_IgnoresActiveRunsAndContinuesOnError(t *testing.T) {
	st := newMemHarnessStore()
	now := int64(1_700_000_000_000)

	u1 := model.NewId()
	u2 := model.NewId()
	u3 := model.NewId()

	seedTestEnv(t, st, u1, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 15, now-20*60_000)
	seedTestEnv(t, st, u2, model.AgentProvisionerK8s, model.AgentEnvStatusDegraded, 15, now-25*60_000)
	seedTestEnv(t, st, u3, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 15, now-30*60_000)

	var mu sync.Mutex
	attempted := make(map[string]int)

	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendFn: func(_ request.CTX, ownerUserID string, _ bool) (*model.AgentEnvironment, error) {
			mu.Lock()
			attempted[ownerUserID]++
			mu.Unlock()
			switch ownerUserID {
			case u1:
				return nil, ErrActiveRunsExist
			case u2:
				return nil, errors.New("simulated k8s timeout")
			default:
				return nil, nil
			}
		},
		IsEnabled: func() bool { return true },
		Logger:    mlog.CreateConsoleTestLogger(t),
		Now:       func() int64 { return now },
	})

	require.NoError(t, reaper.RunOnce(context.Background()))

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, 1, attempted[u1])
	assert.Equal(t, 1, attempted[u2])
	assert.Equal(t, 1, attempted[u3])
}

func TestIdleReaper_RunOnce_RespectsIsEnabledRuntimeToggle(t *testing.T) {
	st := newMemHarnessStore()
	now := int64(1_700_000_000_000)
	u := model.NewId()
	seedTestEnv(t, st, u, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 10, now-20*60_000)

	var enabled atomic.Bool
	var calls atomic.Int32

	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendFn: func(_ request.CTX, _ string, _ bool) (*model.AgentEnvironment, error) {
			calls.Add(1)
			return nil, nil
		},
		IsEnabled: enabled.Load,
		Logger:    mlog.CreateConsoleTestLogger(t),
		Now:       func() int64 { return now },
	})

	// Disabled -> no calls.
	require.NoError(t, reaper.RunOnce(context.Background()))
	assert.Equal(t, int32(0), calls.Load())

	// Runtime toggle to enabled -> suspends idle environment.
	enabled.Store(true)
	require.NoError(t, reaper.RunOnce(context.Background()))
	assert.Equal(t, int32(1), calls.Load())
}

func TestIdleReaper_StartStopLifecycle(t *testing.T) {
	st := newMemHarnessStore()
	now := int64(1_700_000_000_000)
	u := model.NewId()
	seedTestEnv(t, st, u, model.AgentProvisionerK8s, model.AgentEnvStatusReady, 10, now-20*60_000)

	var ticks atomic.Int32
	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendFn: func(_ request.CTX, _ string, _ bool) (*model.AgentEnvironment, error) {
			ticks.Add(1)
			return nil, nil
		},
		IsEnabled: func() bool { return true },
		Logger:    mlog.CreateConsoleTestLogger(t),
		Interval:  10 * time.Millisecond,
		Now:       func() int64 { return now },
	})

	// Calling Stop before Start must be safe.
	reaper.Stop()

	// Start is idempotent.
	reaper.Start()
	reaper.Start()

	require.Eventually(t, func() bool {
		return ticks.Load() >= 2
	}, time.Second, 5*time.Millisecond)

	// Stop is idempotent and waits for goroutine shutdown cleanly.
	reaper.Stop()
	reaper.Stop()

	afterStop := ticks.Load()
	time.Sleep(40 * time.Millisecond)
	assert.Equal(t, afterStop, ticks.Load(), "no ticks should fire after Stop()")
}

func TestIdleReaper_IntegrationWithOrchestratorAndK8sProvisioner(t *testing.T) {
	mockK8s, caPEM := newMockK8sServer(t, "k8s-tok")
	prov, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mockK8s.srv.URL,
		BearerToken:     "k8s-tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: prov,
		NodeID:      "node-1",
	})
	t.Cleanup(orch.Shutdown)

	rctx := request.EmptyContext(host.Logger())
	userID := model.NewId()
	env, _, err := orch.EnsureUserEnvironment(rctx, userID)
	require.NoError(t, err)

	// Simulate the runner having become ready 45 minutes ago.
	past := model.GetMillis() - 45*60_000
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-1", past))
	st.mu.Lock()
	st.envs[env.Id].LastActivityAt = past
	st.envs[env.Id].CreateAt = past
	st.mu.Unlock()

	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendEnvFn: func(rctx request.CTX, env *model.AgentEnvironment) error {
			return orch.SuspendEnvironmentByID(rctx, env.Id, env.LastActivityAt, false)
		},
		IsEnabled: func() bool { return true },
		Logger:    host.Logger(),
	})

	require.NoError(t, reaper.RunOnce(context.Background()))

	// Verify DB status transitioned to suspended and K8s StatefulSet was scaled to 0.
	updated, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusSuspended, updated.Status)

	mockK8s.mu.Lock()
	defer mockK8s.mu.Unlock()
	sts := mockK8s.statefulSets["bm-agent-"+env.Id]
	require.NotNil(t, sts)
	assert.Equal(t, float64(0), sts["spec"].(map[string]any)["replicas"])
}

func TestIdleReaper_RunOnce_StopsMidBatchOnLeadershipLossAndUsesMasterContext(t *testing.T) {
	st := newMemHarnessStore()
	now := int64(1_700_000_000_000)

	seedTestEnv(t, st, model.NewId(), model.AgentProvisionerK8s, model.AgentEnvStatusReady, 10, now-30*60_000)
	seedTestEnv(t, st, model.NewId(), model.AgentProvisionerK8s, model.AgentEnvStatusReady, 10, now-25*60_000)
	seedTestEnv(t, st, model.NewId(), model.AgentProvisionerK8s, model.AgentEnvStatusReady, 10, now-20*60_000)

	var enabled atomic.Bool
	enabled.Store(true)

	var calls atomic.Int32
	var sawMaster atomic.Bool
	var suspendedEnvIDs []string
	var mu sync.Mutex

	reaper := NewIdleReaper(IdleReaperConfig{
		Store: st,
		SuspendEnvFn: func(rctx request.CTX, env *model.AgentEnvironment) error {
			if store.HasMaster(rctx.Context()) {
				sawMaster.Store(true)
			}
			mu.Lock()
			suspendedEnvIDs = append(suspendedEnvIDs, env.Id)
			mu.Unlock()
			calls.Add(1)
			// Simulate losing leadership after processing the first environment in the batch.
			enabled.Store(false)
			return nil
		},
		IsEnabled: enabled.Load,
		Logger:    mlog.CreateConsoleTestLogger(t),
		Now:       func() int64 { return now },
	})

	require.NoError(t, reaper.RunOnce(context.Background()))
	assert.Equal(t, int32(1), calls.Load(), "reaper must re-check isEnabled() before each env in batch and stop on leadership loss")
	assert.True(t, sawMaster.Load(), "reaper must pass master DB context into suspend callback")
	mu.Lock()
	assert.Len(t, suspendedEnvIDs, 1)
	mu.Unlock()
}

func TestIdleReaper_LeaderlessConcurrentSweepsAndJitter(t *testing.T) {
	st := newMemHarnessStore()
	now := model.GetMillis()

	env := seedTestEnv(t, st, model.NewId(), model.AgentProvisionerK8s, model.AgentEnvStatusReady, 5, now-20*60_000)

	var suspendCount atomic.Int32
	suspendFn := func(rctx request.CTX, e *model.AgentEnvironment) error {
		claimed, err := st.ClaimIdleEnvironmentForSuspend(rctx, e.Id, e.LastActivityAt, now)
		if err != nil {
			return err
		}
		if !claimed {
			return ErrActiveRunsExist
		}
		suspendCount.Add(1)
		return nil
	}

	reaperA := NewIdleReaper(IdleReaperConfig{
		Store:        st,
		SuspendEnvFn: suspendFn,
		IsEnabled:    func() bool { return true },
		Logger:       mlog.CreateConsoleTestLogger(t),
		Interval:     time.Minute,
		Now:          func() int64 { return now },
	})
	reaperB := NewIdleReaper(IdleReaperConfig{
		Store:        st,
		SuspendEnvFn: suspendFn,
		IsEnabled:    func() bool { return true },
		Logger:       mlog.CreateConsoleTestLogger(t),
		Interval:     time.Minute,
		Jitter:       -1,
		Now:          func() int64 { return now },
	})

	// Default jitter is capped at min(Interval/5, 10s); negative Jitter disables jitter.
	assert.Equal(t, 10*time.Second, reaperA.jitter)
	assert.Equal(t, time.Duration(0), reaperB.jitter)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		assert.NoError(t, reaperA.RunOnce(context.Background()))
	}()
	go func() {
		defer wg.Done()
		assert.NoError(t, reaperB.RunOnce(context.Background()))
	}()
	wg.Wait()

	assert.Equal(t, int32(1), suspendCount.Load(), "concurrent leaderless reapers must suspend an idle environment exactly once")
	updated, err := st.GetEnvironment(request.EmptyContext(nil), env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusSuspended, updated.Status)
}
