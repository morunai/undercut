# M0 PoC: permission hook (name, payload, blocking allow/deny, fallback to the TUI prompt)

- Claude Code **2.1.346** (`~/.local/bin/claude`), tmux 3.6a, macOS. Date of run: 2026-12-13.
- Covers: SPEC §4.2 "permission hook" row, §9 M0 bullet 3, M6 ("falls back to TUI prompt if phone doesn't answer").
- Everything marked **VERIFIED** was observed in an experiment below. Anything else is marked **UNVERIFIED**.
- Reusable scripts: `docs/poc/scripts/permissions/`. Synthetic payload fixtures: `fixtures/poc/`.

## TL;DR

1. The hook is **`PermissionRequest`**. It fires only for tool calls that would show a permission prompt, never for
   auto-allowed ones (`ls` fired `PreToolUse` but not `PermissionRequest`). Its payload has no `tool_use_id`.
2. It can block and decide. Working output:
   `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}` and
   `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"..."}}}`.
   `updatedInput`, `updatedPermissions` ("always allow" for the session) and `interrupt:true` also work.
3. **The TUI prompt is not held back while the hook runs.** The prompt is on screen about 1 s after the hook starts,
   while the hook is still blocking. The phone and the terminal race, and **the first answer wins**:
   - A hook decision closes the visible prompt and the tool runs (or is denied).
   - If the terminal answers **Yes** first, the tool runs and **the hook process is NOT killed**. It keeps running
     until it exits or hits its `timeout`. A late hook decision is parsed and then ignored.
   - If the terminal answers **No** or presses **Esc** first, the hook gets **SIGTERM** right away (about 0.1 s).
4. The fallback works three ways: no output, `{}`, or a non-zero exit (1 or 2) all leave the normal TUI prompt in place.
   If the hook goes past its `timeout`, Claude Code sends **SIGTERM** exactly at the limit, logs "cancelled", and the
   prompt stays usable. Nothing appears in the TUI. A long `timeout` is honoured: with `timeout: 700` a hook blocked
   for 650 s and was not killed. After a no-decision return the prompt just keeps waiting (seen for 1 h 48 min).
   Recommended hook `timeout`: **600 s** (§5.1).
5. Multiple `PermissionRequest` hooks run in parallel. **The first decision wins.** Empty or `{}` outputs (Orca's
   no-op hook, the `warp` plugin hook) do not interfere.
6. `PreToolUse` with `permissionDecision` also works, but it fires for *every* tool call. It also blocks the turn
   *before* any prompt is shown (spinner "running PreToolUse hooks…"), so the user at the terminal cannot answer
   during the wait. **ccx should use `PermissionRequest`.**
7. In `-p` mode `PermissionRequest` fires and blocks the same way. An allow runs the tool. No decision means the call
   is auto-denied (it shows up in `permission_denials`).
8. **Important environment finding:** in 2.1.346 interactive sessions **start in *auto* mode by default**
   (`⏵⏵ auto mode on`), even though the user's settings set no `defaultMode`. In auto mode a classifier approves most
   calls, so `PermissionRequest` fires much less often. All tests below used `--permission-mode default`
   (shown as "manual mode").

---

## 1. Questions

1. Hook event name and full stdin JSON for a Bash `touch x.txt` that needs permission. Notification payloads for the
   permission prompt and for idle input.
2. Simulated daemon hook (log stdin, wait for a decision file, print the decision):
   (a) allow, (b) deny with a message, (c) no decision leads to the TUI prompt, (d) hook passes its `timeout`.
   Also: the exact output schema, `updatedInput`, `updatedPermissions`.
3. While the hook blocks, is the TUI prompt already visible (a race), or does the TUI wait for the hook?
4. `PreToolUse` `permissionDecision` as an alternative. Which one should ccx use?
5. How hooks combine when the user's global Orca `PermissionRequest` hook is also registered.
6. Behaviour in `-p`.
7. Maximum practical timeout, and a recommended value for "phone didn't answer, fall back to the TUI".

## 2. Method

### 2.1 Isolation and safety

- Everything ran in the scratch dir `…/scratchpad/m0/permissions/` (a throwaway git repo `repo/` plus run dirs
  `runs/<exp>/`), on the **private tmux socket `ccxpoc-pm`**.
- No global config was edited. Hooks were injected per run with `claude --settings <run>/settings.json`.
- `claude` was started in tmux with a **clean env** (`env -i HOME USER PATH TERM LANG …`). This keeps the parent
  session's `CLAUDECODE` / `CLAUDE_CODE_*` vars out, and no `ORCA_*` vars were present, so Orca's hook stays a no-op.
