/** `ccx install` (dry run), `ccx doctor` and other read-only paths never write hook scripts (review #24). */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../testing";
import { defaultHookBins, extractHookBins } from "./installer";

test("resolving hook paths in the compiled binary writes nothing; extraction is explicit", () => {
  const ccxHome = tempDir("hookbins-");
  // As the self-contained binary (its hooks live in $CCX_HOME/hooks).
  const paths = defaultHookBins(ccxHome, true);
  expect(paths.hookBin).toBe(join(ccxHome, "hooks", "ccx-hook"));
  expect(existsSync(join(ccxHome, "hooks"))).toBe(false);
  extractHookBins(ccxHome, true);
  expect(existsSync(paths.hookBin)).toBe(true);
});
