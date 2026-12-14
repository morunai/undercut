# Daemon performance

Measured 2026-12-15 on an Apple M4 Pro, macOS 26.4.1, Bun 1.4.4, tmux 3.6a. Reproduce with:

```sh
bun scripts/perf/daemon-perf.ts                 # from source
scripts/build-daemon-binary.sh && bun scripts/perf/daemon-perf.ts --bin dist/ccxd
```

The harness is fully isolated (temp `CCX_HOME`, its own port and `tmux -L` socket, the fake claude from
`apps/daemon/test/fixtures`, a synthetic projects tree in place of `~/.claude/projects`). Defaults: 10 claude
threads, 2000 old transcript files in 50 project folders, 60 s idle window, 200 events per fan-out run,
a 32 MiB file for the PTY run. Each number is one run; idle CPU varies by about ±0.2 points between runs.

## Results

| Metric | Before | After (source) | After (binary `dist/ccxd`) |
|---|---|---|---|
| Idle CPU, 10 threads, 2000 transcripts | **1.08 %** | **0.33 %** | 0.57 % |
| RSS after start | 75.7 MB | 75.4 MB | 64.5 MB |
| RSS idle (10 threads) | 64.3 MB | 65.5 MB | 72.2 MB |
| RSS at the end of the run | 76.9 MB | 71.3 MB | 74.4 MB |
| Fan-out PATCH → `thread.updated`, 1 client (p50 / p95 / max) | 0.11 / 0.22 / 1.4 ms | 0.25 / 0.57 / 17 ms¹ | 0.14 / 0.35 / 5.7 ms |
| Fan-out, 10 clients | 0.13 / 0.23 / 0.5 ms | 0.12 / 0.19 / 0.8 ms | 0.15 / 0.31 / 1.4 ms |
| Fan-out, 50 clients | 0.23 / 0.47 / 1.8 ms | 0.18 / 0.37 / 1.3 ms | 0.19 / 0.54 / 2.6 ms |
| Events lost (any run) | 0 | 0 | 0 |
| PTY: `cat` 32 MiB in a terminal tab, until the prompt is back | 0.82 s (39 MiB/s) | 0.81 s (39 MiB/s) | 0.82 s (39 MiB/s) |
| PTY: bytes on the WebSocket for that | 0.4 MiB | 0.4 MiB | 0.4 MiB |
| PTY: daemon RSS growth during the transfer | 2.5 MB | 2.8 MB | 1.0 MB |

¹ One outlier (a GC pause); p50/p95 are the meaningful figures at this scale.

In-process measurements of the parts (`process.cpuUsage` over 20 s, same synthetic tree):

| Scenario | Before | After |
|---|---|---|
| Idle, everything on | 1.65 % | 0.45 % |
| Idle, transcript tailer stopped | 0.43 % | — |
| Idle, pane monitor off | 1.37 % | — |
| 10 threads **working** (activity indicator polling) | 1.38 % | 0.83 % |
| Event serialisation, 50 WebSocket clients (µs per event) | 10.8 µs | 0.5 µs |
| Event serialisation, 10 clients | 2.4 µs | 0.5 µs |

## What was wasteful, and what changed

1. **Full transcript rescan every 2 s** (the biggest idle cost). The tailer walked every project folder and
   `stat`ed every `.jsonl` twice per pass, even though the recursive FSEvents watch already reports changes. Now
   the full rescan (the safety net for missed watch events) runs every 30 s while the watch is up; the 2 s tick
   only re-checks the files of tracked sessions, predicted paths and background-shell outputs. Without a working
   watch every tick is still a full rescan. One `stat` per file per rescan instead of two. Idle CPU with 2000
   old sessions: 1.08 % → 0.33 %.
2. **JSON per subscriber.** Every WebSocket client had its own bus listener that ran `JSON.stringify` on each
   event. The event stream now has one bus subscription and serialises each event once for all clients
   (10.8 → 0.5 µs per event at 50 clients); the subscription is dropped when the last client leaves.
3. **One tmux process per working thread per second** for the working indicator. All working panes are now
   captured with one `tmux capture-pane … ; display-message <marker> ; …` call per tick (falls back to one call
   per pane when a pane vanished). 10 working threads: 1.38 % → 0.83 % total CPU.

## Checked and left alone

- **Pane monitor** (`list-windows` every 2 s, ~0.3 % with 10 threads): it is the D28 exit detection for
  crashes; SessionEnd covers clean exits. Cheap enough.
- **Open-elsewhere scan** (two `ps` calls every 10 s and after SessionStart/SessionEnd): about 90 ms wall time
  in `ps` itself with ~950 processes, a few ms of daemon CPU to parse; skipped entirely when no thread has a
  session.
- **Event replay buffer**: bounded (1000 events). **Event stream sockets**: closed at 4 MiB of backpressure
  (client reconnects with `?since=`). **PTY sockets**: bounded at 8 MiB of backpressure.
- **PTY throughput** is bounded by tmux, not the bridge: tmux renders screen updates to the attach client, so a
  32 MiB `cat` reaches the WebSocket as ~0.4 MiB of redraws and the prompt is back in 0.8 s. The bridge adds no
  buffering of its own (chunks go straight to `ws.sendBinary`), and the daemon's RSS grows by 1–3 MB during the
  burst.
- **Fan-out latency** is well under a millisecond at p95 up to 50 clients; nothing to fix there beyond (2).
- **Binary vs source**: the compiled binary starts with ~11 MB less RSS; idle CPU is the same within noise.
