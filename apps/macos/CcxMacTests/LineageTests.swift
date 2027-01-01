import SwiftUI
import XCTest
@testable import Ccx

/// What works under a thread, in the Info Panel: agents, workflows by phase, threads below it.
@MainActor
final class LineageTests: XCTestCase {
    private let now = Int(Date.now.timeIntervalSince1970 * 1000)

    private func agent(_ id: String, _ status: String = "running", ago: Int = 60, run: String? = nil, phase: String? = nil,
                       _ extra: [String: Any] = [:]) -> Agent {
        var json: [String: Any] = ["id": id, "threadId": "thr_1", "sessionId": "s", "kind": "subagent", "label": "Agent \(id)",
                                   "startedAt": now - ago * 1000, "status": status]
        if status != "running" { json["endedAt"] = now - ago * 1000 + 30_000 }
        if let run { json["workflow"] = ["id": run, "name": "review-changes", "phase": phase as Any?].compactMapValues { $0 } }
        return Fixtures.decode(Agent.self, json.merging(extra) { $1 })
    }

    private func thread(_ id: String, _ status: String, parent: String? = "thr_1") -> CcxThread {
        Fixtures.decode(CcxThread.self, Fixtures.threadJSON(id: id, title: "Thread \(id)", status: status,
                                                            extra: parent.map { ["parentThreadId": $0] } ?? [:]))
    }

    func testWorkComesFirstAndAWorkflowIsOneItemWithItsPhases() {
        let lineage = Lineage(threadId: "thr_1", agents: [
            agent("solo", ago: 10), agent("old", "failed", ago: 900),
            agent("c", ago: 20, run: "wf_1", phase: "Check"), agent("b2", "done", ago: 290, run: "wf_1", phase: "Build"),
            agent("b1", "done", ago: 300, run: "wf_1", phase: "Build"), agent("x", "failed", ago: 800, run: "wf_0"),
        ], threads: [thread("thr_1", "working", parent: nil), thread("kid", "working"), thread("resting", "idle"), thread("other", "working", parent: nil)])
        XCTAssertEqual(lineage.live.map(\.id), ["solo", "workflow:wf_1", "kid"])
        XCTAssertEqual(Set(lineage.previous.map(\.id)), ["old", "workflow:wf_0", "resting"])
        XCTAssertEqual(lineage.running, 3)
        XCTAssertEqual(lineage.previousFailed, 2)
        guard case .workflow(let run) = lineage.live[1], case .workflow(let old) = lineage.previous.first(where: { $0.id == "workflow:wf_0" }) else { return XCTFail() }
        XCTAssertEqual(run.name, "review-changes")
        XCTAssertEqual(run.phases.map(\.title), ["Build", "Check"], "as they began")
        XCTAssertEqual(run.phases.map { "\($0.ended)/\($0.agents.count)" }, ["2/2", "0/1"])
        XCTAssertNil(run.endedAt)
        XCTAssertEqual(old.phases.map(\.title), ["Agents"])
        XCTAssertNotNil(old.endedAt)
    }

    func testAHeldReportIsKnownUntilItIsSent() {
        var state = DaemonState()
        let asked = Fixtures.decode(AskedThread.self, ["threadId": "a", "title": "A", "state": "stopped"])
        state.apply(.threadWaits(threadId: "thr_1", asked: [asked], held: true))
        XCTAssertEqual(state.heldReports, ["thr_1"])
        XCTAssertEqual(state.snapshot.waits?.first?.held, true)
        state.apply(.threadWaits(threadId: "thr_1", asked: []))
        XCTAssertEqual(state.heldReports, [])
    }

    /// The card over a window, with everything in it. Pictures go to CCX_TEST_RENDER_DIR.
    func testTheCardIsAsHighAsWhatItSays() async throws {
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: FakeAPI(), defaults: scratchDefaults())
        let lead = Fixtures.threadJSON(status: "working", extra: ["worktreePath": "/Users/me/work/shop", "branch": "main"])
        let kids = [Fixtures.threadJSON(id: "kid", title: "Dark mode for the docs", status: "needs_input", extra: ["parentThreadId": "thr_1"])]
        model.store.load(try WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [lead] + kids))))
        model.open(.thread("thr_1"))
        model.toggleAgentsPanel()
        let host = NSHostingView(rootView: InfoCard().frame(height: 700, alignment: .top).background(Color.black).environment(model).environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 374, height: 700), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close() }
        try await picture(host, "lineage-few")
        // Rows one below the other: each makes the card higher.
        let card = NSHostingController(rootView: LineageSection(thread: model.activeThread!).environment(model))
        func height() -> CGFloat { card.sizeThatFits(in: NSSize(width: 320, height: 2000)).height }
        let one = height()
        for id in ["q1", "q2"] { model.store.apply(.agentUpserted(agent(id))) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertGreaterThan(height(), one + 50)
        for a in [agent("s", ago: 9, ["label": "Find where the login cookie is set", "doing": "Grep setCookie"]),
                  agent("b1", "done", ago: 500, run: "wf_1", phase: "Build", ["label": "build:daemon"]),
                  agent("b2", "done", ago: 490, run: "wf_1", phase: "Build", ["label": "build:mac"]),
                  agent("c1", ago: 95, run: "wf_1", phase: "Check", ["label": "check:daemon", "doing": "Run the whole daemon test suite"]),
                  agent("c2", ago: 90, run: "wf_1", phase: "Check", ["label": "check:mac", "doing": "Edit ThreadChat.swift"]),
                  agent("p1", "failed", ago: 2000), agent("p2", "done", ago: 3000)] { model.store.apply(.agentUpserted(a)) }
        let asked = Fixtures.decode(AskedThread.self, ["threadId": "kid", "title": "A", "state": "stopped"])
        try await picture(host, "lineage")
        model.store.apply(.threadWaits(threadId: "thr_1", asked: [asked], held: true))
        try await picture(host, "lineage-held")
    }

    private func picture(_ host: NSView, _ name: String) async throws {
        for _ in 0..<15 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(20))
        }
        guard let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"], let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
    }
}
