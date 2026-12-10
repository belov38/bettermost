// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lib/pq"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

const (
	defaultStartupWaitTimeout       = 5 * time.Second
	defaultOutboundQueueSize        = 4096
	defaultOutboundWriteTimeout     = 2 * time.Second
	defaultOutboundWaitTimeout      = 2 * time.Second
	defaultOutboundReliableWait     = 100 * time.Millisecond
	defaultOutboundDrainTimeout     = 500 * time.Millisecond
	defaultFastLaneQueueSize        = 4096
	defaultListenerPingInterval     = 30 * time.Second
	defaultListenerCloseWaitTimeout = 2 * time.Second
	defaultMinReconnectInterval     = 1 * time.Second
	defaultMaxReconnectInterval     = 30 * time.Second
	defaultHeartbeatInterval        = 10 * time.Second
	defaultPeerTTL                  = 30 * time.Second
	defaultLeaderPollInterval       = 5 * time.Second
	defaultRPCLaneConcurrency       = 16
	rpcShutdownWaitTimeout          = 2 * time.Second
	bestEffortDropLogInterval       = 5 * time.Second
	defaultOverflowReadTimeout      = 5 * time.Second
)

var (
	errPayloadTooLarge  = errors.New("cluster payload exceeds maximum allowed size")
	errMasterDBNotReady = errors.New("cluster master database is not initialized")
)

var _ einterfaces.ClusterInterface = (*Cluster)(nil)

type runCtxHolder struct {
	ctx context.Context
}

type outboundItem struct {
	msg  *model.ClusterMessage
	done chan struct{}
}

// Cluster implements einterfaces.ClusterInterface over PostgreSQL LISTEN/NOTIFY
// and the UNLOGGED clusterevents overflow table.
type Cluster struct {
	host Host

	startupWaitTimeout       time.Duration
	outboundQueueSize        int
	maxPayloadBytes          int
	cleanupInterval          time.Duration
	eventTTL                 time.Duration
	heartbeatInterval        time.Duration
	peerTTL                  time.Duration
	leaderPollInterval       time.Duration
	rpcTimeout               time.Duration
	minReconnectInterval     time.Duration
	maxReconnectInterval     time.Duration
	outboundWriteTimeout     time.Duration
	outboundWaitTimeout      time.Duration
	outboundReliableWait     time.Duration
	outboundDrainTimeout     time.Duration
	listenerPingInterval     time.Duration
	listenerCloseWaitTimeout time.Duration

	// Optional hooks used in unit tests to observe/gate outbound writes, listener construction, RPC handling, or leader keepalive.
	outboundSendHook       func(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error
	newListenerFn          func(dsn string, minReconnect, maxReconnect time.Duration, cb pq.EventCallbackType) *pq.Listener
	rpcRequestHook         func(ctx context.Context, env wireEnvelope) bool
	leaderQueryTimeout     time.Duration
	leaderKeepaliveQueryFn func() string

	handlersMu sync.RWMutex
	handlers   map[model.ClusterEvent][]einterfaces.ClusterMessageHandler

	lifecycleMu   sync.Mutex
	started       bool
	startedAtomic atomic.Bool

	connected         atomic.Bool
	subscribed        atomic.Bool
	everConnected     atomic.Bool
	startupTimedOut   atomic.Bool
	lateConnectHealed atomic.Bool

	activeClusterName atomic.Pointer[string]
	activeRunCtx      atomic.Pointer[runCtxHolder]
	activeBroadcastCh string
	activeNodeCh      string

	runCtx        context.Context
	runCancel     context.CancelFunc
	writeCtx      context.Context
	writeCancel   context.CancelFunc
	listener      *pq.Listener
	subscribeDone chan struct{}
	wg            sync.WaitGroup
	rpcWG         *sync.WaitGroup

	sendMu                    sync.RWMutex
	accepting                 atomic.Bool
	acceptStopCh              chan struct{}
	outboundCh                chan outboundItem
	outboundDone              chan struct{}
	invAllWakeCh              chan struct{}
	pendingOutboundInvAll     atomic.Bool
	lastBestEffortDropLog     atomic.Int64
	suppressedBestEffortDrops atomic.Int64

	fastLaneCh  chan wireEnvelope
	cacheHealCh chan struct{}
	helloWakeCh chan struct{}
	rpcSem      chan struct{}

	pendingMu sync.Mutex
	pending   map[string]*pendingRPC

	peersMu  sync.RWMutex
	peers    map[string]peerEntry
	isLeader atomic.Bool

	schemaVersionMu        sync.Mutex
	cachedSchemaVersion    string
	cachedSchemaVersionExp time.Time
}

// New constructs a PostgreSQL-backed ClusterInterface for ps.
// Because initEnterprise runs before ps.Store is constructed, New never touches
// ps.Store or ps.MasterDB().
func New(ps *platform.PlatformService, opts ...Option) *Cluster {
	return NewWithHost(newPlatformHost(ps), opts...)
}

// NewWithHost constructs a Cluster backed by the given Host interface.
func NewWithHost(host Host, opts ...Option) *Cluster {
	c := &Cluster{
		host:                     host,
		startupWaitTimeout:       defaultStartupWaitTimeout,
		outboundQueueSize:        defaultOutboundQueueSize,
		maxPayloadBytes:          defaultMaxPayloadBytes,
		cleanupInterval:          defaultCleanupInterval,
		eventTTL:                 defaultEventTTL,
		heartbeatInterval:        defaultHeartbeatInterval,
		peerTTL:                  defaultPeerTTL,
		leaderPollInterval:       defaultLeaderPollInterval,
		rpcTimeout:               0,
		minReconnectInterval:     defaultMinReconnectInterval,
		maxReconnectInterval:     defaultMaxReconnectInterval,
		outboundWriteTimeout:     defaultOutboundWriteTimeout,
		outboundWaitTimeout:      defaultOutboundWaitTimeout,
		outboundReliableWait:     defaultOutboundReliableWait,
		outboundDrainTimeout:     defaultOutboundDrainTimeout,
		listenerPingInterval:     defaultListenerPingInterval,
		listenerCloseWaitTimeout: defaultListenerCloseWaitTimeout,
		handlers:                 make(map[model.ClusterEvent][]einterfaces.ClusterMessageHandler),
		rpcSem:                   make(chan struct{}, defaultRPCLaneConcurrency),
		pending:                  make(map[string]*pendingRPC),
		peers:                    make(map[string]peerEntry),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(c)
		}
	}
	return c
}

