import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fakeClaudeBin, tempDir, testTmuxSocket } from ".";

test("helpers expose the isolated test environment", () => {
  expect(testTmuxSocket()).toBe(`ccx-test-${process.pid}`);
  expect(existsSync(fakeClaudeBin())).toBe(true);
  const dir = tempDir();
  expect(dir.startsWith(process.env.CCX_TEST_ROOT ?? "<unset>")).toBe(true);
});

test("testTmuxSocket refuses a non-test socket", () => {
  const saved = process.env.CCX_TMUX_SOCKET;
  process.env.CCX_TMUX_SOCKET = "default";
  try {
    expect(() => testTmuxSocket()).toThrow(/non-test/);
  } finally {
    process.env.CCX_TMUX_SOCKET = saved;
  }
});

test("fake claude prints its args and thread env", () => {
  const res = Bun.spawnSync([fakeClaudeBin(), "--resume", "s1"], {
    env: { ...process.env, CCX_THREAD_ID: "thr_x" },
    stdin: "ignore",
  });
  const out = res.stdout.toString();
  expect(out).toContain("fake-claude args: --resume s1");
  expect(out).toContain("fake-claude thread: thr_x");
});
