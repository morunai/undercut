import { isTauri } from "@tauri-apps/api/core";
import { MockTerminalTransport } from "@/terminal/mock-transport";
import { WsPtyTransport } from "@/terminal/pty-transport";
import type { TerminalTransport } from "@/terminal/transport";
import type { DaemonClient } from "./client";
import { LiveDaemonClient } from "./live";
import { MockDaemonClient } from "./mock";
import { tauriDaemonOptions } from "./tauri-bridge";

/**
 * Mock scenarios, selected with `?scenario=` (used by the Playwright screenshots):
 * - `live` (default): seeded data + timed simulation
 * - `static`: seeded data, no simulation (deterministic screenshots)
 * - `empty`: no projects
 * - `down`: seeded data, then the daemon becomes unreachable
 */
export type MockScenario = "live" | "static" | "empty" | "down";

export type DaemonMode = "mock" | "live";

export function parseScenario(search: string): MockScenario {
  const s = new URLSearchParams(search).get("scenario");
  return s === "static" || s === "empty" || s === "down" ? s : "live";
}

/**
 * Mock or the real daemon. `?daemon=live|mock` wins over the build-time `VITE_CCX_DAEMON`.
 * - Browser (Vite dev/preview): mock by default. Live talks to the page's own origin; the dev/preview server proxies
 *   `/v1` (REST, events WS, PTY WS) to the daemon and adds the token (daemon-proxy.ts).
 * - Tauri app: live by default (mock only when asked: `?daemon=mock`, `VITE_CCX_DAEMON=mock`, or
 *   `CCX_DESKTOP_DAEMON=mock` at launch). Traffic goes over IPC to the Rust side, which adds the token
 *   (tauri-bridge.ts, src-tauri/src/bridge.rs).
 * Either way the token never reaches the webview (ADR 0002 D10.1).
 */
export function daemonMode(
  search: string,
  env: string | undefined = import.meta.env.VITE_CCX_DAEMON,
  inTauri: boolean = isTauri(),
): DaemonMode {
  const mode = new URLSearchParams(search).get("daemon") ?? env;
  if (inTauri) return mode === "mock" ? "mock" : "live";
  return mode === "live" ? "live" : "mock";
}

export interface Connection {
  client: DaemonClient;
  /** PTY transport. Mock mode needs the client to draw its fake TUI. */
  transport: (client: DaemonClient) => TerminalTransport;
}

export function createConnection(search: string): Connection {
  if (daemonMode(search) === "live") {
    const opts = isTauri() ? tauriDaemonOptions() : {};
    return { client: new LiveDaemonClient(opts), transport: () => new WsPtyTransport(opts) };
  }
  const scenario = parseScenario(search);
  const client = new MockDaemonClient({
    seed: scenario === "empty" ? "empty" : "default",
    simulate: scenario === "live",
    startDown: scenario === "down",
  });
  return { client, transport: () => new MockTerminalTransport(client) };
}
