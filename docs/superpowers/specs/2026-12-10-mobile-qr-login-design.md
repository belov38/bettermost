# Mobile Sign-In & Server Addition via QR Code

Status: draft for approval · Branch: `ib/add-servers-via-qr` (from `origin/main` @ `59aecb25`)

## 1. Intent

Let a user who is already signed in to Bettermost on the web or desktop app add that server and sign in on Bettermost Mobile by scanning a short-lived, single-use QR code with their phone's camera.

Why: typing server URLs and going through SSO/password/MFA on a phone is friction-heavy (and impossible for smart-card/workstation-bound IdPs). Upstream Mattermost opened a paired implementation on 2026-12-04 ([mattermost/mattermost#40437](https://github.com/mattermost/mattermost/pull/40437) and [mattermost/mattermost-mobile#10395](https://github.com/mattermost/mattermost-mobile/pull/10395)) that covers the full stack cleanly with zero new native mobile dependencies. We are porting and adapting both PRs for Bettermost, fixing upstream review findings and Bettermost-specific gaps (branding/scheme, unlicensed System Console visibility, RuStore push sync, and out-of-the-box default).

## 2. Facts This Design Rests On (Verified in Code)

| # | Fact | Where |
|---|------|-------|
| F1 | Bettermost registers `bettermost://` (not `mattermost://`) as the app deep-link scheme on iOS, Android, Desktop, and Webapp landing page. | `branding.config.json:27-31`, `mobile/android/app/src/main/AndroidManifest.xml:89`, `mobile/ios/Mattermost/Info.plist:32-37`, `webapp/channels/src/components/linking_landing_page/linking_landing_page.tsx:77` |
| F2 | `github.com/mattermost/rsc/qr` is already in the Go module graph and used by MFA QR generation. | `server/platform/shared/mfa/mfa.go:15` |
| F3 | Bettermost runs without `server/enterprise/` (`license?.IsLicensed` is false). In `admin_definition.tsx`, `environment/mobile_security` is gated by `it.not(it.minLicenseTier(LicenseSkus.Enterprise))`, while `mobile_security_feature_discovery` is shown instead when unlicensed. | `webapp/channels/src/components/admin_console/admin_definition.tsx:2445-2451,2662-2683` |
| F4 | System Console permission `environment_mobile_security` (`sysconsole_read_environment_mobile_security` / `sysconsole_write_environment_mobile_security`) already exists in core permissions and migrations. | `server/public/model/permission.go:268-269`, `server/channels/app/permissions_migrations.go:1199` |
| F5 | Bettermost Mobile adapted upstream PR #10409 in `+native-intent.ts`: URL handling lives in `redirectSystemPath({path, initial})` rather than `handleUrl`. | `mobile/app/routes/+native-intent.ts:19-37` |
| F6 | Bettermost Mobile supports RuStore Push on Android (`#55`): login flows filter the raw device token via `getDeviceTokenForLogin(token)` and call `syncSessionPropsForServer(serverUrl, {force: false})` after login when `deviceToken && !getDeviceTokenForLogin(deviceToken)`. `completeSSOLogin` already runs `addPushProxyVerificationStateFromLogin`, `resetServerSessionSyncConfirmation`, `rotateAndroidServerSessionEpoch`, and `clearAndroidDeferredPushSync`. | `mobile/app/actions/remote/session.ts:341-351,494-496,543-545` |
| F7 | Desktop embeds the webapp inside `WebContentsView`, so webapp Account Menu items and modals render automatically in Desktop without desktop main-process changes. | `desktop/` |
| F8 | Bettermost is leaderless HA (`UPSTREAM.yaml` excludes `server/enterprise/`). Tokens stored via `Store().Token()` are persisted in PostgreSQL, so token creation, preview, and atomic single-use redemption work identically across multiple server replicas. | `server/channels/app/token.go`, `server/channels/store/sqlstore/token_store.go` |

## 3. Goals, Non-Goals, and Anti-Goals

**Goals**
- G1: Signed-in interactive web/desktop users can open Account Menu → **Sign in on your phone** and explicitly request a single-use QR code (with live countdown, regenerate on expiry, real-time WebSocket confirmation with device label and **Not you? Sign out that device** revoke action, and sign-in email notification).
- G2: Scanning the QR code with the phone's OS camera opens Bettermost Mobile via `bettermost://<host>[/<subpath>]/login/mobile_qr?t=<code>` (or `https://` universal link if configured), previews the target account/server without consuming the token, asks explicit user confirmation (**Sign in as @username?**), and on confirmation adds the server (if new) and signs the user in.
- G3: Feature works out of the box on Bettermost (`ServiceSettings.EnableMobileQRLogin` defaults to `true`, expiry defaults to `90` seconds, validated in `[60, 120]`), and System Admins can disable it or adjust expiry in System Console without an Enterprise license.
- G4: All surfaces follow Bettermost branding (no user-visible `"Mattermost"` strings or `mattermost://` generated links), preserve RuStore Push registration on Android, close upstream CodeRabbit review findings, and record upstream attribution in `UPSTREAM.yaml` and commit trailers.

**Non-Goals**
- Changes to native camera dependencies or permissions. The Add Server screen already opens the in-app scanner (`expo-camera`).
- Pre-auth secret forwarding through QR codes (same limitation as magic links; servers requiring a pre-auth secret are not supported by QR login).
- Standalone "URL-only" QR onboarding without an existing workstation session.
- Desktop consuming `bettermost://.../login/mobile_qr` links to log into Desktop itself.

**Anti-Goals (failure even if it "works")**
- Silent login without showing which account and server the phone is about to sign into (phishing / account-swap risk).
- Consuming the single-use code on preview, dismissal on the phone, malformed `device_id`, or duplicate deep-link delivery.
- Replacing an already signed-in server's HTTP client or credentials during preview or concurrent login.
- Exposing QR tokens in logs, audit records, or error messages.
- Leaving the System Console toggle hidden behind an Enterprise license gate on Bettermost.
- Breaking Android RuStore push token registration on QR sign-in.

## 4. Approaches Considered

The original port of `#40437` and `#10395` used the phone’s system camera to open a sign-in link. Bettermost also supports scanning inside the app. On Add Server, `mobile/app/screens/server/form.tsx` opens `mobile/app/screens/scan_server_qr/index.tsx`. The existing `expo-camera` scanner accepts personal sign-in links and older server address codes. Only a sign-in link starts the account preview and confirmation flow.

This sign-in UI update adds no native dependencies or permissions. The in-app scanner still needs camera access. Test permission prompts and optical scanning on a physical device. Simulator tests can exercise the confirmation flow with a simulated scan.

## 5. Architecture & Surface-by-Surface Design

### 5.1 Server & OpenAPI (`server/`, `api/v4/`)

Port the server half of `mattermost/mattermost#40437` with the following Bettermost adaptations:

- **Config (`server/public/model/config.go`, `server/config/client.go`, `sanitized_config.json`):**
  - `ServiceSettings.EnableMobileQRLogin *bool` (`access:"environment_mobile_security"`), **default `true`** (Builder/Designer call agreed with user; upstream defaults to `false`). Exposed in `GenerateClientConfig` as `"EnableMobileQRLogin"`.
  - `ServiceSettings.MobileQRLoginTokenExpirySeconds *int` (`access:"environment_mobile_security"`), default `90`, validated to `[60, 120]`.
  - Update `server/channels/app/platform/testdata/support_packet/sanitized_config.json` and config/client tests for the new fields and `true` default.
- **Model & Link Builder (`server/public/model/mobile_qr_login.go`, `token.go`, `session.go`, `websocket_message.go`, `audit_events.go`, `client4.go`):**
  - `MobileQRLoginURLScheme = "bettermost"` (adapted from `"mattermost"`), `MobileQRLoginPath = "/login/mobile_qr"`.
  - `BuildMobileQRLoginLink(siteURL, token)` emits `bettermost://<host>[/<subpath>]/login/mobile_qr?t=<token>`.
  - `TokenTypeMobileQRLogin = "mobile_qr_login"`, `SessionPropMobileQRSourceSessionId = "mobile_qr_source_session_id"`, `WebsocketEventMobileQRLoginRedeemed = "mobile_qr_login_redeemed"`.
  - Audit events: `createMobileQRLoginToken`, `previewMobileQRLoginToken`, `loginWithMobileQRToken` (tokens never recorded).
- **Endpoints (`server/channels/api4/user.go`, `api/v4/source/users.yaml`, `api/v4/source/definitions.yaml`):**
  - `POST /api/v4/users/me/mobile_login_token` (session required):
    - Rejects with `501` if `EnableMobileQRLogin` is `false` or `SiteURL` is empty.
    - Rejects with `403` for non-interactive/non-workstation sessions (`session == nil || session.Local || session.IsMobileApp() || session.IsIntegration()`) and bots/remote/deactivated users.
    - Generates 64-char random token via `model.NewToken`, encodes `MobileQRLoginTokenExtra{UserId, SourceSessionId, ExpiresAt}`, renders PNG QR via `github.com/mattermost/rsc/qr` (`qr.M`), persists via `Store().Token().Save`, returns `{link, qr_code, expires_at, session_id}`.
  - `POST /api/v4/users/login/mobile_qr/preview` (unauthenticated, rate-limited 2/s burst 5):
    - Validates token without consuming it (`Store().Token().GetByToken`); verifies token type, `ExpiresAt` + 120s hard ceiling, feature enabled, user active & non-bot, source session still exists & unexpired & belongs to same user.
    - Every validation failure returns one generic `401` (`api.user.mobile_qr_login.invalid_token.app_error`).
    - Returns `{username, display_name, site_name}` (`UserId` is `json:"-"` for audit only).
  - `POST /api/v4/users/login/mobile_qr` (unauthenticated, rate-limited 2/s burst 5):
    - Validates `device_id` and `voip_device_id` format **before** consuming the token (returns `400` without burning the code).
    - Atomically consumes token via `a.ConsumeTokenOnce(model.TokenTypeMobileQRLogin, tokenString)`.
    - Re-runs full validation (generic `401` on any failure).
    - Calls `a.DoLogin` with `IsMobile: true`, preserving `sourceSession.IsSaml()` and `sourceSession.IsOAuthUser()`.
    - Records `mobile_qr_source_session_id` on the new session (revokes session if `SetExtraSessionProps` fails), clears user session cache.
    - Publishes `mobile_qr_login_redeemed` to the user. The redeeming node echoes the public code identifier when present. Older nodes can sign in the phone without echoing it during rolling upgrades and rollbacks.
    - Sends background email notification (`SendMobileQRLoginEmail`) with device description and UTC time; send failure is logged without failing login.
    - Returns `{token, csrf}` (plus standard `Token` header set by `DoLogin`).
  - OpenAPI docs describe `bettermost://` scheme.
- **Email & Server i18n (`server/channels/app/email/`, `server/i18n/en.json`):**
  - Port `SendMobileQRLoginEmail` and mock updates.
  - **Upstream review fix (`email_test.go`):** fail the test (`require.FailNow` / `assert.NoError`) when the email does not arrive in Inbucket rather than skipping silently.
  - Ensure all user-facing strings in `server/i18n/en.json` say "Bettermost" or product-neutral wording (no "Mattermost").

### 5.2 Webapp, System Console & Desktop (`webapp/`)

Port the webapp half of `mattermost/mattermost#40437` with Bettermost adaptations:

- **Account Menu (`webapp/channels/src/components/user_account_menu/`):**
  - Show `UserAccountMobileQRLoginMenuItem` ("Sign in on your phone") when `config.EnableMobileQRLogin === 'true'` **and** `Boolean(config.SiteURL?.trim())` (Bettermost UX call: because `EnableMobileQRLogin` defaults to `true`, gating on a non-empty `SiteURL` avoids showing a menu item that always fails with `501` on fresh/unconfigured servers; server still enforces `501` if called directly).
  - **Copy server address** is the way to share a server with a colleague. The personal QR code grants access to an existing account, so opening the sign-in dialog must not generate or reveal a code. Team invitations remain separate.
- **QR Modal (`webapp/channels/src/components/mobile_qr_login_modal/`):**
  - Closing the dialog requests cancellation of an outstanding code when the server supports it. A successful response to an explicit cancellation is the only confirmation of cancellation. With an older server or a lost connection, the code may remain valid until expiry.
  - Sign-in and cancellation compete for the same single-use token. Only the issuing workstation session may cancel that token. Revoking an established device session remains a separate action. Keep cancellation of a different, unused code available while signing out a phone, including confirmation and retry.
  - Tabs can share a workstation session. Only a matching source session and public code identifier confirm use of a specific code. A notification for a different code must never cancel or replace the current code. WebSocket events omit the login credential.
  - A session-only notification identifies a signed-in phone, even when a different tab issued its code. Show the device and its own sign-out action separately. Leave the local code concealed and allow the user to return to it. Peer membership at issuance cannot predict which server version will redeem the code.
  - Keep a separate sign-out action for each phone until the user dismisses the notices or closes the dialog. Include notifications buffered during issuance and delayed notifications for earlier codes issued in this dialog. Only the latest matching code confirms the current sign-in.
  - A cached page must never reveal a discarded code. The scan countdown starts with the request, but the server issues the code later. Preserve cancellation and retry for the full lifetime measured from receipt using a monotonic clock. While the dialog stays open, offer a replacement only after the latest possible expiry or server confirmation that the code was cancelled or is already inactive.
  - Rebrand user-visible copy: `"Mattermost mobile app"` → `"Bettermost mobile app"`.
  - Works identically inside Bettermost Desktop (`WebContentsView`).
- **Redux / Client4 / WebSocket (`webapp/platform/client/`, `webapp/platform/types/`, `webapp/channels/src/packages/mattermost-redux/`, `reducers/views/`, `actions/websocket_actions.ts`):**
  - Add `createMobileQRLoginToken()` to `Client4` and `mattermost-redux/actions/users.ts`.
  - Add `mobile_qr_login_redeemed` WS event and `views.mobileQRLogin` reducer. Keep device notices separate from code confirmations. Clear notifications on modal open, close or logout.
- **System Console (`webapp/channels/src/components/admin_console/admin_definition.tsx`):**
  - **Bettermost adaptation (unlicensed visibility):** remove `it.not(it.minLicenseTier(LicenseSkus.Enterprise))` from `environment.subsections.mobile_security.isHidden` (keep permission check `it.not(it.userHasReadPermissionOnResource(RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY))`), hide `mobile_security_feature_discovery` (or keep it hidden when `mobile_security` is visible so there is no duplicate sidebar entry — specifically, set `mobile_security_feature_discovery.isHidden` to `true` or gate the Enterprise-only `General` section on `minLicenseTier(LicenseSkus.Enterprise)` while `Intune` and `EphemeralMode` keep their existing `LicensedSectionContainer` / `EnterpriseAdvanced` gating!).
    - Specifically:
      - `mobile_security`: visible to anyone with `RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY` read permission (no Enterprise license gate on the page itself).
      - `MobileSecuritySettings.General` section: add `isHidden: it.not(it.minLicenseTier(LicenseSkus.Enterprise))` (since Biometrics / Screen Capture / Jailbreak Protection are Enterprise-licensed settings in Mattermost).
      - `MobileSecuritySettings.MobileQRLogin` section: **always visible** (no license gate), positioned first or right alongside `General`, with translatable title `defineMessage({id: 'admin.mobileSecurity.sections.mobileQRLogin.title', defaultMessage: 'Sign in from a workstation'})` (**fixes upstream CodeRabbit finding**), Bettermost-branded help text, `BlockableLink` to `/admin_console/environment/session_lengths`, and `validators.numberInRange(60, 120, ...)`.
      - `MobileSecuritySettings.Intune`: add `isHidden: it.not(it.minLicenseTier(LicenseSkus.EnterpriseAdvanced))` so unlicensed Bettermost admins do not see an Enterprise Advanced "Contact sales" / `docs.mattermost.com` upsell card on the unlocked `Mobile Security` page.
      - `MobileSecuritySettings.EphemeralMode`: unchanged (already hidden on Bettermost because `FeatureFlags.MobileEphemeralMode` defaults to `false`, and keeps `admin_definition_mobile_ephemeral_mode.test.tsx` passing unchanged).
      - `mobile_security_feature_discovery`: mark `isHidden: true` so Bettermost never shows a duplicate "Mobile Security" upsell sidebar item alongside the real `Mobile Security` page.
  - Rebrand `"Mattermost mobile app"` → `"Bettermost mobile app"` in `webapp/channels/src/i18n/en.json`.

### 5.3 Mobile (`mobile/`)

Port `mattermost/mattermost-mobile#10395` with Bettermost adaptations and hardening:

- **Deep Link Parsing (`mobile/app/constants/deep_linking.ts`, `mobile/app/utils/deep_link/index.ts`, `mobile/types/launch/index.ts`):**
  - Add `DeepLink.MobileQrLogin = 'mobile_qr_login'` and `matchMobileQrLoginDeeplink` matching `*serverUrl/login/mobile_qr` with valid `t` query param (`isValidToken(token)`).
  - Because `parseDeepLink` strips the URL protocol via `removeProtocol`, it automatically handles `bettermost://` and `https://` (and any registered custom scheme), including ports and subpaths.
  - Update tests to use `bettermost://` (matching Bettermost branding) plus `https://`.
- **Confirmation, Serialization, De-dupe & Alerts (`mobile/app/utils/deep_link/index.ts`):**
  - Per-server serialization queue (`runSerializedForServer`) and 15-second per-code de-dupe (`mobileQrHandling`) so cold-start router + launch double-delivery only processes a code once and concurrent scans to the same server cannot interleave client/credentials/DB writes.
  - Check `DatabaseManager.searchUrl(serverUrl)` before preview; if already signed in, show translated "Already signed in" alert and do **not** cache the result (so signing out and rescanning works).
  - Call `getMobileQrLoginPreview(serverUrl, token)`:
    - If `alreadySignedIn` (e.g. redirect alias resolved to an already loaded server): show "Already signed in" alert, do not cache.
    - If `error`: show translated alert (`401` → expired/used; `404`/`501` → server doesn't support QR sign-in; other → generic error), return `{error: true, alertShown: true}`, do not cache.
  - Show confirmation alert: `"Sign in as @{username}?"` with site name and host. Cancel/dismiss does not consume or cache the code.
  - Re-check `DatabaseManager.searchUrl(previewResponse.serverUrl)` after confirmation (guards against concurrent password/SSO sign-in completing while the alert was open).
  - Call `mobileQrLogin(previewResponse.serverUrl, token)`:
    - **Hardening fix from upstream review:** only mark `redeemAttempted = true` if `loginByMobileQrToken` was actually called (not if `resolveServerUrl` or `getClientConfigOld` failed before redeeming), so transient network errors before redemption don't block a quick retry with the same valid code.
    - On failure: show translated error alert and return `{error: true, alertShown: true}`.
    - On post-login data load error (`!result.failed && result.error`): log error without showing a failure alert (sign-in already succeeded).
  - Never log QR tokens.
- **Session & Client Actions (`mobile/app/actions/remote/session.ts`, `mobile/app/client/rest/users.ts`, `mobile/types/api/users.d.ts`):**
  - Extract shared `resolveServerUrl(serverUrl)` (HTTPS-then-HTTP redirect resolution) used by `magicLinkLogin`, `getMobileQrLoginPreview`, and `mobileQrLogin`.
  - `getMobileQrLoginPreview(serverUrl, token)`: resolves URL, checks `DatabaseManager.searchUrl(resolved.url)` **before** `NetworkManager.createClient` (so an active server's client/credentials are never clobbered), calls `POST /api/v4/users/login/mobile_qr/preview`.
  - `mobileQrLogin(serverUrl, token)`:
    - Resolves URL and re-checks `DatabaseManager.searchUrl(serverUrlToUse)` before `NetworkManager.createClient` (**hardening fix from upstream review**).
    - Fetches `getClientConfigOld()`.
    - **Bettermost RuStore Push adaptation:** reads `const deviceId = await getDeviceToken()`, converts via `const loginDeviceId = getDeviceTokenForLogin(deviceId)`, passes `loginDeviceId` and `voipDeviceId` to `client.loginByMobileQrToken(token, loginDeviceId, voipDeviceId)`.
    - Sets credentials (`client.setClientCredentials(sessionToken, undefined)` — note: verify whether `setClientCredentials` returns a Promise or sync; await if async so credentials settle before task finishes) and CSRF (`client.setCSRFToken(csrf)`).
    - Calls `client.getMe()`, runs push-proxy `doPing` + `canReceiveNotifications`, then `completeSSOLogin(...)`.
    - **Bettermost RuStore Push adaptation:** after `completeSSOLogin` succeeds (`!result.failed`), if `deviceId && !getDeviceTokenForLogin(deviceId)`, calls `await syncSessionPropsForServer(serverUrlToUse, {force: false})`, matching `magicLinkLogin`.
    - Returns `{...result, redeemAttempted}` (or equivalent flag) so `handleMobileQrLogin` knows accurately whether the token was submitted.
- **Native Intent & Cold Start (`mobile/app/routes/+native-intent.ts`, `mobile/app/init/launch.ts`):**
  - Adapt `+native-intent.ts`'s `redirectSystemPath` (preserving Bettermost's `#10409` adaptation): `const {error, alertShown} = await parseAndHandleDeepLink(...); if (error && !alertShown) { alertInvalidDeepLink(...); }`.
  - In `launch.ts` `determineRoute`: handle `DeepLink.MobileQrLogin` by invoking `handleDeepLink(extra)`, clearing `props.extra`, resetting `launchType = Launch.Normal` and `launchError = false`.
    - **Hardening fix from upstream review:** distinguish "QR login actually signed in a new server" from "QR link refused (already signed in via redirect alias) or cancelled" so a refused/cancelled cold-start QR link falls through to normal active-server launch instead of skipping cold-start entry or misrouting! Specifically, check whether the active server actually changed / login succeeded (`result.signedIn` or checking `signedIn` in `DeepLinkResult`) before returning `determineAuthenticatedRoute` with `coldStart = false`.
- **Mobile i18n (`mobile/assets/base/i18n/en.json`):**
  - Add all `mobile_qr_login.*` strings (no "Mattermost" strings).

### 5.4 Upstream Tracking (`UPSTREAM.yaml`) & Git Attribution

- Add entries for both `mattermost/mattermost#40437` (`status: adapted`) and `mattermost/mattermost-mobile#10395` (`status: adapted`) to `UPSTREAM.yaml` with `upstream_head_sha`, `upstream_state_at_import: open`, and notes documenting all Bettermost adaptations.
- Include `Upstream:` and `Upstream-Status: adapted` trailers in the port commits and preserve upstream author attribution (`Co-Authored-By: Joram Wilander ...`) so the PR can be merged via **Merge commit** per `AGENTS.md`.

## 6. Calls Made by Designer (For User Review)

1. **`ServiceSettings.EnableMobileQRLogin` defaults to `true`** (upstream defaults to `false`): gives zero-config out-of-the-box UX on Bettermost while letting admins turn it off in System Console.
2. **Unlock `environment/mobile_security` in System Console without Enterprise license**, hiding `mobile_security_feature_discovery` and gating both Enterprise-only `General` (`Enterprise`) and `Intune` (`EnterpriseAdvanced`) sections on their license tiers: preserves the exact upstream System Console route while making QR settings usable on AGPL Bettermost with no Mattermost "Contact sales" upsell cards.
3. **Hide "Sign in on your phone" in Account Menu when `SiteURL` is empty** (`config.EnableMobileQRLogin === 'true' && Boolean(config.SiteURL?.trim())`): avoids exposing a broken 501 menu item on unconfigured servers now that `EnableMobileQRLogin` defaults to `true`.
4. **Emit `bettermost://` scheme on server** (matching `branding.config.json`); mobile deep-link parser accepts `bettermost://` and `https://` naturally because `removeProtocol` strips the scheme.
5. **Preserve RuStore Push sync on Android** in `mobileQrLogin` (using `getDeviceTokenForLogin` + post-login `syncSessionPropsForServer`).
6. **Fix all open upstream review findings** (translatable admin section title, strict Inbucket email delivery assertion, accurate `redeemAttempted` tracking, post-resolve `searchUrl` guard, accurate cold-start `launch.ts` routing when refused/cancelled).

## 7. What's Left to the Builder

- Exact commit decomposition (server, webapp, mobile, `UPSTREAM.yaml`), preserving clean upstream attribution.
- Exact test helper factoring and mock shapes across Go (`go test`), Webapp (`jest`), and Mobile (`jest`).
- Verifying `client.setClientCredentials` return type in `mobile/app/client/rest/` and awaiting it if async.
- Running targeted build, lint, typecheck, and unit tests for every touched component (`server/`, `webapp/`, `mobile/`).
