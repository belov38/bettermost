// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"errors"

	"github.com/mattermost/mattermost/server/public/model"
)

// ErrSecretsNotSupported is returned when the active provisioner does not manage secrets server-side.
var ErrSecretsNotSupported = errors.New("secret sync is not supported by the external BYO provisioner")

// WakeOptions controls optional behavior of EnvironmentProvisioner.Wake.
type WakeOptions struct {
	HardRecreate bool
}

// WakeOption configures EnvironmentProvisioner.Wake.
type WakeOption func(*WakeOptions)

// WithHardRecreate forces the provisioner to reconcile and recreate the runner pod/container
// even if it is already running or its spec template hash already matches.
func WithHardRecreate() WakeOption {
	return func(o *WakeOptions) {
		o.HardRecreate = true
	}
}

func resolveWakeOptions(opts []WakeOption) WakeOptions {
	var resolved WakeOptions
	for _, opt := range opts {
		if opt != nil {
			opt(&resolved)
		}
	}
	return resolved
}

// EnvironmentProvisioner manages the underlying execution sandbox lifecycle for an AgentEnvironment.
type EnvironmentProvisioner interface {
	Kind() model.AgentProvisionerKind
	EnsureEnvironment(ctx context.Context, env *model.AgentEnvironment, rawToken string) error
	Wake(ctx context.Context, env *model.AgentEnvironment, opts ...WakeOption) error
	Suspend(ctx context.Context, env *model.AgentEnvironment) error
	SyncSecrets(ctx context.Context, env *model.AgentEnvironment, set map[string]string, del []string) ([]string, error)
	Destroy(ctx context.Context, env *model.AgentEnvironment) error
}

// NonDisruptiveSecretSyncProvisioner is an optional capability interface implemented ONLY
// by provisioners whose SyncSecrets updates secrets in place without restarting or rolling
// the active runner container/pod (so calling bettermost_apply_secret_ref mid-turn will not
// terminate the run that requested the secret).
type NonDisruptiveSecretSyncProvisioner interface {
	SupportsNonDisruptiveSecretSync() bool
}

// BYOProvisioner implements EnvironmentProvisioner for user-managed / external runners
// connecting over WSS with a bearer token. Secrets are managed directly by the runner host.
type BYOProvisioner struct{}

func NewBYOProvisioner() *BYOProvisioner {
	return &BYOProvisioner{}
}

func (p *BYOProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerExternal
}

func (p *BYOProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	return nil
}

func (p *BYOProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment, _ ...WakeOption) error {
	return nil
}

func (p *BYOProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	return nil
}

func (p *BYOProvisioner) SyncSecrets(_ context.Context, _ *model.AgentEnvironment, _ map[string]string, _ []string) ([]string, error) {
	return nil, ErrSecretsNotSupported
}

func (p *BYOProvisioner) Destroy(_ context.Context, _ *model.AgentEnvironment) error {
	return nil
}

var _ EnvironmentProvisioner = (*BYOProvisioner)(nil)
