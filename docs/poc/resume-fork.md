# M0 PoC: resume across worktrees, `--fork-session`, session identity

Claude Code **2.1.346** (`~/.local/bin/claude`), tmux 3.6a, macOS (Darwin 25.4), run on 2026-12-13.
SPEC refs: §4.1 (tmux / resume / fork), §4.3 (transcript tailing, fork auto-detection), §4.6 (recovery), M0 bullet 1, principle 4.

Everything below is backed by an experiment I ran. Anything I did not observe directly is marked **UNVERIFIED**.
Session IDs are quoted so the claims can be checked against the leftover files listed at the end.

---

## 1. Questions

1. How does a cwd map to `~/.claude/projects/<encoded>/`? I tested dots, underscores, spaces, non-ASCII, emoji, symlinks, and long paths.
2. If a session S was created in repo R, can it be `--resume`d from a different git worktree W, both with `-p` and in the TUI? Which file grows? Are workarounds needed? Does the jsonl `cwd` matter?
3. What does `--resume S --fork-session` produce: the new id, where the file goes, and how its uuids relate to the parent's? What is the exact fork auto-detection algorithm?
4. Can `--session-id` preassign the id of a new session and of a fork?
5. What do forks made inside the TUI (`/branch`, `/fork`, Esc-Esc rewind) produce, and which hooks fire?
6. What are the SessionStart payloads for `startup`, `resume`, `fork`, `clear`, and `compact`? Does `/clear` change the id? Do hooks see env vars set on the tmux window?
7. Does a session made in a plain terminal resume in tmux, and does it work the other way round?

## 2. Method

Scratch dir: `S=/private/tmp/claude-501/s/459903984841/scratchpad/m0/resume-fork`. I used a private tmux socket, `ccxpoc-rf`, for everything.
Helper scripts are in `docs/poc/scripts/resume-fork/`:

| script | purpose |
|---|---|
| `cleanenv.sh` | Runs a command with a "plain terminal" env. It strips the `CLAUDECODE`/`CLAUDE_CODE_*` vars inherited from the parent Claude Code session (see §4.8) and keeps `CCX_*`. |
| `tmo.sh` | Hard timeout (`perl` alarm), because macOS has no `timeout`. |
| `hooklog.sh` + `make-settings.sh` | Hook logger. It appends `{payload, env:{CCX_THREAD_ID, CCX_DAEMON_URL, CLAUDE_PROJECT_DIR, CLAUDE_ENV_FILE, PWD, PPID, TMUX_PANE}}` to `$CCXPOC_HOOKLOG`. `make-settings.sh` emits a `--settings` file that registers it for SessionStart, SessionEnd, UserPromptSubmit, PreCompact, PostCompact and Stop. |
| `tm.sh` | Drives the TUI on the private socket: `start`, `win NAME DIR K=V -- cmd`, `wait NAME REGEX SECS`, `type`, `keys`, `cap`, `kill`. |
| `enc_probe.sh` | Runs one tiny `claude -p` in each given dir and prints `cwd -> created project dir`. |
| `encode-project-dir.ts` | The encoder (§4.1), checked against every project dir the probes created. |
| `lineage.ts` | Fork/clear lineage and fork-point detector (§4.3), run on every session from these experiments. |

Setup:

```sh
cd $S && mkdir R && cd R && git init -q -b main && echo "# toy" > README.md && git add . && git commit -qm init
git worktree add -q ../W -b wt          # W = worktree of R
mkdir $S/U $S/V $S/A0                   # unrelated, non-git dirs
```

Every `claude` call used `--model haiku` and a one-line prompt. Hooks were injected with `--settings <file>` only; I edited no global config.

## 3. Observations (verbatim snippets)

### 3.1 Project-dir encoding

```
$ enc_probe.sh "$E/dot.dir" "$E/under_score" "$E/with space" "$E/Ünï cødé-日本" "$E/a--b..c" "$LONG"   # E=$S/enc
.../enc/dot.dir            -> -private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-enc-dot-dir
.../enc/under_score        -> ...-enc-under-score
.../enc/with space         -> ...-enc-with-space
.../enc/Ünï cødé-日本       -> ...-enc--n--c-d----
.../enc/a--b..c            -> ...-enc-a--b--c
.../enc/emoji😀x           -> ...-enc-emoji--x            (emoji = 2 UTF-16 code units -> "--")
/tmp/claude-501/.../dot.dir -> -private-tmp-claude-501-...-enc-dot-dir   (/tmp symlink resolved to /private/tmp)
LONG (len=261)             -> -private-tmp-...-nnnn...-x-jfzom3  (len=207)
200-char path              -> 200-char name, no suffix
201-char path              -> first 200 chars + "-6ptjky" (len=207)
```

