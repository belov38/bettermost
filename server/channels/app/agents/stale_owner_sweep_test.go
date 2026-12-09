// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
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

// countingHarnessStore wraps memHarnessStore and counts the calls made by startup recovery and
// the stale-owner sweep. Hooks let a test force a per-env reclaim outcome.
type countingHarnessStore struct {
	*memHarnessStore

	listByNode    atomic.Int64
	listStale     atomic.Int64
	reclaim       atomic.Int64
	interruptNode atomic.Int64
	expireNode    atomic.Int64
	clearNode     atomic.Int64
	invalidate    atomic.Int64

	mu             sync.Mutex
	reclaimHook    func(envID string) (*model.AgentEnvironmentReclaimResult, error, bool)
	reclaimCtxHook func(rctx request.CTX, envID string) (*model.AgentEnvironmentReclaimResult, error, bool)
}

var _ store.AgentHarnessStore = (*countingHarnessStore)(nil)

func newCountingHarnessStore() *countingHarnessStore {
	return &countingHarnessStore{memHarnessStore: newMemHarnessStore()}
}

func (c *countingHarnessStore) totalSweepCalls() int64 {
	return c.listByNode.Load() + c.listStale.Load() + c.reclaim.Load() + c.interruptNode.Load() +
		c.expireNode.Load() + c.clearNode.Load() + c.invalidate.Load()
}

func (c *countingHarnessStore) ListEnvironmentsByNode(rctx request.CTX, nodeID string, staleBefore int64) ([]*model.AgentEnvironment, error) {
	c.listByNode.Add(1)
	return c.memHarnessStore.ListEnvironmentsByNode(rctx, nodeID, staleBefore)
}

func (c *countingHarnessStore) ListStaleOwnedEnvironments(rctx request.CTX, excludeNodeID string, staleBeforeMillis int64, limit int) ([]*model.AgentEnvironment, error) {
	c.listStale.Add(1)
	return c.memHarnessStore.ListStaleOwnedEnvironments(rctx, excludeNodeID, staleBeforeMillis, limit)
}

func (c *countingHarnessStore) ReclaimStaleEnvironment(rctx request.CTX, envID, staleNodeID string, staleBeforeMillis, nowMillis int64, errorCode, errorMessage string) (*model.AgentEnvironmentReclaimResult, error) {
	c.reclaim.Add(1)
	c.mu.Lock()
	hook := c.reclaimHook
	ctxHook := c.reclaimCtxHook
	c.mu.Unlock()
	if ctxHook != nil {
		if res, err, handled := ctxHook(rctx, envID); handled {
			return res, err
		}
	}
	if hook != nil {
		if res, err, handled := hook(envID); handled {
			return res, err
		}
	}
	return c.memHarnessStore.ReclaimStaleEnvironment(rctx, envID, staleNodeID, staleBeforeMillis, nowMillis, errorCode, errorMessage)
}

func (c *countingHarnessStore) InterruptExecutingRunsForNode(rctx request.CTX, envID, nodeID, errorCode, errorMessage string, now int64) (int64, error) {
	c.interruptNode.Add(1)
	return c.memHarnessStore.InterruptExecutingRunsForNode(rctx, envID, nodeID, errorCode, errorMessage, now)
}

func (c *countingHarnessStore) ExpireAllPendingRequestsForNode(rctx request.CTX, envID, nodeID string, now int64) (int64, error) {
	c.expireNode.Add(1)
	return c.memHarnessStore.ExpireAllPendingRequestsForNode(rctx, envID, nodeID, now)
}

func (c *countingHarnessStore) ClearEnvironmentConnectedNodeIfMatches(rctx request.CTX, envID string, expectedNodeID string, nextStatus model.AgentEnvironmentStatus, updateAt int64) (bool, error) {
	c.clearNode.Add(1)
	return c.memHarnessStore.ClearEnvironmentConnectedNodeIfMatches(rctx, envID, expectedNodeID, nextStatus, updateAt)
}

