# HA Slice 0.5 — Kubernetes lifecycle, probes, graceful drain, Pod NodeID, IsLeader cleanup

Status: draft for approval · Branch: `feat/ha-slice-05-k8s-lifecycle` (from `origin/main` @ `bd8fa44f`, Phase 0 leaderless HA)

## 1. Intent

Make a Bettermost server pod a well-behaved Kubernetes citizen so that rolling deploys and
pod evictions do not drop traffic, and so that several replicas can coexist without corrupting
each other's AI Agent state. Bettermost HA is **Kubernetes-only and leaderless**: there is no
enterprise gossip `ClusterInterface`, and this slice must not introduce a leader election.

Why now: Phase 0 (`bd8fa44f`) made schedulers and recurring tasks DB-coordinated, but a pod
still (a) has no readiness/liveness distinction or drain, (b) shuts HTTP down with a hardcoded
1 s timeout, and (c) identifies itself as `"local"` — identical on every pod — which is a live
correctness bug for multi-replica AI Agents.

## 2. Facts this design rests on (verified in code)

| # | Fact | Where |
|---|------|-------|
| F1 | No `ClusterInterface` is ever registered in Bettermost, so `PlatformService.IsLeader()` returns `true` on **every** pod and `GetClusterId()` returns `""`. | `channels/app/platform/cluster.go:33-45`, `cluster_discovery.go:71` |
| F2 | The orchestrator therefore uses `nodeID = "local"` on every pod; `Orchestrator.Start` crash recovery interrupts runs/expires requests for **all** `connectednodeid='local'` envs — i.e. other live pods' work. | `channels/app/agent_harness.go:744`, `agents/orchestrator.go:692-748` |
| F3 | `ListEnvironmentsByNode(rctx, nodeID, _ int64)` ignores its `staleBefore` argument. | `store/sqlstore/agent_harness_store.go:838` |
| F4 | `registerConn` claims ownership with `UpdateEnvironmentStatus(..., NodeID, heartbeatAt=0)`, so `lastheartbeatat` is **not** stamped on connect. | `agents/runner_gateway.go:563` |
| F5 | Runner disconnect grace is 15 s; heartbeat timeout is 90 s (`RunnerHeartbeatTimeoutSeconds`). | `runner_gateway.go:28`, `orchestrator.go:236` |
| F6 | `dbHealthCheckKey()` = `"health_check_" + GetClusterId()` → identical on every pod; concurrent `?get_server_status=true` pings race on the same `Systems` row. | `channels/app/app.go:144` |
| F7 | SIGTERM → deferred `Server.Shutdown()` → `StopHTTPServer()` with `TimeToWaitForConnectionsToCloseOnServerShutdown = 1s`. No draining state. Liveness and readiness both use `/api/v4/system/ping`. | `cmd/mattermost/commands/server.go:78,118`, `channels/app/server.go:921-943` |
| F8 | WebSockets (client hub and runner gateway) are closed by `ws.Close()` — TCP close with no close frame. | `platform/web_hub.go:937`, `web_conn.go:358`, `agents/runner_gateway.go:234` |
| F9 | `pushProxyInterface` has a registrar (`RegisterPushProxyInterface`) but nothing calls it → the `channels.go:181-205` config listener is dead code. (Builder must re-verify with grep incl. tests.) | `channels/app/enterprise.go:121` |
| F10 | `ClusterNodeID()` deliberately returns `""` when not clustered; the plugin API (`GetClusterNodeID`, `GetClusterNodes`) relies on that. | `platform/cluster_discovery.go:79-93`, `plugin_api.go:1860-1875` |
| F12 | `providerAuth.invalidateEnv` is DB-backed in production (`InvalidateProviderAuthAttemptsForEnv(env, m.nodeID, …)`), not in-memory. `MarkEnvironmentReset` is in-process memory only. | `agents/provider_auth.go:985`, `orchestrator.go:486` |
| F13 | Runner sends `runner.heartbeat` every 25 s; `RunnerHeartbeatTimeoutSeconds` validation only requires ≥ 10. | `harness-runner/src/transport/wsClient.ts:134`, `model/config.go:5914` |
| F14 | SIGTERM during `Start()` is handled by `Channels.Start`'s own handler (`ch.Stop(); os.Exit(1)`); the drain path applies only after `Start()` returns. | `channels/app/channels.go:291-303`, `cmd/mattermost/commands/server.go:115` |
| F15 | The shipped manifest neither mounts `/mattermost/config` nor sets `MM_CONFIG` → each pod has its own `config.json`; there is no cross-pod config reload without a `ClusterInterface`. | `deploy/k8s/bettermost/04-server.yaml` |
| F11 | Base manifest: `replicas: 1`, `strategy: Recreate`, one RWO PVC for data/plugins/logs, both probes on `/api/v4/system/ping`. | `deploy/k8s/bettermost/04-server.yaml` |

