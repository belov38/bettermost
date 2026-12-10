// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/hashicorp/go-multierror"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/einterfaces"
)

const (
	rpcOpGetWSQueues              = "get_ws_queues"
	rpcOpWebConnCountForUser      = "web_conn_count_for_user"
	rpcOpGetClusterStats          = "get_cluster_stats"
	rpcOpGetPluginStatuses        = "get_plugin_statuses"
	rpcOpCollectHealthDiagnostics = "collect_health_diagnostics"
	rpcOpQueryLogs                = "query_logs"
	rpcOpGenerateSupportPacket    = "generate_support_packet"

	pluginDisabledAppErrorID = "app.plugin.disabled.app_error"

	rpcTimeoutGetWSQueues             = 2 * time.Second
	rpcTimeoutWebConnCount            = 2 * time.Second
	rpcTimeoutGetClusterStats         = 3 * time.Second
	rpcTimeoutGetPluginStatuses       = 3 * time.Second
	rpcTimeoutHealthDiagnostics       = 10 * time.Second
	rpcTimeoutQueryLogs               = 3 * time.Second
	rpcSupportPacketMinTimeout        = 30 * time.Second
	rpcSupportPacketOverhead          = 15 * time.Second
	rpcSupportPacketDefaultCPUProfile = 5 * time.Second

	rpcReplySendTimeout     = 5 * time.Second
	defaultRPCHandlerBudget = 30 * time.Second
	maxWireErrBytes         = 1024
)

type rpcReply struct {
	sourceID string
	data     []byte
	err      string
}

type pendingRPC struct {
	mu       sync.Mutex
	expected map[string]struct{}
	replies  map[string]rpcReply
	closed   bool
	doneCh   chan struct{}
}

func newPendingRPC(peerIDs []string) *pendingRPC {
	expected := make(map[string]struct{}, len(peerIDs))
	for _, id := range peerIDs {
		expected[id] = struct{}{}
	}
	return &pendingRPC{
		expected: expected,
		replies:  make(map[string]rpcReply, len(peerIDs)),
		doneCh:   make(chan struct{}),
	}
}

func (p *pendingRPC) expectsPeer(peerID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	if _, ok := p.expected[peerID]; !ok {
		return false
	}
	if _, dup := p.replies[peerID]; dup {
		return false
	}
	return true
}

func (p *pendingRPC) deliver(reply rpcReply) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	if _, ok := p.expected[reply.sourceID]; !ok {
		return false
	}
	if _, dup := p.replies[reply.sourceID]; dup {
		return false
	}
	p.replies[reply.sourceID] = reply
	if len(p.replies) == len(p.expected) {
		p.closed = true
		close(p.doneCh)
	}
	return true
}

func (c *Cluster) pendingRPCForPeer(reqID, peerID string) *pendingRPC {
	c.pendingMu.Lock()
	pending := c.pending[reqID]
	c.pendingMu.Unlock()
	if pending == nil || !pending.expectsPeer(peerID) {
		return nil
	}
	return pending
}

func (p *pendingRPC) finishAndSnapshot() map[string]rpcReply {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	out := make(map[string]rpcReply, len(p.replies))
	maps.Copy(out, p.replies)
	return out
}

// --- Wire request/response payloads ---

type rpcGetWSQueuesReq struct {
	UserID       string `json:"user_id"`
	ConnectionID string `json:"connection_id"`
	SeqNum       int64  `json:"seq_num"`
}

type rpcGetWSQueuesRes struct {
	Queues *model.WSQueues `json:"queues,omitempty"`
}

type rpcWebConnCountReq struct {
	UserID string `json:"user_id"`
}

type rpcWebConnCountRes struct {
	Count int `json:"count"`
}

type rpcPluginStatusesRes struct {
	Statuses model.PluginStatuses `json:"statuses,omitempty"`
	AppErr   *model.AppError      `json:"app_err,omitempty"`
}

type rpcHealthDiagnosticsReq struct {
	TimeoutMS int64 `json:"timeout_ms,omitempty"`
}

type rpcHealthDiagnosticsRes struct {
	Diagnostics *model.NodeDiagnostics `json:"diagnostics,omitempty"`
}

type rpcQueryLogsReq struct {
	Page      int              `json:"page"`
	PerPage   int              `json:"per_page"`
	LogFilter *model.LogFilter `json:"log_filter,omitempty"`
	TimeoutMS int64            `json:"timeout_ms,omitempty"`
}

type rpcQueryLogsRes struct {
	Hostname string          `json:"hostname"`
	Lines    []string        `json:"lines,omitempty"`
	AppErr   *model.AppError `json:"app_err,omitempty"`
}

type rpcSupportPacketReq struct {
	Options   *model.SupportPacketOptions `json:"options,omitempty"`
	TimeoutMS int64                       `json:"timeout_ms,omitempty"`
}

type rpcSupportPacketRes struct {
	Files []model.FileData `json:"files,omitempty"`
	Err   string           `json:"err,omitempty"`
}

// --- Point-to-point messaging ---

func (c *Cluster) SendClusterMessageToNode(nodeID string, msg *model.ClusterMessage) error {
	return c.SendClusterMessageToNodeContext(c.currentRunCtx(), nodeID, msg)
}

