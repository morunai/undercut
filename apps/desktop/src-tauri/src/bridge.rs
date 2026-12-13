//! Daemon bridge (ADR 0002 D10.1): the webview never talks to the daemon and never sees the token.
//!
//! The webview calls these commands over Tauri IPC; this side reads `$CCX_HOME/token` (default `~/.ccx/token`) on
//! every request, adds `Authorization: Bearer …` and forwards to the daemon (`CCX_DAEMON_URL`, else
//! `http://127.0.0.1:$CCX_PORT`, default port 47800). It sends no `Origin`, like the CLI.
//!
//! - `daemon_fetch`: one REST call. Only paths under `/v1/` on the configured daemon are reachable.
//! - `ws_open` / `ws_send` / `ws_close`: a WebSocket (events stream or PTY bridge). Frames come back on a Tauri
//!   `Channel` as raw bytes (`ArrayBuffer` in JS, no JSON/base64 for terminal output): byte 0 is the kind
//!   ([`TAG_OPEN`] … [`TAG_CLOSE`]), the rest is the payload. `src/daemon/tauri-bridge.ts` wraps all of this in a
//!   `fetch` and a `WebSocket` lookalike so `LiveDaemonClient` / `WsPtyTransport` run unchanged.
//!
//! Sockets die with the page: a reload drops every socket (see `close_all`), and a socket whose channel can no
//! longer deliver closes itself. Errors returned to the webview never contain the token.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{header, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

/// packages/protocol DEFAULT_PORT.
pub const DEFAULT_PORT: u16 = 47800;
/// Subprotocol offered on every WS (the daemon echoes only this). Never a token.
const WS_PROTOCOL: &str = "ccx.v1";
/// Request bodies come from the UI (prompts, renames); anything bigger is a bug.
const MAX_REQUEST_BODY: usize = 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// After the client asks to close, wait this long for the server's close frame.
const CLOSE_GRACE: Duration = Duration::from_secs(2);

pub const TAG_OPEN: u8 = 0;
pub const TAG_TEXT: u8 = 1;
pub const TAG_BINARY: u8 = 2;
pub const TAG_ERROR: u8 = 3;
/// Payload: close code (u16 big endian) + UTF-8 reason. Always the last frame of a socket.
pub const TAG_CLOSE: u8 = 4;

/// Close code for "the connection dropped without a close frame" (as in browsers).
const ABNORMAL: u16 = 1006;
const NO_STATUS: u16 = 1005;

/// Where the daemon is and where its token lives. Read once at startup (the token itself is read per request so
/// `ccx token rotate` needs no app restart).
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub base: Url,
    pub token_path: PathBuf,
}

impl DaemonConfig {
    pub fn from_env() -> Result<Self, String> {
        Self::from_vars(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))
    }

    pub fn from_vars(var: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let raw = match var("CCX_DAEMON_URL") {
            Some(u) => u,
            None => {
                let port = match var("CCX_PORT") {
                    Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| {
                        format!("CCX_PORT must be an integer in 1..65535, got \"{p}\"")
                    })?,
                    None => DEFAULT_PORT,
                };
                format!("http://127.0.0.1:{port}")
            }
        };
        let base = Url::parse(&raw)
            .map_err(|_| format!("CCX_DAEMON_URL is not a valid URL: \"{raw}\""))?;
        // No TLS stack here on purpose: the desktop app talks to the loopback daemon only, so the token never
        // travels in clear text beyond this Mac (an http:// URL to another host would send it unencrypted).
        let loopback = matches!(base.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        if base.scheme() != "http" || !loopback {
            return Err(format!(
                "CCX_DAEMON_URL must be http://127.0.0.1, http://localhost or http://[::1], got \"{raw}\""
            ));
        }
        let home = match var("CCX_HOME") {
            Some(h) => PathBuf::from(h),
            None => PathBuf::from(var("HOME").ok_or("HOME is not set")?).join(".ccx"),
        };
        Ok(Self {
            base,
            token_path: home.join("token"),
        })
    }

    /// Absolute daemon URL for a webview-supplied `path` (`/v1/...` plus an optional query). Rejects anything
    /// that could leave the daemon's `/v1` API: other origins, `..`, backslashes, fragments, control characters.
    pub fn target(&self, path: &str, websocket: bool) -> Result<Url, String> {
        let ok = path.starts_with("/v1/")
            && !path.contains("..")
            && !path.contains('\\')
            && !path.contains('#')
            && !path.contains("//")
            && path.chars().all(|c| c.is_ascii_graphic());
        if !ok {
            return Err(format!("refusing daemon path {path:?}"));
        }
        let mut url = self
            .base
            .join(path)
            .map_err(|_| format!("refusing daemon path {path:?}"))?;
        // WHATWG URL parsing also treats `%2e%2e` as `..`: check the resolved path, not just the input.
        if url.origin() != self.base.origin() || !url.path().starts_with("/v1/") {
            return Err(format!("refusing daemon path {path:?}"));
        }
        if websocket {
            url.set_scheme("ws")
                .map_err(|_| "cannot build ws:// URL".to_string())?;
        }
        Ok(url)
    }

    /// `Bearer <token>`, or None when the token file is missing/empty (the daemon then answers 401).
    fn authorization(&self) -> Option<HeaderValue> {
        let token = std::fs::read_to_string(&self.token_path).ok()?;
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        let mut value = HeaderValue::from_str(&format!("Bearer {token}")).ok()?;
        value.set_sensitive(true);
        Some(value)
    }
}

enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

pub struct Bridge {
    config: DaemonConfig,
    http: reqwest::Client,
    sockets: Mutex<HashMap<u32, mpsc::UnboundedSender<Outgoing>>>,
    next_id: AtomicU32,
}

impl Bridge {
    pub fn new(config: DaemonConfig) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            config,
            http,
            sockets: Mutex::new(HashMap::new()),
            next_id: AtomicU32::new(1),
        })
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.config
    }

    /// Drops every socket (page reload / navigation): their tasks see the sender go away and close.
    pub fn close_all(&self) {
        self.sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn sender(&self, id: u32) -> Option<mpsc::UnboundedSender<Outgoing>> {
        self.sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
    }
}

// ── REST ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    method: String,
    path: String,
    body: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResponse {
    status: u16,
    content_type: Option<String>,
    body: String,
}

#[tauri::command]
pub async fn daemon_fetch(
    bridge: State<'_, Arc<Bridge>>,
    request: FetchRequest,
) -> Result<FetchResponse, String> {
    let method = match request.method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(format!("method {other} not allowed")),
    };
    let url = bridge.config.target(&request.path, false)?;
    let mut req = bridge.http.request(method, url);
    if let Some(auth) = bridge.config.authorization() {
        req = req.header(header::AUTHORIZATION, auth);
    }
    if let Some(body) = request.body {
        if body.len() > MAX_REQUEST_BODY {
            return Err("request body too large".into());
        }
        req = req
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
    }
    // reqwest errors name the URL (never the token, which lives only in a header).
    let res = req
        .send()
        .await
        .map_err(|e| format!("daemon unreachable: {e}"))?;
    let status = res.status().as_u16();
    let content_type = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let body = res
        .text()
        .await
        .map_err(|e| format!("daemon response: {e}"))?;
    Ok(FetchResponse {
        status,
        content_type,
        body,
    })
}

// ── WebSocket ────────────────────────────────────────────────────────────────

fn frame(tag: u8, payload: &[u8]) -> InvokeResponseBody {
    let mut v = Vec::with_capacity(payload.len() + 1);
    v.push(tag);
    v.extend_from_slice(payload);
    InvokeResponseBody::Raw(v)
}

fn close_frame(code: u16, reason: &str) -> InvokeResponseBody {
    let mut payload = code.to_be_bytes().to_vec();
    payload.extend_from_slice(reason.as_bytes());
    frame(TAG_CLOSE, &payload)
}

/// Opens a WebSocket to `path` (e.g. `/v1/events?since=3`, `/v1/threads/<id>/pty?cols=80&rows=24`) and returns its
/// id. The result (open/error/close) arrives on `on_event`; the command itself only fails on a bad path.
#[tauri::command]
pub fn ws_open(
    bridge: State<'_, Arc<Bridge>>,
    path: String,
    on_event: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let url = bridge.config.target(&path, true)?;
    let id = bridge.next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::unbounded_channel();
    bridge
        .sockets
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, tx);
    let bridge = Arc::clone(&bridge);
    tauri::async_runtime::spawn(async move {
        run_socket(&bridge, url, rx, &on_event).await;
        bridge
            .sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    });
    Ok(id)
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum OutFrame {
    Text { text: String },
    Binary { binary: Vec<u8> },
}

/// Sends frames in order. Batched so the JS side can keep one invoke in flight and still preserve ordering.
#[tauri::command]
pub fn ws_send(
    bridge: State<'_, Arc<Bridge>>,
    id: u32,
    frames: Vec<OutFrame>,
) -> Result<(), String> {
    let tx = bridge.sender(id).ok_or("socket closed")?;
    for f in frames {
        let msg = match f {
            OutFrame::Text { text } => Outgoing::Text(text),
            OutFrame::Binary { binary } => Outgoing::Binary(binary),
        };
        tx.send(msg).map_err(|_| "socket closed")?;
    }
    Ok(())
}

