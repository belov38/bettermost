// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/goccy/go-yaml"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/mlog"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

const (
	defaultK8sTokenFilePath = "/var/run/secrets/kubernetes.io/serviceaccount/token"
	defaultK8sCAFilePath    = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
	defaultK8sTokenCacheTTL = time.Minute

	defaultK8sNamespace       = "bettermost-runners"
	defaultK8sRunnerImage     = "ghcr.io/bettermost/bettermost-runner:latest"
	defaultK8sImagePullPolicy = "IfNotPresent"
	defaultK8sWorkspaceSizeGi = 20
	defaultK8sCPURequest      = "500m"
	defaultK8sCPULimit        = "2000m"
	defaultK8sMemoryRequest   = "1Gi"
	defaultK8sMemoryLimit     = "4Gi"

	k8sWorkspaceMountPath     = "/workspace"
	k8sRunnerAppLabel         = "bettermost-agent-runner"
	k8sManagedByLabel         = "bettermost"
	k8sSecretsHashAnnotation  = "bettermost.io/secrets-hash"
	k8sTemplateHashAnnotation = "bettermost.io/template-hash"
	k8sRecreatedAtAnnotation  = "bettermost.io/recreated-at"

	k8sMaxErrorBodyBytes    = 4096
	k8sMaxSecretKeyLen      = 128
	k8sSecretRetryAttempts  = 5
	k8sRunnerUID            = int64(1000)
	k8sRunnerGID            = int64(1000)
	k8sTerminationGraceSecs = int64(30)
	k8sRunnerWSPath         = "/api/v4/harness/runner/ws"
)

var (
	// ErrInvalidSecretKey is returned when a secret key is not a valid POSIX environment variable name.
	ErrInvalidSecretKey = errors.New("invalid secret key name")
	// ErrReservedSecretKey is returned when a caller attempts to set or delete a system-managed or security-sensitive key.
	ErrReservedSecretKey = errors.New("cannot modify reserved system secret key")
	// ErrInvalidK8sResourceName is returned when an explicit Kubernetes resource name violates RFC 1123.
	ErrInvalidK8sResourceName = errors.New("invalid Kubernetes RFC 1123 resource name")
	// ErrInvalidWorkspaceRoot is returned when WorkspaceRoot escapes the /workspace PVC mount.
	ErrInvalidWorkspaceRoot = errors.New("workspace root must be within /workspace")
	// ErrK8sProvisionerUnavailable is returned by UnavailableK8sProvisioner when K8s mode is enabled
	// in configuration but the Kubernetes client could not be initialized (fail-closed).
	ErrK8sProvisionerUnavailable = errors.New("kubernetes agent provisioner is unavailable")
)

var (
	rfc1123LabelRegexp = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	posixEnvKeyRegexp  = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
	k8sReasonRegexp    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// reservedSecretKeyPrefixes blocks users from injecting or overriding runner control-plane,
// security, runtime, binary-path, or Kubernetes-injected environment variables via envFrom.
var reservedSecretKeyPrefixes = []string{
	"BETTERMOST_",
	"HARNESS_",
	"BM_",
	"POD_",
	"KUBERNETES_",
	"NODE_",
	"LD_",
	"XDG_",
	"CODEX_BINARY",
	"CODEX_LAUNCH",
	"CODEX_HOME",
	"CLAUDE_BIN",
	"CLAUDE_CONFIG_DIR",
	"OPENCODE_BIN",
	"OPENCODE_SERVER_",
	"OPENCODE_START_",
	"OPENCODE_HOME",
}

// reservedSecretKeys lists exact system/runtime environment variables forbidden in user secrets.
var reservedSecretKeys = map[string]struct{}{
	"WORKSPACE_ROOT": {},
	"PATH":           {},
	"HOME":           {},
	"SHELL":          {},
	"USER":           {},
	"UID":            {},
	"GID":            {},
	"TMPDIR":         {},
	"HTTP_PROXY":     {},
	"HTTPS_PROXY":    {},
	"ALL_PROXY":      {},
	"NO_PROXY":       {},
	"SSL_CERT_FILE":  {},
	"SSL_CERT_DIR":   {},
}

// UnavailableK8sProvisioner is a fail-closed EnvironmentProvisioner returned when
// HarnessSettings.K8s.Enable is true but K8s client initialization fails.
// It preserves Kind() == "k8s" and rejects every lifecycle call instead of silently
// falling back to external/BYO no-ops.
type UnavailableK8sProvisioner struct {
	reason error
}

func NewUnavailableK8sProvisioner(reason error) *UnavailableK8sProvisioner {
	return &UnavailableK8sProvisioner{reason: reason}
}

func (p *UnavailableK8sProvisioner) err() error {
	if p.reason != nil {
		return fmt.Errorf("%w: %v", ErrK8sProvisionerUnavailable, p.reason)
	}
	return ErrK8sProvisionerUnavailable
}

func (p *UnavailableK8sProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerK8s
}

func (p *UnavailableK8sProvisioner) EnsureEnvironment(_ context.Context, _ *model.AgentEnvironment, _ string) error {
	return p.err()
}

func (p *UnavailableK8sProvisioner) Wake(_ context.Context, _ *model.AgentEnvironment, _ ...WakeOption) error {
	return p.err()
}

func (p *UnavailableK8sProvisioner) Suspend(_ context.Context, _ *model.AgentEnvironment) error {
	return p.err()
}

func (p *UnavailableK8sProvisioner) SyncSecrets(_ context.Context, _ *model.AgentEnvironment, _ map[string]string, _ []string) ([]string, error) {
	return nil, p.err()
}

func (p *UnavailableK8sProvisioner) Destroy(_ context.Context, _ *model.AgentEnvironment) error {
	return p.err()
}

func (p *UnavailableK8sProvisioner) RotateRunnerToken(_ context.Context, _ *model.AgentEnvironment, _ string) (bool, error) {
	return false, p.err()
}

var _ EnvironmentProvisioner = (*UnavailableK8sProvisioner)(nil)

// K8sProvisionerConfig configures the Kubernetes / k3s environment provisioner.
type K8sProvisionerConfig struct {
	// Explicit API server settings (for tests or direct cluster endpoints).
	APIServerURL   string
	BearerToken    string
	CAData         []byte
	ClientCertData []byte
	ClientKeyData  []byte
	HTTPClient     *http.Client

	// KubeconfigPath points to a standard YAML/JSON kubeconfig file (e.g. /etc/rancher/k3s/k3s.yaml).
	// Used when APIServerURL is empty; if both are empty, in-cluster config is loaded.
	KubeconfigPath string

	// In-cluster ServiceAccount paths & token cache TTL (defaults to standard K8s paths).
	TokenFilePath string
	CAFilePath    string
	TokenCacheTTL time.Duration

	// Workload settings.
	Namespace        string
	RunnerImage      string
	ImagePullPolicy  string
	ImagePullSecret  string
	RuntimeClassName string
	StorageClassName string
	WorkspaceSizeGi  int
	CPURequest       string
	CPULimit         string
	MemoryRequest    string
	MemoryLimit      string

	// RunnerServerURL is the Bettermost base URL (e.g. ServiceSettings.SiteURL).
	// RunnerWSEndpointURL is the optional explicit WSS endpoint (HarnessSettings.RunnerWSEndpointURL).
	RunnerServerURL     string
	RunnerWSEndpointURL string

	// AntigravityCliChannel is "pinned" (default) or "latest"; exported to the runner as BM_ANTIGRAVITY_CLI_CHANNEL.
	AntigravityCliChannel string
	// BackgroundCompactionEnabled is exported to the runner as BM_BACKGROUND_COMPACTION_ENABLED.
	BackgroundCompactionEnabled bool
	// AutoUpdateProviders enables opt-in 24h-soaked automatic CLI updates inside runners as BM_AUTO_UPDATE_PROVIDERS.
	AutoUpdateProviders bool

	// ExtraReadOnlyMounts are optional read-only ConfigMap or PVC volumes mounted into every runner pod.
	ExtraReadOnlyMounts []model.HarnessK8sReadOnlyMount
	// ExtraPATH is an optional colon-separated list of clean absolute read-only directories
	// exported to the runner as BETTERMOST_EXTRA_PATH and appended to PATH for harness child processes.
	ExtraPATH string

	Logger mlog.LoggerIFace
}

// K8sProvisionerConfigFromModel builds a K8sProvisionerConfig from model.HarnessSettings and SiteURL.
func K8sProvisionerConfigFromModel(harness model.HarnessSettings, siteURL string, logger mlog.LoggerIFace) K8sProvisionerConfig {
	cfg := K8sProvisionerConfig{
		Namespace:                   defaultK8sNamespace,
		RunnerImage:                 defaultK8sRunnerImage,
		ImagePullPolicy:             defaultK8sImagePullPolicy,
		WorkspaceSizeGi:             defaultK8sWorkspaceSizeGi,
		CPURequest:                  defaultK8sCPURequest,
		CPULimit:                    defaultK8sCPULimit,
		MemoryRequest:               defaultK8sMemoryRequest,
		MemoryLimit:                 defaultK8sMemoryLimit,
		RunnerServerURL:             strings.TrimSpace(siteURL),
		RunnerWSEndpointURL:         strings.TrimSpace(model.SafeDereference(harness.RunnerWSEndpointURL)),
		AntigravityCliChannel:       effectiveAntigravityCliChannel(model.SafeDereference(harness.AntigravityCliChannel)),
		BackgroundCompactionEnabled: model.SafeDereference(harness.EnableBackgroundCompaction),
		AutoUpdateProviders:         model.SafeDereference(harness.AutoUpdateProviders),
		Logger:                      logger,
	}
	if harness.K8s != nil {
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.Namespace)); v != "" {
			cfg.Namespace = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.RunnerImage)); v != "" {
			cfg.RunnerImage = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.ImagePullPolicy)); v != "" {
			cfg.ImagePullPolicy = v
		}
		cfg.ImagePullSecret = strings.TrimSpace(model.SafeDereference(harness.K8s.ImagePullSecret))
		cfg.RuntimeClassName = strings.TrimSpace(model.SafeDereference(harness.K8s.RuntimeClassName))
		cfg.StorageClassName = strings.TrimSpace(model.SafeDereference(harness.K8s.StorageClassName))
		cfg.KubeconfigPath = strings.TrimSpace(model.SafeDereference(harness.K8s.KubeconfigPath))
		if v := model.SafeDereference(harness.K8s.WorkspaceSizeGi); v > 0 {
			cfg.WorkspaceSizeGi = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.CPURequest)); v != "" {
			cfg.CPURequest = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.CPULimit)); v != "" {
			cfg.CPULimit = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.MemoryRequest)); v != "" {
			cfg.MemoryRequest = v
		}
		if v := strings.TrimSpace(model.SafeDereference(harness.K8s.MemoryLimit)); v != "" {
			cfg.MemoryLimit = v
		}
		if len(harness.K8s.ExtraReadOnlyMounts) > 0 {
			cfg.ExtraReadOnlyMounts = make([]model.HarnessK8sReadOnlyMount, len(harness.K8s.ExtraReadOnlyMounts))
			for i, m := range harness.K8s.ExtraReadOnlyMounts {
				copied := m
				if len(m.Items) > 0 {
					copied.Items = make([]model.HarnessK8sConfigMapKeyToPath, len(m.Items))
					copy(copied.Items, m.Items)
				}
				cfg.ExtraReadOnlyMounts[i] = copied
			}
		}
		cfg.ExtraPATH = strings.TrimSpace(model.SafeDereference(harness.K8s.ExtraPATH))
	}
	return cfg
}

