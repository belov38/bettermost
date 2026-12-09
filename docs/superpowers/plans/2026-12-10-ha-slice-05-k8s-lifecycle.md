# HA Slice 0.5 — Kubernetes Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Readiness/liveness split with graceful drain, a single per-pod `NodeID`, race-free heartbeat-based recovery of agent environments owned by dead pods, and removal of the remaining pointless `IsLeader()` gates.

**Architecture:** A `Server` lifecycle state (`starting → ready → draining`) drives `/api/v4/system/ping?readiness=true`; `Server.Shutdown` flips to draining, sleeps `DrainDelaySeconds`, then shuts HTTP down with `GracefulShutdownTimeoutSeconds` and closes WebSockets with 1001. `PlatformService` resolves `NodeID` once (config → `POD_NAME` → hostname → random) and every subsystem uses it. A new transactional store method `ReclaimStaleEnvironment` (row-locked, double-fenced on stale node + stale activity) lets any pod recover environments whose owner stopped heartbeating.

**Tech Stack:** Go (server/), PostgreSQL via squirrel/sqlx store layers, gorilla/websocket, Kubernetes YAML.

**Spec:** `docs/superpowers/specs/2026-12-10-ha-slice-05-k8s-lifecycle-design.md` (read it; scenario IDs S1–S32, S25a–c, E1–E2 refer to it).

## Global Constraints

- All Go work under `bettermost/server`; run Go commands from there. Tests need Postgres: the `mattermost-postgres` container on `localhost:5432` (or `make start-docker`).
- Defaults: `ServiceSettings.DrainDelaySeconds = 0`, `ServiceSettings.GracefulShutdownTimeoutSeconds = 25`, `ClusterSettings.NodeId = ""`.
- Readiness param accepts `readiness=true` and `readiness=1` only; anything else = liveness (unchanged ping).
- Readiness bodies: `{"status":"STARTING"}` / `{"status":"DRAINING"}` with HTTP 503, regardless of `use_rest_semantics`.
- Cross-pod stale threshold: `max(RunnerHeartbeatTimeoutSeconds, 90) s`. Periodic sweep interval `max(threshold/3, 15 s)`; mutex key `agent_stale_owner_sweep`.
- NodeID max 128 runes (`model.AgentEnvConnectedNodeIdMaxRunes`); random fallback is in-memory only, never persisted.
- `ClusterNodeID()` and the plugin API cluster semantics must not change.
- Never touch environments/runs/requests/auth attempts of a live owner (anti-goal). After a reclaim, do **not** call `providerAuth.invalidateEnv` (S25c).
- Every store interface change: `make store-mocks` and `make store-layers`, and update `memHarnessStore` in `channels/app/agents/test_helpers_test.go`.
- Commits: Conventional style (`feat(ha): …`), trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push until the final task.

## Review Focus

1. **Rolling upgrade from the old binary**: old pods claim envs with `lastheartbeatat` unchanged (heartbeat 0 on claim), so a just-connected runner on an old pod looks stale by heartbeat alone. Staleness must be `GREATEST(lastheartbeatat, updateat) < staleBefore` (claim bumps `updateat`). → Task 6 test `stale_by_heartbeat_but_recently_claimed_is_not_stale`.
2. **`Shutdown()` called twice or before `Start()`**: test teardown and error paths do this; draining must be idempotent and no drain sleep should repeat. → Task 3 test `TestShutdownIdempotentDraining`.
3. **`readiness=false` / `readiness=0` / `readiness=yes`**: must behave exactly like plain liveness ping (200 while draining). → Task 2 test cases.
4. **`POD_NAME` with surrounding whitespace or > 128 runes**: trimmed and truncated, never rejected by the store's rune check. → Task 5 test cases.
5. **Env deleted (or claimed) between list and reclaim**: `ReclaimStaleEnvironment` returns `Reclaimed=false` and the sweep continues with the remaining envs. → Task 6 test `deleted_between_list_and_reclaim` + Task 7 test `sweep_continues_after_unreclaimed_env`.

---

### Task 1: Config settings and status constants

**Files:**
- Modify: `public/model/config.go` (`ServiceSettings` struct + `SetDefaults`; `ClusterSettings` struct + `SetDefaults`)
- Modify: `public/model/client4.go:47-50` (status constants)
- Test: `public/model/config_test.go`

