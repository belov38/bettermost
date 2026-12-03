# Bettermost

Bettermost is a fork of [Mattermost](https://github.com/mattermost/mattermost) with built-in AI agent features: voice messages, calls to bots, and an AI assistant inside chats.

It is a one-time fork and is **not** kept in sync with upstream. Security fixes from upstream are cherry-picked by hand.

> Bettermost is an independent project. It is not affiliated with or endorsed by Mattermost, Inc. "Mattermost" is a trademark of Mattermost, Inc.

## Repository layout

| Path | Component | Imported from | Version | License |
|---|---|---|---|---|
| `server/`, `webapp/`, `api/`, `e2e-tests/`, … | Server and web client | [mattermost/mattermost](https://github.com/mattermost/mattermost) | `master` (`290188c9`, post-v12.1.1) | AGPL v3 (server), Apache 2.0 (webapp, config) |
| `mobile/` | iOS and Android app (React Native) | [mattermost/mattermost-mobile](https://github.com/mattermost/mattermost-mobile) | `main` (`bd64276`, post-v2.46.2) | Apache 2.0 |
| `desktop/` | Desktop app (Electron) | [mattermost/desktop](https://github.com/mattermost/desktop) | `master` (`38053597`, post-v6.4.0) | Apache 2.0 |
| `push-proxy/` | Push notification proxy (APNs, FCM) | [mattermost/mattermost-push-proxy](https://github.com/mattermost/mattermost-push-proxy) | v6.6.0 (`20f2a04`) | Apache 2.0 |
| `plugins/calls/` | Calls plugin (v2, LiveKit) | [mattermost/mattermost-plugin-calls](https://github.com/mattermost/mattermost-plugin-calls) | `v2` (`08497bd`, post-v2.0.16) | AGPL v3 |

Each component keeps its original `LICENSE.txt` and `NOTICE.txt`.

## Differences from upstream at import

- **No Source Available code.** Code under the Mattermost Source Available License is not redistributed:
  - `server/enterprise/` is reduced to an empty AGPL package;
  - `plugins/calls/server/enterprise/` is replaced by Bettermost's own AGPL license checker, which enables all Calls features.
- **Builds with current toolchains.** Test fixes for macOS (`/var` symlink) and the Calls license checker. Xcode 27 fixes: minimum iOS 15 for pods, libc++ for the extensions, and ratex's Rust library linked as a dynamic framework (`mobile/scripts/ratex-dynamic-ios.sh`) because the app otherwise exceeds compact unwind's three personality routines.
- **Upstream CI is disabled.** Upstream GitHub Actions workflows, `dependabot.yml` and `CODEOWNERS` are parked in `.github/upstream-disabled/` because they depend on Mattermost's infrastructure.
- **No Firebase config.** Mattermost's `mobile/android/app/google-services.json` is removed. Create your own Firebase project and put its config there; see `google-services.json.example` for the format.
- **Upstream README.** The original README is kept as `README.upstream.md`.

## Development

### Prerequisites

- [mise](https://mise.jdx.dev): every component pins its own toolchain in a `mise.toml`:

  | Component | Go | Node | Other |
  |---|---|---|---|
  | `server/` | 1.27.4 | — | `TZ=UTC` |
  | `webapp/` (root `mise.toml`) | — | 24.11.1 | — |
  | `mobile/` | — | 24.15.0 | Ruby 3.2.11 (CocoaPods), Java 17 (Temurin), `ANDROID_HOME` |
  | `desktop/` | — | 24.16.0 | — |
  | `plugins/calls/` | 1.27.4 | 24.18.1 | `TZ=UTC` |
  | `push-proxy/` | 1.27.4 | — | — |

  Go is the same everywhere. Node versions differ on purpose: each is the version its upstream CI uses (Electron and React Native constrain desktop and mobile, and ICU data in Node affects mobile date snapshots).
- Docker, for server tests (Postgres, MinIO, Redis, ...).
- Xcode, for iOS builds only.
- Android SDK, for Android builds only: `brew install --cask android-commandlinetools`, then `make setup-android` installs the SDK packages into `~/Library/Android/sdk` (Java comes from mise).

### Commands

```sh
make setup            # toolchains + dependencies for every component
make test             # every test suite
make test-server      # one suite: server, webapp, mobile, desktop, calls, push-proxy
make test-server-quick  # server packages that need no database
make build            # server, webapp, desktop (unsigned .app), calls, push-proxy
make build-ios-sim    # iOS simulator build (arm64, ad-hoc signed)
make build-android    # Android debug APK (arm64)
```

### Server tests

`make test-server` starts dependencies with Docker Compose and runs the whole suite (about 90 minutes on a 14-core laptop; `channels/api4` alone is the bulk). CI splits it into 4 shards.

If host port 5432 is already taken, map Postgres elsewhere in `server/docker-compose.override.yaml` (gitignored):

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

`.github/workflows/ci.yml` runs only the jobs whose component changed; a manual run (`workflow_dispatch`) runs everything.

## Pulling a fix from upstream

Upstream sync watermarks, cherry-picked/adapted PRs, and skipped PRs are tracked in [UPSTREAM.yaml](UPSTREAM.yaml). Run `python3 tools/check-upstream.py` to check for new upstream commits, security advisories, or updates to tracked PRs.

```sh
git remote add mm https://github.com/mattermost/mattermost.git
git fetch mm <tag>
git cherry-pick <sha>   # paths match for server/ and webapp/
```

For `mobile/`, `desktop/`, `push-proxy/` and `plugins/calls/`, apply the upstream commit with a path prefix:

```sh
git -C /path/to/upstream-clone format-patch -1 <sha> --stdout | git am --directory=mobile
```

Update [UPSTREAM.yaml](UPSTREAM.yaml) and add `Upstream: <owner>/<repo>#<number>` and `Upstream-Status: cherry-picked|adapted` trailers to the commit message.

## License

Bettermost keeps the upstream licenses: see [LICENSE.txt](LICENSE.txt) and the license file in each component directory. Under AGPL v3, the source code of the server, including your modifications, must be made available to its network users.
