/**
 * Native folder picker for "Add project" (Tauri app only). Backed by the `pick_folder` command in
 * src-tauri/src/dialog.rs; the webview has no general `dialog:*` permission.
 *
 * In a plain browser (Vite dev, Playwright) there is no native picker: `canPickFolder()` is false and the UI should
 * fall back to typing a path.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";

export interface PickFolderOptions {
  /** Sheet title. Default "Add project". */
  title?: string;
  /** Absolute directory to start in. */
  defaultPath?: string;
}

/** True when a native folder picker is available (running inside the Tauri app). */
export function canPickFolder(): boolean {
  return isTauri();
}

/**
 * Shows the macOS folder picker as a sheet on the app window. Resolves to the absolute path, or `null` if the user
 * cancelled. Rejects outside the Tauri app. The daemon still validates the path when the project is added.
 */
export async function pickFolder(opts: PickFolderOptions = {}, call: typeof invoke = invoke): Promise<string | null> {
  if (call === invoke && !isTauri()) throw new Error("native folder picker is only available in the desktop app");
  return call<string | null>("pick_folder", { title: opts.title ?? null, defaultPath: opts.defaultPath ?? null });
}
