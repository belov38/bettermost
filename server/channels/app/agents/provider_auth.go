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
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	providerAuthDefaultTTLSeconds   = 600
	providerAuthMaxTTLSeconds       = 600
	providerAuthTerminalRetention   = 5 * time.Minute
	providerAuthKeyDerivationDomain = "bettermost-agent-provider-auth-aes256gcm-v1"
	providerAuthSessionEndedMsg     = "This sign-in session has ended. Start again to get a new link."

	antigravityAuthorizeHost    = "accounts.google.com"
	antigravityAuthorizePath    = "/o/oauth2/auth"
	antigravityCallbackRedirect = "https://antigravity.google/oauth-callback"
	antigravityMaxStateLen      = 512
)

var (
	ErrProviderAuthNotFound     = errors.New("provider auth attempt not found")
	ErrProviderAuthBusy         = errors.New("provider auth attempt already in progress")
	ErrProviderAuthUnsupported  = errors.New("provider auth method not supported")
	ErrProviderAuthDisabled     = errors.New("provider is disabled")
	ErrProviderAuthInvalidReq   = errors.New("invalid provider auth request")
	ErrProviderAuthSessionEnd   = errors.New("provider auth session ended")
	ErrProviderAuthCancelFailed = errors.New("failed to deliver provider auth cancellation to runner")
	ErrProviderAuthNodeMismatch = errors.New("provider auth attempt runner is connected to another node")
)

// ProviderAuthCommandRouter routes submit/cancel commands to the cluster node currently
// holding the runner WebSocket for an auth attempt. When nil, a non-owning pod never
// falls back to its local gateway or falsely terminalizes a live attempt on another pod.
type ProviderAuthCommandRouter interface {
	SubmitProviderAuth(ctx context.Context, targetNodeID, envID string, expectedGen uint64, attemptID, callbackURL string) error
	CancelProviderAuth(ctx context.Context, targetNodeID, envID string, expectedGen uint64, attemptID string) error
}

// ProviderAuthAttemptView is the sanitized, session-scoped view returned to the initiating browser.
// It is served exclusively over HTTPS with Cache-Control: no-store and never broadcast over WebSocket.
// When persisted for HA multi-pod visibility, challenge URLs/codes are encrypted at rest with AES-256-GCM
// and wiped on every terminal state.
type ProviderAuthAttemptView struct {
	AttemptID          string                   `json:"attempt_id"`
	ProviderInstanceID string                   `json:"provider_instance_id"`
	DriverKind         model.AgentDriverKind    `json:"driver_kind"`
	InstanceKey        string                   `json:"instance_key"`
	Method             model.ProviderAuthMethod `json:"method"`
	State              string                   `json:"state"`
	VerificationURI    string                   `json:"verification_uri,omitempty"`
	UserCode           string                   `json:"user_code,omitempty"`
	AuthorizeURL       string                   `json:"authorize_url,omitempty"`
	CallbackPrefix     string                   `json:"callback_prefix,omitempty"`
	ExpiresAt          int64                    `json:"expires_at,omitempty"`
	VerificationStatus string                   `json:"verification_status,omitempty"`
	ErrorCode          string                   `json:"error_code,omitempty"`
	ErrorMessage       string                   `json:"error_message,omitempty"`
	UpdatedAt          int64                    `json:"updated_at"`
}

type providerAuthLockKey struct {
	envID       string
	driverKind  model.AgentDriverKind
	instanceKey string
}

type providerAuthRecord struct {
	attemptID          string
	ownerUserID        string
	sessionID          string
	envID              string
	providerInstanceID string
	driverKind         model.AgentDriverKind
	instanceKey        string
	method             model.ProviderAuthMethod
	connGen            uint64
	state              string
	verificationURI    string
	userCode           string
	authorizeURL       string
	callbackPrefix     string
	expiresAt          int64
	verificationStatus string
	errorCode          string
	errorMessage       string
	updatedAt          int64
	terminalAt         time.Time
}

func isProviderAuthTerminalState(state string) bool {
	switch state {
	case "succeeded", "failed", "canceled", "expired":
		return true
	default:
		return false
	}
}

func (r *providerAuthRecord) clearSensitiveLocked() {
	r.verificationURI = ""
	r.userCode = ""
	r.authorizeURL = ""
	r.callbackPrefix = ""
}

func (r *providerAuthRecord) viewLocked() *ProviderAuthAttemptView {
	return &ProviderAuthAttemptView{
		AttemptID:          r.attemptID,
		ProviderInstanceID: r.providerInstanceID,
		DriverKind:         r.driverKind,
		InstanceKey:        r.instanceKey,
		Method:             r.method,
		State:              r.state,
		VerificationURI:    r.verificationURI,
		UserCode:           r.userCode,
		AuthorizeURL:       r.authorizeURL,
		CallbackPrefix:     r.callbackPrefix,
		ExpiresAt:          r.expiresAt,
		VerificationStatus: r.verificationStatus,
		ErrorCode:          r.errorCode,
		ErrorMessage:       r.errorMessage,
		UpdatedAt:          r.updatedAt,
	}
}

func isAllowedCodexAuthOrigin(u *url.URL) bool {
	return u != nil &&
		strings.EqualFold(u.Scheme, "https") &&
		strings.EqualFold(u.Hostname(), "auth.openai.com") &&
		(u.Port() == "" || u.Port() == "443") &&
		u.User == nil &&
		u.Fragment == ""
}

func validateLoopbackRedirectURI(raw string) (port int, path string, ok bool) {
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "http") || u.User != nil || u.Fragment != "" {
		return 0, "", false
	}
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" {
		return 0, "", false
	}
	portStr := u.Port()
	if portStr == "" {
		return 0, "", false
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return 0, "", false
	}
	if !strings.HasPrefix(u.Path, "/") {
		return 0, "", false
	}
	return portNum, u.Path, true
}

