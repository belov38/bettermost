// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	ScopedRunTokenPrefix     = "bmrt_"
	ScopedRunTokenSystemKey  = "agent_harness_scoped_token_key"
	DefaultScopedRunTokenTTL = 30 * time.Minute
	scopedTokenKeySize       = 32

	ScopeAttachmentsRead  = "attachments:read"
	ScopeAttachmentsWrite = "attachments:write"
	ScopeMCPRead          = "mcp:read"
	ScopeMCPWrite         = "mcp:write"
)

var DefaultScopedRunTokenScopes = []string{
	ScopeAttachmentsRead,
	ScopeAttachmentsWrite,
	ScopeMCPRead,
	ScopeMCPWrite,
}

var (
	ErrScopedTokenInvalid  = errors.New("invalid scoped run token")
	ErrScopedTokenExpired  = errors.New("scoped run token expired")
	ErrScopedTokenScope    = errors.New("scoped run token missing required scope")
	ErrScopedTokenRevoked  = errors.New("scoped run token revoked because run is no longer active")
	ErrScopedTokenMismatch = errors.New("scoped run token claims do not match database state")
)

// ScopedRunTokenClaims are HMAC-signed per-run claims issued to the runner for
// attachment transfer and Bettermost MCP access without exposing user sessions.
type ScopedRunTokenClaims struct {
	RunID          string   `json:"run_id"`
	ThreadID       string   `json:"thread_id"`
	EnvironmentID  string   `json:"environment_id"`
	OwnerUserID    string                 `json:"owner_user_id"`
	ChannelID      string                 `json:"channel_id"`
	RuntimeMode    model.AgentRuntimeMode `json:"runtime_mode,omitempty"`
	AllowedFileIDs []string               `json:"allowed_file_ids,omitempty"`
	Scopes         []string `json:"scopes"`
	IssuedAt       int64    `json:"iat"`
	ExpiresAt      int64    `json:"exp"`
}

func (c *ScopedRunTokenClaims) HasScope(scope string) bool {
	if c == nil || scope == "" {
		return false
	}
	return slices.Contains(c.Scopes, scope)
}

func (c *ScopedRunTokenClaims) AllowsFileID(fileID string) bool {
	if c == nil || fileID == "" {
		return false
	}
	return slices.Contains(c.AllowedFileIDs, fileID)
}

// VerifiedRunToken bundles validated token claims with the live master-DB run and thread rows.
type VerifiedRunToken struct {
	Claims *ScopedRunTokenClaims
	Run    *model.AgentRun
	Thread *model.AgentThread
}

// ScopedTokenKeyStore is the minimal SystemStore surface used by ScopedTokenSigner
// to share a cluster-wide 32-byte HMAC signing key across HA nodes.
type ScopedTokenKeyStore interface {
	GetByName(name string) (*model.System, error)
	SaveOrUpdate(system *model.System) error
}

type atomicSystemInserter interface {
	InsertIfExists(system *model.System) (*model.System, error)
}

// ScopedTokenOwnerChecker optionally validates that the token owner is still active
// (DeleteAt == 0) and still has live read access to the thread's channel.
type ScopedTokenOwnerChecker func(rctx request.CTX, ownerUserID, channelID string) error

// ScopedTokenSigner signs and verifies compact HMAC-SHA256 per-run tokens (`bmrt_<b64>.<sig>`).
type ScopedTokenSigner struct {
	mu           sync.Mutex
	key          []byte
	sysStore     ScopedTokenKeyStore
	ttl          time.Duration
	now          func() time.Time
	ownerChecker ScopedTokenOwnerChecker
}

// SetOwnerAccessChecker configures live owner deactivation & channel-access verification
// executed during VerifyScopedRunToken.
func (s *ScopedTokenSigner) SetOwnerAccessChecker(fn ScopedTokenOwnerChecker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ownerChecker = fn
}

// NewScopedTokenSigner creates a signer backed by the shared System store for HA clusters.
func NewScopedTokenSigner(sysStore ScopedTokenKeyStore, ttl time.Duration) *ScopedTokenSigner {
	if ttl <= 0 {
		ttl = DefaultScopedRunTokenTTL
	}
	return &ScopedTokenSigner{
		sysStore: sysStore,
		ttl:      ttl,
		now:      time.Now,
	}
}

// NewScopedTokenSignerWithKey creates a signer pinned to an explicit >=32-byte key (primarily for tests).
func NewScopedTokenSignerWithKey(key []byte, ttl time.Duration) (*ScopedTokenSigner, error) {
	if len(key) < scopedTokenKeySize {
		return nil, fmt.Errorf("scoped token signing key must be at least %d bytes", scopedTokenKeySize)
	}
	if ttl <= 0 {
		ttl = DefaultScopedRunTokenTTL
	}
	cp := make([]byte, len(key))
	copy(cp, key)
	return &ScopedTokenSigner{
		key: cp,
		ttl: ttl,
		now: time.Now,
	}, nil
}

func newEphemeralScopedTokenSigner(ttl time.Duration) *ScopedTokenSigner {
	key := make([]byte, scopedTokenKeySize)
	_, _ = rand.Read(key)
	s, _ := NewScopedTokenSignerWithKey(key, ttl)
	return s
}

