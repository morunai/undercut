#!/usr/bin/env bun
/**
 * Repro: typing after scrolling back (QA 2026-12-15, "dropped its first character"). Isolated: private tmux sockets
 * `ccx-repro-<pid>-stock|ccx` (never `ccx`, never the default server), a temp dir, a raw-mode recorder program.
 *
 *   bun scripts/repro/copy-mode-typing.ts
 *
 * For each server it attaches a real tmux client in a PTY (as the app's terminal does), scrolls back with two
 * wheel reports, types `echo smoke⏎` and prints what the program read. `stock` has only `mouse on` (the server as
 * configureServer set it before the fix: copy mode swallows the keys); `ccx` is configured by configureServer.
 * Exits 1 unless the ccx server delivers every byte and leaves copy mode.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTmuxServer } from "../../apps/daemon/src/tmux/server";

const TYPED = "echo smoke\r";
const dir = mkdtempSync(join(tmpdir(), "ccx-repro-copy-mode-"));
const recorder = join(dir, "recorder");
writeFileSync(recorder, `#!/bin/sh\nseq 1 300\nstty raw -echo\nprintf 'ready\\r\\n'\nexec cat > "$1"\n`);
chmodSync(recorder, 0o755);

const tmux = (socket: string, ...args: string[]) =>
  spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).stdout.trim();

async function until(fn: () => boolean, ms = 5000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (fn()) return true;
  return fn();
}

async function run(kind: "stock" | "ccx"): Promise<{ inModeAfterScroll: boolean; got: string; inModeAfter: boolean }> {
  const socket = `ccx-repro-${process.pid}-${kind}`;
  const out = join(dir, `${kind}.got`);
  try {
    tmux(socket, "-f", "/dev/null", "new-session", "-d", "-s", "ccx", "-x", "80", "-y", "24", recorder, out);
    if (kind === "ccx") await createTmuxServer({ socket, sessionName: "ccx" }).configureServer({ paneDiedCommand: "" });
    else tmux(socket, "set-option", "-g", "mouse", "on");
    await until(() => tmux(socket, "capture-pane", "-p", "-t", "=ccx:").includes("ready"));
    const env = { ...process.env, TERM: "xterm-256color" } as Record<string, string>;
    delete env.TMUX;
    const client = Bun.spawn(["tmux", "-L", socket, "attach-session", "-t", "=ccx"], {
      env,
      terminal: { cols: 80, rows: 24, name: "xterm-256color", data: () => {} },
    });
    await until(() => tmux(socket, "list-clients").length > 0);
    await Bun.sleep(300);
    const inMode = () => tmux(socket, "display-message", "-p", "-t", "=ccx:", "#{pane_in_mode}") === "1";
    client.terminal?.write("\x1b[<64;10;5M\x1b[<64;10;5M");
    const inModeAfterScroll = await until(inMode, 2000);
    for (const ch of TYPED) {
      client.terminal?.write(ch);
      await Bun.sleep(30);
    }
    const got = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
    await until(() => got() === TYPED, 1500);
    const result = { inModeAfterScroll, got: got(), inModeAfter: inMode() };
    client.kill();
    return result;
  } finally {
    tmux(socket, "kill-server");
  }
}

let ok = true;
for (const kind of ["stock", "ccx"] as const) {
  const r = await run(kind);
  const delivered = r.got === TYPED;
  if (kind === "ccx" && !(r.inModeAfterScroll && delivered && !r.inModeAfter)) ok = false;
  console.log(
    `${kind.padEnd(5)}  scrolled back: ${r.inModeAfterScroll ? "yes" : "NO"}  typed ${JSON.stringify(TYPED)}  ` +
      `program read ${JSON.stringify(r.got)}  still in copy mode: ${r.inModeAfter ? "yes" : "no"}  ` +
      (delivered ? "OK" : "LOST"),
  );
}
rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