// SendClusterMessageToNodeContext sends msg point-to-point to nodeID while bounding
// both overflow inserts and pg_notify writes by the earlier of caller ctx and
// outboundWriteTimeout (plus cluster shutdown cancellation).
func (c *Cluster) SendClusterMessageToNodeContext(ctx context.Context, nodeID string, msg *model.ClusterMessage) error {
	if msg == nil {
		return errors.New("cluster message is nil")
	}
	nodeID = strings.TrimSpace(nodeID)
	if nodeID == "" {
		return errors.New("target node ID is empty")
	}
	selfID := c.GetClusterId()
	if nodeID == selfID {
		return errors.New("cannot send point-to-point cluster message to self")
	}

	peerLive, peerSupportsP2P := c.peerHasCapability(nodeID, CapP2PEncryption)
	if !peerLive {
		return fmt.Errorf("target cluster peer %q is unknown or expired", nodeID)
	}

	requiresP2PEncryption := msg.Event == agentRunnerCmdEvent || msg.Event == agentRunnerRepEvent
	if requiresP2PEncryption && !peerSupportsP2P {
		return fmt.Errorf("target cluster peer %q does not support encrypted point-to-point delivery", nodeID)
	}

	runCtx := c.currentRunCtx()
	if ctx == nil {
		ctx = runCtx
	}
	sendCtx, cancel := context.WithTimeout(ctx, c.outboundWriteTimeout)
	defer cancel()
	if ctx != runCtx {
		stop := context.AfterFunc(runCtx, cancel)
		defer stop()
	}

	targetCh := c.nodeChannel(nodeID)
	if peerSupportsP2P {
		p2pKey := c.clusterP2PEncKey()
		if len(p2pKey) > 0 {
			plain, err := encodeStoredClusterMessage(&storedClusterMessage{
				Event: msg.Event,
				Props: msg.Props,
				Data:  msg.Data,
			})
			if err != nil {
				return fmt.Errorf("failed to marshal point-to-point cluster message: %w", err)
			}
			const p2pAEADOverhead = 28 // 12-byte GCM nonce + 16-byte tag
			if len(plain)+p2pAEADOverhead > c.maxPayloadBytes {
				return fmt.Errorf("%w: size exceeds limit %d", errPayloadTooLarge, c.maxPayloadBytes)
			}
			msgID := model.NewId()
			ciphertext, err := encryptP2PPayload(p2pKey, c.currentFullClusterName(), targetCh, selfID, msgID, plain)
			if err != nil {
				return fmt.Errorf("failed to encrypt point-to-point cluster message: %w", err)
			}
			env := &wireEnvelope{
				Version:  wireVersion,
				Kind:     kindP2P,
				SourceID: selfID,
				ReqID:    msgID,
				Data:     ciphertext,
			}
			if requiresP2PEncryption {
				// Route encrypted agent runner commands/replies onto an independent lane so a
				// stalled third-party plugin callback never blocks agent runner RPCs.
				env.Op = "agent"
			}
			return c.sendEnvelope(sendCtx, targetCh, env, nil)
		}
		if requiresP2PEncryption {
			return errors.New("cluster P2P encryption key is unavailable")
		}
	}

	// Legacy fallback for non-agent events (e.g. PublishPluginClusterEvent) targeting an older
	// pre-Slice-1B peer during a RollingUpdate, or when no cluster encryption key is configured.
	env := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindMessage,
		SourceID: selfID,
		Event:    msg.Event,
		Props:    msg.Props,
		Data:     msg.Data,
	}
	return c.sendEnvelope(sendCtx, targetCh, env, nil)
}

func (c *Cluster) handleP2PEnvelope(ctx context.Context, env wireEnvelope, workerWG *sync.WaitGroup) {
	p2pKey := c.clusterP2PEncKey()
	if len(p2pKey) == 0 {
		c.logWarn("Dropping encrypted P2P cluster message: encryption key unavailable",
			mlog.String("source_id", env.SourceID),
		)
		return
	}

	if env.ReqID == "" {
		c.logWarn("Dropping encrypted P2P cluster message with missing message ID",
			mlog.String("source_id", env.SourceID),
		)
		return
	}

	// Executes on the dedicated per-sender p2pWorker shard: overflow SELECTs stay off the
	// shared cache/WS fast lane while preserving strict per-sender FIFO ordering across
	// interleaved overflow and inline P2P messages.
	c.processP2PEnvelope(ctx, p2pKey, env, workerWG)
}

func (c *Cluster) processP2PEnvelope(ctx context.Context, p2pKey []byte, env wireEnvelope, workerWG *sync.WaitGroup) {
	ciphertext := env.Data
	fetchedOverflow := false
	if env.Overflow && env.RefID != "" {
		readCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
		payload, err := c.fetchOverflowPayload(readCtx, env.RefID)
		cancel()
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				c.logWarn("Cluster P2P overflow event row missing; skipping",
					mlog.String("ref_id", env.RefID),
					mlog.String("source_id", env.SourceID),
				)
			} else if ctx.Err() == nil {
				c.logWarn("Failed to fetch cluster P2P overflow event payload",
					mlog.String("ref_id", env.RefID),
					mlog.String("source_id", env.SourceID),
					mlog.Err(err),
				)
			}
			return
		}
		ciphertext = payload
		fetchedOverflow = true
	}

	plain, err := decryptP2PPayload(p2pKey, c.currentFullClusterName(), c.activeNodeCh, env.SourceID, env.ReqID, ciphertext)
	if err != nil {
		c.logWarn("Failed to decrypt cluster P2P message payload",
			mlog.String("source_id", env.SourceID),
			mlog.String("ref_id", env.RefID),
			mlog.Err(err),
		)
		return
	}

	msg, err := decodeStoredClusterMessage(plain)
	if err != nil {
		c.logWarn("Failed to decode decrypted cluster P2P message payload",
			mlog.String("source_id", env.SourceID),
			mlog.String("ref_id", env.RefID),
			mlog.Err(err),
		)
		return
	}
	// Dispatch before best-effort async overflow DELETE so cleanup never delays
	// latency-sensitive replies or subsequent P2P messages from this sender.
	c.dispatchClusterMessage(msg)

	if fetchedOverflow && ctx.Err() == nil && c.p2pCleanupSem != nil {
		select {
		case c.p2pCleanupSem <- struct{}{}:
			refID := env.RefID
			// Register cleanup on the parent p2pWorker's WaitGroup (whose count is guaranteed >= 1
			// while this worker is executing) rather than rpcWG, preventing concurrent Add/Wait races.
			if workerWG != nil {
				workerWG.Add(1)
			}
			go func() {
				if workerWG != nil {
					defer workerWG.Done()
				}
				defer func() { <-c.p2pCleanupSem }()
				delCtx, delCancel := context.WithTimeout(ctx, rpcOverflowDeleteTimeout)
				defer delCancel()
				c.deleteOverflowPayload(delCtx, refID)
			}()
		default:
			// Cleanup lane busy; periodic TTL sweep will collect this row.
		}
	}
}

