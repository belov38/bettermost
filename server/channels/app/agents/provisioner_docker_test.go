// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/store"
)

type fakeDockerContainer struct {
	req     dockerContainerCreateRequest
	running bool
}

type fakeDockerDaemon struct {
	mu          sync.Mutex
	volumes     map[string]dockerVolumeCreateRequest
	containers  map[string]*fakeDockerContainer
	calls       []string
	failOnMatch string
	failStatus  int
	// Images the host does not have (every other image is present); pullError fails their pull.
	missingImages map[string]bool
	pullError     string
	// onPull runs (under the daemon lock) while a pull is in flight.
	onPull func(d *fakeDockerDaemon)
}

func newFakeDockerDaemon() *fakeDockerDaemon {
	return &fakeDockerDaemon{
		volumes:    make(map[string]dockerVolumeCreateRequest),
		containers: make(map[string]*fakeDockerContainer),
	}
}

func (d *fakeDockerDaemon) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	d.mu.Lock()
	defer d.mu.Unlock()

	call := r.Method + " " + r.URL.Path
	if r.URL.RawQuery != "" {
		call += "?" + r.URL.RawQuery
	}
	d.calls = append(d.calls, call)

	if d.failOnMatch != "" && strings.Contains(call, d.failOnMatch) {
		status := d.failStatus
		if status == 0 {
			status = http.StatusInternalServerError
		}
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]string{"message": "injected docker failure"})
		return
	}

	// Strip /v1.43 prefix.
	p := r.URL.Path
	if idx := strings.Index(p, "/v"); idx == 0 {
		if slash := strings.Index(p[1:], "/"); slash > 0 {
			p = p[slash+1:]
		}
	}

	switch {
	case r.Method == http.MethodPost && p == "/volumes/create":
		var req dockerVolumeCreateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		d.volumes[req.Name] = req
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(req)

	case r.Method == http.MethodDelete && strings.HasPrefix(p, "/volumes/"):
		name := strings.TrimPrefix(p, "/volumes/")
		if _, ok := d.volumes[name]; !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such volume"})
			return
		}
		for ctrName, ctr := range d.containers {
			for _, b := range ctr.req.HostConfig.Binds {
				if strings.HasPrefix(b, name+":") {
					w.WriteHeader(http.StatusConflict)
					_ = json.NewEncoder(w).Encode(map[string]string{"message": "volume is in use by " + ctrName})
					return
				}
			}
		}
		delete(d.volumes, name)
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && p == "/containers/create":
		name := r.URL.Query().Get("name")
		if _, exists := d.containers[name]; exists {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "container name already in use"})
			return
		}
		var req dockerContainerCreateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		d.containers[name] = &fakeDockerContainer{req: req, running: false}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": "cid-" + name})

	case r.Method == http.MethodGet && strings.HasPrefix(p, "/containers/") && strings.HasSuffix(p, "/json"):
		name := strings.TrimSuffix(strings.TrimPrefix(p, "/containers/"), "/json")
		c, ok := d.containers[name]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such container"})
			return
		}
		var resp dockerContainerInspect
		resp.Id = "cid-" + name
		resp.Name = "/" + name
		resp.State.Running = c.running
		if c.running {
			resp.State.Status = "running"
		} else {
			resp.State.Status = "exited"
		}
		resp.Config.Image = c.req.Image
		resp.Config.User = c.req.User
		resp.Config.Env = append([]string(nil), c.req.Env...)
		resp.Config.Labels = c.req.Labels
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)

	case r.Method == http.MethodPost && strings.HasPrefix(p, "/containers/") && strings.HasSuffix(p, "/start"):
		name := strings.TrimSuffix(strings.TrimPrefix(p, "/containers/"), "/start")
		c, ok := d.containers[name]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such container"})
			return
		}
		if c.running {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		c.running = true
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(p, "/containers/") && strings.HasSuffix(p, "/rename"):
		oldName := strings.TrimSuffix(strings.TrimPrefix(p, "/containers/"), "/rename")
		newName := r.URL.Query().Get("name")
		c, ok := d.containers[oldName]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such container"})
			return
		}
		if _, exists := d.containers[newName]; exists {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "target container name already in use"})
			return
		}
		delete(d.containers, oldName)
		d.containers[newName] = c
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodPost && strings.HasPrefix(p, "/containers/") && strings.HasSuffix(p, "/stop"):
		name := strings.TrimSuffix(strings.TrimPrefix(p, "/containers/"), "/stop")
		c, ok := d.containers[name]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such container"})
			return
		}
		if !c.running {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		c.running = false
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodDelete && strings.HasPrefix(p, "/containers/"):
		name := strings.TrimPrefix(p, "/containers/")
		if _, ok := d.containers[name]; !ok {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "no such container"})
			return
		}
		delete(d.containers, name)
		w.WriteHeader(http.StatusNoContent)

	case r.Method == http.MethodGet && strings.HasPrefix(p, "/images/") && strings.HasSuffix(p, "/json"):
		image := strings.TrimSuffix(strings.TrimPrefix(p, "/images/"), "/json")
		if d.missingImages[image] {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "No such image: " + image})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": "sha256:" + image})

	case r.Method == http.MethodPost && p == "/images/create":
		image := r.URL.Query().Get("fromImage")
		w.WriteHeader(http.StatusOK)
		enc := json.NewEncoder(w)
		_ = enc.Encode(map[string]string{"status": "Pulling from " + image})
		if d.onPull != nil {
			d.onPull(d)
		}
		if d.pullError != "" {
			_ = enc.Encode(map[string]string{"error": d.pullError})
			return
		}
		delete(d.missingImages, image)
		_ = enc.Encode(map[string]string{"status": "Downloaded newer image for " + image})

	default:
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]string{"message": "unhandled docker route: " + call})
	}
}

