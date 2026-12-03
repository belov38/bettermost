#!/usr/bin/env bash
# Rebuild ratex-react-native's prebuilt static Rust library (libratex_ffi.a) as a
# dynamic framework (RaTeXFFI.framework).
#
# Why: with the Xcode 27 toolchain the app links code using four personality
# routines (C++, ObjC, Swift, Rust), but compact unwind can only encode three,
# so ld fails with "Too many personality routines for compact unwind to encode".
# Moving the Rust code into its own dylib (what ld suggests) fixes the link while
# keeping compact unwind -- and therefore C++ exception handling -- intact.
#
# The result goes to ios/RaTeXFFI.xcframework, which our patch-package patch
# makes the podspec vendor instead of RaTeX.xcframework.
#
# Idempotent; invoked from ios/Podfile before `pod install`.
set -euo pipefail

MOBILE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
XCF="$MOBILE_DIR/node_modules/ratex-react-native/ios/RaTeX.xcframework"
OUT="$MOBILE_DIR/node_modules/ratex-react-native/ios/RaTeXFFI.xcframework" # referenced by the patched podspec
NAME=RaTeXFFI
MIN_IOS=15.0

if [[ ! -d "$XCF" ]]; then
    echo "ratex-dynamic-ios: $XCF not found, skipping"
    exit 0
fi
if [[ -d "$OUT" ]]; then
    exit 0 # already converted
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

printf '_ratex_parse_and_layout\n_ratex_free_display_list\n_ratex_get_last_error\n' > "$WORK/exports"

# build_slice <slice dir> <target suffix ("" or "-simulator")> <archs...>
build_slice() {
    local slice="$1" suffix="$2"; shift 2
    local fw="$WORK/$(basename "$slice")/$NAME.framework"
    mkdir -p "$fw/Headers" "$fw/Modules"
    local bins=()
    for arch in "$@"; do
        local thin="$WORK/libratex_ffi-$arch.a"
        if lipo -info "$slice/libratex_ffi.a" | grep -q "Non-fat"; then
            cp "$slice/libratex_ffi.a" "$thin"
        else
            lipo "$slice/libratex_ffi.a" -thin "$arch" -output "$thin"
        fi
        xcrun clang -dynamiclib -target "$arch-apple-ios$MIN_IOS$suffix" \
            -isysroot "$(xcrun --sdk "$([[ -n $suffix ]] && echo iphonesimulator || echo iphoneos)" --show-sdk-path)" \
            -Wl,-force_load,"$thin" -Wl,-exported_symbols_list,"$WORK/exports" \
            -install_name "@rpath/$NAME.framework/$NAME" -Wl,-dead_strip_dylibs \
            -framework Foundation -framework Security -lc++ -lresolv \
            -o "$WORK/$NAME-$arch"
        bins+=("$WORK/$NAME-$arch")
    done
    lipo -create "${bins[@]}" -output "$fw/$NAME"
    cp "$slice/Headers/ratex.h" "$fw/Headers/"
    cat > "$fw/Modules/module.modulemap" <<EOF
framework module $NAME {
    header "ratex.h"
    export *
}
EOF
    cat > "$fw/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key><string>$NAME</string>
    <key>CFBundleIdentifier</key><string>org.bettermost.$NAME</string>
    <key>CFBundleName</key><string>$NAME</string>
    <key>CFBundlePackageType</key><string>FMWK</string>
    <key>CFBundleShortVersionString</key><string>1.0</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>MinimumOSVersion</key><string>$MIN_IOS</string>
</dict>
</plist>
EOF
    echo "$fw"
}

DEVICE_FW=$(build_slice "$XCF/ios-arm64" "" arm64 | tail -1)
SIM_FW=$(build_slice "$XCF/ios-arm64_x86_64-simulator" "-simulator" arm64 x86_64 | tail -1)

xcodebuild -create-xcframework -framework "$DEVICE_FW" -framework "$SIM_FW" \
    -output "$WORK/$NAME.xcframework" >/dev/null
mv "$WORK/$NAME.xcframework" "$OUT"
echo "ratex-dynamic-ios: converted libratex_ffi.a to $NAME.framework"
