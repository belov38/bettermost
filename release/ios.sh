#!/usr/bin/env bash
# iOS TestFlight archive + upload using Apple Cloud-Managed Distribution signing
# (no local .p12 certificate or keychain setup required).
#
# Required env (or release/local.env) when UPLOAD=1 (default):
#   APPLE_TEAM_ID       10-character Apple Developer Team ID
#   APPLE_API_KEY_ID    App Store Connect API Key ID
#   APPLE_API_ISSUER    App Store Connect API Issuer UUID
#   APPLE_API_KEY_PATH  path to AuthKey_<ID>.p8 (or APPLE_API_KEY with PEM contents)
#
# Optional:
#   UPLOAD=0                  archive only (ad-hoc, no upload to TestFlight)
#   IOS_BUNDLE_ID             default org.bettermost.mobile
#   BUILD_NUMBER              explicit CFBundleVersion override (else max(ASC, local, LAST_UPLOADED_BUILD) + 1)
#   MARKETING_VERSION         explicit CFBundleShortVersionString override (defaults to VERSION on vX.Y.Z tags)
#   SKIP_SETUP=1              skip `make setup-mobile setup-ios` (e.g. when CI already ran cached setup)
#   ARCHIVE_PATH              output .xcarchive path (defaults to temp dir, cleaned on exit)
#   XCODE_CAS_PATH            optional Xcode compilation cache path
#   UPDATES_CHANNEL           set to nightly for TestFlight (default: disabled)
. "$(dirname "$0")/lib.sh"

UPLOAD=${UPLOAD:-1}
IOS_BUNDLE_ID=${IOS_BUNDLE_ID:-org.bettermost.mobile}
SKIP_SETUP=${SKIP_SETUP:-0}
orig_pwd=$PWD

abs_path() {
  case $1 in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s/%s\n' "$orig_pwd" "$1" ;;
  esac
}

work_dir=$(mktemp -d)
plist_backup="$work_dir/plists"
plists=(
  "$ROOT/mobile/ios/Mattermost/Info.plist"
  "$ROOT/mobile/ios/NotificationService/Info.plist"
  "$ROOT/mobile/ios/MattermostShare/Info.plist"
)

expo_plist="$ROOT/mobile/ios/Mattermost/Supporting/Expo.plist"