// K8sProvisioner manages per-employee StatefulSet (0 <-> 1) + PVC + Secret resources via the
// Kubernetes REST API without k8s.io/client-go.
type K8sProvisioner struct {
	cfg        K8sProvisionerConfig
	wsEndpoint string
	client     *k8sRESTClient
}

// NewK8sProvisioner initializes a Kubernetes / k3s provisioner from explicit, kubeconfig, or in-cluster config.
func NewK8sProvisioner(cfg K8sProvisionerConfig) (*K8sProvisioner, error) {
	if cfg.Namespace == "" {
		cfg.Namespace = defaultK8sNamespace
	}
	if !isValidRFC1123Label(cfg.Namespace) {
		return nil, fmt.Errorf("%w: namespace %q", ErrInvalidK8sResourceName, cfg.Namespace)
	}
	if cfg.RunnerImage == "" {
		cfg.RunnerImage = defaultK8sRunnerImage
	}
	if cfg.ImagePullPolicy == "" {
		cfg.ImagePullPolicy = defaultK8sImagePullPolicy
	}
	if cfg.WorkspaceSizeGi <= 0 {
		cfg.WorkspaceSizeGi = defaultK8sWorkspaceSizeGi
	}
	if cfg.CPURequest == "" {
		cfg.CPURequest = defaultK8sCPURequest
	}
	if cfg.CPULimit == "" {
		cfg.CPULimit = defaultK8sCPULimit
	}
	if cfg.MemoryRequest == "" {
		cfg.MemoryRequest = defaultK8sMemoryRequest
	}
	if cfg.MemoryLimit == "" {
		cfg.MemoryLimit = defaultK8sMemoryLimit
	}
	if cfg.TokenCacheTTL <= 0 {
		cfg.TokenCacheTTL = defaultK8sTokenCacheTTL
	}

	wsEndpoint, err := resolveAndValidateRunnerWSEndpoint(cfg.RunnerWSEndpointURL, cfg.RunnerServerURL)
	if err != nil {
		return nil, err
	}

	normalizedMounts, err := model.ValidateHarnessK8sReadOnlyMounts(cfg.ExtraReadOnlyMounts)
	if err != nil {
		return nil, err
	}
	cfg.ExtraReadOnlyMounts = normalizedMounts

	normalizedExtraPATH, err := model.ValidateHarnessK8sExtraPATH(cfg.ExtraPATH)
	if err != nil {
		return nil, err
	}
	cfg.ExtraPATH = normalizedExtraPATH

	restClient, err := newK8sRESTClient(cfg)
	if err != nil {
		return nil, err
	}

	return &K8sProvisioner{
		cfg:        cfg,
		wsEndpoint: wsEndpoint,
		client:     restClient,
	}, nil
}

func (p *K8sProvisioner) Kind() model.AgentProvisionerKind {
	return model.AgentProvisionerK8s
}

func (p *K8sProvisioner) EnsureEnvironment(ctx context.Context, env *model.AgentEnvironment, rawToken string) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}
	if _, err := ValidateWorkspaceRoot(env.WorkspaceRoot); err != nil {
		return err
	}

	labels := buildResourceLabels(env)

	secretsHash, err := p.ensureSecret(ctx, names.secret, labels, rawToken)
	if err != nil {
		return fmt.Errorf("ensure k8s secret %s: %w", names.secret, err)
	}
	if err := p.ensurePVC(ctx, names.pvc, labels); err != nil {
		return fmt.Errorf("ensure k8s pvc %s: %w", names.pvc, err)
	}
	if err := p.ensureStatefulSet(ctx, env, names, labels, secretsHash); err != nil {
		return fmt.Errorf("ensure k8s statefulset %s: %w", names.statefulSet, err)
	}
	// Re-read the Secret's latest contents after creating/reconciling the StatefulSet so any
	// concurrent SyncSecrets that ran before the StatefulSet existed never leaves a stale hash!
	var latestSecret k8sSecret
	if err := p.client.doJSON(ctx, http.MethodGet, p.secretPath(names.secret), "", nil, &latestSecret); err == nil {
		latestHash := computeSecretsHash(latestSecret.Data)
		if latestHash != secretsHash {
			if syncErr := p.syncSecretsHashAnnotation(ctx, names.statefulSet, latestHash); syncErr != nil {
				return fmt.Errorf("sync latest k8s secrets hash %s: %w", names.statefulSet, syncErr)
			}
		}
	}

	if env.K8sStatefulSetName == "" {
		env.K8sStatefulSetName = names.statefulSet
	}
	if env.K8sSecretName == "" {
		env.K8sSecretName = names.secret
	}
	if env.K8sPVCName == "" {
		env.K8sPVCName = names.pvc
	}
	return nil
}

func (p *K8sProvisioner) Wake(ctx context.Context, env *model.AgentEnvironment, opts ...WakeOption) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}
	wakeOpts := resolveWakeOptions(opts)

	// A suspended StatefulSet keeps its old pod template; reconcile any template drift
	// (runner image, provider update policy env vars, extra read-only mounts, extra PATH,
	// resources, etc.) before scaling up. Running StatefulSets (replicas unset or > 0) are left
	// untouched unless HardRecreate is set.
	var sts k8sStatefulSet
	if err := p.client.doJSON(ctx, http.MethodGet, p.statefulSetPath(names.statefulSet), "", nil, &sts); err != nil {
		return fmt.Errorf("get k8s statefulset %s: %w", names.statefulSet, err)
	}
	isSuspended := sts.Spec.Replicas != nil && *sts.Spec.Replicas == 0
	containers := sts.Spec.Template.Spec.Containers
	secretsHash := ""
	existingTemplateHash := ""
	if sts.Spec.Template.Metadata.Annotations != nil {
		secretsHash = sts.Spec.Template.Metadata.Annotations[k8sSecretsHashAnnotation]
		existingTemplateHash = sts.Spec.Template.Metadata.Annotations[k8sTemplateHashAnnotation]
	}

	desired := p.buildStatefulSet(env, names, buildResourceLabels(env), secretsHash)
	desiredTemplateHash := desired.Spec.Template.Metadata.Annotations[k8sTemplateHashAnnotation]
	imageChanged := len(containers) > 0 && containers[0].Image != p.cfg.RunnerImage
	policyDrifted := len(containers) > 0 && p.statefulSetNeedsPolicyReconcile(containers[0])
	templateDrifted := imageChanged || policyDrifted || existingTemplateHash != desiredTemplateHash

	if wakeOpts.HardRecreate || (isSuspended && templateDrifted) {
		if wakeOpts.HardRecreate {
			if desired.Spec.Template.Metadata.Annotations == nil {
				desired.Spec.Template.Metadata.Annotations = make(map[string]string)
			}
			desired.Spec.Template.Metadata.Annotations[k8sRecreatedAtAnnotation] = time.Now().UTC().Format(time.RFC3339Nano)
		}
		patch := map[string]any{
			"spec": map[string]any{
				"template": desired.Spec.Template,
			},
		}
		if err := p.client.doJSON(ctx, http.MethodPatch, p.statefulSetPath(names.statefulSet), "application/merge-patch+json", patch, nil); err != nil {
			return fmt.Errorf("patch k8s statefulset %s template: %w", names.statefulSet, err)
		}
	}
	return p.scaleStatefulSet(ctx, names.statefulSet, 1)
}

