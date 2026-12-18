#!/usr/bin/env bash
# Android release APK (arm64-v8a + armeabi-v7a in one APK), signed with the release key
# from ANDROID_KEYSTORE / ANDROID_KEYSTORE_PASS_FILE / ANDROID_KEY_ALIAS.
# Losing that keystore means existing installs can no longer be updated: back it up.
# No Firebase config is shipped, so push notifications do not work in this build.
. "$(dirname "$0")/lib.sh"
need ANDROID_KEYSTORE ANDROID_KEYSTORE_PASS_FILE ANDROID_KEY_ALIAS
ks=$ANDROID_KEYSTORE
pass_file=$ANDROID_KEYSTORE_PASS_FILE
[[ -f $ks && -f $pass_file ]] || { echo "missing $ks or $pass_file" >&2; exit 1; }
cd "$ROOT"
make setup-mobile setup-android
cd mobile
log "android: assembleRelease"
if [[ -n $APP_VERSION ]]; then export ORG_GRADLE_PROJECT_BETTERMOST_ANDROID_VERSION_NAME=$APP_VERSION; fi
log "android: versionName ${APP_VERSION:-from build.gradle}"
# Keep stable APKs, including RuStore, on their embedded bundle.
if [[ $VERSION == *-nightly.* || ${RUSTORE_ALPHA:-false} == true ]]; then
  # Gradle writes build outputs into node_modules/expo-updates. Resolve the
  # runtime first, while the native inputs still match the Expo publisher.
  EXPO_UPDATES_FINGERPRINT_OVERRIDE=$(
    $MISE npx --no-install expo-updates runtimeversion:resolve --platform android |
      $MISE node -p "JSON.parse(require('fs').readFileSync(0)).runtimeVersion"
  )
  [[ $EXPO_UPDATES_FINGERPRINT_OVERRIDE =~ ^[0-9a-f]{40}$ ]] || { echo "invalid Android OTA runtime" >&2; exit 1; }
  export EXPO_UPDATES_FINGERPRINT_OVERRIDE
  log "android: nightly OTA runtime $EXPO_UPDATES_FINGERPRINT_OVERRIDE"
  export ORG_GRADLE_PROJECT_BETTERMOST_UPDATES_CHANNEL=nightly
else
  export ORG_GRADLE_PROJECT_BETTERMOST_UPDATES_CHANNEL=disabled
fi
cd android
ORG_GRADLE_PROJECT_MATTERMOST_RELEASE_STORE_FILE="$ks" \
ORG_GRADLE_PROJECT_MATTERMOST_RELEASE_KEY_ALIAS="$ANDROID_KEY_ALIAS" \
ORG_GRADLE_PROJECT_MATTERMOST_RELEASE_PASSWORD="$(cat "$pass_file")" \
  $MISE ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a
apk=$(ls app/build/outputs/apk/release/*.apk | head -1)
apksigner=$(ls -d "${ANDROID_HOME:-/nonexistent}"/build-tools/*/apksigner 2>/dev/null | tail -1 || true)
[[ -z $apksigner ]] && apksigner=$(ls -d "$HOME/Library/Android/sdk"/build-tools/*/apksigner | tail -1)
$MISE "$apksigner" verify --print-certs "$apk" | grep -E 'Signer #1 certificate (DN|SHA-256)'
# A tag older than the BETTERMOST_ANDROID_VERSION_NAME property keeps build.gradle's versionName.
if [[ -n $APP_VERSION ]]; then
  built=$($MISE "$(dirname "$apksigner")/aapt2" dump badging "$apk" | sed -n "s/.*versionName='\([^']*\)'.*/\1/p" | head -1)
  if [[ $built != "$APP_VERSION" ]]; then
    echo "::warning::APK versionName is '$built', not $APP_VERSION (build.gradle at this tag ignores BETTERMOST_ANDROID_VERSION_NAME)" >&2
  fi
fi
cp "$apk" "$OUT/bettermost-android-$VERSION.apk"