// --- ConfigChanged & loop-free reload ---

func (c *Cluster) sendConfigReloadEnvelope(ctx context.Context, broadcastCh string) error {
	writeCtx, cancel := context.WithTimeout(ctx, c.outboundWriteTimeout)
	defer cancel()
	env := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindConfig,
		SourceID: c.GetClusterId(),
	}
	if c.outboundSendHook != nil {
		return c.outboundSendHook(writeCtx, broadcastCh, env, nil)
	}
	return c.sendEnvelope(writeCtx, broadcastCh, env, nil)
}

func (c *Cluster) ConfigChanged(_ *model.Config, _ *model.Config, sendToOtherServer bool) *model.AppError {
	if !sendToOtherServer {
		return nil
	}
	if !c.startedAtomic.Load() {
		return nil
	}

	if err := c.sendConfigReloadEnvelope(c.currentRunCtx(), c.broadcastChannel()); err != nil {
		// SaveConfig has already persisted and activated the new config locally;
		// never fail the committed save with HTTP 500 on a transient notify error.
		// Schedule a coalesced retry on the outbound worker instead.
		c.logWarn("Failed to broadcast cluster config reload signal; scheduling retry", mlog.Err(err))
		c.pendingOutboundConfigReload.Store(true)
		c.sendMu.RLock()
		if c.accepting.Load() && c.invAllWakeCh != nil {
			select {
			case c.invAllWakeCh <- struct{}{}:
			default:
			}
		}
		c.sendMu.RUnlock()
	}
	return nil
}

func (c *Cluster) handleConfigReload() {
	c.triggerConfigReload()
}

// --- Timeout & scatter-gather core ---

func (c *Cluster) rpcFixedTimeoutContext(defaultTimeout time.Duration) (context.Context, context.CancelFunc) {
	timeout := defaultTimeout
	if c.rpcTimeout > 0 {
		timeout = c.rpcTimeout
	}
	return context.WithTimeout(c.currentRunCtx(), timeout)
}

func (c *Cluster) rpcRequestContext(rctx request.CTX, defaultTimeout time.Duration, capAtDefault bool) (context.Context, context.CancelFunc) {
	parent := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parent = rctx.Context()
	}

	if c.rpcTimeout > 0 {
		return context.WithTimeout(parent, c.rpcTimeout)
	}
	if capAtDefault {
		return context.WithTimeout(parent, defaultTimeout)
	}
	if _, hasDeadline := parent.Deadline(); hasDeadline {
		return context.WithCancel(parent)
	}
	return context.WithTimeout(parent, defaultTimeout)
}

func remainingTimeoutMS(ctx context.Context) int64 {
	deadline, ok := ctx.Deadline()
	if !ok {
		return 0
	}
	rem := time.Until(deadline).Milliseconds()
	if rem < 1 {
		return 1
	}
	return rem
}

func supportPacketDefaultTimeout(options *model.SupportPacketOptions) time.Duration {
	cpuDur := rpcSupportPacketDefaultCPUProfile
	if options != nil && options.CPUProfileDuration != nil {
		cpuDur = *options.CPUProfileDuration
	}
	return max(cpuDur+rpcSupportPacketOverhead, rpcSupportPacketMinTimeout)
}

func sortedPeerIDs(peers map[string]*model.ClusterInfo) []string {
	ids := make([]string, 0, len(peers))
	for id := range peers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func truncateWireErr(msg string) string {
	if len(msg) <= maxWireErrBytes {
		return msg
	}
	n := maxWireErrBytes
	for n > 0 && !utf8.RuneStart(msg[n]) {
		n--
	}
	return msg[:n]
}

// scatterGather broadcasts an rpc_req to all currently live peers (excluding self)
// and waits until every snapshotted peer replies or ctx/runCtx is done.
// Returns immediately with empty results and zero DB calls when there are 0 live peers.
func (c *Cluster) scatterGather(
	ctx context.Context,
	op string,
	reqBody []byte,
) (map[string]*model.ClusterInfo, map[string]rpcReply, error) {
	peers := c.livePeersSnapshot()
	if len(peers) == 0 {
		return peers, nil, nil
	}

	runCtx := c.currentRunCtx()
	if runCtx.Err() != nil {
		return peers, nil, runCtx.Err()
	}

	peerIDs := sortedPeerIDs(peers)
	reqID := model.NewId()
	pending := newPendingRPC(peerIDs)

	c.pendingMu.Lock()
	if c.pending == nil {
		c.pending = make(map[string]*pendingRPC)
	}
	c.pending[reqID] = pending
	c.pendingMu.Unlock()

	defer func() {
		c.pendingMu.Lock()
		delete(c.pending, reqID)
		c.pendingMu.Unlock()
		pending.mu.Lock()
		pending.closed = true
		pending.mu.Unlock()
	}()

	env := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRPCRequest,
		SourceID: c.GetClusterId(),
		ReqID:    reqID,
		Op:       op,
		Data:     reqBody,
	}

	if err := c.sendEnvelope(ctx, c.broadcastChannel(), env, nil); err != nil {
		return peers, nil, err
	}

	select {
	case <-pending.doneCh:
	case <-ctx.Done():
	case <-runCtx.Done():
	}

	return peers, pending.finishAndSnapshot(), nil
}

// --- Inbound RPC request lane (bounded concurrency, isolated from fast lane) ---

func (c *Cluster) dispatchRPCRequest(ctx context.Context, env wireEnvelope) {
	if ctx.Err() != nil {
		return
	}
	select {
	case c.rpcSem <- struct{}{}:
	default:
		c.logWarn("Cluster RPC request lane saturated; dropping incoming RPC request",
			mlog.String("op", env.Op),
			mlog.String("req_id", env.ReqID),
			mlog.String("source_id", env.SourceID),
		)
		return
	}

	rpcWG := c.rpcWG
	if rpcWG != nil {
		rpcWG.Add(1)
	}
	go func() {
		if rpcWG != nil {
			defer rpcWG.Done()
		}
		defer func() { <-c.rpcSem }()
		c.handleRPCRequest(ctx, env)
	}()
}

