#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./tauri.conf.json").version')
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
app="$stage/volume/TernTTY.app"
resources="$app/Contents/Resources"
bin="$app/Contents/MacOS"
mkdir -p release "$bin" "$resources/extensions" "$stage/icon.iconset"
arch=$(uname -m)
build="${CARGO_TARGET_DIR:-target}"
swift_opts=(-O)
if [[ "${TERN_MAC_TARGET:-}" == aarch64-apple-darwin ]]; then
 arch=arm64
 build="$build/aarch64-apple-darwin"
 swift_opts+=(-target arm64-apple-macosx11.0)
fi
cp "$build/release/terntty" "$bin/TernTTY"
cp LICENSE NOTICE "$resources/"
cp extensions/*.{tern,json,md} "$resources/extensions/"
swiftc "${swift_opts[@]}" packaging/TernVerify.swift -o "$bin/TernVerify"
for file in "$bin/TernTTY" "$bin/TernVerify"; do
 lipo "$file" -verify_arch "$arch"
done
for size in 16 32 128 256 512; do
 sips -z "$size" "$size" icons/terntty.png --out "$stage/icon.iconset/icon_${size}x${size}.png" >/dev/null
 double=$((size * 2))
 sips -z "$double" "$double" icons/terntty.png --out "$stage/icon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$stage/icon.iconset" -o "$resources/TernTTY.icns"
cat >"$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleDisplayName</key><string>TernTTY</string>
<key>CFBundleName</key><string>TernTTY</string>
<key>CFBundleExecutable</key><string>TernTTY</string>
<key>CFBundleIdentifier</key><string>app.ssh-as.desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleIconFile</key><string>TernTTY.icns</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>CFBundleVersion</key><string>$version</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
EOF
plutil -lint "$app/Contents/Info.plist"
for file in "$bin/TernVerify" "$app"; do codesign --force --options runtime --sign "${APPLE_SIGN_IDENTITY:--}" "$file"; done
codesign --verify --strict --deep "$app"
ln -s /Applications "$stage/volume/Applications"
out="release/TernTTY-$version-macOS-$arch.dmg"
hdiutil create -ov -volname TernTTY -srcfolder "$stage/volume" -format UDZO "$out"
hdiutil verify "$out"
if [[ -n "${APPLE_NOTARY_PROFILE:-}" ]]; then
 xcrun notarytool submit "$out" --keychain-profile "$APPLE_NOTARY_PROFILE" --wait
 xcrun stapler staple "$out"
fi
