#!/bin/sh
# Put the self-contained daemon binary into the app's Resources/daemon folder (Xcode pre-build phase).
#
#   bundle-daemon.sh <out-dir>
#
# Writes <out-dir>/ccxd (APFS clone, no extra disk) and <out-dir>/ccxd.version.json (`ccxd version --json`). The app
# runs `ccxd setup --json` on first launch and whenever the running daemon reports another version/build.
#
# Source: $CCX_DAEMON_BINARY if set, else <repo>/dist/ccxd. That one is rebuilt with scripts/build-daemon-binary.sh
# unless its fingerprint matches (scripts/daemon-fingerprint.sh: a hash over every input the compiled binary embeds,
# the git revision and the bun version; the build script stamps it into the build id the daemon reports, so the
# app restarts a running daemon whose embedded code differs even within one dirty revision). Release builds
# (CONFIGURATION=Release) always rebuild.
#
# The copy is signed with a stable identifier, dev.ccx.daemon (`bun build --compile` leaves an ad-hoc signature
# named `a.out`). Identity: $CCX_DAEMON_SIGN_IDENTITY (a Developer ID with the app's Team ID, signed with the hardened
# runtime and a timestamp: what keeps the macOS folder-access grant across updates), else ad-hoc ("-").
set -eu

OUT="${1:?usage: bundle-daemon.sh <out-dir>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

bin="${CCX_DAEMON_BINARY:-$REPO/dist/ccxd}"
if [ -z "${CCX_DAEMON_BINARY:-}" ]; then
  want=$("$REPO/scripts/daemon-fingerprint.sh" "$REPO")
  have=$(cat "$bin.fingerprint" 2>/dev/null || true)
  if [ ! -x "$bin" ] || [ "$want" != "$have" ] || [ "${CONFIGURATION:-}" = "Release" ]; then
    echo "bundle-daemon: building $bin" >&2
    # Writes $bin.fingerprint and stamps the fingerprint into the build id.
    "$REPO/scripts/build-daemon-binary.sh" --out "$bin" >/dev/null
  fi
fi
[ -x "$bin" ] || { echo "error: bundle-daemon: no daemon binary at $bin" >&2; exit 1; }

mkdir -p "$OUT"
rm -f "$OUT/ccxd"
cp -c "$bin" "$OUT/ccxd" 2>/dev/null || cp "$bin" "$OUT/ccxd"
identity="${CCX_DAEMON_SIGN_IDENTITY:--}"
if [ "$identity" = "-" ]; then
  codesign --force -s - -i dev.ccx.daemon "$OUT/ccxd"
else
  codesign --force -s "$identity" -o runtime --timestamp -i dev.ccx.daemon "$OUT/ccxd"
fi
codesign --verify --strict "$OUT/ccxd"

# "Undercut Helper.app" (apps/macos/Helper), which macOS asks about instead of the daemon. Shipped as an archive, so
# that only the copy `ccxd setup` installs is an app on this Mac. $CCX_HELPER_ID: another identity, for tests.
helper=$(mktemp -d)
trap 'rm -rf "$helper"' EXIT
app="$helper/Undercut Helper.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$helper/AppIcon.iconset"
cp "$HERE/../Helper/Info.plist" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier ${CCX_HELPER_ID:-dev.ccx.helper}" "$app/Contents/Info.plist"
cp "$HERE/../CcxMac/Support/Assets.xcassets/AppIcon.appiconset/"*.png "$helper/AppIcon.iconset/"
iconutil -c icns -o "$app/Contents/Resources/AppIcon.icns" "$helper/AppIcon.iconset"
env -u SDKROOT xcrun --sdk macosx clang -Wall -Wextra -Werror -O2 -arch arm64 -mmacosx-version-min=14.0 \
  -o "$app/Contents/MacOS/ccx-helper" "$HERE/../Helper/main.c"
if [ "$identity" = "-" ]; then codesign --force -s - "$app"
else codesign --force -s "$identity" -o runtime --timestamp "$app"; fi
codesign --verify --strict "$app"
"$app/Contents/MacOS/ccx-helper" version > "$OUT/helper.version"
# Owned by root in the archive: it ships, and need not say who built it.
tar --no-xattrs --uid 0 --gid 0 --uname root --gname wheel -cf "$OUT/helper.tar" -C "$helper" "Undercut Helper.app"

"$OUT/ccxd" version --json > "$OUT/ccxd.version.json"
rm -rf "$OUT/bin" "$OUT/VERSION" "$OUT/KIND" "$OUT/SOURCE"
echo "bundle-daemon: $(cat "$OUT/ccxd.version.json") -> $OUT" >&2
