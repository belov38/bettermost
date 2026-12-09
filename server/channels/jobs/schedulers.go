// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package jobs

import (
	"crypto/sha256"
	"encoding/base32"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type Scheduler interface {
	Enabled(cfg *model.Config) bool
	NextScheduleTime(cfg *model.Config, now time.Time, pendingJobs bool, lastSuccessfulJob *model.Job) *time.Time
	ScheduleJob(rctx request.CTX, cfg *model.Config, pendingJobs bool, lastSuccessfulJob *model.Job) (*model.Job, *model.AppError)
}

type Schedulers struct {
	stop                 chan bool
	stopped              chan bool
	configChanged        chan *model.Config
	clusterLeaderChanged chan bool
	listenerId           string
	jobs                 *JobServer
	isLeader             bool
	running              bool

	schedulers   map[string]Scheduler
	nextRunTimes map[string]*time.Time
}

var (
	ErrSchedulersNotRunning    = errors.New("job schedulers are not running")
	ErrSchedulersRunning       = errors.New("job schedulers are running")
	ErrSchedulersUninitialized = errors.New("job schedulers are not initialized")
)

func (schedulers *Schedulers) AddScheduler(name string, scheduler Scheduler) {
	schedulers.schedulers[name] = scheduler
}

func (schedulers *Schedulers) Get(name string) Scheduler {
	return schedulers.schedulers[name]
}

// Start starts the schedulers. This call is not safe for concurrent use.
// Synchronization should be implemented by the caller.
func (schedulers *Schedulers) Start() {
	schedulers.stop = make(chan bool)
	schedulers.stopped = make(chan bool)
	schedulers.listenerId = schedulers.jobs.ConfigService.AddConfigListener(schedulers.handleConfigChange)

	go func() {
		mlog.Info("Starting schedulers.")

		defer func() {
			mlog.Info("Schedulers stopped.")
			close(schedulers.stopped)
		}()

		now := time.Now()
		canSchedule := schedulers.canSchedule()
		for name, scheduler := range schedulers.schedulers {
			if !canSchedule || !scheduler.Enabled(schedulers.jobs.Config()) {
				schedulers.nextRunTimes[name] = nil
			} else {
				schedulers.setNextRunTime(schedulers.jobs.Config(), name, now, false)
			}
		}

		for {
			timer := time.NewTimer(1 * time.Minute)
			select {
			case <-schedulers.stop:
				mlog.Debug("Schedulers received stop signal.")
				timer.Stop()
				return
			case now = <-timer.C:
				cfg := schedulers.jobs.Config()

				for name, nextTime := range schedulers.nextRunTimes {
					if nextTime == nil {
						continue
					}

					if time.Now().After(*nextTime) {
						scheduler := schedulers.schedulers[name]
						if scheduler == nil || !schedulers.canSchedule() || !scheduler.Enabled(cfg) {
							continue
						}
						rctx := request.EmptyContext(schedulers.jobs.Logger())
						if err := schedulers.runDueScheduler(rctx, cfg, name, now, scheduler); err != nil {
							mlog.Error("Failed to schedule job", mlog.String("scheduler", name), mlog.Err(err))
							continue
						}
					}
				}
			case newCfg := <-schedulers.configChanged:
				canSchedule := schedulers.canSchedule()
				cfgNow := time.Now()
				for name, scheduler := range schedulers.schedulers {
					if !canSchedule || !scheduler.Enabled(newCfg) {
						schedulers.nextRunTimes[name] = nil
					} else {
						schedulers.setNextRunTime(newCfg, name, cfgNow, false)
					}
				}
			case isLeader := <-schedulers.clusterLeaderChanged:
				schedulers.isLeader = isLeader
				canSchedule := schedulers.canSchedule()
				cfg := schedulers.jobs.Config()
				leaderNow := time.Now()
				for name, scheduler := range schedulers.schedulers {
					if !canSchedule || !scheduler.Enabled(cfg) {
						schedulers.nextRunTimes[name] = nil
					} else if schedulers.nextRunTimes[name] == nil || isLeader {
						schedulers.setNextRunTime(cfg, name, leaderNow, false)
					}
				}
			}
			timer.Stop()
		}
	}()

	schedulers.running = true
}

// Stop stops the schedulers. This call is not safe for concurrent use.
// Synchronization should be implemented by the caller.
func (schedulers *Schedulers) Stop() {
	mlog.Info("Stopping schedulers.")
	close(schedulers.stop)
	<-schedulers.stopped
	schedulers.jobs.ConfigService.RemoveConfigListener(schedulers.listenerId)
	schedulers.listenerId = ""
	schedulers.running = false
}

func (schedulers *Schedulers) setNextRunTime(cfg *model.Config, name string, now time.Time, pendingJobs bool) {
	scheduler := schedulers.schedulers[name]

	if !pendingJobs {
		pj, err := schedulers.jobs.CheckForPendingJobsByType(name)
		if err != nil {
			mlog.Error("Failed to set next job run time", mlog.Err(err))
			schedulers.nextRunTimes[name] = nil
			return
		}
		pendingJobs = pj
	}

	lastSuccessfulJob, err := schedulers.jobs.GetLastSuccessfulJobByType(name)
	if err != nil {
		mlog.Error("Failed to set next job run time", mlog.Err(err))
		schedulers.nextRunTimes[name] = nil
		return
	}

	schedulers.nextRunTimes[name] = scheduler.NextScheduleTime(cfg, now, pendingJobs, lastSuccessfulJob)
	mlog.Debug("Next run time for scheduler", mlog.String("scheduler_name", name), mlog.String("next_runtime", fmt.Sprintf("%v", schedulers.nextRunTimes[name])))
}

func (schedulers *Schedulers) canSchedule() bool {
	return schedulers.isLeader || schedulers.jobs.getSchedulerCoordinator() != nil
}

func scheduleFingerprint(scheduler Scheduler, cfg *model.Config) string {
	if fp, ok := scheduler.(ScheduleFingerprinter); ok {
		return fp.ScheduleFingerprint(cfg)
	}
	return ""
}

const schedulerClaimLeaseDuration = time.Minute

var allSchedulerJobStatuses = []string{
	model.JobStatusPending,
	model.JobStatusInProgress,
	model.JobStatusSuccess,
	model.JobStatusWarning,
	model.JobStatusError,
	model.JobStatusCancelRequested,
	model.JobStatusCanceled,
}

var scheduledJobIDEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// deterministicScheduledJobID derives a stable 26-char Mattermost ID ([a-z2-7]{26})
// for a scheduled interval so that PostgreSQL's PRIMARY KEY on Jobs(Id) enforces
// at-most-once job creation even if a paused claim holder resumes after takeover.
func deterministicScheduledJobID(name, fingerprint string, intervalAnchorMs int64) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("bettermost-sched-job-v1|%s|%s|%d", name, fingerprint, intervalAnchorMs)))
	return strings.ToLower(scheduledJobIDEncoding.EncodeToString(sum[:16]))
}

