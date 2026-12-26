/**
 * `ccx watch`: stream WS /v1/events, one line per event. Reconnects with `?since=<lastSeq>` after a
 * drop (the daemon replays or re-snapshots). Stops on SIGINT / the abort signal.
 */
import type { Event } from "@ccx/protocol";
import { boolFlag, expectPositionals, parseArgs, stringFlag } from "./args";
import type { CliContext, WsLike } from "./context";
import { CliError, EXIT } from "./errors";
import { formatEvent } from "./format";

export const WATCH_USAGE = `usage: ccx watch [--json] [--since <seq>]

  Streams daemon events, one per line ("HH:MM:SS  type  thread  detail").
  --json         print each event as one JSON object per line
  --since <seq>  replay buffered events after <seq> instead of starting with a snapshot`;

const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 5000;

interface ConnectionResult {
  opened: boolean;
  aborted: boolean;
  /** Ended for good. */
  refused?: boolean;
  reason: string;
}

export async function watchCommand(ctx: CliContext, argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv, { json: "boolean", since: "string" });
  if (boolFlag(args, "help")) {
    ctx.io.out(WATCH_USAGE);
    return EXIT.ok;
  }
  expectPositionals(args, 0, 0, "ccx watch [--json] [--since <seq>]");
  const sinceRaw = stringFlag(args, "since");
  if (sinceRaw !== undefined && !/^\d+$/.test(sinceRaw)) throw new CliError("--since must be an integer", EXIT.usage);
  const json = boolFlag(args, "json");
  const client = ctx.client();

  let lastSeq = sinceRaw === undefined ? undefined : Number(sinceRaw);
  let everOpened = false;
  let backoff = BACKOFF_MIN_MS;

  const onEvent = (event: Event) => {
    // Replays after a reconnect may overlap what we already printed.
    if (event.type !== "snapshot" && lastSeq !== undefined && event.seq <= lastSeq) return;
    lastSeq = event.seq;
    ctx.io.out(json ? JSON.stringify(event) : formatEvent(event));
  };

  while (!ctx.signal?.aborted) {
    const result = await connectOnce(ctx, client.eventsUrl(lastSeq), client.authHeaders(), onEvent);
    if (result.aborted || ctx.signal?.aborted) break;
    if (!result.opened && !everOpened) {
      // Explain why (401, daemon down, ...) via a plain HTTP request; it throws a precise CliError.
      await client.health();
      throw new CliError(`cannot open ${client.eventsUrl()}: ${result.reason}`, EXIT.unavailable);
    }
    everOpened ||= result.opened;
    if (result.refused) throw new CliError(`ccx watch ended: ${result.reason}`, EXIT.error);
    if (result.opened) backoff = BACKOFF_MIN_MS;
    ctx.io.err(`ccx watch: disconnected (${result.reason}); reconnecting in ${backoff}ms`);
    if (!(await sleep(backoff, ctx.signal))) break;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
  return EXIT.ok;
}

function connectOnce(
  ctx: CliContext,
  url: string,
  headers: Record<string, string>,
  onEvent: (e: Event) => void,
): Promise<ConnectionResult> {
  return new Promise((resolve) => {
    let opened = false;
    let settled = false;
    let ws: WsLike;
    const finish = (r: Omit<ConnectionResult, "opened">) => {
      if (settled) return;
      settled = true;
      ctx.signal?.removeEventListener("abort", onAbort);
      resolve({ opened, ...r });
    };
    const onAbort = () => {
      try {
        ws.close(1000, "client exit");
      } catch {
        // already closed
      }
      finish({ aborted: true, reason: "aborted" });
    };
    try {
      ws = ctx.ws(url, headers);
    } catch (err) {
      finish({ aborted: false, reason: (err as Error).message });
      return;
    }
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    ws.onopen = () => {
      opened = true;
    };
    ws.onmessage = (ev) => {
      let event: Event;
      try {
        event = JSON.parse(String(ev.data)) as Event;
      } catch {
        ctx.io.err("ccx watch: ignoring non-JSON message");
        return;
      }
      if (!event || typeof event.type !== "string" || typeof event.seq !== "number") {
        ctx.io.err("ccx watch: ignoring malformed event");
        return;
      }
      onEvent(event);
    };
    ws.onerror = () => {
      // A close event always follows; keep the reason from there.
    };
    ws.onclose = (ev) => {
      const reason = ev.reason ? `${ev.code} ${ev.reason}` : `code ${ev.code}`;
      finish({ aborted: false, reason, refused: ev.code === 1008 });
    };
  });
}

/** Resolves true after `ms`, false if aborted first. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
