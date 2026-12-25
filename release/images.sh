#!/usr/bin/env bash
# Component images published next to the server image, linux/amd64 + linux/arm64:
#
#   ghcr.io/<owner>/bettermost-runner       harness-runner/
#   ghcr.io/<owner>/bettermost-push-proxy   push-proxy/
#   ghcr.io/<owner>/bettermost-website      website/
#
#   release/images.sh build   push each image as :src-<recipe>-<tree>, unless that tag exists
#   release/images.sh tag     point :<version> and :$ALIAS (default latest) at that tag
#
# <tree> is the git tree hash of the component's directory at the tag. A component that did not
# change since an earlier build is not rebuilt: its new version tag points at the image already
# built (and tested in a nightly), byte for byte. Rebuilding the same code would pull newer base
# images and OS packages and ship an image nobody ran. Bump RECIPE when a change in this script
# must rebuild every image. The build step pushes only src-* tags, so nothing a user pulls moves
# until `tag`, which the workflows run after every other artifact built.
#
# IMAGES_ONLY="runner website" limits both steps (not ONLY: release.sh uses that for artifacts
# and its children inherit it). IMAGE_PREFIX overrides ghcr.io/<owner>/, BUILDER the buildx
# builder.
. "$(dirname "$0")/lib.sh"
RECIPE=r1
IMAGE_PREFIX=${IMAGE_PREFIX:-ghcr.io/$(tr '[:upper:]' '[:lower:]' <<< "${REPO%%/*}")/}
ALIAS=${ALIAS:-latest}
BUILDER=${BUILDER:-bettermost-release}

# name directory
components() {
  cat <<'EOF'
runner harness-runner
push-proxy push-proxy
website website
EOF
}

selected() { [[ -z ${IMAGES_ONLY:-} || " $IMAGES_ONLY " == *" $1 "* ]]; }

src_tag() {
  local tree
  tree=$(git -C "$ROOT" rev-parse -q --verify "$VERSION^{commit}:$1" || git -C "$ROOT" rev-parse --verify "HEAD:$1")
  echo "src-$RECIPE-${tree:0:12}"
}

# exists IMAGE: 0 if the tag exists, 1 if the registry says it does not. Any other failure
# (network, auth, rate limit) aborts: treating it as "missing" would rebuild and overwrite the
# src-* image a nightly already shipped.
exists() {
  local out
  if out=$(docker buildx imagetools inspect "$1" 2>&1); then return 0; fi
  if grep -qiE ': not found$|manifest unknown|name unknown' <<< "$out"; then return 1; fi
  echo "cannot inspect $1: $out" >&2
  exit 1
}

build() {
  docker buildx inspect "$BUILDER" >/dev/null 2>&1 ||
    docker buildx create --name "$BUILDER" --driver docker-container >/dev/null
  local name dir image src
  while read -r name dir; do
    selected "$name" || continue
    image=${IMAGE_PREFIX}bettermost-$name
    src=$(src_tag "$dir")
    if exists "$image:$src"; then
      log "$name: $image:$src exists ($dir/ unchanged); not rebuilding"
      continue
    fi
    log "$name: build + push $image:$src"
    # The runner and push-proxy report the version that built their image (a reused image keeps
    # that version). Docker ignores a build arg the Dockerfile does not declare.
    docker buildx build --builder "$BUILDER" --platform linux/amd64,linux/arm64 \
      -f "$ROOT/$dir/Dockerfile" --build-arg RUNNER_VERSION="$VERSION" \
      --build-arg BUILD_VERSION="$VERSION" \
      --build-arg BUILD_HASH="$(git -C "$ROOT" rev-parse --short=12 HEAD)" \
      --label org.opencontainers.image.source="$REPO_URL" \
      --label org.opencontainers.image.version="$VERSION" \
      --label org.opencontainers.image.revision="$(git -C "$ROOT" rev-parse HEAD)" \
      -t "$image:$src" --push "$ROOT/$dir"
  done < <(components)
}

tag() {
  local name dir image src
  while read -r name dir; do
    selected "$name" || continue
    image=${IMAGE_PREFIX}bettermost-$name
    src=$(src_tag "$dir")
    exists "$image:$src" || { echo "$image:$src is missing; run release/images.sh build first" >&2; exit 1; }
    log "$name: $image:$VERSION and :$ALIAS -> :$src"
    docker buildx imagetools create -t "$image:$VERSION" -t "$image:$ALIAS" "$image:$src"
  done < <(components)
}

case ${1:-} in
  build) build ;;
  tag) tag ;;
  *) echo "usage: release/images.sh build|tag" >&2; exit 2 ;;
esac
