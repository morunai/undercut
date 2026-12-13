//! Tauri host for the ccx desktop shell.
//!
//! The app holds no state that matters (SPEC §4.6): all organization state lives in the
//! daemon, and `claude` processes live in tmux, never as children of this process.
//!
//! TODO(M0): PTY bridge. Either this host spawns `tmux attach -t ccx:<thread>` in a PTY and
//! streams bytes to the webview over a Tauri channel, or the daemon exposes the PTY bridge
//! over WebSocket and the webview connects directly. The frontend's `TerminalTransport`
//! interface is shaped so either option is a drop-in.

#[derive(serde::Serialize)]
struct ShellInfo {
    version: &'static str,
    pty_bridge: bool,
}

/// Lets the frontend detect that it is running inside the Tauri shell (vs. a plain browser).
#[tauri::command]
fn shell_info() -> ShellInfo {
    ShellInfo {
        version: env!("CARGO_PKG_VERSION"),
        pty_bridge: false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![shell_info])
        .run(tauri::generate_context!())
        .expect("error while running ccx desktop");
}
