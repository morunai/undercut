import Observation
import XCTest
@testable import Ccx

/// Views re-render for what they read (`ObservedState`): one thread's events must not reach another thread's views.
@MainActor
final class ObservedStateTests: XCTestCase {
    private final class Flag: @unchecked Sendable { var hit = false }

    /// Whether `change` reports to somebody who ran `read`.
    private func reports(_ read: () -> Void, _ change: () -> Void) -> Bool {
        let flag = Flag()
        withObservationTracking(read) { flag.hit = true }
        change()
        return flag.hit
    }

    private func store() -> MacStore {
        let store = MacStore(api: FakeAPI())
        var json = Fixtures.stateJSON(projects: [Fixtures.projectJSON(), Fixtures.projectJSON(id: "prj_2", name: "other")],
                                      threads: [Fixtures.threadJSON(id: "a"), Fixtures.threadJSON(id: "b"), Fixtures.threadJSON(id: "c", project: "prj_2")])
        json["terminals"] = []
        store.load(try! WireCompat.decodeSnapshot(Fixtures.data(json)))
        return store
    }

    private func statusline(_ id: String, five: Double? = nil, at: Int = 1) -> DaemonEvent {
        var json: [String: Any] = ["threadId": id, "contextPct": 10.0, "updatedAt": at, "raw": [:]]
        json["limit5hPct"] = five
        return .statusline(Fixtures.decode(Statusline.self, json))
    }

    private func agent(_ id: String, thread: String, status: String = "running") -> DaemonEvent {
        .agentUpserted(Fixtures.decode(Agent.self, ["id": id, "threadId": thread, "sessionId": "s", "kind": "subagent", "label": id,
                                                    "startedAt": 1, "status": status]))
    }