func (c *countingHarnessStore) InvalidateProviderAuthAttemptsForEnv(rctx request.CTX, envID string, connectedNodeID string, onlyConnGen uint64, exceptConnGen uint64, nowMillis int64) (int64, error) {
	c.invalidate.Add(1)
	return c.memHarnessStore.InvalidateProviderAuthAttemptsForEnv(rctx, envID, connectedNodeID, onlyConnGen, exceptConnGen, nowMillis)
}

// fakeSweepMutexAPI is a cluster.MutexPluginAPI whose lock can be held by "another pod".
type fakeSweepMutexAPI struct {
	held     atomic.Bool
	acquires atomic.Int64 // TryLock attempts (atomic set with no previous value)
	calls    atomic.Int64
}

func (f *fakeSweepMutexAPI) KVSetWithOptions(_ string, value []byte, options model.PluginKVSetOptions) (bool, *model.AppError) {
	f.calls.Add(1)
	if options.Atomic && options.OldValue == nil && value != nil {
		f.acquires.Add(1)
		if f.held.Load() {
			return false, nil
		}
	}
	return true, nil
}

func (f *fakeSweepMutexAPI) LogError(string, ...any) {}

// sweepFixture is an env owned by ownerNode with one executing run.
type sweepFixture struct {
	env *model.AgentEnvironment
	run *model.AgentRun
}

func newSweepFixture(t *testing.T, st store.AgentHarnessStore, rctx request.CTX, ownerNode string) sweepFixture {
	t.Helper()
	env, err := st.SaveEnvironment(rctx, &model.AgentEnvironment{
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerExternal,
		Status:          model.AgentEnvStatusReady,
		ConnectedNodeId: ownerNode,
		LastHeartbeatAt: model.GetMillis(),
	})
	require.NoError(t, err)
	thread, err := st.SaveThread(rctx, &model.AgentThread{
		OwnerUserId:   env.OwnerUserId,
		EnvironmentId: env.Id,
		ChannelId:     model.NewId(),
		RootPostId:    model.NewId(),
		BotUserId:     model.NewId(),
		DriverKind:    model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusRunning,
	})
	require.NoError(t, err)
	return sweepFixture{env: env, run: run}
}

// backdateEnv makes env look last active ago (both heartbeat and updateat).
func backdateEnv(t *testing.T, st *memHarnessStore, envID string, ago time.Duration) {
	t.Helper()
	at := model.GetMillis() - ago.Milliseconds()
	st.mu.Lock()
	defer st.mu.Unlock()
	env, ok := st.envs[envID]
	require.True(t, ok)
	env.LastHeartbeatAt = at
	env.UpdateAt = at
}

func assertReclaimed(t *testing.T, st store.AgentHarnessStore, rctx request.CTX, f sweepFixture) {
	t.Helper()
	env, err := st.GetEnvironment(rctx, f.env.Id)
	require.NoError(t, err)
	assert.Empty(t, env.ConnectedNodeId, "reclaimed env owner must be cleared")
	assert.Equal(t, model.AgentEnvStatusDegraded, env.Status)
	run, err := st.GetRun(rctx, f.run.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusInterrupted, run.Status)
	assert.Equal(t, "server_restarted", run.ErrorCode)
}

func assertUntouched(t *testing.T, st store.AgentHarnessStore, rctx request.CTX, f sweepFixture, ownerNode string) {
	t.Helper()
	env, err := st.GetEnvironment(rctx, f.env.Id)
	require.NoError(t, err)
	assert.Equal(t, ownerNode, env.ConnectedNodeId, "live owner must keep its env")
	assert.Equal(t, model.AgentEnvStatusReady, env.Status)
	run, err := st.GetRun(rctx, f.run.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentRunStatusRunning, run.Status)
}

