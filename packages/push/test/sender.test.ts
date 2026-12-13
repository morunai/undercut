import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, permissionRequest } from "../src/payload.ts";
import { ApnsSender } from "../src/sender.ts";
import { CurlTransport, Http2Transport, parseCurlOutput, type ApnsTransport } from "../src/transport.ts";
import type { ApnsConfig, Logger } from "../src/types.ts";
import { bearer, verifyEs256 } from "./helpers/jwt-verify.ts";
import { MockApns } from "./helpers/mock-apns.ts";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const DEVICE = "a1".repeat(32);
const DEVICE2 = "b2".repeat(32);
const MIN = 60_000;
const thread = { id: "thr_1", title: "feat-auth", projectName: "Project A" };
const perm = permissionRequest(thread, { id: "perm_1", toolName: "Bash", toolInput: { command: "npm test" } });

function recordingLogger() {
  const lines: string[] = [];
  const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
  return { lines, logger };
}

const curlHasHttp2 = (() => {
  const r = spawnSync("curl", ["--version"], { encoding: "utf8" });
  return r.status === 0 && /\bHTTP2\b/.test(r.stdout);
})();

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ccx-push-sender-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const transports: Array<[string, (m: MockApns) => ApnsTransport, boolean]> = [
  ["http2", (m) => new Http2Transport({ ca: m.certPem, timeoutMs: 5000 }), true],
  [
    "curl",
    (m) => {
      const caFile = join(tmp, `ca-${Math.random().toString(36).slice(2)}.pem`);
      writeFileSync(caFile, m.certPem);
      return new CurlTransport({ caFile, timeoutMs: 5000 });
    },
    curlHasHttp2,
  ],
];

