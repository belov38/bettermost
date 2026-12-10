// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"fmt"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/pluginapi/cluster"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	// staleOwnerFloor is the minimum cross-pod staleness before another node's environment is
	// reclaimed. It guards against reclaiming a live runner when RunnerHeartbeatTimeoutSeconds
	// is configured below runner heartbeat cadence (25 s) plus disconnect grace (15 s).
	staleOwnerFloor = 90 * time.Second
	// staleOwnerMinInterval is the shortest period of the periodic stale-owner sweep.
	staleOwnerMinInterval = 15 * time.Second
	// staleOwnerSweepBatch bounds how many environments one list call returns.
	staleOwnerSweepBatch = 100
	// staleOwnerSweepMutexKey is the cluster.Mutex key that lets at most one pod run the
	// periodic sweep at a time.
	staleOwnerSweepMutexKey = "agent_stale_owner_sweep"
)

// staleOwnerThreshold is how long another node's environment must have been inactive
// (GREATEST(lastheartbeatat, updateat)) before any pod reclaims it.
func (o *Orchestrator) staleOwnerThreshold() time.Duration {
	return max(time.Duration(o.heartbeatTimeoutSeconds())*time.Second, staleOwnerFloor)
}

// staleOwnerSweepInterval is the period of the background sweep: a third of the threshold,
// never below staleOwnerMinInterval. Tests override it with staleSweepInterval.
func (o *Orchestrator) staleOwnerSweepInterval() time.Duration {
	if o.staleSweepInterval > 0 {
		return o.staleSweepInterval
	}
	return max(o.staleOwnerThreshold()/3, staleOwnerMinInterval)
}

func (o *Orchestrator) isClosed() bool {
	o.mu.Lock()
	closed := o.closed
	o.mu.Unlock()
	return closed
}

// sweepStaleOwners reclaims environments owned by any node other than excludeNodeID (including
// legacy "local" rows and dead pods) whose heartbeat is older than staleOwnerThreshold. Each
// reclaim is one row-locked store transaction that re-checks the fence, so a concurrent runner
// reconnect on another pod is never touched. A per-environment miss (Reclaimed=false) or error
// is logged and the sweep continues with the remaining environments.
func (o *Orchestrator) sweepStaleOwners(rctx request.CTX, excludeNodeID string) (int, error) {
	if !o.isEnabled() || o.isClosed() {
		return 0, nil
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	// Repair any orphaned runs whose terminal response-post persistence failed before an earlier
	// pod restart so response posts never stay stuck in an active streaming state across restarts,
	// and reconcile aged unacknowledged detached snapshots against durable finalization (Major #9).
	o.repairPendingOrphanPosts(masterCtx)
	o.reconcileDetachedSnapshots(masterCtx, o.detachedSnapshotMinAge())
	reclaimed := 0
	for {
		if o.isClosed() {
			return reclaimed, nil
		}
		now := model.GetMillis()
		staleBefore := now - o.staleOwnerThreshold().Milliseconds()
		envs, err := o.store.ListStaleOwnedEnvironments(masterCtx, excludeNodeID, staleBefore, staleOwnerSweepBatch)
		if err != nil {
			return reclaimed, fmt.Errorf("stale owner sweep list environments: %w", err)
		}
		batchReclaimed := 0
		for _, env := range envs {
			if o.isClosed() {
				return reclaimed + batchReclaimed, nil
			}
			if o.reclaimStaleEnvironment(masterCtx, env, staleBefore, now) {
				batchReclaimed++
			}
		}
		reclaimed += batchReclaimed
		// Fetch another batch only when this one was full and made progress, so environments
		// that cannot be reclaimed right now never make the sweep spin.
		if len(envs) < staleOwnerSweepBatch || batchReclaimed == 0 {
			return reclaimed, nil
		}
	}
}

// reclaimStaleEnvironment reclaims one listed environment and reports whether it committed.
func (o *Orchestrator) reclaimStaleEnvironment(masterCtx request.CTX, env *model.AgentEnvironment, staleBefore, now int64) bool {
	staleNodeID := env.ConnectedNodeId
	var res *model.AgentEnvironmentReclaimResult
	// WithDisconnectedEnv serializes with a runner registering on this pod and skips the env if
	// one is connected here, so a degraded event is never published over a live connection.
	err := o.gateway.WithDisconnectedEnv(env.Id, func() error {
		var rerr error
		res, rerr = o.store.ReclaimStaleEnvironment(masterCtx, env.Id, staleNodeID, staleBefore, now,
			"server_restarted", sanitizeRunErrorMessage("server_restarted"))
		if rerr != nil || res == nil || !res.Reclaimed {
			return rerr
		}
		o.gateway.publishEnvironmentStatusWithRevision(env.OwnerUserId, env.Id, model.AgentEnvStatusDegraded, 0, nil, "", res.StatusRevision)
		o.MarkEnvironmentReset(env.Id, HandoffTriggerEnvironmentReset)
		// Do NOT call o.providerAuth.invalidateEnv here (S25c): it is DB-backed and fenced on THIS
		// pod's node ID, so it does nothing for the stale node (the reclaim transaction already
		// invalidated that node's attempts) and could expire attempts of a runner that has just
		// reconnected to this pod.
		return nil
	})
	if err != nil {
		o.host.Logger().Warn("Agent harness stale owner reclaim failed",
			mlog.String("env_id", env.Id),
			mlog.String("stale_node_id", staleNodeID),
			mlog.Err(err),
		)
		return false
	}
	if res == nil || !res.Reclaimed {
		return false
	}
	o.host.Logger().Info("Agent harness reclaimed environment from stale node",
		mlog.String("env_id", env.Id),
		mlog.String("stale_node_id", staleNodeID),
		mlog.String("node_id", o.nodeID),
		mlog.Int("interrupted_runs", int(res.InterruptedRuns)),
		mlog.Int("expired_requests", int(res.ExpiredRequests)),
		mlog.Int("invalidated_auth_attempts", int(res.InvalidatedAuthAttempts)),
	)
	return true
}

// startStaleOwnerSweeper starts the periodic stale-owner sweep. It is idempotent, does nothing
// after Shutdown, and is stopped by Shutdown. Each tick is a no-op while the harness is disabled
// and otherwise runs under the cluster mutex (TryLock, skipped while another pod holds it).
func (o *Orchestrator) startStaleOwnerSweeper() {
	o.mu.Lock()
	if o.closed || o.staleSweepStop != nil {
		o.mu.Unlock()
		return
	}
	stop := make(chan struct{})
	done := make(chan struct{})
	sweepCtx, sweepCancel := context.WithCancel(context.Background())
	o.staleSweepStop = stop
	o.staleSweepDone = done
	o.staleSweepCancel = sweepCancel
	o.mu.Unlock()

	var mutex *cluster.Mutex
	if o.sweepMutexAPI != nil {
		m, err := cluster.NewMutex(o.sweepMutexAPI, staleOwnerSweepMutexKey)
		if err != nil {
			o.host.Logger().Error("Failed to create agent stale owner sweep mutex; sweeping without it",
				mlog.String("key", staleOwnerSweepMutexKey), mlog.Err(err))
		} else {
			mutex = m
		}
	}

	interval := o.staleOwnerSweepInterval()
	go func() {
		defer close(done)
		defer sweepCancel()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				o.runPeriodicStaleOwnerSweep(sweepCtx, mutex)
			}
		}
	}()
}

