# Mac and iPhone app performance

Measured 2026-12-22 on an Apple M4 Pro, macOS 26.4.1, optimised builds. Reproduce with (in `apps/macos`):

```sh
TEST_RUNNER_CCX_PERF=1 xcodebuild test -project CcxMac.xcodeproj -scheme Ccx -configuration Release \
  ENABLE_TESTABILITY=YES SWIFT_ACTIVE_COMPILATION_CONDITIONS=DEBUG -only-testing:CcxMacTests/PerformanceTests
```

(`DEBUG` only selects the test host that opens no window.) The iPhone's, in `apps/ios`, is the same command with
`Ccx.xcodeproj`, `-only-testing:CcxTests/PerformanceTests` and a simulator as `-destination`.

The benchmarks run on synthetic data and print CPU time of the main thread: median of 30 to 100 runs, including everything
SwiftUI does for the change (the views are hosted in a window that is never shown). The machine was shared with other work;
medians of repeated runs differ by up to a factor of two when it is busy, so read the orders of magnitude.

## Mac

| Metric | Before | After |
|---|---|---|
| CPU with 10 working threads and a chat on screen, no events | **25–38 %** | **0.5–0.8 %** |
| Statusline of another thread, chat of 200 messages open | 10.3 ms | 0.07 ms |
| … chat of 10 000 messages open | **29.1 ms** | **0.08 ms** |
| Activity tick of another thread, chat of 10 000 | 28.3 ms | 0.07 ms |
| Message of another thread, chat of 10 000 | 28.1 ms | 0.06 ms |
| Message of the open chat, chat of 200 | 15.7 ms | 2.6 ms |
| … chat of 10 000 | 36.8 ms | 2.6 ms |
| Window with 100 threads: statusline of another thread | 9.9 ms | 0.07 ms |
| … a tool call of another working thread | 14.7 ms | 4.9 ms |
| … a thread starts or ends a turn | 17.7 ms | 6.6 ms |
| The open thread's own statusline / activity tick | 11.1 / 11.8 ms | 0.7 / 2.4 ms |
| 10 000 messages into each of 20 threads nobody opened | **37.0 s** | **0.25 s** |
| 5 000 messages into each of 20 threads whose chat was opened | 8.2 s | 0.26 s |
| Decode 500 messages (144 KB) | 5.3 ms | 2.3 ms |
| Decode a 32K reply | 0.34 ms | 0.11 ms |
| Decode a snapshot (100 threads, 2 000 agents) | 8.0 ms | 5.8 ms |
| Parse the Markdown of a 32K reply | 10.3 ms, main thread | 8.8 ms, off the main thread |
| Parse a table of 200 rows | 6.2 ms | 2.4 ms |
| Sidebar model of 100 threads, 2 000 agents | 0.20 ms | 0.21 ms (not changed) |

## iPhone (simulator)

| Metric | Before | After |
|---|---|---|
| List of 100 threads: statusline of a thread | 4.3 ms | 0.03 ms |
| … activity tick of a thread below the screen | 3.0 ms | 0.01 ms |
| … a thread's status changes | 6.1 ms | 5.3 ms |
| Home, all of 200 threads: statusline / activity tick of a thread | – | 0.02 / 0.01 ms |
| … a thread's status changes (its row moves to another section) | – | 10 ms |
| Home narrowed to a project of 100 threads: a status changes | – | 9–14 ms |
| Open chat: statusline / activity of another thread | 0.62 / 0.57 ms | 0.02 / 0.02 ms |
| Sections of 100 threads | 0.26 ms | 0.25 ms (built once per batch, not per event) |

## What was wasteful, and what changed

1. **Animations computed in the app.** The ring around every working dot and the spinner ran as SwiftUI animations: the app
   woke for each frame as long as Claude worked, also with nothing to show. They are Core Animation loops now
   (`LayerAnimations.swift`), drawn by the window server. Clocks tick at whole seconds (`Clock.swift`), so all of them
   change in one update: forty one-second clocks with phases of their own took 9 % of a core, together 0.6 %.
2. **One observed state.** Any event of any thread re-rendered every view that read anything of the daemon state.
   `ObservedState` reports changes per part and per thread; a view hears only of what it read.
3. **The chat regrouped its whole transcript in its body**, for every such event, and never let go of rows it had shown. The
   Mac now uses the iPhone's incremental `TranscriptFeed`, one per opened chat. A chat followed at its end keeps the rows the
   reader asked for plus at most 20. Its container no longer re-renders for a message: that handed every selectable text
   a new environment.
4. **Every transcript of every thread was kept, with a linear search per message.** Only opened chats are kept: 24 at most, a
   hidden one up to 2 000 messages. They still take messages while hidden, so going back to a tab shows it up to date.
5. **Events were parsed twice, written out and parsed again.** An event is decoded once; the JSON path that maps values this
   app does not know runs only when that fails. `JSONAny` tries a string first, and tool inputs are read directly instead
   of through an encoder for each title.
6. **Long replies were parsed in the view body.** They are parsed on the way in, before the message is published, so the chat
   never shows a reply without its layout. Text without any markup skips the parser.

## Checked and left alone

- **Cheaper Markdown cache keys.** A lookup by the text itself takes 0.07 µs for a 32K reply.
- **Splitting a very large Markdown table.** Its columns are as wide as their widest cell; parts would not line up.
- **An incremental sidebar model.** Building it takes 0.2 ms for 100 threads. What a sidebar change costs is SwiftUI's lazy
  stack; the app's own code is about 2 % of it.
- **The iPhone's spinner and shimmer.** They run only in the open chat of a working thread; not measured on a device.
- **The state is fetched and also sent as the stream's first event** on every connection. One decode per reconnect (6 ms, off the
  main thread); dropping either needs a fallback for older daemons.
