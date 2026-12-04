// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"sort"
	"strings"
	"sync"

	"github.com/mattermost/mattermost/server/public/model"
)

// EnvironmentProvisioner manages the underlying execution sandbox lifecycle for an AgentEnvironment.
type EnvironmentProvisioner interface {
	Kind() model.AgentProvisionerKind
	EnsureEnvironment(ctx context.Context, env *model.AgentEnvironment, rawToken string) error
	Wake(ctx context.Context, env *model.AgentEnvironment) error
	Suspend(ctx context.Context, env *model.AgentEnvironment) error
	SyncSecrets(ctx context.Context, env *model.AgentEnvironment, set map[string]string, del []string) ([]string, error)
	Destroy(ctx context.Context, env *model.AgentEnvironment) error
}

// BYOProvisioner implements EnvironmentProvisioner for user-managed / external runners
// connecting over WSS with a bearer token. Secret values are write-only and never returned.
type BYOProvisioner struct {
	mu         sync.RWMutex
	secretKeys map[string]map[string]struct{} // envID -> set of configured key names
}

func NewBYOProvisioner() *BYOProvisioner {
	return &BYOProvisioner{
		secretKeys: make(map[string]map[string]struct{}),
	}
}

func (p *BYOProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerExternal
}

func (p *BYOProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	return nil
}

func (p *BYOProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment) error {
	return nil
}

func (p *BYOProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	return nil
}

func (p *BYOProvisioner) SyncSecrets(_ context.Context, env *model.AgentEnvironment, set map[string]string, del []string) ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	keySet := p.secretKeys[env.Id]
	if keySet == nil {
		keySet = make(map[string]struct{})
		p.secretKeys[env.Id] = keySet
	}

	for k := range set {
		trimmed := strings.TrimSpace(k)
		if trimmed != "" {
			keySet[trimmed] = struct{}{}
		}
	}
	for _, k := range del {
		delete(keySet, strings.TrimSpace(k))
	}

	keys := make([]string, 0, len(keySet))
	for k := range keySet {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys, nil
}

func (p *BYOProvisioner) Destroy(_ context.Context, env *model.AgentEnvironment) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.secretKeys, env.Id)
	return nil
}

var _ EnvironmentProvisioner = (*BYOProvisioner)(nil)
