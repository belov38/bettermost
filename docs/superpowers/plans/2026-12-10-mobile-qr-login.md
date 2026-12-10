# Mobile Sign-In & Server Addition via QR Code Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port and adapt upstream Mattermost workstation-to-mobile QR code sign-in (`mattermost/mattermost#40437` and `mattermost/mattermost-mobile#10395`) across Bettermost server, OpenAPI, webapp/desktop, System Console, and mobile.

**Architecture:** A signed-in web/desktop workstation calls `POST /api/v4/users/me/mobile_login_token` to mint a short-lived single-use DB-backed token (PostgreSQL `Tokens` table, leaderless-HA safe) and display a QR code containing `bettermost://<host>[/<subpath>]/login/mobile_qr?t=<code>`. The phone's OS camera opens Bettermost Mobile, which calls `/login/mobile_qr/preview` (non-consuming), asks the user to confirm the account/server, then redeems via `/login/mobile_qr` to create a mobile session, notify the workstation over WebSocket (with a one-click revoke button), and email the user.

**Tech Stack:** Go (`server/`, `github.com/mattermost/rsc/qr`), OpenAPI YAML (`api/v4/`), React/TypeScript/Redux (`webapp/`), React Native / Expo Router (`mobile/`), Jest, Go `testing`.

**Spec:** `docs/superpowers/specs/2026-12-10-mobile-qr-login-design.md`

## Global Constraints

- Emit deep links with scheme `bettermost://` (never `mattermost://`); mobile parser accepts `bettermost://` and `https://`.
- Zero user-visible `"Mattermost"` strings or `docs.mattermost.com` upsells added on any surface (`branding.config.json`).
- `ServiceSettings.EnableMobileQRLogin` defaults to `true`; `ServiceSettings.MobileQRLoginTokenExpirySeconds` defaults to `90` and validates strictly in `[60, 120]`.
- Account Menu shows **Sign in on mobile** only when `config.EnableMobileQRLogin === 'true' && Boolean(config.SiteURL?.trim())`.
- System Console `environment/mobile_security` must be visible to admins on unlicensed Bettermost with `MobileQRLogin` shown and Enterprise-only sections (`General`, `Intune`, `mobile_security_feature_discovery`) hidden when unlicensed.
- Mobile QR login must preserve Bettermost's Android RuStore Push flow (`getDeviceTokenForLogin` before login, `syncSessionPropsForServer` after login when filtered out) and keep zero new native dependencies/permissions.
- QR tokens must never appear in logs, audit records, or client-facing error messages.
- Upstream reference diffs are cached locally at `/Users/ib/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/50996b78-4ff0-47ff-ab0f-32585a2e6a23/scratch/pr-40437.diff` and `pr-10395.diff` (read-only reference). Every adapted upstream commit carries `Upstream:` and `Upstream-Status: adapted` trailers and `Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>`.

## Review Focus

1. **Unconfigured server with blank `SiteURL`:** `EnableMobileQRLogin` defaults to `true`, so on a server with `SiteURL == ""` the Account Menu must hide **Sign in on mobile** (no broken 501 click), while calling `POST /api/v4/users/me/mobile_login_token` directly still returns `501` — pinned in Task 2 and Task 3 tests.
2. **Redirect alias to an already signed-in server on cold start:** Scanning `bettermost://alias.example.com/login/mobile_qr?t=...` when `https://chat.example.com` is already signed in causes `existingServer` to be `undefined` initially, then `getMobileQrLoginPreview` returns `{alreadySignedIn}` — `launch.ts` must NOT treat this as a fresh sign-in or skip cold-start routing to the active server — pinned in Task 5 tests.
3. **Transient failure before token exchange (`getClientConfigOld()` fails):** `mobileQrLogin` fails before calling `loginByMobileQrToken` — `redeemAttempted` must be `false` so the 15 s de-dupe map does NOT cache the failure and an immediate retry with the same still-valid code succeeds — pinned in Task 5 tests.
4. **Concurrent password/SSO sign-in completing during `resolveServerUrl`:** `mobileQrLogin` must re-check `DatabaseManager.searchUrl(serverUrlToUse)` after `resolveServerUrl` and before `NetworkManager.createClient` so it never clobbers the live server's client/credentials — pinned in Task 5 tests.
5. **Unlicensed Bettermost System Console:** Opening `environment/mobile_security` with no license must show `MobileSecuritySettings.MobileQRLogin` with a translatable heading (`MessageDescriptor`) and hide `MobileSecuritySettings.General`, `MobileSecuritySettings.Intune`, and `mobile_security_feature_discovery` — pinned in Task 4 tests.

