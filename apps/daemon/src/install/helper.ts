/** Installs "Undercut Helper.app" (access/helper.ts) from the app's bundle into `$CCX_HOME/helper`. */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StepStatus } from "./setup";

export const HELPER_APP = "Undercut Helper.app";
/** Next to the bundled `ccxd` (apps/macos/scripts/bundle-daemon.sh). */
const ARCHIVE = "helper.tar";
const VERSION = "helper.version";

export const helperDir = (ccxHome: string): string => join(ccxHome, "helper");
export const helperExecutable = (ccxHome: string): string =>
  join(helperDir(ccxHome), HELPER_APP, "Contents", "MacOS", "ccx-helper");
const versionFile = (ccxHome: string): string => join(helperDir(ccxHome), "version");

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Installs the helper shipped next to `daemonBinary`. One that is there already stays, byte for byte, unless the app
 * ships another *version*: a rebuilt helper has another identity for macOS, which forgets what the user allowed.
 * undefined: this build ships none and none is installed.
 */
export function installHelper(ccxHome: string, daemonBinary: string): { path: string; status: StepStatus } | undefined {
  const path = helperExecutable(ccxHome);
  const from = dirname(daemonBinary);
  const wanted = read(join(from, VERSION));
  const existed = existsSync(path);
  if (existed && (wanted === undefined || read(versionFile(ccxHome)) === wanted)) return { path, status: "unchanged" };
  if (wanted === undefined || !existsSync(join(from, ARCHIVE))) return undefined;

  const dir = helperDir(ccxHome);
  const fresh = join(dir, `new-${process.pid}`);
  mkdirSync(fresh, { recursive: true, mode: 0o755 });
  try {
    // From stdin: tar copies the archive's own attributes (a download's quarantine) onto what it unpacks.
    const r = Bun.spawnSync(["/usr/bin/tar", "-xf", "-", "-C", fresh], { stdin: readFileSync(join(from, ARCHIVE)) });
    if (r.exitCode !== 0) throw new Error(`could not unpack the helper: ${r.stderr.toString().trim()}`);
    const app = join(dir, HELPER_APP);
    rmSync(app, { recursive: true, force: true });
    renameSync(join(fresh, HELPER_APP), app);
    writeFileSync(versionFile(ccxHome), `${wanted}\n`, { mode: 0o644 });
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
  return { path, status: existed ? "updated" : "created" };
}

/** What installHelper wrote; true when there was something. */
export function removeHelper(ccxHome: string): boolean {
  const app = join(helperDir(ccxHome), HELPER_APP);
  const existed = existsSync(app);
  rmSync(app, { recursive: true, force: true });
  rmSync(versionFile(ccxHome), { force: true });
  return existed;
}
