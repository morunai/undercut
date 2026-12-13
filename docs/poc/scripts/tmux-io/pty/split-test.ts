// PoC: split view = two PTY clients, each attached to its own grouped session (new-session -t ccx),
// so each client can show a different window of the same window set.
const sock = process.argv[2];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmx = (...a: string[]) => { const r = Bun.spawnSync(["tmux", "-L", sock, ...a]); return (r.stdout.toString() + r.stderr.toString()).trim(); };
function attach(view: string, win: string, cols: number, rows: number) {
  // grouped "view" session: shares windows with ccx, has its own current window
  tmx("new-session", "-d", "-t", "ccx", "-s", view);
  tmx("select-window", "-t", `${view}:${win}`);
  const p = Bun.spawn(["tmux", "-L", sock, "attach-session", "-t", view], {
    env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TMUX: "" },
    terminal: { cols, rows, data() {} },
  });
  return p;
}
async function markEphemeral(view: string) { tmx("set-option", "-t", view, "destroy-unattached", "on"); } // set AFTER attach, else tmux destroys it immediately
const a = attach("ccx-view-A", "t2", 110, 35);
const b = attach("ccx-view-B", "t3", 90, 30);
await sleep(1500);
await markEphemeral("ccx-view-A"); await markEphemeral("ccx-view-B");
console.log("clients:\n" + tmx("list-clients", "-F", "  #{client_session} -> window=#{window_name} size=#{client_width}x#{client_height}"));
console.log("sessions:\n" + tmx("list-sessions", "-F", "  #{session_name} group=#{session_group} attached=#{session_attached} cur=#{window_name}"));
a.terminal!.write("typed-in-A");
b.terminal!.write("typed-in-B");
await sleep(800);
const c2 = tmx("capture-pane", "-p", "-t", "ccx:t2"), c3 = tmx("capture-pane", "-p", "-t", "ccx:t3");
console.log(`t2 has A:${c2.includes("typed-in-A")} B:${c2.includes("typed-in-B")} | t3 has A:${c3.includes("typed-in-A")} B:${c3.includes("typed-in-B")}`);
console.log("window sizes:", tmx("list-windows", "-t", "ccx", "-F", "#{window_name}=#{window_width}x#{window_height}").replace(/\n/g, " "));
a.terminal!.write("\x15\x15"); b.terminal!.write("\x15\x15");
await sleep(300);
// switch A's view to the still-lazy t1 -> lazy hook should start claude --resume for t1 only
tmx("select-window", "-t", "ccx-view-A:t1");
await sleep(4000);
console.log("after A switched to t1:", tmx("list-windows", "-t", "ccx", "-F", "#{window_name}:#{pane_current_command}").replace(/\n/g, " "));
a.terminal!.write("\x02d"); b.terminal!.write("\x02d");
await Promise.race([Promise.all([a.exited, b.exited]), sleep(3000)]);
await sleep(500);
console.log("sessions after detach:", tmx("list-sessions", "-F", "#{session_name}").replace(/\n/g, " "));
process.exit(0);