---

### Task 1: Server Model, Config, Client4, Audit Events, Email & Server i18n

**Files:**
- Create: `server/public/model/mobile_qr_login.go`
- Create: `server/public/model/mobile_qr_login_test.go`
- Modify: `server/public/model/config.go`
- Modify: `server/public/model/token.go`
- Modify: `server/public/model/session.go`
- Modify: `server/public/model/websocket_message.go`
- Modify: `server/public/model/audit_events.go`
- Modify: `server/public/model/client4.go`
- Modify: `server/config/client.go`
- Modify: `server/config/client_test.go`
- Modify: `server/channels/app/platform/testdata/support_packet/sanitized_config.json`
- Modify: `server/channels/app/email/email.go`
- Modify: `server/channels/app/email/service.go`
- Modify: `server/channels/app/email/mocks/ServiceInterface.go`
- Modify: `server/channels/app/email/email_test.go`
- Modify: `server/i18n/en.json`

**Interfaces:**
- Produces (Go `model`):
  - `MobileQRLoginURLScheme = "bettermost"`, `MobileQRLoginPath = "/login/mobile_qr"`
  - `MobileQRLoginTokenExpirySecondsDefault = 90`, `Min = 60`, `Max = 120`
  - `ServiceSettings.EnableMobileQRLogin *bool` (default `true`), `ServiceSettings.MobileQRLoginTokenExpirySeconds *int` (default `90`)
  - `TokenTypeMobileQRLogin = "mobile_qr_login"`, `SessionPropMobileQRSourceSessionId = "mobile_qr_source_session_id"`
  - `WebsocketEventMobileQRLoginRedeemed = "mobile_qr_login_redeemed"`
  - `AuditEventCreateMobileQRLoginToken`, `AuditEventPreviewMobileQRLoginToken`, `AuditEventLoginWithMobileQRToken`
  - Types `MobileQRLoginToken`, `MobileQRLoginTokenExtra`, `MobileQRLoginPreview`, `MobileQRLoginResponse`
  - `BuildMobileQRLoginLink(siteURL, token string) (string, error)`
  - `Client4.CreateMobileQRLoginToken(ctx)`, `Client4.PreviewMobileQRLoginToken(ctx, token)`, `Client4.LoginWithMobileQRToken(ctx, token, deviceId, voipDeviceId)`
- Produces (Go `email.ServiceInterface`):
  - `SendMobileQRLoginEmail(email, locale, siteURL, deviceDescription string, loginTime time.Time) error`

- [ ] **Step 1: Write model unit tests in `server/public/model/mobile_qr_login_test.go` and config client test additions in `server/config/client_test.go`**

Assert `BuildMobileQRLoginLink("https://chat.example.com", "abc")` returns `"bettermost://chat.example.com/login/mobile_qr?t=abc"`, preserves subpaths (`https://chat.example.com/mm/` → `bettermost://chat.example.com/mm/login/mobile_qr?t=abc`) and ports (`http://localhost:8065` → `bettermost://localhost:8065/login/mobile_qr?t=abc`), and rejects empty/hostless URLs. Assert `ServiceSettings.SetDefaults` sets `EnableMobileQRLogin = true` and `MobileQRLoginTokenExpirySeconds = 90`, `IsValid` accepts `60..120` and rejects `59` and `121`, and `GenerateClientConfig` emits `"EnableMobileQRLogin"`.

- [ ] **Step 2: Run model and config tests to verify they fail**