**Interfaces:**
- Produces: `ServiceSettings.DrainDelaySeconds *int` (`access:"write_restrictable,cloud_restrictable"`, `// telemetry: none`), `ServiceSettings.GracefulShutdownTimeoutSeconds *int` (same tags), `ClusterSettings.NodeId *string` (tags like `OverrideHostname`, `// telemetry: none`), `model.StatusStarting = "STARTING"`, `model.StatusDraining = "DRAINING"`.

- [ ] **Step 1: Write failing test** `TestHALifecycleConfigDefaults` in `public/model/config_test.go`: `cfg := Config{}; cfg.SetDefaults()`; assert `*cfg.ServiceSettings.DrainDelaySeconds == 0`, `*cfg.ServiceSettings.GracefulShutdownTimeoutSeconds == 25`, `*cfg.ClusterSettings.NodeId == ""`; and a pre-set `DrainDelaySeconds = 5` survives `SetDefaults`.
- [ ] **Step 2: Run** `go test ./public/model -run TestHALifecycleConfigDefaults` → FAIL (unknown field).
- [ ] **Step 3: Implement** fields, defaults, constants.
- [ ] **Step 4: Run** the test → PASS. Also `go test ./config -run 'Env|Override' ` to confirm env binding (`MM_SERVICESETTINGS_DRAINDELAYSECONDS`) works with no extra code; if the config package has a test listing all env-overridable fields or a telemetry-tag lint test (`go test ./public/model -run Telemetry`), make it pass.
- [ ] **Step 5: Commit** `feat(config): add drain delay, graceful shutdown timeout and cluster NodeId settings`.

---

### Task 2: Lifecycle state and readiness probe

**Files:**
- Create: `channels/app/lifecycle.go`, `channels/app/lifecycle_test.go`
- Modify: `channels/app/server.go` (field on `Server`; `markReady()` immediately before the final `return nil` of `Start()` ~line 1449)
- Modify: `channels/api4/system.go:142` (`getSystemPing`)
- Test: `channels/api4/system_test.go` (`TestGetPingReadiness`)

**Interfaces:**
- Consumes: `model.StatusStarting`, `model.StatusDraining` (Task 1).
- Produces (package `app`):
  - `type LifecycleState int32` with `LifecycleStarting` (zero value), `LifecycleReady`, `LifecycleDraining`; `func (l LifecycleState) String() string`.
  - `func (s *Server) LifecycleState() LifecycleState`, `func (a *App) LifecycleState() LifecycleState`.
  - `func (s *Server) markReady()` — CAS starting→ready only (never un-drains).
  - `func (s *Server) BeginDraining() bool` — sets draining, returns `true` only on the first transition.
- Produces (package `api4`): `func readinessStatus(state app.LifecycleState) (status string, ready bool)`.

- [ ] **Step 1: Write failing tests**
  - `lifecycle_test.go` `TestLifecycleTransitions` (zero-value `&Server{}`): initial `LifecycleStarting`; `markReady()` → Ready; `BeginDraining()` returns true → Draining; second `BeginDraining()` returns false; `markReady()` after draining stays Draining; `BeginDraining()` from Starting works (S1/S3 state side).
  - `system_test.go` `TestReadinessStatus` table: Starting → (`"STARTING"`, false); Ready → (`""`, true); Draining → (`"DRAINING"`, false).
  - `system_test.go` `TestGetPingReadiness` (raw `http.Get(th.Client.APIURL + "/system/ping?...")`, since Client4 errors on 503):
    - `readiness=true` and `readiness=1` on started server → 200, body `status == "OK"` (S2).
    - `readiness=true&get_server_status=true` → 200 with `database_status` present.
    - after `th.Server.BeginDraining()`: `readiness=true` → 503, body `{"status":"DRAINING"}` (S3); `readiness=true&use_rest_semantics=true` → 503; `readiness=true&get_server_status=true` → 503 DRAINING (S9); plain `/system/ping`, `readiness=false`, `readiness=0`, `readiness=yes` → 200 `OK` (S4, Review Focus 3).