func TestDockerProvisionerFullLifecycleAndHardening(t *testing.T) {
	daemon := newFakeDockerDaemon()
	srv := httptest.NewServer(daemon)
	defer srv.Close()

	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		BaseURL:         srv.URL,
		HTTPClient:      srv.Client(),
		RunnerImage:     "ghcr.io/bettermost/bettermost-runner:v4",
		Network:         "bettermost-isolated",
		CPULimit:        "1500m",
		MemoryLimit:     "2Gi",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)
	assert.Equal(t, model.AgentProvisionerDocker, prov.Kind())

	userID := model.NewId()
	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     userID,
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}
	expectedName := "bettermost-agent-" + strings.ToLower(userID)
	ctx := context.Background()

	// 1. EnsureEnvironment creates deterministic volume + hardened container + starts it.
	require.NoError(t, prov.EnsureEnvironment(ctx, env, "tok-initial-123"))

	daemon.mu.Lock()
	vol, hasVol := daemon.volumes[expectedName]
	ctr, hasCtr := daemon.containers[expectedName]
	daemon.mu.Unlock()

	require.True(t, hasVol, "persistent docker volume must be created deterministically")
	assert.Equal(t, env.Id, vol.Labels[dockerEnvironmentIDLabel])
	assert.Equal(t, userID, vol.Labels[dockerOwnerUserIDLabel])

	require.True(t, hasCtr, "docker container must be created deterministically")
	assert.True(t, ctr.running, "container must be started on initial EnsureEnvironment")
	assert.Equal(t, "ghcr.io/bettermost/bettermost-runner:v4", ctr.req.Image)
	assert.Equal(t, "1000:1000", ctr.req.User)
	assert.Equal(t, []string{"ALL"}, ctr.req.HostConfig.CapDrop)
	assert.Equal(t, []string{"no-new-privileges:true"}, ctr.req.HostConfig.SecurityOpt)
	assert.Equal(t, int64(2*(1<<30)), ctr.req.HostConfig.Memory)
	assert.Equal(t, int64(1_500_000_000), ctr.req.HostConfig.NanoCPUs)
	require.NotNil(t, ctr.req.HostConfig.PidsLimit)
	assert.Equal(t, int64(512), *ctr.req.HostConfig.PidsLimit)
	assert.Equal(t, "bettermost-isolated", ctr.req.HostConfig.NetworkMode)
	assert.Equal(t, []string{expectedName + ":/workspace"}, ctr.req.HostConfig.Binds)
	assert.Contains(t, ctr.req.Env, "BETTERMOST_WSS_URL=wss://chat.example.com/api/v4/harness/runner/ws")
	assert.Contains(t, ctr.req.Env, "BETTERMOST_ENVIRONMENT_ID="+env.Id)
	assert.Contains(t, ctr.req.Env, "BETTERMOST_RUNNER_TOKEN=tok-initial-123")
	assert.Contains(t, ctr.req.Env, "BM_ANTIGRAVITY_CLI_CHANNEL=pinned")
	assert.NotEmpty(t, ctr.req.Labels[dockerSecretsHashLabel])

	// 2. SyncSecrets injects user secrets, preserves BETTERMOST_RUNNER_TOKEN & volume, and keeps running state.
	keys, err := prov.SyncSecrets(ctx, env, map[string]string{
		"OPENAI_API_KEY":    "sk-openai-1",
		"ANTHROPIC_API_KEY": "sk-ant-1",
	}, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY"}, keys)

	daemon.mu.Lock()
	ctr = daemon.containers[expectedName]
	_, volStillExists := daemon.volumes[expectedName]
	daemon.mu.Unlock()
	require.True(t, volStillExists, "SyncSecrets must preserve persistent volume")
	assert.True(t, ctr.running, "running container must remain running after SyncSecrets")
	assert.Contains(t, ctr.req.Env, "BETTERMOST_RUNNER_TOKEN=tok-initial-123")
	assert.Contains(t, ctr.req.Env, "OPENAI_API_KEY=sk-openai-1")
	assert.Contains(t, ctr.req.Env, "ANTHROPIC_API_KEY=sk-ant-1")

	// Read-only key listing does not recreate the container.
	daemon.mu.Lock()
	callsBeforeList := len(daemon.calls)
	daemon.mu.Unlock()
	listed, err := prov.SyncSecrets(ctx, env, nil, nil)
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "OPENAI_API_KEY"}, listed)
	daemon.mu.Lock()
	assert.Equal(t, callsBeforeList+1, len(daemon.calls), "read-only SyncSecrets should only inspect container")
	daemon.mu.Unlock()

	// Reserved & invalid secret keys must be rejected before calling Docker.
	_, err = prov.SyncSecrets(ctx, env, map[string]string{"BETTERMOST_RUNNER_TOKEN": "evil"}, nil)
	assert.ErrorIs(t, err, ErrReservedSecretKey)
	_, err = prov.SyncSecrets(ctx, env, map[string]string{"LD_PRELOAD": "/tmp/evil.so"}, nil)
	assert.ErrorIs(t, err, ErrReservedSecretKey)
	_, err = prov.SyncSecrets(ctx, env, map[string]string{"bad-key": "123"}, nil)
	assert.ErrorIs(t, err, ErrInvalidSecretKey)

	// 3. Suspend (1 -> 0) stops container without deleting container or volume; idempotent on 304.
	require.NoError(t, prov.Suspend(ctx, env))
	require.NoError(t, prov.Suspend(ctx, env)) // 304 Not Modified -> no error

	daemon.mu.Lock()
	ctr = daemon.containers[expectedName]
	_, volStillExists = daemon.volumes[expectedName]
	daemon.mu.Unlock()
	assert.False(t, ctr.running, "Suspend must stop the container")
	assert.True(t, volStillExists, "Suspend must preserve persistent volume")

	// 4. SyncSecrets & RotateRunnerToken while suspended MUST NOT wake the container!
	keys, err = prov.SyncSecrets(ctx, env, map[string]string{"GH_TOKEN": "ghp_xyz"}, []string{"OPENAI_API_KEY"})
	require.NoError(t, err)
	assert.Equal(t, []string{"ANTHROPIC_API_KEY", "GH_TOKEN"}, keys)

	daemon.mu.Lock()
	ctr = daemon.containers[expectedName]
	daemon.mu.Unlock()
	assert.False(t, ctr.running, "SyncSecrets must not wake a suspended container")
	assert.NotContains(t, ctr.req.Env, "OPENAI_API_KEY=sk-openai-1")
	assert.Contains(t, ctr.req.Env, "GH_TOKEN=ghp_xyz")

	updated, err := prov.RotateRunnerToken(ctx, env, "tok-rotated-456")
	require.NoError(t, err)
	assert.True(t, updated)

	daemon.mu.Lock()
	ctr = daemon.containers[expectedName]
	daemon.mu.Unlock()
	assert.False(t, ctr.running, "RotateRunnerToken must not wake a suspended container")
	assert.Contains(t, ctr.req.Env, "BETTERMOST_RUNNER_TOKEN=tok-rotated-456")
	assert.Contains(t, ctr.req.Env, "ANTHROPIC_API_KEY=sk-ant-1")
	assert.Contains(t, ctr.req.Env, "GH_TOKEN=ghp_xyz")

	// RotateRunnerTokenIfCurrent aborts when stale without mutating container.
	updated, err = prov.RotateRunnerTokenIfCurrent(ctx, env, "tok-stale", func() (bool, error) { return false, nil })
	var conflict *store.ErrConflict
	assert.ErrorAs(t, err, &conflict)
	assert.False(t, updated)

	// 5. Wake / EnsureRunning (0 -> 1) restarts container; idempotent on 304.
	require.NoError(t, prov.Wake(ctx, env))
	require.NoError(t, prov.EnsureRunning(ctx, env)) // 304 Not Modified -> no error
	daemon.mu.Lock()
	assert.True(t, daemon.containers[expectedName].running)
	daemon.mu.Unlock()

	// 6. Destroy removes both container and persistent volume; idempotent on 404.
	require.NoError(t, prov.Destroy(ctx, env))
	require.NoError(t, prov.Destroy(ctx, env))

	daemon.mu.Lock()
	_, hasCtr = daemon.containers[expectedName]
	_, hasVol = daemon.volumes[expectedName]
	daemon.mu.Unlock()
	assert.False(t, hasCtr, "Destroy must remove container")
	assert.False(t, hasVol, "Destroy must remove persistent volume")
}

