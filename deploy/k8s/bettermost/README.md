# Bettermost Full Stack on Kubernetes / k3s

Deploys:
- `https://bettermost.org` — static landing site (`/`, `/privacy`, `/terms`, `/about`)
- `https://push.bettermost.org` — stateless `bettermost-push-proxy` (APNs, FCM and RuStore relay)
- `https://chat.bettermost.org` — Bettermost Server + PostgreSQL 18 (CloudNativePG) + AI Agents (`bettermost-runners`)

## Prerequisites

- Ingress controller (`traefik`) and `cert-manager` with a `letsencrypt` ClusterIssuer
- CloudNativePG operator (for PostgreSQL 18)
- DNS A records pointing `bettermost.org`, `push.bettermost.org`, and `chat.bettermost.org` to the cluster's public IP

## Apply

```sh
kubectl apply -f deploy/k8s/bettermost/00-namespace.yaml
kubectl apply -f deploy/k8s/bettermost/01-landing.yaml
kubectl apply -f deploy/k8s/bettermost/02-push-proxy.yaml
kubectl apply -f deploy/k8s/bettermost/03-postgres.yaml
kubectl apply -f deploy/k8s/bettermost/04-server.yaml
kubectl -n bettermost create configmap bettermost-auto-update-script \
  --from-file=deploy/k8s/bettermost/auto-update.sh --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -f deploy/k8s/bettermost/06-auto-update.yaml
```

The manifests pin the images to a release. On a running cluster, check what it runs before you
re-apply `04-server.yaml`: `kubectl -n bettermost get deploy -o wide`. The auto-update job may
have moved the server past the pinned version, and an older server would start on a newer
schema.

For native AI Agent runners on k3s, also apply `deploy/k8s/agents/` and bind `bettermost/bettermost-server` to the `bettermost-agent-provisioner` Role in `bettermost-runners`.

## Configure push credentials on the relay

Do this before you apply `02-push-proxy.yaml`: the pod does not start without
`ConfigMap/push-proxy-config`. Include only the providers you use.

```sh
kubectl -n bettermost create secret generic push-proxy-credentials \
  --from-file=apns.p8=/path/to/AuthKey_XXXXXXXXXX.p8 \
  --from-file=firebase-sa.json=/path/to/firebase-service-account.json \
  --from-file=rustore-token=/path/to/rustore-service-token \
  --dry-run=client -o yaml | kubectl apply -f -
cp deploy/k8s/bettermost/02-push-proxy-config.example.yaml /path/outside/the/repo/push-proxy-config.yaml
# fill in the IDs, then:
kubectl apply -f /path/outside/the/repo/push-proxy-config.yaml
```

RuStore's `ProjectId` must be the `RUSTORE_PROJECT_ID` the APK was built with. On a running
relay, change the live ConfigMap rather than applying a fresh example over it, then restart:

```sh
kubectl -n bettermost rollout restart deploy/bettermost-push-proxy
```

Check it from outside. `/version` names the release that built the image. The push to a made-up
device checks routing only: `missing platform property` means the provider is not configured.
`{"status":"REMOVE"}` means the relay reached RuStore, but it does not prove that `ProjectId`
matches the app (a sender mismatch answers the same). For that, send a real message to a phone
that installed the app from RuStore:

```sh
curl https://push.bettermost.org/version
curl https://push.bettermost.org/api/v1/send_push -H 'Content-Type: application/json' \
  -d '{"platform":"rustore_rn-v2","server_id":"check","device_id":"made-up","type":"test","version":"v2"}'
```

## Auto-update

`CronJob/bettermost-auto-update` (`06-auto-update.yaml`, script `auto-update.sh`) runs every 15
minutes and moves push-proxy, website and then the server to the newest stable GitHub release
(`releases/latest`, never a nightly). It only moves forward. Nothing in GitHub can reach the
cluster: the job reads public GitHub and ghcr, and its ServiceAccount can only `get` and
`patch` these three Deployments.

For each image it:

1. checks the provenance attestation with cosign (Sigstore keyless). The attestation must be
   signed by `.github/workflows/release.yml` of `belov38/bettermost` running on that release's
   own tag (`refs/tags/vX.Y.Z`), so an image signed for another release is refused even if ghcr
   serves it under this tag. Release creates it after pushing the images
   (`actions/attest-build-provenance`, stored next to the image in ghcr). Without a valid
   attestation the image is not deployed, and the job fails. A release published by
   Actions → Release → Run workflow from `main` is signed for `main`, not its tag, so it is
   not deployed automatically. Retry a tag's own run with `gh run rerun` instead;
2. deploys `image:vX.Y.Z@sha256:<digest from the attestation>`, so a tag moved in ghcr later
   cannot change what runs. The patch is a JSON Patch that first tests the image it read, so a
   concurrent change (a `kubectl apply`, a manual run of the job) makes it fail instead of being
   overwritten;
3. before the server, writes a `pg_dump` (custom format, checked with `pg_restore --list`) to
   PVC `bettermost-auto-update-backups` and keeps the newest 10;
4. waits up to 10 minutes for the rollout. If the server does not become ready, the job fails
   and leaves it alone. It does not roll back, because migrations may already have run. Roll
   back by hand from the dump if you need to.

```sh
kubectl -n bettermost get jobs -l app.kubernetes.io/name=bettermost-auto-update   # history
kubectl -n bettermost logs job/<job>                                                # what it did
kubectl -n bettermost create job --from=cronjob/bettermost-auto-update auto-update-now  # run now
kubectl -n bettermost patch cronjob bettermost-auto-update -p '{"spec":{"suspend":true}}'  # pause
```

To roll the server back to a dump (`bettermost-<old>-to-<new>-<time>.dump`), run these in
order and stop if any command fails, in particular a `kubectl wait` that times out:

```sh
set -e
kubectl -n bettermost patch cronjob bettermost-auto-update -p '{"spec":{"suspend":true}}'  # or it re-upgrades
# suspending does not stop a job that already started
kubectl -n bettermost delete jobs -l app.kubernetes.io/name=bettermost-auto-update --cascade=foreground --wait
kubectl -n bettermost wait --for=delete pod -l app.kubernetes.io/name=bettermost-auto-update --timeout=120s
kubectl -n bettermost scale deploy/bettermost-server --replicas=0
kubectl -n bettermost wait --for=delete pod -l app.kubernetes.io/name=bettermost-server --timeout=120s
kubectl -n bettermost run restore --rm -it --restart=Never --image=postgres:18.7-alpine3.25 \
  --overrides='{"spec":{"volumes":[{"name":"b","persistentVolumeClaim":{"claimName":"bettermost-auto-update-backups"}}],
    "containers":[{"name":"restore","image":"postgres:18.7-alpine3.25","stdin":true,"tty":true,
    "command":["sh"],"volumeMounts":[{"name":"b","mountPath":"/backups"}]}]}}'
# in that shell, with the superuser URI (secret bettermost-db-superuser, key uri; enable
# spec.enableSuperuserAccess on the Cluster if it is missing):
#   psql "$SUPERUSER_URI" -c 'DROP DATABASE bettermost WITH (FORCE)' -c 'CREATE DATABASE bettermost OWNER bettermost'
#   pg_restore --no-owner --role=bettermost -d "${SUPERUSER_URI%/*}/bettermost" /backups/<file>
kubectl -n bettermost set image deploy/bettermost-server bettermost=ghcr.io/belov38/bettermost:<old>
kubectl -n bettermost scale deploy/bettermost-server --replicas=1
```

Restore into a recreated database: `pg_restore --clean` over the migrated one would keep
whatever the migration added. Resume the CronJob only once a release newer than the bad one
is out (or keep it suspended and pin the version in `04-server.yaml`).

Releases before v0.3.4 have no attestations, so the job never deploys them.

## Probes & graceful drain

The server pod uses two different probes against the same endpoint:

| Probe | Path | Behaviour |
|---|---|---|
| Readiness | `/api/v4/system/ping?readiness=true` (or `=1`) | Before the server is ready the probe either cannot connect or returns `503 {"status":"STARTING"}` (either way the pod is not Ready); returns `503 {"status":"DRAINING"}` once shutdown begins; otherwise the normal ping response (200). |
| Liveness | `/api/v4/system/ping` | Always the plain ping; stays `200` while the pod is draining so the kubelet does not kill it mid-shutdown. |

The readiness probe runs every 5 s with `failureThreshold: 1`, so a draining pod leaves the Service endpoints on the first failed probe.

Shutdown timeline (`terminationGracePeriodSeconds: 45`):

1. **0 s**: SIGTERM. Readiness starts returning `503 DRAINING`; the listener keeps serving.
2. **+5 s** (`MM_SERVICESETTINGS_DRAINDELAYSECONDS`, default `0`): the drain delay ends and the HTTP listener stops accepting new connections. This gives the endpoint controller and ingress time to remove the pod.
3. **up to +30 s from SIGTERM (25 s after the drain delay)** (`MM_SERVICESETTINGS_GRACEFULSHUTDOWNTIMEOUTSECONDS`, default `25`): in-flight requests finish; the wait returns as soon as they are done.
4. Client and runner WebSockets are closed with code `1001` (going away), so clients and AI Agent runners reconnect to another pod. Runner ownership is **not** cleared on drain: a runner reconnecting to another pod claims its environment, and environments whose owner stops heartbeating are reclaimed by any pod after `max(HarnessSettings.RunnerHeartbeatTimeoutSeconds, 90s)` (periodic, DB row-locked sweep; legacy `local` owners included).

There is deliberately no `preStop` hook: the in-process drain delay replaces it, so the delay is not applied twice. Keep `terminationGracePeriodSeconds` at least drain delay + graceful timeout + teardown margin (5 + 25 + 15 = 45).

## Pod identity (NodeID)

Each server process needs a unique node ID when more than one process shares a database. It is resolved in this order:

1. `ClusterSettings.NodeId` (`MM_CLUSTERSETTINGS_NODEID`)
2. `POD_NAME` environment variable (set in the manifest from `metadata.name`)
3. the hostname
4. a random in-memory ID

The chosen value is logged at startup as `Server node identity` with `node_id` and `node_id_source`. A StatefulSet is not required: Deployment pod names are unique per pod. Two processes on the same host that share a database (and so share a hostname) must each set `MM_CLUSTERSETTINGS_NODEID`.

## Running more than one replica

The manifest ships with `replicas: 1` and `strategy: Recreate` because the data volume is a `ReadWriteOnce` PVC. Before raising replicas:

- Use the S3 (or compatible) file store instead of local files.
- Remove the RWO PVC mounts (or use a ReadWriteMany volume for plugins).
- Switch the strategy to `RollingUpdate`.
- Enable the PostgreSQL-only `ClusterInterface` (`MM_CLUSTERSETTINGS_ENABLE=true`) and DB-backed config (`MM_CONFIG=postgres://...`) for cross-pod WebSocket events, cache invalidation, and config reload (see below).

## PostgreSQL-only HA (`ClusterInterface`)

Multi-replica clustering runs entirely over PostgreSQL—no Redis, gossip ports, or external broker required. It is portable across any standard Kubernetes distribution (EKS, GKE, AKS, kubeadm, OpenShift, k3s, kind) and any standard PostgreSQL deployment (AWS RDS, Aurora, Google Cloud SQL, Azure Flexible Server, CloudNativePG, Zalando, Bitnami, or self-hosted).

