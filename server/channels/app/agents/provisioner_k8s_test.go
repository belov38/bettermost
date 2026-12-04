// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type mockK8sSecret struct {
	APIVersion string            `json:"apiVersion"`
	Kind       string            `json:"kind"`
	Metadata   mockK8sMeta       `json:"metadata"`
	Type       string            `json:"type,omitempty"`
	Data       map[string]string `json:"data,omitempty"`
	StringData map[string]string `json:"stringData,omitempty"`
}

type mockK8sMeta struct {
	Name            string            `json:"name"`
	Namespace       string            `json:"namespace,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
}

type mockK8sServer struct {
	srv *httptest.Server

	mu                 sync.Mutex
	expectedToken      string
	secrets            map[string]map[string]any
	pvcs               map[string]map[string]any
	statefulSets       map[string]map[string]any
	requests           []mockK8sRequest
	secretPutConflicts int
	stsPatchCount      int
	deleteFailPath     string
}

type mockK8sRequest struct {
	Method      string
	Path        string
	ContentType string
	AuthHeader  string
	Body        []byte
}

func newMockK8sServer(t *testing.T, expectedToken string) (*mockK8sServer, []byte) {
	t.Helper()
	m := &mockK8sServer{
		expectedToken: expectedToken,
		secrets:       make(map[string]map[string]any),
		pvcs:          make(map[string]map[string]any),
		statefulSets:  make(map[string]map[string]any),
	}
	m.srv = httptest.NewTLSServer(http.HandlerFunc(m.handle))
	t.Cleanup(m.srv.Close)

	certPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: m.srv.Certificate().Raw,
	})
	return m, certPEM
}

func (m *mockK8sServer) setExpectedToken(tok string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.expectedToken = tok
}

func (m *mockK8sServer) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)

	m.mu.Lock()
	defer m.mu.Unlock()

	m.requests = append(m.requests, mockK8sRequest{
		Method:      r.Method,
		Path:        r.URL.Path,
		ContentType: r.Header.Get("Content-Type"),
		AuthHeader:  r.Header.Get("Authorization"),
		Body:        body,
	})

	if m.expectedToken != "" && r.Header.Get("Authorization") != "Bearer "+m.expectedToken {
		writeK8sError(w, http.StatusUnauthorized, "Unauthorized", "invalid bearer token")
		return
	}

	if m.deleteFailPath != "" && r.Method == http.MethodDelete && r.URL.Path == m.deleteFailPath {
		writeK8sError(w, http.StatusInternalServerError, "InternalError", "simulated delete failure")
		return
	}

	path := r.URL.Path
	switch {
	case strings.HasPrefix(path, "/api/v1/namespaces/") && strings.Contains(path, "/secrets"):
		m.handleSecrets(w, r, body)
	case strings.HasPrefix(path, "/api/v1/namespaces/") && strings.Contains(path, "/persistentvolumeclaims"):
		m.handlePVCs(w, r, body)
	case strings.HasPrefix(path, "/apis/apps/v1/namespaces/") && strings.HasSuffix(path, "/scale"):
		m.handleStatefulSetScale(w, r, body)
	case strings.HasPrefix(path, "/apis/apps/v1/namespaces/") && strings.Contains(path, "/statefulsets"):
		m.handleStatefulSets(w, r, body)
	default:
		writeK8sError(w, http.StatusNotFound, "NotFound", "unknown path: "+path)
	}
}

func (m *mockK8sServer) handleSecrets(w http.ResponseWriter, r *http.Request, body []byte) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	// api/v1/namespaces/{ns}/secrets or api/v1/namespaces/{ns}/secrets/{name}
	switch r.Method {
	case http.MethodPost:
		var obj map[string]any
		if err := json.Unmarshal(body, &obj); err != nil {
			writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
			return
		}
		meta, _ := obj["metadata"].(map[string]any)
		name, _ := meta["name"].(string)
		if _, exists := m.secrets[name]; exists {
			writeK8sError(w, http.StatusConflict, "AlreadyExists", "secret already exists")
			return
		}
		normalizeSecretData(obj)
		meta["resourceVersion"] = "1"
		m.secrets[name] = obj
		writeK8sJSON(w, http.StatusCreated, obj)

	case http.MethodGet:
		name := parts[len(parts)-1]
		obj, ok := m.secrets[name]
		if !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "secret not found")
			return
		}
		writeK8sJSON(w, http.StatusOK, obj)

	case http.MethodPut:
		name := parts[len(parts)-1]
		existing, ok := m.secrets[name]
		if !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "secret not found")
			return
		}
		if m.secretPutConflicts > 0 {
			m.secretPutConflicts--
			existingMeta, _ := existing["metadata"].(map[string]any)
			existingMeta["resourceVersion"] = "2"
			writeK8sError(w, http.StatusConflict, "Conflict", "resourceVersion mismatch")
			return
		}
		var obj map[string]any
		if err := json.Unmarshal(body, &obj); err != nil {
			writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
			return
		}
		normalizeSecretData(obj)
		meta, _ := obj["metadata"].(map[string]any)
		meta["resourceVersion"] = "3"
		m.secrets[name] = obj
		writeK8sJSON(w, http.StatusOK, obj)

	case http.MethodDelete:
		name := parts[len(parts)-1]
		if _, ok := m.secrets[name]; !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "secret not found")
			return
		}
		delete(m.secrets, name)
		writeK8sJSON(w, http.StatusOK, map[string]any{"status": "Success"})
	}
}

func normalizeSecretData(obj map[string]any) {
	data, _ := obj["data"].(map[string]any)
	if data == nil {
		data = make(map[string]any)
	}
	if sd, ok := obj["stringData"].(map[string]any); ok {
		for k, v := range sd {
			if s, ok := v.(string); ok {
				data[k] = base64.StdEncoding.EncodeToString([]byte(s))
			}
		}
		delete(obj, "stringData")
	}
	obj["data"] = data
}

func (m *mockK8sServer) handlePVCs(w http.ResponseWriter, r *http.Request, body []byte) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch r.Method {
	case http.MethodPost:
		var obj map[string]any
		if err := json.Unmarshal(body, &obj); err != nil {
			writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
			return
		}
		meta, _ := obj["metadata"].(map[string]any)
		name, _ := meta["name"].(string)
		if _, exists := m.pvcs[name]; exists {
			writeK8sError(w, http.StatusConflict, "AlreadyExists", "pvc already exists")
			return
		}
		m.pvcs[name] = obj
		writeK8sJSON(w, http.StatusCreated, obj)

	case http.MethodDelete:
		name := parts[len(parts)-1]
		if _, ok := m.pvcs[name]; !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "pvc not found")
			return
		}
		delete(m.pvcs, name)
		writeK8sJSON(w, http.StatusOK, map[string]any{"status": "Success"})
	}
}

func (m *mockK8sServer) handleStatefulSetScale(w http.ResponseWriter, r *http.Request, body []byte) {
	// apis/apps/v1/namespaces/{ns}/statefulsets/{name}/scale
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	name := parts[len(parts)-2]
	sts, ok := m.statefulSets[name]
	if !ok {
		writeK8sError(w, http.StatusNotFound, "NotFound", "statefulset not found")
		return
	}
	var patch struct {
		Spec struct {
			Replicas *int32 `json:"replicas"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(body, &patch); err != nil {
		writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
		return
	}
	if patch.Spec.Replicas != nil {
		spec, _ := sts["spec"].(map[string]any)
		spec["replicas"] = float64(*patch.Spec.Replicas)
	}
	writeK8sJSON(w, http.StatusOK, map[string]any{"spec": map[string]any{"replicas": patch.Spec.Replicas}})
}

