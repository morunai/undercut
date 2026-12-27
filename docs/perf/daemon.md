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
  crashes; SessionEnd covers clean exits. Cheap enough. (Changed since: "Periodic jobs" below.)
- **Open-elsewhere scan** (two `ps` calls every 10 s and after SessionStart/SessionEnd): about 90 ms wall time
  in `ps` itself with ~950 processes, a few ms of daemon CPU to parse; skipped entirely when no thread has a
  session. (Changed since.)
- **Event replay buffer**: bounded (1000 events). **Event stream sockets**: closed at 4 MiB of backpressure
  (client reconnects with `?since=`). **PTY sockets**: bounded at 8 MiB of backpressure.
- **PTY throughput** is bounded by tmux, not the bridge: tmux renders screen updates to the attach client, so a
  32 MiB `cat` reaches the WebSocket as ~0.4 MiB of redraws and the prompt is back in 0.8 s. The bridge adds no
  buffering of its own (chunks go straight to `ws.sendBinary`), and the daemon's RSS grows by 1–3 MB during the
  burst.
- **Fan-out latency** is well under a millisecond at p95 up to 50 clients; nothing to fix there beyond (2).
- **Binary vs source**: the compiled binary starts with ~11 MB less RSS; idle CPU is the same within noise.

## Baseline 2026-12-21: children, stalls, transcripts, events

The numbers above are the daemon's own process only. `daemon-scenarios.ts` also counts the programs it starts and its
tmux server, and measures what other clients wait while it works. Commit `0382990` from source, same Mac, macOS, Bun and
tmux as above. It is the starting point for the next changes.

```sh
bun scripts/perf/daemon-scenarios.ts                          # everything, about seven minutes
bun scripts/perf/daemon-scenarios.ts transcripts lineage      # some; each takes 20 to 75 s
bun scripts/perf/daemon-scenarios.ts idle-terminals --json    # raw numbers; --bin dist/ccxd for the binary
```

- **CPU** comes from `proc_pid_rusage` (no sudo): the daemon, every child it waited for, and its tmux server, as a share
  of one core. Two windows of 30 s in one daemon: CPU first, with nothing in the way, then launches, counted by small
  `sh` wrappers around `tmux`, `ps`, `lsof` and `git` on the daemon's `PATH`. One wrapper costs about 2.4 ms of CPU per
  launch (`--json` reports it for every run), so it adds up to 5 points in the second window and nothing to the CPU rows.
- **Stalls** are the delay of `GET /v1/health`, sent every 5 ms from a thread of its own. A stall counts for every
  request that was due while it lasted.
- **Transcripts** are synthetic, 50 MB each (about 17 000 lines), and in the file cache of macOS: a first read from disk is
  slower than "cold" here, which only means that the daemon has not parsed the file yet.
- Each cell is run 3 / run 4 of four. The Mac was in use (load average 4 to 7, and 26 during `events` of run 4). Runs 1 and 2
  had a load average up to 187: their counts, bytes and instructions agree with these, their times are higher. Between
  runs, total idle CPU varies by about a point, instructions per second by 5 to 10 %.

### Idle

20 threads or terminals, 2000 old transcripts, a repository of 500 files. The daemon is restarted after the setup.

| Metric | Claude threads | Terminal threads | Child terminals (4 threads) | Linked worktrees |
|---|---|---|---|---|
| Daemon CPU | 0.58 / 0.90 % | 1.29 / 1.55 % | 1.17 / 1.23 % | 1.03 / 1.07 % |
| CPU of the programs it starts | 3.86 / 4.47 % | 5.28 / 5.66 % | 6.69 / 6.83 % | 8.22 / 7.99 % |
| tmux server CPU | 0.12 / 0.17 % | 0.19 / 0.24 % | 0.14 / 0.14 % | 0.15 / 0.15 % |
| **Total CPU** | **4.56 / 5.54 %** | **6.76 / 7.45 %** | **8.00 / 8.20 %** | **9.40 / 9.21 %** |
| Daemon instructions (M/s) | 28.1 / 26.3 | 51.5 / 51.3 | 46.9 / 46.1 | 37.9 / 39.7 |
| Daemon wake-ups per second | 22.6 / 20.9 | 26.5 / 26.0 | 26.7 / 25.7 | 23.1 / 24.8 |
| Health p99 | 1.9 / 1.8 ms | 1.1 / 2.6 ms | 0.8 / 2.0 ms | 2.0 / 1.4 ms |
| Health worst | 19 / 13 ms | 13 / 15 ms | 10 / 8 ms | 9 / 12 ms |