I identified the hash by checking candidates against the observed suffixes:

```
$ node h.js "$LONG"    ->  djb2 abs b36 jfzom3   (matches)      Bun.hash b36 2zad99h7rfm8a (no match)
negative-djb2 path     ->  abs 5w86tp  u32 1t4vv5f;  CC produced "-5w86tp"  => Math.abs, not >>>0
```

`encode-project-dir.ts` reproduced all 14 observed directory names exactly (`OK` for each).

### 3.2 Resume across worktrees (`-p`)

```
$ cd $S/R && claude -p "Remember the codeword PAPAYA. Reply with exactly: OK1" --model haiku --output-format json
{"session_id":"af045a38-f3cd-4685-a24a-d9a6cf699bbb","result":"OK1"}
$ cd $S/W && claude -p "What is the codeword? Reply with just it." --resume af045a38-... --output-format json
{"session_id":"af045a38-f3cd-4685-a24a-d9a6cf699bbb","result":"PAPAYA","is_error":false}
$ ls ~/.claude/projects | grep resume-fork
-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-R        # no W dir was created
```

The new lines went into **R's** file. They carry the W cwd and branch:

```
user  ... /resume-fork/R  main     (original turn)
user  ... /resume-fork/W  wt       (turn resumed from W, same file)
```

The hook `transcript_path` is wrong at SessionStart and correct afterwards:

```
{"e":"SessionStart","src":"resume","tp":".../-...-resume-fork-W/af045a38-....jsonl"}   <- file does not exist
{"e":"UserPromptSubmit",              "tp":".../-...-resume-fork-R/af045a38-....jsonl"}   <- real file
```

Resuming from an **unrelated non-git dir** U also worked (`"result":"PAPAYA"`). It appended to R's file. CC created an empty `...-U/memory/` dir only.

### 3.3 Resume across worktrees (interactive TUI in tmux)

```
$ tm.sh win w1 $S/W CCX_THREAD_ID=thr-W-tui ... -- claude --resume af045a38-... --model haiku --settings ...
 Accessing workspace: .../resume-fork/W
 This folder is part of the repository at: .../resume-fork/R
 Saying yes trusts that whole repository, including anything added there later, and its settings can run commands.
 ❯ No, exit                                    <- default is "No"; I sent Down, Enter
   Yes, I trust this folder and its repository
...
❯ Remember the codeword PAPAYA. Reply with exactly: OK1
⏺ OK1
❯ What is the codeword? Reply with just it.
⏺ PAPAYA
```

A new prompt from the TUI in W grew R's file (110 lines). `~/.claude/projects/...-W` still did not exist.
After that, a fresh TUI in R started with no trust prompt, so trust is per repository.

### 3.4 Resume picker and `--continue`

```
# claude --resume (no id) in W:
  Resume session
    R · W
  No sessions in this project yet
  ctrl+a to show all projects · ctrl+b to only show current branch · ctrl+w to show all worktrees
# after ctrl+w the list shows R's TUI-created sessions (23e53877 "MANGO codeword memory test", the "(Branch)" ones,
# and the "⑂ bg" one), but none of the -p sessions (af045a38, 7c3cf1dd, 1111…, 2222…).
# Searching "PAPAYA" in the all-projects view found nothing: "No sessions match "PAPAYA"."

$ cd $S/W && claude -p "Reply with exactly: CONT-W" --continue
{"session_id":"b86b861d-...","result":"CONT-W"}   # picked W's own project dir, not af045a38 (last used from W)
```

### 3.5 Workarounds: symlink, hardlink, copy (duplicate id)

```
# symlink R/af045a38.jsonl into W's project dir
from W: PAPAYA R-file lines 114 -> 136   (append goes through the symlink; the link survives)
from V: PAPAYA R-file lines 136 -> 153
# hardlink
82514372 2 ...-R/af045a38....jsonl   82514372 2 ...-W/af045a38....jsonl   (same inode before and after the append)
# copy / duplicate id: --session-id X in R, then again in U, then in A0 (CC allowed it in each new project dir)
from W: result=NEWX  -> R's copy grew        (W is a worktree of R)
from U: result=DUP   -> U's copy grew        (own project dir wins)
from R: result=NEWX  -> R's copy grew
from V: No conversation found with session ID: 11111111-1111-4111-8111-111111111111   (ambiguous from an unrelated dir)
```

