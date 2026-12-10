// Copyright (c) 2026-present Bettermost contributors.
// See LICENSE.txt for license information.

package enterprise_test

import (
	"bytes"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/mattermost/mattermost/server/public/model"
	"github.com/mattermost/mattermost/server/public/shared/request"
	"github.com/mattermost/mattermost/server/v8/channels/app/platform"
	"github.com/mattermost/mattermost/server/v8/channels/store/storetest"
	"github.com/mattermost/mattermost/server/v8/channels/testlib"
	"github.com/mattermost/mattermost/server/v8/config"

	// Blank-import enterprise exactly like cmd/mattermost/main.go so init()
	// registers the opt-in cluster factory.
	_ "github.com/mattermost/mattermost/server/v8/enterprise"
)

func newMockBackedPlatformService(t *testing.T, mutateCfg func(cfg *model.Config)) *platform.PlatformService {
	t.Helper()

	tmpDir := t.TempDir()
	cfgStore := config.NewTestMemoryStore()
	cfg := cfgStore.Get()
	*cfg.FileSettings.Directory = filepath.Join(tmpDir, "data")
	*cfg.PluginSettings.Directory = filepath.Join(tmpDir, "plugins")
	*cfg.PluginSettings.ClientDirectory = filepath.Join(tmpDir, "webapp")
	*cfg.PluginSettings.AutomaticPrepackagedPlugins = false
	*cfg.LogSettings.EnableSentry = false
	*cfg.LogSettings.EnableConsole = false
	*cfg.LogSettings.EnableFile = false
	*cfg.ServiceSettings.ListenAddress = "localhost:0"
	*cfg.EmailSettings.EnableEmailBatching = false
	if mutateCfg != nil {
		mutateCfg(cfg)
	}

	mockStore := testlib.GetMockStoreForSetupFunctions()
	ps, err := platform.New(
		platform.ServiceConfig{},
		platform.ConfigStore(cfgStore),
		platform.StoreOverride(mockStore),
		platform.DisableGlobalLogger(),
	)
	require.NoError(t, err)

	require.NoError(t, ps.Start(nil))

	var closeOnce sync.Once
	t.Cleanup(func() {
		closeOnce.Do(func() {
			if c := ps.Cluster(); c != nil {
				c.StopInterNodeCommunication()
			}
			assert.NoError(t, ps.Shutdown())
			assert.NoError(t, ps.ShutdownConfig())
		})
	})

	return ps
}

func resolveEnterpriseTestPostgresDSNFromEnv() string {
	if dsn := os.Getenv("TEST_DATABASE_POSTGRESQL_DSN"); dsn != "" {
		return dsn
	}
	if dsn := os.Getenv("MM_SQLSETTINGS_DATASOURCE"); dsn != "" {
		return dsn
	}
	host := os.Getenv("CI_POSTGRES_HOST")
	port := os.Getenv("CI_POSTGRES_PORT")
	if host != "" || port != "" {
		if host == "" {
			host = "localhost"
		}
		if port == "" {
			port = "5432"
		}
		return fmt.Sprintf("postgres://mmuser:mostest_password@%s/mattermost_test?sslmode=disable&connect_timeout=10", net.JoinHostPort(host, port))
	}
	return ""
}