Processes started per minute (the same in every run, give or take one launch):

| Program | Claude threads | Terminal threads | Child terminals | Linked worktrees |
|---|---|---|---|---|
| `ps`, one pane (`-p`, then `-t`) | 0 | 800 | 800 | 0 |
| `ps`, all processes | 32 | 20 | 32 | 32 |
| `lsof` | 0 | 20 | 20 | 0 |
| `tmux` | 160 | 188 | 160 | 160 |
| `git` | 6 | 6 | 6 | 246 |
| **All** | **198** | **1034** | **1018** | **438** |

At idle the children cost four to eight times what the daemon itself does.

### Transcripts

`GET /v1/threads/:id/transcript`, pages of 200 messages (about 300 KB), one session per number of clients.

| Request | Clients | Time p50 | Time max | Health worst | Daemon CPU, all requests |
|---|---|---|---|---|---|
| Cold | 1 | 101 / 112 ms | 101 / 112 ms | 86 / 98 ms | 136 / 130 ms |
| Warm, 10 times | 1 | 1.6 / 1.9 ms | 2.2 / 2.5 ms | 1.2 / 2.0 ms | 20 / 23 ms |
| Ten older pages | 1 | 1.6 / 2.0 ms | 2.4 / 2.7 ms | 0.7 / 1.7 ms | 18 / 27 ms |
| Right after an append, 5 times | 1 | 78 / 71 ms | 90 / 72 ms | 71 / 65 ms | 569 / 509 ms |
| When the append's event arrives, 5 times | 1 | 79 / 72 ms | 86 / 75 ms | 72 / 65 ms | 562 / 486 ms |
| Cold | 2 | 155 / 164 ms | 155 / 164 ms | 146 / 154 ms | 227 / 215 ms |
| Warm, 10 times | 2 | 4.1 / 3.9 ms | 7.2 / 7.3 ms | 5.2 / 5.3 ms | 59 / 82 ms |
| Ten older pages | 2 | 4.0 / 2.9 ms | 6.9 / 5.6 ms | 5.2 / 4.3 ms | 45 / 36 ms |
| Right after an append, 5 times | 2 | 134 / 130 ms | 147 / 178 ms | 138 / 170 ms | 871 / 926 ms |
| When the append's event arrives, 5 times | 2 | 123 / 130 ms | 169 / 149 ms | 160 / 145 ms | 918 / 944 ms |

Peak RSS during these requests: 1406 / 1164 MB (a daemon without them: about 95 MB). Every append makes the next request
parse the whole file again, on the event loop, and two clients at once parse it twice.

### First messages of a new session

The search for the session it was forked from, in a project folder with 20 unrelated transcripts of 50 MB:

| Project folder holds | Health worst | Health blocked in total | Daemon CPU | Peak RSS |
|---|---|---|---|---|
| No other transcript | 2 / 5 ms | 0 / 0 ms | 148 / 189 ms | 97 / 97 MB |
| 20 × 50 MB, first session | 592 / 611 ms | 592 / 611 ms | 772 / 752 ms | 1356 / 1347 MB |
| 20 × 50 MB, second session | 348 / 378 ms | 348 / 378 ms | 556 / 806 ms | 1625 / 1571 MB |
| 20 × 50 MB, third session | 396 / 956 ms | 396 / 1056 ms | 577 / 779 ms | 1627 / 1314 MB |

The 20 files are read mostly in one go, so the stall grows with the folder, not with the new session.

### Events

20 threads in a turn, one event stream client. Per thread and second: one transcript line, one tool hook, one statusline
with unchanged values, one move of the spinner.

| Event | Per second | KB/s | Bytes each |
|---|---|---|---|
| `statusline` (nothing in it changed but the time) | 19.7 / 18.4 | 30.2 / 28.3 | 1575 |
| `transcript.appended` | 16.7 / 15.5 | 27.2 / 24.7 | 1665 / 1634 |
| `thread.activity` | 20.0 / 19.4 | 8.6 / 8.3 | 439 |
| **All** | **56.4 / 53.2** | **66.0 / 61.3** | 1199 / 1178 |

