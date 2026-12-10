// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
)

const (
	presenceSendTimeout   = 2 * time.Second
	byeSendTimeout        = 500 * time.Millisecond
	schemaVersionCacheTTL = 30 * time.Second
)

type peerEntry struct {
	info     *model.ClusterInfo
	caps     map[string]struct{}
	lastSeen time.Time
}

func parsePeerCaps(props map[string]string) map[string]struct{} {
	if len(props) == 0 {
		return nil
	}
	raw := strings.TrimSpace(props[presenceCapsPropKey])
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	caps := make(map[string]struct{}, len(parts))
	for _, p := range parts {
		if tok := strings.TrimSpace(p); tok != "" {
			caps[tok] = struct{}{}
		}
	}
	if len(caps) == 0 {
		return nil
	}
	return caps
}

func (c *Cluster) localCapabilities() string {
	if c.hasClusterMessageHandler(agentRunnerCmdEvent) {
		return CapP2PEncryption + "," + CapAgentRunnerRouter
	}
	return CapP2PEncryption
}

func resolveHostname(cfg *model.Config, nodeID string) string {
	if cfg != nil {
		if h := strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.OverrideHostname)); h != "" {
			return h
		}
	}
	if h, err := os.Hostname(); err == nil {
		if h = strings.TrimSpace(h); h != "" {
			return h
		}
	}
	return nodeID
}

func resolveIPAddress(cfg *model.Config) string {
	if cfg != nil {
		if ip := strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.AdvertiseAddress)); ip != "" {
			return ip
		}
	}
	if ip := strings.TrimSpace(os.Getenv("POD_IP")); ip != "" {
		return ip
	}
	var iface string
	if cfg != nil {
		iface = strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.NetworkInterface))
	}
	if ip := strings.TrimSpace(model.GetServerIPAddress(iface)); ip != "" {
		return ip
	}
	return "127.0.0.1"
}

