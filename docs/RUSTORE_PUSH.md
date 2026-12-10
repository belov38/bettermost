# RuStore Push (VK Push SDK) Setup & Verification

Bettermost supports direct Android push delivery via **RuStore Push** (`ru.rustore.sdk:pushclient`) alongside FCM and APNs without routing FCM/APNs/HMS through an aggregator.

## Architecture Overview

- **Device ID format:** `rustore_rn-v2:<token>` (also accepts `rustore_rn:<token>` on server validation; existing `android_rn`, `apple_rn`, `apple_rnbeta`, `android_oxide`, and `apple_oxide` formats are unchanged).
- **Single delivery channel per Android installation:**
  - When `RUSTORE_PROJECT_ID` is **not** provided at Android build time (the default), the RuStore Push SDK dependency (`ru.rustore.sdk:pushclient`) and its manifest components (including `VkpnsDeviceIdContentProvider`, `RuStorePushClientInitProvider`, `ArbiterBroadcastReceiver`, and `RuStorePushMessagingService`) are **not** included in the build at all, keeping default builds and FCM behavior completely unchanged.
  - When `RUSTORE_PROJECT_ID` **is** provided (standalone or combined with Huawei Push Kit via `agconnect-services.json` / `-PenableHuaweiPush=true`):
    - Installations from RuStore (`ru.vk.store`) prefer RuStore (`rustore_rn`), falling back deterministically to FCM (`android_rn`) or Huawei (`huawei_rn`) if RuStore push services are unavailable or token acquisition fails.
    - Installations from Huawei AppGallery (`com.huawei.appmarket`, when Huawei Push Kit is configured) prefer Huawei (`huawei_rn`), falling back to FCM or RuStore.
    - All other installations (Google Play, sideload, ADB) keep the default Play/GMS order (FCM first, then Huawei, then RuStore when Play Services are unavailable).
    - Merely having a store app installed does not override the app's installer preference, and vendor service availability is always verified before selecting a provider.
    - Switching providers (including upgrading from a released FCM-only build whose legacy token exists only in `Global.deviceToken`) retains both the previous provider and previous token during a handover window until the authoritative native handover gate confirms every active server in `app.db` has synced the current generation. Incoming signatures are evaluated via `PushSignaturePolicy` **before** sending delivery ACKs (`VERIFIED`, `LEGACY_UNSIGNED_COMPAT`, or `REJECTED`): RuStore messages reject missing/`null` signatures, ES256 JWTs bind strictly to the delivery channel's token(s), and verified banner deduplication (`(serverScope, userScope, postId)`, skipped when user/server scope is absent such as zero-persistence servers) is isolated from legacy unsigned compatibility deliveries so unsigned messages can never poison verified deduplication or collapse independent `clear`/`session`/`badge`/`ack` events.
    - Both initial channel registration (`register()`) and live token rotation (`onNewToken`) persist a monotonic token generation and schedule durable `WorkManager` sync (`ExistingWorkPolicy.APPEND_OR_REPLACE`) **before** reporting to React, observing `WorkManager` enqueue confirmation truthfully and retaining a durable retry flag if enqueueing fails. All per-server `PUT /api/v4/users/sessions/device` writes across both JS (`setExtraSessionProps`) and native `WorkManager` serialize through a single completion-bound `ServerSyncLeaseManager` lease scoped by `(serverUrl, sessionEpoch)` (rotated on logout/login/SSO/magic-link so confirmations never bleed across accounts at the same server URL) and replay the latest generation strictly after any stale in-flight `PUT` finishes.
    - Background `WorkManager` sync requires `https://` URLs so bearer tokens are never sent over cleartext HTTP; cleartext HTTP servers defer without confirmation to the foreground JS client policy.
    - If a token `PUT` ends with an ambiguous transport error (e.g. timeout/connection reset where the server may still commit the request), the coordinator records an ambiguous watermark and a durable due time (`reconcileNotBeforeMs`), avoids closing handover early, and requires a bounded reconciliation request whose lease/dispatch started at or after the due time (via delayed `WorkManager` for HTTPS non-preauth servers, or bounded foreground JS sync for preauth/HTTP servers). Note: Bettermost/Mattermost server's `UpdateDeviceId` is currently an unconditional write without a session-generation CAS column; strictly rejecting late out-of-order writes across network uncertainty would require a future versioned server protocol/schema change.
    - Servers that reject a newer prefix (HTTP `400`/`404` on older servers) or require client-managed proxy/auth headers such as `X-Mattermost-Preauth-Secret` (HTTP `401`/`403` or flagged from client credentials) are deferred without closing handover and without spinning WorkManager; they re-sync automatically through the standard JS `NetworkManager` client on foreground resume, login, or capability change.
    - **Platform limitations for background sync:** Android Doze, OEM battery restrictions, or user Force Stop can defer `WorkManager` until the next maintenance window or app launch; cleartext `http://` servers, servers requiring `X-Mattermost-Preauth-Secret`, servers whose local DB/credentials are unavailable at startup, or zero-persistence sessions re-sync through the standard JS client on next foreground/session refresh while preserving the previous working push channel.
