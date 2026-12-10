// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
)

const (
	wireVersion            = 1
	maxInlineNotifyBytes   = 7500
	defaultMaxPayloadBytes = 32 << 20 // 32 MiB
	defaultEventTTL        = 5 * time.Minute
	defaultCleanupInterval = 60 * time.Second
	cleanupBatchLimit      = 1000

	kindMessage    = "msg"
	kindRef        = "ref"
	kindHello      = "hello"
	kindPing       = "ping"
	kindBye        = "bye"
	kindConfig     = "cfg"
	kindRPCRequest = "rpc_req"
	kindRPCResult  = "rpc_res"
)

const maxClusterNameLen = 64

var (
	urlCredsPattern      = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^:@/\s]+):([^@/\s]+)@`)
	libpqPasswordPattern = regexp.MustCompile(`(?i)\bpassword\s*=\s*(?:'(?:\\.|[^'])*'|[^\s]+)`)
)

// wireEnvelope is the UTF-8 JSON envelope transmitted over PostgreSQL NOTIFY.
type wireEnvelope struct {
	Version  int                `json:"v"`
	Kind     string             `json:"k"`
	SourceID string             `json:"src"`
	Event    model.ClusterEvent `json:"ev,omitempty"`
	Props    map[string]string  `json:"p,omitempty"`
	Data     []byte             `json:"d,omitempty"`
	RefID    string             `json:"id,omitempty"`
	ReqID    string             `json:"req,omitempty"`
	Op       string             `json:"op,omitempty"`
	Overflow bool               `json:"ovf,omitempty"`
	Err      string             `json:"err,omitempty"`
}

// storedClusterMessage is the JSON body written to clusterevents.payload
// when a ClusterMessage exceeds maxInlineNotifyBytes.
type storedClusterMessage struct {
	Event model.ClusterEvent `json:"ev"`
	Props map[string]string  `json:"p,omitempty"`
	Data  []byte             `json:"d,omitempty"`
}

// normalizeClusterName trims whitespace, defaults empty names to "default",
// and bounds oversized names to <= 64 bytes and <= 64 UTF-8 runes with a
// deterministic SHA-256 suffix so they fit VARCHAR(64) columns safely.
func normalizeClusterName(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "default"
	}
	if len(name) <= maxClusterNameLen && utf8.RuneCountInString(name) <= maxClusterNameLen {
		return name
	}

	sum := sha256.Sum256([]byte(name))
	suffix := "_" + hex.EncodeToString(sum[:8]) // 17 ASCII bytes
	maxPrefix := maxClusterNameLen - len(suffix)

	var b strings.Builder
	b.Grow(maxClusterNameLen)
	for _, r := range name {
		rLen := utf8.RuneLen(r)
		if rLen < 0 || b.Len()+rLen > maxPrefix {
			break
		}
		b.WriteRune(r)
	}
	b.WriteString(suffix)
	return b.String()
}

// broadcastChannelName returns the valid lowercase PostgreSQL LISTEN/NOTIFY
// broadcast channel identifier for the given cluster name (27 chars).
func broadcastChannelName(clusterName string) string {
	norm := normalizeClusterName(clusterName)
	sum := sha256.Sum256([]byte(norm))
	return "bm_cluster_" + hex.EncodeToString(sum[:8])
}

// nodeChannelName returns the valid lowercase PostgreSQL LISTEN/NOTIFY
// per-node channel identifier for the given cluster name and node ID (24 chars).
func nodeChannelName(clusterName, nodeID string) string {
	norm := normalizeClusterName(clusterName)
	sum := sha256.Sum256([]byte(norm + "\x00" + nodeID))
	return "bm_node_" + hex.EncodeToString(sum[:8])
}

func encodeWireEnvelope(env *wireEnvelope) ([]byte, error) {
	if env.Version == 0 {
		env.Version = wireVersion
	}
	return json.Marshal(env)
}

func decodeWireEnvelope(raw string) (*wireEnvelope, error) {
	var env wireEnvelope
	if err := json.Unmarshal([]byte(raw), &env); err != nil {
		return nil, err
	}
	return &env, nil
}

func encodeStoredClusterMessage(msg *storedClusterMessage) ([]byte, error) {
	return json.Marshal(msg)
}

func decodeStoredClusterMessage(raw []byte) (*model.ClusterMessage, error) {
	var stored storedClusterMessage
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, err
	}
	return &model.ClusterMessage{
		Event: stored.Event,
		Props: stored.Props,
		Data:  stored.Data,
	}, nil
}

// redactDSN strips any raw DSN string or embedded password tokens from log/error text.
func redactDSN(text, rawDSN string) string {
	out := text
	if rawDSN != "" && strings.Contains(out, rawDSN) {
		out = strings.ReplaceAll(out, rawDSN, model.FakeSetting)
	}
	out = urlCredsPattern.ReplaceAllString(out, "${1}****:****@")
	out = libpqPasswordPattern.ReplaceAllString(out, "password=****")
	return out
}

func isCacheInvalidationEvent(event model.ClusterEvent) bool {
	if event == model.ClusterEventInvalidateAllCaches ||
		event == model.ClusterEventClearSessionCacheForUser ||
		event == model.ClusterEventClearSessionCacheForAllUsers {
		return true
	}
	return strings.HasPrefix(string(event), "inv_")
}

func isCacheInvalidationEnvelope(env *wireEnvelope) bool {
	if env == nil {
		return false
	}
	switch env.Kind {
	case kindRef:
		// Cannot inspect inner event without DB fetch on the listener loop; heal conservatively.
		return true
	case kindMessage:
		return isCacheInvalidationEvent(env.Event)
	default:
		return false
	}
}
