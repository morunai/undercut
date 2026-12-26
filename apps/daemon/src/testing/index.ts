/** Helpers for daemon tests. Requires the test/setup.ts preload (bunfig.toml). */
import { mkdtempSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run tests through bunfig.toml (test/setup.ts preload)`);
  return value;
}

/** Private tmux socket for this test process (`ccx-test-<pid>`). Never the default server. */
export function testTmuxSocket(): string {
  const socket = required("CCX_TMUX_SOCKET");
  if (!socket.startsWith("ccx-test-")) throw new Error(`refusing non-test tmux socket "${socket}"`);
  return socket;
}

/** Fake `claude` script path (CCX_CLAUDE_BIN). */
export function fakeClaudeBin(): string {
  return required("CCX_CLAUDE_BIN");
}

/** Fake `codex` script path (CCX_CODEX_BIN). */
export function fakeCodexBin(): string {
  return required("CCX_CODEX_BIN");
}

/** Fresh directory under the per-run temp root (removed on exit). */
export function tempDir(prefix = "t-"): string {
  return mkdtempSync(join(required("CCX_TEST_ROOT"), prefix));
}

/** A WebSocket client that can stop reading its connection, as a phone on a slow network does. */
export interface SlowWsClient {
  /** Payloads received so far, in order (server frames are never fragmented here). */
  readonly frames: { text: boolean; data: Buffer }[];
  readonly socket: Socket;
  pause(): void;
  resume(): void;
}

export async function slowWsClient(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<SlowWsClient> {
  const socket = connect(port, "127.0.0.1");
  const frames: SlowWsClient["frames"] = [];
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  const opened = new Promise<void>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const status = buffer.subarray(0, buffer.indexOf("\r\n")).toString();
        if (!status.includes(" 101 ")) reject(new Error(status));
        buffer = buffer.subarray(end + 4);
        upgraded = true;
        resolve();
      }
      for (;;) {
        if (buffer.length < 2) return;
        const short = (buffer[1] as number) & 0x7f;
        const head = short === 126 ? 4 : short === 127 ? 10 : 2;
        if (buffer.length < head) return;
        const size = short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short;
        if (buffer.length < head + size) return;
        const opcode = (buffer[0] as number) & 0x0f;
        if (opcode === 1 || opcode === 2) {
          frames.push({ text: opcode === 1, data: Buffer.from(buffer.subarray(head, head + size)) });
        }
        buffer = buffer.subarray(head + size);
      }
    });
  });
  const lines = Object.entries({
    host: `127.0.0.1:${port}`,
    upgrade: "websocket",
    connection: "Upgrade",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    ...headers,
  }).map(([k, v]) => `${k}: ${v}\r\n`);
  socket.write(`GET ${path} HTTP/1.1\r\n${lines.join("")}\r\n`);
  await opened;
  return { frames, socket, pause: () => socket.pause(), resume: () => socket.resume() };
}