Run: `cd server && go test ./public/model -run TestBuildMobileQRLoginLink\|TestMobileQRLoginConfig`
Expected: FAIL (undefined symbols).

- [ ] **Step 3: Implement model types, config defaults/validation, client4 methods, audit/session/token/ws constants, client config exposure, sanitized_config.json, email service + mock + test, and `server/i18n/en.json`**

Follow `pr-40437.diff` for all files above with three Bettermost adaptations:
1. `MobileQRLoginURLScheme = "bettermost"` in `server/public/model/mobile_qr_login.go`.
2. `s.EnableMobileQRLogin = new(true)` in `ServiceSettings.SetDefaults` (`server/public/model/config.go`).
3. In `server/channels/app/email/email_test.go`, fail the test on missing Inbucket delivery (do not skip on error after polling) and keep all `server/i18n/en.json` strings free of `"Mattermost"`.

- [ ] **Step 4: Run Go tests for model, config, email, and support packet**

Run: `cd server && go test ./public/model -run "TestBuildMobileQRLoginLink|TestMobileQRLogin|TestConfig" && go test ./config/... && go test ./channels/app/email -run TestSendMobileQRLoginEmail && go test ./channels/app/platform -run TestSanitized`
Expected: PASS (note: if Inbucket is unavailable locally in `email_test.go`, verify unit behavior with `go test -run` and confirm compilation with `go test -c ./channels/app/email`).

- [ ] **Step 5: Commit Task 1**

```bash
git add server/public/model/ server/config/ server/channels/app/platform/testdata/support_packet/sanitized_config.json server/channels/app/email/ server/i18n/en.json
git commit -m "feat(server): add mobile QR login model, config, client4 and email" \
  -m "Upstream: mattermost/mattermost#40437" \
  -m "Upstream-Status: adapted" \
  -m "Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>"
```

---

### Task 2: Server App Logic, API4 Handlers & OpenAPI Spec

**Files:**
- Create: `server/channels/app/mobile_qr_login.go`
- Create: `server/channels/app/mobile_qr_login_test.go`
- Modify: `server/channels/api4/user.go`
- Create: `server/channels/api4/mobile_qr_login_test.go`
- Modify: `api/v4/source/definitions.yaml`
- Modify: `api/v4/source/users.yaml`

**Interfaces:**
- Consumes: Task 1 `model` types/constants/audit events and `email.ServiceInterface.SendMobileQRLoginEmail`.
- Produces (HTTP REST):
  - `POST /api/v4/users/me/mobile_login_token` → `200 {link, qr_code, expires_at, session_id}` | `403` | `501`
  - `POST /api/v4/users/login/mobile_qr/preview` → `200 {username, display_name, site_name}` | `400` | `401`
  - `POST /api/v4/users/login/mobile_qr` → `200 {token, csrf}` (+ `Token` header) | `400` | `401`

- [ ] **Step 1: Add app and api4 tests (`server/channels/app/mobile_qr_login_test.go`, `server/channels/api4/mobile_qr_login_test.go`)**

Port test cases from `pr-40437.diff`, asserting `bettermost://` prefix on `result.Link`, `501` when `EnableMobileQRLogin == false` or `SiteURL == ""`, `403` for mobile/PAT/OAuth/bot/local sessions, `400` on invalid `device_id`/`voip_device_id` without consuming the token, non-consuming preview, atomic single-use redemption, generic `401` on all invalid/expired/revoked-source-session cases, `mobile_qr_login_redeemed` WS event payload, SAML/OAuth marker preservation, and background email dispatch.

- [ ] **Step 2: Run new app/api4 tests to verify they fail**

Run: `cd server && go test ./channels/app -run TestMobileQRLogin && go test ./channels/api4 -run TestMobileQRLogin`
Expected: FAIL (undefined methods).

- [ ] **Step 3: Implement `server/channels/app/mobile_qr_login.go`, wire routes and handlers in `server/channels/api4/user.go`, and update OpenAPI YAML (`api/v4/source/definitions.yaml`, `api/v4/source/users.yaml`)**

