/**
 * Can a phone reach this daemon? (pairing; docs/api-changes-2026-12.md "QA round" §1)
 *
 * The daemon listens on 127.0.0.1 and the Tailscale address only (SPEC §0.9), so a phone reaches it through
 * Tailscale: the MagicDNS name or the Tailscale IP. LAN addresses are reported (never listened on) so the app can
 * explain why a phone on the same Wi-Fi still needs Tailscale.
 */
import { networkInterfaces } from "node:os";
import type { PairingHost, PairingProblem, PairingReachability } from "@ccx/protocol";
import { isTailscaleIPv4, LOOPBACK_V4 } from "../config/bind";
import type { RunJson } from "../config/whois";

export interface ReachabilityInput {
  /** false: the daemon runs with CCX_TAILSCALE=off. */
  enabled: boolean;
  /** A `tailscale` CLI can be run (on PATH or inside Tailscale's app). */
  installed: boolean;
  /** `tailscale <args>` → JSON (undefined on failure). */
  run: RunJson;
  /** Addresses the daemon listens on now. */
  listening: readonly string[];
  /** Interfaces (tests). */
  interfaces?: () => ReturnType<typeof networkInterfaces>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `tailscale status --json` → running?, MagicDNS name, IPv4s. */
export function parseTailscaleStatus(status: unknown): { running: boolean; dnsName?: string; ips: string[] } {
  if (!isObj(status)) return { running: false, ips: [] };
  const running = status.BackendState === "Running";
  const self = isObj(status.Self) ? status.Self : {};
  const dns = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
  const ips = Array.isArray(self.TailscaleIPs)
    ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === "string" && isTailscaleIPv4(ip))
    : [];
  return { running, ...(dns ? { dnsName: dns } : {}), ips };
}

/** Non-internal IPv4 addresses that are not Tailscale's (Wi-Fi, Ethernet). */
export function lanAddresses(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const addrs of Object.values(ifaces)) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal && !isTailscaleIPv4(a.address)) out.add(a.address);
    }
  }
  return [...out].sort();
}

export async function checkReachability(input: ReachabilityInput): Promise<PairingReachability> {
  const listening = [...input.listening];
  const tsListening = listening.filter(isTailscaleIPv4);
  const status =
    input.enabled && input.installed ? parseTailscaleStatus(await input.run(["status", "--json"])) : undefined;
  const ips = [...new Set([...(status?.ips ?? []), ...tsListening])].sort();
  const running = status?.running ?? false;
  const listeningTs = tsListening.length > 0;
  const hosts: PairingHost[] = [];
  if (status?.dnsName) hosts.push({ host: status.dnsName, kind: "magicdns", listening: listeningTs });
  for (const ip of ips) hosts.push({ host: ip, kind: "tailscale", listening: tsListening.includes(ip) });
  for (const ip of lanAddresses((input.interfaces ?? networkInterfaces)())) {
    hosts.push({ host: ip, kind: "lan", listening: listening.includes(ip) });
  }
  hosts.push({ host: LOOPBACK_V4, kind: "loopback", listening: listening.includes(LOOPBACK_V4) });

  const problems: PairingProblem[] = [];
  if (!input.enabled) {
    problems.push({
      code: "tailscale_disabled",
      message:
        "ccx is set to this Mac only (CCX_TAILSCALE=off), so a phone cannot connect. Turn on iPhone access in Settings.",
    });
  } else if (!input.installed && !listeningTs) {
    problems.push({
      code: "tailscale_missing",
      message:
        "Your iPhone reaches this Mac through Tailscale. Install Tailscale on both and sign in to the same account.",
    });
  } else if (!running && !listeningTs) {
    problems.push({
      code: "tailscale_stopped",
      message: "Tailscale is not connected on this Mac. Open Tailscale and connect, then try again.",
    });
  } else if (!listeningTs) {
    problems.push({
      code: "tailscale_not_listening",
      message: "Tailscale is connected, but ccx is not listening on it yet. It picks it up within 30 seconds.",
    });
  }
  const tailscale: PairingReachability["tailscale"] = {
    enabled: input.enabled,
    installed: input.installed,
    running: running || listeningTs,
    ...(status?.dnsName ? { dnsName: status.dnsName } : {}),
    ips,
    listening: listeningTs,
  };
  // Listening without a CLI to run: the peer check would refuse every phone. Older apps cannot decode a new
  // problem code, so this state is `ok` false with `installed` false and `listening` true.
  return { ok: listeningTs && input.installed, tailscale, listening, hosts, problems };
}
