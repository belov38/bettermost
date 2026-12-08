# Bettermost Full Stack on Kubernetes / k3s

Deploys:
- `https://bettermost.org` — static landing site (`/`, `/privacy`, `/terms`, `/about`)
- `https://push.bettermost.org` — stateless `bettermost-push-proxy` (APNs + FCM relay)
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
```

For native AI Agent runners on k3s, also apply `deploy/k8s/agents/` and bind `bettermost/bettermost-server` to the `bettermost-agent-provisioner` Role in `bettermost-runners`.

## Configure APNs & Firebase Credentials on Push Proxy

```sh
kubectl -n bettermost create secret generic push-proxy-credentials \
  --from-file=apns.p8=/path/to/AuthKey_XXXXXXXXXX.p8 \
  --from-file=firebase-sa.json=/path/to/firebase-service-account.json \
  --dry-run=client -o yaml | kubectl apply -f -
```

Then update `ConfigMap/push-proxy-config` with `ApplePushSettings` (`ApplePushTopic: "org.bettermost.mobile"`, `AppleAuthKeyFile: "/push-proxy/certs/apns.p8"`, `AppleAuthKeyID`, `AppleTeamID`) and `AndroidPushSettings` (`ServiceFileLocation: "/push-proxy/certs/firebase-sa.json"`), and restart:

```sh
kubectl -n bettermost rollout restart deploy/bettermost-push-proxy
```
