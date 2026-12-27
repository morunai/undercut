import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOOK_REGISTRATIONS, LIVE_TEXT_HOOK, TURN_FAILED_HOOK } from "@ccx/protocol";
import {
  BIN,
  basePath,
  blackhole,
  closedPortUrl,
  fullQueue,
  mockDaemon,
  must,
  RELAYS,
  rawDaemon,
  run,
  runners,
  slowReader,
  TOKEN,
  tempHome,
} from "./helpers";

const HOOK = join(BIN, "ccx-hook");
const payload = JSON.stringify({
  session_id: "11111111-2222-3333-4444-555555555555",
  transcript_path: "/tmp/fake.jsonl",
  cwd: "/tmp",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "echo 'héllo' \"$HOME\" `x`", run_in_background: true },
});

const daemon = mockDaemon();
const home = tempHome();
afterAll(() => {
  daemon.stop();
  home.cleanup();
});

const env = (extra: Record<string, string | undefined> = {}) => ({
  PATH: basePath,
  HOME: home.dir,
  CCX_HOME: home.dir,
  CCX_DAEMON_URL: daemon.url,
  CCX_THREAD_ID: "t_abc-123",
  ...extra,
});

function expectSilent(r: { code: number; stdout: Uint8Array; stderr: Uint8Array }) {
  expect(r.code).toBe(0);
  expect(r.stdout.length).toBe(0);
  expect(r.stderr.length).toBe(0);
}

