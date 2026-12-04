// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const DefaultIdleReaperInterval = time.Minute

// IdleReaperConfig configures the background auto-suspend worker for idle runner environments.
type IdleReaperConfig struct {
	Store           store.AgentHarnessStore
	SuspendFn       func(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error)
	IsEnabled       func() bool
	Logger          mlog.LoggerIFace
	Interval        time.Duration
	Now             func() int64
	SuspendExternal bool
}

// IdleReaper periodically scans for idle managed agent environments and suspends them (0 replicas)
// when no active runs are executing.
type IdleReaper struct {
	store           store.AgentHarnessStore
	suspendFn       func(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error)
	isEnabled       func() bool
	logger          mlog.LoggerIFace
	interval        time.Duration
	now             func() int64
	suspendExternal bool

	mu      sync.Mutex
	running bool
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewIdleReaper(cfg IdleReaperConfig) *IdleReaper {
	interval := cfg.Interval
	if interval <= 0 {
		interval = DefaultIdleReaperInterval
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = model.GetMillis
	}
	isEnabled := cfg.IsEnabled
	if isEnabled == nil {
		isEnabled = func() bool { return true }
	}
	return &IdleReaper{
		store:           cfg.Store,
		suspendFn:       cfg.SuspendFn,
		isEnabled:       isEnabled,
		logger:          cfg.Logger,
		interval:        interval,
		now:             nowFn,
		suspendExternal: cfg.SuspendExternal,
	}
}

// Start launches the background idle-suspend loop. Calling Start more than once is a no-op.
func (r *IdleReaper) Start() {
	r.mu.Lock()
	if r.running {
		r.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	r.running = true
	r.cancel = cancel
	r.wg.Add(1)
	r.mu.Unlock()

	go r.loop(ctx)
}

// Stop cancels the background loop and waits for it to exit. Safe to call multiple times or before Start.
func (r *IdleReaper) Stop() {
	r.mu.Lock()
	if !r.running {
		r.mu.Unlock()
		return
	}
	cancel := r.cancel
	r.running = false
	r.cancel = nil
	r.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	r.wg.Wait()
}

func (r *IdleReaper) loop(ctx context.Context) {
	defer r.wg.Done()

	ticker := time.NewTicker(r.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := r.RunOnce(ctx); err != nil && !errors.Is(err, context.Canceled) {
				if r.logger != nil {
					r.logger.Warn("Agent idle reaper sweep failed", mlog.Err(err))
				}
			}
		}
	}
}

// RunOnce performs a single idle-environment sweep. It is safe to call directly in unit tests.
func (r *IdleReaper) RunOnce(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.isEnabled != nil && !r.isEnabled() {
		return nil
	}
	if r.store == nil || r.suspendFn == nil {
		return nil
	}

	rctx := request.EmptyContext(r.logger).WithContext(ctx)
	idleEnvs, err := r.store.ListIdleEnvironments(rctx, r.now())
	if err != nil {
		return err
	}

	for _, env := range idleEnvs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if env == nil {
			continue
		}
		if env.ProvisionerKind != model.AgentProvisionerK8s && !r.suspendExternal {
			continue
		}

		_, err := r.suspendFn(rctx, env.OwnerUserId, false)
		if errors.Is(err, ErrActiveRunsExist) {
			if r.logger != nil {
				r.logger.Debug("Skipping idle suspend because active runs started concurrently",
					mlog.String("env_id", env.Id),
					mlog.String("owner_user_id", env.OwnerUserId),
				)
			}
			continue
		}
		if err != nil {
			if r.logger != nil {
				r.logger.Warn("Failed to auto-suspend idle agent environment",
					mlog.String("env_id", env.Id),
					mlog.String("owner_user_id", env.OwnerUserId),
					mlog.Err(err),
				)
			}
			continue
		}
		if r.logger != nil {
			r.logger.Info("Auto-suspended idle agent environment",
				mlog.String("env_id", env.Id),
				mlog.String("owner_user_id", env.OwnerUserId),
			)
		}
	}

	return nil
}
