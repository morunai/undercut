# M0 PoC — Subagent transcripts, background shells, transcript schema

Claude Code **2.1.346** (`~/.local/bin/claude`), macOS, run 2026-12-13.
SPEC refs: §4.2 (`PreToolUse` Agent/Task + Bash `run_in_background` → create Agent rows; `SubagentStop` → close),
§4.3 (transcript tailing), §4.6 (mark in-flight work `interrupted`), §9 M0 bullet 2 ("where do subagent transcripts live").

Scripts: `docs/poc/scripts/subagents/` · Redacted fixtures: `fixtures/poc/subagents/`.

---

## 1. Questions

1. On-disk layout of `~/.claude/projects/<proj>/<session>/…` (subagents, meta.json, other subdirs), how the parent
   session links to a subagent, and which layouts are current vs legacy (by `version`).
2. Every top-level jsonl `type`, assistant/user content block type; a normalized message model for ccx.
3. Live hooks: `PreToolUse`/`PostToolUse`/`SubagentStart`/`SubagentStop`/`Stop`/`Notification` for (a) an Agent
   subagent, (b) a background Bash. Tool name (Agent vs Task), tool_input shape, the join
   `tool_use_id ↔ agent_id ↔ transcript file`, background shell id/output location/completion signal.
   `-p` vs interactive TUI.
4. Flush timing of subagent jsonl (tail-friendly?).
5. Concrete detection rules for Agent rows (create/close/interrupted) and tailer globs.

## 2. Method (exact commands)

All experiments ran in the scratch dir `/private/tmp/claude-501/s/459903984841/scratchpad/m0/subagents`
(throwaway git repos `repo1`, `repo2`). No global config was edited. Hooks were injected with `--settings`.

```sh
D=docs/poc/scripts/subagents; S=<scratch>
# survey (structure only, counts) of all local transcripts
$D/survey-schema.sh > $S/survey.txt
# --settings file registering hook-logger.sh for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
# PostToolUseFailure, SubagentStart, SubagentStop, Notification, Stop, SessionEnd (matcher "*")
$D/make-settings.sh $D/hook-logger.sh > $S/settings.json
# file watcher: polls every 200 ms, logs size/line changes of jsonl/json/output files with ms timestamps
$D/watch-files.sh $S/run1/files.log ~/.claude/projects/<slug> /private/tmp/claude-501/<slug> &
```

**Run 1 — headless** (`run-print-experiment.sh`):

```sh
cd $S/repo1
CCX_POC_HOOKLOG=$S/run1/hooks.jsonl CCX_THREAD_ID=poc-run1 \
perl -e 'alarm shift; exec @ARGV' 240 claude -p --model haiku --settings $S/settings.json \
  --allowedTools "Bash" "Agent" --output-format stream-json --verbose "$P"
# $P: (1) Agent general-purpose "pong check" -> "Run the bash command: sleep 3; echo PONG ..."
#     (2) Bash run_in_background true: sleep 6; echo BGDONE   (3) reply LAUNCHED, don't wait
```

**Run 2 — interactive TUI in private tmux** (`run-tui-experiment.sh`), socket `ccxpoc-sa`:

```sh
tmux -L ccxpoc-sa new-session -d -s poc -x 220 -y 50 -c $S/repo2 \
  "env CCX_POC_HOOKLOG=$S/run2/hooks.jsonl CCX_THREAD_ID=poc-tui claude --model haiku --settings $S/settings.json --allowedTools Bash Agent"
tmux -L ccxpoc-sa send-keys -t poc Down; tmux -L ccxpoc-sa send-keys -t poc Enter   # trust dialog
tmux -L ccxpoc-sa send-keys -t poc -l "$PROMPT"; tmux -L ccxpoc-sa send-keys -t poc Enter
```

- Prompt A: same as run 1 (async agent "pong check" + bg `sleep 8; echo BGDONE`).
- Prompt B: ask for a foreground Agent (`run_in_background false`, "fg check").
- Prompt C: agent "long sleeper" (`sleep 120`) + bg `sleep 120; echo BGLATE`, then
  `tmux -L ccxpoc-sa kill-server` while both run (simulates crash / tmux loss).

