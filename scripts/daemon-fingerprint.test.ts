/**
 * scripts/daemon-fingerprint.sh: the build identity of the self-contained daemon changes with any embedded input,
 * also within one dirty git revision, and build-daemon-binary.sh stamps it into the build id /v1/health reports.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "daemon-fingerprint.sh");
const repo = mkdtempSync(join(tmpdir(), "ccx-fp-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
const fingerprint = () => {
  const r = spawnSync("/bin/sh", [SCRIPT, repo], { encoding: "utf8" });
  expect(r.status).toBe(0);
  return r.stdout.trim();
};

describe("daemon fingerprint", () => {
  test("changes when an embedded file changes, even when the revision stays the same dirty one", () => {
    mkdirSync(join(repo, "packages", "hooks", "bin"), { recursive: true });
    mkdirSync(join(repo, "apps", "daemon", "src"), { recursive: true });
    writeFileSync(join(repo, "apps", "daemon", "src", "main.ts"), "export {};\n");
    writeFileSync(join(repo, "packages", "hooks", "bin", "ccx-hook"), "#!/bin/sh\nexit 0\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i");
    const clean = fingerprint();
    expect(clean).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint()).toBe(clean); // stable

    writeFileSync(join(repo, "apps", "daemon", "src", "main.ts"), "export const a = 1;\n");
    const dirty1 = fingerprint();
    // Another change to an embedded hook script: same `git describe --dirty`, different content.
    writeFileSync(join(repo, "packages", "hooks", "bin", "ccx-hook"), "#!/bin/sh\nexit 1\n");
    const dirty2 = fingerprint();
    expect(git("describe", "--always", "--dirty").stdout).toContain("-dirty");
    expect(new Set([clean, dirty1, dirty2]).size).toBe(3);

    // A file outside the embedded inputs does not count.
    writeFileSync(join(repo, "notes.txt"), "x");
    expect(fingerprint()).toBe(dirty2);
  });

  test("the build script stamps the fingerprint into the build id and both scripts share one calculation", () => {
    const build = readFileSync(join(import.meta.dir, "build-daemon-binary.sh"), "utf8");
    expect(build).toContain('fingerprint=$("$root/scripts/daemon-fingerprint.sh" "$root")');
    expect(build).toContain("build=\"$rev.$(printf '%.12s' \"$fingerprint\")\"");
    expect(build).toContain('echo "$fingerprint" > "$out.fingerprint"');
    const bundle = readFileSync(join(import.meta.dir, "..", "apps", "macos", "scripts", "bundle-daemon.sh"), "utf8");
    expect(bundle).toContain('want=$("$REPO/scripts/daemon-fingerprint.sh" "$REPO")');
    expect(bundle).not.toContain("fingerprint() {");
  });
});