#[tauri::command]
pub fn ws_close(
    bridge: State<'_, Arc<Bridge>>,
    id: u32,
    code: Option<u16>,
    reason: Option<String>,
) {
    // Browsers only let pages send 1000 or 3000-4999.
    let code = code
        .filter(|c| *c == 1000 || (3000..=4999).contains(c))
        .unwrap_or(1000);
    if let Some(tx) = bridge.sender(id) {
        let _ = tx.send(Outgoing::Close(code, reason.unwrap_or_default()));
    }
}

async fn run_socket(
    bridge: &Bridge,
    url: Url,
    mut rx: mpsc::UnboundedReceiver<Outgoing>,
    events: &Channel<InvokeResponseBody>,
) {
    let (code, reason) = socket_loop(bridge, url, &mut rx, events).await;
    let _ = events.send(close_frame(code, &reason));
}

async fn socket_loop(
    bridge: &Bridge,
    url: Url,
    rx: &mut mpsc::UnboundedReceiver<Outgoing>,
    events: &Channel<InvokeResponseBody>,
) -> (u16, String) {
    let mut request = match url.as_str().into_client_request() {
        Ok(r) => r,
        Err(e) => {
            let _ = events.send(frame(TAG_ERROR, e.to_string().as_bytes()));
            return (ABNORMAL, String::new());
        }
    };
    let headers = request.headers_mut();
    headers.insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(WS_PROTOCOL),
    );
    if let Some(auth) = bridge.config.authorization() {
        headers.insert(header::AUTHORIZATION, auth);
    }
    let config = WebSocketConfig::default().max_message_size(Some(16 << 20));
    let connect = tokio_tungstenite::connect_async_with_config(request, Some(config), true);
    let ws = match tokio::time::timeout(CONNECT_TIMEOUT, connect).await {
        Ok(Ok((ws, _response))) => ws,
        Ok(Err(e)) => {
            // e.g. "HTTP error: 401 Unauthorized" or "IO error: Connection refused". No headers are echoed.
            let _ = events.send(frame(TAG_ERROR, e.to_string().as_bytes()));
            return (ABNORMAL, String::new());
        }
        Err(_) => {
            let _ = events.send(frame(TAG_ERROR, b"connect timed out"));
            return (ABNORMAL, String::new());
        }
    };
    if events
        .send(frame(TAG_OPEN, WS_PROTOCOL.as_bytes()))
        .is_err()
    {
        return (ABNORMAL, String::new());
    }
    let (mut sink, mut stream) = ws.split();
    // Set once the page asked to close (or went away): finish the closing handshake, then stop.
    let mut closing: Option<(u16, String)> = None;
    loop {
        tokio::select! {
            out = rx.recv(), if closing.is_none() => {
                let sent = match out {
                    Some(Outgoing::Text(t)) => sink.send(Message::Text(t.into())).await,
                    Some(Outgoing::Binary(b)) => sink.send(Message::Binary(b.into())).await,
                    Some(Outgoing::Close(code, reason)) => {
                        closing = Some((code, reason.clone()));
                        sink.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }))).await
                    }
                    None => {
                        // Page reloaded or socket dropped by `close_all`: nobody is listening any more.
                        closing = Some((1001, String::new()));
                        sink.send(Message::Close(Some(CloseFrame { code: CloseCode::Away, reason: "".into() }))).await
                    }
                };
                if sent.is_err() && closing.is_none() {
                    return (ABNORMAL, String::new());
                }
            }
            msg = next_or_grace(&mut stream, closing.is_some()) => {
                let delivered = match msg {
                    Some(Ok(Message::Text(t))) => events.send(frame(TAG_TEXT, t.as_bytes())),
                    Some(Ok(Message::Binary(b))) => events.send(frame(TAG_BINARY, &b)),
                    Some(Ok(Message::Close(f))) => {
                        return match (f, closing) {
                            (_, Some(requested)) => requested,
                            (Some(f), None) => (u16::from(f.code), f.reason.to_string()),
                            (None, None) => (NO_STATUS, String::new()),
                        };
                    }
                    Some(Ok(_)) => Ok(()), // ping/pong: tungstenite answers pings itself
                    Some(Err(_)) | None => return closing.unwrap_or((ABNORMAL, String::new())),
                };
                if delivered.is_err() && closing.is_none() {
                    // The webview is gone; stop streaming to nobody.
                    closing = Some((1001, String::new()));
                    let _ = sink.send(Message::Close(Some(CloseFrame { code: CloseCode::Away, reason: "".into() }))).await;
                }
            }
        }
    }
}