- `--model haiku` and one-line prompts throughout. From e4 on, `--strict-mcp-config` was added to cut per-turn
  context. It does not affect hooks.
- User settings check (read-only): `~/.claude/settings.json` has **no `permissions` key / no `defaultMode`**. There is
  no managed-settings dir under `/Library/Application Support/ClaudeCode/`. `skipDangerousModePermissionPrompt: true`
  only matters for bypass mode, which was never used.

### 2.2 Scripts (`docs/poc/scripts/permissions/`)

| Script | Purpose |
|---|---|
| `perm-hook.sh` | Simulated ccx hook. Logs stdin to `req-*.json`, polls for `decision.json` for `$CCXPOC_WAIT` s, prints it and exits 0. Otherwise exits 0 with empty stdout. Logs START / DECIDED / NO-DECISION / SIGTERM to `perm.log`. |
| `pretool-hook.sh` | The same logic for `PreToolUse` (Bash only). |
| `scripted-hook.sh` | A second "foreign" hook. Behaviour is read per call from `hookB.json` (`sleep`, `stdout`, `stderr`, `exit`). A missing file means a silent no-op. |
| `log-hook.sh` | Appends `{ts,payload}` to `events.jsonl` for Notification, PreToolUse, PostToolUse(Failure), PermissionDenied, Stop, SessionStart, UserPromptSubmit. |
| `mksettings.sh` / `mksettings-multi.sh` | Build the `--settings` JSON (mechanism `permreq` or `pretool`, hook `timeout`, script wait). The multi variant adds hook B. |
| `drive.sh` | Private-socket tmux driver: `start`, `cap`, `keys`, `type`, `waitfor`, `kill`. |
| `snap.sh` | Captures the pane once per second with a timestamp. |
| `exp-decide.sh` / `case.sh` | Send a prompt, wait for the hook's START, wait N s, drop a decision file, and record snapshots. |
| `headless.sh` | The same flow with `claude -p --output-format json`. |

### 2.3 Typical commands

```sh
S=docs/poc/scripts/permissions; B=<scratch>/m0/permissions
$S/mksettings.sh $B/runs/e1 permreq 600 15 > $B/runs/e1/settings.json
$S/drive.sh start e1 $B/repo --model haiku --permission-mode default \
    --settings $B/runs/e1/settings.json --debug-file $B/runs/e1/debug.log
# trust dialog defaults to "No, exit":
$S/drive.sh keys e1 Down; $S/drive.sh keys e1 Enter
# (c)/(3): no decision, observe the pane once per second
$S/drive.sh type e1 'Use the Bash tool to run exactly: touch x.txt  (nothing else, no explanation)'; $S/snap.sh e1 35 $B/runs/e1/snaps
# (a) allow 4 s after the hook starts
$S/exp-decide.sh e1 $B/runs/e1 'Use the Bash tool to run exactly: touch a.txt  (nothing else)' 4 \
  '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}' 14 allow
# (d) hook timeout 5 s, script waits 30 s
$S/mksettings.sh $B/runs/e2 permreq 5 30 > $B/runs/e2/settings.json
# multi-hook precedence
$S/mksettings-multi.sh $B/runs/e4 600 20 > $B/runs/e4/settings.json
$S/case.sh e4 $B/runs/e4 T6 '…mkdir -p z6…' '{"stdout":"{\"hookSpecificOutput\":{\"hookEventName\":\"PermissionRequest\",\"decision\":{\"behavior\":\"allow\"}}}"}' 3 '<deny json>' 8
# PreToolUse alternative
$S/mksettings.sh $B/runs/e5 pretool 600 6 > $B/runs/e5/settings.json
# headless
CCXPOC_REPO=$B/repo $S/headless.sh $B/runs/h1 '<allow json>' 'Use the Bash tool twice …ls… then …touch q.txt…'
CCXPOC_WAIT=3 CCXPOC_REPO=$B/repo $S/headless.sh $B/runs/h2 none '…touch r.txt…'
```

Runs: e0 (accidental auto mode), e1 (timeout 600, wait 15), e2 (timeout 5, wait 30), e3/e4 (two PermissionRequest
hooks), e5 (PreToolUse mechanism), e6 (timeout 700, wait 650: the long-timeout test), e7 (env inheritance),
h1/h2 (`-p`).

## 3. Observations

### 3.1 Default permission mode is *auto* (e0)

Started with no `--permission-mode`. The footer showed:

```
  ⏵⏵ auto mode on (shift+tab to cycle)
```