func decodeScopedTokenKey(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty scoped token signing key")
	}
	if b, err := hex.DecodeString(trimmed); err == nil && len(b) >= scopedTokenKeySize {
		return b, nil
	}
	if b, err := base64.RawURLEncoding.Strict().DecodeString(trimmed); err == nil && len(b) >= scopedTokenKeySize {
		return b, nil
	}
	return nil, errors.New("invalid scoped token signing key encoding")
}

func (s *ScopedTokenSigner) resolveKey() ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if len(s.key) >= scopedTokenKeySize {
		return s.key, nil
	}
	if s.sysStore == nil {
		return nil, errors.New("scoped token signer has no key or system store")
	}

	if row, err := s.sysStore.GetByName(ScopedRunTokenSystemKey); err == nil && row != nil && row.Value != "" {
		if decoded, decErr := decodeScopedTokenKey(row.Value); decErr == nil {
			s.key = decoded
			return s.key, nil
		}
	} else if err != nil && !isStoreNotFound(err) {
		return nil, fmt.Errorf("read scoped token key from system store: %w", err)
	}

	candidate := make([]byte, scopedTokenKeySize)
	if _, err := rand.Read(candidate); err != nil {
		return nil, fmt.Errorf("generate scoped token key: %w", err)
	}
	encoded := hex.EncodeToString(candidate)
	sysRow := &model.System{
		Name:  ScopedRunTokenSystemKey,
		Value: encoded,
	}

	if atomicStore, ok := s.sysStore.(atomicSystemInserter); ok {
		persisted, err := atomicStore.InsertIfExists(sysRow)
		if err != nil {
			// Concurrent serializable race on another HA node: re-read winning row.
			if existing, getErr := s.sysStore.GetByName(ScopedRunTokenSystemKey); getErr == nil && existing != nil && existing.Value != "" {
				if decoded, decErr := decodeScopedTokenKey(existing.Value); decErr == nil {
					s.key = decoded
					return s.key, nil
				}
			}
			return nil, fmt.Errorf("persist scoped token key atomically: %w", err)
		}
		if persisted != nil && persisted.Value != "" {
			decoded, decErr := decodeScopedTokenKey(persisted.Value)
			if decErr != nil {
				return nil, fmt.Errorf("decode persisted scoped token key: %w", decErr)
			}
			s.key = decoded
			return s.key, nil
		}
	} else {
		if err := s.sysStore.SaveOrUpdate(sysRow); err != nil {
			return nil, fmt.Errorf("save scoped token key: %w", err)
		}
	}

	s.key = candidate
	return s.key, nil
}

func computeScopedTokenMAC(key []byte, payloadB64 string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(ScopedRunTokenPrefix))
	_, _ = mac.Write([]byte(payloadB64))
	return mac.Sum(nil)
}

// Sign encodes and HMAC-SHA256 signs a per-run scoped token.
func (s *ScopedTokenSigner) Sign(claims ScopedRunTokenClaims) (string, error) {
	if claims.RunID == "" || claims.ThreadID == "" || claims.EnvironmentID == "" ||
		claims.OwnerUserID == "" || claims.ChannelID == "" {
		return "", fmt.Errorf("%w: missing required claim fields", ErrScopedTokenInvalid)
	}
	if len(claims.Scopes) == 0 {
		return "", fmt.Errorf("%w: at least one scope is required", ErrScopedTokenInvalid)
	}

	key, err := s.resolveKey()
	if err != nil {
		return "", err
	}

	now := s.now().Unix()
	if claims.IssuedAt <= 0 {
		claims.IssuedAt = now
	}
	if claims.ExpiresAt <= 0 {
		ttlSec := int64(s.ttl.Seconds())
		if ttlSec <= 0 {
			ttlSec = int64(DefaultScopedRunTokenTTL.Seconds())
		}
		claims.ExpiresAt = claims.IssuedAt + ttlSec
	}

	rawJSON, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal scoped run token claims: %w", err)
	}

	payloadB64 := base64.RawURLEncoding.EncodeToString(rawJSON)
	sig := computeScopedTokenMAC(key, payloadB64)
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)

	return ScopedRunTokenPrefix + payloadB64 + "." + sigB64, nil
}

