# HA Slice 1A (PostgreSQL-Only Leaderless `ClusterInterface`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement an opt-in, PostgreSQL-only, leaderless `einterfaces.ClusterInterface` (`pgcluster`) with `LISTEN/NOTIFY` fast path, `UNLOGGED` `clusterevents` overflow, live peer discovery, bounded scatter-gather RPCs, DB-backed config reload, and a PostgreSQL session advisory-lock `IsLeader()` compatibility shim.

**Architecture:** `pgcluster` lives in `server/channels/app/platform/pgcluster` behind a narrow `Host` interface satisfied by `*platform.PlatformService`, and is registered via `platform.RegisterClusterInterface` in `server/enterprise/cluster.go` only when `ClusterSettings.Enable == true` and `SqlSettings.DriverName == "postgres"`. Outbound broadcasts flow through a single-worker bounded FIFO queue on `MasterDB()`; inbound notifications route from a dedicated `pq.Listener` into isolated fast-lane and bounded RPC-request lanes; `IsLeader()` runs on a separate pinned session connection using `ListenerDataSource` (falling back to `SqlSettings.DataSource`).

**Tech Stack:** Go 1.27 (`mise exec -- go ...`), `github.com/lib/pq` (Mattermost fork `v1.12.4`, already in `server/go.mod`), PostgreSQL 16/18 (`UNLOGGED` table, `LISTEN/NOTIFY`, `pg_try_advisory_lock`), `testify/require` + `testify/assert`.

**Spec:** `docs/superpowers/specs/2026-12-10-ha-slice-1a-pg-cluster-design.md`

## Global Constraints

- Opt-in only: active ONLY when `ClusterSettings.Enable == true` AND `SqlSettings.DriverName == "postgres"`. Default (`Enable == false`) leaves `PlatformService.Cluster() == nil` and `IsLeader() == true`.
- Portable across any standard Kubernetes distribution and any standard PostgreSQL deployment (no k3s-only or CNPG-only assumptions in code, SQL, or docs).
- Every `clusterevents` query (`INSERT`/`SELECT`/`DELETE`) and `SELECT pg_notify(...)` MUST execute on the primary DB (`PlatformService.MasterDB()` -> `ps.sqlStore.GetMaster().DB().DB`), never read replicas.
- `pq.Listener` and the leader advisory-lock session MUST use `ClusterSettings.ListenerDataSource` when non-empty, falling back to `SqlSettings.DataSource`. Never log raw DSN credentials.
- `ClusterSettings.ListenerDataSource` must be redacted in `model.Config.Sanitize` (empty stays `""`), restored from `FakeSetting` in `config.Desanitize`, and listed in `configSensitivePaths` (`server/config/diff.go`).
- `maxInlineNotifyBytes = 7500` (measured on the final marshaled JSON envelope); `maxPayloadBytes = 32 << 20` (32 MiB); `clusterevents` TTL = 5 minutes; cleanup batch size = 1000 rows every 60 s.
- `ClusterInfo.IPAddress` must always be non-empty (`AdvertiseAddress` -> `POD_IP` -> `GetServerIPAddress` -> `"127.0.0.1"`).
- `StartInterNodeCommunication()` must never deadlock `Server.Start()`: subscribe asynchronously with a bounded wait budget (`5 s` default); if the budget expires, log an actionable error, keep retrying in the background, report `HealthScore() > 0`, and trigger `InvalidateAllCachesSkipSend()` on late connect as well as on reconnect.
- Do not modify `store.Store` or `deploy/k8s/bettermost/04-server.yaml` (stays `replicas: 1`).
- Never run `go mod tidy` directly; zero new Go module dependencies.
- All tests run from `bettermost/server` via `mise exec -- go test ...` (with local `mattermost-postgres` on `localhost:5432` or `CI_POSTGRES_HOST`/`CI_POSTGRES_PORT`).

## Review Focus

1. **Malformed/unknown `pg_notify` payloads:** Corrupt JSON, unknown version, or missing overflow row must log a warning and continue processing subsequent notifications without crashing or stalling the listener loop (pinned in Task 2).
2. **Lifecycle edge calls:** Calling `StopInterNodeCommunication()` or `Shutdown()` multiple times, concurrently, or before `StartInterNodeCommunication()`, or calling `SendClusterMessage` before start / after stop, must never panic or deadlock (pinned in Task 2).
3. **Oversized or punctuation-heavy `ClusterName` / `NodeID`:** Values >64 chars or containing hyphens/dots/uppercase/spaces must produce valid lowercase PostgreSQL `LISTEN/NOTIFY` identifiers (<=63 chars) and fit `VARCHAR(64)` columns in `clusterdiscovery` and `clusterevents` without SQL errors (pinned in Task 2 & Task 3).
4. **Libpq `key=value` DSNs and special characters in `ListenerDataSource`:** Must connect cleanly with `pq.NewListener` / `sql.Open("postgres", ...)` and sanitize safely without leaking passwords (pinned in Task 1 & Task 2).
5. **Late/mismatched RPC replies & disabled plugins:** Replies arriving after caller timeout, mismatched `ReqID`, or a peer returning `app.plugin.disabled.app_error` must not panic, leak pending entries, or fail healthy peers' results (pinned in Task 4).

---