func (schedulers *Schedulers) hasJobCreatedForInterval(rctx request.CTX, jobType, intervalJobID string, since time.Time) (bool, error) {
	if schedulers.jobs == nil || schedulers.jobs.Store == nil {
		return false, nil
	}
	if intervalJobID != "" {
		existing, err := schedulers.jobs.Store.Job().Get(store.RequestContextWithMaster(rctx), intervalJobID)
		var nfErr *store.ErrNotFound
		if err == nil && existing != nil {
			return true, nil
		}
		if err != nil && !errors.As(err, &nfErr) {
			return false, err
		}
	}
	return schedulers.hasJobCreatedSince(jobType, since)
}

func (schedulers *Schedulers) hasJobCreatedSince(jobType string, since time.Time) (bool, error) {
	if schedulers.jobs == nil || schedulers.jobs.Store == nil {
		return false, nil
	}
	job, err := schedulers.jobs.Store.Job().GetNewestJobByStatusesAndType(allSchedulerJobStatuses, jobType)
	var nfErr *store.ErrNotFound
	if err != nil {
		if errors.As(err, &nfErr) {
			return false, nil
		}
		return false, err
	}
	return job != nil && job.CreateAt >= since.UnixMilli(), nil
}

func (schedulers *Schedulers) runDueScheduler(rctx request.CTX, cfg *model.Config, name string, now time.Time, scheduler Scheduler) *model.AppError {
	coord := schedulers.jobs.getSchedulerCoordinator()
	var prevShared *SchedulerNextRun
	var prevRaw []byte
	var fp string
	var intervalAnchorMs int64
	var intervalJobID string
	if coord != nil {
		unlock, acquired, lockErr := coord.TryLock(name)
		if lockErr != nil {
			mlog.Warn("Failed to acquire distributed lock for job scheduler", mlog.String("scheduler", name), mlog.Err(lockErr))
			return nil
		}
		if !acquired {
			mlog.Debug("Skipping job scheduler tick because another node holds its lock", mlog.String("scheduler", name))
			return nil
		}
		defer unlock()

		fp = scheduleFingerprint(scheduler, cfg)
		shared, raw, getErr := coord.GetNextRun(name)
		if getErr != nil {
			mlog.Warn("Failed to read shared next run time for job scheduler", mlog.String("scheduler", name), mlog.Err(getErr))
			return nil
		}
		prevShared = shared
		prevRaw = raw
		if shared != nil {
			if shared.ClaimToken != "" && shared.Fingerprint == fp {
				// Preserve the exact same interval anchor when recovering an abandoned claim so
				// original claimer and reclaimer share the identical deterministic Jobs.Id.
				intervalAnchorMs = shared.IntervalAnchorMs
			} else {
				intervalAnchorMs = shared.NextRun.UnixMilli()
			}
		}
		if intervalAnchorMs <= 0 {
			// Assign a fresh anchor when no shared record exists (initial run or after KV TTL
			// expiry) so a recovered run never collides with an earlier run's job ID.
			intervalAnchorMs = time.Now().UnixMilli()
		}
		intervalJobID = deterministicScheduledJobID(name, fp, intervalAnchorMs)

		if shared != nil && shared.Fingerprint == fp {
			checkNow := time.Now()
			if shared.ClaimToken == "" {
				if shared.NextRun.After(checkNow) {
					next := shared.NextRun
					schedulers.nextRunTimes[name] = &next
					return nil
				}
			} else {
				// Another node claimed this interval and is either still creating the job or crashed mid-flight.
				if shared.ClaimUntil.After(checkNow) {
					mlog.Debug("Skipping job scheduler tick because another node holds an active interval claim", mlog.String("scheduler", name))
					return nil
				}
				// Claim lease expired: inspect the durable Jobs table (by deterministic PK first)
				// to distinguish an abandoned claim from an already-created job.
				created, checkErr := schedulers.hasJobCreatedForInterval(rctx, name, intervalJobID, shared.ClaimedAt)
				if checkErr != nil {
					mlog.Warn("Failed to verify abandoned scheduler claim against job store", mlog.String("scheduler", name), mlog.Err(checkErr))
					return nil
				}
				if created {
					finalized := SchedulerNextRun{NextRun: shared.NextRun, Fingerprint: fp}
					if _, _, finErr := coord.CompareAndSetNextRun(name, raw, finalized); finErr != nil {
						mlog.Warn("Failed to finalize recovered scheduler interval claim", mlog.String("scheduler", name), mlog.Err(finErr))
					}
					next := shared.NextRun
					schedulers.nextRunTimes[name] = &next
					return nil
				}
				// No job was created for the abandoned claim; fall through to take it over via CAS on prevRaw
				// using the same intervalAnchorMs / intervalJobID so a resumed former holder cannot duplicate.
			}
		}
	}

	pendingJobs, err := schedulers.jobs.CheckForPendingJobsByType(name)
	if err != nil {
		return err
	}

	lastSuccessfulJob, err := schedulers.jobs.GetLastSuccessfulJobByType(name)
	if err != nil {
		return err
	}

	nextRun := scheduler.NextScheduleTime(cfg, now, true, lastSuccessfulJob)

	// Phase 1: Atomically claim this interval conditioned on prevRaw BEFORE creating the job.
	// If our mutex expired while reading store state and another node already claimed/advanced
	// the interval, CAS returns ok==false and we abort without creating a duplicate job.
	var claimRaw []byte
	var claimAt time.Time
	if coord != nil && nextRun != nil {
		claimAt = time.Now()
		claim := SchedulerNextRun{
			NextRun:          *nextRun,
			Fingerprint:      fp,
			ClaimToken:       model.NewId(),
			ClaimedAt:        claimAt,
			ClaimUntil:       claimAt.Add(schedulerClaimLeaseDuration),
			IntervalAnchorMs: intervalAnchorMs,
		}
		var ok bool
		var setErr error
		claimRaw, ok, setErr = coord.CompareAndSetNextRun(name, prevRaw, claim)
		if setErr != nil {
			mlog.Warn("Failed to persist shared claim for job scheduler; skipping job creation", mlog.String("scheduler", name), mlog.Err(setErr))
			return nil
		}
		if !ok {
			mlog.Debug("Skipping job scheduler execution because another node updated the shared interval claim", mlog.String("scheduler", name))
			return nil
		}
	}

	schedCtx := rctx
	if intervalJobID != "" {
		schedCtx = withScheduledJobID(rctx, intervalJobID)
	}
	if _, err := scheduler.ScheduleJob(schedCtx, cfg, pendingJobs, lastSuccessfulJob); err != nil {
		if coord != nil && nextRun != nil && len(claimRaw) > 0 {
			// Conditional rollback strictly fenced on claimRaw so a stale holder can never
			// overwrite a successor's claim. Only roll back if no job was actually created.
			if created, checkErr := schedulers.hasJobCreatedForInterval(rctx, name, intervalJobID, claimAt); checkErr == nil && !created {
				if prevShared != nil && prevShared.ClaimToken == "" {
					_, _, _ = coord.CompareAndSetNextRun(name, claimRaw, *prevShared)
				} else {
					_, _, _ = coord.CompareAndSetNextRun(name, claimRaw, SchedulerNextRun{NextRun: now, Fingerprint: fp})
				}
			}
		}
		return err
	}

	// Phase 2: Promote the short-lived claim to a finalized deadline, fenced on claimRaw.
	if coord != nil && nextRun != nil && len(claimRaw) > 0 {
		finalized := SchedulerNextRun{NextRun: *nextRun, Fingerprint: fp}
		if _, _, finErr := coord.CompareAndSetNextRun(name, claimRaw, finalized); finErr != nil {
			mlog.Warn("Failed to finalize shared next run time for job scheduler", mlog.String("scheduler", name), mlog.Err(finErr))
		}
	}

	schedulers.nextRunTimes[name] = nextRun
	return nil
}