### 3.6 `--fork-session` (`-p`, from R and from W)

```
$ cd $S/R && claude -p "Reply with exactly: FORK-R" --resume af045a38-... --fork-session ...
{"session_id":"7c3cf1dd-e4fa-429c-a302-8aaa5d91ce7c","result":"FORK-R"}    -> file in ...-R/
$ cd $S/W && claude -p "Reply with exactly: FORK-W" --resume af045a38-... --fork-session ...
{"session_id":"b86b861d-bc18-4415-91f4-3c1e072e3dae","result":"FORK-W"}    -> file in ...-W/  (the cwd's dir)
hooks: {"e":"SessionStart","src":"fork","sid":"7c3cf1dd-..."}   {"e":"SessionStart","src":"fork","sid":"b86b861d-..."}
```

uuid / parentUuid, first rows (parent vs fork; columns are uuid[0:8], parentUuid[0:8], type, subtype, sessionId[0:8]):

```
parent af045a38                         fork 7c3cf1dd                           fork b86b861d
da77d4c7 null     attachment af045a38   da77d4c7 null     attachment 7c3cf1dd   da77d4c7 null     attachment b86b861d
80590297 da77d4c7 attachment af045a38   80590297 da77d4c7 attachment 7c3cf1dd   80590297 da77d4c7 attachment b86b861d
12444e84 80590297 user       af045a38   12444e84 80590297 user       7c3cf1dd   12444e84 80590297 user       b86b861d
513b6095 12444e84 attachment af045a38   513b6095 12444e84 attachment 7c3cf1dd   ...
... (all 44 parent uuids identical, in the same order)
first fork-only line: 5692d562  parent=b4b645e3  user        (b4b645e3 = parent's last uuid, a system/turn_duration line)
```

- The first copied user line is byte-identical to the parent's except for `sessionId`. Its keys are identical.
- `forkedFrom` is absent on `--fork-session` copies.
- The parent file was unchanged after a fork (md5 before = after).
- The fork file has an explicit lineage record:

```
{"type":"derived-from","v":1,"sessionId":"7c3cf1dd-...","sessions":[{"type":"claude_code_session","id":"af045a38-...","via":"fork"}]}
```

A fork of a parent that had been **compacted and rewound** (`a48c2f70` -> `55555555`) copied only 36 of the parent's 66 message lines. The fork starts at the parent's `compact_boundary` (`28950950`, `parentUuid:null`, `logicalParentUuid:d467a30c`). It does not include the pre-compact turns (`Remember codeword KIWI`, `C1`), and it does not include the rewound-away branch (`R1`, `R2`). It does include `R3`.

The SessionStart(fork) payload has **no parent id**:

```
{"session_id":"7c3cf1dd-...","transcript_path":".../-...-R/7c3cf1dd-....jsonl","cwd":".../R","hook_event_name":"SessionStart",
 "source":"fork","seconds_since_last_response":177,"context_tokens":57749,"prompt_cache_likely_expired":false,"estimated_cache_write_usd":0.0115}
```

**Interactive fork in tmux** (`claude --resume 23e53877 --fork-session --session-id 4444…` from W):

```
{"e":"SessionStart","src":"fork","sid":"44444444-4444-4444-8444-444444444444","tp":"...-W/44444444-....jsonl","th":"thr-F2"}
ls ...: no matches found      <- right after SessionStart, the file does not exist yet
⏺ MANGO                       <- history carried over; the file appears after the first turn
derived-from: [{"id":"23e53877-...","via":"fork"}]   forkedFrom on lines: 46 false
```

### 3.7 `--session-id`

```
(a) claude -p ... --session-id 11111111-1111-4111-8111-111111111111            -> {"session_id":"11111111-...","result":"NEWX"}   SessionStart src=startup
(b) claude -p ... --resume af045a38 --fork-session --session-id 2222...       -> {"session_id":"22222222-...","result":"FORKY"}  SessionStart src=fork
(c) claude -p ... --resume af045a38 --session-id 3333...                      -> Error: --session-id with --continue or --resume also needs --fork-session.
(d) same id again, same cwd (R)                                               -> Error: Session ID 11111111-... is already in use.
(e) same id again from U (different project dir)                              -> accepted (!), creates a second 11111111-....jsonl under ...-U/
(f) --session-id not-a-uuid                                                   -> Error: Invalid session ID. Must be a valid UUID.
(g) interactive: claude --resume 23e53877 --fork-session --session-id 4444... -> SessionStart src=fork sid=4444..., file ...-W/4444....jsonl
```

