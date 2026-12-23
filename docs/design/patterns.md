# Undercut design patterns

Status: M1 deliverable (SPEC §7, §9 M1). Dark theme only.
Tokens: [`packages/design/tokens.json`](../../packages/design/tokens.json). Token names below are written as JSON paths, for example `color.status.needs-input.dot`.
Sources: our own research notes on Knowns (MIT) in `.refs/knowns/` (gitignored). Knowns taught us concepts. Nothing here copies its code or its palette.

This file describes how each ccx surface looks and behaves. Every surface section has the same parts: when to use it (and when not), anatomy, states, keyboard, and its iOS counterpart. The cross-cutting rules come first, because most surfaces depend on them.

---

## 0. Principles

1. **The terminal is the page.** On desktop the real Claude Code TUI fills the middle column. Every other surface is chrome around it and must not move, cover or animate the terminal. A panel docks beside it. Only the Cmd+K palette and confirm dialogs ever sit on top of it, and only briefly.
2. **Neutral chrome, colour means information.** Surfaces, borders and text are cool near-neutral greys. Hue appears only for status (`color.status.*`), the single accent (`color.accent.*`) and threshold meters. A coloured container may hold neutral content, never the reverse. Status hues never decorate data such as tokens or cost.
3. **One accent.** Blue (`color.accent.default`) marks focus, selection, links and live work (`working`). The primary button is near-white (`color.action.primary.bg`) and appears at most once per surface.
4. **Elevation is lightness plus a hairline.** The surface tiers go `color.surface.terminal` < `base` < `sidebar` < `panel` < `raised`. Docked regions are separated by a 1px `color.border.subtle`. Only overlays get a shadow (`shadow.popover`, `shadow.dialog`).
5. **Mono for identity.** Thread ids, `msg #N`, branches, paths, model names, percentages, cost and commands use `font.family.mono` with tabular numerals. Everything else uses the system sans.
6. **Colour is never the only signal.** Every status has a glyph shape and a word, and every meter shows its number.
7. **Quiet when healthy.** Connection, background and meter indicators hide or stay monochrome until something needs attention. Only `needs_input` is allowed to pulse.
8. **Degrade per region, never per app.** Each region has its own error boundary and its own empty, loading and error states. A broken transcript panel must never blank the terminal.
9. **Nothing looks lost.** After a crash or recovery the UI shows dormant threads and interrupted agents explicitly, and says what will happen next (SPEC principle 8).

---

## 1. Shared state vocabulary

### 1.1 Status map

All surfaces use one status map. Protocol enums map onto it as recorded in `tokens.json` under `$extensions.ccx.status-aliases`.

| Token key | Applies to | Glyph (desktop lucide / iOS SF Symbol) | Motion | Word shown |
|---|---|---|---|---|
| `working` | thread `working`, agent `running` | spinning arc / `circle.dotted.circle` | dot breathes (opacity, `motion.duration.pulse`); chips spin (`motion.duration.spin`) | "Working" |
| `needs-input` | thread `needs_input`, permission `pending` | filled dot with halo / `exclamationmark.circle.fill` | halo pings; the only status that pulses | "Needs input · permission for Bash" / "· question" |
| `idle` | thread `idle`, agent `pending`, dormant threads | hollow ring / `circle` | none | relative time ("4m") |
| `done` | thread `done`, agent `done`, permission `allowed` | check / `checkmark.circle.fill` | none | "Done" |
| `failed` | thread `failed`, agent `failed`, permission `denied` | cross / `xmark.circle.fill` | none | "Failed · exit 1" |
| `interrupted` | agent `interrupted`, permission `expired` | square stop / `stop.circle` | none | "Interrupted by restart" |

Each status provides four colours: `dot` for the marker, `fg` for its text, `tint` as a chip fill and `border` as a chip outline. Status text uses `color.status.<key>.fg`. Chips combine `tint`, `border` and `fg` (a dim fill with bright text, 6.4:1 or better on every surface).

**Dormant** is a thread whose tmux window exists, but `claude` has not been started yet (lazy recovery, SPEC §4.6). It uses the `idle` hollow ring with a dashed stroke. Its tooltip and subtitle read "Resumes when opened".

**Threads show their status around an icon** (sidebar, tabs, palette, iOS list; `ThreadIconTile`), in one slot that never moves. The icon says what the thread is about (`WorkKind`). Each status has a shape of its own, so none depends on colour: a tinted tile whose outline fills with the turn (`working`), a solid bright tile with a dark icon and a "!" badge (`needs-input`), a solid deep tile with a light icon and an × badge (`failed`), an untinted icon with a ✓ or ■ badge (`done`, `exited`), an untinted icon in a dashed outline (`dormant`), the bare icon (`idle`).

**Priority when several statuses apply** (project aggregate dot, collapsed rail tile, parent row of forks): `needs-input` > `failed` > `working` > `idle` > `done`.

### 1.2 Status replaces the subtitle

In a list row (sidebar tree, palette row, iOS thread list) the secondary line normally shows the relative time or the `set_status_note` text. While something needs attention, the status sentence replaces it, in status colour:
- "Needs input · permission for `Bash`"
- "Needs input · question"
- "Failed · exit 1"
- "Working · 2 subagents"

### 1.3 Universal states

These apply to every surface. Each surface section lists only its own copy and its exceptions.

| State | Rule |
|---|---|
| **loading** (first data only) | Skeleton rows with the same height as real rows, so nothing jumps. Never show zeros, "0%" or empty-state copy before the first snapshot arrives. Later refreshes keep the old content on screen and never show skeletons again. |
| **empty** | One muted line (`color.text.tertiary`) plus at most one action. No illustrations. |
| **error** | Inline in the failing region: a line in `color.status.failed.fg` and a retry icon button. Never a global error page. |
| **running** | Status `working`. Elapsed timers tick only while the thing is truly live. |
| **needs_input** | Status `needs-input`. The item floats up (sidebar, palette) and a toast appears if the thread is not focused (§12). |
| **interrupted** | Status `interrupted`, plus a one-line explanation ("Process ended during recovery"). This state is expected after a recovery, so it is muted and never red. |
| **daemon down / stale** | Last-known content stays visible at `opacity.stale`. Live animations stop. Timers freeze and show "as of 2m ago". Actions that need the daemon are disabled and their tooltip explains why. See §14. |

---

# Desktop (native macOS app)

> Written for the retired Tauri app (2026-12-15, `docs/spec-amendments.md` §13). The layout, states and keyboard
> rules still apply to the SwiftUI/AppKit app in `apps/macos`; shadcn, Radix, Tailwind and xterm.js specifics do not.

