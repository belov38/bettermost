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
    rm -f "$asset" # a retry must not publish a chart an earlier run left behind
    tmp=$(mktemp -d)
    helm package "$ROOT/deploy/charts/bettermost" --version "${VERSION#v}" --app-version "$VERSION" -d "$tmp"
    # A chart from before the runner followed the server tag (an older commit released with
    # current scripts) would ship mismatched images under a release version: skip it.
    images=$(helm template rel "$tmp"/bettermost-*.tgz --set database.existingSecret=db \
      --set siteUrl=https://chat.example.com --set agents.enabled=true 2>/dev/null |
      grep -E 'image: |RUNNERIMAGE' -A1 | grep -oE 'ghcr\.io/[^" ]*bettermost(-runner)?:[^" ]*' | sort -u || true)
    if ! grep -q "/bettermost:$VERSION\$" <<< "$images" || ! grep -q "/bettermost-runner:$VERSION\$" <<< "$images"; then
      echo "::warning::The chart at $VERSION does not default to the $VERSION server and runner images; not publishing it. Rendered: ${images//$'\n'/ }" >&2
      rm -rf "$tmp"
      exit 0
    fi
    mv "$tmp"/bettermost-*.tgz "$asset"
    rm -rf "$tmp"
    ;;
  push)
    [[ -f $asset ]] || { echo "::warning::no chart packaged for $VERSION; nothing to push" >&2; exit 0; }
    log "chart: push $CHART_REGISTRY/bettermost:${VERSION#v}"
    helm push "$asset" "$CHART_REGISTRY"
    ;;
  *) echo "usage: release/chart.sh package|push" >&2; exit 2 ;;
esac