func (c *Cluster) handleRPCRequest(ctx context.Context, env wireEnvelope) {
	if env.ReqID == "" || env.SourceID == "" || ctx.Err() != nil {
		return
	}
	if c.rpcRequestHook != nil && !c.rpcRequestHook(ctx, env) {
		return
	}

	reqBody := env.Data
	if env.Overflow && env.RefID != "" {
		readCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
		payload, err := c.fetchOverflowPayload(readCtx, env.RefID)
		cancel()
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				c.logWarn("Cluster RPC request overflow row missing; skipping",
					mlog.String("op", env.Op),
					mlog.String("req_id", env.ReqID),
					mlog.String("ref_id", env.RefID),
				)
			} else if ctx.Err() == nil {
				c.logWarn("Failed to fetch cluster RPC request overflow payload",
					mlog.String("op", env.Op),
					mlog.String("req_id", env.ReqID),
					mlog.String("ref_id", env.RefID),
					mlog.Err(err),
				)
			}
			return
		}
		reqBody = payload
	}

	respData, respErr := c.executeLocalRPC(ctx, env.Op, reqBody)
	if ctx.Err() != nil {
		return
	}

	wireData := respData
	if len(wireData) > 0 {
		if encKey := c.clusterEncKey(); len(encKey) > 0 {
			encrypted, encErr := encryptRPCPayload(encKey, c.currentFullClusterName(), env.ReqID, env.Op, wireData)
			if encErr != nil {
				c.logWarn("Failed to encrypt cluster RPC response payload",
					mlog.String("op", env.Op),
					mlog.String("req_id", env.ReqID),
					mlog.Err(encErr),
				)
				wireData = nil
				if respErr == "" {
					respErr = encErr.Error()
				}
			} else {
				wireData = encrypted
			}
		}
	}

	replyEnv := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kindRPCResult,
		SourceID: c.GetClusterId(),
		ReqID:    env.ReqID,
		Op:       env.Op,
		Data:     wireData,
		Err:      truncateWireErr(respErr),
	}

	replyCtx, cancel := context.WithTimeout(ctx, rpcReplySendTimeout)
	err := c.sendEnvelope(replyCtx, c.nodeChannel(env.SourceID), replyEnv, nil)
	cancel()

	if err != nil && errors.Is(err, errPayloadTooLarge) {
		fallbackEnv := &wireEnvelope{
			Version:  wireVersion,
			Kind:     kindRPCResult,
			SourceID: c.GetClusterId(),
			ReqID:    env.ReqID,
			Op:       env.Op,
			Err:      truncateWireErr(err.Error()),
		}
		fbCtx, fbCancel := context.WithTimeout(ctx, rpcReplySendTimeout)
		_ = c.sendEnvelope(fbCtx, c.nodeChannel(env.SourceID), fallbackEnv, nil)
		fbCancel()
		return
	}
	if err != nil && ctx.Err() == nil {
		c.logWarn("Failed to send cluster RPC response",
			mlog.String("op", env.Op),
			mlog.String("req_id", env.ReqID),
			mlog.String("target_node_id", env.SourceID),
			mlog.Err(err),
		)
	}
}

func (c *Cluster) buildPeerRequestContext(parent context.Context, timeoutMS int64) (request.CTX, context.CancelFunc) {
	budget := defaultRPCHandlerBudget
	if timeoutMS > 0 {
		budget = time.Duration(timeoutMS) * time.Millisecond
	}
	hCtx, cancel := context.WithTimeout(parent, budget)
	rctx := request.EmptyContext(c.log()).WithContext(hCtx)
	return rctx, cancel
}

