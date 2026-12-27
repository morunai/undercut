# `@ccx/hooks` — hook transport, statusline wrapper, installer

SPEC §4.2 (hooks), §4.4 (statusline relay), §4.5 (CLAUDE.md line), §0.4 / §0.8.

| Piece                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bin/ccx-hook <Event>`    | POSIX sh + curl. Reads hook JSON on stdin, POSTs it unchanged to `$CCX_DAEMON_URL/v1/hooks/<Event>`. Always exits 0, never writes stdout/stderr, gives up after 0.3 s connect / 0.5 s total.                                                                                                                                                                                                                                                    |
| `bin/ccx-relay`           | What `ccx-hook` and `ccx-statusline` do, in one perl process without modules. Both scripts start it when macOS has perl and are the fallback without; the commands of launched sessions run it directly. The same tests run against all three.                                                                                                                                                                                                  |
| `bin/ccx-permission-hook` | The blocking `PermissionRequest` hook (ADR 0001 D12–D16). Exits at once with no output without `CCX_THREAD_ID` (Q6); otherwise POSTs stdin to `/v1/hooks/PermissionRequest`, waits for the daemon's long-poll answer (curl `--max-time 590`), and prints a decision verbatim. Any error, timeout, `{}` or non-2xx prints nothing, so the TUI prompt stays (S4). SIGTERM (terminal No/Esc) kills curl at once so the daemon sees the disconnect. |
| `bin/ccx-statusline`      | Statusline wrapper. Buffers stdin once, relays it in the background to `/v1/statusline`, then `exec`s your original statusline command with the identical bytes, so its stdout / stderr / exit code are unchanged.                                                                                                                                                                                                                              |
| `bin/ccx-install`         | `install` / `uninstall` / `status` for a Claude Code `settings.json` (+ optional `CLAUDE.md`, `$CCX_HOME/mcp.json`). Dry run by default. Needs `bun`. `ccx install` (apps/daemon) is the same library behind the main CLI.                                                                                                                                                                                                                      |
| `src/installer.ts`        | The installer as a library (`planInstall`, `planUninstall`, `applyPlan`, `getStatus`, `renderPlan`, `renderMcpConfig`). Hook list = `HOOK_REGISTRATIONS` from `@ccx/protocol`.                                                                                                                                                                                                                                                                  |

Wire format for the daemon: [API_CONTRACT.md](API_CONTRACT.md).

## What gets installed

`ccx-install install --apply` changes `settings.json` like this:

- **Hooks.** One matcher group per entry of `HOOK_REGISTRATIONS` (`@ccx/protocol`, SPEC §4.2 as amended):
  `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Notification`, `Stop`, `PreToolUse` and `PostToolUse`
  (matcher `Agent|Task|Bash`, Q7), `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact`, and
  `PermissionRequest` (matcher `*`). Each group is **appended after** whatever is already there:

  ```json
  { "hooks": [ { "type": "command", "timeout": 5,
                 "command": "[ ! -r /path/to/bin/ccx-hook ] || exec /bin/dash /path/to/bin/ccx-hook Stop # ccx:managed" } ] }
  { "matcher": "*", "hooks": [ { "type": "command", "timeout": 600,
                 "command": "[ ! -r /path/to/bin/ccx-permission-hook ] || exec /bin/dash /path/to/bin/ccx-permission-hook # ccx:managed" } ] }
  ```

  `timeout: 5` on the non-blocking hooks is only a backstop: the script itself gives up after 0.3 s connect /
  0.5 s total (HOOK_TOTAL_TIMEOUT_MS). `PermissionRequest` gets `timeout: 600`; the hook's curl gives up at 590 s and
  the daemon answers `{}` at 580 s (DECISIONS 2026-12-13, D15). The TUI prompt is on screen the whole time; the
  first answer wins (D14).
  Existing entries (e.g. Orca's hooks on every event) stay byte-identical, in their original order, and run first.
  The trailing `# ccx:managed` shell comment is the tag: uninstall removes exactly the commands that carry it,
  and nothing else. If you put your own command into our group, uninstall keeps it. Re-installing over an older
  install (matcher `*`, no PermissionRequest) updates our groups in place.
  The `[ ! -r … ] ||` guard makes a command exit 0 when its script is gone (an uninstall, a deleted checkout): a
  running claude keeps the commands it started with, and exit 2 would block it. Commands written before the guard
  still count as current.