The docs agree (permission-modes.md): "With Claude Code v2.1.283 or later, auto mode is the built-in starting
permission mode for interactive terminal and VS Code sessions." With `--permission-mode default` the footer shows
`⏸ manual mode on`, and every payload reported `"permission_mode":"default"`. `-p` runs reported
`"permission_mode":"default"` without any flag.

### 3.2 `--settings` merges with user settings (VERIFIED)

With only `--settings <file>` (hooks only, no statusLine), the debug log showed **all of these running together**:

- the user's statusLine: `StatusLine [bash ~/.claude/statusline-1b.sh] completed with status 0`
- the user's Orca hooks: `Hooks: PermissionRequest:Bash [if [ -z "${HOME-}" ]; then … claude-hook.sh …]` then `success:\n{}`
- the user's plugin hooks: `PermissionRequest:Bash [/…/plugins/cache/claude-code-warp/warp/2.1.0/scripts/on-permission-request.sh] (plugin warp@claude-code-warp) finished with status 0`
- the injected ccx test hooks.

So `--settings` adds to user, project and plugin settings and does not replace them. One unrelated note: a user plugin
registers a *prompt*-type SessionStart hook, which fails on every start with
`SessionStart:startup hook failed … prompt-type hooks are not supported for SessionStart events`. This was there
before the PoC and is not caused by it.

### 3.3 PermissionRequest payload (Q1, VERIFIED)

The stdin of `perm-hook.sh` for `touch x.txt` (user paths shortened). A synthetic copy is in
`fixtures/poc/permission-request.bash.json`.

```json
{
  "session_id": "a1d1eca7-…",
  "transcript_path": "~/.claude/projects/-private-tmp-…-permissions-repo/a1d1eca7-….jsonl",
  "cwd": "…/m0/permissions/repo",
  "scratchpad_dir": "…/scratchpad",
  "prompt_id": "da25ab15-…",
  "permission_mode": "default",
  "effort": { "level": "medium" },
  "model": "claude-haiku-5-5",
  "context_window": { "context_window_size": 1000000 },
  "hook_event_name": "PermissionRequest",
  "tool_name": "Bash",
  "tool_input": { "command": "touch x.txt", "description": "Create empty file x.txt" },
  "permission_suggestions": [
    { "type": "addDirectories", "directories": ["…/repo"], "destination": "session" },
    { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
  ]
}
```

- **There is no `tool_use_id`.** The `PreToolUse` that fires about 100 ms earlier carries
  `"tool_use_id":"toolu_01WRYUAW…"` with the same `tool_input`, and `PostToolUse` carries the same `tool_use_id`.
- The order in the debug log: `PreToolUse` hooks, then a mod check (`cc-plugin-privacy tool.check`), then
  `executePermissionRequestHooks called for tool: Bash`.
- In h1 (`-p`, `ls` then `touch q.txt`), events were `PreToolUse ls`, `PostToolUse ls`, `PreToolUse touch`, then
  PermissionRequest, then `PostToolUse touch`. **`ls` never reached PermissionRequest.**

### 3.4 Notification payloads (Q1, VERIFIED)

`permission_prompt` fired **6.0 s** after the prompt appeared (hook START 1797145436.877, Notification
1797145442.864). It fired while our PermissionRequest hook was **still blocking**.

```json
{"session_id":"a1d1eca7-…","transcript_path":"…","cwd":"…","scratchpad_dir":"…","prompt_id":"da25ab15-…",
 "hook_event_name":"Notification","message":"Claude needs your permission","notification_type":"permission_prompt"}
```

`idle_prompt` fired **60.0 s** after `Stop` (Stop 1797145761.118, Notification 1797145821.138):

```json
{"session_id":"c3e740fb-…","prompt_id":"9fde0b13-…","hook_event_name":"Notification",
 "message":"Claude is waiting for your input","notification_type":"idle_prompt"}
```

Neither payload includes the tool, the command or a request id. `permission_prompt` did **not** fire in cases where
the prompt was answered within 6 s (e4/T6, e5/P2), and it did not fire in `-p` (h2).

### 3.5 (c) No decision: the TUI prompt (VERIFIED, e1)

Hook: `timeout: 600`, script waits 15 s with no decision. `perm.log`:

```
1797145436.877 ccx START pid=42878 event=PermissionRequest tool=Bash
1797145451.131 ccx NO-DECISION after 15s (started 1797145436.877)
```

The pane at every 1-second snapshot from +0.9 s through +34 s (before **and** after the hook returned) looked the
same:

```
 Bash command
 Create empty file x.txt
 touch x.txt
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to …/repo from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel
```