func (c *Cluster) executeLocalRPC(ctx context.Context, op string, reqBody []byte) ([]byte, string) {
	if c.host == nil {
		return nil, "cluster host is not initialized"
	}

	switch op {
	case rpcOpGetWSQueues:
		var req rpcGetWSQueuesReq
		if len(reqBody) > 0 {
			if err := json.Unmarshal(reqBody, &req); err != nil {
				return nil, fmt.Sprintf("invalid get_ws_queues request: %v", err)
			}
		}
		queues, err := c.host.GetWSQueues(req.UserID, req.ConnectionID, req.SeqNum)
		if err != nil {
			return nil, err.Error()
		}
		// Always reply even when queues == nil so caller completes early.
		raw, err := json.Marshal(rpcGetWSQueuesRes{Queues: queues})
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpWebConnCountForUser:
		var req rpcWebConnCountReq
		if len(reqBody) > 0 {
			if err := json.Unmarshal(reqBody, &req); err != nil {
				return nil, fmt.Sprintf("invalid web_conn_count_for_user request: %v", err)
			}
		}
		count := c.host.WebConnCountForUser(req.UserID)
		raw, err := json.Marshal(rpcWebConnCountRes{Count: count})
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpGetClusterStats:
		stats := &model.ClusterStats{
			Id:                        c.GetClusterId(),
			TotalWebsocketConnections: c.host.TotalWebsocketConnections(),
		}
		if st := c.host.Store(); st != nil {
			stats.TotalMasterDbConnections = st.TotalMasterDbConnections()
			stats.TotalReadDbConnections = st.TotalReadDbConnections()
		}
		raw, err := json.Marshal(stats)
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpGetPluginStatuses:
		statuses, appErr := c.host.GetPluginStatuses()
		raw, err := json.Marshal(rpcPluginStatusesRes{
			Statuses: statuses,
			AppErr:   appErr,
		})
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpCollectHealthDiagnostics:
		var req rpcHealthDiagnosticsReq
		if len(reqBody) > 0 {
			_ = json.Unmarshal(reqBody, &req)
		}
		rctx, cancel := c.buildPeerRequestContext(ctx, req.TimeoutMS)
		defer cancel()

		diag, err := c.host.GetSupportPacketDiagnostics(rctx)
		if diag == nil && err != nil {
			return nil, err.Error()
		}
		raw, err := json.Marshal(rpcHealthDiagnosticsRes{Diagnostics: diag})
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpQueryLogs:
		var req rpcQueryLogsReq
		if len(reqBody) > 0 {
			if err := json.Unmarshal(reqBody, &req); err != nil {
				return nil, fmt.Sprintf("invalid query_logs request: %v", err)
			}
		}
		rctx, cancel := c.buildPeerRequestContext(ctx, req.TimeoutMS)
		defer cancel()

		lines, appErr := c.host.GetLogsSkipSend(rctx, req.Page, req.PerPage, req.LogFilter)
		hostname := ""
		if info := c.GetMyClusterInfo(); info != nil {
			hostname = info.Hostname
		}
		raw, err := json.Marshal(rpcQueryLogsRes{
			Hostname: hostname,
			Lines:    lines,
			AppErr:   appErr,
		})
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	case rpcOpGenerateSupportPacket:
		var req rpcSupportPacketReq
		if len(reqBody) > 0 {
			if err := json.Unmarshal(reqBody, &req); err != nil {
				return nil, fmt.Sprintf("invalid generate_support_packet request: %v", err)
			}
		}
		rctx, cancel := c.buildPeerRequestContext(ctx, req.TimeoutMS)
		defer cancel()

		files, genErr := c.host.GenerateSupportPacket(rctx, req.Options)
		hostname := c.GetClusterId()
		if info := c.GetMyClusterInfo(); info != nil && info.Hostname != "" {
			hostname = info.Hostname
		}

		// Budget files before marshaling so an oversized optional log file never
		// causes the entire peer response (including diagnostics and config) to
		// exceed maxPayloadBytes and be dropped.
		// Reserve space for AES-256-GCM nonce + tag (28 bytes) plus JSON wrapper overhead.
		const aeadOverhead = 64
		payloadCap := max(c.maxPayloadBytes-aeadOverhead, 128)
		var essential, optionalLogs []model.FileData
		for _, f := range files {
			if strings.HasSuffix(strings.ToLower(f.Filename), ".log") {
				optionalLogs = append(optionalLogs, f)
			} else {
				essential = append(essential, f)
			}
		}
		ordered := make([]model.FileData, 0, len(files))
		ordered = append(ordered, essential...)
		ordered = append(ordered, optionalLogs...)

		res := rpcSupportPacketRes{}
		if genErr != nil {
			res.Err = genErr.Error()
		}
		baseRaw, err := json.Marshal(res)
		if err != nil {
			return nil, err.Error()
		}

		prefixed := make([]model.FileData, 0, len(ordered))
		var omitted []string
		usedEncoded := len(baseRaw)
		for _, f := range ordered {
			name := filepath.Join(hostname, f.Filename)
			nameJSON, mErr := json.Marshal(name)
			if mErr != nil {
				omitted = append(omitted, fmt.Sprintf("%s (%d bytes)", f.Filename, len(f.Body)))
				continue
			}
			// Exact JSON overhead per FileData element: {"Filename":<nameJSON>,"Body":"<b64>"},
			// plus a conservative 40-byte margin for array/wrapper punctuation.
			estEncoded := ((len(f.Body)+2)/3)*4 + len(nameJSON) + 40
			if usedEncoded+estEncoded > payloadCap {
				omitted = append(omitted, fmt.Sprintf("%s (%d bytes)", f.Filename, len(f.Body)))
				continue
			}
			usedEncoded += estEncoded
			prefixed = append(prefixed, model.FileData{
				Filename: name,
				Body:     f.Body,
			})
		}

		res.Files = prefixed
		if len(omitted) > 0 {
			warnBody := fmt.Sprintf(
				"Omitted oversized support packet file(s) from node %s (%s) to stay within the %d-byte cluster wire payload budget: %s\n",
				hostname, c.GetClusterId(), c.maxPayloadBytes, strings.Join(omitted, ", "),
			)
			warnFile := model.FileData{
				Filename: filepath.Join(hostname, "cluster_wire_budget_warning.txt"),
				Body:     []byte(warnBody),
			}
			withWarn := rpcSupportPacketRes{
				Files: append(append([]model.FileData(nil), prefixed...), warnFile),
				Err:   res.Err,
			}
			if rawWithWarn, mErr := json.Marshal(withWarn); mErr == nil && len(rawWithWarn) <= payloadCap {
				return rawWithWarn, ""
			}
			// If the warning file pushes over the tight cap, keep all valid files intact and
			// report the omission via res.Err (if it fits) so callers still observe truncation.
			omitNotice := fmt.Sprintf("omitted %d oversized support packet file(s) due to cluster wire budget", len(omitted))
			withErr := res
			if withErr.Err == "" {
				withErr.Err = omitNotice
			} else {
				withErr.Err = withErr.Err + "; " + omitNotice
			}
			if rawWithErr, mErr := json.Marshal(withErr); mErr == nil && len(rawWithErr) <= payloadCap {
				return rawWithErr, ""
			}
		}

		raw, err := json.Marshal(res)
		if err != nil {
			return nil, err.Error()
		}
		return raw, ""

	default:
		return nil, fmt.Sprintf("unknown cluster RPC operation %q", op)
	}
}

// --- Inbound RPC response delivery (inline on fast lane; overflow offloaded to bounded reply lane) ---

func (c *Cluster) decryptRPCResponseData(env wireEnvelope, data []byte) ([]byte, error) {
	if len(data) == 0 {
		return data, nil
	}
	encKey := c.clusterEncKey()
	if len(encKey) == 0 {
		return data, nil
	}
	return decryptRPCPayload(encKey, c.currentFullClusterName(), env.ReqID, env.Op, data)
}

