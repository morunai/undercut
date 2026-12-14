# ccx for macOS (native)

SwiftUI + AppKit app that replaces the Tauri desktop app. The terminal is SwiftTerm (vendored v1.21.0, see
`Packages/SwiftTerm/VENDORED.md`) fed by the daemon's PTY WebSocket; the daemon itself ships inside the app
(`Contents/Resources/daemon/ccxd`) and is installed with `ccxd setup --json` on first launch.

## Build

```sh
cd apps/macos
xcodegen generate                      # project.yml is the source of truth
xcodebuild -project CcxMac.xcodeproj -scheme Ccx -configuration Release -derivedDataPath build/DerivedData build
open build/DerivedData/Build/Products/Release/ccx.app
```

The "Bundle daemon" build phase (`scripts/bundle-daemon.sh`) copies `<repo>/dist/ccxd` into the app, rebuilding it
with `scripts/build-daemon-binary.sh` when the daemon sources are newer (`CCX_DAEMON_BINARY` overrides the path).
Shared code comes from `apps/ios/Ccx` (protocol helpers, the event reducer, PTY socket, models, design tokens) and
`packages/protocol/swift/Protocol.swift`.

Tests: `xcodebuild … -scheme Ccx test` (the test host never touches a daemon or launchd).

## Try it without touching your real ccx

```sh
scripts/run-isolated.sh build/DerivedData/Build/Products/Debug/ccx.app   # own CCX_HOME, port 47911, tmux -L ccx-isolated,
scripts/run-isolated.sh --clean                                           # launchd label dev.ccx.daemon.isolated
```

In that mode `ccxd setup` runs with `--no-start` and a scratch HOME, and the app loads its own LaunchAgent under the
isolated label, so `dev.ccx.daemon` is never touched.
