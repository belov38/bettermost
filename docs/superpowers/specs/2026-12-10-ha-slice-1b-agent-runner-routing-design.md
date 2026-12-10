# HA Slice 1B — Cross-Pod AI Agent Runner Routing & Stream Visibility

Status: approved · Branch: `feat/ha-slice-1b-agent-runner-routing` (from `origin/main` @ `b14932cf`, building on Phase 0 `#52`, Slice 0.5 `#57`, and Slice 1A `#62`)

## 1. Intent

Make Bettermost's native AI Agents (`server/channels/app/agents/` + `server/channels/app/agent_harness.go`) work seamlessly across 2+ Bettermost server pods when an AI Agent runner WebSocket is connected to **Pod A** (`env.ConnectedNodeId == podA`) while user HTTP requests, client stream resyncs, or scheduled runs land on **Pod B** — using only the existing PostgreSQL-backed `ClusterInterface` (`pgcluster`), with **zero Redis**, **zero Ingress sticky sessions**, **zero new DB migrations**, **zero breaking changes** to REST/WebSocket/runner wire contracts, and **100% unchanged behavior** when `ClusterSettings.Enable == false`.

## 2. Verified Codebase Facts

| # | Fact | Where |
|---|---|---|
| F1 | `PlatformService.NodeID()`, `Orchestrator.NodeID()`, `RunnerGateway.cfg.NodeID`, `providerAuthManager.nodeID`, `pgcluster.GetClusterId()`, and `pgcluster.GetMyClusterInfo().Id` all resolve to the exact same startup-stable `PlatformService.NodeID()`. | `channels/app/platform/node_id.go`, `channels/app/agent_harness.go:744-786`, `channels/app/platform/pgcluster/cluster.go:333-338`, `presence.go:98-117` |
| F2 | `pgcluster.SendClusterMessageToNode` targets `bm_node_<hash(clusterName, nodeID)>`, rejects empty/self/unknown/expired peers, and currently transmits `wireEnvelope{Kind: kindMessage}` signed with HMAC-SHA256 but **not** encrypted with AES-256-GCM (unlike `rpc_res` in `rpc.go:467-485`), nor does it delete point-to-point overflow rows after fetch. | `channels/app/platform/pgcluster/rpc.go:193-223`, `cluster.go:981-1101,1437-1481` |
| F3 | `pgcluster` delivers inbound `ClusterMessage` handlers on per-sender `fastLaneWorker` goroutines (`cluster.go:1394-1435`). Blocking inside a `ClusterMessageHandler` would stall all WebSocket broadcasts and cache invalidations from that peer (and risk bidirectional RPC deadlock). | `channels/app/platform/pgcluster/cluster.go:1394-1435` |
| F4 | `PlatformService.EnsureAsymmetricSigningKey()` runs during `platform.New()` Step 11, strictly before `NewChannels()` constructs `ch.agentHarness`. `s.registerClusterHandlers()` runs in `Server.Start()` before `StartInterNodeCommunication()`. | `channels/app/platform/service.go:471-473`, `channels/app/channels.go:134`, `channels/app/server.go:1211-1214` |
| F5 | `OrchestratorConfig.ProviderAuthRouter` (`ProviderAuthCommandRouter`) already exists for `SubmitProviderAuth` and `CancelProviderAuth` (`provider_auth.go:59-62,1419-1499`), but is currently unwired (`nil`) in `agent_harness.go`, and `StartProviderAuth` only checks `o.gateway.CurrentConnGen(env.Id)` locally. | `channels/app/agents/provider_auth.go:59-62,1323-1358,1419-1499`, `channels/app/agent_harness.go:780-789` |
| F6 | `Orchestrator.wakeEnvironmentByID`, `StartTurn`, `tryDispatchNextQueuedWithDelay`, `SteerThread`, `InterruptThread`, `InterruptByResponsePost`, `cancelThreadRunsLocked`, `interruptConnectedRunsForEnv`, `suspendEnvironmentByID`, `DeleteUserEnvironment`, `RotateEnvironmentToken`, `ProbeProviders`, `ArchiveThread`, `DeleteThread`, `RespondRuntimeRequest`, and `finalizeRun` (`GenerateTitle`) all consult local `o.gateway` directly. | `channels/app/agents/orchestrator.go` |
| F7 | `Orchestrator.GetRunStreamSnapshot(runID)` (called by `GET /api/v4/harness/runs/{run_id}/stream`) and `Orchestrator.GetConversation(rctx, threadID)` (called by `GET /api/v4/agents/conversations/{id}` and `/plugins/mattermost-ai/conversations/{id}`) only see in-memory streaming state on the pod holding the runner WebSocket; Postgres post checkpoints lag up to 2.5 s and reasoning is only persisted on `reasoning.done`. | `channels/app/agents/projector.go:503-546`, `orchestrator.go:3688-3722`, `api4/agent_harness_stream_resync.go:50` |

