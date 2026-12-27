# Undercut for macOS (native)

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
with `scripts/build-daemon-binary.sh` when its inputs changed and always for Release (`CCX_DAEMON_BINARY` overrides the path).
Shared code comes from `apps/ios/Ccx` (protocol helpers, the event reducer, PTY socket, models, design tokens) and
`packages/protocol/swift/Protocol.swift`.

**Signing the daemon.** The phase re-signs the bundled `ccxd` with the stable identifier `dev.ccx.daemon`. By default
that signature is ad-hoc, so macOS keys a Files & Folders grant (Desktop, Documents, …) to that exact binary and asks
again after every daemon update. With a Developer ID of the app's Team ID, set `CCX_DAEMON_SIGN_IDENTITY="Developer ID
Application: …"` (and sign the app with the same team): the daemon is then signed with the hardened runtime and a
timestamp, and the LaunchAgent's `AssociatedBundleIdentifiers` lets the grant belong to the app across updates.
The app's privacy usage texts are in `Config/Info.plist`.

Tests: `xcodebuild … -scheme Ccx test` (the test host never touches a daemon or launchd).

## Try it without touching your real install

```sh
scripts/run-isolated.sh build/DerivedData/Build/Products/Debug/ccx.app   # own CCX_HOME, port 47911, tmux -L ccx-isolated,
scripts/run-isolated.sh --clean                                           # launchd label dev.ccx.daemon.isolated
```

In that mode `ccxd setup` runs with `--no-start` and a scratch HOME, and the app loads its own LaunchAgent under the
isolated label, so `dev.ccx.daemon` is never touched. Any non-default `CCX_HOME`, `CCX_PORT`, `CCX_LAUNCHD_LABEL` or
`CCX_LAUNCH_AGENTS_DIR` makes the app isolated; what is not given is derived under
`~/Library/Application Support/ccx/isolated/<label>/` (label `dev.ccx.daemon.isolated-<port>`). A setting that still
collides with the real install (label `dev.ccx.daemon`, port 47800, `~/.ccx`) stops the app before any launchctl call.

## Performance

`scripts/bench.ts` runs the real app, isolated and with 40 threads in the sidebar, through what people do (scroll, type,
switch tabs) and says what each cost. It needs a Debug build with optimisation on:

```sh
xcodebuild -project CcxMac.xcodeproj -scheme Ccx -configuration Debug -derivedDataPath build/Bench \
  SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule GCC_OPTIMIZATION_LEVEL=s ENABLE_DEBUG_DYLIB=NO build
bun scripts/bench.ts build/Bench/Build/Products/Debug/ccx.app --save /tmp/before.json    # then change something, build,
bun scripts/bench.ts build/Bench/Build/Products/Debug/ccx.app --compare /tmp/before.json # and compare
```

Its window covers part of the screen for about a minute and never takes the keyboard. Look at `layouts/s` first: it does
not depend on how fast or busy the Mac is, and text that scrolls or is typed in a terminal should need almost none.
`--why <file>` names who asked for them, `--sample <dir>` profiles each scenario. CPU and dropped refreshes vary with what
else runs; compare them on a quiet Mac, more than once. `Minstr/s` (instructions of the whole app) hardly does: it shows a
difference of a tenth in two or three runs, and `--compare` looks at it too. Where something animates (the tab strip
scrolling along), a faster app draws more frames, and both it and the layouts go up again. `wakes/s` is for the app at rest:
about 3.

What keeps the sidebar cheap: a row's tooltip follows a tool call only under the pointer (`MacStore.toolHint`), the selected
row is marked apart from the list (`AppModel.isSidebarSelection`), and what would reach every row sits beside the list, not
around it: the clock of "8m" and "Working 3m" (`SidebarClock`), and the keyboard focus (it is in SwiftUI's environment: every
change of it goes through all that is inside).

A chat (`Views/ChatScroll.swift`) is two hosting views in an AppKit scroll view: its rows, and below them what Claude does
now. Scrolling moves them and lays nothing out; a reply being written leaves the rows alone. Rows must not depend on where
they are in the window: they learn it 0.3 s after the last step, or at once with a click or a move of the pointer. Until then
the wheel stays with the chat, whatever comes under the pointer. What animates in a chat has to be Core Animation's
(`FadeIn`, `SpinnerGlyph`).

## Keyboard: overlays own it

While the ⌘K palette, the ⌘F find bar, an inline rename field or a sheet is up, no terminal takes typed input
(`Terminal/InputCapture.swift`): the terminal view refuses focus and hands every keystroke, text insertion or paste
that still reaches it to the overlay's field (`Views/CaptureField.swift`, which makes itself first responder), and the
right pane gets the keyboard back when the overlay closes. Unit tests: `CcxMacTests/InputCaptureTests.swift`. Live UI
test against an isolated daemon (Debug build, automation hooks in `App/Automation.swift`; keys are routed in-app, so
the app never takes the keyboard from whoever uses the Mac):

```sh
CCX_DAEMON_HOME=/tmp/ccx-ui/dhome scripts/run-isolated.sh build/DerivedData/Build/Products/Debug/ccx.app /tmp/ccx-ui &
xcrun swift scripts/ui-test-focus-leak.swift 10      # ⌘⌫→Esc→⌘K→123→Return, ⌘F, after a tab switch, in a split, a rename
```

`CCX_DAEMON_HOME` gives the isolated daemon its own HOME (it then never reads your Claude settings or project list,
whose folders may be in Desktop/Documents and raise privacy prompts).

## Sidebar, groups and thread terminals

The sidebar follows docs/design/sidebar direction B (plus C's collapsed-group preview and Review action):
`MacStore.sidebar` is a memoised `SidebarModel` rebuilt only for events that change it, filtered (Input /
Working / All) and flattened (`SidebarLayout`) into a lazy stack, so hundreds of threads stay cheap. Groups
(docs/api-changes-2026-12.md §10): New Group ⌥⌘N, double-click a chip to rename, drag a chip to reorder, drag a
thread onto a group or "No group", "Move to Group" in thread menus, colour / delete from the group's menu, all in
the palette too; collapsed is stored by the daemon. Child terminals (§11) open in a drawer under the thread's
terminal (⌃` show / focus / hide, ⌃⇧` new, or on the right in Settings → Terminal). Screenshots:
`screenshots/final/sidebar-*.png`, `drawer-*.png`; daemon findings: `NOTES-daemon.md`.
