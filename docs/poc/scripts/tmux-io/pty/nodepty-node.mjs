import pty from "node-pty";
const [sock, target] = process.argv.slice(2);
let bytes = 0; const p = pty.spawn("tmux", ["-L", sock, "attach-session", "-t", target], { name: "xterm-256color", cols: 90, rows: 25, env: { ...process.env, TMUX: "" } });
p.onData((d) => (bytes += d.length));
setTimeout(() => { p.resize(81, 23); }, 1200);
setTimeout(() => { p.write("\x02d"); }, 2000);
setTimeout(() => { console.log("node+node-pty bytes", bytes); process.exit(0); }, 3000);