## 2. App shell

**Use for:** the single main window. **Not for:** settings or onboarding, which go in a separate dialog or window.

**Anatomy:** three full-height columns.

| Column | Contents | Surface |
|---|---|---|
| Left | Sidebar tree (§4), width `layout.sidebar.width` | `color.surface.sidebar` |
| Middle | Tab bar (§5) → statusline header (§6) → agent strip (§7) → terminal area (§3), with the transcript panel (§8) optionally docked at its right | `color.surface.base`. The terminal well uses `color.surface.terminal`. |
| Right | Background panel (§9), collapsible | `color.surface.panel` |

- Region seams are 1px `color.border.subtle`. There are no other borders inside the chrome.
- The three middle rows use fixed heights (`layout.tab-bar.height`, `layout.statusline.height`, `layout.agent-strip.height`). The statusline row collapses to zero height when it has nothing to show (§6), rather than showing a blank row. The agent strip always shows at least the main chip on desktop (§7, open question 5).
- Panels are resizable through shadcn Resizable (react-resizable-panels). Sizes persist per window.
- Each region (sidebar, each terminal pane, transcript panel, background panel) has its own error boundary.

**States:**
- *No projects:* the middle column shows a centred "Add a project" empty state with a near-white primary button. The sidebar shows the same CTA.
- *No thread open:* the terminal area shows "Open a thread or press ⌘N" with a list of recent threads.
- *Daemon down:* the layout never changes. See §14.

**Keyboard:** see §16. Every app shortcut is a ⌘ chord, intercepted before xterm sees it. Plain keys, Ctrl chords and Esc always go to the focused terminal.

**Narrow windows:**
- Below `layout.breakpoint.panel-collapse` the background panel collapses to its rail.
- Below `layout.breakpoint.compact` the sidebar becomes an off-canvas sheet (`layout.sidebar.sheet-width`).

## 3. Terminal container and splits

**Use for:** the main view of a thread, which is xterm.js attached to `ccx:<thread>` through the daemon's PTY bridge. **Not for:** rendering transcripts. Desktop has no chat view in v1.

**Anatomy:**
- The xterm canvas fills the well with no inner padding beyond 8px (`space.8`). The background is `color.terminal.background`, and the 16-colour palette comes from `color.terminal.ansi.*`. The font is `text-style.terminal`, which the user can override.
- **The terminal never remounts when you switch tabs.** It re-attaches to the window, and switching tabs has no animation.
- **Split view** shows two threads side by side:
  - The divider is a 1px line (`layout.split.divider`) with a 4px hit area. On hover it shows a 2px accent line.
  - Each pane has a 24px mini title strip with a status dot and the thread title. The focused pane gets an inset 1px accent outline. The unfocused pane drops to `opacity.pane-unfocused`.
  - To split, drop a tab on the right half of the terminal, or press ⌘Enter on a tree row or a palette row.

**States:**

| State | Look |
|---|---|
| attaching | The terminal background with a centred small spinner and "Attaching to `ccx:<id>`…" after 300 ms. A blank well is shown before that. |
| dormant (lazy) | Opening the tab starts `claude --resume`, so it simply shows *attaching*, then the TUI. There is no extra confirm. |
| claude exited | The TUI's last screen stays visible. A bottom bar (`color.surface.panel`) reads "Claude exited (code N)" with **Resume** (primary) and **Copy `claude --resume` command**. |
| bridge or daemon down | The last frame is dimmed to `opacity.stale`. A bar reads "Terminal detached. Your session keeps running in tmux." with **Retry** and a copyable `tmux attach -t ccx:<id>`. |
| error | The pane's error boundary shows the message, a Retry, and the same copyable attach command. |

**iOS counterpart:** the Terminal tab (§27).

## 4. Sidebar tree (Project → Thread → Fork)

**Use for:** organisation and navigation across every project. **Not for:** search (that is ⌘K) or per-thread detail.

**Anatomy:**
- **Header:**
  - A search field with a `⌘K` keycap. Clicking it opens the palette, and it is not a real input.
  - A "+" button to add a project.
  - There is no workspace switcher, because all projects are always visible.
- **Project row:**
  - A chevron on the left that rotates 90° (`motion.duration.collapse`).
  - The project name in `text-style.body-strong`.
  - On the right, aggregate badges: a needs-input count chip (`color.status.needs-input` tint, border and fg) and a small spinner when any thread is working.
  - Actions appear on hover: New thread and "…".
  - A collapsed project still shows its aggregate badges, so attention is never hidden.
- **Thread row:**
  - Height `layout.sidebar.row-height`, radius `radius.sm`, horizontal padding 8px.
  - Leading 8px status glyph (`size.dot`), then the title in `text-style.row` (truncated).
  - Right slot: a running-subagent count chip when there are any, otherwise the relative time in `text-style.meta`.
  - An optional second line holds the status note, or the status sentence (§1.2), in `text-style.meta`.
  - A pin glyph marks pinned threads, which resume immediately on recovery.
- **Fork row:**
  - Nested under its parent, indented `layout.sidebar.indent`, with a 1px `color.border.subtle` guide line and a "↳" glyph before the dot.
  - Forks of forks nest the same way.
  - The chain stays expanded while any descendant is active or needs input.
- **Selection:**
  - Hover uses `color.fill.hover`.
  - The row of the focused tab uses `color.fill.selected`, medium weight and `color.text.primary`.
  - There is no coloured bar. The accent appears only as the keyboard focus ring.

**Ordering:**
- Within each project, `needs_input` threads come first, oldest request first. All other threads keep a stable order (creation order, with pinned threads first). Rows do not jump around because of activity.
- A fork that needs input stays under its parent. Its parent row floats instead and shows a small amber count badge.
- A reorder animates (`motion.duration.reorder`) and never moves keyboard focus.

**States:**

| State | Look |
|---|---|
| loading | 4 skeleton rows |
| no projects | "No projects yet" plus the "Add project" button |
| project with no threads | An inline muted row "No threads · New thread" |
| working / needs_input / failed | Glyph plus the subtitle swap (§1.2) |
| dormant | Hollow dashed ring, with the tooltip "Resumes when opened" |
| daemon down | The tree stays visible from the last snapshot at `opacity.stale`. Dots stop animating. Rows can still be opened, which re-attaches when the daemon returns. |

**Collapsed rail** (`layout.sidebar.rail-width`):
- One tile per project, showing its initial, with the aggregate status dot (priority from §1.1) in the corner.
- The tooltip (`timing.tooltip-delay-rail`) shows the project name and its needs-input count.
- Clicking a tile expands the sidebar to that project.
- Header controls must be hidden or moved in the collapsed state. Nothing may spill out of the rail.
- The collapsed state persists across restarts.