### 3.8 Forks and session changes inside the TUI (`thr-T1` window in R, session `23e53877`)

Slash-command autocomplete in 2.1.346:

```
❯ /branch   Create a branch of the current conversation at this point
❯ /fork     Copy this conversation into a new background session and keep working here
❯ /rewind   Restore earlier code, conversation, or both
❯ /clear    Start a new session with empty context; loops carry over, and the old one stays in /resume
```

**`/branch`** (stays in the same process; the hook PPID 75660 is unchanged):

```
⎿  Branched session. You're now in the new one (d67c384d-...). Back to the original: /resume 23e53877-..., or claude -r 23e53877-...
hooks: SessionEnd reason=resume sid=23e53877  ->  SessionStart src=fork sid=d67c384d  (CCX_THREAD_ID=thr-T1, TMUX_PANE=%3)
new: ...-R/d67c384d-....jsonl  and  ...-R/d67c384d-.../custom-title.json {"customTitle":"... (Branch)","by":"auto"}
lines: same uuids + "forkedFrom":{"sessionId":"23e53877-...","messageUuid":"<same uuid>"} on every copied line
derived-from: [{"via":"branch","id":"23e53877"},{"via":"fork","id":"23e53877"}]
```

**`/fork`**:

```
⎿  session waiting for a prompt · Remember codeword MANGO. Reply with exactly: T1-A (Branch) · 8ec031ae
new file ...-R/8ec031ae-....jsonl, derived-from [... ,{"id":"d67c384d","via":"background"}]
none of my --settings hooks fired for 8ec031ae; the TUI session (d67c384d) continued unchanged
$ claude agents --json --all --cwd $S
{"pid":75660,"kind":"interactive","sessionId":"d67c384d-...","status":"idle"}
{"pid":64210,"id":"8ec031ae","kind":"background","sessionId":"8ec031ae-...","name":"... (Branch) ⑂","status":"idle","state":"blocked"}
$ claude stop 8ec031ae && claude rm 8ec031ae   -> stopped 8ec031ae / removed 8ec031ae
```

PID 64210 was a pre-spawned `claude bg-spare` process under the per-user `claude daemon run` (`bg-pty-host`). It runs outside tmux and outside the ccx env.

**`/clear`**:

```
SessionEnd reason=clear sid=d67c384d  ->  SessionStart src=clear sid=a48c2f70 (NEW id, same PPID, same CCX_THREAD_ID)
derived-from: [{"via":"clear","id":"d67c384d"},{"via":"fork","id":"23e53877"},{"via":"branch","id":"23e53877"}]
custom-title carried over: "... (Branch)"
```

**`/compact`**:

```
PreCompact trigger=manual sid=a48c2f70 -> SessionStart src=compact sid=a48c2f70 (same id, same file) -> PostCompact trigger=manual
file: system/compact_boundary {parentUuid:null, logicalParentUuid:<last pre-compact uuid>, compactMetadata:{trigger:"manual",...}}
derived-from gains a self entry: {"via":"compact","id":"a48c2f70"}
```

**Esc-Esc rewind** (menu: `Restore conversation / Summarize from here / Summarize up to here / Never mind`):

```
after "Restore conversation": no new file, no hook, file line count unchanged (124 -> 124), prompt prefilled with the old text
next prompt R3: parentUuid d285335c == parentUuid of the abandoned R1 -> in-file sibling branch, same session id
```

### 3.9 SessionStart payload keys by source

```
startup : cwd,hook_event_name,model,scratchpad_dir,session_id,source,transcript_path          (-p: no model/scratchpad_dir)
resume  : context_tokens,cwd,estimated_cache_write_usd,hook_event_name,prompt_cache_likely_expired,scratchpad_dir,
          seconds_since_last_response,session_id,source,transcript_path
fork    : same as resume (+ model,prompt_id,session_title for /branch)
clear   : cwd,hook_event_name,scratchpad_dir,session_id,session_title,source,transcript_path
compact : cwd,hook_event_name,model,prompt_id,scratchpad_dir,session_id,session_title,source,transcript_path
SessionEnd.reason seen: prompt_input_exit (/exit), resume (/branch), clear, other (end of -p)
```

