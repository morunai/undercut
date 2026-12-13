//! Tauri host for the ccx desktop shell.
//!
//! The app holds no state that matters (SPEC §4.6): all organization state lives in the daemon, and `claude`
//! processes live in tmux, never as children of this process. This host only bridges the webview to the daemon
//! (bridge.rs, ADR 0002 D10.1: the token stays on this side) and offers a native folder picker (dialog.rs).
//!
//! Daemon mode: the packaged app always talks to the real daemon. `CCX_DESKTOP_DAEMON=mock` (an explicit flag, for
//! demos/screenshots) loads the page with `?daemon=mock` instead.

mod bridge;
mod dialog;

use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ShellInfo {
    version: &'static str,
    pty_bridge: bool,
    /// Daemon base URL the bridge forwards to (no credentials in it).
    daemon_url: String,
}

/// Lets the frontend detect that it is running inside the Tauri shell (vs. a plain browser).
#[tauri::command]
fn shell_info(bridge: tauri::State<'_, Arc<bridge::Bridge>>) -> ShellInfo {
    ShellInfo {
        version: env!("CARGO_PKG_VERSION"),
        pty_bridge: true,
        daemon_url: bridge.config().base.to_string(),
    }
}

fn mock_requested() -> bool {
    std::env::var("CCX_DESKTOP_DAEMON").is_ok_and(|v| v == "mock")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config = bridge::DaemonConfig::from_env()?;
            app.manage(Arc::new(bridge::Bridge::new(config)?));

            // The window is declared in tauri.conf.json with `create: false` so the URL can carry the mode flag.
            let mut window = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("tauri.conf.json has no \"main\" window")?;
            if mock_requested() {
                window.url = WebviewUrl::App("index.html?daemon=mock".into());
            }
            WebviewWindowBuilder::from_config(app.handle(), &window)?.build()?;
            Ok(())
        })
        .on_page_load(|webview, payload| {
            // A reload or navigation orphans every socket the old page opened.
            if payload.event() == PageLoadEvent::Started {
                if let Some(bridge) = webview.try_state::<Arc<bridge::Bridge>>() {
                    bridge.close_all();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            shell_info,
            bridge::daemon_fetch,
            bridge::ws_open,
            bridge::ws_send,
            bridge::ws_close,
            dialog::pick_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ccx desktop");
}