### Task 1: Config (`ListenerDataSource`), SQL Migration (`000251_create_cluster_events`), and `PlatformService.MasterDB()`

**Files:**
- Modify: `server/public/model/config.go` (`ClusterSettings`, `SetDefaults`, `Sanitize`)
- Modify: `server/public/model/config_test.go`
- Modify: `server/config/utils.go` (`Desanitize`)
- Modify: `server/config/utils_test.go`
- Modify: `server/config/diff.go` (`configSensitivePaths`)
- Modify: `server/config/diff_test.go`
- Modify: `server/channels/app/platform/testdata/support_packet/sanitized_config.json`
- Modify: `server/channels/app/platform/service.go` (`MasterDB()`)
- Create: `server/channels/db/migrations/postgres/000251_create_cluster_events.up.sql`
- Create: `server/channels/db/migrations/postgres/000251_create_cluster_events.down.sql`
- Create: `server/channels/store/sqlstore/cluster_events_migration_test.go`

**Interfaces:**
- Consumes: `model.SanitizeDataSource`, `sqlstore.SqlStore.GetMaster().DB().DB`
- Produces:
  - `model.ClusterSettings.ListenerDataSource *string` (default `""`, env `MM_CLUSTERSETTINGS_LISTENERDATASOURCE`, sanitized/desanitized/audit-redacted)
  - `(*platform.PlatformService).MasterDB() *sql.DB`
  - PostgreSQL `UNLOGGED` table `clusterevents (id VARCHAR(36) PRIMARY KEY, clustername VARCHAR(64) NOT NULL, sourceid VARCHAR(128) NOT NULL, payload BYTEA NOT NULL, createat BIGINT NOT NULL)` with index `idx_clusterevents_createat (createat)`

- [ ] **Step 1: Write failing tests for `ListenerDataSource` defaults, sanitization, desanitization, audit diff redaction, and migration `000251` (`S3`, `S27`)**
  - In `server/public/model/config_test.go`: add `TestClusterListenerDataSourceConfig` asserting:
    - `cfg.SetDefaults()` sets `cfg.ClusterSettings.ListenerDataSource` to non-nil `""`.
    - `cfg.Sanitize(nil, nil)` leaves empty `""` as `""`, and replaces non-empty URL (`postgres://u:secret@db:5432/bm?sslmode=require`) and libpq (`user=u password=secret host=db dbname=bm`) with `model.FakeSetting`.
    - `cfg.Sanitize(nil, &SanitizeOptions{PartiallyRedactDataSources: true})` partially redacts URL to `postgres://****:****@db:5432/bm?sslmode=require` and falls back to `model.FakeSetting` for libpq `key=value` without leaking `secret`.
  - In `server/config/utils_test.go`: extend `TestDesanitize` (or add `TestDesanitizeClusterListenerDataSource`) verifying `config.Desanitize(actual, target)` restores `target.ClusterSettings.ListenerDataSource` from `actual` when `target` holds `model.FakeSetting`, and handles `nil` pointers safely.
  - In `server/config/diff_test.go`: add a case for `"ClusterSettings.ListenerDataSource"` verifying `ConfigDiffs.Sanitize()` replaces both `BaseVal` and `ActualVal` with `model.FakeSetting`.
  - In `server/channels/store/sqlstore/cluster_events_migration_test.go`: add `TestClusterEventsMigration` running against real Postgres (`storetest.MakeSqlSettings(model.DatabaseDriverPostgres)`) verifying:
    - After store init (migrations up), `clusterevents` exists in `pg_class` with `relpersistence = 'u'` (`UNLOGGED`), expected columns, and index `idx_clusterevents_createat` exists.
    - Re-executing `000251_create_cluster_events.up.sql` is idempotent.
    - Executing `000251_create_cluster_events.down.sql` drops both the index and table, and re-executing `up.sql` recreates them cleanly.

- [ ] **Step 2: Run tests to verify RED**
  - Run:
    `cd server && mise exec -- go test ./public/model -run TestClusterListenerDataSourceConfig`
    `cd server && mise exec -- go test ./config -run 'TestDesanitize|TestDiff'`
    `cd server && mise exec -- go test ./channels/store/sqlstore -run TestClusterEventsMigration`
  - Expected: compile/test FAIL (`ListenerDataSource` undefined, `clusterevents` missing).

- [ ] **Step 3: Implement config field, sanitization, desanitization, audit diff redaction, `MasterDB()`, and SQL migration `000251`**
  - `server/public/model/config.go`:
    - Add `ListenerDataSource *string` to `ClusterSettings` with tags `` `access:"environment_high_availability,write_restrictable,cloud_restrictable"` // telemetry: none ``.
    - Default to `new("")` in `ClusterSettings.SetDefaults()`.
    - In `Config.Sanitize`: when `o.ClusterSettings.ListenerDataSource != nil && *o.ClusterSettings.ListenerDataSource != ""`, set `*o.ClusterSettings.ListenerDataSource = sanitizeDataSourceField(*o.ClusterSettings.ListenerDataSource, "ClusterSettings.ListenerDataSource")`.
  - `server/config/utils.go`: in `Desanitize(actual, target)`, restore `ClusterSettings.ListenerDataSource` when `target` is `model.FakeSetting` and `actual` is non-nil.
  - `server/config/diff.go`: add `"ClusterSettings.ListenerDataSource": true` to `configSensitivePaths`.
  - `server/channels/app/platform/testdata/support_packet/sanitized_config.json`: add `"ListenerDataSource": null` inside `ClusterSettings` (matching struct field order).
  - `server/channels/app/platform/service.go`: add `func (ps *PlatformService) MasterDB() *sql.DB` returning `nil` if `ps == nil || ps.sqlStore == nil || ps.sqlStore.GetMaster() == nil || ps.sqlStore.GetMaster().DB() == nil`, else `ps.sqlStore.GetMaster().DB().DB`.
  - Create `server/channels/db/migrations/postgres/000251_create_cluster_events.up.sql` and `000251_create_cluster_events.down.sql` per Spec §5.2.