## 3. Goals, Non-Goals, Anti-Goals

**Goals**
- **G1 Zero-risk opt-in:** When `ClusterSettings.Enable == false` (`ps.Cluster() == nil`), `RunnerRouter` and `ProviderAuthRouter` remain `nil` and all paths are 100% unchanged.
- **G2 Local fast-path:** Whenever `o.gateway.IsConnected(envID)` is true (or `o.projector.GetRunStreamSnapshot(runID)` hits locally), incur zero extra DB lookups and zero cluster hops.
- **G3 Unified `RunnerCommandRouter` over `ClusterInterface`:** Route both sync RPCs (`StartTurn`, `RespondRequest`, `InterruptTurnSync`, `StartProviderAuth`, `SubmitProviderAuth`, `CancelProviderAuth`, `GetRunStreamSnapshot`) and fire-and-forget commands (`SteerTurn`, `InterruptTurnAsync`, `ProbeProviders`, `UnloadThread`, `GenerateTitle`, `CloseEnvironment`) to live peer `env.ConnectedNodeId`.
- **G4 End-to-end confidentiality & overflow hygiene:** Sensitive payloads (prompts, tool inputs, scoped run tokens, OAuth API keys / callback URLs, stream snapshots, RPC replies) NEVER appear in plaintext in `NOTIFY` or `clusterevents`. Encrypt point-to-point `SendClusterMessageToNode` messages with AES-256-GCM in `pgcluster` (with immediate best-effort deletion of point-to-point overflow rows after fetch) **and** encrypt `RunnerCommandRouter` command/reply envelopes with AES-256-GCM derived from `AsymmetricSigningKey` with domain separation (fail-closed if key absent).
- **G5 Peer-aware readiness, wake, schedule execution & stream visibility:** Pod B recognizes an environment connected to live peer Pod A (`env.Status == ready`, `env.ConnectedNodeId == podA`) across `wakeEnvironmentByID`, `StartTurn`, `ExecuteSchedule`, `SteerThread`, `Interrupt*`, `suspendEnvironmentByID`, and `tryDispatchNextQueuedWithDelay`. Both `GET /api/v4/harness/runs/{run_id}/stream` and `GET /api/v4/agents/conversations/{id}` fetch live `RunStreamSnapshot` from Pod A within a 500 ms bounded RPC with graceful fallback to persisted DB state.

**Non-goals**
- No new database migrations.
- No changes to REST schemas, WebSocket event schemas, client apps, or `harness-runner` wire protocol.
- No changes to `deploy/k8s/bettermost/04-server.yaml` (remains `replicas: 1`).

**Anti-goals**
- Multi-hop routing loops (remote handlers MUST execute strictly locally on the target pod, never re-routing).
- Blocking `pgcluster`'s `fastLaneWorker` on runner WebSocket I/O or DB queries.
- Leaking `activeRunMeta` / `queuedRunPrompt` memory on non-owning pods that dispatch turns remotely.
- Falsely terminalizing a live `ProviderAuth` attempt on a transient timeout while the owning peer is still live.
- Clobbering a live runner on Pod A by calling `provisioner.Wake()` or setting status to `waking` from Pod B.

## 4. Design