func (c *Cluster) masterDB() *sql.DB {
	if c.host == nil {
		return nil
	}
	return c.host.MasterDB()
}

func (c *Cluster) log() mlog.LoggerIFace {
	if c.host != nil {
		if l := c.host.Log(); l != nil {
			return l
		}
	}
	return nil
}

func (c *Cluster) logDebug(msg string, fields ...mlog.Field) {
	if l := c.log(); l != nil {
		l.Debug(msg, fields...)
	}
}

func (c *Cluster) logInfo(msg string, fields ...mlog.Field) {
	if l := c.log(); l != nil {
		l.Info(msg, fields...)
	}
}

func (c *Cluster) logWarn(msg string, fields ...mlog.Field) {
	if l := c.log(); l != nil {
		l.Warn(msg, fields...)
	}
}

func (c *Cluster) logError(msg string, fields ...mlog.Field) {
	if l := c.log(); l != nil {
		l.Error(msg, fields...)
	}
}

// normalizedClusterName returns the VARCHAR(64)-safe normalized cluster name.
func (c *Cluster) normalizedClusterName() string {
	var raw string
	if c.host != nil {
		if cfg := c.host.Config(); cfg != nil {
			raw = model.SafeDereference(cfg.ClusterSettings.ClusterName)
		}
	}
	return normalizeClusterName(raw)
}

// listenerDSN resolves ClusterSettings.ListenerDataSource with fallback to
// SqlSettings.DataSource. Never log the returned string.
func (c *Cluster) listenerDSN() string {
	if c.host == nil {
		return ""
	}
	cfg := c.host.Config()
	if cfg == nil {
		return ""
	}
	if dsn := strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.ListenerDataSource)); dsn != "" {
		return dsn
	}
	return strings.TrimSpace(model.SafeDereference(cfg.SqlSettings.DataSource))
}

// currentClusterName returns the active cluster name pinned at startup,
// falling back to normalizedClusterName when not started.
func (c *Cluster) currentClusterName() string {
	if ptr := c.activeClusterName.Load(); ptr != nil && *ptr != "" {
		return *ptr
	}
	return c.normalizedClusterName()
}

// currentRunCtx returns the active cluster run context, or context.Background() if not yet started.
func (c *Cluster) currentRunCtx() context.Context {
	if h := c.activeRunCtx.Load(); h != nil && h.ctx != nil {
		return h.ctx
	}
	return context.Background()
}

// broadcastChannel returns the PostgreSQL LISTEN/NOTIFY broadcast channel for this cluster.
func (c *Cluster) broadcastChannel() string {
	return broadcastChannelName(c.currentClusterName())
}

// nodeChannel returns the PostgreSQL LISTEN/NOTIFY per-node channel for nodeID.
func (c *Cluster) nodeChannel(nodeID string) string {
	return nodeChannelName(c.currentClusterName(), nodeID)
}

func (c *Cluster) GetClusterId() string {
	if c.host == nil {
		return ""
	}
	return c.host.NodeID()
}

func (c *Cluster) HealthScore() int {
	if c.startedAtomic.Load() && c.connected.Load() {
		return 0
	}
	return 1
}

func (c *Cluster) RegisterClusterMessageHandler(event model.ClusterEvent, crm einterfaces.ClusterMessageHandler) {
	if crm == nil {
		return
	}
	c.handlersMu.Lock()
	defer c.handlersMu.Unlock()
	c.handlers[event] = append(c.handlers[event], crm)
}