func (p *K8sProvisioner) statefulSetNeedsPolicyReconcile(container k8sContainer) bool {
	if container.Image != p.cfg.RunnerImage {
		return true
	}
	autoUpdate, ok := k8sEnvVarValue(container.Env, autoUpdateProvidersEnvKey)
	if !ok || autoUpdate != strconv.FormatBool(p.cfg.AutoUpdateProviders) {
		return true
	}
	channel, ok := k8sEnvVarValue(container.Env, antigravityCliChannelEnvKey)
	if !ok || channel != effectiveAntigravityCliChannel(p.cfg.AntigravityCliChannel) {
		return true
	}
	return false
}

func k8sEnvVarValue(envVars []k8sEnvVar, key string) (string, bool) {
	for _, e := range envVars {
		if e.Name == key {
			return e.Value, true
		}
	}
	return "", false
}

func (p *K8sProvisioner) Suspend(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}
	err = p.scaleStatefulSet(ctx, names.statefulSet, 0)
	if isK8sNotFound(err) {
		return nil
	}
	return err
}

func (p *K8sProvisioner) SyncSecrets(ctx context.Context, env *model.AgentEnvironment, set map[string]string, del []string) ([]string, error) {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return nil, err
	}

	for k := range set {
		if err := validateSecretKey(k); err != nil {
			return nil, err
		}
	}
	for _, k := range del {
		if err := validateSecretKey(k); err != nil {
			return nil, err
		}
	}

	secretPath := p.secretPath(names.secret)

	// Read-only key listing: when neither setting nor deleting any secrets, fetch the current
	// Secret without issuing a redundant PUT or touching the StatefulSet rollout annotation.
	if len(set) == 0 && len(del) == 0 {
		var current k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &current); err != nil {
			return nil, fmt.Errorf("get k8s secret %s: %w", names.secret, err)
		}
		return sortedUserSecretKeys(current.Data), nil
	}

	var finalData map[string]string

	for attempt := 0; attempt < k8sSecretRetryAttempts; attempt++ {
		var current k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &current); err != nil {
			return nil, fmt.Errorf("get k8s secret %s: %w", names.secret, err)
		}

		updatedData := make(map[string]string, len(current.Data)+len(set))
		for k, v := range current.Data {
			updatedData[k] = v
		}
		for _, k := range del {
			delete(updatedData, k)
		}
		for k, v := range set {
			updatedData[k] = base64.StdEncoding.EncodeToString([]byte(v))
		}

		current.APIVersion = "v1"
		current.Kind = "Secret"
		if current.Type == "" {
			current.Type = "Opaque"
		}
		current.Data = updatedData
		current.StringData = nil

		var saved k8sSecret
		err := p.client.doJSON(ctx, http.MethodPut, secretPath, "application/json", &current, &saved)
		if isK8sConflict(err) && attempt < k8sSecretRetryAttempts-1 {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("update k8s secret %s: %w", names.secret, err)
		}
		finalData = updatedData
		break
	}

	// Always keep the pod template secrets-hash annotation in sync.
	// Because the patch touches only spec.template.metadata.annotations (never spec.replicas),
	// running pods roll cleanly and suspended pods (replicas == 0) remain asleep.
	if err := p.syncSecretsHashAnnotation(ctx, names.statefulSet, computeSecretsHash(finalData)); err != nil {
		return nil, err
	}

	return sortedUserSecretKeys(finalData), nil
}

// RotateRunnerToken updates BETTERMOST_RUNNER_TOKEN inside the environment's Secret while preserving
// all user secrets, and updates the StatefulSet's secrets-hash annotation without waking a suspended pod.
// secretUpdated reports whether the K8s Secret write succeeded (so callers know whether a DB rollback is safe).
func (p *K8sProvisioner) RotateRunnerToken(ctx context.Context, env *model.AgentEnvironment, rawToken string) (bool, error) {
	return p.RotateRunnerTokenIfCurrent(ctx, env, rawToken, nil)
}

func (p *K8sProvisioner) RotateRunnerTokenIfCurrent(
	ctx context.Context,
	env *model.AgentEnvironment,
	rawToken string,
	stillCurrent func() (bool, error),
) (bool, error) {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(rawToken) == "" {
		return false, store.NewErrInvalidInput("AgentEnvironment", "runner_token", "empty")
	}

	secretPath := p.secretPath(names.secret)
	encodedNewToken := base64.StdEncoding.EncodeToString([]byte(rawToken))
	var finalData map[string]string

	for attempt := 0; attempt < k8sSecretRetryAttempts; attempt++ {
		if stillCurrent != nil {
			current, curErr := stillCurrent()
			if curErr != nil {
				return false, curErr
			}
			if !current {
				return false, store.NewErrConflict("AgentEnvironment", nil, "concurrent_token_rotation")
			}
		}

		var currentSecret k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &currentSecret); err != nil {
			return false, fmt.Errorf("get k8s secret %s: %w", names.secret, err)
		}
		if currentSecret.Data == nil {
			currentSecret.Data = make(map[string]string)
		}
		currentSecret.Data["BETTERMOST_RUNNER_TOKEN"] = encodedNewToken
		currentSecret.APIVersion = "v1"
		currentSecret.Kind = "Secret"
		if currentSecret.Type == "" {
			currentSecret.Type = "Opaque"
		}
		currentSecret.StringData = nil

		var saved k8sSecret
		putErr := p.client.doJSON(ctx, http.MethodPut, secretPath, "application/json", &currentSecret, &saved)
		if isK8sConflict(putErr) && attempt < k8sSecretRetryAttempts-1 {
			continue
		}
		if putErr != nil {
			// If K8s cleanly rejected the PUT with an HTTP API error, the Secret was NOT modified.
			var apiErr *k8sAPIError
			if errors.As(putErr, &apiErr) {
				return false, fmt.Errorf("rotate runner token in k8s secret %s: %w", names.secret, putErr)
			}
			// Ambiguous transport/timeout/read error: read back the Secret to determine whether
			// Kubernetes actually committed rawToken before concluding whether rollback is safe!
			var verify k8sSecret
			if getErr := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &verify); getErr == nil {
				if verify.Data["BETTERMOST_RUNNER_TOKEN"] == encodedNewToken {
					// K8s committed the PUT despite the lost response -> proceed to sync hash!
					finalData = verify.Data
					break
				}
				return false, fmt.Errorf("rotate runner token in k8s secret %s: %w", names.secret, putErr)
			}
			// Read-back also failed: outcome is indeterminate, so report secretUpdated=true to
			// prevent blindly rolling Postgres back to an old hash when K8s may hold rawToken.
			return true, fmt.Errorf("rotate runner token in k8s secret %s (indeterminate outcome): %w", names.secret, putErr)
		}
		finalData = currentSecret.Data
		break
	}

	if err := p.syncSecretsHashAnnotation(ctx, names.statefulSet, computeSecretsHash(finalData)); err != nil {
		return true, err
	}
	return true, nil
}

// NormalizeWorkspaceMountRoot upgrades legacy StatefulSets whose BETTERMOST_WORKSPACE_ROOT was set
// to a narrower path (e.g. /workspace/project-a) to the fixed /workspace PVC mount root without
// changing spec.replicas. It is a no-op if the StatefulSet already uses /workspace or does not exist.
func (p *K8sProvisioner) NormalizeWorkspaceMountRoot(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}
	var current k8sStatefulSet
	if err := p.client.doJSON(ctx, http.MethodGet, p.statefulSetPath(names.statefulSet), "", nil, &current); err != nil {
		if isK8sNotFound(err) {
			return nil
		}
		return err
	}
	needsUpdate := false
	for i := range current.Spec.Template.Spec.Containers {
		c := &current.Spec.Template.Spec.Containers[i]
		for j := range c.Env {
			if c.Env[j].Name == "BETTERMOST_WORKSPACE_ROOT" && c.Env[j].Value != k8sWorkspaceMountPath {
				c.Env[j].Value = k8sWorkspaceMountPath
				needsUpdate = true
			}
		}
	}
	if !needsUpdate {
		return nil
	}
	patch := map[string]any{
		"spec": map[string]any{
			"template": current.Spec.Template,
		},
	}
	return p.client.doJSON(ctx, http.MethodPatch, p.statefulSetPath(names.statefulSet), "application/merge-patch+json", patch, nil)
}

