#!/usr/bin/env bash
# Desktop for macOS: x64, arm64 and universal (.dmg + .zip), signed with Developer ID
# and notarized. Needs MAC_SIGN_IDENTITY (in the keychain) and MAC_NOTARY_PROFILE
# (notarytool keychain profile). Run from a GUI login session: over plain ssh codesign
# cannot reach the private key.
. "$(dirname "$0")/lib.sh"
need MAC_SIGN_IDENTITY MAC_NOTARY_PROFILE
NOTARY_PROFILE=$MAC_NOTARY_PROFILE
cd "$ROOT/desktop"
log "desktop: webpack production build"
$MISE npm run build-prod
log "desktop: package, sign and notarize macOS"
rm -rf release/mac* release/*/*.dmg release/*/*mac*.zip
CSC_NAME="$MAC_SIGN_IDENTITY" APPLE_KEYCHAIN_PROFILE="$NOTARY_PROFILE" \
  $MISE npx electron-builder --mac zip dmg --x64 --arm64 --universal --publish=never
for f in release/*/*.dmg; do
  log "notarize + staple $f"
  codesign -s "Developer ID Application: $MAC_SIGN_IDENTITY" --timestamp -f "$f"
  xcrun notarytool submit "$f" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$f"
done
for app in release/mac*/*.app; do spctl -a -vv -t exec "$app"; done
cp release/*/*.dmg release/*/*mac*.zip "$OUT/"
