# API contract: `packages/hooks` → daemon

What `ccx-hook` and `ccx-statusline` send, also when `ccx-relay` does it for them. The daemon (`apps/daemon`) must accept exactly this.
Assumed daemon API (SPEC §4.2, §4.4, §4.7): `POST /v1/hooks/:event`, `POST /v1/statusline`,
bearer token in `$CCX_HOME/token`, default base URL `http://127.0.0.1:47800`, `CCX_HOME` default `~/.ccx`.

## Environment read by the scripts

| Variable           | Default                  | Use                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CCX_DAEMON_URL`   | `http://127.0.0.1:47800` | Base URL. One trailing `/` is stripped. Set by the daemon for the `claude` processes it launches. **Loopback only:** must be exactly `http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>` (no path, no userinfo, no https); anything else and nothing is sent, so the token can never leave the Mac.                                                                                                                               |
| `CCX_HOME`         | `$HOME/.ccx`             | Token file `$CCX_HOME/token`; statusline stash `$CCX_HOME/statusline.original.{json,cmd}`. The installer pins `CCX_HOME=...` into the commands only when it is not the default.                                                                                                                                                                                                                                                                             |
| `CCX_THREAD_ID`    | unset                    | Sent as `X-Ccx-Thread-Id`. Unset for sessions started in a plain terminal.                                                                                                                                                                                                                                                                                                                                                                                  |
| `TMUX_PANE`        | unset                    | Sent as `X-Ccx-Tmux-Pane` when it is `%<digits>` (thread fallback, ADR 0001 D8).                                                                                                                                                                                                                                                                                                                                                                            |
| `$PPID`            | —                        | Sent as `X-Ccx-Claude-Pid`: Claude Code runs the hook via `sh -c`, which execs the script, so the parent is claude (D8).                                                                                                                                                                                                                                                                                                                                    |
| `CCX_LAUNCH_HOOKS` | unset                    | Set to `1` by the daemon for the claude it launches, which also get ccx's hooks through `--settings $CCX_HOME/launch-settings.json` with the trailing argument `--ccx-launch`. With `CCX_LAUNCH_HOOKS=1`, a `ccx-hook` / `ccx-permission-hook` called **without** `--ccx-launch` (the globally installed copy) exits 0 silently and sends nothing, so each event reaches the daemon exactly once (docs/architecture/daemon.md "Hooks for managed threads"). |

## `POST /v1/hooks/<EventName>`

```
POST /v1/hooks/PreToolUse HTTP/1.1
Host: 127.0.0.1:47800
Authorization: Bearer <contents of $CCX_HOME/token, first line, one trailing whitespace char stripped>
X-Ccx-Thread-Id: <CCX_THREAD_ID>        (omitted when unset or unsafe, see below)
X-Ccx-Tmux-Pane: <TMUX_PANE>             (omitted unless %<digits>)
X-Ccx-Claude-Pid: <PPID>                 (omitted unless digits)
Content-Type: application/json
Content-Length: <n>

<the hook JSON from Claude Code's stdin, byte for byte, unparsed>
```

- `<EventName>` is one of the non-blocking `HOOK_REGISTRATIONS` (`@ccx/protocol`): `SessionStart`, `SessionEnd`,
  `UserPromptSubmit`, `Notification`, `Stop`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`,
  `PreCompact`, `PostCompact` (ADR 0002 D14 allowlist; a test keeps the script and the protocol in sync). Anything
  else is dropped without a request.
- `PermissionRequest` is never sent by `ccx-hook`; it has its own script (below).
- The body is **not validated**. It may be malformed JSON, empty, or large (tested with 1 MiB). The daemon
  must parse defensively and decide (the event name is in the path; Claude also puts `hook_event_name`
  in the body).
- Sessions without `X-Ccx-Thread-Id` (plain-terminal sessions) are still reported; the daemon decides
  whether to adopt them (SPEC §0.4).
- The response is ignored entirely (status, body). Respond fast; `204` is fine. Anything slower than
  0.3 s to connect / 0.5 s total is abandoned by the client and the event is lost (fire-and-forget,
  no retries, no queue).
- `ccx-relay` sends `Connection: close`, and a statusline does not wait for the answer.
- Requests never go through a proxy (`--noproxy '*'`), and `~/.curlrc` is ignored (`-q`).
- No `Expect: 100-continue` is ever sent (curl's default for bodies > 1 MiB is disabled), so the daemon does not need
  to implement 100-continue; it just reads `Content-Length` bytes.

### Values that are dropped instead of sent

| Input            | Rule                                                        | Effect                                              |
| ---------------- | ----------------------------------------------------------- | --------------------------------------------------- |
| token            | must match `[A-Za-z0-9._~+/=-]+` (hex / base64 / base64url) | otherwise no request at all                         |
| `CCX_THREAD_ID`  | must match `[A-Za-z0-9._:-]+`                               | otherwise the header is omitted, request still sent |
| event name       | one of the non-blocking HOOK_REGISTRATIONS events           | otherwise no request                                |
| `CCX_DAEMON_URL` | loopback `http` + numeric port only (see above)             | otherwise no request                                |

The daemon's token generator must therefore produce a token in that alphabet (e.g. 64 hex chars or base64url).

## `POST /v1/hooks/PermissionRequest` (`ccx-permission-hook`, blocking)

Same request as above (path `/v1/hooks/PermissionRequest`, same headers and URL/token rules), with these
differences:

- Nothing is sent, and nothing printed, when `CCX_THREAD_ID` is unset or unsafe (Q6: no phone cards for sessions
  ccx did not launch).
- The daemon holds the request open (long poll) until the request is decided, expires (580 s), is cancelled, or the
  hook disconnects. The client waits up to **590 s** (`--max-time 590` = `PERMISSION_CLIENT_TIMEOUT_MS`), connect
  timeout 0.3 s. Claude Code's own hook `timeout` is 600 s.
- The response body is printed on stdout **verbatim** when the status is 2xx and the body is a decision
  (`PermissionHookOutput` with `hookSpecificOutput.decision.behavior`):
  `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"|"deny","message"?,"updatedInput"?}}}`.
  `updatedInput` comes only with `allow` for `AskUserQuestion` (its input and the `answers`) and `ExitPlanMode` (its
  input, unchanged): without it Claude Code goes on asking.
  `{}` (no decision), 204, any 4xx/5xx, a body over 64 KiB, a timeout or a connection error print **nothing**, so
  Claude Code keeps its TUI prompt (S4). The exit code is always 0 (D13: exit codes never decide).
- When Claude Code SIGTERMs the hook (terminal No/Esc, or its 600 s timeout), curl is killed at once and the
  connection closes: the daemon must treat that as "answered in the terminal" (`cancelled`, D16).

The daemon's `Bun.serve` must not apply an idle timeout to this route (a Bun `fetch` client was verified to wait
330 s against a server with `idleTimeout: 0`).

## `POST /v1/statusline`

Same headers and rules as above, path `/v1/statusline`, body = the statusline JSON Claude Code
wrote to the statusline command's stdin, byte for byte. Sent in the background on every statusline
refresh; the response is ignored. Statusline output shown in the TUI does not depend on the daemon.

## Files owned by the installer in `$CCX_HOME`

| File                       | Content                                                                                    | Reader                                  |
| -------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------- |
| `statusline.original.json` | `{"version":1,"settingsPath":..., "original": <statusLine object or null>, "savedAt":...}` | `ccx-install uninstall` (exact restore) |
| `statusline.original.cmd`  | the original `statusLine.command`, raw text                                                | `ccx-statusline` at runtime             |

The daemon should not write these. Mode `0600`.