func (m *mockK8sServer) handleStatefulSets(w http.ResponseWriter, r *http.Request, body []byte) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch r.Method {
	case http.MethodPost:
		var obj map[string]any
		if err := json.Unmarshal(body, &obj); err != nil {
			writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
			return
		}
		meta, _ := obj["metadata"].(map[string]any)
		name, _ := meta["name"].(string)
		if _, exists := m.statefulSets[name]; exists {
			writeK8sError(w, http.StatusConflict, "AlreadyExists", "statefulset already exists")
			return
		}
		m.statefulSets[name] = obj
		writeK8sJSON(w, http.StatusCreated, obj)

	case http.MethodGet:
		name := parts[len(parts)-1]
		obj, ok := m.statefulSets[name]
		if !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "statefulset not found")
			return
		}
		writeK8sJSON(w, http.StatusOK, obj)

	case http.MethodPatch:
		name := parts[len(parts)-1]
		existing, ok := m.statefulSets[name]
		if !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "statefulset not found")
			return
		}
		var patch map[string]any
		if err := json.Unmarshal(body, &patch); err != nil {
			writeK8sError(w, http.StatusBadRequest, "BadRequest", err.Error())
			return
		}
		mergeMaps(existing, patch)
		m.stsPatchCount++
		writeK8sJSON(w, http.StatusOK, existing)

	case http.MethodDelete:
		name := parts[len(parts)-1]
		if _, ok := m.statefulSets[name]; !ok {
			writeK8sError(w, http.StatusNotFound, "NotFound", "statefulset not found")
			return
		}
		delete(m.statefulSets, name)
		writeK8sJSON(w, http.StatusOK, map[string]any{"status": "Success"})
	}
}

