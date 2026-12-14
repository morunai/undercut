#!/bin/sh
# Put the self-contained daemon binary into the app's Resources/daemon folder (Xcode pre-build phase).
#
#   bundle-daemon.sh <out-dir>
#
# Writes <out-dir>/ccxd (APFS clone, no extra disk) and <out-dir>/ccxd.version.json (`ccxd version --json`). The app
# runs `ccxd setup --json` on first launch and whenever the running daemon reports another version/build.
#
# Source: $CCX_DAEMON_BINARY if set, else <repo>/dist/ccxd, rebuilt with scripts/build-daemon-binary.sh when missing
# or older than the daemon sources.
set -eu

OUT="${1:?usage: bundle-daemon.sh <out-dir>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

bin="${CCX_DAEMON_BINARY:-$REPO/dist/ccxd}"
if [ -z "${CCX_DAEMON_BINARY:-}" ]; then
  stale=""
  if [ ! -x "$bin" ]; then
    stale=yes
  elif [ -n "$(find "$REPO/apps/daemon/src" "$REPO/packages" -name '*.ts' -newer "$bin" -not -path '*/node_modules/*' 2>/dev/null | head -n 1)" ]; then
    stale=yes
  fi
  if [ -n "$stale" ]; then
    echo "bundle-daemon: building $bin" >&2
    "$REPO/scripts/build-daemon-binary.sh" --out "$bin" >/dev/null
  fi
fi
[ -x "$bin" ] || { echo "error: bundle-daemon: no daemon binary at $bin" >&2; exit 1; }

mkdir -p "$OUT"
rm -f "$OUT/ccxd"
cp -c "$bin" "$OUT/ccxd" 2>/dev/null || cp "$bin" "$OUT/ccxd"
"$OUT/ccxd" version --json > "$OUT/ccxd.version.json"
rm -rf "$OUT/bin" "$OUT/VERSION" "$OUT/KIND" "$OUT/SOURCE"
echo "bundle-daemon: $(cat "$OUT/ccxd.version.json") -> $OUT" >&2
