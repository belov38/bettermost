# Huawei Push Kit Setup (Android without Google Services)

Bettermost supports Huawei Push Kit (`huawei_rn`) as an Android push delivery provider for devices running HMS Core without Google Play Services, while preserving FCM (`android_rn`) and APNs (`apple_rn` / `apple_rnbeta`) behavior unchanged.

## Architecture Overview

- **Device ID format:** `huawei_rn-v2:<hms_push_token>` (registered post-login via `PUT /api/v4/users/sessions/device`; rejected in the iOS-only `voip_device_id` slot). Pre-auth login endpoints (`login`, `nativeEntraLogin`, `magicLinkLogin`) omit non-legacy Android vendor prefixes so older servers that do not yet recognize `huawei_rn` never block sign-in with HTTP 400.
- **Single delivery channel per install & per-server handover:** On Android, `PushProviderSelector` checks Google Play Services first (`android_rn`) and falls back to Huawei Push Kit (`huawei_rn`) only when GMS is unavailable and both HMS Core and sanitized `agconnect-services.json` (`client/app_id`) are present. Native tracks confirmed registrations **per server session** (updated only after `PUT /api/v4/users/sessions/device` succeeds for that server), so an offline secondary session continues receiving and cryptographically verifying signed HMS pushes until its own migration confirms. Note that `react-native-notifications` still runs its native FCM initialization hook on startup; JS ignores FCM registration callbacks while `huawei_rn` is active.
- **Unified serialized registration, rotation, and offline retry:** All `PUT /api/v4/users/sessions/device` writes (first-connect `setExtraSessionProps`, token rotation, provider switch, and reconnect flush) flow through a single serialized per-server writer in `push_provider.ts` that re-reads the latest token after VoIP/permission awaits and filters stale native token sequences. Failed/offline syncs remain pending per server and retry automatically on WebSocket reconnect.
- **Android message handling:** `HuaweiPushMessagingService.onMessageReceived` converts Huawei data messages into a `Bundle` and dispatches them into Bettermost's `CustomPushNotification` pipeline with process-local delivery metadata (so wire payloads cannot spoof channel or ACK platform). `CustomPushNotification` verifies the ECDSA JWT signature against the target server's authorized token(s) and delivery channel **before** sending receipt ACK or updating per-session `(serverUrl, ackId)` dedupe, preserving message visibility settings, ID-loaded hydration, ACK (`platform: "huawei"` for HMS, `"android"` unchanged for FCM), quick reply, clear, and deep linking.
- **Push-proxy delivery:** `push-proxy` authenticates via Huawei OAuth 2.0 Client Credentials (`https://oauth-login.cloud.huawei.com/oauth2/v3/token`, cached in memory, retrying transient 5xx responses and refreshing on expiry/`80200001`/`80200003`) and dispatches Android data messages to `https://push-api.cloud.huawei.com/v1/<ClientID>/messages:send` (using the OAuth `ClientID` even when `AppID` differs). Invalid tokens (`80300007`, or `80100000` only when the exact target token appears in `illegal_tokens`) return `REMOVE` so the Bettermost server stops sending to stale registrations without logging raw tokens or raw response bodies.

## 1. AppGallery Connect (AGC) Setup

