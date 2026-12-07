// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	// RequestSecretMCPToolName is the MCP tool name exposed to agent runs to
	// request a credential privately from the owning user.
	RequestSecretMCPToolName = "request_secret"

	// ApplySecretRefMCPToolName is the trusted MCP tool name that consumes a
	// one-use secret_ref and persists the decrypted secret directly into the
	// owner's encrypted workspace environment without returning plaintext.
	ApplySecretRefMCPToolName = "bettermost_apply_secret_ref"

	// SecretRequestIDPrefix prefixes every pending secret request identifier.
	SecretRequestIDPrefix = "sreq_"
	// SecretRefPrefix prefixes every cryptographically random one-use secret reference.
	SecretRefPrefix = "sec_"

	secretRequestIDRandomBytes = 16 // 32 hex chars
	secretRefRandomBytes       = 24 // 48 hex chars (192 bits of entropy)
	secretEncryptionKeyBytes   = 32 // AES-256

	secretRequestKeyDerivationDomain = "bettermost:agent_secret_request:aes-256-gcm:v1"

	// DefaultSecretRequestTTL is how long a pending secret prompt waits for the user.
	DefaultSecretRequestTTL = 15 * time.Minute
	// MaxSecretRequestTTL caps any caller-specified request TTL.
	MaxSecretRequestTTL = 30 * time.Minute
	// DefaultSecretRefTTL is how long an unconsumed one-use secretRef remains valid.
	DefaultSecretRefTTL = 15 * time.Minute
	// DefaultSecretRequestPollInterval is the DB poll interval for cross-node HA resolution.
	DefaultSecretRequestPollInterval = 200 * time.Millisecond

	// MaxSecretValueBytes caps the raw plaintext secret value accepted.
	MaxSecretValueBytes = 12 * 1024 // 12 KiB (under the 16 KiB HTTP body cap)

	maxSecretRequestsPerUser       = 20
	maxTrackedSecretRequests       = 5000
	secretRequestTerminalRetention = 5 * time.Minute

	maxSecretTitleLen       = 160
	maxSecretDescriptionLen = 1000
	maxSecretFieldLabelLen  = 120
	maxSecretPlaceholderLen = 120
	maxSecretNameLen        = 128
)

var validApplySecretNameRe = regexp.MustCompile(`^[A-Z][A-Z0-9_]{1,63}$`)

// SecretRequestState represents the lifecycle state of a human-in-the-loop secret prompt.
type SecretRequestState string

const (
	SecretRequestStatePending   SecretRequestState = "pending"
	SecretRequestStateSubmitted SecretRequestState = "submitted"
	SecretRequestStateDeclined  SecretRequestState = "declined"
	SecretRequestStateExpired   SecretRequestState = "expired"
)

var (
	ErrSecretRequestNotFound        = errors.New("secret request not found")
	ErrSecretRequestForbidden       = errors.New("secret request belongs to another user")
	ErrSecretRequestAlreadyResolved = errors.New("secret request was already resolved")
	ErrSecretRequestExpired         = errors.New("secret request expired")
	ErrSecretRequestInvalidInput    = errors.New("invalid secret request input")
	ErrSecretRequestTooLarge        = errors.New("secret value exceeds maximum allowed size")
	ErrSecretRequestLimitReached    = errors.New("too many pending secret requests for user")
	ErrSecretRefInvalid             = errors.New("invalid secret reference format")
	ErrSecretRefUnavailable         = errors.New("secret reference does not exist, was already consumed, or does not match scope")
	ErrSecretRefExpired             = errors.New("secret reference expired")
	ErrSecretRefRestoreFailed       = errors.New("failed to restore secret reference after apply failure")
)

// SecretRequest is the sanitized public metadata for a pending/resolved secret prompt.
// It NEVER contains the secret value or its one-use secretRef.
type SecretRequest struct {
	ID          string             `json:"id"`
	ThreadID    string             `json:"thread_id"`
	RunID       string             `json:"run_id"`
	OwnerUserID string             `json:"owner_user_id"`
	Title       string             `json:"title"`
	Description string             `json:"description,omitempty"`
	FieldLabel  string             `json:"field_label"`
	Placeholder string             `json:"placeholder,omitempty"`
	SecretName  string             `json:"secret_name"`
	State       SecretRequestState `json:"state"`
	CreatedAt   int64              `json:"created_at"`
	ExpiresAt   int64              `json:"expires_at"`
}

func secretRequestFromModel(row *model.AgentSecretRequest) *SecretRequest {
	if row == nil {
		return nil
	}
	return &SecretRequest{
		ID:          row.Id,
		ThreadID:    row.ThreadId,
		RunID:       row.RunId,
		OwnerUserID: row.OwnerUserId,
		Title:       row.Title,
		Description: row.Description,
		FieldLabel:  row.FieldLabel,
		Placeholder: row.Placeholder,
		SecretName:  row.SecretName,
		State:       SecretRequestState(row.State),
		CreatedAt:   row.CreateAt,
		ExpiresAt:   row.ExpiresAt,
	}
}

// CreateSecretRequestParams defines the prompt metadata requested by an agent tool.
type CreateSecretRequestParams struct {
	ThreadID    string
	RunID       string
	OwnerUserID string
	Title       string
	Description string
	FieldLabel  string
	Placeholder string
	SecretName  string
	TTL         time.Duration
}

// SecretRequestOutcome is delivered to the blocked agent tool once the request resolves.
// It NEVER carries the plaintext secret value—only a status and, on submit, a one-use secretRef.
type SecretRequestOutcome struct {
	Status     SecretRequestState `json:"status"`
	SecretRef  string             `json:"secret_ref,omitempty"`
	SecretName string             `json:"secret_name"`
}

// SecretApplier persists secret values directly into an owner's workspace environment
// without returning plaintext to the LLM. Satisfied by *Orchestrator.
type SecretApplier interface {
	SyncEnvironmentSecrets(rctx request.CTX, ownerUserID string, set map[string]string, del []string) ([]string, error)
}

var _ SecretApplier = (*Orchestrator)(nil)

type secretRequestRecord struct {
	meta       SecretRequest
	expiresAt  time.Time
	terminalAt time.Time
	waitCh     chan SecretRequestOutcome
	doneCh     chan struct{}
	resolved   bool
}

func (r *secretRequestRecord) resolveLocked(now time.Time, state SecretRequestState, secretRef string) {
	if r.resolved {
		return
	}
	r.resolved = true
	r.meta.State = state
	r.terminalAt = now
	outcome := SecretRequestOutcome{
		Status:     state,
		SecretName: r.meta.SecretName,
	}
	if state == SecretRequestStateSubmitted {
		outcome.SecretRef = secretRef
	}
	r.waitCh <- outcome
	close(r.waitCh)
	close(r.doneCh)
}

type encryptedSecretEntry struct {
	ciphertext  []byte
	nonce       []byte
	threadID    string
	ownerUserID string
	secretName  string
	expiresAt   time.Time
}

func (e *encryptedSecretEntry) wipe() {
	if e == nil {
		return
	}
	clear(e.ciphertext)
	clear(e.nonce)
	e.ciphertext = nil
	e.nonce = nil
}

// SecretRequestManagerOption configures a SecretRequestManager.
type SecretRequestManagerOption func(*SecretRequestManager)

// WithSecretRequestStore backs the manager with a shared HA store.AgentHarnessStore.
func WithSecretRequestStore(s store.AgentHarnessStore) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		m.store = s
	}
}

// WithSecretRequestSigner derives the AES-256-GCM encryption key deterministically
// from the shared cluster ScopedTokenSigner key via HMAC-SHA256 domain separation.
func WithSecretRequestSigner(signer *ScopedTokenSigner) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		m.signer = signer
	}
}

