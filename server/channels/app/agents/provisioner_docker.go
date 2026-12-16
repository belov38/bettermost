// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	defaultDockerSocketPath  = "/var/run/docker.sock"
	defaultDockerAPIVersion  = "v1.43"
	defaultDockerBaseURL     = "http://docker"
	defaultDockerCPULimit    = defaultK8sCPULimit
	defaultDockerMemoryLimit = defaultK8sMemoryLimit
	defaultDockerPidsLimit   = int64(512)
	dockerRunnerUserSpec     = "1000:1000"
	dockerStopTimeoutSecs    = 30
	dockerMaxErrorBodyBytes  = 4096
	dockerResourceNamePrefix = "bettermost-agent-"
	dockerSecretsHashLabel   = "bettermost.io/secrets-hash"
	dockerSecretKeysLabel    = "bettermost.io/secret-keys"
	// dockerShadowedSecretEnvPrefix stores a user secret whose key the admin's shared env
	// overrides. The value is kept so it comes back if the admin drops the key; the runner
	// strips BETTERMOST_* vars from agent processes, so it never reaches agents.
	dockerShadowedSecretEnvPrefix = "BETTERMOST_SHADOWED_"
	dockerAdminEnvHashLabel       = "bettermost.io/admin-env-hash"
	dockerEnvironmentIDLabel      = "bettermost.io/environment-id"
	dockerOwnerUserIDLabel        = "bettermost.io/owner-user-id"
	dockerAppNameLabel            = "app.bettermost.io/name"
	dockerManagedByLabel          = "app.bettermost.io/managed-by"
	dockerRunnerTokenEnvKey       = "BETTERMOST_RUNNER_TOKEN"
	dockerRequestTimeout          = 30 * time.Second
	dockerDialTimeout             = 10 * time.Second
	// A runner image is about 1 GB; pulls get their own deadline instead of dockerRequestTimeout.
	dockerPullTimeout = 15 * time.Minute
)

var (
	// ErrDockerProvisionerUnavailable is returned by UnavailableDockerProvisioner when Docker
	// mode is enabled in configuration but the provisioner failed to initialize (fail-closed).
	ErrDockerProvisionerUnavailable = errors.New("docker agent provisioner is unavailable")
	// ErrInvalidDockerResourceName is returned when a container or volume identifier is invalid.
	ErrInvalidDockerResourceName = errors.New("invalid docker resource name")
)

var dockerSafeIDRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,62}$`)

// UnavailableDockerProvisioner is a fail-closed EnvironmentProvisioner returned when
// ProvisionerMode == "docker" fails initialization.
type UnavailableDockerProvisioner struct {
	reason error
}

func NewUnavailableDockerProvisioner(reason error) *UnavailableDockerProvisioner {
	return &UnavailableDockerProvisioner{reason: reason}
}

func (p *UnavailableDockerProvisioner) err() error {
	if p.reason != nil {
		return fmt.Errorf("%w: %v", ErrDockerProvisionerUnavailable, p.reason)
	}
	return ErrDockerProvisionerUnavailable
}

func (p *UnavailableDockerProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerDocker
}

func (p *UnavailableDockerProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	return p.err()
}

func (p *UnavailableDockerProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment, _ ...WakeOption) error {
	return p.err()
}

func (p *UnavailableDockerProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	return p.err()
}

func (p *UnavailableDockerProvisioner) SyncSecrets(_ context.Context, _ *model.AgentEnvironment, _ map[string]string, _ []string) ([]string, error) {
	return nil, p.err()
}

func (p *UnavailableDockerProvisioner) Destroy(_ context.Context, _ *model.AgentEnvironment) error {
	return p.err()
}

func (p *UnavailableDockerProvisioner) RotateRunnerToken(_ context.Context, _ *model.AgentEnvironment, _ string) (bool, error) {
	return false, p.err()
}

var _ EnvironmentProvisioner = (*UnavailableDockerProvisioner)(nil)

// DockerProvisionerConfig configures the Docker Engine Unix-socket runner provisioner.
type DockerProvisionerConfig struct {
	SocketPath          string
	APIVersion          string
	BaseURL             string
	HTTPClient          *http.Client
	RunnerImage         string
	Network             string
	CPULimit            string
	MemoryLimit         string
	PidsLimit           int64
	RunnerServerURL     string
	RunnerWSEndpointURL string
	// AntigravityCliChannel is "pinned" (default) or "latest"; exported to the runner as BM_ANTIGRAVITY_CLI_CHANNEL.
	AntigravityCliChannel string
	// BackgroundCompactionEnabled is exported to the runner as BM_BACKGROUND_COMPACTION_ENABLED.
	BackgroundCompactionEnabled bool
	// AutoUpdateProviders enables opt-in 24h-soaked automatic CLI updates inside runners as BM_AUTO_UPDATE_PROVIDERS.
	AutoUpdateProviders bool
	// AdminEnv returns admin-managed shared env and secret templates from the live config.
	AdminEnv RunnerAdminEnvFunc
	Logger   mlog.LoggerIFace
}

// DockerProvisionerConfigFromModel builds a DockerProvisionerConfig from model.HarnessSettings and SiteURL.
func DockerProvisionerConfigFromModel(harness model.HarnessSettings, siteURL string, logger mlog.LoggerIFace) DockerProvisionerConfig {
	cfg := DockerProvisionerConfig{
		SocketPath:                  defaultDockerSocketPath,
		APIVersion:                  defaultDockerAPIVersion,
		RunnerImage:                 DefaultRunnerImage(),
		CPULimit:                    defaultDockerCPULimit,
		MemoryLimit:                 defaultDockerMemoryLimit,
		PidsLimit:                   defaultDockerPidsLimit,
		RunnerServerURL:             strings.TrimSpace(siteURL),
		RunnerWSEndpointURL:         strings.TrimSpace(model.SafeDereference(harness.RunnerWSEndpointURL)),
		AntigravityCliChannel:       effectiveAntigravityCliChannel(model.SafeDereference(harness.AntigravityCliChannel)),
		BackgroundCompactionEnabled: model.SafeDereference(harness.EnableBackgroundCompaction),
		AutoUpdateProviders:         model.SafeDereference(harness.AutoUpdateProviders),
		Logger:                      logger,
	}
	if v := strings.TrimSpace(model.SafeDereference(harness.DockerSocketPath)); v != "" {
		cfg.SocketPath = v
	}
	if v := strings.TrimSpace(model.SafeDereference(harness.DockerNetwork)); v != "" {
		cfg.Network = v
	}
	// The K8s image is a fallback only when the Docker setting is blank, as before; the stored
	// default means "this server's release runner" and must not pick up a custom K8s image.
	image := ""
	if strings.TrimSpace(model.SafeDereference(harness.RunnerImage)) != "" {
		image = configuredRunnerImage(harness.RunnerImage)
	} else if harness.K8s != nil {
		image = configuredRunnerImage(harness.K8s.RunnerImage)
	}
	if image != "" {
		cfg.RunnerImage = image
	}
	if v := strings.TrimSpace(model.SafeDereference(harness.DockerCPULimit)); v != "" {
		cfg.CPULimit = v
	}
	if v := strings.TrimSpace(model.SafeDereference(harness.DockerMemoryLimit)); v != "" {
		cfg.MemoryLimit = v
	}
	return cfg
}

// DockerProvisioner manages per-user isolated Docker containers and persistent volumes
// directly over the Docker Engine HTTP API via Unix domain socket (Go stdlib only).
type DockerProvisioner struct {
	cfg         DockerProvisionerConfig
	wsEndpoint  string
	memoryBytes int64
	nanoCPUs    int64
	client      *dockerHTTPClient

	lockMu         sync.Mutex
	containerLocks map[string]*sync.Mutex
}

func (p *DockerProvisioner) lockContainer(name string) func() {
	p.lockMu.Lock()
	if p.containerLocks == nil {
		p.containerLocks = make(map[string]*sync.Mutex)
	}
	mu, ok := p.containerLocks[name]
	if !ok {
		mu = &sync.Mutex{}
		p.containerLocks[name] = mu
	}
	p.lockMu.Unlock()
	mu.Lock()
	return mu.Unlock
}

// NewDockerProvisioner initializes a Docker Engine provisioner.
func NewDockerProvisioner(cfg DockerProvisionerConfig) (*DockerProvisioner, error) {
	if strings.TrimSpace(cfg.SocketPath) == "" {
		cfg.SocketPath = defaultDockerSocketPath
	}
	if strings.TrimSpace(cfg.APIVersion) == "" {
		cfg.APIVersion = defaultDockerAPIVersion
	}
	if strings.TrimSpace(cfg.BaseURL) == "" {
		cfg.BaseURL = defaultDockerBaseURL
	}
	if strings.TrimSpace(cfg.RunnerImage) == "" {
		cfg.RunnerImage = DefaultRunnerImage()
	}
	if strings.TrimSpace(cfg.CPULimit) == "" {
		cfg.CPULimit = defaultDockerCPULimit
	}
	if strings.TrimSpace(cfg.MemoryLimit) == "" {
		cfg.MemoryLimit = defaultDockerMemoryLimit
	}
	if cfg.PidsLimit <= 0 {
		cfg.PidsLimit = defaultDockerPidsLimit
	}

	wsEndpoint, err := resolveAndValidateRunnerWSEndpoint(cfg.RunnerWSEndpointURL, cfg.RunnerServerURL)
	if err != nil {
		return nil, err
	}

	memBytes, err := parseDockerMemoryBytes(cfg.MemoryLimit)
	if err != nil {
		return nil, fmt.Errorf("invalid docker memory limit %q: %w", cfg.MemoryLimit, err)
	}
	nanoCPUs, err := parseDockerNanoCPUs(cfg.CPULimit)
	if err != nil {
		return nil, fmt.Errorf("invalid docker cpu limit %q: %w", cfg.CPULimit, err)
	}

	httpClient := cfg.HTTPClient
	pullClient := cfg.HTTPClient
	if httpClient == nil {
		dialer := &net.Dialer{Timeout: dockerDialTimeout}
		socketPath := cfg.SocketPath
		transport := &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", socketPath)
			},
			MaxIdleConns:    16,
			IdleConnTimeout: 30 * time.Second,
		}
		httpClient = &http.Client{
			Transport: transport,
			Timeout:   dockerRequestTimeout,
		}
		pullClient = &http.Client{Transport: transport}
	}

	return &DockerProvisioner{
		cfg:         cfg,
		wsEndpoint:  wsEndpoint,
		memoryBytes: memBytes,
		nanoCPUs:    nanoCPUs,
		client: &dockerHTTPClient{
			baseURL:    strings.TrimRight(cfg.BaseURL, "/"),
			apiVersion: strings.Trim(cfg.APIVersion, "/"),
			httpClient: httpClient,
			pullClient: pullClient,
		},
	}, nil
}

func (p *DockerProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerDocker
}

func (p *DockerProvisioner) EnsureEnvironment(ctx context.Context, env *model.AgentEnvironment, rawToken string) error {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return err
	}
	if _, err := ValidateWorkspaceRoot(env.WorkspaceRoot); err != nil {
		return err
	}

	labels := buildDockerLabels(env, "")
	if err := p.ensureVolume(ctx, names.volume, labels); err != nil {
		return fmt.Errorf("ensure docker volume %s: %w", names.volume, err)
	}

	existing, err := p.inspectContainer(ctx, names.container)
	if err != nil && !isDockerNotFound(err) {
		return fmt.Errorf("inspect docker container %s: %w", names.container, err)
	}

	if existing == nil {
		if err := p.ensureRunnerImage(ctx); err != nil {
			return err
		}
		if err := p.createContainer(ctx, env, names, rawToken, nil); err != nil {
			return fmt.Errorf("create docker container %s: %w", names.container, err)
		}
		if err := p.startContainer(ctx, names.container); err != nil {
			return fmt.Errorf("start docker container %s: %w", names.container, err)
		}
		return nil
	}

	// Container already exists: if a new rawToken was provided (e.g. retry from error),
	// recreate preserving existing user secrets and volume data.
	if rawToken != "" {
		curToken, userSecrets := parseDockerEnvVarsForContainer(existing.Config.Env, existing.Config.Labels)
		if curToken != rawToken {
			if err := p.recreateContainer(ctx, env, names, rawToken, userSecrets, true); err != nil {
				return fmt.Errorf("recreate docker container %s: %w", names.container, err)
			}
			return nil
		}
	}

	return nil
}

// EnsureRunning starts the user's container (0 -> 1), preserving its persistent workspace volume.
// Running containers are left undisturbed so active turns are never interrupted; stopped containers
// are recreated before starting whenever the runner image or provider policy env vars
// (BM_AUTO_UPDATE_PROVIDERS, BM_ANTIGRAVITY_CLI_CHANNEL) have changed.
func (p *DockerProvisioner) EnsureRunning(ctx context.Context, env *model.AgentEnvironment) error {
	return p.ensureRunning(ctx, env, false)
}

func (p *DockerProvisioner) ensureRunning(ctx context.Context, env *model.AgentEnvironment, hardRecreate bool) error {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return err
	}
	unlock := p.lockContainer(names.container)
	defer unlock()

	// A stopped container keeps the image and env it was created with; recreate it (preserving
	// token, user secrets and the volume) so waking applies the currently configured runner image
	// and provider update policy. When hardRecreate is set, recreate even if already running.
	existing, err := p.inspectContainer(ctx, names.container)
	if err != nil && !isDockerNotFound(err) {
		return fmt.Errorf("inspect docker container %s: %w", names.container, err)
	}
	needsRecreate := func(c *dockerContainerInspect) bool {
		return c != nil && (hardRecreate || (!c.State.Running && p.containerNeedsPolicyReconcile(c)))
	}
	if needsRecreate(existing) {
		// Pull first, then read the container again: another server node sharing this Docker
		// host may have rotated its token or secrets during a long pull.
		if err := p.ensureRunnerImage(ctx); err != nil {
			return err
		}
		if existing, err = p.inspectContainer(ctx, names.container); err != nil && !isDockerNotFound(err) {
			return fmt.Errorf("inspect docker container %s: %w", names.container, err)
		}
	}
	if needsRecreate(existing) {
		curToken, userSecrets := parseDockerEnvVarsForContainer(existing.Config.Env, existing.Config.Labels)
		if err := p.recreateContainer(ctx, env, names, curToken, userSecrets, true); err != nil {
			return fmt.Errorf("recreate docker container %s with image %s: %w", names.container, p.cfg.RunnerImage, err)
		}
		return nil
	}
	return p.startContainer(ctx, names.container)
}

func (p *DockerProvisioner) containerNeedsPolicyReconcile(existing *dockerContainerInspect) bool {
	if existing.Config.Image != p.cfg.RunnerImage {
		return true
	}
	if existing.Config.Labels[dockerAdminEnvHashLabel] != resolveRunnerAdminEnv(p.cfg.AdminEnv).hash() {
		return true
	}
	autoUpdate, ok := dockerEnvVarValue(existing.Config.Env, autoUpdateProvidersEnvKey)
	if !ok || autoUpdate != strconv.FormatBool(p.cfg.AutoUpdateProviders) {
		return true
	}
	channel, ok := dockerEnvVarValue(existing.Config.Env, antigravityCliChannelEnvKey)
	if !ok || channel != effectiveAntigravityCliChannel(p.cfg.AntigravityCliChannel) {
		return true
	}
	return false
}

func dockerEnvVarValue(envList []string, key string) (string, bool) {
	prefix := key + "="
	for _, entry := range envList {
		if strings.HasPrefix(entry, prefix) {
			return entry[len(prefix):], true
		}
	}
	return "", false
}

func (p *DockerProvisioner) Wake(ctx context.Context, env *model.AgentEnvironment, opts ...WakeOption) error {
	return p.ensureRunning(ctx, env, resolveWakeOptions(opts).HardRecreate)
}

// Suspend stops the user's container (1 -> 0) without removing the container or its persistent volume.
func (p *DockerProvisioner) Suspend(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return err
	}
	err = p.stopContainer(ctx, names.container)
	if isDockerNotFound(err) {
		return nil
	}
	return err
}

// SyncSecrets updates write-only user secrets injected into the user's runner container,
// recreating the container while preserving BETTERMOST_RUNNER_TOKEN, persistent volume data,
// and the container's current running/suspended state.
func (p *DockerProvisioner) SyncSecrets(ctx context.Context, env *model.AgentEnvironment, set map[string]string, del []string) ([]string, error) {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return nil, err
	}

	adminEnv := resolveRunnerAdminEnv(p.cfg.AdminEnv)
	if err := validateUserSecretChanges(set, del, adminEnv); err != nil {
		return nil, err
	}

	if len(set) > 0 || len(del) > 0 {
		unlock := p.lockContainer(names.container)
		defer unlock()
		// Before reading the token and secrets, so they are current when the container is
		// replaced even if the pull is long.
		if err := p.ensureRunnerImage(ctx); err != nil {
			return nil, err
		}
	}

	existing, err := p.inspectContainer(ctx, names.container)
	if err != nil {
		return nil, fmt.Errorf("inspect docker container %s: %w", names.container, err)
	}

	runnerToken, userSecrets := parseDockerEnvVarsForContainer(existing.Config.Env, existing.Config.Labels)

	// Read-only key listing when neither setting nor deleting secrets.
	if len(set) == 0 && len(del) == 0 {
		return sortedUserSecretKeys(userSecrets), nil
	}

	for _, k := range del {
		delete(userSecrets, k)
	}
	for k, v := range set {
		userSecrets[k] = v
	}

	if err := p.recreateContainer(ctx, env, names, runnerToken, userSecrets, existing.State.Running); err != nil {
		return nil, fmt.Errorf("recreate docker container %s for secret sync: %w", names.container, err)
	}

	return sortedUserSecretKeys(userSecrets), nil
}

// RotateRunnerToken replaces BETTERMOST_RUNNER_TOKEN in the user's container while preserving
// all user secrets, persistent volume data, and current running/suspended state.
func (p *DockerProvisioner) RotateRunnerToken(ctx context.Context, env *model.AgentEnvironment, rawToken string) (bool, error) {
	return p.RotateRunnerTokenIfCurrent(ctx, env, rawToken, nil)
}

func (p *DockerProvisioner) RotateRunnerTokenIfCurrent(
	ctx context.Context,
	env *model.AgentEnvironment,
	rawToken string,
	stillCurrent func() (bool, error),
) (bool, error) {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(rawToken) == "" {
		return false, store.NewErrInvalidInput("AgentEnvironment", "runner_token", "empty")
	}
	// Pull first: a failed pull must leave the old container in place, and a long pull must not
	// sit between the stillCurrent check and the replacement (another node may rotate meanwhile).
	if err := p.ensureRunnerImage(ctx); err != nil {
		return false, err
	}

	if stillCurrent != nil {
		current, curErr := stillCurrent()
		if curErr != nil {
			return false, curErr
		}
		if !current {
			return false, store.NewErrConflict("AgentEnvironment", nil, "concurrent_token_rotation")
		}
	}

	existing, err := p.inspectContainer(ctx, names.container)
	if err != nil {
		return false, fmt.Errorf("inspect docker container %s: %w", names.container, err)
	}
	_, userSecrets := parseDockerEnvVarsForContainer(existing.Config.Env, existing.Config.Labels)
	wasRunning := existing.State.Running

	if wasRunning {
		if stopErr := p.stopContainer(ctx, names.container); stopErr != nil && !isDockerNotFound(stopErr) {
			return false, fmt.Errorf("stop docker container %s for token rotation: %w", names.container, stopErr)
		}
	}
	if rmErr := p.removeContainer(ctx, names.container); rmErr != nil && !isDockerNotFound(rmErr) {
		return false, fmt.Errorf("remove docker container %s for token rotation: %w", names.container, rmErr)
	}
	if createErr := p.createContainer(ctx, env, names, rawToken, userSecrets); createErr != nil {
		return true, fmt.Errorf("recreate docker container %s with rotated token: %w", names.container, createErr)
	}
	if wasRunning {
		if startErr := p.startContainer(ctx, names.container); startErr != nil {
			return true, fmt.Errorf("start docker container %s after token rotation: %w", names.container, startErr)
		}
	}
	return true, nil
}

// Destroy removes the user's container, any retained replacement backup container, and the persistent workspace volume.
func (p *DockerProvisioner) Destroy(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveDockerResourceNames(env)
	if err != nil {
		return err
	}
	unlock := p.lockContainer(names.container)
	defer unlock()

	var errs []error
	if err := p.removeContainer(ctx, names.container); err != nil && !isDockerNotFound(err) {
		errs = append(errs, fmt.Errorf("remove docker container %s: %w", names.container, err))
	}
	backupName := dockerBackupContainerName(names.container)
	if err := p.removeContainer(ctx, backupName); err != nil && !isDockerNotFound(err) {
		errs = append(errs, fmt.Errorf("remove docker backup container %s: %w", backupName, err))
	}
	if err := p.removeVolume(ctx, names.volume); err != nil && !isDockerNotFound(err) {
		errs = append(errs, fmt.Errorf("remove docker volume %s: %w", names.volume, err))
	}
	return errors.Join(errs...)
}

var _ EnvironmentProvisioner = (*DockerProvisioner)(nil)

// --- Internal Docker Engine helpers ---

type dockerResourceNames struct {
	container string
	volume    string
}

func resolveDockerResourceNames(env *model.AgentEnvironment) (dockerResourceNames, error) {
	if env == nil || strings.TrimSpace(env.Id) == "" {
		return dockerResourceNames{}, store.NewErrInvalidInput("AgentEnvironment", "Id", "")
	}
	userID := strings.ToLower(strings.TrimSpace(env.OwnerUserId))
	if userID == "" || !dockerSafeIDRegexp.MatchString(userID) {
		return dockerResourceNames{}, fmt.Errorf("%w: invalid owner_user_id %q", ErrInvalidDockerResourceName, env.OwnerUserId)
	}
	name := dockerResourceNamePrefix + userID
	return dockerResourceNames{
		container: name,
		volume:    name,
	}, nil
}

func buildDockerLabels(env *model.AgentEnvironment, secretsHash string) map[string]string {
	labels := map[string]string{
		dockerAppNameLabel:       k8sRunnerAppLabel,
		dockerManagedByLabel:     k8sManagedByLabel,
		dockerEnvironmentIDLabel: env.Id,
		dockerOwnerUserIDLabel:   env.OwnerUserId,
	}
	if secretsHash != "" {
		labels[dockerSecretsHashLabel] = secretsHash
	}
	return labels
}

// buildContainerEnv returns the container env and the secrets hash. A user secret whose key is
// in the admin's shared env is stored under dockerShadowedSecretEnvPrefix, so the shared value
// wins without losing the user's value.
func (p *DockerProvisioner) buildContainerEnv(env *model.AgentEnvironment, rawToken string, userSecrets map[string]string, adminEnv RunnerAdminEnv) ([]string, string) {
	stateDir := path.Join(k8sWorkspaceMountPath, ".bettermost-runner")
	codexHome := path.Join(k8sWorkspaceMountPath, ".codex")
	claudeConfigDir := path.Join(k8sWorkspaceMountPath, ".claude")
	opencodeHome := path.Join(k8sWorkspaceMountPath, ".opencode")

	envList := []string{
		"BETTERMOST_WSS_URL=" + p.wsEndpoint,
		"BETTERMOST_ENVIRONMENT_ID=" + env.Id,
		"BETTERMOST_WORKSPACE_ROOT=" + k8sWorkspaceMountPath,
		"HARNESS_STATE_DIR=" + stateDir,
		antigravityCliChannelEnvKey + "=" + effectiveAntigravityCliChannel(p.cfg.AntigravityCliChannel),
		backgroundCompactionEnabledEnvKey + "=" + effectiveBackgroundCompactionEnvValue(p.cfg.BackgroundCompactionEnabled),
		autoUpdateProvidersEnvKey + "=" + strconv.FormatBool(p.cfg.AutoUpdateProviders),
		"CODEX_HOME=" + codexHome,
		"CLAUDE_CONFIG_DIR=" + claudeConfigDir,
		"OPENCODE_HOME=" + opencodeHome,
	}

	hashInput := make(map[string]string, len(userSecrets)+1)
	if rawToken != "" {
		envList = append(envList, dockerRunnerTokenEnvKey+"="+rawToken)
		hashInput[dockerRunnerTokenEnvKey] = rawToken
	}

	userKeys := sortedUserSecretKeys(userSecrets)
	for _, k := range userKeys {
		v := userSecrets[k]
		envKey := k
		if adminEnv.IsSharedKey(k) {
			envKey = dockerShadowedSecretEnvPrefix + k
		}
		envList = append(envList, envKey+"="+v)
		hashInput[envKey] = v
	}
	for _, pair := range adminEnv.envPairs() {
		envList = append(envList, pair[0]+"="+pair[1])
	}

	return envList, computeSecretsHash(hashInput)
}

func parseDockerEnvVarsForContainer(envList []string, labels map[string]string) (runnerToken string, userSecrets map[string]string) {
	runnerToken, allParsed := parseDockerEnvVars(envList)
	rawKeys, hasLabel := labels[dockerSecretKeysLabel]
	if !hasLabel {
		return runnerToken, allParsed
	}
	shadowed := make(map[string]string)
	for _, entry := range envList {
		if k, v, ok := strings.Cut(entry, "="); ok && strings.HasPrefix(k, dockerShadowedSecretEnvPrefix) {
			shadowed[strings.TrimPrefix(k, dockerShadowedSecretEnvPrefix)] = v
		}
	}
	userSecrets = make(map[string]string)
	if strings.TrimSpace(rawKeys) == "" {
		return runnerToken, userSecrets
	}
	for _, k := range strings.Split(rawKeys, ",") {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		if v, ok := shadowed[k]; ok {
			userSecrets[k] = v
		} else if v, ok := allParsed[k]; ok {
			userSecrets[k] = v
		}
	}
	return runnerToken, userSecrets
}

func parseDockerEnvVars(envList []string) (runnerToken string, userSecrets map[string]string) {
	userSecrets = make(map[string]string)
	for _, entry := range envList {
		k, v, ok := strings.Cut(entry, "=")
		if !ok || k == "" {
			continue
		}
		if k == dockerRunnerTokenEnvKey {
			runnerToken = v
			continue
		}
		if isReservedSecretKey(k) {
			continue
		}
		if validateSecretKey(k) == nil {
			userSecrets[k] = v
		}
	}
	return runnerToken, userSecrets
}

func (p *DockerProvisioner) ensureVolume(ctx context.Context, name string, labels map[string]string) error {
	req := dockerVolumeCreateRequest{
		Name:   name,
		Labels: labels,
	}
	return p.client.doJSON(ctx, http.MethodPost, "/volumes/create", req, nil)
}

func (p *DockerProvisioner) inspectContainer(ctx context.Context, name string) (*dockerContainerInspect, error) {
	var resp dockerContainerInspect
	err := p.client.doJSON(ctx, http.MethodGet, fmt.Sprintf("/containers/%s/json", url.PathEscape(name)), nil, &resp)
	if err != nil {
		return nil, err
	}
	return &resp, nil
}

// ensureRunnerImage pulls the runner image when the Docker host does not have it. The default
// image follows the server release, so an upgraded server asks for a tag the host never pulled.
func (p *DockerProvisioner) ensureRunnerImage(ctx context.Context) error {
	image := p.cfg.RunnerImage
	err := p.client.doJSON(ctx, http.MethodGet, "/images/"+image+"/json", nil, nil)
	if err == nil {
		return nil
	}
	if !isDockerNotFound(err) {
		return fmt.Errorf("inspect runner image %s: %w", image, err)
	}
	if p.cfg.Logger != nil {
		p.cfg.Logger.Info("Pulling agent runner image", mlog.String("image", image))
	}
	pullCtx, cancel := context.WithTimeout(ctx, dockerPullTimeout)
	defer cancel()
	if err := p.client.pullImage(pullCtx, image); err != nil {
		return fmt.Errorf("pull runner image %s: %w", image, err)
	}
	return nil
}

// createContainer expects the runner image on the host: callers run ensureRunnerImage first,
// before they stop or remove anything.
func (p *DockerProvisioner) createContainer(ctx context.Context, env *model.AgentEnvironment, names dockerResourceNames, rawToken string, userSecrets map[string]string) error {
	adminEnv := resolveRunnerAdminEnv(p.cfg.AdminEnv)
	envVars, secretsHash := p.buildContainerEnv(env, rawToken, userSecrets, adminEnv)
	labels := buildDockerLabels(env, secretsHash)
	labels[dockerSecretKeysLabel] = strings.Join(sortedUserSecretKeys(userSecrets), ",")
	if h := adminEnv.hash(); h != "" {
		labels[dockerAdminEnvHashLabel] = h
	}

	pidsLimit := p.cfg.PidsLimit
	req := dockerContainerCreateRequest{
		Image:  p.cfg.RunnerImage,
		User:   dockerRunnerUserSpec,
		Env:    envVars,
		Labels: labels,
		HostConfig: dockerHostConfig{
			Binds:       []string{names.volume + ":" + k8sWorkspaceMountPath},
			CapDrop:     []string{"ALL"},
			SecurityOpt: []string{"no-new-privileges:true"},
			Memory:      p.memoryBytes,
			NanoCPUs:    p.nanoCPUs,
			PidsLimit:   &pidsLimit,
			NetworkMode: p.cfg.Network,
			RestartPolicy: dockerRestartPolicy{
				Name: "unless-stopped",
			},
		},
	}

	createPath := fmt.Sprintf("/containers/create?name=%s", url.QueryEscape(names.container))
	return p.client.doJSON(ctx, http.MethodPost, createPath, req, nil)
}

func (p *DockerProvisioner) startContainer(ctx context.Context, name string) error {
	err := p.client.doJSON(ctx, http.MethodPost, fmt.Sprintf("/containers/%s/start", url.PathEscape(name)), nil, nil)
	if isDockerNotModified(err) {
		return nil
	}
	return err
}

func (p *DockerProvisioner) stopContainer(ctx context.Context, name string) error {
	stopPath := fmt.Sprintf("/containers/%s/stop?t=%d", url.PathEscape(name), dockerStopTimeoutSecs)
	err := p.client.doJSON(ctx, http.MethodPost, stopPath, nil, nil)
	if isDockerNotModified(err) {
		return nil
	}
	return err
}

func (p *DockerProvisioner) renameContainer(ctx context.Context, oldName, newName string) error {
	return p.client.doJSON(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/containers/%s/rename?name=%s", url.PathEscape(oldName), url.QueryEscape(newName)),
		nil,
		nil,
	)
}

func (p *DockerProvisioner) removeContainer(ctx context.Context, name string) error {
	return p.client.doJSON(ctx, http.MethodDelete, fmt.Sprintf("/containers/%s?force=true", url.PathEscape(name)), nil, nil)
}

func (p *DockerProvisioner) removeVolume(ctx context.Context, name string) error {
	return p.client.doJSON(ctx, http.MethodDelete, fmt.Sprintf("/volumes/%s?force=true", url.PathEscape(name)), nil, nil)
}

func dockerBackupContainerName(containerName string) string {
	return containerName + "-old"
}

func (p *DockerProvisioner) recreateContainer(
	ctx context.Context,
	env *model.AgentEnvironment,
	names dockerResourceNames,
	rawToken string,
	userSecrets map[string]string,
	startAfter bool,
) error {
	// Pull before stopping the old container, so a missing image leaves it untouched.
	if err := p.ensureRunnerImage(ctx); err != nil {
		return err
	}
	if err := p.stopContainer(ctx, names.container); err != nil && !isDockerNotFound(err) {
		return err
	}

	// Retain the old container under a deterministic backup name until the replacement is created
	// so a failed create never leaves the workspace without a container, and any leftover backup
	// from a transient delete failure stays discoverable for later recreates or Destroy.
	backupName := dockerBackupContainerName(names.container)
	if err := p.removeContainer(ctx, backupName); err != nil && !isDockerNotFound(err) {
		return fmt.Errorf("remove stale backup container %s: %w", backupName, err)
	}
	renamed := true
	if err := p.renameContainer(ctx, names.container, backupName); err != nil {
		if !isDockerNotFound(err) {
			return err
		}
		renamed = false
	}

	if err := p.createContainer(ctx, env, names, rawToken, userSecrets); err != nil {
		if renamed {
			restoreCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			if restoreErr := p.renameContainer(restoreCtx, backupName, names.container); restoreErr != nil && p.cfg.Logger != nil {
				p.cfg.Logger.Warn("Failed to restore previous docker container name after create failure",
					mlog.String("backup", backupName),
					mlog.String("container", names.container),
					mlog.Err(restoreErr),
				)
			}
		}
		return err
	}

	if renamed {
		if err := p.removeContainer(ctx, backupName); err != nil && !isDockerNotFound(err) && p.cfg.Logger != nil {
			p.cfg.Logger.Warn("Failed to remove replaced docker container backup",
				mlog.String("backup", backupName),
				mlog.Err(err),
			)
		}
	}

	if startAfter {
		return p.startContainer(ctx, names.container)
	}
	return nil
}

// --- Resource limit parsers ---

func parseDockerMemoryBytes(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, errors.New("empty memory limit")
	}

	type unit struct {
		suffix string
		mult   int64
	}
	units := []unit{
		{"Ti", 1 << 40},
		{"Gi", 1 << 30},
		{"Mi", 1 << 20},
		{"Ki", 1 << 10},
		{"TB", 1_000_000_000_000},
		{"GB", 1_000_000_000},
		{"MB", 1_000_000},
		{"KB", 1_000},
		{"T", 1_000_000_000_000},
		{"G", 1_000_000_000},
		{"M", 1_000_000},
		{"K", 1_000},
		{"B", 1},
	}

	multiplier := int64(1)
	numPart := s
	for _, u := range units {
		if strings.HasSuffix(s, u.suffix) {
			multiplier = u.mult
			numPart = strings.TrimSpace(strings.TrimSuffix(s, u.suffix))
			break
		}
	}

	val, err := strconv.ParseInt(numPart, 10, 64)
	if err != nil || val <= 0 {
		return 0, fmt.Errorf("invalid memory quantity %q", raw)
	}
	if val > math.MaxInt64/multiplier {
		return 0, fmt.Errorf("memory quantity overflow %q", raw)
	}
	return val * multiplier, nil
}

func parseDockerNanoCPUs(raw string) (int64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, errors.New("empty cpu limit")
	}
	if strings.HasSuffix(s, "m") {
		numPart := strings.TrimSpace(strings.TrimSuffix(s, "m"))
		milli, err := strconv.ParseInt(numPart, 10, 64)
		if err != nil || milli <= 0 {
			return 0, fmt.Errorf("invalid millicore cpu quantity %q", raw)
		}
		if milli > math.MaxInt64/1_000_000 {
			return 0, fmt.Errorf("cpu quantity overflow %q", raw)
		}
		return milli * 1_000_000, nil
	}
	cores, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(cores) || math.IsInf(cores, 0) || cores <= 0 {
		return 0, fmt.Errorf("invalid cpu quantity %q", raw)
	}
	nano := cores * 1e9
	if nano > float64(math.MaxInt64) {
		return 0, fmt.Errorf("cpu quantity overflow %q", raw)
	}
	return int64(math.Round(nano)), nil
}

// --- Docker Engine REST types & HTTP client ---

type dockerVolumeCreateRequest struct {
	Name   string            `json:"Name"`
	Labels map[string]string `json:"Labels,omitempty"`
}

type dockerRestartPolicy struct {
	Name string `json:"Name"`
}

type dockerHostConfig struct {
	Binds         []string            `json:"Binds,omitempty"`
	CapDrop       []string            `json:"CapDrop,omitempty"`
	SecurityOpt   []string            `json:"SecurityOpt,omitempty"`
	Memory        int64               `json:"Memory,omitempty"`
	NanoCPUs      int64               `json:"NanoCpus,omitempty"`
	PidsLimit     *int64              `json:"PidsLimit,omitempty"`
	NetworkMode   string              `json:"NetworkMode,omitempty"`
	RestartPolicy dockerRestartPolicy `json:"RestartPolicy"`
}

type dockerContainerCreateRequest struct {
	Image      string            `json:"Image"`
	User       string            `json:"User"`
	Env        []string          `json:"Env,omitempty"`
	Labels     map[string]string `json:"Labels,omitempty"`
	HostConfig dockerHostConfig  `json:"HostConfig"`
}

type dockerContainerInspect struct {
	Id    string `json:"Id"`
	Name  string `json:"Name"`
	State struct {
		Status  string `json:"Status"`
		Running bool   `json:"Running"`
	} `json:"State"`
	Config struct {
		Image  string            `json:"Image"`
		User   string            `json:"User"`
		Env    []string          `json:"Env"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
}

