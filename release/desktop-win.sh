#!/usr/bin/env bash
# Desktop for Windows, built and signed on the Windows signing host over ssh.
# Needs WIN_HOST, WIN_DIR, WIN_SIGN_KIT and WIN_SIGN_PUBLISHER (see local.env.example).
. "$(dirname "$0")/lib.sh"
need WIN_HOST WIN_DIR WIN_SIGN_KIT WIN_SIGN_PUBLISHER
src="$WIN_DIR/src-$VERSION"
ps() { local b64; b64=$(printf "\$ProgressPreference='SilentlyContinue'; %s" "$1" | iconv -t UTF-16LE | base64); ssh "$WIN_HOST" "powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand $b64"; }
sha=$(git -C "$ROOT" rev-parse "$VERSION^{commit}")
git -C "$ROOT" ls-remote --exit-code origin "refs/tags/$VERSION" >/dev/null ||
  { echo "tag $VERSION is not on origin; push it first (the Windows host fetches it from GitHub)" >&2; exit 1; }
log "windows: fetch desktop sources at $sha on $WIN_HOST:$src"
# A real checkout of the commit: the desktop build stamps \`git rev-parse --short HEAD\` into the app.
ps "if (Test-Path '$src') { Remove-Item -Recurse -Force '$src' }
git init -q '$src'; Set-Location '$src'
git remote add origin $REPO_URL.git
git sparse-checkout set desktop
git fetch -q --depth 1 --filter=blob:none origin $sha; if (\$LASTEXITCODE) { exit 1 }
git checkout -q FETCH_HEAD; if (\$LASTEXITCODE) { exit 1 }
New-Item -ItemType Directory release | Out-Null"
scp -q "$ROOT/release/win-sign.js" "$ROOT/release/desktop-win.ps1" "$WIN_HOST:/$src/release/"
log "windows: build + sign"
ps "& '$src/release/desktop-win.ps1' -Src '$src' -Kit '$WIN_SIGN_KIT' -Publisher '$WIN_SIGN_PUBLISHER' -AppVersion '$APP_VERSION'; if (-not \$?) { exit 1 }"
log "windows: download artifacts"
for f in $(ps "Get-ChildItem '$src/desktop/release' -Recurse -Include *.zip,*.msi | % { \$_.FullName.Replace('\\','/') }" | tr -d '\r'); do
  scp -q "$WIN_HOST:/$f" "$OUT/"
done
chmod 644 "$OUT"/*win*
ls -la "$OUT" | grep -iE 'win|msi'
