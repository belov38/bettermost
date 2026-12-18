#!/usr/bin/env bash
# Build a signed RuStore APK, or verify an existing one before uploading it.
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }

mode=${1:-}
code=${2:-}
case "$mode:$#" in
  build:2|verify:3) ;;
  *) die "Usage: $0 build VERSION_CODE | verify VERSION_CODE APK" ;;
esac
if [[ ! $code =~ ^[1-9][0-9]{0,9}$ ]] || ((code > 2100000000)); then
  die "VERSION_CODE must be an integer from 1 through 2100000000"
fi

here=$(cd "$(dirname "$0")" && pwd)
VERSION=dev
OUT=${OUT:-$here/out/rustore}
# shellcheck source=release/lib.sh
. "$here/lib.sh"
need ANDROID_KEYSTORE ANDROID_KEYSTORE_PASS_FILE ANDROID_KEY_ALIAS
[[ -r $ANDROID_KEYSTORE && -r $ANDROID_KEYSTORE_PASS_FILE ]] ||
  die "Android release keystore or password file is unreadable"

export ANDROID_HOME=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
tools="$ANDROID_HOME/build-tools/36.0.0"

verify_apk() {
  local apk=$1 badging manifest signer expected_signer
  [[ -f $apk ]] || die "APK not found: $apk"
  [[ -x $tools/apksigner && -x $tools/aapt ]] ||
    die "Install Android SDK build-tools;36.0.0 or set ANDROID_HOME"
  signer=$("$tools/apksigner" verify --print-certs "$apk" |
    awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ {digest=$NF; count++}
      END {if (count != 1) exit 1; print tolower(digest)}') ||
    die "Expected an APK with one valid signing certificate"
  expected_signer=$(mise exec java@temurin-17 -- keytool -exportcert \
    -keystore "$ANDROID_KEYSTORE" -alias "$ANDROID_KEY_ALIAS" \
    -storepass:file "$ANDROID_KEYSTORE_PASS_FILE" | shasum -a 256 | awk '{print $1}') ||
    die "Could not read the configured Android signing certificate"
  [[ $signer == "$expected_signer" ]] ||
    die "APK signer does not match the configured Android release key"

  badging=$("$tools/aapt" dump badging "$apk")
  [[ $badging == *"package: name='org.bettermost.mobile' versionCode='$code' "* ]] ||
    die "APK must use org.bettermost.mobile and versionCode $code"
  manifest=$("$tools/aapt" dump xmltree "$apk" AndroidManifest.xml)
  [[ $manifest == *'org.bettermost.mobile.push.RuStorePushMessagingService'* ]] ||
    die "RuStorePushMessagingService is missing from the APK"

  if [[ ${RUSTORE_ALPHA:-false} == true ]]; then
    # Check the packaged Android boolean, not just the Gradle input.
    grep -F -A1 '="expo.modules.updates.ENABLED"' <<< "$manifest" | grep -Eq 'android:value.*\(type 0x12\)0xffffffff' ||
      die "Expo updates are disabled in the Alpha APK"
    local runtime
    runtime=$(unzip -p "$apk" assets/fingerprint)
    [[ $runtime =~ ^[0-9a-f]{40}$ ]] || die "Missing Expo runtime fingerprint"
    printf 'expoChannel=nightly\nandroidRuntime=%s\n' "$runtime"
  fi
  printf 'versionCode=%s\nsigningSha256=%s\n' "$code" "$signer"
}

if [[ $mode == verify ]]; then
  verify_apk "$3"
  exit
fi

need RUSTORE_PROJECT_ID
[[ -n ${RUSTORE_PROJECT_ID//[[:space:]]/} ]] || die "RUSTORE_PROJECT_ID is blank"
# release/ may come from a newer commit than the one being built (CI overlays it).
git -C "$ROOT" diff --quiet HEAD -- . ':!release' || die "Build the RuStore APK from a clean Git checkout"
source_commit=$(git -C "$ROOT" rev-parse HEAD)

destination="$OUT/$code"
lock="$OUT/.rustore-$code.lock"
mkdir "$lock" || die "A RuStore build for versionCode $code is already running"
staging=
cleanup() {
  [[ -z $staging ]] || rm -rf -- "$staging"
  rmdir "$lock"
}
trap cleanup EXIT
[[ ! -e $destination ]] || die "A verified artifact for versionCode $code already exists: $destination"
staging=$(mktemp -d "$OUT/.rustore-$code.XXXXXXXX")

# APP_VERSION (the release, X.Y.Z) passes through to android.sh as the versionName.
OUT="$staging" VERSION=dev APP_VERSION="${APP_VERSION:-}" RUSTORE_PROJECT_ID="$RUSTORE_PROJECT_ID" \
  ANDROID_KEYSTORE="$ANDROID_KEYSTORE" ANDROID_KEYSTORE_PASS_FILE="$ANDROID_KEYSTORE_PASS_FILE" \
  ANDROID_KEY_ALIAS="$ANDROID_KEY_ALIAS" ORG_GRADLE_PROJECT_BETTERMOST_ANDROID_VERSION_CODE="$code" "$here/android.sh"

apk="bettermost-rustore-$code.apk"
mv "$staging/bettermost-android-dev.apk" "$staging/$apk"
{
  printf 'gitCommit=%s\npackage=org.bettermost.mobile\npushProjectId=%s\n' "$source_commit" "$RUSTORE_PROJECT_ID"
  verify_apk "$staging/$apk"
} > "$staging/build-info.txt"
(cd "$staging" && shasum -a 256 "$apk" > SHA256SUMS)

mv "$staging" "$destination"
staging=
printf '%s\n' "$destination/$apk"
