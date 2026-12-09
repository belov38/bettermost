// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
)

const nodeIDDigestHexLen = 16 // 8 bytes of SHA-256 -> 16 hex chars

const (
	NodeIDSourceConfig   = "config"
	NodeIDSourcePodName  = "pod_name"
	NodeIDSourceHostname = "hostname"
	NodeIDSourceRandom   = "random"
)

// ResolveNodeID picks this node's identity: the configured value, then the
// POD_NAME env var, then the hostname, then a random ID. Candidates are
// trimmed, the first non-empty one wins, and values exceeding
// model.AgentEnvConnectedNodeIdMaxRunes runes are bounded by keeping a prefix
// plus a SHA-256 digest of the full value so distinct oversized IDs never collide.
func ResolveNodeID(configured string, getenv func(string) string, hostname func() (string, error), newID func() string) (string, string) {
	var id, source string
	switch {
	case strings.TrimSpace(configured) != "":
		id, source = strings.TrimSpace(configured), NodeIDSourceConfig
	case strings.TrimSpace(getenv("POD_NAME")) != "":
		id, source = strings.TrimSpace(getenv("POD_NAME")), NodeIDSourcePodName
	default:
		if h, err := hostname(); err == nil && strings.TrimSpace(h) != "" {
			id, source = strings.TrimSpace(h), NodeIDSourceHostname
		} else {
			id, source = strings.TrimSpace(newID()), NodeIDSourceRandom
		}
	}
	if r := []rune(id); len(r) > model.AgentEnvConnectedNodeIdMaxRunes {
		sum := sha256.Sum256([]byte(id))
		prefixLen := model.AgentEnvConnectedNodeIdMaxRunes - nodeIDDigestHexLen - 1
		prefix := strings.TrimSpace(string(r[:prefixLen]))
		id = prefix + "-" + hex.EncodeToString(sum[:nodeIDDigestHexLen/2])
	}
	return id, source
}

// NodeID returns this pod's identity, resolved once at startup.
func (ps *PlatformService) NodeID() string {
	return ps.nodeID
}

// NodeIDSource returns how NodeID was resolved (config, pod_name, hostname, random).
func (ps *PlatformService) NodeIDSource() string {
	return ps.nodeIDSource
}
