<img src="docs/media/icon.svg" width="96" alt="Undercut icon">

# Undercut

**A native Mac home for the real Claude Code CLI.** Sessions live in a private tmux server, so closing
or crashing a window never kills them.

> Personal tool, shared as-is. Unofficial, and not affiliated with or endorsed by Anthropic.

<p align="center">
  <img src="docs/media/hero.png" width="100%" alt="Undercut main window. The sidebar lists projects, threads and a violet “Checkout v2” group. One thread is waiting for review and two are working, one of them with two agents and a shell in the background. The open tab shows Claude Code editing a file and running tests, over the blurred desktop.">
</p>

### Quit the app. Claude keeps working.

<p align="center">
  <img src="docs/media/survive.gif" width="100%" alt="A Claude session is adding rate limiting in Undercut. The app quits with ⌘Q and then reopens. The same session is still running, and its progress counter has moved on.">
</p>

Sessions run in a private tmux server managed by a small background service, not inside the app window.
Quit, crash or update Undercut, then reopen it. Every thread is still where you left it.

## Why

I ran a dozen Claude Code sessions in terminal tabs. When the terminal app ran out of memory and crashed, every tab
went with it, and so did every session I had not written down. I also named every tab by hand, lost track of which
fork came from where, and could not glance at a session or answer a permission prompt from my phone.

Undercut keeps each session inside a private tmux server (`tmux -L ccx`). A small daemon watches those sessions, and
the Mac and iPhone apps are windows onto the **untouched Claude Code TUI**. If any window dies, the sessions keep
running. Anything started here can still be `claude --resume`d in a plain terminal, and the other way round.

### Undercut, Orca and T3 Code

