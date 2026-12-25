#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
app="${G0D_APP_OUTPUT:-$PWD/dist/G0DM0D3.app}"
cache="${TMPDIR:-/tmp}/g0dc0d3-swift-module-cache"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$cache"
xcrun swiftc -swift-version 5 -O -target "$(uname -m)-apple-macosx12.0" -module-cache-path "$cache" -framework Cocoa -framework WebKit -framework Quartz -framework Speech -framework AVFoundation -framework NaturalLanguage -framework Security -framework IOKit -framework UserNotifications native/main.swift native/Dictation.swift native/ProviderKeychain.swift -o "$app/Contents/MacOS/G0DM0D3"
mkdir -p "$app/Contents/Resources/Fonts"
cp public/brand-wordmark.ttf public/brand-wordmark-LICENSE.txt "$app/Contents/Resources/Fonts/"
cp native/Info.plist "$app/Contents/Info.plist"
version="$(node -p "require('./package.json').version")"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$app/Contents/Info.plist" >/dev/null 2>&1 || true
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $version" "$app/Contents/Info.plist" >/dev/null 2>&1 || true
cp native/G0DC0D3.icns "$app/Contents/Resources/GodModeIcon.icns"
cp native/wordmark-godmode.png "$app/Contents/Resources/wordmark-godmode.png"
rm -f "$app/Contents/Resources/Assets.car"
cp LICENSE THIRD_PARTY_LICENSES.md "$app/Contents/Resources/"
plutil -lint "$app/Contents/Info.plist"
plutil -lint native/G0DM0D3.entitlements
sign_identity="${G0D_CODESIGN_IDENTITY:--}"
if [ "$sign_identity" = "-" ]; then
  codesign --force --options runtime --entitlements native/G0DM0D3.entitlements --sign "$sign_identity" "$app"
else
  codesign --force --options runtime --timestamp --entitlements native/G0DM0D3.entitlements --sign "$sign_identity" "$app"
fi
codesign --verify --deep --strict "$app"
# Finder caches bundle icons by path. Mark the rebuilt package as changed.
touch "$app"
echo "Built $app"