func mergeMaps(dst, src map[string]any) {
	for k, v := range src {
		if srcMap, ok := v.(map[string]any); ok {
			if dstMap, ok := dst[k].(map[string]any); ok {
				mergeMaps(dstMap, srcMap)
				continue
			}
		}
		dst[k] = v
	}
}

func writeK8sJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeK8sError(w http.ResponseWriter, status int, reason, msg string) {
	writeK8sJSON(w, status, map[string]any{
		"kind":    "Status",
		"status":  "Failure",
		"reason":  reason,
		"message": msg,
		"code":    status,
	})
}

func TestK8sProvisioner_Kind(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "test-token")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL: mock.srv.URL,
		BearerToken:  "test-token",
		CAData:       caPEM,
		Namespace:    "bettermost-agents",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentProvisionerK8s, p.Kind())
}

func TestK8sProvisioner_EnsureEnvironment_CreatesHardenedResources(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "k8s-sa-token")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:     mock.srv.URL,
		BearerToken:      "k8s-sa-token",
		CAData:           caPEM,
		Namespace:        "bettermost-agents",
		RunnerImage:      "ghcr.io/bettermost/bettermost-runner:v1.2.3",
		ImagePullPolicy:  "Always",
		ImagePullSecret:  "ghcr-pull-secret",
		RuntimeClassName: "kata-fc",
		StorageClassName: "local-path",
		WorkspaceSizeGi:  25,
		CPURequest:       "750m",
		CPULimit:         "3000m",
		MemoryRequest:    "2Gi",
		MemoryLimit:      "6Gi",
		RunnerServerURL:  "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{
		Id:            "env1234567890abcdefghijklm",
		OwnerUserId:   "usr1234567890abcdefghijklm",
		WorkspaceRoot: "/workspace",
	}

	err = p.EnsureEnvironment(context.Background(), env, "raw-bearer-token-xyz")
	require.NoError(t, err)

	// Deterministic RFC 1123 names populated.
	expectedSts := "bm-agent-" + env.Id
	expectedSecret := "bm-agent-secret-" + env.Id
	expectedPVC := "bm-agent-pvc-" + env.Id
	assert.Equal(t, expectedSts, env.K8sStatefulSetName)
	assert.Equal(t, expectedSecret, env.K8sSecretName)
	assert.Equal(t, expectedPVC, env.K8sPVCName)

	mock.mu.Lock()
	defer mock.mu.Unlock()

	// Verify Secret.
	sec, ok := mock.secrets[expectedSecret]
	require.True(t, ok, "Secret must be created")
	assert.Equal(t, "Opaque", sec["type"])
	secData := sec["data"].(map[string]any)
	decodedTok, err := base64.StdEncoding.DecodeString(secData["BETTERMOST_RUNNER_TOKEN"].(string))
	require.NoError(t, err)
	assert.Equal(t, "raw-bearer-token-xyz", string(decodedTok))

	secLabels := sec["metadata"].(map[string]any)["labels"].(map[string]any)
	assert.Equal(t, "bettermost-agent-runner", secLabels["app.kubernetes.io/name"])
	assert.Equal(t, "bettermost", secLabels["app.kubernetes.io/managed-by"])
	assert.Equal(t, env.Id, secLabels["bettermost.io/environment-id"])
	assert.Equal(t, env.OwnerUserId, secLabels["bettermost.io/owner-user-id"])

	// Verify PVC.
	pvc, ok := mock.pvcs[expectedPVC]
	require.True(t, ok, "PVC must be created")
	pvcSpec := pvc["spec"].(map[string]any)
	assert.Equal(t, "local-path", pvcSpec["storageClassName"])
	assert.Equal(t, []any{"ReadWriteOnce"}, pvcSpec["accessModes"])
	storageReq := pvcSpec["resources"].(map[string]any)["requests"].(map[string]any)["storage"]
	assert.Equal(t, "25Gi", storageReq)

	// Verify StatefulSet.
	sts, ok := mock.statefulSets[expectedSts]
	require.True(t, ok, "StatefulSet must be created")
	stsSpec := sts["spec"].(map[string]any)
	assert.Equal(t, float64(1), stsSpec["replicas"])
	assert.Equal(t, expectedSts, stsSpec["serviceName"])

	tplSpec := stsSpec["template"].(map[string]any)["spec"].(map[string]any)
	// automountServiceAccountToken MUST be explicitly false!
	automount, exists := tplSpec["automountServiceAccountToken"]
	require.True(t, exists, "automountServiceAccountToken must be explicitly present")
	assert.Equal(t, false, automount)
	assert.Equal(t, "kata-fc", tplSpec["runtimeClassName"])
	assert.Equal(t, float64(30), tplSpec["terminationGracePeriodSeconds"])

	pullSecrets := tplSpec["imagePullSecrets"].([]any)
	require.Len(t, pullSecrets, 1)
	assert.Equal(t, "ghcr-pull-secret", pullSecrets[0].(map[string]any)["name"])

	podSC := tplSpec["securityContext"].(map[string]any)
	assert.Equal(t, true, podSC["runAsNonRoot"])
	assert.Equal(t, float64(1000), podSC["runAsUser"])
	assert.Equal(t, float64(1000), podSC["runAsGroup"])
	assert.Equal(t, float64(1000), podSC["fsGroup"])
	assert.Equal(t, "RuntimeDefault", podSC["seccompProfile"].(map[string]any)["type"])

	containers := tplSpec["containers"].([]any)
	require.Len(t, containers, 1)
	c := containers[0].(map[string]any)
	assert.Equal(t, "ghcr.io/bettermost/bettermost-runner:v1.2.3", c["image"])
	assert.Equal(t, "Always", c["imagePullPolicy"])

	cSC := c["securityContext"].(map[string]any)
	assert.Equal(t, false, cSC["allowPrivilegeEscalation"])
	assert.Equal(t, true, cSC["runAsNonRoot"])
	assert.Equal(t, []any{"ALL"}, cSC["capabilities"].(map[string]any)["drop"])
	assert.Equal(t, "RuntimeDefault", cSC["seccompProfile"].(map[string]any)["type"])

	// envFrom secretRef
	envFrom := c["envFrom"].([]any)
	require.Len(t, envFrom, 1)
	assert.Equal(t, expectedSecret, envFrom[0].(map[string]any)["secretRef"].(map[string]any)["name"])

	// env vars + Downward API
	envList := c["env"].([]any)
	envByName := make(map[string]map[string]any)
	for _, item := range envList {
		mItem := item.(map[string]any)
		envByName[mItem["name"].(string)] = mItem
	}
	assert.Equal(t, "https://chat.example.com", envByName["BETTERMOST_SERVER_URL"]["value"])
	assert.Equal(t, "wss://chat.example.com/api/v4/harness/runner/ws", envByName["BETTERMOST_WSS_URL"]["value"])
	assert.Equal(t, env.Id, envByName["BETTERMOST_ENVIRONMENT_ID"]["value"])
	assert.Equal(t, "/workspace", envByName["BETTERMOST_WORKSPACE_ROOT"]["value"])
	assert.Equal(t, "/workspace/.bettermost-runner", envByName["BETTERMOST_STATE_DIR"]["value"])
	assert.Equal(t, "/workspace/.bettermost-runner", envByName["HARNESS_STATE_DIR"]["value"])
	assert.Equal(t, "/workspace/.codex", envByName["CODEX_HOME"]["value"])
	assert.Equal(t, "/workspace/.claude", envByName["CLAUDE_CONFIG_DIR"]["value"])
	assert.Equal(t, "/workspace/.opencode", envByName["OPENCODE_HOME"]["value"])

	podNameRef := envByName["POD_NAME"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "metadata.name", podNameRef)
	podNSRef := envByName["POD_NAMESPACE"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "metadata.namespace", podNSRef)

	// Volume mount & PVC volume
	mounts := c["volumeMounts"].([]any)
	require.Len(t, mounts, 1)
	assert.Equal(t, "/workspace", mounts[0].(map[string]any)["mountPath"])
	vols := tplSpec["volumes"].([]any)
	require.Len(t, vols, 1)
	assert.Equal(t, expectedPVC, vols[0].(map[string]any)["persistentVolumeClaim"].(map[string]any)["claimName"])

	// Resources
	res := c["resources"].(map[string]any)
	assert.Equal(t, "750m", res["requests"].(map[string]any)["cpu"])
	assert.Equal(t, "2Gi", res["requests"].(map[string]any)["memory"])
	assert.Equal(t, "3000m", res["limits"].(map[string]any)["cpu"])
	assert.Equal(t, "6Gi", res["limits"].(map[string]any)["memory"])
}

