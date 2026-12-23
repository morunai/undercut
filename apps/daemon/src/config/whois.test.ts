import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ManualClock } from "../clock";
import { tempDir } from "../testing";
import { parseLogins, selfLogin, TailscaleWhois, tailscaleJsonRunner, whoisLogin } from "./whois";

const STATUS = { Self: { UserID: 7 }, User: { "7": { LoginName: "me@example.com" }, "8": { LoginName: "x@y" } } };
const whois = (login: string) => ({ Node: { Name: "phone" }, UserProfile: { ID: 1, LoginName: login } });

describe("Tailscale whois check (ADR 0002 D7, C15)", () => {
  test("parsers", () => {
    expect(selfLogin(STATUS)).toBe("me@example.com");
    expect(selfLogin({ Self: {} })).toBeUndefined();
    expect(whoisLogin(whois("a@b"))).toBe("a@b");
    expect(whoisLogin({})).toBeUndefined();
    expect(parseLogins(" A@b , ,c@d")).toEqual(["a@b", "c@d"]);
  });

  test("default allowlist is the owner of this node; another login → forbidden", async () => {
    const peers: Record<string, unknown> = { "100.64.0.2": whois("Me@Example.com"), "100.64.0.3": whois("other@x") };
    const calls: string[][] = [];
    const w = new TailscaleWhois({
      clock: new ManualClock(),
      run: async (args) => {
        calls.push(args);
        return args[0] === "status" ? STATUS : peers[args[2] as string];
      },
    });
    expect(await w.check("100.64.0.2")).toBe("allow");
    expect(await w.check("100.64.0.3")).toBe("forbidden");
    expect(await w.check("100.64.0.2")).toBe("allow"); // cached
    expect(calls.filter((c) => c[0] === "whois")).toHaveLength(2);
    expect(await w.check("not-an-ip")).toBe("forbidden");
  });

  test("explicit allowlist; whois failure → unavailable (fail closed, not cached)", async () => {
    let fail = true;
    const clock = new ManualClock();
    const w = new TailscaleWhois({
      clock,
      logins: ["friend@x"],
      run: async (args) => (args[0] === "status" ? undefined : fail ? undefined : whois("friend@x")),
    });
    expect(await w.check("100.64.0.4")).toBe("unavailable");
    fail = false;
    expect(await w.check("100.64.0.4")).toBe("allow");
  });

  test("requests that arrive together share one lookup; an allow is renewed before it expires", async () => {
    const clock = new ManualClock();
    const calls: string[] = [];
    let answer: (v: unknown) => void = () => {};
    const w = new TailscaleWhois({
      clock,
      logins: ["me@example.com"],
      run: (args) => {
        calls.push(args[0] as string);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const first = Array.from({ length: 5 }, () => w.check("100.64.0.2"));
    answer(whois("me@example.com"));
    expect(await Promise.all(first)).toEqual(Array(5).fill("allow"));
    expect(calls).toEqual(["whois"]);
    clock.advance(50_000);
    expect(await w.check("100.64.0.2")).toBe("allow"); // still the cached answer, a lookup runs behind it
    expect(calls).toHaveLength(2);
    answer(whois("other@x"));
    await Bun.sleep(0);
    expect(await w.check("100.64.0.2")).toBe("forbidden");
  });

  test("no self login (CLI missing) → unavailable", async () => {
    const w = new TailscaleWhois({ clock: new ManualClock(), run: async () => undefined });
    expect(await w.check("100.64.0.2")).toBe("unavailable");
  });

  test("tailscaleJsonRunner runs a (fake) CLI and parses JSON; failures are undefined", async () => {
    const dir = tempDir();
    const bin = join(dir, "tailscale");
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = whois ]; then echo '{"UserProfile":{"LoginName":"'"$3"'"}}'; else exit 1; fi\n`,
    );
    chmodSync(bin, 0o755);
    const run = tailscaleJsonRunner(bin);
    expect(await run(["whois", "--json", "100.64.0.2"])).toEqual({ UserProfile: { LoginName: "100.64.0.2" } });
    expect(await run(["status", "--json"])).toBeUndefined();
    expect(await tailscaleJsonRunner(join(dir, "missing"))(["status"])).toBeUndefined();
  });
});

describe("tailscale serve / funnel on the daemon port (ADR 0002 C4)", () => {
  test("detects a proxy or TCP forward to the daemon port, ignores other ports", async () => {
    const { servesDaemonPort } = await import("./whois");
    const funnel = {
      Web: { "mac.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:47800" } } } },
      AllowFunnel: { "mac.ts.net:443": true },
    };
    expect(servesDaemonPort(funnel, 47800)).toContain("tailscale funnel forwards to 127.0.0.1:47800");
    expect(servesDaemonPort({ TCP: { "47800": { TCPForward: "localhost:47800" } } }, 47800)).toContain("serve");
    expect(servesDaemonPort(funnel, 47801)).toBeUndefined();
    expect(
      servesDaemonPort({ Web: { x: { Handlers: { "/": { Proxy: "http://127.0.0.1:478001" } } } } }, 47800),
    ).toBeUndefined();
    expect(servesDaemonPort(undefined, 47800)).toBeUndefined();
    expect(servesDaemonPort({}, 47800)).toBeUndefined();
  });
});