// WithSecretRequestClusterKey derives the AES-256-GCM encryption key deterministically
// from an explicit shared cluster key (e.g. AtRestEncryptKey or test key) via HMAC-SHA256.
func WithSecretRequestClusterKey(key []byte) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if len(key) > 0 {
			cp := make([]byte, len(key))
			copy(cp, key)
			m.clusterKey = cp
		}
	}
}

// WithSecretRequestClusterSecret derives the AES-256-GCM encryption key deterministically
// from a shared cluster secret string (such as SqlSettings.AtRestEncryptKey).
func WithSecretRequestClusterSecret(secret string) SecretRequestManagerOption {
	trimmed := strings.TrimSpace(secret)
	if trimmed == "" {
		return func(*SecretRequestManager) {}
	}
	return WithSecretRequestClusterKey([]byte(trimmed))
}

// WithSecretRequestPollInterval overrides the cross-node DB poll interval (default 200ms).
func WithSecretRequestPollInterval(d time.Duration) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if d > 0 {
			m.pollInterval = d
		}
	}
}

// WithSecretRequestLogger sets the logger used for background store operations.
func WithSecretRequestLogger(logger mlog.LoggerIFace) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if logger != nil {
			m.log = logger
		}
	}
}

// WithSecretRequestClock overrides the clock used for TTL calculation (useful for tests).
func WithSecretRequestClock(nowFn func() time.Time) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if nowFn != nil {
			m.nowFn = nowFn
		}
	}
}

// WithSecretRequestDefaultTTL overrides the default pending-request TTL.
func WithSecretRequestDefaultTTL(ttl time.Duration) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if ttl > 0 {
			m.defaultRequestTTL = ttl
		}
	}
}

// WithSecretRefTTL overrides the TTL for unconsumed one-use secretRefs.
func WithSecretRefTTL(ttl time.Duration) SecretRequestManagerOption {
	return func(m *SecretRequestManager) {
		if ttl > 0 {
			m.secretRefTTL = ttl
		}
	}
}

// SecretRequestManager manages zero-leak human-in-the-loop secret requests and
// one-use AES-256-GCM encrypted secret references.
//
// In HA deployments (when backed by store.AgentHarnessStore + a shared cluster key
// or ScopedTokenSigner), pending request metadata and AES-256-GCM ciphertext are
// persisted in Postgres so any cluster replica can list, submit, decline, wake
// blocked runs, and atomically consume one-use secretRefs.
//
// Security invariants:
//   - Plaintext secrets are NEVER persisted to any database or written to any log.
//   - Secrets are encrypted using AES-256-GCM with random nonces and AAD bound to
//     (secretRef, threadID, ownerUserID), using a key derived from the shared cluster
//     secret via HMAC-SHA256 domain separation (falling back to an ephemeral random
//     key only in isolated unit tests without a cluster key or signer).
//   - Plaintext byte slices are zeroed immediately after encryption and consumption.
//   - Every secretRef is strictly one-use (atomically read and wiped on first valid consumption).
//   - Only the owning user can view, submit, or decline a pending request.
type SecretRequestManager struct {
	store             store.AgentHarnessStore
	signer            *ScopedTokenSigner
	clusterKey        []byte
	log               mlog.LoggerIFace
	nowFn             func() time.Time
	defaultRequestTTL time.Duration
	secretRefTTL      time.Duration
	pollInterval      time.Duration

	aeadMu sync.Mutex
	aead   cipher.AEAD

	mu       sync.Mutex
	requests map[string]*secretRequestRecord
	secrets  map[string]*encryptedSecretEntry
}

// NewSecretRequestManager creates a new SecretRequestManager. When no cluster key or
// ScopedTokenSigner option is supplied, an ephemeral per-process 32-byte AES-256-GCM
// key is generated for isolated unit tests.
func NewSecretRequestManager(opts ...SecretRequestManagerOption) *SecretRequestManager {
	m := &SecretRequestManager{
		nowFn:             time.Now,
		defaultRequestTTL: DefaultSecretRequestTTL,
		secretRefTTL:      DefaultSecretRefTTL,
		pollInterval:      DefaultSecretRequestPollInterval,
		requests:          make(map[string]*secretRequestRecord),
		secrets:           make(map[string]*encryptedSecretEntry),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(m)
		}
	}
	if len(m.clusterKey) == 0 && m.signer == nil {
		// Isolated test mode: eagerly initialize ephemeral per-process key.
		aead, err := newAESGCMAEAD(nil)
		if err != nil {
			panic(fmt.Sprintf("agents: failed to initialize ephemeral AES-256-GCM cipher: %v", err))
		}
		m.aead = aead
	}
	return m
}

func deriveSecretRequestAESKey(masterKey []byte) []byte {
	mac := hmac.New(sha256.New, masterKey)
	_, _ = mac.Write([]byte(secretRequestKeyDerivationDomain))
	return mac.Sum(nil) // 32 bytes (AES-256)
}

func newAESGCMAEAD(masterKey []byte) (cipher.AEAD, error) {
	var aesKey []byte
	if len(masterKey) > 0 {
		aesKey = deriveSecretRequestAESKey(masterKey)
	} else {
		aesKey = make([]byte, secretEncryptionKeyBytes)
		if _, err := rand.Read(aesKey); err != nil {
			return nil, fmt.Errorf("generate ephemeral AES-256 key: %w", err)
		}
	}
	defer clear(aesKey)

	block, err := aes.NewCipher(aesKey)
	if err != nil {
		return nil, fmt.Errorf("initialize AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("initialize AES-GCM: %w", err)
	}
	return aead, nil
}

func (m *SecretRequestManager) resolveAEAD() (cipher.AEAD, error) {
	m.aeadMu.Lock()
	defer m.aeadMu.Unlock()

	if m.aead != nil {
		return m.aead, nil
	}

	var masterKey []byte
	switch {
	case len(m.clusterKey) > 0:
		masterKey = m.clusterKey
	case m.signer != nil:
		resolved, err := m.signer.resolveKey()
		if err != nil {
			return nil, fmt.Errorf("resolve cluster key for secret requests: %w", err)
		}
		masterKey = resolved
	}

	aead, err := newAESGCMAEAD(masterKey)
	if err != nil {
		return nil, err
	}
	m.aead = aead
	return m.aead, nil
}

func (m *SecretRequestManager) logger() mlog.LoggerIFace {
	if m != nil && m.log != nil {
		return m.log
	}
	l, _ := mlog.NewLogger()
	return l
}

func (m *SecretRequestManager) masterRequestContext(rctx request.CTX) request.CTX {
	if rctx != nil {
		return store.RequestContextWithMaster(rctx)
	}
	return store.RequestContextWithMaster(request.EmptyContext(m.logger()))
}

func (m *SecretRequestManager) masterContextFromCtx(ctx context.Context) request.CTX {
	var rctx request.CTX = request.EmptyContext(m.logger())
	if ctx != nil {
		rctx = rctx.WithContext(ctx)
	}
	return store.RequestContextWithMaster(rctx)
}

func (m *SecretRequestManager) now() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now()
}

func randomPrefixedHex(prefix string, byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	out := prefix + hex.EncodeToString(buf)
	clear(buf)
	return out, nil
}

func secretRefAAD(secretRef, threadID, ownerUserID string) []byte {
	return []byte(secretRef + "\x00" + threadID + "\x00" + ownerUserID)
}

