# Bettermost Release & Store Publishing Checklist

This checklist covers everything required to build, sign, verify, and publish **Bettermost** independently across:

- **Apple App Store** (iOS / iPadOS)
- **Google Play Store** (Android)
- **Desktop** (macOS DMG & Mac App Store, Windows MSI/ZIP, Linux `.deb`/`.rpm`/`.AppImage`/`.flatpak`)
- **Self-Hosted Server, Webapp, Calls Plugin & Push Proxy**

---

## 1. Centralized Brand Identity

All default Bettermost brand values, bundle IDs, URL schemes, and links are cataloged in [`branding.config.json`](../branding.config.json).

If you decide to rename the product or move to a different domain later, update `branding.config.json` first and sync the files listed in the table below.

### Master Identifier Table

| Platform / Component | Key | Bettermost Value | Where Configured |
|---|---|---|---|
| **Brand** | Product Name | `Bettermost` | `branding.config.json`, `mobile/app.json`, `desktop/package.json`, `server/public/model/config.go` |
| **Deep Link Scheme** | Custom URL Scheme | `bettermost://` | `mobile/ios/Mattermost/Info.plist`, `mobile/android/app/src/main/AndroidManifest.xml`, `mobile/app.json`, `desktop/electron-builder.ts`, `desktop/src/common/constants.ts`, `desktop/src/common/config/buildConfig.ts`, `webapp/channels/src/packages/mattermost-redux/src/constants/general.ts` |
| **Mobile SSO Scheme** | Release / Beta Auth Scheme | `bmauth://` / `bmauthbeta://` | `mobile/assets/base/config.json`, `mobile/ios/Mattermost/Info.plist`, `mobile/android/app/src/main/AndroidManifest.xml`, `server/public/model/config.go` (`GetDefaultAppCustomURLSchemes`) |
| **iOS Main App** | `PRODUCT_BUNDLE_IDENTIFIER` | `org.bettermost.mobile` (beta: `org.bettermost.mobile.beta`) | `mobile/ios/Mattermost.xcodeproj/project.pbxproj`, `mobile/fastlane/.env.ios.*` |
| **iOS NotificationService** | Extension Bundle ID | `org.bettermost.mobile.NotificationService` | `mobile/ios/Mattermost.xcodeproj/project.pbxproj`, `mobile/fastlane/.env.ios.*` |
| **iOS Share Extension** | Extension Bundle ID | `org.bettermost.mobile.Share` | `mobile/ios/Mattermost.xcodeproj/project.pbxproj`, `mobile/fastlane/.env.ios.*` |
| **iOS App Group** | Shared Container | `group.org.bettermost.mobile` (beta: `group.org.bettermost.mobile.beta`) | `mobile/ios/Mattermost/Info.plist`, `mobile/ios/Mattermost/Mattermost.entitlements`, `mobile/ios/NotificationService/*`, `mobile/ios/MattermostShare/*` |
| **iOS Keychain Group** | Keychain Access Group | `$(AppIdentifierPrefix)org.bettermost.mobile` | `mobile/ios/Mattermost/Mattermost.entitlements` |
| **iOS iCloud Container** | Ubiquity Container | `iCloud.$(CFBundleIdentifier)` (`iCloud.org.bettermost.mobile`) | `mobile/ios/Mattermost/Mattermost.entitlements`, `mobile/fastlane/.env.ios.*` |
| **Android App** | `applicationId` & `namespace` | `org.bettermost.mobile` (beta: `org.bettermost.mobile.beta`) | `mobile/android/app/build.gradle`, `mobile/android/app/src/main/java/app/bettermost/mobile/*`, `mobile/android/app/google-services.json.example` |
| **Android FileProvider** | Provider Authority | `${applicationId}.provider` (`org.bettermost.mobile.provider`) | `mobile/android/app/src/main/AndroidManifest.xml` |
| **Android Share** | Task Affinity | `org.bettermost.mobile.share` | `mobile/android/app/src/main/AndroidManifest.xml` |
| **Desktop** | `appId` (macOS / MAS / Win / Linux) | `org.bettermost.desktop` | `desktop/electron-builder.ts`, `desktop/package.json` (`desktopName`), `desktop/src/main/app/initialize.ts`, `desktop/src/main/notifications/dnd-windows.ts`, `desktop/src/main/utils.ts` |
| **Desktop** | Package / Executable Name | `bettermost-desktop` | `desktop/package.json` (`name`), `desktop/electron-builder.ts` (`linux.executableName`) |
| **Desktop Windows** | MSI `upgradeCode` GUID | `{4A7E9C12-8B3F-4D6A-9E21-7C5F0B8A3D4E}` | `desktop/electron-builder.ts` |
| **Desktop Windows** | GPO Registry Policy Path | `SOFTWARE\Policies\Bettermost` | `desktop/src/common/config/policyConfigLoader.ts`, `desktop/resources/windows/gpo/mattermost.admx` |
| **Push Proxy** | APNs Topic (`apple_rn` / `apple_rnbeta`) | `org.bettermost.mobile` / `org.bettermost.mobile.beta` | `push-proxy/config/mattermost-push-proxy.sample.json` |
| **User-Agent** | Mobile / Desktop / Server Bot | `Bettermost Mobile/<ver>`, `Bettermost/<ver>`, `Bettermost-Bot/1.1` | `mobile/app/managers/network_manager.ts`, `desktop/src/main/utils.ts`, `server/public/shared/httpservice/client.go` |

