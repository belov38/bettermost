// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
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
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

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
	customErrorPath    string
	customErrorStatus  int
	customErrorReason  string
	customErrorMessage string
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

	if m.customErrorPath != "" && r.URL.Path == m.customErrorPath {
		writeK8sError(w, m.customErrorStatus, m.customErrorReason, m.customErrorMessage)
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

func generateTestClientCert(t *testing.T) (certPEM, keyPEM []byte, certPool *x509.CertPool) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "bettermost-test-client"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	require.NoError(t, err)

	keyDER, err := x509.MarshalECPrivateKey(priv)
	require.NoError(t, err)

	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	pool := x509.NewCertPool()
	require.True(t, pool.AppendCertsFromPEM(certPEM))
	return certPEM, keyPEM, pool
}

func TestK8sProvisioner_Kind(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "test-token")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "test-token",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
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
		Namespace:        "bettermost-runners",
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
		WorkspaceRoot: "/workspace/project",
	}

	err = p.EnsureEnvironment(context.Background(), env, "raw-bearer-token-xyz")
	require.NoError(t, err)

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

	// Exact runner env contract + Downward API (no dead BETTERMOST_SERVER_URL / BETTERMOST_STATE_DIR)
	envList := c["env"].([]any)
	envByName := make(map[string]map[string]any)
	for _, item := range envList {
		mItem := item.(map[string]any)
		envByName[mItem["name"].(string)] = mItem
	}
	assert.NotContains(t, envByName, "BETTERMOST_SERVER_URL")
	assert.NotContains(t, envByName, "BETTERMOST_STATE_DIR")
	assert.Equal(t, "wss://chat.example.com/api/v4/harness/runner/ws", envByName["BETTERMOST_WSS_URL"]["value"])
	assert.Equal(t, env.Id, envByName["BETTERMOST_ENVIRONMENT_ID"]["value"])
	// Pod BETTERMOST_WORKSPACE_ROOT is always fixed to the /workspace PVC mount root.
	assert.Equal(t, "/workspace", envByName["BETTERMOST_WORKSPACE_ROOT"]["value"])
	// State and harness homes remain anchored on the /workspace PVC mount.
	assert.Equal(t, "/workspace/.bettermost-runner", envByName["HARNESS_STATE_DIR"]["value"])
	assert.Equal(t, "pinned", envByName["BM_ANTIGRAVITY_CLI_CHANNEL"]["value"])
	assert.Equal(t, "/workspace/.codex", envByName["CODEX_HOME"]["value"])
	assert.Equal(t, "/workspace/.claude", envByName["CLAUDE_CONFIG_DIR"]["value"])
	assert.Equal(t, "/workspace/.opencode", envByName["OPENCODE_HOME"]["value"])

	// Initial StatefulSet creation must stamp bettermost.io/secrets-hash annotation.
	tplMeta := stsSpec["template"].(map[string]any)["metadata"].(map[string]any)
	tplAnn, _ := tplMeta["annotations"].(map[string]any)
	assert.NotEmpty(t, tplAnn["bettermost.io/secrets-hash"])

	podNameRef := envByName["POD_NAME"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "metadata.name", podNameRef)
	podNSRef := envByName["POD_NAMESPACE"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "metadata.namespace", podNSRef)
	podUIDRef := envByName["POD_UID"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "metadata.uid", podUIDRef)
	nodeNameRef := envByName["NODE_NAME"]["valueFrom"].(map[string]any)["fieldRef"].(map[string]any)["fieldPath"]
	assert.Equal(t, "spec.nodeName", nodeNameRef)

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
		Namespace:       "bettermost-runners",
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

func TestK8sProvisioner_EnsureEnvironment_409DoesNotWakeSleepingStatefulSetAndPreservesUserSecrets(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envidem1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "initial-token"))

	// Add user secret, then suspend StatefulSet to replicas == 0.
	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-user-123"}, nil)
	require.NoError(t, err)
	require.NoError(t, p.Suspend(context.Background(), env))

	mock.mu.Lock()
	initialAnn := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
	initialHash, _ := initialAnn["bettermost.io/secrets-hash"].(string)
	mock.requests = nil
	mock.mu.Unlock()

	// Re-run EnsureEnvironment while suspended: must preserve user secret, update secrets-hash, AND NOT wake pod!
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "rotated-token"))

	mock.mu.Lock()
	defer mock.mu.Unlock()

	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"],
		"re-running EnsureEnvironment on 409 must NOT wake a suspended StatefulSet")

	// Verify the StatefulSet PATCH body contained no spec.replicas field and updated secrets-hash.
	var sawPatch bool
	for _, req := range mock.requests {
		if req.Method == http.MethodPatch && strings.HasSuffix(req.Path, "/statefulsets/"+env.K8sStatefulSetName) {
			sawPatch = true
			var body map[string]any
			require.NoError(t, json.Unmarshal(req.Body, &body))
			spec, _ := body["spec"].(map[string]any)
			_, hasReplicas := spec["replicas"]
			assert.False(t, hasReplicas, "409 StatefulSet reconciliation patch must NOT include spec.replicas")
			patchedAnn := spec["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
			patchedHash, _ := patchedAnn["bettermost.io/secrets-hash"].(string)
			assert.NotEmpty(t, patchedHash)
			assert.NotEqual(t, initialHash, patchedHash, "409 StatefulSet reconciliation must update secrets-hash for rotated token")
		}
	}
	assert.True(t, sawPatch)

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
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envscale234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))

	require.NoError(t, p.Suspend(context.Background(), env))
	mock.mu.Lock()
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"])
	mock.mu.Unlock()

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
		Namespace:       "bettermost-runners",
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
		"BETTERMOST_ALLOW_INSECURE_WS",
		"BETTERMOST_WSS_URL",
		"BETTERMOST_ENVIRONMENT_ID",
		"BETTERMOST_WORKSPACE_ROOT",
		"HARNESS_STATE_DIR",
		"BM_ANTIGRAVITY_CLI_CHANNEL",
		"BM_AUTO_UPDATE_PROVIDERS",
		"HARNESS_HEARTBEAT_MS",
		"BM_ENV_ID",
		"CODEX_BINARY_PATH",
		"CODEX_LAUNCH_ARGS",
		"CODEX_HOME",
		"CLAUDE_BIN",
		"CLAUDE_CONFIG_DIR",
		"OPENCODE_BIN",
		"OPENCODE_SERVER_URL",
		"OPENCODE_START_TIMEOUT_MS",
		"OPENCODE_HOME",
		"NODE_OPTIONS",
		"LD_PRELOAD",
		"XDG_CONFIG_HOME",
		"KUBERNETES_SERVICE_HOST",
		"POD_NAME",
		"POD_NAMESPACE",
		"POD_UID",
		"PATH",
		"HOME",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"SSL_CERT_FILE",
	}
	for _, k := range reservedKeys {
		_, err := p.SyncSecrets(context.Background(), env, map[string]string{k: "evil"}, nil)
		require.Error(t, err, "expected reserved key %q in set to fail", k)
		assert.ErrorIs(t, err, ErrReservedSecretKey)
		var inv *store.ErrInvalidInput
		assert.True(t, errors.As(err, &inv), "expected *store.ErrInvalidInput for reserved key %q", k)

		_, err = p.SyncSecrets(context.Background(), env, nil, []string{k})
		require.Error(t, err, "expected reserved key %q in del to fail", k)
		assert.ErrorIs(t, err, ErrReservedSecretKey)
	}

	mock.mu.Lock()
	assert.Empty(t, mock.requests)
	mock.mu.Unlock()
}

