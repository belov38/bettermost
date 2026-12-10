// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"hash/fnv"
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
	defaultInvAllRetryInterval      = 1 * time.Second
	defaultFastLaneShardQueueSize   = 1024
	defaultListenerPingInterval     = 30 * time.Second
	defaultListenerCloseWaitTimeout = 2 * time.Second
	defaultMinReconnectInterval     = 1 * time.Second
	defaultMaxReconnectInterval     = 30 * time.Second
	defaultHeartbeatInterval        = 10 * time.Second
	defaultPeerTTL                  = 30 * time.Second
	defaultLeaderPollInterval       = 5 * time.Second
	defaultRPCLaneConcurrency       = 16
	defaultRPCReplyConcurrency      = 16
	bestEffortDropLogInterval       = 5 * time.Second
	defaultOverflowReadTimeout      = 5 * time.Second
	rpcOverflowDeleteTimeout        = 2 * time.Second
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
	invAllRetryInterval      time.Duration
	listenerPingInterval     time.Duration
	listenerCloseWaitTimeout time.Duration

	// Optional hooks/knobs used in unit tests to observe/gate outbound writes, listener construction, RPC handling, cleanup, or leader keepalive.
	outboundSendHook       func(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error
	overflowDeleteHook     func(ctx context.Context, refID string)
	overflowFetchHook      func(ctx context.Context, refID string)
	newListenerFn          func(dsn string, minReconnect, maxReconnect time.Duration, cb pq.EventCallbackType) *pq.Listener
	rpcRequestHook         func(ctx context.Context, env wireEnvelope) bool
	leaderQueryTimeout     time.Duration
	leaderKeepaliveQueryFn func() string
	cleanupBatchSize       int
	cleanupMaxBatches      int
	cleanupSweepBudget     time.Duration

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

	activeClusterName     atomic.Pointer[string]
	activeFullClusterName atomic.Pointer[string]
	activeRunCtx          atomic.Pointer[runCtxHolder]
	activeBroadcastCh     string
	activeNodeCh          string

	runCtx           context.Context
	runCancel        context.CancelFunc
	writeCtx         context.Context
	writeCancel      context.CancelFunc
	listener         *pq.Listener
	subscribeDone    chan struct{}
	leaderDone       chan struct{}
	configReloadCh   atomic.Pointer[chan struct{}]
	configReloadDone chan struct{}
	cacheHealDone    chan struct{}
	wg               sync.WaitGroup
	rpcWG            *sync.WaitGroup
	p2pWG            *sync.WaitGroup

	sendMu                      sync.RWMutex
	accepting                   atomic.Bool
	acceptStopCh                chan struct{}
	outboundCh                  chan outboundItem
	outboundDone                chan struct{}
	invAllWakeCh                chan struct{}
	pendingOutboundInvAll       atomic.Bool
	pendingOutboundConfigReload atomic.Bool
	lastBestEffortDropLog       atomic.Int64
	suppressedBestEffortDrops   atomic.Int64

	fastLaneQueues []chan *wireEnvelope
	p2pQueues      []chan *wireEnvelope
	agentP2PQueues []chan *wireEnvelope
	cacheHealCh    chan struct{}
	helloWakeCh    chan struct{}
	rpcSem         chan struct{}
	rpcReplySem    chan struct{}
	p2pCleanupSem  chan struct{}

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
		invAllRetryInterval:      defaultInvAllRetryInterval,
		listenerPingInterval:     defaultListenerPingInterval,
		listenerCloseWaitTimeout: defaultListenerCloseWaitTimeout,
		handlers:                 make(map[model.ClusterEvent][]einterfaces.ClusterMessageHandler),
		rpcSem:                   make(chan struct{}, defaultRPCLaneConcurrency),
		rpcReplySem:              make(chan struct{}, defaultRPCReplyConcurrency),
		p2pCleanupSem:            make(chan struct{}, defaultRPCReplyConcurrency),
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

// rawConfiguredClusterName returns the trimmed, untruncated cluster name
// (defaulting empty to "default") used for hashed channels, advisory lock keys,
// and domain-separated key derivation.
func (c *Cluster) rawConfiguredClusterName() string {
	var raw string
	if c.host != nil {
		if cfg := c.host.Config(); cfg != nil {
			raw = model.SafeDereference(cfg.ClusterSettings.ClusterName)
		}
	}
	return rawClusterName(raw)
}

// normalizedClusterName returns the VARCHAR(64)-safe normalized cluster name
// for DB columns (clusterevents.clustername, clusterdiscovery.clustername).
func (c *Cluster) normalizedClusterName() string {
	return normalizeClusterName(c.rawConfiguredClusterName())
}

// listenerDSN resolves ClusterSettings.ListenerDataSource with fallback to
// SqlSettings.DataSource, preserving raw DSN text verbatim. Never log the returned string.
func (c *Cluster) listenerDSN() string {
	if c.host == nil {
		return ""
	}
	cfg := c.host.Config()
	if cfg == nil {
		return ""
	}
	if override := model.SafeDereference(cfg.ClusterSettings.ListenerDataSource); strings.TrimSpace(override) != "" {
		return override
	}
	if ds := model.SafeDereference(cfg.SqlSettings.DataSource); strings.TrimSpace(ds) != "" {
		return ds
	}
	return ""
}

// currentClusterName returns the active DB-safe (<=64 char) cluster name pinned at startup,
// falling back to normalizedClusterName when not started.
func (c *Cluster) currentClusterName() string {
	if ptr := c.activeClusterName.Load(); ptr != nil && *ptr != "" {
		return *ptr
	}
	return c.normalizedClusterName()
}

// currentFullClusterName returns the active untruncated cluster name pinned at startup,
// falling back to rawConfiguredClusterName when not started.
func (c *Cluster) currentFullClusterName() string {
	if ptr := c.activeFullClusterName.Load(); ptr != nil && *ptr != "" {
		return *ptr
	}
	return c.rawConfiguredClusterName()
}

func (c *Cluster) clusterAuthKey() []byte {
	if c.host == nil {
		return nil
	}
	return c.host.ClusterAuthKey()
}

func (c *Cluster) clusterMACKey() []byte {
	return deriveClusterMACKey(c.clusterAuthKey(), c.currentFullClusterName())
}

func (c *Cluster) clusterEncKey() []byte {
	return deriveClusterEncKey(c.clusterAuthKey(), c.currentFullClusterName())
}

func (c *Cluster) clusterP2PEncKey() []byte {
	return deriveClusterP2PEncKey(c.clusterAuthKey(), c.currentFullClusterName())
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
	return broadcastChannelName(c.currentFullClusterName())
}

// nodeChannel returns the PostgreSQL LISTEN/NOTIFY per-node channel for nodeID.
func (c *Cluster) nodeChannel(nodeID string) string {
	return nodeChannelName(c.currentFullClusterName(), nodeID)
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
	c.handlers[event] = append(c.handlers[event], crm)
	c.handlersMu.Unlock()

	if event == agentRunnerCmdEvent && c.startedAtomic.Load() {
		c.lifecycleMu.Lock()
		wake := c.helloWakeCh
		c.lifecycleMu.Unlock()
		c.scheduleHello(wake)
	}
}

func (c *Cluster) hasClusterMessageHandler(event model.ClusterEvent) bool {
	c.handlersMu.RLock()
	n := len(c.handlers[event])
	c.handlersMu.RUnlock()
	return n > 0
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

	fullClusterName := c.rawConfiguredClusterName()
	clusterName := normalizeClusterName(fullClusterName)
	nodeID := c.GetClusterId()
	broadcastCh := broadcastChannelName(fullClusterName)
	nodeCh := nodeChannelName(fullClusterName, nodeID)

	runCtx, runCancel := context.WithCancel(context.Background())
	writeCtx, writeCancel := context.WithCancel(context.Background())

	c.activeClusterName.Store(&clusterName)
	c.activeFullClusterName.Store(&fullClusterName)
	c.activeRunCtx.Store(&runCtxHolder{ctx: runCtx})
	c.activeBroadcastCh = broadcastCh
	c.activeNodeCh = nodeCh
	c.runCtx = runCtx
	c.runCancel = runCancel
	c.writeCtx = writeCtx
	c.writeCancel = writeCancel
	c.rpcWG = &sync.WaitGroup{}
	p2pWG := &sync.WaitGroup{}
	c.p2pWG = p2pWG

	c.connected.Store(false)
	c.subscribed.Store(false)
	c.everConnected.Store(false)
	c.startupTimedOut.Store(false)
	c.lateConnectHealed.Store(false)
	c.pendingOutboundInvAll.Store(false)
	c.pendingOutboundConfigReload.Store(false)
	c.isLeader.Store(false)
	c.clearPeers()

	c.sendMu.Lock()
	c.acceptStopCh = make(chan struct{})
	c.outboundCh = make(chan outboundItem, c.outboundQueueSize)
	c.outboundDone = make(chan struct{})
	c.invAllWakeCh = make(chan struct{}, 1)
	c.accepting.Store(true)
	c.sendMu.Unlock()

	workerCount := max(runtime.NumCPU(), 4)
	fastLaneQueues := make([]chan *wireEnvelope, workerCount)
	p2pQueues := make([]chan *wireEnvelope, workerCount)
	agentP2PQueues := make([]chan *wireEnvelope, workerCount)
	for i := range workerCount {
		fastLaneQueues[i] = make(chan *wireEnvelope, defaultFastLaneShardQueueSize)
		p2pQueues[i] = make(chan *wireEnvelope, defaultFastLaneShardQueueSize)
		agentP2PQueues[i] = make(chan *wireEnvelope, defaultFastLaneShardQueueSize)
	}
	c.fastLaneQueues = fastLaneQueues
	c.p2pQueues = p2pQueues
	c.agentP2PQueues = agentP2PQueues
	c.cacheHealCh = make(chan struct{}, 1)
	cacheHealCh := c.cacheHealCh
	cacheHealDone := make(chan struct{})
	c.cacheHealDone = cacheHealDone
	c.helloWakeCh = make(chan struct{}, 1)
	helloWakeCh := c.helloWakeCh
	configReloadCh := make(chan struct{}, 1)
	configReloadDone := make(chan struct{})
	c.configReloadCh.Store(&configReloadCh)
	c.configReloadDone = configReloadDone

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

	// Start coalesced async config-reload goroutine (bounded shutdown wait via configReloadDone).
	go c.configReloadLoop(runCtx, configReloadCh, configReloadDone)

	// Start cache-healing goroutine (bounded shutdown wait via cacheHealDone so an in-flight
	// hub/license heal right before shutdown cannot stall StopInterNodeCommunication).
	go c.cacheHealLoop(runCtx, cacheHealCh, cacheHealDone)

	// Start single-worker FIFO outbound goroutine.
	outboundCh := c.outboundCh
	outboundDone := c.outboundDone
	invAllWakeCh := c.invAllWakeCh
	c.wg.Add(1)
	go c.outboundWorker(writeCtx, outboundCh, outboundDone, invAllWakeCh, broadcastCh)

	// Start sharded inbound fast-lane workers (1 worker per per-sender FIFO shard queue).
	for _, shardQ := range fastLaneQueues {
		c.wg.Add(1)
		go c.fastLaneWorker(runCtx, shardQ)
	}

	// Start dedicated sharded P2P/plugin workers (1 worker per per-sender FIFO shard queue) so P2P
	// and broadcast plugin events preserve strict per-sender FIFO ordering without blocking cache/WS
	// fast lanes. Tracked on p2pWG (bounded shutdown wait) so a stalled plugin callback cannot wedge Stop.
	for _, p2pQ := range p2pQueues {
		p2pWG.Add(1)
		go c.p2pWorker(runCtx, p2pQ, p2pWG)
	}
	// Keep encrypted agent runner commands/replies on their own sharded lane so a stalled plugin
	// callback on p2pQueues cannot head-of-line block runner RPCs from the same sender.
	for _, agentQ := range agentP2PQueues {
		p2pWG.Add(1)
		go c.p2pWorker(runCtx, agentQ, p2pWG)
	}

	// Start listener notification reader (strictly draining notifyCh; never calls listener.Ping).
	c.wg.Add(1)
	go c.listenerLoop(runCtx, listener, fastLaneQueues, p2pQueues, agentP2PQueues, cacheHealCh, nodeID)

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

	// Start dedicated PostgreSQL session advisory-lock loop for soft IsLeader()
	// (tracked via leaderDone with bounded shutdown wait so a blackholed socket cannot wedge Stop).
	leaderDone := make(chan struct{})
	c.leaderDone = leaderDone
	go c.leaderLoop(runCtx, fullClusterName, dsn, leaderDone)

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

	// 3. Cancel listener/presence/discovery/leader/cleanup/fast-lane/cache-heal/config-reload loops
	//    and close pq.Listener asynchronously so a blackholed socket cannot wedge shutdown.
	c.runCancel()
	listener := c.listener
	c.listener = nil
	subscribeDone := c.subscribeDone
	c.subscribeDone = nil
	leaderDone := c.leaderDone
	c.leaderDone = nil
	configReloadDone := c.configReloadDone
	c.configReloadDone = nil
	c.configReloadCh.Store(nil)
	cacheHealDone := c.cacheHealDone
	c.cacheHealDone = nil

	var closeDone chan struct{}
	if listener != nil {
		closeDone = make(chan struct{})
		go func() {
			_ = listener.Close()
			close(closeDone)
		}()
	}

	// 4. Wait for fast-exiting background goroutines (including presenceLoop, listenerLoop,
	//    fastLaneWorkers, and discovery row delete) to exit cleanly so no hello/ping beacon
	//    or new RPC goroutine can start concurrently with shutdown wait or bye.
	c.wg.Wait()

	// 4b. Wait with a single bounded timeout for all goroutines that may touch sockets or
	//     host callbacks (listener Close/Listen, leader unlock, config reload, in-flight RPCs,
	//     and P2P/plugin event workers).
	var rpcDone chan struct{}
	if rpcWG := c.rpcWG; rpcWG != nil {
		rpcDone = make(chan struct{})
		go func() {
			rpcWG.Wait()
			close(rpcDone)
		}()
	}
	var p2pDone chan struct{}
	if p2pWG := c.p2pWG; p2pWG != nil {
		c.p2pWG = nil
		p2pDone = make(chan struct{})
		go func() {
			p2pWG.Wait()
			close(p2pDone)
		}()
	}

	if closeDone != nil || subscribeDone != nil || leaderDone != nil || configReloadDone != nil || cacheHealDone != nil || rpcDone != nil || p2pDone != nil {
		closeWait := c.listenerCloseWaitTimeout
		if closeWait <= 0 {
			closeWait = defaultListenerCloseWaitTimeout
		}
		closeTimer := time.NewTimer(closeWait)
		waitBoundedShutdown := func() {
			defer closeTimer.Stop()
			for closeDone != nil || subscribeDone != nil || leaderDone != nil || configReloadDone != nil || cacheHealDone != nil || rpcDone != nil || p2pDone != nil {
				select {
				case <-closeDone:
					closeDone = nil
				case <-subscribeDone:
					subscribeDone = nil
				case <-leaderDone:
					leaderDone = nil
				case <-configReloadDone:
					configReloadDone = nil
				case <-cacheHealDone:
					cacheHealDone = nil
				case <-rpcDone:
					rpcDone = nil
				case <-p2pDone:
					p2pDone = nil
				case <-closeTimer.C:
					if closeDone != nil || subscribeDone != nil {
						c.logWarn("Timed out waiting for PostgreSQL cluster listener shutdown",
							mlog.Duration("timeout", closeWait),
							mlog.Bool("close_pending", closeDone != nil),
							mlog.Bool("subscribe_pending", subscribeDone != nil),
							mlog.Bool("leader_pending", leaderDone != nil),
							mlog.Bool("config_reload_pending", configReloadDone != nil),
							mlog.Bool("cache_heal_pending", cacheHealDone != nil),
							mlog.Bool("rpc_pending", rpcDone != nil),
							mlog.Bool("p2p_pending", p2pDone != nil),
						)
					} else {
						c.logWarn("Timed out waiting for PostgreSQL cluster background tasks during shutdown",
							mlog.Duration("timeout", closeWait),
							mlog.Bool("leader_pending", leaderDone != nil),
							mlog.Bool("config_reload_pending", configReloadDone != nil),
							mlog.Bool("cache_heal_pending", cacheHealDone != nil),
							mlog.Bool("rpc_pending", rpcDone != nil),
							mlog.Bool("p2p_pending", p2pDone != nil),
						)
					}
					return
				}
			}
		}
		waitBoundedShutdown()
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
	_ = c.sendClusterMessage(context.Background(), msg, false)
}

// SendClusterMessageContext enqueues msg onto the cluster outbound channel bounded by ctx so
// fenced database critical sections cannot block past their deadline on a saturated cluster queue
// and always receive an error instead of a silent drop when the queue is full (Major #5).
func (c *Cluster) SendClusterMessageContext(ctx context.Context, msg *model.ClusterMessage) error {
	return c.sendClusterMessage(ctx, msg, true)
}

func (c *Cluster) sendClusterMessage(ctx context.Context, msg *model.ClusterMessage, strictContext bool) error {
	if msg == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	c.sendMu.RLock()
	if !c.accepting.Load() {
		c.sendMu.RUnlock()
		return errors.New("cluster transport is not accepting messages")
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
		return c.waitForOutboundDoneContext(ctx, msg, done, outboundDone)
	default:
	}

	// Queue is full: fire-and-forget best-effort SendClusterMessage drops immediately without
	// blocking, whereas strict SendClusterMessageContext waits bounded by ctx and NEVER silently
	// drops returning nil (Major #5).
	if !strictContext && msg.SendType == model.ClusterSendBestEffort && !msg.WaitForAllToSend {
		c.sendMu.RUnlock()
		c.logBestEffortDrop(msg)
		return nil
	}

	timer := time.NewTimer(c.outboundReliableWait)
	defer timer.Stop()

	select {
	case ch <- item:
		c.sendMu.RUnlock()
		return c.waitForOutboundDoneContext(ctx, msg, done, outboundDone)
	case <-ctx.Done():
		c.sendMu.RUnlock()
		return ctx.Err()
	case <-stopAccept:
		c.sendMu.RUnlock()
		return errors.New("cluster transport stopped while enqueueing message")
	case <-timer.C:
		if msg.SendType == model.ClusterSendReliable {
			c.pendingOutboundInvAll.Store(true)
			select {
			case c.invAllWakeCh <- struct{}{}:
			default:
			}
		} else {
			c.logBestEffortDrop(msg)
		}
		c.sendMu.RUnlock()
		c.logWarn("Cluster outbound queue saturated on context-bounded send",
			msg.LogFields()...,
		)
		return errors.New("cluster outbound queue saturated")
	}
}

func (c *Cluster) waitForOutboundDoneContext(ctx context.Context, msg *model.ClusterMessage, done <-chan struct{}, outboundDone <-chan struct{}) error {
	if done == nil {
		return nil
	}
	waitTimer := time.NewTimer(c.outboundWaitTimeout)
	defer waitTimer.Stop()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-outboundDone:
		return errors.New("cluster outbound worker stopped before message write completed")
	case <-waitTimer.C:
		c.logWarn("Timed out waiting for outbound cluster message write", msg.LogFields()...)
		return context.DeadlineExceeded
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

	retryInterval := c.invAllRetryInterval
	if retryInterval <= 0 {
		retryInterval = defaultInvAllRetryInterval
	}

	var retryTimer *time.Timer
	var retryCh <-chan time.Time
	stopRetryTimer := func() {
		if retryTimer != nil {
			if !retryTimer.Stop() {
				select {
				case <-retryTimer.C:
				default:
				}
			}
			retryTimer = nil
			retryCh = nil
		}
	}
	defer stopRetryTimer()

	armRetryTimer := func() {
		if (c.pendingOutboundInvAll.Load() || c.pendingOutboundConfigReload.Load()) && writeCtx.Err() == nil {
			if retryTimer == nil {
				retryTimer = time.NewTimer(retryInterval)
				retryCh = retryTimer.C
			}
		} else {
			stopRetryTimer()
		}
	}

	flushPendingRecovery := func() {
		if writeCtx.Err() != nil {
			return
		}
		if c.pendingOutboundInvAll.Swap(false) {
			err := c.sendOutboundMessage(writeCtx, broadcastCh, &model.ClusterMessage{
				Event:    model.ClusterEventInvalidateAllCaches,
				SendType: model.ClusterSendReliable,
			})
			if err != nil && !errors.Is(err, errPayloadTooLarge) {
				c.pendingOutboundInvAll.Store(true)
			}
		}
		if c.pendingOutboundConfigReload.Swap(false) {
			err := c.sendConfigReloadEnvelope(writeCtx, broadcastCh)
			if err != nil {
				c.pendingOutboundConfigReload.Store(true)
			}
		}
		armRetryTimer()
	}

	handleItem := func(item outboundItem) {
		failed := c.processOutboundItem(writeCtx, broadcastCh, item)
		if failed {
			armRetryTimer()
			return
		}
		if len(outboundCh) == 0 && retryTimer == nil {
			flushPendingRecovery()
		}
	}

	for {
		// Run due recovery writes and unblocked wakeups promptly even when outboundCh stays continuously busy.
		select {
		case <-retryCh:
			retryTimer = nil
			retryCh = nil
			flushPendingRecovery()
		default:
		}
		if retryTimer == nil {
			select {
			case <-invAllWakeCh:
				flushPendingRecovery()
			default:
			}
		}

		// Prioritize draining FIFO items in strict enqueue order.
		select {
		case item, ok := <-outboundCh:
			if !ok {
				flushPendingRecovery()
				return
			}
			handleItem(item)
			continue
		default:
		}

		if retryTimer == nil {
			flushPendingRecovery()
		}

		select {
		case item, ok := <-outboundCh:
			if !ok {
				flushPendingRecovery()
				return
			}
			handleItem(item)
		case <-invAllWakeCh:
			if retryTimer == nil {
				flushPendingRecovery()
			}
		case <-retryCh:
			retryTimer = nil
			retryCh = nil
			flushPendingRecovery()
		}
	}
}

func (c *Cluster) processOutboundItem(writeCtx context.Context, broadcastCh string, item outboundItem) bool {
	defer func() {
		if item.done != nil {
			close(item.done)
		}
	}()
	if writeCtx.Err() != nil {
		return false
	}
	err := c.sendOutboundMessage(writeCtx, broadcastCh, item.msg)
	if err != nil && !errors.Is(err, errPayloadTooLarge) {
		if item.msg.SendType == model.ClusterSendReliable || isCacheInvalidationEvent(item.msg.Event) {
			c.pendingOutboundInvAll.Store(true)
			return true
		}
	}
	return false
}

func (c *Cluster) sendOutboundMessage(writeCtx context.Context, broadcastCh string, msg *model.ClusterMessage) error {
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
	return err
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

	macKey := c.clusterMACKey()
	fullClusterName := c.currentFullClusterName()

	// Inline fast path: only when no explicit overflowPayload was supplied.
	// Base64 expands bytes by 4/3, so if len(env.Data) > maxInlineNotifyBytes
	// the marshaled envelope is strictly > maxInlineNotifyBytes and we can skip the wasted marshal.
	if len(overflowPayload) == 0 && len(env.Data) <= maxInlineNotifyBytes {
		inlineEnv := *env
		if len(macKey) > 0 {
			inlineEnv.MAC = computeEnvelopeMAC(macKey, channel, fullClusterName, &inlineEnv)
		}
		encoded, err := encodeWireEnvelope(&inlineEnv)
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
		// Always tag newly emitted overflow kindRef envelopes with their Event type so receivers
		// route non-plugin overflow events (such as oversized WebSocket publishes) directly onto
		// the fast lane in strict per-sender FIFO order with inline publishes, completely isolated
		// from blocked plugin callbacks.
		refEnv = wireEnvelope{
			Version:  wireVersion,
			Kind:     kindRef,
			SourceID: env.SourceID,
			Event:    env.Event,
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
	if len(macKey) > 0 {
		refEnv.MAC = computeEnvelopeMAC(macKey, channel, fullClusterName, &refEnv)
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
	if c.overflowFetchHook != nil {
		c.overflowFetchHook(ctx, refID)
	}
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
	if c.overflowDeleteHook != nil {
		c.overflowDeleteHook(ctx, refID)
	}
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

func (c *Cluster) triggerConfigReload() {
	if c.host == nil {
		return
	}
	chPtr := c.configReloadCh.Load()
	if chPtr == nil || *chPtr == nil {
		return
	}
	select {
	case *chPtr <- struct{}{}:
	default:
	}
}

func (c *Cluster) configReloadLoop(ctx context.Context, ch <-chan struct{}, done chan struct{}) {
	defer close(done)

	baseBackoff := c.invAllRetryInterval
	if baseBackoff <= 0 {
		baseBackoff = defaultInvAllRetryInterval
	}
	const maxBackoff = 30 * time.Second
	backoff := baseBackoff

	var retryTimer *time.Timer
	var retryCh <-chan time.Time
	stopRetry := func() {
		if retryTimer != nil {
			if !retryTimer.Stop() {
				select {
				case <-retryTimer.C:
				default:
				}
			}
			retryTimer = nil
			retryCh = nil
		}
	}
	defer stopRetry()

	runReload := func() {
		if ctx.Err() != nil || c.host == nil {
			return
		}
		if err := c.host.ReloadConfig(); err != nil {
			if ctx.Err() != nil {
				return
			}
			c.logWarn("Failed to reload configuration after cluster config change signal; scheduling retry", mlog.Err(err), mlog.Duration("retry_in", backoff))
			stopRetry()
			retryTimer = time.NewTimer(backoff)
			retryCh = retryTimer.C
			backoff = min(backoff*2, maxBackoff)
			return
		}
		stopRetry()
		backoff = baseBackoff
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-ch:
			stopRetry()
			backoff = baseBackoff
			runReload()
		case <-retryCh:
			retryTimer = nil
			retryCh = nil
			runReload()
		}
	}
}

func (c *Cluster) cacheHealLoop(ctx context.Context, ch <-chan struct{}, done chan struct{}) {
	defer close(done)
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
			if ctx.Err() == nil {
				c.triggerConfigReload()
			}
		}
	}
}

func fastLaneShardIndex(sourceID string, numShards int) int {
	if numShards <= 1 {
		return 0
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(sourceID))
	return int(h.Sum32() % uint32(numShards))
}

func (c *Cluster) listenerLoop(
	ctx context.Context,
	listener *pq.Listener,
	fastLaneQueues []chan *wireEnvelope,
	p2pQueues []chan *wireEnvelope,
	agentP2PQueues []chan *wireEnvelope,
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
			c.routeNotification(ctx, n, fastLaneQueues, p2pQueues, agentP2PQueues, cacheHealCh, selfNodeID)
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
	fastLaneQueues []chan *wireEnvelope,
	p2pQueues []chan *wireEnvelope,
	agentP2PQueues []chan *wireEnvelope,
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
	if macKey := c.clusterMACKey(); len(macKey) > 0 {
		if !verifyEnvelopeMAC(macKey, n.Channel, c.currentFullClusterName(), env) {
			c.logWarn("Rejected cluster notification with missing or invalid MAC",
				mlog.String("channel", n.Channel),
				mlog.String("kind", env.Kind),
				mlog.String("source_id", env.SourceID),
			)
			return
		}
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
	case kindP2P:
		if c.activeNodeCh == "" || n.Channel != c.activeNodeCh {
			c.logWarn("Rejected point-to-point cluster notification received on non-node channel",
				mlog.String("channel", n.Channel),
				mlog.String("source_id", env.SourceID),
			)
			return
		}
		targetQueues := p2pQueues
		if env.Op == "agent" && len(agentP2PQueues) > 0 {
			targetQueues = agentP2PQueues
		}
		q := targetQueues[fastLaneShardIndex(env.SourceID, len(targetQueues))]
		select {
		case q <- env:
		default:
			c.logWarn("Cluster inbound P2P queue full; dropping P2P notification",
				mlog.String("source_id", env.SourceID),
				mlog.String("op", env.Op),
			)
		}
	case kindRef:
		// Route tagged non-plugin overflow notifications (e.g., oversized WebSocket publish or
		// cache invalidation) directly onto the fast lane so they stay in strict per-sender FIFO
		// order with inline messages and are never blocked by stalled plugin callbacks.
		if env.Event != "" && env.Event != model.ClusterEventPluginEvent {
			q := fastLaneQueues[fastLaneShardIndex(env.SourceID, len(fastLaneQueues))]
			select {
			case q <- env:
			default:
				c.logWarn("Cluster inbound fast-lane queue full; dropping overflow ref notification",
					mlog.String("kind", env.Kind),
					mlog.String("event", string(env.Event)),
					mlog.String("source_id", env.SourceID),
				)
				if isCacheInvalidationEnvelope(env) {
					c.scheduleCacheHeal(cacheHealCh, "inbound_queue_overflow")
				}
			}
			return
		}
		// Tagged plugin overflow goes directly to the bounded per-sender plugin shard worker.
		if env.Event == model.ClusterEventPluginEvent {
			q := p2pQueues[fastLaneShardIndex(env.SourceID, len(p2pQueues))]
			select {
			case q <- env:
			default:
				c.logWarn("Cluster inbound P2P/plugin queue full; dropping overflow plugin ref notification",
					mlog.String("kind", env.Kind),
					mlog.String("event", string(env.Event)),
					mlog.String("source_id", env.SourceID),
				)
			}
			return
		}
		// Untagged legacy Slice 1A kindRef (unknown inner Event until DB fetch):
		// Fetch & classify on fastLaneQueues FIRST (so subsequent inline publishes from the same
		// sender wait in strict FIFO order and blocked plugins never stall legacy overflow publishes),
		// while reserving a synchronized barrier slot on p2pQueues so if the decoded payload turns
		// out to be ClusterEventPluginEvent it executes on the bounded plugin worker strictly BEFORE
		// any subsequent inline plugin event from the same sender.
		slot := &legacyRefSlot{done: make(chan struct{})}
		env.legacySlot = slot
		shardIdx := fastLaneShardIndex(env.SourceID, len(fastLaneQueues))
		p2pIdx := fastLaneShardIndex(env.SourceID, len(p2pQueues))
		select {
		case fastLaneQueues[shardIdx] <- env:
			select {
			case p2pQueues[p2pIdx] <- &wireEnvelope{waitSlot: slot}:
			default:
				c.logWarn("Cluster inbound P2P/plugin queue full; dropping legacy overflow plugin barrier slot",
					mlog.String("ref_id", env.RefID),
					mlog.String("source_id", env.SourceID),
				)
			}
		default:
			close(slot.done)
			c.logWarn("Cluster inbound fast-lane queue full; dropping legacy overflow ref notification",
				mlog.String("ref_id", env.RefID),
				mlog.String("source_id", env.SourceID),
			)
			c.scheduleCacheHeal(cacheHealCh, "inbound_queue_overflow")
		}
	case kindMessage:
		if env.Event == model.ClusterEventPluginEvent {
			// Keep targeted P2P and broadcast plugin events on the same per-sender shard worker
			// so a broadcast plugin event can never overtake an earlier targeted or legacy overflow
			// event, while cache invalidation and WebSocket publish stay on the independent fast lane.
			q := p2pQueues[fastLaneShardIndex(env.SourceID, len(p2pQueues))]
			select {
			case q <- env:
			default:
				c.logWarn("Cluster inbound P2P/plugin queue full; dropping plugin notification",
					mlog.String("kind", env.Kind),
					mlog.String("event", string(env.Event)),
					mlog.String("source_id", env.SourceID),
				)
			}
			return
		}
		q := fastLaneQueues[fastLaneShardIndex(env.SourceID, len(fastLaneQueues))]
		select {
		case q <- env:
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
	case kindHello, kindPing, kindBye, kindConfig, kindRPCResult:
		q := fastLaneQueues[fastLaneShardIndex(env.SourceID, len(fastLaneQueues))]
		select {
		case q <- env:
		default:
			c.logWarn("Cluster inbound fast-lane queue full; dropping notification",
				mlog.String("kind", env.Kind),
				mlog.String("event", string(env.Event)),
				mlog.String("source_id", env.SourceID),
			)
			if isCacheInvalidationEnvelope(env) {
				c.scheduleCacheHeal(cacheHealCh, "inbound_queue_overflow")
			}
			if env.Kind == kindConfig {
				c.triggerConfigReload()
			}
		}
	default:
		c.logWarn("Ignoring cluster notification with unknown kind",
			mlog.String("kind", env.Kind),
			mlog.String("source_id", env.SourceID),
		)
	}
}

func (c *Cluster) p2pWorker(ctx context.Context, p2pCh <-chan *wireEnvelope, wg *sync.WaitGroup) {
	defer wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case env := <-p2pCh:
			if ctx.Err() != nil {
				return
			}
			if env == nil {
				continue
			}
			if env.waitSlot != nil {
				select {
				case <-ctx.Done():
					return
				case <-env.waitSlot.done:
				}
				if ctx.Err() != nil {
					return
				}
				if env.waitSlot.msg != nil {
					c.dispatchClusterMessage(env.waitSlot.msg)
				}
				continue
			}
			if env.Kind == kindP2P {
				c.handleP2PEnvelope(ctx, *env, wg)
			} else {
				c.handleFastLaneEnvelope(ctx, *env)
			}
		}
	}
}

func (c *Cluster) fastLaneWorker(ctx context.Context, fastLaneCh <-chan *wireEnvelope) {
	defer c.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case env := <-fastLaneCh:
			if ctx.Err() != nil {
				return
			}
			if env == nil {
				continue
			}
			if env.legacySlot != nil {
				c.handleLegacyUntaggedRef(ctx, *env)
				continue
			}
			c.handleFastLaneEnvelope(ctx, *env)
		}
	}
}