func makeEnterpriseTestPostgresSqlSettings(t *testing.T) *model.SqlSettings {
	t.Helper()

	if os.Getenv("TEST_DATABASE_POSTGRESQL_DSN") == "" {
		if overrideDSN := resolveEnterpriseTestPostgresDSNFromEnv(); overrideDSN != "" {
			// Provision a temporary DB directly so MM_SQLSETTINGS_DATASOURCE credentials
			// are never exported to TEST_DATABASE_POSTGRESQL_DSN and logged verbatim.
			dsnURL, err := url.Parse(overrideDSN)
			if err != nil {
				// Never print overrideDSN or raw *url.Error, which embeds DSN credentials.
				t.Fatal("failed to parse PostgreSQL test DSN (credentials redacted)")
			}

			// Strip query-level database overrides so lib/pq always connects to the temp DB.
			q := dsnURL.Query()
			q.Del("database")
			q.Del("dbname")
			cleanQuery := q.Encode()

			rootURL := *dsnURL
			rootURL.Path = "postgres"
			rootURL.RawQuery = cleanQuery

			dbName := "db" + strings.ToLower(model.NewId())
			targetURL := *dsnURL
			targetURL.Path = dbName
			targetURL.RawQuery = cleanQuery

			rootDB, err := sql.Open("postgres", rootURL.String())
			require.NoError(t, err)
			defer func() { _ = rootDB.Close() }()

			_, err = rootDB.Exec("CREATE DATABASE " + dbName)
			require.NoError(t, err, "failed to create temporary test database %s", dbName)

			t.Cleanup(func() {
				cleanupDB, openErr := sql.Open("postgres", rootURL.String())
				if openErr != nil {
					return
				}
				defer func() { _ = cleanupDB.Close() }()
				_, _ = cleanupDB.Exec("DROP DATABASE IF EXISTS " + dbName)
			})

			driver := model.DatabaseDriverPostgres
			ds := targetURL.String()
			return &model.SqlSettings{
				DriverName:                        &driver,
				DataSource:                        &ds,
				DataSourceReplicas:                []string{},
				DataSourceSearchReplicas:          []string{},
				MaxIdleConns:                      new(10),
				ConnMaxLifetimeMilliseconds:       new(3600000),
				ConnMaxIdleTimeMilliseconds:       new(300000),
				MaxOpenConns:                      new(100),
				Trace:                             new(false),
				QueryTimeout:                      new(60),
				AnalyticsQueryTimeout:             new(300),
				MigrationsStatementTimeoutSeconds: new(60),
				ReplicaMonitorIntervalSeconds:     new(5),
			}
		}
	}

	sqlSettings := storetest.MakeSqlSettings(model.DatabaseDriverPostgres)
	t.Cleanup(func() {
		storetest.CleanupSqlSettings(sqlSettings)
	})
	return sqlSettings
}

func newPostgresPlatformService(t *testing.T, sqlSettings *model.SqlSettings, clusterName, nodeID string) (*platform.PlatformService, func()) {
	t.Helper()

	tmpDir := t.TempDir()
	cfgStore := config.NewTestMemoryStore()
	cfg := cfgStore.Get().Clone()
	cfg.SqlSettings = *sqlSettings
	cfg.SqlSettings.ConnMaxLifetimeMilliseconds = new(0)
	cfg.SqlSettings.ConnMaxIdleTimeMilliseconds = new(0)
	*cfg.ClusterSettings.Enable = true
	*cfg.ClusterSettings.ClusterName = clusterName
	*cfg.ClusterSettings.NodeId = nodeID
	*cfg.EmailSettings.EnableEmailBatching = false
	*cfg.FileSettings.Directory = filepath.Join(tmpDir, "data")
	*cfg.PluginSettings.Directory = filepath.Join(tmpDir, "plugins")
	*cfg.PluginSettings.ClientDirectory = filepath.Join(tmpDir, "webapp")
	*cfg.PluginSettings.AutomaticPrepackagedPlugins = false
	*cfg.LogSettings.EnableSentry = false
	*cfg.LogSettings.EnableConsole = false
	*cfg.LogSettings.EnableFile = false
	*cfg.AnnouncementSettings.AdminNoticesEnabled = false
	*cfg.AnnouncementSettings.UserNoticesEnabled = false
	*cfg.ServiceSettings.ListenAddress = "localhost:0"
	*cfg.MetricsSettings.Enable = false

	_, _, err := cfgStore.Set(cfg)
	require.NoError(t, err)

	ps, err := platform.New(
		platform.ServiceConfig{},
		platform.ConfigStore(cfgStore),
		platform.DisableGlobalLogger(),
	)
	require.NoError(t, err)

	require.NoError(t, ps.Start(nil))

	var shutdownOnce sync.Once
	shutdown := func() {
		shutdownOnce.Do(func() {
			if c := ps.Cluster(); c != nil {
				c.StopInterNodeCommunication()
			}
			assert.NoError(t, ps.Shutdown())
			assert.NoError(t, ps.ShutdownConfig())
		})
	}
	t.Cleanup(shutdown)

	return ps, shutdown
}

func TestClusterRegistrationOptInDisabled(t *testing.T) {
	ps := newMockBackedPlatformService(t, func(cfg *model.Config) {
		*cfg.ClusterSettings.Enable = false
		*cfg.SqlSettings.DriverName = model.DatabaseDriverPostgres
	})

	assert.Nil(t, ps.Cluster(), "Cluster() must be nil when ClusterSettings.Enable is false")
	assert.True(t, ps.IsLeader(), "IsLeader() must be true when clustering is disabled")
	assert.Empty(t, ps.ClusterNodeID(), "ClusterNodeID() must be empty when clustering is disabled")
}

