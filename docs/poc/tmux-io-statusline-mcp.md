# M0 PoC: tmux control, env propagation, statusline relay, MCP stdio, prompt injection, PTY bridge, lazy resume

- Claude Code **2.1.346** (`~/.local/bin/claude`), tmux **3.6a**, Bun **1.4.4**, Node 26.13, macOS. Run date: 2026-12-13.
- Covers SPEC §2, §4.1, §4.4, §4.5, §4.6 and the tmux/statusline/MCP part of §9 M0.
- **VERIFIED** means an experiment below showed it. Anything else is marked **UNVERIFIED**.
- Reusable scripts are in `docs/poc/scripts/tmux-io/`. There is one synthetic fixture: `fixtures/poc/statusline-stdin.json`.
- The run was interrupted once by a usage limit. The second run reused the first run's logs and only re-ran the missing parts
  (respawn env, server survival when its parent is killed, permission-dialog hazards, `SessionEnd` reasons).

## TL;DR

1. **Env propagation works end to end (VERIFIED).** `CCX_THREAD_ID` / `CCX_DAEMON_URL` reached hook commands, the
   statusLine command and the stdio MCP server. This held for both `tmux new-window -e` and an `env … claude` wrapper.
   **Trap:** `respawn-pane` without `-e` drops the window's `-e` env. A respawned `claude --resume` ran with
   `CCX_THREAD_ID=<unset>` in its hooks and MCP server. Always pass the env on the command line or with `respawn-pane -e`.
2. **`--settings` merges with user settings (VERIFIED).** Hook arrays add up: the user's Orca hook and our probe both ran
   for every event. `statusLine` (a single value) is replaced by ours. `--mcp-config` adds servers on top of the user's
   global MCP servers.
3. **MCP:** a hand-rolled newline-delimited JSON-RPC stdio server works under both node and bun. The tool is named
   **`mcp__ccx__whoami`**. Permission rules `mcp__ccx__whoami`, `mcp__ccx` and `mcp__ccx__*` each pre-allow it.
   Without a rule: in the default *auto* mode it ran with no prompt; in manual mode the TUI showed a prompt; in
   `-p --permission-mode manual` it was denied (`permission_denials`). Claude Code sends a `server/discover` probe
   before `initialize` (protocolVersion `2025-11-25`). An unknown-method error reply is fine.
4. **Statusline relay is byte-identical (VERIFIED).** The output went through the relay and directly with the same sha.
   The stdin carries `session_id`, `transcript_path`, `cost`, `context_window`, `rate_limits`, `prompt_cache`,
   `session_name`, `model`, `workspace` and more (§3.3). It fires on events: start or resume, each assistant
   message or tool step, terminal resize, rate-limit reset, and an idle refresh about 1 h later. It does **not** run on a
   fixed timer. `rate_limits` is missing until the first API response. `five_hour` disappears from `rate_limits` after
   its window resets.
5. **Prompt injection:**
   - Use **`load-buffer` + `paste-buffer -p` (bracketed paste), then `Enter`**.
   - Single-line prompts arrive byte-identical, including quotes, `$`, backticks, unicode and emoji.
   - Pastes of 4 or more lines, or about 1000 or more characters, show as `[Pasted text #N]` in the TUI. The prompt the
     hooks and the transcript see is wrapped: `\n\n<pasted_content id="…">\n…\n</pasted_content id="…">`.
   - Tabs in multi-line text turn into 4 spaces.
   - `send-keys -l` of 8 KB gets split into about 8 separate pastes. Don't use it for long text.
   - A leading `/` runs a slash command and a leading `!` runs a **shell command**. Neither fires `UserPromptSubmit`.
6. **Injecting while busy queues the prompt.** It is delivered *inside the running turn* (a `queued_command`
   attachment): one `Stop` covers both prompts, and `UserPromptSubmit` fires at **enqueue** time.
   **Injecting while a permission dialog is open is dangerous (VERIFIED):**
   - A bare `Enter` approves the tool (the default "1. Yes").
   - A digit key answers the dialog ("3" meant "No").
   - Letters and bracketed pastes go to a type-ahead box ("Send or clear your message to answer"). Enter then queues
     that text.
   ccx must gate injection on hook state and a `capture-pane` check (§5.3).
7. **Lazy recovery works (VERIFIED).**
   - Each recovered window runs a placeholder blocked on `tmux wait-for ccx-open-<tid>`. When signalled, it
     `exec`s `claude --resume <sid>` with the thread env.
   - 3 windows were recreated with **0 claude processes**. Each one started only when opened.
   - A window was released by an explicit `wait-for -S`, by the `session-window-changed` hook, and from a PTY client
     switching windows.
   - `wait-for -S` sent before anyone waits is latched once, so there is no lost-wakeup race.
8. **PTY bridge:**
   - Bun 1.4.4 has a built-in PTY (`Bun.spawn(..., { terminal: { cols, rows, data } })` and `Bun.Terminal`), with
     write, resize and detach all working against `tmux attach`.
   - `bun-pty` 0.6.3 works under Bun.
   - `node-pty` 1.1.0 fails under Bun (`ioctl(2) failed, EBADF`). It works under Node only after `chmod +x` on its
     prebuilt `spawn-helper`.
   - Split view works with **grouped sessions** (`new-session -t ccx -s view-X`). Each client shows its own window and
     input is routed to the right one. Set `destroy-unattached on` only **after** the client attaches.
