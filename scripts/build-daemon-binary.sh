#!/bin/sh
# Build the self-contained ccx daemon/CLI binary (bun build --compile) for bundling inside the macOS app.
#
#   scripts/build-daemon-binary.sh [--out <path>] [--target <bun-target>]
#
# Output: dist/ccxd by default (one file: daemon, CLI, MCP server, hook scripts, JSON schemas). The macOS app ships
# it as Contents/Resources/ccxd and runs `ccxd setup --json` on first launch / after an update; setup copies it to
# ~/.ccx/bin/ccx and points the LaunchAgent at that copy.
#
# The build id (GET /v1/health `build`, `ccxd version --json`) is `<git describe --always --dirty>.<fingerprint>`,
# the fingerprint being the first 12 hex digits of scripts/daemon-fingerprint.sh (a hash over everything the binary
# embeds). So the app tells a stale running daemon from the one it bundles even when both come from the same dirty
# revision. The time of the build goes in too (`builtAt`, epoch ms): build ids have no order, and the app never
# replaces a running daemon that was built later than the one it ships. Also writes <out>.fingerprint (the full
# digest). Default target: this machine (e.g. bun-darwin-arm64).
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/dist/ccxd"
target=
while [ $# -gt 0 ]; do
  case $1 in
    --out) out=$2; shift 2 ;;
    --target) target=$2; shift 2 ;;
    -h | --help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "build-daemon-binary: unknown argument $1" >&2; exit 2 ;;
  esac
done

rev=$(git -C "$root" describe --always --dirty 2>/dev/null || echo unknown)
case $rev in *[!A-Za-z0-9._-]*) rev=unknown ;; esac
fingerprint=$("$root/scripts/daemon-fingerprint.sh" "$root")
case $fingerprint in *[!0-9a-f]* | "") echo "build-daemon-binary: no fingerprint" >&2; exit 1 ;; esac
build="$rev.$(printf '%.12s' "$fingerprint")"
mkdir -p "$(dirname "$out")"

cd "$root"
# --bytecode: parsed at build time, or every start (each session's MCP server, the CLI) parses all of it: 31 -> 12 ms.
set -- bun build --compile --minify --bytecode --format=esm --sourcemap=none \
  --define "CCX_BUILD_ID=\"$build\"" \
  --define "CCX_BUILD_TIME=\"$(date +%s)000\"" \
  --outfile "$out" apps/daemon/src/cli/main.ts
if [ -n "$target" ]; then set -- "$@" --target "$target"; fi
"$@" >/dev/null

echo "$fingerprint" > "$out.fingerprint"
"$out" version --json
echo "built $out ($(du -h "$out" | cut -f1 | tr -d ' '))" >&2
