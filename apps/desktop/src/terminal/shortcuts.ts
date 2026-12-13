/**
 * App-level keyboard shortcuts. Kept tiny and framework-free so the terminal can let them through
 * and the window handler can share the same definition.
 *
 * - Mod+K  command palette
 * - Mod+\  toggle split
 * - Mod+B  toggle background panel
 *
 * Mod = Cmd on macOS, Ctrl elsewhere. Ctrl+K on macOS stays with the terminal (kill-line).
 */
export type AppShortcut = "palette" | "split" | "background";

const isMacPlatform = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function matchShortcut(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): AppShortcut | null {
  const mod = isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === "k" && !e.shiftKey) return "palette";
  if (key === "\\") return "split";
  if (key === "b" && !e.shiftKey) return "background";
  return null;
}

export function isAppShortcut(e: KeyboardEvent): boolean {
  return matchShortcut(e) !== null;
}