func TestClusterRegistrationNonPostgresReturnsNil(t *testing.T) {
	for _, driver := range []string{"mysql", ""} {
		t.Run("driver="+driver, func(t *testing.T) {
			// SqlSettings.isValid() rejects non-Postgres drivers on configStore.Set,
			// so mutate the test memory store config directly before platform.New
			// to exercise the registered enterprise factory's driver guard.
			ps := newMockBackedPlatformService(t, func(cfg *model.Config) {
				*cfg.ClusterSettings.Enable = true
				*cfg.SqlSettings.DriverName = driver
			})

			assert.Nil(t, ps.Cluster(), "Cluster() must be nil for non-postgres driver %q", driver)
			assert.True(t, ps.IsLeader(), "IsLeader() must be true when no cluster backend is attached")
			assert.Empty(t, ps.ClusterNodeID())
		})
	}
}

func TestTwoPlatformServicesBroadcastAndCacheInvalidation(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping real PostgreSQL cluster integration test in short mode")
	}

	sqlSettings := makeEnterpriseTestPostgresSqlSettings(t)

	clusterName := "entit" + strings.ToLower(model.NewId()[:8])

	// Construct psA first so schema migrations complete before psB opens the shared DB.
	psA, shutdownA := newPostgresPlatformService(t, sqlSettings, clusterName, "pod-a")
	psB, shutdownB := newPostgresPlatformService(t, sqlSettings, clusterName, "pod-b")

	require.NotNil(t, psA.Cluster(), "pod-a must have a pgcluster backend when clustering is enabled on Postgres")
	require.NotNil(t, psB.Cluster(), "pod-b must have a pgcluster backend when clustering is enabled on Postgres")

	psA.RegisterClusterHandlers()
	psB.RegisterClusterHandlers()

	var receivedMu sync.Mutex
	var receivedEvents []*model.WebSocketEvent
	psB.Cluster().RegisterClusterMessageHandler(model.ClusterEventPublish, func(msg *model.ClusterMessage) {
		ev, err := model.WebSocketEventFromJSON(bytes.NewReader(msg.Data))
		if err != nil {
			return
		}
		receivedMu.Lock()
		receivedEvents = append(receivedEvents, ev)
		receivedMu.Unlock()
	})

	psA.Cluster().StartInterNodeCommunication()
	psB.Cluster().StartInterNodeCommunication()

	assert.Equal(t, "pod-a", psA.NodeID())
	assert.Equal(t, "pod-b", psB.NodeID())
	assert.Equal(t, psA.NodeID(), psA.ClusterNodeID())
	assert.Equal(t, psB.NodeID(), psB.ClusterNodeID())

	hasClusterIDs := func(ps *platform.PlatformService, want ...string) bool {
		infos, err := ps.Cluster().GetClusterInfos()
		if err != nil {
			return false
		}
		got := make([]string, 0, len(infos))
		for _, info := range infos {
			got = append(got, info.Id)
		}
		for _, id := range want {
			if !slices.Contains(got, id) {
				return false
			}
		}
		return true
	}

	require.Eventually(t, func() bool {
		return hasClusterIDs(psA, "pod-a", "pod-b") && hasClusterIDs(psB, "pod-a", "pod-b")
	}, 10*time.Second, 50*time.Millisecond, "both nodes should report each other in GetClusterInfos()")

	require.Eventually(t, func() bool {
		return psA.IsLeader() != psB.IsLeader()
	}, 10*time.Second, 50*time.Millisecond, "exactly one node should hold cluster leadership")

	// 1. Small ClusterEventPublish (inline LISTEN/NOTIFY fast path)
	smallEvent := model.NewWebSocketEvent(model.WebsocketEventPosted, "", model.NewId(), "", nil, "")
	smallEvent.Add("marker", "small-payload")
	psA.Publish(smallEvent)

	// 2. Large (>10 KB) ClusterEventPublish (clusterevents overflow path)
	largePayload := strings.Repeat("A", 12*1024)
	largeEvent := model.NewWebSocketEvent(model.WebsocketEventPostEdited, "", model.NewId(), "", nil, "")
	largeEvent.Add("marker", "large-payload")
	largeEvent.Add("blob", largePayload)
	psA.Publish(largeEvent)

	findReceived := func(marker string) *model.WebSocketEvent {
		receivedMu.Lock()
		defer receivedMu.Unlock()
		for _, ev := range receivedEvents {
			if ev.GetData()["marker"] == marker {
				return ev
			}
		}
		return nil
	}

	require.Eventually(t, func() bool {
		return findReceived("small-payload") != nil && findReceived("large-payload") != nil
	}, 10*time.Second, 50*time.Millisecond, "pod-b should receive both small and >10KB publish events from pod-a")

	gotSmall := findReceived("small-payload")
	require.NotNil(t, gotSmall)
	assert.Equal(t, model.WebsocketEventPosted, gotSmall.EventType())

	gotLarge := findReceived("large-payload")
	require.NotNil(t, gotLarge)
	assert.Equal(t, model.WebsocketEventPostEdited, gotLarge.EventType())
	assert.Equal(t, largePayload, gotLarge.GetData()["blob"])

	// 3. ClusterEventClearSessionCacheForUser invalidation across nodes
	rctx := request.TestContext(t)
	userID := model.NewId()
	session := &model.Session{
		Id:     model.NewId(),
		Token:  model.NewId(),
		UserId: userID,
	}
	require.NoError(t, psB.AddSessionToCache(session))

	cached, err := psB.GetSession(rctx, session.Token)
	require.NoError(t, err)
	require.Equal(t, session.Id, cached.Id)

	psA.ClearUserSessionCache(userID)

	require.Eventually(t, func() bool {
		_, getErr := psB.GetSession(rctx, session.Token)
		return getErr != nil
	}, 10*time.Second, 50*time.Millisecond, "pod-b should clear its local session cache after pod-a broadcasts ClearUserSessionCache")

	// 4. InvalidateAllCachesSkipSend on pod-a must NOT rebroadcast store cache invalidations to pod-b.
	var rebroadcastCount atomic.Int32
	for _, ev := range []model.ClusterEvent{
		model.ClusterEventInvalidateAllCaches,
		model.ClusterEventInvalidateCacheForTeams,
		model.ClusterEventInvalidateCacheForChannel,
		model.ClusterEventInvalidateCacheForUser,
		model.ClusterEventInvalidateCacheForLastPosts,
		model.ClusterEventInvalidateCacheForFileInfos,
		model.ClusterEventInvalidateCacheForWebhooks,
		model.ClusterEventInvalidateCacheForDeliveryTracking,
		model.ClusterEventInvalidateCacheForRoles,
		model.ClusterEventInvalidateCacheForRolePermissions,
	} {
		psB.Cluster().RegisterClusterMessageHandler(ev, func(msg *model.ClusterMessage) {
			rebroadcastCount.Add(1)
		})
	}

	require.Nil(t, psA.InvalidateAllCachesSkipSend())

	// Publish a fence event from pod-a after InvalidateAllCachesSkipSend so any spurious
	// FIFO broadcasts would have arrived at pod-b before the fence does.
	fenceEvent := model.NewWebSocketEvent(model.WebsocketEventPosted, "", model.NewId(), "", nil, "")
	fenceEvent.Add("marker", "skip-send-fence")
	psA.Publish(fenceEvent)

	require.Eventually(t, func() bool {
		return findReceived("skip-send-fence") != nil
	}, 10*time.Second, 50*time.Millisecond, "pod-b should receive post-purge fence event")
	assert.Equal(t, int32(0), rebroadcastCount.Load(), "InvalidateAllCachesSkipSend must not rebroadcast cache clears to peers")

	// Cleanly stop inter-node communication and shut down both services.
	shutdownA()
	shutdownB()
}