9. **The tmux server outlives the daemon (VERIFIED).** It daemonizes with PPID 1, and `kill -9` of the process that
   started it leaves the server and its windows alive. Killing the tmux server ends every claude, with
   `SessionEnd reason:"other"`. `/exit` gives `reason:"prompt_input_exit"`. No MCP child processes were left behind.

---

## 1. Questions

1. Env propagation (`new-window -e` vs an `env` wrapper) into hooks, the statusLine command and the stdio MCP server.
2. A tiny stdio MCP server with `whoami`, called in the TUI and in `-p`. Tool naming, permission behaviour, pre-allowing.
3. Statusline relay: byte-identical output, the stdin field list, how often it fires.
4. `send-keys` prompt injection: single line, multi-line (bracketed paste), special characters, about 8 KB, injecting
   while busy, injecting while a dialog is open. A safe procedure.
5. Window lifecycle: naming, `remain-on-exit`, `respawn-pane … --resume`, exit detection, and a lazy recovery mechanism
   tested with 3 windows.
6. A PTY bridge from Bun (built-in, bun-pty, node-pty), resize, a Tauri alternative, and split view with grouped sessions.
7. Is the tmux server independent of the process that started it?

## 2. Method

### 2.1 Isolation

- Scratch: `…/scratchpad/m0/tmux-io/` with a throwaway git repo `repo/`, plus `logs/`, `inputs/` and `pty/`.
- Private tmux socket **`ccxpoc-io`**. The server was started with `env -i` and a minimal env, so no `CLAUDE*`, `ORCA*`
  or `TMUX` vars from the outer session leaked into panes (`scripts/tmux-io/start-server.sh`).
- `-p` runs from inside the outer Claude Code session were wrapped in `cleanenv.sh`, which strips `CLAUDE*` vars.
- No global config was touched. Everything was injected with `claude --settings <file>` and `--mcp-config <file>`
  (generated by `make-settings.sh`). Model: `--model haiku`, with tiny prompts.
- Only PIDs recorded in `my-claude-pids.txt` were checked or killed. Everything ended with `tmux -L ccxpoc-io kill-server`.

### 2.2 Probes

- `probe-hook.sh` is registered for SessionStart, UserPromptSubmit, Stop, Notification, SessionEnd, PreToolUse(`*`),
  PermissionRequest(`*`) and SubagentStop. Per event it logs the `CCX_*` env it sees, the payload keys and a few short
  fields. For UserPromptSubmit it also saves the exact `prompt` to `logs/prompts/` so injected bytes can be compared.
- `statusline-relay.sh` is the `statusLine` command. It copies stdin to `statusline.jsonl` (standing in for the POST)
  and pipes the same bytes to `bash ~/.claude/statusline-1b.sh`.
- `mcp-whoami.mjs`: a hand-rolled stdio MCP server that logs every message and its own env to `mcp.log`.

### 2.3 Key commands (exact)

```sh
# env via tmux -e (thread t1, default permission mode = auto)
tmux -L ccxpoc-io new-window -d -t ccx -n t1 -e CCX_THREAD_ID=t1 -e CCX_DAEMON_URL=http://127.0.0.1:0 -c $S/repo \
  "claude --model haiku --settings $S/ccx-settings.json --mcp-config $S/mcp.json"
# env via wrapper (thread t2, manual mode so the MCP permission prompt appears)
tmux -L ccxpoc-io new-window -d -t ccx -n t2 -c $S/repo \
  "env CCX_THREAD_ID=t2 CCX_DAEMON_URL=http://127.0.0.1:0 claude --model haiku --permission-mode manual --settings $S/ccx-settings.json --mcp-config $S/mcp.json"
# -p, with and without an allow rule
cleanenv.sh env CCX_THREAD_ID=p1 ... claude -p --model haiku --permission-mode manual --settings ccx-settings.json       --mcp-config mcp.json --output-format json '<prompt>'
cleanenv.sh env CCX_THREAD_ID=p2 ... claude -p --model haiku --permission-mode manual --settings ccx-settings-allow.json --mcp-config mcp.json --output-format json '<prompt>'
# injection
tmux -L ccxpoc-io load-buffer -b B file && tmux -L ccxpoc-io paste-buffer -p -d -b B -t ccx:t3 ; tmux -L ccxpoc-io send-keys -t ccx:t3 Enter
tmux -L ccxpoc-io send-keys -t ccx:t3 -l -- "$(cat file)" ; tmux -L ccxpoc-io send-keys -t ccx:t3 Enter
# lifecycle
tmux -L ccxpoc-io set-option -w -t ccx:t1 remain-on-exit on
tmux -L ccxpoc-io set-hook -g pane-died "run-shell 'echo ... #{window_name} #{pane_dead_status} >> tmux-events.log'"
tmux -L ccxpoc-io respawn-pane -t ccx:t1 "claude ... --resume <sid>"
# lazy recovery (lazy-recover.sh / lazy-window.sh)
tmux -L ccxpoc-io new-window -d -t ccx -n t2 "lazy-window.sh t2 <sid>"     # blocks in: tmux wait-for ccx-open-t2
tmux -L ccxpoc-io wait-for -S ccx-open-t2                                  # daemon opens the tab
tmux -L ccxpoc-io set-hook -g session-window-changed "run-shell '... tmux -L ccxpoc-io wait-for -S ccx-open-#{window_name}'"
tmux -L ccxpoc-io set-hook -g client-attached        "run-shell '... tmux -L ccxpoc-io wait-for -S ccx-open-#{window_name}'"
# PTY
bun pty/bridge-test.ts ccxpoc-io ccx t2 ; bun pty/libs-test.ts ccxpoc-io ccx {node-pty|bun-pty} ; bun pty/split-test.ts ccxpoc-io
```

