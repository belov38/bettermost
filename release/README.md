# Release builds

```
git tag -a v0.2.0 -m "Bettermost v0.2.0" <commit> && git push origin v0.2.0
make release VERSION=v0.2.0
```

`make release` (`release.sh`) checks that the tag is pushed, makes a clean worktree of it
next to this checkout (`../bettermost-v0.2.0`), builds every artifact in parallel (logs in
`release/out/logs-<version>/`), then, after a confirmation, pushes the server image, creates
the GitHub release with the commit log since the previous tag, and uploads the files with
`SHA256SUMS`. `YES=1` skips the question, `SKIP_PUBLISH=1` stops after building,
`ONLY="server android"` builds a subset. Each script also runs on its own from a checkout of
the tag (`lib.sh` refuses a tree that differs from the tag outside `release/`).

| Script | Output | Signing |
|---|---|---|
| `server.sh` | `bettermost-server-<v>-linux-{amd64,arm64}.tar.gz` (server + webapp) | — |
| `calls.sh` | `com.mattermost.calls-<upstream>+bettermost.<v>.tar.gz` (`CALLS_BASE` = upstream version) | — |
| `push-proxy.sh` | `bettermost-push-proxy-<v>-linux-{amd64,arm64}.tar.gz` | — |
| `docker.sh` | `ghcr.io/<owner>/bettermost:<v>` + `:latest`, amd64 + arm64 (needs `server.sh` output) | — |
| `desktop-mac.sh` | `.dmg` + `.zip`, x64 / arm64 / universal | Developer ID + notarization |
| `desktop-win.sh` | `.msi` + `.zip`, x64 / arm64, built on a Windows host over ssh | Azure Trusted Signing |
| `desktop-linux.sh` | `.deb`, `.rpm`, `.AppImage`, `.tar.gz`, x64 / arm64 (Docker) | — |
| `android.sh` | `bettermost-android-<v>.apk` (arm64-v8a + armeabi-v7a) | release keystore |
| `publish.sh` | uploads `release/out/<v>/*` + `SHA256SUMS` to the GitHub release | — |

## Machine setup

Signing settings live in `release/local.env` (gitignored); start from `local.env.example`.

- **macOS** (`MAC_SIGN_IDENTITY`, `MAC_NOTARY_PROFILE`): a Developer ID Application identity
  in the keychain and a profile from `xcrun notarytool store-credentials`. Run from a GUI
  login session: over plain ssh `codesign` cannot reach the private key.
- **Windows** (`WIN_HOST`, `WIN_DIR`, `WIN_SIGN_KIT`, `WIN_SIGN_PUBLISHER`): an ssh-reachable
  Windows machine with git, Visual Studio Build Tools (C++ with ATL and ARM64 tools), the
  Windows SDK `signtool`, and an Azure Trusted Signing kit folder: `azure-cli\` (logged in),
  `dotnet\`, `artifact-signing\bin\x64\Azure.CodeSigning.Dlib.dll` and the dlib's
  `metadata.json`. The host fetches the tag from GitHub, so it must be pushed.
- **Android** (`ANDROID_KEYSTORE`, `ANDROID_KEYSTORE_PASS_FILE`, `ANDROID_KEY_ALIAS`): the
  release keystore. Back it up: without it existing installs cannot be updated. No Firebase
  config is shipped, so push notifications do not work in these builds.
- **Docker**: `docker login ghcr.io` with a token that has `write:packages`. A new package is
  private until its visibility is changed on GitHub.