for (const { what, curl, argv } of runners("ccx-hook")) {
  describe(what, () => {
    test("POSTs stdin unchanged with bearer token and thread header", async () => {
      const n = daemon.requests.length;
      const r = await run([...argv, "PreToolUse"], { stdin: payload, env: env() });
      expectSilent(r);
      expect(daemon.requests.length).toBe(n + 1);
      const req = must(daemon.requests.at(-1));
      expect(req.method).toBe("POST");
      expect(req.path).toBe("/v1/hooks/PreToolUse");
      expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(req.headers["x-ccx-thread-id"]).toBe("t_abc-123");
      expect(req.headers["content-type"]).toBe("application/json");
      expect(new TextDecoder().decode(req.body)).toBe(payload);
    });

    test("sends the D8 fallbacks: X-Ccx-Tmux-Pane from TMUX_PANE and X-Ccx-Claude-Pid = the parent pid", async () => {
      const n = daemon.requests.length;
      const r = await run(["/bin/sh", "-c", `exec ${argv.map((a) => `'${a}'`).join(" ")} SessionStart`], {
        stdin: payload,
        env: env({ TMUX: "/private/tmp/tmux-501/ccx,123,0", TMUX_PANE: "%17" }),
      });
      expectSilent(r);
      expect(daemon.requests.length).toBe(n + 1);
      const req = must(daemon.requests.at(-1));
      expect(req.headers["x-ccx-tmux-pane"]).toBe("%17");
      expect(req.headers["x-ccx-claude-pid"]).toMatch(/^[1-9]\d*$/);
      expect(Number(req.headers["x-ccx-claude-pid"])).toBe(process.pid);
      for (const bad of ["%1\r\nX-Evil: 1", "7", "%", "%1a"]) {
        const m = daemon.requests.length;
        const e = env({ TMUX: "/private/tmp/tmux-501/ccx,123,0", TMUX_PANE: bad });
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: e }));
        expect(daemon.requests.length).toBe(m + 1);
        expect(daemon.requests.at(-1)?.headers["x-ccx-tmux-pane"]).toBeUndefined();
        expect(daemon.requests.at(-1)?.headers["x-evil"]).toBeUndefined();
      }
    });

    test("sends the pane only from ccx's own tmux server", async () => {
      const cases: [Record<string, string | undefined>, string | undefined][] = [
        [{ TMUX: "/private/tmp/tmux-501/default,1,0" }, undefined],
        [{ TMUX: undefined }, undefined],
        [{ TMUX: "/private/tmp/tmux-501/ccx-test-9,1,0" }, undefined],
        [{ TMUX: "/private/tmp/tmux-501/ccx-test-9,1,0", CCX_TMUX_SOCKET: "ccx-test-9" }, "%7"],
        [{ TMUX: "/private/tmp/tmux-501/ccx,1,0", CCX_TMUX_SOCKET: "ccx-test-9" }, undefined],
      ];
      for (const [extra, pane] of cases) {
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ TMUX_PANE: "%7", ...extra }) }));
        expect(daemon.requests.length).toBe(n + 1);
        expect(daemon.requests.at(-1)?.headers["x-ccx-tmux-pane"]).toBe(pane);
      }
    });

    test("omits X-Ccx-Thread-Id when CCX_THREAD_ID is unset (plain terminal) but still reports", async () => {
      const n = daemon.requests.length;
      expectSilent(await run([...argv, "SessionStart"], { stdin: payload, env: env({ CCX_THREAD_ID: undefined }) }));
      expect(daemon.requests.length).toBe(n + 1);
      const req = must(daemon.requests.at(-1));
      expect(req.path).toBe("/v1/hooks/SessionStart");
      expect(req.headers["x-ccx-thread-id"]).toBeUndefined();
    });

    test("drops a thread id that could inject headers, still reports", async () => {
      const n = daemon.requests.length;
      expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_THREAD_ID: "t1\r\nX-Evil: 1" }) }));
      expect(daemon.requests.length).toBe(n + 1);
      expect(daemon.requests.at(-1)?.headers["x-ccx-thread-id"]).toBeUndefined();
      expect(daemon.requests.at(-1)?.headers["x-evil"]).toBeUndefined();
    });

    test("forwards malformed / binary / empty stdin byte-for-byte (daemon decides)", async () => {
      for (const body of [
        new Uint8Array([0x7b, 0x00, 0xff, 0x0a, 0x0d, 0x22]),
        new Uint8Array(),
        new TextEncoder().encode("not json\n\n"),
      ]) {
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Notification"], { stdin: body, env: env() }));
        expect(daemon.requests.length).toBe(n + 1);
        expect(Array.from(must(daemon.requests.at(-1)).body)).toEqual(Array.from(body));
      }
    });

    test("forwards a large (1 MiB) payload intact", async () => {
      const big = JSON.stringify({ tool_response: "x".repeat(1 << 20) });
      const n = daemon.requests.length;
      expectSilent(await run([...argv, "PostToolUse"], { stdin: big, env: env() }));
      expect(daemon.requests.length).toBe(n + 1);
      expect(daemon.requests.at(-1)?.body.length).toBe(big.length);
    });

    test("> 1 MiB payload is not stalled by Expect: 100-continue (server that never sends 100)", async () => {
      const raw = await rawDaemon();
      try {
        const big = JSON.stringify({ tool_response: "y".repeat(3 << 19) }); // ~1.5 MiB
        const r = await run([...argv, "PostToolUse"], { stdin: big, env: env({ CCX_DAEMON_URL: raw.url }) });
        expectSilent(r);
        expect(raw.got.length).toBe(1);
        expect(raw.got[0]?.head).not.toMatch(/^expect:/im);
        expect(raw.got[0]?.bodyLength).toBe(big.length);
        expect(r.ms).toBeLessThan(450);
      } finally {
        raw.stop();
      }
    });

    test("CCX_DAEMON_URL must be loopback http: the token is never sent anywhere else", async () => {
      const port = new URL(daemon.url).port;
      // Each of these would reach the mock daemon (or another host) if accepted as-is.
      for (const url of [
        `http://127.0.0.1:1@127.0.0.1:${port}`, // userinfo trick: real host is after '@'
        `http://127.0.0.1:${port}/prefix`,
        `https://127.0.0.1:${port}`,
        `http://127.0.0.1.example.com:${port}`,
        `http://${"127.0.0.1"}:${port}#x`,
      ]) {
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_DAEMON_URL: url }) }));
        expect(daemon.requests.length).toBe(n);
      }
      for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}`]) {
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_DAEMON_URL: url }) }));
        expect(daemon.requests.length).toBe(n + 1);
      }
    });

    test("tolerates CRLF / trailing newline in the token file", async () => {
      const h = tempHome(`${TOKEN}\r\n`);
      try {
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_HOME: h.dir }) }));
        expect(daemon.requests.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(daemon.requests.length).toBe(n + 1);
      } finally {
        h.cleanup();
      }
    });

    test("no request + silent exit 0 when token missing, empty or unsafe", async () => {
      for (const tok of [null, "", "has space", "semi;colon", "\nsecond-line-only"]) {
        const h = tempHome(tok);
        try {
          const n = daemon.requests.length;
          expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_HOME: h.dir }) }));
          expect(daemon.requests.length).toBe(n);
        } finally {
          h.cleanup();
        }
      }
    });

    test("falls back to $HOME/.ccx when CCX_HOME is unset", async () => {
      const h = tempHome(null);
      try {
        mkdirSync(join(h.dir, ".ccx"));
        writeFileSync(join(h.dir, ".ccx", "token"), TOKEN);
        const n = daemon.requests.length;
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_HOME: undefined, HOME: h.dir }) }));
        expect(daemon.requests.length).toBe(n + 1);
      } finally {
        h.cleanup();
      }
    });

    test("ignores missing / suspicious / unknown event names, PermissionRequest and Statusline", async () => {
      const n = daemon.requests.length;
      for (const args of [
        [],
        [""],
        ["../../v1/permissions/x"],
        ["Stop?x=1"],
        ["PermissionRequest"],
        ["Statusline"],
        ["Bogus"],
      ]) {
        expectSilent(await run([...argv, ...args], { stdin: payload, env: env() }));
      }
      expect(daemon.requests.length).toBe(n);
    });

    test("daemon down (connection refused): silent exit 0, fast", async () => {
      const url = await closedPortUrl();
      const r = await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_DAEMON_URL: url }) });
      expectSilent(r);
      expect(r.ms).toBeLessThan(300);
    });

    test("daemon hung (accepts, never answers): silent exit 0 within the 0.5 s budget", async () => {
      const bh = await blackhole();
      try {
        const r = await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_DAEMON_URL: bh.url }) });
        expectSilent(r);
        expect(r.ms).toBeLessThan(900);
      } finally {
        bh.stop();
      }
    });

    test("daemon that reads a large event slowly, or takes no connection: the 0.5 s are for all of it", async () => {
      const slow = await slowReader();
      const full = await fullQueue();
      try {
        const large = JSON.stringify({ tool_response: "x".repeat(3_900_000) });
        for (const [url, stdin] of [
          [slow.url, large],
          [full.url, payload],
        ] as const) {
          const r = await run([...argv, "Stop"], { stdin, env: env({ CCX_DAEMON_URL: url }) });
          expectSilent(r);
          expect(r.ms).toBeLessThan(800);
        }
      } finally {
        slow.stop();
        full.stop();
      }
    });

    test("daemon returning 500: still silent exit 0", async () => {
      const bad = mockDaemon(500);
      try {
        expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_DAEMON_URL: bad.url }) }));
        expect(bad.requests.length).toBe(1);
      } finally {
        bad.stop();
      }
    });

    test.if(curl)("curl not on PATH: silent exit 0", async () => {
      expectSilent(await run([...argv, "Stop"], { stdin: payload, env: env({ PATH: "/nonexistent" }) }));
    });

    test.if(curl)("token never appears in curl argv, and ~/.curlrc is ignored", async () => {
      const h = tempHome();
      try {
        const fake = join(h.dir, "fakebin");
        mkdirSync(fake);
        const argvLog = join(h.dir, "argv.log");
        writeFileSync(join(fake, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\ncat >/dev/null\n`);
        chmodSync(join(fake, "curl"), 0o755);
        expectSilent(
          await run([...argv, "Stop"], { stdin: payload, env: env({ CCX_HOME: h.dir, PATH: `${fake}:${basePath}` }) }),
        );
        const seen = readFileSync(argvLog, "utf8");
        expect(seen).not.toContain(TOKEN);
        expect(seen.split("\n")[0]).toBe("-q"); // -q must be first to disable .curlrc
      } finally {
        h.cleanup();
      }
    });
  });
}

