// bin/ccx-permission-hook: the blocking PermissionRequest hook (ADR 0001 D12-D16, S4, Q6).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PERMISSION_CLIENT_TIMEOUT_MS, type PermissionHookOutput } from "@ccx/protocol";
import { BIN, basePath, blackhole, closedPortUrl, must, run, SHELLS, TOKEN, tempHome } from "./helpers";

const HOOK = join(BIN, "ccx-permission-hook");
const payload = JSON.stringify({
  session_id: "11111111-2222-3333-4444-555555555555",
  hook_event_name: "PermissionRequest",
  tool_name: "Bash",
  tool_input: { command: "rm -rf build" },
  permission_mode: "default",
});
const ALLOW: PermissionHookOutput = {
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
};
const DENY: PermissionHookOutput = {
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "not now" } },
};

interface Seen {
  path: string;
  headers: Record<string, string>;
  body: string;
  /** Resolves when the client closed the connection before the answer was sent. */
  aborted: boolean;
}

/** Long-poll daemon: answers with `answer()` after `delayMs`; records aborted connections. */
function pollDaemon(answer: () => Response, delayMs = 0) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const rec: Seen = {
        path: new URL(req.url).pathname,
        headers: Object.fromEntries(req.headers.entries()),
        body: await req.text(),
        aborted: false,
      };
      seen.push(rec);
      req.signal.addEventListener("abort", () => {
        rec.aborted = true;
      });
      if (delayMs) await Bun.sleep(delayMs);
      return answer();
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

const home = tempHome();
afterAll(() => home.cleanup());
const env = (url: string, extra: Record<string, string | undefined> = {}) => ({
  PATH: basePath,
  HOME: home.dir,
  CCX_HOME: home.dir,
  CCX_DAEMON_URL: url,
  CCX_THREAD_ID: "thr_perm-1",
  ...extra,
});
const text = (b: Uint8Array) => new TextDecoder().decode(b);