Hook env, from the window started with `tm.sh win t1 $S/R CCX_THREAD_ID=thr-T1 CCX_DAEMON_URL=http://127.0.0.1:0 ...`:

```
"env":{"CCX_THREAD_ID":"thr-T1","CCX_DAEMON_URL":"http://127.0.0.1:0","CLAUDE_PROJECT_DIR":".../R","PPID":"75660","TMUX_PANE":"%3",
       "CLAUDE_ENV_FILE":"~/.claude/session-env/<sid>/sessionstart-hook-1.sh" (SessionStart only)}
```

`CCX_THREAD_ID` was present on every event: startup, the /branch fork, clear, compact, and later prompts.

### 3.10 `--settings` merges with user settings

With `--settings` holding only my hooks:

- The user's statusLine (`statusline-1b.sh`) still rendered in the TUI (`● Haiku 5.5 W · $0.01 …  5h limit 78% …`).
- The transcript recorded `hook_success` attachments for the user's Orca hook command and for plugin hooks, in the same session where my hook logged.
- The compact output lists `PostCompact [.../hooklog.sh] completed successfully` next to the user's PostCompact prompt hook.

So `--settings` adds to user settings; it does not replace them.

The Orca hook (`~/.orca/agent-hooks/claude-hook.sh`, read only) prints `{}` and exits 0 unless `ORCA_AGENT_HOOK_PORT`, `ORCA_AGENT_HOOK_TOKEN` and `ORCA_PANE_KEY` are set. They were not set, so it is a harmless no-op next to ccx hooks.

## 4. Conclusions

### 4.1 Project-dir encoding (Q1)

```ts
encode(cwd) = {
  p = realpath(cwd)                          // symlinks resolved: /tmp/x -> /private/tmp/x
  s = p.replace(/[^a-zA-Z0-9]/g, "-")        // per UTF-16 code unit; no collapsing; emoji -> "--"
  return s.length <= 200 ? s : s.slice(0, 200) + "-" + Math.abs(djb2(p)).toString(36)
}
djb2(str): h = 0; for each UTF-16 unit c: h = ((h << 5) - h + c) | 0
```

The encoding is lossy: `a.b`, `a_b`, `a b` and `a-b` all map to `a-b`. **Never decode it.** To learn a session's cwd, read the `cwd` field in the jsonl or in hook payloads. Implementation: `docs/poc/scripts/resume-fork/encode-project-dir.ts`.
UNVERIFIED: NFD versus NFC filenames. I only tested NFC input; an NFD `é` would become `e-`.

### 4.2 Resume across worktrees (Q2): works with no workaround

- `claude --resume <uuid>` works from any cwd, in `-p` and in the interactive TUI.
- Lookup order I observed:
  1. the cwd's own project dir;
  2. the project dirs of other worktrees of the same repo;
  3. a global scan of `~/.claude/projects/*/`, but only if the id is **unique**. If it is ambiguous, CC prints `No conversation found`.
- Step 2 is inferred from the duplicate-id test: from W, R's copy won over A0 and U.
- New messages are **appended to the original file**, wherever it lives. They get the new `cwd` and `gitBranch`. No file is created in the cwd's project dir.
- The `cwd` field is per line and only descriptive. It does not affect lookup.
- `--continue` only looks at the cwd's own project dir, so ccx must not use it.
- The resume picker (no id) defaults to the current worktree. `ctrl+w` shows all worktrees and `ctrl+a` shows all projects.
- The picker hid every session created with `-p`. UNVERIFIED: the exact rule; it is probably the first `entrypoint` being `sdk-cli`.
- Workarounds:
  - **symlink** and **hardlink** both work: the append goes to the same inode and the link survives.
  - **copy** creates a duplicate id. That makes resume from unrelated dirs fail, and the copies diverge.
  - None of the three is needed.
- **SessionStart(resume) `transcript_path` is wrong** when the cwd differs from the file's dir: it points to a file that does not exist. Later hooks report the real path.

### 4.3 `--fork-session` and fork detection (Q3)

- A fork gets a new random v4 id, or the `--session-id` value. The file goes in the **cwd's** project dir.
- The parent file is untouched.
- The fork file copies the parent's **active chain since the last compact boundary**:
  - **same `uuid` and `parentUuid` values**, with `sessionId` rewritten;
  - abandoned rewind branches and pre-compact turns are **not** copied;
  - there is no per-line reference, except `/branch`, which adds `forkedFrom{sessionId,messageUuid}`.
