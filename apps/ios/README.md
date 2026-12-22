# Undercut for iPhone

A thin phone window onto the Claude Code TUI running in tmux on your Mac. SwiftUI, iOS 26, Liquid Glass (system
`.glassEffect()` / `GlassEffectContainer` / glass button styles only). Works with any Claude Code backend (API key,
Bedrock, GLM, …): it only talks to the Undercut daemon, never to Anthropic, and never uses `--remote-control`.

- **Chat** (matched to the official Claude app's Claude Code view, see `screenshots/compare/`): the session
  transcript (`GET /v1/threads/:id/transcript` + `transcript.appended` events) as prose, your messages in a bubble,
  each run of tool calls as one line that opens a bottom sheet (Command / Output, a step list, an Agent page),
  the TUI's working line (`thread.activity`), "N tasks running" → Background tasks sheet, permission / trust /
  take-over cards, and the composer (`POST /v1/threads/:id/prompt`). While Claude works Send queues the
  prompt (shown dimmed at the end of the chat until Claude reads it, with "Send now"), a long press on Send offers to
  stop the reply and send at once, and Stop ends the turn (`POST /v1/threads/:id/interrupt`). When the daemon's gate
  refuses a prompt (a dialog or a permission prompt on screen) the composer keeps the draft and shows the reason.
  Drafts, with their photos and files, are kept per thread, also across launches (`DraftStore`). The
  context ring and statusline popover show only the fields the backend reported. Rename / delete are in the "…"
  menu and on the lists (swipe or long press). "Fork conversation" shows only while `Thread.canFork`. Errors are one
  plain sentence (no ids) with the daemon's raw answer behind "Details".
- **Home**: every thread of every project in one list: Waiting for you, Working, Recent, Done (folded; folds are
  remembered). Chips on top narrow it to one project (amber number: threads that wait for you; blue: working); the picked
  one again, or All, shows everything. The choice is remembered. With a project picked the list is its groups with forks
  under their threads, and its "…" menu has New Group, Lanes, Rename and Remove (also on the chip: hold it). At the bottom:
  a filter (all, waiting, working), search (title, branch, project) and the new-thread button, which asks for the project
  when all are shown. On top: the 5-hour limit as a ring, which opens the limits with their reset times and whether use is
  ahead of the clock, and the Mac with its connection.
- **"+" on a project** (QA P1 #3): a labeled sheet, Claude first: New Claude thread, New terminal, New worktree…. The
  worktree step is one searchable branch list (`GET /v1/projects/:id/branches?q=`; local first, remote tagged, branches
  checked out elsewhere disabled, a worktree made outside Undercut opens in place via `worktreePath`); a name that doesn't
  exist offers "Create new branch" → "Create from" (default branch preselected, chips, "Fetch latest first") →
  `CreateThreadRequest {branch, baseRef, fetch}` or `{branch, useExistingBranch}`. The thread header shows its
  worktree's branch, live.
- **Shell vs Claude**: a terminal tab opens on its terminal. While no claude runs in it the terminal shows **Start
  Claude** and the chat shows a card with the same button instead of a disabled composer (it types `claude` into the
  shell over a short viewer PTY). Exit cards follow `lastExit` / `resumable`: Restart Shell, Resume Conversation
  (`POST …/open`, or `claude --resume <id>` in a terminal tab), Retry Claude.
- **Honest deletes** (QA Q4): one sheet from `GET …/delete-preview`: what stops, a "Remove worktree folder" switch
  (off with "N uncommitted files" when dirty; on makes the button "Discard Changes and Delete") and a "Delete branch"
  switch (off with "N commits not merged"), notes instead of switches for what Undercut didn't create, "your project folder
  is not touched", then a receipt of what was kept. Sent as `DeleteThreadRequest {removeWorktree, deleteBranch,
  discardChanges}`. Cancel is the default; the destructive button never is.
- **Child terminals** (api-changes §11): "Terminals" in the thread's "…" menu lists the thread's extra shells with
  their ports (`StateSnapshot.terminals`, `terminal.*` events); New Terminal, open one full screen (`WS
  /v1/terminals/:id/pty`, same viewer / automatic size control), rename, stop. A port chip opens
  `http://<Mac>:<port>` only when it answers over Tailscale; otherwise it says the server listens on the Mac only.
- **Groups** (api-changes §10): a picked project's list is its groups as
  sections (coloured dot, count, "…" for a new thread in the group, rename, colour, move up/down, new group,
  delete: its threads go to No group, never deleted). Collapsing is `PATCH /v1/groups/:id {collapsed}`, so the Mac
  shows the same; it shows at once and is put back if the daemon refuses. A collapsed group still lists the threads
  that wait for you (amber, "wants Edit"), which open on their permission card; its header
  counts what is working. Working rows show the TUI's verb and, by the minute, the elapsed time (`thread.activity`). Then "No group" and a
  collapsed **Done** (threads with status `done`; they keep their group). "New group…" (name + one of the 8 palette
  colours) is in the + sheet and the group menu; "Move to Group…" is in a thread's long-press menu and its leading
  swipe (`PATCH /v1/threads/:id {groupId}`, `null` to ungroup; the whole tree moves: forks follow their root). Rows
  show `Thread.ports` as chips (same behaviour as the Terminals sheet). `group.*` and `thread.updated` events keep it
  live; offline, the last state stays on screen, edits are disabled and collapsing is local until the next snapshot. The
  group shades follow the sidebar mockups (`Ccx/Design/GroupPalette.swift`; tokens.json has no group palette yet).
- **Recovery** (QA Q7): the daemon's `recovery` (event or snapshot) is a banner on the lists: what stopped, which
  conversations continue, Resume buttons.
- **Terminal**: SwiftTerm over the daemon's WebSocket PTY (`WS /v1/threads/:id/pty?role=viewer`): binary frames both
  ways, `resize` text frames. No SSH. It is the same tmux window as on the Mac, in a view session with the status bar
  off. The phone attaches as a **viewer** (QA Q3): it never resizes the Mac's window. It renders the window at the
  controller's columns × rows (`GET …/size-control`, polled every 3 s and on `role` frames), fitted to the phone's
  width; pinch to zoom, then drag to pan. Otherwise a drag scrolls: it goes out as mouse wheel reports, one per line
  (`?lineScroll=true`). Taps are never reported to the program. The chip "Mac size · 120×36" explains this and offers "Use This iPhone's Size"
  (`POST …/size-control` with its own `clientId`) and "Give the Size Back". Lane shells attach as `primary`.
- **Workspace lanes** (ADR 0003): the thread header's branch menu lists the git worktrees the session created;
  tapping one opens a shell in it (`POST /v1/lanes/:id/shell` + `WS /v1/lanes/:id/pty`).
- **Pairing** (QA P0 #1, api-changes §Q1): no commands. On the Mac, Undercut → Pair Device… shows a QR code and an
  8-character code. The phone scans it (AVFoundation) or takes the typed code plus the Mac's address, sends `POST
  /v1/pairing/claim` (no Authorization) to the payload's hosts in order, shows "Approve on your Mac" with the Mac's
  name and fingerprint, and polls until the Mac allows it. The per-device token (`ccxd_…`) goes into the Keychain
  (`WhenUnlockedThisDeviceOnly`). Failures say what to do: Tailscale off on the phone (checked by its 100.64/10
  address, only to explain a failure), Mac unreachable (addresses tried), wrong code, code expired, denied, a
  different Mac (fingerprint). A revoked device (`device.revoked`, a 4401 close, or a 401 to the device token) goes
  back to pairing with the reason. "Connect with a Token" keeps the old URL + `ccx token` form.
  The event stream reconnects by itself (1, 2, 4, 8, then every 15 s), and transcripts reload after a reconnect.
  Coming back to the app or another network reconnects at once; "Offline" shows only after 3 s, and says when it is this iPhone that has no network. An open terminal
  whose connection was lost attaches again by itself (5 tries), then offers Reconnect.
- **Notifications**: local ones (UNUserNotificationCenter) for a new permission request or `needs_input` while the
  app is in the background, one per thread; tapping opens the thread. There is no push/APNs: iOS suspends the app
  about half a minute after it leaves the screen (the app asks for that background time), so alerts arrive only while
  it is open or just closed. Pairing says so. Refused in iOS, the connection menu says "Notifications Are Off" and opens
  Settings.

## Build

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer   # xcode-select points at CommandLineTools
xcodebuild -project Ccx.xcodeproj -scheme Ccx -destination 'platform=iOS Simulator,name=iPhone 17 Pro' build
xcodebuild -project Ccx.xcodeproj -scheme Ccx -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

`test` runs the unit tests (`CcxTests`) and the UI tests (`CcxUITests`). The mock UI flows always run. The live
end-to-end test (`LiveDaemonE2ETests`) skips unless the driver below starts it.

- `project.yml` is the source of truth (XcodeGen). `Ccx.xcodeproj` is generated **and committed** so the app opens
  without XcodeGen. After editing `project.yml`, run `xcodegen generate` in this directory and commit both.
- SwiftTerm is pinned to **1.11.2** (`exactVersion`, and `Package.resolved` is committed). That is the newest
  release that builds with a stock Xcode: 1.12 and later compile Metal shaders, which need the separate Metal
  Toolchain download; 1.19 and later also add a build-tool plugin.
- Protocol types: `packages/protocol/swift/Protocol.swift` (generated, compiled in from `project.yml`). App-side
  conformances and helpers live in `Ccx/Protocol/ProtocolSupport.swift`.
- Design tokens: `Ccx/Design/DesignTokens.swift` and `Ccx/Design/DesignTokens.xcassets` (AccentColor), generated by
  `bun run gen` from `packages/design/tokens.json`. Never hard-code colours. The terminal palette is
  `CCXTerminal.ansiHex`.

### Signing (free Personal Team)

The app uses no capability that a free Personal Team cannot have: no push, no app groups, no iCloud, and no
entitlements file. Signing is `Automatic`. For a device build, create `Config/Local.xcconfig` (gitignored):

```
DEVELOPMENT_TEAM = ABCDE12345
CCX_BUNDLE_ID_PREFIX = com.yourname.ccx   // a free team needs a bundle id nobody else has registered
```

`Config/Signing.xcconfig` includes it when it exists. Simulator builds need neither.

### Plain HTTP (ATS)

The daemon speaks plain HTTP/WS. It is reached on 127.0.0.1 (simulator on the same Mac) or on its Tailscale address,
where WireGuard already encrypts the hop. ATS can name domains but not IP ranges, so it is opened as narrowly as
iOS allows (`Ccx/Support/Info.plist`):

- `NSAllowsLocalNetworking = YES`. This lifts ATS only for local hosts: `localhost`, IP address literals, unqualified
  names (MagicDNS short names) and `.local`.
- One `NSExceptionDomains` entry, `ts.net` with subdomains (MagicDNS full names).

Everything else keeps full ATS. Plain HTTP + WS to `127.0.0.1` is verified by the simulator end-to-end run. A
Tailscale `100.x` address and a MagicDNS name have **not** been tried on a device yet (the test Mac has no
Tailscale). The app adds the real range check: `DaemonURLPolicy` (`Ccx/Data/DaemonConfig.swift`)
refuses `http://` unless the host is loopback, in `100.64.0.0/10`, or a `*.ts.net` name (a MagicDNS short name is
refused: with Tailscale off it would resolve through the local network's DNS and the token would travel in clear).
`https://` is allowed to any host. `NSLocalNetworkUsageDescription` is set for when iOS asks about local-network
access.

## Launch arguments

These are for screenshots, UI tests and debugging (see `Ccx/App/LaunchOptions.swift`):

- `-ccxMockScript demo|none|offline`: use the in-memory mock daemon instead of a real one. `none` freezes it,
  `offline` drops it a second after launch (offline banner; with `-ccxPhoneOffline YES` as if this iPhone had no network).
- `-ccxNotificationsDenied YES`: as if notifications were refused.
- `-ccxScreen home|threads|thread|background|permission|terminal`, `-ccxProject <id>`, `-ccxThread <id>`,
  `-ccxAgent <id>`: deep links.
- `-ccxResetConfig YES`: forget the saved daemon.
- `-ccxMockPairing approve|deny|expire|wait`: the pairing screen against a mock Mac (code `K7Q2-M9XD`), then the
  mock daemon; `-ccxPairingStep code|scan` opens that step; `-ccxScanPayload <qr>`: the scanner reads it (the
  simulator has no camera). `-ccxMockRecovery YES`: a recovery banner. `-ccxMockError YES`: an error card. `-ccxMockAcme YES`: adds `acme-ws` (`prj_acme`), a
  workspace organised in groups like the sidebar mockups; `-ccxFilter input|working|all`: the list's triage filter. `-ccxNoNotificationPrompt YES`: never ask for
  notification permission (UI tests).
- `-ccxSheet tool|tool2|steps|agent|agentsteps|background|terminals`: open a sheet of the thread; `-ccxChatTop YES`:
  open the chat scrolled to the top. Mock threads: `thr_ci_triage` (shaped like the reference recording),
  `thr_zsh` (open in another terminal: take over), `thr_shell` (terminal tab), `thr_long` (2,000 messages).
- `-ccxHitchLog YES`: log frame gaps every 2 s (`log show --predicate 'subsystem == "dev.ccx.ios"'`);
  `-ccxAutoScroll YES`: scroll the transcript top and back by script. The simulator reports no hitch metrics to
  XCTest, so this is how long-transcript scrolling is checked there.
- Environment `CCX_CONNECT_URL` / `CCX_CONNECT_TOKEN`: pre-fill the connect screen. Nothing is saved until Connect
  succeeds.

`screenshots/final/` are the QA-round screens: the mock ones from `QARoundUITests` and `-ccx…` launches
(`groups-*.png` from `GroupsUITests`), the `live-*`
ones from `run-pairing-e2e.ts` against a real sandbox daemon.

`screenshots/compare/` puts the official Claude app (left, frames of the reference recording, 440 pt wide) next to
this app on the iPhone 17 Pro simulator (right, 402 pt), both at 1 px per point; `07`–`10` have no reference
screen. Older mock screenshots in `screenshots/0*.png` and `10-*.png` were captured on the iPhone 17 Pro simulator with
`-ccxMockScript none` (`08-offline.png` predates the connect screen). `screenshots/e2e-*.png` come from the live
end-to-end run; `e2e-04-terminal.png` is the terminal tab.

## Pairing end to end against a real daemon

```sh
IOS_E2E_ROOT=/path/to/scratch IOS_E2E_SIMULATOR_ID=<udid> bun apps/ios/e2e/run-pairing-e2e.ts
```

Starts an isolated daemon (temp `CCX_HOME`, tmux `-L ccx-ios-pair`, port 47891, `CCX_TAILSCALE=off`,
`CCX_PAIRING_ALLOW_LOOPBACK=1` so the simulator may claim), opens the pairing window, approves the phone's claim through
the loopback API, plays the Mac's terminal at 120×36, waits until the phone takes size control and has scrolled and tapped in the terminal, revokes the device, and
runs `LivePairingE2ETests` for the phone side. Screenshots: `screenshots/final/live-*.png`.

## End to end against a real daemon and real claude

```sh
IOS_E2E_ROOT=/path/to/scratch bun apps/ios/e2e/run-e2e.ts           # full run, then cleanup
IOS_E2E_ROOT=/path/to/scratch bun apps/ios/e2e/run-e2e.ts --serve   # just the sandbox daemon, for manual testing
```

The driver starts an isolated daemon: temp `CCX_HOME`, private tmux socket `-L ccx-ios-e2e`, port 47873,
`CCX_TAILSCALE=off`, and a `--model haiku --permission-mode default` claude wrapper. It registers a scratch repo,
creates a thread, and runs `LiveDaemonE2ETests` on the iPhone 17 Pro simulator, passing the URL, token and codewords
as `TEST_RUNNER_CCX_E2E_*`. It then checks the result on the daemon side and copies the screenshots here. At the end
it stops everything it started and shuts the simulator down. Evidence: `docs/acceptance/ios.md`.