func TestInvalidateAllCachesSkipSendPurgesRoleCaches(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping real PostgreSQL role cache invalidation test in short mode")
	}

	sqlSettings := makeEnterpriseTestPostgresSqlSettings(t)

	clusterName := "roleinv" + strings.ToLower(model.NewId()[:8])
	ps, shutdown := newPostgresPlatformService(t, sqlSettings, clusterName, "pod-role-cache")
	defer shutdown()

	rctx := request.TestContext(t)

	// Seed default built-in roles required by Scheme().Save() on a fresh test DB.
	for _, role := range model.MakeDefaultRoles() {
		_, err := ps.Store.Role().Save(role)
		require.NoError(t, err)
	}

	// Create a team scheme + channel scheme + team + channel so both roleCache
	// and rolePermissionsCache (ChannelHigherScopedPermissions) are exercised.
	teamScheme, err := ps.Store.Scheme().Save(&model.Scheme{
		DisplayName: "Team Scheme " + model.NewId()[:6],
		Name:        "team_scheme_" + strings.ToLower(model.NewId()[:8]),
		Description: "team scheme for role cache recovery test",
		Scope:       model.SchemeScopeTeam,
	})
	require.NoError(t, err)

	channelScheme, err := ps.Store.Scheme().Save(&model.Scheme{
		DisplayName: "Channel Scheme " + model.NewId()[:6],
		Name:        "chan_scheme_" + strings.ToLower(model.NewId()[:8]),
		Description: "channel scheme for role cache recovery test",
		Scope:       model.SchemeScopeChannel,
	})
	require.NoError(t, err)

	team, err := ps.Store.Team().Save(&model.Team{
		DisplayName: "Role Test Team",
		Name:        "team" + strings.ToLower(model.NewId()[:8]),
		Email:       "role-test@example.com",
		Type:        model.TeamOpen,
		SchemeId:    &teamScheme.Id,
	})
	require.NoError(t, err)

	_, err = ps.Store.Channel().Save(rctx, &model.Channel{
		TeamId:      team.Id,
		DisplayName: "Role Test Channel",
		Name:        "chan" + strings.ToLower(model.NewId()[:8]),
		Type:        model.ChannelTypeOpen,
		SchemeId:    &channelScheme.Id,
	}, -1)
	require.NoError(t, err)

	higherRoleName := teamScheme.DefaultChannelUserRole
	chanRoleName := channelScheme.DefaultChannelUserRole

	// Seed initial permissions on the higher-scoped role.
	higherRole, err := ps.Store.Role().GetByName(rctx, higherRoleName)
	require.NoError(t, err)
	higherRole.Permissions = []string{model.PermissionCreatePost.Id}
	_, err = ps.Store.Role().Save(higherRole)
	require.NoError(t, err)

	// Populate both roleCache and rolePermissionsCache through LocalCacheStore.
	got1, err := ps.Store.Role().GetByName(rctx, higherRoleName)
	require.NoError(t, err)
	assert.Equal(t, []string{model.PermissionCreatePost.Id}, got1.Permissions)

	perms1, err := ps.Store.Role().ChannelHigherScopedPermissions([]string{chanRoleName})
	require.NoError(t, err)
	require.Contains(t, perms1, chanRoleName)
	assert.Contains(t, perms1[chanRoleName].Permissions, model.PermissionCreatePost.Id)
	assert.NotContains(t, perms1[chanRoleName].Permissions, model.PermissionEditPost.Id)

	// Mutate the higher-scoped role directly in PostgreSQL (simulating another node's
	// update whose invalidation notification was missed while this node was disconnected).
	updatedPerms := " " + model.PermissionCreatePost.Id + " " + model.PermissionEditPost.Id
	_, err = ps.MasterDB().Exec("UPDATE roles SET permissions = $1 WHERE name = $2", updatedPerms, higherRoleName)
	require.NoError(t, err)

	// Confirm both caches still serve stale pre-update data before recovery.
	staleRole, err := ps.Store.Role().GetByName(rctx, higherRoleName)
	require.NoError(t, err)
	assert.Equal(t, []string{model.PermissionCreatePost.Id}, staleRole.Permissions)

	stalePerms, err := ps.Store.Role().ChannelHigherScopedPermissions([]string{chanRoleName})
	require.NoError(t, err)
	assert.NotContains(t, stalePerms[chanRoleName].Permissions, model.PermissionEditPost.Id)

	// Run local cluster recovery cache invalidation.
	require.Nil(t, ps.InvalidateAllCachesSkipSend())

	// Both roleCache and rolePermissionsCache must now reflect the fresh DB row.
	freshRole, err := ps.Store.Role().GetByName(rctx, higherRoleName)
	require.NoError(t, err)
	assert.Contains(t, freshRole.Permissions, model.PermissionCreatePost.Id)
	assert.Contains(t, freshRole.Permissions, model.PermissionEditPost.Id)

	freshPerms, err := ps.Store.Role().ChannelHigherScopedPermissions([]string{chanRoleName})
	require.NoError(t, err)
	require.Contains(t, freshPerms, chanRoleName)
	assert.Contains(t, freshPerms[chanRoleName].Permissions, model.PermissionCreatePost.Id)
	assert.Contains(t, freshPerms[chanRoleName].Permissions, model.PermissionEditPost.Id)
}