func (p *K8sProvisioner) Destroy(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}

	var errs []error
	targets := []struct {
		kind string
		path string
	}{
		{kind: "statefulset", path: p.statefulSetPath(names.statefulSet)},
		{kind: "secret", path: p.secretPath(names.secret)},
		{kind: "pvc", path: p.pvcPath(names.pvc)},
	}
	for _, target := range targets {
		if err := p.client.doJSON(ctx, http.MethodDelete, target.path, "", nil, nil); err != nil && !isK8sNotFound(err) {
			errs = append(errs, fmt.Errorf("delete k8s %s: %w", target.kind, err))
		}
	}
	return errors.Join(errs...)
}

var _ EnvironmentProvisioner = (*K8sProvisioner)(nil)

// --- Internal resource helpers ---

type k8sEnvResourceNames struct {
	statefulSet string
	secret      string
	pvc         string
}

func resolveEnvResourceNames(env *model.AgentEnvironment) (k8sEnvResourceNames, error) {
	if env == nil || strings.TrimSpace(env.Id) == "" {
		return k8sEnvResourceNames{}, store.NewErrInvalidInput("AgentEnvironment", "Id", "")
	}
	sts, err := resolveResourceName(env.K8sStatefulSetName, "bm-agent-", env.Id)
	if err != nil {
		return k8sEnvResourceNames{}, err
	}
	sec, err := resolveResourceName(env.K8sSecretName, "bm-agent-secret-", env.Id)
	if err != nil {
		return k8sEnvResourceNames{}, err
	}
	pvc, err := resolveResourceName(env.K8sPVCName, "bm-agent-pvc-", env.Id)
	if err != nil {
		return k8sEnvResourceNames{}, err
	}
	return k8sEnvResourceNames{
		statefulSet: sts,
		secret:      sec,
		pvc:         pvc,
	}, nil
}

func resolveResourceName(explicit, prefix, envID string) (string, error) {
	if explicit != "" {
		if !isValidRFC1123Label(explicit) {
			return "", fmt.Errorf("%w: %w", ErrInvalidK8sResourceName, store.NewErrInvalidInput("AgentEnvironment", "k8s_resource_name", explicit))
		}
		return explicit, nil
	}

	sanitized := sanitizeRFC1123Fragment(envID)
	candidate := prefix + sanitized
	if sanitized != "" && len(candidate) <= 63 && isValidRFC1123Label(candidate) {
		return candidate, nil
	}

	sum := sha256.Sum256([]byte(envID))
	suffix := hex.EncodeToString(sum[:4])
	maxHead := 63 - len(prefix) - 1 - len(suffix)
	if maxHead < 1 || sanitized == "" {
		return prefix + suffix, nil
	}
	head := sanitized
	if len(head) > maxHead {
		head = head[:maxHead]
	}
	head = strings.Trim(head, "-")
	if head == "" {
		return prefix + suffix, nil
	}
	return prefix + head + "-" + suffix, nil
}

func sanitizeRFC1123Fragment(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	b.Grow(len(lower))
	lastDash := false
	for i := 0; i < len(lower); i++ {
		c := lower[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			b.WriteByte(c)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
	}
	return strings.Trim(b.String(), "-")
}

func isValidRFC1123Label(name string) bool {
	return len(name) > 0 && len(name) <= 63 && rfc1123LabelRegexp.MatchString(name)
}

func sanitizeK8sLabelValue(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) > 63 {
		sum := sha256.Sum256([]byte(s))
		suffix := hex.EncodeToString(sum[:4])
		s = s[:63-1-len(suffix)] + "-" + suffix
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' {
			b.WriteByte(c)
		} else {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-_.")
}

func buildResourceLabels(env *model.AgentEnvironment) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":       k8sRunnerAppLabel,
		"app.kubernetes.io/managed-by": k8sManagedByLabel,
		"bettermost.io/environment-id": sanitizeK8sLabelValue(env.Id),
		"bettermost.io/owner-user-id":  sanitizeK8sLabelValue(env.OwnerUserId),
	}
}

// ValidateWorkspaceRoot validates that raw is empty (defaulting to /workspace) or a clean
// absolute path strictly within the /workspace PVC mount without parent-directory traversal,
// shell/K8s variable expansion syntax ('$'), or control characters.
func ValidateWorkspaceRoot(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return k8sWorkspaceMountPath, nil
	}
	if !strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, "$") {
		return "", fmt.Errorf("%w: %w", ErrInvalidWorkspaceRoot, store.NewErrInvalidInput("AgentEnvironment", "workspace_root", trimmed))
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", fmt.Errorf("%w: %w", ErrInvalidWorkspaceRoot, store.NewErrInvalidInput("AgentEnvironment", "workspace_root", trimmed))
		}
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: %w", ErrInvalidWorkspaceRoot, store.NewErrInvalidInput("AgentEnvironment", "workspace_root", trimmed))
		}
	}
	cleaned := path.Clean(trimmed)
	if cleaned != k8sWorkspaceMountPath && !strings.HasPrefix(cleaned, k8sWorkspaceMountPath+"/") {
		return "", fmt.Errorf("%w: %w", ErrInvalidWorkspaceRoot, store.NewErrInvalidInput("AgentEnvironment", "workspace_root", trimmed))
	}
	return cleaned, nil
}

