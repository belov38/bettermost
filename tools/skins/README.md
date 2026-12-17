# Bettermost skins

Edit `skins.json` to add a preset. Both clients build independently. Run
`node tools/skins/generate.mjs` from the repository root and include the
updated client assets with the change. Use `node tools/skins/generate.mjs --check`
to detect stale copies.

Each family has a lowercase ID, a display name and a shared style. Its light and
dark variants each provide a complete Bettermost palette and optional style
overrides. Use a neighboring family as a template. The versioned client options
refer to these IDs, so keep published IDs stable.

A family with `native: true` keeps each client's built-in component styles
until the user changes the layout or typography. Its style values also seed
the editor. Use `mobileStyle` for defaults that differ on mobile, so editing
one value keeps the others at that client's usual sizes.

The shared resolver lives in
`webapp/channels/src/packages/mattermost-redux/src/constants/skin_engine.ts`.
The generator copies it to the mobile app. Standard palettes, geometry,
typography, avatar radius, chat bubbles, wallpaper and accent choices are data.
A new rendering behavior needs support in both clients.

## Sharing a configuration

Select a preset under Display → Theme, expand Customize skin, adjust the preview
and save it. Example exchange file for a Telegram chat with Linear controls,
Inter text, a Nord day palette and Dracula at night:

```json
{
  "version": 1,
  "type": "TelegramLight",
  "options": {
    "mode": "system",
    "lightPalette": "nordlight",
    "darkPalette": "draculadark",
    "layout": "linear",
    "font": "inter"
  }
}
```

The exchange format contains settings for installed presets. It cannot install
fonts, CSS or arbitrary wallpaper files. The regular custom palette editor
continues to use its own color-only JSON format.

Store the active preset in the existing theme preference. Its optional `skin`
field holds the serialized options object. This keeps every value a string for
legacy clients. When an original preset references a newer family, the stored
options use `preset.` keys for those references. Older editors retain unknown
keys during unrelated edits. If a restricted palette causes the old web editor
to insert its first permitted fallback, the updated client keeps the stored
newer palette when it is still allowed. An intentional selection of that same
fallback is indistinguishable in the old format. Use the updated editor to
make that change. The exported JSON still uses the normal option names.
Deploy the updated server before enabling the editor, as older
servers sanitize unfamiliar fields as colors. System mode follows the local
device and does not change the stored preset.