- [ ] **Step 4: Run tests to verify GREEN**
  - Run:
    `cd server && mise exec -- go test -v ./public/model -run 'TestClusterListenerDataSourceConfig|TestHALifecycleConfigDefaults'`
    `cd server && mise exec -- go test -v ./config -run 'TestDesanitize|TestDiff'`
    `cd server && mise exec -- go test -v ./channels/app/platform -run TestSupportPacket`
    `cd server && mise exec -- go test -v ./channels/store/sqlstore -run TestClusterEventsMigration`
  - Expected: ALL PASS, pristine output.

- [ ] **Step 5: Commit**
  - `git add server/public/model/config.go server/public/model/config_test.go server/config/utils.go server/config/utils_test.go server/config/diff.go server/config/diff_test.go server/channels/app/platform/testdata/support_packet/sanitized_config.json server/channels/app/platform/service.go server/channels/db/migrations/postgres/000251_create_cluster_events.up.sql server/channels/db/migrations/postgres/000251_create_cluster_events.down.sql server/channels/store/sqlstore/cluster_events_migration_test.go`
  - `git commit -m "feat(ha): add ClusterSettings.ListenerDataSource, MasterDB accessor, and clusterevents UNLOGGED migration"`

---

### Task 2: `pgcluster` Core Transport, Wire Protocol, Outbound FIFO, Overflow, Reconnect & Cache Healing

**Files:**
- Create: `server/channels/app/platform/pgcluster/host.go`
- Create: `server/channels/app/platform/pgcluster/wire.go`
- Create: `server/channels/app/platform/pgcluster/cluster.go`
- Create: `server/channels/app/platform/pgcluster/transport_test.go`

**Interfaces:**
- Consumes: `einterfaces.ClusterInterface`, `platform.PlatformService` (including `MasterDB()`, `NodeID()`, `Config()`, `Store`, `Log()`, `InvalidateAllCachesSkipSend()`, `ReloadConfig()`, `GetWSQueues()`, `WebConnCountForUser()`, `TotalWebsocketConnections()`, `GetPluginStatuses()`, `GetSupportPacketDiagnostics()`, `GetLogsSkipSend()`, `GenerateSupportPacket()`, `DatabaseTypeAndSchemaVersion()`, `ClientConfigHash()`, `InvokeClusterLeaderChangedListeners()`), `clusterevents` table from Task 1, `github.com/lib/pq`
- Produces:
  - `package pgcluster` with `type Host interface { ... }`, `type Option func(*Cluster)`, `func New(ps *platform.PlatformService, opts ...Option) *Cluster`, `func NewWithHost(host Host, opts ...Option) *Cluster`
  - `(*Cluster)` implementing `einterfaces.ClusterInterface` (transport, listener, outbound FIFO, inbound fast-lane, overflow, cleanup, reconnect cache healing, `HealthScore`, `RegisterClusterMessageHandler`, `SendClusterMessage`, `NotifyMsg`, `StartInterNodeCommunication`, `StopInterNodeCommunication`, `Shutdown`; presence/leader/RPC hooks ready for Tasks 3 & 4)
  - Helper methods used by Tasks 3 & 4: `sendEnvelope(ctx context.Context, channel string, env *wireEnvelope, overflowPayload []byte) error`, `broadcastChannel() string`, `nodeChannel(nodeID string) string`, `listenerDSN() string`, `normalizedClusterName() string`