func TestK8sProvisioner_EnsureEnvironment_OmitsRuntimeClassWhenEmpty(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envrunc1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	sts := mock.statefulSets["bm-agent-"+env.Id]
	tplSpec := sts["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
	_, hasRuntimeClass := tplSpec["runtimeClassName"]
	assert.False(t, hasRuntimeClass, "runtimeClassName must be omitted when empty (dev runc)")
}

func TestK8sProvisioner_EnsureEnvironment_IdempotentPreservesUserSecrets(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envidem1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "initial-token"))

	// Add a user secret directly.
	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-user-123"}, nil)
	require.NoError(t, err)

	// Re-run EnsureEnvironment with a rotated runner token: must succeed (409 handled) and keep OPENAI_API_KEY!
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "rotated-token"))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	sec := mock.secrets[env.K8sSecretName]
	data := sec["data"].(map[string]any)
	tokBytes, err := base64.StdEncoding.DecodeString(data["BETTERMOST_RUNNER_TOKEN"].(string))
	require.NoError(t, err)
	assert.Equal(t, "rotated-token", string(tokBytes))

	apiKeyBytes, err := base64.StdEncoding.DecodeString(data["OPENAI_API_KEY"].(string))
	require.NoError(t, err)
	assert.Equal(t, "sk-user-123", string(apiKeyBytes))
}

