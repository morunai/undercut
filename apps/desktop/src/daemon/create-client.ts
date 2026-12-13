import type { DaemonClient } from "./client";
import { MockDaemonClient } from "./mock";
import { WsDaemonClient } from "./ws";

/**
 * Mock scenarios, selected with `?scenario=` (used by the Playwright screenshots):
 * - `live` (default): seeded data + timed simulation
 * - `static`: seeded data, no simulation (deterministic screenshots)
 * - `empty`: no projects
 * - `down`: seeded data, then the daemon becomes unreachable
 */
export type MockScenario = "live" | "static" | "empty" | "down";

export function parseScenario(search: string): MockScenario {
  const s = new URLSearchParams(search).get("scenario");
  return s === "static" || s === "empty" || s === "down" ? s : "live";
}

/**
 * Picks the daemon client. The real WebSocket client is only used when a daemon URL is configured
 * (`VITE_CCX_DAEMON_URL`); until the daemon (M2) lands the app always runs against the mock.
 *
 * TODO(M2): read the bearer token from `$CCX_HOME/token` through a Tauri command instead of
 * localStorage. Never bake the token into the bundle via a VITE_ variable.
 */
export function createDaemonClient(search: string): DaemonClient {
  const baseUrl = import.meta.env.VITE_CCX_DAEMON_URL as string | undefined;
  if (baseUrl) {
    return new WsDaemonClient({ baseUrl, token: localStorage.getItem("ccx.token") ?? "" });
  }
  const scenario = parseScenario(search);
  return new MockDaemonClient({
    seed: scenario === "empty" ? "empty" : "default",
    simulate: scenario === "live",
    startDown: scenario === "down",
  });
}
