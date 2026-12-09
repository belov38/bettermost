# HA Slice 1A — PostgreSQL-Only Leaderless `ClusterInterface`

Status: approved · Branch: `feat/ha-slice-1a-pg-cluster` (from `origin/main` @ `88f5f94c`, building on Phase 0 `#52` and Slice 0.5 `#57`)

## 1. Intent

Provide a zero-risk, opt-in, **PostgreSQL-only `einterfaces.ClusterInterface`** so Bettermost can run multi-replica High Availability on **any standard Kubernetes distribution** (EKS, GKE, AKS, kubeadm, OpenShift, k3s, kind) with **any standard PostgreSQL deployment** (AWS RDS, Aurora, Google Cloud SQL, Azure Flexible Server, CloudNativePG, Zalando, Bitnami, self-hosted, and behind PgBouncer or RDS Proxy) — requiring **no Redis**, **no HashiCorp memberlist/gossip**, and **zero breaking changes** to clients, REST/WebSocket contracts, AI Agent runners, or single-node deployments.

Why now: Phase 0 (`#52`) made job schedulers and recurring tasks DB-coordinated, and Slice 0.5 (`#57`) added readiness/liveness probes, graceful drain, per-pod `NodeID`, and stale agent-owner recovery. Without a `ClusterInterface`, however, multiple pods cannot fan out WebSocket events, invalidate each other's in-memory caches (sessions, roles, channels, posts), propagate DB-backed config reloads, or answer cross-node admin/WS queries.

## 2. Facts this design rests on (verified in code)

| # | Fact | Where |
|---|------|-------|
| F1 | `PlatformService.initEnterprise()` runs in Step 4 **before** `ps.Store` / `ps.sqlStore` is created in Step 6 so `localcachelayer.NewLocalCacheLayer` can register its 35+ cache invalidation handlers on `ps.clusterIFace`. | `channels/app/platform/service.go:320-387,588-591`, `channels/store/localcachelayer/layer.go:573-608` |
| F2 | `Server.Start()` calls `s.registerClusterHandlers()` then `s.platform.Cluster().StartInterNodeCommunication()` (when `s.joinCluster` is true). `Server.Shutdown()` calls `StopInterNodeCommunication()` before `platform.Shutdown()`, which defers `Cluster().Shutdown()` last. | `channels/app/server.go:1032-1034,1211-1214`, `channels/app/platform/service.go:625-635` |
| F3 | `github.com/lib/pq` (Mattermost fork `v1.12.4`) is already a direct dependency in `server/go.mod`, providing `pq.NewListener` with URL + libpq `key=value` DSN and TLS/`sslmode` support. | `server/go.mod:47,237` |
| F4 | `server/cmd/mattermost/main.go` blank-imports `server/enterprise`, which currently holds only `placeholder.go` (AGPL v3 reimplementation hook). Existing unit tests in `channels/app` and `channels/app/platform` do not import `enterprise`. | `cmd/mattermost/main.go:17`, `server/enterprise/placeholder.go` |
| F5 | `clusterdiscovery` has `id VARCHAR(26) PRIMARY KEY` (strictly validated by `model.IsValidId`), `clustername VARCHAR(64)` (non-empty), `hostname VARCHAR(512)`, and `GetAll()` uses a 30-minute `CDSOfflineAfterMillis` window; it does not store `Version`, `SchemaVersion`, `ConfigHash`, or `IPAddress`. | `migrations/postgres/000003_create_cluster_discovery.up.sql`, `public/model/cluster_discovery.go`, `store/sqlstore/cluster_discovery_store.go` |
| F6 | `ps.NodeID()` (Slice 0.5) is stable per process and up to `model.AgentEnvConnectedNodeIdMaxRunes` (128) runes. `ClusterNodeID()` returns `cluster.GetMyClusterInfo().Id` when clustered. | `channels/app/platform/node_id.go`, `channels/app/platform/cluster_discovery.go:71-93` |
| F7 | `PluginAPI.GetClusterNodes()` and `support_packet.go:connectedClusterNodes()` filter on `info.IPAddress != ""` to decide which `ClusterInfo` entries are live connected peers targetable by `SendClusterMessageToNode`. | `channels/app/plugin_api.go:1868-1883`, `channels/app/platform/support_packet.go:875-885` |
| F8 | All local RPC backing methods already exist on `PlatformService`: `GetWSQueues`, `WebConnCountForUser`, `TotalWebsocketConnections`, `Store.TotalMasterDbConnections`, `Store.TotalReadDbConnections`, `GetPluginStatuses`, `GetSupportPacketDiagnostics`, `GetLogsSkipSend`, `GenerateSupportPacket`, `ReloadConfig`, `InvalidateAllCachesSkipSend`, `DatabaseTypeAndSchemaVersion`, `ClientConfigHash`. | `channels/app/platform/*.go` |
| F9 | `ps.sqlStore` is unexported on `PlatformService`; `ps.sqlStore.GetMaster().DB().DB` returns the underlying primary `*sql.DB`. `ps.Store` is wrapped by `localcachelayer -> timerlayer -> searchlayer -> retrylayer -> sqlstore`. | `channels/app/platform/service.go:46-47,335-380`, `channels/store/sqlstore/sqlx_wrapper.go:128` |
| F10 | `model.Config.Sanitize` redacts Postgres DSNs via `sanitizeDataSourceField`; `config.Desanitize` restores `model.FakeSetting` on config save; `configSensitivePaths` redacts audit diffs. Adding a field to `ClusterSettings` also updates `testdata/support_packet/sanitized_config.json`. | `public/model/config.go:6107-6182`, `config/utils.go:28-147`, `config/diff.go:41-62`, `testdata/support_packet/sanitized_config.json` |
| F11 | Remaining `IsLeader()` callers: `Jobs` schedulers (`schedulers.go:172`) and K8s agent reaper (`agent_harness.go:831`) are already leaderless. `scheduledPostTask` (`server.go:2288`), `persistTransitionallyPrepackagedPlugins` (`plugin.go:1148`), Docker idle reaper (`agent_harness.go:840`), `remotecluster`, `sharedchannel`, and health/support diagnostics still consult `IsLeader()`. | audited across `channels/` and `platform/services/` |
| F12 | PostgreSQL forbids accessing `UNLOGGED` tables on hot standbys (`cannot access temporary or unlogged relations during recovery`) and truncates `UNLOGGED` tables on primary crash/failover. | PostgreSQL semantics |
| F13 | `SaveConfig` calls `ps.clusterIFace.ConfigChanged(oldCfg, newCfg, sendToOtherServer)`. `ReloadConfig` calls `ps.configStore.Load()` (which notifies config listeners but never calls `SaveConfig` or `ConfigChanged`). | `channels/app/platform/config.go:128-151` |
| F14 | `model.Config.IsValid()` already rejects `ClusterSettings.Enable && EmailSettings.EnableEmailBatching`. | `public/model/config.go:4850-4852` |