- **Statusline.** `statusLine.command` becomes `[ ! -r …/ccx-statusline ] || exec /bin/dash …/ccx-statusline # ccx:managed`; other `statusLine`
  fields (e.g. `padding`) are kept. The original `statusLine` object is stashed in `$CCX_HOME/statusline.original.json`
  (for exact restore) and its command in `$CCX_HOME/statusline.original.cmd` (read by the wrapper). With no existing
  statusline the wrapper only relays and prints nothing. Skip all of this with `--no-statusline`.
  Only one settings file can have its statusline wrapped per `$CCX_HOME`; a second one is refused.
- **CLAUDE.md** (only with `--claude-md <path>`): appends

  ```
  <!-- ccx:begin rename-thread -->
  If the `rename_thread` tool is available, call it with a short title after you understand the task.
  <!-- ccx:end rename-thread -->
  ```

  once; uninstall removes the block (and the blank line it added).
- **MCP config** (default on, `--no-mcp` skips it): `$CCX_HOME/mcp.json` (0600), the file the daemon passes as
  `claude --mcp-config` to every claude it launches (ADR 0001 D33). ccx never runs `claude mcp add` and never edits
  `~/.claude.json`. It holds no token and no env:

  ```json
  { "mcpServers": { "ccx": { "command": "/abs/bun",
      "args": ["--cwd=/repo/packages/mcp", "--no-env-file", "run", "/repo/packages/mcp/src/index.ts"] } } }
  ```

  `--cwd` + `--no-env-file` keep bun from loading a `bunfig.toml` preload or `.env` from the repo claude runs in.
  Uninstall removes it (not with `--no-mcp`, and only if it holds nothing but the ccx server); the daemon writes it
  again before it starts a claude.
- **`--harden`** (opt-in, ADR 0002 H6): adds `permissions.deny` rules `Read(//<CCX_HOME>/**)` and
  `Edit(//<CCX_HOME>/**)`. The rules ccx added are recorded in `$CCX_HOME/harden.json`; uninstall removes exactly
  those (a rule you already had is never touched). Best effort: they do not stop `Bash(cat …)`.
- Never written: `permissions.defaultMode` / `--permission-mode` (Q9), an MCP allow rule (Q13), trust flags (Q12),
  persistent allow rules (ADR 0002 D15).
- `CCX_HOME=...` is prefixed to the commands only if you install with a non-default `--ccx-home` / `$CCX_HOME`.
- `/bin/dash` is used as the interpreter when present (3 ms faster per call than macOS `/bin/sh`, see below);
  `--shell none` runs the scripts via their `#!/bin/sh` shebang instead.

Guarantees (all covered by `test/installer.test.ts`):

- Default is a **dry run** that prints a unified diff of every file it would touch; `--apply` writes.
- Idempotent: a second `install` plans zero changes and writes nothing (no new backup).
- `install` then `uninstall` restores the settings file **byte-for-byte** (for files in standard `JSON.stringify` layout;
  indentation — 2 spaces, tabs, … — and the trailing newline are detected and kept either way).
- Before writing, a backup `settings.json.ccx-backup-<UTC timestamp>` is made next to the file.
- Writes are atomic (temp file in the same dir, fsync, rename), keep the file mode, and follow a symlinked
  `settings.json` (dotfiles) to its target instead of replacing the link.
- Malformed JSON, or `hooks` / `hooks.<Event>` / `statusLine` with the wrong type: refuse, write nothing, exit 1.
- If the file changes between planning and writing (e.g. Claude Code rewrote it), refuse and ask to re-run.
- Unknown keys and key order are preserved. Nothing outside the given `--settings` / `--ccx-home` / `--claude-md`
  paths is read or written; tests only use temp dirs.

## Hooks for claude launched by the daemon

