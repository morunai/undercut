import { afterEach, describe, expect, test } from "bun:test";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import type { BusEvent } from "../interfaces";
import { createStore, type SqliteStore } from "../store";
import { checkReachability, parseTailscaleStatus } from "./reachability";
import {
  DEVICE_TOKEN_PREFIX,
  daemonFingerprint,
  newPairingCode,
  normalizeCode,
  PAIRING_MAX_FAILURES,
  PairingService,
  type PairingServiceDeps,
  QR_PREFIX,
} from "./service";

const REMOTE = { address: "100.101.102.103", listener: "remote" as const };
const LOCAL = { address: "", listener: "local" as const };

let open: { store: SqliteStore; pairing: PairingService }[] = [];
afterEach(() => {
  for (const o of open) {
    o.pairing.dispose();
    o.store.close();
  }
  open = [];
});

function setup(over: Partial<PairingServiceDeps> = {}) {
  const clock = new ManualClock();
  const store = createStore({ path: ":memory:", clock });
  const bus = new InMemoryEventBus({ clock });
  const events: BusEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const revoked: string[] = [];
  const pairing = new PairingService({
    store,
    bus,
    clock,
    ids: createIdProvider(),
    token: () => "ccx_main-token",
    port: () => 47800,
    reachability: async () => ({
      ok: true,
      tailscale: { enabled: true, installed: true, running: true, ips: ["100.64.0.7"], listening: true },
      listening: ["127.0.0.1", "100.64.0.7"],
      hosts: [
        { host: "mac.tail-1.ts.net", kind: "magicdns", listening: true },
        { host: "100.64.0.7", kind: "tailscale", listening: true },
        { host: "192.168.1.20", kind: "lan", listening: false },
        { host: "127.0.0.1", kind: "loopback", listening: true },
      ],
      problems: [],
    }),
    name: "Studio",
    ownAddresses: () => ["100.64.0.7"],
    peerInfo: async () => ({ login: "me@example.com", node: "iphone" }),
    onRevoke: (id) => revoked.push(id),
    ...over,
  });
  open.push({ store, pairing });
  return { clock, store, bus, events, pairing, revoked };
}

describe("codes", () => {
  test("XXXX-XXXX in Crockford base32, normalised when typed", () => {
    for (let i = 0; i < 50; i++) expect(newPairingCode()).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeCode(" ab1o-il2z ")).toBe("AB10112Z");
    expect(daemonFingerprint("a")).toMatch(/^[0-9a-f]{4}(-[0-9a-f]{4}){3}$/);
    expect(daemonFingerprint("a")).not.toBe(daemonFingerprint("b"));
  });
});

