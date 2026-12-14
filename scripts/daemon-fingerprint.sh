#!/bin/sh
# Content fingerprint of the self-contained daemon binary: a sha256 over every input `bun build --compile` embeds
# (all git-tracked and untracked non-ignored files of apps/daemon and packages: TypeScript, hook shell scripts, JSON
# schemas, package.json; the root package/lock/tsconfig files and the build scripts), the git revision
# (`git describe --always --dirty`) and the bun version. Two builds with the same fingerprint embed the same code.
#
#   scripts/daemon-fingerprint.sh [<repo>]     → prints the hex digest
#
# Used by scripts/build-daemon-binary.sh (stamped into the build id that GET /v1/health reports, so a rebuilt
# app never keeps an older running daemon from the same dirty revision) and apps/macos/scripts/bundle-daemon.sh
# (whether dist/ccxd must be rebuilt).
set -eu

REPO="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$REPO"
{
  # Sorted by git; a tracked file deleted in the work tree is simply missing from the hash input.
  git ls-files -z -co --exclude-standard -- apps/daemon packages package.json bun.lock bunfig.toml \
    tsconfig.base.json scripts/build-daemon-binary.sh scripts/daemon-fingerprint.sh |
    xargs -0 shasum -a 256 2>/dev/null || true
  git describe --always --dirty 2>/dev/null || echo unknown
  bun --version 2>/dev/null || echo no-bun
} | shasum -a 256 | cut -d' ' -f1