### 4.1 `pgcluster` Point-to-Point Confidentiality (`kindP2P`)
- Add `kindP2P = "p2p"` and `p2pEncKeyDomainPrefix = "bettermost-pgcluster-p2p-enc-v1:"` in `pgcluster/wire.go`.
- Derive `p2pKey = deriveClusterSubkey(p2pEncKeyDomainPrefix, authKey, fullClusterName)`.
- In `Cluster.SendClusterMessageToNode(nodeID, msg)`:
  - When `len(p2pKey) > 0`, serialize `storedClusterMessage{Event, Props, Data}`, check `len(plain) <= c.maxPayloadBytes`, encrypt with AES-256-GCM using AAD `fullClusterName + "\x00" + targetChannel + "\x00" + selfID`, and transmit `wireEnvelope{Version: 1, Kind: kindP2P, SourceID: selfID, Data: ciphertext}` to `c.nodeChannel(nodeID)`.
  - Both inline `NOTIFY` and `clusterevents` overflow store only ciphertext; zero plaintext `Event`, `Props`, or `Data` ever appears in `NOTIFY` or `clusterevents`.
- On receive (`routeNotification` + `handleFastLaneEnvelope`):
  - Strictly require `kindP2P` to arrive on `c.activeNodeCh` (reject if ever received on `broadcastCh`).
  - If `env.Overflow && env.RefID != ""`, fetch ciphertext from `clusterevents`, schedule best-effort async `DELETE FROM clusterevents WHERE id = $1` (bounded by `rpcOverflowDeleteTimeout`), decrypt with AAD `fullClusterName + "\x00" + c.activeNodeCh + "\x00" + env.SourceID`, decode `storedClusterMessage`, and dispatch to registered handlers.

### 4.2 Unified `RunnerCommandRouter` & `ClusterRunnerRouter` (`server/channels/app/agents/cluster_router.go`)
- Define narrow `RunnerClusterTransport` interface (`GetClusterId`, `GetClusterInfos`, `SendClusterMessageToNode`, `RegisterClusterMessageHandler`) in `agents/` so `agents` keeps zero dependency on `channels/app` or `einterfaces`.
- Define `RunnerCommandRouter` embedding `ProviderAuthCommandRouter` plus:
  - `IsPeerLive(nodeID string) bool`
  - Sync RPCs: `StartTurn` -> `(uint64, error)`, `RespondRequest`, `InterruptTurnSync`, `StartProviderAuth` -> `(*ProviderAuthAttemptView, error)`, `SubmitProviderAuth`, `CancelProviderAuth`, `GetRunStreamSnapshot` -> `(*RunStreamSnapshot, bool, error)`
  - Fire-and-forget: `SteerTurn`, `InterruptTurnAsync`, `ProbeProviders`, `UnloadThread`, `GenerateTitle`, `CloseEnvironment(targetNodeID, envID string, intentionalSuspend bool, cancelReason string) error`
- Two cluster events:
  - `ClusterEventAgentRunnerCommand = model.ClusterEvent("agent_runner_cmd")`
  - `ClusterEventAgentRunnerReply   = model.ClusterEvent("agent_runner_reply")`
- **Envelope encryption (defense-in-depth, fail-closed):**
  - Every `ClusterMessage` carries `Props: nil` and `Data = AES-256-GCM(key, nonce, json(envelope), AAD)`.
  - Key derived from `AsymmetricSigningKey` (via `KeyFn`) using `"bettermost-agent-runner-router-enc-v1:" + clusterName`.
  - AAD binds `fullClusterName + "\x00" + string(event) + "\x00" + targetNodeID`.
  - Fails closed with an error if key is empty.
- **Non-blocking inbound dispatch:**
  - `HandleClusterCommand` decrypts and immediately dispatches execution to a bounded semaphore (`defaultCommandConcurrency = 64`) goroutine so `pgcluster`'s `fastLaneWorker` never blocks.
  - `HandleClusterReply` decrypts and delivers into `pending[reqID]` in O(1) non-blocking time, validating `reply.SourceNodeID == pending.targetNodeID` to prevent cross-peer spoofing.