> **Note on Internal Compatibility IDs:** Internal Go module paths (`github.com/mattermost/mattermost/...`) and server plugin IDs (`com.mattermost.calls`, `com.mattermost.apps`, `com.mattermost.nps`) are intentionally preserved so API, WebSocket, and plugin compatibility remain intact. None of these are exposed as store identifiers or user-facing brand marks.

---

## 2. Secrets, Certificates & Accounts to Provision

Before cutting a production release, provision the following credentials in your Apple, Google, Firebase, and CI accounts (never commit secrets to Git):

### Apple (iOS App Store & macOS)

- [ ] **Apple Developer Program membership** & **Team ID** (10-character ID; `DEVELOPMENT_TEAM` in `project.pbxproj` is intentionally blank `""`).
- [ ] **App IDs (Identifiers) in Apple Developer Portal:**
  - `org.bettermost.mobile` — Capabilities: **App Groups** (`group.org.bettermost.mobile`), **Push Notifications**, **iCloud** (`iCloud.org.bettermost.mobile`), **Communication Notifications**, **Access Wi-Fi Information** (if keeping Wi-Fi SSID session attributes), and optionally **Associated Domains** (if configuring Universal Links).
  - `org.bettermost.mobile.NotificationService` — Capabilities: **App Groups** (`group.org.bettermost.mobile`).
  - `org.bettermost.mobile.Share` — Capabilities: **App Groups** (`group.org.bettermost.mobile`), **Access Wi-Fi Information** (if enabled on main app).
  - `org.bettermost.desktop` (if publishing to **Mac App Store**).
- [ ] **Provisioning Profiles:**
  - App Store Distribution profiles for all 3 iOS bundle IDs (configure via Fastlane `match` or Xcode automatic signing).
  - Mac App Store profile saved as `desktop/mas.provisionprofile` (and replace `YOUR_APPLE_TEAM_ID` in `desktop/resources/mac/entitlements.mas.plist` with your actual Apple Team ID).
