# Bettermost Helm chart

Runs Bettermost on any standard Kubernetes distribution (EKS, GKE, AKS, kubeadm, OpenShift, k3s, kind). The chart picks no cloud, domain, StorageClass or IngressClass for you; each is a value.

What it deploys:

- **Server pods** (`Deployment`, `RollingUpdate` with `maxUnavailable: 0`) that hold no state: uploaded files live in S3, plugins are re-synced from S3 into `emptyDir` volumes on start, and logs go to stdout. No server pod mounts a PersistentVolumeClaim, so scaling from 1 to N replicas needs no migration and no `Recreate` rollout.
- **A built-in S3 file store** (on by default): one [versitygw](https://github.com/versity/versitygw) pod (Apache-2.0, `posix` backend) on one `ReadWriteOnce` volume. It serves the S3 API inside the cluster and stores each object as an ordinary file under `/data/<bucket>/`, so a backup is a copy of a directory.
- Optional `PodDisruptionBudget`, `HorizontalPodAutoscaler`, `Ingress`, and AI Agents RBAC.

The chart does not run PostgreSQL. Use any PostgreSQL 18 or later (RDS, Aurora, Cloud SQL, Azure Flexible Server, CloudNativePG, Zalando, Bitnami, self-hosted).

## Quickstart: one pod

```sh
kubectl create namespace chat
kubectl -n chat create secret generic bettermost-db \
  --from-literal=uri='postgres://mmuser:PASSWORD@postgres.example.internal:5432/bettermost?sslmode=require'

helm install chat oci://ghcr.io/belov38/charts/bettermost -n chat \
  --set database.existingSecret=bettermost-db \
  --set siteUrl=https://chat.example.com
```

Every release publishes the chart with the same version (chart `X.Y.Z` is release `vX.Y.Z`; nightlies are prereleases such as `0.3.3-nightly.20261216.11`, picked only with `--version`). Its server and runner images default to that release, so `helm upgrade --version <next>` moves both: the server pods roll at once, and each agent runner switches to the new image the next time it starts (a wake after idle suspend). Upgrade with `--reset-then-reuse-values` (Helm 3.14+), not `--reuse-values`: the latter keeps the previous chart's defaults, so an install from an older chart would keep its old runner image. Installs that followed the earlier quickstart set `image.tag=latest`; add `--set image.tag=` once so the server and runner follow the chart version. The chart is also attached to each GitHub release. Installing from a git checkout (`deploy/charts/bettermost`) uses the `:latest` images instead.

The DSN in the Secret is used for both the data (`MM_SQLSETTINGS_DATASOURCE`) and the configuration (`MM_CONFIG`), so settings saved in the System Console are stored in PostgreSQL. A CloudNativePG `<cluster>-app` Secret works as-is (`database.key: uri`).

The first account created becomes the system admin. Without an Ingress, reach the server with `kubectl -n chat port-forward svc/chat-bettermost-server 8065:8065`.

## Several replicas on the built-in S3

```sh
# Stay on the installed chart version; without --version Helm takes the newest release.
version=$(helm get metadata chat -n chat -o json | jq -r .version)
helm upgrade chat oci://ghcr.io/belov38/charts/bettermost -n chat --version "$version" \
  --reset-then-reuse-values --set server.replicas=3
```

With more than one replica (or with the HPA on) the chart:

- turns on PostgreSQL-only clustering (`MM_CLUSTERSETTINGS_ENABLE=true`, `MM_CLUSTERSETTINGS_CLUSTERNAME` = release name): WebSocket events, cache invalidation and config reloads reach every pod over `LISTEN/NOTIFY`, with no Redis or gossip ports;
- renders a `PodDisruptionBudget` (`minAvailable: 1`);
- spreads pods across nodes and zones with *soft* rules (`ScheduleAnyway`, `preferredDuringScheduling…`), so a single-node cluster still runs every replica.

Each pod gets a unique node ID from its pod name (`POD_NAME`).

The built-in versitygw is still one pod on one volume: uploads and downloads pause while it restarts or moves to another node. That is fine for a small team. For storage that survives losing a node, use an external S3 service.

## Cloud HA: external S3 and PostgreSQL

```yaml
# values-prod.yaml
siteUrl: https://chat.example.com
server:
  replicas: 3
database:
  existingSecret: bettermost-db          # direct or session-mode PostgreSQL DSN to the primary
cluster:
  listenerDataSource:
    existingSecret: bettermost-db-direct # optional separate direct session-mode DSN for LISTEN/NOTIFY
localS3:
  enabled: false
s3:
  endpoint: s3.amazonaws.com             # or <account>.r2.cloudflarestorage.com, storage.googleapis.com, a Garage/MinIO host
  bucket: my-bettermost-files
  region: eu-west-1
  existingSecret: bettermost-s3          # keys accessKeyId / secretAccessKey (required for GCS HMAC; omit only for AWS IRSA)
ingress:
  enabled: true
  className: nginx
  host: chat.example.com
  tls:
    secretName: chat-example-com-tls
  annotations:
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-body-size: "100m"
```

Startup configuration loading, schema migrations, and clustering (`LISTEN/NOTIFY` and advisory locks) use PostgreSQL session-level advisory locks, which transaction-mode pooling breaks. Point `database.existingSecret` at a direct or session-mode primary DSN (do not run `database.existingSecret` through PgBouncer in transaction mode). If you want `pgcluster` `LISTEN/NOTIFY` on a dedicated direct DSN separate from `database.existingSecret`, set `cluster.listenerDataSource`.

WebSockets stay open for hours. Raise your ingress controller's or load balancer's idle timeouts: the annotations above are for ingress-nginx; AWS ALB uses `alb.ingress.kubernetes.io/load-balancer-attributes: idle_timeout.timeout_seconds=3600`.

## Rollouts and draining

On `SIGTERM` the readiness probe (`/api/v4/system/ping?readiness=true`) returns `503 DRAINING`, so the pod leaves the Service; the listener keeps serving for `server.drainDelaySeconds` (5), then in-flight requests get `server.gracefulShutdownTimeoutSeconds` (25). Client and runner WebSockets close with `1001` and reconnect to another pod. The liveness probe (`/api/v4/system/ping`) stays `200` while draining. Keep `server.terminationGracePeriodSeconds` (45) at least the sum of both plus ~15 s.

## AI Agents

```yaml
agents:
  enabled: true
  runnersNamespace: bettermost-runners   # create it first: deploy/k8s/agents/00-namespace.yaml (or agents.createNamespace=true)
```

This sets the server's `HarnessSettings` for the Kubernetes provisioner and creates, in the runners namespace, a `Role` and `RoleBinding` for the server's ServiceAccount (the same least-privilege verbs as `deploy/k8s/agents/01-rbac.yaml`) and a baseline `NetworkPolicy` (aligned with `deploy/k8s/agents/02-networkpolicy.yaml`: deny ingress; allow DNS, public HTTPS/WSS excluding private/metadata CIDRs, and this release's server pods). By default `K8sProvisioner` derives `wss://<siteUrl>/api/v4/harness/runner/ws` from your `https://` `siteUrl` (plaintext non-loopback `ws://` is refused by the provisioner); set `agents.runnerWsEndpointUrl` to override with another `wss://` endpoint. A runner may connect to any server pod: requests reaching other pods are forwarded to the pod that holds its WebSocket.

To distribute shared read-only skills, non-secret harness configs (`ConfigMap`), or larger CLI binaries/datasets (`ReadOnlyMany`/`ReadWriteMany` PVC) into every runner pod without rebuilding the runner image, use `agents.extraConfigMaps`, `agents.extraReadOnlyMounts`, and `agents.extraPath`:

```yaml
agents:
  enabled: true
  extraConfigMaps:
    bettermost-shared-skills:
      data:
        skill.md: |
          # Company Tools
  extraReadOnlyMounts:
    - name: shared-skills
      source: configMap
      configMapName: bettermost-shared-skills
      mountPath: /etc/codex/skills/company-tools
      items:
        - key: skill.md
          path: SKILL.md
    - name: shared-tools
      source: pvc
      claimName: bettermost-shared-tools
      mountPath: /opt/shared
  extraPath: /opt/shared/bin
```

To give every runner the same non-secret settings and ask each user for their own credentials (for example, a company CLI that connects to internal servers with per-user logins), use `agents.sharedEnv` and `agents.secretTemplates`:

```yaml
agents:
  enabled: true
  sharedEnv:
    TOOL_SERVER_A_URL: tcp://server-a.internal/base
  secretTemplates:
    - Group: Server A
      Key: TOOL_SERVER_A_USER
      Label: Login
      Required: true
    - Group: Server A
      Key: TOOL_SERVER_A_PASSWORD
      Label: Password
      Sensitive: true
      Required: true
```

Shared env keys cannot be overridden by user secrets. Template values live in each user's own workspace secrets; runners get the template list without values in `BETTERMOST_SECRET_TEMPLATES`, and pass shared and template keys to agent processes. Values set here lock the matching System Console fields. Both settings apply to managed (Docker or Kubernetes) runners only.

The baseline `agents.networkPolicy` blocks runner egress to private ranges (RFC1918, CGNAT, link-local). If the servers in `sharedEnv` are internal, add a NetworkPolicy in `agents.runnersNamespace` that allows egress from runner pods to them, or set `agents.networkPolicy.enabled: false`. Disabling it also drops the baseline isolation: runners then accept ingress and can reach cloud metadata endpoints and every private address, so prefer the extra egress rule.

Every extra mount is enforced `readOnly: true` and resolved inside `agents.runnersNamespace` without granting the server extra RBAC permissions. Suspended runner StatefulSets pick up mount or `extraPath` changes on next wake; running pods can be rolled immediately via `POST /api/v4/harness/environment/wake?hard_recreate=true`.

## Built-in S3 notes

- **Credentials** are generated on first install into the `<release>-bettermost-s3` Secret and reused on upgrade. GitOps tools that render without cluster access (Argo CD) would regenerate them on every sync: create the Secret yourself (keys `accessKeyId`, `secretAccessKey`) and set `localS3.existingSecret`.
- **Uninstall keeps** the versitygw PVC and its credentials Secret (`helm.sh/resource-policy: keep`). Delete them by hand to drop the files.
- **Filesystem:** versitygw stores object metadata in extended attributes. On a filesystem without xattr support add `localS3.posixArgs: ["--nometa"]`.
- **OpenShift:** the `restricted` SCC assigns its own UID; set `server.podSecurityContext: null`, `localS3.podSecurityContext: null`, `calls.livekit.podSecurityContext: null`, and `calls.livekit.redis.podSecurityContext: null` (Helm merges `{}` with defaults instead of removing them).
- **Moving to external S3 later:** run an initial sync (`rclone sync` from the versitygw Service to the new bucket), pause writes briefly (e.g. scale `server.replicas=0` or enable maintenance mode), run a final sync so no in-flight uploads are missed, then `helm upgrade --set localS3.enabled=false` with the `s3.*` values and resume replicas.

## Calls (LiveKit)

Bettermost server images ship the slim `com.mattermost.calls` v2 plugin prepackaged. Enable `calls.enabled=true` to wire Calls end-to-end without manual plugin uploads:

- **Built-in LiveKit (`calls.livekit.mode: builtin`, default):** deploys `livekit/livekit-server` inside the release, auto-generates and preserves the API key/secret Secret (`helm.sh/resource-policy: keep`), routes Calls admin API traffic over the internal LiveKit Service, and delivers LiveKit webhooks directly to the internal Bettermost Server Service.
  - With `calls.livekit.replicas: 1`, no Redis is needed.
  - With `calls.livekit.replicas: 2+`, a built-in ephemeral Redis is deployed automatically for distributed room routing (set `calls.livekit.redis.externalAddress` for managed Redis HA).
  - Built-in LiveKit requires `hostNetwork: true` (at most one pod per node; open `7882/udp` and `7881/tcp` on node firewalls) and signaling goes through `calls.livekit.ingress`. On LAN/NAT clusters without public node IPs, set `calls.livekit.rtc.useExternalIp: false`.
  - **GitOps (Argo CD / Flux):** like `localS3`, renderers without cluster access cannot `lookup` the generated LiveKit Secret and would regenerate `apiSecret` on every render. Pre-create the Secret (keys `apiKey`, `apiSecret`, with `apiSecret` >= 32 characters) and set `calls.livekit.existingSecret`.
- **External LiveKit (`calls.livekit.mode: external`):** connects Bettermost Calls to an existing LiveKit deployment (for example a dedicated VPS with a public IP via `plugins/calls/deploy/compose/` or LiveKit Cloud). Provide `calls.livekit.publicUrl` and `calls.livekit.existingSecret` (keys `apiKey`, `apiSecret`). In external mode the chart renders no LiveKit config: configure your external LiveKit server to send webhooks to `https://<your-bettermost-host>/plugins/com.mattermost.calls/livekit-webhook` with `webhook.api_key` matching the `apiKey` in `calls.livekit.existingSecret`.

See `ci/calls-builtin-ha-values.yaml` and `ci/calls-external-values.yaml` for complete examples.

## Plugins

Server pods mount `emptyDir` for `/mattermost/plugins` and `/mattermost/client/plugins`. Plugins uploaded via System Console or `mmctl` (enable `plugins.enableUploads: true`) are persisted in the S3 file store (`plugins/`) and synced automatically across all replicas via `pgcluster`.

## Testing the chart

`deploy/charts/bettermost/tests/verify.sh` lints and renders the chart with each file in `ci/` and checks the properties above (no server PVC, soft spreading, PDB and clustering on with replicas, required values fail early). It needs `helm`, and validates against the Kubernetes schemas when `kubeconform` is installed.