func (c *Cluster) handleLegacyUntaggedRef(ctx context.Context, env wireEnvelope) {
	slot := env.legacySlot
	readCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
	payload, err := c.fetchOverflowPayload(readCtx, env.RefID)
	cancel()
	if err != nil {
		close(slot.done)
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
		close(slot.done)
		c.logWarn("Failed to decode cluster overflow event payload",
			mlog.String("ref_id", env.RefID),
			mlog.String("source_id", env.SourceID),
			mlog.Err(err),
		)
		return
	}
	if msg.Event == model.ClusterEventPluginEvent {
		// Hand off to p2pWorker in its reserved per-sender FIFO slot (bounded shutdown on p2pWG).
		slot.msg = msg
		close(slot.done)
		return
	}
	// Non-plugin overflow (e.g., WebSocket publish): unblock p2pWorker's slot immediately and
	// dispatch inline on fastLaneWorker strictly before any subsequent inline publish from this sender.
	close(slot.done)
	c.dispatchClusterMessage(msg)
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
	case kindP2P:
		c.handleP2PEnvelope(ctx, env, nil)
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
			budget := c.cleanupSweepBudget
			if budget <= 0 {
				budget = cleanupSweepBudget
			}
			cleanupCtx, cancel := context.WithTimeout(ctx, budget)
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

	batchLimit := c.cleanupBatchSize
	if batchLimit <= 0 {
		batchLimit = cleanupBatchLimit
	}
	maxBatches := c.cleanupMaxBatches
	if maxBatches <= 0 {
		maxBatches = cleanupMaxBatches
	}
	budget := c.cleanupSweepBudget
	if budget <= 0 {
		budget = cleanupSweepBudget
	}

	sweepCtx, sweepCancel := context.WithTimeout(ctx, budget)
	defer sweepCancel()

	cutoff := model.GetMillis() - c.eventTTL.Milliseconds()
	var totalDeleted int64
	var hitCap bool

	for batch := range maxBatches {
		if sweepCtx.Err() != nil {
			hitCap = true
			break
		}
		res, err := db.ExecContext(sweepCtx, `
			DELETE FROM clusterevents
			WHERE id IN (
				SELECT id FROM clusterevents
				WHERE createat < $1
				ORDER BY createat
				LIMIT $2
				FOR UPDATE SKIP LOCKED
			)
		`, cutoff, batchLimit)
		if err != nil {
			if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) && totalDeleted > 0 {
				hitCap = true
				break
			}
			return totalDeleted, err
		}
		rows, _ := res.RowsAffected()
		totalDeleted += rows
		if rows < int64(batchLimit) {
			return totalDeleted, nil
		}
		if batch == maxBatches-1 {
			hitCap = true
		}
	}

	if hitCap && ctx.Err() == nil {
		c.logWarn("Cluster overflow TTL cleanup sweep reached batch or time budget with remaining expired rows",
			mlog.Int("total_deleted", int(totalDeleted)),
			mlog.Int("batch_limit", batchLimit),
			mlog.Int("max_batches", maxBatches),
		)
	}
	return totalDeleted, nil
}