Pressing `1` then ran the tool (`Ran 1 shell command`, and `x.txt` was created). The debug log shows both outputs
being ignored: Orca's `{}` (`"Hook PermissionRequest:Bash (PermissionRequest) success:\n{}"`) and ours
(`… perm-hook.sh] finished with status 0 (14297ms)` / `Hook output does not start with {, treating as plain text`).

Other "no decision" variants (e3, with a second hook), all VERIFIED to leave the prompt up:

- our hook printing `{}`. Debug: `Parsed initial response: {}`.
- a hook exiting **2** with stderr. Debug: `[ERROR] "Hook PermissionRequest:Bash (PermissionRequest) error: status code 2\nstderr:\nB-EXIT2-REASON"`. The prompt stayed and there was **no deny**.
- a hook exiting **1** with non-JSON stdout. Debug: `error: status code 1\nstdout:\nnot json at all\nstderr:\nB-EXIT1`. The prompt stayed.

### 3.6 (a) Allow (VERIFIED, e1)

The decision file was written 4 s after the hook started. Prompt visibility per snapshot (1 s apart):
`0 0 1 1 1 1 0 0 …`. The prompt was on screen during the block and disappeared within about 0.3 s of the decision:

```
1797145517.388 ccx START pid=59146 event=PermissionRequest tool=Bash
1797145521.505 ccx DECIDED … {"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}
```

TUI afterwards:

```
❯ Use the Bash tool to run exactly: touch a.txt  (nothing else)
  Ran 1 shell command
  ⎿  Allowed by PermissionRequest hook
```

`a.txt` was created.

### 3.7 (b) Deny with a message (VERIFIED, e1)

Decision: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"CCX-DENY-TEST: denied from phone"}}}`

```
  Did not run 1 call
  ⎿  $ touch b.txt
  ⎿  Not run · permission denied
     │ Reason: CCX-DENY-TEST: denied from phone
  ⎿  Denied by PermissionRequest hook
⏺ The Bash call to touch b.txt was denied. The denial reason, quoted verbatim, is:
  CCX-DENY-TEST: denied from phone
```

The transcript tool_result was `{"is_error":true,"content":"CCX-DENY-TEST: denied from phone"}`. Claude sees the
message, and the turn continues.

With `"interrupt": true` added (T3), the turn stopped:
`Did not run 1 call … ⎿  Interrupted · What should Claude do instead?`. No `Stop` hook fired.

### 3.8 Extra capabilities (VERIFIED, e3)

- **`updatedInput`**: `{"behavior":"allow","updatedInput":{"command":"touch g-rewritten.txt","description":"rewritten by hook"}}`.
  The file `g-rewritten.txt` was created and `g.txt` was not. Claude was not told: it replied "I ran touch g.txt…".
- **`updatedPermissions`** (the "always allow" button):
  `{"behavior":"allow","updatedPermissions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"touch:*"}],"behavior":"allow","destination":"session"}]}`.
  The next `touch i.txt` ran with **no PermissionRequest at all** (nothing new in `perm.log`). `repo/.claude/` was not
  created, so a `session` destination is in memory only. A later `touch j.txt` / `touch k.txt` also skipped the hook,
  so the rule lasts for the whole session.

### 3.9 (d) Hook passes its configured `timeout` (VERIFIED, e2)

Hook `timeout: 5`, script waits 30 s:

```
1797145610.087 ccx START pid=66611 event=PermissionRequest tool=Bash
1797145615.125 ccx SIGTERM (started 1797145610.087)
```

The debug log read `"Hook PermissionRequest:Bash (PermissionRequest) cancelled:\nstderr:\nTerminated: 15"`. `ps`
showed the pid alive through +4 s and gone at +5 s. Prompt visibility per snapshot: `0 0 1 1 1 1 1 1 1 1 1 1 1 1`.
The prompt stayed through and after the kill, with **no error shown in the TUI**. A timeout means "no decision" and
falls back to the prompt.

### 3.10 Q3: Is the prompt visible while the hook blocks? (VERIFIED)

**Yes.** In e1 the snapshot at +0.9 s after hook START already showed `Do you want to proceed?`, and so did every
snapshot until the hook returned. Hooks and the dialog run **concurrently**. The docs say the same for SDK hosts:
"the hooks run alongside your host, and whichever decides first applies".

The race, tested both ways:

| Who answers first | Result | Hook process |
|---|---|---|
| Hook (allow or deny) | Prompt closes, decision applied | Exits normally |
| Terminal `1` (Yes), e1 | Tool runs (`c.txt` created) | **Not killed.** Still alive 1 s after the key press (`ps … 62489 Ss 00:04`). It consumed a "LATE-DENY" 3.5 s later. Debug: `returned permissionDecision: deny`, which was **ignored**. |
| Terminal `1` (Yes), e2 (timeout 5) | Tool runs, `PostToolUse` fires at +1.2 s | Lives until the **timeout SIGTERM at +5.0 s** |
| Terminal `4` (No), e2 | `Interrupted · What should Claude do instead?` | **SIGTERM** 1.1 s after start, right after the key press |
| Terminal `Esc`, e4 | Same as No | **SIGTERM** 88 ms after Esc (`ESC 1797145895.738` / `SIGTERM 1797145895.826`) |

Events after a terminal answer: **Yes** fires `PostToolUse` (with `tool_use_id`) and later `Stop`. **No/Esc** fires
**no hook at all**: no PostToolUseFailure, no PermissionDenied, no Stop. Only the transcript records the rejection,
as a tool_result `"The user doesn't want to proceed with this tool use. The tool use was rejected …"`.

### 3.11 Q5: Several PermissionRequest hooks, Orca coexistence (VERIFIED)

- Every registered hook ran on every request: Orca's (returns `{}` in about 50 ms, because no `ORCA_AGENT_HOOK_PORT`
  is set), the `warp` plugin's (status 0, about 20–46 ms, no JSON), and ours. **None of the empty or `{}` results
  delayed or overrode ours.** Allow, deny and fallback all behaved the same with them present.