- Every fork-like creation writes a `derived-from` record:
  - `via` is `fork` (`--fork-session`), `branch` (`/branch`), `background` (`/fork`) or `clear` (`/clear`);
  - `/compact` adds a self entry with `via:"compact"`;
  - spawning `claude` from inside another Claude Code session adds `subprocess`.
- The record is rewritten several times in a file. It holds the whole ancestry, and the order is **not stable**: `/clear` puts the new entry first, `--fork-session` puts it last.
- SPEC §4.3's "leading UUIDs match" rule is **insufficient**. A fork of a compacted parent starts at the parent's `compact_boundary`, not at the parent's first uuid. The rule must use set membership, not a shared prefix.

**Proposed algorithm for SPEC §4.3** (implemented in `docs/poc/scripts/resume-fork/lineage.ts`, verified on 10 sessions):

1. **Explicit parent first.** Take the union of all `derived-from` entries in the new file. Drop self-references and `via:"subprocess"`.
   - The immediate parent is the most-derived ancestor: the listed id that is not an ancestor of another listed id. If one id has several entries, prefer `via:"branch"`.
   - `via` gives the kind: `fork`/`branch`/`background` mean a fork; `clear` means the same thread, next session.
2. **Fallback** when there is no `derived-from` (older CC versions, partial file):
   - Find candidate parents: sessions whose uuid set contains the new file's first message uuid. A fork of a compacted parent begins with the parent's `compact_boundary` uuid, so this still works.
   - Pick the candidate with the most shared uuids.