- **Enabling HA:** Set `MM_CLUSTERSETTINGS_ENABLE=true` (requires PostgreSQL: `MM_SQLSETTINGS_DRIVERNAME=postgres`), optionally set `MM_CLUSTERSETTINGS_CLUSTERNAME` to isolate clusters sharing a database (defaults to `"default"`), and give every pod a unique `NodeID` via `POD_NAME` (`metadata.name`) or `MM_CLUSTERSETTINGS_NODEID`.
- **PgBouncer / RDS Proxy (transaction pooling):** `LISTEN/NOTIFY` and PostgreSQL session advisory locks require a session-mode connection to the primary. If `SqlSettings.DataSource` goes through a transaction pooler, set `MM_CLUSTERSETTINGS_LISTENERDATASOURCE` (`ClusterSettings.ListenerDataSource`) to a direct session-mode primary PostgreSQL DSN. When unset, it falls back to `SqlSettings.DataSource`.
- **Cross-pod config reload:** Use DB-backed configuration (`MM_CONFIG=postgres://...`) so config updates persist centrally and propagate reloads across all pods. For an existing file-backed deployment, enable local mode (`ServiceSettings.EnableLocalMode=true`) and migrate `config.json` into PostgreSQL once per cluster from the existing pod (with access to `config.json` and the local socket) via `mmctl --local config migrate config.json <postgres-dsn>` before switching `MM_CONFIG` and restarting; pointing `MM_CONFIG` at an empty database initializes default settings and does not import `config.json`.
- **Primary failover and cache healing:** Overflow payloads are stored in `clusterevents`, an `UNLOGGED` table (zero WAL overhead, primary-only, automatically truncated by PostgreSQL on primary crash or failover). Whenever a pod's listener reconnects, it automatically flushes local caches (`InvalidateAllCachesSkipSend`) so nodes do not serve stale data.
- **Security boundary:** `pgcluster` authenticates all `NOTIFY` envelopes with HMAC-SHA256 and encrypts RPC response payloads and point-to-point node messages (`SendClusterMessageToNode`, including `clusterevents` overflow rows) with AES-256-GCM using domain-separated keys derived from the installation's `AsymmetricSigningKey`. `ClusterName` provides logical routing isolation between clusters sharing a database, while PostgreSQL roles with read access to the `systems` table remain within the database trust boundary.

## Leaderless HA status

With `MM_CLUSTERSETTINGS_ENABLE=true`, the cluster event bus, cache invalidation, job schedulers (Phase 0), Kubernetes AI agent recovery (Slice 0.5), and cross-pod AI Agent runner routing & live stream visibility (Slice 1B) are **leaderless**. For legacy leader-gated callers, `IsLeader()` is backed by a single-holder PostgreSQL session advisory lock on the listener DSN (scoped by `ClusterName`), failing over automatically if the holder's session drops. (When `MM_CLUSTERSETTINGS_ENABLE=false`, no `ClusterInterface` is registered and `IsLeader()` returns `true` on every pod.)

| Component | Status with replicas > 1 |
|---|---|
| Cluster event bus & cache invalidation | Leaderless: every pod uses PostgreSQL `LISTEN/NOTIFY` + `clusterevents`; listener reconnects flush local caches (`InvalidateAllCachesSkipSend`). |
| Push notification server / license config sync | Leaderless: runs on every pod (idempotent; shared via DB-backed config). |
| Split feature-flag sync | Leaderless: runs on every pod with `SplitKey` set (idempotent, saves only on change). |
| Jobs schedulers and recurring cluster tasks | Leaderless: DB-coordinated (Phase 0). |
| K8s AI agent recovery & runner stale-owner reclaim | Leaderless: DB-coordinated (Slice 0.5); any pod reclaims stale runner ownership via row-locked sweep. |
| AI Agent runner command routing & live stream snapshots | Leaderless: requests hitting any pod forward encrypted runner operations, provider auth flows, and bounded live stream snapshot lookups (`GetRunStreamSnapshot`) single-hop to the owner pod holding the runner WebSocket via `ClusterInterface`, fenced by monotonic `owner_epoch` (Slice 1B). |
| Docker idle reaper | Leader-gated via PostgreSQL session advisory lock (`IsLeader()`). The Docker provisioner is single-host only; HA is Kubernetes-only. |
| `scheduledPostTask` | Leader-gated via PostgreSQL session advisory lock (`IsLeader()`). |
| `persistTransitionallyPrepackagedPlugins` | Leader-gated via PostgreSQL session advisory lock (`IsLeader()`). |
| `remotecluster` / `sharedchannel` | Leader-gated via PostgreSQL session advisory lock (`IsLeader()`). |
