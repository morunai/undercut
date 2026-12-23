/** Pairing routes over HTTP: unauthenticated claim/poll, Mac-only administration, device tokens, revocation. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type ListDevicesResponse,
  type PairingClaimResponse,
  type PairingDecisionResponse,
  type PairingOffer,
  type PairingPendingResponse,
  type PairingPollResponse,
  ROUTES,
  routePath,
} from "@ccx/protocol";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import { PairingService } from "../pairing";
import { createStore, type SqliteStore } from "../store";
import { FakeThreadService } from "./fake";
import { createFetchHandler, type RunningServer, startServer } from "./index";

const TOKEN = "t".repeat(43);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const JSON_CT = { "content-type": "application/json" };

let store: SqliteStore;
let pairing: PairingService;
let srv: RunningServer;
let base: string;

const reachability = async () => ({
  ok: true,
  tailscale: { enabled: true, installed: true, running: true, ips: ["100.64.0.7"], listening: true },
  listening: ["127.0.0.1", "100.64.0.7"],
  hosts: [{ host: "100.64.0.7", kind: "tailscale" as const, listening: true }],
  problems: [],
});

function makePairing(clock = new ManualClock(), bus = new InMemoryEventBus()): PairingService {
  return new PairingService({
    store,
    bus,
    clock,
    ids: createIdProvider(),
    token: () => TOKEN,
    port: () => 47800,
    reachability,
    allowLoopbackClaim: true,
    onRevoke: (id) => srv.disconnectDevice(id),
  });
}

beforeAll(() => {
  store = createStore({ path: ":memory:", clock: new ManualClock() });
  const bus = new InMemoryEventBus();
  pairing = makePairing(new ManualClock(), bus);
  srv = startServer({
    hostnames: ["127.0.0.1"],
    port: 0,
    token: TOKEN,
    bus,
    threads: new FakeThreadService(bus),
    pairing,
    log: () => {},
  });
  base = srv.urls[0] as string;
});
afterAll(async () => {
  pairing.dispose();
  await srv.stop();
  store.close();
});

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = AUTH) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : JSON_CT) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Pair one device end to end; returns its token and id. */
async function pairDevice(name = "iPhone"): Promise<{ token: string; deviceId: string }> {
  const offer = (await (await call("POST", ROUTES.pairingOffer.path)).json()) as PairingOffer;
  const claimRes = await call("POST", ROUTES.pairingClaim.path, { code: offer.code, deviceName: name }, {});
  expect(claimRes.status).toBe(202);
  const claim = (await claimRes.json()) as PairingClaimResponse;
  const pending = (await (await call("GET", ROUTES.pairingPending.path)).json()) as PairingPendingResponse;
  expect(pending.claims.map((c) => c.id)).toContain(claim.claimId);
  const approved = await call("POST", routePath("pairingApprove", { id: claim.claimId }));
  expect(approved.status).toBe(200);
  expect(((await approved.json()) as PairingDecisionResponse).device?.name).toBe(name);
  const poll = (await (
    await call("POST", ROUTES.pairingPoll.path, { pollToken: claim.pollToken }, {})
  ).json()) as PairingPollResponse;
  expect(poll.status).toBe("approved");
  return { token: poll.token as string, deviceId: poll.deviceId as string };
}

describe("pairing over HTTP", () => {
  test("claim and poll need no Authorization; everything else still does", async () => {
    expect((await call("POST", ROUTES.pairingOffer.path, undefined, {})).status).toBe(401);
    expect((await call("GET", ROUTES.devices.path, undefined, {})).status).toBe(401);
    const offer = (await (await call("POST", ROUTES.pairingOffer.path)).json()) as PairingOffer;
    expect(offer.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(offer.reachability.ok).toBe(true);
    const wrong = await call("POST", ROUTES.pairingClaim.path, { code: "0000-0000", deviceName: "x" }, {});
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).not.toContain(offer.code);
    const bad = await call("POST", ROUTES.pairingClaim.path, { code: offer.code }, {});
    expect(bad.status).toBe(400);
    const unknownPoll = await call("POST", ROUTES.pairingPoll.path, { pollToken: "nope" }, {});
    expect(unknownPoll.status).toBe(404);
  });

  test("full flow: the device token works on every route, admin routes stay Mac-only, revoke closes its sockets", async () => {
    const { token, deviceId } = await pairDevice("Test iPhone");
    expect(token.startsWith("ccxd_")).toBe(true);
    const dev = { authorization: `Bearer ${token}` };
    expect((await call("GET", ROUTES.state.path, undefined, dev)).status).toBe(200);
    const health = (await (await call("GET", ROUTES.health.path, undefined, dev)).json()) as { fingerprint?: string };
    expect(health.fingerprint).toMatch(/^[0-9a-f]{4}-/);
    // A device cannot pair more devices or list/revoke others.
    for (const [method, path] of [
      ["POST", ROUTES.pairingOffer.path],
      ["GET", ROUTES.pairingPending.path],
      ["GET", ROUTES.devices.path],
      ["DELETE", routePath("revokeDevice", { id: deviceId })],
    ] as const) {
      expect((await call(method, path, undefined, dev)).status, `${method} ${path}`).toBe(403);
    }
    const list = (await (await call("GET", ROUTES.devices.path)).json()) as ListDevicesResponse;
    expect(list.devices.map((d) => d.id)).toContain(deviceId);

    const ws = new WebSocket(`${base.replace("http", "ws")}${ROUTES.events.path}`, {
      headers: dev,
    } as unknown as string[]);
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
    await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));

    expect((await call("DELETE", routePath("revokeDevice", { id: deviceId }))).status).toBe(200);
    expect(await closed).toBe(4401);
    expect((await call("GET", ROUTES.state.path, undefined, dev)).status).toBe(401);
    expect((await call("DELETE", routePath("revokeDevice", { id: deviceId }))).status).toBe(404);
    // The Mac's own token is unaffected.
    expect((await call("GET", ROUTES.state.path)).status).toBe(200);
  });

  test("deny: the poll says so and no device is created", async () => {
    const offer = (await (await call("POST", ROUTES.pairingOffer.path)).json()) as PairingOffer;
    const claim = (await (
      await call("POST", ROUTES.pairingClaim.path, { code: offer.code, deviceName: "Stranger" }, {})
    ).json()) as PairingClaimResponse;
    const before = ((await (await call("GET", ROUTES.devices.path)).json()) as ListDevicesResponse).devices.length;
    expect((await call("POST", routePath("pairingDeny", { id: claim.claimId }))).status).toBe(200);
    expect((await call("POST", routePath("pairingApprove", { id: claim.claimId }))).status).toBe(409);
    const poll = (await (
      await call("POST", ROUTES.pairingPoll.path, { pollToken: claim.pollToken }, {})
    ).json()) as PairingPollResponse;
    expect(poll).toMatchObject({ status: "denied" });
    expect(poll.token).toBeUndefined();
    expect(((await (await call("GET", ROUTES.devices.path)).json()) as ListDevicesResponse).devices.length).toBe(
      before,
    );
  });
});