**Keyboard:** the sidebar is a full ARIA `tree`.
- ↑/↓ move between rows. → expands. ← collapses or jumps to the parent.
- Typing jumps to matching rows (type-ahead). Home and End jump to the first and last row.
- Enter opens the thread's tab, and ⌘Enter opens it in a split.
- F2 renames the thread, and ⌫ opens the delete confirm (§13).
- The row menu ("…" or right-click) holds Rename, Fork, Pin, Copy resume command, Reveal worktree and Delete. Delete comes last, after a separator, in `color.action.destructive.text`.

**iOS counterpart:** §18–19.

## 5. Tab bar and fork breadcrumb

**Use for:** the threads open in this window. A tab belongs to a thread, not to a session. **Not for:** listing every thread (that is the sidebar).

**Anatomy:**
- The bar is `layout.tab-bar.height` tall, on `color.surface.base`.
- **Tabs:**
  - Each tab is `layout.tab-bar.tab-height` tall with radius `radius.sm` and a maximum width of `layout.tab-bar.tab-max-width`.
  - A tab holds a status glyph, the title in `text-style.label`, and a close × that shows on hover or when the tab is active.
  - The active tab has a `color.surface.terminal` fill so it visually joins the terminal, with `color.text.primary`. Inactive tabs use `color.text.secondary` and `color.fill.hover` on hover.
  - Closing a tab only detaches it. The thread and its tmux window keep running.
- **Fork tabs:**
  - Prefix the title with "↳".
  - Under the bar, on the statusline row's left side, a breadcrumb reads: **↳ branched from `<parent>` · msg `#N`**.
    - `<parent>` is a link (`color.text.link`) that focuses the parent's tab, opening it if needed. It is capped at `layout.breadcrumb.ancestor-max`.
    - `#N` is mono (`text-style.mono-id`).
    - A deep chain collapses its middle into "…", which opens a popover listing the whole chain.
- **Overflow:** the bar scrolls horizontally with fade edges, and a "⋯" menu lists hidden tabs. A "+" at the end opens New thread.

**States:**
- Status glyphs update live. A tab whose thread needs input shows the amber glyph even when it is not active.
- *Thread deleted elsewhere:* the tab closes and a toast shows "`<title>` was deleted".
- *Daemon down:* the glyphs go to `opacity.stale`.

**Keyboard:** ⌘1–9 jump to a tab. ⌘⇧[ and ⌘⇧] cycle through tabs. ⌘W closes the tab (it detaches, never kills). ⌘T or ⌘N opens New thread.

**iOS counterpart:** none (there are no tabs). The breadcrumb becomes the nav-bar subtitle (§20).

## 6. Statusline header meters

**Use for:** the live cost and limit context of the focused thread, built from the statusline relay (SPEC §4.4). **Not for:** history or charts.

**Anatomy:**
- The row is `layout.statusline.height` tall, on `color.surface.base`.
- The breadcrumb (fork tabs only) sits on the left, and the meter group on the right.
- Meter group, from left to right:
  - **model** as an outline chip in `text-style.mono-meter`
  - **ctx**, **5h** and **7d** meters, each a `layout.statusline.meter-width` × `layout.statusline.meter-thickness` bar on `color.meter.track`, with the label "ctx 42%"
  - **$1.23**, the session cost
- Numbers are mono with tabular numerals.
- Fill colour: `color.meter.fill` (neutral) below `meter.threshold.warn`, `color.meter.warn` from the warn threshold up to `meter.threshold.critical`, and `color.meter.critical` from there. The number is always shown, so the colour is never the only signal.
- A 1px vertical divider separates live meters from any global controls.

**Behaviour:**
- Every statusline field is optional. A meter whose field has never arrived is hidden, not shown as 0.
- Keep the last known `rate_limits` values between ticks.
- Hover or click opens a popover (`color.surface.raised`, `shadow.popover`) with:
  - tokens used / limit
  - the 5h and 7d reset times, if present in the payload
  - a cost breakdown
  - "updated 12s ago"

**States:**

| State | Look |
|---|---|
| no tick yet | The meter group is hidden, and so is the row if there is no breadcrumb either |
| live | As above |
| stale (no tick for `timing.statusline-stale` while the thread is `working`, or the daemon is down) | Meters drop to `opacity.stale`, and the tooltip says "as of 3m ago" |
| warn / critical | The bar takes the threshold colour. Critical also adds a small warning glyph before the label. |

**iOS counterpart:** the second line of the glass header (§20).

## 7. Agent strip

**Use for:** switching between the main agent and the subagents of the focused thread (SPEC §5). **Not for:** background shells, which live in the background panel.

**Anatomy:**
- The row is `layout.agent-strip.height` tall. Chips are `layout.agent-strip.chip-height` tall with radius `radius.sm`.
- Each chip holds an icon, a label truncated at `layout.agent-strip.chip-label-max`, and a trailing status glyph.
- **main** is always first, and its icon is a terminal glyph. Subagent icons are a neutral letter badge (the first letter of the subagent type on `color.fill.selected`, in `color.text.secondary`). The badge gets no hue of its own: per principles 2 and 3, hue is reserved for status and the one accent, and a hashed green or yellow badge would be misread as `done` or `needs-input`.
- Chip looks by status:
  - running: `color.accent.tint` fill with a spinner
  - done: neutral fill with a small `color.status.done.dot`
  - failed: a `color.status.failed.dot`
  - interrupted: the stop glyph in `color.status.interrupted.dot`
- The selected chip gets a 1px `color.accent.default` ring.
- **Overflow:** a "+N" chip opens a popover list of every agent. Finished agents sort after running ones.

**Behaviour:** selecting a subagent opens the transcript panel (§8) beside the terminal. Selecting **main** closes the panel. The terminal never changes.

**States:**
- *Only main:* desktop shows just the main chip, so the layout stays stable (open question 5).
- *Loading (first snapshot):* the main chip only; subagent chips appear as data arrives, never as skeletons.
- *A subagent was created by PreToolUse before its transcript file exists:* the chip appears at once as `idle` (pending), then switches to `working`.
- *Daemon down:* the chips go to `opacity.stale`.