test("the event allowlist of both transports is exactly the non-blocking HOOK_REGISTRATIONS, LIVE_TEXT_HOOK and TURN_FAILED_HOOK (ADR 0002 D14)", () => {
  const text = readFileSync(HOOK, "utf8");
  const block = /case \$event in\n([\s\S]*?)\) ;;\n/.exec(text)?.[1] ?? "";
  const names = block
    .replace(/\\\n/g, " ")
    .split("|")
    .map((n) => n.trim())
    .filter(Boolean);
  const events = [...HOOK_REGISTRATIONS, LIVE_TEXT_HOOK, TURN_FAILED_HOOK]
    .filter((r) => !r.blocking)
    .map((r) => r.event)
    .sort();
  expect(names.sort()).toEqual(events);
  const relay = /\$event =~ \/\\A\(\?:([A-Za-z|]*)\)\\z\//.exec(readFileSync(join(BIN, "ccx-relay"), "utf8"))?.[1];
  expect(relay?.split("|").sort()).toEqual(events);
  expect(HOOK_REGISTRATIONS.filter((r) => r.blocking).map((r) => r.event)).toEqual(["PermissionRequest"]);
});

test("ccx-hook runs directly via its shebang", async () => {
  const n = daemon.requests.length;
  expectSilent(await run([HOOK, "UserPromptSubmit"], { stdin: payload, env: env() }));
  expect(daemon.requests.length).toBe(n + 1);
});

test.skipIf(!RELAYS)(
  "ccx-relay takes neither perl options nor layers from the environment, and says nothing about an unknown locale",
  async () => {
    const e = env({ PERL5OPT: "-MNo::Such::Module", PERL_UNICODE: "SDA", LC_ALL: "xx_XX.UTF-8" });
    const body = `{"text":"${"héllo ".repeat(200)}"}`;
    const n = daemon.requests.length;
    expectSilent(await run([HOOK, "Stop"], { stdin: body, env: e }));
    expect(daemon.requests.length).toBe(n + 1);
    expect(new TextDecoder().decode(daemon.requests.at(-1)?.body)).toBe(body);
  },
);

test("ccx-relay holds up under `use strict`, which it does not load itself", async () => {
  const r = await run(["/usr/bin/perl", "-t", "-Mstrict", "-c", join(BIN, "ccx-relay")], {});
  expect(new TextDecoder().decode(r.stderr)).toContain("syntax OK");
});
