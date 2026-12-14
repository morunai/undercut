/** `ccx install` (dry run), `ccx doctor` and other read-only paths never write hook scripts (review #24). */
import { expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as hooks from "@ccx/hooks";
import { tempDir } from "../testing";

test("resolving hook paths in the compiled binary writes nothing; extraction is explicit", async () => {
  // Pretend to be the self-contained binary (its hooks live in $CCX_HOME/hooks).
  mock.module("@ccx/hooks", () => ({ ...hooks, isCompiledBinary: () => true }));
  const { defaultHookBins, extractHookBins } = await import("./installer");
  const ccxHome = tempDir("hookbins-");
  const paths = defaultHookBins(ccxHome);
  expect(paths.hookBin).toBe(join(ccxHome, "hooks", "ccx-hook"));
  expect(existsSync(join(ccxHome, "hooks"))).toBe(false);
  extractHookBins(ccxHome);
  expect(existsSync(paths.hookBin)).toBe(true);
  mock.module("@ccx/hooks", () => hooks);
});