CPU meanwhile: daemon 4.60 / 3.94 %, the programs it starts 8.01 / 7.32 %, tmux server 0.60 / 0.66 %. The daemon writes 84 /
85 KB/s to its files. Health p99 2.1 / 86 ms, worst 10 / 133 ms (run 4 competed with other work for the cores).

## 2026-12-21: transcripts are parsed once

Against the baseline above (`89fd621`), same Mac, from source, old and new code run in turns. Each cell is run 1 / run 2.
The Mac was in use (load average 6 to 12).

`bun scripts/perf/daemon-scenarios.ts transcripts`, 50 MB per session:

| Request | Clients | Time p50, before | after | Health worst, before | after |
|---|---|---|---|---|---|
| Cold | 1 | 125 / 88 ms | 83 / 80 ms | 115 / 78 ms | 2.9 / 2.4 ms |
| Warm, 10 times | 1 | 2.1 / 2.4 ms | 0.9 / 0.6 ms | 1.6 / 1.0 ms | 0.5 / 0.3 ms |
| Ten older pages | 1 | 2.3 / 2.3 ms | 1.8 / 1.4 ms | 2.5 / 3.3 ms | 0.7 / 0.6 ms |
| Right after an append, 5 times | 1 | 73 / 87 ms | 1.1 / 1.1 ms | 76 / 121 ms | 7.3 / 1.3 ms |
| When the append's event arrives, 5 times | 1 | 82 / 69 ms | 1.1 / 0.8 ms | 124 / 75 ms | 4.7 / 2.3 ms |
| Cold | 2 | 217 / 200 ms | 71 / 60 ms | 208 / 190 ms | 4.2 / 1.1 ms |
| Warm, 10 times | 2 | 5.7 / 5.0 ms | 0.8 / 0.6 ms | 8.4 / 5.0 ms | 0.9 / 0.3 ms |
| Ten older pages | 2 | 5.7 / 4.8 ms | 2.1 / 1.6 ms | 7.4 / 5.3 ms | 2.2 / 1.0 ms |
| Right after an append, 5 times | 2 | 152 / 211 ms | 1.3 / 1.2 ms | 210 / 644 ms | 4.5 / 6.6 ms |
| When the append's event arrives, 5 times | 2 | 143 / 130 ms | 1.1 / 1.0 ms | 151 / 133 ms | 1.2 / 1.9 ms |

Five appends with their pages cost 47 to 74 ms of daemon CPU instead of 490 to 1088 ms. Peak RSS is 183 / 182 MB instead of
1070 / 1842 MB. Single stalls of 17 to 20 ms were seen in the append rows of another run.

`bun scripts/perf/daemon-scenarios.ts lineage`, 20 unrelated transcripts of 50 MB in the project folder, one run each:

| New session | Health worst, before | after | Daemon CPU, before | after | Peak RSS, before | after |
|---|---|---|---|---|---|---|
| First | 1121 ms | 9.4 ms | 874 ms | 535 ms | 1348 MB | 91 MB |
| Second | 588 ms | 15.8 ms | 728 ms | 464 ms | 1538 MB | 87 MB |
| Third | 663 ms | 4.6 ms | 799 ms | 384 ms | 1487 MB | 89 MB |

Measured with one-off scripts:

| Metric | Before | After |
|---|---|---|
| A 50 MB history copied into the projects tree: health worst | 123 / 99 ms | 16.6 / 8.3 ms |
| The same: peak RSS | 430 / 429 MB | 190 / 208 MB |
| The same: `transcript.appended` events for its 15 050 messages | 31 | 191 |
| One transcript image, before any page was read, p50 of 10 | 11.6 / 12.1 ms | 0.5 / 0.4 ms |
| Find in a terminal's history, one line wrapped over 10 000 rows | 198 / 193 ms | 3.1 / 3.2 ms |
| Find, a log of 50 000 lines | 14.7 / 13.9 ms | 6.0 / 5.3 ms |

What changed:

1. **An index instead of whole parses** (`transcripts/cache.ts`). The daemon keeps one small entry per line and the
   messages at the end of the file. After an append only the new bytes are parsed; older messages are read again from
   their place. A file that did anything but grow is parsed again in full, 512 KB per turn of the event loop, also when
   it holds a line of many megabytes.
