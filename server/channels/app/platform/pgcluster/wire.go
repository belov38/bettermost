// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package pgcluster

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"regexp"
	"sort"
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
	cleanupSweepBudget     = 5 * time.Second
	cleanupMaxBatches      = 50

	macKeyDomainPrefix    = "bettermost-pgcluster-mac-v1:"
	encKeyDomainPrefix    = "bettermost-pgcluster-enc-v1:"
	p2pEncKeyDomainPrefix = "bettermost-pgcluster-p2p-enc-v1:"
	wireMACBytes          = 16

	kindMessage    = "msg"
	kindRef        = "ref"
	kindP2P        = "p2p"
	kindHello      = "hello"
	kindPing       = "ping"
	kindBye        = "bye"
	kindConfig     = "cfg"
	kindRPCRequest = "rpc_req"
	kindRPCResult  = "rpc_res"

	// Peer capability tokens advertised in presence beacon Props["caps"].
	// Older Slice 1A peers ignore unknown Props on hello/ping envelopes, enabling
	// zero-downtime rolling upgrades between legacy and Slice 1B+ pods.
	CapP2PEncryption     = "p2p_enc"
	CapAgentRunnerRouter = "agent_router_v1"

	presenceCapsPropKey = "caps"
	agentRunnerCmdEvent = model.ClusterEvent("agent_runner_cmd")
	agentRunnerRepEvent = model.ClusterEvent("agent_runner_reply")
)

const maxClusterNameLen = 64

var (
	urlCredsPattern      = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^:@/\s]+):([^@/\s]+)@`)
	libpqPasswordPattern = regexp.MustCompile(`(?i)\bpassword\s*=\s*(?:'(?:\\.|[^'])*'|[^\s]+)`)
)

type legacyRefSlot struct {
	done chan struct{}
	msg  *model.ClusterMessage // populated only when decoded untagged ref is a plugin event
}

// wireEnvelope is the UTF-8 JSON envelope transmitted over PostgreSQL NOTIFY.
type wireEnvelope struct {
	Version    int                `json:"v"`
	Kind       string             `json:"k"`
	SourceID   string             `json:"src"`
	Event      model.ClusterEvent `json:"ev,omitempty"`
	Props      map[string]string  `json:"p,omitempty"`
	Data       []byte             `json:"d,omitempty"`
	RefID      string             `json:"id,omitempty"`
	ReqID      string             `json:"req,omitempty"`
	Op         string             `json:"op,omitempty"`
	Overflow   bool               `json:"ovf,omitempty"`
	Err        string             `json:"err,omitempty"`
	MAC        string             `json:"mac,omitempty"`
	legacySlot *legacyRefSlot     `json:"-"`
	waitSlot   *legacyRefSlot     `json:"-"`
}

// storedClusterMessage is the JSON body written to clusterevents.payload
// when a ClusterMessage exceeds maxInlineNotifyBytes.
type storedClusterMessage struct {
	Event model.ClusterEvent `json:"ev"`
	Props map[string]string  `json:"p,omitempty"`
	Data  []byte             `json:"d,omitempty"`
}

// rawClusterName trims whitespace and defaults empty names to "default"
// without truncating, preserving full cluster-name uniqueness for hashed
// channels, advisory lock keys, and domain-separated key derivation.
func rawClusterName(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "default"
	}
	return name
}

// normalizeClusterName trims whitespace, defaults empty names to "default",
// and bounds oversized names to <= 64 bytes and <= 64 UTF-8 runes with a
// deterministic SHA-256 suffix so they fit VARCHAR(64) columns safely.
func normalizeClusterName(raw string) string {
	name := rawClusterName(raw)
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
	full := rawClusterName(clusterName)
	sum := sha256.Sum256([]byte(full))
	return "bm_cluster_" + hex.EncodeToString(sum[:8])
}

// nodeChannelName returns the valid lowercase PostgreSQL LISTEN/NOTIFY
// per-node channel identifier for the given cluster name and node ID (24 chars).
func nodeChannelName(clusterName, nodeID string) string {
	full := rawClusterName(clusterName)
	sum := sha256.Sum256([]byte(full + "\x00" + nodeID))
	return "bm_node_" + hex.EncodeToString(sum[:8])
}

func deriveClusterSubkey(prefix string, authKey []byte, fullClusterName string) []byte {
	if len(authKey) == 0 {
		return nil
	}
	h := sha256.New()
	h.Write([]byte(prefix))
	h.Write(authKey)
	h.Write([]byte{0})
	h.Write([]byte(fullClusterName))
	return h.Sum(nil)
}

func deriveClusterMACKey(authKey []byte, fullClusterName string) []byte {
	return deriveClusterSubkey(macKeyDomainPrefix, authKey, fullClusterName)
}

