// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

// memHarnessStore is a thread-safe in-memory implementation of store.AgentHarnessStore for unit tests.
type memHarnessStore struct {
	mu             sync.RWMutex
	envTxMu        sync.Mutex
	envTxLocks     map[string]*sync.Mutex
	runTxLocks     map[string]*sync.Mutex
	envs           map[string]*model.AgentEnvironment
	providers      map[string][]*model.AgentProviderInstance
	threads        map[string]*model.AgentThread
	runs           map[string]*model.AgentRun
	items          map[string][]*model.AgentTurnItem
	requests       map[string]*model.AgentRuntimeRequest
	schedules      map[string]*model.AgentSchedule
	scheduleClaims map[string]struct {
		token string
		at    int64
	}
	htmlArtifacts        map[string]*model.AgentHTMLArtifact
	secretRequests       map[string]*model.AgentSecretRequest
	providerAuthAttempts map[string]*model.AgentProviderAuthAttempt
}

func newMemHarnessStore() *memHarnessStore {
	return &memHarnessStore{
		envTxLocks: make(map[string]*sync.Mutex),
		envs:       make(map[string]*model.AgentEnvironment),
		providers:  make(map[string][]*model.AgentProviderInstance),
		threads:    make(map[string]*model.AgentThread),
		runs:       make(map[string]*model.AgentRun),
		items:      make(map[string][]*model.AgentTurnItem),
		requests:   make(map[string]*model.AgentRuntimeRequest),
		schedules:  make(map[string]*model.AgentSchedule),
		scheduleClaims: make(map[string]struct {
			token string
			at    int64
		}),
		htmlArtifacts:        make(map[string]*model.AgentHTMLArtifact),
		secretRequests:       make(map[string]*model.AgentSecretRequest),
		providerAuthAttempts: make(map[string]*model.AgentProviderAuthAttempt),
	}
}

func (m *memHarnessStore) SaveEnvironment(_ request.CTX, env *model.AgentEnvironment) (*model.AgentEnvironment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := env.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	for _, existing := range m.envs {
		if existing.DeleteAt == 0 && existing.OwnerUserId == cp.OwnerUserId {
			return nil, store.NewErrConflict("AgentEnvironment", nil, "owner_user_id="+cp.OwnerUserId)
		}
		if existing.DeleteAt == 0 && cp.AuthTokenHash != "" && existing.AuthTokenHash == cp.AuthTokenHash {
			return nil, store.NewErrConflict("AgentEnvironment", nil, "authtokenhash")
		}
	}
	m.envs[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetEnvironment(_ request.CTX, id string) (*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	env, ok := m.envs[id]
	if !ok || env.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentEnvironment", id)
	}
	return env.Clone(), nil
}

func (m *memHarnessStore) GetEnvironmentByOwner(_ request.CTX, ownerUserID string) (*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, env := range m.envs {
		if env.DeleteAt == 0 && env.OwnerUserId == ownerUserID {
			return env.Clone(), nil
		}
	}
	return nil, store.NewErrNotFound("AgentEnvironment", "owner_user_id="+ownerUserID)
}

func (m *memHarnessStore) GetEnvironmentByTokenHash(_ request.CTX, tokenHash string) (*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if tokenHash == "" {
		return nil, store.NewErrNotFound("AgentEnvironment", "authtokenhash=")
	}
	for _, env := range m.envs {
		if env.DeleteAt == 0 && env.AuthTokenHash == tokenHash {
			return env.Clone(), nil
		}
	}
	return nil, store.NewErrNotFound("AgentEnvironment", "authtokenhash")
}

func (m *memHarnessStore) UpdateEnvironment(_ request.CTX, env *model.AgentEnvironment) (*model.AgentEnvironment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[env.Id]
	if !ok || existing.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentEnvironment", env.Id)
	}
	cp := env.Clone()
	cp.PreUpdate()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	existing.Name = cp.Name
	existing.ProvisionerKind = cp.ProvisionerKind
	existing.K8sStatefulSetName = cp.K8sStatefulSetName
	existing.K8sSecretName = cp.K8sSecretName
	existing.K8sPVCName = cp.K8sPVCName
	existing.WorkspaceRoot = cp.WorkspaceRoot
	existing.IdleSuspendMinutes = cp.IdleSuspendMinutes
	nextMeta := append(json.RawMessage(nil), cp.Metadata...)
	if envMetadataHasProvidersProbed(existing.Metadata) && !envMetadataHasProvidersProbed(nextMeta) {
		metaMap := make(map[string]any)
		if len(nextMeta) > 0 {
			_ = json.Unmarshal(nextMeta, &metaMap)
		}
		metaMap["providers_probed"] = true
		if encoded, err := json.Marshal(metaMap); err == nil {
			nextMeta = encoded
		}
	}
	existing.Metadata = nextMeta
	nextRev := cp.UpdateAt
	if nextRev <= existing.UpdateAt {
		nextRev = existing.UpdateAt + 1
	}
	existing.UpdateAt = nextRev
	return existing.Clone(), nil
}

func (m *memHarnessStore) RotateEnvironmentTokenHash(_ request.CTX, envID string, newTokenHash string, updateAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[envID]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentEnvironment", envID)
	}
	existing.AuthTokenHash = newTokenHash
	if updateAt > existing.UpdateAt {
		existing.UpdateAt = updateAt
	}
	return nil
}

func (m *memHarnessStore) envTxMutex(envID string) *sync.Mutex {
	m.envTxMu.Lock()
	defer m.envTxMu.Unlock()
	if m.envTxLocks == nil {
		m.envTxLocks = make(map[string]*sync.Mutex)
	}
	mu := m.envTxLocks[envID]
	if mu == nil {
		mu = &sync.Mutex{}
		m.envTxLocks[envID] = mu
	}
	return mu
}

func (m *memHarnessStore) runTxMutex(runID string) *sync.Mutex {
	m.envTxMu.Lock()
	defer m.envTxMu.Unlock()
	if m.runTxLocks == nil {
		m.runTxLocks = make(map[string]*sync.Mutex)
	}
	mu := m.runTxLocks[runID]
	if mu == nil {
		mu = &sync.Mutex{}
		m.runTxLocks[runID] = mu
	}
	return mu
}

func (m *memHarnessStore) UpdateEnvironmentStatus(rctx request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) error {
	_, err := m.UpdateEnvironmentStatusReturning(rctx, id, status, connectedNodeID, heartbeatAt)
	return err
}

func (m *memHarnessStore) UpdateEnvironmentStatusReturning(_ request.CTX, id string, status model.AgentEnvironmentStatus, connectedNodeID string, heartbeatAt int64) (int64, error) {
	emu := m.envTxMutex(id)
	emu.Lock()
	defer emu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[id]
	if !ok || existing.DeleteAt != 0 {
		return 0, store.NewErrNotFound("AgentEnvironment", id)
	}
	existing.Status = status
	existing.ConnectedNodeId = connectedNodeID
	if heartbeatAt > 0 {
		existing.LastHeartbeatAt = heartbeatAt
	}
	now := model.GetMillis()
	if now <= existing.UpdateAt {
		now = existing.UpdateAt + 1
	}
	existing.UpdateAt = now
	return now, nil
}

func (m *memHarnessStore) UpdateEnvironmentWorkspaceRoot(_ request.CTX, id string, workspaceRoot string, updateAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentEnvironment", id)
	}
	existing.WorkspaceRoot = strings.TrimSpace(workspaceRoot)
	if updateAt > existing.UpdateAt {
		existing.UpdateAt = updateAt
	}
	return nil
}

func (m *memHarnessStore) UpdateEnvironmentStatusIfNodeMatches(rctx request.CTX, envID string, expectedNodeID string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, int64, error) {
	return m.UpdateEnvironmentStatusIfNodeAndTokenMatch(rctx, envID, expectedNodeID, "", status, heartbeatAt)
}

func (m *memHarnessStore) UpdateEnvironmentStatusIfNodeAndTokenMatch(_ request.CTX, envID string, expectedNodeID string, expectedTokenHash string, status model.AgentEnvironmentStatus, heartbeatAt int64) (bool, int64, error) {
	if envID == "" || expectedNodeID == "" {
		return false, 0, nil
	}
	emu := m.envTxMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[envID]
	if !ok || existing.DeleteAt != 0 || existing.ConnectedNodeId != expectedNodeID {
		return false, 0, nil
	}
	if expectedTokenHash != "" && existing.AuthTokenHash != expectedTokenHash {
		return false, 0, nil
	}
	existing.Status = status
	if heartbeatAt > 0 {
		existing.LastHeartbeatAt = heartbeatAt
	}
	now := model.GetMillis()
	if now <= existing.UpdateAt {
		now = existing.UpdateAt + 1
	}
	existing.UpdateAt = now
	return true, now, nil
}

func (m *memHarnessStore) ClearEnvironmentConnectedNodeIfMatches(_ request.CTX, envID string, expectedNodeID string, nextStatus model.AgentEnvironmentStatus, updateAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if envID == "" || expectedNodeID == "" {
		return false, nil
	}
	existing, ok := m.envs[envID]
	if !ok || existing.DeleteAt != 0 || existing.ConnectedNodeId != expectedNodeID {
		return false, nil
	}
	existing.ConnectedNodeId = ""
	if nextStatus != "" {
		existing.Status = nextStatus
	}
	if updateAt <= existing.UpdateAt {
		updateAt = existing.UpdateAt + 1
	}
	existing.UpdateAt = updateAt
	return true, nil
}

func (m *memHarnessStore) TouchEnvironmentActivity(rctx request.CTX, id string, at int64) error {
	_, err := m.TouchEnvironmentActivityReturning(rctx, id, at)
	return err
}

func (m *memHarnessStore) TouchEnvironmentActivityReturning(_ request.CTX, id string, at int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[id]
	if !ok || existing.DeleteAt != 0 {
		return 0, store.NewErrNotFound("AgentEnvironment", id)
	}
	if at <= 0 {
		at = model.GetMillis()
	}
	if at > existing.LastActivityAt {
		existing.LastActivityAt = at
	}
	nextRev := max(existing.UpdateAt+1, at)
	existing.UpdateAt = nextRev
	return nextRev, nil
}

