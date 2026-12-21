/**
 * Worker of the event-loop probe (kit.ts Probe): GET /v1/health every few ms on one kept-alive connection. A request
 * waits exactly as long as the daemon's event loop is busy, so its delay is what a keystroke, a hook or another
 * client would have waited at that moment.
 *
 * One request at a time: during a stall of 300 ms the other 59 that were due are never sent, and percentiles of the
 * answered ones alone would hide the stall. Each delay is therefore counted once per interval it covered (300, 295,
 * 290 …), which is what those requests would have seen.
 */
import type { Stalls } from "./kit";
import { percentile, round, usage } from "./usage";

const EVERY_MS = 5;
const RSS_EVERY_MS = 20;
const BLOCKED_MS = 20;

declare const self: Worker;

let running = false;
let stopped: Promise<void> = Promise.resolve();
let delays: number[] = [];
let blockedMs = 0;
let peakRssMb = 0;
let sampler: ReturnType<typeof setInterval> | undefined;

async function loop(url: string, token: string): Promise<void> {
  const headers = { authorization: `Bearer ${token}` };
  while (running) {
    const at = performance.now();
    await (await fetch(url, { headers })).arrayBuffer();
    const delay = performance.now() - at;
    for (let d = delay; d > 0; d -= EVERY_MS) delays.push(d);
    if (delay > BLOCKED_MS) blockedMs += delay;
    await Bun.sleep(Math.max(0, EVERY_MS - delay));
  }
}

self.onmessage = async (e: MessageEvent<{ op: "start" | "stop"; url: string; token: string; pid: number }>) => {
  const { op, url, token, pid } = e.data;
  if (op === "start") {
    delays = [];
    blockedMs = 0;
    peakRssMb = 0;
    running = true;
    // Its own timer: memory peaks while the daemon is too busy to answer.
    sampler = setInterval(() => {
      peakRssMb = Math.max(peakRssMb, usage(pid).rssMb);
    }, RSS_EVERY_MS);
    stopped = loop(url, token);
    self.postMessage("started");
    return;
  }
  running = false;
  await stopped;
  clearInterval(sampler);
  const stalls: Stalls = {
    worstMs: round(percentile(delays, 100)),
    p99Ms: round(percentile(delays, 99)),
    blockedMs: round(blockedMs, 0),
    peakRssMb: round(peakRssMb, 0),
  };
  self.postMessage(stalls);
};