func (c *Cluster) StartInterNodeCommunication() {
	dsn := c.listenerDSN()
	if dsn == "" {
		c.logError("Cannot start cluster inter-node communication: PostgreSQL data source is empty")
		return
	}

	c.lifecycleMu.Lock()
	if c.started {
		c.lifecycleMu.Unlock()
		return
	}

	clusterName := c.normalizedClusterName()
	nodeID := c.GetClusterId()
	broadcastCh := broadcastChannelName(clusterName)
	nodeCh := nodeChannelName(clusterName, nodeID)

	runCtx, runCancel := context.WithCancel(context.Background())
	writeCtx, writeCancel := context.WithCancel(context.Background())

	c.activeClusterName.Store(&clusterName)
	c.activeRunCtx.Store(&runCtxHolder{ctx: runCtx})
	c.activeBroadcastCh = broadcastCh
	c.activeNodeCh = nodeCh
	c.runCtx = runCtx
	c.runCancel = runCancel
	c.writeCtx = writeCtx
	c.writeCancel = writeCancel
	c.rpcWG = &sync.WaitGroup{}

	c.connected.Store(false)
	c.subscribed.Store(false)
	c.everConnected.Store(false)
	c.startupTimedOut.Store(false)
	c.lateConnectHealed.Store(false)
	c.pendingOutboundInvAll.Store(false)
	c.isLeader.Store(false)
	c.clearPeers()

	c.sendMu.Lock()
	c.acceptStopCh = make(chan struct{})
	c.outboundCh = make(chan outboundItem, c.outboundQueueSize)
	c.outboundDone = make(chan struct{})
	c.invAllWakeCh = make(chan struct{}, 1)
	c.accepting.Store(true)
	c.sendMu.Unlock()

	c.fastLaneCh = make(chan wireEnvelope, defaultFastLaneQueueSize)
	c.cacheHealCh = make(chan struct{}, 1)
	cacheHealCh := c.cacheHealCh
	c.helloWakeCh = make(chan struct{}, 1)
	helloWakeCh := c.helloWakeCh

	connectedCh := make(chan struct{})
	var connectedOnce sync.Once
	markConnected := func() {
		connectedOnce.Do(func() {
			close(connectedCh)
		})
	}

	// Mark started before constructing pq.Listener so its background listenerMain
	// goroutine strictly observes startedAtomic == true on an immediate connect callback.
	// lifecycleMu is held, so StopInterNodeCommunication cannot race, and HealthScore
	// stays 1 until ListenerEventConnected stores connected = true.
	c.started = true
	c.startedAtomic.Store(true)

	newListener := c.newListenerFn
	if newListener == nil {
		newListener = pq.NewListener
	}
	listener := newListener(
		dsn,
		c.minReconnectInterval,
		c.maxReconnectInterval,
		func(ev pq.ListenerEventType, err error) {
			c.handleListenerEvent(runCtx, cacheHealCh, helloWakeCh, markConnected, ev, err, dsn)
		},
	)
	c.listener = listener

	// Start cache-healing goroutine (coalesced async InvalidateAllCachesSkipSend).
	c.wg.Add(1)
	go c.cacheHealLoop(runCtx, cacheHealCh)

	// Start single-worker FIFO outbound goroutine.
	outboundCh := c.outboundCh
	outboundDone := c.outboundDone
	invAllWakeCh := c.invAllWakeCh
	c.wg.Add(1)
	go c.outboundWorker(writeCtx, outboundCh, outboundDone, invAllWakeCh, broadcastCh)

	// Start inbound fast-lane worker pool.
	workerCount := max(runtime.NumCPU(), 4)
	fastLaneCh := c.fastLaneCh
	for range workerCount {
		c.wg.Add(1)
		go c.fastLaneWorker(runCtx, fastLaneCh)
	}

	// Start listener notification reader (strictly draining notifyCh; never calls listener.Ping).
	c.wg.Add(1)
	go c.listenerLoop(runCtx, listener, fastLaneCh, cacheHealCh, nodeID)

	// Start separate periodic listener Ping loop so Ping() can never deadlock listenerLoop.
	c.wg.Add(1)
	go c.listenerPingLoop(runCtx, listener, dsn)

	// Start periodic clusterevents TTL cleanup loop.
	c.wg.Add(1)
	go c.cleanupLoop(runCtx)

	// Start presence beacon (hello/ping) and expiry loop.
	c.wg.Add(1)
	go c.presenceLoop(runCtx, helloWakeCh, broadcastCh)

	// Start clusterdiscovery registration and heartbeat loop.
	discoveryReadyCh := make(chan struct{})
	c.wg.Add(1)
	go c.discoveryLoop(runCtx, clusterName, nodeID, discoveryReadyCh)

	// Start dedicated PostgreSQL session advisory-lock loop for soft IsLeader().
	c.wg.Add(1)
	go c.leaderLoop(runCtx, clusterName, dsn)

	// Subscribe asynchronously so pq.Listener.Listen() can never block Server.Start() indefinitely.
	// Tracked via subscribeDone (bounded wait on shutdown) rather than c.wg so a blackholed TCP
	// socket holding pq.Listener's internal mutex cannot wedge c.wg.Wait().
	subscribedCh := make(chan struct{})
	subscribeDone := make(chan struct{})
	c.subscribeDone = subscribeDone
	go func() {
		defer close(subscribeDone)
		if err := listener.Listen(broadcastCh); err != nil {
			if runCtx.Err() == nil {
				c.logError("Failed to listen on cluster broadcast channel",
					mlog.String("channel", broadcastCh),
					mlog.String("error", redactDSN(err.Error(), dsn)),
				)
			}
			return
		}
		if err := listener.Listen(nodeCh); err != nil {
			if runCtx.Err() == nil {
				c.logError("Failed to listen on cluster node channel",
					mlog.String("channel", nodeCh),
					mlog.String("error", redactDSN(err.Error(), dsn)),
				)
			}
			return
		}
		// Wait until handleListenerEvent has observed ListenerEventConnected (or Reconnected)
		// and stored connected=true before closing subscribedCh. lib/pq unblocks Listen()
		// before invoking eventCallback, so waiting here guarantees HealthScore() == 0 once
		// StartInterNodeCommunication() returns cleanly.
		select {
		case <-connectedCh:
		case <-runCtx.Done():
			return
		}
		if runCtx.Err() != nil {
			return
		}
		// Mark subscribed strictly after BOTH broadcastCh and nodeCh LISTEN calls succeed.
		c.subscribed.Store(true)
		// Broadcast hello only after BOTH broadcastCh and nodeCh are subscribed so
		// peers' direct nodeCh ping replies cannot race ahead of LISTEN nodeCh.
		c.scheduleHello(helloWakeCh)
		close(subscribedCh)
		if c.startupTimedOut.Load() && c.lateConnectHealed.CompareAndSwap(false, true) {
			c.scheduleCacheHeal(cacheHealCh, "late_subscribe")
		}
	}()

	startupWait := c.startupWaitTimeout
	c.lifecycleMu.Unlock()

	startupTimer := time.NewTimer(startupWait)
	defer startupTimer.Stop()
	select {
	case <-subscribedCh:
		select {
		case <-discoveryReadyCh:
		case <-runCtx.Done():
		case <-startupTimer.C:
		}
		c.logInfo("Started PostgreSQL cluster inter-node communication",
			mlog.String("cluster_name", clusterName),
			mlog.String("node_id", nodeID),
		)
	case <-runCtx.Done():
	case <-startupTimer.C:
		if runCtx.Err() != nil {
			return
		}
		c.startupTimedOut.Store(true)
		if c.subscribed.Load() && c.lateConnectHealed.CompareAndSwap(false, true) {
			c.scheduleCacheHeal(cacheHealCh, "startup_timeout_boundary")
		}
		c.logError("Timed out waiting for PostgreSQL cluster listener subscription; continuing startup in degraded mode. If PostgreSQL is behind PgBouncer or RDS Proxy in transaction pooling mode, configure ClusterSettings.ListenerDataSource with a direct session-mode primary PostgreSQL DSN.",
			mlog.String("cluster_name", clusterName),
			mlog.Duration("startup_wait_timeout", startupWait),
		)
	}
}

