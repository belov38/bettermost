// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package jobs

import (
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/configservice"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

// SchedulerNextRun stores the shared next-run timestamp for a scheduler along with
// a schedule configuration fingerprint so config updates (e.g. RefreshPostStatsRunTime)
// invalidate deadlines computed under an obsolete configuration.
type SchedulerNextRun struct {
	NextRun     time.Time `json:"next_run"`
	Fingerprint string    `json:"fingerprint,omitempty"`
}

// SchedulerCoordinator coordinates periodic job scheduling across multiple
// leaderless server nodes so each due scheduler runs at most once per interval.
type SchedulerCoordinator interface {
	TryLock(name string) (unlock func(), acquired bool, err error)
	GetNextRun(name string) (*SchedulerNextRun, error)
	SetNextRun(name string, next SchedulerNextRun) error
}

// ScheduleFingerprinter is optionally implemented by schedulers whose cadence or
// time-of-day depends on server configuration so shared deadlines from an obsolete
// schedule configuration are not restored after a config update.
type ScheduleFingerprinter interface {
	ScheduleFingerprint(cfg *model.Config) string
}

type JobServer struct {
	ConfigService configservice.ConfigService
	Store         store.Store
	metrics       einterfaces.MetricsInterface
	logger        mlog.LoggerIFace
	publish       func(*model.WebSocketEvent)
	// readPermission returns the permission needed to read jobs of a type, or nil if there is none.
	readPermission func(jobType string) *model.Permission

	// mut protects lifecycle fields (workers, schedulers). Never acquire mut from
	// inside the scheduler goroutine because StopSchedulers holds mut while waiting
	// for the goroutine to stop.
	mut        sync.Mutex
	workers    *Workers
	schedulers *Schedulers

	// coordMut protects schedulerCoordinator independently of mut.
	coordMut             sync.RWMutex
	schedulerCoordinator SchedulerCoordinator
}

func NewJobServer(configService configservice.ConfigService, store store.Store, metrics einterfaces.MetricsInterface, logger mlog.LoggerIFace, publish func(*model.WebSocketEvent), readPermission func(jobType string) *model.Permission) *JobServer {
	srv := &JobServer{
		ConfigService:  configService,
		Store:          store,
		metrics:        metrics,
		logger:         logger,
		publish:        publish,
		readPermission: readPermission,
	}
	srv.initWorkers()
	srv.initSchedulers()
	return srv
}

func (srv *JobServer) initWorkers() {
	workers := NewWorkers(srv.ConfigService)
	workers.Watcher = srv.MakeWatcher(workers, DefaultWatcherPollingInterval)
	srv.workers = workers
}

func (srv *JobServer) initSchedulers() {
	schedulers := &Schedulers{
		configChanged:        make(chan *model.Config),
		clusterLeaderChanged: make(chan bool, 1),
		jobs:                 srv,
		isLeader:             true,
		schedulers:           make(map[string]Scheduler),
		nextRunTimes:         make(map[string]*time.Time),
	}

	srv.schedulers = schedulers
}

func (srv *JobServer) Config() *model.Config {
	return srv.ConfigService.Config()
}

func (srv *JobServer) Logger() mlog.LoggerIFace {
	return srv.logger
}

func (srv *JobServer) RegisterJobType(name string, worker model.Worker, scheduler Scheduler) {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if worker != nil {
		srv.workers.AddWorker(name, worker)
	}
	if scheduler != nil {
		srv.schedulers.AddScheduler(name, scheduler)
	}
}

func (srv *JobServer) StartWorkers() error {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if srv.workers == nil {
		return ErrWorkersUninitialized
	} else if srv.workers.running {
		return ErrWorkersRunning
	}
	srv.workers.Start()
	return nil
}

func (srv *JobServer) StartSchedulers() error {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if srv.schedulers == nil {
		return ErrSchedulersUninitialized
	} else if srv.schedulers.running {
		return ErrSchedulersRunning
	}
	srv.schedulers.Start()
	return nil
}

func (srv *JobServer) StopWorkers() error {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if srv.workers == nil {
		return ErrWorkersUninitialized
	} else if !srv.workers.running {
		return ErrWorkersNotRunning
	}
	srv.workers.Stop()
	return nil
}

func (srv *JobServer) StopSchedulers() error {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if srv.schedulers == nil {
		return ErrSchedulersUninitialized
	} else if !srv.schedulers.running {
		return ErrSchedulersNotRunning
	}
	srv.schedulers.Stop()
	return nil
}

func (srv *JobServer) HandleClusterLeaderChange(isLeader bool) {
	srv.mut.Lock()
	defer srv.mut.Unlock()
	if srv.schedulers != nil {
		srv.schedulers.handleClusterLeaderChange(isLeader)
	}
}

func (srv *JobServer) SetSchedulerCoordinator(coord SchedulerCoordinator) {
	srv.coordMut.Lock()
	defer srv.coordMut.Unlock()
	srv.schedulerCoordinator = coord
}

func (srv *JobServer) getSchedulerCoordinator() SchedulerCoordinator {
	srv.coordMut.RLock()
	defer srv.coordMut.RUnlock()
	return srv.schedulerCoordinator
}
