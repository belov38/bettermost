<p align="center">
  <a href="https://bettermost.org">
    <img src="branding/store/google-play-feature-1024x500.png" alt="Bettermost — Team chat, calls and AI agents" width="840">
  </a>
</p>

<h1 align="center">Bettermost</h1>

<p align="center">
  Open-source, self-hosted team messaging with LiveKit Calls v2, voice messages, native isolated AI agents, OIDC SSO, and PostgreSQL-only HA.
</p>

<p align="center">
  <a href="https://github.com/belov38/bettermost/releases/latest"><img src="https://img.shields.io/github/v/release/belov38/bettermost?style=flat-square&color=2EF2C5&labelColor=1E1B4B" alt="Latest release"></a>
  <a href="https://github.com/belov38/bettermost/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/belov38/bettermost/ci.yml?branch=main&style=flat-square&label=CI&labelColor=1E1B4B" alt="CI status"></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%2F%20Apache--2.0-BAABFF?style=flat-square&labelColor=1E1B4B" alt="License"></a>
  <a href="https://bettermost.org"><img src="https://img.shields.io/badge/website-bettermost.org-2EF2C5?style=flat-square&labelColor=1E1B4B" alt="Website"></a>
</p>

---

Bettermost is an independent, 100% open-source fork of [Mattermost](https://github.com/mattermost/mattermost) maintained as a unified monorepo with commercial license gates and Source Available enterprise code removed. Security and bug fixes from upstream and community forks are tracked and selectively ported via [`UPSTREAM.yaml`](UPSTREAM.yaml) and [`FORKS.yaml`](FORKS.yaml).

> Bettermost is an independent project. It is not affiliated with or endorsed by Mattermost, Inc. "Mattermost" is a trademark of Mattermost, Inc.

## Highlights

- **Native AI Agents (`harness-runner/`):** Run **Codex**, **Claude Code**, **OpenCode**, and **Google Antigravity** directly inside DMs, `@mention` channel threads, and scheduled jobs. Each user gets an isolated Kubernetes `StatefulSet` (with optional `gVisor` / Kata) or Docker container with automatic `0 ↔ 1` idle suspend and leaderless cross-pod routing. See [`docs/agents-architecture.md`](docs/agents-architecture.md).
- **Messaging, Voice Messages & Calls v2:** Real-time channels, threads, messenger-style voice messages with waveform playback, interactive HTML widgets, and prepackaged Calls v2 (voice, video, screen sharing) powered by LiveKit.
- **Leaderless PostgreSQL-Only HA:** Stateless server pods with stdout-only logging and multi-replica clustering over PostgreSQL 18 `LISTEN/NOTIFY` — no Redis or gossip ports required.
- **Portable Deployment:** Ready-to-run [Docker Compose](deploy/docker/README.md) for single-node setups and a cloud-agnostic [Kubernetes Helm chart](deploy/charts/bettermost/README.md) with built-in `versitygw` S3 (or AWS S3 / R2 / GCS) and built-in or external LiveKit.
- **Built-In OIDC SSO & QR Onboarding:** OpenID Connect SSO (Keycloak, Google, Microsoft Entra ID, GitLab), reusable server & team invite QR codes, and workstation-to-mobile QR sign-in with an in-app QR scanner — with no commercial license gates.
- **Privacy First:** Zero default telemetry, crash reporting, or external update pings. Optional mobile push notifications via `https://push.bettermost.org` in ID-Only (`id_loaded`) mode — or self-host `push-proxy/` (APNs, FCM, opt-in RuStore Push & Huawei Push Kit).

## Quick Start

### Docker Compose (Single Node)

Runs `ghcr.io/belov38/bettermost` (server, web client, and prepackaged Calls v2 plugin; `linux/amd64` + `linux/arm64`) alongside PostgreSQL 18:

```sh
git clone --depth 1 https://github.com/belov38/bettermost.git
cd bettermost/deploy/docker
cp .env.example .env   # set POSTGRES_PASSWORD and BETTERMOST_SITE_URL
docker compose up -d
```

See [`deploy/docker/README.md`](deploy/docker/README.md) for reverse proxy settings, push relay configuration, LiveKit Calls, and single-host Docker AI Agents.

### Kubernetes Helm Chart (Single Pod or HA)

Deploy stateless server pods against any PostgreSQL 18+ database with a built-in `versitygw` S3 file store (or external S3) and optional built-in/external LiveKit & AI Agents:

```sh
kubectl create namespace chat
kubectl -n chat create secret generic bettermost-db \
  --from-literal=uri='postgres://mmuser:PASSWORD@postgres.example.internal:5432/bettermost?sslmode=require'

helm install chat deploy/charts/bettermost -n chat \
  --set database.existingSecret=bettermost-db \
  --set siteUrl=https://chat.example.com
```

Scale to multi-replica PostgreSQL-only HA with `--set server.replicas=3`. Full documentation and HA examples are in [`deploy/charts/bettermost/README.md`](deploy/charts/bettermost/README.md).

## Downloads & Release Channels

Signed installers, mobile builds, Linux tarballs, and `SHA256SUMS` are published on [GitHub Releases](https://github.com/belov38/bettermost/releases):

- **Server container images (GHCR, `linux/amd64` & `linux/arm64`):**
  - Stable: `ghcr.io/belov38/bettermost:v0.3.0` / `ghcr.io/belov38/bettermost:latest`
  - Nightly (daily green `main` build): `ghcr.io/belov38/bettermost:nightly`
- **Desktop:** macOS (`.dmg`, `.zip` — Apple Silicon, Intel, Universal; Developer ID signed & notarized), Windows (`.msi`, `.zip` — x64, ARM64; Authenticode signed), Linux (`.deb`, `.rpm`, `.AppImage`, `.tar.gz` — x64, ARM64).
- **Mobile:** Signed Android APK on GitHub Releases (plus RuStore alpha builds) and automated iOS TestFlight builds.
- **Binaries:** `bettermost-server`, `bettermost-push-proxy`, and standalone `com.mattermost.calls` tarballs.

See [`release/README.md`](release/README.md) for details on the nightly and stable release pipelines.

## Repository Layout

| Path | Component | Origin / Notes | License |
|---|---|---|---|
| `server/`, `webapp/`, `api/`, `e2e-tests/`, … | Server and web client | Forked from [mattermost/mattermost](https://github.com/mattermost/mattermost) (post-v12.1.1) | AGPL v3 (server), Apache 2.0 (webapp, config) |
| `mobile/` | iOS and Android app (React Native) | Forked from [mattermost/mattermost-mobile](https://github.com/mattermost/mattermost-mobile) (post-v2.46.2) | Apache 2.0 |
| `desktop/` | Desktop app (Electron) | Forked from [mattermost/desktop](https://github.com/mattermost/desktop) (post-v6.4.0) | Apache 2.0 |
| `push-proxy/` | Push notification proxy (APNs, FCM, RuStore, Huawei) | Forked from [mattermost/mattermost-push-proxy](https://github.com/mattermost/mattermost-push-proxy) (v6.6.0) | Apache 2.0 |
| `plugins/calls/` | Calls v2 plugin (LiveKit) | Forked from [mattermost/mattermost-plugin-calls](https://github.com/mattermost/mattermost-plugin-calls) (post-v2.0.16) | AGPL v3 |
| `harness-runner/` | Native AI Agent execution-plane runner | Bettermost (Node 24 / TypeScript) | AGPL v3 (with MIT notices in `harness-runner/NOTICE.txt`) |
| `deploy/` | Docker Compose, portable Helm chart, and k3s manifests | Bettermost | Apache 2.0 |
| `website/` | Static landing & legal pages (`bettermost.org`) | Bettermost | Apache 2.0 |

Each component keeps its original `LICENSE.txt` and `NOTICE.txt`.

## Key Differences from Upstream

- **No Source Available code:** `server/enterprise/` is reduced to an empty AGPL package, and `plugins/calls/server/enterprise/` is replaced by Bettermost's own AGPL license checker enabling all Calls features.
- **No commercial feature gates:** Built-in OIDC SSO, mobile QR login, PostgreSQL-only HA clustering, and Calls v2 work out of the box without enterprise licenses.
- **Zero default telemetry:** Diagnostics, Sentry/Rudder analytics, update pings, and Mattermost Cloud URLs are disabled by default across server, webapp, desktop, and mobile.
- **Cloud-native operations:** Stdout-only logging with in-memory ring buffer, prepackaged slim Calls v2 plugin in server images, and leaderless PostgreSQL `LISTEN/NOTIFY` clustering.
- **No bundled Firebase config:** `mobile/android/app/google-services.json` is omitted; create your own Firebase project (see `google-services.json.example`) or use opt-in [RuStore Push](docs/RUSTORE_PUSH.md) / [Huawei Push Kit](docs/HUAWEI_PUSH_KIT.md).
- **Current toolchains & disabled upstream CI:** Includes Xcode 27 / macOS build fixes (`mobile/scripts/ratex-dynamic-ios.sh`), Bettermost GitHub Actions in `.github/workflows/`, and upstream workflows archived in `.github/upstream-disabled/`. The original upstream README is preserved at [`README.upstream.md`](README.upstream.md).

## Development

### Prerequisites

- [mise](https://mise.jdx.dev): every component pins its toolchain in a `mise.toml`:

  | Component | Go | Node | Other |
  |---|---|---|---|
  | `server/` | 1.27.4 | — | `TZ=UTC` |
  | `webapp/`, `harness-runner/` (root `mise.toml`) | — | 24.11.1 | — |
  | `mobile/` | — | 24.15.0 | Ruby 3.2.11 (CocoaPods), Java 17 (Temurin), `ANDROID_HOME` |
  | `desktop/` | — | 24.16.0 | — |
  | `plugins/calls/` | 1.27.4 | 24.18.1 | `TZ=UTC` |
  | `push-proxy/` | 1.27.4 | — | — |

  Go is uniform everywhere. Node versions differ intentionally to match each component's Electron / React Native / ICU test expectations.
- Docker, for server tests (Postgres, MinIO, Redis, …).
- Xcode, for iOS builds only.
- Android SDK, for Android builds only: `brew install --cask android-commandlinetools`, then `make setup-android` installs SDK packages into `~/Library/Android/sdk` (Java comes from `mise`).

### Commands

```sh
make setup              # toolchains + dependencies for every component
make test               # every test suite
make test-server        # one suite: server, webapp, mobile, desktop, calls, push-proxy, harness-runner
make test-server-quick  # server packages that need no database
make build              # server, webapp, desktop (unsigned .app), calls, push-proxy, harness-runner
make build-ios-sim      # iOS simulator build (arm64, ad-hoc signed)
make build-android      # Android debug APK (arm64)
```

### Server Tests

`make test-server` starts dependencies with Docker Compose and runs the full Go suite (CI splits it into parallel shards in `.github/workflows/ci.yml`).

If host port `5432` is already taken, map Postgres elsewhere in `server/docker-compose.override.yaml` (gitignored):

```yaml
services:
  postgres:
    ports: !override
      - "5442:5432"
```

and point the tests at it:

```sh
export TEST_DATABASE_POSTGRESQL_DSN="postgres://mmuser:mostest_password@localhost:5442/mattermost_test?sslmode=disable&connect_timeout=10"
export MM_SQLSETTINGS_DATASOURCE="$TEST_DATABASE_POSTGRESQL_DSN&binary_parameters=yes"
```

### CI

`.github/workflows/ci.yml` uses path filtering to run only the jobs for changed components; a manual `workflow_dispatch` run executes every suite.

## Pulling Fixes from Upstream

Upstream sync watermarks, cherry-picked/adapted PRs, and skipped PRs are tracked in [`UPSTREAM.yaml`](UPSTREAM.yaml) (and community forks in [`FORKS.yaml`](FORKS.yaml)). Run `python3 tools/check-upstream.py` or `python3 tools/check-forks.py` to check for new commits and security advisories.

```sh
git remote add mm https://github.com/mattermost/mattermost.git
git fetch mm <tag>
git cherry-pick <sha>   # paths match for server/ and webapp/
```

For `mobile/`, `desktop/`, `push-proxy/`, and `plugins/calls/`, apply the upstream commit with a path prefix:

```sh
git -C /path/to/upstream-clone format-patch -1 <sha> --stdout | git am --directory=mobile
```

Update [`UPSTREAM.yaml`](UPSTREAM.yaml) and include `Upstream: <owner>/<repo>#<number>` and `Upstream-Status: cherry-picked|adapted` trailers in the commit message.

## Documentation & Community

- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Changelog & Releases](CHANGELOG.md)
- [AI Agents Architecture](docs/agents-architecture.md)
- [Brand Identity Guide](branding/BRAND_GUIDE.md)

## License

Bettermost keeps the upstream open-source licenses: see [`LICENSE.txt`](LICENSE.txt), [`NOTICE.txt`](NOTICE.txt), and the license file in each component directory. Under AGPL v3, the source code of the server (including your modifications) must be made available to its network users.
