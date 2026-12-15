#!/usr/bin/env bash
# Desktop for Linux x64 + arm64 (.deb, .rpm, .AppImage, .tar.gz). Each arch builds in its
# own container of that platform from the tagged sources, so native modules match.
# Linux packages are not code-signed; SHA256SUMS on the release covers them.
# ARCHS limits the build (default "x64 arm64"); CI builds each on a runner of that arch.
. "$(dirname "$0")/lib.sh"
node=$(sed 's/^v//' "$ROOT/desktop/.nvmrc")
src=$(mktemp "${TMPDIR:-/tmp}/bm-desktop-src.XXXXXX")
git -C "$ROOT" archive --format=tar "$VERSION" desktop > "$src"
trap 'rm -f "$src"' EXIT
for arch in ${ARCHS:-x64 arm64}; do
  platform=linux/$([[ $arch = x64 ]] && echo amd64 || echo arm64)
  log "desktop linux $arch ($platform)"
  docker run --rm --platform "$platform" -v "$src:/src.tar:ro" -v "$OUT:/out" \
    -e GIT_SHA="$(git -C "$ROOT" rev-parse --short "$VERSION^{commit}")" -e APP_VERSION="$APP_VERSION" \
    "node:$node-bookworm" bash -euo pipefail -c "
      apt-get update -qq && apt-get install -y -qq --no-install-recommends rpm fakeroot ruby ruby-dev build-essential libarchive-tools >/dev/null
      gem install --no-document fpm >/dev/null
      mkdir /w && tar -xf /src.tar -C /w && cd /w
      cd desktop
      if [[ -n \$APP_VERSION ]]; then npm pkg set version=\"\$APP_VERSION\"; fi
      sed -i \"s/childProcess.execSync('git rev-parse --short HEAD'[^)]*)/String(process.env.GIT_SHA)/\" webpack.config.base.js
      npm ci --no-audit --no-fund
      npm run build-prod
      USE_SYSTEM_FPM=true npx electron-builder --linux deb rpm appimage tar.gz --$arch --publish=never
      cp release/*/*.deb release/*/*.rpm release/*/*.AppImage release/*/*.tar.gz /out/
    "
done
ls -la "$OUT" | grep -E '\.(deb|rpm|AppImage)$|linux.*tar.gz'