func (m *memHarnessStore) TouchReadyEnvironmentActivity(_ request.CTX, id string, at int64) (model.AgentEnvironmentStatus, int64, int64, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[id]
	if !ok || existing.DeleteAt != 0 || existing.Status != model.AgentEnvStatusReady {
		return "", 0, 0, false, nil
	}
	if at <= 0 {
		at = model.GetMillis()
	}
	if at > existing.LastActivityAt {
		existing.LastActivityAt = at
	}
	nextRev := max(existing.UpdateAt+1, at)
	existing.UpdateAt = nextRev
	return existing.Status, existing.LastActivityAt, existing.UpdateAt, true, nil
}

func (m *memHarnessStore) ListIdleEnvironments(_ request.CTX, nowMillis int64) ([]*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []*model.AgentEnvironment
	for _, env := range m.envs {
		if env.DeleteAt != 0 || env.IdleSuspendMinutes <= 0 {
			continue
		}
		if env.Status != model.AgentEnvStatusReady && env.Status != model.AgentEnvStatusDegraded {
			continue
		}
		last := env.LastActivityAt
		if last == 0 {
			last = env.CreateAt
		}
		if last <= nowMillis-int64(env.IdleSuspendMinutes)*60000 {
			out = append(out, env.Clone())
		}
	}
	return out, nil
}

func (m *memHarnessStore) ClaimIdleEnvironmentForSuspend(rctx request.CTX, envID string, expectedLastActivityAt int64, nowMillis int64) (bool, error) {
	claimed, _, err := m.ClaimIdleEnvironmentForSuspendReturning(rctx, envID, expectedLastActivityAt, nowMillis)
	return claimed, err
}

func (m *memHarnessStore) ClaimIdleEnvironmentForSuspendReturning(_ request.CTX, envID string, expectedLastActivityAt int64, nowMillis int64) (bool, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if envID == "" {
		return false, 0, nil
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 || env.IdleSuspendMinutes <= 0 {
		return false, 0, nil
	}
	if env.Status != model.AgentEnvStatusReady && env.Status != model.AgentEnvStatusDegraded {
		return false, 0, nil
	}
	if env.LastActivityAt != expectedLastActivityAt {
		return false, 0, nil
	}
	last := env.LastActivityAt
	if last == 0 {
		last = env.CreateAt
	}
	if last > nowMillis-int64(env.IdleSuspendMinutes)*60000 {
		return false, 0, nil
	}
	for _, run := range m.runs {
		th := m.threads[run.AgentThreadId]
		if th != nil && th.EnvironmentId == envID && run.Status.IsActive() {
			return false, 0, nil
		}
	}
	env.Status = model.AgentEnvStatusSuspended
	env.ConnectedNodeId = ""
	nextRev := max(env.UpdateAt+1, nowMillis)
	env.UpdateAt = nextRev
	return true, nextRev, nil
}

func (m *memHarnessStore) ListEnvironmentsByNode(_ request.CTX, nodeID string, _ int64) ([]*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if nodeID == "" {
		return []*model.AgentEnvironment{}, nil
	}
	var out []*model.AgentEnvironment
	for _, env := range m.envs {
		if env.DeleteAt != 0 {
			continue
		}
		if env.ConnectedNodeId == nodeID {
			out = append(out, env.Clone())
		}
	}
	return out, nil
}

func (m *memHarnessStore) ListStaleOwnedEnvironments(_ request.CTX, excludeNodeID string, staleBeforeMillis int64, limit int) ([]*model.AgentEnvironment, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if limit <= 0 {
		limit = 100
	}
	out := []*model.AgentEnvironment{}
	for _, env := range m.envs {
		if env.DeleteAt != 0 || env.ConnectedNodeId == "" || (excludeNodeID != "" && env.ConnectedNodeId == excludeNodeID) {
			continue
		}
		if max(env.LastHeartbeatAt, env.UpdateAt) >= staleBeforeMillis {
			continue
		}
		out = append(out, env.Clone())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Id < out[j].Id })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memHarnessStore) ReclaimStaleEnvironment(_ request.CTX, envID, staleNodeID string, staleBeforeMillis, nowMillis int64, errorCode, errorMessage string) (*model.AgentEnvironmentReclaimResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	result := &model.AgentEnvironmentReclaimResult{}
	if envID == "" || staleNodeID == "" {
		return result, nil
	}
	if utf8.RuneCountInString(errorCode) > model.AgentRunErrorCodeMaxRunes {
		return nil, store.NewErrInvalidInput("AgentRun", "ErrorCode", errorCode)
	}
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 || env.ConnectedNodeId != staleNodeID || max(env.LastHeartbeatAt, env.UpdateAt) >= staleBeforeMillis {
		return result, nil
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	result.InterruptedRuns = m.interruptExecutingRunsLocked(envID, errorCode, errorMessage, nowMillis)
	result.ExpiredRequests = m.expirePendingRequestsLocked(envID, nowMillis)
	result.InvalidatedAuthAttempts = m.invalidateProviderAuthAttemptsLocked(envID, staleNodeID, 0, 0, nowMillis)
	env.ConnectedNodeId = ""
	env.Status = model.AgentEnvStatusDegraded
	env.UpdateAt = max(env.UpdateAt+1, nowMillis)
	result.Reclaimed = true
	result.StatusRevision = env.UpdateAt
	return result, nil
}

func (m *memHarnessStore) DeleteEnvironment(_ request.CTX, id string, deleteAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.envs[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentEnvironment", id)
	}
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	existing.DeleteAt = deleteAt
	existing.UpdateAt = deleteAt
	return nil
}

func (m *memHarnessStore) UpsertProviderInstancesForEnv(rctx request.CTX, envID string, instances []*model.AgentProviderInstance) error {
	_, err := m.UpsertProviderInstancesForEnvReturning(rctx, envID, instances)
	return err
}

func (m *memHarnessStore) UpsertProviderInstancesForEnvReturning(_ request.CTX, envID string, instances []*model.AgentProviderInstance) (*model.AgentEnvironment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentEnvironment", envID)
	}
	existingByKey := map[string]string{}
	for _, prev := range m.providers[envID] {
		existingByKey[string(prev.DriverKind)+"|"+prev.InstanceKey] = prev.Id
	}
	next := make([]*model.AgentProviderInstance, 0, len(instances))
	for _, raw := range instances {
		cp := raw.Clone()
		cp.EnvironmentId = envID
		key := string(cp.DriverKind) + "|" + cp.InstanceKey
		if prevID, ok := existingByKey[key]; ok {
			cp.Id = prevID
		}
		cp.PreSave()
		if err := cp.IsValid(); err != nil {
			return nil, err
		}
		next = append(next, cp)
	}
	m.providers[envID] = next
	if !envMetadataHasProvidersProbed(env.Metadata) {
		metaMap := make(map[string]any)
		if len(env.Metadata) > 0 {
			_ = json.Unmarshal(env.Metadata, &metaMap)
		}
		metaMap["providers_probed"] = true
		if encoded, err := json.Marshal(metaMap); err == nil {
			env.Metadata = encoded
		}
	}
	env.UpdateAt = max(env.UpdateAt+1, model.GetMillis())
	return env.Clone(), nil
}

func (m *memHarnessStore) ListProviderInstancesByEnv(_ request.CTX, envID string) ([]*model.AgentProviderInstance, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	src := m.providers[envID]
	out := make([]*model.AgentProviderInstance, 0, len(src))
	for _, inst := range src {
		out = append(out, inst.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].DriverKind != out[j].DriverKind {
			return out[i].DriverKind < out[j].DriverKind
		}
		return out[i].InstanceKey < out[j].InstanceKey
	})
	return out, nil
}

func (m *memHarnessStore) SaveThread(_ request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := thread.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	for _, existing := range m.threads {
		if existing.DeleteAt == 0 && existing.RootPostId == cp.RootPostId {
			return nil, store.NewErrConflict("AgentThread", nil, "root_post_id="+cp.RootPostId)
		}
	}
	m.threads[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetThread(_ request.CTX, id string) (*model.AgentThread, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	th, ok := m.threads[id]
	if !ok || th.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", id)
	}
	return th.Clone(), nil
}

func (m *memHarnessStore) GetThreadByRootPostID(_ request.CTX, rootPostID string) (*model.AgentThread, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, th := range m.threads {
		if th.DeleteAt == 0 && th.RootPostId == rootPostID {
			return th.Clone(), nil
		}
	}
	return nil, store.NewErrNotFound("AgentThread", "root_post_id="+rootPostID)
}

func (m *memHarnessStore) ListThreadsByOwner(_ request.CTX, ownerUserID string, opts model.AgentThreadListOptions) ([]*model.AgentThread, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentThread, 0)
	for _, th := range m.threads {
		if th.DeleteAt != 0 || th.OwnerUserId != ownerUserID {
			continue
		}
		if opts.Archived != nil {
			if *opts.Archived && th.ArchivedAt == 0 {
				continue
			}
			if !*opts.Archived && th.ArchivedAt != 0 {
				continue
			}
		}
		out = append(out, th.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdateAt != out[j].UpdateAt {
			return out[i].UpdateAt > out[j].UpdateAt
		}
		return out[i].Id > out[j].Id
	})
	perPage := opts.PerPage
	if perPage <= 0 {
		perPage = 60
	}
	start := opts.Page * perPage
	if start >= len(out) {
		return []*model.AgentThread{}, nil
	}
	end := min(start+perPage, len(out))
	return out[start:end], nil
}