func TestK8sProvisioner_WakeAndSuspend(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envscale234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))

	// Suspend scales replicas 1 -> 0.
	require.NoError(t, p.Suspend(context.Background(), env))
	mock.mu.Lock()
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"])
	mock.mu.Unlock()

	// Wake scales replicas 0 -> 1.
	require.NoError(t, p.Wake(context.Background(), env))
	mock.mu.Lock()
	assert.Equal(t, float64(1), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"])
	mock.mu.Unlock()

	// Suspend on a non-existent StatefulSet (404) is a no-op without error.
	missingEnv := &model.AgentEnvironment{Id: "envmiss1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	assert.NoError(t, p.Suspend(context.Background(), missingEnv))
}

func TestK8sProvisioner_SyncSecrets_RejectsInvalidAndReservedKeys(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envsecval34567890123456789", OwnerUserId: "usr12345678901234567890123"}

	invalidKeys := []string{"", "lowercase", "1STARTS_WITH_DIGIT", "BAD-DASH", "BAD.DOT", "BAD SPACE", "FOO=BAR"}
	for _, k := range invalidKeys {
		_, err := p.SyncSecrets(context.Background(), env, map[string]string{k: "val"}, nil)
		require.Error(t, err, "expected invalid key %q to fail", k)
		assert.ErrorIs(t, err, ErrInvalidSecretKey)
		var inv *store.ErrInvalidInput
		assert.True(t, errors.As(err, &inv), "expected *store.ErrInvalidInput for %q", k)
	}

	reservedKeys := []string{
		"BETTERMOST_RUNNER_TOKEN",
		"BETTERMOST_SERVER_URL",
		"BETTERMOST_WSS_URL",
		"BETTERMOST_ENVIRONMENT_ID",
		"BETTERMOST_WORKSPACE_ROOT",
		"BETTERMOST_STATE_DIR",
		"HARNESS_STATE_DIR",
		"POD_NAME",
		"POD_NAMESPACE",
	}
	for _, k := range reservedKeys {
		_, err := p.SyncSecrets(context.Background(), env, map[string]string{k: "evil"}, nil)
		require.Error(t, err, "expected reserved key %q in set to fail", k)
		assert.ErrorIs(t, err, ErrReservedSecretKey)

		_, err = p.SyncSecrets(context.Background(), env, nil, []string{k})
		require.Error(t, err, "expected reserved key %q in del to fail", k)
		assert.ErrorIs(t, err, ErrReservedSecretKey)
	}

	// Ensure no HTTP calls were made for rejected inputs.
	mock.mu.Lock()
	assert.Empty(t, mock.requests)
	mock.mu.Unlock()
}

func TestK8sProvisioner_SyncSecrets_RetryConflictAndRolloutOnlyWhenAwake(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envsync1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "keep-me-token"))

	// Seed OLD_KEY first.
	keys, err := p.SyncSecrets(context.Background(), env, map[string]string{"OLD_KEY": "old"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"OLD_KEY"}, keys)

	// Trigger a 409 Conflict on the first PUT to verify optimistic retry.
	mock.mu.Lock()
	mock.secretPutConflicts = 1
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	keys, err = p.SyncSecrets(context.Background(), env, map[string]string{
		"OPENAI_API_KEY":    "sk-openai-value",
		"ANTHROPIC_API_KEY": "sk-anthropic-value",
	}, []string{"OLD_KEY"})
	require.NoError(t, err)
	// Sorted user keys only, never values and never BETTERMOST_RUNNER_TOKEN.
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	// Because replicas == 1, rollout annotation must be patched.
	assert.Equal(t, 1, mock.stsPatchCount)
	sts := mock.statefulSets[env.K8sStatefulSetName]
	ann := sts["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
	hash1, _ := ann["bettermost.io/secrets-hash"].(string)
	assert.NotEmpty(t, hash1)
	// Runner token must remain untouched.
	secData := mock.secrets[env.K8sSecretName]["data"].(map[string]any)
	rawTok, _ := base64.StdEncoding.DecodeString(secData["BETTERMOST_RUNNER_TOKEN"].(string))
	assert.Equal(t, "keep-me-token", string(rawTok))
	_, oldExists := secData["OLD_KEY"]
	assert.False(t, oldExists)
	mock.mu.Unlock()

	// Now suspend the StatefulSet (replicas == 0) and sync secrets again: must NOT patch StatefulSet or wake pod!
	require.NoError(t, p.Suspend(context.Background(), env))
	mock.mu.Lock()
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	keys, err = p.SyncSecrets(context.Background(), env, map[string]string{"GITHUB_TOKEN": "ghp_123"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	assert.Equal(t, 0, mock.stsPatchCount, "must NOT patch StatefulSet when replicas == 0")
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"], "must NOT wake sleeping pod")
	mock.mu.Unlock()
}

func TestK8sProvisioner_Destroy_DeletesAllAndIgnores404(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envdel12345678901234567890", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))

	require.NoError(t, p.Destroy(context.Background(), env))
	mock.mu.Lock()
	assert.Empty(t, mock.statefulSets)
	assert.Empty(t, mock.secrets)
	assert.Empty(t, mock.pvcs)
	mock.mu.Unlock()

	// Second Destroy (all 404) must succeed idempotently.
	require.NoError(t, p.Destroy(context.Background(), env))

	// Real server error on one resource still deletes others and returns error.
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-2"))
	mock.mu.Lock()
	mock.deleteFailPath = "/api/v1/namespaces/bettermost-agents/secrets/" + env.K8sSecretName
	mock.mu.Unlock()

	err = p.Destroy(context.Background(), env)
	require.Error(t, err)
	mock.mu.Lock()
	assert.Empty(t, mock.statefulSets, "StatefulSet should still be deleted despite Secret delete error")
	assert.Empty(t, mock.pvcs, "PVC should still be deleted despite Secret delete error")
	mock.mu.Unlock()
}

func TestK8sProvisioner_InClusterConfigAndTokenRotation(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "rotated-token-v1")

	addr := mock.srv.Listener.Addr().String()
	host, port, err := net.SplitHostPort(addr)
	require.NoError(t, err)

	t.Setenv("KUBERNETES_SERVICE_HOST", host)
	t.Setenv("KUBERNETES_SERVICE_PORT", port)

	tmpDir := t.TempDir()
	caPath := filepath.Join(tmpDir, "ca.crt")
	tokPath := filepath.Join(tmpDir, "token")
	require.NoError(t, os.WriteFile(caPath, caPEM, 0o600))
	require.NoError(t, os.WriteFile(tokPath, []byte("rotated-token-v1\n"), 0o600))

	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		Namespace:       "bettermost-agents",
		TokenFilePath:   tokPath,
		CAFilePath:      caPath,
		TokenCacheTTL:   20 * time.Millisecond,
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envincluster12345678901234", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))

	// Rotate SA token on disk and wait for cache TTL to expire.
	mock.setExpectedToken("rotated-token-v2")
	require.NoError(t, os.WriteFile(tokPath, []byte("rotated-token-v2\n"), 0o600))
	time.Sleep(35 * time.Millisecond)

	require.NoError(t, p.Suspend(context.Background(), env))
}

func TestK8sProvisioner_ResourceNamingValidation(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	// Long/mixed-case env ID still produces valid <= 63-char RFC 1123 names.
	longID := "UPPER_CASE_" + strings.Repeat("a", 80)
	env := &model.AgentEnvironment{Id: longID, OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok"))
	assert.LessOrEqual(t, len(env.K8sStatefulSetName), 63)
	assert.LessOrEqual(t, len(env.K8sSecretName), 63)
	assert.LessOrEqual(t, len(env.K8sPVCName), 63)
	assert.True(t, isValidRFC1123Label(env.K8sStatefulSetName))
	assert.True(t, isValidRFC1123Label(env.K8sSecretName))
	assert.True(t, isValidRFC1123Label(env.K8sPVCName))

	// Invalid explicit K8s resource name is rejected before hitting API.
	badEnv := &model.AgentEnvironment{
		Id:                 "envbad12345678901234567890",
		OwnerUserId:        "usr12345678901234567890123",
		K8sStatefulSetName: "../other-namespace/evil",
	}
	err = p.Wake(context.Background(), badEnv)
	require.Error(t, err)
}

func TestK8sProvisionerConfigFromModel(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	hs.K8s.Namespace = new("bettermost-agents")
	hs.K8s.RuntimeClassName = new("gvisor")
	hs.K8s.WorkspaceSizeGi = new(40)

	cfg := K8sProvisionerConfigFromModel(hs, "https://chat.bettermost.io/subpath/", nil)
	assert.Equal(t, "bettermost-agents", cfg.Namespace)
	assert.Equal(t, "gvisor", cfg.RuntimeClassName)
	assert.Equal(t, 40, cfg.WorkspaceSizeGi)
	assert.Equal(t, "https://chat.bettermost.io/subpath/", cfg.RunnerServerURL)
	assert.Equal(t, "wss://chat.bettermost.io/subpath/api/v4/harness/runner/ws", resolveRunnerWSEndpoint(cfg.RunnerWSEndpointURL, cfg.RunnerServerURL))

	hs.RunnerWSEndpointURL = new("wss://ws.internal.example/api/v4/harness/runner/ws")
	cfg2 := K8sProvisionerConfigFromModel(hs, "https://chat.bettermost.io", nil)
	assert.Equal(t, "wss://ws.internal.example/api/v4/harness/runner/ws", resolveRunnerWSEndpoint(cfg2.RunnerWSEndpointURL, cfg2.RunnerServerURL))
}

func TestK8sProvisioner_SyncSecrets_SkipsRolloutWhenHashUnchanged(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-agents",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envnochange123456789012345", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))

	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-same"}, nil)
	require.NoError(t, err)

	mock.mu.Lock()
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	// Re-sync identical value: hash did not change, so StatefulSet must NOT be patched again.
	keys, err := p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-same"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	assert.Equal(t, 0, mock.stsPatchCount, "must not trigger redundant rollout when secrets hash is unchanged")
	mock.mu.Unlock()
}

