#!/bin/sh
set -e

WORKING_DIR=$(pwd)
THIS_PATH=$(readlink -f "$0")
cd "$(dirname "$THIS_PATH")"
FULL_PATH=$(pwd)
cd "$WORKING_DIR"

cat <<EOS > org.bettermost.desktop.desktop
[Desktop Entry]
Name=Bettermost
Comment=Bettermost Desktop application for Linux
Exec="${FULL_PATH}/bettermost-desktop" %U
Terminal=false
Type=Application
MimeType=x-scheme-handler/bettermost
Icon="${FULL_PATH}/app_icon.png"
Categories=Network;InstantMessaging;
StartupWMClass=org.bettermost.desktop
EOS

chmod +x org.bettermost.desktop.desktop