- **Typed sentinel error round-trip:**
  - Explicit error code table mapping `ErrRunnerNotConnected`, `ErrRunnerConnChanged`, `ErrRunnerQueueFull`, `ErrRunnerWriteTimeout`, `ErrProviderAuthNotFound`, `ErrProviderAuthBusy`, `ErrProviderAuthUnsupported`, `ErrProviderAuthDisabled`, `ErrProviderAuthInvalidReq`, `ErrProviderAuthSessionEnd`, `ErrProviderAuthCancelFailed`, `ErrProviderAuthNodeMismatch`, `context.Canceled`, and `context.DeadlineExceeded`.
- **Single-hop execution on target pod:**
  - All inbound command handlers call strictly local methods (`handleRemoteStartTurn`, `startProviderAuthLocal`, `o.gateway.SendCommand*`, `handleRemoteCloseEnvironment`, `o.projector.GetRunStreamSnapshot`), never re-routing.
- **Timeouts:**
  - Sync command RPC default: `10 s` (clamped to caller `ctx` deadline if shorter).
  - Live stream snapshot RPC default: `500 ms` (clamped to caller `ctx` deadline if shorter).
  - Dead/unknown peer (`!IsPeerLive(targetNodeID)`): returns `ErrRunnerNotConnected` immediately without waiting for timeout.

### 4.3 `Orchestrator`, `ProviderAuth`, and `Projector` Integration
- **Peer-aware helpers on `Orchestrator`:**
  - `isEnvConnected(env)` / `isEnvConnectedByID(masterCtx, envID)`: true when `o.gateway.IsConnected(envID)` OR (`o.runnerRouter != nil` && `env.ConnectedNodeId != ""` && `env.ConnectedNodeId != o.nodeID` && `o.runnerRouter.IsPeerLive(env.ConnectedNodeId)`).
  - `resolveLivePeerForEnv(masterCtx, envID)`: returns live remote `ConnectedNodeId` only when not locally connected and `o.runnerRouter != nil`.
- **Readiness & Wake (`wakeEnvironmentByID`, `StartTurn`, `tryDispatchNextQueuedWithDelay`):**
  - `wakeEnvironmentByID`: if `env.Status == AgentEnvStatusReady && o.isEnvConnected(env)`, touch `LastActivityAt` and return `env, nil` without calling `provisioner.Wake()`.
  - `StartTurn` queued auto-wake & retry branches and `tryDispatchNextQueuedWithDelay` retry branches use `o.isEnvConnectedByID(...)` instead of local-only `o.gateway.IsConnected`/`CurrentConnGen`.
  - `validateProviderForSelection`: reads `GetEnvironment` from master DB so `providers_probed` metadata written on Pod A is immediately visible on Pod B.
- **Turn Execution & Remote Memory Hygiene:**
  - `dispatchRunToRunner`: local `SendCommandSyncWithGen` if connected locally, else `o.runnerRouter.StartTurn`.
  - On Pod A (`handleRemoteStartTurn`): calls `o.gateway.SendCommandSyncWithGen`, records `o.markRunDispatchedForEnv(envID, payload.RunID, gen)`, and returns `gen`.
  - On Pod B: when a run is dispatched remotely (or queued while an active run executes on a live remote peer), clean up Pod B's transient `queuedRunPrompt` / `activeRunMeta` / `activeEnvRuns` / `dispatchedHandoff` entries so non-owning pods do not accumulate stale per-run state.
- **Steer, Interrupt, RespondRequest, ProbeProviders, UnloadThread, GenerateTitle, CloseEnvironment:**
  - `SteerThread` and `StartTurn` auto-steer recognize DB-active executing runs (`running`/`waiting_approval`/`waiting_input`) on a live remote peer even when not in Pod B's local `dispatchedRuns`.
  - `InterruptThread`, `InterruptByResponsePost`, `cancelThreadRunsLocked`: route async `InterruptTurn` to live peer Pod A; if a run is still `queued` and not in local `dispatchedRuns`, cancel locally and also best-effort send async `InterruptTurn` to live peer Pod A in case Pod A just dispatched it.
  - `interruptConnectedRunsForEnv` & `suspendEnvironmentByID`: route sync `InterruptTurnSync` when connected on live peer Pod A.
  - `RotateEnvironmentToken`, `DeleteUserEnvironment`, `suspendEnvironmentByID`: call `closeEnvironment(masterCtx, env, intentionalSuspend, cancelReason)` which closes locally and sends `CloseEnvironment` to live peer Pod A; Pod A closes the runner socket with `intentionalSuspend` and (when `cancelReason != ""`) cancels tracked streams so Pod A flushes/clears its projector state cleanly.
