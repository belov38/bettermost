// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"crypto/sha256"
	"database/sql"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

// Host defines the narrow PlatformService surface consumed by pgcluster.
type Host interface {
	MasterDB() *sql.DB
	NodeID() string
	Config() *model.Config
	Store() store.Store
	Log() mlog.LoggerIFace
	InvalidateAllCachesSkipSend() *model.AppError
	ReloadConfig() error
	GetWSQueues(userID, connectionID string, seqNum int64) (*model.WSQueues, error)
	WebConnCountForUser(userID string) int
	TotalWebsocketConnections() int
	GetPluginStatuses() (model.PluginStatuses, *model.AppError)
	GetSupportPacketDiagnostics(rctx request.CTX) (*model.NodeDiagnostics, error)
	GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError)
	GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error)
	DatabaseTypeAndSchemaVersion() (string, string, error)
	ClientConfigHash() string
	ClusterAuthKey() []byte
	InvokeClusterLeaderChangedListeners()
}

type platformHost struct {
	ps *platform.PlatformService
}

func newPlatformHost(ps *platform.PlatformService) Host {
	return &platformHost{ps: ps}
}

func (h *platformHost) MasterDB() *sql.DB {
	if h.ps == nil {
		return nil
	}
	return h.ps.MasterDB()
}

func (h *platformHost) NodeID() string {
	if h.ps == nil {
		return ""
	}
	return h.ps.NodeID()
}

func (h *platformHost) Config() *model.Config {
	if h.ps == nil {
		return nil
	}
	return h.ps.Config()
}

func (h *platformHost) Store() store.Store {
	if h.ps == nil {
		return nil
	}
	return h.ps.Store
}

func (h *platformHost) Log() mlog.LoggerIFace {
	if h.ps == nil {
		return nil
	}
	return h.ps.Log()
}

func (h *platformHost) InvalidateAllCachesSkipSend() *model.AppError {
	if h.ps == nil {
		return nil
	}
	return h.ps.InvalidateAllCachesSkipSend()
}

func (h *platformHost) ReloadConfig() error {
	if h.ps == nil {
		return nil
	}
	return h.ps.ReloadConfig()
}

func (h *platformHost) GetWSQueues(userID, connectionID string, seqNum int64) (*model.WSQueues, error) {
	if h.ps == nil {
		return nil, nil
	}
	return h.ps.GetWSQueues(userID, connectionID, seqNum)
}

func (h *platformHost) WebConnCountForUser(userID string) int {
	if h.ps == nil {
		return 0
	}
	return h.ps.WebConnCountForUser(userID)
}

func (h *platformHost) TotalWebsocketConnections() int {
	if h.ps == nil {
		return 0
	}
	return h.ps.TotalWebsocketConnections()
}

func (h *platformHost) GetPluginStatuses() (model.PluginStatuses, *model.AppError) {
	if h.ps == nil {
		return nil, nil
	}
	return h.ps.GetPluginStatuses()
}

func (h *platformHost) GetSupportPacketDiagnostics(rctx request.CTX) (*model.NodeDiagnostics, error) {
	if h.ps == nil {
		return nil, nil
	}
	return h.ps.GetSupportPacketDiagnostics(rctx)
}

func (h *platformHost) GetLogsSkipSend(rctx request.CTX, page, perPage int, logFilter *model.LogFilter) ([]string, *model.AppError) {
	if h.ps == nil {
		return nil, nil
	}
	return h.ps.GetLogsSkipSend(rctx, page, perPage, logFilter)
}

func (h *platformHost) GenerateSupportPacket(rctx request.CTX, options *model.SupportPacketOptions) ([]model.FileData, error) {
	if h.ps == nil {
		return nil, nil
	}
	return h.ps.GenerateSupportPacket(rctx, options)
}

func (h *platformHost) DatabaseTypeAndSchemaVersion() (string, string, error) {
	if h.ps == nil || h.ps.Store == nil {
		return "", "", nil
	}
	return h.ps.DatabaseTypeAndSchemaVersion()
}

func (h *platformHost) ClientConfigHash() string {
	if h.ps == nil {
		return ""
	}
	return h.ps.ClientConfigHash()
}

func (h *platformHost) ClusterAuthKey() []byte {
	if h.ps == nil {
		return nil
	}
	key := h.ps.AsymmetricSigningKey()
	if key == nil || key.D == nil {
		return nil
	}
	sum := sha256.Sum256(key.D.Bytes())
	return sum[:]
}

func (h *platformHost) InvokeClusterLeaderChangedListeners() {
	if h.ps == nil {
		return
	}
	h.ps.InvokeClusterLeaderChangedListeners()
}

// Option configures a pgcluster Cluster instance.
type Option func(*Cluster)

// WithStartupWaitTimeout configures how long StartInterNodeCommunication waits
// for initial LISTEN subscription before returning in degraded mode.
func WithStartupWaitTimeout(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.startupWaitTimeout = d
		}
	}
}

// WithOutboundQueueSize configures the bounded FIFO outbound buffer capacity.
func WithOutboundQueueSize(n int) Option {
	return func(c *Cluster) {
		if n > 0 {
			c.outboundQueueSize = n
		}
	}
}

// WithMaxPayloadBytes configures the maximum allowed overflow payload size in bytes.
func WithMaxPayloadBytes(n int) Option {
	return func(c *Cluster) {
		if n > 0 {
			c.maxPayloadBytes = n
		}
	}
}

// WithCleanupInterval configures the periodic clusterevents TTL sweep interval.
func WithCleanupInterval(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.cleanupInterval = d
		}
	}
}

// WithEventTTL configures the retention TTL for rows in clusterevents.
func WithEventTTL(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.eventTTL = d
		}
	}
}

// WithHeartbeatInterval configures the presence ping interval.
func WithHeartbeatInterval(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.heartbeatInterval = d
		}
	}
}

// WithPeerTTL configures the expiry duration for silent peers.
func WithPeerTTL(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.peerTTL = d
		}
	}
}

// WithLeaderPollInterval configures the soft leader advisory-lock poll/keepalive interval.
func WithLeaderPollInterval(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.leaderPollInterval = d
		}
	}
}

// WithRPCTimeout configures the default scatter-gather RPC timeout.
func WithRPCTimeout(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.rpcTimeout = d
		}
	}
}

// WithListenerReconnectBounds configures pq.Listener's min and max reconnect backoff.
func WithListenerReconnectBounds(minReconnect, maxReconnect time.Duration) Option {
	return func(c *Cluster) {
		if minReconnect > 0 {
			c.minReconnectInterval = minReconnect
		}
		if maxReconnect > 0 {
			c.maxReconnectInterval = maxReconnect
		}
	}
}

// WithInvAllRetryInterval configures how often outboundWorker retries a pending
// coalesced ClusterEventInvalidateAllCaches after a transient MasterDB() write failure.
func WithInvAllRetryInterval(d time.Duration) Option {
	return func(c *Cluster) {
		if d > 0 {
			c.invAllRetryInterval = d
		}
	}
}