func isReservedSecretKey(key string) bool {
	if _, exact := reservedSecretKeys[key]; exact {
		return true
	}
	for _, prefix := range reservedSecretKeyPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

func validateSecretKey(key string) error {
	if key == "" || len(key) > k8sMaxSecretKeyLen || !posixEnvKeyRegexp.MatchString(key) {
		return fmt.Errorf("%w: %w", ErrInvalidSecretKey, store.NewErrInvalidInput("AgentEnvironmentSecret", "key", key))
	}
	if isReservedSecretKey(key) {
		return fmt.Errorf("%w: %w", ErrReservedSecretKey, store.NewErrInvalidInput("AgentEnvironmentSecret", "key", key))
	}
	return nil
}

func sortedUserSecretKeys(data map[string]string) []string {
	keys := make([]string, 0, len(data))
	for k := range data {
		if isReservedSecretKey(k) {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func computeSecretsHash(data map[string]string) string {
	keys := make([]string, 0, len(data))
	for k := range data {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := sha256.New()
	for _, k := range keys {
		_, _ = h.Write([]byte(k))
		_, _ = h.Write([]byte("="))
		_, _ = h.Write([]byte(data[k]))
		_, _ = h.Write([]byte("\n"))
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func isLoopbackHostname(hostname string) bool {
	norm := strings.ToLower(strings.Trim(strings.TrimSpace(hostname), "[]"))
	if norm == "localhost" || norm == "::1" {
		return true
	}
	if ip := net.ParseIP(norm); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func resolveAndValidateRunnerWSEndpoint(explicitWS, serverURL string) (string, error) {
	raw := strings.TrimSpace(explicitWS)
	isExplicit := raw != ""
	if !isExplicit {
		raw = strings.TrimSpace(serverURL)
	}
	if raw == "" {
		return "", errors.New("runner WebSocket endpoint URL is required (set HarnessSettings.RunnerWSEndpointURL or ServiceSettings.SiteURL)")
	}

	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("invalid runner WebSocket endpoint URL %q", raw)
	}

	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
		if !strings.HasSuffix(strings.TrimRight(u.Path, "/"), k8sRunnerWSPath) {
			u.Path = strings.TrimRight(u.Path, "/") + k8sRunnerWSPath
		}
	case "http":
		u.Scheme = "ws"
		if !strings.HasSuffix(strings.TrimRight(u.Path, "/"), k8sRunnerWSPath) {
			u.Path = strings.TrimRight(u.Path, "/") + k8sRunnerWSPath
		}
	case "wss", "ws":
		if !isExplicit && !strings.HasSuffix(strings.TrimRight(u.Path, "/"), k8sRunnerWSPath) {
			u.Path = strings.TrimRight(u.Path, "/") + k8sRunnerWSPath
		}
	default:
		return "", fmt.Errorf("unsupported runner WebSocket endpoint scheme %q (expected wss:// or https://)", u.Scheme)
	}

	if u.Scheme == "ws" && !isLoopbackHostname(u.Hostname()) {
		return "", fmt.Errorf("refusing plaintext ws:// runner endpoint for non-loopback host %q; use wss:// or https://", u.Hostname())
	}

	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func (p *K8sProvisioner) ensureSecret(ctx context.Context, name string, labels map[string]string, rawToken string) (string, error) {
	secret := k8sSecret{
		APIVersion: "v1",
		Kind:       "Secret",
		Metadata: k8sObjectMeta{
			Name:      name,
			Namespace: p.cfg.Namespace,
			Labels:    labels,
		},
		Type: "Opaque",
	}
	initialData := make(map[string]string)
	if rawToken != "" {
		secret.StringData = map[string]string{
			"BETTERMOST_RUNNER_TOKEN": rawToken,
		}
		initialData["BETTERMOST_RUNNER_TOKEN"] = base64.StdEncoding.EncodeToString([]byte(rawToken))
	}

	err := p.client.doJSON(ctx, http.MethodPost, p.secretsCollectionPath(), "application/json", &secret, nil)
	if err == nil {
		return computeSecretsHash(initialData), nil
	}
	if !isK8sConflict(err) {
		return "", err
	}

	secretPath := p.secretPath(name)
	if rawToken == "" {
		var existing k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &existing); err != nil {
			return "", err
		}
		return computeSecretsHash(existing.Data), nil
	}

	for attempt := 0; attempt < k8sSecretRetryAttempts; attempt++ {
		var existing k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &existing); err != nil {
			return "", err
		}
		if existing.Data == nil {
			existing.Data = make(map[string]string)
		}
		existing.Data["BETTERMOST_RUNNER_TOKEN"] = base64.StdEncoding.EncodeToString([]byte(rawToken))
		if existing.Metadata.Labels == nil {
			existing.Metadata.Labels = make(map[string]string)
		}
		for k, v := range labels {
			existing.Metadata.Labels[k] = v
		}
		existing.APIVersion = "v1"
		existing.Kind = "Secret"
		if existing.Type == "" {
			existing.Type = "Opaque"
		}
		existing.StringData = nil

		err := p.client.doJSON(ctx, http.MethodPut, secretPath, "application/json", &existing, nil)
		if isK8sConflict(err) && attempt < k8sSecretRetryAttempts-1 {
			continue
		}
		if err != nil {
			return "", err
		}
		return computeSecretsHash(existing.Data), nil
	}
	return "", fmt.Errorf("exhausted conflict retries updating secret %s", name)
}

func (p *K8sProvisioner) ensurePVC(ctx context.Context, name string, labels map[string]string) error {
	pvc := k8sPersistentVolumeClaim{
		APIVersion: "v1",
		Kind:       "PersistentVolumeClaim",
		Metadata: k8sObjectMeta{
			Name:      name,
			Namespace: p.cfg.Namespace,
			Labels:    labels,
		},
		Spec: k8sPVCSpec{
			AccessModes: []string{"ReadWriteOnce"},
			Resources: k8sVolumeResourceRequirements{
				Requests: map[string]string{
					"storage": fmt.Sprintf("%dGi", p.cfg.WorkspaceSizeGi),
				},
			},
		},
	}
	if p.cfg.StorageClassName != "" {
		sc := p.cfg.StorageClassName
		pvc.Spec.StorageClassName = &sc
	}

	err := p.client.doJSON(ctx, http.MethodPost, p.pvcsCollectionPath(), "application/json", &pvc, nil)
	if isK8sConflict(err) {
		return nil
	}
	return err
}

func (p *K8sProvisioner) ensureStatefulSet(ctx context.Context, env *model.AgentEnvironment, names k8sEnvResourceNames, labels map[string]string, secretsHash string) error {
	sts := p.buildStatefulSet(env, names, labels, secretsHash)

	err := p.client.doJSON(ctx, http.MethodPost, p.statefulSetsCollectionPath(), "application/json", &sts, nil)
	if err == nil {
		return nil
	}
	if !isK8sConflict(err) {
		return err
	}

	// StatefulSet already exists: reconcile labels & pod template (including secrets-hash annotation).
	// Deliberately omit spec.replicas so reconciliation never wakes a suspended pod.
	patch := map[string]any{
		"metadata": map[string]any{
			"labels": labels,
		},
		"spec": map[string]any{
			"template": sts.Spec.Template,
		},
	}
	return p.client.doJSON(ctx, http.MethodPatch, p.statefulSetPath(names.statefulSet), "application/merge-patch+json", patch, nil)
}

func (p *K8sProvisioner) buildStatefulSet(env *model.AgentEnvironment, names k8sEnvResourceNames, labels map[string]string, secretsHash string) k8sStatefulSet {
	// Always anchor workspace root, runner state, and harness homes directly on the /workspace PVC mount.
	// Per-user env.WorkspaceRoot serves as the default thread CWD inside this sandbox.
	stateDir := path.Join(k8sWorkspaceMountPath, ".bettermost-runner")
	codexHome := path.Join(k8sWorkspaceMountPath, ".codex")
	claudeConfigDir := path.Join(k8sWorkspaceMountPath, ".claude")
	opencodeHome := path.Join(k8sWorkspaceMountPath, ".opencode")

	envVars := []k8sEnvVar{
		{Name: "BETTERMOST_WSS_URL", Value: p.wsEndpoint},
		{Name: "BETTERMOST_ENVIRONMENT_ID", Value: env.Id},
		{Name: "BETTERMOST_WORKSPACE_ROOT", Value: k8sWorkspaceMountPath},
		{Name: "HARNESS_STATE_DIR", Value: stateDir},
		{Name: antigravityCliChannelEnvKey, Value: effectiveAntigravityCliChannel(p.cfg.AntigravityCliChannel)},
		{Name: backgroundCompactionEnabledEnvKey, Value: effectiveBackgroundCompactionEnvValue(p.cfg.BackgroundCompactionEnabled)},
		{Name: autoUpdateProvidersEnvKey, Value: strconv.FormatBool(p.cfg.AutoUpdateProviders)},
		{Name: "CODEX_HOME", Value: codexHome},
		{Name: "CLAUDE_CONFIG_DIR", Value: claudeConfigDir},
		{Name: "OPENCODE_HOME", Value: opencodeHome},
	}
	if p.cfg.ExtraPATH != "" {
		envVars = append(envVars, k8sEnvVar{
			Name:  "BETTERMOST_EXTRA_PATH",
			Value: p.cfg.ExtraPATH,
		})
	}
	envVars = append(envVars,
		// Downward API metadata
		k8sEnvVar{
			Name: "POD_NAME",
			ValueFrom: &k8sEnvVarSource{
				FieldRef: &k8sObjectFieldSelector{FieldPath: "metadata.name"},
			},
		},
		k8sEnvVar{
			Name: "POD_NAMESPACE",
			ValueFrom: &k8sEnvVarSource{
				FieldRef: &k8sObjectFieldSelector{FieldPath: "metadata.namespace"},
			},
		},
		k8sEnvVar{
			Name: "POD_UID",
			ValueFrom: &k8sEnvVarSource{
				FieldRef: &k8sObjectFieldSelector{FieldPath: "metadata.uid"},
			},
		},
		k8sEnvVar{
			Name: "NODE_NAME",
			ValueFrom: &k8sEnvVarSource{
				FieldRef: &k8sObjectFieldSelector{FieldPath: "spec.nodeName"},
			},
		},
	)

	replicas := int32(1)
	automount := false
	runAsNonRoot := true
	allowPrivEsc := false
	uid := k8sRunnerUID
	gid := k8sRunnerGID
	fsGroup := k8sRunnerGID
	termGrace := k8sTerminationGraceSecs

	volumeMounts := make([]k8sVolumeMount, 0, 1+len(p.cfg.ExtraReadOnlyMounts))
	volumeMounts = append(volumeMounts, k8sVolumeMount{
		Name:      "workspace",
		MountPath: k8sWorkspaceMountPath,
	})
	volumes := make([]k8sVolume, 0, 1+len(p.cfg.ExtraReadOnlyMounts))
	volumes = append(volumes, k8sVolume{
		Name: "workspace",
		PersistentVolumeClaim: &k8sPVCVolumeSource{
			ClaimName: names.pvc,
		},
	})
	for _, m := range p.cfg.ExtraReadOnlyMounts {
		volumeMounts = append(volumeMounts, k8sVolumeMount{
			Name:      m.Name,
			MountPath: m.MountPath,
			SubPath:   m.SubPath,
			ReadOnly:  true,
		})
		switch m.Source {
		case model.HarnessK8sMountSourceConfigMap:
			cm := &k8sConfigMapVolumeSource{
				Name: m.ConfigMapName,
			}
			if m.Optional {
				opt := true
				cm.Optional = &opt
			}
			if len(m.Items) > 0 {
				cm.Items = make([]k8sKeyToPath, 0, len(m.Items))
				for _, item := range m.Items {
					cm.Items = append(cm.Items, k8sKeyToPath{
						Key:  item.Key,
						Path: item.Path,
					})
				}
			}
			volumes = append(volumes, k8sVolume{
				Name:      m.Name,
				ConfigMap: cm,
			})
		case model.HarnessK8sMountSourcePVC:
			volumes = append(volumes, k8sVolume{
				Name: m.Name,
				PersistentVolumeClaim: &k8sPVCVolumeSource{
					ClaimName: m.ClaimName,
					ReadOnly:  true,
				},
			})
		}
	}

	podSpec := k8sPodSpec{
		AutomountServiceAccountToken:  &automount,
		TerminationGracePeriodSeconds: &termGrace,
		SecurityContext: &k8sPodSecurityContext{
			RunAsNonRoot: &runAsNonRoot,
			RunAsUser:    &uid,
			RunAsGroup:   &gid,
			FSGroup:      &fsGroup,
			SeccompProfile: &k8sSeccompProfile{
				Type: "RuntimeDefault",
			},
		},
		Containers: []k8sContainer{
			{
				Name:            "runner",
				Image:           p.cfg.RunnerImage,
				ImagePullPolicy: p.cfg.ImagePullPolicy,
				SecurityContext: &k8sContainerSecurityContext{
					RunAsNonRoot:             &runAsNonRoot,
					RunAsUser:                &uid,
					RunAsGroup:               &gid,
					AllowPrivilegeEscalation: &allowPrivEsc,
					Capabilities: &k8sCapabilities{
						Drop: []string{"ALL"},
					},
					SeccompProfile: &k8sSeccompProfile{
						Type: "RuntimeDefault",
					},
				},
				EnvFrom: []k8sEnvFromSource{
					{
						SecretRef: &k8sLocalObjectReference{Name: names.secret},
					},
				},
				Env: envVars,
				Resources: k8sResourceRequirements{
					Requests: map[string]string{
						"cpu":    p.cfg.CPURequest,
						"memory": p.cfg.MemoryRequest,
					},
					Limits: map[string]string{
						"cpu":    p.cfg.CPULimit,
						"memory": p.cfg.MemoryLimit,
					},
				},
				VolumeMounts: volumeMounts,
			},
		},
		Volumes: volumes,
	}

	if p.cfg.RuntimeClassName != "" {
		rc := p.cfg.RuntimeClassName
		podSpec.RuntimeClassName = &rc
	}
	if p.cfg.ImagePullSecret != "" {
		podSpec.ImagePullSecrets = []k8sLocalObjectReference{
			{Name: p.cfg.ImagePullSecret},
		}
	}

	selectorLabels := map[string]string{
		"app.kubernetes.io/name":       k8sRunnerAppLabel,
		"bettermost.io/environment-id": labels["bettermost.io/environment-id"],
	}

	templateAnnotations := map[string]string{
		k8sTemplateHashAnnotation: computePodSpecHash(podSpec),
	}
	if secretsHash != "" {
		templateAnnotations[k8sSecretsHashAnnotation] = secretsHash
	}

	return k8sStatefulSet{
		APIVersion: "apps/v1",
		Kind:       "StatefulSet",
		Metadata: k8sObjectMeta{
			Name:      names.statefulSet,
			Namespace: p.cfg.Namespace,
			Labels:    labels,
		},
		Spec: k8sStatefulSetSpec{
			ServiceName: names.statefulSet,
			Replicas:    &replicas,
			Selector: k8sLabelSelector{
				MatchLabels: selectorLabels,
			},
			Template: k8sPodTemplateSpec{
				Metadata: k8sObjectMeta{
					Labels:      labels,
					Annotations: templateAnnotations,
				},
				Spec: podSpec,
			},
		},
	}
}

func (p *K8sProvisioner) scaleStatefulSet(ctx context.Context, name string, replicas int32) error {
	patch := map[string]any{
		"spec": map[string]any{
			"replicas": replicas,
		},
	}
	return p.client.doJSON(ctx, http.MethodPatch, p.statefulSetScalePath(name), "application/merge-patch+json", patch, nil)
}

func (p *K8sProvisioner) syncSecretsHashAnnotation(ctx context.Context, stsName, secretsHash string) error {
	stsPath := p.statefulSetPath(stsName)
	var sts k8sStatefulSet
	err := p.client.doJSON(ctx, http.MethodGet, stsPath, "", nil, &sts)
	if isK8sNotFound(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("get k8s statefulset %s for secrets rollout: %w", stsName, err)
	}
	if sts.Spec.Template.Metadata.Annotations != nil &&
		sts.Spec.Template.Metadata.Annotations[k8sSecretsHashAnnotation] == secretsHash {
		return nil
	}

	// Patch ONLY spec.template.metadata.annotations (never spec.replicas) so running pods roll
	// while suspended pods (replicas == 0) remain asleep with an up-to-date hash.
	patch := map[string]any{
		"spec": map[string]any{
			"template": map[string]any{
				"metadata": map[string]any{
					"annotations": map[string]string{
						k8sSecretsHashAnnotation: secretsHash,
					},
				},
			},
		},
	}
	if err := p.client.doJSON(ctx, http.MethodPatch, stsPath, "application/merge-patch+json", patch, nil); err != nil {
		return fmt.Errorf("patch k8s statefulset %s secrets hash: %w", stsName, err)
	}
	return nil
}

func (p *K8sProvisioner) secretsCollectionPath() string {
	return fmt.Sprintf("/api/v1/namespaces/%s/secrets", url.PathEscape(p.cfg.Namespace))
}

func (p *K8sProvisioner) secretPath(name string) string {
	return fmt.Sprintf("/api/v1/namespaces/%s/secrets/%s", url.PathEscape(p.cfg.Namespace), url.PathEscape(name))
}

func (p *K8sProvisioner) pvcsCollectionPath() string {
	return fmt.Sprintf("/api/v1/namespaces/%s/persistentvolumeclaims", url.PathEscape(p.cfg.Namespace))
}

func (p *K8sProvisioner) pvcPath(name string) string {
	return fmt.Sprintf("/api/v1/namespaces/%s/persistentvolumeclaims/%s", url.PathEscape(p.cfg.Namespace), url.PathEscape(name))
}

func (p *K8sProvisioner) statefulSetsCollectionPath() string {
	return fmt.Sprintf("/apis/apps/v1/namespaces/%s/statefulsets", url.PathEscape(p.cfg.Namespace))
}

func (p *K8sProvisioner) statefulSetPath(name string) string {
	return fmt.Sprintf("/apis/apps/v1/namespaces/%s/statefulsets/%s", url.PathEscape(p.cfg.Namespace), url.PathEscape(name))
}

func (p *K8sProvisioner) statefulSetScalePath(name string) string {
	return fmt.Sprintf("/apis/apps/v1/namespaces/%s/statefulsets/%s/scale", url.PathEscape(p.cfg.Namespace), url.PathEscape(name))
}

// --- Lightweight Kubernetes REST client (zero k8s.io/client-go dependency) ---

type k8sAPIError struct {
	StatusCode int
	Reason     string
}

func (e *k8sAPIError) Error() string {
	if e.Reason != "" {
		return fmt.Sprintf("k8s api error (%d %s)", e.StatusCode, e.Reason)
	}
	return fmt.Sprintf("k8s api error (%d)", e.StatusCode)
}

func isK8sNotFound(err error) bool {
	var apiErr *k8sAPIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

func isK8sConflict(err error) bool {
	var apiErr *k8sAPIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusConflict
}

type k8sRESTClient struct {
	baseURL       string
	httpClient    *http.Client
	staticToken   string
	tokenFilePath string
	tokenCacheTTL time.Duration

	tokenMu     sync.Mutex
	cachedToken string
	tokenExpiry time.Time
}

type kubeconfigFile struct {
	CurrentContext string `yaml:"current-context"`
	Clusters       []struct {
		Name    string `yaml:"name"`
		Cluster struct {
			Server                   string `yaml:"server"`
			CertificateAuthority     string `yaml:"certificate-authority"`
			CertificateAuthorityData string `yaml:"certificate-authority-data"`
			InsecureSkipTLSVerify    bool   `yaml:"insecure-skip-tls-verify"`
		} `yaml:"cluster"`
	} `yaml:"clusters"`
	Contexts []struct {
		Name    string `yaml:"name"`
		Context struct {
			Cluster string `yaml:"cluster"`
			User    string `yaml:"user"`
		} `yaml:"context"`
	} `yaml:"contexts"`
	Users []struct {
		Name string `yaml:"name"`
		User struct {
			Token                 string         `yaml:"token"`
			TokenFile             string         `yaml:"tokenFile"`
			ClientCertificate     string         `yaml:"client-certificate"`
			ClientCertificateData string         `yaml:"client-certificate-data"`
			ClientKey             string         `yaml:"client-key"`
			ClientKeyData         string         `yaml:"client-key-data"`
			Username              string         `yaml:"username"`
			Password              string         `yaml:"password"`
			Exec                  map[string]any `yaml:"exec"`
			AuthProvider          map[string]any `yaml:"auth-provider"`
		} `yaml:"user"`
	} `yaml:"users"`
}

type resolvedK8sAuth struct {
	baseURL        string
	caData         []byte
	staticToken    string
	tokenFilePath  string
	clientCertData []byte
	clientKeyData  []byte
}

func validateK8sAPIServerURL(raw string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", errors.New("k8s API server URL is empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", errors.New("invalid k8s API server URL")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return trimmed, nil
	case "http":
		if !isLoopbackHostname(u.Hostname()) {
			return "", fmt.Errorf("refusing plaintext http:// k8s API server URL for non-loopback host %q; use https://", u.Hostname())
		}
		return trimmed, nil
	default:
		return "", fmt.Errorf("unsupported k8s API server URL scheme %q (expected https://)", u.Scheme)
	}
}

func loadKubeconfigAuth(kubeconfigPath string) (resolvedK8sAuth, error) {
	raw, err := os.ReadFile(kubeconfigPath)
	if err != nil {
		return resolvedK8sAuth{}, fmt.Errorf("read kubeconfig %q: %w", kubeconfigPath, err)
	}
	var kc kubeconfigFile
	// Deliberately discard raw go-yaml error text because it quotes source lines that may contain tokens/keys.
	if err := yaml.Unmarshal(raw, &kc); err != nil {
		return resolvedK8sAuth{}, errors.New("failed to parse kubeconfig: invalid YAML/JSON syntax")
	}
	if strings.TrimSpace(kc.CurrentContext) == "" {
		return resolvedK8sAuth{}, errors.New("kubeconfig current-context is empty")
	}

	var clusterName, userName string
	foundCtx := false
	for _, ctx := range kc.Contexts {
		if ctx.Name == kc.CurrentContext {
			clusterName = ctx.Context.Cluster
			userName = ctx.Context.User
			foundCtx = true
			break
		}
	}
	if !foundCtx {
		return resolvedK8sAuth{}, fmt.Errorf("kubeconfig current-context %q not found", kc.CurrentContext)
	}

	baseDir := filepath.Dir(kubeconfigPath)
	resolveFile := func(p string) string {
		if filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(baseDir, p)
	}

	var auth resolvedK8sAuth
	foundCluster := false
	for _, cl := range kc.Clusters {
		if cl.Name != clusterName {
			continue
		}
		foundCluster = true
		if cl.Cluster.InsecureSkipTLSVerify {
			return resolvedK8sAuth{}, errors.New("kubeconfig insecure-skip-tls-verify is not supported")
		}
		server, err := validateK8sAPIServerURL(cl.Cluster.Server)
		if err != nil {
			return resolvedK8sAuth{}, fmt.Errorf("kubeconfig cluster %q: %w", clusterName, err)
		}
		auth.baseURL = server
		if cl.Cluster.CertificateAuthorityData != "" {
			caBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(cl.Cluster.CertificateAuthorityData))
			if err != nil {
				return resolvedK8sAuth{}, errors.New("decode kubeconfig certificate-authority-data: invalid base64")
			}
			auth.caData = caBytes
		} else if cl.Cluster.CertificateAuthority != "" {
			caBytes, err := os.ReadFile(resolveFile(strings.TrimSpace(cl.Cluster.CertificateAuthority)))
			if err != nil {
				return resolvedK8sAuth{}, fmt.Errorf("read kubeconfig certificate-authority: %w", err)
			}
			auth.caData = caBytes
		}
		break
	}
	if !foundCluster {
		return resolvedK8sAuth{}, fmt.Errorf("kubeconfig cluster %q not found", clusterName)
	}

	foundUser := false
	for _, u := range kc.Users {
		if u.Name != userName {
			continue
		}
		foundUser = true
		if len(u.User.Exec) > 0 {
			return resolvedK8sAuth{}, errors.New("unsupported kubeconfig auth plugin: exec")
		}
		if len(u.User.AuthProvider) > 0 {
			return resolvedK8sAuth{}, errors.New("unsupported kubeconfig auth plugin: auth-provider")
		}
		if u.User.Username != "" || u.User.Password != "" {
			return resolvedK8sAuth{}, errors.New("unsupported kubeconfig auth method: basic auth")
		}
		auth.staticToken = strings.TrimSpace(u.User.Token)
		if u.User.TokenFile != "" {
			auth.tokenFilePath = resolveFile(strings.TrimSpace(u.User.TokenFile))
		}
		if u.User.ClientCertificateData != "" {
			b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(u.User.ClientCertificateData))
			if err != nil {
				return resolvedK8sAuth{}, errors.New("decode kubeconfig client-certificate-data: invalid base64")
			}
			auth.clientCertData = b
		} else if u.User.ClientCertificate != "" {
			b, err := os.ReadFile(resolveFile(strings.TrimSpace(u.User.ClientCertificate)))
			if err != nil {
				return resolvedK8sAuth{}, fmt.Errorf("read kubeconfig client-certificate: %w", err)
			}
			auth.clientCertData = b
		}
		if u.User.ClientKeyData != "" {
			b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(u.User.ClientKeyData))
			if err != nil {
				return resolvedK8sAuth{}, errors.New("decode kubeconfig client-key-data: invalid base64")
			}
			auth.clientKeyData = b
		} else if u.User.ClientKey != "" {
			b, err := os.ReadFile(resolveFile(strings.TrimSpace(u.User.ClientKey)))
			if err != nil {
				return resolvedK8sAuth{}, fmt.Errorf("read kubeconfig client-key: %w", err)
			}
			auth.clientKeyData = b
		}
		break
	}
	if !foundUser {
		return resolvedK8sAuth{}, fmt.Errorf("kubeconfig user %q not found", userName)
	}

	hasCertPair := len(auth.clientCertData) > 0 && len(auth.clientKeyData) > 0
	if (len(auth.clientCertData) > 0) != (len(auth.clientKeyData) > 0) {
		return resolvedK8sAuth{}, errors.New("kubeconfig must specify both client certificate and client key")
	}
	if auth.staticToken == "" && auth.tokenFilePath == "" && !hasCertPair {
		return resolvedK8sAuth{}, errors.New("unsupported kubeconfig auth: expected token, tokenFile, or client certificate/key")
	}

	return auth, nil
}

func newK8sRESTClient(cfg K8sProvisionerConfig) (*k8sRESTClient, error) {
	auth := resolvedK8sAuth{
		baseURL:        strings.TrimRight(strings.TrimSpace(cfg.APIServerURL), "/"),
		caData:         cfg.CAData,
		staticToken:    strings.TrimSpace(cfg.BearerToken),
		tokenFilePath:  strings.TrimSpace(cfg.TokenFilePath),
		clientCertData: cfg.ClientCertData,
		clientKeyData:  cfg.ClientKeyData,
	}

	if auth.baseURL == "" && strings.TrimSpace(cfg.KubeconfigPath) != "" {
		var err error
		auth, err = loadKubeconfigAuth(strings.TrimSpace(cfg.KubeconfigPath))
		if err != nil {
			return nil, err
		}
	} else if auth.baseURL == "" {
		host := strings.TrimSpace(os.Getenv("KUBERNETES_SERVICE_HOST"))
		port := strings.TrimSpace(os.Getenv("KUBERNETES_SERVICE_PORT"))
		if host == "" || port == "" {
			return nil, errors.New("k8s in-cluster config unavailable: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be set (or configure KubeconfigPath)")
		}
		auth.baseURL = "https://" + net.JoinHostPort(host, port)

		if len(auth.caData) == 0 {
			caPath := strings.TrimSpace(cfg.CAFilePath)
			if caPath == "" {
				caPath = defaultK8sCAFilePath
			}
			var err error
			auth.caData, err = os.ReadFile(caPath)
			if err != nil {
				return nil, fmt.Errorf("read k8s in-cluster CA certificate: %w", err)
			}
		}
		if auth.staticToken == "" && auth.tokenFilePath == "" {
			auth.tokenFilePath = defaultK8sTokenFilePath
		}
	}

	validatedURL, err := validateK8sAPIServerURL(auth.baseURL)
	if err != nil {
		return nil, err
	}
	auth.baseURL = validatedURL

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		tlsCfg := &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
		if len(auth.caData) > 0 {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(auth.caData) {
				return nil, errors.New("k8s CA certificate PEM contains no valid certificates")
			}
			tlsCfg.RootCAs = pool
		}
		if len(auth.clientCertData) > 0 || len(auth.clientKeyData) > 0 {
			pair, err := tls.X509KeyPair(auth.clientCertData, auth.clientKeyData)
			if err != nil {
				return nil, fmt.Errorf("load k8s client certificate pair: %w", err)
			}
			tlsCfg.Certificates = []tls.Certificate{pair}
		}
		transport := &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			TLSClientConfig:       tlsCfg,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          16,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
		}
		httpClient = &http.Client{
			Transport: transport,
			Timeout:   30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("kubernetes API client does not follow HTTP redirects")
			},
		}
	}

	c := &k8sRESTClient{
		baseURL:       auth.baseURL,
		httpClient:    httpClient,
		staticToken:   auth.staticToken,
		tokenFilePath: auth.tokenFilePath,
		tokenCacheTTL: cfg.TokenCacheTTL,
	}

	if c.tokenFilePath != "" {
		if _, err := c.bearerToken(true); err != nil {
			return nil, fmt.Errorf("read k8s service account token: %w", err)
		}
	}

	return c, nil
}

