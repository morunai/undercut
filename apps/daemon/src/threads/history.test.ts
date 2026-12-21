/** Find in terminal history and scrolling (QA P1 #7): pure search, then a real tmux pane on a private socket. */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Thread } from "@ccx/protocol";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import { type CliTmuxServer, createTmuxServer, type HistorySnapshot } from "../tmux/server";
import { killTestServer, privateSocket } from "../tmux/testkit";
import { compileQuery, HistoryService, mapRows, offsetForLine, searchSnapshot } from "./history";

setDefaultTimeout(30_000);

const snap = (joined: string[], rows: string[] = joined): HistorySnapshot => ({
  joined,
  rows,
  historySize: Math.max(0, rows.length - 5),
  paneHeight: 5,
  paneWidth: 10,
  offset: 0,
  inMode: false,
});

describe("search", () => {
  test("wrapped lines are joined for searching and mapped back to the row they start on", () => {
    const joined = ["a", "0123456789abcdefghij-END", "", "b"];
    const rows = ["a", "0123456789", "abcdefghij", "-END", "", "b"];
    expect(mapRows(joined, rows)).toEqual([0, 1, 4, 5]);
    const { matches } = searchSnapshot(snap(joined, rows), { q: "ghij-e" });
    expect(matches).toEqual([
      { line: 1, text: "0123456789abcdefghij-END", ranges: [{ start: 16, end: 22 }], before: ["a"], after: ["", "b"] },
    ]);
  });

  test("rows map as if each prefix of a wrapped line were compared whole; long lines take no longer", () => {
    const squash = (t: string) => t.replace(/\s+/g, "");
    const plain = (joined: string[], rows: string[]): number[] => {
      const starts: number[] = [];
      let k = 0;
      for (const line of joined) {
        starts.push(Math.min(k, Math.max(0, rows.length - 1)));
        if (k >= rows.length) continue;
        const want = squash(line);
        let acc = squash(rows[k++] as string);
        while (k < rows.length && acc !== want && acc.length < want.length) {
          const next = acc + squash(rows[k] as string);
          if (!want.startsWith(next)) break;
          acc = next;
          k++;
        }
      }
      return starts;
    };
    let seed = 1;
    const int = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const joined = Array.from({ length: 1 + int(12) }, () =>
        Array.from({ length: int(30) }, () => "ab  é"[int(5)]).join(""),
      );
      const rows = joined.flatMap((l) => (l === "" ? [""] : (l.match(/.{1,5}/g) ?? [])).map((r) => r.trimEnd()));
      // Rows that do not belong to the line (the two captures of a moving pane), and missing ones.
      if (int(3) === 0) rows.splice(int(rows.length), 1, "zz");
      if (int(3) === 0) rows.splice(int(rows.length), 1);
      expect([joined, rows, mapRows(joined, rows)]).toEqual([joined, rows, plain(joined, rows)]);
    }
    const cells = Array.from({ length: 40_000 }, (_, i) => String(i).padStart(50, "."));
    const at = performance.now();
    expect(mapRows([cells.join(""), "next"], [...cells, "next"])).toEqual([0, 40_000]);
    expect(performance.now() - at).toBeLessThan(1000); // comparing whole prefixes: 40 GB
  });

  test("case, regex, context, and the newest `limit` matches", () => {
    const lines = Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? `Error ${i}` : `ok ${i}`));
    const s = snap(lines);
    expect(searchSnapshot(s, { q: "error" }).matches).toHaveLength(10);
    expect(searchSnapshot(s, { q: "error", caseSensitive: true }).matches).toHaveLength(0);
    const re = searchSnapshot(s, { q: "Error (1|2)\\d", regex: true, context: 0 });
    expect(re.matches.map((m) => m.text)).toEqual([
      "Error 12",
      "Error 15",
      "Error 18",
      "Error 21",
      "Error 24",
      "Error 27",
    ]);
    expect(re.matches[0]?.before).toEqual([]);
    const limited = searchSnapshot(s, { q: "Error", limit: 2 });
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.matches.map((m) => m.text)).toEqual(["Error 24", "Error 27"]); // newest, oldest first
    // A literal query never acts as a pattern.
    expect(searchSnapshot(snap(["a.b", "axb"]), { q: "a.b" }).matches.map((m) => m.text)).toEqual(["a.b"]);
  });

  test("a search that runs out of its budget keeps the newest matches and says so", () => {
    let clock = 0;
    const lines = Array.from({ length: 2000 }, (_, i) => `Error ${i}`);
    const { matches, truncated } = searchSnapshot(snap(lines), { q: "Error", limit: 1000 }, () => (clock += 200));
    expect(truncated).toBe(true);
    expect(matches.at(-1)?.text).toBe("Error 1999");
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.length).toBeLessThan(1000);
  });

  test("bad and dangerous patterns are refused before searching", () => {
    expect(() => compileQuery({ q: "(", regex: true })).toThrow(CcxError);
    expect(() => compileQuery({ q: "(a+)+$", regex: true })).toThrow(/too long/);
    expect(() => compileQuery({ q: "(a|aa)*b", regex: true })).toThrow(/too long/);
    expect(() => compileQuery({ q: "" })).toThrow(CcxError);
    expect(() => compileQuery({ q: "x".repeat(501) })).toThrow(CcxError);
    expect(compileQuery({ q: "err(or)? \\d+", regex: true }).test("error 42")).toBe(true);
  });

  test("a line is shown near the middle of the view", () => {
    expect(offsetForLine(100, { historySize: 200, paneHeight: 20 })).toBe(110);
    expect(offsetForLine(0, { historySize: 200, paneHeight: 20 })).toBe(200);
    expect(offsetForLine(215, { historySize: 200, paneHeight: 20 })).toBe(0); // on the live screen
  });
});

