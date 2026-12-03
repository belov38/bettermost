#!/bin/bash
set -eu

# Requires sha256sum, on osx you can do
# brew install coreutils

function print_link {
  local URL="${1}"
  local CHECKSUM="$(curl -s -S -L "${URL}" | sha256sum | awk '{print $1}')"
  echo "- ${URL}"
  echo "  - SHA-256 Checksum: \`${CHECKSUM}\`"
}

VERSION="$1" # such as 3.7.1, 4.0.0-rc1
BASE_URL="https://github.com/belov38/bettermost/releases/download/v${VERSION}"

cat <<-MD
### Bettermost Desktop v${VERSION} has been cut!

Release notes can be found here: https://github.com/belov38/bettermost/releases/tag/v${VERSION}

The download links can be found below.

#### Windows - installer files
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-win-x64.msi")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-win-arm64.msi")

#### Windows - zip files
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-win-x64.zip")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-win-arm64.zip")

#### Mac
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-mac-universal.dmg")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-mac-x64.dmg")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-mac-arm64.dmg")

#### Linux
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-arm64.tar.gz")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-x64.tar.gz")

#### Linux (Unofficial) - deb files
$(print_link "${BASE_URL}/bettermost-desktop_${VERSION}-1_arm64.deb")
$(print_link "${BASE_URL}/bettermost-desktop_${VERSION}-1_amd64.deb")

#### Linux (Unofficial) - rpm files (beta)
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-aarch64.rpm")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-x86_64.rpm")

#### Linux (Unofficial) - AppImage files
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-arm64.AppImage")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-x86_64.AppImage")

#### Linux (Unofficial) - flatpak files (beta)
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-aarch64.flatpak")
$(print_link "${BASE_URL}/bettermost-desktop-${VERSION}-linux-x86_64.flatpak")
MD
