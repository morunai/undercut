import XCTest
@testable import Ccx

/// The wire shim and the best-guess shapes in PendingAPI.swift.
final class PendingAPITests: XCTestCase {
    func testTerminalKindDecodesAndIsRemembered() {
        let data = Fixtures.event("thread.created", payload: ["thread": Fixtures.threadJSON(kind: "terminal")])
        let events = WireCompat.decodeEvent(data)
        XCTAssertEqual(events.count, 2)
        guard case .core(.threadUpserted(let t)) = events[0] else { return XCTFail("expected thread upsert") }
        XCTAssertEqual(t.kind, .task, "unknown kinds decode as task for the generated type")
        guard case .extras(let id, let extras) = events[1] else { return XCTFail("expected extras") }
        XCTAssertEqual(id, "thr_1")
        XCTAssertEqual(extras.kind, "terminal")
    }

    func testUnknownStatusDoesNotDropTheThread() {
        let data = Fixtures.event("thread.updated", payload: ["thread": Fixtures.threadJSON(status: "thinking-hard")])
        guard case .core(.threadUpserted(let t)) = WireCompat.decodeEvent(data).first else { return XCTFail() }
        XCTAssertEqual(t.status, .idle)
    }

    func testProjectDeletedEvent() {
        let events = WireCompat.decodeEvent(Fixtures.event("project.deleted", payload: ["projectId": "prj_9"]))
        guard case .projectRemoved(let id) = events.first else { return XCTFail() }
        XCTAssertEqual(id, "prj_9")
        let alt = WireCompat.decodeEvent(Fixtures.event("project.removed", payload: ["project": Fixtures.projectJSON(id: "prj_8")]))
        guard case .projectRemoved(let id2) = alt.first else { return XCTFail() }
        XCTAssertEqual(id2, "prj_8")
    }

    func testThreadActivityEvent() {
        let data = Fixtures.event("thread.activity", payload: ["activity": ["startedAt": 1_000, "outputTokens": 1532, "verb": "Brewing"]],
                                  threadId: "thr_1")
        guard case .activity(let id, let a) = WireCompat.decodeEvent(data).first else { return XCTFail() }
        XCTAssertEqual(id, "thr_1")
        XCTAssertEqual(a?.startedAt, 1_000)
        XCTAssertEqual(a?.outputTokens, 1532)
        XCTAssertEqual(a?.verb, "Brewing")
        XCTAssertEqual(a?.isWorking, true)
    }

    func testActivityLenientKeys() throws {
        let a = try JSONDecoder().decode(ThreadActivity.self, from: Fixtures.data(["since": 5.0, "tokens": 12, "state": "idle", "finishedAt": 9]))
        XCTAssertEqual(a.startedAt, 5)
        XCTAssertEqual(a.endedAt, 9)
        XCTAssertEqual(a.outputTokens, 12)
        XCTAssertEqual(a.isWorking, false)
    }

    func testOpenElsewhereShapes() {
        XCTAssertNotNil(OpenElsewhere.parse(true))
        XCTAssertNil(OpenElsewhere.parse(false))
        XCTAssertNil(OpenElsewhere.parse(nil))
        XCTAssertNil(OpenElsewhere.parse(NSNull()))
        XCTAssertEqual(OpenElsewhere.parse("Warp")?.app, "Warp")
        let o = OpenElsewhere.parse(["pid": 42, "terminal": "iTerm2", "tty": "/dev/ttys003"])
        XCTAssertEqual(o?.pid, 42)
        XCTAssertEqual(o?.app, "iTerm2")
        XCTAssertEqual(o?.description, "another terminal (iTerm2, /dev/ttys003, pid 42)")
        XCTAssertNil(OpenElsewhere.parse(["open": false]))
    }

    func testThreadObjectCarriesActivityAndOpenElsewhere() {
        let t = Fixtures.threadJSON(extra: ["openElsewhere": ["pid": 7], "activity": ["startedAt": 10]])
        let events = WireCompat.decodeEvent(Fixtures.event("thread.updated", payload: ["thread": t]))
        guard case .extras(_, let x) = events.last else { return XCTFail() }
        XCTAssertEqual(x.openElsewhere?.pid, 7)
        XCTAssertEqual(x.activity?.startedAt, 10)
    }

    func testSnapshotNormalizesThreadsAndCollectsExtras() throws {
        let state = Fixtures.stateJSON(threads: [Fixtures.threadJSON(id: "a", kind: "terminal"), Fixtures.threadJSON(id: "b")])
        let snap = try WireCompat.decodeSnapshot(Fixtures.data(state))
        XCTAssertEqual(snap.state.threads.map(\.id), ["a", "b"])
        XCTAssertEqual(snap.extras["a"]?.kind, "terminal")
        XCTAssertNil(snap.extras["b"])
    }

    func testSnapshotEventYieldsCoreThenExtras() {
        let state = Fixtures.stateJSON(threads: [Fixtures.threadJSON(id: "a", kind: "terminal")])
        let events = WireCompat.decodeEvent(Fixtures.event("snapshot", payload: ["state": state]))
        guard case .core(.snapshot) = events.first, case .snapshotExtras(let x) = events.last else { return XCTFail() }
        XCTAssertEqual(x["a"]?.kind, "terminal")
    }

    func testUnknownEventTypeIsIgnored() {
        XCTAssertTrue(WireCompat.decodeEvent(Fixtures.event("something.new", payload: [:])).isEmpty)
        XCTAssertTrue(WireCompat.decodeEvent(Data("not json".utf8)).isEmpty)
    }

    func testCreateThreadBodies() throws {
        func json(_ b: CreateThreadBody) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(b)) as! [String: Any]
        }
        let term = try json(.make(projectId: "p", choice: .terminal, title: nil))
        XCTAssertEqual(term["kind"] as? String, "terminal")
        XCTAssertEqual(term["worktree"] as? Bool, false)
        let wt = try json(.make(projectId: "p", choice: .worktree, title: "x"))
        XCTAssertEqual(wt["worktree"] as? Bool, true)
        XCTAssertNil(wt["kind"])
        XCTAssertEqual(wt["title"] as? String, "x")
        let claude = try json(.make(projectId: "p", choice: .claude, title: nil))
        XCTAssertEqual(claude["worktree"] as? Bool, false)
        XCTAssertEqual(claude["projectId"] as? String, "p")
    }

    func testPendingRoutes() {
        XCTAssertEqual(PendingRoutes.deleteProject("p").method, "DELETE")
        XCTAssertEqual(PendingRoutes.deleteProject("p").path, "v1/projects/p")
        XCTAssertEqual(PendingRoutes.updateProject("p").method, "PATCH")
        XCTAssertEqual(PendingRoutes.takeover("t").path, "v1/threads/t/takeover")
    }
}
