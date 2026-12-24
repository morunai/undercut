import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// Costs of the paths every event goes through, on synthetic data. Off by default (they print numbers, they do not
/// judge them); run them optimised, as docs/perf/clients.md says:
///
///     TEST_RUNNER_CCX_PERF=1 xcodebuild test -scheme Ccx -configuration Release ENABLE_TESTABILITY=YES \
///         -only-testing:CcxMacTests/PerformanceTests
@MainActor
final class PerformanceTests: XCTestCase {
    override func setUp() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CCX_PERF"] == "1", "set TEST_RUNNER_CCX_PERF=1")
    }

    // MARK: Data

    /// A conversation as Claude Code writes it: prompts, thinking, tool calls with results, Markdown replies.
    nonisolated static func messages(_ range: Range<Int>, prefix: String = "m", session: String = "s") -> [TranscriptMessage] {
        let list: [[String: Any]] = range.map { i in
            var m: [String: Any] = ["uuid": "\(prefix)-\(i)-5a0e3c1e-7f2b-4c55-9d1e", "sessionId": session, "ts": 1_000_000 + i * 1_000]
            switch i % 10 {
            case 0: m["kind"] = "user"; m["text"] = "Now fix case \(i), then run the tests."
            case 1: m["kind"] = "thinking"; m["text"] = "The cart keeps the old total."
            case 2, 4, 6:
                m["kind"] = "tool_use"; m["name"] = "Read"; m["toolUseId"] = "\(prefix)-tool-\(i)"
                m["input"] = ["file_path": "/src/cart/Total\(i).tsx"]
            case 3, 5, 7:
                m["kind"] = "tool_result"; m["toolUseId"] = "\(prefix)-tool-\(i - 1)"
                m["content"] = String(repeating: "const total = items.reduce((a, b) => a + b.price, 0)\n", count: 8)
            default:
                m["kind"] = "assistant_text"
                m["text"] = "**Done with \(i).** The total now follows `items`:\n\n- `Total.tsx` reads the cart\n- the test covers an empty cart\n\nNext is the *checkout* step."
            }
            return m
        }
        return try! JSONDecoder().decode([TranscriptMessage].self, from: Fixtures.data(list))
    }

    nonisolated static func markdown(bytes: Int) -> String {
        var out = "", n = 0
        while out.utf8.count < bytes {
            n += 1
            out += """
            ## Step \(n)

            The **cart** keeps its total in `useCart()`; see [the docs](https://example.com/cart/\(n)) for *why* it does.
            It re-computes on every change and never on a read.

            - `Total.tsx` reads the cart
            - the test covers an **empty** cart
              and one with a discount

            ```ts
            const total = items.reduce((sum, item) => sum + item.price * item.count, 0)
            ```

            | File | Change |
            |---|---:|
            | `Total.tsx` | +12 |
            | `cart.ts` | -3 |


            """
        }
        return String(out.prefix(bytes))
    }

    private func statusline(_ id: String, _ i: Int) -> DaemonEvent {
        .statusline(Fixtures.decode(Statusline.self, ["threadId": id, "contextPct": Double(i % 100), "updatedAt": i, "raw": ["n": i],
                                                      "limit5hPct": 12.0, "limit5hResetsAt": 9_000_000_000_000]))
    }

    /// `threads` threads in one project, `agents` old agents spread over them.
    static func state(threads: Int, agents: Int) -> StateSnapshot {
        var json = Fixtures.stateJSON(threads: (0..<threads).map { i in
            Fixtures.threadJSON(id: "thr_\(i)", title: "Thread \(i)", status: i % 5 == 0 ? "working" : "idle",
                                extra: i % 7 == 3 ? ["parentThreadId": "thr_\(i - 1)", "updatedAt": i] : ["updatedAt": i])
        })
        json["agents"] = (0..<agents).map { i -> [String: Any] in
            ["id": "agent-\(i)", "threadId": "thr_\(i % max(threads, 1))", "sessionId": "s", "kind": "subagent", "label": "Check \(i)",
             "startedAt": i, "endedAt": i + 1, "status": i % 50 == 0 ? "running" : "done", "agentId": "a\(i)"]
        }
        return try! WireCompat.decodeSnapshot(Fixtures.data(json))
    }

    // MARK: Measuring

    /// CPU time of this thread for one run of `body`: median and worst of `n` runs (the machine is shared; wall time is not
    /// comparable).
    @discardableResult
    private func measureCPU(_ name: String, n: Int, warmup: Int = 3, _ body: (Int) -> Void) -> Double {
        var times: [Double] = []
        for i in 0..<(n + warmup) {
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            body(i)
            let ms = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6
            if i >= warmup { times.append(ms) }
        }
        times.sort()
        report(name, String(format: "median %.3f ms, p95 %.3f ms", times[times.count / 2], times[min(times.count - 1, times.count * 95 / 100)]))
        return times[times.count / 2]
    }

    private func report(_ name: String, _ value: String) { print("PERF \(name): \(value)") }

    private func rss() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        _ = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return Double(info.phys_footprint) / 1_048_576
    }

    private struct Selected: View {
        @Environment(AppModel.self) private var model
        var body: some View { if let tab = model.selectedTab { TabContent(tab: tab) } }
    }

    /// The window's detail side (tab bar, header, chat, agents panel) in a window that is never shown.
    @MainActor private final class Stage {
        let model: AppModel
        let window: NSWindow
        let host: NSView

        init(snapshot: StateSnapshot, transcript: [TranscriptMessage] = [], sidebar: Bool = false, defaults: UserDefaults) async {
            let api = FakeAPI()
            api.snapshot = snapshot
            api.transcriptPages = [nil: TranscriptPage(agentID: nil, messages: transcript, nextCursor: nil, sessionID: "s", threadID: "thr_0")]
            let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
            let model = AppModel(config: config, api: api, defaults: defaults)
            model.store.load(snapshot)
            model.open(.thread("thr_0"))
            model.showChat(model.store.thread("thr_0")!)
            model.toggleAgentsPanel()
            await model.store.loadTranscript(threadId: "thr_0", agentId: nil)
            let root = HStack(spacing: 0) {
                if sidebar { SidebarView().frame(width: 280) }
                VStack(spacing: 0) {
                    TabBarView()
                    Selected()
                }
                InspectorView().frame(width: 260)
            }
            .environment(model).environment(TerminalSettings(defaults: defaults))
            .frame(width: 1200, height: 800)
            host = NSHostingView(rootView: root)
            window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 800), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            self.model = model
            for _ in 0..<20 { settle(); try? await Task.sleep(for: .milliseconds(20)) }
        }

        /// Everything SwiftUI does for the changes so far.
        func settle() {
            RunLoop.main.run(until: Date())
            host.layoutSubtreeIfNeeded()
            CATransaction.flush()
        }
    }

    // MARK: Benchmarks

    func testUnrelatedEventWithALongChatOpen() async {
        for held in [200, 10_000] {
            let stage = await Stage(snapshot: Self.state(threads: 40, agents: 400), transcript: Self.messages(0..<held), defaults: scratchDefaults())
            let store = stage.model.store
            measureCPU("idle turn, chat of \(held)", n: 60) { _ in stage.settle() }
            measureCPU("statusline of another thread, chat of \(held)", n: 60) { i in
                store.apply(batch: [.daemon(self.statusline("thr_9", i))])
                stage.settle()
            }
            measureCPU("activity of another thread, chat of \(held)", n: 60) { i in
                store.apply(batch: [.daemon(.threadActivity(threadId: "thr_10", activity: Fixtures.activity("thr_10", elapsed: i, tokens: i * 40)))])
                stage.settle()
            }
            let others = Self.messages(0..<1_000, prefix: "other")
            measureCPU("message of another thread, chat of \(held)", n: 60) { i in
                store.apply(batch: [.daemon(.transcriptAppended(threadId: "thr_11", agentId: nil, messages: [others[i]], sessionId: "s"))])
                stage.settle()
            }
            let own = Self.messages(held..<(held + 200))
            measureCPU("message of the open chat of \(held)", n: 100) { i in
                store.apply(batch: [.daemon(.transcriptAppended(threadId: "thr_0", agentId: nil, messages: [own[i]], sessionId: "s"))])
                stage.settle()
            }
            stage.window.close()
        }
    }

    /// `opened`: every thread's chat was opened once (its messages are kept); else nobody looks at them.
    func testAppendedMessages() async {
        for (threads, each, opened) in [(20, 500, false), (20, 10_000, false), (20, 500, true), (20, 5_000, true)] {
            let store = MacStore(api: FakeAPI())
            store.load(Self.state(threads: threads, agents: 0))
            if opened { for t in 0..<threads { await store.loadTranscript(threadId: "thr_\(t)", agentId: nil) } }
            let batches = (0..<threads).map { t in
                stride(from: 0, to: each, by: 5).map { Self.messages($0..<min($0 + 5, each), prefix: "t\(t)") }
            }
            let before = rss()
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            for b in 0..<batches[0].count {
                store.apply(batch: (0..<threads).map { .daemon(.transcriptAppended(threadId: "thr_\($0)", agentId: nil, messages: batches[$0][b], sessionId: "s")) })
            }
            let ms = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6
            report("append \(each) messages to each of \(threads) \(opened ? "opened" : "unopened") threads", String(format: "%.0f ms, +%.0f MB", ms, rss() - before))
        }
    }

    func testSidebarBuild() {
        for (threads, agents) in [(20, 100), (100, 2_000)] {
            let state = DaemonState(snapshot: Self.state(threads: threads, agents: agents))
            measureCPU("sidebar of \(threads) threads, \(agents) agents", n: 60) { _ in
                _ = SidebarModel.build(state: state, groups: [])
            }
        }
        let store = MacStore(api: FakeAPI())
        store.load(Self.state(threads: 100, agents: 2_000))
        measureCPU("activity tick, 100 threads", n: 100) { i in
            store.apply(batch: [.daemon(.threadActivity(threadId: "thr_10", activity: Fixtures.activity("thr_10", elapsed: i, startedAt: 5, tokens: i * 40)))])
        }
    }

    /// Writes the window as PNGs into $CCX_PERF_SNAPSHOT, to compare two builds pixel by pixel.
    func testDrawTheWindow() async throws {
        guard let folder = ProcessInfo.processInfo.environment["CCX_PERF_SNAPSHOT"] else { throw XCTSkip("set TEST_RUNNER_CCX_PERF_SNAPSHOT") }
        var transcript = Self.messages(0..<150)
        transcript += try JSONDecoder().decode([TranscriptMessage].self, from: Fixtures.data([
            ["kind": "user", "uuid": "q", "sessionId": "s", "ts": 200_000_000, "text": "Summarise it."],
            ["kind": "assistant_text", "uuid": "a", "sessionId": "s", "ts": 200_001_000, "text": Self.markdown(bytes: 900) + "\n\n> Kept your cart.\n> Retry later.\n\n1. one\n2. two\n\n---\nDự án xong."],
        ]))
        let stage = await Stage(snapshot: Self.state(threads: 30, agents: 100), transcript: transcript, sidebar: true, defaults: scratchDefaults())
        let store = stage.model.store
        store.apply(batch: [.daemon(.threadStatus(threadId: "thr_0", status: .idle)), .daemon(statusline("thr_0", 42)), .daemon(statusline("thr_3", 9)),
                            .daemon(.threadActivity(threadId: "thr_0", activity: Fixtures.activity("thr_0", state: "done", verb: "Brewed", elapsed: 36)))])
        func draw(_ name: String) async throws {
            for _ in 0..<20 { stage.settle(); try await Task.sleep(for: .milliseconds(20)) }
            let rep = try XCTUnwrap(stage.host.bitmapImageRepForCachingDisplay(in: stage.host.bounds))
            stage.host.cacheDisplay(in: stage.host.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appending(path: "\(name).png"))
        }
        try await draw("end")
        // More messages while the reader is at the end, then the reader at the top of what is shown.
        for m in Self.messages(300..<330, prefix: "late") {
            store.apply(batch: [.daemon(.transcriptAppended(threadId: "thr_0", agentId: nil, messages: [m], sessionId: "s"))])
            stage.settle()
        }
        try await draw("followed")
        stage.window.close()
    }

    /// Going back and forth between two chats that are loaded. CCX_PERF_PAGES: a folder of transcript pages to use instead.
    func testSwitchChats() async throws {
        var chats = [("synthetic", Self.messages(0..<200) + Self.messages(200..<210).filter { $0.kind != .user })]
        if let folder = ProcessInfo.processInfo.environment["CCX_PERF_PAGES"] {
            for file in try FileManager.default.contentsOfDirectory(atPath: folder).sorted() where file.hasSuffix(".json") {
                let data = try Data(contentsOf: URL(fileURLWithPath: folder).appending(path: file))
                chats.append((file, try JSONDecoder().decode(TranscriptPage.self, from: data).messages))
            }
        }
        for (name, transcript) in chats {
            let stage = await Stage(snapshot: Self.state(threads: 10, agents: 0), transcript: transcript, defaults: scratchDefaults())
            let model = stage.model
            model.open(.thread("thr_1"))
            model.showChat(try XCTUnwrap(model.store.thread("thr_1")))
            await model.store.loadTranscript(threadId: "thr_1", agentId: nil)
            // On screen as far as AppKit goes, out of sight: rows are drawn too.
            stage.window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
            stage.window.orderBack(nil)
            for _ in 0..<20 { stage.settle(); try await Task.sleep(for: .milliseconds(20)) }
            measureCPU("switch, \(name)", n: 12) { i in
                model.open(.thread("thr_\(i % 2)"))
                stage.settle()
                stage.settle()
            }
            // Left alone, it gets the rest of its page a few rows at a time: what that takes, and the longest turn of it.
            var turns: [Double] = []
            for _ in 0..<120 {
                let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                try await Task.sleep(for: .milliseconds(5))
                stage.settle()
                turns.append(Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6)
            }
            report("filling, \(name)", String(format: "%.0f ms, longest turn %.1f ms", turns.reduce(0, +), turns.max() ?? 0))
            stage.window.close()
        }
    }

    /// The whole window over 100 threads (the first screenful is laid out), a short chat open.
    func testWindowOf100Threads() async {
        let stage = await Stage(snapshot: Self.state(threads: 100, agents: 2_000), transcript: Self.messages(0..<200), sidebar: true, defaults: scratchDefaults())
        let store = stage.model.store
        measureCPU("window: idle turn", n: 60) { _ in stage.settle() }
        measureCPU("window: statusline of another thread", n: 60) { i in
            store.apply(batch: [.daemon(self.statusline("thr_9", i))])
            stage.settle()
        }
        measureCPU("window: activity tick of a working thread", n: 60) { i in
            store.apply(batch: [.daemon(.threadActivity(threadId: "thr_95", activity: Fixtures.activity("thr_95", elapsed: i, startedAt: 5, tokens: i * 40)))])
            stage.settle()
        }
        measureCPU("window: a thread starts or ends a turn", n: 60) { i in
            store.apply(batch: [.daemon(.threadStatus(threadId: "thr_96", status: i.isMultiple(of: 2) ? .working : .idle))])
            stage.settle()
        }
        let repeats = Int(ProcessInfo.processInfo.environment["CCX_PERF_REPEAT"] ?? "") ?? 1
        let calls = Self.messages(0..<(700 * repeats), prefix: "calls").filter { $0.kind == .toolUse }
        measureCPU("window: a tool call of another working thread", n: 60 * repeats) { i in
            store.apply(batch: [.daemon(.transcriptAppended(threadId: "thr_95", agentId: nil, messages: [calls[i]], sessionId: "s"))])
            stage.settle()
        }
        measureCPU("window: 20 threads report at once", n: 60) { i in
            store.apply(batch: (0..<20).flatMap { t -> [MacEvent] in
                let id = "thr_\(t * 5)"
                return [.daemon(self.statusline(id, i)), .daemon(.threadActivity(threadId: id, activity: Fixtures.activity(id, elapsed: i, startedAt: 5, tokens: i * 40)))]
            })
            stage.settle()
        }
        stage.window.close()
    }

    /// The thread on screen while Claude works in it: what each kind of event costs.
    func testOwnEvents() async {
        let repeats = Int(ProcessInfo.processInfo.environment["CCX_PERF_REPEAT"] ?? "") ?? 1
        let stage = await Stage(snapshot: Self.state(threads: 40, agents: 400), transcript: Self.messages(0..<200), defaults: scratchDefaults())
        let store = stage.model.store
        measureCPU("own statusline, same figures", n: 60 * repeats) { i in
            store.apply(batch: [.daemon(.statusline(Fixtures.decode(Statusline.self, ["threadId": "thr_0", "contextPct": 42.0, "updatedAt": i, "raw": ["n": i],
                                                                                     "limit5hPct": 12.0, "limit5hResetsAt": 9_000_000_000_000])))])
            stage.settle()
        }
        measureCPU("own activity tick", n: 60 * repeats) { i in
            store.apply(batch: [.daemon(.threadActivity(threadId: "thr_0", activity: Fixtures.activity("thr_0", elapsed: i, startedAt: 5, tokens: i * 40)))])
            stage.settle()
        }
        let own = Self.messages(200..<(200 + 110 * repeats))
        for (name, kinds) in [("tool calls and results", [TranscriptMessageKind.toolUse, .toolResult]), ("replies", [.assistantText])] {
            let list = own.filter { kinds.contains($0.kind) }
            measureCPU("own message: \(name)", n: list.count - 3) { i in
                store.apply(batch: [.daemon(.transcriptAppended(threadId: "thr_0", agentId: nil, messages: [list[i]], sessionId: "s"))])
                stage.settle()
            }
        }
        stage.window.close()
    }

    func testDecodeThroughput() throws {
        func json(_ list: [TranscriptMessage]) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(list)) }
        let small = Fixtures.event("transcript.appended", payload: ["threadId": "thr_1", "sessionId": "s", "messages": try json(Self.messages(0..<5))])
        let big = Fixtures.event("transcript.appended", payload: ["threadId": "thr_1", "sessionId": "s", "messages": try json(Self.messages(0..<500))])
        var long = try json(Self.messages(8..<9)) as! [[String: Any]]
        long[0]["text"] = Self.markdown(bytes: 32_768)
        let reply = Fixtures.event("transcript.appended", payload: ["threadId": "thr_1", "sessionId": "s", "messages": long])
        let status = Fixtures.event("statusline", payload: ["statusline": ["threadId": "thr_1", "contextPct": 42.5, "updatedAt": 1,
            "raw": ["model": ["id": "x", "display_name": "X"], "cost": ["total_cost_usd": 1.25, "total_duration_ms": 12_345], "cwd": "/src/shop"]]])
        let thread = Fixtures.event("thread.updated", payload: ["thread": Fixtures.threadJSON()])
        for (name, data, n) in [("5 messages", small, 400), ("500 messages", big, 30), ("a 32K reply", reply, 200), ("statusline", status, 1_000), ("thread", thread, 1_000)] {
            XCTAssertNotNil(WireCompat.decodeMacEvent(data))
            let ms = measureCPU("decode \(name) (\(data.count / 1024) KB)", n: n) { _ in _ = WireCompat.decodeMacEvent(data) }
            report("decode \(name) throughput", String(format: "%.0f MB/s", Double(data.count) / 1_048_576 / (ms / 1000)))
        }
        let snapshot = try JSONSerialization.data(withJSONObject: {
            var s = Fixtures.stateJSON(threads: (0..<100).map { Fixtures.threadJSON(id: "thr_\($0)") })
            s["agents"] = (0..<2_000).map { ["id": "agent-\($0)", "threadId": "thr_1", "sessionId": "s", "kind": "subagent", "label": "Check", "startedAt": 1, "status": "done"] as [String: Any] }
            return s
        }())
        measureCPU("decode snapshot (\(snapshot.count / 1024) KB)", n: 20) { _ in _ = try? WireCompat.decodeSnapshot(snapshot) }
    }

    func testMarkdown() {
        let reply = Self.markdown(bytes: 32_768)
        measureCPU("parse a 32K reply", n: 30) { _ in _ = MarkdownParser.parse(reply) }
        let table = "| File | Change | Note | A | B | C |\n|---|---|---|---|---|---|\n" + (0..<200).map { "| Total\($0) | +12 | reads the cart | one | two | `three` |" }.joined(separator: "\n")
        measureCPU("parse a table of 200 rows", n: 30) { _ in _ = MarkdownParser.parse(table) }
        let items = ChatItem.items(from: Self.messages(2..<8))
        measureCPU("titles of an activity group, 1000 times", n: 30) { _ in
            for _ in 0..<1_000 { _ = ChatItem.activityTitle(Array(items.prefix(1))) }
        }
        _ = MarkdownCache.blocks(for: reply)
        measureCPU("look a 32K reply up, 1000 times", n: 30) { _ in for _ in 0..<1_000 { _ = MarkdownCache.blocks(for: reply) } }
    }
}