func (c *Cluster) StopInterNodeCommunication() {
	c.lifecycleMu.Lock()
	defer c.lifecycleMu.Unlock()

	if !c.started {
		return
	}
	c.started = false
	c.startedAtomic.Store(false)
	c.connected.Store(false)
	c.subscribed.Store(false)

	broadcastCh := c.activeBroadcastCh

	// 1. Stop accepting new outbound sends and close outboundCh so the worker drains.
	c.accepting.Store(false)
	close(c.acceptStopCh)
	c.sendMu.Lock()
	close(c.outboundCh)
	outboundDone := c.outboundDone
	c.sendMu.Unlock()

	// 2. Give the outbound worker up to outboundDrainTimeout (500ms) to flush queued items.
	drainTimer := time.NewTimer(c.outboundDrainTimeout)
	select {
	case <-outboundDone:
		drainTimer.Stop()
	case <-drainTimer.C:
		c.writeCancel()
		<-outboundDone
	}
	c.writeCancel()

	// 3. Cancel listener/presence/discovery/leader/cleanup/fast-lane/cache-heal loops and
	//    close pq.Listener with a bounded wait so a blackholed TCP socket holding pq.Listener's
	//    internal lock cannot wedge shutdown indefinitely.
	c.runCancel()
	listener := c.listener
	c.listener = nil
	subscribeDone := c.subscribeDone
	c.subscribeDone = nil

	var closeDone chan struct{}
	if listener != nil {
		closeDone = make(chan struct{})
		go func() {
			_ = listener.Close()
			close(closeDone)
		}()
	}

	if closeDone != nil || subscribeDone != nil {
		closeWait := c.listenerCloseWaitTimeout
		if closeWait <= 0 {
			closeWait = defaultListenerCloseWaitTimeout
		}
		closeTimer := time.NewTimer(closeWait)
		waitListenerShutdown := func() {
			defer closeTimer.Stop()
			for closeDone != nil || subscribeDone != nil {
				select {
				case <-closeDone:
					closeDone = nil
				case <-subscribeDone:
					subscribeDone = nil
				case <-closeTimer.C:
					c.logWarn("Timed out waiting for PostgreSQL cluster listener shutdown",
						mlog.Duration("timeout", closeWait),
						mlog.Bool("close_pending", closeDone != nil),
						mlog.Bool("subscribe_pending", subscribeDone != nil),
					)
					return
				}
			}
		}
		waitListenerShutdown()
	}

	// 4. Wait for all background goroutines (including presenceLoop, fastLaneWorker,
	//    leader unlock, and discovery row delete) to exit cleanly so no hello/ping
	//    beacon can be emitted concurrently with or after bye.
	c.wg.Wait()

	// 4b. Bounded wait for any in-flight RPC handler goroutines (listenerLoop has already
	//     exited so no new RPC goroutines can be added to rpcWG).
	if rpcWG := c.rpcWG; rpcWG != nil {
		rpcDone := make(chan struct{})
		go func() {
			rpcWG.Wait()
			close(rpcDone)
		}()
		rpcTimer := time.NewTimer(rpcShutdownWaitTimeout)
		select {
		case <-rpcDone:
			rpcTimer.Stop()
		case <-rpcTimer.C:
			c.logWarn("Timed out waiting for in-flight cluster RPC handlers during shutdown")
		}
	}

	// 5. Best-effort broadcast bye as the strictly final presence beacon so live peers
	//    evict this node immediately without any racing hello/ping re-adding it.
	c.sendBye(broadcastCh)
	c.clearPeers()
}