## 3. Observations

### 3.1 Env propagation (Q1): VERIFIED for all three consumers, both launch styles

Hook log (`probe-hook.sh`). t1 used `-e` and t2 used the `env` wrapper:

```
14:02:56 ev=SessionStart CCX_THREAD_ID=t1 CCX_DAEMON_URL=http://127.0.0.1:0 ppid=37131 ... {"source":"startup"}
14:03:35 ev=SessionStart CCX_THREAD_ID=t2 CCX_DAEMON_URL=http://127.0.0.1:0 ppid=41274 ... {"source":"startup"}
```

MCP server env (`mcp.log`, first line written by each server process):

```
{"start":true,"CCX_THREAD_ID":"t1","CCX_DAEMON_URL":"http://127.0.0.1:0","CLAUDE_PROJECT_DIR":".../tmux-io/repo","ppid":37131,"runtime":"node v26.13.0"}
{"start":true,"CCX_THREAD_ID":"t2","CCX_DAEMON_URL":"http://127.0.0.1:0","CLAUDE_PROJECT_DIR":".../tmux-io/repo","ppid":41274,...}
```

The statusLine command saw the same env: `statusline.jsonl` entries carry `"thread":"t1"` and `"thread":"t2"`.
The hook's `ppid` and the MCP server's `ppid` are the claude PID, which is the tmux `pane_pid`, so they can be
correlated with `#{pane_pid}` as well.

**respawn-pane loses `-e` env.** The first form below is the lost case. The second is the fix.

```
# claude resumed via: respawn-pane -t ccx:t1 "claude ... --resume 40075592-…"   (no -e)
14:13:57 ev=SessionStart CCX_THREAD_ID=<unset> CCX_DAEMON_URL=<unset> ppid=12681 ... {"source":"resume"}
mcp.log: {"start":true,"CCX_THREAD_ID":null,"CCX_DAEMON_URL":null,...,"ppid":12681}
# plain-shell repeat (scripts/tmux-io/respawn-env.sh):
new-window -e: CCX_THREAD_ID=w1
after exit: dead=1 status=3
respawn-pane (no -e): CCX_THREAD_ID=<unset>
respawn-pane -e: CCX_THREAD_ID=w1
```

**The `-p` hook payload has fewer keys.** SessionStart in `-p` had `["cwd","hook_event_name","session_id","source","transcript_path"]`.
The TUI version also had `model` and `scratchpad_dir`. On resume, SessionStart also carries `context_tokens`,
`estimated_cache_write_usd`, `prompt_cache_likely_expired` and `seconds_since_last_response`.

**`--settings` merges with user settings.** `--debug-file` of a `-p` run shows the user's Orca hook (from
`~/.claude/settings.json`) and our probe both running for each event:

```
[DEBUG] Hooks: SessionStart:startup [if [ -z "${HOME-}" ]; then case "${OSTYPE-}" in ... ORCA_AGENT_HOOK_PORT ...
[DEBUG] Hooks: SessionStart:startup [CCX_POC_LOG=.../logs/hooks.log .../bin/probe-hook.sh] finished with status 0 (40ms)
[DEBUG] SessionEnd:other [... ORCA ...]   /   SessionEnd:other [CCX_POC_LOG=... probe-hook.sh] completed with status 0
```

Our `statusLine` replaced the user's: the relay ran, and the TUI rendered the user's statusline through it. User MCP
servers kept loading next to `--mcp-config`: each claude had 5 MCP children, 4 of them from the user's global config.
The Orca hook is a no-op here. `~/.orca/agent-hooks/claude-hook.sh` exits 0 printing `{}` when
`ORCA_AGENT_HOOK_PORT`/`TOKEN`/`PANE_KEY` are unset, which they were in our clean tmux env.

### 3.2 MCP stdio server (Q2)

Handshake as seen by the server (TUI and `-p` are the same):

```
{"in":"server/discover","id":"server-discover-probe-1"}           <- probe before initialize; we answered "method not found", harmless
{"in":"initialize","id":0,"protocolVersion":"2025-11-25"}
{"in":"notifications/initialized","id":null}
{"in":"tools/list","id":1}
{"in":"tools/call","id":2,"params":{"name":"whoami","arguments":{},"_meta":{"claudecode/toolUseId":"toolu_01MG…","progressToken":2}}}
```

- **Naming:** `PreToolUse tool_name = "mcp__ccx__whoami"`. The hook payload also gets `mcp_server: {"name":"ccx","source":"dynamic"}`
  (`dynamic` = from `--mcp-config`).
- `tools/call` `_meta["claudecode/toolUseId"]` is the transcript's `tool_use` id. A ccx MCP tool can use it to join its
  call to the transcript.
- The model first called `ToolSearch` (MCP tools are deferred), then `mcp__ccx__whoami`.
- **TUI, default (auto) mode, t1:** no prompt. Output: `⏺ CCX_THREAD_ID=t1 CCX_DAEMON_URL=http://127.0.0.1:0`.
- **TUI, manual mode, t2:** `PermissionRequest` and then a `Notification permission_prompt` fired, and the TUI showed:
  ```
   Tool use
   ccx — Whoami Tool: (MCP)
   Do you want to proceed?
   ❯ 1. Yes
     2. Yes, and don't ask again for ccx — Whoami commands in /…/tmux-io/repo
     3. No
  ```