`ccx install` is for sessions started anywhere. Claude processes the daemon launches do not need it: they get the
same hooks through `claude --settings $CCX_HOME/launch-settings.json` (written by the daemon at start,
`renderLaunchSettings`), whose commands run `ccx-relay` directly, from Claude Code 2.1.152 on without a shell, and end in `--ccx-launch`, plus `CCX_LAUNCH_HOOKS=1` in their env. When both
are present, the globally installed copy (no `--ccx-launch`) sees the env marker and stands down, so nothing is
reported twice. The `--settings` file also carries the statusline relay (`ccx-statusline --ccx-launch`), which runs
the user's own `statusLine` command: the daemon copies it from their settings.json to
`$CCX_HOME/launch-statusline.cmd` before each launch, so the TUI shows what it showed and the app gets context and
rate-limit meters without `ccx install`. A `statusLine` that is already the `ccx install` wrapper is left alone (it
relays already); with none, the relay prints nothing.

## Install / verify / uninstall

```sh
cd packages/hooks && bun install
# Install from a checkout that will stay put: settings.json stores absolute paths to bin/.

bin/ccx-install install                                   # dry run: shows the diff
bin/ccx-install install --apply --claude-md ~/.claude/CLAUDE.md
bin/ccx-install status                                    # ok / outdated / missing per event, statusline state
```

Options: `--settings <path>` (default `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`),
`--ccx-home <path>` (default `$CCX_HOME` or `~/.ccx`), `--bin-dir <path>`, `--shell <path|none>`,
`--claude-md <path>`, `--no-statusline`, `--no-mcp`, `--mcp-entry <path>`, `--harden`, `--apply`.

Verify by hand with a fake daemon (does not need the real one):

```sh
# terminal 1: print what arrives (no token check)
bun -e 'Bun.serve({port: 47800, hostname: "127.0.0.1", async fetch(r) {
  console.log(r.method, new URL(r.url).pathname, r.headers.get("x-ccx-thread-id"), (await r.text()).slice(0, 120));
  return new Response(null, {status: 204}) }})'
# terminal 2: any claude session; SessionStart / UserPromptSubmit / Stop ... show up in terminal 1.
```

Or directly: `echo '{"x":1}' | CCX_THREAD_ID=t1 bin/ccx-hook Stop; echo $?` → `0`, no output.

Uninstall (same flags you installed with):

```sh
bin/ccx-install uninstall                                 # dry run
bin/ccx-install uninstall --apply --claude-md ~/.claude/CLAUDE.md
```

This removes every `# ccx:managed` command (dropping groups / event keys / the `hooks` object only if that left them
empty), restores the stashed `statusLine` exactly (or removes it if there was none), deletes the stash, and removes the
CLAUDE.md block. A backup is written first. Restore any backup with `cp settings.json.ccx-backup-<ts> settings.json`.

## Failure behaviour

| Situation                                                             | `ccx-hook`                              | `ccx-statusline`                                                 |
| --------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------- |
| daemon down (connection refused)                                      | exit 0, silent, ~8 ms                   | original output unchanged, relay dropped                         |
| daemon hung (accepts, never answers)                                  | exit 0, silent, ≤ ~0.52 s for all of it | unchanged; the relay is a detached background job, not waited on |
| daemon frozen, its queue of connections full                          | exit 0, silent, ~0.32 s                 | unchanged, ~15 ms later                                          |
| daemon returns 4xx / 5xx                                              | exit 0, silent                          | unchanged                                                        |
| token file missing / empty / non-token characters                     | no request, exit 0                      | no relay; stdin goes straight to the original command            |
| malformed / empty / binary stdin                                      | forwarded byte-for-byte, exit 0         | passed through byte-for-byte                                     |
| `CCX_THREAD_ID` unset (plain terminal)                                | sent without `X-Ccx-Thread-Id`          | same                                                             |
| `CCX_THREAD_ID` with header-injection chars                           | header omitted, still sent              | same                                                             |
| missing / odd / unknown event name, `PermissionRequest`, `Statusline` | no request, exit 0                      | —                                                                |
| neither perl nor `curl`                                               | exit 0, silent                          | output unchanged                                                 |
| `CCX_DAEMON_URL` not loopback `http://…:<port>`                       | no request, exit 0                      | no relay, output unchanged                                       |
| stashed original is the wrapper itself                                | —                                       | no recursion (`CCX_STATUSLINE_WRAPPED` guard), prints nothing    |

