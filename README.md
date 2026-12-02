# Bettermost

Bettermost is a fork of [Mattermost](https://github.com/mattermost/mattermost) with built-in AI agent features: voice messages, calls to bots, and an AI assistant inside chats.

It is a one-time fork and is **not** kept in sync with upstream. Security fixes from upstream are cherry-picked by hand.

> Bettermost is an independent project. It is not affiliated with or endorsed by Mattermost, Inc. "Mattermost" is a trademark of Mattermost, Inc.

## Repository layout

| Path | Component | Imported from | Version | License |
|---|---|---|---|---|
| `server/`, `webapp/`, `api/`, `e2e-tests/`, … | Server and web client | [mattermost/mattermost](https://github.com/mattermost/mattermost) | v12.1.1 (`e3b9a7f`) | AGPL v3 (server), Apache 2.0 (webapp, config) |
| `mobile/` | iOS and Android app (React Native) | [mattermost/mattermost-mobile](https://github.com/mattermost/mattermost-mobile) | v2.46.2 (`abc2c16`) | Apache 2.0 |
| `desktop/` | Desktop app (Electron) | [mattermost/desktop](https://github.com/mattermost/desktop) | v6.4.0 (`8bc5c9c`) | Apache 2.0 |
| `push-proxy/` | Push notification proxy (APNs, FCM) | [mattermost/mattermost-push-proxy](https://github.com/mattermost/mattermost-push-proxy) | v6.6.0 (`20f2a04`) | Apache 2.0 |
| `plugins/calls/` | Calls plugin (v2, LiveKit) | [mattermost/mattermost-plugin-calls](https://github.com/mattermost/mattermost-plugin-calls) | v2.0.16 (`1b2337f`) | AGPL v3 |

Each component keeps its original `LICENSE.txt` and `NOTICE.txt`.

## Differences from upstream at import

- **No Source Available code.** Code under the Mattermost Source Available License is not redistributed:
  - `server/enterprise/` is reduced to an empty AGPL package;
  - `plugins/calls/server/enterprise/` is replaced by Bettermost's own AGPL license checker, which enables all Calls features.
- **Upstream CI is disabled.** Upstream GitHub Actions workflows, `dependabot.yml` and `CODEOWNERS` are parked in `.github/upstream-disabled/` because they depend on Mattermost's infrastructure.
- **No Firebase config.** Mattermost's `mobile/android/app/google-services.json` is removed. Create your own Firebase project and put its config there; see `google-services.json.example` for the format.
- **Upstream README.** The original README is kept as `README.upstream.md`.

## Building

```sh
# server (once: generates server/go.work)
cd server && make setup-go-work && go build ./cmd/mattermost

# calls plugin
cd plugins/calls && go work init . ./server/public ./build && make apply && go build ./server/...
```

See each component's own README for full build instructions.

## Pulling a fix from upstream

```sh
git remote add mm https://github.com/mattermost/mattermost.git
git fetch mm <tag>
git cherry-pick <sha>   # paths match for server/ and webapp/
```

For `mobile/`, `desktop/`, `push-proxy/` and `plugins/calls/`, apply the upstream commit with a path prefix:

```sh
git -C /path/to/upstream-clone format-patch -1 <sha> --stdout | git am --directory=mobile
```

## License

Bettermost keeps the upstream licenses: see [LICENSE.txt](LICENSE.txt) and the license file in each component directory. Under AGPL v3, the source code of the server, including your modifications, must be made available to its network users.
