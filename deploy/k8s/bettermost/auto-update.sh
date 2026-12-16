#!/bin/sh
# Bettermost auto-update, run by CronJob/bettermost-auto-update (06-auto-update.yaml).
#
# Moves the push-proxy, website and server Deployments to the newest stable GitHub release
# (vX.Y.Z, never a nightly), only forward. Each image must carry a provenance attestation
# signed by release.yml of this repository running on that very tag (Sigstore keyless, checked
# with cosign), and is deployed by the digest that attestation names, so neither a tag moved in
# ghcr afterwards nor an image signed for another release can change what runs. The database is
# dumped before the server is touched. Patches are conditional on the image read before.
#
# Pull model: the cluster reads public GitHub and ghcr; GitHub holds no cluster credentials.
#
# Environment:
#   DATABASE_URI   PostgreSQL URI for pg_dump (CloudNativePG app secret)
#   BACKUP_DIR     where dumps go (default /backups); KEEP_BACKUPS newest are kept (default 10)
#   DRY_RUN=true   verify and report, change nothing
#   REPO, REGISTRY GitHub repository and image registry prefix (defaults below)
set -eu

REPO=${REPO:-belov38/bettermost}
REGISTRY=${REGISTRY:-ghcr.io/belov38}
BACKUP_DIR=${BACKUP_DIR:-/backups}
KEEP_BACKUPS=${KEEP_BACKUPS:-10}
DRY_RUN=${DRY_RUN:-false}
ROLLOUT_TIMEOUT=${ROLLOUT_TIMEOUT:-600}

SA=/var/run/secrets/kubernetes.io/serviceaccount
NS=$(cat "$SA/namespace")
API=https://kubernetes.default.svc
ISSUER=https://token.actions.githubusercontent.com

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

kube() { # METHOD PATH [curl args...]
  method=$1 path=$2
  shift 2
  curl -fsS --cacert "$SA/ca.crt" -H "Authorization: Bearer $(cat "$SA/token")" -X "$method" "$@" "$API$path"
}
deployment() { kube GET "/apis/apps/v1/namespaces/$NS/deployments/$1"; }

# "vX.Y.Z" from an image reference ("name:vX.Y.Z" or "name:vX.Y.Z@sha256:..."), else empty.
image_version() { printf '%s' "$1" | sed -nE 's#^[^@]*:(v[0-9]+\.[0-9]+\.[0-9]+)(@.*)?$#\1#p'; }

# True if version $1 is newer than $2 (both vX.Y.Z).
newer() {
  printf '%s %s\n' "${1#v}" "${2#v}" | awk '{
    split($1, a, "."); split($2, b, ".")
    for (i = 1; i <= 3; i++) { if (a[i] + 0 > b[i] + 0) exit 0; if (a[i] + 0 < b[i] + 0) exit 1 }
    exit 1 }'
}

# Prints the digest of $REGISTRY/$1:$TAG after checking its attestation: signed by release.yml
# running on refs/tags/$TAG, so an image signed for another release (or by a run from main) is
# refused even if ghcr serves it under this tag. Diagnostics go to stderr.
verify() {
  name="$REGISTRY/$1"
  identity="https://github.com/$REPO/.github/workflows/release.yml@refs/tags/$TAG"
  if ! out=$(cosign verify-attestation --type https://slsa.dev/provenance/v1 \
    --certificate-oidc-issuer "$ISSUER" --certificate-identity "$identity" "$name:$TAG" 2>"$HOME/cosign.err"); then
    log "no attestation for $name:$TAG from $identity:"
    sed 's/^/  cosign: /' "$HOME/cosign.err" >&2
    return 1
  fi
  # Every line cosign prints passed verification; take the statement for this image.
  printf '%s\n' "$out" | while read -r line; do
    printf '%s' "$line" | jq -r .payload | base64 -d | jq -c .
    echo
  done | jq -rs --arg n "$name" --arg tag "refs/tags/$TAG" '
    [ .[] | select(.predicate.buildDefinition.externalParameters.workflow.ref == $tag)
          | .subject[] | select(.name == $n) | .digest.sha256 ] | first // empty' |
    grep -E '^[0-9a-f]{64}$' || { log "attestation for $name:$TAG names no digest of $name"; return 1; }
}