// stopStaleOwnerSweeper cancels any in-flight sweep DB query, stops the periodic sweep, and waits
// for the worker goroutine to exit. Callers must not hold o.mu.
func (o *Orchestrator) stopStaleOwnerSweeper() {
	o.mu.Lock()
	stop, done, cancel := o.staleSweepStop, o.staleSweepDone, o.staleSweepCancel
	o.staleSweepStop, o.staleSweepDone, o.staleSweepCancel = nil, nil, nil
	o.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if stop == nil {
		return
	}
	close(stop)
	<-done
}

func (o *Orchestrator) runPeriodicStaleOwnerSweep(ctx context.Context, mutex *cluster.Mutex) {
	if !o.isEnabled() || o.isClosed() || ctx.Err() != nil {
		return
	}
	// Run pod-local detached-snapshot cache reconciliation on EVERY pod's sweep tick BEFORE
	// attempting to acquire the global cluster sweep mutex so a pod that loses the global lock
	// still reclaims lost-ACK snapshots promptly (Minor #11).
	localCtx := store.RequestContextWithMaster(request.EmptyContext(o.host.Logger()).WithContext(ctx))
	o.reconcileDetachedSnapshots(localCtx, o.detachedSnapshotMinAge())

	if mutex != nil {
		locked, err := mutex.TryLock()
		if err != nil {
			o.host.Logger().Warn("Failed to lock agent stale owner sweep mutex",
				mlog.String("key", staleOwnerSweepMutexKey), mlog.Err(err))
			return
		}
		if !locked {
			return
		}
		defer mutex.Unlock()
	}
	if o.isClosed() || ctx.Err() != nil {
		return
	}
	rctx := request.EmptyContext(o.host.Logger()).WithContext(ctx)
	if _, err := o.sweepStaleOwners(rctx, o.nodeID); err != nil {
		if ctx.Err() != nil {
			return
		}
		o.host.Logger().Warn("Agent harness periodic stale owner sweep failed",
			mlog.String("node_id", o.nodeID), mlog.Err(err))
	}
}