describe("a real pane", () => {
  const socket = privateSocket("hist");
  let tmux: CliTmuxServer;
  afterAll(() => killTestServer(socket));

  test("search the whole scrollback, jump to a match, page, top, back to live", async () => {
    tmux = createTmuxServer({ socket, sessionName: "ccx" });
    await tmux.configureServer({ paneDiedCommand: "" });
    const cwd = tempDir("hist-");
    await tmux.newWindow("thr_h", cwd, {}, ["/bin/sh"]);
    const ref = await tmux.paneRef("thr_h");
    const paneId = ref?.paneId as string;
    const long = `${"w".repeat(300)}WRAPPED-END`;
    await tmux.paste(
      "thr_h",
      `i=0; while [ $i -lt 400 ]; do i=$((i+1)); echo row-$i; done; echo ${long}; echo all-done`,
    );
    for (let i = 0; i < 100; i++) {
      if ((await tmux.capture("thr_h")).includes("all-done\n")) break;
      await Bun.sleep(50);
    }
    const thread = { id: "thr_h", tmuxWindow: "thr_h" } as Thread;
    const history = new HistoryService({ store: { getThread: (id) => (id === "thr_h" ? thread : undefined) }, tmux });

    const res = await history.search("thr_h", { q: "row-150" });
    expect(res.matches.map((m) => m.text)).toEqual(["row-150"]);
    expect(res.position).toMatchObject({ live: true, offset: 0 });
    const wrapped = await history.search("thr_h", { q: "WRAPPED-END" });
    expect(wrapped.matches.find((m) => m.text === long)).toBeDefined();
    // The row a match reports is the row tmux shows it on.
    const snapshot = await tmux.historySnapshot(paneId);
    const line = res.matches[0]?.line as number;
    expect(snapshot.rows[line]).toBe("row-150");

    const at = await history.scroll("thr_h", { line });
    expect(at.live).toBe(false);
    expect(at.topLine).toBeLessThanOrEqual(line);
    expect(at.topLine + snapshot.paneHeight).toBeGreaterThan(line);
    expect(await history.position("thr_h")).toEqual(at);

    const up = await history.scroll("thr_h", { to: "pageUp" });
    expect(up.offset).toBeGreaterThan(at.offset);
    const top = await history.scroll("thr_h", { to: "top" });
    expect(top).toMatchObject({ topLine: 0, offset: top.historySize });
    expect(await history.scroll("thr_h", { to: "live" })).toMatchObject({ live: true, offset: 0 });
    await expect(history.scroll("thr_h", {})).rejects.toMatchObject({ code: "bad_request" });
    await expect(history.search("thr_nope", { q: "x" })).rejects.toMatchObject({ code: "not_found" });
  });
});