func cloneClusterInfo(in *model.ClusterInfo) *model.ClusterInfo {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func (c *Cluster) cachedSchemaVersionValue() string {
	if c.host == nil {
		return ""
	}
	now := time.Now()
	c.schemaVersionMu.Lock()
	if c.cachedSchemaVersion != "" && now.Before(c.cachedSchemaVersionExp) {
		sv := c.cachedSchemaVersion
		c.schemaVersionMu.Unlock()
		return sv
	}
	c.schemaVersionMu.Unlock()

	_, sv, err := c.host.DatabaseTypeAndSchemaVersion()
	if err != nil {
		return ""
	}
	if sv != "" {
		c.schemaVersionMu.Lock()
		c.cachedSchemaVersion = sv
		c.cachedSchemaVersionExp = time.Now().Add(schemaVersionCacheTTL)
		c.schemaVersionMu.Unlock()
	}
	return sv
}

func (c *Cluster) GetMyClusterInfo() *model.ClusterInfo {
	nodeID := c.GetClusterId()
	var cfg *model.Config
	var schemaVersion string
	var configHash string

	if c.host != nil {
		cfg = c.host.Config()
		schemaVersion = c.cachedSchemaVersionValue()
		configHash = c.host.ClientConfigHash()
	}

	return &model.ClusterInfo{
		Id:            nodeID,
		Version:       model.CurrentVersion,
		SchemaVersion: schemaVersion,
		ConfigHash:    configHash,
		Hostname:      resolveHostname(cfg, nodeID),
		IPAddress:     resolveIPAddress(cfg),
	}
}

func (c *Cluster) upsertPeer(info *model.ClusterInfo, caps map[string]struct{}, now time.Time) {
	if info == nil || info.Id == "" || info.Id == c.GetClusterId() {
		return
	}
	c.peersMu.Lock()
	if c.peers == nil {
		c.peers = make(map[string]peerEntry)
	}
	c.peers[info.Id] = peerEntry{
		info:     cloneClusterInfo(info),
		caps:     caps,
		lastSeen: now,
	}
	c.peersMu.Unlock()
}

// HasLivePeer reports whether nodeID is a live non-self peer in the in-memory presence
// table (zero database queries, never refreshes schema version).
func (c *Cluster) HasLivePeer(nodeID string) bool {
	nodeID = strings.TrimSpace(nodeID)
	selfID := c.GetClusterId()
	if nodeID == "" || nodeID == selfID {
		return false
	}
	now := time.Now()
	c.peersMu.Lock()
	defer c.peersMu.Unlock()
	entry, ok := c.peers[nodeID]
	if !ok {
		return false
	}
	if now.Sub(entry.lastSeen) > c.peerTTL {
		delete(c.peers, nodeID)
		return false
	}
	return entry.info != nil && strings.TrimSpace(entry.info.IPAddress) != ""
}

// PeerSupportsCapability reports whether nodeID is a live non-self peer whose latest
// presence beacon advertised capability.
func (c *Cluster) PeerSupportsCapability(nodeID, capability string) bool {
	live, supported := c.peerHasCapability(nodeID, capability)
	return live && supported
}

func (c *Cluster) peerHasCapability(nodeID, capability string) (peerLive bool, supported bool) {
	nodeID = strings.TrimSpace(nodeID)
	selfID := c.GetClusterId()
	if nodeID == "" || nodeID == selfID {
		return false, false
	}
	now := time.Now()
	c.peersMu.Lock()
	defer c.peersMu.Unlock()
	entry, ok := c.peers[nodeID]
	if !ok {
		return false, false
	}
	if now.Sub(entry.lastSeen) > c.peerTTL {
		delete(c.peers, nodeID)
		return false, false
	}
	_, has := entry.caps[capability]
	return true, has
}

func (c *Cluster) removePeer(nodeID string) {
	if nodeID == "" {
		return
	}
	c.peersMu.Lock()
	delete(c.peers, nodeID)
	c.peersMu.Unlock()
}

func (c *Cluster) clearPeers() {
	c.peersMu.Lock()
	c.peers = make(map[string]peerEntry)
	c.peersMu.Unlock()
}

func (c *Cluster) pruneExpiredPeers(now time.Time) {
	selfID := c.GetClusterId()
	c.peersMu.Lock()
	for id, entry := range c.peers {
		if id == selfID || now.Sub(entry.lastSeen) > c.peerTTL {
			delete(c.peers, id)
		}
	}
	c.peersMu.Unlock()
}

// livePeersSnapshot returns a defensive copy of all non-expired peers
// (excluding self), lazily pruning expired entries.
func (c *Cluster) livePeersSnapshot() map[string]*model.ClusterInfo {
	now := time.Now()
	selfID := c.GetClusterId()

	c.peersMu.Lock()
	defer c.peersMu.Unlock()

	snapshot := make(map[string]*model.ClusterInfo, len(c.peers))
	for id, entry := range c.peers {
		if id == selfID || now.Sub(entry.lastSeen) > c.peerTTL {
			delete(c.peers, id)
			continue
		}
		snapshot[id] = cloneClusterInfo(entry.info)
	}
	return snapshot
}

// livePeerIDs returns the sorted IDs of all non-expired peers (excluding self).
func (c *Cluster) livePeerIDs() []string {
	snapshot := c.livePeersSnapshot()
	ids := make([]string, 0, len(snapshot))
	for id := range snapshot {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// GetClusterInfos returns this node's info plus all live peers, sorted by Id.
func (c *Cluster) GetClusterInfos() ([]*model.ClusterInfo, error) {
	myInfo := c.GetMyClusterInfo()
	snapshot := c.livePeersSnapshot()

	infos := make([]*model.ClusterInfo, 0, 1+len(snapshot))
	if myInfo != nil {
		infos = append(infos, myInfo)
	}
	for _, info := range snapshot {
		if myInfo != nil && info.Id == myInfo.Id {
			continue
		}
		infos = append(infos, info)
	}
	sort.Slice(infos, func(i, j int) bool {
		return infos[i].Id < infos[j].Id
	})
	return infos, nil
}

func (c *Cluster) sendPresenceBeacon(ctx context.Context, channel, kind string) error {
	env := &wireEnvelope{
		Version:  wireVersion,
		Kind:     kind,
		SourceID: c.GetClusterId(),
	}
	if kind == kindHello || kind == kindPing {
		data, err := json.Marshal(c.GetMyClusterInfo())
		if err != nil {
			return err
		}
		env.Props = map[string]string{
			presenceCapsPropKey: c.localCapabilities(),
		}
		env.Data = data
	}
	return c.sendEnvelope(ctx, channel, env, nil)
}

func (c *Cluster) scheduleHello(helloWakeCh chan<- struct{}) {
	if helloWakeCh == nil {
		return
	}
	select {
	case helloWakeCh <- struct{}{}:
	default:
	}
}

func (c *Cluster) handlePresenceEnvelope(ctx context.Context, env wireEnvelope) {
	if env.SourceID == "" || env.SourceID == c.GetClusterId() {
		return
	}

	switch env.Kind {
	case kindBye:
		c.removePeer(env.SourceID)
	case kindHello, kindPing:
		var info model.ClusterInfo
		if err := json.Unmarshal(env.Data, &info); err != nil {
			c.logWarn("Failed to decode cluster presence payload",
				mlog.String("kind", env.Kind),
				mlog.String("source_id", env.SourceID),
				mlog.Err(err),
			)
			return
		}
		info.Id = env.SourceID
		c.upsertPeer(&info, parsePeerCaps(env.Props), time.Now())

		if env.Kind == kindHello {
			replyCtx, cancel := context.WithTimeout(ctx, presenceSendTimeout)
			err := c.sendPresenceBeacon(replyCtx, c.nodeChannel(env.SourceID), kindPing)
			cancel()
			if err != nil && ctx.Err() == nil && !errors.Is(err, errMasterDBNotReady) {
				c.logDebug("Failed to reply with presence ping to peer hello",
					mlog.String("target_node_id", env.SourceID),
					mlog.Err(err),
				)
			}
		}
	}
}

func (c *Cluster) presenceLoop(ctx context.Context, helloWakeCh <-chan struct{}, broadcastCh string) {
	defer c.wg.Done()

	ticker := time.NewTicker(c.heartbeatInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-helloWakeCh:
			if ctx.Err() != nil {
				return
			}
			sendCtx, cancel := context.WithTimeout(ctx, presenceSendTimeout)
			err := c.sendPresenceBeacon(sendCtx, broadcastCh, kindHello)
			cancel()
			if err != nil && ctx.Err() == nil && !errors.Is(err, errMasterDBNotReady) {
				c.logDebug("Failed to broadcast cluster presence hello", mlog.Err(err))
			}
		case <-ticker.C:
			c.pruneExpiredPeers(time.Now())
			if !c.connected.Load() {
				continue
			}
			sendCtx, cancel := context.WithTimeout(ctx, presenceSendTimeout)
			err := c.sendPresenceBeacon(sendCtx, broadcastCh, kindPing)
			cancel()
			if err != nil && ctx.Err() == nil && !errors.Is(err, errMasterDBNotReady) {
				c.logDebug("Failed to broadcast cluster presence ping", mlog.Err(err))
			}
		}
	}
}

func (c *Cluster) sendBye(broadcastCh string) {
	if broadcastCh == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), byeSendTimeout)
	defer cancel()
	if err := c.sendPresenceBeacon(ctx, broadcastCh, kindBye); err != nil && !errors.Is(err, errMasterDBNotReady) {
		c.logDebug("Failed to broadcast cluster presence bye", mlog.Err(err))
	}
}