- **`-p`, manual mode:**
  ```
  no rule:                    {"result":"Claude requested permissions to use mcp__ccx__whoami, but you haven't granted it yet.","permission_denials":[{"tool_name":"mcp__ccx__whoami",...}]}
  allow ["mcp__ccx__whoami"]: {"result":"CCX_THREAD_ID=p2 CCX_DAEMON_URL=http://127.0.0.1:0","permission_denials":[]}
  allow ["mcp__ccx"]:         {"result":"CCX_THREAD_ID=p3 CCX_DAEMON_URL=<unset>","denials":0}
  allow ["mcp__ccx__*"]:      {"result":"CCX_THREAD_ID=p3 CCX_DAEMON_URL=<unset>","denials":0}
  ```
  The p3 runs set only `CCX_THREAD_ID`, so `<unset>` for the URL is expected and shows that the env is passed through
  exactly as set.
- Self-test: the server answered `initialize` and `tools/call` under both `node v26.13.0` and `bun 1.4.4`.
- Cost: each interactive claude here was about 215–228 MB RSS, and its MCP children (mostly the user's global servers)
  added about 150–300 MB. This is one more reason for lazy recovery.

### 3.3 Statusline relay (Q3)

Byte-identity, comparing the same stdin sent directly and through the relay, 3 runs:

```
direct=21ed8ad56845 relay=21ed8ad56845   (x3)
... both end:  r e s e t   i n   3 d 2 0 h 033 [ 0 m \n
```

Live comparison: t3 used the user's statusline without the relay and t1 used the relay. Both rendered the same 4-line
block (`● Haiku 5.5 repo · $… / context / 5h limit / 7d limit`). t3 showed only 2 lines at first because
`rate_limits` is missing before the first API response. This is the same with and without the relay.

**Stdin keys** (all paths seen; values omitted. A synthetic sample is in `fixtures/poc/statusline-stdin.json`):

```
session_id, transcript_path, cwd, scratchpad_dir, prompt_id, session_name, version,
effort.level, model.{id,display_name}, workspace.{current_dir,project_dir,added_dirs[]}, output_style.name,
cost.{total_cost_usd,total_duration_ms,total_api_duration_ms,total_lines_added,total_lines_removed},
context_window.{total_input_tokens,total_output_tokens,context_window_size,used_percentage,remaining_percentage,
                current_usage.{input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens}},
exceeds_200k_tokens, fast_mode, thinking.enabled,
prompt_cache.{warm,caching_observed,ttl,expires_at,requests,misses,expected_rebuilds,hit_ratio,cache_write_tokens,
              miss_recache_tokens,last_miss_at,last_miss_cause,miss_causes,recache_tokens_if_cold},
rate_limits.{five_hour,seven_day}.{used_percentage,resets_at}
```

Some keys are optional. Key sets seen across 14 early calls:

```
 9 × 18 keys (all)     2 × no prompt_cache     2 × no prompt_cache/prompt_id/session_name     1 × also no rate_limits
```

- At startup `context_window.used_percentage` and `current_usage` are `null`.
- `session_name` is the auto-generated title, e.g. `"ccx MCP whoami tool"`, and is `null` before the first prompt.
  This is a cheap source for a thread title.
- After the 5-hour window reset, `rate_limits` held only `seven_day`.
- There is **no `permission_mode`** in the stdin.

When it fired (from `statusline.jsonl` timestamps, UTC):

```
t1 startup 07:02:56 · one prompt with ToolSearch+MCP call: 07:03:12, :13, :14, :14, :15   (≈1 per assistant message/tool step)
t2 while a permission prompt sat open: 07:04:00, 07:04:19, 07:04:33 (irregular)
PTY clients attaching/resizing windows: 07:15:11 t3, 07:15:12 t2, 07:15:42 t2, 07:16:26 t2, 07:16:27 t3  (match tmux-events.log attach/resize times)
idle, no input: t3 08:09:39, t1 08:14:25, t2 08:17:38  (53–61 min after last activity)
5h rate-limit reset (resets_at = 16:00 local): all 3 sessions at 09:00:01
```

- No fixed-interval timer fired while idle. The docs describe `refreshInterval` for that; it was not set in this test.
- The idle refresh about 1 h later matches the documented "prompt cache `expires_at`" trigger. The cause is
  **UNVERIFIED**.
- The 3 relays fired in the same second at the rate-limit reset, and their background `>>` appends **interleaved**.
  Lines 35–36 of `statusline.jsonl` are corrupt JSON (`jq: parse error: Invalid literal at line 35`). The real relay
  must send each payload as one atomic HTTP POST (or one `write` of at most PIPE_BUF bytes), not a shell append.

### 3.4 Prompt injection (Q4)

All checks compare the input file to the `prompt` that `UserPromptSubmit` received (`inject-test.sh`):

| Case | Method | Result |
|---|---|---|
| 1 line: `Reply with only OK. single "dq" 'sq' $HOME \`bt\` $(id) héllo 日本語 🚀` | `send-keys -l` | **byte-identical** |
| same | `paste-buffer -p` | **byte-identical** |
| 2 lines | paste | identical (`Reply with only OK.$` / `second line`) |
| 2 lines via `send-keys -l` + `C-j` + `-l` | literal | identical (C-j = newline in the input box) |
| 3 lines | paste | identical, not wrapped |
| 4 lines | paste | **wrapped**: `\n\n<pasted_content id="ee1c">\n…\n</pasted_content id="ee1c">` |
| 2 lines, 2nd starts with TAB | paste | TAB became **4 spaces** |
| 4-line mixed (quotes, `$`, backticks, `\`, unicode, TAB) | paste | wrapped; content intact except TAB→4 spaces |
| 8206 B single line | paste | prompt 8264 B = 1 wrapper around the exact input (`joined==src: True`); hook 0.64 s after inject |
| 8206 B single line | `send-keys -l` | prompt 8670 B, **8 separate `<pasted_content>` chunks** (~930 B each) plus stray newlines; not reconstructable |
| `/zz-not-a-command reply…` | both | **no UserPromptSubmit**; TUI: `∷ Unknown command: /zz-not-a-command` |
| `!echo ccx-bang-…` | both | **no UserPromptSubmit**; the shell command **ran**: `⎿ ccx-bang-literal` |
| ` /zz-lead-space …` (leading space) | literal | sent as a normal prompt; leading space kept |

TUI paste placeholder threshold (single line of `a`s via `paste-buffer -p`): 200, 500 and 800 characters showed
inline. 1000, 1500, 2000 and 4000 showed `[Pasted text #N]`. The transcript `user` message stores the same wrapped
text as the hook.

**Injecting while busy (t3):** we ran `Use the Bash tool to run exactly: sleep 12 …` and injected `Reply with only QUEUED2` 3 s later:

```
❯ Reply with only QUEUED2
  ⎿  Queued · ctrl+x ctrl+s to send now
❯ Press up to edit queued messages
hooks: 14:12:16 UserPromptSubmit · 14:12:18 PreToolUse(Bash) · 14:12:19 UserPromptSubmit (QUEUED2) · 14:12:32 Stop   <- ONE Stop
jsonl: attachment "queued_command" @07:12:19.894Z · queue-operation "remove" @07:12:30.843Z
TUI end: ⏺ QUEUED2  ✻ Cogitated for 15s · done
```

So `UserPromptSubmit` marks *enqueue*, not turn start. A queued prompt is handled inside the current turn.

**Injecting while a permission dialog is open (t2 and d1, manual mode):**

```
# typed letters (send-keys -l 'say hi') while the dialog was showing:
  Send or clear your message to answer · ctrl+s to stash
❯ say hi                                  <- went to a type-ahead box, dialog still open
# Enter -> UserPromptSubmit fired ("say hi"), shown as "⎿ Queued"; the dialog stayed open
# after clearing the box the dialog regained focus ("You can answer in a moment" -> "tab to amend … esc to cancel")
# then send-keys -l '3':
  Did not run 1 call  ⎿ ccx - whoami (MCP)  ⎿ Interrupted · What should Claude do instead?   <- '3' answered "No"
# re-run (d1): paste-buffer -p '1 hello from paste' while the dialog was open -> type-ahead box, NOT an answer:
❯ 1 hello from paste        (dialog still open, "Send or clear your message to answer")
# then C-u twice, dialog focused again, then a bare Enter:
tools/call before=4 after=5 ;  ⏺ CCX_THREAD_ID=d1 CCX_DAEMON_URL=http://127.0.0.1:0      <- Enter APPROVED the tool
```

Other details:

- An empty input box can show a dimmed suggestion (`❯ try whoami again`). `Enter` on it did **not** submit it
  (UserPromptSubmit count stayed at 2).
- TUI state markers seen in `capture-pane`:
  - idle: `✻ <verb> for Ns · done`, then an empty `❯` line
  - busy: `esc to interrupt` in the footer
  - permission dialog: `Do you want to proceed?` and `tab to amend · … · esc to cancel`
  - dialog with type-ahead text: `Send or clear your message to answer`
  - trust dialog: `Yes, I trust this folder` (`Quick safety check`)
- 2.1.346 prints `tmux focus-events off · add 'set -g focus-events on' …` in the TUI. ccx's tmux config should set
  `focus-events on`.
- **Before the folder-trust dialog is accepted, nothing runs:** no hooks, no statusline, no MCP server. Our logs had no
  lines until `Down`, `Enter` selected "Yes, I trust this folder".

### 3.5 Window lifecycle and lazy recovery (Q5)

```
# /exit in t1 with remain-on-exit on + pane-died hook
dead=1 status=0 pid=37131 cmd=claude
14:13:48 pane-died window=t1 pane=%1 status=0
Resume this session with:
claude --resume 40075592-31d1-4e8f-b2e8-fb7fae611018
Pane is dead (status 0, Sun Dec 13 14:13:48 2026)
14:13:48 ev=SessionEnd CCX_THREAD_ID=t1 ...                (reason: "prompt_input_exit", from the second run)
# respawn-pane on the dead pane -> claude resumes the same session
dead=0 pid=12681 ; SessionStart "session_id":"40075592" "source":"resume"   (but CCX env lost, see 3.1)
# respawn-pane on a live pane without -k
respawn pane failed: pane ccx:0.0 still active
```

Exit detection is available three ways:

- `pane-died` hook, with `#{pane_dead_status}`
- `#{pane_dead}` in `list-panes`
- `SessionEnd` hook, with `reason`: `prompt_input_exit` for `/exit`, `other` for tmux kill-server and the end of `-p`

**Lazy recovery, 3 windows.** Steps: kill-server, which killed all 3 claudes and left no MCP orphans. Then a new
server, with `remain-on-exit on` and 3 windows each running `lazy-window.sh <tid> <sid>`:

```
0:home pane_pid=15511 cmd=zsh
1:t1 pane_pid=15518 cmd=bash
2:t2 pane_pid=15522 cmd=bash
3:t3 pane_pid=15528 cmd=bash
count claude descendants: 0
(capture t2) ccx · thread t2 · session 7fff5fe7-…  /  waiting for tab to open…

== explicit daemon signal for t2:  tmux wait-for -S ccx-open-t2
t2 TUI up ; windows: t1 cmd=bash · t2 cmd=2.1.346 · t3 cmd=bash ; SessionStart CCX_THREAD_ID=t2 "source":"resume"

== select-window t3 with NO client attached (session-window-changed hook)
14:14:48 hook session-window-changed session=ccx window=t3
14:14:48 lazy-start t3

== PTY client in grouped view session A switches to t1
14:16:29 hook session-window-changed session=ccx-view-A window=t1
14:16:29 lazy-start t1 ; SessionStart CCX_THREAD_ID=t1 "session_id":"40075592" "source":"resume"
```

`wait-for` semantics (`wait-for-semantics.sh`):

```
first wait after pre-signal took 0s
TIMEOUT after 3 s / second wait took 3s
```

A signal sent before the waiter exists is not lost, and it is consumed once.

Each claude started by the placeholder had the correct `CCX_THREAD_ID`, both in hooks and in the MCP server
(`mcp.log` `start` lines for t1/t2/t3 with `ppid` = the pane pid). This is because the placeholder `exec`s with an
explicit `env`.

### 3.6 PTY bridge and split view (Q6)

`Bun.Terminal` exists in 1.4.4 (prototype: `close, closed, …, resize, setRawMode, unref, write`).
`pty/bridge-test.ts` uses `Bun.spawn(["tmux","-L",sock,"attach-session","-t","ccx"], { terminal: { cols:120, rows:40, data(t,d){…} } })`:

```
attached; bytes received: 23046 | has 'Haiku': true | has alt-screen/ESC: true
clients: /dev/ttys030 ccx 120x40 termname=xterm-256color rgb=bpaste,ccolour,clipboard,cstyle,focus,RGB,title
capture shows typed text: true                      (proc.terminal.write("hello-from-pty"))
after resize clients: 100x30 window: 100x29         (proc.terminal.resize(100,30); 1 row = tmux status line)
attach process exit after C-b d: 0 | server still up: 1 sessions
```

Libraries (`pty/libs-test.ts`, `pty/nodepty-node.mjs`):

```
bun-pty: bytes=17127 clientSizeAfterResize=80x24                          (OK under Bun)
node-pty: FAILED posix_spawnp failed.                                      (under Bun, prebuilt spawn-helper lacks +x)
node+node-pty: Error: posix_spawnp failed.  -> after chmod +x prebuilds/*/spawn-helper:  node+node-pty bytes 16347 (OK under Node)
node-pty: FAILED ioctl(2) failed, EBADF                                    (under Bun, even after chmod)
```

Split view with grouped sessions (`pty/split-test.ts`). The first try set `destroy-unattached on` before attaching.
tmux destroyed the view sessions at once and no clients appeared:

```
clients:
(none) ; sessions: ccx group=ccx attached=0
```

The second try set `destroy-unattached on` after attaching:

```
clients:
  ccx-view-A -> window=t2 size=110x35
  ccx-view-B -> window=t3 size=90x30
sessions:
  ccx group=ccx attached=0 cur=t2
  ccx-view-A group=ccx attached=1 cur=t2
  ccx-view-B group=ccx attached=1 cur=t3
t2 has A:true B:false | t3 has A:false B:true          <- input routed per client
window sizes: home=200x50 t1=200x50 t2=110x34 t3=90x29  <- each window follows its viewer
after A switched to t1: t1:2.1.346 ...                  <- lazy start triggered from the view session
sessions after detach: ccx                              <- view sessions cleaned up
```

Tauri/Rust alternative: `portable-pty` (from wezterm) spawning `tmux attach` in the Tauri backend. **UNVERIFIED**, not
tested here.

### 3.7 tmux server persistence (Q7)

```
$ bun srv-parent.ts ccxpoc-io &      # simulated daemon starts the server
daemon pid=49900 tmux server pid=49939 rc=0
  PID  PPID COMMAND
49939     1 tmux -L ccxpoc-io new-session -d -s ccx -n home sleep 600
$ kill -9 49900
daemon gone
ccx: 1 windows (created Sun Dec 13 16:04:31 2026)     <- server and window alive, PPID still 1
```

The first run showed the same: the server started from a one-shot shell had `PPID 1` (`15510 1 tmux -L ccxpoc-io new-session …`),
and its claude panes were its direct children. `tmux kill-server` ended all claudes (`SessionEnd reason:"other"`,
then `gone 52804 / gone 56318`), and `pgrep -fl mcp-whoami.mjs` found nothing left.

## 4. Conclusions

| Q | Answer | Status |
|---|---|---|
| 1 | Env from `new-window -e` or an `env` wrapper reaches hooks, statusLine and stdio MCP. `respawn-pane` without `-e` drops it. `--settings` merges hooks and replaces `statusLine`. `--mcp-config` adds to the user's MCP servers. | VERIFIED |
| 2 | Hand-rolled JSON-RPC stdio server is enough. Name `mcp__<server>__<tool>`. Allow rules `mcp__ccx`, `mcp__ccx__*` and the exact name all work. Auto mode needs no rule; manual mode prompts; `-p` without a rule denies. | VERIFIED |
| 3 | Relay output is byte-identical. Full field list above. Fires on events, not a timer. Has session_id, transcript_path, cost, context_window, rate_limits (optional). | VERIFIED (idle-refresh cause UNVERIFIED) |
| 4 | Bracketed paste + Enter is the robust method. Wrapping and TAB→spaces are TUI behaviour. `/` and `!` prefixes are not prompts. Busy means queued mid-turn. Dialog open means keystrokes can answer it. | VERIFIED |
| 5 | `remain-on-exit` + `pane-died` + `SessionEnd.reason` detect exit. A placeholder on `wait-for` gives lazy resume with 0 processes until opened. | VERIFIED |
| 6 | Bun built-in PTY works: read, write, resize, detach. bun-pty works. node-pty only under Node. Grouped sessions give independent split views. | VERIFIED (portable-pty UNVERIFIED) |
| 7 | The tmux server is independent of its launcher and survives the daemon's death. | VERIFIED |

## 5. Recommended design for ccx

### 5.1 Launching a thread window

- Always launch with an explicit env wrapper in the command string, not only `-e`:
  `tmux new-window -d -t ccx -n <tid> -c <worktree> "exec env CCX_THREAD_ID=<tid> CCX_DAEMON_URL=<url> claude …"`.
  This survives `respawn-pane`, which `-e` alone does not, and it is the same string the lazy placeholder uses.
- Use a stable window name (`<tid>`). Also store `#{window_id}` and `#{pane_id}` in SQLite and target panes by `%id`,
  since names can be renamed by the user.
- Server options: `remain-on-exit on` (keeps "Resume this session with: claude --resume …" visible and allows
  `respawn-pane`), `focus-events on`, a `pane-died` hook that POSTs the window and exit status to the daemon, and a
  history limit big enough for scrollback.
- Use `SessionStart` (with `CCX_THREAD_ID` in the hook env) as the authoritative session to thread link. Use
  `SessionEnd.reason` and `pane-died` for the "claude exited" state.
- Folder trust: the first `claude` in a new worktree path blocks on the trust dialog, and no hooks fire. The daemon
  should detect `trust this folder` in `capture-pane` after launch and surface it to the app. Option to evaluate:
  answering it on behalf of the user for worktrees ccx itself created (**UNVERIFIED** whether trust can be inherited
  from the main repo).

### 5.2 MCP server

- A hand-rolled stdio JSON-RPC server is fine (no SDK needed). Reply to unknown methods (`server/discover`) with
  `-32601`.
- Register it with `--mcp-config` per launch, or once in user config with `ccx install`. Either way it gets the
  thread env from the claude process.
- Add `permissions.allow: ["mcp__ccx"]` (via `ccx install` into user settings, or `--settings`) so `rename_thread` and
  friends never prompt, even in manual mode.
- Use `_meta["claudecode/toolUseId"]` to join MCP calls to transcript entries.

### 5.3 Prompt injection procedure (daemon `POST /v1/threads/:id/prompt`)

1. **Gate on daemon state.** Only inject when the thread's hook status is `idle`: the last event was `Stop`, or a
   `Notification idle_prompt` came after the last `UserPromptSubmit`, and there is no open `PermissionRequest` or
   `Notification permission_prompt`. If busy, either refuse or knowingly queue. Queued prompts are delivered mid-turn
   and produce no extra `Stop`.
2. **Gate on screen.** `capture-pane -p` must not contain `Do you want to proceed?`, `tab to amend`, `esc to cancel`,
   `Send or clear your message to answer` or `trust this folder`. The last `❯` line must be empty, ignoring the dimmed
   suggestion.
3. **Inject as bracketed paste:** `load-buffer -b ccx-<uuid> <file>` then `paste-buffer -p -d -b ccx-<uuid> -t <pane>`.
   Never use `send-keys -l` for user text. Digits and Enter typed as keys can answer dialogs, and long text gets split.
4. **Re-check the screen, then send `Enter`.** A dialog that opened between steps 3 and 4 would otherwise be approved by
   Enter (VERIFIED). If one appeared, leave the text in the type-ahead box and report "pending".
5. **Confirm delivery** with the next `UserPromptSubmit` for that session. For multi-line or long prompts, match it after
   stripping the `<pasted_content id="…">` wrapper and normalizing TAB to 4 spaces.
6. **Leading `/` or `!`:** these run slash commands or shell commands and never reach the model. The app should either
   expose them deliberately ("send as command") or prefix a space to force a normal prompt. A leading space was kept and
   sent as a prompt; whether a space before `!` also disables bash mode is UNVERIFIED.

`docs/poc/scripts/tmux-io/safe-inject.sh` implements steps 2 to 4 for the PoC.

### 5.4 Statusline relay

- `ccx install` sets `statusLine.command` to `ccx-statusline-relay <original command>`. The relay reads stdin once,
  fires a non-blocking POST (`curl --max-time 0.5 … &` or similar, one request per payload), then `exec`s the original
  command with the same bytes. Output is unchanged.
- The daemon must treat every field as optional (`rate_limits`, `prompt_cache`, `session_name`,
  `context_window.used_percentage` can be missing or null). It must key by `session_id`, map to a thread via
  `CCX_THREAD_ID`, and keep the last known `rate_limits` because the TUI drops `five_hour` after a reset.
- Do not rely on the statusline as a heartbeat (it is event-driven). For live idle status use hooks. If periodic data
  is needed, `refreshInterval` exists (docs; not tested here).

### 5.5 Lazy recovery (SPEC §4.6)

On daemon start, reconcile:

1. If `tmux -L ccx has-session -t ccx` fails, create the server and session.
2. For each open thread with no window, create a window running the placeholder
   `ccx-lazy <tid> <activeSessionId>`. It prints a dim "waiting for tab to open" line, blocks in
   `tmux wait-for ccx-open-<tid>`, then `exec env CCX_THREAD_ID=… CCX_DAEMON_URL=… claude --resume <sid>` in the
   worktree.
3. Pinned threads get `wait-for -S` right away.
4. The daemon sends `wait-for -S ccx-open-<tid>` when the app opens the tab. The signal is latched, so sending it before
   the placeholder starts waiting is safe. Signal only once per placeholder: a second, unconsumed latch would release
   the next placeholder for that tid.
5. As a safety net for users who `tmux attach` directly, use tmux hooks `session-window-changed` and `client-attached`
   with `run-shell 'tmux wait-for -S ccx-open-#{window_name}'`. Note that `session-window-changed` also fires on a plain
   `select-window` with no client, so the daemon itself must not `select-window` lazy windows unless it means to open
   them.

### 5.6 Desktop PTY bridge and split view

- The daemon (Bun) uses the built-in `Bun.spawn({ terminal })` to run `tmux -L ccx attach-session -t <view-session>`
  with `TMUX=""` and `TERM=xterm-256color`. Bytes go to xterm.js over the WS, and resize goes to
  `proc.terminal.resize`. No native addon is needed. `bun-pty` is the fallback; avoid `node-pty` under Bun.
- One **grouped view session per terminal pane**:
  `new-session -d -t ccx -s ccx-view-<clientId>`, `select-window -t ccx-view-<clientId>:<tid>`, attach, **then**
  `set-option -t ccx-view-<clientId> destroy-unattached on`.
- Switch tabs inside a pane with `select-window -t ccx-view-<clientId>:<tid>`. This also fires the lazy hook.
- Two panes showing the *same* window at different sizes is governed by tmux `window-size` (UNVERIFIED for ccx; test in
  M3).
- Tauri `portable-pty` stays an alternative if the bridge has to move out of the daemon (UNVERIFIED).

## 6. Open issues

- Why the idle statusline refresh came about 1 h after the last activity (likely prompt-cache expiry). UNVERIFIED.
- Whether a leading space before `!` stops bash mode, as it does for `/`. Not tested.
- Folder trust for new worktrees: can ccx avoid the dialog without editing `~/.claude.json`? Not tested.
- Two clients viewing the same window with different sizes (`window-size latest/smallest/largest`). Not tested.
- `portable-pty` / Tauri bridge. Not tested.
- The user's global MCP servers cost about 150–300 MB per claude. ccx could offer `--strict-mcp-config` per thread, but
  that changes the "real TUI" experience. This is a decision, not tested.
- `SubagentStop` fired with `agent_type:""` after ordinary prompts with no Agent tool use (seen 7× in t3). These look
  like internal helper agents. The ccx Agent-row logic must ignore them; this overlaps with the subagents PoC.

## 7. Cleanup and leftovers

- tmux server `ccxpoc-io` killed. Every PID in `my-claude-pids.txt` is gone, and no `mcp-whoami.mjs` processes remain.
- No worktrees were created. The scratch dir stays in the session scratchpad.
- Session transcripts created by these experiments (safe to delete):
  `~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-tmux-io-repo/` →
  `04ceb005-2e52-4c88-9a51-93bd552247ec.jsonl`, `23de514a-4ebd-43c3-b6eb-0054fa79f780.jsonl`,
  `3364437b-0190-475f-b782-c9be772b0901.jsonl`, `40075592-31d1-4e8f-b2e8-fb7fae611018.jsonl`,
  `51a488f8-9ebe-4c3d-889f-f63b89ff3f82.jsonl`, `77d4c039-679f-4034-af57-7687b3f0357b.jsonl`,
  `7fff5fe7-20eb-451c-a693-69822993506b.jsonl`, `c39b2773-6512-4c3f-9bcc-514a970d0ae2.jsonl`,
  `d6607964-b246-4423-873d-d92efb2d4cb6.jsonl` (and the `memory/` dir in that project folder).

## 8. Scripts (`docs/poc/scripts/tmux-io/`)

All scripts read `CCX_POC_DIR` (scratch dir, default `$PWD`) and `CCX_POC_SOCK` (default `ccxpoc-io`).

| Script | Purpose |
|---|---|
| `common.sh` | shared vars and `tmx` / `nap` helpers |
| `start-server.sh` | private tmux server with a clean env, `focus-events on`, throwaway repo |
| `make-settings.sh` | generates `ccx-settings*.json` (hooks + statusLine relay, allow-rule variant) and `mcp.json` |
| `probe-hook.sh` | hook logger (env + payload keys + saved prompts) |
| `statusline-relay.sh` | tee-style statusline wrapper |
| `mcp-whoami.mjs` | hand-rolled stdio MCP server (node/bun) |
| `launch-thread.sh` | open a thread window with `-e` or `env` wrapper, accept trust dialog |
| `inject.sh`, `inject-test.sh` | paste/literal injection, and comparison against the `UserPromptSubmit` prompt |
| `safe-inject.sh` | recommended gated injection procedure (§5.3) |
| `lazy-window.sh`, `lazy-recover.sh`, `wait-for-semantics.sh` | lazy recovery mechanism and its test |
| `respawn-env.sh` | `remain-on-exit` / `respawn-pane` env test (no claude needed) |
| `srv-parent.ts` | tmux server survives `kill -9` of its launcher |
| `pty/bridge-test.ts`, `pty/libs-test.ts`, `pty/nodepty-node.mjs`, `pty/split-test.ts` | PTY bridge (Bun built-in, bun-pty, node-pty) and grouped-session split view |
| `cleanenv.sh`, `to.pl`, `waitfor.sh` | strip outer `CLAUDE*` env, hard timeout, poll `capture-pane` |
