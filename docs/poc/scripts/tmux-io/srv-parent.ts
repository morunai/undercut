// srv-parent.ts <socket>: simulated daemon that starts the tmux server, then idles. kill -9 it and check that
// the tmux server (reparented to launchd, PPID 1) and its windows survive:
//   bun srv-parent.ts ccxpoc-io & ; sleep 2; kill -9 $!; tmux -L ccxpoc-io ls
const sock = process.argv[2];
const r = Bun.spawnSync(["tmux", "-L", sock, "new-session", "-d", "-s", "ccx", "-n", "home", "sleep 600"], { env: { ...process.env, TMUX: "" } });
const pid = Bun.spawnSync(["tmux", "-L", sock, "display", "-p", "#{pid}"]).stdout.toString().trim();
console.log(`daemon pid=${process.pid} tmux server pid=${pid} rc=${r.exitCode}`);
await new Promise(() => {});
