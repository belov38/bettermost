// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
package jobs

import (
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/plugin/plugintest/mock"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
	"github.com/mattermost/mattermost/server/v8/channels/utils/testutils"
)

type MockScheduler struct {
	mock.Mock
}

func (scheduler *MockScheduler) Enabled(cfg *model.Config) bool {
	return true
}

func (scheduler *MockScheduler) NextScheduleTime(cfg *model.Config, now time.Time, pendingJobs bool, lastSuccessfulJob *model.Job) *time.Time {
	nextTime := time.Now().Add(60 * time.Second)
	return &nextTime
}

func (scheduler *MockScheduler) ScheduleJob(rctx request.CTX, cfg *model.Config, pendingJobs bool, lastSuccessfulJob *model.Job) (*model.Job, *model.AppError) {
	return nil, nil
}

func TestScheduler(t *testing.T) {
	if os.Getenv("ENABLE_FULLY_PARALLEL_TESTS") == "true" {
		t.Parallel()
	}

	mockStore := &storetest.Store{}
	defer mockStore.AssertExpectations(t)

	job := &model.Job{
		Id:       model.NewId(),
		CreateAt: model.GetMillis(),
		Status:   model.JobStatusPending,
		Type:     model.JobTypeMessageExport,
	}
	// mock job store doesn't return a previously successful job, forcing fallback to config
	mockStore.JobStore.On("GetNewestJobByStatusesAndType", mock.AnythingOfType("[]string"), mock.AnythingOfType("string")).Return(job, nil)
	mockStore.JobStore.On("GetCountByStatusAndType", mock.AnythingOfType("string"), mock.AnythingOfType("string")).Return(int64(1), nil)

	jobServer := &JobServer{
		Store: mockStore,
		ConfigService: &testutils.StaticConfigService{
			Cfg: &model.Config{
				// mock config
				DataRetentionSettings: model.DataRetentionSettings{
					EnableMessageDeletion: new(true),
				},
				MessageExportSettings: model.MessageExportSettings{
					EnableExport: new(true),
				},
			},
		},
	}

	jobServer.initSchedulers()
	jobServer.RegisterJobType(model.JobTypeDataRetention, nil, new(MockScheduler))
	jobServer.RegisterJobType(model.JobTypeMessageExport, nil, new(MockScheduler))

	t.Run("Base", func(t *testing.T) {
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)

		err = jobServer.StopSchedulers()
		require.NoError(t, err)

		// They should be all on here
		for _, element := range jobServer.schedulers.nextRunTimes {
			assert.NotNil(t, element)
		}
	})

	t.Run("ClusterLeaderChanged", func(t *testing.T) {
		jobServer.initSchedulers()
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)
		jobServer.HandleClusterLeaderChange(false)

		err = jobServer.StopSchedulers()
		require.NoError(t, err)

		// They should be turned off
		for _, element := range jobServer.schedulers.nextRunTimes {
			assert.Nil(t, element)
		}
	})

	t.Run("ClusterLeaderChangedBeforeStart", func(t *testing.T) {
		jobServer.initSchedulers()
		jobServer.HandleClusterLeaderChange(false)
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)
		err = jobServer.StopSchedulers()
		require.NoError(t, err)

		for _, element := range jobServer.schedulers.nextRunTimes {
			assert.Nil(t, element)
		}
	})

	t.Run("DoubleClusterLeaderChangedBeforeStart", func(t *testing.T) {
		jobServer.initSchedulers()
		jobServer.HandleClusterLeaderChange(false)
		jobServer.HandleClusterLeaderChange(true)
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)
		err = jobServer.StopSchedulers()
		require.NoError(t, err)

		for _, element := range jobServer.schedulers.nextRunTimes {
			assert.NotNil(t, element)
		}
	})

	t.Run("ConfigChanged", func(t *testing.T) {
		jobServer.initSchedulers()
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)
		jobServer.HandleClusterLeaderChange(false)
		// After running a config change, they should stay off
		jobServer.schedulers.handleConfigChange(nil, nil)
		err = jobServer.StopSchedulers()
		require.NoError(t, err)

		for _, element := range jobServer.schedulers.nextRunTimes {
			assert.Nil(t, element)
		}
	})

	t.Run("ConfigChangedDeadlock", func(t *testing.T) {
		jobServer.initSchedulers()
		err := jobServer.StartSchedulers()
		require.NoError(t, err)

		time.Sleep(2 * time.Second)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			err := jobServer.StopSchedulers()
			require.NoError(t, err)
		}()
		go func() {
			defer wg.Done()
			jobServer.schedulers.handleConfigChange(nil, nil)
		}()

		wg.Wait()
	})
}