for (const [name, makeTransport, available] of transports) {
  describe.skipIf(!available)(`ApnsSender over ${name}`, () => {
    let mock: MockApns;
    let clock: number;
    let delays: number[];
    let sender: ApnsSender;
    let log: ReturnType<typeof recordingLogger>;

    function makeSender(overrides: Partial<ApnsConfig> = {}, maxRetries = 3) {
      const config: ApnsConfig = {
        keyPath: "/unused",
        keyId: "ABC123DEFG",
        teamId: "TEAM123456",
        bundleId: "dev.example.ccx",
        environment: "development",
        endpoint: mock.origin,
        ...overrides,
      };
      return new ApnsSender({
        config,
        key: keyPem,
        transport: makeTransport(mock),
        logger: log.logger,
        now: () => clock,
        sleep: async (ms) => {
          delays.push(ms);
        },
        random: () => 1,
        maxRetries,
        baseDelayMs: 100,
        maxDelayMs: 1000,
      });
    }

    beforeEach(async () => {
      mock = await new MockApns().start();
      clock = 1_765_600_000_000;
      delays = [];
      log = recordingLogger();
      sender = makeSender();
    });
    afterEach(async () => {
      await sender.close();
      await mock.stop();
    });

    test("200: request shape, headers and a valid provider JWT", async () => {
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: true, status: 200, attempts: 1, dropDeviceToken: false });
      expect(mock.requests).toHaveLength(1);
      const req = mock.requests[0]!;
      expect(req.method).toBe("POST");
      expect(req.path).toBe(`/3/device/${DEVICE}`);
      expect(req.headers["apns-topic"]).toBe("dev.example.ccx");
      expect(req.headers["apns-push-type"]).toBe("alert");
      expect(req.headers["apns-priority"]).toBe("10");
      expect(req.headers["apns-collapse-id"]).toBe("perm_1");
      expect(req.headers["content-type"]).toBe("application/json");
      expect(req.headers["apns-id"]).toMatch(/^[0-9a-f-]{36}$/);
      expect(r.apnsId).toBe(req.headers["apns-id"]!);
      expect(JSON.parse(req.body)).toEqual(perm.payload);

      const jwt = await verifyEs256(bearer(req.headers), publicKey);
      expect(jwt.header).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
      expect(jwt.claims).toEqual({ iss: "TEAM123456", iat: Math.floor(clock / 1000) });
      expect(jwt.signatureValid).toBe(true);
    });

    test("reuses the cached JWT across sends and rotates it after 50 min", async () => {
      await sender.send(DEVICE, perm);
      clock += 10 * MIN;
      await sender.send(DEVICE, perm);
      clock += 40 * MIN;
      await sender.send(DEVICE, perm);
      const [a, b, c] = mock.requests.map((r) => bearer(r.headers));
      expect(a).toBe(b!);
      expect(c).not.toBe(a!);
      expect((await verifyEs256(c!, publicKey)).claims.iat).toBe(Math.floor(clock / 1000));
    });

    test("background push headers + expiration", async () => {
      const n = permissionRequest(thread, { id: "p2", toolName: "Read", expiresAt: clock + 60_000 }, { now: () => clock });
      await sender.send(DEVICE, n);
      expect(mock.requests[0]!.headers["apns-expiration"]).toBe(String(Math.floor((clock + 60_000) / 1000)));
    });

    test("400 BadDeviceToken → dropDeviceToken, no retry", async () => {
      mock.reply({ status: 400, reason: "BadDeviceToken" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 400, reason: "BadDeviceToken", dropDeviceToken: true, attempts: 1 });
      expect(delays).toEqual([]);
    });

    test("400 DeviceTokenNotForTopic → drop", async () => {
      mock.reply({ status: 400, reason: "DeviceTokenNotForTopic" });
      expect((await sender.send(DEVICE, perm)).dropDeviceToken).toBe(true);
    });

    test("400 BadCollapseId → error, keep token", async () => {
      mock.reply({ status: 400, reason: "BadCollapseId" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 400, reason: "BadCollapseId", dropDeviceToken: false, attempts: 1 });
    });

    test("410 Unregistered → dropDeviceToken", async () => {
      mock.reply({ status: 410, reason: "Unregistered" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 410, reason: "Unregistered", dropDeviceToken: true, attempts: 1 });
    });

    test("429 then 503 then 200 → retried with exponential backoff", async () => {
      mock.reply({ status: 429, reason: "TooManyRequests" }, { status: 503, reason: "ServiceUnavailable" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: true, status: 200, attempts: 3 });
      expect(delays).toEqual([100, 200]);
      // same apns-id across retries so APNs/logs can correlate
      expect(new Set(mock.requests.map((q) => q.headers["apns-id"])).size).toBe(1);
    });

    test("persistent 500 → gives up after maxRetries", async () => {
      mock.reply(...Array.from({ length: 10 }, () => ({ status: 500, reason: "InternalServerError" })));
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 500, reason: "InternalServerError", attempts: 4, dropDeviceToken: false });
      expect(delays).toEqual([100, 200, 400]);
    });

    test("backoff is capped and honours retry-after", async () => {
      await sender.close();
      sender = makeSender({}, 6);
      mock.reply(
        { status: 503, reason: "ServiceUnavailable", headers: { "retry-after": "0.5" } },
        ...Array.from({ length: 6 }, () => ({ status: 503, reason: "ServiceUnavailable" })),
      );
      await sender.send(DEVICE, perm);
      expect(delays).toEqual([500, 200, 400, 800, 1000, 1000]);
    });

    test("403 ExpiredProviderToken → refresh JWT and retry once", async () => {
      await sender.send(DEVICE, perm); // mint token at t0
      clock += 25 * MIN; // still cached (< 50 min) but old enough to refresh
      mock.reply({ status: 403, reason: "ExpiredProviderToken" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: true, attempts: 2 });
      const [first, rejected, retried] = mock.requests.map((q) => bearer(q.headers));
      expect(rejected).toBe(first!);
      expect(retried).not.toBe(rejected!);
      const d = await verifyEs256(retried!, publicKey);
      expect(d.signatureValid).toBe(true);
      expect(d.claims.iat).toBe(Math.floor(clock / 1000));
      expect(delays).toEqual([]);
    });

    test("ExpiredProviderToken twice → only one refresh, then fail", async () => {
      await sender.send(DEVICE, perm);
      clock += 25 * MIN;
      mock.reply({ status: 403, reason: "ExpiredProviderToken" }, { status: 403, reason: "ExpiredProviderToken" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 403, reason: "ExpiredProviderToken", attempts: 2 });
      expect(mock.requests).toHaveLength(3);
    });

    test("ExpiredProviderToken for a fresh (<20 min) token → no refresh (Apple throttles updates)", async () => {
      mock.reply({ status: 403, reason: "ExpiredProviderToken" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 403, reason: "ExpiredProviderToken", attempts: 1 });
      expect(log.lines.some((l) => l.includes("system clock"))).toBe(true);
    });

    test("concurrent sends that all hit ExpiredProviderToken each retry with the one refreshed JWT", async () => {
      await sender.send(DEVICE, perm); // mint token at t0
      clock += 25 * MIN;
      mock.reply({ status: 403, reason: "ExpiredProviderToken" }, { status: 403, reason: "ExpiredProviderToken" });
      const r = await sender.sendMany([DEVICE, DEVICE2], perm);
      expect(r.results.map((x) => x.result.ok)).toEqual([true, true]);
      expect(r.results.map((x) => x.result.attempts)).toEqual([2, 2]);
      const tokens = mock.requests.map((q) => bearer(q.headers));
      // t0 token for the first send and both rejected requests, then exactly one new token.
      expect(new Set(tokens).size).toBe(2);
      expect(tokens[3]).toBe(tokens[4]!);
      expect(tokens[3]).not.toBe(tokens[0]!);
    });

    test("403 InvalidProviderToken → fail fast, logged once", async () => {
      mock.reply({ status: 403, reason: "InvalidProviderToken" }, { status: 403, reason: "InvalidProviderToken" });
      expect((await sender.send(DEVICE, perm)).attempts).toBe(1);
      await sender.send(DEVICE, perm);
      expect(log.lines.filter((l) => l.includes("InvalidProviderToken"))).toHaveLength(1);
    });

    test("stream reset / connection drop → retried as network error", async () => {
      mock.reply({ action: "reset" }, { action: "destroy" });
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: true, attempts: 3 });
      expect(delays).toEqual([100, 200]);
    });

    test("server unreachable → NetworkError after retries", async () => {
      await sender.close();
      sender = makeSender({ endpoint: "https://127.0.0.1:1" }, 2);
      const r = await sender.send(DEVICE, perm);
      expect(r).toMatchObject({ ok: false, status: 0, reason: "NetworkError", attempts: 3 });
    });

    test("malformed device token and oversize payload are rejected locally", async () => {
      const bad = await sender.send("not-a-token", perm);
      expect(bad).toMatchObject({ ok: false, reason: "MalformedDeviceToken", dropDeviceToken: true, attempts: 0 });
      const big = await sender.send(DEVICE, { ...perm, payload: { aps: {}, x: "y".repeat(5000) } });
      expect(big).toMatchObject({ ok: false, reason: "PayloadTooLarge", dropDeviceToken: false, attempts: 0 });
      expect(mock.requests).toHaveLength(0);
    });

    test("sendMany: dedupes and reports tokens to drop", async () => {
      mock.reply({ status: 200 }, { status: 410, reason: "Unregistered" });
      const r = await sender.sendMany([DEVICE, DEVICE2, DEVICE], done(thread));
      expect(r.results).toHaveLength(2);
      expect(r.tokensToDrop).toHaveLength(1);
      expect(mock.requests).toHaveLength(2);
    });

    test("logs never contain the JWT or full device tokens", async () => {
      mock.reply({ status: 410, reason: "Unregistered" }, { status: 503 }, { status: 400, reason: "BadDeviceToken" });
      await sender.send(DEVICE, perm);
      await sender.send(DEVICE2, perm);
      const jwt = bearer(mock.requests[0]!.headers);
      const all = log.lines.join("\n");
      expect(all).not.toContain(jwt);
      expect(all).not.toContain(jwt.split(".")[2]!);
      expect(all).not.toContain(DEVICE);
      expect(all).not.toContain(DEVICE2);
    });
  });
}