func TestDockerProvisionerUnixSocketTransport(t *testing.T) {
	// Use /tmp short socket path so macOS sun_path 104-byte limit is never exceeded.
	sockDir, err := os.MkdirTemp("", "bmdock")
	require.NoError(t, err)
	defer os.RemoveAll(sockDir)
	sockPath := filepath.Join(sockDir, "d.sock")

	ln, err := net.Listen("unix", sockPath)
	require.NoError(t, err)
	defer ln.Close()

	daemon := newFakeDockerDaemon()
	httpSrv := &http.Server{Handler: daemon}
	go func() { _ = httpSrv.Serve(ln) }()
	defer httpSrv.Close()

	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		SocketPath:      sockPath,
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)

	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}

	require.NoError(t, prov.EnsureEnvironment(context.Background(), env, "unix-sock-token"))
	require.NoError(t, prov.Suspend(context.Background(), env))
	require.NoError(t, prov.Wake(context.Background(), env))
	require.NoError(t, prov.Destroy(context.Background(), env))

	daemon.mu.Lock()
	assert.GreaterOrEqual(t, len(daemon.calls), 6, "expected full Docker API round-trips over Unix socket")
	daemon.mu.Unlock()
}

func TestDockerProvisionerErrorsAndValidation(t *testing.T) {
	t.Run("rejects non-loopback plaintext ws", func(t *testing.T) {
		_, err := NewDockerProvisioner(DockerProvisionerConfig{
			RunnerWSEndpointURL: "ws://remote.example.com/api/v4/harness/runner/ws",
		})
		assert.Error(t, err)
	})

	t.Run("rejects invalid resource limits", func(t *testing.T) {
		_, err := NewDockerProvisioner(DockerProvisionerConfig{
			RunnerServerURL: "https://chat.example.com",
			MemoryLimit:     "invalid-mem",
		})
		assert.Error(t, err)

		_, err = NewDockerProvisioner(DockerProvisionerConfig{
			RunnerServerURL: "https://chat.example.com",
			CPULimit:        "-500m",
		})
		assert.Error(t, err)
	})

	t.Run("resource limit parsers", func(t *testing.T) {
		mem, err := parseDockerMemoryBytes("4Gi")
		require.NoError(t, err)
		assert.Equal(t, int64(4*(1<<30)), mem)

		mem, err = parseDockerMemoryBytes("512Mi")
		require.NoError(t, err)
		assert.Equal(t, int64(512*(1<<20)), mem)

		cpu, err := parseDockerNanoCPUs("2000m")
		require.NoError(t, err)
		assert.Equal(t, int64(2_000_000_000), cpu)

		cpu, err = parseDockerNanoCPUs("1.5")
		require.NoError(t, err)
		assert.Equal(t, int64(1_500_000_000), cpu)
	})

	t.Run("surfaces docker API 500 errors cleanly", func(t *testing.T) {
		daemon := newFakeDockerDaemon()
		daemon.failOnMatch = "/containers/create"
		daemon.failStatus = http.StatusInternalServerError
		srv := httptest.NewServer(daemon)
		defer srv.Close()

		prov, err := NewDockerProvisioner(DockerProvisionerConfig{
			BaseURL:         srv.URL,
			HTTPClient:      srv.Client(),
			RunnerServerURL: "https://chat.example.com",
		})
		require.NoError(t, err)

		env := &model.AgentEnvironment{
			Id:              model.NewId(),
			OwnerUserId:     model.NewId(),
			ProvisionerKind: model.AgentProvisionerDocker,
			WorkspaceRoot:   "/workspace",
		}
		err = prov.EnsureEnvironment(context.Background(), env, "tok")
		require.Error(t, err)
		assert.Contains(t, err.Error(), "injected docker failure")
	})

	t.Run("UnavailableDockerProvisioner fails closed", func(t *testing.T) {
		unavail := NewUnavailableDockerProvisioner(errors.New("socket missing"))
		assert.Equal(t, model.AgentProvisionerDocker, unavail.Kind())
		env := &model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}
		assert.ErrorIs(t, unavail.EnsureEnvironment(context.Background(), env, "tok"), ErrDockerProvisionerUnavailable)
		assert.ErrorIs(t, unavail.Wake(context.Background(), env), ErrDockerProvisionerUnavailable)
		assert.ErrorIs(t, unavail.Suspend(context.Background(), env), ErrDockerProvisionerUnavailable)
		_, err := unavail.SyncSecrets(context.Background(), env, nil, nil)
		assert.ErrorIs(t, err, ErrDockerProvisionerUnavailable)
		assert.ErrorIs(t, unavail.Destroy(context.Background(), env), ErrDockerProvisionerUnavailable)
		_, err = unavail.RotateRunnerToken(context.Background(), env, "tok")
		assert.ErrorIs(t, err, ErrDockerProvisionerUnavailable)
	})

	t.Run("Orchestrator token rotation + IdleReaper work with DockerProvisioner", func(t *testing.T) {
		daemon := newFakeDockerDaemon()
		srv := httptest.NewServer(daemon)
		defer srv.Close()

		prov, err := NewDockerProvisioner(DockerProvisionerConfig{
			BaseURL:         srv.URL,
			HTTPClient:      srv.Client(),
			RunnerServerURL: "https://chat.example.com",
		})
		require.NoError(t, err)

		st := newMemHarnessStore()
		host := newFakeAppHost()
		orch := NewOrchestrator(OrchestratorConfig{
			Store:       st,
			Host:        host,
			Provisioner: prov,
			NodeID:      "node-docker",
		})
		defer orch.Shutdown()

		rctx := request.EmptyContext(host.Logger())
		userID := model.NewId()
		env, initialTok, err := orch.EnsureUserEnvironment(rctx, userID)
		require.NoError(t, err)
		require.NotEmpty(t, initialTok)
		assert.Equal(t, model.AgentProvisionerDocker, env.ProvisionerKind)

		// Rotate token via Orchestrator -> must update Docker container too!
		_, rotatedTok, err := orch.RotateEnvironmentToken(rctx, userID)
		require.NoError(t, err)
		require.NotEmpty(t, rotatedTok)
		require.NotEqual(t, initialTok, rotatedTok)

		expectedName := fmt.Sprintf("bettermost-agent-%s", strings.ToLower(userID))
		daemon.mu.Lock()
		assert.Contains(t, daemon.containers[expectedName].req.Env, "BETTERMOST_RUNNER_TOKEN="+rotatedTok)
		daemon.mu.Unlock()

		// IdleReaper must auto-suspend idle Docker environments!
		now := model.GetMillis()
		require.NoError(t, st.UpdateEnvironmentStatus(rctx, env.Id, model.AgentEnvStatusReady, "node-docker", now))
		require.NoError(t, st.TouchEnvironmentActivity(rctx, env.Id, now-60*60_000))

		reaper := NewIdleReaper(IdleReaperConfig{
			Store: st,
			SuspendEnvFn: func(rctx request.CTX, e *model.AgentEnvironment) error {
				return orch.SuspendEnvironmentByID(rctx, e.Id, e.LastActivityAt, false)
			},
			Now: func() int64 { return now },
		})
		require.NoError(t, reaper.RunOnce(context.Background()))

		daemon.mu.Lock()
		assert.False(t, daemon.containers[expectedName].running, "IdleReaper must stop idle Docker container")
		daemon.mu.Unlock()
	})
}