func (c *k8sRESTClient) bearerToken(forceReload bool) (string, error) {
	if c.staticToken != "" {
		return c.staticToken, nil
	}
	if c.tokenFilePath == "" {
		return "", nil
	}

	c.tokenMu.Lock()
	defer c.tokenMu.Unlock()

	now := time.Now()
	if !forceReload && c.cachedToken != "" && now.Before(c.tokenExpiry) {
		return c.cachedToken, nil
	}

	raw, err := os.ReadFile(c.tokenFilePath)
	if err != nil {
		return "", err
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", errors.New("k8s service account token file is empty")
	}
	c.cachedToken = tok
	c.tokenExpiry = now.Add(c.tokenCacheTTL)
	return tok, nil
}

func (c *k8sRESTClient) doJSON(ctx context.Context, method, reqPath, contentType string, body any, out any) error {
	var bodyBytes []byte
	if body != nil {
		var err error
		bodyBytes, err = json.Marshal(body)
		if err != nil {
			return fmt.Errorf("marshal k8s request body: %w", err)
		}
	}

	statusCode, respBody, err := c.doRaw(ctx, method, reqPath, contentType, bodyBytes, false)
	if err != nil {
		return err
	}
	if statusCode == http.StatusUnauthorized && c.tokenFilePath != "" {
		statusCode, respBody, err = c.doRaw(ctx, method, reqPath, contentType, bodyBytes, true)
		if err != nil {
			return err
		}
	}

	if statusCode < 200 || statusCode >= 300 {
		return parseK8sError(statusCode, respBody)
	}

	if out != nil && len(respBody) > 0 {
		if err := json.Unmarshal(respBody, out); err != nil {
			return fmt.Errorf("decode k8s response: %w", err)
		}
	}
	return nil
}

