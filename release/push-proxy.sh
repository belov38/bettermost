#!/usr/bin/env bash
# Push proxy for linux amd64/arm64 (tar.gz with bin/, config/ and licenses).
. "$(dirname "$0")/lib.sh"
cd "$ROOT/push-proxy"
log "push-proxy: build + package"
rm -rf dist
$MISE make go-build package-software APP_NAME=mattermost-push-proxy GO_BUILD_PLATFORMS="linux-amd64 linux-arm64" APP_VERSION="$VERSION"
for arch in amd64 arm64; do
  cp "dist/mattermost-push-proxy-linux-$arch.tar.gz" "$OUT/bettermost-push-proxy-$VERSION-linux-$arch.tar.gz"
done
