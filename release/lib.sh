# Shared settings for the release scripts. Source it: . "$(dirname "$0")/lib.sh"
#
# Machine-specific settings (signing identities, hosts, key paths) come from the
# environment or from release/local.env, which is gitignored. See local.env.example.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
LOCAL_ENV=${RELEASE_ENV:-$ROOT/release/local.env}
# shellcheck disable=SC1090
[[ -f $LOCAL_ENV ]] && . "$LOCAL_ENV"
VERSION=${VERSION:-$(git -C "$ROOT" describe --tags --abbrev=0 2>/dev/null || echo dev)}
OUT=${OUT:-$ROOT/release/out/$VERSION}
mkdir -p "$OUT"
# owner/name of the GitHub repo, from the origin remote unless set.
REPO=${REPO:-$(git -C "$ROOT" remote get-url origin | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')}
REPO_URL=https://github.com/$REPO
# Release artifacts must come from the tagged code: only release/ may differ from the tag.
if [[ $VERSION != dev && ${ALLOW_DIRTY:-} != 1 ]]; then
  git -C "$ROOT" rev-parse -q --verify "$VERSION^{commit}" >/dev/null || { echo "no tag $VERSION" >&2; exit 1; }
  git -C "$ROOT" diff --quiet "$VERSION" -- . ':!release' ':!.gitignore' ||
    { echo "working tree differs from $VERSION outside release/; build from a checkout of the tag" >&2; exit 1; }
fi
# Version stamped into the desktop and Android apps: X.Y.Z, or X.Y.Z-nightly.YYYYMMDD.N (semver).
# Empty for dev builds, which keep the version in desktop/package.json and build.gradle.
if [[ -z ${APP_VERSION:-} && $VERSION =~ ^v([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]]; then
  APP_VERSION=${BASH_REMATCH[1]}
fi
APP_VERSION=${APP_VERSION:-}
# electron-builder flags that stamp APP_VERSION without editing desktop/package.json (release jobs
# share one checkout) and also work with the electron-builder config of older tags.
desktop_version_args=()
if [[ -n $APP_VERSION ]]; then
  desktop_version_args=("-c.extraMetadata.version=$APP_VERSION")
fi
MISE="mise exec --"
log() { printf '\n==> %s\n' "$*" >&2; }
# need VAR... : fail with a pointer to local.env when a setting is missing.
need() { local v; for v; do [[ -n ${!v:-} ]] || { echo "$v is not set (environment or release/local.env, see local.env.example)" >&2; exit 1; }; done; }
