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

- **AI agents in chat** — Work with Codex, Claude Code, OpenCode, or Google Antigravity in direct messages and channel threads. Mention an agent, steer an active run, review tool requests, or schedule recurring work. Each user gets an [isolated workspace](docs/agents-architecture.md) in Docker or Kubernetes that can suspend when idle.
- **Messaging and calls** — Share files, play voice messages with waveforms, and interact with HTML widgets in threads. Connect the bundled Calls v2 plugin to [LiveKit](plugins/calls/deploy/compose/README.md) for voice, video, and screen sharing.
- **PostgreSQL clustering** — Server replicas coordinate over PostgreSQL 18+ with `LISTEN/NOTIFY`. The [Helm chart](deploy/charts/bettermost/README.md) supports a built-in S3 file store or external object storage.
- **Sign-in and onboarding** — Enable single sign-on with OpenID Connect, share server or team invite QR codes, or scan a single-use sign-in code from a signed-in workstation.
- **Privacy** — Diagnostics and crash reporting are off by default. You choose the push relay and which AI providers receive prompts and attachments. See the [privacy policy](https://bettermost.org/privacy).

**Added to `main` after v0.3.1** — The runner can extract text from documents, send media to compatible models, and optionally compact long conversations in the background for Codex, Claude Code, and OpenCode 1.x. Admins can configure additional agents through a local ACP Registry manifest. On Kubernetes they can [mount shared tools and skills read-only](deploy/charts/bettermost/README.md#ai-agents). These changes require matching server and runner builds.

## Quick Start

### Docker Compose (Single Node)

For a fresh install, these commands generate a database password with OpenSSL and start PostgreSQL 18 and the latest stable Bettermost server. The server includes the web client and Calls v2 plugin.

```sh
git clone --depth 1 https://github.com/belov38/bettermost.git
cd bettermost/deploy/docker
(umask 077 && set -C && printf 'POSTGRES_PASSWORD=%s\nBETTERMOST_IMAGE_TAG=latest\n' \
  "$(openssl rand -hex 24)" > .env)
docker compose up -d --pull always
```

Open [localhost:8065](http://localhost:8065) and create the first administrator account. Keep the generated `.env` for subsequent starts. To use a public domain, set `BETTERMOST_SITE_URL` and configure a [reverse proxy](deploy/docker/README.md#reverse-proxy--websockets).

Compose uses `https://push.bettermost.org` by default. Set `BETTERMOST_SEND_PUSH=false` in `.env` to disable it, or set `BETTERMOST_PUSH_SERVER` to your own relay. The default `id_loaded` setting falls back to generic notifications in this build. They omit the message body but can include sender and channel names.

Calls require a LiveKit server. AI agents require a [runner and provisioner](docs/agents-architecture.md#62-docker-provisioner-provisionermode-docker). The [Compose guide](deploy/docker/README.md) covers both.

### Kubernetes Helm Chart (Single Pod or HA)

Use an existing PostgreSQL 18+ database and a cluster with a default StorageClass. Replace the example connection string with a direct or session-pooled connection to the primary.

```sh
git clone --depth 1 https://github.com/belov38/bettermost.git
cd bettermost
kubectl create namespace chat
kubectl -n chat create secret generic bettermost-db \
  --from-literal=uri='postgres://mmuser:PASSWORD@postgres.example.internal:5432/bettermost?sslmode=require'

helm install chat deploy/charts/bettermost -n chat --wait \
  --set database.existingSecret=bettermost-db \
  --set image.tag=latest \
  --set siteUrl=http://localhost:8065
kubectl -n chat port-forward svc/chat-bettermost-server 8065:8065
```

Open [localhost:8065](http://localhost:8065) while port forwarding is active. For a public deployment, set `siteUrl` to your HTTPS URL and configure ingress. Set `server.replicas=3` to enable clustering. The built-in S3 store runs on one pod, so use [external S3 for storage HA](deploy/charts/bettermost/README.md#cloud-ha-external-s3-and-postgresql).

## Downloads & Release Channels

The [latest stable release](https://github.com/belov38/bettermost/releases/latest) includes `SHA256SUMS` and the following downloads.

- **Desktop** — Signed and notarized macOS DMG and ZIP (Apple Silicon, Intel, Universal), signed Windows MSI and ZIP (x64, ARM64), and Linux DEB, RPM, AppImage, and tar.gz (x64, ARM64).
- **Android** — Signed APK for ARM64 and ARMv7. The GitHub APK ships without push credentials. For push, build with your own [Firebase configuration](mobile/android/app/google-services.json.example), [RuStore Push](docs/RUSTORE_PUSH.md), or [Huawei Push Kit](docs/HUAWEI_PUSH_KIT.md).
- **Server and plugins** — Linux tarballs for the server and push proxy (amd64, arm64), plus the standalone Calls v2 plugin.

The [iOS workflow](.github/workflows/ios-testflight.yml) distributes builds separately through TestFlight.

The quick starts use `ghcr.io/belov38/bettermost:latest` (Linux amd64 and arm64). For production, pin a [stable release tag](https://github.com/belov38/bettermost/releases/latest) such as `v0.3.1` in Compose (`BETTERMOST_IMAGE_TAG`) or Helm (`image.tag`). The [nightly workflow](.github/workflows/nightly.yml) checks daily for a new green commit on `main` and publishes server tarballs and the `:nightly` image. See the [release guide](release/README.md) for details.

## Repository Layout

| Path | Component | Origin / Notes | License |
|---|---|---|---|
| `server/`, `webapp/`, `api/`, `e2e-tests/`, … | Server and web client | Forked from [mattermost/mattermost](https://github.com/mattermost/mattermost) | AGPL v3 (server), Apache 2.0 (webapp, config) |
| `mobile/` | iOS and Android app (React Native) | Forked from [mattermost/mattermost-mobile](https://github.com/mattermost/mattermost-mobile) | Apache 2.0 |
| `desktop/` | Desktop app (Electron) | Forked from [mattermost/desktop](https://github.com/mattermost/desktop) | Apache 2.0 |
| `push-proxy/` | Push notification proxy (APNs, FCM, RuStore, Huawei) | Forked from [mattermost/mattermost-push-proxy](https://github.com/mattermost/mattermost-push-proxy) | Apache 2.0 |
| `plugins/calls/` | Calls v2 plugin (LiveKit) | Forked from [mattermost/mattermost-plugin-calls](https://github.com/mattermost/mattermost-plugin-calls) | AGPL v3 |
| `harness-runner/` | Native AI Agent execution-plane runner | Bettermost (Node 24 / TypeScript) | AGPL v3 (with MIT notices in `harness-runner/NOTICE.txt`) |
| `deploy/` | Docker Compose, portable Helm chart, and k3s manifests | Bettermost | Apache 2.0 |
| `website/` | Static landing & legal pages (`bettermost.org`) | Bettermost | Apache 2.0 |

See [`UPSTREAM.yaml`](UPSTREAM.yaml) for the upstream commits and backports included in each component.

## Key Differences from Upstream

- **Open-source replacements** — Bettermost [registers its PostgreSQL cluster implementation](server/enterprise/cluster.go) and [enables Calls features](plugins/calls/server/enterprise/license.go) without a commercial license. OIDC sign-in and mobile QR login are also built in.
- **Telemetry defaults** — Diagnostics and crash reporting are disabled by default.
- **Cloud-native operations** — Stdout-only logging with in-memory ring buffer, prepackaged slim Calls v2 plugin in server images, and leaderless PostgreSQL `LISTEN/NOTIFY` clustering.
- **Builds and CI** — [Bettermost workflows](.github/workflows/) replace the [archived upstream workflows](.github/upstream-disabled/). The [original upstream README](README.upstream.md) is preserved.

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
- Xcode for iOS builds and the macOS desktop build.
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

See [`LICENSE.txt`](LICENSE.txt), [`NOTICE.txt`](NOTICE.txt), and any component-specific terms. Under AGPL v3, the source code of the server (including your modifications) must be made available to its network users.
