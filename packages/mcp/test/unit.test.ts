import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { renderThreadTree, resolveProject } from "../src/format";
import { makeThread, must, seedState } from "./fake-daemon";

describe("loadConfig", () => {
  test("defaults token path to ~/.ccx/token and uses default timeouts", () => {
    const c = loadConfig({ HOME: "/home/u" });
    expect(c).toEqual({
      threadId: undefined,
      daemonUrl: undefined,
      tokenPath: "/home/u/.ccx/token",
      timeoutMs: 5000,
      spawnTimeoutMs: 30000,
    });
  });

  test("honours CCX_HOME, trims env and CCX_MCP_TIMEOUT_MS overrides both timeouts", () => {
    const c = loadConfig({
      HOME: "/home/u",
      CCX_HOME: "/opt/ccx",
      CCX_THREAD_ID: " t1 ",
      CCX_DAEMON_URL: "http://127.0.0.1:1",
      CCX_MCP_TIMEOUT_MS: "250",
    });
    expect(c.tokenPath).toBe("/opt/ccx/token");
    expect(c.threadId).toBe("t1");
    expect([c.timeoutMs, c.spawnTimeoutMs]).toEqual([250, 250]);
  });

  test("blank CCX_THREAD_ID counts as missing; bad timeout ignored", () => {
    const c = loadConfig({ HOME: "/h", CCX_THREAD_ID: "  ", CCX_MCP_TIMEOUT_MS: "abc" });
    expect(c.threadId).toBeUndefined();
    expect(c.timeoutMs).toBe(5000);
  });
});

describe("resolveProject", () => {
  const { projects } = seedState();
  test("ambiguous names ask for an id", () => {
    const dup = [...projects, { ...must(projects[0]), id: "p9" }];
    expect(() => resolveProject(dup, "my-app")).toThrow(/ambiguous.*Pass the id/);
  });
});

describe("renderThreadTree", () => {
  test("survives parent cycles and unknown projects without dropping threads", () => {
    const state = {
      projects: [],
      threads: [
        makeThread({ id: "a", projectId: "px", title: "A", parentThreadId: "b" }),
        makeThread({ id: "b", projectId: "px", title: "B", parentThreadId: "a" }),
      ],
    };
    const out = renderThreadTree(state);
    expect(out).toContain("(unknown project)");
    expect(out).toContain("(id a)");
    expect(out).toContain("(id b)");
  });

  test("a finished turn nobody looked at is marked", () => {
    const unread = { at: 1, text: "Done." };
    const threads = [
      makeThread({ id: "a", projectId: "px", title: "A", status: "idle", unread }),
      makeThread({ id: "b", projectId: "px", title: "B", status: "working", unread }),
    ];
    const out = renderThreadTree({ projects: [], threads });
    expect(out).toContain("(id a) · not read yet");
    expect(out).not.toContain("(id b) ·");
  });

  test("empty state", () => {
    expect(renderThreadTree({ projects: [], threads: [] })).toBe("No ccx projects or threads yet.");
  });
});