func (c *Cluster) handleRPCResponse(ctx context.Context, env wireEnvelope) {
	if env.ReqID == "" || env.SourceID == "" {
		return
	}

	// Verify active pending ownership BEFORE any DB fetch or delete so late,
	// mismatched, or duplicate replies never touch clusterevents.
	pending := c.pendingRPCForPeer(env.ReqID, env.SourceID)
	if pending == nil {
		return
	}

	if env.Overflow && env.RefID != "" {
		if ctx.Err() != nil {
			return
		}
		select {
		case c.rpcReplySem <- struct{}{}:
		default:
			c.logWarn("Cluster RPC reply lane saturated; dropping overflow RPC response",
				mlog.String("op", env.Op),
				mlog.String("req_id", env.ReqID),
				mlog.String("source_id", env.SourceID),
			)
			return
		}

		rpcWG := c.rpcWG
		if rpcWG != nil {
			rpcWG.Add(1)
		}
		go func() {
			if rpcWG != nil {
				defer rpcWG.Done()
			}
			defer func() { <-c.rpcReplySem }()
			c.handleOverflowRPCResponse(ctx, pending, env)
		}()
		return
	}

	data := env.Data
	replyErr := env.Err
	if len(data) > 0 {
		plain, err := c.decryptRPCResponseData(env, data)
		if err != nil {
			c.logWarn("Failed to decrypt inline cluster RPC response payload",
				mlog.String("op", env.Op),
				mlog.String("req_id", env.ReqID),
				mlog.String("source_id", env.SourceID),
				mlog.Err(err),
			)
			data = nil
			if replyErr == "" {
				replyErr = err.Error()
			}
		} else {
			data = plain
		}
	}

	pending.deliver(rpcReply{
		sourceID: env.SourceID,
		data:     data,
		err:      replyErr,
	})
}

func (c *Cluster) handleOverflowRPCResponse(ctx context.Context, pending *pendingRPC, env wireEnvelope) {
	if ctx.Err() != nil || !pending.expectsPeer(env.SourceID) {
		return
	}

	readCtx, cancel := context.WithTimeout(ctx, defaultOverflowReadTimeout)
	payload, fetchErr := c.fetchOverflowPayload(readCtx, env.RefID)
	cancel()

	var data []byte
	replyErr := env.Err
	if fetchErr != nil {
		c.logWarn("Failed to fetch cluster RPC response overflow payload",
			mlog.String("op", env.Op),
			mlog.String("req_id", env.ReqID),
			mlog.String("ref_id", env.RefID),
			mlog.String("source_id", env.SourceID),
			mlog.Err(fetchErr),
		)
		if replyErr == "" {
			replyErr = fetchErr.Error()
		}
	} else {
		plain, decErr := c.decryptRPCResponseData(env, payload)
		if decErr != nil {
			c.logWarn("Failed to decrypt overflow cluster RPC response payload",
				mlog.String("op", env.Op),
				mlog.String("req_id", env.ReqID),
				mlog.String("ref_id", env.RefID),
				mlog.String("source_id", env.SourceID),
				mlog.Err(decErr),
			)
			if replyErr == "" {
				replyErr = decErr.Error()
			}
		} else {
			data = plain
		}
	}

	// Deliver to caller FIRST so RPC latency never waits on cleanup DELETE.
	delivered := pending.deliver(rpcReply{
		sourceID: env.SourceID,
		data:     data,
		err:      replyErr,
	})

	// Only after delivery (and only if the row was actually fetched for this matched reply),
	// schedule best-effort async cleanup with a short bounded timeout.
	if delivered && fetchErr == nil {
		refID := env.RefID
		go func() {
			delCtx, delCancel := context.WithTimeout(ctx, rpcOverflowDeleteTimeout)
			defer delCancel()
			c.deleteOverflowPayload(delCtx, refID)
		}()
	}
}

// --- ClusterInterface scatter-gather RPC methods ---

func (c *Cluster) GetWSQueues(userID, connectionID string, seqNum int64) (map[string]*model.WSQueues, error) {
	result := make(map[string]*model.WSQueues)
	if len(c.livePeersSnapshot()) == 0 {
		return result, nil
	}

	reqBody, err := json.Marshal(rpcGetWSQueuesReq{
		UserID:       userID,
		ConnectionID: connectionID,
		SeqNum:       seqNum,
	})
	if err != nil {
		return nil, err
	}

	ctx, cancel := c.rpcFixedTimeoutContext(rpcTimeoutGetWSQueues)
	defer cancel()

	peers, replies, err := c.scatterGather(ctx, rpcOpGetWSQueues, reqBody)
	if err != nil {
		return nil, err
	}

	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			c.logWarn("Timed out waiting for GetWSQueues reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.String("user_id", userID),
				mlog.String("connection_id", connectionID),
			)
			continue
		}
		if reply.err != "" {
			c.logWarn("Cluster peer returned error for GetWSQueues",
				mlog.String("peer_id", peerID),
				mlog.String("error", reply.err),
			)
			continue
		}
		if len(reply.data) == 0 {
			continue
		}
		var res rpcGetWSQueuesRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			c.logWarn("Failed to decode GetWSQueues reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.Err(err),
			)
			continue
		}
		if res.Queues != nil {
			result[peerID] = res.Queues
		}
	}

	return result, nil
}

func (c *Cluster) WebConnCountForUser(userID string) (int, *model.AppError) {
	if !c.connected.Load() {
		return 0, model.NewAppError("WebConnCountForUser", "ent.cluster.disconnected.error", nil, "cluster listener is disconnected; cannot confirm peer WebSocket absence", http.StatusInternalServerError)
	}
	if len(c.livePeersSnapshot()) == 0 {
		return 0, nil
	}

	reqBody, err := json.Marshal(rpcWebConnCountReq{UserID: userID})
	if err != nil {
		return 0, model.NewAppError("WebConnCountForUser", "ent.cluster.json_encode.error", nil, err.Error(), http.StatusInternalServerError)
	}

	ctx, cancel := c.rpcFixedTimeoutContext(rpcTimeoutWebConnCount)
	defer cancel()

	peers, replies, err := c.scatterGather(ctx, rpcOpWebConnCountForUser, reqBody)
	if err != nil {
		return 0, model.NewAppError("WebConnCountForUser", "ent.cluster.send.error", nil, err.Error(), http.StatusInternalServerError)
	}
	if len(peers) == 0 && !c.connected.Load() {
		return 0, model.NewAppError("WebConnCountForUser", "ent.cluster.disconnected.error", nil, "cluster listener disconnected before peer snapshot; cannot confirm peer WebSocket absence", http.StatusInternalServerError)
	}

	total := 0
	var failures []string

	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			failures = append(failures, fmt.Sprintf("peer %s timed out", peerID))
			continue
		}
		if reply.err != "" {
			failures = append(failures, fmt.Sprintf("peer %s error: %s", peerID, reply.err))
			continue
		}
		var res rpcWebConnCountRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			failures = append(failures, fmt.Sprintf("peer %s decode error: %v", peerID, err))
			continue
		}
		total += res.Count
	}

	if total > 0 {
		return total, nil
	}
	if len(failures) > 0 {
		details := strings.Join(failures, "; ")
		c.logWarn("WebConnCountForUser incomplete with zero observed connections; returning conservative error",
			mlog.String("user_id", userID),
			mlog.String("failures", details),
		)
		return 0, model.NewAppError("WebConnCountForUser", "ent.cluster.timeout.error", nil, details, http.StatusInternalServerError)
	}
	return 0, nil
}