func (m *memHarnessStore) UpdateThread(_ request.CTX, thread *model.AgentThread) (*model.AgentThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[thread.Id]
	if !ok || existing.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", thread.Id)
	}
	cp := thread.Clone()
	// Mirror sqlstore.UpdateThread: never overwrite archived_at (managed exclusively by SetThreadArchived).
	cp.ArchivedAt = existing.ArchivedAt
	cp.PreUpdate()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	m.threads[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) PatchThread(_ request.CTX, id string, patch *model.AgentThreadPatch) (*model.AgentThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[id]
	if !ok || existing.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", id)
	}
	if patch == nil || !patch.HasChanges() {
		return existing.Clone(), nil
	}
	cp := existing.Clone()
	if patch.Title != nil {
		cp.Title = *patch.Title
	}
	if patch.TitleSource != nil {
		cp.TitleSource = *patch.TitleSource
	}
	if patch.DriverKind != nil {
		cp.DriverKind = *patch.DriverKind
	}
	if patch.ProviderInstanceId != nil {
		cp.ProviderInstanceId = *patch.ProviderInstanceId
	}
	if patch.NativeThreadId != nil {
		cp.NativeThreadId = *patch.NativeThreadId
	}
	if patch.Model != nil {
		cp.Model = *patch.Model
	}
	if patch.ReasoningEffort != nil {
		cp.ReasoningEffort = *patch.ReasoningEffort
	}
	if patch.RuntimeMode != nil {
		cp.RuntimeMode = *patch.RuntimeMode
	}
	if patch.InteractionMode != nil {
		cp.InteractionMode = *patch.InteractionMode
	}
	if patch.Cwd != nil {
		cp.Cwd = *patch.Cwd
	}
	if patch.TokenUsage != nil {
		cp.TokenUsage = *patch.TokenUsage
	}
	cp.PreUpdate()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	m.threads[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) SetThreadArchived(_ request.CTX, id string, archivedAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentThread", id)
	}
	existing.ArchivedAt = archivedAt
	now := model.GetMillis()
	if now <= existing.UpdateAt {
		now = existing.UpdateAt + 1
	}
	existing.UpdateAt = now
	return nil
}

func (m *memHarnessStore) ArchiveThreadIfNoUncoveredActiveRuns(_ request.CTX, id string, archivedAt int64, coveredRunIDs []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentThread", id)
	}
	covered := make(map[string]struct{}, len(coveredRunIDs))
	for _, rid := range coveredRunIDs {
		covered[rid] = struct{}{}
	}
	for _, run := range m.runs {
		if run.AgentThreadId == id && run.Status.IsActive() {
			if _, ok := covered[run.Id]; !ok {
				return store.ErrAgentThreadHasActiveRuns
			}
		}
	}
	if archivedAt <= 0 {
		archivedAt = model.GetMillis()
	}
	existing.ArchivedAt = archivedAt
	existing.UpdateAt = archivedAt
	return nil
}

func (m *memHarnessStore) DeleteThread(_ request.CTX, id string, deleteAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentThread", id)
	}
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	existing.DeleteAt = deleteAt
	existing.UpdateAt = deleteAt
	for _, run := range m.runs {
		if run.AgentThreadId == id && run.Status.IsActive() {
			run.Status = model.AgentRunStatusInterrupted
			run.ErrorCode = "thread_deleted"
			run.ErrorMessage = "Thread was deleted"
			run.CompletedAt = deleteAt
		}
	}
	for _, req := range m.requests {
		if req.AgentThreadId == id && req.Status == model.AgentRuntimeRequestStatusPending {
			req.Status = model.AgentRuntimeRequestStatusCancelled
			req.ResolvedAt = deleteAt
		}
	}
	return nil
}

func (m *memHarnessStore) DeleteThreadIfNoUncoveredActiveRuns(_ request.CTX, id string, deleteAt int64, coveredRunIDs []string, pendingPostErrorCode string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.threads[id]
	if !ok || existing.DeleteAt != 0 {
		return store.NewErrNotFound("AgentThread", id)
	}
	covered := make(map[string]struct{}, len(coveredRunIDs))
	for _, rid := range coveredRunIDs {
		covered[rid] = struct{}{}
	}
	for _, run := range m.runs {
		if run.AgentThreadId == id && run.Status.IsActive() {
			if _, ok := covered[run.Id]; !ok {
				return store.ErrAgentThreadHasActiveRuns
			}
		}
	}
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	runErrCode := strings.TrimSpace(pendingPostErrorCode)
	if runErrCode == "" {
		runErrCode = "thread_deleted"
	}
	existing.DeleteAt = deleteAt
	existing.UpdateAt = deleteAt
	for _, run := range m.runs {
		if run.AgentThreadId == id && run.Status.IsActive() {
			run.Status = model.AgentRunStatusInterrupted
			run.ErrorCode = runErrCode
			run.ErrorMessage = "Thread was deleted"
			run.CompletedAt = deleteAt
		}
	}
	for _, req := range m.requests {
		if req.AgentThreadId == id && req.Status == model.AgentRuntimeRequestStatusPending {
			req.Status = model.AgentRuntimeRequestStatusCancelled
			req.ResolvedAt = deleteAt
		}
	}
	return nil
}

func (m *memHarnessStore) SaveRun(_ request.CTX, run *model.AgentRun) (*model.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	th, ok := m.threads[run.AgentThreadId]
	if !ok || th.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", run.AgentThreadId)
	}
	if th.ArchivedAt != 0 {
		return nil, store.ErrAgentThreadArchived
	}
	var envOwnerNodeID string
	var envRev int64
	if th.EnvironmentId != "" {
		env, envOK := m.envs[th.EnvironmentId]
		if !envOK || env.DeleteAt != 0 {
			return nil, store.NewErrNotFound("AgentEnvironment", th.EnvironmentId)
		}
		envOwnerNodeID = env.ConnectedNodeId
		envRev = env.UpdateAt
	}
	cp := run.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	cp.AdmittedEnvNodeID = envOwnerNodeID
	cp.AdmittedEnvRevision = envRev
	m.runs[cp.Id] = cp
	return cp.Clone(), nil
}

func cloneDecodedRun(run *model.AgentRun) *model.AgentRun {
	if run == nil {
		return nil
	}
	cp := run.Clone()
	rawCode := cp.ErrorCode
	cp.ErrorCode, cp.PostRepairPending = model.DecodePostRepairReason(rawCode)
	if cp.PostRepairPending {
		cp.PostRepairRawCode = rawCode
	} else {
		cp.PostRepairRawCode = ""
	}
	return cp
}

func isPendingPostRepairCode(raw, filter string) bool {
	if filter == "" {
		return false
	}
	if filter == model.LegacyOrphanPostPendingErrorCode || filter == model.AgentRunPostRepairMarkerPrefix || strings.HasPrefix(filter, model.AgentRunPostRepairMarkerPrefix) {
		return raw == model.LegacyOrphanPostPendingErrorCode || strings.HasPrefix(raw, model.AgentRunPostRepairMarkerPrefix)
	}
	return raw == filter
}

func (m *memHarnessStore) GetRun(_ request.CTX, id string) (*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	run, ok := m.runs[id]
	if !ok {
		return nil, store.NewErrNotFound("AgentRun", id)
	}
	return cloneDecodedRun(run), nil
}

func (m *memHarnessStore) GetRunByResponsePostID(_ request.CTX, responsePostID string) (*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var best *model.AgentRun
	for _, run := range m.runs {
		if run.ResponsePostId == responsePostID {
			if best == nil || run.CreateAt > best.CreateAt {
				best = run
			}
		}
	}
	if best == nil {
		return nil, store.NewErrNotFound("AgentRun", "response_post_id="+responsePostID)
	}
	return cloneDecodedRun(best), nil
}

