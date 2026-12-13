# ccx desktop (Tauri host)

A thin window onto the daemon: the real Claude Code TUI runs in tmux, and this app shows it. Nothing here owns state.

## Build

```sh
cd apps/desktop
bunx @tauri-apps/cli build          # beforeBuildCommand = `bun run build` (tsc + vite)
```

Output (Apple silicon):

- `apps/desktop/src-tauri/target/release/bundle/macos/ccx.app`
- `apps/desktop/src-tauri/target/release/bundle/dmg/ccx_0.0.0_aarch64.dmg`

Name `ccx`, bundle id `dev.ccx.desktop`, ad-hoc signed (`signingIdentity: "-"`), not notarized. The first launch
of a downloaded copy is blocked by Gatekeeper: right-click `ccx.app` → **Open** → **Open** (once), or
`xattr -dr com.apple.quarantine ccx.app`. A copy built locally has no quarantine flag and opens normally.

## Daemon connection

The packaged app talks to the **real daemon** by default: `CCX_DAEMON_URL` (loopback only: `http://127.0.0.1`,
`localhost` or `[::1]`; anything else is refused so the token never leaves the Mac in clear text), else
`http://127.0.0.1:$CCX_PORT` (default 47800), with the token from `$CCX_HOME/token` (default `~/.ccx/token`). An app opened from Finder has no
shell env, so it uses the defaults. `CCX_DESKTOP_DAEMON=mock` (explicit) starts the mock UI instead.

Bridge (`src/bridge.rs`, ADR 0002 D10.1): the webview never connects to the daemon and never sees the token.

| webview (`src/daemon/tauri-bridge.ts`) | IPC command | Rust side |
|---|---|---|
| `fetch` shim used by `LiveDaemonClient` | `daemon_fetch {method, path, body}` | reqwest → daemon, adds `Authorization: Bearer` |
| `WebSocket` shim (events + PTY) | `ws_open {path, onEvent: Channel}` → id | tokio-tungstenite, `Authorization` + `Sec-WebSocket-Protocol: ccx.v1` |
| `ws.send(...)` (batched, ordered) | `ws_send {id, frames}` | forwarded as text/binary frames |
| `ws.close(code)` | `ws_close {id, code, reason}` | close handshake |

Frames come back on the channel as raw bytes (`ArrayBuffer`, no JSON for terminal output): `[kind, ...payload]`
with kind 0 open, 1 text, 2 binary, 3 error, 4 close (`u16` code + reason). Only paths under `/v1/` on the
configured daemon are reachable (no `..` or `%2e%2e`, `//`, `#`, other hosts). The token is re-read per request, so
`ccx token rotate` needs no restart. A page reload drops every socket.

Folder picker: `pick_folder {title?, defaultPath?}` → absolute path or `null` (`src/daemon/tauri-dialog.ts`). The
capability grants no `dialog:*` permission, so the page cannot open other dialogs.

## CSP

```
default-src 'self'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost;
style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self';
object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'
```

No localhost/daemon origin in `connect-src`: all daemon traffic is IPC (ADR 0002 C29). `style-src 'unsafe-inline'`
is for React/xterm.js inline styles. `devCsp` (used by `tauri dev` only) adds `'unsafe-inline'` scripts and
`ws://localhost:1420` for Vite's React preamble and HMR.

## Dev

- Browser: `bun run dev`, open `http://localhost:1420/?daemon=live` (Vite proxies `/v1` and adds the token,
  `daemon-proxy.ts`). Without `?daemon=live` the browser shows the mock.
- Tauri dev window: `bunx @tauri-apps/cli dev` (live by default through the Rust bridge).
- Rust tests: `cargo test --manifest-path src-tauri/Cargo.toml`.