## 3. Goals / non-goals / anti-goals

**Goals**
- G1 Readiness and liveness are distinguishable; readiness reflects `starting → ready → draining`.
- G2 SIGTERM drains: readiness flips to 503 immediately, a configurable delay lets endpoint removal propagate, then HTTP shuts down gracefully with a configurable timeout; client and runner WebSockets close with `1001 Going Away`.
- G3 One resolved, stable-per-process `NodeID` used by every subsystem that needs pod identity.
- G4 Agent environment ownership left by a dead/drained pod is recovered by **any** pod via heartbeat staleness, race-free against concurrent reconnects; legacy `"local"` rows are recovered the same way.
- G5 Remaining non-legacy `IsLeader()` gates are made correct for leaderless multi-replica, or documented as intentionally remaining.
- G6 Manifest + README updated.

**Non-goals**
- Postgres leader election / lease (rejected: Option B).
- Cross-pod WebSocket event fan-out / `ClusterInterface` (Slice 1A, Redis).
- Multi-replica manifest (S3 filestore, no RWO PVC) — documented only; base stays `replicas: 1`.
- `scheduledPostTask`, `persistTransitionallyPrepackagedPlugins`, shared channels, remote cluster — stay as-is; documented.
- Readiness depending on DB/filestore health (a DB blip would mark *every* pod unready → total outage).
- Waiting for long-running LLM turns to finish before exiting.

**Anti-goals (failure even if it "works")**
- Any pod interrupting runs, expiring requests, or invalidating provider-auth attempts for an environment whose runner is live on another pod.
- Liveness failing during drain (kubelet SIGKILL mid-drain).
- Local dev / unit tests paying a drain sleep on every `Server.Shutdown()`.
- Changing `ClusterNodeID()` / plugin-API cluster semantics.

## 4. Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| Leader semantics | **A. Stay leaderless** — mutex-guard idempotent leader work, document the rest | Small, consistent with Phase 0; a few legacy gates stay "true everywhere" (documented) | **Chosen** |
| | B. Postgres advisory-lock leader lease | Fixes every gate at once, but adds failover timing and reverses Phase 0 direction | Rejected |
| Readiness endpoint | **`/api/v4/system/ping?readiness=true`** | No new route; reuses existing unauthenticated handler | **Chosen** |
| | Dedicated `/readyz` | Cleaner, but a new route outside api4 | Rejected |
| Stale ownership | **Heartbeat-based stale-owner recovery by any pod** | More code; works with ephemeral `POD_NAME` in a Deployment and fixes `"local"` upgrade | **Chosen** |
| | Per-node recovery + require StatefulSet | Less code; silently broken under the shipped Deployment | Rejected |
| Drain delay | **In-process `DrainDelaySeconds` after readiness → 503** | One knob; no double delay | **Chosen** |
| | `preStop: sleep` | Duplicates the delay | Rejected |

## 5. Design

### 5.1 Lifecycle state & probes

