# Using Undercut

Undercut keeps your Claude Code sessions alive in a private tmux server (`tmux -L ccx`). A small daemon watches them; the
Mac app and the iPhone app are windows onto the **real Claude Code TUI** running there. If a window crashes, the
sessions keep running.

The app is called Undercut; its command-line tool is `ccx`. Short sentences on purpose. Commands are copy-paste ready. `<repo>` means the folder of this checkout.

---

## 1. Requirements

- macOS, [Bun](https://bun.sh) 1.4+, `tmux`, `git`, and `claude` (Claude Code) on your `PATH`.
- Any backend works: Claude subscription, API key, Bedrock, Vertex, GLM or another Anthropic-compatible endpoint.
  Undercut does not change how `claude` logs in (see "Backend settings" below).
- iPhone (optional): the Tailscale app, logged in to the **same Tailscale account** as the Mac.

## 2. Install the `ccx` command

```sh
cd <repo> && bun install
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec bun "%s/apps/daemon/src/cli/main.ts" "$@"\n' "$PWD" > ~/.local/bin/ccx
chmod +x ~/.local/bin/ccx      # ~/.local/bin must be on your PATH
ccx version
```

## 3. Connect Claude Code to Undercut: `ccx install`

```sh
ccx install            # dry run: shows what would change, writes nothing
ccx install --apply    # writes it (a backup of each edited file is kept next to it)
```

What `--apply` does:

| Where | What |
|---|---|
| `~/.claude/settings.json` | adds the Undercut **hooks** (so plain `claude` sessions started outside Undercut show up too) and wraps your **statusline** (your own statusline still runs; Undercut gets the context/limit meters). |
| `~/.claude/CLAUDE.md` | adds one line so Claude names the thread itself (`rename_thread`). No more manual naming. |
| `~/.ccx/mcp.json` | MCP config passed only to the `claude` that Undercut starts. |

Threads that Undercut starts get their hooks per launch anyway (`--settings ~/.ccx/launch-settings.json`), so status,
permission cards and fork detection work even without `install`. The hooks do nothing when the daemon is not
running, so plain `claude` keeps working.

Remove everything again:

```sh
ccx uninstall          # dry run
ccx uninstall --apply  # removes exactly what install added
```

Check the setup at any time: `ccx doctor`.

## 4. Run the daemon

**Foreground** (good for a first try; stop with Ctrl-C, the sessions keep running in tmux):

```sh
ccx daemon
```

**Always on, with launchd** (starts at login, restarts if it crashes):

```sh
bun scripts/install-launchd.ts           # dry run: prints the plist
bun scripts/install-launchd.ts --apply   # writes ~/Library/LaunchAgents/dev.ccx.daemon.plist (does not load it)
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.ccx.daemon.plist   # start
launchctl bootout gui/$(id -u)/dev.ccx.daemon                                  # stop
```

Logs: `~/.ccx/logs/daemon.err.log`. Stopping the daemon never kills tmux or `claude`.

### Backend settings (API key, Bedrock, Vertex, GLM)

Undercut passes your backend variables through unchanged (`ANTHROPIC_*`, `AWS_*`, `CLAUDE_CODE_USE_BEDROCK`, ...). But a
launchd daemon does **not** read `~/.zshrc`. So:

- Best: put them in the `env` block of `~/.claude/settings.json` (Claude Code reads that everywhere), or
- run `ccx daemon` in the foreground from a shell that has them.

`ccx` never passes `--remote-control`; phone access goes through Undercut's own daemon, so it works on every backend.

## 5. The Mac app

A native SwiftUI app (`apps/macos`). Build once (needs Xcode and `xcodegen`), then drag `ccx.app` (shown as Undercut) to
/Applications if you like:

```sh
cd <repo>/apps/macos && xcodegen generate
xcodebuild -project CcxMac.xcodeproj -scheme Ccx -configuration Release -derivedDataPath build/DerivedData build
open build/DerivedData/Build/Products/Release/ccx.app
```

- Zero-command install: the daemon ships inside the app. On first launch (and after an update) the app runs
  `ccxd setup`, which installs the `ccx` command and the launchd agent, so you can skip sections 2 and 4. Section 3
  (`ccx install`, hooks for sessions started outside Undercut) stays optional.
- The app talks to the daemon on `127.0.0.1:47800` and reads the token itself (`~/.ccx/token`).
- It is ad-hoc signed. A copy you built yourself opens normally. A downloaded copy is blocked on first launch: open it
  once, then choose **Open Anyway** in System Settings → Privacy & Security, or run
  `xattr -dr com.apple.quarantine /Applications/ccx.app`.
- A newer version is offered in the sidebar and under **Check for Updates…** (app menu), for a copy in /Applications or
  ~/Applications. It is installed only when you click **Update**: the app downloads it, compares it with the checksum
  GitHub lists, replaces itself and opens again. Sessions keep running. Off: Settings → Background Service → **Look for
  new versions**.
- Daemon not running? The app says "Undercut's background service isn't running" and reconnects by itself when it
  comes back.

- **Going back to an older version.** An older Undercut cannot open the data of a newer one: its service does not start,
  while your tabs go on. So delete older copies of the app, and do not press **Replace** in one that says "A newer
  Undercut service is running"; opening the newer app again repairs it. To go back for good, use the copy that is made
  before an update changes the data: quit the app, run `launchctl bootout gui/$(id -u)/dev.ccx.daemon`, delete
  `ccx.db-wal` and `ccx.db-shm` in `~/.ccx`, rename `ccx.db.v20` (the number is that of the older data) to `ccx.db`, and
  open the older app. What happened since the update is not in it.

## 6. Add projects and start threads

Two kinds of project. Undercut detects the kind; there is no flag.

| You add | Kind | What a new thread gets |
|---|---|---|
| a git repo (or any folder inside it) | **repo** | `claude` runs in the repo folder; **New Worktree Thread…** (⇧⌘N) or `--worktree` gives it its own git worktree + branch |
| any other folder, with git repos inside it or none at all | **workspace** | `claude` runs at the folder root; Undercut makes **no** worktree or branch |

In the app: **Add project** (sidebar, empty screen, or Cmd+K) → pick the folder. Then **+** next to the project for
a new thread. Or from a terminal:

```sh
ccx project add ~/code/my-repo
ccx project add ~/code/acme            # folder with api/ and web/ repos inside → workspace
ccx project add ~/notes                # no git at all → also a workspace; add it again after `git init` → repo
ccx thread new my-repo "fix login"     # or use the app; add --worktree for its own worktree + branch
ccx thread list
ccx thread handoff <thread> --to codex # another agent continues; shows the text it gets and asks first
```

- **Rename:** double-click a project, group or tab name (or right-click → Rename). A project's name is only what the
  sidebar shows; the folder is not touched.
- **Thread icons:** each thread shows an icon for the kind of work, taken from its title ("Fix login" gets a key), with
  its status around it: solid amber with **!** waits for you, solid red with **×** failed, a blue outline fills while
  Claude works. To choose another one, right-click a thread (on iPhone hold it) → **Change Icon…**. Claude can choose one too
  (`set_icon`) but never replaces yours; **Automatic** goes back to the title's.
- **Terminals of no project:** the **+** at the end of the tabs opens a terminal in your home folder. It is listed under
  **Terminals**, above the projects. ⌘T and a project's own **+** open one in that project. Drag a terminal onto a
  project, a group or a thread there to move it in; drag it onto **Terminals**, the tabs' **+** or the empty room under the
  list to take it out (or right-click → **Move to Project**). What runs in it goes on, in the folder it is in.
- **Worktrees no thread works in** (Claude's own, a tool's, made by hand) are hidden by default: the **⎇ N** button
  at the right of the project header counts them (an amber dot: some have uncommitted changes) and lists them right
  under the header (or Show Worktrees in the project's right-click menu). Click one to see it and start Claude or a
  terminal there.
- **Select and copy** in a terminal: drag, double-click or triple-click. It is copied when you let go and stays
  selected until you click, type or leave the terminal (⌘C copies it again). ⇧-drag selects what is on screen even in programs that use
  the mouse; copy that with ⌘C.
- **Right-click** in a terminal for Copy and Paste; on a file path also Open, Show in Finder and Copy Path (relative
  paths are taken from the terminal's folder, then the thread's), on a link Open Link and Copy Link. A link Claude
  writes behind words (`[the plan](docs/PLAN.md)`) works like the path or address itself.
- **Click** what Claude shows as a link; any other address or path takes **⌘-click**. Markdown opens in Undercut (see below),
  other text in VS Code when it is installed, at the line the path names; the rest is shown in Finder. Paths are looked for
  in the thread's folder and in the one Claude works in now.
- **⌥⇧←** and **⌥⇧→** select words of the line you are typing. Delete removes them all, and typing replaces them.
- **`</>`** above a thread opens its folder in VS Code.
- **Meters** in a thread's header: `ctx` (this session's context window), `5h` and `7d` (your account's rate limits,
  the highest figure any session reported for the current window; hover for when they reset). Claude Code sends them
  through its statusline; Undercut relays them and still runs your own statusline, so nothing changes in the terminal.
  `ctx –` means the session has not reported yet: it does after each reply, and a session started before this version
  does once reopened. A session that reports no limits (an API key, Bedrock) shows its cost instead. Undercut runs
  the statusline of your user settings: a project's own `statusLine` (`.claude/settings.json` in the repo) does not
  show in sessions Undercut starts.
- **Chat** (⌥⌘T) switches a Claude thread, or a terminal while Claude runs in it, between its terminal and chat. Copy a reply, code block or quote.
  Replies appear line by line while Claude writes them (Claude Code 2.1.152 or newer; sessions started before
  updating Undercut do so once reopened).
  In Main, Return sends, Shift-Return adds a line, and dropping files inserts their quoted paths.
  You can send while Claude works: Return queues the message (it shows dimmed until Claude reads it, at its next step
  or when the turn ends), ⌘Return stops the turn so Claude reads it now, and **Send now** does that for messages
  already queued. **Stop** or Esc ends the turn; queued messages are read next.
  A slash command you type (`/compact`) runs; a pasted path that starts with `/` is sent as text. Typing after a click
  in the messages goes to the composer.
  **Model and effort** stand beside Send: click them to switch for this session only; new sessions start with your
  default. When the switch costs something (the conversation is read again without its cache), Claude Code's own question
  is shown first.
  Questions and permissions are answered above the chat, or in the terminal. Each thread remembers its view. In the **Info Panel** (⌘B), select a
  subagent to read its chat or **Main** to return to the session. ⌘+ / ⌘− size the chat's text (its own size, apart
  from the terminal's).
- **Info Panel** (⌘B, or the button at the right of the tab bar) shows the thread in front at a glance, in a card
  over the right of it: the terminal keeps its size. A part with
  nothing to say is not shown:
  - its folder (**Copy Path**, **Reveal in Finder**) and branch;
  - **Changes**: how many files and lines its work changed since the branch left the default branch, committed or not, and
    how much of it is not committed yet. Click it for the list of files; an amber dot marks the uncommitted ones. The
    numbers are read again when a turn ends and when you open the list, not while Claude works;
  - **Servers**: the ports its terminals listen on, with the command when it runs in a drawer terminal. Click one to open
    it in the browser, right-click for **Copy URL**;
  - **Lineage**: what works under the thread, and for how long. Agents with what they are doing, a workflow as one row with
    its phases (`Check 1/2`), and the threads below this one. What has ended is under **Previous**. Click an agent for its
    chat, a thread to go there.
- **Markdown files:** click a `.md` path in a chat or a terminal (`docs/PLAN.md`, `~/notes/todo.md:12`) to read it in a card
  over the right of the terminal; the terminal keeps its size and the keyboard. Click the terminal and it comes to the
  front, leaving a handle at the edge that brings the card back. The file also gets its own tab:
  **Open as Tab** (or its tab) shows it full size. It follows the file as it changes, so a plan Claude is writing
  stays current.
- **Inbox** (⌘I, or **Inbox** at the top of the sidebar) lists every project's threads that wait for an answer or a
  permission, that stopped by themselves, or that finished since you last looked, with what is asked or
  the last line of the reply. What needs you is listed longest waiting first, so a new request never moves the buttons
  of the others; what finished is newest first. Click one to open it (or ↑ ↓ and Return; Escape goes back). Permission requests can be
  allowed or denied right there. Below them is what runs now and for how long, with the threads Claude started under the
  one that started them. The chips narrow it to one project. A thread is read once you have it in front of you, or with
  **Mark as Read** / **Mark All as Read**; reading it on one Mac or phone reads it on all.
- **Usage** (⌘U, or the chart and figures at the foot of the sidebar) shows what Claude Code and Codex used on this Mac in the
  last 24 hours, 7, 30 or 90 days, whatever app started them. **Cost** is what the same tokens cost at the API's list prices, not
  what your plan costs. **Breakdown** lists the models, your threads (a click goes there) or the days. The first time Undercut reads
  all of the history the two keep (`~/.claude/projects`, `~/.codex`, and homes beside them such as `~/.codex-work`), which takes a
  moment; after that only what is new, and only while the page is open. The counts stay in `~/.ccx/usage.db`, also when Claude Code
  deletes old conversations.
  **Limits** asks Claude Code and Codex themselves what is left of your 5-hour and weekly limits. The white mark is where an even
  use would stand: a bar that ends before it runs out early. Point at a bar for the plan, the reset and your email (hidden until you
  click it). The figures at the foot of the sidebar come with Claude's replies.
- **Threads waiting for you:** ⌃⌘↓ (**Go to Next Waiting Thread**) opens the next one, in any project
  (in another Mac's window: that Mac's). The Dock icon shows how many are waiting on this Mac.
- **Permission requests** show above the terminal with **Allow Once** and **Deny**. When the line there is shortened, **Review…**
  shows the whole command or path first, with its other inputs; a click on the line does too. When Claude asks a
  question, **Answer…** shows the choices and takes your answer, or words of your own; the terminal takes it too.
- **Without permission prompts:** Settings → **Claude** → **Skip permission prompts** starts Claude with
  `--dangerously-skip-permissions`. **Also skip the last safety checks** sets
  `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` as well, and says yes to the commands Claude Code still
  asks about: a dangerous `rm`, or shell syntax its checks cannot read (it prints that the variable "has no effect in this session", because Undercut answers in its place).
  Questions, plans, and rules of your own that ask about commands still wait for you. A PreToolUse hook of your own that
  should stop a command has to deny it, not ask. **Offer bypass with ⇧Tab** is for one thread at a time: Claude starts
  as usual (`--allow-dangerously-skip-permissions`), and ⇧Tab in its terminal can go on to "bypass permissions". It is on by default, once you have
  accepted Claude Code's own warning about that mode (it asks the first time you use `--dangerously-skip-permissions`), also for a `claude` you type in
  a terminal. The first two are off by default. All three apply to threads Undercut starts on this Mac from then on (also from the
  iPhone), and can only be changed on the Mac itself. A
  `claude` you type in a terminal otherwise starts as you type it; with the last checks skipped, no thread in bypass is
  stopped by such a command, however it got there.
- **Drop files** onto a terminal to type their paths, as in Terminal.app. Claude Code attaches a dropped image.
- **macOS keeps asking for folders?** Settings → Background Service → **Full Disk Access** opens the switch in System
  Settings: turn on **Undercut Helper** (if it is not listed, drag it in with **Show Helper in Finder**). Updates keep
  it on. Terminals that were open before the helper was installed are covered after a restart of the Mac. Claude and
  every program in a terminal can then read nearly all your files, Mail and Messages included.
- **App color:** Settings → Terminal: Black (out of the box), Graphite, Midnight, Forest, Plum, Wine or Coffee. It is the
  background of chats, the sidebar and the terminal. A terminal theme sets the colors of the text; only Paper keeps its own light
  background. Except in Graphite, the sidebar is as translucent as the terminal.
- **Translucent terminal:** Settings → Terminal → Background opacity (85% out of the box; 100% turns it off).
  Below 100%, the desktop behind the window shows through the terminals, blurred as much as **Blur** says; text and
  coloured cells stay opaque.
- **Fork:** the fork button in the thread header or **Fork into New Tab** (⇧⌘F), Fork in a row's right-click
  or ⋯ menu, `/branch` in the TUI, or `ccx thread fork <thread>`. The fork opens in a new tab.
- **Agents and shells:** what Claude left running in the background shows under its thread ("2 agents", "1 shell"), with a
  line for each agent: what it does and for how long. Click one to see it: the terminal
  switches to that agent, as in Claude Code's own list, or in chat mode the chat does. Click the thread to go back. Only the first five show when
  there are many, **+25 more** lists the rest, and a click on "30 agents" folds them away. Settings → Terminal →
  **Sidebar** turns all of it into two small counts beside the title.
- **A terminal on an agent:** you can switch the terminal to one of Claude's agents (↓, then Enter). What you send from
  the chat, and Stop, still go to Claude itself: the terminal goes back to it first.
- **Pull requests:** a thread whose branch has a pull request on GitHub shows its number in the sidebar and in the
  thread's header: green is open, grey a draft, purple merged, red closed. While it is open, a mark tells its checks: ✓
  passed, × failed, a dotted circle still running. Click it to open the page; right-click for **Open** and **Copy Link**
  (also in the thread's own menu). A workspace thread shows the most relevant one of its lanes and **+2** for the others.
  Undercut reads them with your own `gh`, so install the GitHub CLI and sign in once (`gh auth login`); without it nothing shows.
  They are read again after a push or `gh pr …`, when Claude ends a turn, and every few minutes in repositories you
  work in. The default branch never shows one, and only github.com is supported.
- **Lanes** (workspaces only): when a session runs `git worktree add` in a child repo, the worktree shows up under
  that thread as a lane; lanes no thread claimed are behind the workspace header's **⎇ N** button. Click a lane to open
  a shell in it; the **⎇ N** in the thread's row folds its lanes to that count and back (←/→ with the keyboard). Undercut only watches lanes; it never creates or deletes them. If two live threads use the same lane, you get a warning (nothing is blocked). `ccx lanes` lists them.
- **Delete keeps your work by default.** Delete Thread shows what will happen first, with two checkboxes:
  **Remove the folder** and **Delete the branch**. They start checked only when nothing can be lost:
  - the folder: only one Undercut created for the thread, with no uncommitted changes, no git-ignored files Git cannot
    restore (an `.env.local`, local data; build output such as `node_modules/` or `dist/` does not count), and no
    other thread using it;
  - the branch: only one Undercut created, and only when the default branch (local or `origin/`) already contains its
    last commit. A branch whose remote copy was deleted (`[gone]` after a merged PR) is **not** treated as merged:
    if it has commits nobody merged, it stays.

  Unchecked items stay on disk. You can check them yourself: the sheet says what is lost ("2 uncommitted changes",
  ".env.local", "1 commit not merged"), and the daemon checks again when you confirm (new commits since the preview
  keep the branch). The project folder, `main` and branches you chose yourself are never removed. The conversation
  stays in Claude Code's history; a deleted conversation does not come back in the sidebar unless it is resumed
  somewhere else. Removing a whole project applies the same defaults to every thread; a big one continues in the
  background and shows progress. From a terminal: `ccx thread rm <thread>` (defaults), `--force` to remove the
  folder and branch anyway. In a workspace nothing on disk is touched unless you pick lanes.

### Ask how your threads are doing

In any thread, ask Claude something like "how far are my threads?" or "what is waiting for me?". It lists the threads
and reads the end of the conversations that matter: your last prompt, Claude's last answer, what ran since, and any
question that is still open. It only reads; nothing is sent to the other threads. A thread kept for this (open one in
any project, call it "Overview" and pin it) saves explaining it again. Sessions that were already running before an
update get the tool when they are started again.

When Claude names another thread it writes a link to it (`[any words](ccx://thread/<id>)`). Click it in the chat, or
⌘-click it in the terminal, to go to that thread.

### Let one thread run the others

Claude splits up work with its own agents and workflows; you see them under its thread. For work in threads, ask for it:
"give the totals to the invoice thread", "start a new thread for this". A thread that Claude starts is shown under the one that
asked, unless you want it on its own or it is in another project. When
the threads it asked have stopped, their last messages arrive in the asking one by themselves, so Claude can check them,
answer or ask you.

- The other thread reads that the message is from Claude in your thread, not from you.
- A permission or a question on screen stays yours: a message is refused until you have answered.
- However many threads were asked, one message comes, when none of them works any more. Ten minutes after the first one
  stopped it comes without the rest: it names the threads that still work, and their reports follow later.
- The message is short: how each thread ended. Claude reads the rest itself when it needs it. What it has read already is not
  reported again.
- While there is unsent text in the asking thread's terminal, the message waits, so it never lands in what you type. Send or
  clear the text and it comes.
- A thread that waits for you does not hold up the others. The message names it, and its own report comes when it stops.
- Ask "how are my threads doing?" at any time: Claude reads the threads and answers, and sends them nothing.
- A report comes once per request, also after the daemon restarted. It waits while the asking thread is not running, for
  a day at most.
- There are limits (20 messages per hour from one thread to another), so two threads cannot talk forever.

### Codex, and handing a thread over

This part is in **beta**.

With Codex 0.177.0 or newer installed and signed in, a new thread can run **Codex** instead of Claude: choose **New Codex Thread**
in the **+** menu, or `ccx thread new <project> "<title>" --agent codex`. Its terminal, chat, cards, plans, model menu, forks and
Stop work as with Claude. Your own Codex settings decide about models, sandbox and approvals; Undercut changes none of
them.

<img src="media/codex-terminal.webp" width="100%" alt="A Codex thread in its terminal: the prompt, what Codex says and runs, and the change it made to a file. The sidebar lists it, with a small mark, among threads of Claude.">

<img src="media/codex-new.webp" width="100%" alt="An empty project. A switch says Claude or Codex, and the cards below read Start Codex, Open Terminal and New Worktree.">

**Continue in Codex…** (the thread's menu, and the card when Claude is out of usage) lets Codex go on in the same tab and
folder; **Continue in Claude…** is the way back, into the conversation Claude had.

<img src="media/codex-limit.webp" width="100%" alt="A thread whose Claude has reached its usage limit. The card says when the limit resets and has a button, Continue in Codex.">

<img src="media/codex-sheet.webp" width="100%" alt="The Continue in Codex sheet: a note, the text that will be sent to OpenAI, how many passwords or keys were removed, and a warning about a background job.">

<img src="media/codex-chat.webp" width="100%" alt="The same tab after the handoff. A line reads Claude to Codex, with a link to the earlier conversation, what Codex was given, and its reply.">

<img src="media/codex-iphone.webp" width="100%" alt="Four iPhone screens: a new thread with Codex chosen, the usage limit card, the Continue in Codex sheet, and the chat after the handoff.">

- What the other agent gets is one text: what you asked, the last messages, the state of git and the last commands. The
  sheet shows all of it. It goes to the other agent's company, so it is sent only when you press the button, each time.
- Passwords and keys that are recognised are taken out. Some can be missed: look at the text when there were any.
- The first agent is stopped before the other one starts. Nothing of its conversation is deleted.
- If the other agent does not start, or asks something first, **Back to Claude** undoes it.
- Agents cannot read or message threads of the other agent.
- Not there for Codex: the list of its own agents, moving a session from outside into Undercut, choosing the model before
  a thread starts, and Undercut's "skip permissions".
- Each open Codex thread takes about 125 MB more memory than its terminal alone.

## 7. Attach from Warp (or any terminal)

```sh
ccx attach "fix login"      # thread id, id prefix, or exact title
ccx attach lane_0123abcd…   # a lane shell (id from `ccx lanes`)
```

You get the real Claude Code TUI. Detach with `Ctrl-b d`; claude keeps running. Open as many Warp tabs as you like.
If Warp crashes, just attach again. Plain `tmux -L ccx attach -t ccx` also works (it shows every window).

## 8. iPhone

### Over Tailscale (real device)

1. Mac and iPhone: Tailscale on, same account. The daemon then also listens on the Mac's Tailscale address (it
   checks every 30 s, so turning Tailscale on later is fine). Only devices of your own Tailscale login are let in.
2. Build the app to your phone: open `apps/ios/Ccx.xcodeproj` in Xcode. For a free Personal Team, first create
   `apps/ios/Config/Local.xcconfig` with your `DEVELOPMENT_TEAM` and a unique `CCX_BUNDLE_ID_PREFIX`
   (see `apps/ios/Config/Signing.xcconfig`). Select your iPhone, Run.
3. On the Mac: **Pair Device…** (app menu, ⇧⌘P). It shows a QR code and the same code as text. If
   the phone could not reach the Mac (Tailscale off, not connected yet), it says so instead.
4. On the iPhone: **Scan Code** (or **Enter Code** and type it). The phone checks it reached the Mac it
   scanned and waits.
5. On the Mac: a sheet asks "Pair “<your iPhone>”?" with where the request came from. **Allow** it. The phone gets its
   own key, stored in its Keychain (this device only), and connects. The code works once and expires after 5 minutes.

Each paired device has its own key. **Revoke…** one in the Mac's Settings (paired devices): its key stops working at once and its
open screens and terminals disconnect; the other devices and the Mac are not affected. Pair it again to reconnect.
A paired phone can see and use your threads but cannot pair or revoke devices.

What you get: the threads of all projects in one list (what waits for you first, then what finished and you have not
read yet; the chips on top narrow it to a project), chat view with a composer, permission cards (Allow / Deny), and the real TUI: the terminal button at the top
right lists Claude's terminal and the thread's other terminals, and opens new ones; the chat button there goes back.
Workspaces have a lanes menu that opens a shell in a lane.

**Add a project:** **+** at the end of the project chips (or the folder button where a new thread asks for its project)
walks through the Mac's folders. Open the one you want and tap **Add This Folder**; it does not have to be a git repository.

**Several Macs:** the laptop button above the list → **Pair Another Mac…**, then pick a Mac there. One Mac is shown at a
time, under its name, and only that one sends notifications.

- **Photos and files.** **+** in the composer offers Photos and Videos, Camera, Files and Paste Image. Each one is sent to the
  Mac as soon as you pick it (`~/.ccx/uploads/<thread>/`, removed after 7 days), and the prompt carries its path
  there, so Claude reads it like any file on the Mac. Photos go as JPEG (Claude can't read HEIC), videos over 10 MB are made smaller first (at most 1080p); up to 50 MB and 10
  files per message. The Mac needs Undercut 0.2.1 or later.
- **While Claude works.** Send queues the message; hold the Send button for **Send Now**. The red button stops the turn.
- **Model and effort.** Tap them in the composer to switch for this session only. The Mac needs the same version of
  Undercut as the phone's app for this.
- **Terminal size.** A terminal opened on the phone is fitted to its screen. The Mac then shows **Take Over**; that
  button, or typing there, fits it to the Mac's window again. Drag to scroll; the row above the keyboard has Esc, Tab,
  Control, arrows and Paste.
- **Usage.** Tap the ring above the thread list for the 5-hour and weekly limits, their reset times, and whether you use
  them faster than they last. Or tap the context ring in the composer: the 5-hour and weekly limits with their reset times, and
  the thread's context window. The figures are what Claude Code's statusline last reported.

Plain `http://` is accepted only for loopback, `100.64.0.0/10` and full `*.ts.net` names (not a short name like
`http://mymac:47800`); Tailscale encrypts the traffic.

### In the Simulator (same Mac)

Build and run the `Ccx` scheme on any iPhone simulator. Pairing from the same Mac is refused by default; start the
daemon with `CCX_PAIRING_ALLOW_LOOPBACK=1` to pair the simulator at `http://127.0.0.1:47800` (the claim still needs
**Allow** on the Mac), or connect it with the Mac's own token from `ccx token`.

Phone lost? Revoke it in Settings (paired devices). The Mac's own token is separate: if it leaked, `ccx token rotate` (the Mac
app picks the new one up by itself; paired devices keep their own keys).

## 9. Another Mac

Work on one Mac's Claude sessions and terminals from another Mac, over Tailscale (no SSH, no screen sharing: the
terminal text is streamed and drawn here, so it stays sharp and light on the network).

1. Both Macs: Tailscale on, same account, Undercut running.
2. On the Mac whose sessions you want: **Pair Device…** (⇧⌘P), then **Copy Link for Another Mac**.
3. On the other Mac: **Connect to Another Mac…** (app menu), paste the link (or type the code and the first Mac's
   Tailscale name), **Connect**. Click **Allow** on the first Mac. Its window opens here; reopen it later from
   **Other Macs** in the app menu.

That window works like the app on that Mac: sidebar, tabs, split, drawer terminals, chat, permissions, usage meters.
Menus and shortcuts act on the window in front. The sidebar footer shows that Mac's name and the round trip, and
**Older version** when Undercut there is behind this Mac's: update it on that Mac. Closing the window disconnects;
everything keeps running there.

Files:
- **Drop files** on a terminal, or paste copied files or an image (⌘V; ⌃V in Claude Code): they are sent to that Mac
  (`~/.ccx/uploads/<thread>/` there, removed after 7 days, up to 50 MB each) and their paths there are typed.
  A send that takes a moment shows its progress, with Cancel, and Retry if it failed. Folders are not sent.
- **Add Project…** browses that Mac's folders.
- **Reveal in Finder** is off (the folder is on the other Mac). A port's link opens that Mac's Tailscale address,
  which works only if the server listens beyond `localhost`.

This Mac's key for the other one is kept in `~/Library/Application Support/ccx/remotes.json`, readable only by you.
Revoke it on the other Mac (Settings › Devices) to cut it off: the window then says so and offers to pair again.
**Forget <name>** (app menu, with that Mac's window in front) removes it here; pairing again keeps its window and tabs.
Links clicked in its terminals open there: `localhost` becomes that Mac's address, and `file:` links are not opened.

## 10. What survives what

| What dies | What happens |
|---|---|
| Warp / your terminal | Nothing is lost. `ccx attach` again. |
| The Mac app | Nothing is lost. Reopen it; tabs reattach. |
| The iPhone app / network | Nothing is lost. It reconnects by itself, also when the phone changes between Wi-Fi and cellular. |
| The daemon | `claude` keeps running in tmux. launchd restarts the daemon; it re-reads tmux and catches up. |
| The tmux server, or a reboot | Threads come back **dormant**. Opening one (tab, phone, `ccx attach`) resumes its Claude session with `--resume`. Pinned threads restart by themselves, one by one. |
| A shell you opened yourself inside tmux session `ccx` | Undercut never touches it (no recovery, no kill). |

## 11. Known limits

- **No push notifications.** Permission cards appear on the phone only while the app is open. The TUI prompt is
  always there too; the first answer wins. The permission hook gives up after ~10 minutes.
- **Pairing needs Tailscale** for a real phone: the daemon never listens on the LAN. Each paired device has its own
  key (revoke it in Settings); the Mac's own token is only for the Mac.
- Another Mac's window: typing waits for the round trip to that Mac (fine on Tailscale's direct connections; slower
  through a relay). Chat mode's composer is local, so it never lags.
- **Sessions started outside Undercut** (plain `claude` in another terminal) are shown, but get no phone permission cards
  and no terminal.
- **Trust dialog**: the first run in a new folder asks "do you trust this folder?". Undercut never answers for you; click
  it in the app or answer in the TUI.
- **Lanes** are refreshed after `git worktree` commands and every 30 s, so a lane made by hand can take up to 30 s to
  show.
- **Deleting** keeps work by default: a folder with uncommitted changes or ignored files Git cannot restore stays,
  and a branch stays unless the default branch already contains it. Remove them explicitly in the delete sheet.
- **Many open shells**: every tab, terminal and placeholder holds one of the Mac's pseudo-terminals. When none is
  left, creating a shell fails with "the Mac has no free terminal left"; end shells you no longer use and retry.
- The iPhone over a real Tailscale link (a `100.x` address or a MagicDNS name) has had far less testing than the
  Simulator over `127.0.0.1`.
- **After upgrading Undercut**, a `tmux -L ccx` server started by an older daemon keeps its old environment. If a backend
  variable seems missing in new threads, quit all threads and run `tmux -L ccx kill-server` once; threads come back
  dormant and resume when opened.
- If Tailscale was off when the daemon started, the phone can reach it up to 30 s after Tailscale comes up.