**Keyboard:** ⌘] and ⌘[ select the next and previous agent, and ⌘0 selects main. Within the strip the chips use a roving tabindex with ←/→ and Enter. Tooltips use `timing.tooltip-delay-rail`.

**iOS counterpart:** §22.

## 8. Subagent transcript panel (read-only)

**Use for:** reading what a subagent did, rendered from its jsonl. It also shows a background shell's output. **Not for:** the main agent (its transcript is the terminal), or any input.

**Anatomy:**
- **Container:**
  - A docked, non-modal panel to the right of the terminal, on `color.surface.panel`, with a left seam in `color.border.subtle`.
  - Default width `layout.transcript-panel.width`, resizable.
  - It never takes focus from xterm unless it is clicked.
- **Header:**
  - The agent badge and description as the title (`text-style.heading`, truncated with a tooltip).
  - A subtitle "type · model · started 3m ago" in `text-style.meta`.
  - A status pill in `text-style.eyebrow` (RUNNING, DONE, FAILED or INTERRUPTED, using the status tint, border and fg).
  - "Reveal jsonl" and close buttons.
  - There is no stop control: stopping a subagent is out of scope for v1 (SPEC §1, Later).
- **Body:** one transcript renderer, in compact density (`text-style.row`). The iOS chat view uses the same block model.
  - **Prompt block:** the subagent's input prompt, styled as a user block: a full-width `color.fill.selected` block labelled "Prompt from main".
  - **Assistant prose:** markdown directly on the panel surface, with no bubble.
  - **Tool rows:** quiet one-line rows, grouped:
    - consecutive Read, Grep, Glob and LS calls become "Explored · N actions"
    - consecutive Edit and Write calls become "Edited N files", which expands to a diff (`color.diff.*`)
    - MCP calls show the server name as a prefix
    - a group's status is the worst one inside it: running > failed > done
  - **Bash:** a terminal-skinned card (`color.surface.sunken`, a `$` in `color.terminal.ansi.green`, the command in `text-style.mono-code`). It expands while running and collapses when finished. Its footer shows the exit code and duration, with a copy button.
  - **Thinking:** a collapsed "Thought for 4s" row in neutral colours. Expanding it shows the text in `color.text.secondary`.
  - **Nested Task calls:** a subagent card. Clicking it replaces the panel content, and the header gains a breadcrumb "main › explore › …".
  - **Result:** when the subagent finishes, its last assistant message appears in a bordered "Result" well, followed by a receipt row "Finished · 32s · 12.4k tokens" in neutral tabular numerals.
- **Scrolling:** the panel stays pinned to the bottom only while the reader is near the bottom. Otherwise a "↓ Jump to latest" pill appears when new entries arrive.

**States:**

| State | Look |
|---|---|
| loading | 3 skeleton blocks |
| pending (row exists, transcript file not found yet) | The prompt block, plus "Waiting for transcript…" with a small spinner |
| running | Streaming rows and a "Working…" line at the bottom |
| done | The Result well and the receipt row |
| failed | The error message in a thin `color.status.failed` tinted box at the end |
| interrupted | A grey banner (`color.status.interrupted` tint): "Interrupted by restart: transcript ends here" |
| error (file unreadable) | An inline error with Retry and "Reveal jsonl" |
| daemon down | Content stays. A strip reads "Disconnected: not updating" |

**Keyboard:** while the panel has focus, Esc closes it. Esc is never intercepted while the terminal has focus. ⌘F opens an inline find bar with a match count. ⌘[ and ⌘] switch agents.

**iOS counterpart:** the chat view (§21) renders the same blocks.

## 9. Background panel

**Use for:** running subagents and background shells across the focused thread, plus finished and failed counts (SPEC §5). **Not for:** the agent switcher (§7) or notifications.

**Anatomy:**
- **Container:**
  - A collapsible right column, `layout.background-panel.width` wide on `color.surface.panel`.
  - Its header holds the title "Background", compact totals ("2 running · 32 ✓ · 1 ✕") and a collapse button.
- **Rows:** flat rows (no cards), each `layout.background-panel.row-height` tall. A row holds:
  - a kind glyph: ◇ for a subagent, `>_` for a shell
  - the label. Shell commands are mono and truncated in the middle.
  - the elapsed time, mono, ticking only while running
  - a trailing action: ■ stop for shells, if the daemon supports it. There is none for subagents in v1.
- **Sections** (Radix Collapsible, `motion.duration.collapse`):
  - **Running (n):** expanded.
  - **Finished (n):** collapsed by default.
  - **Failed (n):** collapsed, with failed rows in `color.status.failed.fg`.
  - **Interrupted (n):** appears only after a recovery. It uses muted styling and a single line of explanation: "Process ended during recovery".
  - Long lists show 10 rows and then "+N more".
- Clicking a row opens the transcript panel (§8). For a shell, the panel shows its output in the terminal-skinned card at full height.
- **Collapsed rail** (`layout.background-panel.rail-width`): stacked count badges for running, failed and needs-input. Clicking a badge expands the panel.

**States:**

| State | Look |
|---|---|
| loading | 3 skeleton rows |
| empty | "Nothing running" (one muted line). Finished and failed totals stay visible if they are non-zero. |
| running | Rows tick. The header count uses `color.status.working.fg`. |
| failed | The section header shows the count in failed colours. |
| interrupted | As above. |
| daemon down | Rows stay at `opacity.stale` and timers freeze. |

**Keyboard:** ⌘J toggles the panel. Rows are a listbox, with ↑/↓ to move and Enter to open.

**iOS counterpart:** the background sheet (§25).

## 10. Cmd+K palette

**Use for:** jumping to any thread in any project, and a few global actions. **Not for:** full-text transcript search (out of scope) or settings.

**Anatomy:**
- **Container:**
  - A cmdk list inside a Radix Dialog, `layout.palette.width` wide and anchored at `layout.palette.top-offset` of the window height (not vertically centred).
  - Surface `color.surface.raised`, radius `radius.lg`, a 1px `color.border.default` outline and `shadow.dialog`.
  - The scrim is `color.surface.scrim-light`, so the terminal behind stays recognisable.
  - There is **no close button**: Esc, clicking outside, or ⌘K again all close it.
- **Input row:**
  - 44px tall, with a search icon and placeholder "Jump to thread…".
  - An `esc` keycap sits on the right.
  - Typed prefixes switch scope: `>` for actions, `p:` for a project, `#` for a thread id.
- **Result rows:**
  - Each row is `layout.palette.row-height` tall and holds a single line.
  - The row shows the status glyph and the title. Forks add "↳ from `<parent>`" in tertiary text.
  - On the right: the project name and the relative time, in `color.text.tertiary`.
  - Matched characters are highlighted in `color.text.primary` with medium weight.
  - The selected row uses `color.fill.selected` with a 2px `color.accent.default` bar on the left. Meta text on selected rows switches to `color.text.secondary` (see the contrast note on `color.text.tertiary`).
  - Action rows show their shortcut keycaps on the right.
- **Empty query groups:**
  - **Needs input** comes first, mirroring the sidebar rule.
  - **Recent** shows 5 threads.
  - **Actions:** New thread ⌘N, Fork current ⌘⇧F, Toggle background ⌘J, Split ⌘\\.
  - Each group shows at most 8 rows, then "Show all N in `<project>`".
- **Filtering** is a local fuzzy match over the thread index the daemon already pushes over WS. There is no network round-trip.

**States:**

| State | Look |
|---|---|
| first connect only | 3 skeleton rows |
| no threads at all | "No threads yet. ⌘N to start one" |
| no match | "No threads match "foo"", plus an action row **Create thread "foo"** |
| daemon down | Opens on the cached index with an inline muted banner "Daemon offline: showing cached threads". Actions are disabled. |

**Keyboard:**
- ↑/↓ and ⌃N/⌃P move the selection, which wraps.
- Enter focuses the thread's tab, opening one if the thread has none (a tab belongs to a thread, so there is never a second tab for it). ⌘Enter opens it in a split, the same chord as in the sidebar.
- Esc closes, and so does ⌘K (it toggles).
- The query clears on close. Closing uses `motion.duration.exit`, and the tab switch happens at once.

**iOS counterpart:** `.searchable` on the Projects and Threads lists, with project scope tokens and `searchSuggestions` for needs-input and recent threads. On iPad, ⌘K (`.keyboardShortcut`) focuses the search.

## 11. Permission and questions on desktop

The real TUI shows the permission prompt in the terminal at the same moment the hook runs, and the first answer wins (ADR 0001, Q5). So desktop has **no permission card**:
- The thread shows `needs-input` everywhere (sidebar, tab, palette).
- If the thread is not focused, a sticky toast with **Go to thread** appears (§12).
- The user answers in the TUI.

AskUserQuestion works the same way in the terminal. The banner above the thread also has **Answer…**: a popover with every question, its options, a line for words of one's own and **Send Answer** (⌘↩). With a daemon that takes no answers (another Mac's, not updated) the popover only shows the choices and the button is **Show Terminal**.