2. **Large appends in steps** of 256 KB (`transcripts/tailer.ts`), and the 30 s rescan pauses too.
3. **The search for a session's origin** (`transcripts/create.ts`, `search.ts`) skips files that are younger than the
   session or were last written before the copied line, and searches the others as bytes, without holding the event loop.
4. **Images** are read from the place of their line, and **Find** compares every row once.

The `events` scenario is unchanged within noise (daemon CPU 4.49 / 4.36 % before, 3.85 / 3.77 % after): its costs are elsewhere.

## Periodic jobs, 2026-12-22

Before is commit `89fd621`, after is this change; `daemon-scenarios.ts` ran on both in turn, one run each, 30 s windows, load
average 4 to 6.

| Idle, 20 of each | Claude threads | Terminal threads | Child terminals | Linked worktrees |
|---|---|---|---|---|
| **Total CPU** | 5.68 → **0.68 %** | 7.23 → **0.74 %** | 9.40 → **0.74 %** | 10.15 → **1.85 %** |
| Daemon CPU | 0.82 → 0.62 % | 1.27 → 0.65 % | 1.33 → 0.69 % | 1.12 → 0.81 % |
| CPU of the programs it starts | 4.72 → 0.05 % | 5.76 → 0.07 % | 7.92 → 0.04 % | 8.89 → 1.02 % |
| Programs started per minute | 198 → 10 | 1034 → 10 | 1018 → 10 | 438 → 14 |
| Daemon instructions (M/s) | 28.6 → 16.3 | 50.5 → 15.8 | 48.1 → 18.0 | 41.1 → 22.0 |
| Wake-ups per second | 22.9 → 13.6 | 25.4 → 13.6 | 25.8 → 13.4 | 24.2 → 14.6 |
| Health p99 / worst | 1.3 / 8 → 1.1 / 6 ms | 1.2 / 9 → 1.0 / 16 ms | 1.1 / 8 → 0.9 / 8 ms | 1.4 / 8 → 1.1 / 10 ms |

The first window of the worktree scenario still holds one `git status` per worktree; after it they stop.

20 threads in a turn: events 55.6 → 39.1 per second (64 → 39 KB/s), statuslines 19.3 → 2.7 per second, file writes 96 → 14
KB/s, total CPU 15.3 → 10.1 %. The scenario's spinner counts new tokens every second, so `thread.activity` stays at 20 per
second there; without new tokens it is not sent.

How long a client waits for a change (`kill -9`, `kill-window`, a command typed in a tab, `kill-server`; six times each, the server
four times; mean / longest):

| | Before | After |
|---|---|---|
| claude ended → `exited` | 0.83 / 1.68 s | 0.87 / 1.67 s |
| window killed by hand → `exited` | 0.87 / 1.68 s | 0.89 / 1.66 s |
| job in a terminal → title | 1.71 / 2.91 s | 1.71 / 2.94 s |
| `cd` in a terminal → title | 1.38 / 2.68 s | 1.39 / 2.68 s |
| server listens → `ports` | 1.39 / 2.67 s | 1.39 / 2.68 s |
| tmux server killed → `recovery` | 0.95 / 1.33 s | 0.97 / 1.39 s |

What changed:

1. **Processes and ports from the kernel** (`system/processes.ts`). `ps -A` costs 36 ms of CPU and `lsof` 18 ms; the same process
   table from `sysctl` 0.2 ms, one process's sockets a few microseconds. `ps` and `lsof` remain for other systems, a hardened
   runtime without the JIT, processes of other users, and `CCX_NATIVE_PS=0`.
2. **One tmux listing for every job** (`tmux/feed.ts`), kept while the children of the tmux server are the same processes, 11 s at
   most. The watchdog checks that the server's process and socket are still there without starting tmux.
3. **Git only after a change** (`git/head.ts`, `git/watch.ts`). HEAD and refs are read as files. `git status` is skipped while a file
   system watch reported nothing and index, commit, config and excludes are the same, five minutes at most; not on other volumes
   than the home folder's and not with submodules. File times alone cannot prove a worktree unchanged and are not used for that.
4. **Less said twice.** A statusline that only repeats the last one is held for ten seconds at most, the working indicator is
   published when it says more than that a second passed, and the list of all threads is read again only after a write.

Two things to know when changing this: reading the command line of a program whose memory is swapped out waits for the disk (a
listing of a thousand of them stalled the daemon for half a second until it was split into steps of 3 ms), and a chain of
promises that are already resolved never lets a request in (`letOthersRun`).

