// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

//go:build e2e_ha

package hae2e

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	_ "github.com/lib/pq"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
)

const testS3Bucket = "bettermost-ha-e2e"

type syncedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type serverPod struct {
	name       string
	baseURL    string
	wsURL      string
	pluginsDir string
	clientDir  string
	cmd        *exec.Cmd
	logs       *syncedBuffer

	exitOnce sync.Once
	doneCh   chan struct{}
	exitErr  error
}

func (p *serverPod) done() <-chan struct{} {
	return p.doneCh
}

func (p *serverPod) waitErr() error {
	<-p.doneCh
	return p.exitErr
}

func (p *serverPod) sendSIGTERM() error {
	if p.cmd == nil || p.cmd.Process == nil {
		return errors.New("process not started")
	}
	return p.cmd.Process.Signal(syscall.SIGTERM)
}

func (p *serverPod) killAndWait() {
	if p.cmd == nil || p.cmd.Process == nil {
		return
	}
	select {
	case <-p.doneCh:
		return
	default:
	}
	_ = p.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-p.doneCh:
		return
	case <-time.After(10 * time.Second):
		_ = p.cmd.Process.Kill()
		<-p.doneCh
	}
}

func (p *serverPod) ping(ctx context.Context, readiness bool) (int, map[string]string, error) {
	u := p.baseURL + "/api/v4/system/ping"
	if readiness {
		u += "?readiness=true"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return 0, nil, err
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return resp.StatusCode, nil, err
	}
	var payload map[string]string
	_ = json.Unmarshal(body, &payload)
	return resp.StatusCode, payload, nil
}

func (p *serverPod) waitReady(t *testing.T, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case <-p.doneCh:
			t.Fatalf("pod %s exited before becoming ready (err=%v)\nlogs:\n%s", p.name, p.exitErr, tailString(p.logs.String(), 8192))
		default:
		}
		code, payload, err := p.ping(context.Background(), true)
		if err == nil && code == http.StatusOK && payload["status"] == "OK" {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatalf("pod %s did not become ready within %s\nlogs:\n%s", p.name, timeout, tailString(p.logs.String(), 8192))
}

func (p *serverPod) newClient(authToken string) *model.Client4 {
	c := model.NewAPIv4Client(p.baseURL)
	if authToken != "" {
		c.SetToken(authToken)
	}
	return c
}

type twoPodCluster struct {
	t         *testing.T
	serverDir string
	binary    string
	dbDSN     string
	s3        *fakeS3Server
	podA      *serverPod
	podB      *serverPod
}

func startTwoPodCluster(t *testing.T) *twoPodCluster {
	t.Helper()

	serverDir := resolveServerDir(t)
	binary := ensureServerBinary(t, serverDir)
	dbDSN := createIsolatedTestDatabase(t)
	s3 := newFakeS3Server(testS3Bucket)
	t.Cleanup(s3.Close)

	portA := reserveFreePort(t)
	portB := reserveFreePort(t)
	siteURL := fmt.Sprintf("http://127.0.0.1:%d", portA)
	clusterName := "ha-e2e-" + randomHex(t, 4)

	c := &twoPodCluster{
		t:         t,
		serverDir: serverDir,
		binary:    binary,
		dbDSN:     dbDSN,
		s3:        s3,
	}

	// Start Pod A first so PostgreSQL schema and DB-backed config initialize once cleanly.
	c.podA = c.startPod(t, "ha-pod-a", portA, siteURL, clusterName)
	c.podA.waitReady(t, 90*time.Second)

	// Start Pod B against the same PostgreSQL database and S3 server, with completely separate local dirs.
	c.podB = c.startPod(t, "ha-pod-b", portB, siteURL, clusterName)
	c.podB.waitReady(t, 90*time.Second)

	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("=== Pod A (%s) logs (tail) ===\n%s", c.podA.name, tailString(c.podA.logs.String(), 12000))
			t.Logf("=== Pod B (%s) logs (tail) ===\n%s", c.podB.name, tailString(c.podB.logs.String(), 12000))
		}
	})

	return c
}

