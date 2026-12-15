#!/usr/bin/env bash
# Desktop for macOS: x64, arm64 and universal (.dmg + .zip), signed with Developer ID
# and notarized. Needs MAC_SIGN_IDENTITY (in the keychain) and either MAC_NOTARY_PROFILE
# (notarytool keychain profile) or an App Store Connect API key: APPLE_API_KEY (path to
# the .p8), APPLE_API_KEY_ID and APPLE_API_ISSUER (GitHub Actions). Locally, run from a GUI
# login session: over plain ssh codesign cannot reach the private key.
. "$(dirname "$0")/lib.sh"
need MAC_SIGN_IDENTITY
if [[ -n ${MAC_NOTARY_PROFILE:-} ]]; then
  notary=(--keychain-profile "$MAC_NOTARY_PROFILE")
  export APPLE_KEYCHAIN_PROFILE=$MAC_NOTARY_PROFILE
  unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
else
  need APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
  [[ -f $APPLE_API_KEY ]] || { echo "APPLE_API_KEY must be the path of the .p8 file" >&2; exit 1; }
  APPLE_API_KEY=$(cd "$(dirname "$APPLE_API_KEY")" && pwd)/$(basename "$APPLE_API_KEY")
  # electron-builder notarizes the apps with the same three variables (local.env does not export).
  export APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
  unset APPLE_KEYCHAIN_PROFILE
  notary=(--key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
fi
cd "$ROOT/desktop"
mac_version_args=()
if [[ -n $APP_VERSION ]]; then
  # The bundle versions must be X.Y.Z; CFBundleVersion comes from GITHUB_RUN_ID in Actions.
  mac_version_args=("-c.mac.bundleShortVersion=${APP_VERSION%%-*}")
  [[ -n ${GITHUB_RUN_ID:-} ]] || mac_version_args+=("-c.mac.bundleVersion=${APP_VERSION%%-*}")
fi
log "desktop: webpack production build ${APP_VERSION:-}"
$MISE npm run build-prod
log "desktop: package, sign and notarize macOS"
rm -rf release/mac* release/*/*.dmg release/*/*mac*.zip
CSC_NAME="$MAC_SIGN_IDENTITY" \
  $MISE npx electron-builder --mac zip dmg --x64 --arm64 --universal --publish=never \
    ${desktop_version_args[@]+"${desktop_version_args[@]}"} ${mac_version_args[@]+"${mac_version_args[@]}"}
for f in release/*/*.dmg; do
  log "notarize + staple $f"
  codesign -s "Developer ID Application: $MAC_SIGN_IDENTITY" --timestamp -f "$f"
  xcrun notarytool submit "$f" "${notary[@]}" --wait
  xcrun stapler staple "$f"
done
for app in release/mac*/*.app; do spctl -a -vv -t exec "$app"; done
cp release/*/*.dmg release/*/*mac*.zip "$OUT/"