func TestParseDockerEnvVarsForContainerFiltersBaseImageEnv(t *testing.T) {
	envList := []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"NODE_VERSION=24.14.0",
		"YARN_VERSION=1.22.22",
		"BETTERMOST_RUNNER_TOKEN=bmrn_secret_token",
		"OPENAI_API_KEY=sk-test-123",
	}

	tok, secrets := parseDockerEnvVarsForContainer(envList, map[string]string{
		dockerSecretKeysLabel: "OPENAI_API_KEY",
	})
	assert.Equal(t, "bmrn_secret_token", tok)
	assert.Equal(t, map[string]string{"OPENAI_API_KEY": "sk-test-123"}, secrets)

	// Empty label must return empty map (excluding base-image YARN_VERSION / NODE_VERSION).
	tokEmpty, secretsEmpty := parseDockerEnvVarsForContainer(envList, map[string]string{
		dockerSecretKeysLabel: "",
	})
	assert.Equal(t, "bmrn_secret_token", tokEmpty)
	assert.Empty(t, secretsEmpty)
}

func TestDockerProvisioner_AntigravityCliChannelEnv(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	hs.AntigravityCliChannel = new("latest")
	cfg := DockerProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.Equal(t, "latest", cfg.AntigravityCliChannel)

	prov, err := NewDockerProvisioner(cfg)
	require.NoError(t, err)
	envList, _ := prov.buildContainerEnv(&model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}, "tok", nil, RunnerAdminEnv{})
	assert.Contains(t, envList, "BM_ANTIGRAVITY_CLI_CHANNEL=latest")
	assert.Contains(t, envList, "BM_BACKGROUND_COMPACTION_ENABLED=false")
	assert.Contains(t, envList, "BM_AUTO_UPDATE_PROVIDERS=false")

	hs.EnableBackgroundCompaction = new(true)
	cfgEnabled := DockerProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.True(t, cfgEnabled.BackgroundCompactionEnabled)
	provEnabled, err := NewDockerProvisioner(cfgEnabled)
	require.NoError(t, err)
	envListEnabled, _ := provEnabled.buildContainerEnv(&model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}, "tok", nil, RunnerAdminEnv{})
	assert.Contains(t, envListEnabled, "BM_BACKGROUND_COMPACTION_ENABLED=true")
}

