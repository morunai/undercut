/**
 * Move into ccx never starts a second writer (QA P0 #2): every claude in the folder is classified by the session it
 * writes; the same session or an unknown one (bare `claude`, `-c`, `--continue`) blocks the move.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import {
  assertSingleWriter,
  createClaudeProbe,
  type FolderClaude,
  isFolderClaude,
  sessionFromArgs,
  shortCommand,
  toAdoptWriter,
} from "./adopt";
import type { ProcessInfo } from "./elsewhere";

const S = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const DIR = "/Users/me/src/shop";

function proc(pid: number, args: string, over: Partial<ProcessInfo> = {}): ProcessInfo {
  return { pid, ppid: 1, comm: "claude", args, started: `Tue Dec 15 01:00:0${pid % 10} 2026`, tty: "ttys003", ...over };
}

const writer = (pid: number, args: string, sessionId?: string): FolderClaude => ({
  pid,
  started: `t${pid}`,
  evidence: sessionId ? "args" : "none",
  args,
  ...(sessionId ? { sessionId } : {}),
});

function conflict(fn: () => void): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("conflict");
    return (err as Error).message;
  }
  throw new Error("expected a conflict");
}

describe("which session a claude process writes", () => {
  test("arguments prove it only for an explicit id", () => {
    expect(sessionFromArgs(`claude --resume ${S}`)).toBe(S);
    expect(sessionFromArgs(`claude -r ${S}`)).toBe(S);
    expect(sessionFromArgs(`claude --session-id ${S}`)).toBe(S);
    expect(sessionFromArgs("claude")).toBeUndefined();
    expect(sessionFromArgs("claude -c")).toBeUndefined();
    expect(sessionFromArgs("claude --continue")).toBeUndefined();
    expect(sessionFromArgs("claude -r")).toBeUndefined();
    // A fork writes a new session unless it names one.
    expect(sessionFromArgs(`claude --resume ${S} --fork-session`)).toBeUndefined();
    expect(sessionFromArgs(`claude --resume ${S} --fork-session --session-id ${OTHER}`)).toBe(OTHER);
  });

  test("claude run directly, by node, or as a script counts; helpers and the desktop app do not", () => {
    expect(isFolderClaude({ comm: "claude", args: "claude -c" })).toBe(true);
    expect(isFolderClaude({ comm: "2.1.346", args: "/Users/me/.local/bin/claude" })).toBe(true);
    expect(isFolderClaude({ comm: "node", args: "node /x/@anthropic-ai/claude-code/cli.js -c" })).toBe(true);
    // The QA reproduction: a stand-in executable script named `claude`.
    expect(isFolderClaude({ comm: "sh", args: "/bin/sh /tmp/bin/claude -c" })).toBe(true);
    expect(isFolderClaude({ comm: "claude", args: "claude mcp serve" })).toBe(false);
    expect(isFolderClaude({ comm: "Claude", args: "/Applications/Claude.app/Contents/MacOS/Claude" })).toBe(false);
    expect(isFolderClaude({ comm: "zsh", args: "-zsh" })).toBe(false);
  });

  test("the probe keeps processes in the folder (symlinks resolved) and adds hook evidence", async () => {
    const real = realpathSync(tempDir("adopt-dir-"));
    const link = join(tempDir("adopt-link-"), "shop");
    symlinkSync(real, link);
    const procs = [
      proc(101, "claude"),
      proc(102, "claude -c"),
      proc(103, `claude --resume ${S}`),
      proc(104, `claude --resume ${OTHER}`),
      proc(105, "claude"), // hooks say it writes OTHER
      proc(106, "claude -c"), // elsewhere
      proc(107, "zsh", { comm: "zsh" }),
    ];
    const probe = createClaudeProbe({
      processes: { list: async () => procs },
      cwdOf: async (pids) => new Map(pids.map((p) => [p, p === 106 ? "/somewhere/else" : real] as const)),
      sessionOfPid: (pid) => (pid === 105 ? OTHER : undefined),
    });
    const found = await probe.claudesIn(link);
    expect(found.map((w) => [w.pid, w.evidence, w.sessionId])).toEqual([
      [101, "none", undefined],
      [102, "none", undefined],
      [103, "args", S],
      [104, "args", OTHER],
      [105, "hook", OTHER],
    ]);
    expect(found.map((w) => toAdoptWriter(w, S).verdict)).toEqual([
      "unknown_session",
      "unknown_session",
      "same_session",
      "other_session",
      "other_session",
    ]);
    expect(shortCommand("/bin/sh /tmp/bin/claude -c")).toBe("claude -c");
  });
});

describe("probe failures are unknown, not empty (QA 2026-12-15 P0)", () => {
  const ps = [proc(201, "claude -c"), proc(202, "zsh", { comm: "zsh" })];
  const unknown = async (p: Promise<unknown>) => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("writers_unknown");
    return (err as CcxError).message;
  };

  test("a live claude whose folder could not be read, a failed lookup, a failed or empty process list", async () => {
    const dir = realpathSync(tempDir("adopt-unknown-"));
    const missing = createClaudeProbe({
      processes: { list: async () => ps },
      cwdOf: async () => new Map(),
      alive: () => true,
    });
    expect(await unknown(missing.claudesIn(dir))).toContain("pid 201");
    const throws = createClaudeProbe({
      processes: { list: async () => ps },
      cwdOf: async () => {
        throw new Error("lsof did not answer within 5s");
      },
    });
    expect(await unknown(throws.claudesIn(dir))).toContain("did not answer");
    const noPs = createClaudeProbe({
      processes: {
        list: async () => {
          throw new Error("ps failed (exit 1)");
        },
      },
    });
    await unknown(noPs.claudesIn(dir));
    await unknown(createClaudeProbe({ processes: { list: async () => [] } }).claudesIn(dir));
  });

  test("a claude that exited before the lookup is simply gone; one in another folder does not count", async () => {
    const dir = realpathSync(tempDir("adopt-gone-"));
    const gone = createClaudeProbe({
      processes: { list: async () => ps },
      cwdOf: async () => new Map(),
      alive: () => false,
    });
    expect(await gone.claudesIn(dir)).toEqual([]);
    const elsewhere = createClaudeProbe({
      processes: { list: async () => ps },
      cwdOf: async (pids) => new Map(pids.map((p) => [p, "/somewhere/else"] as const)),
      alive: () => true,
    });
    expect(await elsewhere.claudesIn(dir)).toEqual([]);
  });
});

describe("assertSingleWriter", () => {
  test("bare claude: refused with the pid; force or a matching confirmation allows it", () => {
    const w = [writer(4242, "claude")];
    const msg = conflict(() => assertSingleWriter(w, S, DIR));
    expect(msg).toContain("pid 4242");
    expect(msg).toContain("cannot tell");
    expect(() => assertSingleWriter(w, S, DIR, { force: true })).not.toThrow();
    expect(() => assertSingleWriter(w, S, DIR, { confirm: [{ pid: 4242, started: "t4242" }] })).not.toThrow();
  });

  test("claude -c / --continue: refused (it continues the folder's latest session, maybe this one)", () => {
    expect(conflict(() => assertSingleWriter([writer(7, "claude -c")], S, DIR))).toContain("`claude -c`");
    conflict(() => assertSingleWriter([writer(8, "claude --continue")], S, DIR));
  });

  test("explicit resume of this session: refused even with force or a confirmation (take over instead)", () => {
    const w = [writer(9, `claude --resume ${S}`, S)];
    const msg = conflict(() => assertSingleWriter(w, S, DIR, { force: true, confirm: [{ pid: 9, started: "t9" }] }));
    expect(msg).toContain("take it over");
  });

  test("explicit resume of another session: allowed", () => {
    expect(() => assertSingleWriter([writer(10, `claude --resume ${OTHER}`, OTHER)], S, DIR)).not.toThrow();
  });

  test("two sessions in one folder: the provably different one is fine, the unknown one must be confirmed", () => {
    const w = [writer(11, `claude --resume ${OTHER}`, OTHER), writer(12, "claude")];
    expect(conflict(() => assertSingleWriter(w, S, DIR))).toContain("pid 12");
    expect(() => assertSingleWriter(w, S, DIR, { confirm: [{ pid: 12, started: "t12" }] })).not.toThrow();
  });

  test("process changed during confirmation: a new pid, or the same pid with another start time, is refused", () => {
    const confirm = [{ pid: 13, started: "t13" }];
    expect(
      conflict(() => assertSingleWriter([writer(13, "claude"), writer(14, "claude")], S, DIR, { confirm })),
    ).toContain("changed since you confirmed");
    const reused: FolderClaude = { ...writer(13, "claude"), started: "later" };
    conflict(() => assertSingleWriter([reused], S, DIR, { confirm }));
    // A process without a start time can never be confirmed.
    const anonymous: FolderClaude = { pid: 15, evidence: "none", args: "claude" };
    conflict(() => assertSingleWriter([anonymous], S, DIR, { confirm: [{ pid: 15, started: "" }] }));
  });
});

describe("real processes (ps + lsof)", () => {
  const started: { kill(): void }[] = [];
  afterEach(() => {
    for (const p of started.splice(0)) p.kill();
  });

  test("a stand-in `claude -c` script in the folder is found, with its pid and start time", async () => {
    const folder = realpathSync(tempDir("adopt-real-"));
    const bin = join(tempDir("adopt-bin-"), "bin");
    mkdirSync(bin);
    const script = join(bin, "claude");
    writeFileSync(script, "#!/bin/sh\nwhile :; do sleep 1; done\n", { mode: 0o755 });
    const child = Bun.spawn([script, "-c"], { cwd: folder, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    started.push(child);
    const probe = createClaudeProbe();
    let found: FolderClaude[] = [];
    for (let i = 0; i < 40 && found.length === 0; i++) {
      found = await probe.claudesIn(folder);
      if (found.length === 0) await Bun.sleep(50);
    }
    expect(found.map((w) => w.pid)).toEqual([child.pid]);
    expect(found[0]?.evidence).toBe("none");
    expect(found[0]?.started).toBeTruthy();
    expect(conflict(() => assertSingleWriter(found, S, folder))).toContain(`pid ${child.pid}`);
    expect(await probe.claudesIn(realpathSync(tempDir("adopt-empty-")))).toEqual([]);
  });
});
