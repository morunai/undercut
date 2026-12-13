import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { tempDir } from "../testing";
import {
  classifyTranscriptPath,
  djb2,
  encodeProjectDir,
  parentAgentFromNesting,
  predictProjectDir,
  resolveClaudeProjectsDir,
  subagentTranscriptPath,
} from "./paths";

const E = "/private/tmp/claude-501/s/459903984841/scratchpad/m0/resume-fork/enc";
const EE = "-private-tmp-claude-501-s-459903984841-scratchpad-m0-resume-fork-enc";

describe("encodeProjectDir (resume-fork §3.1, observed names)", () => {
  test.each([
    [`${E}/dot.dir`, `${EE}-dot-dir`],
    [`${E}/under_score`, `${EE}-under-score`],
    [`${E}/with space`, `${EE}-with-space`],
    [`${E}/Ünï cødé-日本`, `${EE}--n--c-d----`],
    [`${E}/a--b..c`, `${EE}-a--b--c`],
    [`${E}/emoji😀x`, `${EE}-emoji--x`],
    [
      "/private/tmp/claude-501/s/459903984841/scratchpad/m0/subagents/repo1",
      "-private-tmp-claude-501-s-459903984841-scratchpad-m0-subagents-repo1",
    ],
  ])("%s", (cwd, name) => {
    expect(encodeProjectDir(cwd)).toBe(name);
  });

  test("lossy: . _ space and - collide (never decode)", () => {
    const names = ["/r/a.b", "/r/a_b", "/r/a b", "/r/a-b"].map(encodeProjectDir);
    expect(new Set(names).size).toBe(1);
  });

  test("200 chars kept as is, 201+ cut to 200 + '-' + base36(|djb2|)", () => {
    const p200 = `/${"x".repeat(199)}`;
    expect(encodeProjectDir(p200)).toBe(p200.replace("/", "-"));
    const p201 = `/${"y".repeat(200)}`;
    const enc = encodeProjectDir(p201);
    expect(enc.length).toBe(200 + 1 + Math.abs(djb2(p201)).toString(36).length);
    expect(enc.startsWith(`-${"y".repeat(199)}-`)).toBe(true);
    expect(enc.endsWith(`-${Math.abs(djb2(p201)).toString(36)}`)).toBe(true);
  });

  test("djb2 is signed 32-bit and the suffix uses Math.abs", () => {
    // Find a path whose hash is negative: the suffix must be abs(), not the unsigned value.
    let p = "/n";
    while (djb2(p) >= 0) p += "z";
    const long = `${p}/${"q".repeat(220)}`;
    const h = djb2(long);
    expect(Number.isInteger(h) && h >= -(2 ** 31) && h < 2 ** 31).toBe(true);
    expect(encodeProjectDir(long).endsWith(`-${Math.abs(h).toString(36)}`)).toBe(true);
    expect(encodeProjectDir(long).endsWith(`-${(h >>> 0).toString(36)}`)).toBe(h >= 0);
  });
});

describe("predictProjectDir", () => {
  test("resolves symlinks before encoding (/tmp → /private/tmp)", () => {
    const base = tempDir("pp-");
    const real = join(base, "real");
    mkdirSync(real);
    symlinkSync(real, join(base, "link"));
    const projects = join(base, "projects");
    const fromLink = predictProjectDir(projects, join(base, "link"));
    expect(fromLink).toBe(predictProjectDir(projects, real));
    expect(fromLink.startsWith(projects)).toBe(true);
  });

  test("a path that does not exist yet is encoded as given", () => {
    expect(predictProjectDir("/p", "/no/such/dir")).toBe("/p/-no-such-dir");
  });
});

describe("classifyTranscriptPath (D23 globs)", () => {
  const R = "/root/projects";
  test("main session", () => {
    expect(classifyTranscriptPath(R, `${R}/-slug/abc-123.jsonl`)).toEqual({
      kind: "main",
      path: `${R}/-slug/abc-123.jsonl`,
      slug: "-slug",
      sessionId: "abc-123",
    });
  });
  test("subagent, meta, workflow nesting", () => {
    expect(classifyTranscriptPath(R, `${R}/-s/sid/subagents/agent-a1.jsonl`)).toMatchObject({
      kind: "subagent",
      sessionId: "sid",
      agentId: "a1",
      nesting: [],
    });
    expect(classifyTranscriptPath(R, `${R}/-s/sid/subagents/workflows/wf_1/agent-a2.meta.json`)).toMatchObject({
      kind: "meta",
      agentId: "a2",
      nesting: ["workflows", "wf_1"],
    });
  });
  test.each([
    "/elsewhere/x.jsonl",
    "/root/projects/-s/memory/MEMORY.md",
    "/root/projects/-s/sid/tool-results/b1.txt",
    "/root/projects/-s/sid/subagents/workflows/wf/journal.jsonl",
    "/root/projects/-s/sid/subagents/model-calls/calls.jsonl.record",
    "/root/projects/-s/notes.txt",
    "/root/projects/x.jsonl",
    "/root/projects/-s/bad.id.jsonl",
  ])("ignores %s", (p) => {
    expect(classifyTranscriptPath(R, p)).toBeUndefined();
  });

  test("parent agent from nesting", () => {
    expect(parentAgentFromNesting(["workflows", "wf_1"])).toBeUndefined();
    expect(parentAgentFromNesting(["agent-af89cd99071b6f6ab"])).toBe("af89cd99071b6f6ab");
  });

  test("subagent path next to the main transcript (D19)", () => {
    expect(subagentTranscriptPath("/p/-s/sid.jsonl", "sid", "a9")).toBe("/p/-s/sid/subagents/agent-a9.jsonl");
  });
});

test("resolveClaudeProjectsDir: override, else $HOME/.claude/projects", () => {
  expect(resolveClaudeProjectsDir({ CCX_CLAUDE_PROJECTS_DIR: "/x/y", HOME: "/h" })).toBe("/x/y");
  expect(resolveClaudeProjectsDir({ HOME: "/h" })).toBe("/h/.claude/projects");
  // The test preload points HOME at a temp dir: the real ~/.claude is never read.
  expect(resolveClaudeProjectsDir()).not.toContain(`${userInfo().homedir}/.claude`);
});
