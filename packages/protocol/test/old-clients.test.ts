/**
 * Installed apps open what a daemon with Codex threads sends. Decoded with the Protocol.swift of two releases: v0.2.13,
 * whose enums are closed, and v0.2.15, which reads values it does not know as known ones. Needs swiftc and the tags.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, StateSnapshot } from "../src";
import * as fx from "./fixtures";

const swiftc = process.platform === "darwin" ? Bun.which("swiftc") : null;
const dir = mkdtempSync(join(tmpdir(), "ccx-old-clients-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function protocolAt(tag: string): string | undefined {
  const file = `${tag}:packages/protocol/swift/Protocol.swift`;
  const show = Bun.spawnSync(["git", "show", file], { cwd: import.meta.dir, stderr: "ignore" });
  return show.success ? show.stdout.toString() : undefined;
}

/** Prints what the app would have: a line per thread and session, the Claude account's usage, and a line per event. */
const MAIN = `import Foundation

let decoder = JSONDecoder()
let state = try decoder.decode(StateSnapshot.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
for t in state.threads { print("thread", t.id, t.status.rawValue, t.activeSessionID ?? "-", t.title) }
for s in state.sessions { print("session", s.id, s.threadID) }
for s in state.statuslines { print("limits", s.threadID, s.limit5HPct as Any, s.limit7DPct as Any) }
let lines = try String(contentsOfFile: CommandLine.arguments[2], encoding: .utf8).split(separator: "\\n")
for line in lines {
    let event = try decoder.decode(Event.self, from: Data(line.utf8))
    print("event", event.type.rawValue, event.payload.thread?.id ?? "-")
}
`;

async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, out, err };
}

const events: Event[] = [
  { type: "thread.created", seq: 1, ts: 1, threadId: fx.codexThread.id, payload: { thread: fx.codexThread } },
  { type: "thread.updated", seq: 2, ts: 2, threadId: fx.codexThread.id, payload: { thread: fx.codexThread } },
  { type: "session.started", seq: 3, ts: 3, threadId: fx.codexThread.id, payload: { session: fx.codexSession } },
  { type: "statusline", seq: 4, ts: 4, threadId: fx.codexThread.id, payload: { statusline: fx.codexStatusline } },
  { type: "snapshot", seq: 5, ts: 5, payload: { state: fx.codexState } },
];

describe.each(["v0.2.13", "v0.2.15"])("the apps of %s", (tag) => {
  const source = swiftc ? protocolAt(tag) : undefined;

  test.skipIf(source === undefined)(
    "decode a state and events with Codex threads",
    async () => {
      const at = (name: string) => join(dir, `${tag}-${name}`);
      const main = join(dir, tag, "main.swift");
      await Bun.write(main, MAIN);
      await Bun.write(at("Protocol.swift"), source as string);
      const built = await run([swiftc as string, "-Onone", "-o", at("decode"), at("Protocol.swift"), main]);
      expect(built.err.includes("error:") ? built.err : "").toBe("");

      const decode = async (state: StateSnapshot) => {
        await Bun.write(at("state.json"), JSON.stringify(state));
        await Bun.write(at("events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
        return run([at("decode"), at("state.json"), at("events.jsonl")]);
      };
      const { code, out, err } = await decode(fx.codexState);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      const { id, activeSessionId, title } = fx.codexThread;
      expect(out.trim().split("\n")).toEqual([
        ...fx.state.threads.map((t) => `thread ${t.id} ${t.status} ${t.activeSessionId ?? "-"} ${t.title}`),
        `thread ${id} needs_input ${activeSessionId} ${title}`,
        ...fx.codexState.sessions.map((s) => `session ${s.id} ${s.threadId}`),
        // Codex's limits are not the Claude account's.
        ...fx.codexState.statuslines.map((s) => `limits ${s.threadId} nil nil`),
        ...events.map((e) => `event ${e.type} ${e.type.startsWith("thread.") ? id : "-"}`),
      ]);

      // Why the new fields are plain strings: a value the old enums do not have costs that app its whole state.
      const unknown = { ...fx.codexThread, status: "handing_over" as "idle" };
      const closed = await decode({ ...fx.codexState, threads: [unknown] });
      expect(closed.code === 0).toBe(tag !== "v0.2.13");
    },
    120_000,
  );
});