func degradedStatusEventsFor(host *fakeAppHost, envID string) []recordedWSEvent {
	var out []recordedWSEvent
	for _, e := range host.pub.Events() {
		if e.Event.EventType() != model.WebsocketEventAgentEnvironmentStatusUpdated {
			continue
		}
		data := e.Event.GetData()
		if data["environment_id"] == envID && data["status"] == string(model.AgentEnvStatusDegraded) {
			out = append(out, e)
		}
	}
	return out
}

func newSweepOrchestrator(st store.AgentHarnessStore, host *fakeAppHost, nodeID string, mutexAPI *fakeSweepMutexAPI) *Orchestrator {
	cfg := OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
		NodeID:      nodeID,
	}
	if mutexAPI != nil {
		cfg.SweepMutexAPI = mutexAPI
	}
	return NewOrchestrator(cfg)
}

// S25a: own rows belong to a previous process with the same NodeID and are recovered on Start
// even when their heartbeat is fresh.
func TestStartRecoversOwnRowsUnconditionally(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	// Given an env owned by self with a fresh heartbeat and an executing run
	own := newSweepFixture(t, st, rctx, "node-self")

	orch := newSweepOrchestrator(st, host, "node-self", nil)
	defer orch.Shutdown()

	// When Start runs
	require.NoError(t, orch.Start(rctx))

	// Then the run is interrupted server_restarted and the owner cleared
	assertReclaimed(t, st, rctx, own)
}

// S20/S22 at app level: ghost and legacy "local" rows are reclaimed only when stale.
func TestStartReclaimsStaleForeignAndLegacyRows(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	ghost := newSweepFixture(t, st, rctx, "ghost")
	localFresh := newSweepFixture(t, st, rctx, "local")
	localStale := newSweepFixture(t, st, rctx, "local")
	backdateEnv(t, st, ghost.env.Id, 5*time.Minute)
	backdateEnv(t, st, localStale.env.Id, 5*time.Minute)

	orch := newSweepOrchestrator(st, host, "node-new", nil)
	defer orch.Shutdown()

	require.NoError(t, orch.Start(rctx))

	assertReclaimed(t, st, rctx, ghost)
	assertReclaimed(t, st, rctx, localStale)
	assertUntouched(t, st, rctx, localFresh, "local")

	ghostEvents := degradedStatusEventsFor(host, ghost.env.Id)
	require.Len(t, ghostEvents, 1, "degraded status must be published to the ghost env owner")
	assert.Equal(t, ghost.env.OwnerUserId, ghostEvents[0].UserID)
	localStaleEvents := degradedStatusEventsFor(host, localStale.env.Id)
	require.Len(t, localStaleEvents, 1)
	assert.Equal(t, localStale.env.OwnerUserId, localStaleEvents[0].UserID)
	assert.Empty(t, degradedStatusEventsFor(host, localFresh.env.Id), "live legacy owner must not get a degraded event")

	// The reclaimed envs get a fallback context handoff on their next turn.
	orch.mu.Lock()
	_, ghostReset := orch.envReset[ghost.env.Id]
	_, freshReset := orch.envReset[localFresh.env.Id]
	orch.mu.Unlock()
	assert.True(t, ghostReset)
	assert.False(t, freshReset)
}

// S25b: the cross-pod threshold never drops below 90 s, even when RunnerHeartbeatTimeoutSeconds is lower.
func TestSweepHonoursNinetySecondFloor(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	host.cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds = model.NewPointer(20)
	rctx := request.EmptyContext(host.Logger())

	recent := newSweepFixture(t, st, rctx, "other-pod")
	old := newSweepFixture(t, st, rctx, "other-pod")
	backdateEnv(t, st, recent.env.Id, 60*time.Second)
	backdateEnv(t, st, old.env.Id, 100*time.Second)

	orch := newSweepOrchestrator(st, host, "node-self", nil)
	defer orch.Shutdown()
	assert.Equal(t, 90*time.Second, orch.staleOwnerThreshold())

	reclaimed, err := orch.sweepStaleOwners(rctx, "node-self")
	require.NoError(t, err)
	assert.Equal(t, 1, reclaimed)
	assertUntouched(t, st, rctx, recent, "other-pod")
	assertReclaimed(t, st, rctx, old)

	host.cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds = model.NewPointer(300)
	assert.Equal(t, 300*time.Second, orch.staleOwnerThreshold())
	assert.Equal(t, 100*time.Second, orch.staleOwnerSweepInterval())
	host.cfg.HarnessSettings.RunnerHeartbeatTimeoutSeconds = model.NewPointer(20)
	assert.Equal(t, 30*time.Second, orch.staleOwnerSweepInterval(), "interval = max(threshold/3, 15s) on the 90s floor")
	assert.GreaterOrEqual(t, orch.staleOwnerSweepInterval(), staleOwnerMinInterval)
}