func TestPeriodicSchedulerFollowsConfigChanges(t *testing.T) {
	if os.Getenv("ENABLE_FULLY_PARALLEL_TESTS") == "true" {
		t.Parallel()
	}

	mockStore := &storetest.Store{}
	mockStore.JobStore.On("GetCountByStatusAndType", mock.AnythingOfType("string"), mock.AnythingOfType("string")).Return(int64(0), nil)
	mockStore.JobStore.On("GetNewestJobByStatusesAndType", mock.AnythingOfType("[]string"), mock.AnythingOfType("string")).Return(nil, nil)

	disabled := &model.Config{}
	disabled.SetDefaults()
	*disabled.SiteHealthSettings.EnableAutomaticChecks = false
	enabled := disabled.Clone()
	*enabled.SiteHealthSettings.EnableAutomaticChecks = true

	jobServer := &JobServer{Store: mockStore, ConfigService: &testutils.StaticConfigService{Cfg: disabled}}
	jobServer.initSchedulers()

	const period = time.Hour
	jobServer.RegisterJobType(model.JobTypeHealthCheck, nil, NewPeriodicScheduler(jobServer, model.JobTypeHealthCheck, period, func(cfg *model.Config) bool {
		return *cfg.SiteHealthSettings.EnableAutomaticChecks
	}))
	// Stopping waits for the scheduler loop to exit, so nextRunTimes can be read safely afterwards.
	nextRun := func() *time.Time { return jobServer.schedulers.nextRunTimes[model.JobTypeHealthCheck] }

	t.Run("disabled at start", func(t *testing.T) {
		require.NoError(t, jobServer.StartSchedulers())
		require.NoError(t, jobServer.StopSchedulers())
		assert.Nil(t, nextRun())
	})

	t.Run("enabled by a config change", func(t *testing.T) {
		require.NoError(t, jobServer.StartSchedulers())
		changedAt := time.Now()
		jobServer.schedulers.handleConfigChange(disabled, enabled)
		require.NoError(t, jobServer.StopSchedulers())

		require.NotNil(t, nextRun())
		assert.WithinRange(t, *nextRun(), changedAt.Add(period), time.Now().Add(period+time.Duration(jitterRange)*time.Millisecond))
	})

	t.Run("disabled again by a config change", func(t *testing.T) {
		require.NoError(t, jobServer.StartSchedulers())
		jobServer.schedulers.handleConfigChange(disabled, enabled)
		jobServer.schedulers.handleConfigChange(enabled, disabled)
		require.NoError(t, jobServer.StopSchedulers())

		assert.Nil(t, nextRun())
	})
}

func TestRandomDelay(t *testing.T) {
	if os.Getenv("ENABLE_FULLY_PARALLEL_TESTS") == "true" {
		t.Parallel()
	}

	cases := []int64{5, 10, 100}
	for _, c := range cases {
		out := getRandomDelay(c)
		require.Less(t, out.Milliseconds(), c)
	}
}

type fakeSchedulerCoordinator struct {
	mu      sync.Mutex
	locked  map[string]bool
	nextRun map[string]SchedulerNextRun
	setErr  error
}

func newFakeSchedulerCoordinator() *fakeSchedulerCoordinator {
	return &fakeSchedulerCoordinator{
		locked:  make(map[string]bool),
		nextRun: make(map[string]SchedulerNextRun),
	}
}

func (f *fakeSchedulerCoordinator) TryLock(name string) (func(), bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.locked[name] {
		return nil, false, nil
	}
	f.locked[name] = true
	return func() {
		f.mu.Lock()
		delete(f.locked, name)
		f.mu.Unlock()
	}, true, nil
}

func (f *fakeSchedulerCoordinator) GetNextRun(name string) (*SchedulerNextRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	nr, ok := f.nextRun[name]
	if !ok {
		return nil, nil
	}
	cp := nr
	return &cp, nil
}

func (f *fakeSchedulerCoordinator) SetNextRun(name string, next SchedulerNextRun) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.setErr != nil {
		return f.setErr
	}
	f.nextRun[name] = next
	return nil
}

type countingScheduler struct {
	mu          sync.Mutex
	calls       int
	nextStep    time.Duration
	fingerprint string
}

func (s *countingScheduler) Enabled(_ *model.Config) bool { return true }

func (s *countingScheduler) NextScheduleTime(_ *model.Config, now time.Time, _ bool, _ *model.Job) *time.Time {
	t := now.Add(s.nextStep)
	return &t
}

func (s *countingScheduler) ScheduleJob(_ request.CTX, _ *model.Config, _ bool, _ *model.Job) (*model.Job, *model.AppError) {
	s.mu.Lock()
	s.calls++
	s.mu.Unlock()
	return &model.Job{Id: model.NewId()}, nil
}

