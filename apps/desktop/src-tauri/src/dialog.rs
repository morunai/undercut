//! Native pickers for the UI ("Add project" → choose a folder).
//!
//! The webview gets this one command instead of the dialog plugin's own `plugin:dialog|*` commands: the default
//! capability grants no `dialog:*` permission, so the page cannot open arbitrary file/save dialogs. Wrapped by
//! `src/daemon/tauri-dialog.ts`.

use tauri::{AppHandle, Runtime, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// Opens the macOS folder picker as a sheet on the calling window. Resolves to the absolute path, or `null` when
/// the user cancels. The daemon validates the path (git repo, etc.) when the project is added.
#[tauri::command]
pub async fn pick_folder<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_can_create_directories(true)
        .set_title(title.unwrap_or_else(|| "Add project".into()));
    if let Some(dir) = default_path.filter(|p| std::path::Path::new(p).is_absolute()) {
        dialog = dialog.set_directory(dir);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx
        .await
        .map_err(|_| "folder picker closed unexpectedly".to_string())?;
    match picked {
        None => Ok(None),
        Some(p) => p
            .into_path()
            .map(|p| Some(p.to_string_lossy().into_owned()))
            .map_err(|e| e.to_string()),
    }
}