func hasWhitespaceOrControl(s string) bool {
	for _, r := range s {
		if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateAntigravityAuthorizeURL(raw string) error {
	if raw == "" || hasWhitespaceOrControl(raw) || strings.Contains(raw, "#") {
		return errors.New("invalid antigravity authorize_url")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return errors.New("invalid antigravity authorize_url")
	}
	if !strings.EqualFold(u.Scheme, "https") ||
		u.User != nil ||
		u.Fragment != "" ||
		u.Port() != "" ||
		!strings.EqualFold(u.Host, antigravityAuthorizeHost) ||
		u.Path != antigravityAuthorizePath ||
		u.RawPath != "" {
		return errors.New("untrusted antigravity authorize_url")
	}

	// Verify raw authority and path before any normalization (e.g. reject dot-segments).
	schemeIdx := strings.Index(raw, "://")
	if schemeIdx == -1 {
		return errors.New("invalid antigravity authorize_url")
	}
	rest := raw[schemeIdx+3:]
	pathStart := strings.IndexByte(rest, '/')
	if pathStart == -1 || !strings.EqualFold(rest[:pathStart], antigravityAuthorizeHost) {
		return errors.New("untrusted antigravity authorize_url")
	}
	pathPart := rest[pathStart:]
	if qIdx := strings.IndexByte(pathPart, '?'); qIdx != -1 {
		pathPart = pathPart[:qIdx]
	}
	if pathPart != antigravityAuthorizePath {
		return errors.New("untrusted antigravity authorize_url path")
	}

	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return errors.New("invalid antigravity authorize_url query")
	}
	states := q["state"]
	responseTypes := q["response_type"]
	redirects := q["redirect_uri"]
	if len(states) != 1 || len(responseTypes) != 1 || len(redirects) != 1 {
		return errors.New("ambiguous antigravity oauth query parameters")
	}
	state := states[0]
	if len(state) < 1 || len(state) > antigravityMaxStateLen || hasWhitespaceOrControl(state) {
		return errors.New("invalid antigravity oauth state")
	}
	if responseTypes[0] != "code" {
		return errors.New("invalid antigravity oauth response_type")
	}
	if redirects[0] != antigravityCallbackRedirect {
		return errors.New("invalid antigravity oauth redirect_uri")
	}
	return nil
}

// validateServerChallengePayload validates all runner-supplied challenge URLs at the server boundary
// before exposing any link or copy action to the browser (P2-1).
func validateServerChallengePayload(driverKind model.AgentDriverKind, method model.ProviderAuthMethod, p *RunnerProviderAuthProgressPayload) error {
	if p.VerificationURI != "" {
		if method != model.ProviderAuthMethodDeviceCode || driverKind != model.AgentDriverCodex {
			return errors.New("unexpected verification_uri for method")
		}
		u, err := url.Parse(p.VerificationURI)
		if err != nil || !isAllowedCodexAuthOrigin(u) {
			return errors.New("untrusted verification_uri")
		}
	}

	if p.AuthorizeURL != "" {
		if method != model.ProviderAuthMethodBrowserCallback {
			return errors.New("unexpected authorize_url for method")
		}
		switch driverKind {
		case model.AgentDriverCodex:
			u, err := url.Parse(p.AuthorizeURL)
			if err != nil || !isAllowedCodexAuthOrigin(u) {
				return errors.New("untrusted authorize_url")
			}
			q := u.Query()
			redirects := q["redirect_uri"]
			states := q["state"]
			challenges := q["code_challenge"]
			methods := q["code_challenge_method"]
			if len(redirects) != 1 || len(states) != 1 || len(challenges) != 1 || len(methods) != 1 {
				return errors.New("ambiguous oauth query parameters")
			}
			if states[0] == "" || challenges[0] == "" || methods[0] != "S256" {
				return errors.New("invalid oauth pkce parameters")
			}
			if _, _, ok := validateLoopbackRedirectURI(redirects[0]); !ok {
				return errors.New("invalid oauth redirect_uri")
			}
		case model.AgentDriverAntigravity:
			if err := validateAntigravityAuthorizeURL(p.AuthorizeURL); err != nil {
				return err
			}
		default:
			return errors.New("unexpected authorize_url for method")
		}
	}

	if p.CallbackPrefix != "" {
		if method != model.ProviderAuthMethodBrowserCallback {
			return errors.New("unexpected callback_prefix for method")
		}
		switch driverKind {
		case model.AgentDriverCodex:
			u, err := url.Parse(p.CallbackPrefix)
			if err != nil || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
				return errors.New("invalid callback_prefix")
			}
			if !strings.EqualFold(u.Scheme, "http") || strings.ToLower(u.Hostname()) != "127.0.0.1" {
				return errors.New("callback_prefix must use numeric loopback")
			}
			portNum, err := strconv.Atoi(u.Port())
			if err != nil || portNum < 1 || portNum > 65535 || !strings.HasPrefix(u.Path, "/") {
				return errors.New("invalid callback_prefix port or path")
			}
		case model.AgentDriverAntigravity:
			if p.CallbackPrefix != antigravityCallbackRedirect {
				return errors.New("invalid antigravity callback_prefix")
			}
		default:
			return errors.New("unexpected callback_prefix for method")
		}
	}

	return nil
}

type providerAuthChallengePayload struct {
	VerificationURI string `json:"verification_uri,omitempty"`
	UserCode        string `json:"user_code,omitempty"`
	AuthorizeURL    string `json:"authorize_url,omitempty"`
	CallbackPrefix  string `json:"callback_prefix,omitempty"`
}

func (p providerAuthChallengePayload) isEmpty() bool {
	return p.VerificationURI == "" && p.UserCode == "" && p.AuthorizeURL == "" && p.CallbackPrefix == ""
}

type providerAuthManager struct {
	store  store.AgentHarnessStore
	signer *ScopedTokenSigner
	nodeID string
	log    mlog.LoggerIFace

	aeadMu sync.Mutex
	aead   cipher.AEAD

	mu           sync.Mutex
	attemptsByID map[string]*providerAuthRecord
	activeByLock map[providerAuthLockKey]string
	now          func() time.Time
}

func newProviderAuthManager() *providerAuthManager {
	return &providerAuthManager{
		attemptsByID: make(map[string]*providerAuthRecord),
		activeByLock: make(map[providerAuthLockKey]string),
		now:          time.Now,
	}
}

func newPersistentProviderAuthManager(st store.AgentHarnessStore, signer *ScopedTokenSigner, nodeID string, log mlog.LoggerIFace) *providerAuthManager {
	m := newProviderAuthManager()
	m.store = st
	m.signer = signer
	m.nodeID = nodeID
	m.log = log
	return m
}

func (m *providerAuthManager) masterCtx() request.CTX {
	l := m.log
	if l == nil {
		l, _ = mlog.NewLogger()
	}
	return store.RequestContextWithMaster(request.EmptyContext(l))
}

func deriveProviderAuthAESKey(masterKey []byte) []byte {
	mac := hmac.New(sha256.New, masterKey)
	_, _ = mac.Write([]byte(providerAuthKeyDerivationDomain))
	return mac.Sum(nil) // 32 bytes (AES-256)
}

func (m *providerAuthManager) resolveAEAD() (cipher.AEAD, error) {
	m.aeadMu.Lock()
	defer m.aeadMu.Unlock()

	if m.aead != nil {
		return m.aead, nil
	}

	var aesKey []byte
	if m.signer != nil {
		masterKey, err := m.signer.resolveKey()
		if err != nil {
			return nil, fmt.Errorf("resolve cluster key for provider auth: %w", err)
		}
		aesKey = deriveProviderAuthAESKey(masterKey)
	} else {
		aesKey = make([]byte, 32)
		if _, err := rand.Read(aesKey); err != nil {
			return nil, fmt.Errorf("generate ephemeral provider auth key: %w", err)
		}
	}
	defer clear(aesKey)

	block, err := aes.NewCipher(aesKey)
	if err != nil {
		return nil, fmt.Errorf("init provider auth AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("init provider auth AES-GCM: %w", err)
	}
	m.aead = aead
	return m.aead, nil
}

func providerAuthAAD(row *model.AgentProviderAuthAttempt) []byte {
	return []byte(fmt.Sprintf("%s|%s|%s|%s|%s", row.Id, row.OwnerUserId, row.SessionId, row.EnvironmentId, row.ProviderInstanceId))
}

func (m *providerAuthManager) encryptChallenge(row *model.AgentProviderAuthAttempt, payload providerAuthChallengePayload) ([]byte, error) {
	if payload.isEmpty() {
		return nil, nil
	}
	aead, err := m.resolveAEAD()
	if err != nil {
		return nil, err
	}
	plain, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal provider auth challenge: %w", err)
	}
	defer clear(plain)

	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("generate provider auth nonce: %w", err)
	}
	sealed := aead.Seal(nonce, nonce, plain, providerAuthAAD(row))
	return sealed, nil
}