func TestDockerProvisioner_AutoUpdateProvidersEnv(t *testing.T) {
	hs := model.HarnessSettings{}
	hs.SetDefaults()
	assert.False(t, DockerProvisionerConfigFromModel(hs, "https://chat.example.com", nil).AutoUpdateProviders)

	hs.AutoUpdateProviders = new(true)
	cfg := DockerProvisionerConfigFromModel(hs, "https://chat.example.com", nil)
	assert.True(t, cfg.AutoUpdateProviders)

	prov, err := NewDockerProvisioner(cfg)
	require.NoError(t, err)
	envList, _ := prov.buildContainerEnv(&model.AgentEnvironment{Id: model.NewId(), OwnerUserId: model.NewId()}, "tok", nil, RunnerAdminEnv{})
	assert.Contains(t, envList, "BM_AUTO_UPDATE_PROVIDERS=true")
}

func TestDockerProvisioner_EnsureRunning_ReconcilesAutoUpdatePolicyOnStoppedContainer(t *testing.T) {
	daemon := newFakeDockerDaemon()
	srv := httptest.NewServer(daemon)
	t.Cleanup(srv.Close)

	makeProv := func(autoUpdate bool) *DockerProvisioner {
		prov, err := NewDockerProvisioner(DockerProvisionerConfig{
			BaseURL:             srv.URL,
			HTTPClient:          srv.Client(),
			RunnerImage:         "same-image",
			RunnerServerURL:     "https://chat.example.com",
			AutoUpdateProviders: autoUpdate,
		})
		require.NoError(t, err)
		return prov
	}

	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}
	ctx := context.Background()
	oldProv := makeProv(false)
	require.NoError(t, oldProv.EnsureEnvironment(ctx, env, "tok-policy-123"))
	_, err := oldProv.SyncSecrets(ctx, env, map[string]string{"FOO": "bar"}, nil)
	require.NoError(t, err)
	require.NoError(t, oldProv.Suspend(ctx, env))

	// Same image, AutoUpdateProviders toggled false -> true: stopped container must be recreated.
	newProv := makeProv(true)
	require.NoError(t, newProv.EnsureRunning(ctx, env))

	name := "bettermost-agent-" + strings.ToLower(env.OwnerUserId)
	daemon.mu.Lock()
	ctr := daemon.containers[name]
	daemon.mu.Unlock()
	require.NotNil(t, ctr)
	assert.True(t, ctr.running)
	assert.Contains(t, ctr.req.Env, "BM_AUTO_UPDATE_PROVIDERS=true")
	assert.Contains(t, ctr.req.Env, "BETTERMOST_RUNNER_TOKEN=tok-policy-123")
	assert.Contains(t, ctr.req.Env, "FOO=bar")
}

