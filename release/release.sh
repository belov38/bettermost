#!/usr/bin/env bash
# One-shot release: `make release VERSION=vX.Y.Z` (or release/release.sh vX.Y.Z).
#
#   1. checks the tag exists locally and on origin
#   2. makes a clean worktree of the tag (other commits on the checkout cannot leak in)
#   3. builds every artifact in parallel, logs in release/out/logs-<version>/
#   4. pushes the server and component images (release/images.sh) and the Helm chart, creates the GitHub release with notes from release/notes.py
#      (PR release notes since the previous stable tag), and uploads the artifacts. Asks first unless YES=1.
#
# ONLY="server calls push-proxy desktop-mac desktop-win desktop-linux android" limits
# the build step; SKIP_PUBLISH=1 stops after building; PUBLISH_ONLY=1 publishes what an
# earlier SKIP_PUBLISH=1 run built, without building again.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
src_root=$(cd "$here/.." && pwd)
VERSION=${1:-${VERSION:-}}
[[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "usage: make release VERSION=vX.Y.Z" >&2; exit 2; }
git -C "$src_root" rev-parse -q --verify "refs/tags/$VERSION" >/dev/null || { echo "tag $VERSION does not exist; create it: git tag -a $VERSION -m ... <commit>" >&2; exit 1; }
git -C "$src_root" ls-remote --exit-code origin "refs/tags/$VERSION" >/dev/null || { echo "tag $VERSION is not on origin: git push origin $VERSION" >&2; exit 1; }

wt=${RELEASE_WORKTREE:-$(dirname "$src_root")/$(basename "$src_root")-$VERSION}
if [[ ! -d $wt ]]; then
  echo "==> worktree $wt at $VERSION"
  git -C "$src_root" worktree add -q --detach "$wt" "$VERSION"
fi
# The scripts and local settings come from this checkout, so fixes to them apply to old tags too.
mkdir -p "$wt/release"
cp "$here"/*.sh "$here"/*.py "$here"/*.js "$here"/*.ps1 "$here"/Dockerfile.server "$wt/release/"
[[ -f $here/local.env ]] && cp "$here/local.env" "$wt/release/local.env"
export VERSION
. "$wt/release/lib.sh"
logs="$ROOT/release/out/logs-$VERSION"
mkdir -p "$logs"

# Plain functions, not an associative array: macOS ships bash 3.2.
job_cmd() {
  case $1 in
    server) echo "make setup-server setup-webapp && release/server.sh" ;;
    calls) echo "make setup-calls && release/calls.sh" ;;
    push-proxy) echo "make setup-push-proxy && release/push-proxy.sh" ;;
    desktop-mac) echo "make setup-desktop && release/desktop-mac.sh" ;;
    desktop-win) echo "release/desktop-win.sh" ;;
    desktop-linux) echo "release/desktop-linux.sh" ;;
    android) echo "release/android.sh" ;;
    *) return 1 ;;
  esac
}
selected=${ONLY:-server calls push-proxy desktop-mac desktop-win desktop-linux android}
[[ ${PUBLISH_ONLY:-} == 1 ]] && selected=
# If server is selected and calls are not skipped, build calls first (even when ONLY
# omits `calls`) so plugins/calls dependencies are installed in the clean worktree and
# release/server.sh reuses the built bundle without racing on plugins/calls/dist.
if [[ " $selected " == *" server "* && ${SKIP_CALLS:-} != 1 ]]; then
  echo "==> calls (log: $logs/calls.log)"
  (cd "$ROOT" && bash -c "$(job_cmd calls)") > "$logs/calls.log" 2>&1 || { echo "FAILED: calls (see $logs/)" >&2; exit 1; }
  selected=$(echo " $selected " | sed 's/ calls / /g')
fi
names=() pids=()
for j in $selected; do
  cmd=$(job_cmd "$j") || { echo "unknown job $j" >&2; exit 2; }
  echo "==> $j (log: $logs/$j.log)"
  (cd "$ROOT" && bash -c "$cmd") > "$logs/$j.log" 2>&1 &
  names+=("$j"); pids+=($!)
done
failed=()
((${#pids[@]})) && for i in "${!pids[@]}"; do wait "${pids[$i]}" || failed+=("${names[$i]}"); done
if ((${#failed[@]})); then
  echo "FAILED: ${failed[*]} (see $logs/)" >&2
  exit 1
fi
ls "$OUT"/* >/dev/null 2>&1 || { echo "nothing built in $OUT" >&2; exit 1; }
echo; ls -la "$OUT"
[[ ${SKIP_PUBLISH:-} == 1 ]] && exit 0

if [[ ${YES:-} != 1 ]]; then
  read -r -p "Push the image and publish these files to $REPO release $VERSION? [y/N] " a
  [[ $a == [yY]* ]] || { echo "not published; rerun with SKIP_PUBLISH unset when ready"; exit 0; }
fi
"$ROOT/release/chart.sh" package
# Runner first: a server image defaults to the runner tagged with its own version.
"$ROOT/release/images.sh" build
"$ROOT/release/images.sh" tag
"$ROOT/release/docker.sh"
"$ROOT/release/chart.sh" push
if ! gh release view "$VERSION" --repo "$REPO" >/dev/null 2>&1; then
  notes=$(mktemp)
  # release-note blocks of the PRs since the previous stable tag, then the full PR list.
  (cd "$ROOT" && python3 "$here/notes.py" "$VERSION" --repo "$REPO") > "$notes"
  gh release create "$VERSION" --repo "$REPO" --title "$VERSION" --notes-file "$notes" --verify-tag
  rm -f "$notes"
fi
"$ROOT/release/publish.sh"
echo "==> $REPO_URL/releases/tag/$VERSION"