Secrets: `ccx-relay` reads the token itself and starts nothing. In the scripts it is read with shell builtins and handed to curl as a header file on an inherited fd
(`-H @/dev/fd/5` fed by a here-document), so it never appears in `argv` / `ps` (tested with a fake `curl`).
It is never printed. `-q` makes curl ignore `~/.curlrc`; `--noproxy '*'` keeps it off any proxy.
`CCX_DAEMON_URL` is accepted only as loopback `http://127.0.0.1|localhost|[::1]:<port>`; any other value (another
host, a path, `user@host` tricks, https) means no request at all, so a hostile environment (e.g. a repo's
`.claude/settings.json` `"env"`) cannot redirect the token off the Mac. `-H 'Expect:'` disables curl's
100-continue handshake for bodies > 1 MiB (large `PostToolUse` payloads), which otherwise stalls until `--max-time`
against servers that don't answer 100 and silently drops the event.
Note: under bash-as-`/bin/sh`, here-documents are backed by a short-lived `0600` temp file in `$TMPDIR`
(per-user on macOS); dash uses a pipe. The statusline wrapper buffers stdin in an unlinked `mktemp` file.

## Latency

### `ccx-relay` (2026-12-27)

`curl` alone takes longer to load than a whole hook has to: `/usr/bin/curl --version` 6 ms and 4 ms of CPU. Hooks run
twice per command and for every batch of a reply, the statusline several times a second, so this was most of what ccx
cost while Claude worked. `bun scripts/perf/process-cost.ts --runs 80`, wall time and CPU per call, run as Claude Code
runs it: through `/bin/sh -c`, which alone takes 3.5 ms and 2.2 ms of CPU, or without a shell (below):

|                                                       |      sh + curl |    `ccx-relay` | `ccx-relay`, no shell |
| ----------------------------------------------------- | -------------: | -------------: | --------------------: |
| hook, wall p50 / p95                                  | 11.2 / 12.8 ms |   7.0 / 7.8 ms |          3.2 / 3.7 ms |
| hook, CPU                                             |         7.8 ms |         5.3 ms |                2.6 ms |
| statusline and the user's own command, wall p50 / p95 | 13.6 / 15.7 ms | 11.9 / 14.3 ms |                     - |

**Without a shell.** Launch settings give a hook as `"command": ".../ccx-relay", "args": ["Stop", "--ccx-launch"]`, which
Claude Code starts directly (its "exec form", 2.1.139). They do so together with the hooks for live text, so from 2.1.152
on; older claudes, `ccx install`, the permission hook and the statusline (which has no such form) keep the shell. Two
things differ from the shell form:

- When the script is gone (`ccx uninstall --purge` while a claude still runs), that claude says that the hook failed to
  start; it does not block.
- Nothing sets `PERL_BADLANG`, so perl warns on stderr when the locale does not exist. Claude Code does not show the
  stderr of a hook that exits 0.

Tried and not used:

- **zsh** (`zsh/net/tcp`): starts in 3 ms, but a hook through its `ztcp` takes 5 ms of CPU (looking up the address,
  probably).
- **bash** (`/dev/tcp`): as fast as perl for 1 KB, but it reads a pipe byte by byte: 10 ms for 40 KB. No NUL bytes, no
  timeout for the connection.
- **`use strict`, `Socket.pm`** in the relay: 0.2 ms and 3.5 ms of CPU per call.

Apple may leave perl out of a later macOS: then the scripts are used, as before.

### POSIX sh + curl against Bun