func (c *k8sRESTClient) doRaw(ctx context.Context, method, reqPath, contentType string, bodyBytes []byte, forceTokenReload bool) (int, []byte, error) {
	var bodyReader io.Reader
	if bodyBytes != nil {
		bodyReader = bytes.NewReader(bodyBytes)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+reqPath, bodyReader)
	if err != nil {
		return 0, nil, fmt.Errorf("create k8s request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	tok, err := c.bearerToken(forceTokenReload)
	if err != nil {
		return 0, nil, fmt.Errorf("load k8s bearer token: %w", err)
	}
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("k8s http request failed: %w", err)
	}
	defer resp.Body.Close()

	limit := int64(4 * 1024 * 1024)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		limit = k8sMaxErrorBodyBytes
	}
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return resp.StatusCode, nil, fmt.Errorf("read k8s response body: %w", err)
	}
	return resp.StatusCode, respBody, nil
}

// parseK8sError extracts ONLY the HTTP status code and short machine-readable Status.reason.
// It deliberately discards Status.message and raw response bodies so admission webhooks or proxies
// can never leak Secret payloads into Control Plane errors or logs.
func parseK8sError(statusCode int, body []byte) error {
	var status struct {
		Reason string `json:"reason"`
	}
	reason := ""
	if len(body) > 0 && json.Unmarshal(body, &status) == nil {
		if candidate := strings.TrimSpace(status.Reason); k8sReasonRegexp.MatchString(candidate) {
			reason = candidate
		}
	}
	return &k8sAPIError{
		StatusCode: statusCode,
		Reason:     reason,
	}
}