backup() { # current server version, for the file name
  mkdir -p "$BACKUP_DIR"
  # Partial dumps older than a Job may live (activeDeadlineSeconds 1800) were abandoned; a
  # newer one may belong to a Job running right now.
  find "$BACKUP_DIR" -maxdepth 1 -name '*.partial' -mmin +40 -exec rm -f {} +
  # Make room first: keep KEEP_BACKUPS - 1 old dumps, so the new one fits beside them.
  # shellcheck disable=SC2012 # our own timestamped names
  ls -1t "$BACKUP_DIR"/*.dump 2>/dev/null | tail -n +"$KEEP_BACKUPS" | while read -r old; do rm -f "$old"; done
  file="$BACKUP_DIR/bettermost-$1-to-$TAG-$(date -u +%Y%m%dT%H%M%SZ).dump"
  pg_dump --format=custom --file="$file.partial" "$DATABASE_URI" || { rm -f "$file.partial"; die "pg_dump failed"; }
  tables=$(pg_restore --list "$file.partial" | grep -c 'TABLE DATA' || true)
  [ "$tables" -gt 0 ] || { rm -f "$file.partial"; die "dump of $1 has no table data"; }
  mv "$file.partial" "$file"
  log "database dumped to $file ($tables tables, $(du -h "$file" | cut -f1))"
}

# True if Deployment $1 runs image $3 in container $2 (index) on every replica, rolled out.
ready() {
  deployment "$1" | jq -e --argjson i "$2" --arg img "$3" '.status as $s | .spec.replicas as $n |
    .spec.template.spec.containers[$i].image == $img and
    ($s.observedGeneration // 0) >= .metadata.generation and ($s.updatedReplicas // 0) == $n and
    ($s.availableReplicas // 0) == $n and ($s.replicas // 0) == $n' >/dev/null
}
wait_rollout() {
  deadline=$(($(date +%s) + ROLLOUT_TIMEOUT))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    ready "$@" && return 0
    sleep 5
  done
  return 1
}

TAG=$(curl -fsS -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/$REPO/releases/latest" |
  jq -r .tag_name)
printf '%s' "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || die "latest release '$TAG' is not a stable vX.Y.Z tag"
log "latest stable release: $TAG"

failed=0
# deployment container image; the server goes last, after the stateless services.
for spec in "bettermost-push-proxy push-proxy bettermost-push-proxy" \
  "bettermost-website website bettermost-website" \
  "bettermost-server bettermost bettermost"; do
  # shellcheck disable=SC2086 # split "deployment container image"
  set -- $spec
  dep=$1 container=$2 image=$3
  index=$(deployment "$dep" | jq -r --arg c "$container" '.spec.template.spec.containers | map(.name) | index($c) // empty')
  [ -n "$index" ] || die "$dep has no container $container"
  current=$(deployment "$dep" | jq -r ".spec.template.spec.containers[$index].image")
  version=$(image_version "$current")
  if [ -n "$version" ] && ! newer "$TAG" "$version"; then
    # Up to date, unless an earlier run patched it and the rollout never finished.
    if ready "$dep" "$index" "$current"; then
      log "$dep: at $version, nothing to do"
    else
      log "$dep: at $version but not rolled out and ready; needs attention"
      failed=1
    fi
    continue
  fi
  digest=$(verify "$image") || { failed=1; continue; }
  target="$REGISTRY/$image:$TAG@sha256:$digest"
  log "$dep: $current -> $target"
  if [ "$DRY_RUN" = true ]; then
    log "$dep: dry run, not changed"
    continue
  fi
  [ "$dep" != bettermost-server ] || backup "${version:-unknown}"
  # JSON Patch with a test: refused if someone changed the image meanwhile (kubectl apply, a
  # manual run of this job), instead of overwriting their change.
  path="/spec/template/spec/containers/$index"
  patch=$(jq -nc --arg p "$path" --arg c "$container" --arg old "$current" --arg new "$target" --arg why "auto-update to $TAG" '[
    {op: "test", path: ($p + "/name"), value: $c},
    {op: "test", path: ($p + "/image"), value: $old},
    {op: "replace", path: ($p + "/image"), value: $new},
    {op: "add", path: "/metadata/annotations/kubernetes.io~1change-cause", value: $why}]')
  kube PATCH "/apis/apps/v1/namespaces/$NS/deployments/$dep" \
    -H 'Content-Type: application/json-patch+json' --data "$patch" >/dev/null ||
    die "$dep: patch refused (image changed since it was read, or API error); nothing changed"
  wait_rollout "$dep" "$index" "$target" || die "$dep did not become ready on $TAG within ${ROLLOUT_TIMEOUT}s; previous image was $current"
  log "$dep: running $TAG"
done

[ "$failed" = 0 ] || die "some deployments were not verified or are not ready; see above"
log "done"