describe("pairing flow", () => {
  test("offer → claim → approve → the poll delivers a device token once; it authenticates until revoked", async () => {
    const { pairing, events, store, revoked } = setup();
    const offer = await pairing.offer();
    expect(offer.payload).toEqual({
      v: 1,
      hosts: ["mac.tail-1.ts.net", "100.64.0.7"],
      port: 47800,
      code: offer.code,
      fingerprint: daemonFingerprint("ccx_main-token"),
      name: "Studio",
      expiresAt: offer.expiresAt,
    });
    expect(offer.qr.startsWith(QR_PREFIX)).toBe(true);
    expect(JSON.parse(Buffer.from(offer.qr.slice(QR_PREFIX.length), "base64url").toString())).toEqual(offer.payload);

    const claim = await pairing.claim(
      { code: offer.code.toLowerCase().replace("-", " "), deviceName: "Alex's iPhone" },
      REMOTE,
    );
    expect(claim.status).toBe("pending");
    expect(claim.fingerprint).toBe(offer.payload.fingerprint);
    const pending = pairing.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.peer).toEqual({
      address: REMOTE.address,
      local: false,
      login: "me@example.com",
      node: "iphone",
    });
    expect(pending[0]?.id).not.toBe(claim.pollToken);
    expect(events.map((e) => e.type)).toEqual(["pairing.requested"]);

    expect(pairing.poll(claim.pollToken, REMOTE).status).toBe("pending");
    const decided = pairing.approve(claim.claimId);
    expect(decided.claim.status).toBe("approved");
    expect(decided.device?.name).toBe("Alex's iPhone");
    expect(events.map((e) => e.type)).toEqual(["pairing.requested", "pairing.resolved"]);

    const got = pairing.poll(claim.pollToken, REMOTE);
    expect(got.status).toBe("approved");
    expect(got.token?.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);
    expect(got.deviceId).toBe(decided.device?.id as string);
    // Delivered once.
    expect(() => pairing.poll(claim.pollToken, REMOTE)).toThrow(/unknown or finished/);
    // Stored hashed only.
    const row = store.getDevice(got.deviceId as string);
    expect(row?.tokenSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(got.token as string);

    const token = got.token as string;
    expect(pairing.authenticate(token)).toBe(got.deviceId as string);
    expect(pairing.authenticate(`${token}x`)).toBeUndefined();
    expect(pairing.authenticate("ccx_main-token")).toBeUndefined();
    expect(pairing.devices().devices.map((d) => d.id)).toEqual([got.deviceId as string]);
    expect(pairing.devices().devices[0]?.lastSeenAt).toBeDefined();

    pairing.revoke(got.deviceId as string);
    expect(revoked).toEqual([got.deviceId as string]);
    expect(pairing.authenticate(token)).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "device.revoked", payload: { deviceId: got.deviceId } });
    expect(() => pairing.revoke(got.deviceId as string)).toThrow(/not found/);
  });

  test("the code is single use and expires; a new offer replaces the old code", async () => {
    const { pairing, clock } = setup();
    const a = await pairing.offer();
    const b = await pairing.offer();
    await expect(pairing.claim({ code: a.code, deviceName: "x" }, REMOTE)).rejects.toThrow(/not valid/);
    await pairing.claim({ code: b.code, deviceName: "x" }, REMOTE);
    await expect(pairing.claim({ code: b.code, deviceName: "y" }, REMOTE)).rejects.toThrow(/no pairing code is open/);
    const c = await pairing.offer();
    clock.advance(5 * 60_000 + 1);
    await expect(pairing.claim({ code: c.code, deviceName: "z" }, REMOTE)).rejects.toThrow(/no pairing code is open/);
  });

  test(`${PAIRING_MAX_FAILURES} wrong codes close the window`, async () => {
    const { pairing } = setup();
    const offer = await pairing.offer();
    for (let i = 0; i < PAIRING_MAX_FAILURES; i++) {
      await expect(pairing.claim({ code: "0000-0000", deviceName: "x" }, REMOTE)).rejects.toMatchObject({
        code: "forbidden",
      });
    }
    await expect(pairing.claim({ code: offer.code, deviceName: "x" }, REMOTE)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("claims are rate-limited per address", async () => {
    const { pairing } = setup();
    let limited = false;
    for (let i = 0; i < 40 && !limited; i++) {
      await pairing.offer();
      try {
        await pairing.claim({ code: "0000-0000", deviceName: "x" }, REMOTE);
      } catch (err) {
        if ((err as { code?: string }).code === "rate_limited") limited = true;
      }
    }
    expect(limited).toBe(true);
    // Another address is not affected.
    const offer = await pairing.offer();
    expect(
      (await pairing.claim({ code: offer.code, deviceName: "x" }, { ...REMOTE, address: "100.64.9.9" })).status,
    ).toBe("pending");
  });

  test("a claim from this Mac itself is refused unless allowed (simulator, tests)", async () => {
    const { pairing } = setup();
    const offer = await pairing.offer();
    await expect(pairing.claim({ code: offer.code, deviceName: "x" }, LOCAL)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      pairing.claim({ code: offer.code, deviceName: "x" }, { address: "100.64.0.7", listener: "remote" }),
    ).rejects.toMatchObject({ code: "forbidden" });

    const allowed = setup({ allowLoopbackClaim: true }).pairing;
    const o2 = await allowed.offer();
    expect(o2.payload.hosts).toContain("127.0.0.1");
    await allowed.claim({ code: o2.code, deviceName: "Simulator" }, LOCAL);
    expect(allowed.pending()[0]?.peer).toEqual({ address: "127.0.0.1", local: true });
  });

  test("deny; unanswered claims expire; an approved token never fetched is removed again", async () => {
    const { pairing, clock, events, store } = setup();
    let offer = await pairing.offer();
    const denied = await pairing.claim({ code: offer.code, deviceName: "a" }, REMOTE);
    pairing.deny(denied.claimId);
    expect(() => pairing.approve(denied.claimId)).toThrow(/already denied/);
    expect(pairing.poll(denied.pollToken, REMOTE)).toMatchObject({ status: "denied" });
    expect(pairing.poll.bind(pairing, denied.pollToken, REMOTE)).toThrow();

    offer = await pairing.offer();
    const late = await pairing.claim({ code: offer.code, deviceName: "b" }, REMOTE);
    clock.advance(5 * 60_000 + 1);
    pairing.sweep();
    expect(events.at(-1)).toMatchObject({ type: "pairing.resolved", payload: { claim: { status: "expired" } } });
    expect(pairing.poll(late.pollToken, REMOTE).status).toBe("expired");
    expect(pairing.pending()).toEqual([]);

    offer = await pairing.offer();
    const lost = await pairing.claim({ code: offer.code, deviceName: "c" }, REMOTE);
    const { device } = pairing.approve(lost.claimId);
    expect(store.listDevices()).toHaveLength(1);
    clock.advance(10 * 60_000);
    pairing.sweep();
    expect(store.listDevices()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "device.revoked", payload: { deviceId: device?.id } });
  });

  test("device names are single-line and bounded", async () => {
    const { pairing } = setup();
    const offer = await pairing.offer();
    await pairing.claim({ code: offer.code, deviceName: "my\nphone‮" }, REMOTE);
    expect(pairing.pending()[0]?.deviceName).toBe("my phone");
  });
});