func (m *providerAuthManager) decryptChallenge(row *model.AgentProviderAuthAttempt) (providerAuthChallengePayload, error) {
	var payload providerAuthChallengePayload
	if row == nil || len(row.ChallengeCiphertext) == 0 || isProviderAuthTerminalState(row.State) {
		return payload, nil
	}
	aead, err := m.resolveAEAD()
	if err != nil {
		return payload, err
	}
	ns := aead.NonceSize()
	if len(row.ChallengeCiphertext) <= ns {
		return payload, errors.New("corrupted provider auth challenge ciphertext")
	}
	nonce := row.ChallengeCiphertext[:ns]
	ct := row.ChallengeCiphertext[ns:]
	plain, err := aead.Open(nil, nonce, ct, providerAuthAAD(row))
	if err != nil {
		return payload, fmt.Errorf("decrypt provider auth challenge: %w", err)
	}
	defer clear(plain)

	if err := json.Unmarshal(plain, &payload); err != nil {
		return payload, fmt.Errorf("unmarshal provider auth challenge: %w", err)
	}
	return payload, nil
}

func (m *providerAuthManager) rowToView(row *model.AgentProviderAuthAttempt) (*ProviderAuthAttemptView, error) {
	if row == nil {
		return nil, nil
	}
	challenge, err := m.decryptChallenge(row)
	if err != nil {
		return nil, err
	}
	return &ProviderAuthAttemptView{
		AttemptID:          row.Id,
		ProviderInstanceID: row.ProviderInstanceId,
		DriverKind:         row.DriverKind,
		InstanceKey:        row.InstanceKey,
		Method:             row.Method,
		State:              row.State,
		VerificationURI:    challenge.VerificationURI,
		UserCode:           challenge.UserCode,
		AuthorizeURL:       challenge.AuthorizeURL,
		CallbackPrefix:     challenge.CallbackPrefix,
		ExpiresAt:          row.ExpiresAt,
		VerificationStatus: row.VerificationStatus,
		ErrorCode:          row.ErrorCode,
		ErrorMessage:       row.ErrorMessage,
		UpdatedAt:          row.UpdateAt,
	}, nil
}

func (m *providerAuthManager) loadRowForSession(ownerUserID, sessionID, envID, providerID, attemptID string, now time.Time) (*model.AgentProviderAuthAttempt, error) {
	ctx := m.masterCtx()
	row, err := m.store.GetProviderAuthAttempt(ctx, attemptID)
	if err != nil {
		return nil, ErrProviderAuthNotFound
	}
	if row.OwnerUserId != ownerUserID || row.SessionId != sessionID || row.EnvironmentId != envID || row.ProviderInstanceId != providerID {
		return nil, ErrProviderAuthNotFound
	}
	nowMs := now.UnixMilli()
	if !isProviderAuthTerminalState(row.State) && row.ExpiresAt > 0 && nowMs >= row.ExpiresAt {
		row.State = "expired"
		row.ChallengeCiphertext = nil
		row.ErrorCode = "session_ended"
		row.ErrorMessage = providerAuthSessionEndedMsg
		row.UpdateAt = nowMs
		row.TerminalAt = nowMs
		if updated, updErr := m.store.UpdateProviderAuthAttempt(ctx, row); updErr == nil && !updated {
			if fresh, getErr := m.store.GetProviderAuthAttempt(ctx, attemptID); getErr == nil {
				row = fresh
			}
		}
	}
	if isProviderAuthTerminalState(row.State) && row.TerminalAt > 0 && now.Sub(time.UnixMilli(row.TerminalAt)) > providerAuthTerminalRetention {
		_ = m.store.DeleteProviderAuthAttempt(ctx, row.Id)
		return nil, ErrProviderAuthNotFound
	}
	return row, nil
}

func generateAuthAttemptID() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate auth attempt id: %w", err)
	}
	return "auth_" + hex.EncodeToString(buf), nil
}

func (m *providerAuthManager) nowTime() time.Time {
	if m.now != nil {
		return m.now()
	}
	return time.Now()
}

func (m *providerAuthManager) expireAndEvictLocked(now time.Time) {
	nowMs := now.UnixMilli()
	for id, rec := range m.attemptsByID {
		if !isProviderAuthTerminalState(rec.state) && rec.expiresAt > 0 && nowMs >= rec.expiresAt {
			rec.state = "expired"
			rec.errorCode = "session_ended"
			rec.errorMessage = "This sign-in session has ended. Start again to get a new link."
			rec.updatedAt = nowMs
			rec.terminalAt = now
			rec.clearSensitiveLocked()
			lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
			if m.activeByLock[lk] == id {
				delete(m.activeByLock, lk)
			}
		}
		if isProviderAuthTerminalState(rec.state) && !rec.terminalAt.IsZero() && now.Sub(rec.terminalAt) > providerAuthTerminalRetention {
			delete(m.attemptsByID, id)
		}
	}
}