func (c *twoPodCluster) startPod(t *testing.T, podName string, port int, siteURL, clusterName string) *serverPod {
	t.Helper()

	pluginsDir := t.TempDir()
	clientPluginsDir := t.TempDir()

	listenAddr := fmt.Sprintf("127.0.0.1:%d", port)
	baseURL := "http://" + listenAddr
	wsURL := "ws://" + listenAddr

	cmd := exec.Command(c.binary, "server")
	cmd.Dir = c.serverDir

	logs := &syncedBuffer{}
	cmd.Stdout = logs
	cmd.Stderr = logs

	cmd.Env = append(filteredBaseEnv(),
		"POD_NAME="+podName,
		"MM_CONFIG="+c.dbDSN,
		"MM_SQLSETTINGS_DRIVERNAME=postgres",
		"MM_SQLSETTINGS_DATASOURCE="+c.dbDSN,
		"MM_SERVICESETTINGS_LISTENADDRESS="+listenAddr,
		"MM_SERVICESETTINGS_SITEURL="+siteURL,
		"MM_SERVICESETTINGS_ALLOWCORSFROM=*",
		"MM_SERVICESETTINGS_ENABLELOCALMODE=false",
		"MM_SERVICESETTINGS_ENABLEONBOARDINGFLOW=false",
		"MM_SERVICESETTINGS_DRAINDELAYSECONDS=2",
		"MM_SERVICESETTINGS_GRACEFULSHUTDOWNTIMEOUTSECONDS=10",
		"MM_CLUSTERSETTINGS_ENABLE=true",
		"MM_CLUSTERSETTINGS_CLUSTERNAME="+clusterName,
		"MM_FILESETTINGS_DRIVERNAME=amazons3",
		"MM_FILESETTINGS_AMAZONS3ENDPOINT="+c.s3.Endpoint(),
		"MM_FILESETTINGS_AMAZONS3BUCKET="+testS3Bucket,
		"MM_FILESETTINGS_AMAZONS3REGION=us-east-1",
		"MM_FILESETTINGS_AMAZONS3SSL=false",
		"MM_FILESETTINGS_AMAZONS3ACCESSKEYID=test-access-key",
		"MM_FILESETTINGS_AMAZONS3SECRETACCESSKEY=test-secret-key",
		"MM_PLUGINSETTINGS_ENABLE=false",
		"MM_PLUGINSETTINGS_AUTOMATICPREPACKAGEDPLUGINS=false",
		"MM_PLUGINSETTINGS_DIRECTORY="+pluginsDir,
		"MM_PLUGINSETTINGS_CLIENTDIRECTORY="+clientPluginsDir,
		"MM_HARNESSSETTINGS_ENABLE=true",
		"MM_HARNESSSETTINGS_PROVISIONERMODE=external",
		"MM_HARNESSSETTINGS_ACCESSMODE=all",
		"MM_LOGSETTINGS_ENABLECONSOLE=true",
		"MM_LOGSETTINGS_CONSOLELEVEL=INFO",
		"MM_LOGSETTINGS_ENABLEFILE=false",
		"MM_LOGSETTINGS_ENABLEDIAGNOSTICS=false",
		"MM_EMAILSETTINGS_SENDEMAILNOTIFICATIONS=false",
		"MM_EMAILSETTINGS_REQUIREEMAILVERIFICATION=false",
	)

	require.NoError(t, cmd.Start(), "start pod %s", podName)

	pod := &serverPod{
		name:       podName,
		baseURL:    baseURL,
		wsURL:      wsURL,
		pluginsDir: pluginsDir,
		clientDir:  clientPluginsDir,
		cmd:        cmd,
		logs:       logs,
		doneCh:     make(chan struct{}),
	}

	go func() {
		err := cmd.Wait()
		pod.exitOnce.Do(func() {
			pod.exitErr = err
			close(pod.doneCh)
		})
	}()

	t.Cleanup(pod.killAndWait)
	return pod
}

func filteredBaseEnv() []string {
	var out []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "MM_") || strings.HasPrefix(kv, "POD_NAME=") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func resolveServerDir(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	require.True(t, ok, "runtime.Caller failed")
	// file is <repo>/server/tests/ha_e2e/cluster_harness.go
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

func ensureServerBinary(t *testing.T, serverDir string) string {
	t.Helper()
	if existing := strings.TrimSpace(os.Getenv("BETTERMOST_E2E_BIN")); existing != "" {
		absPath, err := filepath.Abs(existing)
		require.NoError(t, err, "resolve BETTERMOST_E2E_BIN=%q", existing)
		st, err := os.Stat(absPath)
		require.NoError(t, err, "BETTERMOST_E2E_BIN=%q not accessible", absPath)
		require.False(t, st.IsDir(), "BETTERMOST_E2E_BIN=%q must be a binary file", absPath)
		return absPath
	}

	binPath := filepath.Join(t.TempDir(), "bettermost")
	cmd := exec.Command("go", "build", "-o", binPath, "./cmd/mattermost")
	cmd.Dir = serverDir
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, "go build ./cmd/mattermost failed:\n%s", string(out))
	return binPath
}

func postgresAdminDSN() string {
	if raw := strings.TrimSpace(os.Getenv("BETTERMOST_E2E_PG_ADMIN_DSN")); raw != "" {
		return raw
	}
	host := strings.TrimSpace(os.Getenv("CI_POSTGRES_HOST"))
	if host == "" {
		host = "127.0.0.1"
	}
	port := strings.TrimSpace(os.Getenv("CI_POSTGRES_PORT"))
	if port == "" {
		port = "5432"
	}
	return fmt.Sprintf("postgres://mmuser:mostest_password@%s/postgres?sslmode=disable", net.JoinHostPort(host, port))
}

func createIsolatedTestDatabase(t *testing.T) string {
	t.Helper()

	adminDSN := postgresAdminDSN()
	adminDB, err := sql.Open("postgres", adminDSN)
	require.NoError(t, err, "open postgres admin connection")
	require.NoError(t, adminDB.Ping(), "ping postgres at %s (start local postgres via make start-docker)", adminDSN)

	dbName := "ha_e2e_" + randomHex(t, 6)
	_, err = adminDB.Exec("CREATE DATABASE " + dbName)
	require.NoError(t, err, "CREATE DATABASE %s", dbName)

	u, err := url.Parse(adminDSN)
	require.NoError(t, err, "parse admin DSN")
	u.Path = "/" + dbName
	testDSN := u.String()

	// Registered before pods are started so LIFO t.Cleanup stops pods first, then drops DB.
	t.Cleanup(func() {
		defer adminDB.Close()
		_, _ = adminDB.Exec(
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
			dbName,
		)
		_, _ = adminDB.Exec("DROP DATABASE IF EXISTS " + dbName)
	})

	return testDSN
}

func reserveFreePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err, "listen ephemeral port")
	port := ln.Addr().(*net.TCPAddr).Port
	require.NoError(t, ln.Close())
	return port
}

func randomHex(t *testing.T, nBytes int) string {
	t.Helper()
	b := make([]byte, nBytes)
	_, err := rand.Read(b)
	require.NoError(t, err)
	return hex.EncodeToString(b)
}

func tailString(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	return "...(truncated)...\n" + s[len(s)-maxBytes:]
}