- **First decision wins (T6):** hook B printed `allow` after about 35 ms and our hook printed `deny` 3 s later.
  The tool ran (`Allowed by PermissionRequest hook`), our deny was ignored, and the prompt was never seen in 1 s
  snapshots (`00000000`). Our hook was not killed; it ran to its own decision.
- Reading `~/.orca/agent-hooks/claude-hook.sh` (not edited): without `ORCA_AGENT_HOOK_PORT`, `ORCA_AGENT_HOOK_TOKEN`
  and `ORCA_PANE_KEY` it prints `{}` and exits 0. It only spools to a file when `ORCA_AGENT_HOOK_ENDPOINT` is set.
  When those vars **are** set (a claude launched inside Orca), it POSTs to Orca with `--max-time 126` and passes back
  Orca's `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":…}}`. That would then **race with
  ccx**, and whichever answers first wins. Its settings entry uses `"timeout": 130` for PermissionRequest and `10` for
  PreToolUse.
- Not tested: two hooks that both decide but disagree, where the *deny* comes first. By the observed first-wins rule
  the deny would apply. **UNVERIFIED.**

### 3.12 Q4: PreToolUse `permissionDecision` (VERIFIED, e5)

- Hook blocks 6 s with no decision. Prompt visibility per snapshot: `0 0 0 0 0 0 0 1 1 1 1`. **During the block there
  is no prompt**, only the spinner:
  ```
  ⏺ Creating directory p1
    ⎿  $ mkdir -p p1
  ✳ Honking… (running PreToolUse hooks… 2/3 · 4s · ↓ 80 tokens)
  ```
  After `NO-DECISION` the normal prompt appeared.
- `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"approved from phone"}}`
  2 s in: `p2` was created and the prompt never appeared.
- PreToolUse fires for **every** tool call, including ones that need no permission (h1: `PreToolUse ls`).
  A PreToolUse-based gate would have to guess which calls need approval, and it would stall auto-allowed tools.

### 3.13 Q6: Headless `-p` (VERIFIED, h1/h2)

- h1, allow after 2 s: `{"is_error":false,"result":"done","permission_denials":[],…}`. `q.txt` was created.
  PermissionRequest fired only for `touch`, not `ls`.
- h2, no decision (script returns after 3 s): the call was **auto-denied**:
  `"permission_denials":[{"tool_name":"Bash","tool_use_id":"toolu_01RSyU…","tool_input":{"command":"touch r.txt",…}}]`,
  and the result text said "…`touch` … needs approval…". There was no Notification and no PostToolUseFailure.

### 3.14 Hooks inherit claude's env (VERIFIED, e7)

`env CCX_THREAD_ID=thr-test-123 CCX_DAEMON_URL=http://127.0.0.1:9 claude …` with a SessionStart hook that echoes the
vars produced `CCX_THREAD_ID=thr-test-123 CCX_DAEMON_URL=http://127.0.0.1:9`. This confirms SPEC §2.

### 3.15 Q7: Long timeout (e6)

Hook `timeout: 700`, script waits 650 s with no decision, prompt left unanswered. See the result in §3.15.1.