func isValidSecretRefFormat(ref string) bool {
	if !strings.HasPrefix(ref, SecretRefPrefix) {
		return false
	}
	hexPart := ref[len(SecretRefPrefix):]
	if len(hexPart) != secretRefRandomBytes*2 {
		return false
	}
	for i := 0; i < len(hexPart); i++ {
		c := hexPart[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func (m *SecretRequestManager) sweepLocked(now time.Time) {
	for id, rec := range m.requests {
		if !rec.resolved && !now.Before(rec.expiresAt) {
			rec.resolveLocked(now, SecretRequestStateExpired, "")
		}
		if rec.resolved && !rec.terminalAt.IsZero() && now.Sub(rec.terminalAt) > secretRequestTerminalRetention {
			delete(m.requests, id)
		}
	}
	for ref, entry := range m.secrets {
		if !now.Before(entry.expiresAt) {
			entry.wipe()
			delete(m.secrets, ref)
		}
	}
}

// CreateRequest registers a new pending SecretRequest (persisting to the shared HA store
// when configured) and returns a buffered wait channel that yields exactly one
// SecretRequestOutcome when the owner submits, declines, the TTL elapses, or ctx is canceled.
func (m *SecretRequestManager) CreateRequest(ctx context.Context, params CreateSecretRequestParams) (*SecretRequest, <-chan SecretRequestOutcome, error) {
	if m == nil {
		return nil, nil, ErrSecretRequestInvalidInput
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}

	threadID := strings.TrimSpace(params.ThreadID)
	runID := strings.TrimSpace(params.RunID)
	ownerUserID := strings.TrimSpace(params.OwnerUserID)
	title := strings.TrimSpace(params.Title)
	description := strings.TrimSpace(params.Description)
	fieldLabel := strings.TrimSpace(params.FieldLabel)
	placeholder := strings.TrimSpace(params.Placeholder)
	secretName := strings.TrimSpace(params.SecretName)

	if threadID == "" || runID == "" || ownerUserID == "" || title == "" || secretName == "" {
		return nil, nil, ErrSecretRequestInvalidInput
	}
	if len(title) > maxSecretTitleLen ||
		len(description) > maxSecretDescriptionLen ||
		len(fieldLabel) > maxSecretFieldLabelLen ||
		len(placeholder) > maxSecretPlaceholderLen ||
		len(secretName) > maxSecretNameLen {
		return nil, nil, ErrSecretRequestInvalidInput
	}
	if fieldLabel == "" {
		fieldLabel = title
	}

	ttl := params.TTL
	if ttl <= 0 {
		ttl = m.defaultRequestTTL
	}
	if ttl > MaxSecretRequestTTL {
		ttl = MaxSecretRequestTTL
	}

	reqID, err := randomPrefixedHex(SecretRequestIDPrefix, secretRequestIDRandomBytes)
	if err != nil {
		return nil, nil, err
	}

	now := m.now()
	expiresAt := now.Add(ttl)

	if m.store != nil {
		masterCtx := m.masterContextFromCtx(ctx)
		existingPending, listErr := m.store.ListPendingSecretRequests(masterCtx, threadID, ownerUserID, now.UnixMilli())
		if listErr != nil {
			return nil, nil, listErr
		}
		if len(existingPending) >= maxSecretRequestsPerUser {
			return nil, nil, ErrSecretRequestLimitReached
		}

		dbRow := &model.AgentSecretRequest{
			Id:          reqID,
			ThreadId:    threadID,
			RunId:       runID,
			OwnerUserId: ownerUserID,
			Title:       title,
			Description: description,
			FieldLabel:  fieldLabel,
			Placeholder: placeholder,
			SecretName:  secretName,
			State:       string(SecretRequestStatePending),
			ExpiresAt:   expiresAt.UnixMilli(),
			CreateAt:    now.UnixMilli(),
		}
		if _, saveErr := m.store.SaveSecretRequest(masterCtx, dbRow); saveErr != nil {
			return nil, nil, saveErr
		}
	}

	m.mu.Lock()
	m.sweepLocked(now)

	if m.store == nil {
		pendingForUser := 0
		for _, existing := range m.requests {
			if !existing.resolved && existing.meta.OwnerUserID == ownerUserID {
				pendingForUser++
			}
		}
		if pendingForUser >= maxSecretRequestsPerUser {
			m.mu.Unlock()
			return nil, nil, ErrSecretRequestLimitReached
		}
	}
	if len(m.requests) >= maxTrackedSecretRequests {
		// Evict oldest terminal entries if local waiter map is full.
		for id, existing := range m.requests {
			if existing.resolved {
				delete(m.requests, id)
				if len(m.requests) < maxTrackedSecretRequests {
					break
				}
			}
		}
		if len(m.requests) >= maxTrackedSecretRequests {
			m.mu.Unlock()
			return nil, nil, ErrSecretRequestLimitReached
		}
	}

	rec := &secretRequestRecord{
		meta: SecretRequest{
			ID:          reqID,
			ThreadID:    threadID,
			RunID:       runID,
			OwnerUserID: ownerUserID,
			Title:       title,
			Description: description,
			FieldLabel:  fieldLabel,
			Placeholder: placeholder,
			SecretName:  secretName,
			State:       SecretRequestStatePending,
			CreatedAt:   now.UnixMilli(),
			ExpiresAt:   expiresAt.UnixMilli(),
		},
		expiresAt: expiresAt,
		waitCh:    make(chan SecretRequestOutcome, 1),
		doneCh:    make(chan struct{}),
	}
	m.requests[reqID] = rec
	view := rec.meta
	m.mu.Unlock()

	// Watch local resolution, cross-node DB resolution (when store is configured),
	// TTL expiry, and caller context cancellation cleanly without leaking goroutines.
	go m.watchRequestResolution(ctx, rec, ttl)

	return &view, rec.waitCh, nil
}

func (m *SecretRequestManager) watchRequestResolution(ctx context.Context, rec *secretRequestRecord, ttl time.Duration) {
	timer := time.NewTimer(ttl)
	defer timer.Stop()

	var ticker *time.Ticker
	var tickCh <-chan time.Time
	if m.store != nil {
		interval := m.pollInterval
		if interval <= 0 {
			interval = DefaultSecretRequestPollInterval
		}
		ticker = time.NewTicker(interval)
		defer ticker.Stop()
		tickCh = ticker.C
	}

	for {
		select {
		case <-rec.doneCh:
			return
		case <-tickCh:
			if m.pollRequestFromStore(ctx, rec) {
				return
			}
		case <-timer.C:
			m.mu.Lock()
			if !rec.resolved {
				rec.resolveLocked(m.now(), SecretRequestStateExpired, "")
			}
			m.mu.Unlock()
			return
		case <-ctx.Done():
			var shouldCancelInStore bool
			m.mu.Lock()
			if !rec.resolved {
				rec.resolveLocked(m.now(), SecretRequestStateExpired, "")
				shouldCancelInStore = m.store != nil
			}
			m.mu.Unlock()
			if shouldCancelInStore {
				// Propagate cancellation to Postgres using a fresh background context so
				// other HA nodes immediately stop rendering the pending card.
				_, _ = m.store.CancelRunSecretRequests(m.masterRequestContext(nil), rec.meta.RunID, m.now().UnixMilli())
			}
			return
		}
	}
}

// pollRequestFromStore checks the shared HA store for cross-node resolution of rec.
// Returns true once rec has reached a terminal state.
func (m *SecretRequestManager) pollRequestFromStore(ctx context.Context, rec *secretRequestRecord) bool {
	if m.store == nil {
		return false
	}
	pollCtx := m.masterContextFromCtx(ctx)
	row, err := m.store.GetSecretRequest(pollCtx, rec.meta.ID)
	if err != nil {
		if isStoreNotFound(err) {
			m.mu.Lock()
			if !rec.resolved {
				rec.resolveLocked(m.now(), SecretRequestStateExpired, "")
			}
			m.mu.Unlock()
			return true
		}
		return false
	}

	switch SecretRequestState(row.State) {
	case SecretRequestStateSubmitted:
		m.mu.Lock()
		if !rec.resolved {
			rec.resolveLocked(m.now(), SecretRequestStateSubmitted, row.SecretRef)
		}
		m.mu.Unlock()
		return true
	case SecretRequestStateDeclined:
		m.mu.Lock()
		if !rec.resolved {
			rec.resolveLocked(m.now(), SecretRequestStateDeclined, "")
		}
		m.mu.Unlock()
		return true
	case SecretRequestStateExpired:
		m.mu.Lock()
		if !rec.resolved {
			rec.resolveLocked(m.now(), SecretRequestStateExpired, "")
		}
		m.mu.Unlock()
		return true
	default:
		if now := m.now(); !now.Before(rec.expiresAt) {
			m.mu.Lock()
			if !rec.resolved {
				rec.resolveLocked(now, SecretRequestStateExpired, "")
			}
			m.mu.Unlock()
			return true
		}
		return false
	}
}

func mapUnupdatedSecretRequestError(row *model.AgentSecretRequest, userID string, nowMillis int64) error {
	if row == nil {
		return ErrSecretRequestNotFound
	}
	if row.OwnerUserId != userID {
		return ErrSecretRequestForbidden
	}
	if row.State == string(SecretRequestStateExpired) {
		return ErrSecretRequestExpired
	}
	if row.State == string(SecretRequestStatePending) && row.ExpiresAt <= nowMillis {
		return ErrSecretRequestExpired
	}
	return ErrSecretRequestAlreadyResolved
}

// SubmitSecret validates ownership, encrypts rawValue using AES-256-GCM with AAD bound to
// (secretRef, threadID, ownerUserID), mints a one-use secretRef, zeroes the plaintext buffer,
// persists ONLY ciphertext in the shared HA store (or RAM in isolated tests), marks the
// request submitted, and unblocks any local waiter with ONLY {status, secret_ref, secret_name}.
func (m *SecretRequestManager) SubmitSecret(rctx request.CTX, requestID, userID, rawValue string) (*SecretRequestOutcome, error) {
	if m == nil {
		return nil, ErrSecretRequestInvalidInput
	}
	requestID = strings.TrimSpace(requestID)
	userID = strings.TrimSpace(userID)
	if requestID == "" || userID == "" {
		return nil, ErrSecretRequestInvalidInput
	}
	if len(rawValue) > MaxSecretValueBytes {
		return nil, ErrSecretRequestTooLarge
	}
	if strings.TrimSpace(rawValue) == "" {
		return nil, ErrSecretRequestInvalidInput
	}

	plain := []byte(rawValue)
	defer clear(plain)

	aead, err := m.resolveAEAD()
	if err != nil {
		return nil, err
	}

	if m.store != nil {
		return m.submitSecretStoreBacked(rctx, aead, requestID, userID, plain)
	}

	return m.submitSecretInMemory(aead, requestID, userID, plain)
}

func (m *SecretRequestManager) submitSecretStoreBacked(
	rctx request.CTX,
	aead cipher.AEAD,
	requestID string,
	userID string,
	plain []byte,
) (*SecretRequestOutcome, error) {
	masterCtx := m.masterRequestContext(rctx)
	row, err := m.store.GetSecretRequest(masterCtx, requestID)
	if err != nil {
		if isStoreNotFound(err) {
			return nil, ErrSecretRequestNotFound
		}
		return nil, err
	}
	if row.OwnerUserId != userID {
		return nil, ErrSecretRequestForbidden
	}

	now := m.now()
	nowMillis := now.UnixMilli()
	if row.State != string(SecretRequestStatePending) || row.ExpiresAt <= nowMillis {
		return nil, mapUnupdatedSecretRequestError(row, userID, nowMillis)
	}

	secretRef, err := randomPrefixedHex(SecretRefPrefix, secretRefRandomBytes)
	if err != nil {
		return nil, err
	}

	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		clear(nonce)
		return nil, err
	}

	aad := secretRefAAD(secretRef, row.ThreadId, row.OwnerUserId)
	// Envelope format: nonce || ciphertext || GCM tag (zero plaintext ever stored).
	blob := aead.Seal(nonce, nonce, plain, aad)
	clear(plain)
	defer clear(blob)

	updated, err := m.store.SubmitSecretRequest(masterCtx, requestID, userID, secretRef, blob, nowMillis)
	if err != nil {
		return nil, err
	}
	if !updated {
		cur, getErr := m.store.GetSecretRequest(masterCtx, requestID)
		if getErr != nil {
			if isStoreNotFound(getErr) {
				return nil, ErrSecretRequestNotFound
			}
			return nil, getErr
		}
		return nil, mapUnupdatedSecretRequestError(cur, userID, nowMillis)
	}

	// Fast-path instant wakeup if the waiting goroutine is on this same node.
	m.mu.Lock()
	if rec, ok := m.requests[requestID]; ok && !rec.resolved {
		rec.resolveLocked(now, SecretRequestStateSubmitted, secretRef)
	}
	m.mu.Unlock()

	return &SecretRequestOutcome{
		Status:     SecretRequestStateSubmitted,
		SecretRef:  secretRef,
		SecretName: row.SecretName,
	}, nil
}

func (m *SecretRequestManager) submitSecretInMemory(
	aead cipher.AEAD,
	requestID string,
	userID string,
	plain []byte,
) (*SecretRequestOutcome, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now()
	m.sweepLocked(now)

	rec, ok := m.requests[requestID]
	if !ok {
		return nil, ErrSecretRequestNotFound
	}
	if rec.meta.OwnerUserID != userID {
		return nil, ErrSecretRequestForbidden
	}
	if !rec.resolved && !now.Before(rec.expiresAt) {
		rec.resolveLocked(now, SecretRequestStateExpired, "")
		return nil, ErrSecretRequestExpired
	}
	if rec.resolved {
		if rec.meta.State == SecretRequestStateExpired {
			return nil, ErrSecretRequestExpired
		}
		return nil, ErrSecretRequestAlreadyResolved
	}

	secretRef, err := randomPrefixedHex(SecretRefPrefix, secretRefRandomBytes)
	if err != nil {
		return nil, err
	}

	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		clear(nonce)
		return nil, err
	}

	aad := secretRefAAD(secretRef, rec.meta.ThreadID, rec.meta.OwnerUserID)
	ciphertext := aead.Seal(nil, nonce, plain, aad)
	clear(plain)

	m.secrets[secretRef] = &encryptedSecretEntry{
		ciphertext:  ciphertext,
		nonce:       nonce,
		threadID:    rec.meta.ThreadID,
		ownerUserID: rec.meta.OwnerUserID,
		secretName:  rec.meta.SecretName,
		expiresAt:   now.Add(m.secretRefTTL),
	}

	rec.resolveLocked(now, SecretRequestStateSubmitted, secretRef)
	return &SecretRequestOutcome{
		Status:     SecretRequestStateSubmitted,
		SecretRef:  secretRef,
		SecretName: rec.meta.SecretName,
	}, nil
}

// DeclineRequest verifies ownership, marks the pending request declined (in Postgres
// when backed by a store), and unblocks any local waiter immediately.
func (m *SecretRequestManager) DeclineRequest(rctx request.CTX, requestID, userID string) error {
	if m == nil {
		return ErrSecretRequestInvalidInput
	}
	requestID = strings.TrimSpace(requestID)
	userID = strings.TrimSpace(userID)
	if requestID == "" || userID == "" {
		return ErrSecretRequestInvalidInput
	}

	if m.store != nil {
		masterCtx := m.masterRequestContext(rctx)
		row, err := m.store.GetSecretRequest(masterCtx, requestID)
		if err != nil {
			if isStoreNotFound(err) {
				return ErrSecretRequestNotFound
			}
			return err
		}
		if row.OwnerUserId != userID {
			return ErrSecretRequestForbidden
		}
		now := m.now()
		nowMillis := now.UnixMilli()
		if row.State != string(SecretRequestStatePending) || row.ExpiresAt <= nowMillis {
			return mapUnupdatedSecretRequestError(row, userID, nowMillis)
		}

		updated, err := m.store.DeclineSecretRequest(masterCtx, requestID, userID, nowMillis)
		if err != nil {
			return err
		}
		if !updated {
			cur, getErr := m.store.GetSecretRequest(masterCtx, requestID)
			if getErr != nil {
				if isStoreNotFound(getErr) {
					return ErrSecretRequestNotFound
				}
				return getErr
			}
			return mapUnupdatedSecretRequestError(cur, userID, nowMillis)
		}

		m.mu.Lock()
		if rec, ok := m.requests[requestID]; ok && !rec.resolved {
			rec.resolveLocked(now, SecretRequestStateDeclined, "")
		}
		m.mu.Unlock()
		return nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now()
	m.sweepLocked(now)

	rec, ok := m.requests[requestID]
	if !ok {
		return ErrSecretRequestNotFound
	}
	if rec.meta.OwnerUserID != userID {
		return ErrSecretRequestForbidden
	}
	if !rec.resolved && !now.Before(rec.expiresAt) {
		rec.resolveLocked(now, SecretRequestStateExpired, "")
		return ErrSecretRequestExpired
	}
	if rec.resolved {
		if rec.meta.State == SecretRequestStateExpired {
			return ErrSecretRequestExpired
		}
		return ErrSecretRequestAlreadyResolved
	}

	rec.resolveLocked(now, SecretRequestStateDeclined, "")
	return nil
}

// ConsumeSecretRef atomically validates, wipes, and decrypts a one-use secretRef.
// It enforces strict format, TTL, threadID, and ownerUserID binding across all HA nodes
// so a trusted server tool can apply the credential without the LLM ever seeing it.
func (m *SecretRequestManager) ConsumeSecretRef(rctx request.CTX, secretRef, threadID, ownerUserID string) (string, error) {
	if m == nil {
		return "", ErrSecretRefInvalid
	}
	secretRef = strings.TrimSpace(secretRef)
	threadID = strings.TrimSpace(threadID)
	ownerUserID = strings.TrimSpace(ownerUserID)
	if !isValidSecretRefFormat(secretRef) {
		return "", ErrSecretRefInvalid
	}
	if threadID == "" || ownerUserID == "" {
		return "", ErrSecretRefUnavailable
	}

	aead, err := m.resolveAEAD()
	if err != nil {
		return "", err
	}

	if m.store != nil {
		masterCtx := m.masterRequestContext(rctx)
		now := m.now()
		nowMillis := now.UnixMilli()

		row, storeErr := m.store.ConsumeSecretRef(masterCtx, secretRef, threadID, ownerUserID, nowMillis)
		if storeErr != nil {
			if isStoreNotFound(storeErr) {
				return "", ErrSecretRefUnavailable
			}
			return "", storeErr
		}
		defer clear(row.Ciphertext)

		if m.secretRefTTL > 0 && row.ResolvedAt > 0 && nowMillis >= row.ResolvedAt+m.secretRefTTL.Milliseconds() {
			return "", ErrSecretRefExpired
		}

		nonceSize := aead.NonceSize()
		if len(row.Ciphertext) < nonceSize+aead.Overhead() {
			return "", ErrSecretRefUnavailable
		}
		nonce := row.Ciphertext[:nonceSize]
		ct := row.Ciphertext[nonceSize:]
		aad := secretRefAAD(secretRef, threadID, ownerUserID)
		plain, openErr := aead.Open(nil, nonce, ct, aad)
		if openErr != nil {
			return "", ErrSecretRefUnavailable
		}
		value := string(plain)
		clear(plain)
		return value, nil
	}

	m.mu.Lock()
	now := m.now()
	entry, ok := m.secrets[secretRef]
	if !ok {
		m.mu.Unlock()
		return "", ErrSecretRefUnavailable
	}
	// Enforce strict thread + owner binding before consuming so another user/thread
	// cannot probe or burn the owner's secretRef.
	if entry.threadID != threadID || entry.ownerUserID != ownerUserID {
		m.mu.Unlock()
		return "", ErrSecretRefUnavailable
	}
	if !now.Before(entry.expiresAt) {
		entry.wipe()
		delete(m.secrets, secretRef)
		m.mu.Unlock()
		return "", ErrSecretRefExpired
	}

	// Strictly one-time consumption: delete from RAM map before decrypting/returning.
	delete(m.secrets, secretRef)
	nonce := append([]byte(nil), entry.nonce...)
	ciphertext := append([]byte(nil), entry.ciphertext...)
	entry.wipe()
	m.mu.Unlock()

	defer clear(nonce)
	defer clear(ciphertext)

	aad := secretRefAAD(secretRef, threadID, ownerUserID)
	plain, openErr := aead.Open(nil, nonce, ciphertext, aad)
	if openErr != nil {
		return "", ErrSecretRefUnavailable
	}
	value := string(plain)
	clear(plain)
	return value, nil
}

// LiveSecretApplyChecker is optionally implemented by a SecretApplier (such as *Orchestrator)
// to report whether secrets can be persisted live without destroying the active turn's workspace.
type LiveSecretApplyChecker interface {
	CanApplySecretsDuringRun(rctx request.CTX, ownerUserID string) (bool, string)
}

// SupportsLiveSecretApply reports whether request_secret and bettermost_apply_secret_ref can be
// safely advertised and executed for this run's workspace environment.
func (s *MCPServer) SupportsLiveSecretApply(rctx request.CTX, verified *VerifiedRunToken) (bool, string) {
	if s == nil {
		return false, "MCP server unavailable"
	}
	applier := s.SecretApplier()
	if applier == nil {
		return false, "workspace secret persistence is unavailable"
	}
	if checker, ok := applier.(LiveSecretApplyChecker); ok {
		ownerID := ""
		if verified != nil && verified.Claims != nil {
			ownerID = verified.Claims.OwnerUserID
		}
		return checker.CanApplySecretsDuringRun(rctx, ownerID)
	}
	if s.cfg.Store != nil && verified != nil && verified.Claims != nil && verified.Claims.EnvironmentID != "" {
		env, err := s.cfg.Store.GetEnvironment(rctx, verified.Claims.EnvironmentID)
		if err == nil && env != nil {
			switch env.ProvisionerKind {
			case model.AgentProvisionerExternal:
				return false, "live secret persistence is unsupported on external runner workspaces"
			case model.AgentProvisionerDocker:
				return false, "live secret persistence is unsupported on Docker workspaces because syncing secrets restarts the active container"
			case model.AgentProvisionerK8s:
				return false, "live secret persistence is unsupported on Kubernetes workspaces because syncing secrets rolls the active runner pod"
			}
		}
	}
	return false, "live secret persistence during an active turn is not confirmed as non-disruptive for this workspace"
}

// ConsumeAndApplySecretRef atomically consumes a one-use secretRef, executes applyFn with the
// decrypted plaintext, and restores the encrypted ref if applyFn fails transiently so the user
// does not need to re-submit the credential. On success, the ref remains permanently wiped.
func (m *SecretRequestManager) ConsumeAndApplySecretRef(
	rctx request.CTX,
	secretRef string,
	threadID string,
	ownerUserID string,
	applyFn func(plaintext string) error,
) error {
	if m == nil || applyFn == nil {
		return ErrSecretRefUnavailable
	}
	secretRef = strings.TrimSpace(secretRef)
	threadID = strings.TrimSpace(threadID)
	ownerUserID = strings.TrimSpace(ownerUserID)
	if !isValidSecretRefFormat(secretRef) {
		return ErrSecretRefInvalid
	}
	if threadID == "" || ownerUserID == "" {
		return ErrSecretRefUnavailable
	}

	aead, err := m.resolveAEAD()
	if err != nil {
		return err
	}

	if m.store != nil {
		masterCtx := m.masterRequestContext(rctx)
		now := m.now()
		nowMillis := now.UnixMilli()
		row, err := m.store.ConsumeSecretRef(masterCtx, secretRef, threadID, ownerUserID, nowMillis)
		if err != nil {
			if isStoreNotFound(err) {
				return ErrSecretRefUnavailable
			}
			return err
		}
		defer clear(row.Ciphertext)

		if m.secretRefTTL > 0 && row.ResolvedAt > 0 && nowMillis >= row.ResolvedAt+m.secretRefTTL.Milliseconds() {
			return ErrSecretRefExpired
		}

		nonceSize := aead.NonceSize()
		if len(row.Ciphertext) < nonceSize+aead.Overhead() {
			return ErrSecretRefUnavailable
		}
		nonce := row.Ciphertext[:nonceSize]
		ct := row.Ciphertext[nonceSize:]
		aad := secretRefAAD(secretRef, threadID, ownerUserID)
		plain, openErr := aead.Open(nil, nonce, ct, aad)
		if openErr != nil {
			return ErrSecretRefUnavailable
		}
		defer clear(plain)

		if applyErr := applyFn(string(plain)); applyErr != nil {
			// Restore the encrypted secret under the same secretRef with a fresh nonce
			// so a transient sync failure does not burn the user's submission.
			var restoreErr error
			retryNonce := make([]byte, aead.NonceSize())
			if _, rErr := rand.Read(retryNonce); rErr != nil {
				restoreErr = rErr
			} else {
				retryBlob := aead.Seal(retryNonce, retryNonce, plain, aad)
				defer clear(retryBlob)
				retryID, idErr := randomPrefixedHex(SecretRequestIDPrefix, secretRequestIDRandomBytes)
				if idErr != nil {
					restoreErr = idErr
				} else {
					_, restoreErr = m.store.SaveSecretRequest(masterCtx, &model.AgentSecretRequest{
						Id:          retryID,
						ThreadId:    row.ThreadId,
						RunId:       row.RunId,
						OwnerUserId: row.OwnerUserId,
						Title:       row.Title,
						Description: row.Description,
						FieldLabel:  row.FieldLabel,
						Placeholder: row.Placeholder,
						SecretName:  row.SecretName,
						State:       string(SecretRequestStateSubmitted),
						SecretRef:   secretRef,
						Ciphertext:  retryBlob,
						ExpiresAt:   row.ExpiresAt,
						CreateAt:    row.CreateAt,
						ResolvedAt:  row.ResolvedAt,
						ConsumedAt:  0,
					})
				}
			}
			if restoreErr != nil {
				if m.log != nil {
					m.log.Warn("Failed to restore secret_ref after transient workspace apply failure",
						mlog.String("thread_id", row.ThreadId),
						mlog.String("run_id", row.RunId),
						mlog.Err(restoreErr),
					)
				}
				return errors.Join(applyErr, fmt.Errorf("%w: %v", ErrSecretRefRestoreFailed, restoreErr))
			}
			return applyErr
		}
		return nil
	}

	m.mu.Lock()
	now := m.now()
	entry, ok := m.secrets[secretRef]
	if !ok {
		m.mu.Unlock()
		return ErrSecretRefUnavailable
	}
	if entry.threadID != threadID || entry.ownerUserID != ownerUserID {
		m.mu.Unlock()
		return ErrSecretRefUnavailable
	}
	if !now.Before(entry.expiresAt) {
		entry.wipe()
		delete(m.secrets, secretRef)
		m.mu.Unlock()
		return ErrSecretRefExpired
	}

	// Atomically detach from RAM map while applyFn executes to prevent concurrent double-use.
	delete(m.secrets, secretRef)
	savedExpiresAt := entry.expiresAt
	savedSecretName := entry.secretName
	nonce := append([]byte(nil), entry.nonce...)
	ciphertext := append([]byte(nil), entry.ciphertext...)
	entry.wipe()
	m.mu.Unlock()

	defer clear(nonce)
	defer clear(ciphertext)

	aad := secretRefAAD(secretRef, threadID, ownerUserID)
	plain, openErr := aead.Open(nil, nonce, ciphertext, aad)
	if openErr != nil {
		return ErrSecretRefUnavailable
	}
	defer clear(plain)

	if applyErr := applyFn(string(plain)); applyErr != nil {
		restored := false
		retryNonce := make([]byte, aead.NonceSize())
		if _, rErr := rand.Read(retryNonce); rErr == nil {
			retryCT := aead.Seal(nil, retryNonce, plain, aad)
			m.mu.Lock()
			if m.now().Before(savedExpiresAt) {
				m.secrets[secretRef] = &encryptedSecretEntry{
					ciphertext:  retryCT,
					nonce:       retryNonce,
					threadID:    threadID,
					ownerUserID: ownerUserID,
					secretName:  savedSecretName,
					expiresAt:   savedExpiresAt,
				}
				restored = true
			} else {
				clear(retryNonce)
				clear(retryCT)
			}
			m.mu.Unlock()
		}
		if !restored {
			return errors.Join(applyErr, ErrSecretRefRestoreFailed)
		}
		return applyErr
	}
	return nil
}

// ListPendingForUser returns ONLY pending secret requests for threadID owned by userID.
// Other teammates in a shared channel receive an empty slice.
func (m *SecretRequestManager) ListPendingForUser(rctx request.CTX, threadID, userID string) ([]*SecretRequest, error) {
	result := make([]*SecretRequest, 0)
	if m == nil {
		return result, nil
	}
	threadID = strings.TrimSpace(threadID)
	userID = strings.TrimSpace(userID)
	if threadID == "" || userID == "" {
		return result, nil
	}

	if m.store != nil {
		masterCtx := m.masterRequestContext(rctx)
		rows, err := m.store.ListPendingSecretRequests(masterCtx, threadID, userID, m.now().UnixMilli())
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			result = append(result, secretRequestFromModel(row))
		}
		return result, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.now()
	m.sweepLocked(now)

	for _, rec := range m.requests {
		if rec.resolved || rec.meta.State != SecretRequestStatePending {
			continue
		}
		if rec.meta.ThreadID == threadID && rec.meta.OwnerUserID == userID {
			cp := rec.meta
			result = append(result, &cp)
		}
	}

	sort.Slice(result, func(i, j int) bool {
		if result[i].CreatedAt == result[j].CreatedAt {
			return result[i].ID < result[j].ID
		}
		return result[i].CreatedAt < result[j].CreatedAt
	})
	return result, nil
}

// CancelRunRequests expires all pending secret requests associated with runID
// across both Postgres (when store-backed) and local in-memory waiters.
func (m *SecretRequestManager) CancelRunRequests(runID string) {
	if m == nil {
		return
	}
	runID = strings.TrimSpace(runID)
	if runID == "" {
		return
	}

	now := m.now()
	if m.store != nil {
		if _, err := m.store.CancelRunSecretRequests(m.masterRequestContext(nil), runID, now.UnixMilli()); err != nil {
			m.logger().Warn("Failed to cancel run secret requests in store",
				mlog.String("run_id", runID),
				mlog.Err(err),
			)
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	for _, rec := range m.requests {
		if !rec.resolved && rec.meta.RunID == runID {
			rec.resolveLocked(now, SecretRequestStateExpired, "")
		}
	}
}

// --- Orchestrator & MCPServer Integration Helpers (non-invasive, zero struct edits required) ---

var (
	orchestratorSecretManagers sync.Map // map[*Orchestrator]*SecretRequestManager
	mcpServerSecretManagers    sync.Map // map[*MCPServer]*SecretRequestManager
	mcpServerSecretAppliers    sync.Map // map[*MCPServer]SecretApplier
)

// SecretRequests returns the SecretRequestManager associated with this Orchestrator,
// lazily initializing an HA store-backed manager wired to o.store and o.tokenSigner.
func (o *Orchestrator) SecretRequests() *SecretRequestManager {
	if o == nil {
		return nil
	}
	if v, ok := orchestratorSecretManagers.Load(o); ok {
		return v.(*SecretRequestManager)
	}

	var opts []SecretRequestManagerOption
	if o.store != nil {
		opts = append(opts, WithSecretRequestStore(o.store))
	}
	if o.tokenSigner != nil {
		opts = append(opts, WithSecretRequestSigner(o.tokenSigner))
	}
	if o.host != nil && o.host.Logger() != nil {
		opts = append(opts, WithSecretRequestLogger(o.host.Logger()))
	}

	mgr := NewSecretRequestManager(opts...)
	actual, _ := orchestratorSecretManagers.LoadOrStore(o, mgr)
	return actual.(*SecretRequestManager)
}

// SetSecretRequestManager binds a specific SecretRequestManager to this Orchestrator.
func (o *Orchestrator) SetSecretRequestManager(mgr *SecretRequestManager) {
	if o == nil {
		return
	}
	if mgr == nil {
		orchestratorSecretManagers.Delete(o)
		return
	}
	orchestratorSecretManagers.Store(o, mgr)
}

// SetSecretRequestManager binds a SecretRequestManager to this MCPServer.
func (s *MCPServer) SetSecretRequestManager(mgr *SecretRequestManager) {
	if s == nil {
		return
	}
	if mgr == nil {
		mcpServerSecretManagers.Delete(s)
		return
	}
	mcpServerSecretManagers.Store(s, mgr)
}

// SecretRequests returns the SecretRequestManager bound to this MCPServer (if configured).
func (s *MCPServer) SecretRequests() *SecretRequestManager {
	if s == nil {
		return nil
	}
	if v, ok := mcpServerSecretManagers.Load(s); ok {
		return v.(*SecretRequestManager)
	}
	return nil
}

// SetSecretApplier binds a SecretApplier (typically *Orchestrator) to this MCPServer
// so bettermost_apply_secret_ref can persist decrypted secrets directly into the
// owner's encrypted workspace environment.
func (s *MCPServer) SetSecretApplier(applier SecretApplier) {
	if s == nil {
		return
	}
	if applier == nil {
		mcpServerSecretAppliers.Delete(s)
		return
	}
	mcpServerSecretAppliers.Store(s, applier)
}

// SecretApplier returns the SecretApplier bound to this MCPServer, falling back to
// s.cfg.Schedules when it satisfies SecretApplier (such as *Orchestrator).
func (s *MCPServer) SecretApplier() SecretApplier {
	if s == nil {
		return nil
	}
	if v, ok := mcpServerSecretAppliers.Load(s); ok {
		return v.(SecretApplier)
	}
	if applier, ok := s.cfg.Schedules.(SecretApplier); ok && applier != nil {
		return applier
	}
	return nil
}

// RequestSecretMCPToolDefinition returns the MCP tool schema for request_secret.
func RequestSecretMCPToolDefinition() mcpToolDefinition {
	return mcpToolDefinition{
		Name: RequestSecretMCPToolName,
		Description: "Privately ask the run owner to enter a secret (API key, token, webhook secret, or password) " +
			"in an encrypted inline card visible only to them. Blocks until submitted, declined, or expired, and returns " +
			"only a status and one-use secret_ref handle—never the plaintext secret value. Pass the returned secret_ref " +
			"to bettermost_apply_secret_ref to store it in the owner's encrypted workspace environment.",
		InputSchema: map[string]any{
			"type":     "object",
			"required": []string{"secret_name", "title"},
			"properties": map[string]any{
				"secret_name": map[string]any{
					"type":        "string",
					"description": "Short machine-friendly identifier for the secret (e.g. STRIPE_API_KEY, HUBSPOT_TOKEN).",
				},
				"title": map[string]any{
					"type":        "string",
					"description": "Short human-readable title displayed on the private card (e.g. Stripe API Key).",
				},
				"description": map[string]any{
					"type":        "string",
					"description": "Plain-English explanation of why this secret is needed and what action it enables.",
				},
				"field_label": map[string]any{
					"type":        "string",
					"description": "Optional label for the masked input field (defaults to title).",
				},
				"placeholder": map[string]any{
					"type":        "string",
					"description": "Optional non-secret format hint shown inside the input (e.g. sk_live_...).",
				},
			},
		},
	}
}

// ApplySecretRefMCPToolDefinition returns the MCP tool schema for bettermost_apply_secret_ref.
func ApplySecretRefMCPToolDefinition() mcpToolDefinition {
	return mcpToolDefinition{
		Name: ApplySecretRefMCPToolName,
		Description: "Consume a one-use secret_ref handle returned by request_secret and persist the decrypted " +
			"secret directly into the run owner's encrypted workspace environment under secret_name. " +
			"Strictly one-use and bound to the originating thread and owner; never returns the secret value.",
		InputSchema: map[string]any{
			"type":     "object",
			"required": []string{"secret_ref", "secret_name"},
			"properties": map[string]any{
				"secret_ref": map[string]any{
					"type":        "string",
					"description": "One-use secret reference handle (sec_...) returned by request_secret.",
				},
				"secret_name": map[string]any{
					"type":        "string",
					"description": "Environment variable key to store the secret under (must match ^[A-Z][A-Z0-9_]{1,63}$).",
					"pattern":     "^[A-Z][A-Z0-9_]{1,63}$",
				},
			},
		},
	}
}

type requestSecretMCPArgs struct {
	SecretName  string `json:"secret_name"`
	Title       string `json:"title"`
	Description string `json:"description"`
	FieldLabel  string `json:"field_label"`
	Placeholder string `json:"placeholder"`
}

type applySecretRefMCPArgs struct {
	SecretRef  string `json:"secret_ref"`
	SecretName string `json:"secret_name"`
}

// HandleRequestSecretMCPCall executes the request_secret MCP tool against mgr, blocking until
// the owning user submits or declines (or ctx/TTL expires). The returned tool payload NEVER
// contains plaintext secret values—only {status, secret_ref, secret_name}.
func HandleRequestSecretMCPCall(ctx context.Context, mgr *SecretRequestManager, verified *VerifiedRunToken, rawArgs json.RawMessage, logger mlog.LoggerIFace) (mcpToolCallResult, *jsonrpcError) {
	if verified == nil || verified.Claims == nil || !verified.Claims.HasScope(ScopeMCPWrite) {
		return mcpToolErrorResult("forbidden: token lacks mcp:write scope"), nil
	}
	if mgr == nil {
		return mcpToolErrorResult("secret requests are not enabled on this server"), nil
	}

	var args requestSecretMCPArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return mcpToolCallResult{}, &jsonrpcError{
			Code:    jsonrpcCodeInvalidParams,
			Message: "invalid arguments for request_secret",
		}
	}
	if strings.TrimSpace(args.SecretName) == "" || strings.TrimSpace(args.Title) == "" {
		return mcpToolCallResult{}, &jsonrpcError{
			Code:    jsonrpcCodeInvalidParams,
			Message: "request_secret requires non-empty secret_name and title",
		}
	}

	reqMeta, waitCh, err := mgr.CreateRequest(ctx, CreateSecretRequestParams{
		ThreadID:    verified.Claims.ThreadID,
		RunID:       verified.Claims.RunID,
		OwnerUserID: verified.Claims.OwnerUserID,
		Title:       args.Title,
		Description: args.Description,
		FieldLabel:  args.FieldLabel,
		Placeholder: args.Placeholder,
		SecretName:  args.SecretName,
	})
	if err != nil {
		if errors.Is(err, ErrSecretRequestInvalidInput) {
			return mcpToolCallResult{}, &jsonrpcError{
				Code:    jsonrpcCodeInvalidParams,
				Message: "invalid arguments for request_secret",
			}
		}
		if errors.Is(err, ErrSecretRequestLimitReached) {
			return mcpToolErrorResult("too many pending secret requests; wait for existing requests to complete"), nil
		}
		return mcpToolErrorResult("failed to create secret request"), nil
	}

	if logger != nil {
		logger.Debug("Created pending human-in-the-loop secret request",
			mlog.String("request_id", reqMeta.ID),
			mlog.String("thread_id", reqMeta.ThreadID),
			mlog.String("run_id", reqMeta.RunID),
			mlog.String("secret_name", reqMeta.SecretName),
		)
	}

	var outcome SecretRequestOutcome
	select {
	case outcome = <-waitCh:
	case <-ctx.Done():
		outcome = SecretRequestOutcome{
			Status:     SecretRequestStateExpired,
			SecretName: reqMeta.SecretName,
		}
	}

	if logger != nil {
		logger.Debug("Resolved human-in-the-loop secret request",
			mlog.String("request_id", reqMeta.ID),
			mlog.String("thread_id", reqMeta.ThreadID),
			mlog.String("run_id", reqMeta.RunID),
			mlog.String("secret_name", outcome.SecretName),
			mlog.String("status", string(outcome.Status)),
		)
	}

	resp := map[string]any{
		"status":      string(outcome.Status),
		"secret_name": outcome.SecretName,
	}
	if outcome.Status == SecretRequestStateSubmitted && outcome.SecretRef != "" {
		resp["secret_ref"] = outcome.SecretRef
	}
	return mcpToolTextResult(resp), nil
}

// HandleApplySecretRefMCPCall executes the trusted bettermost_apply_secret_ref MCP tool:
// it validates scope and env-var key syntax, atomically consumes the thread+owner bound
// one-use secret_ref, persists the decrypted value directly into the owner's encrypted
// workspace environment via applier.SyncEnvironmentSecrets, zeroes plaintext bytes, and
// returns ONLY {status: "applied", secret_name}.
func HandleApplySecretRefMCPCall(
	rctx request.CTX,
	mgr *SecretRequestManager,
	applier SecretApplier,
	verified *VerifiedRunToken,
	rawArgs json.RawMessage,
	logger mlog.LoggerIFace,
) (mcpToolCallResult, *jsonrpcError) {
	if verified == nil || verified.Claims == nil || !verified.Claims.HasScope(ScopeMCPWrite) {
		return mcpToolErrorResult("forbidden: token lacks mcp:write scope"), nil
	}
	if mgr == nil || applier == nil {
		return mcpToolErrorResult("secret application is not enabled on this server"), nil
	}

	var args applySecretRefMCPArgs
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return mcpToolCallResult{}, &jsonrpcError{
			Code:    jsonrpcCodeInvalidParams,
			Message: "invalid arguments for bettermost_apply_secret_ref",
		}
	}

	secretRef := strings.TrimSpace(args.SecretRef)
	secretName := strings.TrimSpace(args.SecretName)
	if !isValidSecretRefFormat(secretRef) {
		return mcpToolCallResult{}, &jsonrpcError{
			Code:    jsonrpcCodeInvalidParams,
			Message: "invalid secret_ref format",
		}
	}
	if !validApplySecretNameRe.MatchString(secretName) {
		return mcpToolCallResult{}, &jsonrpcError{
			Code:    jsonrpcCodeInvalidParams,
			Message: "secret_name must match ^[A-Z][A-Z0-9_]{1,63}$",
		}
	}
	if isReservedSecretKey(secretName) {
		return mcpToolErrorResult("forbidden: secret_name targets a reserved environment variable"), nil
	}

	if rctx == nil {
		rctx = request.EmptyContext(logger)
	}

	if checker, ok := applier.(LiveSecretApplyChecker); ok {
		if supported, reason := checker.CanApplySecretsDuringRun(rctx, verified.Claims.OwnerUserID); !supported {
			return mcpToolErrorResult(reason), nil
		}
	}

	var syncErr error
	consumeErr := mgr.ConsumeAndApplySecretRef(rctx, secretRef, verified.Claims.ThreadID, verified.Claims.OwnerUserID, func(plaintext string) error {
		secretMap := map[string]string{
			secretName: plaintext,
		}
		_, err := applier.SyncEnvironmentSecrets(rctx, verified.Claims.OwnerUserID, secretMap, nil)
		delete(secretMap, secretName)
		if err != nil {
			syncErr = err
			return err
		}
		return nil
	})
	if consumeErr != nil {
		if syncErr != nil {
			if errors.Is(consumeErr, ErrSecretRefRestoreFailed) {
				if logger != nil {
					// Never log raw applier error strings in case an upstream provider echoes secret input.
					logger.Warn("Failed to apply secret_ref and failed to preserve ref for retry",
						mlog.String("thread_id", verified.Claims.ThreadID),
						mlog.String("run_id", verified.Claims.RunID),
						mlog.String("secret_name", secretName),
						mlog.Bool("restore_failed", true),
					)
				}
				return mcpToolErrorResult("failed to persist secret into workspace environment and could not preserve secret_ref; request the secret from the user again"), nil
			}
			if logger != nil {
				logger.Warn("Failed to apply secret_ref to owner workspace environment (ref preserved for retry)",
					mlog.String("thread_id", verified.Claims.ThreadID),
					mlog.String("run_id", verified.Claims.RunID),
					mlog.String("secret_name", secretName),
					mlog.Bool("restore_failed", false),
				)
			}
			return mcpToolErrorResult("failed to persist secret into workspace environment; you may retry with the same secret_ref"), nil
		}
		if errors.Is(consumeErr, ErrSecretRefInvalid) {
			return mcpToolCallResult{}, &jsonrpcError{
				Code:    jsonrpcCodeInvalidParams,
				Message: "invalid secret_ref format",
			}
		}
		if errors.Is(consumeErr, ErrSecretRefExpired) {
			return mcpToolErrorResult("secret_ref has expired; request the secret again"), nil
		}
		return mcpToolErrorResult("secret_ref does not exist, was already consumed, or does not match this thread and owner"), nil
	}

	if logger != nil {
		logger.Debug("Applied one-use secret_ref to owner workspace environment",
			mlog.String("thread_id", verified.Claims.ThreadID),
			mlog.String("run_id", verified.Claims.RunID),
			mlog.String("secret_name", secretName),
		)
	}

	return mcpToolTextResult(map[string]any{
		"status":      "applied",
		"secret_name": secretName,
	}), nil
}

// HandleRequestSecretToolCall is a convenience method on MCPServer for wiring request_secret
// into handleToolsCall with a single switch case.
func (s *MCPServer) HandleRequestSecretToolCall(rctx request.CTX, verified *VerifiedRunToken, id json.RawMessage, rawArgs json.RawMessage) *jsonrpcResponse {
	if supported, reason := s.SupportsLiveSecretApply(rctx, verified); !supported {
		return makeJSONRPCResult(id, mcpToolErrorResult(reason))
	}
	ctx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		ctx = rctx.Context()
	}
	toolRes, rpcErr := HandleRequestSecretMCPCall(ctx, s.SecretRequests(), verified, rawArgs, s.logger())
	if rpcErr != nil {
		return makeJSONRPCError(id, rpcErr.Code, rpcErr.Message)
	}
	return makeJSONRPCResult(id, toolRes)
}

// HandleApplySecretRefToolCall is a convenience method on MCPServer for wiring
// bettermost_apply_secret_ref into handleToolsCall with a single switch case.
func (s *MCPServer) HandleApplySecretRefToolCall(rctx request.CTX, verified *VerifiedRunToken, id json.RawMessage, rawArgs json.RawMessage) *jsonrpcResponse {
	if supported, reason := s.SupportsLiveSecretApply(rctx, verified); !supported {
		return makeJSONRPCResult(id, mcpToolErrorResult(reason))
	}
	toolRes, rpcErr := HandleApplySecretRefMCPCall(rctx, s.SecretRequests(), s.SecretApplier(), verified, rawArgs, s.logger())
	if rpcErr != nil {
		return makeJSONRPCError(id, rpcErr.Code, rpcErr.Message)
	}
	return makeJSONRPCResult(id, toolRes)
}