Left alone: agent rows are never pruned and all of them travel in the snapshot, because both apps look up the subagent of an old
tool call by its id and list finished ones; timers do not slow down without clients, as an idle pass now costs next to nothing.

## Hooks, redraws and start-up, 2026-12-27

Before is commit `c4b0e96`, after is this change, both as the binary `ccxd`, in turns; load average 5 to 20.

**Hooks were the largest cost.** With 8 of 40 threads working (`daemon-scenarios.ts mixed --threads 40`: per thread and second
two tool hooks, four batches of the reply, three statuslines) the daemon takes 3 to 7 % of a core, depending on how fast macOS
runs it. The processes for the same traffic, 72 a second at about 8 ms of CPU, come to about 60 % (calculated).
Now 25 %: 48 hooks a second at 2.6 ms and 24 statuslines at 5.3 ms, 2.2 of them for the `/bin/sh` that Claude Code starts a
statusline with. The numbers and what else was tried: packages/hooks/README.md, "Latency".

| `process-cost.ts --runs 80` | Before | After |
|---|---|---|
| Hook, as Claude Code 2.1.152 or newer runs it: wall p50 / CPU | 11.2 / 7.8 ms | 3.2 / 2.6 ms |
| Hook, older claudes, through `/bin/sh -c`: wall p50 / CPU | 11.2 / 7.8 ms | 7.0 / 5.3 ms |
| `ccxd version`: wall p50 / CPU | 29.8 / 28.8 ms | 10.9 / 9.9 ms |
| `ccxd mcp` until its tools are listed, once per session: wall p50 / CPU | 44.0 / 54.0 ms | 19.1 / 26.3 ms |
| Footprint of an idle `ccxd mcp` | 21.6 MB | 19.2 MB |
| Daemon started until `GET /v1/state` answers, 20 threads | 128 to 137 ms | 116 to 120 ms |

| `daemon-scenarios.ts pty` | Before | After |
|---|---|---|
| A typed key until its echo, p50 | 0.24 ms | 0.24 ms |
| A step of the wheel: frames | 2.0 | 1.0 |
| A step of the wheel until all of it is there, p50, 40 / 120 per second | 4.5 / 4.4 ms | 2.4 / 2.3 ms |
| … until its first byte is there | 1.1 / 1.0 ms | 2.4 / 2.3 ms |
| `cat` of 32 MiB until the prompt is back (`daemon-perf.ts`) | 0.73 / 0.75 s | 0.75 / 0.72 s |

| `daemon-scenarios.ts mixed --threads 40`, before and after in turns, twice | Before | After |
|---|---|---|
| Daemon instructions (M/s) | 103 / 100 | 87 / 87 |
| Daemon wake-ups per second | 67 / 69 | 53 / 55 |
| Hook answered, p50 | 0.55 / 0.29 ms | 0.23 / 0.21 ms |

The slowest answers (p99 of hooks 0.6 to 2.7 ms, of health 0.6 to 2.1 ms) and the daemon's CPU in percent (2.3 to 7.3) vary more
between two runs of the same binary than between the two. After five minutes of this the daemon holds 85 MB. Idle with 40 threads is unchanged: 0.4 to 1.1 % in total, 10 programs a minute.

What changed:

1. **One perl process per hook and statusline** instead of a shell, curl, mktemp and cat (`packages/hooks/bin/ccx-relay`), and
   no shell around a hook where claude is new enough (`args` in `launch-settings.json`).
2. **A redraw is one frame** (`pty/pacing.ts`). macOS hands over 1024 bytes of a terminal per read; the first went out at once and
   the rest 4 ms later, so clients drew each step of the wheel twice, the second time with the cursor hidden and shown again.
3. **Bytecode in the binary** (`scripts/build-daemon-binary.sh`): nothing is parsed at start. The binary grows by 6 MB.
4. **Requests of hooks** look nothing up for the wall between agents, and a body of known length is read without a stream (10
   instead of 38 µs).

Tried and dropped: loading the MCP server before the rest of the CLI (0.3 MB less per session); a cache in front of the store
(a thread is read in 4 µs).

Left: 9 MB of each session's MCP server are the MCP SDK and its schemas. Claude Code can also send hooks over HTTP itself, which
would save the processes altogether; that needs a check with the real claude (SessionStart, headers from the environment, a
daemon that is down).