func (s *countingScheduler) ScheduleFingerprint(_ *model.Config) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fingerprint
}

func TestLeaderlessSchedulerCoordinator(t *testing.T) {
	if os.Getenv("ENABLE_FULLY_PARALLEL_TESTS") == "true" {
		t.Parallel()
	}

	coord := newFakeSchedulerCoordinator()
	sharedCounter := &countingScheduler{nextStep: time.Hour, fingerprint: "daily:00:00:00"}

	makeNode := func() *JobServer {
		mockStore := &storetest.Store{}
		mockStore.JobStore.On("GetCountByStatusAndType", mock.AnythingOfType("string"), mock.AnythingOfType("string")).Return(int64(0), nil)
		mockStore.JobStore.On("GetNewestJobByStatusesAndType", mock.AnythingOfType("[]string"), mock.AnythingOfType("string")).Return(nil, nil)

		cfg := &model.Config{}
		cfg.SetDefaults()
		js := &JobServer{
			Store:         mockStore,
			ConfigService: &testutils.StaticConfigService{Cfg: cfg},
		}
		js.initSchedulers()
		js.SetSchedulerCoordinator(coord)
		js.RegisterJobType(model.JobTypeHealthCheck, nil, sharedCounter)
		return js
	}

	nodeA := makeNode()
	nodeB := makeNode()
	now := time.Now()
	rctx := request.EmptyContext(nil)

	// Non-leader node with a coordinator remains eligible to schedule.
	nodeB.schedulers.isLeader = false
	assert.True(t, nodeB.schedulers.canSchedule(), "non-leader node with coordinator must remain eligible to schedule")

	// Both nodes trigger the same due scheduler; only the first creates a job.
	require.Nil(t, nodeA.schedulers.runDueScheduler(rctx, nodeA.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))

	sharedCounter.mu.Lock()
	assert.Equal(t, 1, sharedCounter.calls, "second node must skip duplicate scheduling when shared nextRun is already in the future")
	sharedCounter.mu.Unlock()

	require.NotNil(t, nodeA.schedulers.nextRunTimes[model.JobTypeHealthCheck])
	require.NotNil(t, nodeB.schedulers.nextRunTimes[model.JobTypeHealthCheck])
	assert.Equal(t, *nodeA.schedulers.nextRunTimes[model.JobTypeHealthCheck], *nodeB.schedulers.nextRunTimes[model.JobTypeHealthCheck])

	// Changing the schedule config fingerprint invalidates the obsolete future deadline.
	sharedCounter.mu.Lock()
	sharedCounter.fingerprint = "daily:00:15:00"
	sharedCounter.mu.Unlock()
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "schedule config change must invalidate obsolete shared deadline")
	sharedCounter.mu.Unlock()

	// If SetNextRun fails before job creation, ScheduleJob must NOT run (no duplicate job on retry).
	require.NoError(t, coord.SetNextRun(model.JobTypeHealthCheck, SchedulerNextRun{NextRun: now.Add(-time.Minute), Fingerprint: "daily:00:15:00"}))
	coord.mu.Lock()
	coord.setErr = errors.New("db unavailable")
	coord.mu.Unlock()
	require.Nil(t, nodeA.schedulers.runDueScheduler(rctx, nodeA.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "ScheduleJob must not run when SetNextRun fails to claim interval")
	sharedCounter.mu.Unlock()
	coord.mu.Lock()
	coord.setErr = nil
	coord.mu.Unlock()

	// When the lock is currently held by another node, a peer skips cleanly.
	unlock, acquired, err := coord.TryLock(model.JobTypeHealthCheck)
	require.NoError(t, err)
	require.True(t, acquired)
	defer unlock()

	// Force sharedNextRun into the past so only the lock prevents scheduling.
	require.NoError(t, coord.SetNextRun(model.JobTypeHealthCheck, SchedulerNextRun{NextRun: now.Add(-time.Minute), Fingerprint: "daily:00:15:00"}))
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "node must skip when another node currently holds the scheduler lock")
	sharedCounter.mu.Unlock()

	// Coordinator reads must remain independent of JobServer.mut (never deadlock with StopSchedulers).
	nodeA.mut.Lock()
	done := make(chan SchedulerCoordinator, 1)
	go func() {
		done <- nodeA.getSchedulerCoordinator()
	}()
	select {
	case got := <-done:
		assert.Equal(t, coord, got)
	case <-time.After(time.Second):
		nodeA.mut.Unlock()
		require.Fail(t, "getSchedulerCoordinator deadlocked while JobServer.mut was held")
	}
	nodeA.mut.Unlock()
}
