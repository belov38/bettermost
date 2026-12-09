// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package jobs

import (
	"errors"
	"fmt"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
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

func (schedulers *Schedulers) runDueScheduler(rctx request.CTX, cfg *model.Config, name string, now time.Time, scheduler Scheduler) *model.AppError {
	coord := schedulers.jobs.getSchedulerCoordinator()
	var prevShared *SchedulerNextRun
	var fp string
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
		shared, getErr := coord.GetNextRun(name)
		if getErr != nil {
			mlog.Warn("Failed to read shared next run time for job scheduler", mlog.String("scheduler", name), mlog.Err(getErr))
			return nil
		}
		prevShared = shared
		if shared != nil && shared.Fingerprint == fp && shared.NextRun.After(time.Now()) {
			next := shared.NextRun
			schedulers.nextRunTimes[name] = &next
			return nil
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

	// Claim the upcoming interval durably BEFORE creating the job so a SetNextRun failure
	// cannot leave a newly created job unrecorded and cause another node to schedule a duplicate.
	if coord != nil && nextRun != nil {
		if setErr := coord.SetNextRun(name, SchedulerNextRun{NextRun: *nextRun, Fingerprint: fp}); setErr != nil {
			mlog.Warn("Failed to persist shared next run time for job scheduler; skipping job creation", mlog.String("scheduler", name), mlog.Err(setErr))
			return nil
		}
	}

	if _, err := scheduler.ScheduleJob(rctx, cfg, pendingJobs, lastSuccessfulJob); err != nil {
		if coord != nil && nextRun != nil {
			// Best-effort rollback of the interval claim only when ScheduleJob failed before
			// creating a pending job.
			if pj, pjErr := schedulers.jobs.CheckForPendingJobsByType(name); pjErr == nil && !pj {
				if prevShared != nil {
					_ = coord.SetNextRun(name, *prevShared)
				} else {
					_ = coord.SetNextRun(name, SchedulerNextRun{NextRun: now, Fingerprint: fp})
				}
			}
		}
		return err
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