func (c *Cluster) GetClusterStats(rctx request.CTX) ([]*model.ClusterStats, *model.AppError) {
	if len(c.livePeersSnapshot()) == 0 {
		return []*model.ClusterStats{}, nil
	}

	ctx, cancel := c.rpcRequestContext(rctx, rpcTimeoutGetClusterStats, true)
	defer cancel()

	peers, replies, err := c.scatterGather(ctx, rpcOpGetClusterStats, nil)
	if err != nil {
		return nil, model.NewAppError("GetClusterStats", "ent.cluster.send.error", nil, err.Error(), http.StatusInternalServerError)
	}

	stats := make([]*model.ClusterStats, 0, len(replies))
	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			c.logWarn("Timed out waiting for GetClusterStats reply from cluster peer",
				mlog.String("peer_id", peerID),
			)
			continue
		}
		if reply.err != "" {
			c.logWarn("Cluster peer returned error for GetClusterStats",
				mlog.String("peer_id", peerID),
				mlog.String("error", reply.err),
			)
			continue
		}
		var st model.ClusterStats
		if err := json.Unmarshal(reply.data, &st); err != nil {
			c.logWarn("Failed to decode GetClusterStats reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.Err(err),
			)
			continue
		}
		stats = append(stats, &st)
	}

	return stats, nil
}

func (c *Cluster) GetPluginStatuses() (model.PluginStatuses, *model.AppError) {
	if len(c.livePeersSnapshot()) == 0 {
		return model.PluginStatuses{}, nil
	}

	ctx, cancel := c.rpcFixedTimeoutContext(rpcTimeoutGetPluginStatuses)
	defer cancel()

	peers, replies, err := c.scatterGather(ctx, rpcOpGetPluginStatuses, nil)
	if err != nil {
		return nil, model.NewAppError("GetPluginStatuses", "ent.cluster.send.error", nil, err.Error(), http.StatusInternalServerError)
	}

	allStatuses := make(model.PluginStatuses, 0)
	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			c.logWarn("Timed out waiting for GetPluginStatuses reply from cluster peer",
				mlog.String("peer_id", peerID),
			)
			continue
		}
		if reply.err != "" {
			c.logWarn("Cluster peer returned error for GetPluginStatuses",
				mlog.String("peer_id", peerID),
				mlog.String("error", reply.err),
			)
			continue
		}
		var res rpcPluginStatusesRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			c.logWarn("Failed to decode GetPluginStatuses reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.Err(err),
			)
			continue
		}
		if res.AppErr != nil {
			if res.AppErr.Id == pluginDisabledAppErrorID {
				// Treat plugins-disabled peer as empty slice without failing the cluster call.
				continue
			}
			if res.AppErr.Where == "" {
				res.AppErr.Where = "pgcluster.GetPluginStatuses"
			}
			c.logWarn("Cluster peer returned AppError for GetPluginStatuses",
				mlog.String("peer_id", peerID),
				mlog.Err(res.AppErr),
			)
			return nil, res.AppErr
		}
		allStatuses = append(allStatuses, res.Statuses...)
	}

	return allStatuses, nil
}

func (c *Cluster) CollectHealthDiagnostics(rctx request.CTX) map[string]*model.NodeDiagnostics {
	result := make(map[string]*model.NodeDiagnostics)
	if len(c.livePeersSnapshot()) == 0 {
		return result
	}

	ctx, cancel := c.rpcRequestContext(rctx, rpcTimeoutHealthDiagnostics, false)
	defer cancel()

	reqBody, err := json.Marshal(rpcHealthDiagnosticsReq{
		TimeoutMS: remainingTimeoutMS(ctx),
	})
	if err != nil {
		c.logWarn("Failed to encode CollectHealthDiagnostics request", mlog.Err(err))
		return result
	}

	peers, replies, err := c.scatterGather(ctx, rpcOpCollectHealthDiagnostics, reqBody)
	if err != nil {
		c.logWarn("Failed to broadcast CollectHealthDiagnostics request", mlog.Err(err))
		return result
	}

	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			c.logWarn("Timed out waiting for CollectHealthDiagnostics reply from cluster peer",
				mlog.String("peer_id", peerID),
			)
			continue
		}
		if reply.err != "" {
			c.logWarn("Cluster peer returned error for CollectHealthDiagnostics",
				mlog.String("peer_id", peerID),
				mlog.String("error", reply.err),
			)
			continue
		}
		var res rpcHealthDiagnosticsRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			c.logWarn("Failed to decode CollectHealthDiagnostics reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.Err(err),
			)
			continue
		}
		if res.Diagnostics != nil {
			result[peerID] = res.Diagnostics
		}
	}

	return result
}

