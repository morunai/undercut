// Quick compat check of node-pty and bun-pty under Bun: attach to tmux, read bytes, resize, detach.
const sock = process.argv[2], target = process.argv[3], which = process.argv[4];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, TERM: "xterm-256color", TMUX: "" } as Record<string, string>;
let bytes = 0;
try {
  const mod: any = which === "node-pty" ? await import("node-pty") : await import("bun-pty");
  const spawn = mod.spawn;
  const p: any = spawn("tmux", ["-L", sock, "attach-session", "-t", target], { name: "xterm-256color", cols: 90, rows: 25, cwd: process.cwd(), env });
  p.onData((d: string) => { bytes += d.length; });
  await sleep(1500);
  p.resize(80, 24);
  await sleep(700);
  const cl = Bun.spawnSync(["tmux", "-L", sock, "list-clients", "-F", "#{client_width}x#{client_height}"]).stdout.toString().trim();
  p.write("\x02d");
  await sleep(1000);
  console.log(`${which}: bytes=${bytes} clientSizeAfterResize=${cl}`);
  try { p.kill(); } catch {}
} catch (e: any) { console.log(`${which}: FAILED ${e?.message ?? e}`); }
process.exit(0);
