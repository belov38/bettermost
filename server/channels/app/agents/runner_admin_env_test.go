// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

func testAdminEnv() RunnerAdminEnv {
	return RunnerAdminEnv{
		SharedEnv: map[string]string{"TOOL_SERVER_A_URL": "tcp://server-a.internal/base"},
		SecretTemplates: []model.HarnessSecretTemplate{
			{Group: "Server A", Key: "TOOL_SERVER_A_USER", Label: "Login", Required: true},
			{Group: "Server A", Key: "TOOL_SERVER_A_PIN", Label: "PIN", Sensitive: true, Pattern: `[0-9]{4}`},
		},
	}
}

func TestRunnerAdminEnvFromSettings(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	assert.Empty(t, RunnerAdminEnvFromSettings(hs).envPairs(), "defaults inject nothing")
	assert.Empty(t, RunnerAdminEnvFromSettings(hs).hash(), "defaults keep existing runners unchanged")

	hs.SharedEnv = map[string]string{"TOOL_URL": "x"}
	hs.SecretTemplates = []model.HarnessSecretTemplate{{Key: "TOOL_TOKEN", Label: "Token"}}
	got := RunnerAdminEnvFromSettings(hs)
	assert.Equal(t, map[string]string{"TOOL_URL": "x"}, got.SharedEnv)
	require.Len(t, got.SecretTemplates, 1)

	// A config edited by hand must not push reserved keys into runners.
	hs.SharedEnv = map[string]string{"PATH": "/evil"}
	hs.SecretTemplates = []model.HarnessSecretTemplate{{Key: "LD_PRELOAD", Label: "x"}}
	got = RunnerAdminEnvFromSettings(hs)
	assert.Empty(t, got.SharedEnv)
	assert.Empty(t, got.SecretTemplates)
}

func TestRunnerAdminEnv_EnvPairsCarryValuesFreeManifest(t *testing.T) {
	pairs := testAdminEnv().envPairs()
	require.Len(t, pairs, 3)
	assert.Equal(t, [2]string{"TOOL_SERVER_A_URL", "tcp://server-a.internal/base"}, pairs[0])
	assert.Equal(t, SecretTemplatesManifestEnvKey, pairs[1][0])
	assert.Equal(t, [2]string{AgentEnvKeysEnvKey, "TOOL_SERVER_A_PIN,TOOL_SERVER_A_URL,TOOL_SERVER_A_USER"}, pairs[2])

	var manifest []map[string]any
	require.NoError(t, json.Unmarshal([]byte(pairs[1][1]), &manifest))
	require.Len(t, manifest, 2)
	assert.Equal(t, "TOOL_SERVER_A_USER", manifest[0]["key"])
	assert.Equal(t, true, manifest[0]["required"])
	assert.NotContains(t, manifest[1], "pattern")
	assert.NotContains(t, manifest[1], "value")
}

func TestValidateUserSecretChanges(t *testing.T) {
	adminEnv := testAdminEnv()

	err := validateUserSecretChanges(map[string]string{"TOOL_SERVER_A_URL": "evil"}, nil, adminEnv)
	require.Error(t, err)
	assert.ErrorIs(t, err, ErrReservedSecretKey)
	var inv *store.ErrInvalidInput
	assert.True(t, errors.As(err, &inv))

	// Deleting a value stored before the admin reserved the key is allowed.
	require.NoError(t, validateUserSecretChanges(nil, []string{"TOOL_SERVER_A_URL"}, adminEnv))

	err = validateUserSecretChanges(map[string]string{"TOOL_SERVER_A_PIN": "12345"}, nil, adminEnv)
	require.Error(t, err)
	assert.ErrorIs(t, err, ErrSecretValuePattern)
	assert.NotContains(t, err.Error(), "12345", "errors must not echo secret values")

	require.NoError(t, validateUserSecretChanges(map[string]string{"TOOL_SERVER_A_PIN": "1234", "TOOL_SERVER_A_USER": "alice", "OTHER": "v"}, nil, adminEnv))

	err = validateUserSecretChanges(map[string]string{"PATH": "x"}, nil, adminEnv)
	assert.ErrorIs(t, err, ErrReservedSecretKey)
}

