# HA Slice 1B — TDD Implementation Plan

Spec: [2026-12-10-ha-slice-1b-agent-runner-routing-design.md](../specs/2026-12-10-ha-slice-1b-agent-runner-routing-design.md)
Branch: `feat/ha-slice-1b-agent-runner-routing`

## Task Breakdown

### Task 1 — `pgcluster` Point-to-Point AES-256-GCM Encryption & Overflow Row Cleanup (S3)
- **Files:** `server/channels/app/platform/pgcluster/wire.go`, `rpc.go`, `cluster.go`, `rpc_test.go`
- **TDD:**
  1. Add tests in `pgcluster/rpc_test.go` verifying:
     - Inline and >10 KB overflow `SendClusterMessageToNode` payloads never contain plaintext `Event`, `Props`, or `Data` in `NOTIFY` or `clusterevents.payload`.
     - Point-to-point overflow rows are deleted promptly after the target node fetches them.
     - Tampered ciphertext or `kindP2P` sent on broadcast channel is rejected cleanly without panicking.
  2. Implement `kindP2P`, `deriveClusterP2PEncKey`, `encryptP2PPayload`/`decryptP2PPayload`, `SendClusterMessageToNode` encryption, and `handleFastLaneEnvelope` `kindP2P` decryption + async overflow cleanup.
  3. Run `go test -race -count=1 ./channels/app/platform/pgcluster/...` and review diff with subagent.

### Task 2 — Unified `RunnerCommandRouter` & `ClusterRunnerRouter` (S4, S5, S6, S7, S8, S10, S11)
- **Files:** `server/channels/app/agents/cluster_router.go`, `server/channels/app/agents/cluster_router_test.go`
- **TDD:**
  1. Write unit tests with an in-memory multi-node `RunnerClusterTransport` covering:
     - AES-256-GCM envelope encryption (zero plaintext secrets in `ClusterMessage.Data`, empty `Props`), AAD tampering rejection, and fail-closed behavior when key is empty.
     - Every sync RPC (`StartTurn` returning `connGen`, `RespondRequest`, `InterruptTurnSync`, `StartProviderAuth`, `SubmitProviderAuth`, `CancelProviderAuth`, `GetRunStreamSnapshot`) and typed sentinel error preservation (`ErrRunnerNotConnected`, `ErrRunnerConnChanged`, `ErrRunnerQueueFull`, `ErrRunnerWriteTimeout`, `ErrProviderAuthBusy`, `ErrProviderAuthSessionEnd`, `ErrProviderAuthCancelFailed`, etc.).
     - Every fire-and-forget command (`SteerTurn`, `InterruptTurnAsync`, `ProbeProviders`, `UnloadThread`, `GenerateTitle`, `CloseEnvironment`).
     - Bounded timeout handling (500 ms stream snapshot, caller context deadline clamping), dead/unknown peer fast failure (`ErrRunnerNotConnected`), reply sender spoofing rejection, and non-blocking inbound concurrency isolation.
  2. Implement `RunnerClusterTransport`, `RunnerCommandRouter`, `ClusterRunnerRouter`, error codec, encryption helpers, and bounded worker pool.
  3. Run `go test -race -count=1 ./channels/app/agents/...` and review diff with subagent.

