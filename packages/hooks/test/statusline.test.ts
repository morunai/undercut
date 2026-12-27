import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BIN,
  basePath,
  blackhole,
  closedPortUrl,
  FIXTURES,
  fullQueue,
  mockDaemon,
  must,
  run,
  runners,
  TOKEN,
  tempHome,
} from "./helpers";

const daemon = mockDaemon();
afterAll(() => daemon.stop());

const enc = new TextEncoder();
const inputs: [string, Uint8Array][] = [
  [
    "json + trailing newline",
    enc.encode(
      `${JSON.stringify({ model: { display_name: "Opus" }, cost: { total_cost_usd: 1.23 }, cwd: "/tmp/ü x" })}\n`,
    ),
  ],
  ["no trailing newline", enc.encode('{"session_id":"abc"}')],
  ["multiple trailing newlines", enc.encode('{"a":1}\n\n\n')],
  ["empty", new Uint8Array()],
  // Larger than a pipe's buffer.
  ["large", enc.encode(`${JSON.stringify({ transcript: "ü x ".repeat(80_000) })}\n`)],
];

// Fixture "original" statusline commands (never the user's real script).
const originals: [string, string][] = [
  ["script with stderr + exit 3", `'${join(FIXTURES, "orig-statusline.sh")}'`],
  ["inline pipeline with quoting", `printf '%s|' "$(cat | tr '{}' '<>')"; echo "it's \\"fine\\""; echo e >&2`],
  ["raw passthrough (cat)", "cat"],
];

function withHome(orig: string | null) {
  const h = tempHome();
  if (orig !== null) writeFileSync(join(h.dir, "statusline.original.cmd"), `${orig}\n`);
  return h;
}

const env = (home: string, extra: Record<string, string | undefined> = {}) => ({
  PATH: basePath,
  HOME: home,
  CCX_HOME: home,
  CCX_DAEMON_URL: daemon.url,
  CCX_THREAD_ID: "t_status",
  ...extra,
});

for (const { what, argv } of runners("ccx-statusline")) {
  describe(what, () => {
    for (const [oname, orig] of originals) {
      for (const [iname, input] of inputs) {
        test(`byte-identical to the original: ${oname} / ${iname}`, async () => {
          const h = withHome(orig);
          try {
            const n = daemon.requests.length;
            const direct = await run(["/bin/sh", "-c", orig], { stdin: input, env: env(h.dir) });
            const wrapped = await run(argv, { stdin: input, env: env(h.dir) });
            expect(Array.from(wrapped.stdout)).toEqual(Array.from(direct.stdout));
            expect(Array.from(wrapped.stderr)).toEqual(Array.from(direct.stderr));
            expect(wrapped.code).toBe(direct.code);
            expect(await daemon.waitFor(n + 1)).toBe(true);
            const req = must(daemon.requests.at(-1));
            expect(req.path).toBe("/v1/statusline");
            expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
            expect(req.headers["x-ccx-thread-id"]).toBe("t_status");
            expect(Array.from(req.body)).toEqual(Array.from(input));
          } finally {
            h.cleanup();
          }
        });
      }
    }

    for (const [iname, input] of inputs) {
      test(`no original command: prints nothing, exit 0, relays the same bytes: ${iname}`, async () => {
        const h = withHome(null);
        try {
          const n = daemon.requests.length;
          const r = await run(argv, { stdin: input, env: env(h.dir) });
          expect(r.code).toBe(0);
          expect(r.stdout.length + r.stderr.length).toBe(0);
          expect(await daemon.waitFor(n + 1)).toBe(true);
          const req = must(daemon.requests.at(-1));
          expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
          expect(req.headers["x-ccx-thread-id"]).toBe("t_status");
          expect(req.headers["x-ccx-claude-pid"]).toMatch(/^\d+$/);
          expect(Buffer.from(req.body).equals(Buffer.from(input))).toBe(true);
        } finally {
          h.cleanup();
        }
      });
    }

    test("missing token: no relay, output still identical", async () => {
      const h = withHome(must(originals[0])[1]);
      try {
        writeFileSync(join(h.dir, "token"), "");
        const n = daemon.requests.length;
        const direct = await run(["/bin/sh", "-c", must(originals[0])[1]], {
          stdin: must(inputs[0])[1],
          env: env(h.dir),
        });
        const wrapped = await run(argv, { stdin: must(inputs[0])[1], env: env(h.dir) });
        expect(Array.from(wrapped.stdout)).toEqual(Array.from(direct.stdout));
        expect(wrapped.code).toBe(direct.code);
        await Bun.sleep(150);
        expect(daemon.requests.length).toBe(n);
      } finally {
        h.cleanup();
      }
    });

    test("non-loopback CCX_DAEMON_URL: no relay, output still identical", async () => {
      const h = withHome(must(originals[0])[1]);
      try {
        const port = new URL(daemon.url).port;
        const e = env(h.dir, { CCX_DAEMON_URL: `http://127.0.0.1:1@127.0.0.1:${port}` });
        const n = daemon.requests.length;
        const direct = await run(["/bin/sh", "-c", must(originals[0])[1]], { stdin: must(inputs[0])[1], env: e });
        const wrapped = await run(argv, { stdin: must(inputs[0])[1], env: e });
        expect(Array.from(wrapped.stdout)).toEqual(Array.from(direct.stdout));
        expect(Array.from(wrapped.stderr)).toEqual(Array.from(direct.stderr));
        expect(wrapped.code).toBe(direct.code);
        await Bun.sleep(150);
        expect(daemon.requests.length).toBe(n);
      } finally {
        h.cleanup();
      }
    });

    test("daemon down, hung or frozen does not delay the statusline", async () => {
      const bh = await blackhole();
      const full = await fullQueue();
      const h = withHome("cat");
      try {
        for (const url of [await closedPortUrl(), bh.url, full.url]) {
          const r = await run(argv, { stdin: must(inputs[0])[1], env: env(h.dir, { CCX_DAEMON_URL: url }) });
          expect(Array.from(r.stdout)).toEqual(Array.from(must(inputs[0])[1]));
          expect(r.code).toBe(0);
          // The relay is backgrounded with stdout/stderr detached: the 0.5 s curl timeout is not on our path.
          expect(r.ms).toBeLessThan(250);
        }
      } finally {
        bh.stop();
        full.stop();
        h.cleanup();
      }
    });

    test("does not recurse if the stashed original is the wrapper itself", async () => {
      const h = withHome(argv.map((a) => `'${a}'`).join(" "));
      try {
        const r = await run(argv, {
          stdin: must(inputs[0])[1],
          env: env(h.dir, { CCX_DAEMON_URL: await closedPortUrl() }),
        });
        expect(r.code).toBe(0);
        expect(r.stdout.length).toBe(0);
        expect(r.ms).toBeLessThan(1000);
      } finally {
        h.cleanup();
      }
    });
  });
}

test("the original runs with the environment and signals claude gave the wrapper", async () => {
  // A pipeline whose first part must die of SIGPIPE, and variables the relay looks at itself.
  const orig = 'yes | head -1; printf "%s," "$PERL5OPT"; env | grep -c PERL_BADLANG; true';
  const h = withHome(orig);
  try {
    const r = await run([join(BIN, "ccx-statusline")], { stdin: "{}", env: env(h.dir, { PERL5OPT: "-w" }) });
    expect({ code: r.code, out: new TextDecoder().decode(r.stdout), err: r.stderr.length }).toEqual({
      code: 0,
      out: "y\n-w,0\n",
      err: 0,
    });
  } finally {
    h.cleanup();
  }
});