// --- Minimal Kubernetes API JSON structs ---

type k8sObjectMeta struct {
	Name            string            `json:"name,omitempty"`
	Namespace       string            `json:"namespace,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
}

type k8sSecret struct {
	APIVersion string            `json:"apiVersion"`
	Kind       string            `json:"kind"`
	Metadata   k8sObjectMeta     `json:"metadata"`
	Type       string            `json:"type,omitempty"`
	Data       map[string]string `json:"data,omitempty"`
	StringData map[string]string `json:"stringData,omitempty"`
}

type k8sPersistentVolumeClaim struct {
	APIVersion string        `json:"apiVersion"`
	Kind       string        `json:"kind"`
	Metadata   k8sObjectMeta `json:"metadata"`
	Spec       k8sPVCSpec    `json:"spec"`
}

type k8sPVCSpec struct {
	AccessModes      []string                      `json:"accessModes"`
	StorageClassName *string                       `json:"storageClassName,omitempty"`
	Resources        k8sVolumeResourceRequirements `json:"resources"`
}

type k8sVolumeResourceRequirements struct {
	Requests map[string]string `json:"requests"`
}

type k8sStatefulSet struct {
	APIVersion string             `json:"apiVersion"`
	Kind       string             `json:"kind"`
	Metadata   k8sObjectMeta      `json:"metadata"`
	Spec       k8sStatefulSetSpec `json:"spec"`
}

type k8sStatefulSetSpec struct {
	ServiceName string             `json:"serviceName"`
	Replicas    *int32             `json:"replicas,omitempty"`
	Selector    k8sLabelSelector   `json:"selector"`
	Template    k8sPodTemplateSpec `json:"template"`
}

type k8sLabelSelector struct {
	MatchLabels map[string]string `json:"matchLabels"`
}

type k8sPodTemplateSpec struct {
	Metadata k8sObjectMeta `json:"metadata"`
	Spec     k8sPodSpec    `json:"spec"`
}

type k8sPodSpec struct {
	AutomountServiceAccountToken  *bool                     `json:"automountServiceAccountToken"`
	RuntimeClassName              *string                   `json:"runtimeClassName,omitempty"`
	TerminationGracePeriodSeconds *int64                    `json:"terminationGracePeriodSeconds,omitempty"`
	ImagePullSecrets              []k8sLocalObjectReference `json:"imagePullSecrets,omitempty"`
	SecurityContext               *k8sPodSecurityContext    `json:"securityContext,omitempty"`
	Containers                    []k8sContainer            `json:"containers"`
	Volumes                       []k8sVolume               `json:"volumes,omitempty"`
}

type k8sLocalObjectReference struct {
	Name string `json:"name"`
}

type k8sPodSecurityContext struct {
	RunAsNonRoot   *bool              `json:"runAsNonRoot,omitempty"`
	RunAsUser      *int64             `json:"runAsUser,omitempty"`
	RunAsGroup     *int64             `json:"runAsGroup,omitempty"`
	FSGroup        *int64             `json:"fsGroup,omitempty"`
	SeccompProfile *k8sSeccompProfile `json:"seccompProfile,omitempty"`
}

type k8sContainerSecurityContext struct {
	RunAsNonRoot             *bool              `json:"runAsNonRoot,omitempty"`
	RunAsUser                *int64             `json:"runAsUser,omitempty"`
	RunAsGroup               *int64             `json:"runAsGroup,omitempty"`
	AllowPrivilegeEscalation *bool              `json:"allowPrivilegeEscalation,omitempty"`
	Capabilities             *k8sCapabilities   `json:"capabilities,omitempty"`
	SeccompProfile           *k8sSeccompProfile `json:"seccompProfile,omitempty"`
}

type k8sCapabilities struct {
	Drop []string `json:"drop,omitempty"`
}

type k8sSeccompProfile struct {
	Type string `json:"type"`
}

type k8sContainer struct {
	Name            string                       `json:"name"`
	Image           string                       `json:"image"`
	ImagePullPolicy string                       `json:"imagePullPolicy,omitempty"`
	SecurityContext *k8sContainerSecurityContext `json:"securityContext,omitempty"`
	EnvFrom         []k8sEnvFromSource           `json:"envFrom,omitempty"`
	Env             []k8sEnvVar                  `json:"env,omitempty"`
	Resources       k8sResourceRequirements      `json:"resources,omitempty"`
	VolumeMounts    []k8sVolumeMount             `json:"volumeMounts,omitempty"`
}

type k8sEnvFromSource struct {
	SecretRef *k8sLocalObjectReference `json:"secretRef,omitempty"`
}

type k8sEnvVar struct {
	Name      string           `json:"name"`
	Value     string           `json:"value,omitempty"`
	ValueFrom *k8sEnvVarSource `json:"valueFrom,omitempty"`
}

type k8sEnvVarSource struct {
	FieldRef *k8sObjectFieldSelector `json:"fieldRef,omitempty"`
}

type k8sObjectFieldSelector struct {
	FieldPath string `json:"fieldPath"`
}

type k8sResourceRequirements struct {
	Requests map[string]string `json:"requests,omitempty"`
	Limits   map[string]string `json:"limits,omitempty"`
}

func computePodSpecHash(spec k8sPodSpec) string {
	raw, _ := json.Marshal(spec)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:16])
}

type k8sVolumeMount struct {
	Name      string `json:"name"`
	MountPath string `json:"mountPath"`
	SubPath   string `json:"subPath,omitempty"`
	ReadOnly  bool   `json:"readOnly,omitempty"`
}

type k8sVolume struct {
	Name                  string                    `json:"name"`
	PersistentVolumeClaim *k8sPVCVolumeSource       `json:"persistentVolumeClaim,omitempty"`
	ConfigMap             *k8sConfigMapVolumeSource `json:"configMap,omitempty"`
}

type k8sPVCVolumeSource struct {
	ClaimName string `json:"claimName"`
	ReadOnly  bool   `json:"readOnly,omitempty"`
}

type k8sConfigMapVolumeSource struct {
	Name     string         `json:"name"`
	Items    []k8sKeyToPath `json:"items,omitempty"`
	Optional *bool          `json:"optional,omitempty"`
}

type k8sKeyToPath struct {
	Key  string `json:"key"`
	Path string `json:"path"`
}