- New `PlatformService` (or `Server`) lifecycle state, atomic: `starting` (zero value) → `ready` (set at the very end of `Server.Start()`, after listeners are up) → `draining` (set as the **first** action of `Server.Shutdown()`; never goes back).
- `GET /api/v4/system/ping`
  - Without `readiness`: **unchanged behaviour** (liveness). Returns 200 while `draining`.
  - With `readiness=true` or `readiness=1`:
    - `starting` → HTTP 503, body `{"status":"STARTING"}` (other ping fields may be present).
    - `draining` → HTTP 503, body `{"status":"DRAINING"}`.
    - `ready` → identical to today's ping (incl. `get_server_status`, goroutine threshold, `use_rest_semantics`).
    - 503 for STARTING/DRAINING is returned regardless of `use_rest_semantics`.
- New `model.StatusStarting = "STARTING"`, `model.StatusDraining = "DRAINING"` constants.

### 5.2 Config

`ServiceSettings` (env-overridable via the standard `MM_SERVICESETTINGS_*` binding):

| Setting | Type | Default | Meaning |
|---|---|---|---|
| `DrainDelaySeconds` | `*int` | `0` | Sleep after entering `draining`, before closing listeners. `<0` treated as 0. |
| `GracefulShutdownTimeoutSeconds` | `*int` | `25` | Context timeout for `http.Server.Shutdown`. `<=0` treated as default. |

`ClusterSettings.NodeId` (`*string`, default `""`, env `MM_CLUSTERSETTINGS_NODEID`). Same
`access` tags as sibling `ClusterSettings` fields. Telemetry: none. Admin-console UI: not added
(builder may skip webapp; config remains file/env settable).

### 5.3 Shutdown sequence (`Server.Shutdown`)

