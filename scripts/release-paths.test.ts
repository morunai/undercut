import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

/** GitHub's rule for `paths`: the last pattern that matches a file decides. */
function releases(file: string): boolean {
  const push = read(".github/workflows/dmg.yml").split("pull_request:")[0] ?? "";
  let result = false;
  for (const [, not, pattern = ""] of push.matchAll(/^ {6}- "(!?)([^"]+)"$/gm)) {
    if (new Bun.Glob(pattern.replace("**.md", "**/*.md")).match(file)) result = !not;
  }
  return result;
}

test("a change to any file of the Mac app makes a release, also to one it shares with the iPhone app", () => {
  const shared = [...read("apps/macos/project.yml").matchAll(/\.\.\/ios\/([^\s"]+\.swift)/g)].map(
    (m) => `apps/ios/${m[1]}`,
  );
  expect(shared.length).toBeGreaterThan(20);
  expect(shared.filter((file) => !releases(file))).toEqual([]);
  expect(releases("apps/macos/CcxMac/App/AppModel.swift")).toBe(true);
  for (const file of ["README.md", "docs/USING.md", "apps/ios/Ccx/Views/Home/HomeView.swift", "apps/ios/project.yml"]) {
    expect(releases(file)).toBe(false);
  }
});
