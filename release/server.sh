#!/usr/bin/env bash
# Server for linux amd64/arm64: bettermost-server-<ver>-linux-<arch>.tar.gz with the
# webapp, config, i18n, templates, fonts, and the slim prepackaged Bettermost Calls
# plugin (set SKIP_CALLS=1 to omit it). Portable: no GNU sed needed.
. "$(dirname "$0")/lib.sh"
cd "$ROOT/webapp"
if [[ ${SKIP_WEBAPP:-} != 1 ]]; then log "webapp: build"; $MISE npm run build; fi
calls_bundle=""
if [[ ${SKIP_CALLS:-} != 1 ]]; then
  CALLS_BASE=${CALLS_BASE:-2.0.16}
  expected_calls="$OUT/com.mattermost.calls-${CALLS_BASE}+bettermost.${VERSION#v}.tar.gz"
  if [[ ! -f $expected_calls ]]; then
    CALLS_BASE="$CALLS_BASE" "$ROOT/release/calls.sh"
  fi
  [[ -f $expected_calls ]] || { echo "expected calls bundle not found: $expected_calls" >&2; exit 1; }
  calls_bundle="$expected_calls"
fi
cd "$ROOT/server"
log "server: cross-compile"
$MISE make build-linux GOBIN="$PWD/bin" BUILD_ENTERPRISE=false BUILD_NUMBER="${VERSION#v}"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
base=$stage/mattermost
mkdir -p "$base/config" "$base/i18n" "$base/client" "$base/logs" "$base/bin" "$base/prepackaged_plugins"
cp config/README.md "$base/config/"
OUTPUT_CONFIG="$base/config/config.json" $MISE go run ./scripts/config_generator
perl -0pi -e 's/"ConsoleLevel": "DEBUG"/"ConsoleLevel": "INFO"/; s|"SiteURL": "http://localhost:8065"|"SiteURL": ""|;
  s/"SendEmailNotifications": true,/"SendEmailNotifications": false,/; s/"FeedbackEmail": "test\@example.com",/"FeedbackEmail": "",/;
  s/"ReplyToAddress": "test\@example.com",/"ReplyToAddress": "",/; s/"SMTPServer": "localhost",/"SMTPServer": "",/;
  s/"SMTPPort": "2500",/"SMTPPort": "",/' "$base/config/config.json"
chmod 600 "$base/config/config.json"
cp -RL fonts templates "$base/"
rm -rf "$base"/templates/*.mjml "$base/templates/partials"
cp -L i18n/*.json "$base/i18n/"
cp -RL ../webapp/channels/dist/* "$base/client/"
cp build/MIT-COMPILED-LICENSE.md ../NOTICE.txt ../README.md ../LICENSE.txt "$base/"
# server/build/release.mk writes the host's native GOOS_GOARCH directly into GOBIN
# and cross-compiled targets into GOBIN/linux_<arch>.
host_os_arch="$($MISE go env GOOS)_$($MISE go env GOARCH)"
for arch in amd64 arm64; do
  bindir=bin/linux_$arch
  [[ $host_os_arch == "linux_$arch" ]] && bindir=bin
  cp "$bindir/mattermost" "$bindir/mmctl" "$base/bin/"
  file "$base/bin/mattermost" | grep -q "$([[ $arch = amd64 ]] && echo x86-64 || echo aarch64)"
  rm -f "$base/prepackaged_plugins/com.mattermost.calls.tar.gz"
  if [[ -n $calls_bundle ]]; then
    calls_stage="$stage/calls-$arch"
    rm -rf "$calls_stage" && mkdir -p "$calls_stage"
    tar -xzf "$calls_bundle" -C "$calls_stage"
    calls_dir="$calls_stage/com.mattermost.calls"
    target_bin="plugin-linux-$arch"
    [[ -f "$calls_dir/server/dist/$target_bin" ]] || { echo "missing $target_bin in $calls_bundle" >&2; exit 1; }
    for f in "$calls_dir"/server/dist/plugin-*; do
      [[ $(basename "$f") == "$target_bin" ]] || rm -f "$f"
    done
    python3 -c '
import json, sys
p, plat, bin_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(p, "r", encoding="utf-8") as f:
    m = json.load(f)
m["server"]["executables"] = {plat: bin_path}
m["server"]["executable"] = ""
with open(p, "w", encoding="utf-8") as f:
    json.dump(m, f, indent=2)
    f.write("\n")
' "$calls_dir/plugin.json" "linux-$arch" "server/dist/$target_bin"
    COPYFILE_DISABLE=1 tar -C "$calls_stage" --no-xattrs -czf "$base/prepackaged_plugins/com.mattermost.calls.tar.gz" com.mattermost.calls 2>/dev/null \
      || COPYFILE_DISABLE=1 tar -C "$calls_stage" -czf "$base/prepackaged_plugins/com.mattermost.calls.tar.gz" com.mattermost.calls
  fi
  out="$OUT/bettermost-server-${VERSION}-linux-$arch.tar.gz"
  log "package $out"
  COPYFILE_DISABLE=1 tar -C "$stage" --no-xattrs -czf "$out" mattermost 2>/dev/null || COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out" mattermost
done