func (c *Cluster) Shutdown() {
	c.StopInterNodeCommunication()
}

func (c *Cluster) NotifyMsg(_ []byte) {
	// No-op: legacy memberlist hook, unused by pgcluster.
}

func (c *Cluster) SendClusterMessage(msg *model.ClusterMessage) {
	if msg == nil {
		return
	}

	c.sendMu.RLock()
	if !c.accepting.Load() {
		c.sendMu.RUnlock()
		return
	}
	ch := c.outboundCh
	stopAccept := c.acceptStopCh
	outboundDone := c.outboundDone

	var done chan struct{}
	if msg.WaitForAllToSend {
		done = make(chan struct{})
	}
	item := outboundItem{msg: msg, done: done}

	// Fast non-blocking enqueue.
	select {
	case ch <- item:
		c.sendMu.RUnlock()
		c.waitForOutboundDone(msg, done, outboundDone)
		return
	default:
	}

	// Queue is full: best-effort drops immediately; reliable waits briefly then schedules coalesced InvalidateAllCaches.
	if msg.SendType == model.ClusterSendBestEffort && !msg.WaitForAllToSend {
		c.sendMu.RUnlock()
		c.logBestEffortDrop(msg)
		return
	}

	timer := time.NewTimer(c.outboundReliableWait)
	defer timer.Stop()

	select {
	case ch <- item:
		c.sendMu.RUnlock()
		c.waitForOutboundDone(msg, done, outboundDone)
	case <-stopAccept:
		c.sendMu.RUnlock()
	case <-timer.C:
		c.pendingOutboundInvAll.Store(true)
		select {
		case c.invAllWakeCh <- struct{}{}:
		default:
		}
		c.sendMu.RUnlock()
		c.logWarn("Cluster outbound queue saturated; dropped reliable message and scheduled coalesced InvalidateAllCaches",
			msg.LogFields()...,
		)
	}
}

func (c *Cluster) waitForOutboundDone(msg *model.ClusterMessage, done <-chan struct{}, outboundDone <-chan struct{}) {
	if done == nil {
		return
	}
	waitTimer := time.NewTimer(c.outboundWaitTimeout)
	defer waitTimer.Stop()
	select {
	case <-done:
	case <-outboundDone:
	case <-waitTimer.C:
		c.logWarn("Timed out waiting for outbound cluster message write", msg.LogFields()...)
	}
}

func (c *Cluster) logBestEffortDrop(msg *model.ClusterMessage) {
	now := time.Now().UnixNano()
	last := c.lastBestEffortDropLog.Load()
	if now-last < int64(bestEffortDropLogInterval) {
		c.suppressedBestEffortDrops.Add(1)
		return
	}
	if !c.lastBestEffortDropLog.CompareAndSwap(last, now) {
		c.suppressedBestEffortDrops.Add(1)
		return
	}
	suppressed := c.suppressedBestEffortDrops.Swap(0)
	fields := append(msg.LogFields(), mlog.Int("suppressed_drops", int(suppressed)))
	c.logWarn("Cluster outbound queue full; dropping best-effort message", fields...)
}

func (c *Cluster) outboundWorker(
	writeCtx context.Context,
	outboundCh <-chan outboundItem,
	outboundDone chan struct{},
	invAllWakeCh <-chan struct{},
	broadcastCh string,
) {
	defer c.wg.Done()
	defer close(outboundDone)

	flushPendingInvAll := func() {
		if writeCtx.Err() != nil {
			return
		}
		if c.pendingOutboundInvAll.Swap(false) {
			c.sendOutboundMessage(writeCtx, broadcastCh, &model.ClusterMessage{
				Event:    model.ClusterEventInvalidateAllCaches,
				SendType: model.ClusterSendReliable,
			})
		}
	}

	for {
		// Prioritize draining FIFO items in strict enqueue order.
		select {
		case item, ok := <-outboundCh:
			if !ok {
				flushPendingInvAll()
				return
			}
			c.processOutboundItem(writeCtx, broadcastCh, item)
			if len(outboundCh) == 0 {
				flushPendingInvAll()
			}
			continue
		default:
		}

		flushPendingInvAll()

		select {
		case item, ok := <-outboundCh:
			if !ok {
				flushPendingInvAll()
				return
			}
			c.processOutboundItem(writeCtx, broadcastCh, item)
			if len(outboundCh) == 0 {
				flushPendingInvAll()
			}
		case <-invAllWakeCh:
			flushPendingInvAll()
		}
	}
}

