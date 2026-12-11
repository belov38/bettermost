#!/usr/bin/env bash
# Calls plugin bundle (all server platforms), installable via System Console > Plugins.
# The monorepo's tags are Bettermost versions, so the plugin version is set explicitly:
# the upstream Calls version it is based on, plus the Bettermost release as build metadata.
. "$(dirname "$0")/lib.sh"
CALLS_BASE=${CALLS_BASE:-2.0.16}
cd "$ROOT/plugins/calls"
log "calls: make dist ($CALLS_BASE+bettermost.${VERSION#v})"
rm -rf dist
$MISE make dist BUILD_TAG_CURRENT="v$CALLS_BASE+bettermost.${VERSION#v}"
rm -f "$OUT"/com.mattermost.calls-*.tar.gz
cp dist/*.tar.gz "$OUT/"
