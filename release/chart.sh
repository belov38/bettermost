#!/usr/bin/env bash
# Helm chart of a release (deploy/charts/bettermost), versioned with it: chart X.Y.Z with
# appVersion vX.Y.Z, so its default server and runner images are the ones of this release.
#
#   release/chart.sh package   $OUT/bettermost-helm-chart-<v>.tgz (a release asset)
#   release/chart.sh push      push it to oci://ghcr.io/<owner>/charts/bettermost:<X.Y.Z>
#
# `push` needs `helm registry login ghcr.io` first. CHART_REGISTRY overrides
# oci://ghcr.io/<owner>/charts.
. "$(dirname "$0")/lib.sh"
CHART_REGISTRY=${CHART_REGISTRY:-oci://ghcr.io/$(tr '[:upper:]' '[:lower:]' <<< "${REPO%%/*}")/charts}
asset="$OUT/bettermost-helm-chart-$VERSION.tgz"

case ${1:-} in
  package)
    log "chart: package ${VERSION#v} (appVersion $VERSION)"
    tmp=$(mktemp -d)
    helm package "$ROOT/deploy/charts/bettermost" --version "${VERSION#v}" --app-version "$VERSION" -d "$tmp"
    mv "$tmp"/bettermost-*.tgz "$asset"
    rm -rf "$tmp"
    ;;
  push)
    [[ -f $asset ]] || { echo "$asset is missing; run release/chart.sh package first" >&2; exit 1; }
    log "chart: push $CHART_REGISTRY/bettermost:${VERSION#v}"
    helm push "$asset" "$CHART_REGISTRY"
    ;;
  *) echo "usage: release/chart.sh package|push" >&2; exit 2 ;;
esac
