#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
root="$PWD"

version="${G0D_VERSION:-$(node -p "JSON.parse(require('node:fs').readFileSync('package.json','utf8')).version")}"
arch="${G0D_ARCH:-$(uname -m)}"
case "$arch" in
  arm64|aarch64)
    arch="arm64"
    swift_arch="arm64"
    node_arch="arm64"
    ;;
  x86_64|x64|amd64)
    arch="x64"
    swift_arch="x86_64"
    node_arch="x64"
    ;;
  *)
    echo "Unsupported macOS architecture: $arch" >&2
    exit 1
    ;;
esac

out_dir="${G0D_RELEASE_DIR:-$root/dist/release}"
stage_dir="${G0D_STAGE_DIR:-$root/dist/stage-macos-$arch}"
app="$stage_dir/G0DM0D3.app"
dmg="$out_dir/G0DM0D3-${version}-macos-${arch}.dmg"
cache="${TMPDIR:-/tmp}/g0dc0d3-swift-module-cache-${arch}"

rm -rf "$stage_dir"
mkdir -p "$out_dir" "$app/Contents/MacOS" "$app/Contents/Resources/Fonts" "$app/Contents/Resources/runtime/bench" "$cache"

echo "Building G0DM0D3.app v${version} (${arch})..."
xcrun swiftc -swift-version 5 -O -target "${swift_arch}-apple-macosx12.0" \
  -module-cache-path "$cache" \
  -framework Cocoa -framework WebKit -framework Quartz -framework Speech -framework AVFoundation -framework NaturalLanguage -framework Security -framework IOKit -framework UserNotifications \
  native/main.swift native/Dictation.swift native/ProviderKeychain.swift \
  -o "$app/Contents/MacOS/G0DM0D3"

cp public/brand-wordmark.ttf public/brand-wordmark-LICENSE.txt "$app/Contents/Resources/Fonts/"
cp native/Info.plist "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $version" "$app/Contents/Info.plist"
cp native/G0DC0D3.icns "$app/Contents/Resources/GodModeIcon.icns"
cp LICENSE THIRD_PARTY_LICENSES.md "$app/Contents/Resources/"

