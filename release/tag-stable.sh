#!/usr/bin/env bash
# Promote a nightly to stable: `make tag-stable VERSION=vX.Y.Z [FROM=<nightly tag>]`.
#
# Tags the commit of the newest published nightly (or FROM) as VERSION and pushes the tag.
# Stable never ships main HEAD: only a commit that nightly users have already run.
# Then build and publish it with `make release VERSION=vX.Y.Z`.
set -euo pipefail
VERSION=${1:-${VERSION:-}}
FROM=${2:-${FROM:-}}
[[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: make tag-stable VERSION=vX.Y.Z [FROM=vX.Y.Z-nightly.YYYYMMDD.N]" >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
# gh must look at the same repo the tag is pushed to, whatever GH_REPO says.
export GH_REPO=$(git remote get-url origin | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')
git fetch -q --tags origin
if [[ -z $FROM ]]; then
  # Newest nightly that has a published (non-draft) GitHub release, not just a tag.
  FROM=$(gh release list --limit 50 --json tagName,isDraft,isPrerelease \
    --jq '[.[] | select(.isPrerelease and (.isDraft | not) and (.tagName | test("-nightly\\.")))][0].tagName // empty')
  [[ -n $FROM ]] || { echo "no published nightly release found; pass FROM=<tag>" >&2; exit 1; }
  echo "    no FROM given: using the newest published nightly; pass FROM=<the nightly you tested> to pin it." >&2
fi
[[ $FROM == *-nightly.* ]] || { echo "FROM=$FROM is not a nightly tag" >&2; exit 1; }
# Only a nightly whose release finished publishing (the workflow un-drafts it last).
state=$(gh release view "$FROM" --json isDraft,isPrerelease --jq 'if .isDraft then "draft" elif .isPrerelease then "ok" else "not-prerelease" end' 2>/dev/null || echo missing)
[[ $state == ok ]] || { echo "nightly $FROM has no published prerelease ($state)" >&2; exit 1; }
commit=$(git rev-parse -q --verify "$FROM^{commit}") || { echo "tag $FROM not found" >&2; exit 1; }
git merge-base --is-ancestor "$commit" origin/main || { echo "$FROM ($commit) is not on origin/main" >&2; exit 1; }
if git rev-parse -q --verify "refs/tags/$VERSION" >/dev/null; then
  echo "tag $VERSION already exists" >&2; exit 1
fi
behind=$(git rev-list --count "$commit..origin/main")
echo "==> $VERSION <- $FROM ($(git log -1 --format='%h %s' "$commit"))"
echo "    main is $behind commit(s) ahead; those ship in a later release."
if [[ ${YES:-} != 1 ]]; then
  read -r -p "Tag and push $VERSION? [y/N] " a
  [[ $a == [yY]* ]] || exit 0
fi
git tag -a "$VERSION" -m "Bettermost $VERSION (promoted from $FROM)" "$commit"
git push origin "refs/tags/$VERSION"
echo "==> next: make release VERSION=$VERSION"
