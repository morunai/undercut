# ccx iOS (M5 shell)

SwiftUI, iOS 26, Liquid Glass (system `.glassEffect()` / `GlassEffectContainer` / glass button styles only).
Runs against `MockDaemonClient` until the daemon ships; `LiveDaemonClient` (`GET /v1/state`, `WS /v1/events`,
bearer token) is compiled but unused.

- `project.yml` is the source of truth (XcodeGen). `Ccx.xcodeproj` is generated **and committed** so the app opens
  without XcodeGen; after editing `project.yml` run `xcodegen generate` in this directory and commit both.
- TEMPORARY files to swap later: `Ccx/Protocol/ProtocolTypes.swift` (→ packages/protocol generated types) and
  `Ccx/Theme/Theme.swift` (→ packages/design tokens).

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer   # xcode-select points at CommandLineTools
xcodebuild -project Ccx.xcodeproj -scheme Ccx -destination 'platform=iOS Simulator,name=iPhone 17 Pro' build
xcodebuild -project Ccx.xcodeproj -scheme Ccx -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

Launch arguments (deep links for screenshots, see `Ccx/App/LaunchOptions.swift`):
`-ccxScreen projects|threads|thread|background|permission|terminal`, `-ccxProject <id>`, `-ccxThread <id>`,
`-ccxAgent <id>`, `-ccxMockScript demo|none`, `-ccxDaemonURL <url> -ccxDaemonToken <token>`.
`08-offline.png` points `-ccxDaemonURL` at an unreachable port to show the daemon-down state.

Screenshots in `screenshots/` were captured on the iPhone 17 Pro simulator with `-ccxMockScript none`.

TODO: SwiftTerm over SSH → `tmux attach` (terminal tab), new-thread sheet, APNs registration (M6),
reconnect/backoff + Keychain token in `LiveDaemonClient`.