## 12. Toasts

**Use for:** status changes of threads that are **not** focused. **Not for:**
- the focused thread, whose status is already visible
- connection churn, which lives in chrome (§14)
- confirmations of actions the user just took, unless they failed

**Anatomy:**
- Sonner, positioned bottom-centre above the terminal. Bottom-right belongs to the background panel.
- Width `layout.toast.width`, surface `color.surface.raised`, radius `radius.lg`, `shadow.toast`.
- A 2px left bar and the icon in the status `dot` colour. The rest of the toast stays neutral.
- The title is in `text-style.body-strong`. The description uses `color.text.secondary`, with ids in mono.
- An optional action button.
- The close × sits at the top-right and appears on hover.
- At most `layout.toast.max-visible` toasts are visible. The rest collapse into a "+N".

**Catalogue:**

| Event | Toast | Duration |
|---|---|---|
| A thread enters needs_input | "feat-auth needs input" / "Permission: `Bash(npm test)`" with **Go to thread** | sticky until opened or resolved |
| A thread finishes | "feat-auth finished" with **Open** | `timing.toast-with-action` |
| A thread fails | "fix-cart failed · exit 1" with **Open** | sticky |
| Subagents finish | One grouped toast: "3 subagents finished in feat-auth" | `timing.toast` |
| MCP spawned a fork or thread | "Claude forked feat-auth → try Redis" with **Open** | `timing.toast-with-action` |
| Recovered after a long outage | "Reconnected · state refreshed" | `timing.toast` |
| An action failed | "Couldn't delete thread" plus the reason | sticky |

**iOS counterpart:** push notifications, plus an in-app glass capsule (§26).

## 13. Confirm dialogs (destructive)

**Use for:** irreversible actions: deleting a thread or project, or removing a worktree with work in it. **Not for:** reversible actions, which should offer undo instead. Never use the native `confirm()`.

**Anatomy:**
- **Container:** a Radix AlertDialog, `layout.dialog.confirm-width` wide and centred, on `color.surface.raised` with `radius.lg`, `shadow.dialog` and the `color.surface.scrim` scrim.
- **Title:** a plain question in `text-style.heading`, for example "Delete thread "feat-auth"?"
- **Body:** concrete consequences, in `text-style.body`:
  > Branch `feat/auth` has **3 unmerged commits** and **2 uncommitted files**. The worktree and the tmux window will be removed. The Claude session file stays on disk and can still be resumed with `claude --resume`.
- **Branch handling (SPEC §4.1: delete the branch only if merged, confirm otherwise):**
  - *Branch merged:* the body says "Branch `feat/auth` is merged and will be deleted." No checkbox.
  - *Branch unmerged:* the branch is kept by default. A checkbox "Also delete branch `feat/auth` (3 unmerged commits will be lost)" lets the user opt in.
- **Footer:** **Cancel** (outline) and **Delete thread** (`color.action.destructive.bg` with `color.action.destructive.fg`).

**Behaviour:**
- Cancel has the initial focus, and Esc cancels.
- When work would be lost (the worktree has uncommitted files, or the user ticked "Also delete branch" on an unmerged branch; API error `branch_unmerged`), Delete stays disabled until the user types the thread name. Alternatively the button can be a hold-to-confirm (`timing.hold-to-confirm`) with a progress fill.

**States:**
- *Submitting:* the Delete button shows a spinner, keeps its width and sets `aria-busy`.
- *Error:* an inline message above the footer in `color.status.failed.fg`, with the dialog kept open.

**iOS counterpart:**
- A simple delete uses `.confirmationDialog`.
- Unmerged work uses an `.alert` with a `.destructive`-role button and the same body text.
- Swipe-to-delete goes through the same confirmation.

## 14. Connection and daemon-down state

**Use for:** the link between the app and the daemon (WS). **Not for:** per-thread errors.

