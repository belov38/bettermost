#!/usr/bin/env bash
# Uploads everything in $OUT to the GitHub release $VERSION (replacing same-named assets)
# together with SHA256SUMS. The Docker image is pushed separately by docker.sh.
. "$(dirname "$0")/lib.sh"
cd "$OUT"
rm -f SHA256SUMS
shasum -a 256 -- * > SHA256SUMS
cat SHA256SUMS
log "upload to release $VERSION"
gh release upload "$VERSION" --repo "$REPO" --clobber -- *
