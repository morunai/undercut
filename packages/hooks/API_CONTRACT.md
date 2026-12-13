# API contract: `packages/hooks` → daemon

What `ccx-hook` and `ccx-statusline` send. The daemon (`apps/daemon`) must accept exactly this.
Assumed daemon API (SPEC §4.2, §4.4, §4.7): `POST /v1/hooks/:event`, `POST /v1/statusline`,
bearer token in `$CCX_HOME/token`, default base URL `http://127.0.0.1:47800`, `CCX_HOME` default `~/.ccx`.

## Environment read by the scripts

| Variable | Default | Use |
|---|---|---|
| `CCX_DAEMON_URL` | `http://127.0.0.1:47800` | Base URL. One trailing `/` is stripped. Set by the daemon for the `claude` processes it launches. **Loopback only:** must be exactly `http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>` (no path, no userinfo, no https); anything else and nothing is sent, so the token can never leave the Mac. |
| `CCX_HOME` | `$HOME/.ccx` | Token file `$CCX_HOME/token`; statusline stash `$CCX_HOME/statusline.original.{json,cmd}`. The installer pins `CCX_HOME=...` into the commands only when it is not the default. |
| `CCX_THREAD_ID` | unset | Sent as `X-Ccx-Thread-Id`. Unset for sessions started in a plain terminal. |

## `POST /v1/hooks/<EventName>`

```
POST /v1/hooks/PreToolUse HTTP/1.1
Host: 127.0.0.1:47800
Authorization: Bearer <contents of $CCX_HOME/token, first line, one trailing whitespace char stripped>
X-Ccx-Thread-Id: <CCX_THREAD_ID>        (omitted when unset or unsafe, see below)
Content-Type: application/json
Content-Length: <n>

<the hook JSON from Claude Code's stdin, byte for byte, unparsed>
```

- `<EventName>` is one of: `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`, `PreToolUse`,
  `PostToolUse`, `SubagentStart`, `SubagentStop`, `SessionEnd`, `PostCompact`.
  The script accepts any `[A-Za-z]+` name (so new events only need an installer change); anything else is dropped.
- `PermissionRequest` is **never** sent by this transport. TODO(M0): blocking permission hook (different
  contract: wait for a decision, print decision JSON) is pending the M0 PoC.
- The body is **not validated**. It may be malformed JSON, empty, or large (tested with 1 MiB). The daemon
  must parse defensively and decide (the event name is in the path; Claude also puts `hook_event_name`
  in the body).
- Sessions without `X-Ccx-Thread-Id` (plain-terminal sessions) are still reported; the daemon decides
  whether to adopt them (SPEC §0.4).
- The response is ignored entirely (status, body). Respond fast; `204` is fine. Anything slower than
  0.3 s to connect / 0.5 s total is abandoned by the client and the event is lost (fire-and-forget,
  no retries, no queue).
- Requests never go through a proxy (`--noproxy '*'`), and `~/.curlrc` is ignored (`-q`).
- No `Expect: 100-continue` is ever sent (curl's default for bodies > 1 MiB is disabled), so the daemon does not need
  to implement 100-continue; it just reads `Content-Length` bytes.

### Values that are dropped instead of sent

| Input | Rule | Effect |
|---|---|---|
| token | must match `[A-Za-z0-9._~+/=-]+` (hex / base64 / base64url) | otherwise no request at all |
| `CCX_THREAD_ID` | must match `[A-Za-z0-9._:-]+` | otherwise the header is omitted, request still sent |
| event name | must match `[A-Za-z]+`, not `PermissionRequest` | otherwise no request |
| `CCX_DAEMON_URL` | loopback `http` + numeric port only (see above) | otherwise no request |

The daemon's token generator must therefore produce a token in that alphabet (e.g. 64 hex chars or base64url).

## `POST /v1/statusline`

Same headers and rules as above, path `/v1/statusline`, body = the statusline JSON Claude Code
wrote to the statusline command's stdin, byte for byte. Sent in the background on every statusline
refresh; the response is ignored. Statusline output shown in the TUI does not depend on the daemon.

## Files owned by the installer in `$CCX_HOME`

| File | Content | Reader |
|---|---|---|
| `statusline.original.json` | `{"version":1,"settingsPath":..., "original": <statusLine object or null>, "savedAt":...}` | `ccx-install uninstall` (exact restore) |
| `statusline.original.cmd` | the original `statusLine.command`, raw text | `ccx-statusline` at runtime |

The daemon should not write these. Mode `0600`.
