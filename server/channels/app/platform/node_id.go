// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package platform

import (
	"strings"

	"github.com/mattermost/mattermost/server/public/model"
)

const (
	NodeIDSourceConfig   = "config"
	NodeIDSourcePodName  = "pod_name"
	NodeIDSourceHostname = "hostname"
	NodeIDSourceRandom   = "random"
)

// ResolveNodeID picks this node's identity: the configured value, then the
// POD_NAME env var, then the hostname, then a random ID. Candidates are
// trimmed, the first non-empty one wins, and the result is truncated to
// model.AgentEnvConnectedNodeIdMaxRunes runes.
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
		id = string(r[:model.AgentEnvConnectedNodeIdMaxRunes])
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