### Task 3 — `Orchestrator`, `ProviderAuth`, and `Projector` Cross-Pod Integration (S1, S2, S5–S10)
- **Files:** `server/channels/app/agents/orchestrator.go`, `provider_auth.go`, `projector.go`, `api4/agent_harness_stream_resync.go`, `agents/cluster_routing_integration_test.go`
- **TDD:**
  1. Write comprehensive two-orchestrator (`orchA` owning runner WebSocket + `orchB` serving user requests over shared store + wired `ClusterRunnerRouter`) tests covering:
     - Local fast-path sends 0 cluster messages; `RunnerRouter == nil` preserves exact single-node behavior.
     - Cross-pod `StartTurn` (including `connGen` fencing, queued turn auto-wake skip, Pod B transient map cleanup), `ExecuteSchedule`, `WakeEnvironment` (does not call `provisioner.Wake` when ready on live peer Pod A).
     - Cross-pod `SteerThread` & `StartTurn` auto-steer for active run executing on Pod A.
     - Cross-pod `RespondRuntimeRequest` (including `ErrRunnerNotConnected` / `ErrRunnerQueueFull` preserving pending request).
     - Cross-pod `InterruptThread`, `InterruptByResponsePost`, `cancelThreadRunsLocked`, and forced-suspend `interruptConnectedRunsForEnv`.
     - Cross-pod `ProbeProviders`, `ArchiveThread`/`DeleteThread` (`UnloadThread`), `GenerateTitle`, `RotateEnvironmentToken` (`CloseEnvironment(false)`), `SuspendEnvironment`/`DeleteUserEnvironment` (`CloseEnvironment(true)` + Pod A stream cleanup).
     - Cross-pod `StartProviderAuth`, `SubmitProviderAuthCallback`, `CancelProviderAuthAttempt` (happy path, runner disconnect -> `ErrProviderAuthSessionEnd`, queue full -> `ErrProviderAuthCancelFailed`, dead peer).
     - Cross-pod `GetRunStreamSnapshotWithContext` and `GetConversation` (live mid-stream text/reasoning before DB checkpoint + 500 ms timeout fallback to DB checkpoint).
  2. Implement `Orchestrator` integration, `startProviderAuthLocal`, `handleRemoteStartTurn`, `handleRemoteCloseEnvironment`, peer-aware readiness checks, `GetRunStreamSnapshotWithContext`, and `GetConversation` live snapshot overlay.
  3. Run `go test -race -count=1 ./channels/app/agents/... ./channels/api4 -run 'TestGetHarnessRunStreamSnapshot|TestAgentHarness'` and review diff with subagent.

### Task 4 — App Wiring, NodeID Unity Tests, and K8s HA Docs (S1, S11)
- **Files:** `server/channels/app/agent_harness.go`, `server/channels/app/cluster_handlers.go`, `server/channels/app/channels.go`, `server/channels/app/agent_harness_cluster_test.go`, `deploy/k8s/bettermost/README.md`
- **TDD:**
  1. Add tests verifying:
     - `Cluster() == nil` leaves `RunnerRouter` and `ProviderAuthRouter` nil.
     - When `pgcluster` is active, `env.ConnectedNodeId == ps.NodeID() == ps.Cluster().GetMyClusterInfo().Id`, handlers are registered on `ClusterEventAgentRunnerCommand` / `ClusterEventAgentRunnerReply`, and two real `pgcluster` nodes route commands + encrypted payloads through PostgreSQL end-to-end.
  2. Wire `ClusterRunnerRouter` in `agent_harness.go`, register handlers in `cluster_handlers.go`, close cleanly in `channels.go`, and update `deploy/k8s/bettermost/README.md` (keeping `04-server.yaml` untouched).
  3. Run targeted tests in `./channels/app` and review diff with subagent.

### Task 5 — Whole-Branch Verification, Final Subagent Review, and Live 2-Process E2E (S12)
1. Run `go test -race -count=1` on `./channels/app/platform/pgcluster/...`, `./channels/app/agents/...`, affected `./channels/app` and `./channels/api4` tests.
2. Run `golangci-lint`, `go build ./...`, `go vet ./...`, and `python3 tools/check-ci-shards.py`.
3. Run a live 2-process E2E test against local PostgreSQL (`mattermost-postgres`) with 2 real `bettermost` server processes (`MM_CLUSTERSETTINGS_ENABLE=true`), a runner connected to Pod A, and REST calls sent to Pod B covering `StartTurn`, live stream snapshot (`/stream` + `/conversations/{id}`), `SteerTurn`, `InterruptTurn`, `RespondRequest`, `ProviderAuth start/submit/cancel`, `CloseEnvironment`, and peer disconnect handling; clean up all temporary DBs/processes afterwards.
4. Run a whole-branch final subagent review before pushing.
5. Push `feat/ha-slice-1b-agent-runner-routing`, open PR against `main`, wait for CI + CodeRabbit to be green/clean, unwatch and stop before merge.
