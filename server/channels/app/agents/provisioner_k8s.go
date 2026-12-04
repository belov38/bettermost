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
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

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

	k8sRunnerAppLabel        = "bettermost-agent-runner"
	k8sManagedByLabel        = "bettermost"
	k8sSecretsHashAnnotation = "bettermost.io/secrets-hash"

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
	// ErrReservedSecretKey is returned when a caller attempts to set or delete a system-managed secret key.
	ErrReservedSecretKey = errors.New("cannot modify reserved system secret key")
	// ErrInvalidK8sResourceName is returned when an explicit Kubernetes resource name violates RFC 1123.
	ErrInvalidK8sResourceName = errors.New("invalid Kubernetes RFC 1123 resource name")
)

var (
	rfc1123LabelRegexp = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)
	posixEnvKeyRegexp  = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*$`)
)

// reservedSecretKeys lists environment keys owned by the Control Plane / Downward API
// that users must never overwrite or delete through SyncSecrets.
var reservedSecretKeys = map[string]struct{}{
	"BETTERMOST_RUNNER_TOKEN":   {},
	"BETTERMOST_SERVER_URL":     {},
	"BETTERMOST_WSS_URL":        {},
	"BETTERMOST_URL":            {},
	"BETTERMOST_ENVIRONMENT_ID": {},
	"BM_ENV_ID":                 {},
	"BETTERMOST_WORKSPACE_ROOT": {},
	"WORKSPACE_ROOT":            {},
	"BETTERMOST_STATE_DIR":      {},
	"HARNESS_STATE_DIR":         {},
	"POD_NAME":                  {},
	"BM_POD_NAME":               {},
	"POD_NAMESPACE":             {},
	"NODE_NAME":                 {},
	"BM_NODE_NAME":              {},
	"CODEX_HOME":                {},
	"CLAUDE_CONFIG_DIR":         {},
	"OPENCODE_HOME":             {},
}

// K8sProvisionerConfig configures the Kubernetes / k3s environment provisioner.
type K8sProvisionerConfig struct {
	// Explicit API server settings (for tests or standalone k3s clusters).
	// When APIServerURL is empty, in-cluster config is loaded from KUBERNETES_SERVICE_HOST,
	// KUBERNETES_SERVICE_PORT, TokenFilePath, and CAFilePath.
	APIServerURL string
	BearerToken  string
	CAData       []byte
	HTTPClient   *http.Client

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

	Logger mlog.LoggerIFace
}

// K8sProvisionerConfigFromModel builds a K8sProvisionerConfig from model.HarnessSettings and SiteURL.
func K8sProvisionerConfigFromModel(harness model.HarnessSettings, siteURL string, logger mlog.LoggerIFace) K8sProvisionerConfig {
	cfg := K8sProvisionerConfig{
		Namespace:           defaultK8sNamespace,
		RunnerImage:         defaultK8sRunnerImage,
		ImagePullPolicy:     defaultK8sImagePullPolicy,
		WorkspaceSizeGi:     defaultK8sWorkspaceSizeGi,
		CPURequest:          defaultK8sCPURequest,
		CPULimit:            defaultK8sCPULimit,
		MemoryRequest:       defaultK8sMemoryRequest,
		MemoryLimit:         defaultK8sMemoryLimit,
		RunnerServerURL:     strings.TrimSpace(siteURL),
		RunnerWSEndpointURL: strings.TrimSpace(model.SafeDereference(harness.RunnerWSEndpointURL)),
		Logger:              logger,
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
	}
	return cfg
}

// K8sProvisioner manages per-employee StatefulSet (0 <-> 1) + PVC + Secret resources via the
// Kubernetes REST API using only the Go standard library.
type K8sProvisioner struct {
	cfg    K8sProvisionerConfig
	client *k8sRESTClient
}

// NewK8sProvisioner initializes a Kubernetes / k3s provisioner from explicit or in-cluster config.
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

	restClient, err := newK8sRESTClient(cfg)
	if err != nil {
		return nil, err
	}

	return &K8sProvisioner{
		cfg:    cfg,
		client: restClient,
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

	labels := buildResourceLabels(env)

	if err := p.ensureSecret(ctx, names.secret, labels, rawToken); err != nil {
		return fmt.Errorf("ensure k8s secret %s: %w", names.secret, err)
	}
	if err := p.ensurePVC(ctx, names.pvc, labels); err != nil {
		return fmt.Errorf("ensure k8s pvc %s: %w", names.pvc, err)
	}
	if err := p.ensureStatefulSet(ctx, env, names, labels); err != nil {
		return fmt.Errorf("ensure k8s statefulset %s: %w", names.statefulSet, err)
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

func (p *K8sProvisioner) Wake(ctx context.Context, env *model.AgentEnvironment) error {
	names, err := resolveEnvResourceNames(env)
	if err != nil {
		return err
	}
	return p.scaleStatefulSet(ctx, names.statefulSet, 1)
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

	// Trigger a soft pod rollout ONLY when the StatefulSet is currently awake (replicas > 0),
	// so updating secrets on a suspended environment never wakes the pod.
	if err := p.maybeTriggerSecretsRollout(ctx, names.statefulSet, computeSecretsHash(finalData)); err != nil {
		return nil, err
	}

	return sortedUserSecretKeys(finalData), nil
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

	// Deterministic collision-resistant fallback capped at <= 63 chars.
	sum := sha256.Sum256([]byte(envID))
	suffix := hex.EncodeToString(sum[:4]) // 8 lowercase hex chars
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
	labels := map[string]string{
		"app.kubernetes.io/name":        k8sRunnerAppLabel,
		"app.kubernetes.io/managed-by":  k8sManagedByLabel,
		"bettermost.io/environment-id":  sanitizeK8sLabelValue(env.Id),
		"bettermost.io/owner-user-id":   sanitizeK8sLabelValue(env.OwnerUserId),
	}
	return labels
}

func validateSecretKey(key string) error {
	if key == "" || len(key) > k8sMaxSecretKeyLen || !posixEnvKeyRegexp.MatchString(key) {
		return fmt.Errorf("%w: %w", ErrInvalidSecretKey, store.NewErrInvalidInput("AgentEnvironmentSecret", "key", key))
	}
	if _, reserved := reservedSecretKeys[key]; reserved {
		return fmt.Errorf("%w: %w", ErrReservedSecretKey, store.NewErrInvalidInput("AgentEnvironmentSecret", "key", key))
	}
	return nil
}

func sortedUserSecretKeys(data map[string]string) []string {
	keys := make([]string, 0, len(data))
	for k := range data {
		if _, reserved := reservedSecretKeys[k]; reserved {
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

func resolveRunnerWSEndpoint(explicitWS, serverURL string) string {
	if ws := strings.TrimSpace(explicitWS); ws != "" {
		return ws
	}
	raw := strings.TrimSpace(serverURL)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
		// already a websocket scheme
	default:
		return ""
	}
	u.Path = strings.TrimRight(u.Path, "/") + k8sRunnerWSPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

func (p *K8sProvisioner) ensureSecret(ctx context.Context, name string, labels map[string]string, rawToken string) error {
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
	if rawToken != "" {
		secret.StringData = map[string]string{
			"BETTERMOST_RUNNER_TOKEN": rawToken,
		}
	}

	err := p.client.doJSON(ctx, http.MethodPost, p.secretsCollectionPath(), "application/json", &secret, nil)
	if err == nil {
		return nil
	}
	if !isK8sConflict(err) {
		return err
	}

	// Secret already exists: preserve existing user API keys while updating labels and runner token.
	if rawToken == "" {
		return nil
	}

	secretPath := p.secretPath(name)
	for attempt := 0; attempt < k8sSecretRetryAttempts; attempt++ {
		var existing k8sSecret
		if err := p.client.doJSON(ctx, http.MethodGet, secretPath, "", nil, &existing); err != nil {
			return err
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
		return err
	}
	return fmt.Errorf("exhausted conflict retries updating secret %s", name)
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

func (p *K8sProvisioner) ensureStatefulSet(ctx context.Context, env *model.AgentEnvironment, names k8sEnvResourceNames, labels map[string]string) error {
	sts := p.buildStatefulSet(env, names, labels)

	err := p.client.doJSON(ctx, http.MethodPost, p.statefulSetsCollectionPath(), "application/json", &sts, nil)
	if err == nil {
		return nil
	}
	if !isK8sConflict(err) {
		return err
	}

	// StatefulSet already exists: merge-patch mutable fields without touching immutable selector/serviceName.
	patch := map[string]any{
		"metadata": map[string]any{
			"labels": labels,
		},
		"spec": map[string]any{
			"replicas": sts.Spec.Replicas,
			"template": sts.Spec.Template,
		},
	}
	return p.client.doJSON(ctx, http.MethodPatch, p.statefulSetPath(names.statefulSet), "application/merge-patch+json", patch, nil)
}

func (p *K8sProvisioner) buildStatefulSet(env *model.AgentEnvironment, names k8sEnvResourceNames, labels map[string]string) k8sStatefulSet {
	workspaceRoot := strings.TrimSpace(env.WorkspaceRoot)
	if workspaceRoot == "" {
		workspaceRoot = "/workspace"
	}
	stateDir := path.Join(workspaceRoot, ".bettermost-runner")
	codexHome := path.Join(workspaceRoot, ".codex")
	claudeConfigDir := path.Join(workspaceRoot, ".claude")
	opencodeHome := path.Join(workspaceRoot, ".opencode")

	wsEndpoint := resolveRunnerWSEndpoint(p.cfg.RunnerWSEndpointURL, p.cfg.RunnerServerURL)
	serverURL := strings.TrimSpace(p.cfg.RunnerServerURL)
	if serverURL == "" {
		serverURL = wsEndpoint
	}

	envVars := []k8sEnvVar{
		{Name: "BETTERMOST_SERVER_URL", Value: serverURL},
	}
	if wsEndpoint != "" {
		envVars = append(envVars, k8sEnvVar{Name: "BETTERMOST_WSS_URL", Value: wsEndpoint})
	}
	envVars = append(envVars,
		k8sEnvVar{Name: "BETTERMOST_ENVIRONMENT_ID", Value: env.Id},
		k8sEnvVar{Name: "BETTERMOST_WORKSPACE_ROOT", Value: workspaceRoot},
		k8sEnvVar{Name: "BETTERMOST_STATE_DIR", Value: stateDir},
		k8sEnvVar{Name: "HARNESS_STATE_DIR", Value: stateDir},
		k8sEnvVar{Name: "CODEX_HOME", Value: codexHome},
		k8sEnvVar{Name: "CLAUDE_CONFIG_DIR", Value: claudeConfigDir},
		k8sEnvVar{Name: "OPENCODE_HOME", Value: opencodeHome},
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
				VolumeMounts: []k8sVolumeMount{
					{
						Name:      "workspace",
						MountPath: "/workspace",
					},
				},
			},
		},
		Volumes: []k8sVolume{
			{
				Name: "workspace",
				PersistentVolumeClaim: &k8sPVCVolumeSource{
					ClaimName: names.pvc,
				},
			},
		},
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
					Labels: labels,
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

func (p *K8sProvisioner) maybeTriggerSecretsRollout(ctx context.Context, stsName, secretsHash string) error {
	stsPath := p.statefulSetPath(stsName)
	var sts k8sStatefulSet
	err := p.client.doJSON(ctx, http.MethodGet, stsPath, "", nil, &sts)
	if isK8sNotFound(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("get k8s statefulset %s for secrets rollout: %w", stsName, err)
	}
	if sts.Spec.Replicas == nil || *sts.Spec.Replicas <= 0 {
		// Suspended environment: do NOT patch StatefulSet or wake the sleeping pod.
		return nil
	}
	if sts.Spec.Template.Metadata.Annotations != nil &&
		sts.Spec.Template.Metadata.Annotations[k8sSecretsHashAnnotation] == secretsHash {
		return nil
	}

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

// --- Pure stdlib Kubernetes REST client ---

type k8sAPIError struct {
	StatusCode int
	Reason     string
	Message    string
}

func (e *k8sAPIError) Error() string {
	if e.Reason != "" && e.Message != "" {
		return fmt.Sprintf("k8s api error (%d %s): %s", e.StatusCode, e.Reason, e.Message)
	}
	if e.Message != "" {
		return fmt.Sprintf("k8s api error (%d): %s", e.StatusCode, e.Message)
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

func newK8sRESTClient(cfg K8sProvisionerConfig) (*k8sRESTClient, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.APIServerURL), "/")
	caData := cfg.CAData
	staticToken := strings.TrimSpace(cfg.BearerToken)
	tokenFilePath := strings.TrimSpace(cfg.TokenFilePath)

	if baseURL == "" {
		host := strings.TrimSpace(os.Getenv("KUBERNETES_SERVICE_HOST"))
		port := strings.TrimSpace(os.Getenv("KUBERNETES_SERVICE_PORT"))
		if host == "" || port == "" {
			return nil, errors.New("k8s in-cluster config unavailable: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT must be set")
		}
		baseURL = "https://" + net.JoinHostPort(host, port)

		if len(caData) == 0 {
			caPath := strings.TrimSpace(cfg.CAFilePath)
			if caPath == "" {
				caPath = defaultK8sCAFilePath
			}
			var err error
			caData, err = os.ReadFile(caPath)
			if err != nil {
				return nil, fmt.Errorf("read k8s in-cluster CA certificate: %w", err)
			}
		}
		if staticToken == "" && tokenFilePath == "" {
			tokenFilePath = defaultK8sTokenFilePath
		}
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		tlsCfg := &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
		if len(caData) > 0 {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(caData) {
				return nil, errors.New("k8s CA certificate PEM contains no valid certificates")
			}
			tlsCfg.RootCAs = pool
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
		}
	}

	c := &k8sRESTClient{
		baseURL:       baseURL,
		httpClient:    httpClient,
		staticToken:   staticToken,
		tokenFilePath: tokenFilePath,
		tokenCacheTTL: cfg.TokenCacheTTL,
	}

	// Validate token readability eagerly at initialization time.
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
	// If backed by a projected ServiceAccount token file, refresh once on 401 in case of rotation.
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

	// Cap response size on errors to avoid unbounded memory reads; allow larger responses on 2xx.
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

func parseK8sError(statusCode int, body []byte) error {
	var status struct {
		Reason  string `json:"reason"`
		Message string `json:"message"`
	}
	if len(body) > 0 && json.Unmarshal(body, &status) == nil && (status.Reason != "" || status.Message != "") {
		return &k8sAPIError{
			StatusCode: statusCode,
			Reason:     status.Reason,
			Message:    status.Message,
		}
	}
	msg := strings.TrimSpace(string(body))
	if len(msg) > 256 {
		msg = msg[:256]
	}
	return &k8sAPIError{
		StatusCode: statusCode,
		Message:    msg,
	}
}

// --- Minimal Kubernetes API JSON structs (zero external dependencies) ---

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

type k8sVolumeMount struct {
	Name      string `json:"name"`
	MountPath string `json:"mountPath"`
}

type k8sVolume struct {
	Name                  string              `json:"name"`
	PersistentVolumeClaim *k8sPVCVolumeSource `json:"persistentVolumeClaim,omitempty"`
}

type k8sPVCVolumeSource struct {
	ClaimName string `json:"claimName"`
}
