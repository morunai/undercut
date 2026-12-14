/** The daemon wires pairing end to end (loopback claims allowed for the test, like the simulator). */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ROUTES, routePath } from "@ccx/protocol";
import { type Daemon, startDaemon } from "../daemon";
import { tempDir, testTmuxSocket } from "../testing";

const socket = testTmuxSocket();
let daemon: Daemon | undefined;
afterAll(async () => {
  await daemon?.stop();
  spawnSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
});

test("pair a device through the running daemon; its token works until revoked; health carries the fingerprint", async () => {
  const home = join(tempDir("pair-"), "ccx");
  const env = {
    ...process.env,
    CCX_HOME: home,
    CCX_PORT: "",
    CCX_TMUX_SOCKET: socket,
    CCX_PAIRING_ALLOW_LOOPBACK: "1",
  };
  daemon = await startDaemon({ env, port: 0, bind: { tailscale: false }, log: () => {}, paneMonitorMs: 0 });
  const d = daemon;
  const req = async (method: string, path: string, body?: unknown, token: string | null = d.config.token) => {
    const res = await fetch(`${d.url}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const health = await req("GET", ROUTES.health.path);
  expect(health.body.capabilities).toContain("pairing");
  const fingerprint = health.body.fingerprint as string;

  const offer = await req("POST", ROUTES.pairingOffer.path);
  expect(offer.status).toBe(200);
  const reach = offer.body.reachability as { ok: boolean; problems: { code: string }[] };
  // CCX_TAILSCALE=off in tests: the app is told why a phone cannot connect.
  expect(reach.ok).toBe(false);
  expect(reach.problems.map((p) => p.code)).toEqual(["tailscale_disabled"]);
  expect((offer.body.payload as { fingerprint: string }).fingerprint).toBe(fingerprint);

  const claim = await req("POST", ROUTES.pairingClaim.path, { code: offer.body.code, deviceName: "Sim" }, null);
  expect(claim.status).toBe(202);
  const approve = await req("POST", routePath("pairingApprove", { id: claim.body.claimId as string }));
  expect(approve.status).toBe(200);
  const poll = await req("POST", ROUTES.pairingPoll.path, { pollToken: claim.body.pollToken }, null);
  const token = poll.body.token as string;
  expect((await req("GET", ROUTES.state.path, undefined, token)).status).toBe(200);
  expect((await req("DELETE", routePath("revokeDevice", { id: poll.body.deviceId as string }))).status).toBe(200);
  expect((await req("GET", ROUTES.state.path, undefined, token)).status).toBe(401);
});