func newImageSwapDockerFixture(t *testing.T, running bool) (*fakeDockerDaemon, *DockerProvisioner, *model.AgentEnvironment, string) {
	t.Helper()
	daemon := newFakeDockerDaemon()
	srv := httptest.NewServer(daemon)
	t.Cleanup(srv.Close)

	newProv := func(image string) *DockerProvisioner {
		prov, err := NewDockerProvisioner(DockerProvisionerConfig{
			BaseURL:         srv.URL,
			HTTPClient:      srv.Client(),
			RunnerImage:     image,
			RunnerServerURL: "https://chat.example.com",
		})
		require.NoError(t, err)
		return prov
	}

	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}
	ctx := context.Background()
	oldProv := newProv("old")
	require.NoError(t, oldProv.EnsureEnvironment(ctx, env, "tok-initial-123"))
	_, err := oldProv.SyncSecrets(ctx, env, map[string]string{"FOO": "bar"}, nil)
	require.NoError(t, err)
	if !running {
		require.NoError(t, oldProv.Suspend(ctx, env))
	}

	daemon.mu.Lock()
	daemon.calls = nil
	daemon.mu.Unlock()

	name := "bettermost-agent-" + strings.ToLower(env.OwnerUserId)
	return daemon, newProv("new"), env, name
}

func TestDockerProvisioner_EnsureRunning_RecreatesStoppedContainerOnImageChange(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)

	require.NoError(t, prov.EnsureRunning(context.Background(), env))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()

	idx := func(method, substr string) int {
		for i, c := range daemon.calls {
			if strings.HasPrefix(c, method+" ") && strings.Contains(c, substr) {
				return i
			}
		}
		return -1
	}
	rename := idx("POST", "/containers/"+name+"/rename")
	create := idx("POST", "/containers/create")
	delBackup := -1
	for i := create + 1; i < len(daemon.calls); i++ {
		if strings.HasPrefix(daemon.calls[i], "DELETE ") && strings.Contains(daemon.calls[i], "/containers/"+name+"-old") {
			delBackup = i
			break
		}
	}
	start := idx("POST", "/containers/"+name+"/start")
	require.GreaterOrEqual(t, rename, 0, "calls: %v", daemon.calls)
	require.Greater(t, create, rename, "calls: %v", daemon.calls)
	require.Greater(t, delBackup, create, "calls: %v", daemon.calls)
	require.Greater(t, start, delBackup, "calls: %v", daemon.calls)

	c := daemon.containers[name]
	require.NotNil(t, c)
	assert.Equal(t, "new", c.req.Image)
	assert.True(t, c.running)
	token, secrets := parseDockerEnvVarsForContainer(c.req.Env, c.req.Labels)
	assert.Equal(t, "tok-initial-123", token)
	assert.Equal(t, map[string]string{"FOO": "bar"}, secrets)
}

func TestDockerProvisioner_EnsureRunning_RetainsOldContainerOnCreateFailure(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)

	daemon.mu.Lock()
	daemon.failOnMatch = "/containers/create"
	daemon.failStatus = http.StatusInternalServerError
	daemon.mu.Unlock()

	err := prov.EnsureRunning(context.Background(), env)
	require.Error(t, err)

	// Old container must be restored under its canonical name so subsequent wakes recover cleanly.
	daemon.mu.Lock()
	restored := daemon.containers[name]
	daemon.failOnMatch = ""
	daemon.mu.Unlock()
	require.NotNil(t, restored, "old container must be retained when replacement create fails")
	assert.Equal(t, "old", restored.req.Image)
	token, secrets := parseDockerEnvVarsForContainer(restored.req.Env, restored.req.Labels)
	assert.Equal(t, "tok-initial-123", token)
	assert.Equal(t, map[string]string{"FOO": "bar"}, secrets)

	// Retry once Docker recovers -> upgrades cleanly to "new" preserving secrets.
	require.NoError(t, prov.EnsureRunning(context.Background(), env))
	daemon.mu.Lock()
	upgraded := daemon.containers[name]
	daemon.mu.Unlock()
	require.NotNil(t, upgraded)
	assert.Equal(t, "new", upgraded.req.Image)
	assert.True(t, upgraded.running)
	token, secrets = parseDockerEnvVarsForContainer(upgraded.req.Env, upgraded.req.Labels)
	assert.Equal(t, "tok-initial-123", token)
	assert.Equal(t, map[string]string{"FOO": "bar"}, secrets)
}