func (c *Cluster) discoveryLoop(ctx context.Context, clusterName, nodeID string, readyCh chan struct{}) {
	defer c.wg.Done()

	if c.host == nil || nodeID == "" {
		close(readyCh)
		return
	}
	st := c.host.Store()
	if st == nil {
		close(readyCh)
		return
	}
	cdStore := st.ClusterDiscovery()
	if cdStore == nil {
		close(readyCh)
		return
	}

	cd := &model.ClusterDiscovery{
		Id:          model.NewId(),
		Type:        model.CDSTypeApp,
		ClusterName: clusterName,
		Hostname:    nodeID,
	}

	register := func() bool {
		if err := cdStore.Cleanup(); err != nil && ctx.Err() == nil {
			c.logWarn("Cluster discovery failed to clean up outdated entries", mlog.Err(err))
		}
		if _, err := cdStore.Delete(cd); err != nil && ctx.Err() == nil {
			c.logWarn("Cluster discovery failed to delete stale entry",
				mlog.String("node_id", nodeID),
				mlog.Err(err),
			)
		}
		cd.CreateAt = 0
		cd.LastPingAt = 0
		if err := cdStore.Save(cd); err != nil {
			if ctx.Err() == nil {
				c.logWarn("Cluster discovery failed to save node entry",
					mlog.String("node_id", nodeID),
					mlog.Err(err),
				)
			}
			return false
		}
		return true
	}

	if ctx.Err() != nil {
		close(readyCh)
		return
	}

	registered := register()
	close(readyCh)

	defer func() {
		if !registered {
			return
		}
		if _, err := cdStore.Delete(cd); err != nil {
			c.logWarn("Cluster discovery failed to delete node entry on shutdown",
				mlog.String("node_id", nodeID),
				mlog.Err(err),
			)
		}
	}()

	ticker := time.NewTicker(platform.DiscoveryServiceWritePing)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !registered {
				registered = register()
				continue
			}
			if err := cdStore.SetLastPingAt(cd); err != nil && ctx.Err() == nil {
				c.logWarn("Cluster discovery failed to update last ping",
					mlog.String("node_id", nodeID),
					mlog.Err(err),
				)
			}
		}
	}
}