**Run 3 — headless, background tasks disabled** (`run-foreground-experiment.sh`, added on resume to close the
"foreground agent" gap): same as run 1 in `repo3`, plus `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (env var found via
`strings` on the 2.1.346 binary). Prompt: Agent "fg check" (`sleep 2; echo PONG`) + Bash `run_in_background:true`
`sleep 2; echo BGTRY` + reply DONE.

Analysis helpers: `timeline.sh hooks.jsonl`, `jq -r -f outline-jsonl.jq <file>.jsonl` (structure-only outline).

## 3. Observations

### 3.1 On-disk layout (survey of 62 session files, 81 subagent files across 32 project dirs)

```
~/.claude/projects/<proj-slug>/
  <sessionId>.jsonl                               main transcript (isSidechain:false on every line)
  <sessionId>/subagents/agent-<agentId>.jsonl     one file per subagent (isSidechain:true on every line)
  <sessionId>/subagents/agent-<agentId>.meta.json
  <sessionId>/subagents/workflows/<wf_id>/agent-<agentId>.{jsonl,meta.json} + journal.jsonl   (Workflow tool)
  <sessionId>/subagents/model-calls/calls.jsonl.record
  <sessionId>/subagents/agent-<id>.forked-skill.json / .forked-skill.marker.json (rare)
  <sessionId>/tool-results/<id>.txt | mcp-<server>-blob-<ts>-<rand>.png|jpg   persisted large tool outputs / MCP images
  <sessionId>/custom-title.json, ccr-tip.json (rare)
  memory/*.md                                     auto-memory (per project)
/private/tmp/claude-<uid>/<proj-slug>/<sessionId>/tasks/<taskId>.output        background task output
/private/tmp/claude-<uid>/<proj-slug>/<sessionId>/started/                      (empty dir in our runs)
```

- `<proj-slug>` = realpath of cwd with `/` and `.` replaced by `-`
  (e.g. `-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo1`).
- `agentId` = `a` + 16 hex chars (all 81 files). Every line in `agent-<id>.jsonl` has `"agentId":"<id>"` matching the
  file name (12718/12718 user+assistant lines) and `sessionId` = the parent session id (76/76 files).
  First line has `parentUuid:null`; the subagent's first user line carries the parent's `promptId`.
- **No legacy layout found.** Zero `agent-*.jsonl` at project root; zero `isSidechain:true` lines in main files.
  Versions present: 2.1.307 … 2.1.346 (main files); subagent files exist from 2.1.314 to 2.1.346. So the
  `<session>/subagents/` layout is the only one ccx needs for the installed range. Older (pre-2.1.3xx) layouts are UNVERIFIED.

**meta.json fields** (union over 81 files; types): `agentType` str (`general-purpose`, `fork`, `web-fetch`,
`workflow-subagent`), `isBuiltIn` bool, `description` str, `toolUseId` str (absent for workflow / named-revived agents),
`spawnDepth` num, `requestShape` str (`background` | `foreground`), `requestNonInteractive` bool, `model` str,
`effort` str, `pickedEffortModel` str, `modelNotNamed` bool, `launchedWithDefaults` bool, `launchedOnNamedModel` bool,
`isFork` bool, `name` str, `worktreePath` str, `worktreeBranch` str, `spawnedWithWorktree` bool,
`worktreeCleanlyRemoved` bool, `revivedAt` num, `workflowPhase` str, `inWorkflowRun` bool,
**`finished` bool** (present only once done), **`stoppedByUser` bool**.
Distribution: `finished=true` 74, absent 7 (1 = our killed run), `stoppedByUser=true` 1.

Verbatim (run 1, after completion):

```json
{"agentType":"general-purpose","isBuiltIn":true,"launchedWithDefaults":true,"description":"pong check","toolUseId":"toolu_011EdeJ3EVh9KV1xwzFpW2Vt","spawnDepth":1,"requestShape":"background","requestNonInteractive":true,"model":"claude-haiku-5-5","modelNotNamed":true,"pickedEffortModel":"claude-haiku-5-5","finished":true}
```

**Parent ↔ subagent join** (verified on all 74 local metas that have `toolUseId`):
`meta.toolUseId` == `tool_use.id` of an assistant `tool_use` named **`Agent`** in `<session>.jsonl`, and that
tool_use's `tool_result` line has `toolUseResult.agentId` == file id → `74 tool=Agent result=y agentIdMatch=y`.
Tool name is always `Agent` locally (101 uses); **`Task` never appears** in 2.1.3xx data.

`toolUseResult` shapes for Agent (main file):

```
77  agentId,canContinueAgent,canReadOutputFile,description,isAsync,outputFile,prompt,resolvedModel,status   (status=async_launched)
11  agentId,agentType,canContinueAgent,content,...,status,toolStats,totalDurationMs,totalTokens,totalToolUseCount,usage  (status=completed, foreground)
 2  ... status=forked
```

Background Bash `toolUseResult`: `backgroundTaskId` (`b` + 8 base36 chars, 375/375), `backgroundOutputPath`
(`/private/tmp/claude-501/<slug>/<sid>/tasks/<taskId>.output`), `stdout`, `stderr`, `interrupted`, `isImage`,
`noOutputExpected`, optional `backgroundCwdHint`, `timedOutAfterMs`, `backgroundedForAgentReport`.

### 3.2 Entry types and content blocks (counts only)

Top-level `type` — main files: `attachment` 54883, `assistant` 26271, `user` 15303, `api-request` 11599,
`api-request-route` 8622, `last-prompt` 7623, `atis-latch` 7502, `mode` 7412, `session-owner` 7029,
`api-request-blob` 6582, `ai-title` 6358, `permission-mode` 6214, `system` 4222, `bridge-session` 3899, `pr-link` 3125,
`file-history-snapshot` 1878, `queue-operation` 1854, `data-flow-records` 1331, `agent-name` 1165, `custom-title` 1043,
`tools-used` 492, `file-history-delta` 429, `api-request-shape` 198, `cost-state` 151, `derived-from` 17,
`data-flow-incomplete` 11, `artifact-autoreact-ledger` 6, `continued-in` 1.
Subagent files: `attachment`, `assistant`, `user`, `api-request(-blob|-shape)`, `data-flow-*`, `fork-context-ref`
(13; keys `agentId,contextLength,parentLastUuid,parentSessionId`). **No `summary` or `progress` types exist.**

`system.subtype`: `stop_hook_summary` 1878, `turn_duration` 1874, `away_summary` 266, `local_command` 90,
`compact_boundary` 63, `informational` 34, `bridge_status` 14, `model_refusal_fallback` 1, `model_consent_fallback` 1,
`agents_killed` 1.

Assistant blocks: `tool_use` 17082, `thinking` 11810, `text` 5134. **One jsonl line per content block**; blocks of one
API message share `message.id` and are chained by `parentUuid` (run 2: `WwYHKz6G thinking` → `tool_use` → `tool_use`).
User content: `tool_result` 17086, plain string 2567, `text` 365, `image` 147.
`user.origin.kind`: `human` 1512, `task-notification` 492, `auto-continuation` 3, `peer` 2.
Relevant `attachment.type`s: `queued_command` 469 (`commandMode: task-notification|prompt`), `task_status` 33
(`taskType: local_bash|local_agent`, `status`, `outputFilePath`), plus ~40 bookkeeping types (hook_success, …).
`queue-operation`: `enqueue` (content = `<task-notification>…` 799 / plain 188), `dequeue`,
`remove reason=absorbed_mid_turn|delivered_to_agent`.
`<task-notification>` `<status>` values: `completed` 383, `failed` 39, `stopped` 28, plus `killed` (run 2 C).

### 3.3 Live hooks — run 1 (`claude -p`)

Timeline (ms since SessionStart; `timeline.sh`):

```
    0 SessionStart      source=startup
 1813 UserPromptSubmit
 3244 PreToolUse  Agent  tool_use_id=…FpW2Vt
 3274 SubagentStart      agent_id=af89cd99071b6f6ab agent_type=general-purpose
 3274 PostToolUse Agent  tool_response.status=async_launched, agentId=af89cd99071b6f6ab
 3430 PreToolUse  Bash   {command, run_in_background:true}
 3802 PostToolUse Bash   backgroundTaskId=bvyysqwcd
 4616 Stop               background_tasks=[af89…:subagent:running, bvyysqwcd:shell:running]
 4805 PreToolUse  Bash   agent_id=af89cd99071b6f6ab   (subagent's own tool call)
 7848 PostToolUse Bash   agent_id=af89cd99071b6f6ab
 8808 SubagentStop       agent_id=af89…, agent_transcript_path=…/subagents/agent-af89cd99071b6f6ab.jsonl
 8910 UserPromptSubmit   prompt="<task-notification>…<task-id>af89cd99071b6f6ab</task-id>…<status>completed</status>"
10911 Stop
11276 UserPromptSubmit   prompt="<task-notification>…<task-id>bvyysqwcd</task-id>…<status>completed</status>"
12233 Stop               background_tasks=[]
12804 SessionEnd         reason=other
```

Verbatim payload snippets:

```json
PreToolUse  {"tool_name":"Agent","tool_input":{"description":"pong check","prompt":"Run the bash command: …","subagent_type":"general-purpose"},"tool_use_id":"toolu_011EdeJ3EVh9KV1xwzFpW2Vt", …}
PostToolUse {"tool_response":{"isAsync":true,"status":"async_launched","agentId":"af89cd99071b6f6ab","description":"pong check","resolvedModel":"claude-haiku-5-5","prompt":"…","outputFile":"/private/tmp/claude-501/<SLUG>/875ea88d-…/tasks/af89cd99071b6f6ab.output","canReadOutputFile":true,"canContinueAgent":true}}
PostToolUse {"tool_name":"Bash","tool_input":{"command":"sleep 6; echo BGDONE","run_in_background":true},"tool_response":{"stdout":"","stderr":"","interrupted":false,"isImage":false,"noOutputExpected":false,"backgroundTaskId":"bvyysqwcd","backgroundOutputPath":"/private/tmp/claude-501/<SLUG>/875ea88d-…/tasks/bvyysqwcd.output"}}
SubagentStart {"session_id":"875ea88d-…","transcript_path":"~/.claude/projects/<SLUG>/875ea88d-….jsonl","cwd":"…","prompt_id":"c40ef0c5-…","agent_id":"af89cd99071b6f6ab","agent_type":"general-purpose","hook_event_name":"SubagentStart"}
SubagentStop  {…,"agent_id":"af89cd99071b6f6ab","agent_type":"general-purpose","hook_event_name":"SubagentStop","stop_hook_active":false,"agent_transcript_path":"~/.claude/projects/<SLUG>/875ea88d-…/subagents/agent-af89cd99071b6f6ab.jsonl","last_assistant_message":"PONG","background_tasks":[{"id":"af89cd99071b6f6ab","type":"subagent","status":"running","description":"pong check","agent_type":"general-purpose"},{"id":"bvyysqwcd","type":"shell","status":"running","description":"sleep 6; echo BGDONE","command":"sleep 6; echo BGDONE"}],"session_crons":[]}
Stop          {…,"last_assistant_message":"LAUNCHED","background_tasks":[…same two, status running…],"session_crons":[]}
```

Key facts:
- `SubagentStart` has **no `tool_use_id`**; only `agent_id`/`agent_type`/`prompt_id`. Join needs `PostToolUse(Agent).tool_response.agentId`.
- Hooks fired *inside* a subagent carry `agent_id` + `agent_type` but `transcript_path` = **parent** session file.
- `Stop` and `SubagentStop` carry **`background_tasks[]`** (`id`, `type: subagent|shell`, `status`, `description`,
  `agent_type`|`command`) — a free live snapshot of the background panel.
- In `-p` mode the process **does not exit until background work is done**; each completion is delivered as a new
  turn whose `UserPromptSubmit.prompt` is the `<task-notification>` XML.
- `--output-format stream-json` additionally emits `system` events `task_started` / `task_progress` / `task_updated` /
  `task_notification` / `background_tasks_changed` (with `tool_use_id`, `task_type: local_agent|local_bash`,
  `parent_task_id`, `owned_by_subagent`). Not usable by ccx (SPEC §0.2: TUI only), but confirms the internal model.
- `Notification` never fired (no permission prompt / idle wait occurred). UNVERIFIED here (covered by the permissions topic).

Background shell output file, completed vs killed (verbatim `od -c`):

```
bvyysqwcd.output: B G D O N E \n \n [ e x i t e d   w i t h   c o d e   0 ] \n
b7r7gfusd.output: \n [ k i l l e d ] \n
```

Agent task output is a **symlink to the subagent transcript**:

```
af89cd99071b6f6ab.output -> ~/.claude/projects/<SLUG>/875ea88d-…/subagents/agent-af89cd99071b6f6ab.jsonl
```

A subagent's own foreground Bash also briefly creates `tasks/<bXXXXXXXX>.output` (deleted after completion).

### 3.4 Live hooks — run 2 (interactive TUI in tmux)

Trust dialog for a new folder **defaults to "No, exit"**; needs `Down` then `Enter`. The user's statusline
(`statusline-1b.sh`) rendered normally under `--settings`.

Prompt A timeline (ms since prompt sent):

```
   20 UserPromptSubmit
 2998 PreToolUse  Agent  …n33dEu
 3231 PreToolUse  Bash   {command,description,run_in_background}
 3397 PostToolUse Agent  async_launched          3397 SubagentStart a9587675ec40dfc47
 3691 PostToolUse Bash   b5aff5u91
 4690 Stop               bg=[a958…:subagent:running, b5aff5u91:shell:running]
 4997 PreToolUse  Bash   agent_id=a958…   8114 PostToolUse Bash agent_id=a958…
 9169 PreToolUse  SubagentHandback  agent_id=a958…  tool_input={"message":"PONG"}
 9393 UserPromptSubmit   prompt="<agent-message from=\"a9587675ec40dfc47\">…"
 9443 SubagentStop       a958…
10968 Stop               bg=[b5aff5u91:shell:running]
11698 UserPromptSubmit   prompt="<task-notification>…<task-id>b5aff5u91</task-id>…<status>completed</status>…"
18541 Stop               bg=[]
```

Differences vs `-p`:
- In the TUI the subagent ended with a **`SubagentHandback` tool call**; the parent receives it as a user line with
  `origin.kind:"peer"` / `UserPromptSubmit` prompt `<agent-message from="<agentId>">`. The agent's
  `<task-notification>` was still written to the main jsonl but **transcript-only** (`queueTranscriptOnly:true`,
  no `UserPromptSubmit`). So `UserPromptSubmit` is *not* a reliable "agent finished" signal; the transcript is.
- When the TUI is idle, a background completion immediately starts a new turn (`UserPromptSubmit` with the
  notification ~0.1 s after the `.output` trailer was written). When busy, it is queued
  (`queue-operation enqueue`) and either delivered later as a user line or absorbed mid-turn as an
  `attachment.queued_command` (`commandMode:"task-notification"`) — corpus: 326 `remove reason=absorbed_mid_turn`.
  There is **no dedicated hook** for background completion; the closest is that UserPromptSubmit.

Prompt B: the model did not pass `run_in_background:false` (tool_input had only `description,prompt,subagent_type`);
the agent ran async (`status:async_launched`). Foreground agents (`requestShape:"foreground"`, `toolUseResult.status:"completed"`)
exist in 17 historical metas; they were forced in run 3 (§3.4b).

Prompt C (kill mid-run):

```
 1841 PreToolUse Agent   2086 PreToolUse Bash(bg)   2533 SubagentStart a9b984f68af18e15e
 6279 PreToolUse Bash agent_id=a9b9… {"command":"sleep 120; echo LATE","run_in_background":true}  -> bixglsn35
 8796 SubagentStop a9b9…  bg=[a9b9…:subagent:running, b7r7gfusd:shell:running, bixglsn35:shell:running]
10810 Stop               bg=[b7r7gfusd:shell:running, bixglsn35:shell:running]
15266 tmux kill-server
15538 SessionEnd reason=other
```

- `SubagentStop` fired although the agent's **task stayed `running`** (it had a live background child). The
  `<note>` inside notifications states it: "A task-notification fires each time this agent stops with no live
  background children of its own … the same task-id may notify more than once."
- On SIGHUP Claude wrote best-effort records: `queue-operation enqueue` with
  `<task-id>b7r7gfusd</task-id>…<status>killed</status>` (and same for `bixglsn35`, delivered to the subagent as a user
  line prefixed with `[SYSTEM NOTIFICATION - NOT USER INPUT]…<task-notification>`), `.output` files got `[killed]`.
- **No terminal record for the agent itself**; its `meta.json` was rewritten **without `finished`**:

```json
{"agentType":"general-purpose",…,"description":"long sleeper","toolUseId":"toolu_01FB4CoVKXTE6ENaaFXehrn2","spawnDepth":1,"requestShape":"background","requestNonInteractive":true,"model":"claude-haiku-5-5","pickedEffortModel":"claude-haiku-5-5","modelNotNamed":true}
```

- No orphaned `sleep 120` processes survived (`pgrep -f 'sleep 120'` empty): bg shells are children of `claude`
  (`/bin/zsh -c source ~/.claude/shell-snapshots/…`) and die with it.

### 3.4b Live hooks — run 3 (foreground Agent, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`)

```
    0 SessionStart
 1870 UserPromptSubmit
 4235 PreToolUse  Agent  …D3EFej
 4255 SubagentStart      a887638d3e6a096e8
 5800 PreToolUse  Bash   agent_id=a887…   8239 PostToolUse Bash agent_id=a887…
 9104 SubagentStop       a887…  background_tasks=[]
 9139 PostToolUse Agent  …D3EFej           <- AFTER SubagentStop (35 ms)
12215 PreToolUse  Bash   {"command":"sleep 2; echo BGTRY","description":"…"}   (no run_in_background key)
14263 PostToolUse Bash   stdout="BGTRY", keys=interrupted,isImage,noOutputExpected,stderr,stdout (no backgroundTaskId)
15371 Stop               background_tasks=[]
15963 SessionEnd
```

Verbatim:

```json
PostToolUse(Agent).tool_response = {"status":"completed","agentId":"a887638d3e6a096e8","agentType":"general-purpose", … keys: adviceNotes,agentId,agentType,canContinueAgent,content,harnessNoteCount,harnessSectionHash,harnessTailCount,prompt,resolvedModel,status,toolStats,toolsUsed,toolsUsedLine,totalDurationMs,totalTokens,totalToolUseCount,usage}
meta.json = {"agentType":"general-purpose","isBuiltIn":true,"description":"fg check","toolUseId":"toolu_017bk4FTVadVtzoTJoD3EFej","spawnDepth":1,"requestShape":"foreground","requestNonInteractive":true,"model":"claude-haiku-5-5","modelNotNamed":true,"pickedEffortModel":"claude-haiku-5-5","finished":true}
```

- Foreground order: `PreToolUse(Agent)` → `SubagentStart` → (subagent's own tool hooks, with `agent_id`) →
  `SubagentStop` → `PostToolUse(Agent)` with `status:"completed"` and the full result. No `isAsync`/`outputFile` keys.
- **No `<task-notification>` is written for a foreground agent** (no `queue-operation` with a notification, no
  `origin.kind:"task-notification"` user line). Its close signal is `PostToolUse(Agent)` / the `tool_result` line
  (`toolUseResult.status:"completed"`) plus `meta.json.finished:true`.
- `tasks/<agentId>.output` → subagent transcript symlink still exists for foreground agents.
- With background tasks disabled, the Bash tool **has no `run_in_background` parameter**: the model's call ran
  synchronously and `tool_response` has no `backgroundTaskId`. So ccx must not assume every session can produce
  bg shells (users may set this env var).
- **False-positive hazard:** `grep '<task-notification>'` on this main jsonl hits 2 lines that are *not* notifications:
  `type:"api-request-shape"` (line 24) and `type:"attachment", attachment.type:"prompt_snapshot"` (line 45). Both embed
  tool descriptions containing the literal text "`<task-notification>` arrives when the workflow completes". A
  "regex anywhere in the line" tailer would create phantom notifications.

### 3.5 Flush timing (run 1, ms since SessionStart; 200 ms poll)

```
 3244 hook PreToolUse(Agent)
 3430 subagents/agent-af89….meta.json created (307 B) + agent-af89….jsonl created with 15 lines
 4805 hook PreToolUse(Bash, agent)   -> 4955 agent jsonl 16 lines (tool_use line)
 7848 hook PostToolUse(Bash, agent)  -> 8011 agent jsonl 28 lines (tool_result + attachments)
 8808 hook SubagentStop              -> 8882 meta.json rewritten (323 B, +"finished":true), jsonl 29 lines
 9974 tasks/bvyysqwcd.output 0 -> 29 B (trailer written at exit)
```

Lines are appended per event within ≤ ~200 ms of the corresponding hook (the poll interval). Assistant text is
written once the content block is complete (no token streaming). The TUI writes the main jsonl at the first prompt
(131 ms after send); `-p` wrote its first 30 lines at ~2 s. Lines are large (main file ~316 KB after 30 lines because
of `api-request-blob`), so tailers must read incrementally by byte offset and buffer partial lines.

### 3.6 Coexistence with the user's hooks / settings

`--settings` **merges** with user settings: every `stop_hook_summary` in run 1 shows `hookCount:4` with commands
from user settings (Orca), our `--settings` file, and two plugin hooks:

```json
{"hookCount":4,"cmds":["if [ -z \"${HOME-}\" ]; then case \"${OSTYPE-}\" in ms","~/Desktop/Undercut/docs/poc/scripts/subag","cd \"$PWD\" && [ -d wiki ] && [ -d .git ] && git dif","${CLAUDE_PLUGIN_ROOT}/scripts/on-stop.sh"],"hookErrors":0}
```

The user statusLine still rendered in the TUI. Orca's `claude-hook.sh` (read only) prints `{}` and exits 0 unless
`ORCA_AGENT_HOOK_PORT`, `ORCA_AGENT_HOOK_TOKEN` and `ORCA_PANE_KEY` are all set (`if [ -z "$ORCA_AGENT_HOOK_PORT" ] || … then spool_hook_event; exit 0`;
the spool is also gated on `ORCA_AGENT_HOOK_ENDPOINT`/`ORCA_PANE_KEY`). Every hook (ours included) shows up as an
`attachment.hook_success` line (`hookEvent`, `hookName` e.g. `PreToolUse:Agent`, `toolUseID`, `command`, `durationMs`).
Note a plugin `SessionStart` prompt-type hook errors on every start (`hook_non_blocking_error`); not ccx's concern.
User settings register no `Notification` hook.

## 4. Conclusions

1. **Subagent transcripts (M0 bullet 2):** `~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl`
   + `agent-<agentId>.meta.json`, also nested under `subagents/workflows/<wf>/` for Workflow-run agents. Same
   `sessionId` as the parent; every line has `agentId` and `isSidechain:true`. This is the only layout in all local
   data (2.1.307–2.1.346). Sidechain lines are *not* mixed into the main file.
2. **Tool name is `Agent`** (never `Task` in 2.1.3xx). Hooks should match `Agent|Task` for safety.
3. **Join keys:** `tool_use_id` (PreToolUse/PostToolUse, `meta.toolUseId`, `<tool-use-id>` in notifications)
   ↔ `agentId` (`PostToolUse.tool_response.agentId`, `toolUseResult.agentId`, SubagentStart/Stop `agent_id`,
   file name, `<task-id>`) ↔ transcript (`SubagentStop.agent_transcript_path`, or derive
   `dirname(transcript_path)/<sessionId>/subagents/agent-<agentId>.jsonl`; also `tasks/<agentId>.output` symlink).
4. **Agents are async by default** in 2.1.346: `PostToolUse(Agent)` returns immediately with `status:"async_launched"`.
   `SubagentStop` = "the agent's turn ended", not "the task is done" (it can fire while children run, and again after
   a resume). The authoritative close is a `<task-notification>` with terminal `<status>` (`completed|failed|stopped|killed`)
   and/or `meta.json.finished:true`.
   **Foreground agents** (run 3) are the opposite: `SubagentStop` then `PostToolUse(Agent)` with `status:"completed"`
   ~35 ms later; no `<task-notification>` ever. `PostToolUse.tool_response.status` tells which case applies.
5. **Background shells:** id `b`+8 chars (`backgroundTaskId`), output at
   `/private/tmp/claude-<uid>/<slug>/<sessionId>/tasks/<id>.output`, ending with `[exited with code N]` or `[killed]`.
   Completion appears in the transcript as `<task-notification>` (user line, `queued_command` attachment, or
   `queue-operation` content). No hook fires specifically for it; `UserPromptSubmit` sees it only when delivered as a turn.
   `Stop`/`SubagentStop.background_tasks[]` gives a snapshot of running tasks.
6. **Crash:** killing tmux kills claude and all its bg shells (no orphans). Shells may get a `killed` notification
   written; in-flight agents get nothing — `meta.json` lacks `finished`. ccx must infer `interrupted`.
7. **Tailing:** files are appended per event with sub-200 ms latency — tail-friendly. Assistant messages are split
   one-block-per-line.

## 5. Recommended design for ccx

### 5.1 Normalized message model (tailer output)

Common fields from every user/assistant/system line: `uuid`, `parentUuid`, `sessionId`, `agentId?` (subagent files),
`isSidechain`, `timestamp`, `cwd`, `gitBranch`, `version`, `promptId?`.

| ccx kind | Source |
|---|---|
| `user_prompt` | `type:"user"`, `message.content` string or `[text,image]`, `origin.kind` absent/`"human"`, not `isMeta`, not `isCompactSummary`, no `tool_result`, text not starting with `<task-notification>`/`<agent-message`/`<command-name>`/`<local-command-` |
| `assistant_text` | `type:"assistant"`, `message.content[].type=="text"`; group lines by `message.id` (model `message.model`, `message.stop_reason`, `message.usage`) |
| `thinking` | `message.content[].type=="thinking"` (`.thinking` may be empty/redacted; `thinkingDurationMs` top-level) |
| `tool_use` | `message.content[].type=="tool_use"` → `{id, name, input}` |
| `tool_result` | `type:"user"`, `message.content[].type=="tool_result"` → `{tool_use_id, content, is_error}` + top-level `toolUseResult` (structured; `agentId`, `backgroundTaskId`, …), `sourceToolAssistantUUID` |
| `task_notification` | regex `<task-notification>…</task-notification>` **only** in these fields: user string/text content (`origin.kind:"task-notification"`, or prefixed `[SYSTEM NOTIFICATION - NOT USER INPUT]` in subagent files), `attachment.queued_command.prompt` (`commandMode:"task-notification"`), or `queue-operation` (`operation:"enqueue"`).content. Never grep whole lines: `api-request-shape` and `attachment.prompt_snapshot` contain the literal tag inside tool descriptions (run 3). Require a `<task-id>` child. Fields: `task-id`, `tool-use-id`, `output-file`, `status`, `summary`, `result?`, `usage{subagent_tokens,tool_uses,duration_ms}?`. Dedupe by `(task-id,status,usage)` |
| `agent_message` | user line `origin.kind:"peer"` (`origin.from/name/senderTaskId`) / text `<agent-message from="<agentId>">` (SubagentHandback) |
| `subagent_link` | `tool_use` name `Agent`/`Task` + matching `toolUseResult.agentId` → child transcript |
| `compact_boundary` | `type:"system", subtype:"compact_boundary"` (`compactMetadata{trigger,preTokens,postTokens,…}`, `logicalParentUuid`); following user line with `isCompactSummary:true` |
| `turn_end` | `system/turn_duration` (`durationMs`,`messageCount`), `system/stop_hook_summary` |
| `local_command` | `system/local_command` and user `<command-name>`/`<local-command-stdout>` |
| `system_info` | `system` subtypes `informational`, `away_summary`, `agents_killed`, `model_*_fallback`, api errors (`assistant.isApiErrorMessage`) |
| metadata (not messages) | `ai-title.aiTitle`, `custom-title.customTitle`, `agent-name.agentName` (thread title hints), `last-prompt.leafUuid`, `permission-mode`, `mode`, `cost-state`, `derived-from`/`continued-in` (fork/continuation hints), `fork-context-ref` (subagent forks) |
| ignore | `attachment` (other types), `api-request*`, `data-flow-*`, `file-history-*`, `atis-latch`, `session-owner`, `bridge-session`, `pr-link`, `tools-used`, `artifact-autoreact-ledger` |

Parse defensively: unknown `type`s are frequent (≈30 seen) and change between minor versions.

### 5.2 Agent row rules (SPEC §3 `Agent{id=tool_use_id,…}`)

Create:
- `PreToolUse` with `tool_name ∈ {Agent, Task}` → row `{id: tool_use_id, kind:"subagent", label: tool_input.description,
  status:"starting", parentAgentId: payload.agent_id ?? null}` (nested agents carry `agent_id`).
- `PreToolUse` `Bash` with `tool_input.run_in_background==true` → row `{id: tool_use_id, kind:"shell",
  label: tool_input.description ?? command, status:"starting", ownerAgentId: payload.agent_id}`.
- Attach ids on `PostToolUse`: Agent → `tool_response.agentId`, `outputFile`, status `running` if
  `status:"async_launched"`, or **close as `done`** if `status:"completed"` (foreground; arrives right after
  `SubagentStop`, no notification will follow — verified run 3); Bash → `tool_response.backgroundTaskId`, `backgroundOutputPath`.
  `transcriptPath = dirname(transcript_path)/<session_id>/subagents/agent-<agentId>.jsonl`.
- `SubagentStart` → mark `running` by `agent_id` (no tool_use_id in payload; match via the agentId from PostToolUse,
  which arrives in the same ms — buffer either order).
- Tailer fallback (sessions started outside ccx / missed hooks): `tool_use` Agent/Bash(run_in_background) +
  `toolUseResult` gives the same data; also a new `subagents/agent-*.meta.json` (`toolUseId`, `description`, `agentType`).

Close:
- `<task-notification>` with `<task-id>` = agentId/backgroundTaskId (or `<tool-use-id>` = row id):
  `completed`→done, `failed`→failed, `stopped`→stopped (user), `killed`→interrupted/killed. Keep listening — an agent
  can be resumed and notify again (reopen on a later `SubagentStart` with the same `agent_id`).
- `meta.json.finished:true` (and `stoppedByUser:true`) as a corroborating file signal.
- `SubagentStop` → set `idle/agent_turn_ended` only (do not close), but refresh all rows from `background_tasks[]`.
- `Stop`/`SubagentStop.background_tasks[]`: any open row of this session missing from the list after a `Stop` → done
  (reconcile; covers missed notifications).
- `.output` trailer `[exited with code N]` / `[killed]` as last-resort for shells.

Interrupted (SPEC §4.6): on `SessionEnd`, on daemon recovery, or when the thread's `claude` pid / tmux window is gone,
every open row of that session → `interrupted` (unless a terminal notification is found when re-reading the jsonl).

### 5.3 Tailer globs

```
~/.claude/projects/*/*.jsonl                                   main sessions
~/.claude/projects/*/*/subagents/**/agent-*.jsonl              subagents (incl. workflows/<wf>/)
~/.claude/projects/*/*/subagents/**/agent-*.meta.json          agent metadata (rewritten in place; re-read on change)
/private/tmp/claude-<uid>/*/*/tasks/*.output                   optional: live bg shell output (skip symlinks = agents)
```

Use byte offsets + partial-line buffering; one watcher per session dir is enough because `transcript_path` comes in
every hook. Prefer `$TMPDIR`-independent discovery via `toolUseResult.backgroundOutputPath` rather than hard-coding
`/private/tmp/claude-<uid>`.

### 5.4 Hook install notes

- Register `PreToolUse`/`PostToolUse` with matcher `Agent|Task|Bash` (Bash filtered in-script on `run_in_background`),
  plus `SubagentStart`, `SubagentStop`, `Stop`, `SessionEnd`, `UserPromptSubmit` (it also sees notifications as turns).
- Hooks are additive with the user's Orca/plugin hooks; ccx hooks must print nothing (or `{}`) and exit 0 fast.

## 6. Open issues

- Foreground Agent ordering is verified only with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` (run 3). Whether a
  foreground agent chosen by the model in a normal session (17 historical metas) behaves identically is assumed, not re-run.
- Foreground agent interrupted mid-run (Esc / crash): would `PostToolUse(Agent)` fire with another status, or
  `PostToolUseFailure`? UNVERIFIED; the generic `interrupted` rule covers it.
- `Notification` hook payload not exercised here (UNVERIFIED in this topic).
- What `claude --resume` does with tasks that were in flight at crash (re-notify? `system/agents_killed`?) — UNVERIFIED
  (not run, to save quota; corpus has 1 `agents_killed` line).
- SIGKILL of claude (vs SIGHUP from `tmux kill-server`) likely leaves no `killed` records — UNVERIFIED.
- `tool-results/<bXXXXXXXX>.txt` (47 files named like bg task ids) look like persisted large bg outputs — semantics UNVERIFIED.
- The meta.json of the killed agent shrank from 325 B to 309 B at shutdown (a 16-byte field such as `,"finished":true`
  may have been written at `SubagentStop` and removed on kill) — not captured; treat `finished` as authoritative only
  together with a terminal notification.
- `SubagentHandback` / `<agent-message>` appeared only in the TUI run; whether it is always used interactively is UNVERIFIED.

## 7. Side effects / leftovers (for the user to delete)

Session files created by these experiments (left in place as instructed):

- `~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo1/` (session `875ea88d-a73a-4351-8f62-3773eebdff74` + `subagents/`)
- `~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo2/` (session `7ee60c2a-9067-4f78-a207-177e212fa875` + 3 subagents + `memory/`)
- `~/.claude/projects/-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo3/` (session `90662067-fc9c-461c-bf79-7046749240b9` + 1 subagent; run 3)
- `/private/tmp/claude-501/-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo1/`, `…-repo2/`, `…-repo3/` (task outputs)
- Accepting the TUI trust dialog added `projects["…/scratchpad/m0/subagents/repo2"].hasTrustDialogAccepted=true` to `~/.claude.json` (written by Claude Code, not by us).
- A shell snapshot under `~/.claude/shell-snapshots/` was created by the TUI session.

Cleanup done: tmux server `ccxpoc-sa` killed, claude pid 87715 gone, watcher processes killed (run 3 found a
surviving perl child of `watch-files.sh`; the script now `exec`s perl so killing the recorded pid stops it), scratch
repos `repo1..3` removed. Hook logs remain in the scratch dir `run1/ run2/ run3/` (not in the repo).