Undercut is not trying to replace [Orca](https://github.com/stablyai/orca) or [T3 Code](https://github.com/pingdotgg/t3code).
It overlaps with both a lot, and both do more: several agents side by side, more platforms, and far more active
maintenance. If you want a tool to rely on, use one of them; Orca is the one I would point you to.

Undercut exists because I wanted something narrower: a native Mac app that looks at home on a Mac and is built around
Claude Code alone. On the phone, the official Remote Control or T3 Code will serve most people better than Undercut's
experimental iPhone app.

## Tour

### Workspaces and lanes

<img src="docs/media/workspace-lanes.png" width="100%" alt="A workspace project with two child repositories. Its thread created a git worktree (a lane) on the same branch in each repository. The sidebar lists both lanes under the thread, with dots for uncommitted changes. A shell in one lane, on the right, shows its git status and tests.">

### Split panes and a terminal drawer

<img src="docs/media/split-and-drawer.png" width="100%" alt="Two panes side by side: Claude on the left and a shell with test results and git status on the right. Below Claude, a terminal drawer runs a dev server, and its tab shows the port chip :5173.">

### Deleting is never a surprise

<img src="docs/media/delete-sheet.png" width="100%" alt="The delete sheet for a worktree thread. It keeps the worktree folder because it holds an ignored .env.local file that Git can’t restore. It keeps the branch with the folder and confirms that the main folder is not touched.">

### Jump anywhere with ⌘K

<img src="docs/media/palette.png" width="100%" alt="The command palette lists commands with their shortcuts, then recent threads with their icon, project, group and branch.">

### On your iPhone (experimental)

The iPhone app works, but it is no longer actively developed: you build and sideload it yourself, and it has no push
notifications.

<p>
<img src="docs/media/ios-threads.png" width="24%" alt="The iPhone app lists a workspace’s threads in coloured groups. Two need input, those Claude works in have a terracotta tile around their icon, and a folded group still shows its waiting thread.">
<img src="docs/media/ios-chat.png" width="24%" alt="A thread’s chat on the iPhone: Claude’s reply with grouped tool activity, two agents running, and a photo and a log file attached in the composer, which also holds the model, the context ring and Stop.">
<img src="docs/media/ios-permission.png" width="24%" alt="A permission card on the iPhone shows the change Claude wants to make, with Deny and Allow Once, and how long is left to answer.">
<img src="docs/media/ios-usage.png" width="24%" alt="The Usage sheet on the iPhone: the 5-hour and weekly limits with reset times, and whether use is ahead of an even pace.">
</p>

## Features

- **Nothing is lost on a crash.** Kill the app, the daemon, or tmux itself, or reboot. Threads come back, and a
  dormant one resumes its session with `--resume` when you open it.
- **Project → thread → fork tree.** A fork opens in a new tab and keeps its place in the tree.
- **Threads name themselves.** A small MCP server lets Claude rename its own thread (and branch), set a status
  note, or spawn a fork or a new thread.
- **Ask one thread about the others.** "What is finished, what is waiting for me?": Claude can list the threads and
  read the end of their conversations, without disturbing them.
- **Let one thread run the others.** Claude can give another thread work or an answer, and hears by itself when that
  thread stops.
- **Worktrees and workspaces.** A thread in a repo can get its own git worktree and branch. In a folder of repos
  (a workspace), the `git worktree`s a session creates show up as *lanes* you can open a shell in.
- **Live status.** Working, needs input, or idle comes from hooks plus the TUI's own spinner line. Context and
  rate-limit meters come from the statusline. Subagents and background tasks get their own views.
- **Phone access over Tailscale (experimental).** Pair with a QR code and approve on the Mac. Each phone gets its own revocable
  key. On the phone you get a chat view of the transcript, permission cards (Allow / Deny), photos and files sent
  straight to the Mac, usage limits, and the real TUI.
- **Deletes keep your work.** A preview says exactly what will be removed. Dirty worktrees and unmerged branches
  stay unless you say otherwise.
- **Works with any Claude Code backend**: subscription, API key, Bedrock, Vertex, or another compatible endpoint.
  Undercut never logs in on its own and never uses `--remote-control`.
- **A CLI too**: `ccx attach "fix login"` drops any terminal into the same session.

## How it differs

There are many good tools around Claude Code, and they make different trade-offs. They fall roughly into these
groups:

- **Web and chat UIs.** A browser or mobile page that shows sessions as chat, for example
  [Claude Code UI](https://github.com/siteboon/claudecodeui).
- **Session browsers.** Tools that read `~/.claude/projects` to list, search or resume past conversations.
- **Electron desktop apps.** Apps that run several sessions side by side, often in git worktrees, with a terminal
  built on xterm.js.
- **tmux TUIs.** Terminal managers that start one agent per tmux session and worktree, for example
  [Claude Squad](https://github.com/smtg-ai/claude-squad), which also supports other agents.
- **Cloud sandboxes.** Sessions run on a remote machine and you watch them from a browser.

Undercut makes these choices:

| Axis | Undercut | Common alternatives |
|---|---|---|
| What runs the session | The real `claude` CLI and its own TUI, unmodified. Every flag, slash command, hook and plugin works as it does in a terminal | Some tools drive the Agent SDK or a `stream-json` process and draw their own chat UI. Those UIs can lag behind new CLI features |
| UI technology | Native SwiftUI and AppKit, with a native terminal view (SwiftTerm) | An Electron or Tauri shell with xterm.js, or a web page |
| Crash survival | Sessions live in a private tmux server (`tmux -L ccx`), supervised by a launchd daemon. If the app, the terminal or the daemon dies, the sessions keep running. After a reboot they resume with `--resume` | When the app or terminal process owns the session, the session usually ends with it |
| Phone | A native iPhone app over your own Tailscale network: chat view, Allow / Deny cards, and the real TUI. It works with any backend (API key, Bedrock, Vertex, compatible endpoints) | A responsive web page, a hosted relay, or the official Remote Control (subscription accounts only) |
| Sessions started elsewhere | Sees `claude` sessions started in any terminal, and can take one over into a tab after it confirms which process writes the transcript | Usually only the sessions the tool started itself |
| Multi-repo work | A folder of repos is a *workspace*. The `git worktree`s that sessions create there show up as *lanes* you can open a shell in | Usually one repo per project, with one worktree per session |

The cost is scope. Undercut is macOS and iPhone only and Claude Code only, and it depends on details of the Claude
Code TUI, hooks and transcript format that can change.

## Architecture

```mermaid
flowchart LR
  subgraph Mac
    direction LR
    app["Mac app<br/>SwiftUI + AppKit + SwiftTerm"]
    cli["ccx CLI"]
    d["ccx daemon (Bun / TypeScript)<br/>HTTP + WebSocket, SQLite"]
    subgraph tmux["tmux -L ccx"]
      c1["claude (TUI)"]
      c2["claude (TUI)"]
      sh["shells / lanes"]
    end
    hooks["hooks + statusline relay"]
    mcp["MCP server<br/>(rename_thread, spawn_fork, …)"]
    tx[("~/.claude/projects/*.jsonl<br/>transcripts")]
  end
  phone["iPhone app<br/>SwiftUI + SwiftTerm"]

  app -- "127.0.0.1:47800<br/>REST, events WS, PTY WS" --> d
  cli -- loopback --> d
  d -- "send-keys / attach" --> tmux
  c1 -- events --> hooks --> d
  c1 -- stdio --> mcp --> d
  d -- tails --> tx
  phone -- "Tailscale only<br/>device token" --> d
```

| Path | What |
|---|---|
| `apps/daemon` | Daemon and `ccx` CLI (Bun, TypeScript, `bun:sqlite`). It owns tmux, hooks, transcripts, pairing and permissions |
| `apps/macos` | Native macOS app (SwiftUI + AppKit, vendored [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)). The daemon ships inside it |
| `apps/ios` | iPhone app (SwiftUI, iOS 26): QR pairing, chat view, permission cards, terminal |
| `packages/protocol` | JSON Schema for the wire protocol, with generated TypeScript and Swift types |
| `packages/hooks` | Claude Code hook and statusline scripts that report to the daemon |
| `packages/mcp` | MCP server Claude uses to drive the UI around it |
| `packages/design` | Design tokens (DTCG JSON) → generated Swift colours and asset catalog |
| `packages/push` | APNs sender (not wired into the apps yet) |
| `docs/` | Usage guide, architecture, ADRs (security threat model included) and research notes |

## Requirements

- macOS 14 or later (the iPhone app needs iOS 26)
- [Bun](https://bun.sh) 1.4+, `tmux`, `git`
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) on your `PATH`, signed in
- To build the apps: Xcode 26 and [XcodeGen](https://github.com/yonaskolb/XcodeGen)
- For the phone: [Tailscale](https://tailscale.com) on the Mac and the iPhone, with the same account

## Download

**[Download the latest DMG](https://github.com/morunai/undercut/releases/latest/download/Undercut.dmg)** (Apple silicon).
Every change to `main` is released as the next version ([all releases](https://github.com/morunai/undercut/releases)),
so this link always gets the newest build. It is not signed
with an Apple Developer ID, so macOS blocks the first launch. Drag `ccx.app` to Applications, open it once, then
choose **Open Anyway** in System Settings → Privacy & Security. Or clear the download flag in a terminal:

```sh
xattr -dr com.apple.quarantine /Applications/ccx.app
```

The app bundles the daemon, so Bun is not needed. You still need `tmux`, `git` and Claude Code.

Later versions come from inside the app: it asks GitHub every few hours and shows a newer one in the sidebar, or choose
**Check for Updates…** in the app menu. Nothing is installed until you click **Update**. The app then downloads the DMG,
compares it with the checksum GitHub lists, replaces itself and opens again. Your sessions keep running. To stop it from
looking, turn off **Look for new versions** in Settings → Background Service.

## Build from source

```sh
git clone https://github.com/morunai/undercut.git && cd undercut
bun install
bun run typecheck && bun run test    # optional
```

**Mac app (recommended).** It bundles the daemon and installs it as a LaunchAgent on first launch:

```sh
cd apps/macos
xcodegen generate
xcodebuild -project CcxMac.xcodeproj -scheme Ccx -configuration Release \
  -derivedDataPath build/DerivedData build
open build/DerivedData/Build/Products/Release/ccx.app
```

The build is ad-hoc signed. A copy you built yourself opens normally. To try it without touching an existing
install, use `apps/macos/scripts/run-isolated.sh` (it uses its own data folder, port and tmux server).

**Daemon and CLI only** (no app):

```sh
bun apps/daemon/src/cli/main.ts daemon     # foreground; Ctrl-C stops the daemon, sessions keep running
scripts/build-daemon-binary.sh             # or a single self-contained binary at dist/ccxd
```

**iPhone app.** Open `apps/ios/Ccx.xcodeproj` (or run `xcodegen generate` in `apps/ios` first). To build for a
device, create `apps/ios/Config/Local.xcconfig` with your `DEVELOPMENT_TEAM` and a unique `CCX_BUNDLE_ID_PREFIX`.
A free Personal Team works. Then on the Mac, choose **Pair Device…** (⇧⌘P), scan the code, and approve.

[`docs/USING.md`](docs/USING.md) has everything else: hooks for sessions started elsewhere (`ccx install`), launchd,
backend settings, lanes, and what survives what.

## Security, briefly

The daemon listens on `127.0.0.1` and on the Mac's Tailscale address only, never on `0.0.0.0`. Every request
needs a bearer token. The Mac's own token is stored in `~/.ccx/token` (mode 0600). Each paired phone gets its own
token, and the daemon stores only its hash. Remote requests must also come from a device on your own Tailscale
login, with Host and Origin checks and a limit on failed sign-ins. A paired phone can do anything you can do in a
terminal on the Mac, so treat pairing like handing someone your keyboard. See
[`docs/adr/0002-security.md`](docs/adr/0002-security.md).

## Status

A personal tool, built for one person's workflow and shared in case it is useful to someone else. It is **provided as-is**:
no support, no roadmap, no promise of fixes. Issues and PRs may go unanswered. Fork it freely.

Known limits: the iPhone app is experimental and kept only working, not developed further. It has no push notifications
(permission cards reach the phone only while the app is open). The phone
over a real Tailscale link has had far less testing than the Simulator. Undercut follows Claude Code's TUI, hooks
and transcript format, so a Claude Code update can break things.

## Naming

**Undercut** is the project name. The command, bundle identifiers (`dev.ccx.*`), environment variables (`CCX_*`),
data folder (`~/.ccx`), tmux socket (`-L ccx`) and the built app bundle (`ccx.app`, shown as Undercut in Finder
and the Dock) still use the original working name, `ccx`. Unrelated to [sendbird/ccx](https://github.com/sendbird/ccx).

## Legal

Unofficial. Not affiliated with, endorsed by, or sponsored by Anthropic. Claude and Claude Code are trademarks of
Anthropic, PBC. Undercut runs the `claude` CLI that you install and sign in to yourself, and it does not include or
redistribute Claude Code.

Licensed under the [MIT License](LICENSE). `apps/macos/Packages/SwiftTerm` is a vendored copy of SwiftTerm under its
own MIT license (see the `LICENSE` file there).