- [ ] **Signing & Notarization Credentials:**
  - iOS Distribution certificate (or App Store Connect API Key `.p8`: Issuer ID, Key ID, Private Key).
  - macOS **Developer ID Application** certificate (for direct DMG/ZIP distribution) + `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (or API Key) for `notarytool` notarization.
  - **APNs Authentication Key (`.p8`)** + Key ID + Team ID for `push-proxy`.

### Google Play & Firebase (Android)

- [ ] **Android Release Upload Keystore** (`.jks` / `.keystore`):
  ```sh
  keytool -genkeypair -v -storetype PKCS12 \
    -keystore bettermost-upload.keystore \
    -alias bettermost-upload \
    -keyalg RSA -keysize 2048 -validity 10000
  ```
- [ ] **Gradle Signing Properties** (pass via `~/.gradle/gradle.properties` or `-P` flags in CI):
  - `BETTERMOST_RELEASE_STORE_FILE`
  - `BETTERMOST_RELEASE_STORE_PASSWORD`
  - `BETTERMOST_RELEASE_KEY_ALIAS`
  - `BETTERMOST_RELEASE_KEY_PASSWORD`
- [ ] **Google Play Console** app created with package name `org.bettermost.mobile`, plus Play App Signing enrolled and a **Service Account JSON** (`SUPPLY_JSON_KEY`) for Fastlane `supply`.
- [ ] **Firebase Project** (FCM):
  - Register Android app `org.bettermost.mobile` (and optionally `org.bettermost.mobile.beta`).
  - Download `google-services.json` and place at `mobile/android/app/google-services.json` (gitignored).
  - Generate a **Firebase Admin SDK Service Account JSON** for `push-proxy` (`AndroidPushSettings[].ServiceFileLocation`).

### Windows & Linux (Desktop)

- [ ] **Windows Code Signing** (recommended to avoid SmartScreen warnings):
  - Either standard `.pfx` (`CSC_LINK`, `CSC_KEY_PASSWORD`) or **Azure Trusted Signing** (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CERT_PROFILE_NAME`, `AZURE_CODE_SIGNING_ACCOUNT_NAME`, `AZURE_SIGN_ENDPOINT`, `AZURE_PUBLISHER_NAME`).
- [ ] **Auto-Update Hosting (Optional):**
  - By default `desktop/src/common/config/buildConfig.ts` has `enableUpdateNotifications: false` and empty `updateNotificationURL`, `macAppStoreUpdateURL`, and `windowsStoreUpdateURL`.
  - Once you publish to Mac App Store / Microsoft Store or host a `latest.txt` update feed, populate those fields in `desktop/src/common/config/buildConfig.ts`.

### Self-Hosted Push Proxy & Server

- [ ] Copy `push-proxy/config/mattermost-push-proxy.sample.json` to `mattermost-push-proxy.json`, set:
  - `ApplePushSettings` (`Type: "apple_rn"`): `ApplePushTopic: "org.bettermost.mobile"`, `AppleAuthKeyFile`, `AppleAuthKeyID`, `AppleTeamID`.
  - `AndroidPushSettings` (`Type: "android_rn"`): `ServiceFileLocation` pointing to your Firebase Admin Service Account JSON.
- [ ] Deploy your Push Proxy at e.g. `https://push.yourdomain.com` and configure your Bettermost server:
  - `EmailSettings.SendPushNotifications = true`
  - `EmailSettings.PushNotificationServer = "https://push.yourdomain.com"`

---

## 3. App Store & Google Play Compliance Audit

### Already Completed in This Branch

- [x] **No Mattermost bundle IDs, App Groups, Team IDs, or store IDs** in iOS/Android/Desktop release configs (removed `com.mattermost.*`, `UQ8HT4Q2XM`, MAS ID `id1614666244`, MS Store ID `XP8BR8MH3LPKLT`, MSI `upgradeCode`).
- [x] **No Mattermost telemetry / third-party tracking** enabled by default:
  - Mobile: `RudderApiKey: ""`, `SentryEnabled: false`, `SentryDsnIos: ""`, `SentryDsnAndroid: ""`, `INTUNE_ENABLED=false` (removed Mattermost Intune Client IDs and Sentry orgs).
  - Desktop: `__SENTRY_DSN__` defaults to `""`; removed `community.mattermost.com` ping and `releases.mattermost.com` update checks.
  - Server: `LogSettings.EnableDiagnostics` defaults to `false`; `ServiceSettings.EnableSecurityFixAlert` defaults to `false` with `PropSecurityURL = ""`; `AnnouncementSettings.NoticesURL` defaults to `""`; `EmailSettings.PushNotificationServer` defaults to `""` (removed `push-test.mattermost.com`); Mattermost Cloud URLs cleared.