# Stage self-contained runtime (zero external npm dependencies)
rt="$app/Contents/Resources/runtime"
cp package.json LICENSE THIRD_PARTY_LICENSES.md "$rt/"
build_commit="$(git rev-parse --short=7 HEAD 2>/dev/null || echo 'unknown')"
node -e "const fs=require('node:fs'),p=process.argv[1],v=process.argv[2],c=process.argv[3],j=JSON.parse(fs.readFileSync(p,'utf8'));j.version=v;j.buildCommit=c;fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');" "$rt/package.json" "$version" "$build_commit"
cp -R src public data bin "$rt/"
chmod 755 "$rt/bin/godmode.mjs"
cat > "$rt/bin/godmode" <<'G0DCLI'
#!/bin/sh
set -eu
self="$0"
while [ -L "$self" ]; do
  link="$(readlink "$self")"
  case "$link" in
    /*) self="$link" ;;
    *) self="$(dirname "$self")/$link" ;;
  esac
done
dir="$(cd "$(dirname "$self")" && pwd)"
exec "$dir/../../node" "$dir/godmode.mjs" "$@"
G0DCLI
chmod 755 "$rt/bin/godmode"
node scripts/stage-examples.mjs "$rt"
find "$rt" -name '.DS_Store' -delete 2>/dev/null || true

# Bundle Node.js 22.13+ binary matching target arch
node_bin="${G0D_NODE_BINARY:-}"
if [ -z "$node_bin" ]; then
  host_arch="$(uname -m)"
  if [ "$host_arch" = "$swift_arch" ] && command -v node >/dev/null 2>&1; then
    node_bin="$(command -v node)"
  else
    echo "G0D_NODE_BINARY is required when cross-packaging for $arch on $host_arch." >&2
    exit 1
  fi
fi

if [ ! -x "$node_bin" ]; then
  echo "Bundled Node binary is not executable: $node_bin" >&2
  exit 1
fi
cp "$node_bin" "$app/Contents/Resources/node"
chmod 755 "$app/Contents/Resources/node"

# Verify bundled Node matches target arch when lipo is available
if command -v lipo >/dev/null 2>&1; then
  node_archs="$(lipo -archs "$app/Contents/Resources/node" 2>/dev/null || true)"
  case " $node_archs " in
    *" $swift_arch "*) ;;
    *)
      echo "Bundled Node binary ($node_archs) does not contain $swift_arch slice." >&2
      exit 1
      ;;
  esac
fi

plutil -lint "$app/Contents/Info.plist"
plutil -lint native/G0DM0D3.entitlements
plutil -lint native/node.entitlements

sign_identity="${G0D_CODESIGN_IDENTITY:--}"
require_signed="${G0D_REQUIRE_SIGNED_RELEASE:-0}"
notarize=0
if [ "$sign_identity" != "-" ]; then
  if [ -n "${G0D_NOTARY_KEYCHAIN_PROFILE:-}" ] || { [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ]; }; then
    notarize=1
  fi
fi
if [ "$require_signed" = "1" ]; then
  if [ -z "$sign_identity" ] || [ "$sign_identity" = "-" ]; then
    echo "ERROR: G0D_REQUIRE_SIGNED_RELEASE=1 requires a Developer ID Application signing identity (refusing ad-hoc fallback)." >&2
    exit 1
  fi
  if [ "$notarize" != 1 ]; then
    echo "ERROR: G0D_REQUIRE_SIGNED_RELEASE=1 requires Apple notarization credentials." >&2
    exit 1
  fi
fi
timestamp_flag=""
if [ "$sign_identity" != "-" ]; then
  timestamp_flag="--timestamp"
fi

# Sign inside-out: bundled Node binary first (with V8 JIT entitlements), then app bundle
# shellcheck disable=SC2086
codesign --force --options runtime $timestamp_flag --entitlements native/node.entitlements --sign "$sign_identity" "$app/Contents/Resources/node"
# shellcheck disable=SC2086
codesign --force --options runtime $timestamp_flag --entitlements native/G0DM0D3.entitlements --sign "$sign_identity" "$app"
codesign --verify --deep --strict --verbose=2 "$app"
if [ "$sign_identity" != "-" ]; then
  sig_info="$(codesign -dvv "$app" 2>&1)"
  echo "$sig_info" | grep -q "Authority=Developer ID Application:" || { echo "ERROR: $app is not signed with a Developer ID Application certificate." >&2; echo "$sig_info" >&2; exit 1; }
  echo "$sig_info" | grep -Eq "^TeamIdentifier=[A-Z0-9]{10}$" || { echo "ERROR: $app is missing a valid TeamIdentifier." >&2; echo "$sig_info" >&2; exit 1; }
  if echo "$sig_info" | grep -q "Signature=adhoc"; then
    echo "ERROR: $app has an ad-hoc signature." >&2
    exit 1
  fi
fi
touch "$app"

# Staple the app as well as its container so the ticket survives drag-install.
notarize_and_staple() {
  if [ -n "${G0D_NOTARY_KEYCHAIN_PROFILE:-}" ]; then
    xcrun notarytool submit "$1" --keychain-profile "$G0D_NOTARY_KEYCHAIN_PROFILE" --wait
  else
    xcrun notarytool submit "$1" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_APP_PASSWORD" --wait
  fi
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}

if [ "$notarize" = 1 ]; then
  ditto -c -k --keepParent "$app" "$stage_dir/notary.zip"
  notarize_and_staple "$stage_dir/notary.zip" "$app"
  spctl --assess --type execute --verbose=4 "$app"
fi

# Create compressed drag-to-Applications DMG
dmg_root="$stage_dir/dmg-root"
mkdir -p "$dmg_root"
ditto "$app" "$dmg_root/G0DM0D3.app"
ln -s /Applications "$dmg_root/Applications"
rm -f "$dmg"
# Size the writable volume from logical bytes, including cloned files. The
# default estimate can fill the volume while copying Node on APFS runners.
# Allow 128 MiB for filesystem metadata and temporary copies before compression.
payload=$(du -Ask "$dmg_root")
payload_kib=${payload%%[[:space:]]*}
volume_mib=$(( (payload_kib + 1023) / 1024 + 128 ))
echo "Creating ${volume_mib} MiB installer volume for ${payload_kib} KiB of files"
# macOS can briefly lock the volume or image during creation and verification.
# Retry only lock errors. A failed verification must still stop signing.
retry_hdiutil() {
  attempt=1
  while :; do
    if output=$(LC_ALL=C hdiutil "$@" 2>&1); then
      printf '%s\n' "$output"
      return 0
    else
      status=$?
    fi
    printf '%s\n' "$output" >&2
    case "$output" in
      *"Resource busy"*|*"Resource temporarily unavailable"*) [ "$attempt" -lt 5 ] || return "$status" ;;
      *) return "$status" ;;
    esac
    sleep "$((attempt * 2))"
    attempt=$((attempt + 1))
  done
}

retry_hdiutil create -volname "G0DM0D3" -size "${volume_mib}m" -srcfolder "$dmg_root" -ov -format UDZO "$dmg"
retry_hdiutil verify "$dmg"

if [ "$sign_identity" != "-" ]; then
  codesign --force --timestamp --sign "$sign_identity" "$dmg"
  codesign --verify --verbose=2 "$dmg"
fi

if [ "$notarize" = 1 ]; then
  notarize_and_staple "$dmg" "$dmg"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"
fi

echo "Packaged $dmg"