func TestK8sProvisioner_SyncSecrets_RetryConflictAndAlwaysUpdatesAnnotationWithoutWakingPod(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envsync1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "keep-me-token"))

	keys, err := p.SyncSecrets(context.Background(), env, map[string]string{"OLD_KEY": "old"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"OLD_KEY"}, keys)

	mock.mu.Lock()
	mock.secretPutConflicts = 1
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	keys, err = p.SyncSecrets(context.Background(), env, map[string]string{
		"OPENAI_API_KEY":    "sk-openai-value",
		"ANTHROPIC_API_KEY": "sk-anthropic-value",
	}, []string{"OLD_KEY"})
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	assert.Equal(t, 1, mock.stsPatchCount)
	sts := mock.statefulSets[env.K8sStatefulSetName]
	ann := sts["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
	hash1, _ := ann["bettermost.io/secrets-hash"].(string)
	assert.NotEmpty(t, hash1)
	secData := mock.secrets[env.K8sSecretName]["data"].(map[string]any)
	rawTok, _ := base64.StdEncoding.DecodeString(secData["BETTERMOST_RUNNER_TOKEN"].(string))
	assert.Equal(t, "keep-me-token", string(rawTok))
	_, oldExists := secData["OLD_KEY"]
	assert.False(t, oldExists)
	mock.mu.Unlock()

	// Suspend StatefulSet (replicas == 0) and sync secrets again:
	// MUST update secrets-hash annotation (so hash stays current across A->B->A rotations)
	// WITHOUT waking the sleeping pod (replicas MUST stay 0!).
	require.NoError(t, p.Suspend(context.Background(), env))
	mock.mu.Lock()
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	keys, err = p.SyncSecrets(context.Background(), env, map[string]string{"GITHUB_TOKEN": "ghp_123"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	assert.Equal(t, 1, mock.stsPatchCount, "must patch secrets-hash annotation even when replicas == 0")
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"], "must NOT wake sleeping pod")
	ann2 := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
	hash2, _ := ann2["bettermost.io/secrets-hash"].(string)
	assert.NotEmpty(t, hash2)
	assert.NotEqual(t, hash1, hash2)
	mock.mu.Unlock()
}

func TestK8sProvisioner_RotateRunnerToken(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envrot12345678901234567890", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "token-v1"))
	_, err = p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-keep"}, nil)
	require.NoError(t, err)
	require.NoError(t, p.Suspend(context.Background(), env))

	mock.mu.Lock()
	mock.secretPutConflicts = 1
	mock.stsPatchCount = 0
	mock.mu.Unlock()

	secretUpdated, err := p.RotateRunnerToken(context.Background(), env, "token-v2")
	require.NoError(t, err)
	assert.True(t, secretUpdated)

	mock.mu.Lock()
	defer mock.mu.Unlock()
	secData := mock.secrets[env.K8sSecretName]["data"].(map[string]any)
	gotTok, _ := base64.StdEncoding.DecodeString(secData["BETTERMOST_RUNNER_TOKEN"].(string))
	assert.Equal(t, "token-v2", string(gotTok))
	gotKey, _ := base64.StdEncoding.DecodeString(secData["OPENAI_API_KEY"].(string))
	assert.Equal(t, "sk-keep", string(gotKey))
	assert.Equal(t, 1, mock.stsPatchCount)
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"], "RotateRunnerToken must not wake sleeping pod")
}

func TestK8sProvisioner_Destroy_DeletesAllAndIgnores404(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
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

	require.NoError(t, p.Destroy(context.Background(), env))

	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-2"))
	mock.mu.Lock()
	mock.deleteFailPath = "/api/v1/namespaces/bettermost-runners/secrets/" + env.K8sSecretName
	mock.mu.Unlock()

	err = p.Destroy(context.Background(), env)
	require.Error(t, err)
	mock.mu.Lock()
	assert.Empty(t, mock.statefulSets)
	assert.Empty(t, mock.pvcs)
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
		Namespace:       "bettermost-runners",
		TokenFilePath:   tokPath,
		CAFilePath:      caPath,
		TokenCacheTTL:   20 * time.Millisecond,
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envincluster12345678901234", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))

	mock.setExpectedToken("rotated-token-v2")
	require.NoError(t, os.WriteFile(tokPath, []byte("rotated-token-v2\n"), 0o600))
	time.Sleep(35 * time.Millisecond)

	require.NoError(t, p.Suspend(context.Background(), env))
}

func TestK8sProvisioner_KubeconfigPath_TokenAndClientCert(t *testing.T) {
	t.Run("bearer token and certificate-authority-data", func(t *testing.T) {
		mock, caPEM := newMockK8sServer(t, "kubeconfig-bearer-tok")
		tmpDir := t.TempDir()
		kcPath := filepath.Join(tmpDir, "kubeconfig.yaml")
		kc := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: k3s-local
clusters:
  - name: k3s
    cluster:
      server: %s
      certificate-authority-data: %s
contexts:
  - name: k3s-local
    context:
      cluster: k3s
      user: provisioner
users:
  - name: provisioner
    user:
      token: kubeconfig-bearer-tok
`, mock.srv.URL, base64.StdEncoding.EncodeToString(caPEM))
		require.NoError(t, os.WriteFile(kcPath, []byte(kc), 0o600))

		p, err := NewK8sProvisioner(K8sProvisionerConfig{
			KubeconfigPath:  kcPath,
			Namespace:       "bettermost-runners",
			RunnerServerURL: "https://chat.example.com",
		})
		require.NoError(t, err)

		env := &model.AgentEnvironment{Id: "envkctok123456789012345678", OwnerUserId: "usr12345678901234567890123"}
		require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))
	})

	t.Run("client certificate and key data (mTLS)", func(t *testing.T) {
		clientCertPEM, clientKeyPEM, clientPool := generateTestClientCert(t)
		var sawClientCert bool
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.TLS != nil && len(r.TLS.PeerCertificates) > 0 {
				sawClientCert = true
			}
			writeK8sJSON(w, http.StatusOK, map[string]any{"spec": map[string]any{"replicas": 1}})
		}))
		srv.TLS = &tls.Config{
			ClientAuth: tls.RequireAndVerifyClientCert,
			ClientCAs:  clientPool,
			MinVersion: tls.VersionTLS12,
		}
		srv.StartTLS()
		t.Cleanup(srv.Close)

		caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
		tmpDir := t.TempDir()
		caFile := filepath.Join(tmpDir, "ca.crt")
		require.NoError(t, os.WriteFile(caFile, caPEM, 0o600))

		kcPath := filepath.Join(tmpDir, "kubeconfig-mtls.yaml")
		kc := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: mtls-ctx
clusters:
  - name: mtls
    cluster:
      server: %s
      certificate-authority: ca.crt
contexts:
  - name: mtls-ctx
    context:
      cluster: mtls
      user: mtls-user
users:
  - name: mtls-user
    user:
      client-certificate-data: %s
      client-key-data: %s
`, srv.URL,
			base64.StdEncoding.EncodeToString(clientCertPEM),
			base64.StdEncoding.EncodeToString(clientKeyPEM),
		)
		require.NoError(t, os.WriteFile(kcPath, []byte(kc), 0o600))

		p, err := NewK8sProvisioner(K8sProvisionerConfig{
			KubeconfigPath:  kcPath,
			Namespace:       "bettermost-runners",
			RunnerServerURL: "https://chat.example.com",
		})
		require.NoError(t, err)

		env := &model.AgentEnvironment{Id: "envkcmtls23456789012345678", OwnerUserId: "usr12345678901234567890123"}
		require.NoError(t, p.Wake(context.Background(), env))
		assert.True(t, sawClientCert)
	})

	t.Run("rejects unsupported exec auth plugin with clear error", func(t *testing.T) {
		tmpDir := t.TempDir()
		kcPath := filepath.Join(tmpDir, "kubeconfig-exec.yaml")
		kc := `apiVersion: v1
kind: Config
current-context: eks
clusters:
  - name: eks
    cluster:
      server: https://127.0.0.1:6443
contexts:
  - name: eks
    context:
      cluster: eks
      user: aws
users:
  - name: aws
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1beta1
        command: aws
`
		require.NoError(t, os.WriteFile(kcPath, []byte(kc), 0o600))

		_, err := NewK8sProvisioner(K8sProvisionerConfig{
			KubeconfigPath:  kcPath,
			Namespace:       "bettermost-runners",
			RunnerServerURL: "https://chat.example.com",
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "unsupported kubeconfig auth")
	})
}

func TestUnavailableK8sProvisioner_FailsClosedOnAllOperations(t *testing.T) {
	p := NewUnavailableK8sProvisioner(errors.New("cluster unreachable"))
	assert.Equal(t, model.AgentProvisionerK8s, p.Kind())

	env := &model.AgentEnvironment{Id: "envunavail2345678901234567", OwnerUserId: "usr12345678901234567890123"}
	ctx := context.Background()

	assert.ErrorIs(t, p.EnsureEnvironment(ctx, env, "tok"), ErrK8sProvisionerUnavailable)
	assert.ErrorIs(t, p.Wake(ctx, env), ErrK8sProvisionerUnavailable)
	assert.ErrorIs(t, p.Suspend(ctx, env), ErrK8sProvisionerUnavailable)
	_, err := p.SyncSecrets(ctx, env, map[string]string{"OPENAI_API_KEY": "sk-1"}, nil)
	assert.ErrorIs(t, err, ErrK8sProvisionerUnavailable)
	assert.ErrorIs(t, p.Destroy(ctx, env), ErrK8sProvisionerUnavailable)
	secretUpdated, err := p.RotateRunnerToken(ctx, env, "tok-2")
	assert.False(t, secretUpdated)
	assert.ErrorIs(t, err, ErrK8sProvisionerUnavailable)
}

func TestK8sProvisioner_KubeconfigParseErrorDoesNotLeakSecrets(t *testing.T) {
	tmpDir := t.TempDir()
	kcPath := filepath.Join(tmpDir, "broken-kubeconfig.yaml")
	secretToken := "super-secret-kubeconfig-token-999"
	secretKeyData := "SUPER_SECRET_CLIENT_KEY_DATA_888"
	brokenYAML := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: broken
users:
  - name: admin
    user:
      token: "%s"
      client-key-data: "%s"
    : [unterminated_yaml_syntax
`, secretToken, secretKeyData)
	require.NoError(t, os.WriteFile(kcPath, []byte(brokenYAML), 0o600))

	_, err := NewK8sProvisioner(K8sProvisionerConfig{
		KubeconfigPath:  kcPath,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid YAML/JSON syntax")
	assert.NotContains(t, err.Error(), secretToken, "kubeconfig parse error must NEVER leak token")
	assert.NotContains(t, err.Error(), secretKeyData, "kubeconfig parse error must NEVER leak client-key-data")
}

func TestK8sProvisioner_RejectsPlaintextNonLoopbackAPIServerURL(t *testing.T) {
	// Explicit non-loopback http:// rejected.
	_, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    "http://k8s.internal:6443",
		BearerToken:     "tok",
		RunnerServerURL: "https://chat.example.com",
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "plaintext http://")

	// Kubeconfig non-loopback http:// rejected.
	tmpDir := t.TempDir()
	kcPath := filepath.Join(tmpDir, "http-kubeconfig.yaml")
	kc := `apiVersion: v1
kind: Config
current-context: insecure
clusters:
  - name: insecure
    cluster:
      server: http://k8s.internal:6443
contexts:
  - name: insecure
    context:
      cluster: insecure
      user: admin
users:
  - name: admin
    user:
      token: some-tok
`
	require.NoError(t, os.WriteFile(kcPath, []byte(kc), 0o600))
	_, err = NewK8sProvisioner(K8sProvisionerConfig{
		KubeconfigPath:  kcPath,
		RunnerServerURL: "https://chat.example.com",
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "plaintext http://")

	// Loopback http://127.0.0.1 is allowed.
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    "http://127.0.0.1:16443",
		BearerToken:     "tok",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentProvisionerK8s, p.Kind())
}

func TestK8sProvisioner_ErrorNeverLeaksRawK8sBodyOrSecretValues(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "k8s-tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "k8s-tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envleak1234567890123456789", OwnerUserId: "usr12345678901234567890123"}
	leakedSecret := "sk-live-ULTRA-SENSITIVE-SECRET-99999"
	mock.mu.Lock()
	mock.customErrorPath = "/api/v1/namespaces/bettermost-runners/secrets"
	mock.customErrorStatus = http.StatusUnprocessableEntity
	mock.customErrorReason = "Invalid"
	mock.customErrorMessage = "admission webhook rejected secret value: " + leakedSecret
	mock.mu.Unlock()

	err = p.EnsureEnvironment(context.Background(), env, "runner-tok")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "422")
	assert.Contains(t, err.Error(), "Invalid")
	assert.NotContains(t, err.Error(), leakedSecret, "raw K8s Status.message must NEVER leak into returned error")
	assert.NotContains(t, err.Error(), "admission webhook")
}

func TestK8sProvisioner_EndpointAndWorkspaceRootValidation(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")

	// Empty server/ws URL must fail initialization.
	_, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL: mock.srv.URL,
		BearerToken:  "tok",
		CAData:       caPEM,
	})
	require.Error(t, err)

	// Plaintext non-loopback ws:// or http:// must fail initialization.
	_, err = NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		RunnerServerURL: "http://chat.example.com",
	})
	require.Error(t, err)

	_, err = NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:        mock.srv.URL,
		BearerToken:         "tok",
		CAData:              caPEM,
		RunnerWSEndpointURL: "ws://10.0.0.5:8065/api/v4/harness/runner/ws",
	})
	require.Error(t, err)

	// Loopback http://localhost is allowed and converts to ws://localhost/...
	pLoop, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		RunnerServerURL: "http://127.0.0.1:8065",
	})
	require.NoError(t, err)
	assert.Equal(t, "ws://127.0.0.1:8065/api/v4/harness/runner/ws", pLoop.wsEndpoint)

	// Invalid workspace_root outside /workspace, with .. traversal, $, or control chars must be rejected.
	badRoots := []string{"/etc", "/workspace-other", "/workspace/../etc", "relative/path", "/tmp/work", "/workspace/$(POD_NAME)", "/workspace/$HOME", "/workspace/bad\x00dir", "/workspace/bad\ndir"}
	for _, root := range badRoots {
		env := &model.AgentEnvironment{
			Id:            "envbadroot2345678901234567",
			OwnerUserId:   "usr12345678901234567890123",
			WorkspaceRoot: root,
		}
		err := pLoop.EnsureEnvironment(context.Background(), env, "tok")
		require.Error(t, err, "expected workspace_root %q to be rejected", root)
		assert.ErrorIs(t, err, ErrInvalidWorkspaceRoot)
		var inv *store.ErrInvalidInput
		assert.True(t, errors.As(err, &inv))
	}
}

func TestK8sProvisioner_ResourceNamingValidation(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	longID := "UPPER_CASE_" + strings.Repeat("a", 80)
	env := &model.AgentEnvironment{Id: longID, OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok"))
	assert.LessOrEqual(t, len(env.K8sStatefulSetName), 63)
	assert.LessOrEqual(t, len(env.K8sSecretName), 63)
	assert.LessOrEqual(t, len(env.K8sPVCName), 63)
	assert.True(t, isValidRFC1123Label(env.K8sStatefulSetName))
	assert.True(t, isValidRFC1123Label(env.K8sSecretName))
	assert.True(t, isValidRFC1123Label(env.K8sPVCName))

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
	hs.K8s.Namespace = new("bettermost-runners")
	hs.K8s.RuntimeClassName = new("gvisor")
	hs.K8s.WorkspaceSizeGi = new(40)
	hs.K8s.KubeconfigPath = new("/etc/rancher/k3s/k3s.yaml")

	cfg := K8sProvisionerConfigFromModel(hs, "https://chat.bettermost.io/subpath/", nil)
	assert.Equal(t, "bettermost-runners", cfg.Namespace)
	assert.Equal(t, "gvisor", cfg.RuntimeClassName)
	assert.Equal(t, 40, cfg.WorkspaceSizeGi)
	assert.Equal(t, "/etc/rancher/k3s/k3s.yaml", cfg.KubeconfigPath)
	assert.Equal(t, "https://chat.bettermost.io/subpath/", cfg.RunnerServerURL)
	wsURL, err := resolveAndValidateRunnerWSEndpoint(cfg.RunnerWSEndpointURL, cfg.RunnerServerURL)
	require.NoError(t, err)
	assert.Equal(t, "wss://chat.bettermost.io/subpath/api/v4/harness/runner/ws", wsURL)

	hs.RunnerWSEndpointURL = new("wss://ws.internal.example/api/v4/harness/runner/ws")
	cfg2 := K8sProvisionerConfigFromModel(hs, "https://chat.bettermost.io", nil)
	wsURL2, err := resolveAndValidateRunnerWSEndpoint(cfg2.RunnerWSEndpointURL, cfg2.RunnerServerURL)
	require.NoError(t, err)
	assert.Equal(t, "wss://ws.internal.example/api/v4/harness/runner/ws", wsURL2)
}

func TestK8sProvisioner_SyncSecrets_SkipsRolloutWhenHashUnchanged(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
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

	keys, err := p.SyncSecrets(context.Background(), env, map[string]string{"OPENAI_API_KEY": "sk-same"}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"OPENAI_API_KEY"}, keys)

	mock.mu.Lock()
	assert.Equal(t, 0, mock.stsPatchCount, "must not trigger redundant rollout when secrets hash is unchanged")
	mock.mu.Unlock()

	// Empty set/del performs a read-only key listing without mutating the Secret or StatefulSet.
	keys, err = p.SyncSecrets(context.Background(), env, nil, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"OPENAI_API_KEY"}, keys)
	mock.mu.Lock()
	assert.Equal(t, 0, mock.stsPatchCount, "read-only empty SyncSecrets must not patch StatefulSet")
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
		Namespace:       "bettermost-runners",
		TokenFilePath:   tokPath,
		CAFilePath:      caPath,
		TokenCacheTTL:   10 * time.Minute,
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "env401retry123456789012345", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "runner-tok"))

	mock.setExpectedToken("tok-v2-super-secret")
	require.NoError(t, os.WriteFile(tokPath, []byte("tok-v2-super-secret"), 0o600))
	require.NoError(t, p.Wake(context.Background(), env))

	mock.setExpectedToken("different-token")
	err = p.Wake(context.Background(), env)
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "tok-v2-super-secret")
}

func newTestK8sOrchestrator(t *testing.T) (*Orchestrator, *memHarnessStore, *fakeAppHost, *mockK8sServer, *K8sProvisioner) {
	t.Helper()
	mockK8s, caPEM := newMockK8sServer(t, "k8s-orch-tok")
	prov, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mockK8s.srv.URL,
		BearerToken:     "k8s-orch-tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	st := newMemHarnessStore()
	host := newFakeAppHost()
	orch := NewOrchestrator(OrchestratorConfig{
		Store:                 st,
		Host:                  host,
		Provisioner:           prov,
		NodeID:                "node-k8s-1",
		DisconnectGracePeriod: 100 * time.Millisecond,
	})
	t.Cleanup(orch.Shutdown)
	return orch, st, host, mockK8s, prov
}

func TestOrchestrator_K8s_StartTurnAutoWakesSuspendedEnvAndDispatchesOnReconnect(t *testing.T) {
	orch, st, host, mockK8s, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, rawToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	require.NotEmpty(t, rawToken)

	// Create a thread (without initial prompt), then suspend environment to replicas == 0.
	thread, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Wake test thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)

	_, err = orch.SuspendEnvironment(rctx, ownerID, false)
	require.NoError(t, err)
	mockK8s.mu.Lock()
	assert.Equal(t, float64(0), mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"])
	mockK8s.mu.Unlock()

	// StartTurn while suspended -> saves queued run AND automatically wakes StatefulSet 0 -> 1!
	run, err := orch.StartTurn(rctx, thread.Id, StartTurnRequest{
		Prompt: "auto-wake and execute this prompt",
	})
	require.NoError(t, err)
	require.NotNil(t, run)
	assert.Equal(t, model.AgentRunStatusQueued, run.Status)

	mockK8s.mu.Lock()
	assert.Equal(t, float64(1), mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"],
		"StartTurn must auto-wake suspended K8s StatefulSet to replicas=1")
	mockK8s.mu.Unlock()

	updatedEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusWaking, updatedEnv.Status)

	// Runner reconnects -> queued turn is dispatched automatically!
	_, _, cmds := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
		},
	})
	startCmd := waitForCmd(t, cmds, MsgServerStartTurn)
	var payload ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startCmd.Payload, &payload))
	assert.Equal(t, run.Id, payload.RunID)
	assert.Equal(t, "auto-wake and execute this prompt", payload.Prompt)

	// Verify transient Wake failure does NOT fail StartTurn, AND background retry re-wakes
	// once K8s recovers so the queued run is automatically dispatched on reconnect!
	_, err = orch.SuspendEnvironment(rctx, ownerID, true)
	require.NoError(t, err)
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = "/apis/apps/v1/namespaces/bettermost-runners/statefulsets/bm-agent-" + env.Id + "/scale"
	mockK8s.customErrorStatus = http.StatusServiceUnavailable
	mockK8s.customErrorReason = "ServiceUnavailable"
	mockK8s.mu.Unlock()

	run2, err := orch.StartTurn(rctx, thread.Id, StartTurnRequest{Prompt: "queued despite transient wake error"})
	require.NoError(t, err)
	require.NotNil(t, run2)
	assert.Equal(t, model.AgentRunStatusQueued, run2.Status)

	// Clear transient K8s 503 -> scheduled wake retry automatically scales replicas 0 -> 1!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = ""
	mockK8s.mu.Unlock()

	require.Eventually(t, func() bool {
		mockK8s.mu.Lock()
		defer mockK8s.mu.Unlock()
		return mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"] == float64(1)
	}, 2*time.Second, 20*time.Millisecond, "queued drain retry must re-trigger Wake after transient failure")

	// Runner reconnects -> run2 is dispatched automatically!
	_, _, cmds2 := connectTestRunner(t, orch.Gateway(), rawToken, env.Id, []*model.AgentProviderInstance{
		{
			DriverKind:  model.AgentDriverCodex,
			InstanceKey: "default",
			DisplayName: "Codex",
			Enabled:     true,
			Status:      "ready",
			AuthStatus:  model.AgentAuthStatusAuthenticated,
		},
	})
	startCmd2 := waitForCmd(t, cmds2, MsgServerStartTurn)
	var payload2 ServerStartTurnPayload
	require.NoError(t, json.Unmarshal(startCmd2.Payload, &payload2))
	assert.Equal(t, run2.Id, payload2.RunID)
	assert.Equal(t, "queued despite transient wake error", payload2.Prompt)
}

func TestOrchestrator_K8s_SuspendEnvironmentByID_GuardsActivityActiveRunsAndEnvID(t *testing.T) {
	orch, st, host, mockK8s, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	past := model.GetMillis() - 40*60_000
	require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-k8s-1", past))
	st.mu.Lock()
	st.envs[env.Id].LastActivityAt = 0
	st.envs[env.Id].CreateAt = past
	st.mu.Unlock()

	// 1a. expectedLastActivityAt == 0 fails once TouchEnvironmentActivity has run!
	newer := past + 10_000
	require.NoError(t, st.TouchEnvironmentActivity(rctx, env.Id, newer))
	err = orch.SuspendEnvironmentByID(rctx, env.Id, 0, false)
	assert.ErrorIs(t, err, ErrActiveRunsExist)

	// 1b. Stale non-zero expectedLastActivityAt also rejected.
	err = orch.SuspendEnvironmentByID(rctx, env.Id, past, false)
	assert.ErrorIs(t, err, ErrActiveRunsExist)
	mockK8s.mu.Lock()
	assert.Equal(t, float64(1), mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"])
	mockK8s.mu.Unlock()

	// 2. Active run present -> ErrActiveRunsExist.
	thread, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Active run guard",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	run, err := st.SaveRun(rctx, &model.AgentRun{
		AgentThreadId: thread.Id,
		DriverKind:    model.AgentDriverCodex,
		Status:        model.AgentRunStatusQueued,
	})
	require.NoError(t, err)
	err = orch.SuspendEnvironmentByID(rctx, env.Id, newer, false)
	assert.ErrorIs(t, err, ErrActiveRunsExist)

	// Mark run completed so env becomes eligible.
	require.NoError(t, st.UpdateRunStatus(rctx, run.Id, model.AgentRunStatusCompleted, "", "", "", nil, model.GetMillis()))

	// 3. Provisioner mismatch (BYO orchestrator asked to suspend K8s env) -> ErrProvisionerMismatch.
	byoOrch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
		NodeID:      "node-byo",
	})
	t.Cleanup(byoOrch.Shutdown)
	err = byoOrch.SuspendEnvironmentByID(rctx, env.Id, newer, false)
	assert.ErrorIs(t, err, ErrProvisionerMismatch)

	// 4. Unknown / deleted envID -> store.ErrNotFound (never suspends a recreated env by owner).
	err = orch.SuspendEnvironmentByID(rctx, model.NewId(), newer, false)
	var nf *store.ErrNotFound
	assert.True(t, errors.As(err, &nf))

	// 5. K8s Suspend failure after atomic DB claim rolls DB status back to degraded for retry!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = "/apis/apps/v1/namespaces/bettermost-runners/statefulsets/bm-agent-" + env.Id + "/scale"
	mockK8s.customErrorStatus = http.StatusServiceUnavailable
	mockK8s.customErrorReason = "ServiceUnavailable"
	mockK8s.mu.Unlock()

	err = orch.SuspendEnvironmentByID(rctx, env.Id, newer, false)
	require.Error(t, err)
	rolledBackEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusDegraded, rolledBackEnv.Status)

	// 6. Clear K8s error -> retry succeeds (status=degraded is eligible), scales to 0, sets status=suspended!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = ""
	mockK8s.mu.Unlock()

	require.NoError(t, orch.SuspendEnvironmentByID(rctx, env.Id, newer, false))
	mockK8s.mu.Lock()
	assert.Equal(t, float64(0), mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"])
	mockK8s.mu.Unlock()
	suspendedEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusSuspended, suspendedEnv.Status)
}

func TestOrchestrator_K8s_EnsureRetryFromErrorAndDeleteRetryAfterDestroyFailure(t *testing.T) {
	orch, st, host, mockK8s, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	// Fail initial EnsureEnvironment -> DB row ends up in status=error.
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = "/api/v1/namespaces/bettermost-runners/secrets"
	mockK8s.customErrorStatus = http.StatusServiceUnavailable
	mockK8s.customErrorReason = "ServiceUnavailable"
	mockK8s.mu.Unlock()

	_, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.Error(t, err)

	errEnv, err := st.GetEnvironmentByOwner(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusError, errEnv.Status)
	oldHash := errEnv.AuthTokenHash

	// Clear K8s failure -> retrying EnsureUserEnvironment re-provisions, rotates token, and clears error status!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = ""
	mockK8s.mu.Unlock()

	recovered, freshToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	require.NotEmpty(t, freshToken)
	assert.Equal(t, errEnv.Id, recovered.Id)
	assert.Equal(t, model.AgentEnvStatusProvisioning, recovered.Status)
	assert.NotEqual(t, oldHash, recovered.AuthTokenHash)
	assert.Equal(t, HashToken(freshToken), recovered.AuthTokenHash)

	// Verify BYO orchestrator refuses to delete a K8s environment.
	byoOrch := NewOrchestrator(OrchestratorConfig{
		Store:       st,
		Host:        host,
		Provisioner: NewBYOProvisioner(),
		NodeID:      "node-byo",
	})
	t.Cleanup(byoOrch.Shutdown)
	err = byoOrch.DeleteUserEnvironment(rctx, ownerID)
	assert.ErrorIs(t, err, ErrProvisionerMismatch)

	// Simulate Destroy failure -> DeleteUserEnvironment returns error and keeps DB row for retry!
	mockK8s.mu.Lock()
	mockK8s.deleteFailPath = "/api/v1/namespaces/bettermost-runners/persistentvolumeclaims/bm-agent-pvc-" + recovered.Id
	mockK8s.mu.Unlock()

	err = orch.DeleteUserEnvironment(rctx, ownerID)
	require.Error(t, err)
	stillExists, getErr := st.GetEnvironment(rctx, recovered.Id)
	require.NoError(t, getErr, "DB row must remain intact when K8s Destroy fails so retry can clean up")
	assert.Equal(t, recovered.Id, stillExists.Id)

	// Clear Destroy failure -> retry succeeds and soft-deletes DB row!
	mockK8s.mu.Lock()
	mockK8s.deleteFailPath = ""
	mockK8s.mu.Unlock()

	require.NoError(t, orch.DeleteUserEnvironment(rctx, ownerID))
	_, getErr = st.GetEnvironment(rctx, recovered.Id)
	var nf *store.ErrNotFound
	assert.True(t, errors.As(getErr, &nf))
}

func TestOrchestrator_K8s_RotateEnvironmentTokenSyncsSecretAndPreservesDBOnFailure(t *testing.T) {
	orch, st, host, mockK8s, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, origToken, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	_, err = orch.SuspendEnvironment(rctx, ownerID, false)
	require.NoError(t, err)

	origHash := HashToken(origToken)

	// Case 1: K8s Secret failure before Secret is written -> DB token hash MUST roll back to origHash!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = "/api/v1/namespaces/bettermost-runners/secrets/bm-agent-secret-" + env.Id
	mockK8s.customErrorStatus = http.StatusInternalServerError
	mockK8s.customErrorReason = "InternalError"
	mockK8s.mu.Unlock()

	_, _, err = orch.RotateEnvironmentToken(rctx, ownerID)
	require.Error(t, err)
	dbEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, origHash, dbEnv.AuthTokenHash, "DB auth token hash must roll back when K8s secret was not updated")

	// Case 2: K8s Secret write succeeds, StatefulSet rollout PATCH fails -> DB MUST stay on newHash (matching Secret)!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = "/apis/apps/v1/namespaces/bettermost-runners/statefulsets/bm-agent-" + env.Id
	mockK8s.customErrorStatus = http.StatusServiceUnavailable
	mockK8s.customErrorReason = "ServiceUnavailable"
	mockK8s.mu.Unlock()

	_, _, err = orch.RotateEnvironmentToken(rctx, ownerID)
	require.Error(t, err)
	dbEnvAfterPartial, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	mockK8s.mu.Lock()
	secDataPartial := mockK8s.secrets["bm-agent-secret-"+env.Id]["data"].(map[string]any)
	decodedPartial, err := base64.StdEncoding.DecodeString(secDataPartial["BETTERMOST_RUNNER_TOKEN"].(string))
	mockK8s.mu.Unlock()
	require.NoError(t, err)
	assert.Equal(t, HashToken(string(decodedPartial)), dbEnvAfterPartial.AuthTokenHash,
		"when K8s Secret already updated and only rollout failed, DB hash must remain aligned with K8s Secret")

	// Case 3: Clear error -> rotation updates K8s Secret + DB hash WITHOUT waking sleeping pod!
	mockK8s.mu.Lock()
	mockK8s.customErrorPath = ""
	mockK8s.mu.Unlock()

	rotatedEnv, newToken, err := orch.RotateEnvironmentToken(rctx, ownerID)
	require.NoError(t, err)
	require.NotEmpty(t, newToken)
	assert.NotEqual(t, origToken, newToken)
	assert.Equal(t, HashToken(newToken), rotatedEnv.AuthTokenHash)

	mockK8s.mu.Lock()
	defer mockK8s.mu.Unlock()
	secData := mockK8s.secrets["bm-agent-secret-"+env.Id]["data"].(map[string]any)
	decoded, err := base64.StdEncoding.DecodeString(secData["BETTERMOST_RUNNER_TOKEN"].(string))
	require.NoError(t, err)
	assert.Equal(t, newToken, string(decoded))
	assert.Equal(t, float64(0), mockK8s.statefulSets["bm-agent-"+env.Id]["spec"].(map[string]any)["replicas"],
		"RotateEnvironmentToken must NOT wake a suspended pod")
}

func TestOrchestrator_K8s_WakeEnvironmentUpdatesLastActivityAt(t *testing.T) {
	orch, st, host, _, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)

	stale := model.GetMillis() - 120*60_000
	st.mu.Lock()
	st.envs[env.Id].LastActivityAt = stale
	st.envs[env.Id].CreateAt = stale
	st.mu.Unlock()

	_, err = orch.SuspendEnvironment(rctx, ownerID, false)
	require.NoError(t, err)

	beforeWake := model.GetMillis()
	woken, err := orch.WakeEnvironment(rctx, ownerID)
	require.NoError(t, err)
	assert.Equal(t, model.AgentEnvStatusWaking, woken.Status)
	assert.GreaterOrEqual(t, woken.LastActivityAt, beforeWake)

	dbEnv, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.GreaterOrEqual(t, dbEnv.LastActivityAt, beforeWake, "WakeEnvironment must touch LastActivityAt in DB")
}

func TestOrchestrator_K8s_UpdateUserEnvironmentWorkspaceAndValidation(t *testing.T) {
	orch, st, host, mockK8s, _ := newTestK8sOrchestrator(t)
	rctx := request.EmptyContext(host.Logger())
	ownerID := model.NewId()

	env, _, err := orch.EnsureUserEnvironment(rctx, ownerID)
	require.NoError(t, err)
	_, err = orch.SuspendEnvironment(rctx, ownerID, false)
	require.NoError(t, err)

	// Existing thread created with default /workspace.
	oldThread, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "Old thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	assert.Equal(t, "/workspace", oldThread.Cwd)

	mockK8s.mu.Lock()
	mockK8s.requests = nil
	mockK8s.mu.Unlock()

	// 1. Invalid workspace root (outside /workspace or containing $(VAR)) -> rejected cleanly.
	for _, bad := range []string{"/etc/passwd", "/workspace/$(POD_NAME)"} {
		badCopy := bad
		_, err = orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{WorkspaceRoot: &badCopy})
		require.Error(t, err)
		assert.ErrorIs(t, err, ErrInvalidWorkspaceRoot)
		var inv *store.ErrInvalidInput
		assert.True(t, errors.As(err, &inv))
	}

	// 2. Invalid idle_suspend_minutes (-1) combined with valid workspace_root -> rejected before DB or K8s!
	badIdle := -1
	validRoot := "/workspace/monorepo"
	_, err = orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{
		IdleSuspendMinutes: &badIdle,
		WorkspaceRoot:      &validRoot,
	})
	require.Error(t, err)
	unchanged, err := st.GetEnvironment(rctx, env.Id)
	require.NoError(t, err)
	assert.Equal(t, "/workspace", unchanged.WorkspaceRoot)
	mockK8s.mu.Lock()
	assert.Empty(t, mockK8s.requests, "rejected UpdateUserEnvironment must never call K8s API")
	mockK8s.mu.Unlock()

	// 3. Valid workspace_root update -> updates DB default CWD without mutating pod PVC mount root!
	updated, err := orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{WorkspaceRoot: &validRoot})
	require.NoError(t, err)
	assert.Equal(t, "/workspace/monorepo", updated.WorkspaceRoot)

	// Old thread keeps its /workspace cwd, new thread inherits /workspace/monorepo, pod stays at /workspace!
	reloadedOld, err := st.GetThread(rctx, oldThread.Id)
	require.NoError(t, err)
	assert.Equal(t, "/workspace", reloadedOld.Cwd)

	newThread, _, err := orch.CreateThread(rctx, ownerID, CreateThreadRequest{
		Title:      "New thread",
		DriverKind: model.AgentDriverCodex,
	})
	require.NoError(t, err)
	assert.Equal(t, "/workspace/monorepo", newThread.Cwd)

	mockK8s.mu.Lock()
	for _, req := range mockK8s.requests {
		assert.Equal(t, http.MethodGet, req.Method, "updating default workspace_root when already /workspace must not trigger StatefulSet rollout")
	}
	sts := mockK8s.statefulSets["bm-agent-"+env.Id]
	assert.Equal(t, float64(0), sts["spec"].(map[string]any)["replicas"])
	containers := sts["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)
	envList := containers[0].(map[string]any)["env"].([]any)
	var gotRoot string
	for _, item := range envList {
		m := item.(map[string]any)
		if m["name"] == "BETTERMOST_WORKSPACE_ROOT" {
			gotRoot, _ = m["value"].(string)
		}
	}
	assert.Equal(t, "/workspace", gotRoot)

	// 4. Simulate a legacy StatefulSet still rooted at /workspace/project-a -> UpdateUserEnvironment normalizes it to /workspace!
	for _, item := range envList {
		m := item.(map[string]any)
		if m["name"] == "BETTERMOST_WORKSPACE_ROOT" {
			m["value"] = "/workspace/project-a"
		}
	}
	mockK8s.requests = nil
	mockK8s.mu.Unlock()

	projectB := "/workspace/project-b"
	_, err = orch.UpdateUserEnvironment(rctx, ownerID, EnvironmentPatch{WorkspaceRoot: &projectB})
	require.NoError(t, err)

	mockK8s.mu.Lock()
	stsAfter := mockK8s.statefulSets["bm-agent-"+env.Id]
	assert.Equal(t, float64(0), stsAfter["spec"].(map[string]any)["replicas"], "normalizing legacy root must preserve replicas=0")
	containersAfter := stsAfter["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)
	envListAfter := containersAfter[0].(map[string]any)["env"].([]any)
	gotRootAfter := ""
	for _, item := range envListAfter {
		m := item.(map[string]any)
		if m["name"] == "BETTERMOST_WORKSPACE_ROOT" {
			gotRootAfter, _ = m["value"].(string)
		}
	}
	mockK8s.mu.Unlock()
	assert.Equal(t, "/workspace", gotRootAfter)

	// 5. Invalid patch for a brand-new user with NO environment must fail BEFORE creating DB row or K8s resources!
	brandNewUser := model.NewId()
	badNeg := -5
	mockK8s.mu.Lock()
	mockK8s.requests = nil
	mockK8s.mu.Unlock()
	_, err = orch.UpdateUserEnvironment(rctx, brandNewUser, EnvironmentPatch{IdleSuspendMinutes: &badNeg})
	require.Error(t, err)
	_, getErr := st.GetEnvironmentByOwner(rctx, brandNewUser)
	require.Error(t, getErr, "invalid UpdateUserEnvironment must not create an environment row")
	mockK8s.mu.Lock()
	assert.Empty(t, mockK8s.requests, "invalid UpdateUserEnvironment must not call K8s API")
	mockK8s.mu.Unlock()
}

func TestK8sProvisioner_RefusesHTTPRedirects(t *testing.T) {
	redirected := false
	plaintextTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected = true
		w.WriteHeader(http.StatusOK)
	}))
	defer plaintextTarget.Close()

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plaintextTarget.URL+"/leak", http.StatusFound)
	}))
	defer tlsSrv.Close()

	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsSrv.Certificate().Raw})
	prov, err := NewK8sProvisioner(K8sProvisionerConfig{
		Namespace:           "bettermost-runners",
		RunnerImage:         "ghcr.io/bettermost/runner:test",
		RunnerWSEndpointURL: "wss://bettermost.example.com/api/v4/harness/runner/ws",
		APIServerURL:        tlsSrv.URL,
		BearerToken:         "secret-k8s-bearer",
		CAData:              caPEM,
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId(), WorkspaceRoot: "/workspace"}
	err = prov.Wake(context.Background(), env)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "redirect")
	assert.False(t, redirected, "K8s client must never follow HTTP redirects")
}

func TestK8sProvisioner_AntigravityCliChannelEnv(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	assert.Equal(t, "pinned", K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil).AntigravityCliChannel)

	hs.AntigravityCliChannel = new("latest")
	cfg := K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.Equal(t, "latest", cfg.AntigravityCliChannel)

	p := &K8sProvisioner{cfg: cfg, wsEndpoint: "wss://chat.example.com/api/v4/harness/runner/ws"}
	env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}
	sts := p.buildStatefulSet(env, k8sEnvResourceNames{}, map[string]string{}, "")
	var got, gotBg string
	for _, e := range sts.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BM_ANTIGRAVITY_CLI_CHANNEL" {
			got = e.Value
		}
		if e.Name == "BM_BACKGROUND_COMPACTION_ENABLED" {
			gotBg = e.Value
		}
	}
	assert.Equal(t, "latest", got)
	assert.Equal(t, "false", gotBg)

	hs.EnableBackgroundCompaction = new(true)
	cfgEnabled := K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.True(t, cfgEnabled.BackgroundCompactionEnabled)
	pEnabled := &K8sProvisioner{cfg: cfgEnabled, wsEndpoint: "wss://chat.example.com/api/v4/harness/runner/ws"}
	stsEnabled := pEnabled.buildStatefulSet(env, k8sEnvResourceNames{}, map[string]string{}, "")
	var gotBgEnabled string
	for _, e := range stsEnabled.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BM_BACKGROUND_COMPACTION_ENABLED" {
			gotBgEnabled = e.Value
		}
	}
	assert.Equal(t, "true", gotBgEnabled)
}

func TestK8sProvisioner_AutoUpdateProvidersEnv(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	assert.False(t, K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil).AutoUpdateProviders)

	hs.AutoUpdateProviders = new(true)
	cfg := K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.True(t, cfg.AutoUpdateProviders)

	p := &K8sProvisioner{cfg: cfg, wsEndpoint: "wss://chat.example.com/api/v4/harness/runner/ws"}
	env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}
	sts := p.buildStatefulSet(env, k8sEnvResourceNames{}, map[string]string{}, "")
	var got string
	for _, e := range sts.Spec.Template.Spec.Containers[0].Env {
		if e.Name == "BM_AUTO_UPDATE_PROVIDERS" {
			got = e.Value
		}
	}
	assert.Equal(t, "true", got)
}

func TestK8sProvisioner_Wake_ReconcilesAutoUpdatePolicyPreservingSecretsHash(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	makeProv := func(autoUpdate bool) *K8sProvisioner {
		p, err := NewK8sProvisioner(K8sProvisionerConfig{
			APIServerURL:        mock.srv.URL,
			BearerToken:         "tok",
			CAData:              caPEM,
			Namespace:           "bettermost-runners",
			RunnerServerURL:     "https://chat.example.com",
			RunnerImage:         "same-image",
			AutoUpdateProviders: autoUpdate,
		})
		require.NoError(t, err)
		return p
	}

	oldP := makeProv(false)
	env := &model.AgentEnvironment{Id: "envpolicy12345678901234567", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, oldP.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, oldP.Suspend(context.Background(), env))

	mock.mu.Lock()
	hashBefore := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"]
	mock.requests = nil
	mock.mu.Unlock()
	require.NotEmpty(t, hashBefore)

	// Same image, AutoUpdateProviders toggled false -> true: Wake must patch template before scaling up.
	newP := makeProv(true)
	require.NoError(t, newP.Wake(context.Background(), env))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	patchIdx, scaleIdx := -1, -1
	for i, req := range mock.requests {
		if req.Method != http.MethodPatch {
			continue
		}
		if strings.HasSuffix(req.Path, "/scale") {
			scaleIdx = i
		} else if strings.HasSuffix(req.Path, "/statefulsets/"+env.K8sStatefulSetName) {
			patchIdx = i
		}
	}
	require.GreaterOrEqual(t, patchIdx, 0, "policy change must patch StatefulSet pod template")
	require.Greater(t, scaleIdx, patchIdx, "template patch must precede scale-up")

	sts := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)
	tpl := sts["template"].(map[string]any)
	assert.Equal(t, hashBefore, tpl["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"])
	assert.Equal(t, float64(1), sts["replicas"])

	containers := tpl["spec"].(map[string]any)["containers"].([]any)
	envList := containers[0].(map[string]any)["env"].([]any)
	var gotAutoUpdate string
	for _, item := range envList {
		m := item.(map[string]any)
		if m["name"] == "BM_AUTO_UPDATE_PROVIDERS" {
			gotAutoUpdate, _ = m["value"].(string)
		}
	}
	assert.Equal(t, "true", gotAutoUpdate)
}

func newImageSwapK8sProvisioner(t *testing.T, image string, mock *mockK8sServer, caPEM []byte) *K8sProvisioner {
	t.Helper()
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		RunnerImage:     image,
	})
	require.NoError(t, err)
	return p
}

func TestK8sProvisioner_Wake_PatchesImageBeforeScale(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	oldP := newImageSwapK8sProvisioner(t, "old", mock, caPEM)
	env := &model.AgentEnvironment{Id: "envimgswap34567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, oldP.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, oldP.Suspend(context.Background(), env))

	mock.mu.Lock()
	hashBefore := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"]
	mock.requests = nil
	mock.mu.Unlock()
	require.NotEmpty(t, hashBefore)

	newP := newImageSwapK8sProvisioner(t, "new", mock, caPEM)
	require.NoError(t, newP.Wake(context.Background(), env))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	var patchIdx, scaleIdx = -1, -1
	for i, req := range mock.requests {
		if req.Method != http.MethodPatch {
			continue
		}
		if strings.HasSuffix(req.Path, "/scale") {
			scaleIdx = i
		} else if strings.HasSuffix(req.Path, "/statefulsets/"+env.K8sStatefulSetName) {
			patchIdx = i
			assert.Equal(t, "application/merge-patch+json", req.ContentType)
		}
	}
	require.GreaterOrEqual(t, patchIdx, 0)
	require.Greater(t, scaleIdx, patchIdx, "image patch must precede scale-up")

	sts := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)
	tpl := sts["template"].(map[string]any)
	containers := tpl["spec"].(map[string]any)["containers"].([]any)
	assert.Equal(t, "new", containers[0].(map[string]any)["image"])
	assert.Equal(t, hashBefore, tpl["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"])
	assert.Equal(t, float64(1), sts["replicas"])
}

func TestK8sProvisioner_Wake_NoPatchWhenImageMatches(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p := newImageSwapK8sProvisioner(t, "same", mock, caPEM)
	env := &model.AgentEnvironment{Id: "envimgsame4567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, p.Suspend(context.Background(), env))

	mock.mu.Lock()
	mock.requests = nil
	mock.mu.Unlock()
	require.NoError(t, p.Wake(context.Background(), env))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	for _, req := range mock.requests {
		if req.Method == http.MethodPatch {
			assert.True(t, strings.HasSuffix(req.Path, "/scale"), "unexpected patch %s", req.Path)
		}
	}
	assert.Equal(t, float64(1), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"])
}

func TestK8sProvisioner_Wake_DoesNotPatchRunningStatefulSet(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	oldP := newImageSwapK8sProvisioner(t, "old", mock, caPEM)
	env := &model.AgentEnvironment{Id: "envimgrun34567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, oldP.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, oldP.Wake(context.Background(), env)) // replicas == 1

	mock.mu.Lock()
	mock.requests = nil
	mock.mu.Unlock()

	newP := newImageSwapK8sProvisioner(t, "new", mock, caPEM)
	require.NoError(t, newP.Wake(context.Background(), env))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	for _, req := range mock.requests {
		if req.Method == http.MethodPatch {
			assert.True(t, strings.HasSuffix(req.Path, "/scale"), "running StatefulSet must only be scaled, got patch %s", req.Path)
		}
	}
	containers := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)
	assert.Equal(t, "old", containers[0].(map[string]any)["image"])
}

func TestK8sProvisioner_Wake_ReturnsErrorWhenGetFails(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p := newImageSwapK8sProvisioner(t, "new", mock, caPEM)
	env := &model.AgentEnvironment{Id: "envimgfail4567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, p.Suspend(context.Background(), env))

	mock.mu.Lock()
	mock.customErrorPath = p.statefulSetPath(env.K8sStatefulSetName)
	mock.customErrorStatus = http.StatusInternalServerError
	mock.customErrorReason = "InternalError"
	mock.customErrorMessage = "boom"
	mock.requests = nil
	mock.mu.Unlock()

	require.Error(t, p.Wake(context.Background(), env))

	mock.mu.Lock()
	defer mock.mu.Unlock()
	for _, req := range mock.requests {
		assert.NotEqual(t, http.MethodPatch, req.Method, "no patch may be sent when GET fails: %s", req.Path)
	}
	assert.Equal(t, float64(0), mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["replicas"])
}

func TestK8sProvisioner_ExtraReadOnlyMountsAndExtraPATH(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	p, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		RunnerImage:     "ghcr.io/belov38/bettermost-runner:v1",
		ExtraReadOnlyMounts: []model.HarnessK8sReadOnlyMount{
			{
				Name:          "shared-skills",
				Source:        model.HarnessK8sMountSourceConfigMap,
				ConfigMapName: "bettermost-shared-skills",
				MountPath:     "/etc/codex/skills/company-tools",
				Optional:      true,
				Items: []model.HarnessK8sConfigMapKeyToPath{
					{Key: "skill.md", Path: "SKILL.md"},
				},
			},
			{
				Name:      "shared-tools",
				Source:    model.HarnessK8sMountSourcePVC,
				ClaimName: "bettermost-shared-tools",
				MountPath: "/opt/shared",
				SubPath:   "v1",
			},
		},
		ExtraPATH: "/opt/shared/bin:/opt/tools/bin",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envromounts567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, p.EnsureEnvironment(context.Background(), env, "tok-1"))

	mock.mu.Lock()
	sts := mock.statefulSets[env.K8sStatefulSetName]
	mock.mu.Unlock()
	require.NotNil(t, sts)

	tpl := sts["spec"].(map[string]any)["template"].(map[string]any)
	annotations := tpl["metadata"].(map[string]any)["annotations"].(map[string]any)
	assert.NotEmpty(t, annotations["bettermost.io/template-hash"])
	assert.NotEmpty(t, annotations["bettermost.io/secrets-hash"])

	podSpec := tpl["spec"].(map[string]any)
	containers := podSpec["containers"].([]any)
	runner := containers[0].(map[string]any)

	// Verify BETTERMOST_EXTRA_PATH is set and PATH is never clobbered.
	envMap := map[string]any{}
	for _, rawEnv := range runner["env"].([]any) {
		e := rawEnv.(map[string]any)
		envMap[e["name"].(string)] = e["value"]
	}
	assert.Equal(t, "/opt/shared/bin:/opt/tools/bin", envMap["BETTERMOST_EXTRA_PATH"])
	_, hasPath := envMap["PATH"]
	assert.False(t, hasPath, "K8sProvisioner must not clobber image PATH directly")

	// Verify volumeMounts (every extra mount is strictly readOnly: true).
	mounts := runner["volumeMounts"].([]any)
	require.Len(t, mounts, 3)

	wsMount := mounts[0].(map[string]any)
	assert.Equal(t, "workspace", wsMount["name"])
	assert.Equal(t, "/workspace", wsMount["mountPath"])
	assert.Nil(t, wsMount["readOnly"])

	cmMount := mounts[1].(map[string]any)
	assert.Equal(t, "shared-skills", cmMount["name"])
	assert.Equal(t, "/etc/codex/skills/company-tools", cmMount["mountPath"])
	assert.Equal(t, true, cmMount["readOnly"])

	pvcMount := mounts[2].(map[string]any)
	assert.Equal(t, "shared-tools", pvcMount["name"])
	assert.Equal(t, "/opt/shared", pvcMount["mountPath"])
	assert.Equal(t, "v1", pvcMount["subPath"])
	assert.Equal(t, true, pvcMount["readOnly"])

	// Verify volumes.
	vols := podSpec["volumes"].([]any)
	require.Len(t, vols, 3)

	cmVol := vols[1].(map[string]any)["configMap"].(map[string]any)
	assert.Equal(t, "bettermost-shared-skills", cmVol["name"])
	assert.Equal(t, true, cmVol["optional"])
	items := cmVol["items"].([]any)
	require.Len(t, items, 1)
	assert.Equal(t, "skill.md", items[0].(map[string]any)["key"])
	assert.Equal(t, "SKILL.md", items[0].(map[string]any)["path"])

	pvcVol := vols[2].(map[string]any)["persistentVolumeClaim"].(map[string]any)
	assert.Equal(t, "bettermost-shared-tools", pvcVol["claimName"])
	assert.Equal(t, true, pvcVol["readOnly"])
}

func TestK8sProvisioner_NewRejectsInvalidMountsOrExtraPATH(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")

	_, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		ExtraReadOnlyMounts: []model.HarnessK8sReadOnlyMount{
			{
				Name:          "bad-mount",
				Source:        model.HarnessK8sMountSourceConfigMap,
				ConfigMapName: "cm",
				MountPath:     "/workspace/skills",
			},
		},
	})
	require.Error(t, err)

	_, err = NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		ExtraPATH:       "/workspace/bin",
	})
	require.Error(t, err)
}

func TestK8sProvisioner_Wake_ReconcilesMountsAndExtraPATHWhenSuspended(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	baseCfg := K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		RunnerImage:     "same-image",
	}
	baseP, err := NewK8sProvisioner(baseCfg)
	require.NoError(t, err)

	env := &model.AgentEnvironment{Id: "envwkmounts567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, baseP.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, baseP.Suspend(context.Background(), env))

	mock.mu.Lock()
	hashBefore := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"]
	mock.requests = nil
	mock.mu.Unlock()

	// Add mounts + ExtraPATH while keeping the exact same RunnerImage.
	withMountsCfg := baseCfg
	withMountsCfg.ExtraReadOnlyMounts = []model.HarnessK8sReadOnlyMount{
		{
			Name:          "shared-skills",
			Source:        model.HarnessK8sMountSourceConfigMap,
			ConfigMapName: "company-skills",
			MountPath:     "/etc/codex/skills/company",
		},
	}
	withMountsCfg.ExtraPATH = "/opt/shared/bin"
	withMountsP, err := NewK8sProvisioner(withMountsCfg)
	require.NoError(t, err)

	require.NoError(t, withMountsP.Wake(context.Background(), env))

	mock.mu.Lock()
	var patchIdx, scaleIdx = -1, -1
	for i, req := range mock.requests {
		if req.Method != http.MethodPatch {
			continue
		}
		if strings.HasSuffix(req.Path, "/scale") {
			scaleIdx = i
		} else if strings.HasSuffix(req.Path, "/statefulsets/"+env.K8sStatefulSetName) {
			patchIdx = i
		}
	}
	sts := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)
	tpl := sts["template"].(map[string]any)
	mock.mu.Unlock()

	require.GreaterOrEqual(t, patchIdx, 0, "expected template patch when mounts/ExtraPATH changed")
	require.Greater(t, scaleIdx, patchIdx, "template patch must precede scale-up")
	assert.Equal(t, hashBefore, tpl["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"])
	runner := tpl["spec"].(map[string]any)["containers"].([]any)[0].(map[string]any)
	assert.Len(t, runner["volumeMounts"].([]any), 2)

	// Reverse state: suspend, remove all extra mounts & ExtraPATH, wake -> cleanly removed.
	require.NoError(t, withMountsP.Suspend(context.Background(), env))
	require.NoError(t, baseP.Wake(context.Background(), env))

	mock.mu.Lock()
	tplAfterRemove := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)
	mock.mu.Unlock()
	runnerAfter := tplAfterRemove["spec"].(map[string]any)["containers"].([]any)[0].(map[string]any)
	assert.Len(t, runnerAfter["volumeMounts"].([]any), 1)
	assert.Len(t, tplAfterRemove["spec"].(map[string]any)["volumes"].([]any), 1)
	for _, rawEnv := range runnerAfter["env"].([]any) {
		assert.NotEqual(t, "BETTERMOST_EXTRA_PATH", rawEnv.(map[string]any)["name"])
	}
}

func TestK8sProvisioner_Wake_HardRecreatePatchesRunningStatefulSet(t *testing.T) {
	mock, caPEM := newMockK8sServer(t, "tok")
	oldP := newImageSwapK8sProvisioner(t, "same", mock, caPEM)
	env := &model.AgentEnvironment{Id: "envhardrec4567890123456789", OwnerUserId: "usr12345678901234567890123"}
	require.NoError(t, oldP.EnsureEnvironment(context.Background(), env, "tok-1"))
	require.NoError(t, oldP.Wake(context.Background(), env)) // running, replicas == 1

	mock.mu.Lock()
	hashBefore := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)["bettermost.io/secrets-hash"]
	mock.requests = nil
	mock.mu.Unlock()

	// HardRecreate on a running StatefulSet with identical config still stamps recreated-at and rolls.
	require.NoError(t, oldP.Wake(context.Background(), env, WithHardRecreate()))

	mock.mu.Lock()
	var patched bool
	for _, req := range mock.requests {
		if req.Method == http.MethodPatch && strings.HasSuffix(req.Path, "/statefulsets/"+env.K8sStatefulSetName) {
			patched = true
		}
	}
	annotations := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["annotations"].(map[string]any)
	mock.mu.Unlock()

	require.True(t, patched, "hard_recreate must patch running StatefulSet even when template hash matches")
	assert.Equal(t, hashBefore, annotations["bettermost.io/secrets-hash"])
	assert.NotEmpty(t, annotations["bettermost.io/recreated-at"])

	// HardRecreate with a new image + mounts on a running StatefulSet applies the new spec immediately.
	newP, err := NewK8sProvisioner(K8sProvisionerConfig{
		APIServerURL:    mock.srv.URL,
		BearerToken:     "tok",
		CAData:          caPEM,
		Namespace:       "bettermost-runners",
		RunnerServerURL: "https://chat.example.com",
		RunnerImage:     "new-image",
		ExtraReadOnlyMounts: []model.HarnessK8sReadOnlyMount{
			{
				Name:          "shared-skills",
				Source:        model.HarnessK8sMountSourceConfigMap,
				ConfigMapName: "company-skills",
				MountPath:     "/etc/codex/skills/company",
			},
		},
	})
	require.NoError(t, err)
	require.NoError(t, newP.Wake(context.Background(), env, WithHardRecreate()))

	mock.mu.Lock()
	runner := mock.statefulSets[env.K8sStatefulSetName]["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)[0].(map[string]any)
	mock.mu.Unlock()
	assert.Equal(t, "new-image", runner["image"])
	assert.Len(t, runner["volumeMounts"].([]any), 2)
}

func TestK8sProvisionerConfigFromModel_CopiesMountsAndExtraPATH(t *testing.T) {
	hs := model.HarnessSettings{
		K8s: &model.HarnessK8sSettings{
			ExtraReadOnlyMounts: []model.HarnessK8sReadOnlyMount{
				{
					Name:          "skills",
					Source:        model.HarnessK8sMountSourceConfigMap,
					ConfigMapName: "skills-cm",
					MountPath:     "/etc/codex/skills/company",
					Items:         []model.HarnessK8sConfigMapKeyToPath{{Key: "skill.md", Path: "SKILL.md"}},
				},
			},
			ExtraPATH: new("  /opt/shared/bin  "),
		},
	}
	cfg := K8sProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	require.Len(t, cfg.ExtraReadOnlyMounts, 1)
	assert.Equal(t, "skills", cfg.ExtraReadOnlyMounts[0].Name)
	assert.Equal(t, "/opt/shared/bin", cfg.ExtraPATH)

	// Mutating the source slice must not mutate cfg.
	hs.K8s.ExtraReadOnlyMounts[0].Items[0].Path = "MUTATED.md"
	assert.Equal(t, "SKILL.md", cfg.ExtraReadOnlyMounts[0].Items[0].Path)
}