#### 3.15.1 Result (VERIFIED, e6)

Prompt: `mkdir -p long1`. `perm.log`:

```
1797145975.617 ccx START pid=5685 event=PermissionRequest tool=Bash
1797146625.179 ccx NO-DECISION after 650s (started 1797145975.617)
```

Debug log:

```
07:12:55.579Z executePermissionRequestHooks called for tool: Bash
07:13:01.621Z Notification:permission_prompt [… log-hook.sh] comp…
07:23:45.181Z Hooks: PermissionRequest:Bash [… perm-hook.sh] finished with status 0 (649599ms)
07:23:45.181Z Hook output does not start with {, treating as plain text
```

- A `timeout` **above the 600 s default** is honoured. The hook ran its full **649.6 s** and exited by itself, with
  **no SIGTERM**. There was no "cancelled" line.
- After the hook returned with no decision, **nothing changed**. The tool did not run (`long1` was never created),
  and no deny was recorded: no `PostToolUse`, `PostToolUseFailure`, `PermissionDenied` or `Stop`. The session's
  transcript ends with the assistant `tool_use` and **no `tool_result`**. So the prompt was still waiting for the
  terminal user when the session was killed about **1 h 48 min later** (`SessionEnd:other` at 09:01:28Z). The pane
  was not snapshotted after the hook returned. "Prompt still visible" is inferred from the above and from e2, where
  snapshots showed the prompt staying after the hook was killed. The verify phase confirmed it on screen (ADR 0001 §8):
  after a hook timeout (12 s → SIGTERM) the pane still showed `Do you want to proceed?` and it could be answered.
- Over the whole wait, `events.jsonl` has **one** `permission_prompt` Notification (+6.0 s) and nothing else. The
  notification is not repeated, and **no `idle_prompt` fires while a permission prompt is open**.
- The docs (`hooks.md` → Timeouts) say a `command`/`http`/`mcp_tool` hook defaults to **600 s** and give **no upper
  limit** for `timeout`. Values above 700 s were not tested (UNVERIFIED).

## 4. Conclusions

| Q | Answer |
|---|---|
| 1 | Event `PermissionRequest`, matcher on the tool name. Payload: `session_id, transcript_path, cwd, prompt_id, permission_mode, model, effort, context_window, hook_event_name, tool_name, tool_input, permission_suggestions[]`. **No `tool_use_id`.** Notifications: `notification_type` is `permission_prompt` (about 6 s after the prompt, "Claude needs your permission") or `idle_prompt` (60 s after Stop, "Claude is waiting for your input"). Neither has tool details. |
| 2a | `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`: runs with no prompt; if the prompt is already drawn, it closes. |
| 2b | `decision.behavior:"deny"` plus `message`: Claude gets the message as an `is_error` tool_result. `interrupt:true` ends the turn. |
| 2c | Empty stdout, `{}`, exit 1 or exit 2: normal TUI prompt (exit 2 is **not** a deny on this event). |
| 2d | Past `timeout`: SIGTERM at the limit, debug says "cancelled", the prompt stays, no TUI error. |
| 2+ | `updatedInput` (silently rewrites the command) and `updatedPermissions` (`addRules` … `destination:"session"` gives "always allow" for the session) both work. |
| 3 | The prompt is visible while the hook blocks: a real race, first answer wins. TUI Yes does **not** kill the hook; TUI No/Esc **does** (SIGTERM). |
| 4 | Use **PermissionRequest**. PreToolUse fires for every tool, hides the prompt while it blocks (the terminal user must wait or Esc), and has no "always allow" equivalent. |
| 5 | Hooks run in parallel; the first real decision wins; empty or `{}` outputs (Orca no-op, warp plugin) are harmless. An *active* Orca would race ccx. |
| 6 | `-p`: fires and blocks the same way; no decision means auto-deny (`permission_denials`). |
| 7 | A 700 s `timeout` is honoured: a 650 s blocking hook ran to the end and was not killed. The default is 600 s, and the docs give no maximum (values above 700 s are UNVERIFIED). A hook ending with no decision leaves the prompt waiting with no time limit (observed for 1 h 48 min). Recommended value: §5.1. |

## 5. Recommended design for ccx

