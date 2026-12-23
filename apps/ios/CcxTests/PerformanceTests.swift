import SwiftUI
import Testing
import UIKit
@testable import Ccx

/// Costs of the paths every event goes through, on synthetic data. Off by default (they print numbers, they do not judge them);
/// run them optimised, as docs/perf/clients.md says:
///
///     TEST_RUNNER_CCX_PERF=1 xcodebuild test -scheme Ccx -configuration Release ENABLE_TESTABILITY=YES \
///         -only-testing:CcxTests/PerformanceTests -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
@Suite("Performance", .enabled(if: ProcessInfo.processInfo.environment["CCX_PERF"] == "1"), .serialized)
@MainActor
struct PerformanceTests {
    private func snapshot(threads: Int, agents: Int) -> StateSnapshot {
        let project: [String: Any] = ["id": "prj", "name": "shop", "repoPath": "/src/shop", "kind": "repo", "createdAt": 1, "pinned": false]
        let list: [[String: Any]] = (0..<threads).map { i in
            var t: [String: Any] = ["id": "thr_\(i)", "projectId": "prj", "title": "Thread \(i)", "kind": "task", "status": i % 5 == 0 ? "working" : "idle",
                                    "tmuxWindow": "w\(i)", "pinned": false, "sessionIds": [], "createdAt": 1_000, "updatedAt": 2_000 + i]
            if i % 7 == 3 { t["parentThreadId"] = "thr_\(i - 1)" }
            return t
        }
        let old: [[String: Any]] = (0..<agents).map { i in
            ["id": "agent-\(i)", "threadId": "thr_\(i % threads)", "sessionId": "s", "kind": "subagent", "label": "Check \(i)",
             "startedAt": i, "endedAt": i + 1, "status": i % 50 == 0 ? "running" : "done", "agentId": "a\(i)"]
        }
        return decode(["projects": [project], "threads": list, "sessions": [], "agents": old, "statuslines": [], "permissions": [], "lanes": [], "seq": 1])
    }

    private func decode<T: Decodable>(_ json: [String: Any]) -> T {
        try! JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: json))
    }

    /// CPU time of the main thread for one run of `body`, median of `n` runs.
    private func measure(_ name: String, n: Int, warmup: Int = 3, _ body: (Int) -> Void) {
        var times: [Double] = []
        for i in 0..<(n + warmup) {
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            body(i)
            if i >= warmup { times.append(Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6) }
        }
        times.sort()
        print("PERF \(name): " + String(format: "median %.3f ms, p95 %.3f ms", times[n / 2], times[min(n - 1, n * 95 / 100)]))
    }

    private func statusline(_ i: Int) -> DaemonEvent {
        .statusline(decode(["threadId": "thr_9", "contextPct": Double(i % 100), "limit5hPct": 12.0, "updatedAt": i, "raw": [:]]))
    }

    private func activity(_ thread: String, _ i: Int) -> DaemonEvent {
        .threadActivity(threadId: thread, activity: decode(["threadId": thread, "state": "working", "verb": "Ideating", "text": "x", "updatedAt": i,
                                                            "elapsedSec": i, "tokens": i * 40]))
    }

    private func message(_ i: Int, prefix: String) -> TranscriptMessage {
        i % 4 == 0
            ? Make.message(.user, uuid: "\(prefix)\(i)", session: "s", agentId: nil, ts: i * 1000, text: "Now fix case \(i).")
            : i % 4 == 1
            ? Make.message(.toolUse, uuid: "\(prefix)\(i)", session: "s", agentId: nil, ts: i * 1000, name: "Read", toolUseId: "\(prefix)t\(i)",
                           input: ["file_path": .string("/src/Total\(i).tsx")])
            : i % 4 == 2
            ? Make.message(.toolResult, uuid: "\(prefix)\(i)", session: "s", agentId: nil, ts: i * 1000, toolUseId: "\(prefix)t\(i - 1)", content: "ok",
                           isError: false)
            : Make.message(.assistantText, uuid: "\(prefix)\(i)", session: "s", agentId: nil, ts: i * 1000, text: "**Done** with `case \(i)`.\n\n- one\n- two")
    }

    private let app: AppModel = {
        var options = LaunchOptions()
        options.mockScript = "none"
        return AppModel(options: options)
    }()

    private func stage(_ view: some View) -> (UIWindow, () -> Void) {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first!
        let window = UIWindow(windowScene: scene)
        let host = UIHostingController(rootView: view)
        window.rootViewController = host
        window.isHidden = false
        return (window, {
            RunLoop.main.run(until: Date())
            host.view.layoutIfNeeded()
            CATransaction.flush()
        })
    }

    @Test func sections() {
        for threads in [20, 100, 200] {
            let state = DaemonState(snapshot: snapshot(threads: threads, agents: 0))
            measure("home sections of \(threads) threads", n: 60) { _ in _ = HomeFeed.sections(state.threads) }
            measure("sections of \(threads) threads", n: 60) { _ in _ = ThreadSections.build(threads: state.threads, groups: []) }
        }
    }

    /// Narrowed to the one project, and all threads in one list.
    @Test(arguments: [("prj", 100), (nil, 200)]) func threadList(project: String?, threads: Int) async throws {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        store.apply(.snapshot(snapshot(threads: threads, agents: 2_000)))
        var options = LaunchOptions()
        options.screen = .home
        options.projectId = project
        let (window, settle) = stage(NavigationStack { HomeView() }.environment(store).environment(Router(options: options)).environment(app))
        for _ in 0..<20 { settle(); try await Task.sleep(for: .milliseconds(20)) }
        let name = "\(project == nil ? "home" : "project") of \(threads) threads"
        measure("\(name): idle turn", n: 60) { _ in settle() }
        measure("\(name): statusline", n: 60) { i in store.apply(self.statusline(i)); settle() }
        measure("\(name): activity of a thread below the screen", n: 60) { i in store.apply(self.activity("thr_10", i)); settle() }
        measure("\(name): status change", n: 60) { i in
            store.apply(.threadStatus(threadId: "thr_9", status: i.isMultiple(of: 2) ? .working : .idle))
            settle()
        }
        window.isHidden = true
    }

    @Test func openChat() async throws {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        store.apply(.snapshot(snapshot(threads: 40, agents: 400)))
        store.feed(threadId: "thr_0", agentId: nil).merge(fetched: (0..<2_000).map { message($0, prefix: "m") })
        let (window, settle) = stage(NavigationStack { ThreadScreen(threadId: "thr_0") }.environment(store).environment(Router(options: LaunchOptions())).environment(app))
        for _ in 0..<20 { settle(); try await Task.sleep(for: .milliseconds(20)) }
        measure("open chat: idle turn", n: 60) { _ in settle() }
        measure("open chat: statusline of another thread", n: 60) { i in store.apply(self.statusline(i)); settle() }
        measure("open chat: activity of another thread", n: 60) { i in store.apply(self.activity("thr_10", i)); settle() }
        measure("open chat: its own message", n: 60) { i in
            store.apply(.transcriptAppended(threadId: "thr_0", agentId: nil, messages: [self.message(2_000 + i, prefix: "m")], sessionId: "s"))
            settle()
        }
        window.isHidden = true
    }
}