func (m *providerAuthManager) reserveAttempt(
	ownerUserID, sessionID, envID string,
	connGen uint64,
	provider *model.AgentProviderInstance,
	method model.ProviderAuthMethod,
	ttlSeconds int,
) (*providerAuthRecord, error) {
	if connGen == 0 {
		return nil, ErrRunnerNotConnected
	}
	if ttlSeconds <= 0 || ttlSeconds > providerAuthMaxTTLSeconds {
		ttlSeconds = providerAuthDefaultTTLSeconds
	}
	attemptID, err := generateAuthAttemptID()
	if err != nil {
		return nil, err
	}

	if m.store != nil {
		now := m.nowTime()
		nowMs := now.UnixMilli()
		retentionCutoffMs := now.Add(-providerAuthTerminalRetention).UnixMilli()
		dbRow := &model.AgentProviderAuthAttempt{
			Id:                 attemptID,
			OwnerUserId:        ownerUserID,
			SessionId:          sessionID,
			EnvironmentId:      envID,
			ProviderInstanceId: provider.Id,
			DriverKind:         provider.DriverKind,
			InstanceKey:        provider.InstanceKey,
			Method:             method,
			ConnectedNodeId:    m.nodeID,
			ConnGen:            connGen,
			State:              "starting",
			ExpiresAt:          now.Add(time.Duration(ttlSeconds) * time.Second).UnixMilli(),
			CreateAt:           nowMs,
			UpdateAt:           nowMs,
		}
		saved, reserved, storeErr := m.store.ReserveProviderAuthAttempt(m.masterCtx(), dbRow, nowMs, retentionCutoffMs)
		if storeErr != nil {
			return nil, storeErr
		}
		if !reserved {
			return nil, ErrProviderAuthBusy
		}
		return &providerAuthRecord{
			attemptID:          saved.Id,
			ownerUserID:        saved.OwnerUserId,
			sessionID:          saved.SessionId,
			envID:              saved.EnvironmentId,
			providerInstanceID: saved.ProviderInstanceId,
			driverKind:         saved.DriverKind,
			instanceKey:        saved.InstanceKey,
			method:             saved.Method,
			connGen:            saved.ConnGen,
			state:              saved.State,
			expiresAt:          saved.ExpiresAt,
			updatedAt:          saved.UpdateAt,
		}, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.nowTime()
	m.expireAndEvictLocked(now)

	lk := providerAuthLockKey{
		envID:       envID,
		driverKind:  provider.DriverKind,
		instanceKey: provider.InstanceKey,
	}
	if existingID, ok := m.activeByLock[lk]; ok {
		if existing, exists := m.attemptsByID[existingID]; exists && !isProviderAuthTerminalState(existing.state) {
			return nil, ErrProviderAuthBusy
		}
		delete(m.activeByLock, lk)
	}

	nowMs := now.UnixMilli()
	rec := &providerAuthRecord{
		attemptID:          attemptID,
		ownerUserID:        ownerUserID,
		sessionID:          sessionID,
		envID:              envID,
		providerInstanceID: provider.Id,
		driverKind:         provider.DriverKind,
		instanceKey:        provider.InstanceKey,
		method:             method,
		connGen:            connGen,
		state:              "starting",
		expiresAt:          now.Add(time.Duration(ttlSeconds) * time.Second).UnixMilli(),
		updatedAt:          nowMs,
	}
	m.attemptsByID[attemptID] = rec
	m.activeByLock[lk] = attemptID
	return rec, nil
}

func (m *providerAuthManager) snapshotView(attemptID string) *ProviderAuthAttemptView {
	if m.store != nil {
		ctx := m.masterCtx()
		row, err := m.store.GetProviderAuthAttempt(ctx, attemptID)
		if err != nil {
			return nil
		}
		now := m.nowTime()
		nowMs := now.UnixMilli()
		if !isProviderAuthTerminalState(row.State) && row.ExpiresAt > 0 && nowMs >= row.ExpiresAt {
			row.State = "expired"
			row.ChallengeCiphertext = nil
			row.ErrorCode = "session_ended"
			row.ErrorMessage = providerAuthSessionEndedMsg
			row.UpdateAt = nowMs
			row.TerminalAt = nowMs
			if updated, updErr := m.store.UpdateProviderAuthAttempt(ctx, row); updErr == nil && !updated {
				if fresh, getErr := m.store.GetProviderAuthAttempt(ctx, attemptID); getErr == nil {
					row = fresh
				}
			}
		}
		view, viewErr := m.rowToView(row)
		if viewErr != nil {
			return nil
		}
		return view
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return nil
	}
	return rec.viewLocked()
}

func (m *providerAuthManager) abortReserved(attemptID string) {
	if m.store != nil {
		_ = m.store.DeleteProviderAuthAttempt(m.masterCtx(), attemptID)
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return
	}
	lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
	if m.activeByLock[lk] == attemptID {
		delete(m.activeByLock, lk)
	}
	delete(m.attemptsByID, attemptID)
}

const (
	providerAuthProgressMaxRetries = 3
)

func isProviderAuthNonRetryableErr(err error) bool {
	if err == nil {
		return true
	}
	var nfErr *store.ErrNotFound
	return errors.As(err, &nfErr) || errors.Is(err, context.Canceled)
}

func (m *providerAuthManager) retryStoreOp(op func() error) error {
	var lastErr error
	backoff := 50 * time.Millisecond
	for attempt := 0; attempt < providerAuthProgressMaxRetries; attempt++ {
		lastErr = op()
		if lastErr == nil || isProviderAuthNonRetryableErr(lastErr) {
			return lastErr
		}
		if attempt < providerAuthProgressMaxRetries-1 {
			time.Sleep(backoff)
			backoff *= 3
		}
	}
	return lastErr
}

func (m *providerAuthManager) updateProgressAttempt(ctx request.CTX, row *model.AgentProviderAuthAttempt) {
	if err := m.retryStoreOp(func() error {
		_, updateErr := m.store.UpdateProviderAuthAttempt(ctx, row)
		return updateErr
	}); err != nil && m.log != nil {
		m.log.Error("Failed to persist provider auth progress after retries",
			mlog.String("attempt_id", row.Id),
			mlog.String("env_id", row.EnvironmentId),
			mlog.String("target_state", row.State),
			mlog.Err(err),
		)
	}
}

func (m *providerAuthManager) handleProgress(envID string, connGen uint64, p *RunnerProviderAuthProgressPayload) {
	if p == nil || strings.TrimSpace(p.AttemptID) == "" {
		return
	}

	if m.store != nil {
		m.mu.Lock()
		defer m.mu.Unlock()

		ctx := m.masterCtx()
		now := m.nowTime()
		nowMs := now.UnixMilli()

		var row *model.AgentProviderAuthAttempt
		getErr := m.retryStoreOp(func() error {
			var err error
			row, err = m.store.GetProviderAuthAttempt(ctx, p.AttemptID)
			return err
		})
		if getErr != nil {
			var nfErr *store.ErrNotFound
			if !errors.As(getErr, &nfErr) && m.log != nil {
				m.log.Error("Failed to load provider auth attempt for runner progress after retries",
					mlog.String("attempt_id", p.AttemptID),
					mlog.String("env_id", envID),
					mlog.String("progress_state", p.State),
					mlog.Err(getErr),
				)
			}
			return
		}
		if row.EnvironmentId != envID || row.DriverKind != p.DriverKind || row.InstanceKey != p.InstanceKey {
			return
		}
		if row.ConnGen == 0 || row.ConnGen != connGen {
			return
		}
		if m.nodeID != "" && row.ConnectedNodeId != "" && row.ConnectedNodeId != m.nodeID {
			return
		}
		if isProviderAuthTerminalState(row.State) {
			return
		}
		if row.ExpiresAt > 0 && nowMs >= row.ExpiresAt {
			row.State = "expired"
			row.ChallengeCiphertext = nil
			row.ErrorCode = "session_ended"
			row.ErrorMessage = providerAuthSessionEndedMsg
			row.UpdateAt = nowMs
			row.TerminalAt = nowMs
			m.updateProgressAttempt(ctx, row)
			return
		}

		if err := validateServerChallengePayload(row.DriverKind, row.Method, p); err != nil {
			row.State = "failed"
			row.ChallengeCiphertext = nil
			row.ErrorCode = "internal"
			row.ErrorMessage = "The workspace runner returned an invalid sign-in link."
			row.UpdateAt = nowMs
			row.TerminalAt = nowMs
			m.updateProgressAttempt(ctx, row)
			return
		}

		switch p.State {
		case "starting", "awaiting_device_code", "awaiting_callback", "verifying":
			challenge, decErr := m.decryptChallenge(row)
			if decErr != nil {
				if m.log != nil {
					m.log.Warn("Failed to decrypt existing provider auth challenge", mlog.String("attempt_id", row.Id), mlog.Err(decErr))
				}
				return
			}
			if p.VerificationURI != "" {
				challenge.VerificationURI = p.VerificationURI
			}
			if p.UserCode != "" {
				challenge.UserCode = p.UserCode
			}
			if p.AuthorizeURL != "" {
				challenge.AuthorizeURL = p.AuthorizeURL
			}
			if p.CallbackPrefix != "" {
				challenge.CallbackPrefix = p.CallbackPrefix
			}
			ct, encErr := m.encryptChallenge(row, challenge)
			if encErr != nil {
				if m.log != nil {
					m.log.Warn("Failed to encrypt provider auth challenge", mlog.String("attempt_id", row.Id), mlog.Err(encErr))
				}
				return
			}
			row.State = p.State
			row.ChallengeCiphertext = ct
			if p.ExpiresAt > 0 && (row.ExpiresAt == 0 || p.ExpiresAt < row.ExpiresAt) {
				row.ExpiresAt = p.ExpiresAt
			}
			row.ErrorCode = p.ErrorCode
			row.ErrorMessage = p.ErrorMessage
			row.UpdateAt = nowMs
			m.updateProgressAttempt(ctx, row)
		case "succeeded", "failed", "canceled", "expired":
			row.State = p.State
			row.ChallengeCiphertext = nil
			row.VerificationStatus = p.VerificationStatus
			row.ErrorCode = p.ErrorCode
			row.ErrorMessage = p.ErrorMessage
			row.UpdateAt = nowMs
			row.TerminalAt = nowMs
			m.updateProgressAttempt(ctx, row)
		}
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.nowTime()
	m.expireAndEvictLocked(now)

	rec, ok := m.attemptsByID[p.AttemptID]
	if !ok {
		return
	}
	// Strictly validate environment, provider identity, and exact authenticated connection generation.
	if rec.envID != envID || rec.driverKind != p.DriverKind || rec.instanceKey != p.InstanceKey {
		return
	}
	if rec.connGen == 0 || rec.connGen != connGen {
		return
	}
	// Terminal states (including user cancel) are immutable against late runner frames.
	if isProviderAuthTerminalState(rec.state) {
		return
	}

	nowMs := now.UnixMilli()

	// Validate runner-supplied challenge URLs at the server boundary before exposing them to the browser.
	if err := validateServerChallengePayload(rec.driverKind, rec.method, p); err != nil {
		rec.state = "failed"
		rec.errorCode = "internal"
		rec.errorMessage = "The workspace runner returned an invalid sign-in link."
		rec.updatedAt = nowMs
		rec.terminalAt = now
		rec.clearSensitiveLocked()
		lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
		if m.activeByLock[lk] == rec.attemptID {
			delete(m.activeByLock, lk)
		}
		return
	}

	switch p.State {
	case "starting", "awaiting_device_code", "awaiting_callback", "verifying":
		rec.state = p.State
		if p.VerificationURI != "" {
			rec.verificationURI = p.VerificationURI
		}
		if p.UserCode != "" {
			rec.userCode = p.UserCode
		}
		if p.AuthorizeURL != "" {
			rec.authorizeURL = p.AuthorizeURL
		}
		if p.CallbackPrefix != "" {
			rec.callbackPrefix = p.CallbackPrefix
		}
		if p.ExpiresAt > 0 && (rec.expiresAt == 0 || p.ExpiresAt < rec.expiresAt) {
			rec.expiresAt = p.ExpiresAt
		}
		rec.errorCode = p.ErrorCode
		rec.errorMessage = p.ErrorMessage
		rec.updatedAt = nowMs
	case "succeeded", "failed", "canceled", "expired":
		rec.state = p.State
		rec.verificationStatus = p.VerificationStatus
		rec.errorCode = p.ErrorCode
		rec.errorMessage = p.ErrorMessage
		rec.updatedAt = nowMs
		rec.terminalAt = now
		rec.clearSensitiveLocked()
		lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
		if m.activeByLock[lk] == rec.attemptID {
			delete(m.activeByLock, lk)
		}
	}
}

func (m *providerAuthManager) invalidateEnvGen(envID string, departingGen uint64) {
	if departingGen == 0 {
		m.invalidateEnv(envID, 0)
		return
	}
	if m.store != nil {
		_, _ = m.store.InvalidateProviderAuthAttemptsForEnv(m.masterCtx(), envID, m.nodeID, departingGen, 0, m.nowTime().UnixMilli())
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.nowTime()
	nowMs := now.UnixMilli()
	for id, rec := range m.attemptsByID {
		if rec.envID != envID || rec.connGen != departingGen || isProviderAuthTerminalState(rec.state) {
			continue
		}
		rec.state = "expired"
		rec.errorCode = "session_ended"
		rec.errorMessage = "This sign-in session has ended. Start again to get a new link."
		rec.updatedAt = nowMs
		rec.terminalAt = now
		rec.clearSensitiveLocked()
		lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
		if m.activeByLock[lk] == id {
			delete(m.activeByLock, lk)
		}
	}
}

func (m *providerAuthManager) invalidateEnv(envID string, exceptConnGen uint64) {
	if m.store != nil {
		_, _ = m.store.InvalidateProviderAuthAttemptsForEnv(m.masterCtx(), envID, m.nodeID, 0, exceptConnGen, m.nowTime().UnixMilli())
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.nowTime()
	nowMs := now.UnixMilli()
	for id, rec := range m.attemptsByID {
		if rec.envID != envID || isProviderAuthTerminalState(rec.state) {
			continue
		}
		if exceptConnGen != 0 && rec.connGen == exceptConnGen {
			continue
		}
		rec.state = "expired"
		rec.errorCode = "session_ended"
		rec.errorMessage = "This sign-in session has ended. Start again to get a new link."
		rec.updatedAt = nowMs
		rec.terminalAt = now
		rec.clearSensitiveLocked()
		lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
		if m.activeByLock[lk] == id {
			delete(m.activeByLock, lk)
		}
	}
}

func (m *providerAuthManager) getAttemptForSession(ownerUserID, sessionID, envID, providerID, attemptID string) (*ProviderAuthAttemptView, error) {
	if m.store != nil {
		row, err := m.loadRowForSession(ownerUserID, sessionID, envID, providerID, attemptID, m.nowTime())
		if err != nil {
			return nil, err
		}
		return m.rowToView(row)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	m.expireAndEvictLocked(m.nowTime())

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return nil, ErrProviderAuthNotFound
	}
	if rec.ownerUserID != ownerUserID || rec.sessionID != sessionID || rec.envID != envID || rec.providerInstanceID != providerID {
		return nil, ErrProviderAuthNotFound
	}
	return rec.viewLocked(), nil
}

func (m *providerAuthManager) getActiveAttemptForSession(ownerUserID, sessionID, envID, providerID string) *ProviderAuthAttemptView {
	if m.store != nil {
		row, err := m.store.GetActiveProviderAuthAttempt(m.masterCtx(), ownerUserID, sessionID, envID, providerID, m.nowTime().UnixMilli())
		if err != nil {
			return nil
		}
		view, viewErr := m.rowToView(row)
		if viewErr != nil {
			return nil
		}
		return view
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	m.expireAndEvictLocked(m.nowTime())

	for _, rec := range m.attemptsByID {
		if isProviderAuthTerminalState(rec.state) {
			continue
		}
		if rec.ownerUserID == ownerUserID && rec.sessionID == sessionID && rec.envID == envID && rec.providerInstanceID == providerID {
			return rec.viewLocked()
		}
	}
	return nil
}

func (m *providerAuthManager) invalidateEnvForNode(envID, targetNodeID string, departingGen uint64) {
	if m.store != nil {
		_, _ = m.store.InvalidateProviderAuthAttemptsForEnv(m.masterCtx(), envID, targetNodeID, departingGen, 0, m.nowTime().UnixMilli())
		return
	}
	m.invalidateEnvGen(envID, departingGen)
}

func (m *providerAuthManager) prepareSubmitForSession(ownerUserID, sessionID, envID, providerID, attemptID string) (view *ProviderAuthAttemptView, boundNodeID string, connGen uint64, shouldForward bool, err error) {
	if m.store != nil {
		row, loadErr := m.loadRowForSession(ownerUserID, sessionID, envID, providerID, attemptID, m.nowTime())
		if loadErr != nil {
			return nil, "", 0, false, loadErr
		}
		v, viewErr := m.rowToView(row)
		if viewErr != nil {
			return nil, "", 0, false, viewErr
		}
		if isProviderAuthTerminalState(row.State) {
			return v, row.ConnectedNodeId, row.ConnGen, false, nil
		}
		if row.Method != model.ProviderAuthMethodBrowserCallback {
			return nil, "", 0, false, ErrProviderAuthInvalidReq
		}
		if row.State == "verifying" {
			return v, row.ConnectedNodeId, row.ConnGen, false, nil
		}
		return v, row.ConnectedNodeId, row.ConnGen, true, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	m.expireAndEvictLocked(m.nowTime())

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return nil, "", 0, false, ErrProviderAuthNotFound
	}
	if rec.ownerUserID != ownerUserID || rec.sessionID != sessionID || rec.envID != envID || rec.providerInstanceID != providerID {
		return nil, "", 0, false, ErrProviderAuthNotFound
	}
	if isProviderAuthTerminalState(rec.state) {
		return rec.viewLocked(), m.nodeID, rec.connGen, false, nil
	}
	if rec.method != model.ProviderAuthMethodBrowserCallback {
		return nil, "", 0, false, ErrProviderAuthInvalidReq
	}
	if rec.state == "verifying" {
		return rec.viewLocked(), m.nodeID, rec.connGen, false, nil
	}
	return rec.viewLocked(), m.nodeID, rec.connGen, true, nil
}

func (m *providerAuthManager) prepareCancelForSession(ownerUserID, sessionID, envID, providerID, attemptID string) (view *ProviderAuthAttemptView, boundNodeID string, connGen uint64, needsRunnerCancel bool, err error) {
	if m.store != nil {
		row, loadErr := m.loadRowForSession(ownerUserID, sessionID, envID, providerID, attemptID, m.nowTime())
		if loadErr != nil {
			return nil, "", 0, false, loadErr
		}
		v, viewErr := m.rowToView(row)
		if viewErr != nil {
			return nil, "", 0, false, viewErr
		}
		if isProviderAuthTerminalState(row.State) {
			return v, row.ConnectedNodeId, row.ConnGen, false, nil
		}
		return v, row.ConnectedNodeId, row.ConnGen, true, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	m.expireAndEvictLocked(m.nowTime())

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return nil, "", 0, false, ErrProviderAuthNotFound
	}
	if rec.ownerUserID != ownerUserID || rec.sessionID != sessionID || rec.envID != envID || rec.providerInstanceID != providerID {
		return nil, "", 0, false, ErrProviderAuthNotFound
	}
	if isProviderAuthTerminalState(rec.state) {
		return rec.viewLocked(), m.nodeID, rec.connGen, false, nil
	}
	return rec.viewLocked(), m.nodeID, rec.connGen, true, nil
}

func (m *providerAuthManager) commitCanceledForSession(ownerUserID, sessionID, envID, providerID, attemptID string) (*ProviderAuthAttemptView, error) {
	if m.store != nil {
		now := m.nowTime()
		row, loadErr := m.loadRowForSession(ownerUserID, sessionID, envID, providerID, attemptID, now)
		if loadErr != nil {
			return nil, loadErr
		}
		if isProviderAuthTerminalState(row.State) {
			return m.rowToView(row)
		}
		nowMs := now.UnixMilli()
		row.State = "canceled"
		row.ChallengeCiphertext = nil
		row.ErrorCode = ""
		row.ErrorMessage = "Sign-in canceled."
		row.UpdateAt = nowMs
		row.TerminalAt = nowMs
		updated, updErr := m.store.UpdateProviderAuthAttempt(m.masterCtx(), row)
		if updErr != nil {
			return nil, updErr
		}
		if !updated {
			fresh, getErr := m.store.GetProviderAuthAttempt(m.masterCtx(), attemptID)
			if getErr != nil {
				return nil, ErrProviderAuthNotFound
			}
			row = fresh
		}
		return m.rowToView(row)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	now := m.nowTime()
	m.expireAndEvictLocked(now)

	rec, ok := m.attemptsByID[attemptID]
	if !ok {
		return nil, ErrProviderAuthNotFound
	}
	if rec.ownerUserID != ownerUserID || rec.sessionID != sessionID || rec.envID != envID || rec.providerInstanceID != providerID {
		return nil, ErrProviderAuthNotFound
	}
	if isProviderAuthTerminalState(rec.state) {
		return rec.viewLocked(), nil
	}
	rec.state = "canceled"
	rec.errorCode = ""
	rec.errorMessage = "Sign-in canceled."
	rec.updatedAt = now.UnixMilli()
	rec.terminalAt = now
	rec.clearSensitiveLocked()
	lk := providerAuthLockKey{envID: rec.envID, driverKind: rec.driverKind, instanceKey: rec.instanceKey}
	if m.activeByLock[lk] == rec.attemptID {
		delete(m.activeByLock, lk)
	}
	return rec.viewLocked(), nil
}

// StartProviderAuthRequest is the write-only payload for POST /providers/{id}/auth/start.
type StartProviderAuthRequest struct {
	Method     model.ProviderAuthMethod `json:"method"`
	UpstreamID string                   `json:"upstream_id,omitempty"`
	APIKey     string                   `json:"api_key,omitempty"`
}

// SubmitProviderAuthRequest is the write-only payload for POST /providers/{id}/auth/attempts/{attempt_id}/submit.
type SubmitProviderAuthRequest struct {
	CallbackURL string `json:"callback_url"`
}

func providerSupportsAuthMethod(p *model.AgentProviderInstance, method model.ProviderAuthMethod) bool {
	if p == nil {
		return false
	}
	for _, m := range p.Capabilities.AuthMethods {
		if m == method {
			return true
		}
	}
	return false
}

// ProviderAuthErrorToAppError maps sentinel errors to localized AppErrors.
func ProviderAuthErrorToAppError(where string, err error) *model.AppError {
	switch {
	case errors.Is(err, ErrProviderAuthNotFound):
		return model.NewAppError(where, "api.agent_harness.provider_auth.not_found.app_error", nil, err.Error(), http.StatusNotFound)
	case errors.Is(err, ErrProviderAuthBusy):
		return model.NewAppError(where, "api.agent_harness.provider_auth.busy.app_error", nil, err.Error(), http.StatusConflict)
	case errors.Is(err, ErrProviderAuthUnsupported):
		return model.NewAppError(where, "api.agent_harness.provider_auth.unsupported.app_error", nil, err.Error(), http.StatusBadRequest)
	case errors.Is(err, ErrProviderAuthDisabled):
		return model.NewAppError(where, "api.agent_harness.provider_disabled.app_error", nil, err.Error(), http.StatusConflict)
	case errors.Is(err, ErrProviderAuthInvalidReq):
		return model.NewAppError(where, "api.agent_harness.provider_auth.invalid_request.app_error", nil, err.Error(), http.StatusBadRequest)
	case errors.Is(err, ErrRunnerNotConnected):
		return model.NewAppError(where, "api.agent_harness.runner_offline.app_error", nil, err.Error(), http.StatusConflict)
	case errors.Is(err, ErrProviderAuthSessionEnd), errors.Is(err, ErrRunnerConnChanged):
		return model.NewAppError(where, "api.agent_harness.provider_auth.session_ended.app_error", nil, err.Error(), http.StatusConflict)
	case errors.Is(err, ErrProviderAuthCancelFailed):
		return model.NewAppError(where, "api.agent_harness.provider_auth.cancel_failed.app_error", nil, err.Error(), http.StatusServiceUnavailable)
	case errors.Is(err, ErrPeerRoutingUnsupported):
		return model.NewAppError(where, "api.agent_harness.peer_routing_unsupported.app_error", nil, err.Error(), http.StatusServiceUnavailable)
	case errors.Is(err, ErrProviderAuthNodeMismatch),
		errors.Is(err, ErrPeerUnavailable):
		return model.NewAppError(where, "api.agent_harness.provider_auth.node_mismatch.app_error", nil, err.Error(), http.StatusServiceUnavailable)
	default:
		return model.NewAppError(where, "api.agent_harness.internal.app_error", nil, err.Error(), http.StatusInternalServerError)
	}
}

func (o *Orchestrator) resolveOwnedProvider(rctx request.CTX, userID, providerID string) (*model.AgentEnvironment, *model.AgentProviderInstance, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(providerID) == "" {
		return nil, nil, ErrProviderAuthNotFound
	}
	env, err := o.store.GetEnvironmentByOwner(rctx, userID)
	if err != nil {
		var nfErr *store.ErrNotFound
		if errors.As(err, &nfErr) {
			return nil, nil, ErrProviderAuthNotFound
		}
		return nil, nil, err
	}
	if env == nil || env.DeleteAt > 0 {
		return nil, nil, ErrProviderAuthNotFound
	}
	providers, err := o.store.ListProviderInstancesByEnv(rctx, env.Id)
	if err != nil {
		return nil, nil, err
	}
	for _, p := range providers {
		if p.Id == providerID {
			return env, p, nil
		}
	}
	return nil, nil, ErrProviderAuthNotFound
}

// StartProviderAuth initiates an ephemeral, session-bound interactive authentication or credential action on the user's runner.
func (o *Orchestrator) StartProviderAuth(
	rctx request.CTX,
	userID, sessionID, providerID string,
	req StartProviderAuthRequest,
) (*ProviderAuthAttemptView, error) {
	if err := validateStartProviderAuthRequest(sessionID, req); err != nil {
		return nil, err
	}

	masterCtx := store.RequestContextWithMaster(rctx)
	env, provider, err := o.resolveOwnedProvider(masterCtx, userID, providerID)
	if err != nil {
		return nil, err
	}
	if err := validateProviderForAuthStart(provider, req); err != nil {
		return nil, err
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}

	// Local fast-path when the runner is connected to this pod.
	if connGen := o.gateway.CurrentConnGen(env.Id); connGen != 0 {
		return o.reserveAndSendProviderAuthStartLocal(ctx, userID, sessionID, env.Id, connGen, provider, req)
	}

	// Cross-pod routing when the runner is connected to a live remote peer.
	if target := o.resolveLivePeerFromEnv(env); target != "" {
		return o.runnerRouter.StartProviderAuth(ctx, target, userID, sessionID, env.Id, provider.Id, req)
	}
	if o.resolvePresentPeerFromEnv(env) != "" {
		return nil, ErrPeerRoutingUnsupported
	}

	return nil, ErrRunnerNotConnected
}

// startProviderAuthLocal executes StartProviderAuth strictly on the local pod without re-routing
// (single-hop invariant for inbound ClusterRunnerRouter RPCs).
func (o *Orchestrator) startProviderAuthLocal(
	rctx request.CTX,
	userID, sessionID, envID, providerID string,
	req StartProviderAuthRequest,
) (*ProviderAuthAttemptView, error) {
	if err := validateStartProviderAuthRequest(sessionID, req); err != nil {
		return nil, err
	}
	masterCtx := store.RequestContextWithMaster(rctx)
	env, provider, err := o.resolveOwnedProvider(masterCtx, userID, providerID)
	if err != nil {
		return nil, err
	}
	if envID != "" && env.Id != envID {
		return nil, ErrProviderAuthNotFound
	}
	if err := validateProviderForAuthStart(provider, req); err != nil {
		return nil, err
	}
	connGen := o.gateway.CurrentConnGen(env.Id)
	if connGen == 0 {
		return nil, ErrRunnerNotConnected
	}
	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}
	return o.reserveAndSendProviderAuthStartLocal(ctx, userID, sessionID, env.Id, connGen, provider, req)
}

func validateStartProviderAuthRequest(sessionID string, req StartProviderAuthRequest) error {
	if !req.Method.IsValid() || strings.TrimSpace(sessionID) == "" {
		return ErrProviderAuthInvalidReq
	}
	if req.Method == model.ProviderAuthMethodAPIKey && strings.TrimSpace(req.APIKey) == "" {
		return ErrProviderAuthInvalidReq
	}
	if req.Method == model.ProviderAuthMethodUpstreamAPIKey && (strings.TrimSpace(req.UpstreamID) == "" || strings.TrimSpace(req.APIKey) == "") {
		return ErrProviderAuthInvalidReq
	}
	return nil
}

func validateProviderForAuthStart(provider *model.AgentProviderInstance, req StartProviderAuthRequest) error {
	if !provider.Enabled {
		return ErrProviderAuthDisabled
	}
	if provider.DriverKind == model.AgentDriverOpenCode && req.Method == model.ProviderAuthMethodSignOut && strings.TrimSpace(req.UpstreamID) == "" {
		return ErrProviderAuthInvalidReq
	}
	if !providerSupportsAuthMethod(provider, req.Method) {
		return ErrProviderAuthUnsupported
	}
	return nil
}

func (o *Orchestrator) reserveAndSendProviderAuthStartLocal(
	ctx context.Context,
	userID, sessionID, envID string,
	connGen uint64,
	provider *model.AgentProviderInstance,
	req StartProviderAuthRequest,
) (*ProviderAuthAttemptView, error) {
	// Bind the exact connection generation BEFORE sending so no replacement runner can receive or spoof this attempt (P1-3).
	rec, err := o.providerAuth.reserveAttempt(userID, sessionID, envID, connGen, provider, req.Method, providerAuthDefaultTTLSeconds)
	if err != nil {
		return nil, err
	}

	payload := ServerProviderAuthStartPayload{
		AttemptID:   rec.attemptID,
		DriverKind:  provider.DriverKind,
		InstanceKey: provider.InstanceKey,
		Method:      req.Method,
		UpstreamID:  strings.TrimSpace(req.UpstreamID),
		APIKey:      req.APIKey,
		TTLSeconds:  providerAuthDefaultTTLSeconds,
	}

	if sendErr := o.gateway.SendCommandSyncForGen(ctx, envID, connGen, MsgServerProviderAuthStart, payload); sendErr != nil {
		o.providerAuth.abortReserved(rec.attemptID)
		return nil, sendErr
	}

	view := o.providerAuth.snapshotView(rec.attemptID)
	if view == nil {
		return nil, ErrProviderAuthSessionEnd
	}
	return view, nil
}

// GetProviderAuthAttempt returns the current status of a session-bound auth attempt.
func (o *Orchestrator) GetProviderAuthAttempt(
	rctx request.CTX,
	userID, sessionID, providerID, attemptID string,
) (*ProviderAuthAttemptView, error) {
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(attemptID) == "" {
		return nil, ErrProviderAuthNotFound
	}
	env, provider, err := o.resolveOwnedProvider(rctx, userID, providerID)
	if err != nil {
		return nil, err
	}
	return o.providerAuth.getAttemptForSession(userID, sessionID, env.Id, provider.Id, attemptID)
}

// GetActiveProviderAuthAttempt returns the initiating session's active non-terminal attempt for providerID, if any.
func (o *Orchestrator) GetActiveProviderAuthAttempt(
	rctx request.CTX,
	userID, sessionID, providerID string,
) (*ProviderAuthAttemptView, error) {
	if strings.TrimSpace(sessionID) == "" {
		return nil, nil
	}
	env, provider, err := o.resolveOwnedProvider(rctx, userID, providerID)
	if err != nil {
		return nil, err
	}
	return o.providerAuth.getActiveAttemptForSession(userID, sessionID, env.Id, provider.Id), nil
}

// SubmitProviderAuthCallback forwards a pasted browser return address ONLY to the exact runner generation bound to the attempt (P1-3).
func (o *Orchestrator) SubmitProviderAuthCallback(
	rctx request.CTX,
	userID, sessionID, providerID, attemptID string,
	req SubmitProviderAuthRequest,
) (*ProviderAuthAttemptView, error) {
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(attemptID) == "" || strings.TrimSpace(req.CallbackURL) == "" {
		return nil, ErrProviderAuthInvalidReq
	}
	env, provider, err := o.resolveOwnedProvider(rctx, userID, providerID)
	if err != nil {
		return nil, err
	}
	view, boundNodeID, expectedGen, shouldForward, err := o.providerAuth.prepareSubmitForSession(userID, sessionID, env.Id, provider.Id, attemptID)
	if err != nil {
		return nil, err
	}
	if !shouldForward {
		return view, nil
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}

	// Route or guard cross-node attempts BEFORE touching this pod's local RunnerGateway,
	// so a non-owning pod never mistakes its own empty connection map for a dead runner
	// (nor matches an unrelated local connection with the same generation number).
	if boundNodeID != "" && boundNodeID != o.providerAuth.nodeID {
		if o.providerAuthRouter != nil {
			if err := o.providerAuthRouter.SubmitProviderAuth(ctx, boundNodeID, env.Id, expectedGen, attemptID, req.CallbackURL); err != nil {
				if errors.Is(err, ErrPeerUnavailable) || errors.Is(err, ErrPeerRoutingUnsupported) {
					// Peer is either not yet discovered (cold start / partition) or pre-Slice-1B.
					// Check authoritative DB ownership before expiring: only expire if Postgres
					// confirms the runner has actually left boundNodeID.
					masterCtx := store.RequestContextWithMaster(rctx)
					freshEnv, getErr := o.store.GetEnvironment(masterCtx, env.Id)
					if getErr != nil && !isStoreNotFound(getErr) {
						return nil, getErr
					}
					if isStoreNotFound(getErr) || freshEnv == nil || freshEnv.ConnectedNodeId == "" || freshEnv.ConnectedNodeId != boundNodeID {
						o.providerAuth.invalidateEnvForNode(env.Id, boundNodeID, expectedGen)
						return nil, ErrProviderAuthSessionEnd
					}
					return nil, ErrProviderAuthNodeMismatch
				}
				if errors.Is(err, ErrRunnerNotConnected) || errors.Is(err, ErrRunnerConnChanged) {
					o.providerAuth.invalidateEnvForNode(env.Id, boundNodeID, expectedGen)
					return nil, ErrProviderAuthSessionEnd
				}
				return nil, err
			}
			return view, nil
		}
		masterCtx := store.RequestContextWithMaster(rctx)
		freshEnv, getErr := o.store.GetEnvironment(masterCtx, env.Id)
		if getErr != nil {
			return nil, getErr
		}
		if freshEnv == nil || freshEnv.ConnectedNodeId == "" || freshEnv.ConnectedNodeId != boundNodeID {
			o.providerAuth.invalidateEnvForNode(env.Id, boundNodeID, expectedGen)
			return nil, ErrProviderAuthSessionEnd
		}
		return nil, ErrProviderAuthNodeMismatch
	}

	if err := o.gateway.SendCommandSyncForGen(ctx, env.Id, expectedGen, MsgServerProviderAuthSubmit, ServerProviderAuthSubmitPayload{
		AttemptID:   attemptID,
		CallbackURL: req.CallbackURL,
	}); err != nil {
		if errors.Is(err, ErrRunnerNotConnected) || errors.Is(err, ErrRunnerConnChanged) {
			o.providerAuth.invalidateEnv(env.Id, o.gateway.CurrentConnGen(env.Id))
			return nil, ErrProviderAuthSessionEnd
		}
		return nil, err
	}
	return view, nil
}

// CancelProviderAuthAttempt delivers cancellation to the bound runner generation before confirming canceled (P1-5).
func (o *Orchestrator) CancelProviderAuthAttempt(
	rctx request.CTX,
	userID, sessionID, providerID, attemptID string,
) (*ProviderAuthAttemptView, error) {
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(attemptID) == "" {
		return nil, ErrProviderAuthNotFound
	}
	env, provider, err := o.resolveOwnedProvider(rctx, userID, providerID)
	if err != nil {
		return nil, err
	}
	view, boundNodeID, expectedGen, needsRunnerCancel, err := o.providerAuth.prepareCancelForSession(userID, sessionID, env.Id, provider.Id, attemptID)
	if err != nil {
		return nil, err
	}
	if !needsRunnerCancel {
		return view, nil
	}

	ctx := rctx.Context()
	if ctx == nil {
		ctx = context.Background()
	}

	// Never treat another pod's local ErrRunnerNotConnected or missing peer presence as sufficient
	// to commit canceled while Postgres still names boundNodeID as the owner.
	if boundNodeID != "" && boundNodeID != o.providerAuth.nodeID {
		if o.providerAuthRouter != nil {
			sendErr := o.providerAuthRouter.CancelProviderAuth(ctx, boundNodeID, env.Id, expectedGen, attemptID)
			if errors.Is(sendErr, ErrPeerUnavailable) || errors.Is(sendErr, ErrPeerRoutingUnsupported) {
				masterCtx := store.RequestContextWithMaster(rctx)
				freshEnv, getErr := o.store.GetEnvironment(masterCtx, env.Id)
				if getErr != nil && !isStoreNotFound(getErr) {
					return nil, fmt.Errorf("%w: %v", ErrProviderAuthCancelFailed, getErr)
				}
				if !isStoreNotFound(getErr) && freshEnv != nil && freshEnv.ConnectedNodeId == boundNodeID {
					return nil, fmt.Errorf("%w: %w", ErrProviderAuthCancelFailed, sendErr)
				}
				return o.providerAuth.commitCanceledForSession(userID, sessionID, env.Id, provider.Id, attemptID)
			}
			if sendErr != nil && !errors.Is(sendErr, ErrRunnerNotConnected) && !errors.Is(sendErr, ErrRunnerConnChanged) {
				return nil, fmt.Errorf("%w: %v", ErrProviderAuthCancelFailed, sendErr)
			}
			return o.providerAuth.commitCanceledForSession(userID, sessionID, env.Id, provider.Id, attemptID)
		}
		masterCtx := store.RequestContextWithMaster(rctx)
		freshEnv, getErr := o.store.GetEnvironment(masterCtx, env.Id)
		if getErr != nil {
			return nil, fmt.Errorf("%w: %v", ErrProviderAuthCancelFailed, getErr)
		}
		if freshEnv != nil && freshEnv.ConnectedNodeId == boundNodeID {
			return nil, fmt.Errorf("%w: runner is connected to node %s", ErrProviderAuthCancelFailed, boundNodeID)
		}
		return o.providerAuth.commitCanceledForSession(userID, sessionID, env.Id, provider.Id, attemptID)
	}

	sendErr := o.gateway.SendCommandSyncForGen(ctx, env.Id, expectedGen, MsgServerProviderAuthCancel, ServerProviderAuthCancelPayload{
		AttemptID: attemptID,
	})
	if sendErr != nil && !errors.Is(sendErr, ErrRunnerNotConnected) && !errors.Is(sendErr, ErrRunnerConnChanged) {
		// Runner is still connected on expectedGen but could not accept cancel (e.g. outbound queue full);
		// surface the delivery failure instead of falsely claiming the live login process stopped.
		return nil, fmt.Errorf("%w: %v", ErrProviderAuthCancelFailed, sendErr)
	}

	return o.providerAuth.commitCanceledForSession(userID, sessionID, env.Id, provider.Id, attemptID)
}