// S25c: the sweep never calls node-scoped invalidateEnv for its own node, so attempts of a runner
// connected to this pod survive a reclaim.
func TestSweepDoesNotInvalidateOwnNodeAuthAttempts(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	e1 := newSweepFixture(t, st, rctx, "ghost")
	e2 := newSweepFixture(t, st, rctx, "node-C")
	backdateEnv(t, st, e1.env.Id, 5*time.Minute)

	now := model.GetMillis()
	attempt := func(envID, nodeID, key string) string {
		id := model.NewId()
		st.mu.Lock()
		st.providerAuthAttempts[id] = &model.AgentProviderAuthAttempt{
			Id:              id,
			EnvironmentId:   envID,
			DriverKind:      model.AgentDriverCodex,
			InstanceKey:     key,
			ConnectedNodeId: nodeID,
			ConnGen:         1,
			State:           "pending",
			ExpiresAt:       now + time.Hour.Milliseconds(),
			CreateAt:        now,
			UpdateAt:        now,
		}
		st.mu.Unlock()
		return id
	}
	ghostAttempt := attempt(e1.env.Id, "ghost", "a")
	e1OwnNodeAttempt := attempt(e1.env.Id, "node-C", "b") // runner just reconnected to node-C
	e2OwnNodeAttempt := attempt(e2.env.Id, "node-C", "c")

	orch := newSweepOrchestrator(st, host, "node-C", nil)
	defer orch.Shutdown()

	reclaimed, err := orch.sweepStaleOwners(rctx, "node-C")
	require.NoError(t, err)
	require.Equal(t, 1, reclaimed)
	assertReclaimed(t, st, rctx, e1)

	got, err := st.GetProviderAuthAttempt(rctx, ghostAttempt)
	require.NoError(t, err)
	assert.Equal(t, "expired", got.State, "stale node's attempt is invalidated by the reclaim")
	for _, id := range []string{e1OwnNodeAttempt, e2OwnNodeAttempt} {
		got, err := st.GetProviderAuthAttempt(rctx, id)
		require.NoError(t, err)
		assert.Equal(t, "pending", got.State, "attempts bound to the sweeping node must survive")
	}
}

// S26: with the harness disabled neither the startup nor the periodic sweep touches the DB.
func TestSweepDisabledWhenHarnessOff(t *testing.T) {
	st := newCountingHarnessStore()
	host := newFakeAppHost()
	host.cfg.HarnessSettings.Enable = model.NewPointer(false)
	rctx := request.EmptyContext(host.Logger())
	stale := newSweepFixture(t, st, rctx, "ghost")
	backdateEnv(t, st.memHarnessStore, stale.env.Id, 5*time.Minute)

	mutexAPI := &fakeSweepMutexAPI{}
	orch := newSweepOrchestrator(st, host, "node-self", mutexAPI)
	orch.staleSweepInterval = 5 * time.Millisecond
	defer orch.Shutdown()

	require.NoError(t, orch.Start(rctx))
	reclaimed, err := orch.sweepStaleOwners(rctx, "node-self")
	require.NoError(t, err)
	assert.Zero(t, reclaimed)
	time.Sleep(60 * time.Millisecond) // several ticker periods

	assert.Zero(t, st.totalSweepCalls(), "no harness store calls while disabled")
	assert.Zero(t, mutexAPI.calls.Load(), "no mutex KV calls while disabled")
	assert.Equal(t, "ghost", func() string {
		env, gerr := st.GetEnvironment(rctx, stale.env.Id)
		require.NoError(t, gerr)
		return env.ConnectedNodeId
	}())
}

