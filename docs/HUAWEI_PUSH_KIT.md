# Huawei Push Kit Setup (Android without Google Services)

Bettermost supports Huawei Push Kit (`huawei_rn`) as an Android push delivery provider for devices running HMS Core without Google Play Services, while preserving FCM (`android_rn`) and APNs (`apple_rn` / `apple_rnbeta`) behavior unchanged.

## Architecture Overview

- **Device ID format:** `huawei_rn-v2:<hms_push_token>` (registered via standard login and `PUT /api/v4/users/sessions/device`; rejected in the iOS-only `voip_device_id` slot).
- **Single delivery channel per install:** On Android, `PushProviderSelector` checks Google Play Services first (`android_rn`) and falls back to Huawei Push Kit (`huawei_rn`) only when GMS is unavailable and both HMS Core and `agconnect-services.json` (`client/app_id`) are present. Inactive provider callbacks are ignored.
- **Rotation and provider switching:** Token updates (from `HmsMessageService.onNewToken` or provider changes across backup/restore) update the stored device token and resync connected servers via `PUT /api/v4/users/sessions/device`.
- **Android message handling:** `HuaweiPushMessagingService.onMessageReceived` converts Huawei data messages into a `Bundle` and dispatches them into Bettermost's existing `CustomPushNotification` pipeline — preserving message visibility settings, ID-loaded payload fetching, ECDSA JWT signature verification, receipt ACK, quick reply, notification clearing, and deep linking.
- **Push-proxy delivery:** `push-proxy` authenticates via Huawei OAuth 2.0 Client Credentials (`https://oauth-login.cloud.huawei.com/oauth2/v3/token`, cached in memory and refreshed on expiry/`80200001`/`80200003`) and dispatches Android data messages to `https://push-api.cloud.huawei.com/v1/<AppID>/messages:send`. Invalid tokens (`80300007` or `80100000` with `illegal_tokens`) return `REMOVE` so the Bettermost server stops sending to stale registrations.

## 1. AppGallery Connect (AGC) Setup

1. Create a project and Android app in [Huawei AppGallery Connect](https://developer.huawei.com/) with package name **`org.bettermost.mobile`**.
2. Add the **SHA-256 certificate fingerprint** of the signing keystore used for your Android build (release keystore for production builds; debug keystore if testing debug builds).
3. Enable **Push Kit** under **Grow → Push Kit** (or **Manage APIs**).
4. Under **Project settings → App information**, download **`agconnect-services.json`**.
   - **Security note:** Huawei's **"Do not include key"** option is recommended for client builds because Bettermost only reads `client/app_id` on the device; OAuth `ClientSecret` belongs exclusively on `push-proxy`.
5. Place the file at `mobile/android/app/agconnect-services.json` (gitignored; see `mobile/android/app/agconnect-services.json.example`).

## 2. Building Android with Huawei Push Kit

Default Android builds (`debug`, `release`, `unsigned`) do **not** include the Huawei Push Kit SDK or `HuaweiPushMessagingService` unless configured:

- **Automatic opt-in:** Placing `mobile/android/app/agconnect-services.json` enables `com.huawei.hms:push:6.13.0.300`, merges `src/huawei/AndroidManifest.xml` (with `push_kit_auto_init_enabled=false` so GMS devices never auto-register HMS), and bundles `agconnect-services.json` as an app asset loaded via `AGConnectOptionsBuilder`.
- **Explicit flag (compile/CI check without AGC file):** Pass `-PenableHuaweiPush=true` to Gradle (e.g. `./gradlew assembleDebug -PenableHuaweiPush=true`). Without a valid `agconnect-services.json`, the runtime provider stays unavailable and falls back cleanly.

Build variants (`assembleDebug`, `assembleRelease`, `assembleUnsigned`) remain unchanged.

## 3. Configuring `push-proxy`

Huawei Push Kit is disabled by default in `push-proxy` and in production deployment manifests. To enable it, add a `HuaweiPushSettings` entry to `mattermost-push-proxy.json` using credentials from AppGallery Connect (**Project settings → App information → App ID / OAuth 2.0 Client ID & Client Secret**):

```json
"HuaweiPushSettings": [
    {
        "Type": "huawei_rn",
        "AppID": "<YOUR_HUAWEI_APP_ID>",
        "ClientID": "<YOUR_HUAWEI_CLIENT_ID>",
        "ClientSecret": "<YOUR_HUAWEI_CLIENT_SECRET>",
        "Urgency": "NORMAL",
        "Category": "",
        "TTL": "86400s"
    }
]
```

### Background & High-Priority Delivery Notes

- By default, `Urgency` should remain unset or `"NORMAL"`. Setting `"Urgency": "HIGH"` or setting a self-classification `"Category"` (such as `"IM"` or `"VOIP"`) requires prior approval in Huawei AppGallery Connect; otherwise Huawei Push Kit may reject requests with error code **`80300011`** or downgrade delivery priority.
- `AuthURL` and `APIURL` default to Huawei's global endpoints (`https://oauth-login.cloud.huawei.com/oauth2/v3/token` and `https://push-api.cloud.huawei.com`) and can be overridden for regional gateways or test stubs.

## 4. Verification Checklist

### Verified Locally (Automated, No Huawei Credentials Required)
- Server device ID allowlist (`huawei_rn`, `huawei_rn-v2`, colon-bearing tokens, VoIP rejection) and push dispatch / `REMOVE` invalidation (`server/public/model`, `server/channels/app`).
- Push-proxy OAuth token caching & refresh (`80200003`/`80200001`), data-message payload parity (full + ID-loaded), invalid-token `REMOVE` (`80300007`/`80100000`), non-retryable permission/quota errors (`80300011`, `80300002`, `80300005`), retryable `81000001`/5xx backoff, and `huawei_rn-v2` routing (`push-proxy/server`).
- Mobile JS provider selection, FCM isolation while Huawei is active, token rotation and provider switch resync (`mobile/app/init/push_provider.test.ts`, `mobile/app/init/push_notifications.test.ts`).
- Android native provider selector & payload converter JVM unit tests, plus Gradle compilation/manifest verification for both default (no HMS SDK) and `-PenableHuaweiPush=true` builds.

### Requires Real HMS Device & AppGallery Connect Account (Live Verification)
- Obtaining a live HMS Push token on a non-GMS Huawei device signed with the registered SHA-256 keystore.
- End-to-end delivery through Huawei Push Kit cloud servers for foreground, background, killed-app, ID-loaded, clear, session-expiry, and deep-link tap flows.
- Verifying high-priority (`Urgency: "HIGH"`, `Category: "IM"`) background wake-up after AGC self-classification approval.