1. `setDraining()` — readiness now 503. Log `"Server draining"` with `node_id`, `drain_delay_seconds`.
2. If `DrainDelaySeconds > 0`: sleep that long (the listener keeps serving in-flight *and new* requests during the delay; this is intentional — endpoints are still propagating).
3. Existing pre-HTTP steps (listener removals, shared channel/remote cluster/autotranslation shutdown) — unchanged order.
4. `StopHTTPServer()` using `GracefulShutdownTimeoutSeconds` instead of the 1 s constant. Returns as soon as in-flight requests finish. (The metrics server's separate 1 s constant is out of scope.)
5. Rest of the existing sequence unchanged. Where it already closes connections:
   - Client hub stop (`platform.Shutdown → HubStop`): each `WebConn` sends a close control frame `1001 Going Away` (short write deadline, ~1 s, best effort) before `ws.Close()`.
   - `Channels.Stop → agentHarness.Shutdown → RunnerGateway.Shutdown`: each `runnerConn` sends `1001 Going Away` (best effort) before `ws.Close()`. **Ownership is not cleared** and grace timers are stopped (existing behaviour): a runner reconnecting to another pod claims ownership via `registerConn`; one that does not is recovered by §5.5.

`Server.Shutdown` must remain safe to call when `Start()` never ran (state goes `starting → draining`). In the real binary a SIGTERM during `Start()` still takes the existing `Channels.Start` exit path (F14) — unchanged; `STARTING` readiness matters for slow startups, not for signal handling.

WebSocket close budget: `Hub.Stop` closes connections serially and waits for each pump (F8). The close-frame write must not let total hub teardown blow the 45 s termination budget — use a short per-connection deadline (≤ 250 ms) or write close frames concurrently before the serial close; target ≤ ~2 s total for a few thousand connections (builder's call how).

### 5.4 NodeID

- `platform.ResolveNodeID(cfg, getenv, hostname) string` — pure function, order:
  1. `ClusterSettings.NodeId` (trimmed, non-empty)
  2. env `POD_NAME`
  3. `os.Hostname()`
  4. `model.NewId()` (in-memory only — **never persisted**)
  Result truncated/validated to `model.AgentEnvConnectedNodeIdMaxRunes`.
- Resolved **once** in `PlatformService` construction; exposed as `ps.NodeID()` / `Server.NodeID()` / `App.NodeID()`; stable for the process lifetime (config changes do not re-resolve).
- Consumers:
  - `newAgentHarnessOrchestrator`: `NodeID: platform.NodeID()` (replaces the `"local"` fallback). Flows into `RunnerGateway`, `providerAuthManager`.
  - `PlatformService.GetClusterId()`: returns `NodeID()` when `Cluster() == nil` (fixes F6 health-check key collision and gives audit records a pod id).
  - `ClusterNodeID()`: **unchanged** (F10).
  - Startup log line `"Server node identity"` with `node_id` and `node_id_source` (`config|pod_name|hostname|random`); `node_id` field on drain/shutdown logs.

### 5.5 Agent environment stale-owner recovery

Replaces the per-node `Orchestrator.Start` recovery.

**Store changes**
- `registerConn` stamps `lastheartbeatat = now` when claiming ownership (fixes F4). (Pass `model.GetMillis()` as `heartbeatAt`.)
- `ListEnvironmentsByNode`: its only caller is the `Orchestrator.Start` code being replaced; either make it honour `staleBeforeMillis` (F3) or remove it (builder's call; remove if unused).
- New `ListStaleOwnedEnvironments(rctx, excludeNodeID string, staleBefore int64, limit int) ([]*model.AgentEnvironment, error)`: `deleteat = 0 AND connectednodeid <> '' AND connectednodeid <> excludeNodeID AND GREATEST(lastheartbeatat, updateat) < staleBefore`, ordered, bounded. Staleness uses `GREATEST(lastheartbeatat, updateat)` because old-version pods claim without stamping the heartbeat during a rolling upgrade; the claim bumps `updateat`.
- New `ReclaimStaleEnvironment(rctx, envID, staleNodeID string, staleBefore, now int64) (ReclaimResult{Reclaimed bool, InterruptedRuns, ExpiredRequests, InvalidatedAuthAttempts int64}, error)` — **one transaction**:
  1. `SELECT … FROM agentenvironments WHERE id=$env AND deleteat=0 AND connectednodeid=$stale AND GREATEST(lastheartbeatat, updateat) < $staleBefore FOR UPDATE`. No row → commit, `Reclaimed=false`, touch nothing.
  2. Interrupt executing runs (same status set & error code `server_restarted` as today's `InterruptExecutingRunsForNode`; queued turns are kept) fenced on env + stale node.
  3. Expire pending requests for env + stale node.
  4. `InvalidateProviderAuthAttemptsForEnv` equivalent for env + `connectednodeid = staleNodeID`, all generations.
  5. `UPDATE agentenvironments SET connectednodeid='', status='degraded', updateat=GREATEST(updateat,$now) WHERE id=$env AND connectednodeid=$stale`.
  6. Commit.
  A concurrent `registerConn` on another pod issues an `UPDATE` on the same row and therefore blocks on the row lock until the reclaim commits, then overwrites ownership with its own node and a fresh heartbeat. Anything it creates afterwards is untouched by the (already committed) reclaim. Conversely, if the claim commits first, step 1 sees `connectednodeid ≠ stale` (or a fresh heartbeat) and reclaims nothing.
  Builder may implement steps 2–4 by reusing existing SQL with a `tx` executor rather than duplicating it.

**App changes**
- `Orchestrator.Start` (runs before this process accepts any runner, as today under `WithDisconnectedEnv`):
  1. **Own rows, unconditionally** — rows with `connectednodeid = self` belong to a previous process with the same ID (stable hostname, StatefulSet, configured `NodeId`, quick single-node restart). Recover them exactly as today (interrupt executing runs, expire requests, invalidate auth attempts, clear owner) without a heartbeat fence. This preserves today's single-node restart behaviour; without it a quickly-restarted single node would leave its own rows stuck (fresh heartbeat at Start, excluded from the periodic sweep).
  2. **Other nodes' rows, heartbeat-fenced** — `sweepStaleOwners(excludeNodeID = self)`; includes legacy `"local"` rows and ghost pod rows.
- Periodic sweep: every `max(staleThreshold/3, 15s)`, run `sweepStaleOwners(excludeNodeID = self)` under `cluster.Mutex` key `agent_stale_owner_sweep` with `TryLock` (skip if held). Start with the orchestrator, stop on `Shutdown`; no-op while `HarnessSettings.Enable` is false.
- **Stale threshold (cross-pod only):** `staleThreshold = max(RunnerHeartbeatTimeoutSeconds, 90s)`. The floor guards against reclaiming a live runner when an admin lowers the timeout below runner heartbeat cadence (25 s) + disconnect grace (15 s) (F5, F13). Per-node behaviour that already uses `RunnerHeartbeatTimeoutSeconds` is unchanged; no validation change.
- After a `Reclaimed=true` commit, in-process only: publish degraded env status to the owner; `MarkEnvironmentReset(envID, HandoffTriggerEnvironmentReset)` best-effort (process-local marker; lost if the next turn dispatches on another pod — acceptable, documented). **Do not** call `providerAuth.invalidateEnv` — it is DB-backed and fenced on *this* pod's node ID (F12), so it does nothing for the stale node (step 4 already covered it) and could hit attempts of a runner that just reconnected here. Log counts with `stale_node_id`.

### 5.6 IsLeader() audit (leaderless, Option A)

| Call site | Action |
|---|---|
| `channels.go:181-205` push-proxy token regen listener | **Delete** after grep confirms nothing calls `RegisterPushProxyInterface` (incl. tests). The parallel dead `JobTypePushProxyAuth` registration at `server.go:1850` follows the generic enterprise-hook pattern and is left alone. |
| `push_notification_server.go:23` `syncPushNotificationServerWithLicense` | **Remove** the `IsLeader()` gate — every pod runs it. Keep `IsConfigReadOnly`, cloud and env-override guards. Rationale (F15): config is per-pod and there is no cross-pod reload until Slice 1A, so a mutex loser would stay stale forever; the function is idempotent (derives target from config + license, saves only on change). |
| `platform/feature_flags.go:22` Split sync | **Remove** the `IsLeader()` term — every pod with `SplitKey` set runs the sync job and saves its own config only on change. `SplitKey` empty → no job (unchanged). Same rationale. |
| `agent_harness.go:838` Docker idle reaper | **Keep** `IsLeader()`; add comment: Docker provisioner is single-host only; Bettermost HA is K8s-only. K8s branch already leaderless. |
| `server.go:2249` `scheduledPostTask` | Keep; documented (needs DB occurrence uniqueness first). |
| `plugin.go:1148` `persistTransitionallyPrepackagedPlugins` | Keep; documented. |
| `sharedchannel/*`, `remotecluster/*` | Keep; documented as unsupported with `replicas > 1`. |
| `server.go:633` leader-change listener, `support_packet.go:353`, telemetry interface | Keep — inert/diagnostic without a cluster backend. |

Documentation: a "Leaderless HA status" section in `deploy/k8s/bettermost/README.md` listing what is coordinated and what remains leader-gated (= runs on every pod today) and why.

### 5.7 Manifest & README

`deploy/k8s/bettermost/04-server.yaml`:
- `terminationGracePeriodSeconds: 45` (≥ drain 5 + HTTP 25 + teardown).
- env `POD_NAME` from `fieldRef: metadata.name`; `MM_SERVICESETTINGS_DRAINDELAYSECONDS: "5"`; `MM_SERVICESETTINGS_GRACEFULSHUTDOWNTIMEOUTSECONDS: "25"`.
- `readinessProbe` → `/api/v4/system/ping?readiness=true` (period 5 s, failureThreshold 1–2); `livenessProbe` → `/api/v4/system/ping` (unchanged path).
- No `preStop`. `replicas: 1`, `Recreate` kept (RWO PVC).
README: probe semantics, drain timeline, NodeID resolution, multi-replica prerequisites (S3 filestore, no RWO PVC / RWX, Slice 1A Redis `ClusterInterface` for cross-pod WS events, `RollingUpdate`), leaderless status table.

## 6. Acceptance scenarios (BDD)

### Probes & lifecycle
- **S1** Given a server whose `Start()` has not completed, When `GET /api/v4/system/ping?readiness=true`, Then 503 with `status=STARTING`.
- **S2** Given a started server, When `GET /api/v4/system/ping?readiness=true` (and `readiness=1`), Then 200 with `status=OK`, same fields as plain ping.
- **S3** Given a started server, When `Shutdown()` begins, Then readiness returns 503 `status=DRAINING` before any listener closes.
- **S4** Given a draining server, When `GET /api/v4/system/ping` (no readiness), Then 200 `status=OK` (liveness stays healthy).
- **S5** Given `DrainDelaySeconds=0` (default), When `Shutdown()` runs, Then no drain sleep occurs (test measures < delay granularity).
- **S6** Given `DrainDelaySeconds=N>0`, When `Shutdown()` runs, Then the HTTP listener still accepts requests for ≈N s after `draining` is set, and closes afterwards.
- **S7** Given `GracefulShutdownTimeoutSeconds=T` and an in-flight request that takes < T, When `Shutdown()` runs, Then the request completes with 200 (previously cut after 1 s).
- **S8** Given a started server with no in-flight requests, When `Shutdown()` runs with the default 25 s, Then HTTP shutdown returns promptly (no fixed wait).
- **S9** Given `get_server_status=true` with readiness on a draining server, Then 503 `DRAINING` (no DB write performed).
- **S10** Given config defaults, Then `DrainDelaySeconds=0`, `GracefulShutdownTimeoutSeconds=25`, `ClusterSettings.NodeId=""`; and `MM_SERVICESETTINGS_DRAINDELAYSECONDS=5` overrides.

### WebSockets
- **S11** Given a connected client WebSocket, When the server shuts down, Then the client receives close code 1001.
- **S12** Given a connected runner WebSocket, When the server shuts down, Then the runner receives close code 1001 and the env row keeps `connectednodeid = thisNode` (not cleared, not degraded by this pod).

### NodeID
- **S13** Given `ClusterSettings.NodeId="n1"` and `POD_NAME="p1"`, Then `NodeID()="n1"`, source `config`.
- **S14** Given `NodeId=""` and `POD_NAME="p1"`, Then `"p1"`, source `pod_name`.
- **S15** Given neither, Then `os.Hostname()`, source `hostname` (assumes one Bettermost process per host when NodeId/POD_NAME are unset — documented; two processes on one host sharing a DB must set `ClusterSettings.NodeId`); given hostname error/empty, Then a 26-char `model.NewId()`, source `random`, and nothing is written to disk.
- **S16** Given a resolved NodeID, When config `NodeId` changes at runtime, Then `NodeID()` is unchanged.
- **S17** Given no cluster backend and NodeID `p1`, Then `GetClusterId()="p1"`, `ClusterNodeID()=""`, and `dbHealthCheckKey()="health_check_p1"`.
- **S18** Given harness enabled and NodeID `p1`, Then the orchestrator, runner gateway and providerAuthManager all use `p1` (a runner connecting sets `connectednodeid='p1'`).

### Stale-owner recovery
- **S19** Given a runner connects, Then the env row has `connectednodeid=self` and `lastheartbeatat≈now`.
- **S20** Given env E owned by `ghost` with `lastheartbeatat < now-90s` and an executing run R, a pending request Q and an active provider-auth attempt A on `ghost`, When any pod sweeps, Then R is interrupted (`server_restarted`), Q expired, A invalidated, E has `connectednodeid=''`, `status=degraded`; queued turns remain queued.
- **S21** Given env E owned by `ghost` with a **fresh** heartbeat, When a pod sweeps, Then nothing about E, its runs, requests, or auth attempts changes.
- **S22** Given legacy env E owned by `"local"` with a fresh heartbeat (old-version pod still live during rolling upgrade), When a new pod starts, Then E is untouched; Given the same with a stale heartbeat, Then E is reclaimed as in S20.
- **S23 (race)** Given E stale-owned by `ghost`, When pod B's `registerConn` claims E (connectednodeid=B, heartbeat=now) after the sweeper listed E but before `ReclaimStaleEnvironment`, Then the reclaim returns `Reclaimed=false` and B's runs, requests and auth attempts are untouched.
- **S24 (race)** Given the reclaim transaction holds the row lock, When B's claim UPDATE arrives, Then it waits, then succeeds; E ends owned by B with fresh heartbeat; runs B creates afterwards are untouched.
- **S25** Given two pods sweeping concurrently, Then each stale env is reclaimed exactly once (one `Reclaimed=true`), and `cluster.Mutex` lets at most one periodic sweep run at a time.
- **S25a** Given env E owned by **self** with a fresh heartbeat and an executing run (previous process, same NodeID), When `Orchestrator.Start` runs, Then the run is interrupted `server_restarted` and E's owner cleared (today's restart behaviour preserved).
- **S25b** Given `RunnerHeartbeatTimeoutSeconds=20`, When a pod sweeps env E owned by another node with `lastheartbeatat = now-60s`, Then E is untouched (90 s floor).
- **S25c** Given a reclaim of E commits on pod C, Then C does not call node-scoped `invalidateEnv` for its own node ID (attempts of a runner connected to C after the commit are untouched).
- **S26** Given `HarnessSettings.Enable=false`, Then neither the startup nor periodic sweep touches the DB.
- **S27** Given the orchestrator is shut down, Then the periodic sweep stops.

### IsLeader cleanup
- **S28** Given a server where `IsLeader()` would be false (cluster enabled with a mock non-leader backend) and push endpoint = TPNS with an entitled license, When `syncPushNotificationServerWithLicense` runs, Then the endpoint is updated (no leader gate); When it runs a second time, Then no config save occurs (idempotent); guards (read-only config, cloud, env override) still short-circuit.
- **S29** Given `SplitKey` set on a non-leader server, When `SetupFeatureFlags` runs, Then the sync job starts; with `SplitKey` empty, no job runs (unchanged).
- **S30** Given the repo, Then nothing registers `pushProxyInterface` and the deleted listener has no remaining references; build and existing push tests pass.
- **S31** Given `ProvisionerMode=docker` on a non-clustered server, Then the idle reaper remains enabled (IsLeader true) — unchanged.

### Manifest
- **S32** Given `04-server.yaml`, Then `kubectl apply --dry-run=client` (or yaml lint) passes and it contains: readiness path with `readiness=true`, liveness plain ping, `terminationGracePeriodSeconds: 45`, `POD_NAME` from `metadata.name`, `MM_SERVICESETTINGS_DRAINDELAYSECONDS: "5"`, no `preStop`.

### Live E2E (verification, not CI)
- **E1** Run the built server locally against Postgres with `DrainDelaySeconds=3`; poll readiness and liveness at 100 ms while sending SIGTERM; observe readiness 503 within one poll, liveness 200 throughout the delay, process exit after drain + shutdown.
- **E2** Two server processes (different `POD_NAME`, same DB): seed an env owned by `ghost` with stale heartbeat → reclaimed once; seed one owned by `local` with fresh heartbeat → untouched.

## 7. Constraints

- Go server only (+ manifest/README); no webapp/admin-console changes required.
- Store interface changes must regenerate mocks, retrylayer, timerlayer (`make store-mocks`, `make store-layers` or repo equivalents).
- Config field additions follow existing `SetDefaults` + telemetry tagging conventions; check `config_test`/`model` tests and any i18n requirements for new settings.
- Lands via PR into `main` with green CI and CodeRabbit per `AGENTS.md`.

## 8. Left to the builder

- Exact home of lifecycle state (`Server` vs `PlatformService`) and the platform-side mutex adapter.
- Whether `ReclaimStaleEnvironment` reuses existing SQL builders via a tx executor or inlines them.
- Sweep batch size / limit and whether the periodic sweep reuses `model.ScheduledTask` or a ticker goroutine.
- Close-frame write deadline value (≈1 s, best effort).
- Test placement (storetest for S19–S25 against real Postgres; api4 tests for S1–S9; app tests for S11–S18, S28–S31).