func TestRunnerAdminEnv_HashIsUnambiguous(t *testing.T) {
	a := RunnerAdminEnv{SharedEnv: map[string]string{"A": "1\nB=2"}}
	b := RunnerAdminEnv{SharedEnv: map[string]string{"A": "1", "B": "2"}}
	assert.NotEqual(t, a.hash(), b.hash())
	assert.Equal(t, a.hash(), RunnerAdminEnv{SharedEnv: map[string]string{"A": "1\nB=2"}}.hash())
}

func TestDockerProvisioner_AdminEnv(t *testing.T) {
	daemon := newFakeDockerDaemon()
	srv := httptest.NewServer(daemon)
	t.Cleanup(srv.Close)

	adminEnv := RunnerAdminEnv{}
	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		BaseURL:         srv.URL,
		HTTPClient:      srv.Client(),
		RunnerImage:     "same-image",
		RunnerServerURL: "https://chat.example.com",
		AdminEnv:        func() RunnerAdminEnv { return adminEnv },
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}
	ctx := context.Background()
	name := "bettermost-agent-" + strings.ToLower(env.OwnerUserId)
	container := func() *fakeDockerContainer {
		daemon.mu.Lock()
		defer daemon.mu.Unlock()
		return daemon.containers[name]
	}

	require.NoError(t, prov.EnsureEnvironment(ctx, env, "tok-admin-env"))
	_, err = prov.SyncSecrets(ctx, env, map[string]string{"TOOL_SERVER_A_URL": "user-value", "FOO": "bar"}, nil)
	require.NoError(t, err)
	assert.NotContains(t, container().req.Labels, dockerAdminEnvHashLabel, "no admin env, no label")
	require.NoError(t, prov.Suspend(ctx, env))

	// The admin reserves TOOL_SERVER_A_URL and adds a template while the runner is stopped.
	adminEnv = testAdminEnv()
	require.NoError(t, prov.EnsureRunning(ctx, env))

	ctr := container()
	require.NotNil(t, ctr)
	assert.True(t, ctr.running)
	assert.Contains(t, ctr.req.Env, "TOOL_SERVER_A_URL=tcp://server-a.internal/base")
	assert.NotContains(t, ctr.req.Env, "TOOL_SERVER_A_URL=user-value", "shared env wins over the shadowed user secret")
	assert.Contains(t, ctr.req.Env, dockerShadowedSecretEnvPrefix+"TOOL_SERVER_A_URL=user-value", "the shadowed user value is kept")
	assert.Contains(t, ctr.req.Env, "FOO=bar")
	assert.Contains(t, ctr.req.Env, "BETTERMOST_RUNNER_TOKEN=tok-admin-env")
	assert.Contains(t, ctr.req.Env, AgentEnvKeysEnvKey+"=TOOL_SERVER_A_PIN,TOOL_SERVER_A_URL,TOOL_SERVER_A_USER")
	assert.Equal(t, "FOO,TOOL_SERVER_A_URL", ctr.req.Labels[dockerSecretKeysLabel])
	assert.Equal(t, adminEnv.hash(), ctr.req.Labels[dockerAdminEnvHashLabel])
	foundManifest := false
	for _, e := range ctr.req.Env {
		if strings.HasPrefix(e, SecretTemplatesManifestEnvKey+"=") {
			foundManifest = true
		}
	}
	assert.True(t, foundManifest)

	keys, err := prov.SyncSecrets(ctx, env, nil, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"FOO", "TOOL_SERVER_A_URL"}, keys, "shadowed keys stay listed so users can delete them")

	_, err = prov.SyncSecrets(ctx, env, map[string]string{"TOOL_SERVER_A_URL": "again"}, nil)
	assert.ErrorIs(t, err, ErrReservedSecretKey)

	// Another secret update recreates the container and must keep the shadowed value.
	_, err = prov.SyncSecrets(ctx, env, map[string]string{"BAR": "baz"}, nil)
	require.NoError(t, err)
	assert.Contains(t, container().req.Env, dockerShadowedSecretEnvPrefix+"TOOL_SERVER_A_URL=user-value")

	// When the admin drops the key, the user's value comes back on the next recreate.
	require.NoError(t, prov.Suspend(ctx, env))
	adminEnv = RunnerAdminEnv{}
	require.NoError(t, prov.EnsureRunning(ctx, env))
	ctr = container()
	assert.Contains(t, ctr.req.Env, "TOOL_SERVER_A_URL=user-value")
	assert.NotContains(t, ctr.req.Labels, dockerAdminEnvHashLabel)

	// Deleting a shadowed key is allowed.
	keys, err = prov.SyncSecrets(ctx, env, nil, []string{"TOOL_SERVER_A_URL"})
	require.NoError(t, err)
	assert.Equal(t, []string{"BAR", "FOO"}, keys)
}