**Anatomy and escalation:**
1. **Connected:** nothing is shown.
2. **Dropped:** an amber pill appears in the tab-bar area, left of the tabs. It shows a static `color.status.needs-input.dot` (it does not ping: only a thread's `needs_input` pulses, principle 7 in §0) and "Reconnecting…", with `role="status"` and `aria-live="polite"`. The app retries with backoff.
3. **After `timing.reconnect-escalate`:** the pill turns into a `color.status.failed` tinted pill reading "Daemon down", with **Retry** and **Open logs**.
4. **Recovered:** the app refetches `GET /v1/state`. Outages shorter than `timing.reconnect-toast` recover silently, and longer ones show the "Reconnected" toast.

**While down:**
- Every live element (dots, meters, timers, agent chips, background rows) freezes at `opacity.stale` and stops animating.
- Timers show "as of …". Client-side timers must never keep ticking as if the data were live.
- Terminals show the detached bar described in §3, which explains that sessions keep running in tmux.
- Mutating actions are disabled, with the tooltip "Daemon offline".
- Nothing becomes a modal, and the layout does not change.

**iOS counterpart:** §26.

## 15. Primitives on desktop

- **Buttons:**
  - Variants:
    - *primary*: near-white `color.action.primary.*`, at most one per surface
    - *secondary*: `color.fill.selected`
    - *outline*: `color.border.strong`
    - *ghost*: used for toolbar and tab-bar icons
    - *destructive*: a filled button
    - *destructive-outline*: `color.action.destructive.text` on a transparent fill
  - Sizes come from `size.control.*`: 24px for chips and inline icons, 28px for the toolbar, 32px by default and 36px in dialogs.
  - Every button has a `loading` state (a spinner, the same width, `aria-busy`).
- **Inputs:**
  - 32px tall, radius `radius.sm`, a transparent fill with `color.border.default`, and `color.border.strong` on hover.
  - On focus the border turns `color.border.focus` and a 2px ring appears.
  - The invalid state uses a `color.status.failed.dot` border plus helper text linked with `aria-describedby`.
  - The `color.border.default` hairline is below 3:1, so an input is never identified by its border alone: it always has a visible label or placeholder and sits in a labelled form row.
  - Use Radix Select everywhere and never a native `<select>`.
- **Focus:** every focusable element shows a 2px `color.border.focus` ring with a 2px offset in the surface colour (`size.focus-ring.*`). It must stay visible next to the terminal.
- **Tooltips:** the inverted `color.surface.inverse` with `color.text.inverse`, radius `radius.sm` and no arrow. They appear after `timing.tooltip-delay`, or `timing.tooltip-delay-rail` in rails and strips. They always include the shortcut. Never put information that exists only in a tooltip.
- **Menus:** Radix DropdownMenu and ContextMenu on `color.surface.raised`, with `shadow.popover`, rows in `text-style.row`, shortcuts on the right, and the destructive item last after a separator.
- **Chips and badges:** one pill shape, `radius.full`. Status chips use the status tint, border and fg. Counters are mono.
- **Switch and checkbox:** a standard pill switch and a 16px checkbox. Both use `color.accent.solid` when on. When off, the checkbox outline and the switch track outline use `color.border.control`, the one border that meets 3:1, because there the boundary is the only cue.

## 16. Desktop keyboard map

Only ⌘ chords are captured by the app, before xterm. Plain keys, ⌃ chords and Esc in a focused terminal always reach Claude Code.

| Keys | Action |
|---|---|
| ⌘K | Palette (toggle) |
| ⌘N / ⌘T | New thread |
| ⌘⇧F | Fork current thread |
| ⌘W | Close tab (detach only) |
| ⌘1…9 | Go to tab N |
| ⌘⇧[ / ⌘⇧] | Previous / next tab |
| ⌘\\ | Split with the next tab / unsplit |
| ⌘B | Toggle sidebar |
| ⌘J | Toggle background panel |
| ⌘[ / ⌘] / ⌘0 | Previous / next agent / main |
| ⌘F | Find in transcript panel (only while the panel has focus) |
| ⌘⇧E | Move focus to the sidebar tree (then arrow keys) |

---

# iOS (SwiftUI, iOS 26, Liquid Glass)

## 17. Liquid Glass rules

- Glass is for the **control layer** only: navigation bars, toolbars, the tab bar, the floating composer, the agent strip capsules, banners and sheets. Content (lists, the transcript) stays on standard backgrounds.
- Prefer the system first:
  - Navigation bars, toolbars, tab bars and partial-height sheets get Liquid Glass automatically in iOS 26. Do not override their backgrounds.
  - For custom controls use `.glassEffect(_:in:)` (for example `.glassEffect(.regular.interactive(), in: .capsule)`). Group neighbouring glass elements in a `GlassEffectContainer(spacing:)` so they blend and morph, and use `.glassEffectID(_:in:)` with a `@Namespace` for transitions.
  - Buttons that sit on content use `.buttonStyle(.glassProminent)` for the primary action and `.buttonStyle(.glass)` for secondary ones. Buttons that sit *inside* a glass surface (the permission card) use `.borderedProminent` / `.bordered` instead, so glass is never stacked on glass.
  - Tint sparingly, with `.regular.tint(...)`, and only for selection (accent) or a status that demands attention.
- **Never** fake glass with `.ultraThinMaterial`, a manual `blur`, or semi-transparent fills. Never stack glass on glass.
- Respect Reduce Transparency and Reduce Motion. The system handles glass; our custom indicators (pulses, spinners) fall back to static glyphs.
- Colours come from the generated `Color` constants (same semantic names as desktop). The accent is the app `tint`. Status capsules use the tint/border/fg recipe, which stays legible on glass.
- Type uses Dynamic Type text styles (`$extensions.ccx.iosTextStyle` on each `text-style.*`). Mono uses `.fontDesign(.monospaced)` plus `.monospacedDigit()` for numbers.
- Motion uses system springs (`.smooth`, `.snappy`). Haptics use `.sensoryFeedback`:
  - `.warning` when a permission arrives
  - `.success` when a thread finishes
  - `.error` when a thread fails

## 18. Projects list

**Anatomy:**
- `NavigationSplitView` on iPad, collapsing to a `NavigationStack` on iPhone: Projects → Threads → Thread screen.
- The Projects list is an inset-grouped `List`. Each row shows the project name, its thread count and an aggregate needs-input capsule (amber tint) when the count is above 0.
- Pinned projects come first.
- Swipe actions: Pin, and Delete (which confirms, §13).
- `.searchable` covers cross-project jumping (the iOS equivalent of ⌘K).

**States:**

| State | Look |
|---|---|
| first load | `.redacted(reason: .placeholder)` rows |
| empty | `ContentUnavailableView` reading "No projects. Add one from the desktop or `ccx` CLI" |
| error | `ContentUnavailableView` with Retry |
| daemon unreachable | The connection banner (§26) shows, and the last snapshot stays visible |

## 19. Thread list (tree)

**Anatomy:**
- A `List` per project:
  - A pinned top section **Needs input** when any thread needs input (the native form of "float to top").
  - Then the threads, with forks nested through `DisclosureGroup` / `OutlineGroup` and a "↳" prefix.
- **Row:**
  - A leading status SF Symbol, tinted, from the §1.1 glyph map. Working uses `.symbolEffect(.breathe)` (the iOS form of the desktop breathe). Needs input uses `.symbolEffect(.pulse)`, the only pulsing status (principle 7 in §0).
  - The title.
  - A subtitle with the status sentence (§1.2), the status note or the relative time.
  - A trailing running-subagents count.
  - An accessibility label that states the status in words.
- **Swipe actions:** Fork, Rename, Delete (confirm).
- **Context menu:** Copy resume command, Open terminal.

**States:**
- Loading, empty ("No threads. Start one from desktop or with ⌘N") and error follow §18.
- Dormant threads show a hollow ring and "Resumes when opened". Opening one asks the daemon to resume it.

## 20. Thread screen (header, breadcrumb, tab bar)

**Anatomy:**
- **System navigation bar** (glass by default):
  - The title is the thread title.
  - The subtitle line (`.navigationSubtitle`, new in iOS 26, text only) holds the statusline: "ctx 42% · 5h 34% · 7d 12% · $1.20" with `.monospacedDigit()`. A threshold colour applies only at or above `meter.threshold.warn`. Graphical meters (a `Gauge` in `.accessoryCircularCapacity` style for ctx) live in the details popover, because the subtitle takes plain text.
  - Fork threads show "↳ from `<parent>` · #N" instead, with the statusline moving into the toolbar's details popover.
  - Tapping the subtitle opens a details popover (iPad) or a sheet (iPhone).
- **Toolbar items:**
  - A background button with a running-count badge, which opens §25.
  - A "…" menu: Fork, Rename, Copy resume command, Delete.
- **Agent strip** (§22) directly under the bar.
- **Tab bar** (system TabView, glass): **Chat** and **Terminal**. Use `.tabBarMinimizeBehavior(.onScrollDown)` so reading has room.

**States:**
- *Loading:* the title shows at once from the thread list; the subtitle stays empty until the first statusline tick (never "0%").
- *Stale statusline:* the subtitle dims and reads "as of 3m".
- *Thread deleted elsewhere:* pop back to the list and show a capsule notice.

## 21. Chat view (transcript)

**Use for:** reading the main agent and subagents on the phone. It is a projection of the jsonl (SPEC principle 3). **Not for:** desktop (Later).

**Anatomy:** the same block model as §8, in full density (`text-style.body`):
- **User turns:** a full-width block with a soft fill (secondary system fill, *not* glass) and a small "You" label. Turns are not right-aligned bubbles.
- **Assistant prose:** markdown directly on the background.
- **Code wells:** mono, horizontally scrollable, with an always-visible copy button.
- **Tool rows:** grouped one-liners in a `DisclosureGroup`:
  - "Explored · N actions"
  - "Edited N files", where tapping opens the diff in a sheet
  - Bash as a dark terminal-skinned card that opens while running
- **Thinking:** a collapsed "Thought for 4s" row.
- **Subagent cards:** tapping one switches the agent strip to that subagent. Scroll views are never nested.
- **Compaction or `/clear` boundary:** a divider labelled "Context compacted" or "New session (/clear)". The thread spans several sessions (SPEC principle 5).
- **Receipt rows:** model · tokens · $ in `caption2` with monospaced digits.
- **Scrolling:** the view sticks to the bottom only while the reader is near it. Otherwise a glass "↓ Latest" capsule appears.

**States:**

| State | Look |
|---|---|
| loading | Redacted placeholder blocks |
| empty | "No messages yet" |
| working | A bottom row with `ProgressView` and "Working…" |
| needs_input | The permission or question card takes the composer slot (§24) |
| interrupted | A grey divider "Interrupted by restart" |
| error | An inline error block with Retry |
| offline | Content stays, and the composer is disabled with "Offline: will not send" (the draft is kept) |

## 22. Segmented agent strip (iOS)

**Anatomy:**
- A horizontally scrolling row of capsules inside one `GlassEffectContainer`: **main** first, then the subagents.
- Each capsule is `.glassEffect(.regular.interactive(), in: .capsule)` and holds a label and a status glyph:
  - running: spinner
  - done: green dot
  - failed: red dot
  - interrupted: grey stop
- The selected capsule uses `.glassEffect(.regular.tint(accent).interactive(), in: .capsule)`. Selection morphs through `.glassEffectID`.
- Swiping the transcript horizontally (a paged `TabView`) switches agents and keeps the strip in sync.
- With only main, the strip is hidden.
- Subagent transcripts are read-only, so the composer reads "Viewing subagent: read-only".
- *Daemon offline:* capsules stay, spinners stop and become static glyphs, and the strip dims like other live elements (§26).

## 23. Floating composer

**Anatomy:**
- A glass capsule pinned above the keyboard and tab bar. Use `.safeAreaBar(edge: .bottom)`, or `.safeAreaInset` as a fallback, so the chat scrolls under it with the system scroll-edge effect.
- The text field capsule and the send button are sibling glass shapes in one `GlassEffectContainer`. The button is never placed on top of the field's glass.
- The field grows up to 6 lines.
- While the thread is working, Send turns into **Stop**, which sends an interrupt through the daemon. SPEC §4.7 has no interrupt endpoint yet (open question 3).
- Typing "/" opens a native `Menu` of Claude Code slash commands.
- v1 has no attachments and no model picker.
- With a hardware keyboard, Return sends and Shift+Return inserts a newline.

**Sending:** text goes to `POST /v1/threads/:id/prompt`, which uses tmux send-keys.
- *Sending:* the button shows a spinner.
- *Rejected* (for example the TUI is busy with a dialog): an inline error above the composer, with the draft kept.

**Disabled when:**
- a permission or question is pending, because the card takes the slot
- viewing a subagent
- the daemon is offline

## 24. Permission card and push

**Use for:** approving or denying a `PermissionRequest` from the phone. **Not for:** desktop (§11).

**Anatomy (in the app):**
- A glass card (`.glassEffect(.regular, in: .rect(cornerRadius: 16))`, matching `radius.xl`) that takes the composer slot. Its contents:
  - A leading amber shield tile (`color.status.needs-input` tint and dot).
  - The eyebrow **PERMISSION REQUIRED** (`text-style.eyebrow`) and a tool chip (Bash, Edit, WebFetch or the MCP name).
  - The target:
    - Bash: the full command in a mono well, up to 6 lines, scrollable
    - file tools: the path, middle-truncated, which expands on tap
    - Long paths must wrap or truncate and never clip.
  - The scope line, when Claude Code offered a suggestion: "Always allow: `Bash(npm test:*)`".
  - Buttons:
    - **Allow once** (`.borderedProminent`; the card itself is the glass, §17)
    - **Always allow** (`.bordered`), which maps to `updatedPermissions` with `destination: "session"`. SPEC M6 asks only for Allow/Deny, and ADR 0001 S13 says this needs an explicit human decision, so the button ships only if the human approves (open question 6).
    - **Deny** (`.bordered`, destructive role). A long press offers "Deny with note…".
  - A footnote: "The terminal can also answer · phone can answer for 9:41". The countdown uses the hook timeout from ADR 0001 D15 (600 s recommended; the value is still an open question, S1).
- When several requests are pending, a "1 of 3" stepper sits above the card.

**States:**

| State | Look |
|---|---|
| pending | As above |
| sending | All buttons disabled, with a spinner on the tapped one |
| allowed / denied | The card collapses into a one-line transcript entry ("Allowed once · `Bash(touch x)`" with `color.status.done` glyph, or "Denied" with `failed`) |
| answered in terminal | One line: "Answered in terminal" |
| expired | Grey, `interrupted` styling: "Timed out: answer in the terminal" plus an **Open terminal** button |

**Push:**
- A notification category with **Allow** and **Deny** actions. Deny is `.destructive`. Allow requires unlock (`.authenticationRequired`).
- "Always allow" is never offered from a notification.
- The body shows the tool and a short, truncated target.

**Questions (AskUserQuestion):**
- The card shows one question at a time ("Question 1 of 2", **Back**): options as rows with a radio button, or a checkbox when several may be chosen, then a line for words of one's own.
- **Next**, on the last one **Send Answer**, once there is an answer. **Show Terminal** stands beside it.
- What was picked stays until it is sent, also after a look at another thread.
- The answer travels through the permission hook, never as keys sent to the terminal (ADR 0002 D15).

## 25. Background sheet

**Anatomy:**
- A native `.sheet` with `.presentationDetents([.medium, .large])` and a drag indicator. It uses `.presentationBackgroundInteraction(.enabled(upThrough: .medium))` so the chat stays usable behind it.
- The system provides the glass. Do not set a custom presentation background.
- A `List` with these sections:
  - **Running:** subagents ◇ and shells `>_`. Elapsed time uses `Text(timerInterval:)`, so the system keeps it ticking.
  - **Finished (n):** a collapsed `DisclosureGroup`.
  - **Failed (n):** a collapsed `DisclosureGroup`.
  - **Interrupted (n):** shown only after a recovery, with an explanation in the footer.
- Tapping a subagent row switches the agent strip to it and dismisses the sheet. Tapping a shell row pushes its output view.

**States:** first load is redacted. Empty shows `ContentUnavailableView` "Nothing running", while the finished and failed totals stay visible. Error shows an inline row with Retry. Offline keeps the last list, stops the timers and shows "as of …" (§26).

## 26. In-app notices and connection banner (iOS)

- **Status of other threads:**
  - Outside the app, push notifications.
  - Inside the app, a glass capsule slides down under the navigation bar for `timing.toast` (for example "fix-cart finished"). Tapping it jumps to the thread. It is built with `.glassEffect()`.
  - There is no notice for the thread on screen.
- **Connection:** a glass capsule banner under the navigation bar.
  - While reconnecting it shows an amber dot and "Reconnecting…".
  - After `timing.reconnect-escalate` it becomes "Can't reach daemon. Check Tailscale" with **Retry**.
  - Content stays visible. Live meters dim and show "updated 2m ago".
  - Do not use `.redacted` for stale data, because it would hide what the user already knows.

## 27. Terminal tab (iOS)

- SwiftTerm over SSH (Tailscale) running `tmux attach -t ccx:<thread>`.
- It uses the colours from `color.terminal.*` and a monospaced system font.
- There is a glass accessory row of keys (Esc, Tab, ⌃, arrows, `/`).

**States:**
- *Connecting:* a spinner with "Connecting over SSH…".
- *Failed:* `ContentUnavailableView` with the SSH error, Retry, and a hint about Tailscale.
- *Dormant thread:* opening it resumes the thread first (§19).

---

# Cross-platform

## 28. Motion and accessibility

- **Durations:**
  - `motion.duration.base` (150 ms) for colour and opacity.
  - `motion.duration.enter` / `motion.duration.exit` for overlays.
  - `motion.duration.collapse` for expand and collapse.
  - Easing: `motion.easing.standard`, `decelerate` and `accelerate`.
- **What never animates:** hover lifts, scaling chips, layout shifts beside the terminal, and anything inside the terminal well.
- **Reduced motion:** under `prefers-reduced-motion` or Reduce Motion all motion stops. Status indicators keep their glyph shapes, drawn static (the breathe, the ping and the spin all stop), so no information is lost.
- **Contrast:** text tiers meet WCAG AA on every surface, with ratios recorded in `tokens.json` (floored, never rounded up). The one recorded exception is `color.text.tertiary` on `color.fill.selected` over `color.surface.raised` (4.4:1), which is why selected overlay rows switch meta text to secondary (§10). Hairline borders are decorative, so state and focus never rely on a border alone. `color.border.control` is the only border meant to carry meaning (3:1 or better).
- **Screen readers:**
  - Status changes in the connection pill use polite live regions.
  - Status dots carry text labels.
  - The tree, listbox and tabs follow WAI-ARIA patterns.
  - On iOS, every glyph has an accessibility label in words.

## 29. Open questions for the human

1. **Interrupted hue.** We chose a muted warm grey with a stop glyph, so it reads as neither an error nor needs-input. Is that the right signal after recovery?
2. **`msg #N` counting.** The fork breadcrumb needs a rule for N. The options are the ordinal of user turns before the fork point, or of all normalized messages. We propose user turns, because they are what the user remembers. M2 should decide when it implements the fork-point UUID (SPEC §4.3).
3. **Controls without an API.** SPEC's layout shows `[■]` on shells, and the iOS composer needs Stop (interrupt), but SPEC §4.7 has no endpoint for either. Opening a dormant thread on iOS (§19) also needs a way to ask the daemon to resume it. Should these be hidden until endpoints exist, or should M2 add them?
4. **iOS AskUserQuestion.** Settled: the permission hook takes the answers, so the card is interactive (§24).
5. **Agent strip with only main.** It can either collapse to zero height (more terminal) or always show the main chip (a stable layout). We lean towards collapsing on iOS and always showing it on desktop.
6. **"Always allow" from the phone.** Claude Code supports a session-scoped `updatedPermissions` rule, but SPEC M6 asks only for Allow/Deny and ADR 0001 (S13) flags it as a policy choice. Should the iOS card offer it (never from the notification itself)?
