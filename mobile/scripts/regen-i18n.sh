#!/usr/bin/env bash
set -e

echo Regenerating i18n files

rm -rf assets/base/i18n/en.json
echo "{}" > assets/base/i18n/en.json

npm run i18n-extract -- --mobile-dir .

echo assets/base is now regenerated. Rebuilding dist/assets/i18n

node scripts/generate-assets.js
node scripts/generate-compass-glyph-map.mjs

echo i18n files are now regenerated.
