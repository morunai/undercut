import { expect, test } from "bun:test";

// Every module folder has an importable entry point so parallel work streams can wire against it.
test.each(["config", "events", "server", "store", "tmux", "git", "threads", "hooks", "recovery"])(
  "%s/index.ts imports",
  async (mod) => {
    expect(await import(`./${mod}/index.ts`)).toBeDefined();
  },
);