Measured on this Mac (Apple M4 Pro, 12 cores, macOS 26.4.1, Bun 1.4.4, curl 8.7.1) with
`bun bench/bench.ts 100`: wall time per invocation from spawn to exit, 100 interleaved runs per candidate after
3 warm-ups, temp `CCX_HOME`, PreToolUse-sized payload, local mock daemon answering 204. `hyperfine` is not
installed, hence the script. Other agents were loading the machine (load average ~20), so absolute numbers are
pessimistic; the relative order was stable across runs.

**Daemon up**

| candidate                                              |    mean |     p50 |     p95 | min |
| ------------------------------------------------------ | ------: | ------: | ------: | --: |
| baseline `/usr/bin/true`                               |     1.2 |     1.2 |     1.5 | 0.9 |
| `bin/ccx-hook` via `/bin/sh` (bash 3.2)                |    11.1 |    11.0 |    13.2 | 9.1 |
| **`bin/ccx-hook` via `/bin/dash`** (installed default) | **7.8** | **8.0** | **9.2** | 6.0 |
| Bun script (`bun hook.ts`, same logic with `fetch`)    |     7.1 |     7.1 |     8.3 | 5.9 |
| `bun build --compile` binary                           |     6.9 |     6.8 |     7.8 | 5.8 |

**Daemon down (connection refused)**

| candidate                          |    mean |     p50 |     p95 | min |
| ---------------------------------- | ------: | ------: | ------: | --: |
| baseline `/usr/bin/true`           |     1.2 |     1.2 |     1.5 | 1.0 |
| `bin/ccx-hook` via `/bin/sh`       |    11.0 |    11.0 |    12.2 | 9.1 |
| **`bin/ccx-hook` via `/bin/dash`** | **7.8** | **7.9** | **8.8** | 6.0 |
| Bun script                         |     7.2 |     7.1 |     8.0 | 5.9 |
| `bun build --compile` binary       |     6.7 |     6.8 |     7.3 | 5.9 |

**Daemon hung:** 514 / 522 / 579 ms (min / p50 / max of 10) — bounded by curl's `--max-time 0.5`.

Decision: **POSIX sh + curl, run by `/bin/dash`.** The compiled Bun binary is ~1 ms faster, which is noise next to
Claude Code's own hook overhead, and it would cost a build step plus an ~89 MB artifact per platform; the Bun script
needs `bun` on the `PATH` Claude Code hands to hooks. `sh` + `curl` ship with macOS, need no build, and curl's
timeouts are hard limits. Running the same script under `/bin/dash` instead of macOS `/bin/sh` (bash) saves ~3 ms
per call, so the installer uses dash when it exists. A first run under heavy load (load average ~40–58) showed the
same ordering with larger spread (dash p50 8.5 ms, p95 24 ms).

**Statusline wrapper overhead** (`bun bench/statusline-bench.ts 40`, original = a small `cat; printf` command):

|                                          | daemon up mean / p50 / p95 | daemon down mean / p50 / p95 |
| ---------------------------------------- | -------------------------: | ---------------------------: |
| original command directly (`/bin/sh -c`) |            5.0 / 5.0 / 5.7 |              4.8 / 4.7 / 6.1 |
| `ccx-statusline` via `/bin/sh`           |         12.7 / 12.4 / 17.0 |           12.3 / 12.4 / 14.1 |
| **`ccx-statusline` via `/bin/dash`**     |      **9.9 / 10.0 / 11.5** |         **9.7 / 9.7 / 11.3** |

≈ +5 ms per statusline refresh (dash start, `mktemp`, `cat`; the original command is `exec`'d, the relay is
backgrounded). With no token the wrapper skips buffering and `exec`s the original directly.

## Development

```sh
bun install
bun test                 # transport (sh, dash, perl), permission hook, statusline byte-identity, installer
bun run typecheck
bun run lint:sh          # sh -n on the scripts
bun run bench            # hook latency table above
bun bench/statusline-bench.ts
```

Tests start an in-process mock daemon on a random port, a "hung daemon" TCP server, and temp `CCX_HOME` /
settings dirs. They never touch `~/.claude`, `~/.ccx`, or launchd. Fixtures in `test/fixtures/` are synthetic
(the Orca-like config imitates the shape — every event, `"*"` matchers on tool events — not real commands).