func (c *Cluster) processOutboundItem(writeCtx context.Context, broadcastCh string, item outboundItem) {
	defer func() {
		if item.done != nil {
			close(item.done)
		}
	}()
	if writeCtx.Err() != nil {
		return
	}
	c.sendOutboundMessage(writeCtx, broadcastCh, item.msg)
}

func (c *Cluster) sendOutboundMessage(writeCtx context.Context, broadcastCh string, msg *model.ClusterMessage) {
	env := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindMessage,
		SourceID: c.GetClusterId(),
		Event:    msg.Event,
		Props:    msg.Props,
		Data:     msg.Data,
	}

	ctx, cancel := context.WithTimeout(writeCtx, c.outboundWriteTimeout)
	defer cancel()

	var err error
	if c.outboundSendHook != nil {
		err = c.outboundSendHook(ctx, broadcastCh, env, nil)
	} else {
		err = c.sendEnvelope(ctx, broadcastCh, env, nil)
	}
	if err != nil && !errors.Is(err, errPayloadTooLarge) {
		c.logWarn("Failed to send cluster broadcast message",
			append(msg.LogFields(), mlog.Err(err))...,
		)
	}
}

// sendEnvelope writes env to channel via inline pg_notify when the final
// marshaled JSON envelope is <= maxInlineNotifyBytes, or via the UNLOGGED
// clusterevents overflow table + compact ref pg_notify when larger.
func (c *Cluster) sendEnvelope(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error {
	if env == nil {
		return nil
	}
	if env.Version == 0 {
		env.Version = wireVersion
	}

	// Early fast-reject before marshaling oversized buffers.
	if len(overflowPayload) > c.maxPayloadBytes || len(env.Data) > c.maxPayloadBytes {
		c.logWarn("Rejected oversized cluster payload",
			mlog.String("kind", env.Kind),
			mlog.String("event", string(env.Event)),
			mlog.Int("data_len", max(len(overflowPayload), len(env.Data))),
			mlog.Int("max_payload_bytes", c.maxPayloadBytes),
		)
		return fmt.Errorf("%w: size exceeds limit %d", errPayloadTooLarge, c.maxPayloadBytes)
	}

	db := c.masterDB()
	if db == nil {
		return errMasterDBNotReady
	}

	// Inline fast path: only when no explicit overflowPayload was supplied.
	// Base64 expands bytes by 4/3, so if len(env.Data) > maxInlineNotifyBytes
	// the marshaled envelope is strictly > maxInlineNotifyBytes and we can skip the wasted marshal.
	if len(overflowPayload) == 0 && len(env.Data) <= maxInlineNotifyBytes {
		encoded, err := encodeWireEnvelope(env)
		if err != nil {
			return fmt.Errorf("failed to marshal cluster envelope: %w", err)
		}
		if len(encoded) <= maxInlineNotifyBytes {
			if _, err := db.ExecContext(ctx, "SELECT pg_notify($1, $2)", channel, string(encoded)); err != nil {
				return fmt.Errorf("pg_notify inline failed: %w", err)
			}
			return nil
		}
	}

	// Overflow path: serialize full payload and enforce maxPayloadBytes cap before DB insert.
	payload := overflowPayload
	if payload == nil {
		if env.Kind == kindMessage {
			var err error
			payload, err = encodeStoredClusterMessage(&storedClusterMessage{
				Event: env.Event,
				Props: env.Props,
				Data:  env.Data,
			})
			if err != nil {
				return fmt.Errorf("failed to marshal overflow cluster message: %w", err)
			}
		} else {
			payload = env.Data
		}
	}

	if len(payload) > c.maxPayloadBytes {
		c.logWarn("Rejected oversized serialized cluster payload",
			mlog.String("kind", env.Kind),
			mlog.String("event", string(env.Event)),
			mlog.Int("payload_len", len(payload)),
			mlog.Int("max_payload_bytes", c.maxPayloadBytes),
		)
		return fmt.Errorf("%w: %d > %d", errPayloadTooLarge, len(payload), c.maxPayloadBytes)
	}

	refID := model.NewId()
	clusterName := c.currentClusterName()

	_, err := db.ExecContext(
		ctx,
		`INSERT INTO clusterevents (id, clustername, sourceid, payload, createat) VALUES ($1, $2, $3, $4, $5)`,
		refID, clusterName, env.SourceID, payload, model.GetMillis(),
	)
	if err != nil {
		return fmt.Errorf("failed to insert cluster overflow event: %w", err)
	}

	var refEnv wireEnvelope
	if env.Kind == kindMessage {
		refEnv = wireEnvelope{
			Version:  wireVersion,
			Kind:     kindRef,
			SourceID: env.SourceID,
			RefID:    refID,
		}
	} else {
		refEnv = wireEnvelope{
			Version:  wireVersion,
			Kind:     env.Kind,
			SourceID: env.SourceID,
			ReqID:    env.ReqID,
			Op:       env.Op,
			Err:      env.Err,
			RefID:    refID,
			Overflow: true,
		}
	}

	refEncoded, err := encodeWireEnvelope(&refEnv)
	if err != nil {
		return fmt.Errorf("failed to marshal cluster ref envelope: %w", err)
	}

	if _, err := db.ExecContext(ctx, "SELECT pg_notify($1, $2)", channel, string(refEncoded)); err != nil {
		return fmt.Errorf("pg_notify ref failed: %w", err)
	}
	return nil
}

func (c *Cluster) fetchOverflowPayload(ctx context.Context, refID string) ([]byte, error) {
	db := c.masterDB()
	if db == nil {
		return nil, errMasterDBNotReady
	}
	var payload []byte
	err := db.QueryRowContext(ctx, "SELECT payload FROM clusterevents WHERE id = $1", refID).Scan(&payload)
	if err != nil {
		return nil, err
	}
	return payload, nil
}

func (c *Cluster) deleteOverflowPayload(ctx context.Context, refID string) {
	db := c.masterDB()
	if db == nil || refID == "" {
		return
	}
	_, _ = db.ExecContext(ctx, "DELETE FROM clusterevents WHERE id = $1", refID)
}

func (c *Cluster) handleListenerEvent(
	runCtx context.Context,
	cacheHealCh chan<- struct{},
	helloWakeCh chan<- struct{},
	markConnected func(),
	ev pq.ListenerEventType,
	err error,
	rawDSN string,
) {
	if runCtx.Err() != nil || !c.startedAtomic.Load() {
		return
	}
	switch ev {
	case pq.ListenerEventConnected:
		c.connected.Store(true)
		c.everConnected.Store(true)
		if markConnected != nil {
			markConnected()
		}
		if c.startupTimedOut.Load() && c.subscribed.Load() && c.lateConnectHealed.CompareAndSwap(false, true) {
			c.scheduleCacheHeal(cacheHealCh, "late_connect")
		}
	case pq.ListenerEventDisconnected:
		c.connected.Store(false)
		if err != nil {
			c.logWarn("Cluster PostgreSQL listener disconnected",
				mlog.String("error", redactDSN(err.Error(), rawDSN)),
			)
		}
	case pq.ListenerEventConnectionAttemptFailed:
		c.connected.Store(false)
		if err != nil {
			c.logWarn("Cluster PostgreSQL listener connection attempt failed",
				mlog.String("error", redactDSN(err.Error(), rawDSN)),
			)
		}
	case pq.ListenerEventReconnected:
		c.connected.Store(true)
		c.everConnected.Store(true)
		if markConnected != nil {
			markConnected()
		}
		c.scheduleCacheHeal(cacheHealCh, "reconnected")
		c.scheduleHello(helloWakeCh)
	}
}

func (c *Cluster) scheduleCacheHeal(ch chan<- struct{}, reason string) {
	if ch == nil {
		return
	}
	c.logDebug("Scheduling local cache heal after cluster event", mlog.String("reason", reason))
	select {
	case ch <- struct{}{}:
	default:
		// Already pending; coalesced.
	}
}

func (c *Cluster) cacheHealLoop(ctx context.Context, ch <-chan struct{}) {
	defer c.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ch:
			if ctx.Err() != nil {
				return
			}
			c.logInfo("Invalidating all local caches after cluster listener recovery")
			if appErr := c.host.InvalidateAllCachesSkipSend(); appErr != nil {
				c.logWarn("Failed to invalidate local caches during cluster recovery", mlog.Err(appErr))
			}
		}
	}
}

