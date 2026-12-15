# Builds the desktop app for Windows (x64 + arm64, .zip + .msi) from a source tree and signs
# every binary with Trusted Signing. Runs on the Windows signing host (desktop-win.sh, with
# -Kit) or on a GitHub Actions Windows runner (release.yml, with -Dlib and -Metadata after
# azure/login, Node from actions/setup-node).
param(
  [Parameter(Mandatory)] [string]$Src,       # repo checkout (desktop\ and release\)
  [string]$NodeVersion = '24.16.0',          # downloaded next to $Src unless -SystemNode
  [switch]$SystemNode,                       # use the node already on PATH
  [string]$Kit,                              # Trusted Signing kit (see release/local.env.example)
  [string]$Dlib,                             # or: Azure.CodeSigning.Dlib.dll, az and .NET on PATH
  [string]$Metadata,                         # with -Dlib: the dlib's metadata.json
  [Parameter(Mandatory)] [string]$Publisher, # expected signer, e.g. 'My Company Ltd'
  [string]$AppVersion,                       # X.Y.Z[-pre] stamped by electron-builder; empty keeps package.json's
  [switch]$SkipBuild                         # only sign + verify an existing build
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$tools = Split-Path -Parent $Src
if (-not $SystemNode) {
  $node = Join-Path $tools "node-v$NodeVersion-win-x64"
  if (-not (Test-Path "$node\node.exe")) {
    Invoke-WebRequest "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-x64.zip" -OutFile "$tools\node.zip"
    Expand-Archive "$tools\node.zip" $tools -Force; Remove-Item "$tools\node.zip"
  }
  $env:PATH = "$node;$env:PATH"
}
if ($Kit) {
  $env:WIN_SIGN_KIT = $Kit
  Remove-Item Env:WIN_SIGN_DLIB -ErrorAction SilentlyContinue
  $Metadata = "$Kit\metadata.json"
} elseif ($Dlib -and $Metadata) {
  $env:WIN_SIGN_DLIB = $Dlib
  Remove-Item Env:WIN_SIGN_KIT -ErrorAction SilentlyContinue
} else {
  throw 'pass -Kit, or -Dlib and -Metadata'
}
$md = Join-Path $tools 'sign-metadata.json'
$meta = Get-Content $Metadata -Raw | ConvertFrom-Json
$meta | Add-Member -Force CorrelationId 'bettermost-desktop'
$meta | ConvertTo-Json | Set-Content $md -Encoding ascii
$env:WIN_SIGN_METADATA = $md
# electron-builder.ts switches to its own azureSignOptions when AZURE_CLIENT_ID is set; signing
# goes through win-sign.js instead.
Remove-Item Env:AZURE_CLIENT_ID -ErrorAction SilentlyContinue
Set-Location "$Src\desktop"
function Run { $exe = $args[0]; [string[]]$rest = if ($args.Count -gt 1) { $args[1..($args.Count - 1)] } else { @() }; & $exe @rest; if ($LASTEXITCODE -ne 0) { throw "$args failed: $LASTEXITCODE" } }
if (-not $SkipBuild) {
  Run npm.cmd ci
  Run npm.cmd run build-prod
  # @(...) keeps an array: a one-element array returned from `if` unrolls to a string, and
  # splatting a string passes it one character per argument.
  [string[]]$versionArgs = @(if ($AppVersion) { "-c.extraMetadata.version=$AppVersion" })
  Run npx.cmd electron-builder --win zip msi --x64 --arm64 --publish=never "-c.win.signtoolOptions.sign=../release/win-sign.js" @versionArgs
}
# electron-builder signs the binaries it packs but not the .msi itself.
foreach ($m in Get-ChildItem release -Recurse -Filter *.msi) {
  if ((Get-AuthenticodeSignature $m.FullName).Status -ne 'Valid') {
    Run node.exe -e "require('../release/win-sign.js').default({path: process.argv[1]}).catch((e) => { console.error(e); process.exit(1); })" $m.FullName
  }
}
# Every PE inside the zips and the .msi files must carry a valid signature: ours, or
# Microsoft's on the redistributables Electron ships (d3dcompiler_47.dll).
$bad = @()
$check = Get-ChildItem release\win-unpacked, release\win-arm64-unpacked -Recurse -Include *.exe,*.dll,*.node -EA SilentlyContinue
$check += Get-ChildItem release -Recurse -Filter *.msi
foreach ($f in $check) {
  $s = Get-AuthenticodeSignature $f.FullName
  if ($s.Status -ne 'Valid' -or ($s.SignerCertificate.Subject -notlike "*CN=$Publisher*" -and $s.SignerCertificate.Subject -notlike 'CN=Microsoft *')) { $bad += "$($s.Status) $($f.FullName) $($s.SignerCertificate.Subject)" }
}
"checked $($check.Count) files"
if ($bad) { $bad; throw "unsigned or foreign-signed files: $($bad.Count)" }
Get-ChildItem release -Recurse -Include *.zip,*.msi | select -Expand FullName
