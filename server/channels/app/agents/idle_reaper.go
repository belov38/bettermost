// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"crypto/rand"
	"encoding/binary"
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
	Store store.AgentHarnessStore
	// SuspendEnvFn suspends an exact AgentEnvironment row (preferred for ID-targeted suspension).
	SuspendEnvFn func(rctx request.CTX, env *model.AgentEnvironment) error
	// SuspendFn is a legacy fallback accepting (ownerUserID, force) when SuspendEnvFn is nil.
	SuspendFn func(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error)
	IsEnabled func() bool
	Logger    mlog.LoggerIFace
	Interval  time.Duration
	// Jitter adds a random startup stagger up to Jitter before the first sweep so
	// multiple leaderless pods do not scan idle environments in lockstep.
	// Zero uses a default of min(Interval/5, 10s); negative values disable jitter.
	Jitter          time.Duration
	Now             func() int64
	SuspendExternal bool
}

// IdleReaper periodically scans for idle managed agent environments and suspends them (0 replicas)
// when no active runs are executing.
type IdleReaper struct {
	store           store.AgentHarnessStore
	suspendEnvFn    func(rctx request.CTX, env *model.AgentEnvironment) error
	suspendFn       func(rctx request.CTX, ownerUserID string, force bool) (*model.AgentEnvironment, error)
	isEnabled       func() bool
	logger          mlog.LoggerIFace
	interval        time.Duration
	jitter          time.Duration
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
	jitter := cfg.Jitter
	if jitter == 0 {
		jitter = min(interval/5, 10*time.Second)
	} else if jitter < 0 {
		jitter = 0
	}
	return &IdleReaper{
		store:           cfg.Store,
		suspendEnvFn:    cfg.SuspendEnvFn,
		suspendFn:       cfg.SuspendFn,
		isEnabled:       isEnabled,
		logger:          cfg.Logger,
		interval:        interval,
		jitter:          jitter,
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

func randomJitterDuration(maxJitter time.Duration) time.Duration {
	if maxJitter <= 0 {
		return 0
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return 0
	}
	n := binary.LittleEndian.Uint64(b[:])
	return time.Duration(n % uint64(maxJitter))
}

func (r *IdleReaper) loop(ctx context.Context) {
	defer r.wg.Done()

	if d := randomJitterDuration(r.jitter); d > 0 {
		stagger := time.NewTimer(d)
		select {
		case <-ctx.Done():
			stagger.Stop()
			return
		case <-stagger.C:
		}
	}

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
	if r.store == nil || (r.suspendEnvFn == nil && r.suspendFn == nil) {
		return nil
	}

	rctx := store.RequestContextWithMaster(request.EmptyContext(r.logger).WithContext(ctx))
	idleEnvs, err := r.store.ListIdleEnvironments(rctx, r.now())
	if err != nil {
		return err
	}

	for _, env := range idleEnvs {
		if err := ctx.Err(); err != nil {
			return err
		}
		// Re-check enabled/leadership state before every environment so losing leadership
		// or disabling Harness/K8s stops the sweep mid-batch.
		if r.isEnabled != nil && !r.isEnabled() {
			return nil
		}
		if env == nil {
			continue
		}
		if env.ProvisionerKind != model.AgentProvisionerK8s && env.ProvisionerKind != model.AgentProvisionerDocker && !r.suspendExternal {
			continue
		}

		var suspendErr error
		if r.suspendEnvFn != nil {
			suspendErr = r.suspendEnvFn(rctx, env)
		} else {
			_, suspendErr = r.suspendFn(rctx, env.OwnerUserId, false)
		}

		var nf *store.ErrNotFound
		if errors.Is(suspendErr, ErrActiveRunsExist) || errors.As(suspendErr, &nf) {
			if r.logger != nil {
				r.logger.Debug("Skipping idle suspend because environment became active or was removed concurrently",
					mlog.String("env_id", env.Id),
					mlog.String("owner_user_id", env.OwnerUserId),
				)
			}
			continue
		}
		if suspendErr != nil {
			if r.logger != nil {
				r.logger.Warn("Failed to auto-suspend idle agent environment",
					mlog.String("env_id", env.Id),
					mlog.String("owner_user_id", env.OwnerUserId),
					mlog.Err(suspendErr),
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