func TestDockerProvisioner_EnsureRunning_SerializesWithSyncSecrets(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)

	var wg sync.WaitGroup
	wg.Add(2)
	var wakeErr, syncErr error
	go func() {
		defer wg.Done()
		wakeErr = prov.EnsureRunning(context.Background(), env)
	}()
	go func() {
		defer wg.Done()
		_, syncErr = prov.SyncSecrets(context.Background(), env, map[string]string{"FOO": "updated"}, nil)
	}()
	wg.Wait()

	require.NoError(t, wakeErr)
	require.NoError(t, syncErr)

	daemon.mu.Lock()
	c := daemon.containers[name]
	daemon.mu.Unlock()
	require.NotNil(t, c)
	assert.Equal(t, "new", c.req.Image)
	_, secrets := parseDockerEnvVarsForContainer(c.req.Env, c.req.Labels)
	assert.Equal(t, "updated", secrets["FOO"])
}

func TestDockerProvisioner_Destroy_CleansUpLeftoverBackupContainer(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)
	backupName := dockerBackupContainerName(name)

	// Simulate a leftover backup container still referencing the workspace volume after a transient delete failure.
	daemon.mu.Lock()
	daemon.containers[backupName] = &fakeDockerContainer{
		req: dockerContainerCreateRequest{
			Image: "old",
			HostConfig: dockerHostConfig{
				Binds: []string{name + ":/workspace"},
			},
		},
	}
	daemon.mu.Unlock()

	require.NoError(t, prov.Destroy(context.Background(), env))

	daemon.mu.Lock()
	_, hasCtr := daemon.containers[name]
	_, hasBackup := daemon.containers[backupName]
	_, hasVol := daemon.volumes[name]
	daemon.mu.Unlock()
	assert.False(t, hasCtr, "canonical container must be removed")
	assert.False(t, hasBackup, "leftover backup container must be removed")
	assert.False(t, hasVol, "workspace volume must be removed once backup is gone")
}

func TestDockerProvisioner_EnsureRunning_DoesNotRecreateRunningContainer(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, true)

	require.NoError(t, prov.EnsureRunning(context.Background(), env))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	for _, c := range daemon.calls {
		assert.False(t, strings.HasPrefix(c, "DELETE "), "unexpected %s", c)
		assert.False(t, strings.Contains(c, "/containers/create"), "unexpected %s", c)
	}
	assert.Equal(t, "old", daemon.containers[name].req.Image)
}

func TestDockerProvisioner_Wake_HardRecreateRecreatesRunningContainer(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, true)

	require.NoError(t, prov.Wake(context.Background(), env, WithHardRecreate()))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	c := daemon.containers[name]
	require.NotNil(t, c)
	assert.Equal(t, "new", c.req.Image)
	assert.True(t, c.running)
	_, secrets := parseDockerEnvVarsForContainer(c.req.Env, c.req.Labels)
	assert.Equal(t, "bar", secrets["FOO"])
}

func TestDockerProvisioner_PullsMissingRunnerImageBeforeRecreate(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.mu.Unlock()

	require.NoError(t, prov.EnsureRunning(context.Background(), env))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	pull, stop := -1, -1
	for i, c := range daemon.calls {
		path, _, _ := strings.Cut(c, "?")
		if pull < 0 && strings.HasSuffix(path, "/images/create") {
			pull = i
		}
		if stop < 0 && strings.HasSuffix(path, "/containers/"+name+"/stop") {
			stop = i
		}
	}
	require.GreaterOrEqual(t, pull, 0, "calls: %v", daemon.calls)
	require.GreaterOrEqual(t, stop, 0, "calls: %v", daemon.calls)
	require.Less(t, pull, stop, "the image must be pulled before the old container is stopped; calls: %v", daemon.calls)
	assert.Equal(t, "new", daemon.containers[name].req.Image)
	assert.True(t, daemon.containers[name].running)
}

func TestDockerProvisioner_FailedPullKeepsOldContainer(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.pullError = "manifest unknown"
	daemon.mu.Unlock()

	err := prov.EnsureRunning(context.Background(), env)
	require.ErrorContains(t, err, "pull runner image new: manifest unknown")

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	ctr := daemon.containers[name]
	require.NotNil(t, ctr, "the old container keeps its name")
	assert.Equal(t, "old", ctr.req.Image)
	for _, c := range daemon.calls {
		assert.NotContains(t, c, "/containers/"+name+"/rename", "a failed pull must not touch the old container")
		assert.NotContains(t, c, "/containers/create")
	}
}

func TestDockerProvisioner_CreatePullsMissingImage(t *testing.T) {
	daemon := newFakeDockerDaemon()
	daemon.missingImages = map[string]bool{"ghcr.io/belov38/bettermost-runner:v0.3.2": true}
	srv := httptest.NewServer(daemon)
	defer srv.Close()
	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		BaseURL:         srv.URL,
		HTTPClient:      srv.Client(),
		RunnerImage:     "ghcr.io/belov38/bettermost-runner:v0.3.2",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)
	env := &model.AgentEnvironment{
		Id:              model.NewId(),
		OwnerUserId:     model.NewId(),
		ProvisionerKind: model.AgentProvisionerDocker,
		WorkspaceRoot:   "/workspace",
	}

	require.NoError(t, prov.EnsureEnvironment(context.Background(), env, "tok-initial-123"))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	assert.Empty(t, daemon.missingImages, "the runner image must have been pulled")
	assert.Contains(t, daemon.calls, "GET /v1.43/images/ghcr.io/belov38/bettermost-runner:v0.3.2/json")
}