## 3. Goals / non-goals / anti-goals

**Goals**
- **G1 Zero-risk opt-in:** Active *only* when `ClusterSettings.Enable == true` and `SqlSettings.DriverName == "postgres"`. Default (`Enable == false`) leaves `PlatformService.Cluster() == nil` with zero behavioral change.
- **G2 PostgreSQL-only leaderless bus:** Cross-pod WebSocket publish, cache invalidation, status updates, plugin events, and config reload work over PostgreSQL `LISTEN/NOTIFY` with an `UNLOGGED` overflow table (`clusterevents`) for payloads exceeding the 8 KB `pg_notify` limit. No Redis or gossip required; `CacheSettings.CacheType` (`lru` vs `redis`) remains orthogonal and untouched.
- **G3 Portable across any K8s & PostgreSQL setup:** Works on EKS/GKE/AKS/kubeadm/OpenShift/k3s/kind and RDS/Aurora/Cloud SQL/Azure Flexible Server/CNPG/Zalando/Bitnami/self-hosted PG. Optional `ClusterSettings.ListenerDataSource` lets deployments using PgBouncer / RDS Proxy in transaction-pooling mode point `LISTEN/NOTIFY` and the leader advisory lock at a direct session-mode Postgres endpoint while falling back to `SqlSettings.DataSource` when unset.
- **G4 Failover & reconnect safety:** Dedicated `pq.Listener` reconnects with exponential backoff, detects dead TCP connections via periodic `Ping`, heals potentially missed invalidations via `InvalidateAllCachesSkipSend()` on reconnect, and re-announces presence.
- **G5 Discovery & full `ClusterInterface` RPC coverage:** `GetMyClusterInfo`, `GetClusterInfos`, `HealthScore`, `SendClusterMessageToNode`, `GetWSQueues`, `WebConnCountForUser`, `GetClusterStats`, `GetPluginStatuses`, `CollectHealthDiagnostics`, `QueryLogs`, `GenerateSupportPacket`, and `ConfigChanged` all work with strict bounded timeouts against live peers.
- **G6 `IsLeader()` compatibility shim:** Keep the cluster bus and Phase 0 / Slice 0.5 workloads leaderless while providing single-leader `IsLeader()` semantics via a PostgreSQL session advisory lock on a dedicated session connection for legacy leader-gated callers (`scheduledPostTask`, `persistTransitionallyPrepackagedPlugins`, `remotecluster`/`sharedchannel`, diagnostics).
- **G7 Portable HA docs:** Update `deploy/k8s/bettermost/README.md` with distribution-agnostic Kubernetes + PostgreSQL HA documentation while keeping `deploy/k8s/bettermost/04-server.yaml` at `replicas: 1`.

**Non-goals**
- Changing `deploy/k8s/bettermost/04-server.yaml` replica count or storage class (stays `replicas: 1` for Slice 1A).
- Adding Admin Console / webapp UI for `ClusterSettings.ListenerDataSource` (config file / `MM_CLUSTERSETTINGS_LISTENERDATASOURCE` env var only).
- Replacing `CacheSettings.CacheType` or touching Redis cache code.
- Changing REST APIs, WebSocket protocol, mobile/desktop/webapp clients, or AI Agent runner protocols.
- Guaranteed delivery across a full PostgreSQL outage (handled instead by reconnect cache invalidation + client WebSocket reconnect).

**Anti-goals (failure even if it "works")**
- Any change in behavior when `ClusterSettings.Enable == false`.
- Executing `UNLOGGED` table queries or `pg_notify` against a PostgreSQL read replica.
- Leaking raw DSN credentials in sanitized config, support packets, telemetry, or logs.
- Any scatter-gather RPC hanging when a peer pod is dead, partitioned, or slow.
- Infinite config-reload ping-pong loops between pods.
- Blocking the `pq.Listener` notification reader loop on slow handlers or RPC execution.
- Any k3s-only or CloudNativePG-only assumption in code, SQL, or docs.

## 4. Approaches considered

| Decision | Approach | Trade-off | Decision |
|---|---|---|---|
| Cluster transport | **A. PG `LISTEN/NOTIFY` fast path + `UNLOGGED` `clusterevents` overflow** | Zero Redis/gossip; zero disk I/O for <7.5 KB events; standard PG across all clouds | **Chosen** |
| | B. Polling a logged PG events table | High WAL/IOPS overhead, higher latency for typing/posts | Rejected |
| | C. Redis Pub/Sub `ClusterInterface` | Forces Redis operational dependency for every HA user | Rejected |
| `IsLeader()` | **A. PG session advisory lock shim (bus stays leaderless)** | Zero extra infra; instant crash failover on PG session close; protects legacy leader-gated callers (`scheduledPostTask`, plugins, `sharedchannel`) | **Chosen** |
| | B. Always return `true` | Simpler, but `scheduledPostTask` / `persistTransitionallyPrepackagedPlugins` / `sharedchannel` treat all pods as leader | Rejected |
| Live peer discovery | **A. `clusterdiscovery` registration + `NOTIFY` presence beacons (`hello`/`ping`/`bye`)** | Only 1 new `UNLOGGED` table; zero heartbeat DB write load; ~30 s dead-peer eviction; full `ClusterInfo` fields | **Chosen** |
| | B. Second `UNLOGGED` `clusternodes` table | Extra table & periodic upsert writes on every pod | Rejected |
| Config propagation | **A. Lightweight `cfg` reload signal → peers call `ps.ReloadConfig()`** | Zero secret exposure on the bus; preserves per-pod `MM_*` env overrides; no reload loops | **Chosen** |
| | B. Ship serialized `*model.Config` over bus | Leaks secrets into `NOTIFY`/overflow table; conflicts with read-only config & env overrides | Rejected |
| PgBouncer / RDS Proxy | **A. Optional `ClusterSettings.ListenerDataSource` (fallback `SqlSettings.DataSource`)** | Zero config for direct PG; explicit session-mode bypass for transaction poolers | **Chosen** |
| | B. Reuse `SqlSettings.DataSource` only | Breaks `LISTEN/NOTIFY` and session advisory locks behind PgBouncer / RDS Proxy | Rejected |