for (const sh of SHELLS) {
  describe(`ccx-permission-hook under ${sh}`, () => {
    test("no CCX_THREAD_ID: exits 0 at once with no output and sends nothing (Q6)", async () => {
      const d = pollDaemon(() => Response.json(ALLOW));
      try {
        for (const tid of [undefined, "", "t1\r\nX-Evil: 1"]) {
          const r = await run([sh, HOOK], { stdin: payload, env: env(d.url, { CCX_THREAD_ID: tid }) });
          expect(r.code).toBe(0);
          expect(r.stdout.length).toBe(0);
          expect(r.stderr.length).toBe(0);
          expect(r.ms).toBeLessThan(300);
        }
        expect(d.seen).toHaveLength(0);
      } finally {
        d.stop();
      }
    });

    test("allow / deny decisions are printed verbatim; the request carries stdin, token and thread", async () => {
      for (const decision of [ALLOW, DENY]) {
        const raw = JSON.stringify(decision);
        const d = pollDaemon(() => new Response(raw, { headers: { "content-type": "application/json" } }));
        try {
          const r = await run([sh, HOOK], {
            stdin: payload,
            env: env(d.url, { TMUX: "/private/tmp/tmux-501/ccx,123,0", TMUX_PANE: "%4" }),
          });
          expect(r.code).toBe(0);
          expect(text(r.stdout)).toBe(raw);
          expect(r.stderr.length).toBe(0);
          const req = must(d.seen[0]);
          expect(req.path).toBe("/v1/hooks/PermissionRequest");
          expect(req.body).toBe(payload);
          expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
          expect(req.headers["x-ccx-thread-id"]).toBe("thr_perm-1");
          expect(req.headers["x-ccx-tmux-pane"]).toBe("%4");
          expect(req.headers["x-ccx-claude-pid"]).toMatch(/^\d+$/);
        } finally {
          d.stop();
        }
      }
    });

    test("waits for a long poll well past the 0.5 s budget of the other hooks", async () => {
      const d = pollDaemon(() => Response.json(ALLOW), 1500);
      try {
        const r = await run([sh, HOOK], { stdin: payload, env: env(d.url) });
        expect(JSON.parse(text(r.stdout))).toEqual(ALLOW);
        expect(r.ms).toBeGreaterThan(1400);
      } finally {
        d.stop();
      }
    });

    test("no decision prints nothing, so the TUI prompt stays (S4)", async () => {
      const answers: [string, () => Response][] = [
        ["{} (expired / cancelled)", () => Response.json({})],
        ["204", () => new Response(null, { status: 204 })],
        ["401", () => Response.json({ error: { code: "unauthorized", message: "x" } }, { status: 401 })],
        ["500 with a decision-looking body", () => new Response(JSON.stringify(ALLOW), { status: 500 })],
        ["non-JSON", () => new Response("allow")],
        ["wrapped HookIngestResponse", () => Response.json({ ok: true })],
      ];
      for (const [, answer] of answers) {
        const d = pollDaemon(answer);
        try {
          const r = await run([sh, HOOK], { stdin: payload, env: env(d.url) });
          expect(r.code).toBe(0);
          expect(r.stdout.length).toBe(0);
          expect(r.stderr.length).toBe(0);
        } finally {
          d.stop();
        }
      }
    });

    test("daemon down: exit 0, no output, fast", async () => {
      const r = await run([sh, HOOK], { stdin: payload, env: env(await closedPortUrl()) });
      expect(r.code).toBe(0);
      expect(r.stdout.length).toBe(0);
      expect(r.ms).toBeLessThan(500);
    });

    test("missing token or non-loopback URL: nothing sent, no output", async () => {
      const d = pollDaemon(() => Response.json(ALLOW));
      try {
        const noTok = tempHome(null);
        try {
          const r = await run([sh, HOOK], { stdin: payload, env: env(d.url, { CCX_HOME: noTok.dir }) });
          expect(r.stdout.length).toBe(0);
        } finally {
          noTok.cleanup();
        }
        const port = new URL(d.url).port;
        for (const url of [
          `https://127.0.0.1:${port}`,
          `http://127.0.0.1:1@127.0.0.1:${port}`,
          `http://127.0.0.1:${port}/x`,
        ]) {
          const r = await run([sh, HOOK], { stdin: payload, env: env(d.url, { CCX_DAEMON_URL: url }) });
          expect(r.stdout.length).toBe(0);
        }
        expect(d.seen).toHaveLength(0);
      } finally {
        d.stop();
      }
    });

    test("SIGTERM while waiting (terminal No/Esc): exits promptly, no output, connection closed (D16)", async () => {
      const d = pollDaemon(() => Response.json(ALLOW), 30_000);
      try {
        const p = Bun.spawn([sh, HOOK], {
          stdin: new TextEncoder().encode(payload),
          stdout: "pipe",
          stderr: "pipe",
          env: env(d.url),
        });
        const deadline = Date.now() + 3000;
        while (d.seen.length === 0 && Date.now() < deadline) await Bun.sleep(10);
        expect(d.seen).toHaveLength(1);
        const t0 = performance.now();
        p.kill("SIGTERM");
        const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
        expect(performance.now() - t0).toBeLessThan(1000);
        expect(out).toBe("");
        expect(code === 0 || code === 143).toBe(true);
        const until = Date.now() + 2000;
        while (!d.seen[0]?.aborted && Date.now() < until) await Bun.sleep(10);
        expect(d.seen[0]?.aborted).toBe(true);
      } finally {
        d.stop();
      }
    });

    test("SIGTERM against a hung daemon (accepts, never answers): exits, no output", async () => {
      const bh = await blackhole();
      try {
        const p = Bun.spawn([sh, HOOK], {
          stdin: new TextEncoder().encode(payload),
          stdout: "pipe",
          stderr: "pipe",
          env: env(bh.url),
        });
        await Bun.sleep(300);
        p.kill("SIGTERM");
        expect(await p.exited).toBeDefined();
        expect(await new Response(p.stdout).text()).toBe("");
      } finally {
        bh.stop();
      }
    });

    test("curl gets --max-time 590 (= PERMISSION_CLIENT_TIMEOUT_MS) and never the token in argv", async () => {
      const h = tempHome();
      try {
        const fake = join(h.dir, "fakebin");
        mkdirSync(fake);
        const argvLog = join(h.dir, "argv.log");
        writeFileSync(join(fake, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\ncat >/dev/null\nexit 7\n`);
        chmodSync(join(fake, "curl"), 0o755);
        const r = await run([sh, HOOK], {
          stdin: payload,
          env: env("http://127.0.0.1:47800", { CCX_HOME: h.dir, PATH: `${fake}:${basePath}` }),
        });
        expect(r.stdout.length).toBe(0);
        const argv = readFileSync(argvLog, "utf8").split("\n");
        expect(argv[0]).toBe("-q");
        expect(argv[argv.indexOf("--max-time") + 1]).toBe(String(PERMISSION_CLIENT_TIMEOUT_MS / 1000));
        expect(argv.join("\n")).not.toContain(TOKEN);
      } finally {
        h.cleanup();
      }
    });
  });
}