func TestK8sProvisioner_InClusterTokenReloadOn401AndNoTokenLeak(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok-v1")
	addr := mock.srv.Listener.Addr().String()
	host, port, err := net.SplitHostPort(addr)
	require.NoError(t, err)
	t.Setenv("KUBERNETES_SERVICE_HOST", host)
	t.Setenv("KUBERNETES_SERVICE_PORT", port)

	tmpDir := t.TempDir()
	caPath := filepath.Join(tmpDir, "ca.crt")
	tokPath := filepath.Join(tmpDir, "token")
	require.NoError(t, os.WriteFile(caPath, caPEM, 0o600))
	require.NoError(t, os.WriteFile(tokPath, []byte("tok-v1"), 0o600))

	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		Namespace:       "bettermost-agents",
		TokenFilePath:   tokPath,
		CAFilePath:      caPath,
		TokenCacheTTL:   10 * time.Minute, // long TTL to prove 401 forces immediate reload
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "env401retry123456789012345", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))

	// Server rotates expected token AND disk file updates before TTL expires -> 401 must trigger immediate reload & succeed.
	mock.setExpectedToken("tok-v2-super-secret")
	require.NoError(t, os.WriteFile(tokPath, []byte("tok-v2-super-secret"), 0o600))
	require.NoError(t, p.Wake(context.Background(), env))

	// When token is genuinely rejected, error must NOT leak the bearer token.
	mock.setExpectedToken("different-token")
	err = p.Wake(context.Background(), env)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "tok-v2-super-secret")
}

