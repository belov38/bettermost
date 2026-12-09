#!/usr/bin/env bash
# Server for linux amd64/arm64: bettermost-server-<ver>-linux-<arch>.tar.gz with the
# webapp, config, i18n, templates and fonts (layout of upstream's `make package`,
# minus the prepackaged upstream plugins). Portable: no GNU sed needed.
. "$(dirname "$0")/lib.sh"
cd "$ROOT/webapp"
if [[ ${SKIP_WEBAPP:-} != 1 ]]; then log "webapp: build"; $MISE npm run build; fi
cd "$ROOT/server"
log "server: cross-compile"
$MISE make build-linux GOBIN="$PWD/bin" BUILD_ENTERPRISE=false BUILD_NUMBER="${VERSION#v}"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
base=$stage/mattermost
mkdir -p "$base/config" "$base/i18n" "$base/client" "$base/logs" "$base/bin"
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
  out="$OUT/bettermost-server-${VERSION}-linux-$arch.tar.gz"
  log "package $out"
  COPYFILE_DISABLE=1 tar -C "$stage" --no-xattrs -czf "$out" mattermost 2>/dev/null || COPYFILE_DISABLE=1 tar -C "$stage" -czf "$out" mattermost
done