Ensure:
- `api/v4/source/users.yaml` documents `bettermost://` deep links (not `mattermost://`).
- Rate limits match upstream (`PerSec: 2, MaxBurst: 5` on `/login/mobile_qr` and `/login/mobile_qr/preview`).
- Audit records never include the raw QR token.
- Tests account for `EnableMobileQRLogin` defaulting to `true` (explicitly set `false` in disabled-feature subtests).

- [ ] **Step 4: Run server app, api4, and vet checks**

Run: `cd server && go test -v ./channels/app -run MobileQRLogin && go test -v ./channels/api4 -run MobileQRLogin && go vet ./public/model/... ./config/... ./channels/app/... ./channels/api4/...`
Expected: PASS, 0 vet issues.

- [ ] **Step 5: Commit Task 2**

```bash
git add server/channels/app/mobile_qr_login.go server/channels/app/mobile_qr_login_test.go server/channels/api4/user.go server/channels/api4/mobile_qr_login_test.go api/v4/source/definitions.yaml api/v4/source/users.yaml
git commit -m "feat(server): add mobile QR login endpoints, app service and OpenAPI spec" \
  -m "Upstream: mattermost/mattermost#40437" \
  -m "Upstream-Status: adapted" \
  -m "Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>"
```

---

### Task 3: Webapp Client, Redux, WebSocket, Account Menu & QR Modal

**Files:**
- Modify: `webapp/platform/types/src/config.ts`
- Modify: `webapp/platform/types/src/users.ts`
- Modify: `webapp/platform/client/src/client4.ts`
- Modify: `webapp/platform/client/src/websocket_events.ts`
- Modify: `webapp/platform/client/src/websocket_message.ts`
- Modify: `webapp/platform/client/src/websocket_messages.ts`
- Modify: `webapp/channels/src/packages/mattermost-redux/src/actions/users.ts`
- Create: `webapp/channels/src/actions/views/mobile_qr_login.ts`
- Modify: `webapp/channels/src/actions/websocket_actions.ts`
- Modify: `webapp/channels/src/actions/websocket_actions.test.ts`
- Create: `webapp/channels/src/reducers/views/mobile_qr_login.ts`
- Create: `webapp/channels/src/reducers/views/mobile_qr_login.test.ts`
- Modify: `webapp/channels/src/reducers/views/index.ts`
- Modify: `webapp/channels/src/types/store/views.ts`
- Modify: `webapp/channels/src/utils/constants.tsx`
- Create: `webapp/channels/src/components/mobile_qr_login_modal/index.ts`
- Create: `webapp/channels/src/components/mobile_qr_login_modal/mobile_qr_login_modal.scss`
- Create: `webapp/channels/src/components/mobile_qr_login_modal/mobile_qr_login_modal.tsx`
- Create: `webapp/channels/src/components/mobile_qr_login_modal/mobile_qr_login_modal.test.tsx`
- Modify: `webapp/channels/src/components/user_account_menu/index.ts`
- Modify: `webapp/channels/src/components/user_account_menu/user_account_menu.tsx`
- Create: `webapp/channels/src/components/user_account_menu/user_account_mobile_qr_login_menuitem.tsx`
- Create: `webapp/channels/src/components/user_account_menu/user_account_mobile_qr_login_menuitem.test.tsx`
- Modify: `webapp/channels/src/i18n/en.json`

**Interfaces:**
- Consumes: Task 2 `POST /api/v4/users/me/mobile_login_token` and `mobile_qr_login_redeemed` WS event.
- Produces:
  - `Client4.createMobileQRLoginToken(): Promise<MobileQRLoginToken>`
  - `createMobileQRLoginToken()` Redux action in `mattermost-redux/actions/users.ts`
  - `ModalIdentifiers.MOBILE_QR_LOGIN`
  - `state.views.mobileQRLogin.redeemed: MobileQRLoginRedeemed | null`
  - `UserAccountMobileQRLoginMenuItem` visible iff `config.EnableMobileQRLogin === 'true' && Boolean(config.SiteURL?.trim())`

