# Release builds

## Channels

- **nightly** — `.github/workflows/nightly.yml`, daily at 02:17 UTC or on demand (run it from `main`; other refs are refused). Takes the newest
  commit on `main` with a green `CI Gate`; if it has no nightly yet, tags it
  `vX.Y.Z-nightly.YYYYMMDD.<run>` (next patch after the last stable tag), builds every
  artifact a stable release has (same `build-release-artifacts.yml`: server, Calls, push-proxy,
  signed desktop and Android), pushes `ghcr.io/<owner>/bettermost:<tag>` and `:nightly` (plus the runner, push-proxy and
  website images, see [Component images](#component-images)), and
  publishes a GitHub prerelease. Nightlies are not uploaded to RuStore. Keeps the 10 newest. Pause: `gh variable set PAUSE_NIGHTLY -b true`.
- **iOS TestFlight** — `.github/workflows/ios-testflight.yml`, runs after `CI` passes on `main` when native iOS inputs (`mobile/ios`, `mobile/libraries`, `mobile/patches`, `mobile/package*.json`, `mobile/app.json`, etc.) or iOS release scripts change, or every 30 days to prevent TestFlight expiry (pure JS/TS changes ship via **Expo nightly** OTA; run on demand anytime, with `upload=false` to archive any ref without Apple secrets). Uses Apple Cloud-Managed Distribution signing via App Store Connect API key (no `.p12` or keychain setup), auto-increments `CFBundleVersion` via `release/asc-next-build-number.mjs`, and uploads directly to TestFlight. Skips automatic runs until the four Apple credentials are configured. Pause: `gh variable set PAUSE_IOS_TESTFLIGHT -b true`.
  - Automatic uploads use the highest iOS marketing version from Info.plist, App Store Connect and the last cached upload. Use the manual `marketing_version` input to start a new version.
  - Internal and external distribution run independently after upload. Set the repository variable `IOS_INTERNAL_GROUP_ID` to select an internal group when there is more than one. The workflow detects a sole internal group automatically. Groups with automatic distribution are verified without adding the build manually.
  - External builds go to `irk` and may require Apple review. Set `PAUSE_IOS_EXTERNAL=true` to pause only this job. Each job reports the Apple state after checking group membership. A pending review means testers may still be waiting.
- **stable** — promotes a nightly's commit, never `main` HEAD:

```
make tag-stable VERSION=v0.3.0 FROM=v0.2.1-nightly.20261210.4   # the nightly you tested
```

Pushing the stable tag starts `.github/workflows/release.yml`, which builds, signs and
publishes everything in GitHub Actions (see [Stable build in CI](#stable-build-in-ci)).
`make release VERSION=v0.3.0` remains as a local fallback.

Run the nightly you promote first (deploy its `:<tag>` image, not the moving `:nightly`, and
smoke-test upgrades from the last stable), then pass that tag as `FROM`. Without `FROM` the
newest published nightly is used, which may be newer than the one you tested. Stable rebuilds
from the promoted commit; it does not reuse the nightly image. Hotfix without waiting a day: merge the fix, wait for its `CI Gate` on `main` to pass (a
pending gate makes Nightly pick an older green commit), run **Nightly** from the Actions tab,
check that the new nightly's commit contains the fix, then promote it with `FROM`.

The nightly builds the same desktop, Android and push-proxy artifacts as stable, so smoke-test
those from the nightly you plan to promote.

Release notes (`release/notes.py`) cover every PR since the previous stable tag (since the
previous published nightly for a nightly). In CI, `--ai` has Claude (`ANTHROPIC_API_KEY`
secret) write the Highlights and Changes sections from the PRs' titles, `release-note` blocks
and summaries; the output is checked (only PR numbers and links from the range) and on any
failure the plain notes are used: the `release-note` blocks, then the PR list. The full PR
list and the compare link are always appended unchanged.

The desktop apps and the Android APK carry the release version (`X.Y.Z`, or the nightly's
`X.Y.Z-nightly.YYYYMMDD.N`): `release/lib.sh` derives `APP_VERSION` from the tag and the build
scripts pass it to electron-builder on the command line (`-c.extraMetadata.version`, plus the
macOS bundle versions) and to the Android `versionName`; nothing in the tree is edited, and it
works with the desktop config of older tags.
The versions committed there are for local builds. iOS sets its marketing version in `ios.sh`.

## Stable build in CI

The build jobs live in `.github/workflows/build-release-artifacts.yml`, shared with the
nightly. `.github/workflows/release.yml` runs on a pushed `vX.Y.Z` tag, or from Actions → Release →
Run workflow with the tag (to retry; it refuses a tag whose release is already published).
A tag push starts it only when the tagged commit already contains `release.yml`; for a tag on
an older commit (a nightly from before the workflow existed), run it from `main` with the tag:
`gh workflow run release.yml --ref main -f tag=vX.Y.Z`.
It requires a green `CI Gate` on the tag's commit, checks out the tag and overlays `release/`
from the workflow's commit, then builds in parallel:

| Job | Runner | Signing |
|---|---|---|
| server, Calls, push-proxy | `boat-large` | — |
| runner, push-proxy, website images | `ubuntu-latest` | — |
| Android APK | `ubuntu-latest` | `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASS`, `ANDROID_KEY_ALIAS` |
| desktop Linux | `ubuntu-latest` (x64), `ubuntu-24.04-arm` (arm64) | — |
| desktop macOS | `macos-latest` | `MAC_CERT_P12_BASE64` + `MAC_CERT_PASSWORD` (Developer ID .p12, imported into a temporary keychain); notarization with the App Store Connect key `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
| desktop Windows | `windows-2022` (node-gyp does not detect the Visual Studio 2026 on `windows-latest`), environment `release` | Azure Artifact Signing through OIDC: `azure/login` with variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, then signtool with the `Microsoft.ArtifactSigning.Client` dlib (version and SHA-256 pinned in the workflow) and variables `WIN_SIGN_ENDPOINT`, `WIN_SIGN_ACCOUNT`, `WIN_SIGN_PROFILE`, `WIN_SIGN_PUBLISHER` |

Only when every build succeeds, `publish` drafts the GitHub release with notes and all assets
plus `SHA256SUMS`, pushes `ghcr.io/<owner>/bettermost:<tag>` and `:latest`, points the
component images at the same tags, pushes the Helm chart, publishes the
release as latest, and starts the RuStore workflow for the tag (a release created with
`GITHUB_TOKEN` does not trigger it by itself).

Publishing is serialized across tags (concurrency group `release-publish`). GitHub keeps only
one waiting job per group, so if three releases reach `publish` at once, the middle one is
cancelled: its run shows *cancelled* and its release stays a draft. Rerun that run's failed
jobs (or run Release again with its tag) to publish it.

The Azure app registration needs a federated credential with subject
`repo:<owner>/<repo>:environment:release` and the role *Artifact Signing Certificate Profile
Signer* on the signing account. The `release` environment allows only `main` and tags `v*`.

## Component images

`images.sh build` pushes each of `bettermost-runner` (`harness-runner/`), `bettermost-push-proxy`
(`push-proxy/`) and `bettermost-website` (`website/`) as `:src-<recipe>-<tree>`, where `<tree>`
is the git tree hash of its directory. If that tag already exists the component did not change
and is not rebuilt. `images.sh tag` then points `:<version>` and `:latest` (or `:nightly`) at it.
So every release has every image tag, and a stable release reuses the exact image its nightly
ran instead of rebuilding the same code against newer base images. The runner reports the version
that first built its image.

Stable releases also attest the four images (`bettermost`, `bettermost-runner`,
`bettermost-push-proxy`, `bettermost-website`): after pushing them, `publish` signs the digest
`:<tag>` points to with `actions/attest-build-provenance` and stores the attestation next to the
image in ghcr. The cluster auto-update (`deploy/k8s/bettermost/auto-update.sh`) deploys only
images with an attestation from `release.yml` running on that release's own `vX.Y.Z` tag. To check one by hand:
`gh attestation verify oci://ghcr.io/belov38/bettermost:vX.Y.Z --repo belov38/bettermost
--signer-workflow belov38/bettermost/.github/workflows/release.yml`. Nightlies are not attested.

GitHub Actions pushes with `GITHUB_TOKEN`, so each of these packages needs this repository under
package settings → **Manage Actions access** with the **Write** role (or set a `GHCR_TOKEN`
secret with `write:packages`).

## Stable build (local fallback)

`make release` (`release.sh`) checks that the tag is pushed, makes a clean worktree of it
next to this checkout (`../bettermost-v0.2.0`), builds every artifact in parallel (logs in
`release/out/logs-<version>/`), then, after a confirmation, pushes the server image, creates
the GitHub release with notes from `notes.py`, and uploads the files with
`SHA256SUMS`. `YES=1` skips the question, `SKIP_PUBLISH=1` stops after building,
`ONLY="server android"` builds a subset. Each script also runs on its own from a checkout of
the tag (`lib.sh` refuses a tree that differs from the tag outside `release/`).

| Script | Output | Signing |
|---|---|---|
| `server.sh` | `bettermost-server-<v>-linux-{amd64,arm64}.tar.gz` (server + webapp + slim prepackaged Calls) | — |
| `calls.sh` | `com.mattermost.calls-<upstream>+bettermost.<v>.tar.gz` (`CALLS_BASE` = upstream version) | — |
| `push-proxy.sh` | `bettermost-push-proxy-<v>-linux-{amd64,arm64}.tar.gz` | — |
| `images.sh` | `ghcr.io/<owner>/bettermost-{runner,push-proxy,website}:<v>` + `:latest` (`ALIAS=nightly` in CI), amd64 + arm64 | — |
| `chart.sh` | `bettermost-helm-chart-<v>.tgz` (chart `X.Y.Z`, appVersion `vX.Y.Z`), pushed to `oci://ghcr.io/<owner>/charts/bettermost` | — |
| `docker.sh` | `ghcr.io/<owner>/bettermost:<v>` + `:latest` (`ALIAS=nightly` in CI), amd64 + arm64 (needs `server.sh` output) | — |
| `desktop-mac.sh` | `.dmg` + `.zip`, x64 / arm64 / universal | Developer ID + notarization |
| `desktop-win.sh` | `.msi` + `.zip`, x64 / arm64, built on a Windows host over ssh | Azure Trusted Signing |
| `desktop-linux.sh` | `.deb`, `.rpm`, `.AppImage`, `.tar.gz`, x64 / arm64 (Docker) | — |
| `android.sh` | `bettermost-android-<v>.apk` (arm64-v8a + armeabi-v7a) | release keystore |
| `ios.sh` | iOS `.xcarchive` uploaded directly to Apple TestFlight (`UPLOAD=0` archives only) | Apple Cloud-Managed Distribution (ASC API key) |
| `asc-next-build-number.mjs` | computes next `CFBundleVersion` from App Store Connect + local files | — |
| `tag-stable.sh` | promotes a nightly's commit to a stable tag (`make tag-stable`) | — |
| `notes.py` | release notes from PR `release-note` blocks | — |
| `publish.sh` | uploads `release/out/<v>/*` + `SHA256SUMS` to the GitHub release | — |

## Expo nightly

After successful push CI on main, **Expo nightly** publishes new mobile
revisions to the Expo `nightly` channel for Android nightly, RuStore Alpha and
TestFlight. Each platform gets its own native fingerprint. A new fingerprint
requires installing a new native build. Compare the Alpha artifact’s
`androidRuntime` in `build-info.txt` with the Expo update runtime before testing.
Launch online, then fully restart the app to load the downloaded update.

Set `PAUSE_EXPO_NIGHTLY=true` to block new runs. This leaves downloaded
updates intact. Record the affected platform and runtime from Expo. Submit a
fix or revert via PR and check that its runtime matches the affected build.
If the fingerprints differ, ship a replacement native build to those testers
or publish a compatible fix for the affected runtime. A forced run on main
only republishes the runtimes computed from main.

Clear the pause after CI passes and run **Expo nightly** manually to force
publication for both platforms. Verify the runtime and update in Expo and
on an affected device after restart.

## RuStore alpha

Each published nightly requests a **RuStore** Actions run on the same tag.
Download `bettermost-rustore-alpha-<code>` from that run. To rebuild on green
`main` without waiting for a nightly, run `gh workflow run rustore.yml --ref main -f action=alpha`.
To retry the original nightly, add `-f tag="$nightly_tag"` to that command.
Set `PAUSE_RUSTORE_ALPHA=true` to stop automatic requests.

Only upload the APK through **Testing → Alpha testing** in the
[RuStore Console](https://console.rustore.ru/). The [draft API](https://www.rustore.ru/help/work-with-rustore-api/api-upload-publication-app/create-draft-version)
supports release and beta. Neither is a closed alpha. Invite testers by VK ID.
The artifact does not reserve its versionCode. If another upload used it,
rebuild before submitting. Never promote an OTA-enabled binary to production.

### Local build

Build the signed APK from a clean checkout of a commit on `main` that passed CI.
Use the existing Android release keystore and a version code higher than any
build already uploaded to RuStore.

```bash
RUSTORE_ALPHA=true RUSTORE_PROJECT_ID="$project_id" release/android-rustore.sh build "$code"
RUSTORE_ALPHA=true release/android-rustore.sh verify "$code" "release/out/rustore/$code/bettermost-rustore-$code.apk"
```

The build checks the signing certificate, application ID, version code and
RuStore Push service before writing the APK, its checksum and build information
to `release/out/rustore/<versionCode>/`. Set the Android signing paths and alias
as described below. Upload the APK under **Testing → Alpha testing** in the
[RuStore Console](https://console.rustore.ru/) and submit it for moderation.

### Stable releases from CI

`.github/workflows/rustore.yml` builds a separate APK with OTA disabled and publishes it
through the RuStore Public API (`release/rustore-publish.mjs`). Each published stable GitHub
release uploads a new RuStore version and sends it to moderation with publishType `INSTANTLY`:
it goes live as soon as moderation passes. Set `gh variable set RUSTORE_PUBLISH_TYPE -b MANUAL`
to press **Publish** in RuStore Console yourself instead. Run it by hand with
`action=check` (list versions), `build`, `draft` or `submit`. The versionCode defaults to
one above every version RuStore already has. Secrets and the `PAUSE_RUSTORE` switch are listed
in the workflow header. The API creates release and beta versions only; alpha uploads stay manual. It also needs a release
version that is already published: publish the first one in RuStore Console. Until then a release run
keeps the APK as a workflow artifact and skips the upload with a notice.
An upload replaces an existing release draft in RuStore Console and stops if an alpha or beta
draft exists.
Manual runs work only from `main` or a `v*` tag, so the signing secrets never reach other branches.

Register the APK signing certificate with the Push project. Keep the RuStore
service token on the push proxy and verify message delivery on the installed
alpha build. See [RuStore Push setup](../docs/RUSTORE_PUSH.md).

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
- **iOS TestFlight** (`APPLE_TEAM_ID`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH` locally or `APPLE_API_KEY` PEM in GitHub secrets): an App Store Connect API key with **Admin** access (Apple requires Admin for Cloud-Managed Distribution signing) and registered App IDs for `org.bettermost.mobile`, `org.bettermost.mobile.NotificationService`, and `org.bettermost.mobile.Share`. No `.p12` certificate or manual provisioning profiles are needed.
- **Docker**: `docker login ghcr.io` with a token that has `write:packages`. A new package is
  private until its visibility is changed on GitHub. For the nightly workflow, give this repo
  write access in the package settings (Manage Actions access), or set a `GHCR_TOKEN` secret.

### External TestFlight testing

For Bettermost Chat, complete the beta review contact information, app description and any required demo login in App Store Connect before the first external submission. Each new CI upload targets the external group `irk` and enables tester notifications. Apple controls review and availability. Set the repository variable `PAUSE_IOS_EXTERNAL=true` to pause distribution while keeping uploads enabled.

If Apple requires more information or another build is still awaiting review, resolve the issue in App Store Connect and rerun the failed distribution job in GitHub Actions. It uses the original archive version and build number. Existing uploads are not backfilled.