1. **Hook**: one `PermissionRequest` command hook, matcher `"*"`, installed by `ccx install` (SPEC §4.2). It must:
   - exit 0 **with no output** right away when `CCX_THREAD_ID` is unset, so plain-terminal sessions are not touched
     (the same pattern as Orca's no-op);
   - POST the payload plus `CCX_THREAD_ID` to the daemon as a **long poll**, with a short connect timeout
     (~300 ms) and a max time a little below the hook `timeout`. On connect failure, daemon error or any non-decision,
     exit 0 with no output, which falls back to the TUI prompt (verified);
   - print the daemon's decision JSON verbatim. Allowed shapes:
     `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"|"deny", "message"?, "interrupt"?, "updatedInput"?, "updatedPermissions"?}}}`;
   - never use exit 2 or exit 1 to deny. They do nothing on this event.
2. **There is no separate fallback phase.** The TUI prompt is already on screen, so whoever answers first wins. The
   terminal user is never blocked by the phone. The daemon's "timeout" only controls how long the phone card stays
   actionable.
3. **Stale-card handling (required).** If the user answers in the terminal:
   - **Yes:** the hook keeps running until the daemon answers or the timeout. The daemon must notice and end the
     request: `PostToolUse` for the same `session_id` with matching `tool_name` + `tool_input` (it carries the
     `tool_use_id`), or a later PreToolUse, Stop or UserPromptSubmit in that session. Then it replies `{}` to the long
     poll and withdraws the iOS card or notification.
   - **No/Esc:** the hook is SIGTERMed, so the HTTP connection drops. The daemon should treat a client disconnect as
     "answered in terminal / cancelled" and withdraw the card. No hook event fires for this.
   - A decision sent after the terminal answered is ignored by Claude Code (verified), so a late phone tap is
     harmless. The phone UI should still show "already answered in terminal".
4. **Correlation id.** PermissionRequest has no `tool_use_id`. The daemon should mint its own `permissionId` and
   link it to the most recent `PreToolUse` of the same session with identical `tool_name` + `tool_input` to get the
   `tool_use_id`. Note that the PreToolUse hook (SPEC §4.2) already fires for Agent/Bash and is logged.
5. **Notification hook**: use `notification_type`. `permission_prompt` means status `needs_input`, but it lags by
   about 6 s and has no tool details. Push for permission cards from **PermissionRequest** (instant) instead. Use
   `idle_prompt` (60 s after Stop) only as an "idle / waiting" signal, not as the "done" event (that is `Stop`).
   Skip the APNs push for `permission_prompt` when a PermissionRequest push is already pending.
6. **"Always allow" button on the phone**: echo an entry from `permission_suggestions`, or build
   `addRules`/`destination:"session"`, into `updatedPermissions`. Prefer `session` so ccx never writes the user's
   settings files without asking. Optional "Edit command" can use `updatedInput`, but Claude is **not told** about the
   rewrite, so show that in the UI.
7. **Timeout values**: see §5.1.
8. **Permission mode**: 2.1.346 starts interactive sessions in **auto** mode, where prompts and so
   PermissionRequest are rare. ccx should *not* force a mode. Document it, and maybe offer a per-thread
   `--permission-mode` choice. Show `permission_mode` (in every payload) in the UI.
9. **Orca/other hooks**: ccx-launched `claude` processes should have `ORCA_*` env vars removed. Otherwise an active
   Orca hook would race ccx for the same decision (first wins). Empty-output hooks from Orca and plugins are harmless.
10. **Do not use PreToolUse for approvals.** Keep PreToolUse only for Agent-row creation (SPEC §4.2) and keep it fast.
    A slow PreToolUse hook stalls every tool call and hides the prompt.

### 5.1 Timeout recommendation

Facts this rests on (all VERIFIED): the TUI prompt is up within about 1 s whatever the hook does (§3.10). A hook
that times out or returns nothing changes nothing in the TUI (§3.9, §3.15.1). A pending hook does not block the
terminal user (§3.10). After a terminal **Yes** the hook lingers until it exits or hits its `timeout`; after
**No/Esc** it is SIGTERMed. So in interactive mode the timeout only sets **how long the phone card can still decide**.
It never adds wait time for the terminal user. There is no "fallback moment" to tune, because the fallback is always
on.

Recommended values (one budget, each layer a little shorter than the one outside it):

| Layer | Value | Why |
|---|---|---|
| Hook `timeout` in the installed settings | **600 s** (also the documented default, but set it explicitly) | Inside the verified range (650 s honoured with `timeout: 700`). 10 minutes is long enough to unlock a phone and read the card. |
| Hook's HTTP client (`curl --max-time`) | **590 s**, connect timeout ~0.3 s | The hook must exit by itself with empty output (a clean "no decision") before Claude Code SIGTERMs it. |
| Daemon long-poll deadline | **580 s**, then reply `{}` | The daemon owns expiry. It marks the card "expired, answer in the terminal" and keeps `needs_input` until a `PostToolUse` / `Stop` / `UserPromptSubmit` arrives. |
| Make it configurable | `ccx config permission_timeout`, range 30–600 s | Above 600 s works up to 700 s (verified) and has no documented cap, but bigger values only keep idle `sh` + `curl` processes around longer. Larger values are UNVERIFIED. |

Notes:

- **Do not** pick a short value (e.g. 30 s) for a "phone didn't answer → fall back to the TUI" step. The TUI prompt
  is already there, so a short timeout only takes away the phone's chance to answer and gains nothing.
- The prompt stays open with no time limit after the hook gives up (observed 1 h 48 min), and Claude Code sends no
  further `permission_prompt` or `idle_prompt` Notification. The daemon must therefore remember the thread is
  `needs_input` on its own. It cannot wait for a later hook event to remind it.
- In **`-p` mode** the timeout means something else: no decision means **auto-deny** (§3.13). ccx does not run `-p`
  sessions for threads, so this does not matter for the main design. If it ever does, use a shorter deadline there.
- Abandoned hooks (the terminal answered **Yes**, and the daemon did not close the long poll) cost one `sh` + `curl`
  per prompt for up to 600 s. The stale-card handling in §5 item 3 closes them early.

## 6. Open issues / UNVERIFIED

- **Auto mode**: does `PermissionRequest` fire when the auto-mode classifier sends a call to a prompt, and how does it
  relate to `PermissionDenied`? Not tested (UNVERIFIED). The docs say PermissionDenied fires for auto-mode denials.
- **Subagents / parallel tool calls**: can several PermissionRequest hooks for one session be pending at once, and
  does the payload include `agent_id`/`agent_type` inside a subagent? UNVERIFIED.
- **Edit/Write/MCP tools**: only Bash was tested. Other dialogs build different options, and the docs say the file
  edit dialog ignores `permission_suggestions`. UNVERIFIED.
- Prompt latency: at 1 s sampling a hook answering in about 35 ms meant no prompt was ever seen. Whether a prompt is
  drawn for a few ms and then removed is unknown. It does not matter to ccx.
- A hook that ignores SIGTERM was not tested (is it SIGKILLed later?). The ccx hook should exit on SIGTERM.
- Two hooks that disagree with the deny first: assumed first-wins, UNVERIFIED.
- `timeout` values above 700 s (the docs give no maximum): UNVERIFIED.
- The docs list `http` as a hook type for PermissionRequest. A `type: "http"` hook pointing straight at the daemon
  would avoid the `sh` + `curl` wrapper. It was not tested here: its env-var handling (`CCX_THREAD_ID` would have to
  be sent another way), timeout and disconnect behaviour are UNVERIFIED.
- `permission_prompt` Notification timing "about 6 s after no typing" was observed with no typing. The deferral on
  keystrokes was not tested.

## 7. Cleanup and leftovers

- Private tmux server `ccxpoc-pm` killed, which ended every claude started in it. Recorded pane PIDs were checked
  afterwards: none alive.
- The throwaway scratch git repo (`…/m0/permissions/repo`) was deleted. The run logs (`…/m0/permissions/runs/`) are
  kept in the session scratchpad as raw evidence for the verify phase. They are not in the repo.
- The e6 `claude` (pane pid 5421) stayed at its open prompt until the orchestrator killed it after the earlier
  run was cut off (`SessionEnd:other` at 09:01:28Z). After that, no `ccxpoc-pm` server and none of the recorded pids
  were alive.
- **Session files created by these experiments** (left in place; delete them if you want):
  all in `~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-permissions-repo/`:
  `a1d1eca7-b50c-4976-aa58-0bb12342dd42.jsonl`, `36ea1076-f796-4ae6-9a96-acbb5d42a0d0.jsonl`,
  `c3e740fb-e21f-42ce-a643-17998a29244d.jsonl`, `2db2d844-cd6c-418d-a545-17ee03c81b6b.jsonl`,
  `f9906e4b-7662-4ef4-9d5e-8493240b314e.jsonl`, `3f886954-1dcd-4aaf-9ae4-f719f267f0f0.jsonl`,
  `843b05eb-9472-4854-a7c7-9f0b35552601.jsonl` (e6), `bff927e8-0097-42a3-9455-e1bc2f7316a2.jsonl`, plus an empty
  `memory/` dir. Deleting that whole project directory removes all of them.
- Each experiment run also rewrote `~/.claude.json` (normal Claude Code behaviour on start: tips/feature-flag cache).
  It was not edited by hand.
