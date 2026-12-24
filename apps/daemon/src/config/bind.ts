import { networkInterfaces } from "node:os";
import { CcxError } from "../errors";

export const LOOPBACK_V4 = "127.0.0.1";

type Interfaces = ReturnType<typeof networkInterfaces>;

function parseIPv4(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : undefined;
}

/** Tailscale assigns IPv4 addresses from the CGNAT range 100.64.0.0/10. */
export function isTailscaleIPv4(ip: string): boolean {
  const o = parseIPv4(ip);
  return o !== undefined && o[0] === 100 && (o[1] as number) >= 64 && (o[1] as number) <= 127;
}

/** The only addresses the daemon may ever listen on (SPEC §0.9). */
export function isAllowedBindAddress(ip: string): boolean {
  return ip === LOOPBACK_V4 || isTailscaleIPv4(ip);
}

export function assertAllowedBindAddress(ip: string): void {
  if (!isAllowedBindAddress(ip)) {
    throw new CcxError(
      "internal",
      `refusing to bind ${ip}: only ${LOOPBACK_V4} and Tailscale 100.64.0.0/10 are allowed`,
    );
  }
}

/**
 * Interfaces Tailscale creates: `utun<n>` on macOS, `tailscale<n>` on Linux (ADR 0002 C2). A 100.64/10 address on
 * any other interface is carrier-grade NAT (some ISPs, hotspots and VPNs hand those out), never Tailscale.
 */
export const TAILSCALE_INTERFACE = /^(?:utun\d+|tailscale\d*)$/;

/** Tailscale IPv4 addresses found on Tailscale interfaces (non-internal, IPv4 only). */
export function tailscaleFromInterfaces(ifaces: Interfaces = networkInterfaces()): string[] {
  const found = new Set<string>();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!TAILSCALE_INTERFACE.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && isTailscaleIPv4(a.address)) found.add(a.address);
    }
  }
  return [...found].sort();
}

/** The CLI inside Tailscale's app: the App Store and standalone builds put no `tailscale` on PATH by default. */
export const TAILSCALE_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** The Tailscale CLI to run: `bin` as found on PATH, else for the default name the app's own CLI; undefined if none. */
export function findTailscale(bin = "tailscale", appCli = TAILSCALE_APP_CLI, path?: string): string | undefined {
  const found = Bun.which(bin, path === undefined ? undefined : { PATH: path });
  if (found) return found;
  return bin === "tailscale" ? (Bun.which(appCli) ?? undefined) : undefined;
}

/** `tailscale ip -4` with a short timeout; undefined if the CLI is missing, fails, or hangs. */
export async function tailscaleFromCli(bin = "tailscale", timeoutMs = 2000): Promise<string | undefined> {
  const cli = findTailscale(bin);
  if (!cli) return undefined;
  try {
    const proc = Bun.spawn([cli, "ip", "-4"], { stdout: "pipe", stderr: "ignore", timeout: timeoutMs });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return undefined;
    return out
      .split(/\s+/)
      .map((s) => s.trim())
      .find(isTailscaleIPv4);
  } catch {
    return undefined;
  }
}

export interface BindDetection {
  /** false disables Tailscale entirely (localhost only). */
  tailscale: boolean;
  interfaces?: () => Interfaces;
  cli?: () => Promise<string | undefined>;
}

/**
 * 127.0.0.1 plus the Tailscale IPv4 (ADR 0002 C2): it must sit on a Tailscale interface (utun/tailscale). When the
 * `tailscale` CLI answers, its `ip -4` must be one of those addresses (a disagreement binds nothing remote); without
 * the CLI the first interface address is used. Never 0.0.0.0 / :: — every returned address passes
 * isAllowedBindAddress.
 */
export async function resolveBindAddresses(opts: BindDetection): Promise<string[]> {
  const addrs = [LOOPBACK_V4];
  if (opts.tailscale) {
    const candidates = tailscaleFromInterfaces((opts.interfaces ?? networkInterfaces)());
    if (candidates.length > 0) {
      const cli = await (opts.cli ?? tailscaleFromCli)();
      const ts = cli === undefined ? candidates[0] : candidates.find((c) => c === cli);
      if (ts && isTailscaleIPv4(ts)) addrs.push(ts);
    }
  }
  for (const a of addrs) assertAllowedBindAddress(a);
  return addrs;
}