func deriveClusterEncKey(authKey []byte, fullClusterName string) []byte {
	return deriveClusterSubkey(encKeyDomainPrefix, authKey, fullClusterName)
}

func deriveClusterP2PEncKey(authKey []byte, fullClusterName string) []byte {
	return deriveClusterSubkey(p2pEncKeyDomainPrefix, authKey, fullClusterName)
}

func writeMACField(mac hash.Hash, b []byte) {
	var lenBuf [8]byte
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(b)))
	_, _ = mac.Write(lenBuf[:])
	_, _ = mac.Write(b)
}

func computeEnvelopeMACTag(macKey []byte, channel, fullClusterName string, env *wireEnvelope) []byte {
	mac := hmac.New(sha256.New, macKey)
	writeMACField(mac, []byte(channel))
	writeMACField(mac, []byte(fullClusterName))
	var verBuf [8]byte
	binary.BigEndian.PutUint64(verBuf[:], uint64(env.Version))
	_, _ = mac.Write(verBuf[:])
	writeMACField(mac, []byte(env.Kind))
	writeMACField(mac, []byte(env.SourceID))
	writeMACField(mac, []byte(env.Event))

	var propCount [8]byte
	binary.BigEndian.PutUint64(propCount[:], uint64(len(env.Props)))
	_, _ = mac.Write(propCount[:])
	if len(env.Props) > 0 {
		keys := make([]string, 0, len(env.Props))
		for k := range env.Props {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			writeMACField(mac, []byte(k))
			writeMACField(mac, []byte(env.Props[k]))
		}
	}

	writeMACField(mac, env.Data)
	writeMACField(mac, []byte(env.RefID))
	writeMACField(mac, []byte(env.ReqID))
	writeMACField(mac, []byte(env.Op))
	if env.Overflow {
		_, _ = mac.Write([]byte{1})
	} else {
		_, _ = mac.Write([]byte{0})
	}
	writeMACField(mac, []byte(env.Err))

	sum := mac.Sum(nil)
	tag := make([]byte, wireMACBytes)
	copy(tag, sum[:wireMACBytes])
	return tag
}

func computeEnvelopeMAC(macKey []byte, channel, fullClusterName string, env *wireEnvelope) string {
	return base64.RawURLEncoding.EncodeToString(computeEnvelopeMACTag(macKey, channel, fullClusterName, env))
}

func verifyEnvelopeMAC(macKey []byte, channel, fullClusterName string, env *wireEnvelope) bool {
	if env == nil || env.MAC == "" {
		return false
	}
	got, err := base64.RawURLEncoding.DecodeString(env.MAC)
	if err != nil || len(got) != wireMACBytes {
		return false
	}
	expected := computeEnvelopeMACTag(macKey, channel, fullClusterName, env)
	return hmac.Equal(got, expected)
}

func rpcPayloadAAD(fullClusterName, reqID, op string) []byte {
	return []byte(fullClusterName + "\x00" + reqID + "\x00" + op)
}

func encryptRPCPayload(encKey []byte, fullClusterName, reqID, op string, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	aad := rpcPayloadAAD(fullClusterName, reqID, op)
	return gcm.Seal(nonce, nonce, plaintext, aad), nil
}

func decryptRPCPayload(encKey []byte, fullClusterName, reqID, op string, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonceSize := gcm.NonceSize()
	if len(ciphertext) < nonceSize+gcm.Overhead() {
		return nil, errors.New("encrypted RPC payload too short")
	}
	nonce := ciphertext[:nonceSize]
	sealed := ciphertext[nonceSize:]
	aad := rpcPayloadAAD(fullClusterName, reqID, op)
	return gcm.Open(nil, nonce, sealed, aad)
}

func p2pPayloadAAD(fullClusterName, channel, sourceID, msgID string) []byte {
	return []byte(fullClusterName + "\x00" + channel + "\x00" + sourceID + "\x00" + msgID)
}

func encryptP2PPayload(encKey []byte, fullClusterName, channel, sourceID, msgID string, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}
	aad := p2pPayloadAAD(fullClusterName, channel, sourceID, msgID)
	return gcm.Seal(nonce, nonce, plaintext, aad), nil
}

func decryptP2PPayload(encKey []byte, fullClusterName, channel, sourceID, msgID string, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(encKey)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonceSize := gcm.NonceSize()
	if len(ciphertext) < nonceSize+gcm.Overhead() {
		return nil, errors.New("encrypted P2P payload too short")
	}
	nonce := ciphertext[:nonceSize]
	sealed := ciphertext[nonceSize:]
	aad := p2pPayloadAAD(fullClusterName, channel, sourceID, msgID)
	return gcm.Open(nil, nonce, sealed, aad)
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
