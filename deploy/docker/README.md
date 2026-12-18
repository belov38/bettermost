# Bettermost with Docker Compose

Single-node deployment of Bettermost Server (`ghcr.io/belov38/bettermost`) with PostgreSQL 18. The server image includes the web client and the prepackaged Calls v2 plugin (`com.mattermost.calls`), supports `linux/amd64` and `linux/arm64`, and logs to stdout only.

For multi-replica high availability, built-in S3 (`versitygw`), built-in LiveKit, or Kubernetes-isolated AI Agents, use the [Helm chart](../charts/bettermost/README.md) instead.

## Quick start

```sh
cd deploy/docker
cp .env.example .env
# Edit .env and set POSTGRES_PASSWORD and BETTERMOST_SITE_URL.
# Set BETTERMOST_IMAGE_TAG to a stable release tag or latest.
docker compose up -d
```

Open `http://localhost:8065` (or your configured `BETTERMOST_SITE_URL`). The first user account you register becomes the System Administrator.

Server configuration is stored in PostgreSQL (`MM_CONFIG`), so settings changed in the System Console persist across container recreations without managing a host `config.json`.

## Reverse proxy & WebSockets

In production, put a TLS-terminating reverse proxy (Caddy, Traefik, or nginx) in front of port `8065`, set `BETTERMOST_SITE_URL=https://chat.example.com`, and ensure:

- WebSocket upgrades (`Upgrade` / `Connection` headers) are forwarded.
- Proxy read/send timeouts are raised (e.g. `3600s`) so WebSockets stay open.
- Request body limit accommodates file uploads (e.g. `100m`).

## Optional components

- **Mobile push notifications** — Compose enables `https://push.bettermost.org` by default. The standard server falls back from `id_loaded` to generic notifications. These omit message text but can include sender and channel names. Set `BETTERMOST_SEND_PUSH=false` to disable external push, or point `BETTERMOST_PUSH_SERVER` at your own `bettermost-push-proxy` instance (see `push-proxy/Dockerfile`).
- **Email notifications** — off: new messages do not send email. Set `BETTERMOST_SEND_EMAIL=true` (and configure SMTP in the System Console) to turn them on. Compose files from before this setting existed do not set it, so an upgraded install keeps whatever its database config says until you update `docker-compose.yml`.
- **Voice & video calls (Calls v2 + LiveKit):** The Calls v2 plugin is prepackaged in the server image. Pair it with a LiveKit server using [`plugins/calls/deploy/compose/`](../../plugins/calls/deploy/compose/README.md) or LiveKit Cloud.
- **Native AI Agents (single-host Docker provisioner):** Bettermost supports a Docker provisioner (`HarnessSettings.ProvisionerMode = "docker"`) that runs per-user sandboxes from `harness-runner/Dockerfile`. See [`docs/agents-architecture.md`](../../docs/agents-architecture.md#62-docker-provisioner-provisionermode-docker) for configuration and security requirements.

## Upgrading

1. Update `BETTERMOST_IMAGE_TAG` in `.env` (or pull `:latest` / `:nightly`).
2. Compare your `docker-compose.yml` with the one in the repository and take over new environment variables.
3. Pull and recreate:

```sh
docker compose pull
docker compose up -d
```