- [x] **iOS Privacy Manifests (`PrivacyInfo.xcprivacy`)** present for Main App, `NotificationService`, and `MattermostShare` with explicit `NSPrivacyTracking = false`, `NSPrivacyTrackingDomains = []`, `NSPrivacyCollectedDataTypes = []`, and Required Reason APIs (`SystemBootTime`, `FileTimestamp`, `DiskSpace`, `UserDefaults`).
- [x] **iOS Permission Usage Descriptions** in `mobile/ios/Mattermost/Info.plist` all reference **Bettermost** (no `Mattermost` or `$(PRODUCT_NAME)` leaks).
- [x] **Android Foreground Service compliance:** `FOREGROUND_SERVICE_MICROPHONE` (Calls) and `FOREGROUND_SERVICE_DATA_SYNC` (Share uploads) are declared; `FOREGROUND_SERVICE_SPECIAL_USE` from `react-native-nitro-bg-timer-plus` is stripped via `tools:node="remove"`. Firebase Analytics collection is deactivated (`firebase_analytics_collection_deactivated = true`).
- [x] **Open-Source Legal Attribution:** `LICENSE.txt` and `NOTICE.txt` are retained in root and every component, and About dialogs credit Mattermost, Inc. under AGPL v3 / Apache 2.0 while clearly identifying the product as **Bettermost** (independent fork, not affiliated with Mattermost, Inc.).

### Items to Verify Before Store Submission

- [ ] **Privacy Policy & Terms of Service URLs:** Publish live pages at `https://bettermost.org/privacy` and `https://bettermost.org/terms` (or update `branding.config.json`, `mobile/app/constants/about_links.ts`, `webapp/channels/src/utils/constants.tsx`, and `server/public/model/config.go` to your actual domain). Both Apple App Store and Google Play reject apps whose Privacy Policy URL returns 404.
- [ ] **Account Deletion (Apple Guideline 5.1.1(v) / Google Play Policy):** Because Bettermost connects to self-hosted servers managed by organizations, document in App Review Notes that accounts are provisioned/managed by each user's self-hosted server administrator (or enable account deactivation if offering a hosted public instance).
- [ ] **Demo Server Credentials for Reviewers:** Provide Apple & Google reviewers with a working test server URL and non-admin demo account credentials in App Review Notes.
- [ ] **ATS (`NSAllowsArbitraryLoads`) & Android `usesCleartextTraffic`:** Enabled so users can connect to self-hosted enterprise/LAN instances over HTTP or private CAs. Include a short justification in App Store Review Notes ("Users connect to arbitrary self-hosted Bettermost servers, including internal/LAN servers").
- [ ] **Optional Location / Wi-Fi Permission Audit:** `NSLocationWhenInUseUsageDescription` + `com.apple.developer.networking.wifi-info` (iOS) and `ACCESS_FINE_LOCATION` (Android) are present for optional Wi-Fi SSID session attributes. If you do not use Wi-Fi SSID session attributes, remove them before submission so neither Apple nor Google asks for location permission justification.
- [ ] **Google Play Data Safety Form & Foreground Service Declaration:**
  - Declare that Bettermost does not sell user data or collect third-party analytics/advertising data, and that messages/files are transmitted strictly to the user's chosen self-hosted server (encrypted in transit over HTTPS when configured).
  - In Play Console → App Content → Foreground Service permissions, declare `microphone` (active voice calls) and `dataSync` (uploading shared attachments from Share Extension).
- [ ] **Universal Links / App Links (Optional):** If you want `https://your-server.example.com/...` URLs to open directly in the mobile app, host `/.well-known/apple-app-site-association` (with `<TEAM_ID>.org.bettermost.mobile`) and `/.well-known/assetlinks.json` (with `org.bettermost.mobile` + Play App Signing SHA-256 fingerprint), and add `com.apple.developer.associated-domains` to `Mattermost.entitlements`.

---

## 4. Release Build Commands

Run all commands from the repository root (`bettermost/`) unless noted otherwise.

### 4.1 Mobile — iOS (`.ipa` for App Store / TestFlight)