/// Next message; once closing, gives up after [`CLOSE_GRACE`] (returns None).
async fn next_or_grace<S>(stream: &mut S, closing: bool) -> Option<S::Item>
where
    S: futures_util::Stream + Unpin,
{
    if closing {
        tokio::time::timeout(CLOSE_GRACE, stream.next())
            .await
            .ok()
            .flatten()
    } else {
        stream.next().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(vars: &[(&str, &str)]) -> Result<DaemonConfig, String> {
        let vars: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        DaemonConfig::from_vars(|k| vars.get(k).cloned())
    }

    #[test]
    fn defaults_to_loopback_and_home_ccx() {
        let c = cfg(&[("HOME", "/Users/x")]).unwrap();
        assert_eq!(c.base.as_str(), "http://127.0.0.1:47800/");
        assert_eq!(c.token_path, PathBuf::from("/Users/x/.ccx/token"));
    }

    #[test]
    fn honours_ccx_home_port_and_url() {
        let c = cfg(&[
            ("HOME", "/h"),
            ("CCX_HOME", "/tmp/c"),
            ("CCX_PORT", "47999"),
        ])
        .unwrap();
        assert_eq!(c.base.as_str(), "http://127.0.0.1:47999/");
        assert_eq!(c.token_path, PathBuf::from("/tmp/c/token"));
        let c = cfg(&[
            ("HOME", "/h"),
            ("CCX_DAEMON_URL", "http://localhost:5000"),
            ("CCX_PORT", "1"),
        ])
        .unwrap();
        assert_eq!(c.base.as_str(), "http://localhost:5000/");
        assert!(cfg(&[("HOME", "/h"), ("CCX_PORT", "0")]).is_err());
        assert!(cfg(&[("HOME", "/h"), ("CCX_DAEMON_URL", "https://x.ts.net")]).is_err());
        assert!(cfg(&[("HOME", "/h"), ("CCX_DAEMON_URL", "http://100.64.1.2:47800")]).is_err());
        assert!(cfg(&[("HOME", "/h"), ("CCX_DAEMON_URL", "http://example.com")]).is_err());
        assert!(cfg(&[("HOME", "/h"), ("CCX_DAEMON_URL", "http://[::1]:47800")]).is_ok());
    }

    #[test]
    fn target_stays_on_the_daemon_v1_api() {
        let c = cfg(&[("HOME", "/h"), ("CCX_PORT", "47801")]).unwrap();
        assert_eq!(
            c.target("/v1/state", false).unwrap().as_str(),
            "http://127.0.0.1:47801/v1/state"
        );
        assert_eq!(
            c.target("/v1/threads/t1/pty?cols=80&rows=24", true)
                .unwrap()
                .as_str(),
            "ws://127.0.0.1:47801/v1/threads/t1/pty?cols=80&rows=24"
        );
        for bad in [
            "/v2/state",
            "v1/state",
            "//evil.com/v1/state",
            "/v1//evil.com",
            "/v1/../admin",
            "/v1/%2e%2e/x/..",
            "/v1/%2e%2e/admin",
            "/v1/%2E%2e/health",
            "/v1/state#x",
            "/v1/a b",
            "/v1/a\\b",
            "http://evil.com/v1/state",
            "/v1/\u{7f}",
        ] {
            assert!(c.target(bad, false).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn close_frame_layout() {
        match close_frame(4401, "rotated") {
            InvokeResponseBody::Raw(v) => {
                assert_eq!(v[0], TAG_CLOSE);
                assert_eq!(u16::from_be_bytes([v[1], v[2]]), 4401);
                assert_eq!(&v[3..], b"rotated");
            }
            _ => panic!("expected raw"),
        }
    }

    #[test]
    fn authorization_reads_the_token_file() {
        let dir = std::env::temp_dir().join(format!("ccx-desktop-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let c = DaemonConfig {
            base: Url::parse("http://127.0.0.1:1").unwrap(),
            token_path: dir.join("token"),
        };
        assert!(c.authorization().is_none());
        std::fs::write(dir.join("token"), "ccx_abc\n").unwrap();
        let v = c.authorization().unwrap();
        assert!(v.is_sensitive());
        assert_eq!(v.to_str().unwrap(), "Bearer ccx_abc");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