- **Provider Auth (`StartProviderAuth`, `SubmitProviderAuthCallback`, `CancelProviderAuthAttempt`):**
  - `StartProviderAuth`: validates input and provider locally; if `o.gateway.CurrentConnGen(env.Id) == 0` and live peer `targetNodeID != ""`, calls `o.runnerRouter.StartProviderAuth(...)`. Pod A runs `startProviderAuthLocal` (fenced on Pod A's `connGen` and `ConnectedNodeId: podA`).
  - `SubmitProviderAuthCallback` & `CancelProviderAuthAttempt`: already use `o.providerAuthRouter` (wired to the unified `ClusterRunnerRouter`).
- **Cross-Pod Live Stream Snapshot (`GetRunStreamSnapshot` & `GetConversation`):**
  - `Orchestrator.GetRunStreamSnapshotWithContext(rctx, runID)` (and `GetRunStreamSnapshot(runID)` wrapper): checks local `o.projector.GetRunStreamSnapshot(runID)` first; on miss with `o.runnerRouter != nil`, loads run/thread/env from master DB and fetches via `o.runnerRouter.GetRunStreamSnapshot` with 500 ms bounded timeout, returning `(nil, false)` gracefully on timeout/error/non-active run.
  - `api4.getHarnessRunStreamSnapshot` calls `GetRunStreamSnapshotWithContext(c.AppContext, runID)`.
  - `Orchestrator.GetConversation(rctx, threadID)` overlays live snapshot `FullText` (when longer than persisted post checkpoint) and in-progress `ReasoningText` (when no reasoning item is persisted yet) for any active run, falling back seamlessly to persisted DB state on timeout/error.

### 4.4 Wiring & Docs
- `server/channels/app/agent_harness.go`: when `ch.srv.Platform().Cluster() != nil`, construct `agents.NewClusterRunnerRouter(...)`, pass it as both `OrchestratorConfig.RunnerRouter` and `OrchestratorConfig.ProviderAuthRouter`, and bind `router.BindLocalOrchestrator(orch)`.
- `server/channels/app/cluster_handlers.go`: register `ClusterEventAgentRunnerCommand` and `ClusterEventAgentRunnerReply` handlers when `ch.agentRunnerRouter != nil`.
- `server/channels/app/channels.go`: close `agentRunnerRouter` cleanly on `Channels.Stop()`.
- `deploy/k8s/bettermost/README.md`: update the Leaderless HA status table to reflect cross-pod AI Agent runner routing & stream visibility (Slice 1B). Leave `deploy/k8s/bettermost/04-server.yaml` untouched at `replicas: 1`.

## 5. BDD Acceptance Scenarios

- **S1 (Zero-risk default):** Given `ClusterSettings.Enable == false`, When `Orchestrator` is initialized, Then `RunnerRouter == nil`, `ProviderAuthRouter == nil`, and all local paths behave identically to before.
- **S2 (Local fast-path):** Given a runner is connected locally on Pod A, When Pod A executes `StartTurn`, `RespondRequest`, `SteerTurn`, `InterruptTurn`, `ProviderAuth*`, or `GetRunStreamSnapshot`, Then zero cluster messages are sent.
- **S3 (pgcluster P2P confidentiality & overflow cleanup):** Given two `pgcluster` nodes A and B, When A sends small (inline) and large (>10 KB overflow) `SendClusterMessageToNode` messages containing sensitive strings, Then B receives the exact `Event`, `Props`, and `Data`, neither the raw `NOTIFY` string nor `clusterevents.payload` contains the plaintext secrets, and the overflow row is promptly deleted after B fetches it.
- **S4 (Router envelope confidentiality & fail-closed):** Given `ClusterRunnerRouter`, When `StartTurn` (with prompt & scoped token), `ProviderAuthStart` (with API key), `ProviderAuthSubmit` (with OAuth callback URL), or `GetRunStreamSnapshot` reply is sent over `ClusterInterface`, Then `ClusterMessage.Props` is empty and `ClusterMessage.Data` contains no plaintext secrets; When the signing key is empty, sends fail closed.
- **S5 (Cross-pod `StartTurn` + `connGen` fencing + typed errors):** Given runner connected to Pod A and `StartTurn` invoked on Pod B, Then Pod B routes `StartTurn` to Pod A, receives Pod A's `connGen`, runner executes turn, and typed errors (`ErrRunnerNotConnected`, `ErrRunnerQueueFull`) round-trip cleanly without leaking Pod B's transient per-run memory.
- **S6 (Cross-pod `RespondRequest`, `SteerTurn`, `InterruptTurn` sync & async):** Given an active run executing on Pod A's runner, When Pod B calls `RespondRuntimeRequest`, `SteerThread` (and auto-steer in `StartTurn`), `InterruptThread`, `InterruptByResponsePost`, or forced-suspend `interruptConnectedRunsForEnv`, Then commands reach Pod A's runner and preserve typed errors and local cancellation fallback when offline.
- **S7 (Cross-pod fire-and-forget commands & `CloseEnvironment`):** Given runner connected to Pod A, When Pod B calls `ProbeProviders`, `ArchiveThread`/`DeleteThread` (`UnloadThread`), `GenerateTitle`, `RotateEnvironmentToken` (`CloseEnvironment(false)`), or `SuspendEnvironment`/`DeleteUserEnvironment` (`CloseEnvironment(true)`), Then Pod A receives the command, preserves suspend/delete vs token-rotation semantics, and cancels tracked streams on forced suspend/delete.
- **S8 (Cross-pod `ProviderAuth` start/submit/cancel):** Given runner connected to Pod A, When Pod B calls `StartProviderAuth`, `SubmitProviderAuthCallback`, and `CancelProviderAuthAttempt`, Then Pod A binds `(podA, connGen)`, delivers all 3 commands with strict `expectedGen` fencing, preserves `ErrProviderAuthSessionEnd` on runner disconnect/gen mismatch and `ErrProviderAuthCancelFailed` on transient cancel delivery failure.
- **S9 (Peer-aware readiness, wake & `ExecuteSchedule`):** Given `env.Status == ready` with `ConnectedNodeId == podA` (live peer), When Pod B calls `WakeEnvironment`, `StartTurn` (with active run queued), or `ExecuteSchedule`, Then Pod B does NOT call `provisioner.Wake()` or clobber status to `waking`, and routes execution to Pod A.
- **S10 (Cross-pod live stream snapshot & fallback):** Given an active run streaming on Pod A before the 2.5 s DB checkpoint, When a client requests `GET /api/v4/harness/runs/{run_id}/stream` or `GET /api/v4/agents/conversations/{id}` on Pod B, Then Pod B fetches live `RunStreamSnapshot` from Pod A within 500 ms and returns live text/reasoning; When Pod A times out or is unreachable, Pod B falls back gracefully to `204` (`/stream`) or persisted DB checkpoint (`/conversations`).
- **S11 (NodeID unity & dead-peer handling):** Given clustered Pod A and Pod B, Then `env.ConnectedNodeId == podA.NodeID() == podA.Cluster().GetMyClusterInfo().Id`; When Pod A disconnects/leaves the cluster, Pod B rejects routing immediately with `ErrRunnerNotConnected` (zero timeout hang).
- **S12 (Live 2-process E2E):** Against local PostgreSQL (`mattermost-postgres`), start 2 real Bettermost server processes (`MM_CLUSTERSETTINGS_ENABLE=true`), connect a runner to Pod A, and verify end-to-end REST calls on Pod B (`StartTurn`, live stream snapshot via `/stream` and `/conversations/{id}`, `SteerTurn`, `InterruptTurn`, `RespondRequest`, `ProviderAuth start/submit/cancel`, `CloseEnvironment`, and peer disconnect error handling).