1. Create a project and Android app in [Huawei AppGallery Connect](https://developer.huawei.com/) with package name **`org.bettermost.mobile`**.
2. Add the **SHA-256 certificate fingerprint** of the signing keystore used for your Android build (release keystore for production builds; debug keystore if testing debug builds).
3. Enable **Push Kit** under **Grow → Push Kit** (or **Manage APIs**).
4. Under **Project settings → App information**, download **`agconnect-services.json`**.
   - **Security note:** Huawei's **"Do not include key"** option is recommended for client builds because Bettermost only uses non-secret client routing/ID fields on the device; OAuth `ClientSecret` belongs exclusively on `push-proxy`. As defense-in-depth, Gradle's per-variant `sanitize<Variant>HuaweiAgConnectConfig` task strictly allowlists only non-secret client fields (`client.{app_id,cp_id,product_id,project_id,client_id,package_name}`, `app_info.{app_id,package_name}`, `agcgw`, `agcgw_all`, `region`, `configuration_version`) and strips `client_secret` and `api_key` before packaging the APK asset.
5. Place the file at `mobile/android/app/agconnect-services.json` (gitignored; see `mobile/android/app/agconnect-services.json.example`).

## 2. Building Android with Huawei Push Kit

Default Android builds (`debug`, `release`, `unsigned`) do **not** include the Huawei Push Kit SDK or `HuaweiPushMessagingService` unless configured. Note that `com.google.gms.google-services` remains applied by default, so clean checkouts still require `mobile/android/app/google-services.json` (or copying `mobile/android/app/google-services.json.example`, as `make setup-android` does) for `assembleDebug` / `assembleRelease`.

- **Automatic opt-in:** Placing `mobile/android/app/agconnect-services.json` enables `com.huawei.hms:push:6.13.0.300`, merges `src/huawei/AndroidManifest.xml` (with `push_kit_auto_init_enabled=false` so GMS devices never auto-register HMS), and bundles the allowlist-sanitized `agconnect-services.json` into APK assets. At runtime `HuaweiPushProvider` explicitly overlays the default `AGConnectInstance` (already initialized early by `AGConnectInitializeProvider`) using a resettable `ByteArrayInputStream`.
- **Explicit flag (compile/CI check without AGC file):** Pass `-PenableHuaweiPush=true` to Gradle (e.g. `./gradlew :app:testDebugUnitTest -PenableHuaweiPush=true`). Without a valid `agconnect-services.json`, the runtime provider stays unavailable and falls back cleanly.

Build variants (`assembleDebug`, `assembleRelease`, `assembleUnsigned`) remain unchanged.

## 3. Configuring `push-proxy`

Huawei Push Kit is disabled by default in `push-proxy` and in production deployment manifests. To enable it, add a `HuaweiPushSettings` entry to `mattermost-push-proxy.json` using credentials from AppGallery Connect (**Project settings → App information → OAuth 2.0 Client ID & Client Secret**):

```json
"HuaweiPushSettings": [
    {
        "Type": "huawei_rn",
        "ClientID": "<YOUR_HUAWEI_OAUTH_CLIENT_ID>",
        "ClientSecret": "<YOUR_HUAWEI_OAUTH_CLIENT_SECRET>",
        "Urgency": "NORMAL",
        "Category": "",
        "TTL": "86400s"
    }
]
```

### Background & High-Priority Delivery Limitations

- **Default `NORMAL` data messages:** By default `Urgency` should remain unset or `"NORMAL"`. Under Huawei Push Kit / EMUI / HarmonyOS background power management, `NORMAL` data (pass-through) messages may be delayed or throttled while the app is backgrounded or terminated (Doze / app launch restrictions).
- **`HIGH` data messages and categories:** Per Huawei Push Kit documentation (especially Mainland China / HMS Core 6+), `HIGH` urgency data messages require explicit special permission approval in AppGallery Connect and are restricted to eligible real-time scenarios such as `VOIP` or `PLAY_VOICE`. Standard instant messaging (`IM`) is handled under separate Huawei self-classification approval and does **not** guarantee forced background wake-up for regular chat data messages.
- Do **not** configure a call category (`VOIP`) on a general `huawei_rn` target for regular chat notifications even if `Urgency: "HIGH"` is enabled; requesting unapproved high-priority delivery can result in Huawei error **`80300011`** or server-side priority downgrade.
- `AuthURL` and `APIURL` default to Huawei's global endpoints (`https://oauth-login.cloud.huawei.com/oauth2/v3/token` and `https://push-api.cloud.huawei.com`) and can be overridden for regional gateways or TLS test stubs. Both require absolute `https://` URLs without userinfo, and HTTP redirects are rejected so credentials and bearer tokens cannot be downgraded or forwarded.

## 4. Verification Checklist

### Verified Locally (Automated, No Huawei Credentials Required)
- Server device ID allowlist (`huawei_rn`, `huawei_rn-v2`, colon-bearing tokens, VoIP rejection) and push dispatch / `REMOVE` invalidation (`server/public/model`, `server/channels/app`).
- Push-proxy OAuth token caching, `503` HTML retry, refresh on `80200003`/`80200001`, `/v1/<ClientID>/messages:send` routing when `AppID != ClientID`, data-message payload parity (full + ID-loaded), strict invalid-token `REMOVE` (`80300007` and `80100000` with exact token match in `illegal_tokens`), token/body redaction in logs, non-retryable permission/quota errors (`80300011`, `80300002`, `80300005`), retryable `81000001`/5xx backoff, and `huawei` ACK metric alignment (`push-proxy/server`).
- Mobile JS provider selection, FCM isolation while Huawei is active, login backward compatibility with older servers (`login`, `nativeEntraLogin`, `magicLinkLogin`), serialized parallel registration events, out-of-order rotation protection, and offline/failure → reconnect retry (`mobile/app/init/push_provider.test.ts`, `mobile/app/init/push_notifications.test.ts`, `mobile/app/actions/remote/session.test.ts`).
- Android native provider selector, delayed GMS handover acceptance, payload converter, real `agconnect-core` cold-start overlay (`HuaweiPushProviderColdStartTest`), `agconnect-services.json` secret stripping verification, and Gradle compilation/manifest verification for both default (no HMS SDK) and `-PenableHuaweiPush=true` builds.

### Requires Real HMS Device & AppGallery Connect Account (Live Verification)
- Obtaining a live HMS Push token on a non-GMS Huawei device signed with the registered SHA-256 keystore.
- End-to-end delivery through Huawei Push Kit cloud servers for foreground, background, killed-app, ID-loaded, clear, session-expiry, and deep-link tap flows.
- Evaluating background delivery behavior under `NORMAL` vs approved `HIGH` / self-classification permissions on target EMUI/HarmonyOS devices.
