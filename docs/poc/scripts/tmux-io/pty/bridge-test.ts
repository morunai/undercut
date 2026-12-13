// PoC: Bun 1.4.x built-in PTY (Bun.spawn terminal option) attached to a tmux window.
// usage: bun bridge-test.ts <socket> <target-session> [window]
const [sock, target, win] = process.argv.slice(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmx = (...a: string[]) => Bun.spawnSync(["tmux", "-L", sock, ...a]).stdout.toString().trim();
let bytes = 0; let buf = "";
const dec = new TextDecoder();
const proc = Bun.spawn(["tmux", "-L", sock, "attach-session", "-t", target], {
  env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TMUX: "" },
  terminal: { cols: 120, rows: 40, data(_t: any, d: Uint8Array) { bytes += d.length; buf += dec.decode(d, { stream: true }); } },
});
await sleep(1500);
if (win) tmx("select-window", "-t", `${target}:${win}`);
await sleep(1000);
console.log("attached; bytes received:", bytes, "| has 'Haiku':", buf.includes("Haiku"), "| has alt-screen/ESC:", buf.includes("\x1b["));
console.log("clients:", tmx("list-clients", "-F", "#{client_tty} #{client_session} #{client_width}x#{client_height} termname=#{client_termname} rgb=#{client_termfeatures}"));
// write keystrokes through the PTY (no Enter)
proc.terminal!.write("hello-from-pty");
await sleep(800);
const cap = tmx("capture-pane", "-p", "-t", `${target}:${win ?? ""}`);
console.log("capture shows typed text:", cap.includes("hello-from-pty"));
proc.terminal!.write("\x15".repeat(3)); // C-u to clear
await sleep(500);
// resize
proc.terminal!.resize(100, 30);
await sleep(800);
console.log("after resize clients:", tmx("list-clients", "-F", "#{client_width}x#{client_height}"), "window:", tmx("display", "-p", "-t", `${target}:${win ?? ""}`, "#{window_width}x#{window_height}"));
// detach with prefix C-b d
proc.terminal!.write("\x02d");
const code = await Promise.race([proc.exited, sleep(3000).then(() => "timeout")]);
console.log("attach process exit after C-b d:", code, "| server still up:", tmx("ls").split("\n").length, "sessions");