// S27: Shutdown stops the periodic sweep.
func TestSweeperStopsOnShutdown(t *testing.T) {
	st := newCountingHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	orch := newSweepOrchestrator(st, host, "node-self", nil)
	orch.staleSweepInterval = 5 * time.Millisecond
	require.NoError(t, orch.Start(rctx))
	startupLists := st.listStale.Load()
	require.Eventually(t, func() bool { return st.listStale.Load() >= startupLists+2 }, 2*time.Second, 5*time.Millisecond, "periodic sweep must tick")

	orch.Shutdown()
	afterShutdown := st.listStale.Load()
	time.Sleep(60 * time.Millisecond)
	assert.Equal(t, afterShutdown, st.listStale.Load(), "no sweep ticks after Shutdown")

	orch.Shutdown() // idempotent
}

// Review Focus 5: an env deleted or claimed between list and reclaim (Reclaimed=false), or a
// per-env reclaim error, must not stop the sweep from reclaiming the remaining envs.
func TestSweepContinuesPastUnreclaimedEnvs(t *testing.T) {
	for _, tc := range []struct {
		name    string
		outcome func() (*model.AgentEnvironmentReclaimResult, error)
	}{
		{"sweep_continues_after_unreclaimed_env", func() (*model.AgentEnvironmentReclaimResult, error) {
			return &model.AgentEnvironmentReclaimResult{Reclaimed: false}, nil
		}},
		{"sweep_continues_after_reclaim_error", func() (*model.AgentEnvironmentReclaimResult, error) {
			return nil, errors.New("db blip")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := newCountingHarnessStore()
			host := newFakeAppHost()
			rctx := request.EmptyContext(host.Logger())

			a := newSweepFixture(t, st, rctx, "ghost")
			b := newSweepFixture(t, st, rctx, "ghost")
			backdateEnv(t, st.memHarnessStore, a.env.Id, 5*time.Minute)
			backdateEnv(t, st.memHarnessStore, b.env.Id, 5*time.Minute)
			first, second := a, b
			if b.env.Id < a.env.Id { // memHarnessStore lists by id
				first, second = b, a
			}
			st.reclaimHook = func(envID string) (*model.AgentEnvironmentReclaimResult, error, bool) {
				if envID == first.env.Id {
					res, err := tc.outcome()
					return res, err, true
				}
				return nil, nil, false
			}

			orch := newSweepOrchestrator(st, host, "node-self", nil)
			defer orch.Shutdown()

			reclaimed, err := orch.sweepStaleOwners(rctx, "node-self")
			require.NoError(t, err)
			assert.Equal(t, 1, reclaimed)
			assertReclaimed(t, st, rctx, second)
			assert.Empty(t, degradedStatusEventsFor(host, first.env.Id), "no degraded event without a committed reclaim")
			assert.Len(t, degradedStatusEventsFor(host, second.env.Id), 1)
		})
	}
}

