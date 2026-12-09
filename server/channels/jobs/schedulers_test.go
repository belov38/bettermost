// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
package jobs

import (
	"bytes"
	"encoding/json"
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
	"github.com/mattermost/mattermost/server/v8/channels/store"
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
	rawData map[string][]byte
	setErr  error
	onCAS   func(name string)
}

func newFakeSchedulerCoordinator() *fakeSchedulerCoordinator {
	return &fakeSchedulerCoordinator{
		locked:  make(map[string]bool),
		rawData: make(map[string][]byte),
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

func (f *fakeSchedulerCoordinator) GetNextRun(name string) (*SchedulerNextRun, []byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	raw, ok := f.rawData[name]
	if !ok || len(raw) == 0 {
		return nil, nil, nil
	}
	var nr SchedulerNextRun
	if err := json.Unmarshal(raw, &nr); err != nil {
		return nil, raw, err
	}
	cp := append([]byte(nil), raw...)
	return &nr, cp, nil
}

func (f *fakeSchedulerCoordinator) CompareAndSetNextRun(name string, oldRaw []byte, next SchedulerNextRun) ([]byte, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.onCAS != nil {
		f.onCAS(name)
	}
	if f.setErr != nil {
		return nil, false, f.setErr
	}
	cur := f.rawData[name]
	if !bytes.Equal(cur, oldRaw) {
		return nil, false, nil
	}
	encoded, err := json.Marshal(next)
	if err != nil {
		return nil, false, err
	}
	f.rawData[name] = encoded
	return append([]byte(nil), encoded...), true, nil
}

func (f *fakeSchedulerCoordinator) forceSet(name string, next SchedulerNextRun) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	encoded, err := json.Marshal(next)
	if err != nil {
		return err
	}
	f.rawData[name] = encoded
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
		mockStore.JobStore.On("Get", mock.Anything, mock.AnythingOfType("string")).Return(nil, store.NewErrNotFound("Job", "missing"))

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
	assert.True(t, nodeA.schedulers.nextRunTimes[model.JobTypeHealthCheck].Equal(*nodeB.schedulers.nextRunTimes[model.JobTypeHealthCheck]))

	// Changing the schedule config fingerprint invalidates the obsolete future deadline.
	sharedCounter.mu.Lock()
	sharedCounter.fingerprint = "daily:00:15:00"
	sharedCounter.mu.Unlock()
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "schedule config change must invalidate obsolete shared deadline")
	sharedCounter.mu.Unlock()

	// If CompareAndSetNextRun fails before job creation, ScheduleJob must NOT run (no duplicate job on retry).
	require.NoError(t, coord.forceSet(model.JobTypeHealthCheck, SchedulerNextRun{NextRun: now.Add(-time.Minute), Fingerprint: "daily:00:15:00"}))
	coord.mu.Lock()
	coord.setErr = errors.New("db unavailable")
	coord.mu.Unlock()
	require.Nil(t, nodeA.schedulers.runDueScheduler(rctx, nodeA.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "ScheduleJob must not run when CompareAndSetNextRun fails to claim interval")
	sharedCounter.mu.Unlock()
	coord.mu.Lock()
	coord.setErr = nil
	coord.mu.Unlock()

	// If our mutex expired and another node modified the record before our CAS, we must abort without creating a duplicate.
	require.NoError(t, coord.forceSet(model.JobTypeHealthCheck, SchedulerNextRun{NextRun: now.Add(-time.Minute), Fingerprint: "daily:00:15:00"}))
	injectedOnce := false
	coord.mu.Lock()
	coord.onCAS = func(name string) {
		if !injectedOnce {
			injectedOnce = true
			// Simulate successor advancing the record after mutex lease loss.
			encoded, _ := json.Marshal(SchedulerNextRun{NextRun: now.Add(2 * time.Hour), Fingerprint: "daily:00:15:00"})
			coord.rawData[name] = encoded
		}
	}
	coord.mu.Unlock()
	require.Nil(t, nodeA.schedulers.runDueScheduler(rctx, nodeA.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	coord.mu.Lock()
	coord.onCAS = nil
	coord.mu.Unlock()
	sharedCounter.mu.Lock()
	assert.Equal(t, 2, sharedCounter.calls, "stale lock owner must abort when CAS detects a newer record")
	sharedCounter.mu.Unlock()

	// Abandoned claim (pod crashed BEFORE ScheduleJob): expired ClaimUntil with no recent job allows peer recovery
	// and preserves the original claim's non-zero IntervalAnchorMs.
	const preservedAnchorMs int64 = 1700000123456
	require.NoError(t, coord.forceSet(model.JobTypeHealthCheck, SchedulerNextRun{
		NextRun:          now.Add(time.Hour),
		Fingerprint:      "daily:00:15:00",
		ClaimToken:       "dead-pod-token",
		ClaimedAt:        now.Add(-2 * time.Minute),
		ClaimUntil:       now.Add(-time.Minute),
		IntervalAnchorMs: preservedAnchorMs,
	}))
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 3, sharedCounter.calls, "peer must recover abandoned claim when no job was created")
	sharedCounter.mu.Unlock()

	// When the shared record is absent (e.g. expired after downtime), a fresh non-zero anchor is assigned.
	coord.mu.Lock()
	delete(coord.rawData, model.JobTypeHealthCheck)
	var seenAnchor int64
	coord.onCAS = func(name string) {
		// Capture the anchor after the claim is written on the finalize CAS call.
		if raw := coord.rawData[name]; len(raw) > 0 {
			var rec SchedulerNextRun
			if err := json.Unmarshal(raw, &rec); err == nil && rec.ClaimToken != "" {
				seenAnchor = rec.IntervalAnchorMs
			}
		}
	}
	coord.mu.Unlock()
	require.Nil(t, nodeA.schedulers.runDueScheduler(rctx, nodeA.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	coord.mu.Lock()
	coord.onCAS = nil
	coord.mu.Unlock()
	assert.Greater(t, seenAnchor, int64(0), "absent shared record must receive a fresh non-zero interval anchor")
	sharedCounter.mu.Lock()
	assert.Equal(t, 4, sharedCounter.calls)
	sharedCounter.mu.Unlock()

	// Abandoned claim (pod crashed AFTER ScheduleJob before finalize): expired ClaimUntil WITH a job created at >= ClaimedAt promotes without duplicate.
	mockStoreC := &storetest.Store{}
	mockStoreC.JobStore.On("GetCountByStatusAndType", mock.AnythingOfType("string"), mock.AnythingOfType("string")).Return(int64(0), nil)
	mockStoreC.JobStore.On("GetNewestJobByStatusesAndType", mock.AnythingOfType("[]string"), mock.AnythingOfType("string")).Return(&model.Job{
		Id:       model.NewId(),
		CreateAt: now.Add(-90 * time.Second).UnixMilli(),
	}, nil)
	mockStoreC.JobStore.On("Get", mock.Anything, mock.AnythingOfType("string")).Return(nil, store.NewErrNotFound("Job", "missing"))
	cfgC := &model.Config{}
	cfgC.SetDefaults()
	nodeC := &JobServer{
		Store:         mockStoreC,
		ConfigService: &testutils.StaticConfigService{Cfg: cfgC},
	}
	nodeC.initSchedulers()
	nodeC.SetSchedulerCoordinator(coord)
	nodeC.RegisterJobType(model.JobTypeHealthCheck, nil, sharedCounter)
	require.NoError(t, coord.forceSet(model.JobTypeHealthCheck, SchedulerNextRun{
		NextRun:     now.Add(time.Hour),
		Fingerprint: "daily:00:15:00",
		ClaimToken:  "dead-after-create",
		ClaimedAt:   now.Add(-2 * time.Minute),
		ClaimUntil:  now.Add(-time.Minute),
	}))
	require.Nil(t, nodeC.schedulers.runDueScheduler(rctx, nodeC.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 4, sharedCounter.calls, "peer must finalize recovered claim without creating a duplicate when job already exists")
	sharedCounter.mu.Unlock()
	finalRec, _, err := coord.GetNextRun(model.JobTypeHealthCheck)
	require.NoError(t, err)
	require.NotNil(t, finalRec)
	assert.Empty(t, finalRec.ClaimToken, "recovered claim must be finalized")

	// When the lock is currently held by another node, a peer skips cleanly.
	unlock, acquired, err := coord.TryLock(model.JobTypeHealthCheck)
	require.NoError(t, err)
	require.True(t, acquired)
	defer unlock()

	// Force sharedNextRun into the past so only the lock prevents scheduling.
	require.NoError(t, coord.forceSet(model.JobTypeHealthCheck, SchedulerNextRun{NextRun: now.Add(-time.Minute), Fingerprint: "daily:00:15:00"}))
	require.Nil(t, nodeB.schedulers.runDueScheduler(rctx, nodeB.Config(), model.JobTypeHealthCheck, now, sharedCounter))
	sharedCounter.mu.Lock()
	assert.Equal(t, 4, sharedCounter.calls, "node must skip when another node currently holds the scheduler lock")
	sharedCounter.mu.Unlock()

	// Deterministic scheduled job ID deduplicates at the DB primary key boundary even if a
	// paused holder resumes CreateJob after another node already took over and created the job.
	t.Run("CreateJob deduplicates paused holder via deterministic interval job ID", func(t *testing.T) {
		anchorMs := int64(1700000000000)
		detID := deterministicScheduledJobID(model.JobTypeHealthCheck, "periodic:60000000000", anchorMs)
		assert.True(t, model.IsValidId(detID), "deterministic job ID must be a valid 26-char Mattermost ID")

		saved := &model.Job{Id: detID, Type: model.JobTypeHealthCheck, Status: model.JobStatusSuccess}
		mockStoreD := &storetest.Store{}
		mockStoreD.JobStore.On("Save", mock.MatchedBy(func(j *model.Job) bool { return j.Id == detID })).Return(saved, nil).Once()
		mockStoreD.JobStore.On("Save", mock.MatchedBy(func(j *model.Job) bool { return j.Id == detID })).Return(nil, store.NewErrConflict("Job", errors.New("duplicate key"), detID)).Once()
		mockStoreD.JobStore.On("Get", mock.Anything, detID).Return(saved, nil).Once()

		cfgD := &model.Config{}
		cfgD.SetDefaults()
		jsD := &JobServer{
			Store:         mockStoreD,
			ConfigService: &testutils.StaticConfigService{Cfg: cfgD},
		}
		jsD.initWorkers()
		jsD.initSchedulers()
		jsD.RegisterJobType(model.JobTypeHealthCheck, nil, sharedCounter)

		schedCtx := withScheduledJobID(rctx, detID)
		first, appErr := jsD.CreateJob(schedCtx, model.JobTypeHealthCheck, nil)
		require.Nil(t, appErr)
		assert.Equal(t, detID, first.Id)

		second, appErr := jsD.CreateJob(schedCtx, model.JobTypeHealthCheck, nil)
		require.Nil(t, appErr)
		assert.Equal(t, detID, second.Id)
		assert.Equal(t, model.JobStatusSuccess, second.Status)
		mockStoreD.JobStore.AssertExpectations(t)
	})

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