func TestK8sProvisioner_AdminEnv(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	adminEnv := RunnerAdminEnv{}
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		AdminEnv:        func() RunnerAdminEnv { return adminEnv },
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envadminenv0123456789012345", OwnerUserId: "usr12345678901234567890123"}
	names, err := resolveEnvResourceNames(env)
	require.NoError(t, err)

	before := p.buildStatefulSet(env, names, buildResourceLabels(env), "")
	adminEnv = testAdminEnv()
	after := p.buildStatefulSet(env, names, buildResourceLabels(env), "")

	assert.NotEqual(t,
		before.Spec.Template.Metadata.Annotations[k8sTemplateHashAnnotation],
		after.Spec.Template.Metadata.Annotations[k8sTemplateHashAnnotation],
		"admin env changes must count as pod template drift")

	envVars := after.Spec.Template.Spec.Containers[0].Env
	value, ok := k8sEnvVarValue(envVars, "TOOL_SERVER_A_URL")
	assert.True(t, ok)
	assert.Equal(t, "tcp://server-a.internal/base", value)

	adminEnv = RunnerAdminEnv{SharedEnv: map[string]string{"TOOL_PASS": "a$(HOME)b$"}}
	escaped := p.buildStatefulSet(env, names, buildResourceLabels(env), "")
	value, ok = k8sEnvVarValue(escaped.Spec.Template.Spec.Containers[0].Env, "TOOL_PASS")
	assert.True(t, ok)
	assert.Equal(t, "a$$(HOME)b$$", value, "Kubernetes must not expand $(VAR) in admin values")
	adminEnv = testAdminEnv()
	_, ok = k8sEnvVarValue(envVars, SecretTemplatesManifestEnvKey)
	assert.True(t, ok)

	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"TOOL_SERVER_A_URL": "evil"}, nil)
	assert.ErrorIs(t, err, ErrReservedSecretKey)
	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"TOOL_SERVER_A_PIN": "abcd"}, nil)
	assert.ErrorIs(t, err, ErrSecretValuePattern)

	mock.mu.Lock()
	assert.Empty(t, mock.requests, "rejected updates must not reach the Kubernetes API")
	mock.mu.Unlock()
}

func TestOrchestratorListEnvironmentSecretKeysDoesNotProvision(t *testing.T) {
	daemon := newFakeDockerDaemon()
	srv := httptest.NewServer(daemon)
	t.Cleanup(srv.Close)
	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		BaseURL:         srv.URL,
		HTTPClient:      srv.Client(),
		RunnerImage:     "same-image",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{Store: st, Host: host, Provisioner: prov})
	defer orch.Shutdown()
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	keys, err := orch.ListEnvironmentSecretKeys(rctx, ownerID)
	require.NoError(t, err)
	assert.Empty(t, keys)

	_, err = st.GetEnvironmentByOwner(store.RequestContextWithMaster(rctx), ownerID)
	var nf *store.ErrNotFound
	assert.True(t, errors.As(err, &nf), "listing secrets must not create a workspace")
	daemon.mu.Lock()
	assert.Empty(t, daemon.containers)
	daemon.mu.Unlock()

	byo := NewOrchestrator(OrchestratorConfig{Store: newMemHarnessStore(), Host: host, Provisioner: NewBYOProvisioner()})
	defer byo.Shutdown()
	_, err = byo.ListEnvironmentSecretKeys(rctx, ownerID)
	assert.ErrorIs(t, err, ErrSecretsNotSupported)
	_, _, err = byo.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	_, err = byo.ListEnvironmentSecretKeys(rctx, ownerID)
	assert.ErrorIs(t, err, ErrSecretsNotSupported, "an existing external workspace still reports not supported")
}