// S25 (app half): the periodic sweep runs under cluster.Mutex with TryLock and skips while held.
func TestSweepUsesMutex(t *testing.T) {
	st := newMemHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	mutexAPI := &fakeSweepMutexAPI{}
	mutexAPI.held.Store(true) // another pod is sweeping
	orch := newSweepOrchestrator(st, host, "node-self", mutexAPI)
	orch.staleSweepInterval = 5 * time.Millisecond
	defer orch.Shutdown()
	require.NoError(t, orch.Start(rctx))

	stale := newSweepFixture(t, st, rctx, "ghost")
	backdateEnv(t, st, stale.env.Id, 5*time.Minute)

	require.Eventually(t, func() bool { return mutexAPI.acquires.Load() >= 3 }, 2*time.Second, 5*time.Millisecond, "periodic ticks must try the mutex")
	env, err := st.GetEnvironment(rctx, stale.env.Id)
	require.NoError(t, err)
	assert.Equal(t, "ghost", env.ConnectedNodeId, "no reclaim while the sweep mutex is held elsewhere")

	// Once the lock is free the next tick reclaims.
	mutexAPI.held.Store(false)
	require.Eventually(t, func() bool {
		env, err := st.GetEnvironment(rctx, stale.env.Id)
		return err == nil && env.ConnectedNodeId == ""
	}, 2*time.Second, 5*time.Millisecond)
	assertReclaimed(t, st, rctx, stale)
}

// Shutdown must cancel an in-flight stale-owner sweep between environments so draining is not
// blocked by a long backlog of stale rows.
func TestSweeperStopsBetweenEnvsOnShutdown(t *testing.T) {
	st := newCountingHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	orch := newSweepOrchestrator(st, host, "node-self", nil)
	orch.staleSweepInterval = 5 * time.Millisecond
	require.NoError(t, orch.Start(rctx))

	// Block on the very first reclaim so we can request Shutdown mid-sweep.
	entered := make(chan struct{})
	release := make(chan struct{})
	var enteredOnce sync.Once
	st.mu.Lock()
	st.reclaimHook = func(string) (*model.AgentEnvironmentReclaimResult, error, bool) {
		enteredOnce.Do(func() {
			close(entered)
			<-release
		})
		return nil, nil, false
	}
	st.mu.Unlock()

	const totalEnvs = 5
	for range totalEnvs {
		f := newSweepFixture(t, st, rctx, "ghost")
		backdateEnv(t, st.memHarnessStore, f.env.Id, 5*time.Minute)
	}

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("periodic sweep never entered first reclaim")
	}

	shutdownDone := make(chan struct{})
	go func() {
		orch.Shutdown()
		close(shutdownDone)
	}()

	// Wait until Shutdown has marked the orchestrator closed before releasing the in-flight reclaim.
	require.Eventually(t, func() bool {
		orch.mu.Lock()
		defer orch.mu.Unlock()
		return orch.closed
	}, 2*time.Second, 2*time.Millisecond)
	close(release)

	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown did not finish promptly after releasing in-flight reclaim")
	}

	assert.Equal(t, int64(1), st.reclaim.Load(), "sweep must stop before reclaiming remaining environments after Shutdown")
}

// Shutdown cancels the context passed into an in-flight ReclaimStaleEnvironment so a blocked
// FOR UPDATE lock wait aborts promptly instead of stalling pod teardown.
func TestSweeperCancelsInFlightReclaimContextOnShutdown(t *testing.T) {
	st := newCountingHarnessStore()
	host := newFakeAppHost()
	rctx := request.EmptyContext(host.Logger())

	orch := newSweepOrchestrator(st, host, "node-self", nil)
	orch.staleSweepInterval = 5 * time.Millisecond
	require.NoError(t, orch.Start(rctx))

	entered := make(chan struct{})
	var enteredOnce sync.Once
	st.mu.Lock()
	st.reclaimCtxHook = func(callCtx request.CTX, _ string) (*model.AgentEnvironmentReclaimResult, error, bool) {
		enteredOnce.Do(func() { close(entered) })
		<-callCtx.Context().Done()
		return nil, callCtx.Context().Err(), true
	}
	st.mu.Unlock()

	f := newSweepFixture(t, st, rctx, "ghost")
	backdateEnv(t, st.memHarnessStore, f.env.Id, 5*time.Minute)

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("periodic sweep never entered ReclaimStaleEnvironment")
	}

	shutdownDone := make(chan struct{})
	go func() {
		orch.Shutdown()
		close(shutdownDone)
	}()

	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Shutdown did not cancel in-flight ReclaimStaleEnvironment context")
	}
}