test("a new token for the Mac's own clients leaves paired devices connected", async () => {
  const { token } = await pairDevice("Kept");
  const open = async (key: string) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}${ROUTES.events.path}`, {
      headers: { authorization: `Bearer ${key}` },
    } as never);
    const closed: number[] = [];
    ws.addEventListener("close", (e) => closed.push(e.code));
    await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
    return { ws, closed };
  };
  const [own, device] = [await open(TOKEN), await open(token)];
  srv.setToken("n".repeat(43));
  while (own.closed.length === 0) await Bun.sleep(5);
  await Bun.sleep(50);
  expect([own.closed, device.closed]).toEqual([[4401], []]);
  srv.setToken(TOKEN);
  device.ws.close();
});

test("a paired device hears of no other device's pairing or revocation; the Mac's own clients do", async () => {
  const { token } = await pairDevice("Listener");
  const open = async (key: string) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}${ROUTES.events.path}`, {
      headers: { authorization: `Bearer ${key}` },
    } as never);
    const types: string[] = [];
    ws.addEventListener("message", (m) => types.push((JSON.parse(String(m.data)) as { type: string }).type));
    while (types.length === 0) await Bun.sleep(5);
    return { ws, types };
  };
  const [own, device] = [await open(TOKEN), await open(token)];
  const other = await pairDevice("Other");
  expect((await call("DELETE", routePath("revokeDevice", { id: other.deviceId }))).status).toBe(200);
  while (!own.types.includes("device.revoked")) await Bun.sleep(5);
  await Bun.sleep(50);
  expect(own.types).toEqual(expect.arrayContaining(["pairing.requested", "pairing.resolved", "device.revoked"]));
  expect(device.types.filter((t) => t.startsWith("pairing.") || t === "device.revoked")).toEqual([]);
  own.ws.close();
  device.ws.close();
});

describe("pairing on the Tailscale listener", () => {
  test("claim works without auth; administration does not exist there (404)", async () => {
    const p = makePairing();
    const handler = createFetchHandler({
      token: TOKEN,
      listener: "remote",
      threads: new FakeThreadService(new InMemoryEventBus()),
      pairing: p,
      health: { version: "x", startedAt: 0 },
    });
    const srvLike = {
      upgrade: () => true,
      requestIP: () => ({ address: "100.70.1.2" }),
      timeout: () => {},
    } as unknown as Parameters<typeof handler>[1];
    const hit = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      handler(
        new Request(`http://100.64.0.7:47800${path}`, {
          method,
          headers: { ...headers, ...(body === undefined ? {} : JSON_CT) },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        srvLike,
      );
    for (const [method, path] of [
      ["POST", ROUTES.pairingOffer.path],
      ["GET", ROUTES.pairingPending.path],
      ["GET", ROUTES.devices.path],
    ] as const) {
      expect((await hit(method, path, AUTH))?.status, path).toBe(404);
    }
    const offer = await p.offer();
    const res = await hit("POST", ROUTES.pairingClaim.path, {}, { code: offer.code, deviceName: "Phone" });
    expect(res?.status).toBe(202);
    expect(p.pending()[0]?.peer).toMatchObject({ address: "100.70.1.2", local: false });
    // Paired anew, it is let in although its old key failed here again and again.
    const health = (token: string) => hit("GET", ROUTES.health.path, { authorization: `Bearer ${token}` });
    for (let i = 0; i < 11; i++) await health("old key");
    expect((await health("old key"))?.status).toBe(429);
    const { claimId, pollToken } = (await (res as Response).json()) as PairingClaimResponse;
    p.approve(claimId);
    const poll = (await (await hit("POST", ROUTES.pairingPoll.path, {}, { pollToken }))?.json()) as PairingPollResponse;
    expect((await health(poll.token as string))?.status).toBe(200);
    p.dispose();
  });
});