describe("Http2Transport connection management", () => {
  let mock: MockApns;
  beforeEach(async () => {
    mock = await new MockApns().start();
  });
  afterEach(async () => {
    await mock.stop();
  });

  test("multiplexes concurrent requests over one connection", async () => {
    const t = new Http2Transport({ ca: mock.certPem });
    const reqs = Array.from({ length: 20 }, (_, i) =>
      t.request({ origin: mock.origin, path: `/3/device/${i}`, headers: { "apns-id": String(i) }, body: "{}" }),
    );
    const res = await Promise.all(reqs);
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.map((r) => r.headers["apns-id"])).toEqual(Array.from({ length: 20 }, (_, i) => String(i)));
    expect(mock.sessions).toBe(1);
    expect(t.connectCount).toBe(1);
    await t.close();
  });

  test("reconnects after GOAWAY", async () => {
    const t = new Http2Transport({ ca: mock.certPem });
    mock.reply({ action: "goaway-after" });
    const a = await t.request({ origin: mock.origin, path: "/3/device/x", headers: {}, body: "{}" });
    expect(a.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const b = await t.request({ origin: mock.origin, path: "/3/device/x", headers: {}, body: "{}" });
    expect(b.status).toBe(200);
    expect(t.connectCount).toBe(2);
    await t.close();
  });

  test("rejects an untrusted certificate", async () => {
    const t = new Http2Transport();
    await expect(t.request({ origin: mock.origin, path: "/3/device/x", headers: {}, body: "{}" })).rejects.toThrow();
    expect(mock.requests).toHaveLength(0);
    await t.close();
  });

  test("times out a hung request", async () => {
    const t = new Http2Transport({ ca: mock.certPem, timeoutMs: 200 });
    // Fake a server that never answers by pointing at a stream path we stall on.
    const { default: http2 } = await import("node:http2");
    const stall = http2.createSecureServer({ key: (mock as unknown as { keyPem: string }).keyPem, cert: mock.certPem });
    stall.on("stream", () => {});
    await new Promise<void>((r) => stall.listen(0, "127.0.0.1", () => r()));
    const origin = `https://127.0.0.1:${(stall.address() as { port: number }).port}`;
    await expect(t.request({ origin, path: "/3/device/x", headers: {}, body: "{}" })).rejects.toThrow(/timed out/);
    await t.close();
    await new Promise<void>((r) => stall.close(() => r()));
  });

  test("a timed-out request abandons the session so the retry gets a fresh connection", async () => {
    // Simulates a half-dead long-lived connection (e.g. after sleep/wake or a network change):
    // the first session swallows every stream; later sessions answer normally.
    const { default: http2 } = await import("node:http2");
    let sessions = 0;
    const srv = http2.createSecureServer({ key: (mock as unknown as { keyPem: string }).keyPem, cert: mock.certPem });
    srv.on("session", (s) => {
      s.on("error", () => {});
      (s as unknown as { n: number }).n = ++sessions;
    });
    srv.on("stream", (stream: import("node:http2").ServerHttp2Stream) => {
      stream.on("error", () => {});
      if ((stream.session as unknown as { n: number }).n === 1) return; // black hole
      stream.respond({ ":status": 200 });
      stream.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const origin = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const t = new Http2Transport({ ca: mock.certPem, timeoutMs: 200 });
    await expect(t.request({ origin, path: "/3/device/x", headers: {}, body: "{}" })).rejects.toThrow(/timed out/);
    const ok = await t.request({ origin, path: "/3/device/x", headers: {}, body: "{}" });
    expect(ok.status).toBe(200);
    expect(t.connectCount).toBe(2);
    await t.close();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  test("closed transport rejects", async () => {
    const t = new Http2Transport({ ca: mock.certPem });
    await t.close();
    await expect(t.request({ origin: mock.origin, path: "/", headers: {}, body: "" })).rejects.toThrow(/closed/);
  });
});

describe.skipIf(!curlHasHttp2)("CurlTransport", () => {
  test("ignores the user's ~/.curlrc (a `fail` or `output` line there must not change behaviour)", async () => {
    const mock = await new MockApns().start();
    const curlHome = mkdtempSync(join(tmpdir(), "ccx-push-curlrc-"));
    writeFileSync(join(curlHome, ".curlrc"), `fail\noutput = "${join(curlHome, "leak")}"\n`);
    const caFile = join(curlHome, "ca.pem");
    writeFileSync(caFile, mock.certPem);
    const prev = process.env.CURL_HOME;
    process.env.CURL_HOME = curlHome;
    try {
      mock.reply({ status: 410, reason: "Unregistered" });
      const r = await new CurlTransport({ caFile, timeoutMs: 5000 }).request({
        origin: mock.origin,
        path: `/3/device/${DEVICE}`,
        headers: { authorization: "bearer secret" },
        body: "{}",
      });
      expect(r.status).toBe(410);
      expect(JSON.parse(r.body).reason).toBe("Unregistered");
    } finally {
      if (prev === undefined) delete process.env.CURL_HOME;
      else process.env.CURL_HOME = prev;
      rmSync(curlHome, { recursive: true, force: true });
      await mock.stop();
    }
  });
});

describe("parseCurlOutput", () => {
  test("status, headers, body; skips 1xx", () => {
    const raw = 'HTTP/1.1 100 Continue\r\n\r\nHTTP/2 410 \r\napns-id: abc\r\ncontent-type: application/json\r\n\r\n{"reason":"Unregistered"}';
    expect(parseCurlOutput(raw)).toEqual({
      status: 410,
      headers: { "apns-id": "abc", "content-type": "application/json" },
      body: '{"reason":"Unregistered"}',
    });
  });
  test("no body", () => {
    expect(parseCurlOutput("HTTP/2 200 \r\napns-id: x\r\n\r\n")).toMatchObject({ status: 200, body: "" });
  });
});