- [ ] **Step 1: Write failing webapp tests**

Port tests from `pr-40437.diff` for:
- `reducers/views/mobile_qr_login.test.ts`
- `actions/websocket_actions.test.ts` (`mobile_qr_login_redeemed` dispatch)
- `components/mobile_qr_login_modal/mobile_qr_login_modal.test.tsx` (assert `"Bettermost mobile app"` copy, loading, countdown, expired → regenerate, 403 error, redeemed → device label → revoke button → signed out, ignores events for other `sourceSessionId`)
- `components/user_account_menu/user_account_mobile_qr_login_menuitem.test.tsx` — include tests verifying item is **shown** when `EnableMobileQRLogin: 'true'` and `SiteURL: 'https://chat.example.com'`, and **hidden** when `EnableMobileQRLogin` is `'false'`/`undefined` OR `SiteURL` is `''`/`'   '`/`undefined` (Review Focus #1).

- [ ] **Step 2: Run new webapp tests to verify they fail**

Run: `cd webapp && npm test -- --watchAll=false channels/src/reducers/views/mobile_qr_login.test.ts channels/src/components/mobile_qr_login_modal/mobile_qr_login_modal.test.tsx channels/src/components/user_account_menu/user_account_mobile_qr_login_menuitem.test.tsx`
Expected: FAIL (missing modules/symbols).

- [ ] **Step 3: Implement platform types/client, Redux action/reducer/WS wiring, Account Menu item (with `SiteURL` guard), QR Modal (Bettermost branding), and `webapp/channels/src/i18n/en.json`**

Replace all `"Mattermost mobile app"` occurrences in JSX and `en.json` with `"Bettermost mobile app"`. Ensure existing `user_account_menu` tests still pass.

- [ ] **Step 4: Run webapp tests and TypeScript check**

Run: `cd webapp && npm test -- --watchAll=false channels/src/reducers/views/mobile_qr_login.test.ts channels/src/actions/websocket_actions.test.ts channels/src/components/mobile_qr_login_modal/mobile_qr_login_modal.test.tsx channels/src/components/user_account_menu/ && npm run check-types`
Expected: PASS, 0 type errors.

- [ ] **Step 5: Commit Task 3**

```bash
git add webapp/platform/ webapp/channels/src/
git commit -m "feat(webapp): add Sign in on mobile QR modal and account menu item" \
  -m "Upstream: mattermost/mattermost#40437" \
  -m "Upstream-Status: adapted" \
  -m "Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>"
```

---

### Task 4: System Console (`environment/mobile_security` Unlocked for Bettermost)

**Files:**
- Modify: `webapp/channels/src/components/admin_console/admin_definition.tsx`
- Create: `webapp/channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx`
- Modify: `webapp/channels/src/i18n/en.json`

**Interfaces:**
- Consumes: Task 1 config keys `ServiceSettings.EnableMobileQRLogin` and `ServiceSettings.MobileQRLoginTokenExpirySeconds` (`environment_mobile_security`).
- Produces: Accessible `/admin_console/environment/mobile_security` page on unlicensed Bettermost showing `MobileSecuritySettings.MobileQRLogin`.

- [ ] **Step 1: Write failing System Console tests in `webapp/channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx`**

Port upstream tests and add Review Focus #5 assertions:
- `AdminDefinition.environment.subsections.mobile_security.isHidden(config, state, unlicensed)` returns `false` when the user has `RESOURCE_KEYS.ENVIRONMENT.MOBILE_SECURITY` read permission and `true` when lacking permission.
- `AdminDefinition.environment.subsections.mobile_security_feature_discovery.isHidden` is `true` (never shown as duplicate sidebar upsell).
- `MobileSecuritySettings.General` has `isHidden` returning `true` when unlicensed and `false` with Enterprise license.
- `MobileSecuritySettings.Intune` has `isHidden` returning `true` when unlicensed and `false` with EnterpriseAdvanced license (no Mattermost "Contact sales" card on unlicensed Bettermost).
- `MobileSecuritySettings.MobileQRLogin` has a `MessageDescriptor` `title` (`id: 'admin.mobileSecurity.sections.mobileQRLogin.title'`, `defaultMessage: 'Sign in from a workstation'`), Bettermost help text with `BlockableLink` to `/admin_console/environment/session_lengths`, and range validator `60..120`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd webapp && npm test -- --watchAll=false channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Update `webapp/channels/src/components/admin_console/admin_definition.tsx` and `webapp/channels/src/i18n/en.json`**

Apply the exact changes from Spec §5.2:
- Import `BlockableLink`.
- Remove `it.not(it.minLicenseTier(LicenseSkus.Enterprise))` from `mobile_security.isHidden` (keep permission check).
- Add `isHidden: it.not(it.minLicenseTier(LicenseSkus.Enterprise))` on `MobileSecuritySettings.General`.
- Add `MobileSecuritySettings.MobileQRLogin` section with translatable `defineMessage` title, Bettermost-branded `enableDescription`, `BlockableLink` to `/admin_console/environment/session_lengths`, and `[60, 120]` validator.
- Add `isHidden: it.not(it.minLicenseTier(LicenseSkus.EnterpriseAdvanced))` on `MobileSecuritySettings.Intune`.
- Keep `MobileSecuritySettings.EphemeralMode` untouched.
- Set `mobile_security_feature_discovery.isHidden` to `true`.

- [ ] **Step 4: Run System Console tests and check types/lint**

Run: `cd webapp && npm test -- --watchAll=false channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx channels/src/components/admin_console/admin_definition_mobile_ephemeral_mode.test.tsx channels/src/utils/admin_console_index.test.tsx && npm run check-types`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add webapp/channels/src/components/admin_console/admin_definition.tsx webapp/channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx webapp/channels/src/i18n/en.json
git commit -m "feat(webapp): expose mobile QR login settings in System Console without Enterprise license" \
  -m "Upstream: mattermost/mattermost#40437" \
  -m "Upstream-Status: adapted" \
  -m "Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>"
```

---

### Task 5: Mobile Client, Session Actions, Deep Link, Launch, Native-Intent & i18n

**Files:**
- Modify: `mobile/types/api/users.d.ts`
- Modify: `mobile/types/launch/index.ts`
- Modify: `mobile/app/constants/deep_linking.ts`
- Modify: `mobile/app/client/rest/users.ts`
- Modify: `mobile/app/client/rest/users.test.ts`
- Modify: `mobile/app/actions/remote/session.ts`
- Modify: `mobile/app/actions/remote/session.test.ts`
- Modify: `mobile/app/utils/deep_link/index.ts`
- Modify: `mobile/app/utils/deep_link/index.test.ts`
- Modify: `mobile/app/routes/+native-intent.ts`
- Modify: `mobile/app/routes/+native-intent.test.ts`
- Modify: `mobile/app/init/launch.ts`
- Modify: `mobile/app/init/launch.test.ts`
- Modify: `mobile/assets/base/i18n/en.json`

**Interfaces:**
- Consumes: Task 2 `POST /api/v4/users/login/mobile_qr/preview` and `POST /api/v4/users/login/mobile_qr`; existing Bettermost push helpers (`getDeviceTokenForLogin`, `syncSessionPropsForServer`) and keychain (`setServerCredentials`).
- Produces:
  - `DeepLink.MobileQrLogin = 'mobile_qr_login'`
  - `ClientUsersMix.getMobileQrLoginPreview(token: string): Promise<MobileQrLoginPreview>`
  - `ClientUsersMix.loginByMobileQrToken(token: string, deviceId?: string, voipDeviceId?: string): Promise<{token: string; csrf: string}>`
  - `getMobileQrLoginPreview(serverUrl, token)` → `{preview, serverUrl} | {alreadySignedIn} | {error}`
  - `mobileQrLogin(serverUrl, token)` → `LoginActionResponse & {alreadySignedIn?: string; redeemAttempted?: boolean}`
  - `handleDeepLink(...)` → `Promise<DeepLinkResult>` where `DeepLinkResult = {error: boolean; alertShown?: boolean; signedIn?: boolean}`

- [ ] **Step 1: Write failing mobile unit tests across `users.test.ts`, `session.test.ts`, `deep_link/index.test.ts`, `+native-intent.test.ts`, and `launch.test.ts`**

Port all tests from `pr-10395.diff` (using `bettermost://` and `https://`) and add tests pinning Review Focus #2, #3, #4 plus Bettermost RuStore Push:
- `session.test.ts`:
  - `mobileQrLogin` passes `getDeviceTokenForLogin(deviceId)` (not raw RuStore token) to `loginByMobileQrToken`, awaits `setServerCredentials(serverUrlToUse, sessionToken)`, and calls `syncSessionPropsForServer(serverUrlToUse, {force: false})` after `completeSSOLogin` when `deviceId && !getDeviceTokenForLogin(deviceId)`.
  - `mobileQrLogin` re-checks `DatabaseManager.searchUrl(serverUrlToUse)` after `resolveServerUrl` and returns `{alreadySignedIn, failed: false, redeemAttempted: false}` without calling `NetworkManager.createClient` if another login completed concurrently (Review Focus #4).
  - `mobileQrLogin` returns `{error, failed: true, redeemAttempted: false}` if `getClientConfigOld()` fails before `loginByMobileQrToken`, and `{error, failed: true, redeemAttempted: true}` if `loginByMobileQrToken` itself fails (Review Focus #3).
- `deep_link/index.test.ts`:
  - When `mobileQrLogin` fails with `redeemAttempted: false`, rescanning the same code immediately retries instead of returning the cached failure (Review Focus #3).
  - Successful QR sign-in returns `{error: false, signedIn: true}`; already-signed-in / cancelled returns `{error: false, signedIn: false}` (or `signedIn` falsy).
- `launch.test.ts`:
  - Cold-start QR link to an alias URL whose server is already signed in (`existingServer` initially `undefined`, `handleDeepLink` returns `{error: false, signedIn: false}`) falls through to normal active-server cold-start launch instead of skipping cold-start entry (Review Focus #2).
- `+native-intent.test.ts`:
  - `redirectSystemPath` suppresses `alertInvalidDeepLink` when `parseAndHandleDeepLink` returns `{error: true, alertShown: true}`.

- [ ] **Step 2: Run targeted mobile Jest tests to verify they fail**

Run: `cd mobile && npx jest app/client/rest/users.test.ts app/actions/remote/session.test.ts app/utils/deep_link/index.test.ts app/routes/+native-intent.test.ts app/init/launch.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement all mobile changes**

Adapt `pr-10395.diff` onto Bettermost:
- `mobile/types/api/users.d.ts`, `mobile/types/launch/index.ts`, `mobile/app/constants/deep_linking.ts`
- `mobile/app/client/rest/users.ts`: add `loginByMobileQrToken` and `getMobileQrLoginPreview`.
- `mobile/app/actions/remote/session.ts`: extract `resolveServerUrl`, add `getMobileQrLoginPreview` and `mobileQrLogin` with post-resolve `searchUrl` guard, `getDeviceTokenForLogin` + `syncSessionPropsForServer` (RuStore), `await setServerCredentials(serverUrlToUse, sessionToken)`, and accurate `redeemAttempted` reporting.
- `mobile/app/utils/deep_link/index.ts`: add `DeepLink.MobileQrLogin` parsing, preview + confirmation alert, per-server queue, de-dupe map (cache only when `redeemAttempted`), return `{error, alertShown, signedIn}`.
- `mobile/app/routes/+native-intent.ts`: update `redirectSystemPath` to check `if (error && !alertShown)`.
- `mobile/app/init/launch.ts`: handle `DeepLink.MobileQrLogin` using `if (result.signedIn)` before taking the `coldStart = false` authenticated route shortcut.
- `mobile/assets/base/i18n/en.json`: add `mobile_qr_login.*` keys.

- [ ] **Step 4: Run mobile Jest tests, ESLint, and TypeScript check**

Run: `cd mobile && npx jest app/client/rest/users.test.ts app/actions/remote/session.test.ts app/utils/deep_link/index.test.ts app/routes/+native-intent.test.ts app/init/launch.test.ts && npm run check`
Expected: PASS, 0 lint/tsc errors.

- [ ] **Step 5: Commit Task 5**

```bash
git add mobile/
git commit -m "feat(mobile): sign in and add server via workstation QR code deep link" \
  -m "Upstream: mattermost/mattermost-mobile#10395" \
  -m "Upstream-Status: adapted" \
  -m "Co-Authored-By: Joram Wilander <jwilander@users.noreply.github.com>"
```

---

### Task 6: Upstream Tracking (`UPSTREAM.yaml`) & Final Cross-Surface Verification

**Files:**
- Modify: `UPSTREAM.yaml`
- Commit: `docs/superpowers/specs/2026-12-10-mobile-qr-login-design.md`
- Commit: `docs/superpowers/plans/2026-12-10-mobile-qr-login.md`

**Interfaces:**
- Consumes: Final commit SHAs from Tasks 1–5.
- Produces: Valid `UPSTREAM.yaml` entries for `mattermost/mattermost#40437` and `mattermost/mattermost-mobile#10395`.

- [ ] **Step 1: Add `tracked_prs` entries in `UPSTREAM.yaml`**

Record:
- `mattermost/mattermost` PR `40437` (`status: adapted`, `category: feature`, `upstream_state_at_import: open`, `upstream_head_sha: 5fcad64328b26a370ce06f99406bbcc2a61c2b0c`, `bettermost_commit: "<server+webapp SHAs>"`, notes listing `bettermost://`, `EnableMobileQRLogin` default `true`, `SiteURL` visibility guard, unlicensed `environment/mobile_security`, Bettermost branding, CodeRabbit fixes).
- `mattermost/mattermost-mobile` PR `10395` (`status: adapted`, `category: feature`, `upstream_state_at_import: open`, `upstream_head_sha: a3262d36554ac4c0e428f1f2f7b9ce3e9478787c`, `bettermost_commit: "<mobile SHA>"`, notes listing `bettermost://`, RuStore Push sync, `redirectSystemPath` adaptation, post-resolve `searchUrl` guard, accurate `redeemAttempted` & cold-start `signedIn` handling).

- [ ] **Step 2: Validate `UPSTREAM.yaml` and run branding grep check across the diff**

Run: `python3 -c "import yaml; yaml.safe_load(open('UPSTREAM.yaml')); print('YAML OK')"` and `git diff origin/main -- ':!UPSTREAM.yaml' ':!docs/superpowers/*' | grep -iE '^\+.*mattermost://' || echo "No mattermost:// links added"`
Expected: `YAML OK` and `No mattermost:// links added`.

- [ ] **Step 3: Run targeted verification across all three components**

Run:
- `cd server && go test ./public/model -run "MobileQRLogin|BuildMobileQR" && go test ./config/... && go test ./channels/app -run MobileQRLogin && go test ./channels/api4 -run MobileQRLogin && go test ./channels/app/platform -run TestSanitized`
- `cd webapp && npm test -- --watchAll=false channels/src/reducers/views/mobile_qr_login.test.ts channels/src/actions/websocket_actions.test.ts channels/src/components/mobile_qr_login_modal/ channels/src/components/user_account_menu/ channels/src/components/admin_console/admin_definition_mobile_qr_login.test.tsx channels/src/components/admin_console/admin_definition_mobile_ephemeral_mode.test.tsx && npm run check-types`
- `cd mobile && npx jest app/client/rest/users.test.ts app/actions/remote/session.test.ts app/utils/deep_link/index.test.ts app/routes/+native-intent.test.ts app/init/launch.test.ts && npm run check`
Expected: All PASS.

- [ ] **Step 4: Commit `UPSTREAM.yaml`**

```bash
git add UPSTREAM.yaml
git commit -m "chore(upstream): track adapted mobile QR login PRs (#40437, #10395)"
```