## 5. Design

### 5.1 Configuration (`ClusterSettings.ListenerDataSource`)

Add to `model.ClusterSettings` ([public/model/config.go](file:///Users/ib/.t3/worktrees/mmost/feat-ha-slice-1a-pg-clu-97cfe3dacb78164c/bettermost/server/public/model/config.go)):
- Field: `ListenerDataSource *string`
  - Tags: `` `access:"environment_high_availability,write_restrictable,cloud_restrictable"` // telemetry: none ``
  - Default in `ClusterSettings.SetDefaults()`: `""`
  - Env var (standard config binder): `MM_CLUSTERSETTINGS_LISTENERDATASOURCE`
- Sanitization, desanitization & audit redaction:
  - `model.Config.Sanitize`: when `o.ClusterSettings.ListenerDataSource != nil && *o.ClusterSettings.ListenerDataSource != ""`, redact via `sanitizeDataSourceField(*o.ClusterSettings.ListenerDataSource, "ClusterSettings.ListenerDataSource")` (identical to `SqlSettings.DataSource`; empty default stays `""`).
  - `config.Desanitize` (`server/config/utils.go`): restore `target.ClusterSettings.ListenerDataSource` from `actual` when `target` carries `model.FakeSetting`, so System Console config round-trips never overwrite the DSN.
  - `configSensitivePaths` (`server/config/diff.go`): add `"ClusterSettings.ListenerDataSource": true` so config diff audit logs never leak credentials.
- Resolution:
  - `listenerDSN = strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.ListenerDataSource))`
  - If empty, fall back to `strings.TrimSpace(model.SafeDereference(cfg.SqlSettings.DataSource))`.
- Update `server/channels/app/platform/testdata/support_packet/sanitized_config.json` to include `"ListenerDataSource": null`.
- Never log raw DSN values in `pgcluster` logs or errors.

### 5.2 Database migration (`000251_create_cluster_events`)

Additive PostgreSQL migration in `server/channels/db/migrations/postgres/`:

- `000251_create_cluster_events.up.sql`:
  ```sql
  CREATE UNLOGGED TABLE IF NOT EXISTS clusterevents (
      id VARCHAR(36) PRIMARY KEY,
      clustername VARCHAR(64) NOT NULL,
      sourceid VARCHAR(128) NOT NULL,
      payload BYTEA NOT NULL,
      createat BIGINT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_clusterevents_createat
      ON clusterevents (createat);
  ```
- `000251_create_cluster_events.down.sql`:
  ```sql
  DROP INDEX IF EXISTS idx_clusterevents_createat;
  DROP TABLE IF EXISTS clusterevents;
  ```

Portability & invariants:
- Standard PostgreSQL DDL; zero extensions, zero cloud/operator specifics.
- Every query against `clusterevents` and every `SELECT pg_notify(...)` runs strictly against the **primary** DB handle (`ps.MasterDB()`, backed by `ps.sqlStore.GetMaster().DB().DB`), never read replicas (F12).
- `PlatformService` adds a single helper `MasterDB() *sql.DB` returning `ps.sqlStore.GetMaster().DB().DB` (or `nil` if `ps.sqlStore == nil`) so `store.Store` and its four wrapper layers remain untouched (F9).
- **Payload size cap:** `maxPayloadBytes = 32 << 20` (32 MiB). Outgoing payloads exceeding `maxPayloadBytes` are rejected before DB insert with a structured warning log (and error on RPC / point-to-point paths).
- **TTL cleanup:** Periodic background cleanup every `60 s` deletes expired rows in bounded batches:
  ```sql
  DELETE FROM clusterevents
  WHERE id IN (
      SELECT id FROM clusterevents WHERE createat < $1 LIMIT 1000
  )
  ```
  with TTL = `5 minutes` (`300_000 ms`). Safe to run concurrently on every pod without external locks. Point-to-point RPC reply rows are additionally best-effort deleted by the caller immediately after reading.

### 5.3 Package structure & zero-risk opt-in wiring

- New package: `server/channels/app/platform/pgcluster` (implementing `einterfaces.ClusterInterface`).
  - Uses a narrow `Host` interface (satisfied by `*platform.PlatformService` via a thin adapter or direct methods) + injectable DB/listener factories so unit tests can run deterministically without a full `Server`, and integration tests can run directly against real PostgreSQL.
- Registration in `server/enterprise/cluster.go`:
  - `init()` registers `platform.RegisterClusterInterface(...)`.
  - Factory returns `nil` unless **all** hold: `ps != nil`, `ps.Config() != nil`, `model.SafeDereference(ps.Config().ClusterSettings.Enable) == true`, and `model.SafeDereference(ps.Config().SqlSettings.DriverName) == model.DatabaseDriverPostgres`.
  - Because `initEnterprise()` runs before `ps.Store` is constructed (F1), `pgcluster.New(ps)` **must not touch `ps.Store` or `ps.MasterDB()`**; it only stores references, initializes in-memory maps/channels, and defers all DB/listener work to `StartInterNodeCommunication()`.
  - Because unit tests in `channels/app` and `channels/app/platform` do not import `server/enterprise` (F4), existing unit tests mocking `ClusterInterface` are completely unaffected.

### 5.4 Channel namespace, wire protocol, fast path & overflow

**Cluster name & PG channels:**
- `clusterName := strings.TrimSpace(model.SafeDereference(cfg.ClusterSettings.ClusterName))`; if empty, `"default"`. Truncate/hash if >64 chars for `clusterdiscovery`/`clusterevents` `VARCHAR(64)` safety.
- Broadcast channel: `bm_cluster_<hex16(sha256(clusterName))>` (27 chars; valid lowercase SQL identifier; isolates distinct clusters sharing one Postgres database).
- Per-node channel: `bm_node_<hex16(sha256(clusterName + "\x00" + nodeID))>` (24 chars; lets `SendClusterMessageToNode`, `hello` replies, and RPC responses wake **only** the target pod).
- Each pod listens on both `bm_cluster_<...>` and its own `bm_node_<...>` over the **same** single `pq.Listener` session.

**Wire envelope (UTF-8 JSON):**
```go
type wireEnvelope struct {
    Version  int               `json:"v"`
    Kind     string            `json:"k"`             // "msg", "ref", "hello", "ping", "bye", "cfg", "rpc_req", "rpc_res"
    SourceID string            `json:"src"`
    Event    model.ClusterEvent `json:"ev,omitempty"` // for k=="msg"
    Props    map[string]string `json:"p,omitempty"`   // for k=="msg"
    Data     []byte            `json:"d,omitempty"`   // base64 inline payload (ClusterMessage.Data, peer info JSON, or RPC body)
    RefID    string            `json:"id,omitempty"`  // clusterevents.id when k=="ref" or Overflow==true
    ReqID    string            `json:"req,omitempty"` // RPC correlation ID
    Op       string            `json:"op,omitempty"`  // RPC method name
    Overflow bool              `json:"ovf,omitempty"` // true when RPC body is in clusterevents[RefID]
    Err      string            `json:"err,omitempty"` // optional RPC error string
}
```

**Fast path vs overflow path:**
- `maxInlineNotifyBytes = 7500` (measured on the **final marshaled JSON envelope**, safely below PostgreSQL's 8000-byte `pg_notify` limit).
- **Inline fast path:** Marshal the `wireEnvelope`. If `len(encoded) <= 7500`, run `SELECT pg_notify($1, $2)` on master DB. Zero table writes.
- **Overflow path:** If `len(encoded) > 7500`:
  1. Serialize the full inner payload (e.g. JSON-encoded `model.ClusterMessage` or RPC body). If `len(payload) > maxPayloadBytes`, log error and reject.
  2. Insert `(id, clustername, sourceid, payload, createat)` into `clusterevents` on master DB (`id = model.NewId()`).
  3. Send compact `NOTIFY` envelope (`~120 bytes`): `k="ref"` with `id` (for `ClusterMessage`) or `k="rpc_req"/"rpc_res"` with `ovf=true, id=...` (for RPC).
  4. Receiver fetches `SELECT payload FROM clusterevents WHERE id = $1` on master DB, decodes, and dispatches. If the row is missing (e.g. truncated during PG failover), log warning and skip cleanly.
- **Echo suppression:** Any incoming notification with `env.SourceID == selfNodeID` is dropped immediately before DB fetch or handler dispatch.

**Outbound `SendClusterMessage` pipeline (non-blocking FIFO + `WaitForAllToSend`):**
- Because `SendClusterMessage` is called from hot paths (`PlatformService.Publish` on every typing/post WS event), burst paths (`localcachelayer.doMultiInvalidateCacheCluster`), and locked paths (`Busy.Set`/`Clear` holding `Busy.mux.Lock()` with `WaitForAllToSend: true`), outbound sends use a **single-worker bounded FIFO queue** (default buffer 4096) with a bounded per-write DB timeout (default `2 s`):
  - **Strict causal FIFO order:** Cache invalidations enqueued before a subsequent `ClusterEventPublish` always execute `pg_notify` in order, using at most 1 `MasterDB()` pool connection at a time.
  - **`WaitForAllToSend: true`:** Attaches a `done chan struct{}` to the queued item and waits until the worker finishes writing to Postgres OR a `2 s` timeout / shutdown expires (so `Busy.mux.Lock()` never deadlocks if Postgres stalls).
  - **Backpressure policy when queue is full:**
    - `ClusterSendBestEffort`: drop immediately and log a rate-limited warning.
    - `ClusterSendReliable` (or `WaitForAllToSend: true`): wait up to `100 ms` for queue space; if still full, drop with warning and set an atomic `pendingOutboundInvAll` flag so the worker broadcasts a coalesced `ClusterEventInvalidateAllCaches` once space frees up (preventing silent stale caches on peers).
  - **Shutdown drain:** `StopInterNodeCommunication()` stops accepting new sends and gives the outbound worker up to `500 ms` to flush queued items before returning.

**Inbound dispatch isolation (non-blocking listener loop):**
- `RegisterClusterMessageHandler` appends to a slice `handlers[event]` under `sync.RWMutex` (multiple handlers per event supported).
- The `pq.Listener` reader loop only unmarshals the envelope header, filters echo, and routes into two non-blocking dispatch lanes:
  1. **Fast lane** (buffered channel, e.g. 4096, pool of `max(runtime.NumCPU(), 4)` workers): pub/sub `msg`/`ref`, presence `hello`/`ping`/`bye`, `cfg`, and `rpc_res` delivery. If full, drop with warning log (and if a cache invalidation event is dropped, schedule an async `InvalidateAllCachesSkipSend()` coalesced flag so caches never go silently stale).
  2. **RPC request lane** (bounded semaphore, e.g. 16 concurrent goroutines): `rpc_req` handlers (`QueryLogs`, `GenerateSupportPacket`, `CollectHealthDiagnostics`, `GetWSQueues`, etc.) so a slow support packet or log scan can never stall WebSocket broadcasts or cache invalidations.

### 5.5 Listener lifecycle, startup non-blocking guarantee, reconnect & cache healing

- Uses `pq.NewListener(listenerDSN, 1*time.Second, 30*time.Second, eventCallback)`.
- **Non-blocking startup & readiness decoupling:** `pq.Listener.Listen()` blocks indefinitely if the initial connection fails (`pq/notify.go`). Because `Server.Start()` calls `StartInterNodeCommunication()` before binding HTTP, setting `LifecycleReady`, or installing `SIGTERM` handlers:
  - `StartInterNodeCommunication()` runs `Listen(broadcastCh)` and `Listen(nodeCh)` in a background goroutine so `Server.Start()` can **never** deadlock on a misconfigured `ListenerDataSource` or transient PG outage.
  - `StartInterNodeCommunication()` waits up to a short bounded startup budget (default `5 s`, configurable in tests) for the initial subscribe to complete so healthy rollouts have `pq.Listener` subscribed and `hello` sent before traffic arrives. If the budget expires before connect succeeds, it logs a clear `ERROR` (including a hint to check `ClusterSettings.ListenerDataSource` when behind PgBouncer/RDS Proxy), returns without blocking `Server.Start()`, keeps retrying in the background with exponential backoff, and reports `HealthScore() > 0` until connected.
  - Kubernetes readiness (`/api/v4/system/ping?readiness=true`) stays decoupled from `HealthScore()` (consistent with Slice 0.5's rule that a transient PG blip must never mark every pod unready simultaneously).
- State tracking: `connected atomic.Bool`, `everConnected atomic.Bool`, `startupTimedOut atomic.Bool`.
- Event callback handling:
  - `pq.ListenerEventConnected`: `connected.Store(true)`, `everConnected.Store(true)`, async broadcast `hello` beacon. If `startupTimedOut.Load()` is true (pod moved past the startup budget while disconnected and connected later), also trigger the coalesced async `ps.InvalidateAllCachesSkipSend()` so caches populated during the disconnected window are healed.
  - `pq.ListenerEventDisconnected` / `pq.ListenerEventConnectionAttemptFailed`: `connected.Store(false)`.
  - `pq.ListenerEventReconnected`: `connected.Store(true)`, async call `ps.InvalidateAllCachesSkipSend()` (coalesced so rapid reconnects don't stampede) + async broadcast `hello` beacon.
- Periodic `listener.Ping()` every `30 s` inside the reader loop catches half-open TCP connections promptly.
- `HealthScore()`: returns `0` when started and `connected.Load() == true`; returns `1` when not started, disconnected, or stopped.
- `StopInterNodeCommunication()` (idempotent via state mutex):
  1. Mark stopping and cancel cluster context (unblocks all pending RPCs, tickers, outbound wait, and leader loop).
  2. Best-effort flush outbound queue (up to `500 ms`) and broadcast `bye` beacon (short timeout, e.g. `500 ms`).
  3. Stop leader advisory-lock goroutine (explicit `pg_advisory_unlock` + close session).
  4. Stop `clusterdiscovery` ping loop and delete this node's `clusterdiscovery` row.
  5. Close `pq.Listener` and wait for worker goroutines to exit (bounded shutdown wait).
- `Shutdown()`: calls `StopInterNodeCommunication()` if not already stopped.

### 5.6 Discovery & live peer presence (`GetClusterId`, `GetMyClusterInfo`, `GetClusterInfos`)

- `GetClusterId()` returns `ps.NodeID()` (F6).
- `GetMyClusterInfo()` builds `*model.ClusterInfo`:
  - `Id`: `ps.NodeID()`
  - `Version`: `model.CurrentVersion`
  - `SchemaVersion`: schema version string from `ps.DatabaseTypeAndSchemaVersion()` (best-effort; empty on error)
  - `ConfigHash`: `ps.ClientConfigHash()`
  - `Hostname`: first non-empty of `ClusterSettings.OverrideHostname`, `os.Hostname()`, `ps.NodeID()`
  - `IPAddress`: first non-empty of `ClusterSettings.AdvertiseAddress`, `os.Getenv("POD_IP")`, `model.GetServerIPAddress(*ClusterSettings.NetworkInterface)`, `"127.0.0.1"` (guaranteed non-empty so `PluginAPI.GetClusterNodes()` and `connectedClusterNodes()` always count live peers — F7).
- **`clusterdiscovery` compatibility:**
  - On `StartInterNodeCommunication()`: call `ClusterDiscovery().Cleanup()`, delete any stale row matching `(CDSTypeApp, clusterName, ps.NodeID())`, and `Save(&model.ClusterDiscovery{Id: model.NewId(), Type: model.CDSTypeApp, ClusterName: clusterName, Hostname: ps.NodeID()})`.
  - Heartbeat `SetLastPingAt` every `60 s` (`platform.DiscoveryServiceWritePing`); `Delete` on stop.
- **Live presence peer map (`peers map[string]peerEntry`):**
  - `hello`: broadcast on startup and reconnect carrying `GetMyClusterInfo()`. Every peer receiving `hello` upserts the sender in `peers` and immediately replies with a point-to-point `ping` to the sender's node channel (`bm_node_<sender>`), giving 1-RTT discovery convergence.
  - `ping`: broadcast every `10 s` (configurable via options for tests) carrying `GetMyClusterInfo()`; receivers upsert `peers[src] = {info, lastSeen: now}`.
  - `bye`: broadcast on graceful shutdown; receivers immediately delete `peers[src]`.
  - **Expiry:** `peerTTL = 30 s` (configurable for tests). Any peer with `now - lastSeen > peerTTL` is excluded from `GetClusterInfos()` and scatter-gather RPC targets and pruned lazily/periodically.
- `GetClusterInfos()`: returns `[GetMyClusterInfo(), ...livePeers]` sorted by `Id` (self included, matching upstream `ClusterInfo` semantics).

### 5.7 Soft leader compatibility shim (`IsLeader`)

- Entire cluster bus, discovery, cache invalidation, RPCs, config reload, Phase 0 jobs, and Slice 0.5 agent recovery remain **100% leaderless**.
- For legacy `IsLeader()` callers (F11), `pgcluster` runs a dedicated leader-lock loop using `listenerDSN`:
  - Opens a dedicated `*sql.DB` (`SetMaxOpenConns(1)`, `SetMaxIdleConns(1)`, `SetConnMaxLifetime(0)`) and pins a single `*sql.Conn` (`db.Conn(ctx)`).
  - Lock key: deterministic `int64` derived from the first 8 bytes of `sha256("bettermost-pgcluster-leader-v1:" + clusterName)`.
  - Acquisition: on pinned conn, executes `SELECT pg_try_advisory_lock($1)`.
    - If `true`: set `isLeader.Store(true)` and call `ps.InvokeClusterLeaderChangedListeners()` on transition `false -> true`.
    - While leader: every `5 s` (configurable for tests), execute `conn.PingContext(pingCtx)` (or `SELECT 1`) on the **same pinned `*sql.Conn`** (never re-calling `pg_try_advisory_lock` so PG's re-entrant session lock count stays at 1).
    - If not leader: every `5 s`, retry `SELECT pg_try_advisory_lock($1)`.
    - On **any** connection/ping/query error: immediately close the broken `*sql.Conn`, set `isLeader.Store(false)`, fire `ps.InvokeClusterLeaderChangedListeners()` if transitioning `true -> false`, and reconnect with backoff.
  - Shutdown: if `isLeader` was `true`, transition `isLeader.Store(false)` and fire `ps.InvokeClusterLeaderChangedListeners()`; execute `SELECT pg_advisory_unlock($1)` on the pinned conn with a `2 s` timeout, then close the conn and DB.
- If `StartInterNodeCommunication()` has not started yet (or has stopped), `pgcluster.IsLeader()` returns `false`. (When `ClusterSettings.Enable == false`, `ps.Cluster() == nil` and `PlatformService.IsLeader()` continues returning `true`.)

### 5.8 Point-to-point & scatter-gather RPCs

**`SendClusterMessageToNode(nodeID string, msg *model.ClusterMessage) error`:**
- Rejects empty `nodeID` or `nodeID == selfNodeID`.
- Checks live `peers` for `nodeID`; returns error if unknown/expired.
- Delivers to `bm_node_<hash(clusterName, nodeID)>` via fast path or `UNLOGGED` overflow.

**Scatter-gather RPC engine:**
- Snapshots current live `peers` (excluding self). If 0 live peers, returns immediately without touching PG.
- Registers `pending[reqID]` expecting replies from those peer IDs.
- Broadcasts `rpc_req` on `bm_cluster_<...>` (inline or overflow).
- Target peers execute the local handler in the bounded RPC lane and send `rpc_res` directly to `bm_node_<hash(clusterName, requesterID)>` (inline or overflow).
- Returns as soon as all expected peers reply OR context/timeout expires; cleans up `pending[reqID]` on return.

**Per-method contracts & timeouts:**

| Method | Timeout | Local handler on peer | Aggregation / partial-failure rule |
|---|---|---|---|
| `GetWSQueues(userID, connID, seqNum)` | `2 s` | `ps.GetWSQueues(userID, connID, seqNum)` | Collects non-nil `*model.WSQueues` keyed by peer `nodeID`. Peers with no match reply with empty result so caller finishes early. Returns collected map on timeout (logs warning). |
| `WebConnCountForUser(userID)` | `2 s` | `ps.WebConnCountForUser(userID)` | Sums counts across peers. If any peer reports `> 0`, returns sum with `nil` error; if all live peers reply `0`, returns `0, nil`; if count is `0` and any live peer failed/timed out, returns `AppError` so `web_hub.go` stays conservative and does not prematurely mark the user offline. |
| `GetClusterStats(rctx)` | `3 s` (or `rctx`) | `TotalWebsocketConnections`, `Store.TotalMasterDbConnections`, `Store.TotalReadDbConnections` | Returns `[]*model.ClusterStats` for all replying peers (caller adds local node). |
| `GetPluginStatuses()` | `3 s` | `ps.GetPluginStatuses()` | Concatenates all replying peers' `PluginStatuses`. If a peer returns `app.plugin.disabled.app_error`, treats as empty slice rather than failing the cluster call. |
| `CollectHealthDiagnostics(rctx)` | `rctx` deadline (default `10 s`) | `ps.GetSupportPacketDiagnostics(rctx)` | Returns `map[nodeID]*model.NodeDiagnostics` for replying peers; non-replying/failed peers omitted per `ClusterInterface` doc. |
| `QueryLogs(rctx, page, perPage, filter)` | `rctx` deadline (default `3 s`) | `ps.GetLogsSkipSend(rctx, page, perPage, filter)` | Returns `map[hostname]einterfaces.NodeLogs`. Non-replying live peers receive a `NodeLogs{Err: timeoutAppErr}` entry so admins see the timeout per node. |
| `GenerateSupportPacket(rctx, opts)` | `rctx` deadline (default `max(cpuProfileDur+15s, 30s)`) | `ps.GenerateSupportPacket(rctx, opts)` with filenames prefixed by `filepath.Join(hostname, f.Filename)` | Returns `map[nodeID][]model.FileData` (uses overflow table automatically). Partial failures logged and returned via multierror if any peer failed/timed out. |
| `ConfigChanged(prev, next, sendToOtherServer)` | N/A | On `cfg` receive: `ps.ReloadConfig()` | If `!sendToOtherServer`, no-op. Otherwise broadcasts `cfg` signal; receivers call `ps.ReloadConfig()` which does **not** invoke `ConfigChanged` (F13 — no reload loop). |
| `NotifyMsg(buf)` | N/A | N/A | No-op (legacy memberlist hook, zero callers). |

### 5.9 Documentation (`deploy/k8s/bettermost/README.md`)

- Update `deploy/k8s/bettermost/README.md`:
  - Replace the stale `Slice 1A (Redis ClusterInterface)` note with PostgreSQL-only HA instructions.
  - Document general Kubernetes + PostgreSQL HA setup (applicable to EKS, GKE, AKS, kubeadm, OpenShift, k3s, kind and RDS, Aurora, Cloud SQL, Azure Flexible Server, CNPG, Zalando, Bitnami, self-hosted PG):
    - `MM_CLUSTERSETTINGS_ENABLE=true`, optional `MM_CLUSTERSETTINGS_CLUSTERNAME`
    - `MM_CLUSTERSETTINGS_LISTENERDATASOURCE` for PgBouncer / RDS Proxy transaction-pooling mode (direct session-mode primary DSN)
    - `MM_CONFIG=postgres://...` (DB-backed config) for cross-pod config reload
    - `UNLOGGED` `clusterevents` behavior on primary failover (automatic truncation + automatic reconnect cache invalidation)
    - Updated leaderless + advisory-lock `IsLeader()` compatibility table
  - Keep `deploy/k8s/bettermost/04-server.yaml` untouched at `replicas: 1`.

## 6. Acceptance scenarios (BDD)

### Opt-in & configuration
- **S1** Given `ClusterSettings.Enable=false` (default), When `PlatformService` is constructed with the `enterprise` registration active, Then `ps.Cluster()` is `nil` and `ps.IsLeader()` is `true`.
- **S2** Given `ClusterSettings.Enable=true` and `SqlSettings.DriverName != "postgres"`, When `PlatformService` is constructed, Then `ps.Cluster()` is `nil`.
- **S3** Given config defaults, Then `ClusterSettings.ListenerDataSource == ""`, `MM_CLUSTERSETTINGS_LISTENERDATASOURCE` overrides it, `Config.Sanitize` redacts credentials in both URL (`postgres://u:p@h/db`) and libpq (`user=u password=p host=h`) forms identically to `SqlSettings.DataSource` (including `PartiallyRedactDataSources=true`, leaving `""` untouched), `config.Desanitize` restores `model.FakeSetting` from the active config, and `ConfigDiffs.Sanitize` redacts `ClusterSettings.ListenerDataSource`.
- **S4** Given `ClusterSettings.ListenerDataSource` is empty, Then `pgcluster` uses `SqlSettings.DataSource` for `pq.Listener` and the leader advisory lock; Given `ListenerDataSource` is set, Then `pgcluster` uses `ListenerDataSource` for both while `clusterevents` / `pg_notify` still use `MasterDB()`.

### Broadcast fast path, overflow, echo suppression & multi-handler dispatch
- **S5** Given two `pgcluster` nodes A and B on the same Postgres DB and `ClusterName`, When A sends a small `ClusterMessage` (< 7.5 KB), Then B's registered handler receives the exact `Event`, `Props`, and `Data`, **zero rows** are inserted into `clusterevents`, and A's own handler is **not** called (echo suppression).
- **S6** Given two nodes A and B, When A sends a large `ClusterMessage` (> 10 KB, exceeding 7.5 KB inline cap), Then a row is inserted into `clusterevents`, B fetches and delivers the exact `Event`, `Props`, and `Data`, and A does not echo to itself.
- **S7** Given two nodes A and B with different `ClusterName` values sharing one Postgres database, When A sends a `ClusterMessage`, Then B does **not** receive it (channel isolation).
- **S8** Given a `ClusterMessage` exceeding `maxPayloadBytes` (32 MiB), When A sends it, Then it is rejected without inserting into `clusterevents` and without panicking.
- **S9** Given two handlers registered for the same `ClusterEvent` on node B, When A sends that event, Then both handlers on B are invoked.
- **S10** Given stale rows in `clusterevents` older than TTL (5 min) and fresh rows newer than TTL, When the cleanup sweep runs, Then only expired rows are deleted.
- **S10a (Outbound FIFO, `WaitForAllToSend`, backpressure)** Given two nodes A and B, When A enqueues a cache invalidation followed by a `ClusterEventPublish` (including one with `WaitForAllToSend: true`), Then B receives them in FIFO order and `WaitForAllToSend` returns only after the write completes (or times out cleanly if DB stalls); When the outbound queue is full, best-effort messages drop without blocking callers and a dropped reliable message schedules a coalesced `ClusterEventInvalidateAllCaches`.
- **S10b (Non-blocking startup)** Given an unreachable `ListenerDataSource`, When `StartInterNodeCommunication()` runs with a short startup wait budget, Then it logs an error, returns after the budget without hanging `Server.Start()`, reports `HealthScore() > 0`, and stops cleanly on `StopInterNodeCommunication()`.

### Discovery, live presence & `HealthScore`
- **S11** Given node A starts and node B joins afterwards, When B broadcasts `hello`, Then A replies directly and within < 1 s both A and B report both nodes in `GetClusterInfos()` with non-empty `Id`, `Version`, `SchemaVersion`, `ConfigHash`, `Hostname`, and `IPAddress`, and `clusterdiscovery` contains active rows for both.
- **S12** Given nodes A and B are active, When B calls `StopInterNodeCommunication()`, Then B sends `bye`, removes its `clusterdiscovery` row, and A removes B from `GetClusterInfos()` promptly without waiting for `peerTTL`.
- **S13** Given node B crashes without sending `bye` (simulated by stopping heartbeats), When `peerTTL` elapses, Then A evicts B from `GetClusterInfos()` and excludes B from scatter-gather RPC targets.
- **S14** Given a running node with connected `pq.Listener`, Then `HealthScore() == 0`; When the listener disconnects, Then `HealthScore() > 0`; When it reconnects, Then `HealthScore() == 0`.

### Reconnect & failover cache healing
- **S15** Given node B is connected to Postgres, When B's dedicated `pq.Listener` backend connection is terminated (`pg_terminate_backend`), Then `pq.Listener` reconnects automatically, `InvalidateAllCachesSkipSend()` is invoked on B, B re-announces `hello`, and subsequent messages from A arrive cleanly on B without crashing. Likewise, Given node B exceeded its startup wait budget while Postgres was unreachable and connects *later* (`ListenerEventConnected` after `startupTimedOut`), Then `InvalidateAllCachesSkipSend()` is also invoked on B to heal any caches populated during the disconnected window.
- **S16** Given a `ref` notification arrives referencing a `clusterevents` ID that no longer exists (simulating `UNLOGGED` truncation on failover), When B processes it, Then B logs a warning and continues healthy operation without panicking.

### Soft leader compatibility shim (`IsLeader`)
- **S17** Given two nodes A and B sharing a Postgres DB and `ClusterName`, When both start, Then **exactly one** reports `IsLeader() == true` and the other reports `false`, and `InvokeClusterLeaderChangedListeners()` fires on the acquiring node.
- **S18** Given node A is leader and node B is standby, When A calls `StopInterNodeCommunication()`, Then A immediately sets `IsLeader() == false`, invokes its leader-changed listeners, releases the PG advisory lock, and B acquires `IsLeader() == true` and invokes its leader-changed listeners.
- **S19** Given node A is leader and its dedicated leader PG backend connection is terminated (`pg_terminate_backend`), Then A drops `IsLeader()` to `false` on its next keepalive check, fires leader-changed listeners, and B acquires leadership.

### Point-to-point & scatter-gather RPCs
- **S20** Given nodes A, B, and C, When A calls `SendClusterMessageToNode(B.id, msg)`, Then B receives `msg`, C does **not** receive `msg`; When A targets an unknown/expired node ID or itself, Then an error is returned.
- **S21** Given nodes A and B, When A calls `GetWSQueues`, `WebConnCountForUser`, `GetClusterStats`, `GetPluginStatuses`, `CollectHealthDiagnostics`, `QueryLogs`, and `GenerateSupportPacket`, Then each RPC returns B's real data (including overflow payloads for `GenerateSupportPacket` / `QueryLogs`).
- **S22** Given node A knows peer B in its live peer table, When B is frozen/unresponsive (drops RPC requests), Then every scatter-gather RPC returns within its configured timeout without hanging: `CollectHealthDiagnostics` omits B, `QueryLogs` marks B with a timeout `NodeLogs.Err`, `WebConnCountForUser` returns conservative `AppError` when sum is 0, and `GetClusterStats`/`GetWSQueues` return promptly.
- **S23** Given node A is the sole live node (0 peers), When A calls any scatter-gather RPC, Then it returns immediately with empty result and zero timeout wait.
- **S24** Given a slow `rpc_req` handler running on node B (blocking for 1 s), When A sends a `ClusterEventPublish` broadcast concurrently, Then B delivers the publish immediately via the fast lane without waiting for the slow RPC.

### `ConfigChanged` & loop prevention
- **S25** Given nodes A and B, When A calls `ConfigChanged(prev, next, true)`, Then B calls `ReloadConfig()` exactly once and does **not** re-broadcast a `cfg` reload signal back to A (zero loop).
- **S26** Given nodes A and B, When A calls `ConfigChanged(prev, next, false)`, Then nothing is broadcast and B does not reload.

### Migration & Schema
- **S27** Running `000251_create_cluster_events.up.sql` creates `UNLOGGED` table `clusterevents` and `idx_clusterevents_createat`; running `down.sql` drops it cleanly; re-running `up.sql` is idempotent.

### Live 2-process E2E (local verification against `mattermost-postgres`, not CI)
- **E1 (Cross-pod post delivery):** Start two real `bettermost` server processes (Pod A & Pod B) sharing local Postgres with `MM_CLUSTERSETTINGS_ENABLE=true` and distinct `MM_CLUSTERSETTINGS_NODEID`. Connect a WebSocket client to Pod B; create a post via REST on Pod A → WebSocket client on Pod B receives `posted`.
- **E2 (Large post > 10 KB overflow):** Create a > 10 KB post via REST on Pod A → exercises `UNLOGGED` `clusterevents` overflow → WebSocket client on Pod B receives the complete `posted` event.
- **E3 (Session revocation / cache invalidation):** Authenticate a user against Pod B (populating Pod B's session cache); revoke the session on Pod A → subsequent authenticated request with that token to Pod B is immediately rejected (`401`).
- **E4 (DB-backed config reload):** Run Pod A and Pod B with `MM_CONFIG=postgres://...`; update a setting via admin API on Pod A → Pod B reloads config automatically and serves the updated setting without restart or reload loops.
- **E5 (Listener disconnect recovery):** Terminate Pod B's `pq.Listener` backend via `pg_terminate_backend` → verify Pod B logs reconnect + cache invalidation (`Purging all caches`), stays healthy, and receives a subsequent post from Pod A over WebSocket.

## 7. Constraints

- Go server + SQL migration + K8s README only; no webapp/mobile/desktop changes required.
- `deploy/k8s/bettermost/04-server.yaml` stays at `replicas: 1` (untouched).
- Never run `go mod tidy` directly (use `make modules-tidy` if needed; zero new Go dependencies expected since `lib/pq` is already in `server/go.mod`).
- No `store.Store` interface changes (avoids touching retrylayer, timerlayer, localcachelayer, and store mocks).
- All tests in `./channels/app/platform/pgcluster` and `./enterprise` automatically run under the `store+rest` CI shard; `python3 tools/check-ci-shards.py` must stay green.
- Lands via PR into `main` with green CI and CodeRabbit per `AGENTS.md`.

## 8. Left to the builder

- Exact internal file split inside `server/channels/app/platform/pgcluster` (e.g. `cluster.go`, `transport.go`, `presence.go`, `leader.go`, `rpc.go`, `host.go`).
- Exact worker counts and channel buffer sizes for the fast lane and RPC lane (within the non-blocking isolation requirement).
- Configurable test-only options (e.g. short `heartbeatInterval`, `peerTTL`, `leaderPollInterval`, `rpcTimeout`, `cleanupInterval`) so unit/integration tests run in milliseconds rather than 30–60 s.
- Exact `SanitizeDataSource` test cases for `ClusterSettings.ListenerDataSource`.
- Exact error IDs for new `AppError`s (reusing existing server error IDs or adding to `server/i18n/en.json` via `make i18n-extract` with `description` fields if new ones are introduced).