3. **Fork point.** Walk the child's message lines in file order and skip the lines whose `uuid` is in the parent's set.
   - The first line not in that set has a `parentUuid`. That value is the last shared message, and it is the **`forkPointMessageUuid`**.
   - Use this uuid, not "the first diverging uuid". The first diverging uuid is not in the parent, so a breadcrumb cannot point at it.
   - For the "msg #N" breadcrumb, count the parent's user and assistant messages along its chain up to that uuid. The fork point is often a `system/turn_duration` or attachment line.
   - Verified fork points: `7c3cf1dd`, `b86b861d` and `22222222` all -> `b4b645e3` (parent's last line); `44444444` -> `13f8b095` (parent line 36/36); `55555555` -> `fe47c925` (parent line 66/66); `/branch` `d67c384d` -> `63c6cf35`.
> **Amended after verification (ADR 0001 §8, D5):** in step 1 also drop every `via:"compact"` entry (a fork of a
> compacted parent inherits the parent's `{parent, compact}` entry), and if the chosen id still has several entries prefer
> `branch`, then `fork`/`background`, then `clear`. In step 2, sibling forks tie on the shared-uuid count; break the tie
> with the earliest file birth time (a parent is always older than its forks), else record the parent as ambiguous.

4. **Timing.** Detection can only run once the child file exists. For **interactive** forks, the file appears after the first message, not at SessionStart. `-p` forks write it immediately.

### 4.4 `--session-id` (Q4)

- It works for new sessions.
- It works for forks when combined with `--resume <id> --fork-session`, in `-p` and in the TUI.
- It is rejected with `--resume` unless `--fork-session` is also given, and it must be a UUID.
- CC checks for uniqueness **only inside the cwd's project dir**. The daemon must always generate a fresh `crypto.randomUUID()`; never reuse an id.
- So the daemon can know a fork's id before SessionStart fires.

### 4.5 Forks inside the TUI (Q5)

| action | new session id? | file | hooks | lineage marker |
|---|---|---|---|---|
| `/branch` | yes, same process | same project dir | SessionEnd(resume) -> SessionStart(**fork**) | `derived-from via:branch` + per-line `forkedFrom` + title "… (Branch)" |
| `/fork` | yes, **background process** owned by CC's own daemon | same project dir | none of our hooks; no ccx env | `derived-from via:background`; listed by `claude agents --json` |
| Esc-Esc rewind | no | same file | none | next message's `parentUuid` points back, giving an in-file sibling branch |
| `/clear` | **yes** | same project dir | SessionEnd(clear) -> SessionStart(**clear**) | `derived-from via:clear` |
| `/compact` | no | same file | PreCompact -> SessionStart(**compact**) -> PostCompact | `compact_boundary` line; self `via:compact` |

### 4.6 Hooks and env (Q6)

- `source` is one of `startup`, `resume`, `fork`, `clear` or `compact`. `fork` covers both `--fork-session` and `/branch`.
- No payload carries the parent session id.
- `/clear` changes `session_id`.
- Env set on the tmux window (`new-window -e CCX_THREAD_ID=…`) reaches **every** hook.
- `TMUX_PANE` and `PPID` (the `claude` pid, stable across /branch, /clear and /compact) are also available. `CLAUDE_PROJECT_DIR` is the cwd.

### 4.7 Interoperability (Q7)

| test | result |
|---|---|
| `-p` session (plain shell) -> resumed in the tmux TUI from another worktree | `PAPAYA` |
| TUI session in tmux -> resumed with `-p` from a plain clean-env shell in W | `{"session_id":"23e53877-…","result":"MANGO"}` |

Caveats:

- `-p`-created sessions do not show in the interactive picker. ccx should create sessions interactively (in the TUI) so users can find them with `/resume`.
- Users browsing from another worktree need `ctrl+w`.

### 4.8 Extra findings that matter for ccx

- **Env leakage.** If ccx (or a dev shell) is started from inside a Claude Code session, child `claude` processes inherit `CLAUDECODE=1`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, and so on. CC then records `derived-from via:"subprocess"` pointing at the outer session. The daemon must scrub `CLAUDECODE` and `CLAUDE_CODE_*` from the tmux server env (`env -i …`, see `cleanenv.sh`).
- **`claude agents --json [--all] [--cwd P]`** is a live registry: `{pid, cwd, kind: interactive|background, sessionId, status}`. It reflects the *current* session id after /branch and /clear (`pid 75660 … sessionId a48c2f70` after /clear). It works without a terminal, so it is a good reconciliation source for §4.6.
- **Trust dialog.** A new worktree of an untrusted repo shows the trust dialog with **"No, exit" preselected**. Accepting trusts the whole repo; R then opened with no prompt. CC writes this to `~/.claude.json` itself.
  - VERIFIED later (ADR 0001 §8, verify phase): a new worktree of an already-trusted repo does **not** prompt. After trusting R through W, `git worktree add ../W2` and `claude` in W2 went straight to the input prompt.

## 5. Recommended design for ccx

1. **Resume:** run `claude --resume <activeSessionId>` in the thread's own worktree. Do not use symlinks, copies or `--continue`. CC finds the file by id and appends in place.
2. **Locate transcripts** with `glob(~/.claude/projects/*/<sid>.jsonl)`, not by encoding the cwd.
   - Treat more than one hit as an error state, and never create duplicates.
   - Ignore SessionStart's `transcript_path` when the file does not exist yet; re-read it from the next UserPromptSubmit or Stop, or glob.
   - Keep `encode-project-dir.ts` only to predict where a *new* or forked session in a given worktree will land, so the jsonl watcher can be armed before the file exists.
3. **Fork from the app/MCP** (SPEC §4.1):
   - Generate `X = randomUUID()`.
   - Insert a Thread row with `parentThreadId` and `pendingSessionId = X`.
   - Run `claude --resume <parentSid> --fork-session --session-id X` in the new worktree's tmux window.
   - On SessionStart(`source=fork`, `session_id=X`), confirm the row.
   - Compute `forkPointMessageUuid` with the §4.3 algorithm once `X.jsonl` exists, after the first turn for interactive forks. An optional initial prompt can be sent via send-keys.
4. **SessionStart handling, keyed by `CCX_THREAD_ID` from env, falling back to the `TMUX_PANE` -> thread map:**
   - `startup` / `resume`: set `activeSessionId`.
   - `clear` / `compact`: same thread. Append to `sessionIds` and set `activeSessionId`; for compact the id is unchanged.
   - `fork` with a known pending id: it is the app-initiated fork.
   - `fork` with an unknown id: it is a TUI `/branch`. CC has switched the *current window* to the branch. Policy is needed (see open issues): either the current thread now follows the branch and a sibling thread is created for the old session, or the reverse. Use `derived-from` and `forkedFrom` to find the parent and the fork point.
5. **TUI `/fork` (background sessions):**
   - These run outside tmux, under CC's own daemon, with no ccx env and none of our `--settings` hooks.
   - Discover them via the jsonl watcher (a new file with `derived-from via:"background"`) or via `claude agents --json`.
   - Show them as fork threads with "open in tmux" = `claude attach <shortid>`, or as `claude --resume` after `claude stop`.
6. **Transcript rendering:**
   - Render the chain by walking `parentUuid` back from the newest leaf. File order is wrong after an Esc-Esc rewind, because it leaves sibling branches in the same file.
   - Treat `compact_boundary` (`parentUuid:null`, `logicalParentUuid`) as a chain splice.
7. **Spawn env:**
   - Start the tmux server with a scrubbed env (no `CLAUDECODE` or `CLAUDE_CODE_*`).
   - Pass `CCX_THREAD_ID` and `CCX_DAEMON_URL` with `new-window -e`, which is proven to reach hooks.
   - Inject ccx hooks via `--settings`, which merges with user hooks. Orca's hooks are no-ops without `ORCA_*` env.
   - The `ccx install` path in SPEC §4.2 (user settings) would also coexist; both are additive.
8. **Interactive launch:** create threads in the TUI, not with `-p`, so they stay visible in `/resume`. Handle the trust dialog once per repo (Down, Enter) or pre-trust via the UI.

## 6. Open issues

- **`/branch` UI policy.** After `/branch`, the same tmux window continues in the *new* session. Decide whether the thread follows the new session (and the old one becomes a closed sibling), or whether ccx spawns a fork thread and keeps the window on the parent. The spec is silent on this.
- **Unknown-fork SessionStart.** It carries no parent id. Until the child file exists (after the first turn, for interactive forks), the parent is only knowable from the preceding `SessionEnd(reason=resume)` on the same `PPID`/`TMUX_PANE`. That correlation is reliable in my log (same PPID 75660), but it relies on ordering.
- UNVERIFIED: does `/fork`'s background session fire user-settings hooks inside CC's daemon? Ours were CLI-flag hooks, so they could not. Can `--settings` or env be passed to `/fork` sessions at all?
- UNVERIFIED: the exact rule that hides `-p` sessions from the picker, and whether a TUI session resumed from W shows in W's default (current-worktree) list.
- ~~UNVERIFIED: does a new worktree of an already-trusted repo show the trust dialog?~~ Answered in the verify phase: it does not (ADR 0001 §8).
- The `derived-from` record format (`"v":1`) is undocumented and could change. Keep the uuid-overlap fallback.
- Interactive-fork files appear lazily. If the user never sends a message in a fork, there is no file, and `claude --resume X` will fail. The daemon should treat a fork with no file as "not yet materialized", and on recovery re-run `--resume <parent> --fork-session --session-id X`.
- NFD path normalization (§4.1) is untested.

## 7. Cleanup and leftover files (safe to delete)

- tmux server `ccxpoc-rf` killed (`no server running on /private/tmp/tmux-501/ccxpoc-rf`).
- Worktree W removed (`git worktree remove --force ../W`).
- `claude agents --json --all --cwd $S` returned `[]`.
- Background session `8ec031ae` was stopped and removed with `claude stop` / `claude rm`.
- No experiment `claude` processes are left. All TUI windows were exited with `/exit`.
- CC's own per-user daemon keeps pre-spawned `claude bg-pty-host` / `claude bg-spare` processes. After `/fork` used one spare, the daemon started a replacement (PID 83158, started 14:09:50). These belong to CC, not to the experiments, so I left them running.
- Re-checked after the run was interrupted: `git worktree list` in R shows only R, `tmux -L ccxpoc-rf ls` -> `no server running`, `claude agents --json --all --cwd $S` -> `[]`, and `bun lineage.ts` still gives the fork points listed in §4.3.

Session transcripts created by these experiments (delete the whole dirs):

```
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-R/      (+ memory/, d67c384d-*/, 8ec031ae… etc.)
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-W/
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-U/
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-V/
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-A0/
~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-enc-*   (9 dirs from the encoding probes)
~/.claude/projects/-Users-<user>-Desktop-Undercut/72962095-60fe-4efe-b6c8-2775e7a18764.jsonl   (accidental: one probe ran with an empty dir arg)
~/.claude/session-env/<sid>/ for each session id above (11111111-…, 2149858f-…, 22222222-…, 23e53877-…, 44444444-…, 55555555-…,
  7c3cf1dd-…, 8ec031ae-…, a48c2f70-…, af045a38-…, b86b861d-…, d67c384d-…, 72962095-…, and the encoding-probe sessions)
~/.claude/file-history/{23e53877-…,44444444-…,a48c2f70-…,d67c384d-…}
```

CC itself added trust state for `$S/R` to `~/.claude.json` when I accepted the dialog; I did not edit that file.
Scratch logs (hook payload captures) are kept in `$S/logs/` and are not copied into the repo.