cleanup() {
  if [[ -d $plist_backup ]]; then
    for i in "${!plists[@]}"; do
      [[ -f "$plist_backup/$i.plist" ]] && cp "$plist_backup/$i.plist" "${plists[$i]}"
    done
    [[ -f "$plist_backup/Expo.plist" ]] && cp "$plist_backup/Expo.plist" "$expo_plist"
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

key_path=
if [[ -n ${APPLE_API_KEY_PATH:-} ]]; then
  [[ -f $APPLE_API_KEY_PATH ]] || { echo "missing APPLE_API_KEY_PATH: $APPLE_API_KEY_PATH" >&2; exit 1; }
  key_path=$(abs_path "$APPLE_API_KEY_PATH")
elif [[ -n ${APPLE_API_KEY:-} ]]; then
  key_path="$work_dir/AuthKey_${APPLE_API_KEY_ID:-key}.p8"
  (umask 077; printf '%s\n' "$APPLE_API_KEY" > "$key_path")
fi

if [[ $UPLOAD == 1 ]]; then
  need APPLE_TEAM_ID APPLE_API_KEY_ID APPLE_API_ISSUER
  [[ -n $key_path ]] || { echo "set APPLE_API_KEY_PATH or APPLE_API_KEY (see release/local.env.example)" >&2; exit 1; }
else
  APPLE_TEAM_ID=${APPLE_TEAM_ID:-0000000000}
fi
[[ $APPLE_TEAM_ID =~ ^[A-Z0-9]{10}$ ]] || { echo "invalid APPLE_TEAM_ID '$APPLE_TEAM_ID': expected 10 uppercase alphanumeric characters" >&2; exit 1; }

if [[ $SKIP_SETUP != 1 ]]; then
  log "ios: setup mobile + pods"
  (cd "$ROOT" || exit 1 && MISE_DISABLE_TOOLS=java make setup-mobile setup-ios)
fi

cd "$ROOT" || exit 1
if [[ -n ${BUILD_NUMBER:-} ]]; then
  build_number=$(cd "$ROOT/mobile" && MISE_DISABLE_TOOLS=java $MISE node "$ROOT/release/asc-next-build-number.mjs" --override "$BUILD_NUMBER")
elif [[ -n $key_path && -n ${APPLE_API_KEY_ID:-} && -n ${APPLE_API_ISSUER:-} ]]; then
  build_number=$(
    cd "$ROOT/mobile" && \
    ASC_BUNDLE_ID="$IOS_BUNDLE_ID" \
    APPLE_API_KEY_ID="$APPLE_API_KEY_ID" \
    APPLE_API_ISSUER="$APPLE_API_ISSUER" \
    APPLE_API_KEY_PATH="$key_path" \
    LAST_UPLOADED_BUILD="${LAST_UPLOADED_BUILD:-}" \
    MISE_DISABLE_TOOLS=java $MISE node "$ROOT/release/asc-next-build-number.mjs"
  )
else
  build_number=$(
    cd "$ROOT/mobile" && \
    LAST_UPLOADED_BUILD="${LAST_UPLOADED_BUILD:-}" \
    MISE_DISABLE_TOOLS=java $MISE node "$ROOT/release/asc-next-build-number.mjs" --local-only
  )
fi

marketing_version=${MARKETING_VERSION:-}
if [[ -z $marketing_version && $VERSION =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
  marketing_version=${BASH_REMATCH[1]}
fi
if [[ -n $marketing_version && ! $marketing_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "invalid MARKETING_VERSION '$marketing_version': expected X.Y.Z" >&2
  exit 1
fi
# MattermostShare uses GENERATE_INFOPLIST_FILE=YES with MARKETING_VERSION=1.0 in pbxproj,
# so pass the parent app's short version to xcodebuild so extensions match the parent app.
effective_marketing_version=${marketing_version:-$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$ROOT/mobile/ios/Mattermost/Info.plist")}

# The OTA runtime version is a fingerprint of the native project. Take it before the plists
# below are stamped, so the binary matches what `eas update` computes on a clean checkout.
UPDATES_CHANNEL=${UPDATES_CHANNEL:-disabled}
if [[ $UPDATES_CHANNEL == nightly ]]; then
  EXPO_UPDATES_FINGERPRINT_OVERRIDE=$(
    cd "$ROOT/mobile"
    MISE_DISABLE_TOOLS=java $MISE npx --no-install expo-updates runtimeversion:resolve --platform ios |
      MISE_DISABLE_TOOLS=java $MISE node -p "JSON.parse(require('fs').readFileSync(0)).runtimeVersion"
  )
  [[ $EXPO_UPDATES_FINGERPRINT_OVERRIDE =~ ^[0-9a-f]{40}$ ]] || { echo "invalid OTA runtime" >&2; exit 1; }
  export EXPO_UPDATES_FINGERPRINT_OVERRIDE
  log "ios: OTA runtime $EXPO_UPDATES_FINGERPRINT_OVERRIDE, channel $UPDATES_CHANNEL"
fi

log "ios: stamping CFBundleVersion=$build_number${marketing_version:+ CFBundleShortVersionString=$marketing_version}"
mkdir -p "$plist_backup"
for i in "${!plists[@]}"; do
  cp "${plists[$i]}" "$plist_backup/$i.plist"
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $build_number" "${plists[$i]}"
  if [[ -n $marketing_version ]]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $marketing_version" "${plists[$i]}"
  fi
done
cp "$expo_plist" "$plist_backup/Expo.plist"
if [[ $UPDATES_CHANNEL == nightly ]]; then
  /usr/libexec/PlistBuddy -c "Set :EXUpdatesEnabled true" "$expo_plist"
fi

default_archive="$work_dir/Bettermost.xcarchive"
[[ $UPLOAD != 1 ]] && default_archive="$OUT/Bettermost-$VERSION.xcarchive"
archive_path=$(abs_path "${ARCHIVE_PATH:-$default_archive}")
rm -rf "$archive_path"
build_number_out=
[[ -n ${BUILD_NUMBER_OUT:-} ]] && build_number_out=$(abs_path "$BUILD_NUMBER_OUT")

# Ad-hoc archive with entitlements preserved; -exportArchive re-signs via Apple's
# Cloud-Managed Distribution certificate (no local .p12 or keychain required).
archive_args=(
  -workspace ios/Mattermost.xcworkspace
  -scheme Mattermost
  -configuration Release
  -destination "generic/platform=iOS"
  -archivePath "$archive_path"
  CODE_SIGN_STYLE=Manual
  CODE_SIGN_IDENTITY="-"
  PROVISIONING_PROFILE_SPECIFIER=""
  PROVISIONING_PROFILE_REQUIRED=NO
  PROVISIONING_PROFILE_SUPPORTED=NO
  AD_HOC_CODE_SIGNING_ALLOWED=YES
  CODE_SIGNING_REQUIRED=NO
  DEVELOPMENT_TEAM="$APPLE_TEAM_ID"
  AppIdentifierPrefix="${APPLE_TEAM_ID}."
  TeamIdentifierPrefix="${APPLE_TEAM_ID}."
  CURRENT_PROJECT_VERSION="$build_number"
  MARKETING_VERSION="$effective_marketing_version"
)
if [[ -n ${XCODE_CAS_PATH:-} ]]; then
  archive_args+=(
    COMPILATION_CACHE_ENABLE_CACHING=YES
    COMPILATION_CACHE_CAS_PATH="$XCODE_CAS_PATH"
  )
fi

log "ios: archive ($IOS_BUNDLE_ID build $build_number)"
(cd "$ROOT/mobile" && MISE_DISABLE_TOOLS=java $MISE xcodebuild archive "${archive_args[@]}")

if [[ -n $build_number_out ]]; then
  printf '%s\n' "$build_number" > "$build_number_out"
fi

if [[ $UPLOAD != 1 ]]; then
  log "ios: UPLOAD=0, skipping TestFlight export/upload (archive at $archive_path)"
  exit 0
fi

export_plist="$work_dir/ExportOptions.plist"
cat > "$export_plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>destination</key>
  <string>upload</string>
  <key>method</key>
  <string>app-store-connect</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${APPLE_TEAM_ID}</string>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

log "ios: export + upload to TestFlight ($IOS_BUNDLE_ID build $build_number)"
for attempt in 1 2; do
  rm -rf "$work_dir/export"
  if xcodebuild -exportArchive \
    -archivePath "$archive_path" \
    -exportPath "$work_dir/export" \
    -exportOptionsPlist "$export_plist" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$key_path" \
    -authenticationKeyID "$APPLE_API_KEY_ID" \
    -authenticationKeyIssuerID "$APPLE_API_ISSUER"; then
    break
  fi
  if (( attempt == 2 )); then
    exit 1
  fi
  log "ios: exportArchive failed (attempt $attempt/2); retrying in 15s"
  sleep 15
done