type dockerAPIError struct {
	StatusCode int
	Message    string
}

func (e *dockerAPIError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("docker api error (%d): %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("docker api error (%d)", e.StatusCode)
}

func isDockerNotFound(err error) bool {
	var apiErr *dockerAPIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

func isDockerNotModified(err error) bool {
	var apiErr *dockerAPIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotModified
}

type dockerHTTPClient struct {
	baseURL    string
	apiVersion string
	httpClient *http.Client
	// pullClient has no overall timeout; pullImage bounds it with its context.
	pullClient *http.Client
}

// pullImage runs POST /images/create and reads its progress stream to the end: Docker reports a
// failed pull (unknown tag, auth, network) as an {"error": ...} message in a 200 response.
func (c *dockerHTTPClient) pullImage(ctx context.Context, image string) error {
	client := c.pullClient
	if client == nil {
		client = c.httpClient
	}
	query := url.Values{"fromImage": {image}}
	if !imageRefHasTagOrDigest(image) {
		// Without a tag Docker pulls every tag of the repository.
		query.Set("tag", "latest")
	}
	fullURL := c.baseURL + "/" + c.apiVersion + "/images/create?" + query.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, fullURL, nil)
	if err != nil {
		return fmt.Errorf("build docker request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, dockerMaxErrorBodyBytes))
		msg := strings.TrimSpace(string(rawErr))
		var errPayload struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(rawErr, &errPayload) == nil && errPayload.Message != "" {
			msg = errPayload.Message
		}
		return &dockerAPIError{StatusCode: resp.StatusCode, Message: msg}
	}
	dec := json.NewDecoder(resp.Body)
	for {
		var msg struct {
			Error string `json:"error"`
		}
		if err := dec.Decode(&msg); err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return fmt.Errorf("read docker pull progress: %w", err)
		}
		if msg.Error != "" {
			return errors.New(msg.Error)
		}
	}
}

func (c *dockerHTTPClient) doJSON(ctx context.Context, method, reqPath string, reqBody any, respOut any) error {
	var bodyReader io.Reader
	if reqBody != nil {
		encoded, err := json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("marshal docker request: %w", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}

	fullURL := c.baseURL + "/" + c.apiVersion + reqPath
	req, err := http.NewRequestWithContext(ctx, method, fullURL, bodyReader)
	if err != nil {
		return fmt.Errorf("build docker request: %w", err)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotModified {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, dockerMaxErrorBodyBytes))
		return &dockerAPIError{StatusCode: resp.StatusCode}
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, dockerMaxErrorBodyBytes))
		msg := strings.TrimSpace(string(rawErr))
		var errPayload struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(rawErr, &errPayload) == nil && errPayload.Message != "" {
			msg = errPayload.Message
		}
		return &dockerAPIError{StatusCode: resp.StatusCode, Message: msg}
	}

	if respOut != nil && resp.StatusCode != http.StatusNoContent {
		if err := json.NewDecoder(resp.Body).Decode(respOut); err != nil && !errors.Is(err, io.EOF) {
			return fmt.Errorf("decode docker response: %w", err)
		}
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, dockerMaxErrorBodyBytes))
	}
	return nil
}

const (
	antigravityCliChannelEnvKey       = "BM_ANTIGRAVITY_CLI_CHANNEL"
	backgroundCompactionEnabledEnvKey = "BM_BACKGROUND_COMPACTION_ENABLED"
	autoUpdateProvidersEnvKey         = "BM_AUTO_UPDATE_PROVIDERS"
)

func effectiveBackgroundCompactionEnvValue(enabled bool) string {
	if enabled {
		return "true"
	}
	return "false"
}

// effectiveAntigravityCliChannel normalizes the configured channel: anything other than "latest" is "pinned".
func effectiveAntigravityCliChannel(v string) string {
	if strings.TrimSpace(v) == model.AntigravityCliChannelLatest {
		return model.AntigravityCliChannelLatest
	}
	return model.AntigravityCliChannelPinned
}

// imageRefHasTagOrDigest reports whether an image reference names a tag or digest. A colon
// before the last "/" is a registry port, not a tag.
func imageRefHasTagOrDigest(image string) bool {
	if strings.Contains(image, "@") {
		return true
	}
	return strings.Contains(image[strings.LastIndex(image, "/")+1:], ":")
}