func (schedulers *Schedulers) scheduleJob(rctx request.CTX, cfg *model.Config, name string, scheduler Scheduler) (*model.Job, *model.AppError) {
	pendingJobs, err := schedulers.jobs.CheckForPendingJobsByType(name)
	if err != nil {
		return nil, err
	}

	lastSuccessfulJob, err := schedulers.jobs.GetLastSuccessfulJobByType(name)
	if err != nil {
		return nil, err
	}

	return scheduler.ScheduleJob(rctx, cfg, pendingJobs, lastSuccessfulJob)
}

func (schedulers *Schedulers) handleConfigChange(_, newConfig *model.Config) {
	mlog.Debug("Schedulers received config change.")
	select {
	case schedulers.configChanged <- newConfig:
	case <-schedulers.stop:
	}
}

func (schedulers *Schedulers) handleClusterLeaderChange(isLeader bool) {
	select {
	case schedulers.clusterLeaderChanged <- isLeader:
	default:
		mlog.Debug("Sending cluster leader change message to schedulers failed.")

		// Drain the buffered channel to make room for the latest change.
		select {
		case <-schedulers.clusterLeaderChanged:
		default:
		}

		// Enqueue the latest change. This operation is safe due to this method
		// being called under lock.
		schedulers.clusterLeaderChanged <- isLeader
	}
}