func TestDockerProvisioner_TokenRotationFailedPullKeepsOldContainer(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, true)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.pullError = "manifest unknown"
	daemon.mu.Unlock()

	rotated, err := prov.RotateRunnerToken(context.Background(), env, "tok-rotated-456")
	require.ErrorContains(t, err, "pull runner image new: manifest unknown")
	assert.False(t, rotated)

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	ctr := daemon.containers[name]
	require.NotNil(t, ctr, "a failed pull must not remove the runner")
	assert.Equal(t, "old", ctr.req.Image)
	assert.True(t, ctr.running)
	token, _ := parseDockerEnvVarsForContainer(ctr.req.Env, ctr.req.Labels)
	assert.Equal(t, "tok-initial-123", token)
}

func TestDockerProvisioner_TokenRotationPullsBeforeOwnershipCheck(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, true)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.mu.Unlock()

	pulledBeforeCheck := false
	rotated, err := prov.RotateRunnerTokenIfCurrent(context.Background(), env, "tok-rotated-456", func() (bool, error) {
		daemon.mu.Lock()
		defer daemon.mu.Unlock()
		pulledBeforeCheck = len(daemon.missingImages) == 0
		return true, nil
	})
	require.NoError(t, err)
	assert.True(t, rotated)
	assert.True(t, pulledBeforeCheck, "a long pull must not sit between the ownership check and the replacement")

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	token, _ := parseDockerEnvVarsForContainer(daemon.containers[name].req.Env, daemon.containers[name].req.Labels)
	assert.Equal(t, "tok-rotated-456", token)
	assert.Equal(t, "new", daemon.containers[name].req.Image)
}

func TestDockerPullPinsLatestForUntaggedImages(t *testing.T) {
	for image, tagged := range map[string]bool{
		"ghcr.io/belov38/bettermost-runner:v0.3.2":           true,
		"ghcr.io/belov38/bettermost-runner":                  false,
		"registry.example.com:5000/runner":                   false,
		"registry.example.com:5000/runner:1":                 true,
		"ghcr.io/belov38/bettermost-runner@sha256:" + "ab12": true,
		"runner": false,
	} {
		assert.Equal(t, tagged, imageRefHasTagOrDigest(image), image)
	}

	daemon := newFakeDockerDaemon()
	daemon.missingImages = map[string]bool{"registry.example.com:5000/runner": true}
	srv := httptest.NewServer(daemon)
	defer srv.Close()
	prov, err := NewDockerProvisioner(DockerProvisionerConfig{
		BaseURL:         srv.URL,
		HTTPClient:      srv.Client(),
		RunnerImage:     "registry.example.com:5000/runner",
		RunnerServerURL: "https://chat.example.com",
	})
	require.NoError(t, err)
	require.NoError(t, prov.ensureRunnerImage(context.Background()))
	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	assert.Contains(t, daemon.calls, "POST /v1.43/images/create?fromImage=registry.example.com%3A5000%2Frunner&tag=latest")
}

// Another server node sharing the Docker host rotates the runner token while this node pulls.
func rotateTokenDuringPull(name, token string) func(d *fakeDockerDaemon) {
	return func(d *fakeDockerDaemon) {
		c := d.containers[name]
		env := make([]string, 0, len(c.req.Env))
		for _, e := range c.req.Env {
			if strings.HasPrefix(e, dockerRunnerTokenEnvKey+"=") {
				e = dockerRunnerTokenEnvKey + "=" + token
			}
			env = append(env, e)
		}
		c.req.Env = env
	}
}

func TestDockerProvisioner_WakeUsesTokenRotatedDuringPull(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, false)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.onPull = rotateTokenDuringPull(name, "tok-rotated-elsewhere")
	daemon.mu.Unlock()

	require.NoError(t, prov.EnsureRunning(context.Background(), env))

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	token, secrets := parseDockerEnvVarsForContainer(daemon.containers[name].req.Env, daemon.containers[name].req.Labels)
	assert.Equal(t, "tok-rotated-elsewhere", token)
	assert.Equal(t, map[string]string{"FOO": "bar"}, secrets)
	assert.Equal(t, "new", daemon.containers[name].req.Image)
}

func TestDockerProvisioner_SyncSecretsUsesTokenRotatedDuringPull(t *testing.T) {
	daemon, prov, env, name := newImageSwapDockerFixture(t, true)
	daemon.mu.Lock()
	daemon.missingImages = map[string]bool{"new": true}
	daemon.onPull = rotateTokenDuringPull(name, "tok-rotated-elsewhere")
	daemon.mu.Unlock()

	_, err := prov.SyncSecrets(context.Background(), env, map[string]string{"BAZ": "qux"}, nil)
	require.NoError(t, err)

	daemon.mu.Lock()
	defer daemon.mu.Unlock()
	token, secrets := parseDockerEnvVarsForContainer(daemon.containers[name].req.Env, daemon.containers[name].req.Labels)
	assert.Equal(t, "tok-rotated-elsewhere", token)
	assert.Equal(t, map[string]string{"FOO": "bar", "BAZ": "qux"}, secrets)
}