func (m *memHarnessStore) ListRunsByThread(_ request.CTX, agentThreadID string, limit int) ([]*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if run.AgentThreadId == agentThreadID {
			out = append(out, cloneDecodedRun(run))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memHarnessStore) ListQueuedRunsByEnvironment(_ request.CTX, envID string) ([]*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if run.Status != model.AgentRunStatusQueued {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.DeleteAt != 0 || th.ArchivedAt != 0 || th.EnvironmentId != envID {
			continue
		}
		out = append(out, run.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) ListActiveRunsByEnvironment(_ request.CTX, envID string, includePendingRevoked bool) ([]*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		isPendingRevoked := includePendingRevoked &&
			run.Status == model.AgentRunStatusInterrupted &&
			run.ErrorCode == "access_revoked_pending"
		if !run.Status.IsActive() && !isPendingRevoked {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		out = append(out, run.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) ListPendingRevokedRunsByEnvironment(_ request.CTX, envID string) ([]*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if run.Status != model.AgentRunStatusInterrupted || run.ErrorCode != "access_revoked_pending" {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		out = append(out, run.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) FinalizePendingRevokedRuns(rctx request.CTX, envID string, runIDs []string) error {
	return m.TransitionPendingRevokedRunsToCode(rctx, envID, runIDs, "access_revoked")
}

func (m *memHarnessStore) TransitionPendingRevokedRunsToCode(_ request.CTX, envID string, runIDs []string, nextErrorCode string) error {
	if len(runIDs) == 0 {
		return nil
	}
	if strings.TrimSpace(nextErrorCode) == "" {
		nextErrorCode = "access_revoked"
	}
	allowed := make(map[string]struct{}, len(runIDs))
	for _, id := range runIDs {
		allowed[id] = struct{}{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, run := range m.runs {
		if _, ok := allowed[run.Id]; !ok {
			continue
		}
		if run.Status != model.AgentRunStatusInterrupted || run.ErrorCode != "access_revoked_pending" {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		run.ErrorCode = nextErrorCode
	}
	return nil
}

func (m *memHarnessStore) UpdateResponsePostIfUnmodified(_ request.CTX, postID string, _ int64, _ string, _ model.StringInterface) (*model.Post, error) {
	return nil, store.NewErrNotFound("Post", postID)
}

func (m *memHarnessStore) UpdateRunStatus(_ request.CTX, id string, status model.AgentRunStatus, nativeTurnID string, errorCode string, errorMessage string, usage *model.AgentTokenUsage, completedAt int64) error {
	rmu := m.runTxMutex(id)
	rmu.Lock()
	defer rmu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	run, ok := m.runs[id]
	if !ok {
		return store.NewErrNotFound("AgentRun", id)
	}
	if run.Status.IsTerminal() {
		return store.NewErrConflict("AgentRun", nil, "terminal")
	}
	run.Status = status
	run.ErrorCode = errorCode
	run.ErrorMessage = errorMessage
	if nativeTurnID != "" {
		run.NativeTurnId = nativeTurnID
	}
	if status == model.AgentRunStatusRunning && run.StartedAt == 0 {
		run.StartedAt = model.GetMillis()
	}
	if usage != nil {
		run.Usage = *usage
	}
	if completedAt > 0 {
		run.CompletedAt = completedAt
	}
	return nil
}

func (m *memHarnessStore) UpdateRunStatusFromExpected(
	_ request.CTX,
	id string,
	envID string,
	expectedNodeID string,
	requireNodeMatch bool,
	expectedStatus model.AgentRunStatus,
	status model.AgentRunStatus,
	errorCode string,
	errorMessage string,
	completedAt int64,
) (bool, error) {
	if requireNodeMatch || (envID != "" && expectedNodeID != "") {
		emu := m.envTxMutex(envID)
		emu.Lock()
		defer emu.Unlock()
	}
	rmu := m.runTxMutex(id)
	rmu.Lock()
	defer rmu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if requireNodeMatch || (envID != "" && expectedNodeID != "") {
		env, envOK := m.envs[envID]
		if !envOK || env.DeleteAt != 0 {
			return false, nil
		}
		if requireNodeMatch {
			if expectedNodeID == "" || env.ConnectedNodeId != expectedNodeID {
				return false, nil
			}
		} else if expectedNodeID != "" && env.ConnectedNodeId != "" && env.ConnectedNodeId != expectedNodeID {
			return false, nil
		}
	}
	run, ok := m.runs[id]
	if !ok || run.Status != expectedStatus {
		return false, nil
	}
	if completedAt <= 0 && status.IsTerminal() {
		completedAt = model.GetMillis()
	}
	run.Status = status
	run.ErrorCode = errorCode
	run.ErrorMessage = errorMessage
	if completedAt > 0 {
		run.CompletedAt = completedAt
	}
	if status.IsTerminal() {
		for _, req := range m.requests {
			if req != nil && req.RunId == id && (req.Status == model.AgentRuntimeRequestStatusPending || req.IsDeliveryPending()) {
				req.Status = model.AgentRuntimeRequestStatusExpired
				req.Response = json.RawMessage(`{}`)
				req.DeliveryState = ""
				req.DeliveryClaimToken = ""
				req.ResolvedAt = completedAt
			}
		}
	}
	return true, nil
}

func (m *memHarnessStore) CountActiveRunsByEnv(_ request.CTX, envID string) (int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var count int64
	for _, run := range m.runs {
		th := m.threads[run.AgentThreadId]
		if th != nil && th.EnvironmentId == envID && run.Status.IsActive() {
			count++
		}
	}
	return count, nil
}

func (m *memHarnessStore) InterruptAllActiveRuns(_ request.CTX, envID string, errorCode string, errorMessage string, completedAt int64) (int64, error) {
	if envID != "" {
		emu := m.envTxMutex(envID)
		emu.Lock()
		defer emu.Unlock()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	var count int64
	for _, run := range m.runs {
		if !run.Status.IsActive() {
			continue
		}
		if envID != "" {
			th := m.threads[run.AgentThreadId]
			if th == nil || th.EnvironmentId != envID {
				continue
			}
		}
		run.Status = model.AgentRunStatusInterrupted
		run.ErrorCode = errorCode
		run.ErrorMessage = errorMessage
		run.CompletedAt = completedAt
		count++
	}
	return count, nil
}

func (m *memHarnessStore) InterruptAllActiveRunsForNode(_ request.CTX, envID string, expectedNodeID string, errorCode string, errorMessage string, completedAt int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if envID == "" || expectedNodeID == "" {
		return 0, nil
	}
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 || env.ConnectedNodeId != expectedNodeID {
		return 0, nil
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	var count int64
	for _, run := range m.runs {
		if !run.Status.IsActive() {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		run.Status = model.AgentRunStatusInterrupted
		run.ErrorCode = errorCode
		run.ErrorMessage = errorMessage
		run.CompletedAt = completedAt
		count++
	}
	return count, nil
}

func (m *memHarnessStore) InterruptExecutingRunsForNode(_ request.CTX, envID string, expectedNodeID string, errorCode string, errorMessage string, completedAt int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if envID == "" || expectedNodeID == "" {
		return 0, nil
	}
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 || env.ConnectedNodeId != expectedNodeID {
		return 0, nil
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	return m.interruptExecutingRunsLocked(envID, errorCode, errorMessage, completedAt), nil
}

// interruptExecutingRunsLocked interrupts envID's executing (non-queued) runs. Caller holds m.mu
// and has checked the environment's owner fence.
func (m *memHarnessStore) interruptExecutingRunsLocked(envID string, errorCode string, errorMessage string, completedAt int64) int64 {
	var count int64
	for _, run := range m.runs {
		if !run.Status.IsActive() || run.Status == model.AgentRunStatusQueued {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		run.Status = model.AgentRunStatusInterrupted
		run.ErrorCode = errorCode
		run.ErrorMessage = errorMessage
		run.CompletedAt = completedAt
		count++
	}
	return count
}

func (m *memHarnessStore) InterruptRunIfEnvNodeMatches(_ request.CTX, runID string, envID string, expectedNodeID string, requireNodeMatch bool, errorCode string, errorMessage string, completedAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if runID == "" || envID == "" {
		return false, nil
	}
	run, ok := m.runs[runID]
	if !ok || run == nil {
		return false, nil
	}
	if run.Status != model.AgentRunStatusRunning &&
		run.Status != model.AgentRunStatusWaitingApproval &&
		run.Status != model.AgentRunStatusWaitingInput {
		return false, nil
	}
	th := m.threads[run.AgentThreadId]
	if th == nil || th.EnvironmentId != envID {
		return false, nil
	}
	env, envOK := m.envs[envID]
	if !envOK || env.DeleteAt != 0 {
		return false, nil
	}
	if requireNodeMatch {
		if expectedNodeID == "" || env.ConnectedNodeId != expectedNodeID {
			return false, nil
		}
	} else if expectedNodeID != "" && env.ConnectedNodeId != "" && env.ConnectedNodeId != expectedNodeID {
		return false, nil
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	run.Status = model.AgentRunStatusInterrupted
	run.ErrorCode = errorCode
	run.ErrorMessage = errorMessage
	run.CompletedAt = completedAt
	// Atomically expire BOTH pending AND undelivered claimed requests for this run inside the same critical section.
	for _, req := range m.requests {
		if req != nil && req.RunId == runID && (req.Status == model.AgentRuntimeRequestStatusPending || req.IsDeliveryPending()) {
			req.Status = model.AgentRuntimeRequestStatusExpired
			req.Response = json.RawMessage(`{}`)
			req.DeliveryState = ""
			req.DeliveryClaimToken = ""
			req.ResolvedAt = completedAt
		}
	}
	return true, nil
}

func (m *memHarnessStore) ListRunsPendingPostFinalization(_ request.CTX, errorCode string, afterCompletedAt int64, afterID string, limit int) ([]*model.AgentRun, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if errorCode == "" {
		return []*model.AgentRun{}, nil
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if run == nil || run.Status != model.AgentRunStatusInterrupted || !isPendingPostRepairCode(run.ErrorCode, errorCode) {
			continue
		}
		if afterID != "" && !(run.CompletedAt > afterCompletedAt || (run.CompletedAt == afterCompletedAt && run.Id > afterID)) {
			continue
		}
		out = append(out, cloneDecodedRun(run))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CompletedAt != out[j].CompletedAt {
			return out[i].CompletedAt < out[j].CompletedAt
		}
		return out[i].Id < out[j].Id
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memHarnessStore) FinalizeOrphanPostPersisted(_ request.CTX, runID string, fromErrorCode string, toErrorCode string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	run, ok := m.runs[runID]
	if !ok || run == nil || run.Status != model.AgentRunStatusInterrupted || run.ErrorCode != fromErrorCode {
		return false, nil
	}
	run.ErrorCode = toErrorCode
	return true, nil
}

func (m *memHarnessStore) UpsertTurnItem(_ request.CTX, item *model.AgentTurnItem) (*model.AgentTurnItem, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := item.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	list := m.items[cp.RunId]
	for idx, existing := range list {
		if (cp.NativeItemId != "" && existing.NativeItemId == cp.NativeItemId) || existing.Id == cp.Id {
			cp.Id = existing.Id
			cp.CreateAt = existing.CreateAt
			list[idx] = cp
			return cp.Clone(), nil
		}
	}
	m.items[cp.RunId] = append(list, cp)
	return cp.Clone(), nil
}

func (m *memHarnessStore) ListTurnItemsByRun(_ request.CTX, runID string) ([]*model.AgentTurnItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	src := m.items[runID]
	out := make([]*model.AgentTurnItem, 0, len(src))
	for _, item := range src {
		out = append(out, item.Clone())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Ordinal != out[j].Ordinal {
			return out[i].Ordinal < out[j].Ordinal
		}
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) SaveRuntimeRequest(_ request.CTX, req *model.AgentRuntimeRequest) (*model.AgentRuntimeRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	th, ok := m.threads[req.AgentThreadId]
	if !ok || th.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", req.AgentThreadId)
	}
	cp := req.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	if cp.Status == model.AgentRuntimeRequestStatusPending && cp.RunId != "" {
		if run, exists := m.runs[cp.RunId]; exists && run.AgentThreadId == cp.AgentThreadId && run.Status.IsTerminal() {
			return nil, store.NewErrConflict("AgentRuntimeRequest", nil, "run is already "+string(run.Status))
		}
	}
	if cp.NativeRequestId != "" {
		for _, existing := range m.requests {
			if existing.RunId == cp.RunId && existing.NativeRequestId == cp.NativeRequestId {
				return existing.Clone(), nil
			}
		}
	}
	m.requests[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetRuntimeRequest(_ request.CTX, id string) (*model.AgentRuntimeRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	req, ok := m.requests[id]
	if !ok {
		return nil, store.NewErrNotFound("AgentRuntimeRequest", id)
	}
	return req.Clone(), nil
}

func (m *memHarnessStore) ListPendingRequestsByThread(_ request.CTX, agentThreadID string) ([]*model.AgentRuntimeRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRuntimeRequest, 0)
	for _, req := range m.requests {
		if req.AgentThreadId == agentThreadID && req.Status == model.AgentRuntimeRequestStatusPending {
			out = append(out, req.Clone())
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) ListRequestsByRun(_ request.CTX, runID string) ([]*model.AgentRuntimeRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentRuntimeRequest, 0)
	for _, req := range m.requests {
		if req.RunId == runID {
			out = append(out, req.Clone())
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) ResolveRuntimeRequest(_ request.CTX, id string, status model.AgentRuntimeRequestStatus, response json.RawMessage, resolvedAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, ok := m.requests[id]
	if !ok {
		return store.NewErrNotFound("AgentRuntimeRequest", id)
	}
	if req.Status != model.AgentRuntimeRequestStatusPending {
		return store.NewErrConflict("AgentRuntimeRequest", nil, "already resolved")
	}
	req.Status = status
	if len(response) > 0 {
		req.Response = append(json.RawMessage(nil), response...)
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	req.ResolvedAt = resolvedAt
	return nil
}

func (m *memHarnessStore) ResolveRuntimeRequestIfEnvNodeMatches(_ request.CTX, id string, envID string, expectedNodeID string, requireNodeMatch bool, status model.AgentRuntimeRequestStatus, response json.RawMessage, claimToken string, resolvedAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, ok := m.requests[id]
	if !ok {
		return false, store.NewErrNotFound("AgentRuntimeRequest", id)
	}
	if req.Status != model.AgentRuntimeRequestStatusPending {
		return false, store.NewErrConflict("AgentRuntimeRequest", nil, "already resolved")
	}
	if envID != "" {
		env, envOK := m.envs[envID]
		if !envOK || env.DeleteAt != 0 {
			return false, nil
		}
		if requireNodeMatch {
			if expectedNodeID == "" || env.ConnectedNodeId != expectedNodeID {
				return false, nil
			}
		} else if expectedNodeID != "" && env.ConnectedNodeId != "" && env.ConnectedNodeId != expectedNodeID {
			return false, nil
		}
	}
	req.Status = status
	if len(response) > 0 {
		req.Response = append(json.RawMessage(nil), response...)
	} else {
		req.Response = json.RawMessage(`{}`)
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	if claimToken == "" {
		claimToken = model.NewId()
	}
	req.ResolvedAt = resolvedAt
	req.DeliveryState = model.RuntimeRequestDeliveryPending
	req.DeliveryClaimToken = claimToken
	return true, nil
}

func (m *memHarnessStore) ClaimResolvedRuntimeRequestReplay(_ request.CTX, id string, envID string, expectedNodeID string, requireNodeMatch bool, expectedStatus model.AgentRuntimeRequestStatus, expectedResponse json.RawMessage, expectedResolvedAt int64, expectedClaimToken string, nextClaimToken string, nextResolvedAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == "" || !expectedStatus.IsValid() || expectedStatus == model.AgentRuntimeRequestStatusPending || expectedResolvedAt <= 0 || expectedClaimToken == "" {
		return false, nil
	}
	req, ok := m.requests[id]
	if !ok || req.Status != expectedStatus || req.ResolvedAt != expectedResolvedAt || req.DeliveryClaimToken != expectedClaimToken {
		return false, nil
	}
	if !req.IsDeliveryPending() {
		return false, nil
	}
	if !jsonBytesEqualCanonical(req.Response, expectedResponse) {
		return false, nil
	}
	if envID != "" {
		env, envOK := m.envs[envID]
		if !envOK || env.DeleteAt != 0 {
			return false, nil
		}
		if requireNodeMatch {
			if expectedNodeID == "" || env.ConnectedNodeId != expectedNodeID {
				return false, nil
			}
		} else if expectedNodeID != "" && env.ConnectedNodeId != "" && env.ConnectedNodeId != expectedNodeID {
			return false, nil
		}
	}
	if nextClaimToken == "" {
		nextClaimToken = model.NewId()
	}
	if nextResolvedAt <= expectedResolvedAt {
		nextResolvedAt = expectedResolvedAt + 1
	}
	req.ResolvedAt = nextResolvedAt
	req.DeliveryState = model.RuntimeRequestDeliveryReplayClaimed
	req.DeliveryClaimToken = nextClaimToken
	return true, nil
}

func (m *memHarnessStore) MarkRuntimeRequestDelivered(_ request.CTX, id string, expectedStatus model.AgentRuntimeRequestStatus, expectedClaimToken string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if id == "" || expectedClaimToken == "" {
		return false, nil
	}
	req, ok := m.requests[id]
	if !ok || req.Status != expectedStatus || req.DeliveryClaimToken != expectedClaimToken {
		return false, nil
	}
	req.DeliveryState = ""
	req.DeliveryClaimToken = ""
	return true, nil
}

func (m *memHarnessStore) reconcileRunWaitingStatusLocked(runID string) ([]*model.AgentRuntimeRequest, model.AgentRunStatus) {
	run := m.runs[runID]
	var curStatus model.AgentRunStatus
	if run != nil {
		curStatus = run.Status
	}
	pending := make([]*model.AgentRuntimeRequest, 0)
	hasApproval := false
	hasUserInput := false
	for _, req := range m.requests {
		if req != nil && req.RunId == runID && req.Status == model.AgentRuntimeRequestStatusPending {
			pending = append(pending, req.Clone())
			if req.Kind == model.AgentRuntimeRequestKindApproval || req.Kind == model.AgentRuntimeRequestKindPlanReview {
				hasApproval = true
			} else if req.Kind == model.AgentRuntimeRequestKindUserInput {
				hasUserInput = true
			}
		}
	}
	sort.Slice(pending, func(i, j int) bool {
		if pending[i].CreateAt != pending[j].CreateAt {
			return pending[i].CreateAt < pending[j].CreateAt
		}
		return pending[i].Id < pending[j].Id
	})
	derived := curStatus
	switch {
	case hasApproval:
		derived = model.AgentRunStatusWaitingApproval
	case hasUserInput:
		derived = model.AgentRunStatusWaitingInput
	case curStatus == model.AgentRunStatusWaitingApproval || curStatus == model.AgentRunStatusWaitingInput:
		derived = model.AgentRunStatusRunning
	}
	if run != nil && derived != curStatus && !curStatus.IsTerminal() {
		run.Status = derived
	}
	return pending, derived
}

func (m *memHarnessStore) SaveRuntimeRequestAndReconcileRun(_ request.CTX, req *model.AgentRuntimeRequest) (*model.RuntimeRequestReconcileResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	th, ok := m.threads[req.AgentThreadId]
	if !ok || th.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", req.AgentThreadId)
	}
	run, runOK := m.runs[req.RunId]
	if !runOK {
		return nil, store.NewErrNotFound("AgentRun", req.RunId)
	}
	if run.Status.IsTerminal() {
		return nil, store.NewErrConflict("AgentRuntimeRequest", nil, "run is already "+string(run.Status))
	}
	cp := req.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	saved := cp
	foundExisting := false
	if cp.NativeRequestId != "" {
		for _, existing := range m.requests {
			if existing.RunId == cp.RunId && existing.NativeRequestId == cp.NativeRequestId {
				saved = existing.Clone()
				foundExisting = true
				break
			}
		}
	}
	if !foundExisting {
		m.requests[cp.Id] = cp
		saved = cp.Clone()
	}
	pending, derived := m.reconcileRunWaitingStatusLocked(req.RunId)
	return &model.RuntimeRequestReconcileResult{
		Request:          saved,
		RemainingPending: pending,
		DerivedRunStatus: derived,
	}, nil
}

func (m *memHarnessStore) ExpireRuntimeRequestAndReconcileRun(_ request.CTX, runID string, requestID string, nativeRequestID string, resolvedAt int64) (*model.RuntimeRequestReconcileResult, error) {
	if runID == "" || (requestID == "" && nativeRequestID == "") {
		return &model.RuntimeRequestReconcileResult{}, nil
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	run, ok := m.runs[runID]
	if !ok {
		return nil, store.NewErrNotFound("AgentRun", runID)
	}
	if run.Status.IsTerminal() {
		return &model.RuntimeRequestReconcileResult{RunIsTerminal: true, DerivedRunStatus: run.Status}, nil
	}
	var target *model.AgentRuntimeRequest
	for _, req := range m.requests {
		if req == nil || req.RunId != runID {
			continue
		}
		if !((requestID != "" && req.Id == requestID) || (nativeRequestID != "" && req.NativeRequestId == nativeRequestID)) {
			continue
		}
		if req.Status == model.AgentRuntimeRequestStatusPending {
			req.Status = model.AgentRuntimeRequestStatusExpired
			req.Response = json.RawMessage(`{}`)
			req.ResolvedAt = resolvedAt
			target = req.Clone()
		} else if req.Status == model.AgentRuntimeRequestStatusExpired && target == nil {
			target = req.Clone()
		}
	}
	pending, derived := m.reconcileRunWaitingStatusLocked(runID)
	return &model.RuntimeRequestReconcileResult{
		Request:          target,
		RemainingPending: pending,
		DerivedRunStatus: derived,
	}, nil
}

func (m *memHarnessStore) InterruptAllActiveRunsReturning(_ request.CTX, envID string, errorCode string, errorMessage string, completedAt int64) ([]*model.AgentRun, error) {
	emu := m.envTxMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	out := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if !run.Status.IsActive() {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		run.Status = model.AgentRunStatusInterrupted
		run.ErrorCode = errorCode
		run.ErrorMessage = errorMessage
		run.CompletedAt = completedAt
		out = append(out, cloneDecodedRun(run))
	}
	return out, nil
}

func (m *memHarnessStore) ExpireDisconnectedEnvironmentForNode(_ request.CTX, envID string, expectedNodeID string, errorCode string, errorMessage string, completedAt int64) (*model.GraceExpiryCleanupResult, error) {
	if envID == "" || expectedNodeID == "" {
		return &model.GraceExpiryCleanupResult{Cleared: false}, nil
	}
	emu := m.envTxMutex(envID)
	emu.Lock()
	defer emu.Unlock()

	m.mu.Lock()
	defer m.mu.Unlock()
	env, ok := m.envs[envID]
	if !ok || env == nil || env.DeleteAt != 0 {
		return &model.GraceExpiryCleanupResult{Cleared: false}, nil
	}
	if env.ConnectedNodeId != expectedNodeID {
		_, opID, _, _ := model.DecodePostRepairMeta(errorCode)
		if opID != "" {
			recovered := make([]*model.AgentRun, 0)
			for _, run := range m.runs {
				if run == nil || run.ErrorCode != errorCode {
					continue
				}
				th := m.threads[run.AgentThreadId]
				if th == nil || th.EnvironmentId != envID {
					continue
				}
				recovered = append(recovered, cloneDecodedRun(run))
			}
			if len(recovered) > 0 {
				return &model.GraceExpiryCleanupResult{
					Cleared:         true,
					Recovered:       true,
					StatusRevision:  env.UpdateAt,
					InterruptedRuns: recovered,
				}, nil
			}
		}
		return &model.GraceExpiryCleanupResult{Cleared: false}, nil
	}
	if completedAt <= 0 {
		completedAt = model.GetMillis()
	}
	interrupted := make([]*model.AgentRun, 0)
	for _, run := range m.runs {
		if !run.Status.IsActive() {
			continue
		}
		th := m.threads[run.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		run.Status = model.AgentRunStatusInterrupted
		run.ErrorCode = errorCode
		run.ErrorMessage = errorMessage
		run.CompletedAt = completedAt
		interrupted = append(interrupted, cloneDecodedRun(run))
	}
	for _, req := range m.requests {
		if req == nil {
			continue
		}
		th := m.threads[req.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		if req.Status == model.AgentRuntimeRequestStatusPending || req.IsDeliveryPending() {
			req.Status = model.AgentRuntimeRequestStatusExpired
			req.ResolvedAt = completedAt
			req.DeliveryState = ""
			req.DeliveryClaimToken = ""
		}
	}
	env.ConnectedNodeId = ""
	env.Status = model.AgentEnvStatusDegraded
	rev := completedAt
	if rev <= env.UpdateAt {
		rev = env.UpdateAt + 1
	}
	env.UpdateAt = rev
	return &model.GraceExpiryCleanupResult{
		Cleared:         true,
		StatusRevision:  rev,
		InterruptedRuns: interrupted,
	}, nil
}

func (m *memHarnessStore) ExecuteFencedForEnvAndRun(
	rctx request.CTX,
	envID string,
	runID string,
	expectedNodeID string,
	requireNodeMatch bool,
	fn func(ctx context.Context) error,
) (bool, error) {
	if envID == "" || runID == "" || fn == nil {
		return false, nil
	}
	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
		if err := parentCtx.Err(); err != nil {
			return false, err
		}
	}
	emu := m.envTxMutex(envID)
	emu.Lock()
	defer emu.Unlock()
	rmu := m.runTxMutex(runID)
	rmu.Lock()
	defer rmu.Unlock()

	m.mu.RLock()
	env, envOK := m.envs[envID]
	run, runOK := m.runs[runID]
	valid := envOK && env != nil && env.DeleteAt == 0 && env.Status != model.AgentEnvStatusSuspended &&
		(!requireNodeMatch || strings.TrimSpace(env.ConnectedNodeId) == expectedNodeID) &&
		runOK && run != nil && !run.Status.IsTerminal()
	m.mu.RUnlock()
	if !valid {
		return false, nil
	}
	pubCtx, pubCancel := context.WithTimeout(parentCtx, 500*time.Millisecond)
	err := fn(pubCtx)
	pubCancel()
	if err != nil {
		return false, err
	}
	return true, nil
}

func (m *memHarnessStore) ConfirmRuntimeRequestDeliveryFenced(
	rctx request.CTX,
	opts model.ConfirmRuntimeRequestDeliveryOptions,
	deliverFn func(ctx context.Context) error,
) (*model.RuntimeRequestDeliveryResult, error) {
	if opts.EnvID == "" || opts.RequestID == "" || !opts.ExpectedStatus.IsValid() || opts.ExpectedStatus == model.AgentRuntimeRequestStatusPending || opts.ExpectedClaimToken == "" || deliverFn == nil {
		return &model.RuntimeRequestDeliveryResult{}, nil
	}
	parentCtx := context.Background()
	if rctx != nil && rctx.Context() != nil {
		parentCtx = rctx.Context()
	}
	if err := parentCtx.Err(); err != nil {
		return nil, err
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = 2 * time.Second
		if parentDL, ok := parentCtx.Deadline(); ok {
			rem := time.Until(parentDL.Add(-500 * time.Millisecond))
			if rem < 250*time.Millisecond {
				return nil, context.DeadlineExceeded
			}
			if rem < writeTimeout {
				writeTimeout = rem
			}
		}
	}

	emu := m.envTxMutex(opts.EnvID)
	emu.Lock()
	defer emu.Unlock()

	m.mu.RLock()
	env, envOK := m.envs[opts.EnvID]
	owned := envOK && env.DeleteAt == 0
	if owned {
		if opts.RequireNodeMatch {
			owned = opts.ExpectedNodeID != "" && env.ConnectedNodeId == opts.ExpectedNodeID
		} else if opts.ExpectedNodeID != "" && env.ConnectedNodeId != "" && env.ConnectedNodeId != opts.ExpectedNodeID {
			owned = false
		}
	}
	req, reqOK := m.requests[opts.RequestID]
	matched := owned && reqOK && req != nil && req.Status == opts.ExpectedStatus && req.DeliveryClaimToken == opts.ExpectedClaimToken
	runID := opts.RunID
	threadID := opts.ThreadID
	if matched && req != nil {
		if runID == "" {
			runID = req.RunId
		}
		if threadID == "" {
			threadID = req.AgentThreadId
		}
	}
	m.mu.RUnlock()

	if !matched {
		return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
	}
	// If the parent run is already terminal, NEVER invoke deliverFn or promote thread mode;
	// retire/expire the undelivered claim atomically instead (Major #3).
	if runID != "" {
		m.mu.Lock()
		if r := m.runs[runID]; r != nil && r.Status.IsTerminal() {
			if reqCur := m.requests[opts.RequestID]; reqCur != nil && reqCur.Status == opts.ExpectedStatus && reqCur.DeliveryClaimToken == opts.ExpectedClaimToken {
				reqCur.Status = model.AgentRuntimeRequestStatusExpired
				reqCur.Response = json.RawMessage(`{}`)
				reqCur.DeliveryState = ""
				reqCur.DeliveryClaimToken = ""
				reqCur.ResolvedAt = model.GetMillis()
			}
			termStatus := r.Status
			m.mu.Unlock()
			return &model.RuntimeRequestDeliveryResult{
				Confirmed:        false,
				DerivedRunStatus: termStatus,
			}, nil
		}
		m.mu.Unlock()
	}
	if err := parentCtx.Err(); err != nil {
		return nil, err
	}
	writeCtx, writeCancel := context.WithTimeout(parentCtx, writeTimeout)
	err := deliverFn(writeCtx)
	writeCancel()
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	req, reqOK = m.requests[opts.RequestID]
	if !reqOK || req == nil || req.Status != opts.ExpectedStatus || req.DeliveryClaimToken != opts.ExpectedClaimToken {
		return &model.RuntimeRequestDeliveryResult{Confirmed: false}, nil
	}
	req.DeliveryState = ""
	req.DeliveryClaimToken = ""

	resolvedAt := opts.ResolvedAt
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	var resolvedSiblings []*model.AgentRuntimeRequest
	var updatedThread *model.AgentThread
	if opts.PromoteThreadMode != "" && runID != "" {
		for _, sib := range m.requests {
			if sib != nil && sib.RunId == runID && sib.Id != opts.RequestID && sib.Status == model.AgentRuntimeRequestStatusPending && sib.Kind == model.AgentRuntimeRequestKindApproval {
				sib.Status = model.AgentRuntimeRequestStatusApproved
				sib.Response = append(json.RawMessage(nil), opts.PromoteResponse...)
				sib.ResolvedAt = resolvedAt
				resolvedSiblings = append(resolvedSiblings, sib.Clone())
			}
		}
		if th, ok := m.threads[threadID]; ok && th != nil && th.DeleteAt == 0 && th.RuntimeMode != opts.PromoteThreadMode {
			th.RuntimeMode = opts.PromoteThreadMode
			th.UpdateAt = resolvedAt
			updatedThread = th.Clone()
		}
	}
	var remainingPending []*model.AgentRuntimeRequest
	var derivedStatus model.AgentRunStatus
	if runID != "" {
		remainingPending, derivedStatus = m.reconcileRunWaitingStatusLocked(runID)
	}
	return &model.RuntimeRequestDeliveryResult{
		Confirmed:        true,
		RemainingPending: remainingPending,
		ResolvedSiblings: resolvedSiblings,
		DerivedRunStatus: derivedStatus,
		UpdatedThread:    updatedThread,
	}, nil
}

func (m *memHarnessStore) RevertRuntimeRequestToPending(_ request.CTX, id string, expectedStatus model.AgentRuntimeRequestStatus, expectedResolvedAt int64, expectedClaimToken string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, ok := m.requests[id]
	if !ok {
		return false, nil
	}
	if req.Status != expectedStatus || req.ResolvedAt != expectedResolvedAt || req.DeliveryState != model.RuntimeRequestDeliveryPending || req.DeliveryClaimToken != expectedClaimToken {
		return false, nil
	}
	if run := m.runs[req.RunId]; run != nil && run.Status.IsTerminal() {
		req.Status = model.AgentRuntimeRequestStatusExpired
		req.Response = json.RawMessage(`{}`)
		req.ResolvedAt = model.GetMillis()
		req.DeliveryState = ""
		req.DeliveryClaimToken = ""
		return false, nil
	}
	req.Status = model.AgentRuntimeRequestStatusPending
	req.Response = json.RawMessage(`{}`)
	req.ResolvedAt = 0
	req.DeliveryState = ""
	req.DeliveryClaimToken = ""
	m.reconcileRunWaitingStatusLocked(req.RunId)
	return true, nil
}

func (m *memHarnessStore) ExpireAllPendingRequests(_ request.CTX, envID string, resolvedAt int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	var count int64
	for _, req := range m.requests {
		if req.Status != model.AgentRuntimeRequestStatusPending {
			continue
		}
		if envID != "" {
			th := m.threads[req.AgentThreadId]
			if th == nil || th.EnvironmentId != envID {
				continue
			}
		}
		req.Status = model.AgentRuntimeRequestStatusExpired
		req.ResolvedAt = resolvedAt
		count++
	}
	return count, nil
}

func (m *memHarnessStore) ExpireAllPendingRequestsForNode(_ request.CTX, envID string, expectedNodeID string, resolvedAt int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if envID == "" || expectedNodeID == "" {
		return 0, nil
	}
	env, ok := m.envs[envID]
	if !ok || env.DeleteAt != 0 || env.ConnectedNodeId != expectedNodeID {
		return 0, nil
	}
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	return m.expirePendingRequestsLocked(envID, resolvedAt), nil
}

// expirePendingRequestsLocked expires envID's pending requests. Caller holds m.mu and has
// checked the environment's owner fence.
func (m *memHarnessStore) expirePendingRequestsLocked(envID string, resolvedAt int64) int64 {
	var count int64
	for _, req := range m.requests {
		if req.Status != model.AgentRuntimeRequestStatusPending {
			continue
		}
		th := m.threads[req.AgentThreadId]
		if th == nil || th.EnvironmentId != envID {
			continue
		}
		req.Status = model.AgentRuntimeRequestStatusExpired
		req.ResolvedAt = resolvedAt
		count++
	}
	return count
}

func (m *memHarnessStore) SaveSchedule(_ request.CTX, schedule *model.AgentSchedule) (*model.AgentSchedule, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := schedule.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	if _, exists := m.schedules[cp.Id]; exists {
		return nil, store.NewErrConflict("AgentSchedule", nil, cp.Id)
	}
	m.schedules[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetSchedule(_ request.CTX, id string) (*model.AgentSchedule, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentSchedule", id)
	}
	return s.Clone(), nil
}

func (m *memHarnessStore) ListSchedulesByUser(_ request.CTX, userID string) ([]*model.AgentSchedule, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]*model.AgentSchedule, 0)
	for _, s := range m.schedules {
		if s.DeleteAt == 0 && s.UserId == userID {
			out = append(out, s.Clone())
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt > out[j].CreateAt
		}
		return out[i].Id > out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) CountSchedulesByUser(_ request.CTX, userID string) (int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var count int64
	for _, s := range m.schedules {
		if s.DeleteAt == 0 && s.UserId == userID {
			count++
		}
	}
	return count, nil
}

func (m *memHarnessStore) UpdateSchedule(_ request.CTX, schedule *model.AgentSchedule) (*model.AgentSchedule, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.schedules[schedule.Id]
	if !ok || existing.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentSchedule", schedule.Id)
	}
	cp := schedule.Clone()
	cp.PreUpdate()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	existing.ChannelId = cp.ChannelId
	existing.Title = cp.Title
	existing.Prompt = cp.Prompt
	existing.CronExpr = cp.CronExpr
	existing.IntervalSeconds = cp.IntervalSeconds
	existing.NextRunAt = cp.NextRunAt
	existing.Driver = cp.Driver
	existing.Model = cp.Model
	existing.Cwd = cp.Cwd
	existing.RuntimeMode = cp.RuntimeMode
	existing.Enabled = cp.Enabled
	existing.UpdateAt = cp.UpdateAt
	return existing.Clone(), nil
}

func (m *memHarnessStore) DeleteSchedule(_ request.CTX, id string, deleteAt int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 {
		return store.NewErrNotFound("AgentSchedule", id)
	}
	if deleteAt <= 0 {
		deleteAt = model.GetMillis()
	}
	s.DeleteAt = deleteAt
	s.UpdateAt = deleteAt
	s.Enabled = false
	return nil
}

func (m *memHarnessStore) ListDueSchedules(_ request.CTX, nowMillis int64, limit int) ([]*model.AgentSchedule, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	out := make([]*model.AgentSchedule, 0)
	for _, s := range m.schedules {
		if s.DeleteAt == 0 && s.Enabled && s.NextRunAt > 0 && s.NextRunAt <= nowMillis {
			out = append(out, s.Clone())
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].NextRunAt != out[j].NextRunAt {
			return out[i].NextRunAt < out[j].NextRunAt
		}
		return out[i].Id < out[j].Id
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memHarnessStore) ClaimDueSchedule(_ request.CTX, id string, expectedNextRunAt int64, newNextRunAt int64, updateAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 || !s.Enabled || s.NextRunAt != expectedNextRunAt {
		return false, nil
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}
	s.NextRunAt = newNextRunAt
	s.UpdateAt = updateAt
	return true, nil
}

func (m *memHarnessStore) RecordScheduleRunResult(_ request.CTX, id string, lastRunAt int64, lastRunID string, lastError string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 {
		return store.NewErrNotFound("AgentSchedule", id)
	}
	if lastRunAt <= 0 {
		lastRunAt = model.GetMillis()
	}
	s.LastRunAt = lastRunAt
	s.LastRunId = lastRunID
	s.LastError = lastError
	s.UpdateAt = lastRunAt
	return nil
}

func (m *memHarnessStore) ClaimScheduleExecution(_ request.CTX, id string, claimToken string, nowMillis int64, staleAfterMillis int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 {
		return false, nil
	}
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	if staleAfterMillis <= 0 {
		staleAfterMillis = 5 * 60 * 1000
	}
	if existing, claimed := m.scheduleClaims[id]; claimed && existing.token != "" && existing.at > nowMillis-staleAfterMillis {
		return false, nil
	}
	if s.LastRunId != "" {
		if run, ok := m.runs[s.LastRunId]; ok && run.Status.IsActive() {
			return false, nil
		}
	}
	if existing, claimed := m.scheduleClaims[id]; claimed && existing.token != "" {
		if run, ok := m.runs[existing.token]; ok && run.Status.IsActive() {
			return false, nil
		}
	}
	m.scheduleClaims[id] = struct {
		token string
		at    int64
	}{token: claimToken, at: nowMillis}
	return true, nil
}

func (m *memHarnessStore) ReleaseScheduleClaim(_ request.CTX, id string, claimToken string, lastRunAt int64, lastRunID string, lastError string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, claimed := m.scheduleClaims[id]
	if !claimed || existing.token != claimToken {
		return nil
	}
	delete(m.scheduleClaims, id)
	s, ok := m.schedules[id]
	if !ok {
		return nil
	}
	if lastRunAt <= 0 {
		lastRunAt = model.GetMillis()
	}
	if lastRunID != "" && lastError == "" {
		s.LastRunId = lastRunID
		s.LastRunAt = lastRunAt
	}
	s.LastError = lastError
	s.UpdateAt = lastRunAt
	return nil
}

func (m *memHarnessStore) SaveRunIfScheduleClaimHeld(rctx request.CTX, run *model.AgentRun, scheduleID string, claimToken string) (*model.AgentRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sched, ok := m.schedules[scheduleID]
	if !ok || sched.DeleteAt != 0 {
		return nil, store.NewErrConflict("AgentSchedule", nil, "schedule execution claim expired or was superseded")
	}
	existing, claimed := m.scheduleClaims[scheduleID]
	if !claimed || existing.token == "" || existing.token != claimToken {
		return nil, store.NewErrConflict("AgentSchedule", nil, "schedule execution claim expired or was superseded")
	}
	th, thOK := m.threads[run.AgentThreadId]
	if !thOK || th.DeleteAt != 0 {
		return nil, store.NewErrNotFound("AgentThread", run.AgentThreadId)
	}
	if th.ArchivedAt != 0 {
		return nil, store.ErrAgentThreadArchived
	}
	cp := run.Clone()
	cp.PreSave()
	if err := cp.IsValid(); err != nil {
		return nil, err
	}
	m.runs[cp.Id] = cp
	sched.LastRunId = cp.Id
	sched.LastRunAt = cp.CreateAt
	sched.UpdateAt = cp.CreateAt
	return cp.Clone(), nil
}

func (m *memHarnessStore) ResumeScheduleWithAllowedRuntimeModes(_ request.CTX, id string, ownerUserID string, allowedModes []model.AgentRuntimeMode, nextRunAt int64, updateAt int64) (*model.AgentSchedule, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.schedules[id]
	if !ok || s.DeleteAt != 0 || s.UserId != ownerUserID {
		return nil, false, nil
	}
	allowed := false
	for _, mode := range allowedModes {
		if s.RuntimeMode == mode {
			allowed = true
			break
		}
	}
	if !allowed {
		return nil, false, nil
	}
	if updateAt <= 0 {
		updateAt = model.GetMillis()
	}
	if !s.Enabled || s.NextRunAt <= 0 {
		s.NextRunAt = nextRunAt
		s.LastError = ""
	}
	s.Enabled = true
	s.UpdateAt = updateAt
	return s.Clone(), true, nil
}

func (m *memHarnessStore) SaveHTMLArtifact(_ request.CTX, artifact *model.AgentHTMLArtifact) (*model.AgentHTMLArtifact, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := artifact.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}
	m.htmlArtifacts[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetHTMLArtifact(_ request.CTX, id string) (*model.AgentHTMLArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	art, ok := m.htmlArtifacts[id]
	if !ok {
		return nil, store.NewErrNotFound("AgentHTMLArtifact", id)
	}
	return art.Clone(), nil
}

func (m *memHarnessStore) SaveSecretRequest(_ request.CTX, req *model.AgentSecretRequest) (*model.AgentSecretRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := req.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = model.GetMillis()
	}
	m.secretRequests[cp.Id] = cp
	return cp.Clone(), nil
}

func (m *memHarnessStore) GetSecretRequest(_ request.CTX, id string) (*model.AgentSecretRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	req, ok := m.secretRequests[id]
	if !ok {
		return nil, store.NewErrNotFound("AgentSecretRequest", id)
	}
	return req.Clone(), nil
}

func (m *memHarnessStore) ListPendingSecretRequests(_ request.CTX, threadID string, ownerUserID string, nowMillis int64) ([]*model.AgentSecretRequest, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	out := make([]*model.AgentSecretRequest, 0)
	for _, r := range m.secretRequests {
		if r.ThreadId == threadID && r.OwnerUserId == ownerUserID && r.State == "pending" && r.ExpiresAt > nowMillis {
			cp := r.Clone()
			cp.Ciphertext = nil
			cp.SecretRef = ""
			out = append(out, cp)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreateAt != out[j].CreateAt {
			return out[i].CreateAt < out[j].CreateAt
		}
		return out[i].Id < out[j].Id
	})
	return out, nil
}

func (m *memHarnessStore) SubmitSecretRequest(_ request.CTX, id string, ownerUserID string, secretRef string, ciphertext []byte, resolvedAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	r, ok := m.secretRequests[id]
	if !ok || r.OwnerUserId != ownerUserID || r.State != "pending" || r.ExpiresAt <= resolvedAt {
		return false, nil
	}
	r.State = "submitted"
	r.SecretRef = secretRef
	r.Ciphertext = append([]byte(nil), ciphertext...)
	r.ResolvedAt = resolvedAt
	r.ExpiresAt = resolvedAt + DefaultSecretRefTTL.Milliseconds()
	return true, nil
}

func (m *memHarnessStore) DeclineSecretRequest(_ request.CTX, id string, ownerUserID string, resolvedAt int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	r, ok := m.secretRequests[id]
	if !ok || r.OwnerUserId != ownerUserID || r.State != "pending" || r.ExpiresAt <= resolvedAt {
		return false, nil
	}
	r.State = "declined"
	r.SecretRef = ""
	r.Ciphertext = nil
	r.ResolvedAt = resolvedAt
	return true, nil
}

func (m *memHarnessStore) ConsumeSecretRef(_ request.CTX, secretRef string, threadID string, ownerUserID string, nowMillis int64) (*model.AgentSecretRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	for _, r := range m.secretRequests {
		if r.SecretRef == secretRef && secretRef != "" && r.ThreadId == threadID && r.OwnerUserId == ownerUserID && r.State == "submitted" && r.ConsumedAt == 0 && r.ExpiresAt > nowMillis {
			cp := r.Clone()
			cp.ConsumedAt = nowMillis
			r.ConsumedAt = nowMillis
			r.Ciphertext = nil
			r.SecretRef = ""
			return cp, nil
		}
	}
	return nil, store.NewErrNotFound("AgentSecretRequest", secretRef)
}

func (m *memHarnessStore) CancelRunSecretRequests(_ request.CTX, runID string, resolvedAt int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if resolvedAt <= 0 {
		resolvedAt = model.GetMillis()
	}
	var n int64
	for _, r := range m.secretRequests {
		if r.RunId == runID && r.State == "pending" {
			r.State = "expired"
			r.SecretRef = ""
			r.Ciphertext = nil
			r.ResolvedAt = resolvedAt
			n++
		}
	}
	return n, nil
}

func (m *memHarnessStore) ReserveProviderAuthAttempt(_ request.CTX, attempt *model.AgentProviderAuthAttempt, nowMillis int64, retentionCutoffMillis int64) (*model.AgentProviderAuthAttempt, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	if m.providerAuthAttempts == nil {
		m.providerAuthAttempts = make(map[string]*model.AgentProviderAuthAttempt)
	}
	for id, existing := range m.providerAuthAttempts {
		if existing.EnvironmentId == attempt.EnvironmentId &&
			existing.DriverKind == attempt.DriverKind &&
			existing.InstanceKey == attempt.InstanceKey &&
			!isProviderAuthTerminalState(existing.State) &&
			existing.ExpiresAt > 0 && existing.ExpiresAt <= nowMillis {
			existing.State = "expired"
			existing.ChallengeCiphertext = nil
			existing.ErrorCode = "session_ended"
			existing.ErrorMessage = "This sign-in session has ended. Start again to get a new link."
			existing.UpdateAt = nowMillis
			existing.TerminalAt = nowMillis
		}
		if retentionCutoffMillis > 0 &&
			existing.EnvironmentId == attempt.EnvironmentId &&
			isProviderAuthTerminalState(existing.State) &&
			existing.TerminalAt > 0 && existing.TerminalAt < retentionCutoffMillis {
			delete(m.providerAuthAttempts, id)
		}
	}
	for _, existing := range m.providerAuthAttempts {
		if existing.EnvironmentId == attempt.EnvironmentId &&
			existing.DriverKind == attempt.DriverKind &&
			existing.InstanceKey == attempt.InstanceKey &&
			!isProviderAuthTerminalState(existing.State) {
			return nil, false, nil
		}
	}
	if _, exists := m.providerAuthAttempts[attempt.Id]; exists {
		return nil, false, nil
	}
	cp := attempt.Clone()
	if cp.CreateAt == 0 {
		cp.CreateAt = nowMillis
	}
	if cp.UpdateAt == 0 {
		cp.UpdateAt = nowMillis
	}
	m.providerAuthAttempts[cp.Id] = cp
	return cp.Clone(), true, nil
}

func (m *memHarnessStore) GetProviderAuthAttempt(_ request.CTX, id string) (*model.AgentProviderAuthAttempt, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	a, ok := m.providerAuthAttempts[id]
	if !ok {
		return nil, store.NewErrNotFound("AgentProviderAuthAttempt", id)
	}
	return a.Clone(), nil
}

func (m *memHarnessStore) GetActiveProviderAuthAttempt(_ request.CTX, ownerUserID, sessionID, envID, providerInstanceID string, nowMillis int64) (*model.AgentProviderAuthAttempt, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	var best *model.AgentProviderAuthAttempt
	for _, a := range m.providerAuthAttempts {
		if isProviderAuthTerminalState(a.State) {
			continue
		}
		if a.ExpiresAt > 0 && a.ExpiresAt <= nowMillis {
			continue
		}
		if a.OwnerUserId == ownerUserID && a.SessionId == sessionID && a.EnvironmentId == envID && a.ProviderInstanceId == providerInstanceID {
			if best == nil || a.CreateAt > best.CreateAt {
				best = a
			}
		}
	}
	if best == nil {
		return nil, store.NewErrNotFound("AgentProviderAuthAttempt", providerInstanceID)
	}
	return best.Clone(), nil
}

func (m *memHarnessStore) UpdateProviderAuthAttempt(_ request.CTX, attempt *model.AgentProviderAuthAttempt) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	existing, ok := m.providerAuthAttempts[attempt.Id]
	if !ok || isProviderAuthTerminalState(existing.State) {
		return false, nil
	}
	existing.State = attempt.State
	if attempt.ChallengeCiphertext != nil {
		existing.ChallengeCiphertext = append([]byte(nil), attempt.ChallengeCiphertext...)
	} else {
		existing.ChallengeCiphertext = nil
	}
	existing.ExpiresAt = attempt.ExpiresAt
	existing.VerificationStatus = attempt.VerificationStatus
	existing.ErrorCode = attempt.ErrorCode
	existing.ErrorMessage = attempt.ErrorMessage
	existing.UpdateAt = attempt.UpdateAt
	existing.TerminalAt = attempt.TerminalAt
	return true, nil
}

func (m *memHarnessStore) DeleteProviderAuthAttempt(_ request.CTX, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.providerAuthAttempts, id)
	return nil
}

func (m *memHarnessStore) InvalidateProviderAuthAttemptsForEnv(_ request.CTX, envID string, connectedNodeID string, onlyConnGen uint64, exceptConnGen uint64, nowMillis int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	return m.invalidateProviderAuthAttemptsLocked(envID, connectedNodeID, onlyConnGen, exceptConnGen, nowMillis), nil
}

// invalidateProviderAuthAttemptsLocked holds InvalidateProviderAuthAttemptsForEnv's logic. Caller holds m.mu.
func (m *memHarnessStore) invalidateProviderAuthAttemptsLocked(envID string, connectedNodeID string, onlyConnGen uint64, exceptConnGen uint64, nowMillis int64) int64 {
	var count int64
	for _, a := range m.providerAuthAttempts {
		if a.EnvironmentId != envID || isProviderAuthTerminalState(a.State) {
			continue
		}
		if onlyConnGen > 0 {
			if a.ConnGen != onlyConnGen {
				continue
			}
			if connectedNodeID != "" && a.ConnectedNodeId != connectedNodeID {
				continue
			}
		} else if exceptConnGen > 0 {
			if a.ConnGen == exceptConnGen && (connectedNodeID == "" || a.ConnectedNodeId == connectedNodeID) {
				continue
			}
		} else if connectedNodeID != "" {
			if a.ConnectedNodeId != connectedNodeID {
				continue
			}
		}
		a.State = "expired"
		a.ChallengeCiphertext = nil
		a.ErrorCode = "session_ended"
		a.ErrorMessage = "This sign-in session has ended. Start again to get a new link."
		a.UpdateAt = nowMillis
		a.TerminalAt = nowMillis
		count++
	}
	return count
}

func (m *memHarnessStore) ExpireStaleProviderAuthAttempts(_ request.CTX, nowMillis int64, retentionCutoffMillis int64) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if nowMillis <= 0 {
		nowMillis = model.GetMillis()
	}
	var count int64
	for id, a := range m.providerAuthAttempts {
		if !isProviderAuthTerminalState(a.State) && a.ExpiresAt > 0 && a.ExpiresAt <= nowMillis {
			a.State = "expired"
			a.ChallengeCiphertext = nil
			a.ErrorCode = "session_ended"
			a.ErrorMessage = "This sign-in session has ended. Start again to get a new link."
			a.UpdateAt = nowMillis
			a.TerminalAt = nowMillis
			count++
		}
		if retentionCutoffMillis > 0 && isProviderAuthTerminalState(a.State) && a.TerminalAt > 0 && a.TerminalAt < retentionCutoffMillis {
			delete(m.providerAuthAttempts, id)
		}
	}
	return count, nil
}

var _ store.AgentHarnessStore = (*memHarnessStore)(nil)

type recordedWSEvent struct {
	Event  *model.WebSocketEvent
	UserID string
}

type fakeEventPublisher struct {
	mu     sync.Mutex
	events []recordedWSEvent
}

func (f *fakeEventPublisher) Publish(evt *model.WebSocketEvent) {
	f.mu.Lock()
	defer f.mu.Unlock()
	userID := ""
	if evt.GetBroadcast() != nil {
		userID = evt.GetBroadcast().UserId
	}
	f.events = append(f.events, recordedWSEvent{Event: evt, UserID: userID})
}

func (f *fakeEventPublisher) PublishWithContext(ctx context.Context, evt *model.WebSocketEvent) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	f.Publish(evt)
	return nil
}

func (f *fakeEventPublisher) Events() []recordedWSEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]recordedWSEvent, len(f.events))
	copy(out, f.events)
	return out
}

func (f *fakeEventPublisher) Reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = nil
}