func (c *Cluster) QueryLogs(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) (map[string]einterfaces.NodeLogs, *model.AppError) {
	result := make(map[string]einterfaces.NodeLogs)
	if len(c.livePeersSnapshot()) == 0 {
		return result, nil
	}

	ctx, cancel := c.rpcRequestContext(rctx, rpcTimeoutQueryLogs, false)
	defer cancel()

	reqBody, err := json.Marshal(rpcQueryLogsReq{
		Page:      page,
		PerPage:   perPage,
		LogFilter: logFilter,
		TimeoutMS: remainingTimeoutMS(ctx),
	})
	if err != nil {
		return nil, model.NewAppError("QueryLogs", "ent.cluster.json_encode.error", nil, err.Error(), http.StatusInternalServerError)
	}

	peers, replies, err := c.scatterGather(ctx, rpcOpQueryLogs, reqBody)
	if err != nil {
		return nil, model.NewAppError("QueryLogs", "ent.cluster.send.error", nil, err.Error(), http.StatusInternalServerError)
	}

	// Detect duplicate hostnames (across peers or colliding with this node) so
	// two nodes sharing OverrideHostname never overwrite each other's log entries.
	localHost := ""
	if myInfo := c.GetMyClusterInfo(); myInfo != nil {
		localHost = myInfo.Hostname
	}
	hostCounts := make(map[string]int, len(peers)+1)
	if localHost != "" {
		hostCounts[localHost]++
	}
	type peerLogEntry struct {
		peerID   string
		hostName string
		nodeLogs einterfaces.NodeLogs
	}
	entries := make([]peerLogEntry, 0, len(peers))

	for _, peerID := range sortedPeerIDs(peers) {
		peerInfo := peers[peerID]
		fallbackHost := peerID
		if peerInfo != nil && peerInfo.Hostname != "" {
			fallbackHost = peerInfo.Hostname
		}

		reply, ok := replies[peerID]
		if !ok {
			c.logWarn("Timed out waiting for QueryLogs reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.String("hostname", fallbackHost),
			)
			hostCounts[fallbackHost]++
			entries = append(entries, peerLogEntry{
				peerID:   peerID,
				hostName: fallbackHost,
				nodeLogs: einterfaces.NodeLogs{
					Err: model.NewAppError("QueryLogs", "ent.cluster.timeout.error", nil, fmt.Sprintf("peer %s (%s) timed out", peerID, fallbackHost), http.StatusGatewayTimeout),
				},
			})
			continue
		}
		if reply.err != "" {
			hostCounts[fallbackHost]++
			entries = append(entries, peerLogEntry{
				peerID:   peerID,
				hostName: fallbackHost,
				nodeLogs: einterfaces.NodeLogs{
					Err: model.NewAppError("QueryLogs", "ent.cluster.send.error", nil, reply.err, http.StatusInternalServerError),
				},
			})
			continue
		}

		var res rpcQueryLogsRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			hostCounts[fallbackHost]++
			entries = append(entries, peerLogEntry{
				peerID:   peerID,
				hostName: fallbackHost,
				nodeLogs: einterfaces.NodeLogs{
					Err: model.NewAppError("QueryLogs", "ent.cluster.json_encode.error", nil, err.Error(), http.StatusInternalServerError),
				},
			})
			continue
		}

		hostKey := res.Hostname
		if hostKey == "" {
			hostKey = fallbackHost
		}
		hostCounts[hostKey]++
		if res.AppErr != nil {
			if res.AppErr.Where == "" {
				res.AppErr.Where = "pgcluster.QueryLogs"
			}
			entries = append(entries, peerLogEntry{
				peerID:   peerID,
				hostName: hostKey,
				nodeLogs: einterfaces.NodeLogs{Err: res.AppErr},
			})
		} else {
			entries = append(entries, peerLogEntry{
				peerID:   peerID,
				hostName: hostKey,
				nodeLogs: einterfaces.NodeLogs{Lines: res.Lines},
			})
		}
	}

	for _, e := range entries {
		key := e.hostName
		if key == "" {
			key = e.peerID
		}
		if hostCounts[key] > 1 {
			key = fmt.Sprintf("%s (%s)", key, e.peerID)
		}
		if _, exists := result[key]; exists {
			key = fmt.Sprintf("%s (%s)", e.hostName, e.peerID)
		}
		result[key] = e.nodeLogs
	}

	return result, nil
}

func (c *Cluster) GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) (map[string][]model.FileData, error) {
	result := make(map[string][]model.FileData)
	if len(c.livePeersSnapshot()) == 0 {
		return result, nil
	}

	ctx, cancel := c.rpcRequestContext(rctx, supportPacketDefaultTimeout(options), false)
	defer cancel()

	reqBody, err := json.Marshal(rpcSupportPacketReq{
		Options:   options,
		TimeoutMS: remainingTimeoutMS(ctx),
	})
	if err != nil {
		return nil, err
	}

	peers, replies, err := c.scatterGather(ctx, rpcOpGenerateSupportPacket, reqBody)
	if err != nil {
		return nil, err
	}

	var aggErr *multierror.Error
	for _, peerID := range sortedPeerIDs(peers) {
		reply, ok := replies[peerID]
		if !ok {
			timeoutErr := fmt.Errorf("peer %s timed out generating support packet", peerID)
			c.logWarn("Timed out waiting for GenerateSupportPacket reply from cluster peer",
				mlog.String("peer_id", peerID),
			)
			aggErr = multierror.Append(aggErr, timeoutErr)
			continue
		}
		if reply.err != "" {
			peerErr := fmt.Errorf("peer %s failed generating support packet: %s", peerID, reply.err)
			c.logWarn("Cluster peer returned error for GenerateSupportPacket",
				mlog.String("peer_id", peerID),
				mlog.String("error", reply.err),
			)
			aggErr = multierror.Append(aggErr, peerErr)
			continue
		}

		var res rpcSupportPacketRes
		if err := json.Unmarshal(reply.data, &res); err != nil {
			decodeErr := fmt.Errorf("peer %s returned invalid support packet response: %w", peerID, err)
			c.logWarn("Failed to decode GenerateSupportPacket reply from cluster peer",
				mlog.String("peer_id", peerID),
				mlog.Err(err),
			)
			aggErr = multierror.Append(aggErr, decodeErr)
			continue
		}

		if len(res.Files) > 0 {
			result[peerID] = res.Files
		}
		if res.Err != "" {
			peerErr := fmt.Errorf("peer %s reported support packet warning/error: %s", peerID, res.Err)
			c.logWarn("Cluster peer reported partial error in GenerateSupportPacket",
				mlog.String("peer_id", peerID),
				mlog.String("error", res.Err),
			)
			aggErr = multierror.Append(aggErr, peerErr)
		}
	}

	return result, aggErr.ErrorOrNil()
}