func (c *Cluster) listenerLoop(
	ctx context.Context,
	listener *pq.Listener,
	fastLaneCh chan<- wireEnvelope,
	cacheHealCh chan<- struct{},
	selfNodeID string,
) {
	defer c.wg.Done()

	notifyCh := listener.NotificationChannel()
	for {
		select {
		case <-ctx.Done():
			return
		case n, ok := <-notifyCh:
			if !ok {
				return
			}
			if n == nil {
				// lib/pq emits a nil notification after ListenerEventReconnected.
				continue
			}
			c.routeNotification(ctx, n, fastLaneCh, cacheHealCh, selfNodeID)
		}
	}
}

func (c *Cluster) listenerPingLoop(
	ctx context.Context,
	listener *pq.Listener,
	rawDSN string,
) {
	defer c.wg.Done()

	pingTicker := time.NewTicker(c.listenerPingInterval)
	defer pingTicker.Stop()

	var pingInFlight atomic.Bool
	for {
		select {
		case <-ctx.Done():
			return
		case <-pingTicker.C:
			if ctx.Err() != nil {
				return
			}
			if !pingInFlight.CompareAndSwap(false, true) {
				continue
			}
			// Run listener.Ping() in a non-wg goroutine so a blackholed TCP socket
			// cannot block c.wg.Wait() during shutdown.
			go func() {
				defer pingInFlight.Store(false)
				if err := listener.Ping(); err != nil && ctx.Err() == nil {
					c.logDebug("Cluster PostgreSQL listener ping failed",
						mlog.String("error", redactDSN(err.Error(), rawDSN)),
					)
				}
			}()
		}
	}
}

