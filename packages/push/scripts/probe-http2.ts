/**
 * Probe: does Bun's node:http2 client work well enough for APNs?
 *
 * Runs entirely against a local TLS HTTP/2 server (no Apple calls):
 *   1. TLS + ALPN h2 round trip, trusting a self-signed cert via `ca`
 *   2. several sequential + concurrent streams on ONE session (APNs wants connection reuse)
 *   3. certificate verification is enforced (untrusted cert must be rejected)
 *   4. non-2xx status + JSON body + response headers are surfaced
 *   5. ES256 signing with dsaEncoding "ieee-p1363" (JOSE r||s format)
 *   6. `curl --http2` availability (fallback transport)
 *
 * Usage: bun scripts/probe-http2.ts   (exit code 0 = all good)
 */
import http2 from "node:http2";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { generateSelfSignedCert } from "../test/helpers/selfsigned.ts";

const results: Array<[string, boolean, string?]> = [];
const check = (name: string, ok: boolean, detail?: string) => results.push([name, ok, detail]);

const { certPem, keyPem } = generateSelfSignedCert();
let sessionsSeen = 0;
const server = http2.createSecureServer({ key: keyPem, cert: certPem, allowHTTP1: false });
server.on("session", () => sessionsSeen++);
server.on("stream", (stream: http2.ServerHttp2Stream, headers) => {
  let body = "";
  stream.on("data", (c) => (body += c));
  stream.on("end", () => {
    const fail = headers[":path"] === "/3/device/bad";
    stream.respond({ ":status": fail ? 410 : 200, "apns-id": String(headers["apns-id"] ?? "") });
    stream.end(fail ? JSON.stringify({ reason: "Unregistered", timestamp: 1 }) : "");
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;
const origin = `https://127.0.0.1:${port}`;

function req(session: http2.ClientHttp2Session, path: string, id: string) {
  return new Promise<{ status: number; body: string; apnsId?: string }>((resolve, reject) => {
    const s = session.request({ ":method": "POST", ":path": path, "apns-id": id, "content-type": "application/json" });
    let status = 0;
    let apnsId: string | undefined;
    let body = "";
    s.on("response", (h) => {
      status = Number(h[":status"]);
      apnsId = h["apns-id"] as string | undefined;
    });
    s.setEncoding("utf8");
    s.on("data", (c) => (body += c));
    s.on("end", () => resolve({ status, body, apnsId }));
    s.on("error", reject);
    s.end(JSON.stringify({ aps: { alert: "probe" } }));
  });
}

try {
  const session = http2.connect(origin, { ca: certPem });
  session.on("error", () => {});
  const a = await req(session, "/3/device/ok", "id-1");
  check("TLS h2 round trip (ca trust)", a.status === 200 && a.apnsId === "id-1", JSON.stringify(a));
  const b = await req(session, "/3/device/bad", "id-2");
  check("non-2xx status + JSON body", b.status === 410 && JSON.parse(b.body).reason === "Unregistered", JSON.stringify(b));
  const many = await Promise.all(Array.from({ length: 10 }, (_, i) => req(session, "/3/device/ok", `c-${i}`)));
  check("10 concurrent streams", many.every((r, i) => r.status === 200 && r.apnsId === `c-${i}`));
  check("single session reused", sessionsSeen === 1, `server saw ${sessionsSeen} sessions`);
  session.close();
} catch (e) {
  check("TLS h2 round trip (ca trust)", false, String(e));
}

// 3. Untrusted cert must be rejected.
await new Promise<void>((resolve) => {
  const s = http2.connect(origin);
  const t = setTimeout(() => {
    check("rejects untrusted cert", false, "timeout");
    s.destroy();
    resolve();
  }, 5000);
  s.on("error", (e: NodeJS.ErrnoException) => {
    clearTimeout(t);
    check("rejects untrusted cert", true, e.code ?? e.message);
    resolve();
  });
  s.on("connect", () => {
    clearTimeout(t);
    check("rejects untrusted cert", false, "connected without trusting the cert!");
    s.destroy();
    resolve();
  });
});

server.close();

// 5. ES256 in JOSE format.
{
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sig = sign("sha256", Buffer.from("x"), { key: privateKey, dsaEncoding: "ieee-p1363" });
  const ok = verify("sha256", Buffer.from("x"), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig);
  check("ES256 ieee-p1363 signature", sig.length === 64 && ok, `len=${sig.length}`);
}

// 6. curl fallback availability.
{
  const r = spawnSync("curl", ["--version"], { encoding: "utf8" });
  const hasH2 = r.status === 0 && /\bHTTP2\b/.test(r.stdout);
  check("curl --http2 available (fallback only)", true, hasH2 ? "yes" : "no (fallback unavailable)");
}

console.log(`Bun ${Bun.version} (${process.platform}/${process.arch})`);
for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