- **Backward compatibility with older servers:** Pre-auth login flows (`POST /api/v4/users/login`, Intune, magic link) omit non-legacy vendor prefixes (`rustore_rn*`) while preserving legacy `apple_rn` / `apple_rnbeta` / `android_rn` login payloads unchanged. After authentication succeeds, `setExtraSessionProps` attaches `rustore_rn-v2:<token>` on servers that support it and silently ignores HTTP 400 from older servers without blocking login.
- **Payload & notification handling:** `push-proxy` sends **data-only** messages directly to `https://vkpns.rustore.ru/v1/projects/{project_id}/messages:send` (no `notification` block). `RuStorePushMessagingService` forwards `message.data` into `CustomPushNotification`, preserving message visibility settings, ID-loaded fetching, ES256 signature verification, delivery ACKs, grouping, inline reply, session wipes, and deep links.
- **Invalid token cleanup:** `push-proxy` returns `REMOVE` **only** for strictly verified RuStore API error envelopes whose numeric `error.code` matches the HTTP status and matches either a confirmed vendor error code (`404`/`UNREGISTERED`, `SENDER_ID_MISMATCH`) or the exact documented RuStore error messages (`404`/`NOT_FOUND` with `"Requested entity was not found."` or `400`/`INVALID_ARGUMENT` with `"The registration token is not a valid FCM registration token"`). Unstructured 404s, missing `error.code`, or any ambiguous/generic error message returns `FAIL` without invalidating device registrations. All surfaced error status/codes are restricted to a known whitelist (`UNKNOWN`/`UNSTRUCTURED` otherwise) and raw provider messages/bodies are never logged or returned.

## 1. RuStore Developer Console Prerequisites

1. Register and upload Bettermost (`applicationId`: `org.bettermost.mobile`) in the [RuStore Console](https://console.rustore.ru/) and pass moderation (full public store release is not required for testing).
2. Ensure the signing certificate fingerprint of the APK/AAB installed on the test device matches the fingerprint registered in RuStore Console.
3. Open **Push notifications → Projects** in RuStore Console and obtain:
   - **Project ID** (public client identifier passed to the Android build and `push-proxy`).
   - **Service Token (S2S)** (secret — store **only** on `push-proxy`, never in mobile builds or git).

## 2. Device Prerequisites (for Live Push)

Per RuStore documentation, live delivery requires:
1. A current version of the **RuStore** distributor app (`ru.vk.store`, or a supported VK backup distributor) installed on the Android device.
2. Background execution allowed for the RuStore app.
3. The user authorized inside RuStore (required for `RuStorePushClient.checkPushAvailability()` and token issuance).

## 3. Android Build Configuration

RuStore Push is opt-in and does not introduce new Android build variants or change `applicationId` (`org.bettermost.mobile`):

```bash
cd mobile/android
./gradlew assembleRelease -PRUSTORE_PROJECT_ID="<your-rustore-project-id>"
```

`RUSTORE_PROJECT_ID` can also be supplied via the `RUSTORE_PROJECT_ID` environment variable. Leave it unset for builds that should not enable RuStore Push.

## 4. Push-Proxy Configuration

Add a `RuStorePushSettings` entry to `mattermost-push-proxy.json` (credentials stay strictly on `push-proxy`; `RuStorePushSettings` defaults to `[]` in sample configs):

```json
"RuStorePushSettings": [
    {
        "Type": "rustore_rn",
        "ProjectId": "<your-rustore-project-id>",
        "ServiceTokenFile": "/push-proxy/certs/rustore-service-token"
    }
]
```

Fields:
- `Type`: `"rustore_rn"` (matches `rustore_rn` and `rustore_rn-v2` platforms from Bettermost server).
- `ProjectId`: RuStore Push Project ID from RuStore Console.
- `ServiceTokenFile`: Path to a file containing the RuStore S2S Service Token (recommended for Kubernetes Secrets). Inline `ServiceToken` is also supported.
- `Endpoint` *(optional)*: Overrides `https://vkpns.rustore.ru` (must be an absolute `https://` URL; HTTP redirects are disallowed so `Authorization: Bearer` credentials are never forwarded).

## 5. Verification

### Automated Local Checks (No Live Credentials Required)

- **Server (`server/public/model`, `server/channels/app`):** validates `rustore_rn` / `rustore_rn-v2` registration, rejects `rustore_rn` in VoIP slots, preserves token parsing with colons and redaction.
- **Push Proxy (`push-proxy/server`):** verifies Bearer auth, direct VKPNS URL construction, data-only full / ID-loaded / clear payloads, `REMOVE` on `404`/`NOT_FOUND`/`UNREGISTERED`, non-removal on project-not-found / `400`/`401`/`403`/`429`, retry on `5xx`, `rustore_rn-v2` routing, and secret/token log redaction via `httptest`.
- **Android Native (`mobile/android`):** JUnit tests for `PushChannelCoordinator` covering FCM-first default, GMS-unavailable and FCM-error fallback to RuStore, RuStore-installer preference with FCM fallback, unconfigured RuStore opt-out, local handover revocation on switch (without destructive async SDK token deletion), concurrent rotation handling (including during candidate provider selection), and single-channel incoming message filtering.
- **Mobile JS/TS (`mobile/app/init`):** Jest tests for `AndroidPushProvider` bridge, `rustore_rn-v2` token storage, rotation and provider-switch re-sync to connected servers, duplicate suppression, and ignoring stray FCM events when RuStore is active.

### Live End-to-End Verification (Requires RuStore Console Account & Device)

1. Build Android with `-PRUSTORE_PROJECT_ID=<real-project-id>` signed with the matching RuStore Console keystore.
2. Configure `push-proxy` with `RuStorePushSettings` (`ProjectId` + `ServiceTokenFile`) and point Bettermost server's `PushNotificationServer` to it.
3. Install on an Android device without GMS (or installed via RuStore) with RuStore installed, authorized, and allowed in the background.
4. Sign in and verify the server session records `device_id` with prefix `rustore_rn-v2:`.
5. Send a message with **Full**, **Generic**, and **ID-Loaded** server push settings, verify ACK delivery, tap deep link into the channel/thread, and verify uninstalling/clearing app data causes `push-proxy` to return `REMOVE` on the next send.
