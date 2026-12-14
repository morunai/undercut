#!/bin/sh
# Put the self-contained daemon binary into the app's Resources/daemon folder (Xcode pre-build phase).
#
#   bundle-daemon.sh <out-dir>
#
# Writes <out-dir>/ccxd (APFS clone, no extra disk) and <out-dir>/ccxd.version.json (`ccxd version --json`). The app
# runs `ccxd setup --json` on first launch and whenever the running daemon reports another version/build.
#
# Source: $CCX_DAEMON_BINARY if set, else <repo>/dist/ccxd. That one is rebuilt with scripts/build-daemon-binary.sh
# unless its fingerprint matches: a hash over every input the compiled binary embeds (all git-tracked and untracked
# non-ignored files of apps/daemon and packages — TypeScript, hook shell scripts, JSON schemas, package.json —
# plus the root package/lock/tsconfig files and the build script), the build id (`git describe --always
# --dirty`) and the bun version. Release builds (CONFIGURATION=Release) always rebuild.
set -eu

OUT="${1:?usage: bundle-daemon.sh <out-dir>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

fingerprint() {
  (
    cd "$REPO"
    {
      # Sorted by git; a tracked file deleted in the work tree is simply missing from the hash input.
      git ls-files -z -co --exclude-standard -- apps/daemon packages package.json bun.lock bunfig.toml \
        tsconfig.base.json scripts/build-daemon-binary.sh | xargs -0 shasum -a 256 2>/dev/null || true
      git describe --always --dirty 2>/dev/null || echo unknown
      bun --version 2>/dev/null || echo no-bun
    } | shasum -a 256 | cut -d' ' -f1
  )
}

bin="${CCX_DAEMON_BINARY:-$REPO/dist/ccxd}"
if [ -z "${CCX_DAEMON_BINARY:-}" ]; then
  want=$(fingerprint)
  have=$(cat "$bin.fingerprint" 2>/dev/null || true)
  if [ ! -x "$bin" ] || [ "$want" != "$have" ] || [ "${CONFIGURATION:-}" = "Release" ]; then
    echo "bundle-daemon: building $bin" >&2
    "$REPO/scripts/build-daemon-binary.sh" --out "$bin" >/dev/null
    echo "$want" > "$bin.fingerprint"
  fi
fi
[ -x "$bin" ] || { echo "error: bundle-daemon: no daemon binary at $bin" >&2; exit 1; }

mkdir -p "$OUT"
rm -f "$OUT/ccxd"
cp -c "$bin" "$OUT/ccxd" 2>/dev/null || cp "$bin" "$OUT/ccxd"
"$OUT/ccxd" version --json > "$OUT/ccxd.version.json"
rm -rf "$OUT/bin" "$OUT/VERSION" "$OUT/KIND" "$OUT/SOURCE"
echo "bundle-daemon: $(cat "$OUT/ccxd.version.json") -> $OUT" >&2