- [ ] **Step 1: Write failing BDD tests in `server/channels/app/platform/pgcluster/transport_test.go` (`S4`, `S5`, `S6`, `S7`, `S8`, `S9`, `S10`, `S10a`, `S10b`, `S14`, `S15`, `S16`, plus Review Focus #1, #2, #3, #4)**
  - Use a test helper connecting to real Postgres (`storetest.MakeSqlSettings(model.DatabaseDriverPostgres)` + `sqlstore.New` or direct PG test DB with `000251` applied) and a lightweight `fakeHost` implementing `Host`.
  - Tests:
    - `TestChannelNamingAndNormalization` (Review Focus #3): empty cluster name -> `"default"`, >64-char cluster name with hyphens/dots/uppercase/spaces produces valid `[a-z0-9_]` PG identifiers <=63 chars and `VARCHAR(64)`-safe cluster name.
    - `TestListenerDSNResolution` (`S4`, Review Focus #4): empty `ListenerDataSource` falls back to `SqlSettings.DataSource`; non-empty `ListenerDataSource` (including libpq `key=value` format) is used for `pq.Listener` while `MasterDB()` is used for `pg_notify`/`clusterevents`.
    - `TestBroadcastFastPathAndEchoSuppression` (`S5`): Node A sends small `<7.5 KB` `ClusterMessage` with `Props` + `Data` -> Node B receives exact `Event`/`Props`/`Data`, `clusterevents` row count is `0`, Node A's own handler is not invoked.
    - `TestBroadcastOverflowPath` (`S6`): Node A sends `>10 KB` `ClusterMessage` -> row inserted into `clusterevents`, Node B fetches and delivers exact payload, Node A does not echo.
    - `TestClusterNameIsolation` (`S7`): Node A (`cluster-a`) and Node B (`cluster-b`) on same DB -> A's message does not reach B.
    - `TestOversizedPayloadRejected` (`S8`): `>maxPayloadBytes` (override cap to e.g. 64 KB via test option, plus assert default constant is `32 << 20`) rejected without DB insert and without panic.
    - `TestMultiHandlerDispatch` (`S9`): two handlers registered for same `ClusterEvent` on B -> both invoked.
    - `TestOverflowTTLCleanup` (`S10`): insert expired row (`createat < now - ttl`) and fresh row -> cleanup deletes only expired row.
    - `TestOutboundFIFOWaitForAllAndBackpressure` (`S10a`):
      - Cache invalidation followed by `ClusterEventPublish` with `WaitForAllToSend: true` arrives in FIFO order on B and unblocks after write completes.
      - When outbound queue is saturated (test option small buffer + blocked sender), `ClusterSendBestEffort` drops immediately without blocking, and a dropped `ClusterSendReliable` triggers coalesced `ClusterEventInvalidateAllCaches` once space frees.
    - `TestNonBlockingStartupOnUnreachableDSN` (`S10b`): unreachable `ListenerDataSource` with `WithStartupWaitTimeout(200*time.Millisecond)` returns promptly (~200 ms), logs error, reports `HealthScore() > 0`, and stops cleanly on `StopInterNodeCommunication()`.
    - `TestHealthScoreAndReconnectCacheHealing` (`S14`, `S15`):
      - Connected -> `HealthScore() == 0`; terminate B's `pq.Listener` backend via `pg_terminate_backend` -> `HealthScore()` reflects disconnect, `pq.Listener` reconnects, `HealthScore()` returns to `0`, `InvalidateAllCachesSkipSend()` is called on B, and subsequent broadcast from A arrives on B.
      - Late-connect case: trigger `startupTimedOut` then `ListenerEventConnected` -> `InvalidateAllCachesSkipSend()` is called.
    - `TestMissingOverflowRowAndMalformedNotify` (`S16`, Review Focus #1): send raw `pg_notify` with missing `clusterevents` ref ID and another with corrupt JSON -> B logs warning, does not panic, and still delivers the next valid message.
    - `TestLifecycleIdempotencyAndPreStartSafety` (Review Focus #2): `SendClusterMessage` before start / after stop, multiple & concurrent `StopInterNodeCommunication()` / `Shutdown()` calls never panic or deadlock.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `cd server && mise exec -- go test ./channels/app/platform/pgcluster/...`
  - Expected: FAIL (package/types do not exist yet).

- [ ] **Step 3: Implement `host.go`, `wire.go`, and `cluster.go`**
  - `host.go`: define `Host` interface and `platformHost` adapter wrapping `*platform.PlatformService`, plus `Option` constructors (`WithStartupWaitTimeout`, `WithOutboundQueueSize`, `WithMaxPayloadBytes`, `WithCleanupInterval`, `WithEventTTL`, `WithHeartbeatInterval`, `WithPeerTTL`, `WithLeaderPollInterval`, `WithRPCTimeout`, `WithListenerReconnectBounds`).
  - `wire.go`:
    - Constants: `wireVersion = 1`, `maxInlineNotifyBytes = 7500`, `defaultMaxPayloadBytes = 32 << 20`, `defaultEventTTL = 5 * time.Minute`, `defaultCleanupInterval = 60 * time.Second`, `cleanupBatchLimit = 1000`.
    - `normalizeClusterName(raw string) string`: trims, defaults empty to `"default"`, bounds to <=64 chars with SHA-256 suffix if oversized.
    - `broadcastChannelName(clusterName string) string` (`bm_cluster_<hex16>`) and `nodeChannelName(clusterName, nodeID string) string` (`bm_node_<hex16>`).
    - `wireEnvelope` struct and JSON encode/decode helpers + overflow `storedClusterMessage` wrapper.
  - `cluster.go`:
    - `New(ps *platform.PlatformService, opts ...Option) *Cluster` — NEVER touches `ps.Store` or `ps.MasterDB()` in `New` (F1).
    - `RegisterClusterMessageHandler`: appends to `handlers[event]` slice under `sync.RWMutex`.
    - Outbound single-worker FIFO goroutine (`outboundCh` default 4096, 2 s per-write timeout, `WaitForAllToSend` barrier capped at 2 s, best-effort drop vs reliable 100 ms wait + atomic `pendingOutboundInvAll` coalesced `ClusterEventInvalidateAllCaches`, 500 ms drain on stop).
    - `sendEnvelope`: inline `SELECT pg_notify($1, $2)` if `len(encoded) <= maxInlineNotifyBytes`, else cap check (`maxPayloadBytes`) + `INSERT INTO clusterevents` + compact ref `pg_notify` on `MasterDB()`.
    - Dedicated `pq.Listener` subscribed asynchronously in `StartInterNodeCommunication()` with bounded startup wait (`5 s` default), `startupTimedOut` atomic flag, `connected`/`everConnected` atomics, coalesced async `InvalidateAllCachesSkipSend()` on `ListenerEventReconnected` or late `ListenerEventConnected`, periodic 30 s `Ping()`, fast-lane inbound worker pool (4096 buffer, `max(runtime.NumCPU(), 4)` workers, coalesced cache-heal on dropped cache invalidation), and periodic `clusterevents` TTL cleanup goroutine.
    - Safe idempotent `StopInterNodeCommunication()` / `Shutdown()` and `HealthScore()` (`0` when running & connected, `1` otherwise).

- [ ] **Step 4: Run tests with `-race` to verify GREEN**
  - Run: `cd server && mise exec -- go test -race -v ./channels/app/platform/pgcluster/...`
  - Expected: ALL PASS, zero race warnings, pristine output.

- [ ] **Step 5: Commit**
  - `git add server/channels/app/platform/pgcluster/host.go server/channels/app/platform/pgcluster/wire.go server/channels/app/platform/pgcluster/cluster.go server/channels/app/platform/pgcluster/transport_test.go`
  - `git commit -m "feat(ha): implement pgcluster core Postgres LISTEN/NOTIFY bus, overflow, FIFO outbound, and reconnect cache healing"`

---

### Task 3: `pgcluster` Discovery (`clusterdiscovery`), Live Peer Presence, and Soft Leader Advisory Lock (`IsLeader`)

**Files:**
- Create: `server/channels/app/platform/pgcluster/presence.go`
- Create: `server/channels/app/platform/pgcluster/leader.go`
- Modify: `server/channels/app/platform/pgcluster/cluster.go`
- Create: `server/channels/app/platform/pgcluster/presence_leader_test.go`

**Interfaces:**
- Consumes: Task 2 `Cluster`, `Host`, `wireEnvelope`, `sendEnvelope`, `broadcastChannel`, `nodeChannel`, `listenerDSN`, `normalizedClusterName`
- Produces:
  - `(*Cluster).GetClusterId() string`, `(*Cluster).GetMyClusterInfo() *model.ClusterInfo`, `(*Cluster).GetClusterInfos() ([]*model.ClusterInfo, error)`
  - `(*Cluster).livePeerIDs() []string` and `(*Cluster).livePeersSnapshot() map[string]*model.ClusterInfo` (consumed by Task 4 RPCs and `SendClusterMessageToNode`)
  - `(*Cluster).IsLeader() bool` (backed by dedicated PG session advisory lock)

- [ ] **Step 1: Write failing BDD tests in `server/channels/app/platform/pgcluster/presence_leader_test.go` (`S11`, `S12`, `S13`, `S17`, `S18`, `S19`, plus Review Focus #3)**
  - `TestDiscoveryAndHelloConvergence` (`S11`): start Node A, then start Node B (with distinct `NodeID`, including a long >64-char `NodeID` and punctuation-heavy `ClusterName`). Within `<1 s`, both A and B return both nodes from `GetClusterInfos()` sorted by `Id` with non-empty `Id`, `Version`, `SchemaVersion`, `ConfigHash`, `Hostname`, and `IPAddress`; `ClusterDiscovery().GetAll(model.CDSTypeApp, normalizedClusterName)` contains active rows for both.
  - `TestGracefulByeRemovesPeerImmediately` (`S12`): stop B via `StopInterNodeCommunication()` -> B's `clusterdiscovery` row is deleted and A removes B from `GetClusterInfos()` promptly (well before `peerTTL`).
  - `TestDeadPeerEvictedAfterPeerTTL` (`S13`): simulate crashed peer B (inject peer entry or stop B's heartbeats without sending `bye` using short `peerTTL = 300ms`) -> after `peerTTL`, A evicts B from `GetClusterInfos()` and `livePeerIDs()`.
  - `TestSoftLeaderExclusiveAcquisition` (`S17`): start A and B on same Postgres DB and `ClusterName` -> exactly one reports `IsLeader() == true` and the other `false`; `InvokeClusterLeaderChangedListeners()` fires on the leader.
  - `TestSoftLeaderGracefulFailover` (`S18`): leader calls `StopInterNodeCommunication()` -> leader drops `IsLeader()` to `false`, fires its listener, unlocks advisory lock; standby acquires `IsLeader() == true` and fires its listener.
  - `TestSoftLeaderConnectionTerminationFailover` (`S19`): terminate the leader's dedicated advisory-lock PG backend (`pg_terminate_backend`) -> old leader drops `IsLeader()` to `false` on its next keepalive check (short `leaderPollInterval = 150ms`), fires its listener, and standby acquires `IsLeader() == true`.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `cd server && mise exec -- go test ./channels/app/platform/pgcluster -run 'TestDiscovery|TestGracefulBye|TestDeadPeer|TestSoftLeader'`
  - Expected: FAIL (not implemented yet).

- [ ] **Step 3: Implement `presence.go`, `leader.go`, and wire into `cluster.go`**
  - `presence.go`:
    - `resolveHostname(cfg, nodeID)` (`OverrideHostname` -> `os.Hostname()` -> `nodeID`) and `resolveIPAddress(cfg)` (`AdvertiseAddress` -> `os.Getenv("POD_IP")` -> `model.GetServerIPAddress(iface)` -> `"127.0.0.1"`).
    - `GetMyClusterInfo()` builds `*model.ClusterInfo` with `Id: nodeID`, `Version: model.CurrentVersion`, `SchemaVersion`, `ConfigHash`, `Hostname`, `IPAddress`.
    - `clusterdiscovery` loop: `Cleanup()`, delete stale `(CDSTypeApp, clusterName, nodeID)`, `Save(...)`, ping every `60 s` (`platform.DiscoveryServiceWritePing`), `Delete` on stop.
    - Presence beacons: `hello` on connect & reconnect (receivers upsert peer and reply directly to `nodeChannel(src)` with `ping`), periodic `ping` every `10 s` (default), best-effort `bye` on stop; `peerTTL = 30 s` (default).
    - `GetClusterInfos()` returns self + non-expired peers sorted by `Id`.
    - `livePeersSnapshot()` returns map of non-expired peers (excluding self), pruning expired entries.
  - `leader.go`:
    - `leaderLockKey(clusterName string) int64`: big-endian `int64` from first 8 bytes of `sha256("bettermost-pgcluster-leader-v1:" + clusterName)`.
    - Dedicated `*sql.DB` opened with `listenerDSN()` (`SetMaxOpenConns(1)`, `SetMaxIdleConns(1)`, `SetConnMaxLifetime(0)`), acquiring a single pinned `*sql.Conn`.
    - While not leader: `SELECT pg_try_advisory_lock($1)` every `leaderPollInterval` (`5 s` default). On `true`, `setLeader(true)` -> fires `InvokeClusterLeaderChangedListeners()`.
    - While leader: `conn.PingContext` (or `SELECT 1`) every `leaderPollInterval` on the **same pinned `*sql.Conn`** (never re-calling `pg_try_advisory_lock`). On any error, close conn, `setLeader(false)` (fires listeners), reconnect with backoff.
    - On stop: `setLeader(false)` (fires listeners if was leader), `SELECT pg_advisory_unlock($1)` with `2 s` timeout on the pinned conn, close conn & DB.
  - Wire presence & leader startup/teardown and `hello`/`ping`/`bye` dispatch into `cluster.go`.

- [ ] **Step 4: Run tests with `-race` to verify GREEN**
  - Run: `cd server && mise exec -- go test -race -v ./channels/app/platform/pgcluster/...`
  - Expected: ALL PASS, zero race warnings.

- [ ] **Step 5: Commit**
  - `git add server/channels/app/platform/pgcluster/presence.go server/channels/app/platform/pgcluster/leader.go server/channels/app/platform/pgcluster/cluster.go server/channels/app/platform/pgcluster/presence_leader_test.go`
  - `git commit -m "feat(ha): add pgcluster discovery, NOTIFY presence beacons, and PG session advisory-lock IsLeader shim"`

---

### Task 4: `pgcluster` Point-to-Point (`SendClusterMessageToNode`), Scatter-Gather RPCs, and `ConfigChanged`

**Files:**
- Create: `server/channels/app/platform/pgcluster/rpc.go`
- Modify: `server/channels/app/platform/pgcluster/cluster.go`
- Create: `server/channels/app/platform/pgcluster/rpc_test.go`

**Interfaces:**
- Consumes: Task 2 `sendEnvelope`/`nodeChannel`/`broadcastChannel`/overflow fetch/RPC lane, Task 3 `livePeersSnapshot`/`GetMyClusterInfo`
- Produces:
  - Full implementations of `SendClusterMessageToNode`, `GetWSQueues`, `WebConnCountForUser`, `GetClusterStats`, `GetPluginStatuses`, `CollectHealthDiagnostics`, `QueryLogs`, `GenerateSupportPacket`, `ConfigChanged`

- [ ] **Step 1: Write failing BDD tests in `server/channels/app/platform/pgcluster/rpc_test.go` (`S20`, `S21`, `S22`, `S23`, `S24`, `S25`, `S26`, plus Review Focus #5)**
  - `TestSendClusterMessageToNode` (`S20`): 3 nodes A, B, C -> A sends to B (small and >10 KB overflow) -> B receives, C does not; targeting unknown ID, empty ID, or self returns error.
  - `TestScatterGatherRPCsHappyPath` (`S21`): 2 nodes A and B -> test all 7 RPCs:
    - `GetWSQueues`: returns B's `*model.WSQueues` keyed by B's `nodeID`; also tests nil-result fast completion.
    - `WebConnCountForUser`: returns B's connection count.
    - `GetClusterStats`: returns B's `*model.ClusterStats`.
    - `GetPluginStatuses`: returns B's `PluginStatuses` (and treats `app.plugin.disabled.app_error` from a peer as empty slice without failing — Review Focus #5).
    - `CollectHealthDiagnostics`: returns B's `*model.NodeDiagnostics` keyed by B's `nodeID`.
    - `QueryLogs`: returns B's `NodeLogs` keyed by B's `Hostname` (including >10 KB log payload via overflow).
    - `GenerateSupportPacket`: returns B's `[]model.FileData` with filenames prefixed by `filepath.Join(B.Hostname, name)` (including >10 KB file payload via overflow).
  - `TestScatterGatherTimeoutOnFrozenPeer` (`S22`): A knows peer B, B drops `rpc_req` (or blocks longer than short test `rpcTimeout = 300ms`) -> every RPC returns promptly within ~300 ms: `CollectHealthDiagnostics` omits B, `QueryLogs` includes B with non-nil `NodeLogs.Err`, `WebConnCountForUser` returns conservative `AppError` when sum is 0 (and returns `count, nil` when another responsive peer C reports `>0`), `GetWSQueues` and `GetClusterStats` return without hanging.
  - `TestScatterGatherZeroPeersImmediateReturn` (`S23`): sole node A calls all scatter-gather RPCs -> returns empty results immediately (<50 ms, no timeout wait).
  - `TestSlowRPCNeverBlocksFastLanePublish` (`S24`): B runs a slow `rpc_req` handler blocking 600 ms -> concurrent `ClusterEventPublish` from A arrives on B in `<150 ms` while the RPC is still running.
  - `TestConfigChangedNoLoop` (`S25`, `S26`):
    - `ConfigChanged(prev, next, true)` on A triggers `ReloadConfig()` on B exactly once and B does not send a `cfg` signal back to A.
    - `ConfigChanged(prev, next, false)` broadcasts nothing and B does not reload.
  - `TestLateAndMismatchedRPCReplySafety` (Review Focus #5): sending a `rpc_res` for an unknown/expired `ReqID` does not panic and leaves `pending` map empty.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `cd server && mise exec -- go test ./channels/app/platform/pgcluster -run 'TestSendClusterMessageToNode|TestScatterGather|TestSlowRPC|TestConfigChanged|TestLateAndMismatched'`
  - Expected: FAIL.

- [ ] **Step 3: Implement `rpc.go` and wire `rpc_req`/`rpc_res`/`cfg` handling in `cluster.go`**
  - Dedicated bounded RPC request lane (semaphore of 16 goroutines) so slow RPC handlers never block the fast lane or listener reader.
  - `scatterGather` correlation map (`pending map[string]*pendingRPC`), strict context + per-RPC deadlines per Spec §5.8, automatic overflow read + best-effort delete of point-to-point RPC reply rows after reading.
  - Exact per-method aggregation rules per Spec §5.8 (including `WebConnCountForUser` conservative error when sum==0 and any peer failed/timed out, `GetPluginStatuses` ignoring `app.plugin.disabled.app_error`, `QueryLogs` keyed by `Hostname` with per-node `NodeLogs.Err`, `GenerateSupportPacket` prefixing filenames with `filepath.Join(hostname, f.Filename)`).
  - `ConfigChanged`: no-op if `!sendToOtherServer`; else send `k="cfg"` broadcast; receiver invokes `host.ReloadConfig()` on fast lane (which never calls `ConfigChanged`).

- [ ] **Step 4: Run tests with `-race` to verify GREEN**
  - Run: `cd server && mise exec -- go test -race -v ./channels/app/platform/pgcluster/...`
  - Expected: ALL PASS, zero race warnings.

- [ ] **Step 5: Commit**
  - `git add server/channels/app/platform/pgcluster/rpc.go server/channels/app/platform/pgcluster/cluster.go server/channels/app/platform/pgcluster/rpc_test.go`
  - `git commit -m "feat(ha): implement pgcluster point-to-point, scatter-gather RPCs, and loop-free ConfigChanged reload"`

---

### Task 5: Opt-In Enterprise Registration Wiring (`server/enterprise/cluster.go`) & Two-Service Integration Tests

**Files:**
- Create: `server/enterprise/cluster.go`
- Modify: `server/enterprise/placeholder.go`
- Create: `server/enterprise/cluster_test.go`

**Interfaces:**
- Consumes: `platform.RegisterClusterInterface`, `pgcluster.New`, `platform.New`
- Produces:
  - Automatic opt-in `pgcluster` registration whenever `server/enterprise` is blank-imported (e.g., `cmd/mattermost/main.go`), returning `nil` unless `ClusterSettings.Enable == true` AND `SqlSettings.DriverName == model.DatabaseDriverPostgres`.

- [ ] **Step 1: Write failing BDD tests in `server/enterprise/cluster_test.go` (`S1`, `S2`, plus two-`PlatformService` real Postgres integration)**
  - `TestClusterRegistrationOptInDisabled` (`S1`): construct `platform.New` with `ClusterSettings.Enable = false` -> `ps.Cluster()` is `nil`, `ps.IsLeader()` is `true`.
  - `TestClusterRegistrationNonPostgresReturnsNil` (`S2`): invoke registered factory with `ClusterSettings.Enable = true` and `DriverName = "mysql"` (or non-postgres) -> returns `nil`.
  - `TestTwoPlatformServicesBroadcastAndCacheInvalidation`: construct two real `platform.PlatformService` instances on shared Postgres with `ClusterSettings.Enable = true` and distinct `ClusterSettings.NodeId` (`pod-a`, `pod-b`), register cluster handlers + `StartInterNodeCommunication()`:
    - Verify both report each other in `Cluster().GetClusterInfos()`, `ClusterNodeID()` matches `NodeID()`, and exactly one is `IsLeader()`.
    - Publish a `ClusterEventPublish` (and a >10 KB publish) and a `ClusterEventClearSessionCacheForUser` from `pod-a` -> `pod-b` receives and clears local session cache.
    - Cleanly call `StopInterNodeCommunication()` and `Shutdown()` on both.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `cd server && mise exec -- go test ./enterprise/...`
  - Expected: FAIL (`ps.Cluster()` is `nil` even when enabled).

- [ ] **Step 3: Implement `server/enterprise/cluster.go` and update `server/enterprise/placeholder.go`**
  - `server/enterprise/cluster.go`: `init()` calls `platform.RegisterClusterInterface(...)` checking `ps != nil && ps.Config() != nil && model.SafeDereference(ps.Config().ClusterSettings.Enable) && model.SafeDereference(ps.Config().SqlSettings.DriverName) == model.DatabaseDriverPostgres`, returning `pgcluster.New(ps)` (else `nil`).
  - Update `server/enterprise/placeholder.go` package comment so it accurately reflects AGPL v3 reimplementations live in this package (no misleading "intentionally empty" comment).

- [ ] **Step 4: Run tests with `-race` and verify build + existing platform/app tests stay untouched**
  - Run:
    `cd server && mise exec -- go test -race -v ./enterprise/...`
    `cd server && mise exec -- go test ./channels/app/platform -run 'TestIsLeader|TestPublish'`
    `cd server && mise exec -- go build ./cmd/mattermost`
  - Expected: ALL PASS, binary builds cleanly.

- [ ] **Step 5: Commit**
  - `git add server/enterprise/cluster.go server/enterprise/placeholder.go server/enterprise/cluster_test.go`
  - `git commit -m "feat(ha): wire opt-in pgcluster registration in enterprise package"`

---

### Task 6: Portable Kubernetes & PostgreSQL HA Documentation

**Files:**
- Modify: `deploy/k8s/bettermost/README.md`

**Interfaces:**
- Consumes: finalized config/env vars (`MM_CLUSTERSETTINGS_ENABLE`, `MM_CLUSTERSETTINGS_CLUSTERNAME`, `MM_CLUSTERSETTINGS_LISTENERDATASOURCE`, `MM_CONFIG=postgres://...`), `UNLOGGED` `clusterevents` failover behavior, advisory-lock `IsLeader()` semantics
- Produces: distribution-agnostic Kubernetes + PostgreSQL HA guidance in `deploy/k8s/bettermost/README.md`; `deploy/k8s/bettermost/04-server.yaml` stays untouched at `replicas: 1`.

- [ ] **Step 1: Verify `deploy/k8s/bettermost/04-server.yaml` is unmodified and check existing README sections**
  - Run: `git diff deploy/k8s/bettermost/04-server.yaml` (must be empty).

- [ ] **Step 2: Update `deploy/k8s/bettermost/README.md`**
  - Replace the stale `Slice 1A (Redis ClusterInterface)` bullet under `Running more than one replica`.
  - Add a concise, distribution-agnostic **PostgreSQL-only HA (`ClusterInterface`)** section applicable to any Kubernetes cluster (EKS, GKE, AKS, kubeadm, OpenShift, k3s, kind) and any PostgreSQL deployment (AWS RDS, Aurora, Google Cloud SQL, Azure Flexible Server, CloudNativePG, Zalando, Bitnami, self-hosted):
    - Enabling HA: `MM_CLUSTERSETTINGS_ENABLE=true`, optional `MM_CLUSTERSETTINGS_CLUSTERNAME` (defaults to `"default"`), unique `NodeID` (`POD_NAME` or `MM_CLUSTERSETTINGS_NODEID`).
    - PgBouncer / RDS Proxy (transaction pooling): set `MM_CLUSTERSETTINGS_LISTENERDATASOURCE` to a direct session-mode primary PostgreSQL DSN for `LISTEN/NOTIFY` and the leader advisory lock (falls back to `SqlSettings.DataSource` when unset).
    - Cross-pod config reload: use DB-backed config (`MM_CONFIG=postgres://...`).
    - Failover note: `clusterevents` is an `UNLOGGED` table (zero WAL overhead, primary-only, automatically truncated on primary crash/failover); listener reconnect automatically flushes local caches (`InvalidateAllCachesSkipSend`).
    - Update the **Leaderless HA status** table to explain that the bus, caches, jobs (Phase 0), and K8s agent recovery (Slice 0.5) are leaderless, while `IsLeader()` uses a PostgreSQL session advisory lock for legacy leader-gated callers (`scheduledPostTask`, `persistTransitionallyPrepackagedPlugins`, `remotecluster`/`sharedchannel`).
  - Follow `AGENTS.md` Documentation rules: concise, decision/constraint-focused, no constant catalogs or code narration.

- [ ] **Step 3: Verify `04-server.yaml` unchanged and README clean**
  - Run: `git status && git diff --stat deploy/k8s/bettermost/`
  - Expected: only `deploy/k8s/bettermost/README.md` modified; `04-server.yaml` untouched at `replicas: 1`.

- [ ] **Step 4: Commit**
  - `git add deploy/k8s/bettermost/README.md`
  - `git commit -m "docs(k8s): document portable PostgreSQL-only HA ClusterInterface and PgBouncer listener DSN"`