func (c *Cluster) routeNotification(
	ctx context.Context,
	n *pq.Notification,
	fastLaneCh chan<- wireEnvelope,
	cacheHealCh chan<- struct{},
	selfNodeID string,
) {
	env, err := decodeWireEnvelope(n.Extra)
	if err != nil {
		c.logWarn("Failed to decode cluster notification payload",
			mlog.String("channel", n.Channel),
			mlog.Err(err),
		)
		return
	}
	if env.Version != wireVersion {
		c.logWarn("Ignoring cluster notification with unsupported wire version",
			mlog.Int("version", env.Version),
			mlog.String("channel", n.Channel),
		)
		return
	}
	if env.SourceID == selfNodeID {
		// Echo suppression: drop self-originated notifications before DB fetch or dispatch.
		return
	}

	switch env.Kind {
	case kindRPCRequest:
		c.dispatchRPCRequest(ctx, *env)
	case kindMessage, kindRef, kindHello, kindPing, kindBye, kindConfig, kindRPCResult:
		select {
		case fastLaneCh <- *env:
		default:
			c.logWarn("Cluster inbound fast-lane queue full; dropping notification",
				mlog.String("kind", env.Kind),
				mlog.String("event", string(env.Event)),
				mlog.String("source_id", env.SourceID),
			)
			if isCacheInvalidationEnvelope(env) {
				c.scheduleCacheHeal(cacheHealCh, "inbound_queue_overflow")
			}
		}
	default:
		c.logWarn("Ignoring cluster notification with unknown kind",
			mlog.String("kind", env.Kind),
			mlog.String("source_id", env.SourceID),
		)
	}
}

func (c *Cluster) fastLaneWorker(ctx context.Context, fastLaneCh <-chan wireEnvelope) {
	defer c.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case env := <-fastLaneCh:
			if ctx.Err() != nil {
				return
			}
			c.handleFastLaneEnvelope(ctx, env)
		}
	}
}

func (c *Cluster) handleFastLaneEnvelope(ctx context.Context, env wireEnvelope) {
	switch env.Kind {
	case kindMessage:
		c.dispatchClusterMessage(&model.ClusterMessage{
			Event: env.Event,
			Props: env.Props,
			Data:  env.Data,
		})
	case kindRef:
		readCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
		payload, err := c.fetchOverflowPayload(readCtx, env.RefID)
		cancel()
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				c.logWarn("Cluster overflow event row missing; skipping",
					mlog.String("ref_id", env.RefID),
					mlog.String("source_id", env.SourceID),
				)
			} else if ctx.Err() == nil {
				c.logWarn("Failed to fetch cluster overflow event payload",
					mlog.String("ref_id", env.RefID),
					mlog.String("source_id", env.SourceID),
					mlog.Err(err),
				)
			}
			return
		}
		msg, err := decodeStoredClusterMessage(payload)
		if err != nil {
			c.logWarn("Failed to decode cluster overflow event payload",
				mlog.String("ref_id", env.RefID),
				mlog.String("source_id", env.SourceID),
				mlog.Err(err),
			)
			return
		}
		c.dispatchClusterMessage(msg)
	case kindHello, kindPing, kindBye:
		c.handlePresenceEnvelope(ctx, env)
	case kindConfig:
		c.handleConfigReload()
	case kindRPCResult:
		c.handleRPCResponse(ctx, env)
	}
}

func (c *Cluster) dispatchClusterMessage(msg *model.ClusterMessage) {
	c.handlersMu.RLock()
	registered := c.handlers[msg.Event]
	if len(registered) == 0 {
		c.handlersMu.RUnlock()
		return
	}
	snapshot := make([]einterfaces.ClusterMessageHandler, len(registered))
	copy(snapshot, registered)
	c.handlersMu.RUnlock()

	for _, handler := range snapshot {
		handler(msg)
	}
}

func (c *Cluster) cleanupLoop(ctx context.Context) {
	defer c.wg.Done()

	ticker := time.NewTicker(c.cleanupInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cleanupCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
			_, err := c.cleanupExpiredEvents(cleanupCtx)
			cancel()
			if err != nil && ctx.Err() == nil && !errors.Is(err, errMasterDBNotReady) {
				c.logWarn("Failed to clean up expired clusterevents rows", mlog.Err(err))
			}
		}
	}
}

func (c *Cluster) cleanupExpiredEvents(ctx context.Context) (int64, error) {
	db := c.masterDB()
	if db == nil {
		return 0, errMasterDBNotReady
	}
	cutoff := model.GetMillis() - c.eventTTL.Milliseconds()
	res, err := db.ExecContext(ctx, `
		DELETE FROM clusterevents
		WHERE id IN (
			SELECT id FROM clusterevents
			WHERE createat < $1
			ORDER BY createat
			LIMIT $2
			FOR UPDATE SKIP LOCKED
		)
	`, cutoff, cleanupBatchLimit)
	if err != nil {
		return 0, err
	}
	rows, _ := res.RowsAffected()
	return rows, nil
}