- [ ] **Step 2: Run** `go test ./channels/app -run TestLifecycleTransitions` and `go test ./channels/api4 -run 'TestReadinessStatus|TestGetPingReadiness'` → FAIL.
- [ ] **Step 3: Implement** `lifecycle.go` (atomic int32), `markReady()` call in `Start()`, and in `getSystemPing`: when `readiness` is `"true"`/`"1"` and `readinessStatus(c.App.LifecycleState())` is not ready, write 503 + `{"status": status}` and return before any other check (no DB write).
- [ ] **Step 4: Run** the same tests plus `go test ./channels/api4 -run TestGetPing` → PASS.
- [ ] **Step 5: Commit** `feat(ha): add server lifecycle state and readiness probe`.

---

### Task 3: Drain delay and graceful HTTP shutdown

**Files:**
- Modify: `channels/app/server.go:921-946` (`StopHTTPServer`, start of `Shutdown`)
- Test: `channels/app/server_test.go`

**Interfaces:**
- Consumes: `BeginDraining()` (Task 2), config fields (Task 1).
- Produces: `func (s *Server) gracefulShutdownTimeout() time.Duration` (config value; `<=0` → 25 s), `func (s *Server) drainDelay() time.Duration` (`<0` → 0). Removes `TimeToWaitForConnectionsToCloseOnServerShutdown` from package `app` (platform's metrics constant stays).

- [ ] **Step 1: Write failing tests** (use `newServerWithConfig` + `ListenAddress = "localhost:0"`; register test handlers on `s.Router` before `Start()`):
  - `TestShutdownDrainDelay` (S6): `DrainDelaySeconds=1`; run `s.Shutdown()` in a goroutine; `require.Eventually` `s.LifecycleState()==LifecycleDraining` within 200 ms; then a GET to `/` still succeeds (listener open during delay); Shutdown returns after ≥ 1 s.
  - `TestShutdownNoDrainDelayByDefault` (S5, S8): default config, no in-flight requests → `Shutdown()` completes in < 2 s total.
  - `TestShutdownWaitsForInFlightRequest` (S7): handler `/test-slow` sleeps 2 s then writes 200; start request; call `Shutdown()` once the handler entered; request receives 200 (with the old 1 s constant it would be cut).
  - `TestShutdownIdempotentDraining` (Review Focus 2): `Shutdown()` on a server whose `Start()` never ran does not panic and leaves state Draining; `gracefulShutdownTimeout()` returns 25 s for 0 and -1, `drainDelay()` returns 0 for -3.
- [ ] **Step 2: Run** `go test ./channels/app -run 'TestShutdown'` → FAIL.
- [ ] **Step 3: Implement**: `Shutdown()` first calls `BeginDraining()`; if it returned true, log `"Server draining"` (`node_id` added in Task 5, `drain_delay_seconds`) and sleep `drainDelay()`; `StopHTTPServer` uses `gracefulShutdownTimeout()`.
- [ ] **Step 4: Run** `go test ./channels/app -run 'TestShutdown|TestStartServer'` → PASS.
- [ ] **Step 5: Commit** `feat(ha): configurable drain delay and graceful HTTP shutdown`.

---

### Task 4: WebSocket close with 1001 Going Away

**Files:**
- Modify: `channels/app/platform/web_conn.go:358` (`WebConn.Close`), `channels/app/platform/web_hub.go:935-942` (hub stop path)
- Modify: `channels/app/agents/runner_gateway.go:234` (`runnerConn.close`), `:790` (`Shutdown`)
- Test: `channels/app/platform/web_conn_test.go`, `channels/app/agents/runner_gateway_test.go`

**Interfaces:**
- Produces: `const wsGoingAwayWriteDeadline = 250 * time.Millisecond` (one per package, unexported); `func (wc *WebConn) closeGoingAway()`; `func (c *runnerConn) closeGoingAway()`. Gateway `Shutdown()` uses `closeGoingAway`; other close paths keep plain `close()`.

- [ ] **Step 1: Write failing tests**
  - `TestWebConnCloseOnHubStopSendsGoingAway` (S11): set up a real WS client connection to a test platform (follow the pattern in `web_conn_test.go`/`web_hub_test.go`), call `HubStop()`; client `ReadMessage` error is `*websocket.CloseError` with `Code == websocket.CloseGoingAway`.
  - `TestRunnerGatewayShutdownSendsGoingAwayAndKeepsOwnership` (S12): connect a runner (pattern from existing `runner_gateway_test.go` dial tests) with `memHarnessStore`; `gateway.Shutdown()`; client gets `CloseGoingAway`; env row still has `ConnectedNodeId == <gateway NodeID>` and status is not `degraded`.
  - `TestHubStopCloseBudget`: 200 connected clients whose readers never read; `HubStop()` returns in < 3 s.
- [ ] **Step 2: Run** `go test ./channels/app/platform -run 'GoingAway|CloseBudget'` and `go test ./channels/app/agents -run GoingAway` → FAIL.
- [ ] **Step 3: Implement** `WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down"), time.Now().Add(wsGoingAwayWriteDeadline))`, ignore its error, then the existing close. In the hub stop path, send all close frames concurrently (bounded `errgroup`/WaitGroup) before the existing serial `webConn.Close()` loop so the budget holds. Writes must not race the write pump: use the conn's existing write lock if it has one; otherwise send the close frame through the pump (builder checks `web_conn.go` write path — gorilla allows `WriteControl` concurrently with one other writer).
- [ ] **Step 4: Run** the tests + `go test ./channels/app/platform -run 'TestWebConn|TestHub'` and `go test ./channels/app/agents -run RunnerGateway` → PASS.
- [ ] **Step 5: Commit** `feat(ha): close client and runner websockets with 1001 on shutdown`.

---

### Task 5: Unified NodeID

**Files:**
- Create: `channels/app/platform/node_id.go`, `channels/app/platform/node_id_test.go`
- Modify: `channels/app/platform/service.go` (resolve once in `New` after config is available; startup log), `channels/app/platform/cluster_discovery.go:71` (`GetClusterId` fallback)
- Modify: `channels/app/cluster_discovery.go` (add `Server.NodeID`, `App.NodeID`), `channels/app/agent_harness.go:743-749` (orchestrator NodeID), `channels/app/server.go` (`node_id` on draining/stopped logs)
- Test: `channels/app/platform/node_id_test.go`, `channels/app/app_test.go` or `cluster_discovery_test.go`

**Interfaces:**
- Produces:
  - `const NodeIDSourceConfig = "config"`, `NodeIDSourcePodName = "pod_name"`, `NodeIDSourceHostname = "hostname"`, `NodeIDSourceRandom = "random"`.
  - `func ResolveNodeID(configured string, getenv func(string) string, hostname func() (string, error), newID func() string) (id string, source string)` — trim each candidate; first non-empty wins; truncate to `model.AgentEnvConnectedNodeIdMaxRunes` runes.
  - `func (ps *PlatformService) NodeID() string`, `func (ps *PlatformService) NodeIDSource() string`; `func (s *Server) NodeID() string`; `func (a *App) NodeID() string`.
  - `GetClusterId()` returns `ps.NodeID()` when `ps.Cluster() == nil`.

- [ ] **Step 1: Write failing tests**
  - `TestResolveNodeID` table (S13–S15, Review Focus 4): configured `"n1"` + POD_NAME `"p1"` → (`n1`, config); `"  "` + `"p1"` → (`p1`, pod_name); `""` + `" p1\n"` → `p1`; neither + hostname `"h1"` → (`h1`, hostname); hostname error → (`newID()` result, random); hostname `""` → random; 200-rune POD_NAME → 128 runes.
  - `TestNodeIDStableAcrossConfigChange` (S16): platform from test helper with `NodeId="a"`; `UpdateConfig` sets `"b"`; `NodeID()` still `"a"`.
  - `TestGetClusterIdFallsBackToNodeID` (S17): no cluster backend, `NodeId="p1"` → `GetClusterId()=="p1"`, `ClusterNodeID()==""`, `a.dbHealthCheckKey()=="health_check_p1"`.
  - `TestAgentHarnessUsesPlatformNodeID` (S18): app test helper with harness enabled and `NodeId="p1"`; `ch.newAgentHarnessOrchestrator()` → orchestrator's node id is `"p1"` (add unexported accessor `func (o *Orchestrator) NodeID() string` if needed).
- [ ] **Step 2: Run** `go test ./channels/app/platform -run 'NodeID|GetClusterIdFallsBack'` and `go test ./channels/app -run 'GetClusterIdFallsBack|AgentHarnessUsesPlatformNodeID'` → FAIL.
- [ ] **Step 3: Implement**; log once `"Server node identity"` with `node_id`, `node_id_source`; add `mlog.String("node_id", s.NodeID())` to the draining and `"Server stopped"` logs.
- [ ] **Step 4: Run** the tests + `go test ./channels/app/platform -run 'Cluster|SupportPacket|Health'` (existing GetClusterId users) → PASS.
- [ ] **Step 5: Commit** `feat(ha): resolve a single pod NodeID and use it across subsystems`.

---

### Task 6: Store — stale-owner listing and transactional reclaim

**Files:**
- Modify: `channels/store/store.go:129-207` (`AgentHarnessStore` interface)
- Modify: `channels/store/sqlstore/agent_harness_store.go` (new methods; `ListEnvironmentsByNode` stays as the **unfenced own-rows** list used by Task 7 — add a doc comment that `staleBeforeMillis` is intentionally ignored)
- Modify: `public/model/agent_harness.go` (result type)
- Regenerate: `make store-mocks`, `make store-layers` (retrylayer, timerlayer, mocks)
- Modify: `channels/app/agents/test_helpers_test.go` (`memHarnessStore` implementations)
- Test: `channels/store/storetest/agent_harness_store.go` (new `t.Run("StaleOwnerReclaim", …)`)

**Interfaces:**
- Produces:
  - `type AgentEnvironmentReclaimResult struct { Reclaimed bool; InterruptedRuns, ExpiredRequests, InvalidatedAuthAttempts int64 }` (package `model`).
  - `ListStaleOwnedEnvironments(rctx request.CTX, excludeNodeID string, staleBeforeMillis int64, limit int) ([]*model.AgentEnvironment, error)` — `deleteat=0 AND connectednodeid <> '' AND connectednodeid <> excludeNodeID AND GREATEST(lastheartbeatat, updateat) < staleBeforeMillis ORDER BY id LIMIT limit`; `excludeNodeID==""` excludes nothing extra.
  - `ReclaimStaleEnvironment(rctx request.CTX, envID, staleNodeID string, staleBeforeMillis, nowMillis int64, errorCode, errorMessage string) (*model.AgentEnvironmentReclaimResult, error)` — one transaction:
    1. `SELECT id FROM agentenvironments WHERE id=envID AND deleteat=0 AND connectednodeid=staleNodeID AND GREATEST(lastheartbeatat, updateat) < staleBeforeMillis FOR UPDATE`; no row → commit, `Reclaimed=false`.
    2. Interrupt runs in `executingAgentRunStatuses` (queued untouched) with `errorCode`/`errorMessage` (orchestrator passes `"server_restarted"` and `sanitizeRunErrorMessage("server_restarted")`, as `Start` does today).
    3. Expire pending requests; 4. invalidate provider-auth attempts (all generations) — both fenced on env + `staleNodeID`.
    5. `UPDATE … SET connectednodeid='', status='degraded', updateat=GREATEST(updateat, nowMillis) WHERE id=envID AND connectednodeid=staleNodeID`; commit.
    Refactor the SQL of `interruptRunsForNode`, `ExpireAllPendingRequestsForNode` and `InvalidateProviderAuthAttemptsForEnv` into helpers taking an executor (tx or master) so both paths share it.

- [ ] **Step 1: Write failing storetest** `testAgentHarnessStaleOwnerReclaim` with subtests (seed with existing store calls; `lastheartbeatat`/`updateat` set through `UpdateEnvironmentStatus(..., heartbeatAt)` then a raw-SQL helper or direct store update to age `updateat` — use `ss.GetInternalMasterDB()`-style access already used in storetest, else add a tiny `testlib` helper):
  - `lists_only_stale_foreign_owners`: envs owned by `ghost` (stale), `ghost2` (fresh), `self` (stale), `""` (stale) → list with exclude `self` returns only `ghost`.
  - `stale_by_heartbeat_but_recently_claimed_is_not_stale` (Review Focus 1): `lastheartbeatat=0`, `updateat=now` → not listed, reclaim returns `Reclaimed=false`.
  - `reclaims_stale_env` (S20): executing run, queued run, pending request, active auth attempt on `ghost` → result counts 1/1/1, `Reclaimed=true`; run interrupted with `server_restarted`; queued run still queued; env `connectednodeid=""`, `status=degraded`.
  - `fresh_owner_untouched` (S21): fresh heartbeat → `Reclaimed=false`, nothing changed.
  - `legacy_local` (S22): `"local"` fresh → untouched; stale → reclaimed.
  - `reclaimed_by_other_node_after_list` (S23): list returns E; then `UpdateEnvironmentStatus(E, waking, "B", now)` and create a run + request + auth attempt for B; `ReclaimStaleEnvironment(E, "ghost", …)` → `Reclaimed=false`; B's run/request/attempt untouched, owner still `B`.
  - `concurrent_claim_blocks_until_commit` (S24): open the reclaim in a goroutine using a test-only hook is not available — instead start a raw tx that `SELECT … FOR UPDATE`s E, run `UpdateEnvironmentStatus(E, …, "B", now)` in a goroutine, assert it has not returned after 200 ms, commit, assert it returns and E is owned by `B` with fresh heartbeat. (Proves the claim path serialises on the row lock the reclaim takes.)
  - `exactly_once` (S25 store half): two goroutines reclaim the same stale E concurrently → exactly one `Reclaimed=true`.
  - `deleted_between_list_and_reclaim` (Review Focus 5): list E, soft-delete E, reclaim → `Reclaimed=false`, no error.
- [ ] **Step 2: Run** `go test ./channels/store/sqlstore -run 'TestAgentHarnessStore/StaleOwnerReclaim'` → FAIL (compile).
- [ ] **Step 3: Implement** interface, SQL, model type; regenerate mocks/layers; add `memHarnessStore` versions (same semantics, guarded by its mutex; S23/S24 races are proven in storetest only).
- [ ] **Step 4: Run** the storetest + full `go test ./channels/store/sqlstore -run TestAgentHarnessStore` + `go build ./...` → PASS.
- [ ] **Step 5: Commit** `feat(agents): transactional stale-owner reclaim for agent environments`.

---

### Task 7: Orchestrator recovery, periodic sweep, heartbeat stamp on connect

**Files:**
- Modify: `channels/app/agents/runner_gateway.go:563` (stamp heartbeat on claim)
- Modify: `channels/app/agents/orchestrator.go` (`OrchestratorConfig`, `Start`, `Shutdown`, new sweep)
- Create: `channels/app/agents/stale_owner_sweep.go`, `channels/app/agents/stale_owner_sweep_test.go`
- Modify: `channels/app/agent_harness.go` (pass mutex API)
- Test: `channels/app/agents/orchestrator_test.go` (adjust `TestOrchestratorStartCrashRecoveryAndBridgeAdapter`), `runner_gateway_test.go`

**Interfaces:**
- Consumes: `ListStaleOwnedEnvironments`, `ReclaimStaleEnvironment` (Task 6); `NodeID` (Task 5).
- Produces:
  - `OrchestratorConfig.SweepMutexAPI cluster.MutexPluginAPI` (nil → sweep runs without a mutex; app passes `serverMutexAPI{a: …}`).
  - `const staleOwnerFloor = 90 * time.Second`, `const staleOwnerMinInterval = 15 * time.Second`, `const staleOwnerSweepBatch = 100`, `const staleOwnerSweepMutexKey = "agent_stale_owner_sweep"`.
  - `func (o *Orchestrator) staleOwnerThreshold() time.Duration` = `max(heartbeatTimeoutSeconds, 90 s)`.
  - `func (o *Orchestrator) sweepStaleOwners(rctx request.CTX, excludeNodeID string) (reclaimed int, err error)` — list (batch), reclaim each, keep going on per-env `Reclaimed=false` or per-env error (log + continue), after each successful reclaim: publish degraded status to `env.OwnerUserId`, `MarkEnvironmentReset(env.Id, HandoffTriggerEnvironmentReset)`; never `providerAuth.invalidateEnv`.
  - `func (o *Orchestrator) startStaleOwnerSweeper()` / stopped by `Shutdown()`.

- [ ] **Step 1: Write failing tests** (with `memHarnessStore`, fake clock where existing helpers allow):
  - `TestRegisterConnStampsHeartbeat` (S19): after a runner connects, env `LastHeartbeatAt` within 2 s of now and `ConnectedNodeId == nodeID`.
  - `TestStartRecoversOwnRowsUnconditionally` (S25a): env owned by self with fresh heartbeat + executing run → after `Start`, run interrupted `server_restarted`, owner cleared.
  - `TestStartReclaimsStaleForeignAndLegacyRows` (S20/S22 app level): `ghost` stale → reclaimed; `local` fresh → untouched; `local` stale → reclaimed; degraded status published to owner.
  - `TestSweepHonoursNinetySecondFloor` (S25b): `RunnerHeartbeatTimeoutSeconds=20`, foreign env last active 60 s ago → untouched; 100 s ago → reclaimed.
  - `TestSweepDoesNotInvalidateOwnNodeAuthAttempts` (S25c): an active auth attempt bound to the sweeping node on env E2 (connected here) survives a sweep that reclaims stale E1.
  - `TestSweepDisabledWhenHarnessOff` (S26): `Enable=false` → no store calls from Start or sweep (use a counting wrapper).
  - `TestSweeperStopsOnShutdown` (S27): after `Shutdown()`, no further sweep ticks (counting wrapper, short test interval via unexported field).
  - `sweep_continues_after_unreclaimed_env` (Review Focus 5): first listed env returns `Reclaimed=false`, second is reclaimed.
  - `TestSweepUsesMutex` (S25 app half): with a fake `MutexPluginAPI` whose lock is held, a periodic tick performs no reclaim.
  - Update `TestOrchestratorStartCrashRecoveryAndBridgeAdapter` expectations to the new semantics (own rows unconditional; foreign rows only when stale).
- [ ] **Step 2: Run** `go test ./channels/app/agents -run 'RegisterConnStamps|StartRecovers|StartReclaims|Sweep|Sweeper|CrashRecovery'` → FAIL.
- [ ] **Step 3: Implement**: `registerConn` passes `model.GetMillis()` as heartbeat; `Start` = existing own-node recovery loop unchanged (`ListEnvironmentsByNode(o.nodeID)`, unfenced) then `sweepStaleOwners(rctx, o.nodeID)`; then `startStaleOwnerSweeper()` (ticker at `max(threshold/3, 15 s)`, `TryLock` on `staleOwnerSweepMutexKey`, skip while disabled). Add comment in `agent_harness.go` near the Docker reaper: Docker provisioner is single-host; Bettermost HA is Kubernetes-only, so it stays leader-gated (S31).
- [ ] **Step 4: Run** `go test ./channels/app/agents` and `go test ./channels/app -run 'AgentHarness|Harness'` → PASS.
- [ ] **Step 5: Commit** `feat(agents): heartbeat-based stale-owner recovery across pods`.

---

### Task 8: IsLeader cleanup

**Files:**
- Modify: `channels/app/channels.go:181-205` (delete listener block), `channels/app/push_notification_server.go:23`, `channels/app/platform/feature_flags.go:22`
- Test: `channels/app/push_notification_server_test.go`, `channels/app/platform/feature_flags_test.go` (create if absent)

**Interfaces:**
- Produces: `func shouldSyncFeatureFlags(splitKey string) bool` (platform, unexported) — `splitKey != ""`.

- [ ] **Step 1: Verify dead code**: `grep -rn "RegisterPushProxyInterface\|pushProxyInterface" --include=*.go .` → only the registrar definition, the `channels.go` listener, and `server.go:1850` job registration. If anything else calls the registrar, stop and report.
- [ ] **Step 2: Write failing tests**
  - `TestSyncPushNotificationServerIgnoresLeadership` (S28): follow the existing setup in `push_notification_server_test.go` (TPNS endpoint + entitled license); set `ClusterSettings.Enable=true` and a mock cluster (`einterfaces/mocks.ClusterInterface`) with `IsLeader()` false; `th.Server.syncPushNotificationServerWithLicense()` → endpoint updated; second call → no additional config save (assert via config listener count or unchanged `UpdateAt`); existing read-only/env-override subtests still pass.
  - `TestShouldSyncFeatureFlags` (S29): `""` → false, `"key"` → true (no leadership input).
- [ ] **Step 3: Run** `go test ./channels/app -run TestSyncPushNotificationServerIgnoresLeadership` and `go test ./channels/app/platform -run TestShouldSyncFeatureFlags` → FAIL.
- [ ] **Step 4: Implement**: delete listener; remove the `IsLeader()` gate (update the doc comment: runs on every node, idempotent, per-pod config until Slice 1A); `SetupFeatureFlags` uses `shouldSyncFeatureFlags(splitKey)`.
- [ ] **Step 5: Run** `go test ./channels/app -run 'PushNotification|Channels'` and `go test ./channels/app/platform -run 'FeatureFlag'`; `go build ./...` → PASS.
- [ ] **Step 6: Commit** `refactor(ha): drop leader gates from idempotent config syncs and dead push-proxy listener`.

---

### Task 9: Kubernetes manifest and README

**Files:**
- Modify: `deploy/k8s/bettermost/04-server.yaml`, `deploy/k8s/bettermost/README.md`

- [ ] **Step 1: Edit manifest** per spec §5.7: `terminationGracePeriodSeconds: 45`; env `POD_NAME` (`valueFrom.fieldRef.fieldPath: metadata.name`), `MM_SERVICESETTINGS_DRAINDELAYSECONDS: "5"`, `MM_SERVICESETTINGS_GRACEFULSHUTDOWNTIMEOUTSECONDS: "25"`; `readinessProbe.httpGet.path: /api/v4/system/ping?readiness=true`, `periodSeconds: 5`, `failureThreshold: 1`; liveness unchanged path; no `preStop`; `replicas: 1`, `Recreate` kept.
- [ ] **Step 2: Validate** (S32): `kubectl apply --dry-run=client -f deploy/k8s/bettermost/04-server.yaml` (if no kubectl: `python3 -c 'import yaml,sys; list(yaml.safe_load_all(open(sys.argv[1])))' deploy/k8s/bettermost/04-server.yaml`) → no error; `grep -n 'readiness=true\|terminationGracePeriodSeconds: 45\|metadata.name\|DRAINDELAYSECONDS' 04-server.yaml` shows all four; `grep -c preStop` → 0.
- [ ] **Step 3: README** sections: "Probes & graceful drain" (states, timeline 0 s → 503, +5 s listener close, ≤ 25 s in-flight, WS 1001, runners reconnect); "Pod identity (NodeID)" (resolution order; StatefulSet not required; two processes per host need `MM_CLUSTERSETTINGS_NODEID`); "Running more than one replica" (S3 filestore, no RWO PVC, `RollingUpdate`, Slice 1A Redis `ClusterInterface` for cross-pod WebSocket events and config reload); "Leaderless HA status" table from spec §5.6.
- [ ] **Step 4: Commit** `docs(k8s): readiness/liveness split, graceful drain and NodeID wiring`.

---

### Task 10: Verification, live E2E, PR

- [ ] **Step 1: Static checks**: `go build ./... && go vet ./channels/app/... ./channels/api4/... ./channels/store/... ./public/model/...`; `make golangci-lint` (or the repo's CI lint target) → clean.
- [ ] **Step 2: Targeted suites**: `go test ./public/model ./channels/app/platform ./channels/app/agents` and `go test ./channels/app -run 'Shutdown|StartServer|PushNotification|NodeID|ClusterId|Lifecycle|AgentHarness'`, `go test ./channels/api4 -run 'Ping|Readiness'`, `go test ./channels/store/sqlstore -run TestAgentHarnessStore` → all PASS.
- [ ] **Step 3: E1 live drain**: build `go build -o /tmp/<scratch>/bm ./cmd/mattermost`; run against local Postgres with `MM_SERVICESETTINGS_LISTENADDRESS=:18065`, `MM_SERVICESETTINGS_DRAINDELAYSECONDS=3`, `POD_NAME=e2e-a`; poll `/api/v4/system/ping?readiness=true` and `/api/v4/system/ping` every 100 ms into a log; `kill -TERM`; expect readiness 503 `DRAINING` within one poll, liveness 200 throughout the 3 s, process exits; log shows `node_id=e2e-a`, `node_id_source=pod_name`.
- [ ] **Step 4: E2 live reclaim**: with harness enabled, seed via `psql` one env owned by `ghost` (stale `lastheartbeatat`/`updateat`) and one owned by `local` (fresh); start two processes (`POD_NAME=e2e-a`, `e2e-b`, different ports); within ~45 s `ghost` env has `connectednodeid=''` and `status='degraded'` (reclaimed once — check logs: exactly one `stale_node_id=ghost` line across both); `local` env unchanged.
- [ ] **Step 5: Push and PR**: `git push -u origin feat/ha-slice-05-k8s-lifecycle`; open PR into `main` following `.github/PULL_REQUEST_TEMPLATE.md` (release note: new settings `ServiceSettings.DrainDelaySeconds`, `ServiceSettings.GracefulShutdownTimeoutSeconds`, `ClusterSettings.NodeId`; readiness probe `?readiness=true`); link it; wait for green CI and CodeRabbit; handle review per `AGENTS.md`.