```sh
# 1. Install JS dependencies and CocoaPods
make setup-mobile
make setup-ios

# 2. Archive release build (replace YOUR_TEAM_ID with your Apple Team ID)
cd mobile
xcodebuild -workspace ios/Mattermost.xcworkspace \
  -scheme Mattermost \
  -configuration Release \
  -sdk iphoneos \
  -archivePath ios/build/Bettermost.xcarchive \
  DEVELOPMENT_TEAM=YOUR_TEAM_ID \
  archive

# 3. Export signed App Store IPA (provide an ExportOptions.plist with method=app-store-connect)
xcodebuild -exportArchive \
  -archivePath ios/build/Bettermost.xcarchive \
  -exportOptionsPlist ios/ExportOptions.plist \
  -exportPath ios/build/export

# Or via Fastlane (after configuring Match & App Store Connect env vars):
# bundle exec fastlane ios build --env ios.release
```

### 4.2 Mobile — Android (`.aab` for Google Play / `.apk` for Direct Distribution)

```sh
# Ensure mobile/android/app/google-services.json is your real Firebase config
cd mobile/android

# Signed Android App Bundle (.aab) for Google Play
mise exec -- ./gradlew bundleRelease \
  -PBETTERMOST_RELEASE_STORE_FILE=/path/to/bettermost-upload.keystore \
  -PBETTERMOST_RELEASE_STORE_PASSWORD="$STORE_PASSWORD" \
  -PBETTERMOST_RELEASE_KEY_ALIAS="bettermost-upload" \
  -PBETTERMOST_RELEASE_KEY_PASSWORD="$KEY_PASSWORD"
# Output: mobile/android/app/build/outputs/bundle/release/app-release.aab

# Signed per-ABI APKs for direct distribution
mise exec -- ./gradlew assembleRelease -PseparateApk=true \
  -PBETTERMOST_RELEASE_STORE_FILE=/path/to/bettermost-upload.keystore \
  -PBETTERMOST_RELEASE_STORE_PASSWORD="$STORE_PASSWORD" \
  -PBETTERMOST_RELEASE_KEY_ALIAS="bettermost-upload" \
  -PBETTERMOST_RELEASE_KEY_PASSWORD="$KEY_PASSWORD"
# Output: mobile/android/app/build/outputs/apk/release/*.apk
```

### 4.3 Desktop — macOS / Windows / Linux

```sh
cd desktop

# macOS DMG + ZIP (universal; requires Developer ID cert + notarization env vars)
mise exec -- npm run build-prod
mise exec -- npx electron-builder --mac dmg zip --universal --publish=never

# Mac App Store (.pkg; requires mas.provisionprofile & Team ID in resources/mac/entitlements.mas.plist)
mise exec -- npm run package:mas

# Windows MSI + ZIP (x64 & arm64; run on Windows or with Wine/WiX)
mise exec -- npm run package:windows

# Linux .deb / .rpm / .AppImage / .flatpak / .tar.gz (run on Linux)
mise exec -- npm run package:linux
```

### 4.4 Self-Hosted Server, Webapp, Calls Plugin & Push Proxy

```sh
# Build server, webapp, desktop (unsigned), calls plugin, and push-proxy
make build

# Individual targets:
make build-server      # server/bin/mattermost, server/bin/mmctl
make build-webapp      # webapp/channels/dist/ (includes manifest.json & root.html)
make build-calls       # plugins/calls/server & plugins/calls/webapp
make build-push-proxy  # push-proxy/bin/mattermost-push-proxy
```

---

## 5. Pre-Release Audit Command

Run this quick audit before every release tag to confirm no Mattermost store identifiers, URL schemes, or hardcoded Mattermost infrastructure URLs crept back in:

```sh
git grep -n "com\.mattermost\.rn\|com\.Mattermost\.Desktop\|Mattermost\.Desktop\|mattermost://\|mmauth://\|mmauthbeta://\|releases\.mattermost\.com\|push-test\.mattermost\.com\|UQ8HT4Q2XM\|id1614666244\|XP8BR8MH3LPKLT\|8523DAF0-699D-4CC7-9A65-C5E696A9DE6D" \
  -- ':!*.lock' ':!package-lock.json' ':!Podfile.lock' ':!*.gradle.lockfile' \
     ':!*.test.*' ':!*_test.go' ':!*.snap' ':!*/test/*' ':!docs/RELEASE_CHECKLIST.md' \
     ':!e2e-tests/*' ':!mobile/detox/*' ':!.github/upstream-disabled/*'
```
