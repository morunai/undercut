/**
 * Dev/preview-server proxy for the "live" daemon client (VITE_CCX_DAEMON=live or ?daemon=live).
 *
 * The page talks to its own origin (`/v1/...`); this Node-side proxy forwards to the daemon on loopback and adds
 * `Authorization: Bearer <token>` read from `$CCX_HOME/token` on every request. The webview/browser never sees the
 * token (ADR 0002 D10.1, D11: never in localStorage, URLs or the bundle).
 *
 * Only requests from the dev server's own origin are forwarded (a random website in the same browser must not be
 * able to ride on the token), and the browser `Origin` is then dropped so the daemon sees a local non-browser
 * client. In the Tauri app the Rust side plays this role over IPC (src-tauri/src/bridge.rs,
 * src/daemon/tauri-bridge.ts); this file is dev tooling only.
 *
 * Nothing here runs unless a request to /v1 arrives, so unit tests and mock-mode screenshots never touch $CCX_HOME.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProxyOptions } from "vite";

const DEFAULT_PORT = 47800; // packages/protocol DEFAULT_PORT (not imported: vite.config runs outside the app bundle)

export function daemonTarget(env: NodeJS.ProcessEnv = process.env): string {
  return env.CCX_DAEMON_URL ?? `http://127.0.0.1:${env.CCX_PORT ?? DEFAULT_PORT}`;
}

function readToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = env.CCX_HOME ?? join(homedir(), ".ccx");
  try {
    return readFileSync(join(home, "token"), "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Same-origin pages of the dev (1420) and preview (4173) servers. */
export function allowedOrigin(origin: string | undefined, ports: number[]): boolean {
  if (origin === undefined) return true; // non-browser local client (curl); it could read the token file itself
  try {
    const u = new URL(origin);
    return (u.hostname === "localhost" || u.hostname === "127.0.0.1") && ports.includes(Number(u.port));
  } catch {
    return false;
  }
}

export function daemonProxy(ports: number[]): Record<string, ProxyOptions> {
  const originOk = (req: IncomingMessage) => allowedOrigin(req.headers.origin, ports);
  return {
    "/v1": {
      target: daemonTarget(),
      changeOrigin: true,
      ws: true,
      // Returning false answers 404 without proxying.
      bypass: (req) => (originOk(req) ? undefined : false),
      configure: (proxy) => {
        proxy.on("proxyReq", (proxyReq) => {
          proxyReq.removeHeader("origin");
          const token = readToken();
          if (token) proxyReq.setHeader("authorization", `Bearer ${token}`);
        });
        proxy.on("proxyReqWs", (proxyReq, req, socket) => {
          if (!originOk(req)) {
            socket.destroy();
            return;
          }
          proxyReq.removeHeader("origin");
          const token = readToken();
          if (token) proxyReq.setHeader("authorization", `Bearer ${token}`);
        });
      },
    },
  };
}
