#!/usr/bin/env bash
# Multi-arch server image (linux/amd64 + linux/arm64) from the server tarballs in $OUT,
# pushed to $IMAGE (default ghcr.io/<repo owner>/bettermost) as :<version> and :$ALIAS
# (default latest; the nightly workflow sets ALIAS=nightly).
# PUSH=0 builds and loads only the host-arch image locally for a smoke test.
. "$(dirname "$0")/lib.sh"
IMAGE=${IMAGE:-ghcr.io/${REPO%%/*}/bettermost}
ALIAS=${ALIAS:-latest}
docker buildx inspect bettermost-release >/dev/null 2>&1 || docker buildx create --name bettermost-release --driver docker-container >/dev/null
args=(--builder bettermost-release -f "$ROOT/release/Dockerfile.server" --build-context passwd="$ROOT/server/build"
  --build-arg VERSION="$VERSION" --build-arg BASE_IMAGE=cgr.dev/chainguard/static:latest-glibc --build-arg BUILDER_IMAGE=cgr.dev/chainguard/go:latest-dev --label org.opencontainers.image.source="$REPO_URL"
  --label org.opencontainers.image.version="$VERSION" -t "$IMAGE:$VERSION")
if [[ ${PUSH:-1} == 1 ]]; then
  log "docker: build + push $IMAGE:$VERSION and :$ALIAS"
  docker buildx build "${args[@]}" -t "$IMAGE:$ALIAS" --platform linux/amd64,linux/arm64 --push "$OUT"
else
  log "docker: build $IMAGE:$VERSION (local)"
  docker buildx build "${args[@]}" --load "$OUT"
fi