    func testAThreadsViewsHearOnlyOfThatThread() {
        let s = store()
        func check(_ name: String, own: DaemonEvent, other: DaemonEvent, read: () -> Void) {
            XCTAssertFalse(reports(read) { s.apply(other) }, "\(name): another thread's event")
            XCTAssertTrue(reports(read) { s.apply(own) }, "\(name): its own event")
        }
        check("status", own: .threadStatus(threadId: "a", status: .working), other: .threadStatus(threadId: "b", status: .working)) { _ = s.thread("a") }
        check("upsert", own: .threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "a", title: "New"))),
              other: .threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "b", title: "New")))) { _ = s.thread("a") }
        check("activity", own: .threadActivity(threadId: "a", activity: Fixtures.activity("a")),
              other: .threadActivity(threadId: "b", activity: Fixtures.activity("b"))) { _ = s.indicator(for: s.thread("a")!, now: .now) }
        let pullRequest = Fixtures.decode(PullRequest.self, Fixtures.pullRequestJSON())
        check("pull requests", own: .threadPullRequests(threadId: "a", pullRequests: [pullRequest]),
              other: .threadPullRequests(threadId: "b", pullRequests: [pullRequest])) { _ = s.state.pullRequests("a") }
        check("statusline", own: statusline("a"), other: statusline("b")) { _ = s.state.statusline("a") }
        check("agents", own: agent("x", thread: "a"), other: agent("y", thread: "b")) { _ = s.runningAgents(threadId: "a") }
        check("project", own: .threadStatus(threadId: "b", status: .idle), other: .threadStatus(threadId: "c", status: .idle)) {
            _ = s.state.threads(inProject: "prj_1")
        }
        let read = { _ = s.thread("a"); _ = s.indicator(for: s.state.current.thread("a")!, now: .now); _ = s.state.pendingPermission(forThread: "a") }
        XCTAssertFalse(reports(read) {
            s.apply(.transcriptAppended(threadId: "a", agentId: nil, messages: [], sessionId: "s"))
        }, "messages are the chat's own (its feed)")
    }

    func testWholePartsHearOfEveryThread() {
        let s = store()
        XCTAssertTrue(reports({ _ = s.state.threads }) { s.apply(.threadStatus(threadId: "b", status: .working)) })
        XCTAssertTrue(reports({ _ = s.state.activities }) { s.apply(.threadActivity(threadId: "b", activity: Fixtures.activity("b"))) })
        XCTAssertFalse(reports({ _ = s.state.lanes }) { s.apply(.threadStatus(threadId: "b", status: .idle)) })
        XCTAssertTrue(reports({ _ = s.state.lanes; _ = s.thread("a") }) { s.load(FakeAPI().snapshot) }, "a snapshot reports everything")
    }

    /// A thread read before it exists is reported when it arrives, and one that goes away when it goes.
    func testArrivalAndRemovalAreReported() {
        let s = store()
        XCTAssertTrue(reports({ XCTAssertNil(s.thread("new")) }) { s.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "new")))) })
        XCTAssertTrue(reports({ XCTAssertNotNil(s.thread("new")) }) { s.apply(.threadRemoved(id: "new")) })
        XCTAssertTrue(reports({ XCTAssertNil(s.thread("new")) }) { s.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "new")))) })
        XCTAssertTrue(reports({ _ = s.thread("a") }) { s.apply(.projectRemoved(id: "prj_1")) })
        XCTAssertNil(s.thread("a"))
    }

    /// The header shows the account's limits from all threads: told of a changed figure, not of every repeated sample.
    func testLimitsAreReportedWhenTheirFiguresChange() {
        let s = store()
        s.apply(statusline("b", five: 12, at: 1))
        let read = { _ = s.state.accountLimits(now: .now) }
        XCTAssertFalse(reports(read) { s.apply(self.statusline("b", five: 12, at: 2)) })
        XCTAssertFalse(reports(read) { s.apply(self.statusline("c", at: 3)) })
        XCTAssertTrue(reports(read) { s.apply(self.statusline("c", five: 13, at: 4)) })
        XCTAssertEqual(s.state.accountLimits(now: .now).fiveHour?.pct, 13)
    }

    func testLiveAgentsFollowTheirEvents() {
        let s = store()
        XCTAssertTrue(s.runningAgents(threadId: "a").isEmpty)
        s.apply(agent("x", thread: "a"))
        s.apply(agent("y", thread: "b"))
        XCTAssertEqual(s.runningAgents(threadId: "a").map(\.id), ["x"])
        s.apply(agent("x", thread: "a", status: "done"))
        XCTAssertTrue(s.runningAgents(threadId: "a").isEmpty)
        s.apply(.threadRemoved(id: "b"))
        XCTAssertTrue(s.runningAgents(threadId: "b").isEmpty)
    }

    /// The tab bar (marks, group colors) and the menu bar (how many wait) read their own parts of the sidebar: what a
    /// working thread does now changes the sidebar, not them.
    func testTabMarksAndTheWaitingCountDoNotHearOfEveryToolCall() {
        let s = store()
        s.apply(.threadStatus(threadId: "a", status: .working))
        s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", verb: "Ideating")))
        XCTAssertEqual(s.marks, s.sidebar.marks)
        let parts = { _ = s.marks; _ = s.threadColors; _ = s.waitingInput }
        let brewing = { s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", verb: "Brewing"))) }
        XCTAssertTrue(reports({ _ = s.sidebar }, brewing), "the sidebar row shows the verb")
        XCTAssertFalse(reports(parts) {
            s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", verb: "Pondering")))
        })
        XCTAssertTrue(reports(parts) { s.apply(.threadStatus(threadId: "a", status: .needsInput)) })
        XCTAssertEqual(s.waitingInput, 1)
        XCTAssertEqual(s.waitingInput, s.sidebar.counts.input)
        XCTAssertEqual(s.marks, s.sidebar.marks)
        XCTAssertEqual(s.threadColors, s.sidebar.threadColors)
    }

    /// The working line's clock and token count move every second; the sidebar shows neither.
    func testActivityTicksDoNotRebuildTheSidebar() {
        let s = store()
        s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", elapsed: 1, tokens: 10)))
        let builds = s.sidebarBuilds
        s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", elapsed: 2, tokens: 20)))
        XCTAssertEqual(s.sidebarBuilds, builds)
        XCTAssertEqual(s.state.activity("a")?.tokens, 20)
        s.apply(.threadActivity(threadId: "a", activity: Fixtures.activity("a", verb: "Brewing", elapsed: 3)))
        XCTAssertEqual(s.sidebarBuilds, builds + 1)
        XCTAssertEqual(s.sidebar.projects.first { $0.id == "prj_1" }?.ungrouped.flatMap(\.rows).first { $0.id == "a" }?.live?.verb, "Brewing")
        s.apply(.threadActivity(threadId: "a", activity: nil))
        XCTAssertEqual(s.sidebarBuilds, builds + 2)
    }
}
