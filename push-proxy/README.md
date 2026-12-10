# Mattermost Push Proxy ![CircleCI branch](https://img.shields.io/circleci/project/github/mattermost/mattermost-push-proxy/master.svg)

See https://developers.mattermost.com/contribute/mobile/push-notifications/service/

## VoIP push notifications (iOS Calls)

The proxy delivers PushKit / VoIP pushes for iOS calls. Dispatch is driven by the `transport` field on the incoming notification: when `transport=voip`, the proxy emits a VoIP-shaped APNs request (`apns-push-type: voip`, topic `<ApplePushTopic>.voip`, minimal payload) using the existing `apple_rn` / `apple_rnbeta` `ApplePushSettings` entry indicated by the message's `platform`. No extra configuration block is required; the same APNs key is reused for both standard and VoIP pushes.

Operator prerequisites:

- The iOS app bundle must declare the `voip` background mode and ship with an entitlement granting the `<bundle>.voip` APNs topic.

No changes to the standard `apple_rn` / `apple_rnbeta` entries are required.

## RuStore Push notifications (Android)

The proxy supports direct delivery to RuStore Push (`https://vkpns.rustore.ru/v1/projects/{project_id}/messages:send`) for `rustore_rn` / `rustore_rn-v2` device registrations via `RuStorePushSettings` (`Type: "rustore_rn"`, `ProjectId`, and `ServiceTokenFile` or `ServiceToken`; optional `Endpoint` override). RuStore targets are disabled by default (`"RuStorePushSettings": []`). See [`docs/RUSTORE_PUSH.md`](../docs/RUSTORE_PUSH.md) for full setup and verification details.

## Huawei Push Kit (Android without Google Services)

The proxy optionally relays Android data messages to Huawei Push Kit via `HuaweiPushSettings` (disabled by default when omitted or empty). Configure an entry with `"Type": "huawei_rn"`, OAuth `ClientID` (used both for token acquisition and the `/v1/<ClientID>/messages:send` path), and `ClientSecret` (plus optional `Urgency`, `Category`, `TTL`, `AuthURL`, `APIURL`). See `docs/HUAWEI_PUSH_KIT.md` in the monorepo for AppGallery Connect setup, default `NORMAL` data-message background limitations vs `HIGH` restrictions (`80300011`), and verification details.

# How to Release

To trigger a release of Mattermost Push-Proxy, follow these steps:

1. **For Patch Release:** Run the following command:
    ```
    make patch
    ```
   This will release a patch change.

2. **For Minor Release:** Run the following command:
    ```
    make minor
    ```
   This will release a minor change.

3. **For Major Release:** Run the following command:
    ```
    make major
    ```
   This will release a major change.