describe("reachability", () => {
  const status = {
    BackendState: "Running",
    Self: { DNSName: "mac.tail-1.ts.net.", TailscaleIPs: ["100.64.0.7", "fd7a:115c::7"] },
  };
  const ifaces = () =>
    ({
      en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      utun4: [{ address: "100.64.0.7", family: "IPv4", internal: false }],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    }) as unknown as ReturnType<typeof import("node:os").networkInterfaces>;

  test("parses tailscale status", () => {
    expect(parseTailscaleStatus(status)).toEqual({ running: true, dnsName: "mac.tail-1.ts.net", ips: ["100.64.0.7"] });
    expect(parseTailscaleStatus(undefined)).toEqual({ running: false, ips: [] });
  });

  test("listening on Tailscale: ok, MagicDNS first, LAN reported but not listened on", async () => {
    const r = await checkReachability({
      enabled: true,
      installed: true,
      run: async () => status,
      listening: ["127.0.0.1", "100.64.0.7"],
      interfaces: ifaces,
    });
    expect(r.ok).toBe(true);
    expect(r.problems).toEqual([]);
    expect(r.hosts).toEqual([
      { host: "mac.tail-1.ts.net", kind: "magicdns", listening: true },
      { host: "100.64.0.7", kind: "tailscale", listening: true },
      { host: "192.168.1.20", kind: "lan", listening: false },
      { host: "127.0.0.1", kind: "loopback", listening: true },
    ]);
  });

  test("each missing prerequisite is named", async () => {
    const base = { run: async () => undefined, listening: ["127.0.0.1"], interfaces: ifaces };
    const codes = async (over: object) =>
      (await checkReachability({ enabled: true, installed: true, ...base, ...over })).problems.map((p) => p.code);
    expect(await codes({ enabled: false })).toEqual(["tailscale_disabled"]);
    expect(await codes({ installed: false })).toEqual(["tailscale_missing"]);
    expect(await codes({ run: async () => ({ BackendState: "Stopped" }) })).toEqual(["tailscale_stopped"]);
    expect(await codes({ run: async () => status })).toEqual(["tailscale_not_listening"]);
  });

  test("listening on Tailscale without a CLI to check the phone is not ok, and adds no new problem code", async () => {
    const r = await checkReachability({
      enabled: true,
      installed: false,
      run: async () => undefined,
      listening: ["127.0.0.1", "100.64.0.7"],
      interfaces: ifaces,
    });
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([]);
    expect(r.tailscale).toMatchObject({ installed: false, listening: true });
  });
});