// ParseAndVerifySignature verifies token prefix, HMAC-SHA256 signature (constant-time),
// JSON payload integrity, required claims, and expiration without querying Postgres.
func (s *ScopedTokenSigner) ParseAndVerifySignature(rawToken string) (*ScopedRunTokenClaims, error) {
	if !strings.HasPrefix(rawToken, ScopedRunTokenPrefix) {
		return nil, ErrScopedTokenInvalid
	}
	body := strings.TrimPrefix(rawToken, ScopedRunTokenPrefix)
	dotIdx := strings.IndexByte(body, '.')
	if dotIdx <= 0 || dotIdx >= len(body)-1 || strings.IndexByte(body[dotIdx+1:], '.') != -1 {
		return nil, ErrScopedTokenInvalid
	}

	payloadB64 := body[:dotIdx]
	sigB64 := body[dotIdx+1:]

	gotSig, err := base64.RawURLEncoding.Strict().DecodeString(sigB64)
	if err != nil || len(gotSig) != sha256.Size {
		return nil, ErrScopedTokenInvalid
	}

	key, err := s.resolveKey()
	if err != nil {
		return nil, fmt.Errorf("resolve scoped token signing key: %w", err)
	}

	expectedSig := computeScopedTokenMAC(key, payloadB64)
	if !hmac.Equal(gotSig, expectedSig) {
		return nil, ErrScopedTokenInvalid
	}

	rawJSON, err := base64.RawURLEncoding.Strict().DecodeString(payloadB64)
	if err != nil {
		return nil, ErrScopedTokenInvalid
	}

	var claims ScopedRunTokenClaims
	if err := json.Unmarshal(rawJSON, &claims); err != nil {
		return nil, ErrScopedTokenInvalid
	}
	if claims.RunID == "" || claims.ThreadID == "" || claims.EnvironmentID == "" ||
		claims.OwnerUserID == "" || claims.ChannelID == "" {
		return nil, ErrScopedTokenInvalid
	}

	if claims.ExpiresAt <= s.now().Unix() {
		return nil, ErrScopedTokenExpired
	}

	return &claims, nil
}

// VerifyScopedRunToken verifies the HMAC signature, TTL, required scope, AND performs live
// master-DB revocation checks (run.Status.IsActive() plus thread/env/owner/channel binding).
func (s *ScopedTokenSigner) VerifyScopedRunToken(
	rctx request.CTX,
	st store.AgentHarnessStore,
	rawToken string,
	requiredScope string,
) (*VerifiedRunToken, error) {
	if st == nil {
		return nil, errors.New("agent harness store is nil")
	}

	claims, err := s.ParseAndVerifySignature(rawToken)
	if err != nil {
		return nil, err
	}

	if requiredScope != "" && !claims.HasScope(requiredScope) {
		return nil, ErrScopedTokenScope
	}

	masterCtx := store.RequestContextWithMaster(rctx)
	run, err := st.GetRun(masterCtx, claims.RunID)
	if err != nil {
		if isStoreNotFound(err) {
			return nil, ErrScopedTokenRevoked
		}
		return nil, fmt.Errorf("verify scoped run token load run: %w", err)
	}
	if !run.Status.IsActive() {
		return nil, ErrScopedTokenRevoked
	}
	if run.AgentThreadId != claims.ThreadID {
		return nil, ErrScopedTokenMismatch
	}

	thread, err := st.GetThread(masterCtx, run.AgentThreadId)
	if err != nil {
		if isStoreNotFound(err) {
			return nil, ErrScopedTokenRevoked
		}
		return nil, fmt.Errorf("verify scoped run token load thread: %w", err)
	}
	if thread.DeleteAt != 0 || thread.ArchivedAt != 0 {
		return nil, ErrScopedTokenRevoked
	}
	if thread.EnvironmentId != claims.EnvironmentID ||
		thread.OwnerUserId != claims.OwnerUserID ||
		thread.ChannelId != claims.ChannelID {
		return nil, ErrScopedTokenMismatch
	}

	s.mu.Lock()
	ownerChecker := s.ownerChecker
	s.mu.Unlock()
	if ownerChecker != nil {
		if err := ownerChecker(masterCtx, claims.OwnerUserID, claims.ChannelID); err != nil {
			return nil, err
		}
	}

	return &VerifiedRunToken{
		Claims: claims,
		Run:    run,
		Thread: thread,
	}, nil
}

// deriveHarnessAPIBaseURL computes the Bettermost `/api/v4` base URL for runners,
// preferring HarnessSettings.RunnerWSEndpointURL (private/tailnet endpoint) over
// ServiceSettings.SiteURL so scoped run tokens stay off public ingress when configured.
func deriveHarnessAPIBaseURL(cfg *model.Config) string {
	if cfg == nil {
		return ""
	}
	if wsURL := strings.TrimSpace(model.SafeDereference(cfg.HarnessSettings.RunnerWSEndpointURL)); wsURL != "" {
		if u, err := url.Parse(wsURL); err == nil && u.Host != "" {
			switch u.Scheme {
			case "wss":
				u.Scheme = "https"
			case "ws":
				u.Scheme = "http"
			case "https", "http":
			default:
				return ""
			}
			u.RawQuery = ""
			u.Fragment = ""
			p := strings.TrimRight(u.Path, "/")
			p = strings.TrimSuffix(p, "/api/v4/harness/runner/ws")
			p = strings.TrimSuffix(p, "/harness/runner/ws")
			u.Path = strings.TrimRight(p, "/") + "/api/v4"
			return u.String()
		}
	}
	if siteURL := strings.TrimSpace(model.SafeDereference(cfg.ServiceSettings.SiteURL)); siteURL != "" {
		if u, err := url.Parse(siteURL); err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" {
			u.RawQuery = ""
			u.Fragment = ""
			base := strings.TrimRight(u.String(), "/")
			if strings.HasSuffix(base, "/api/v4") {
				return base
			}
			return base + "/api/v4"
		}
	}
	return ""
}
