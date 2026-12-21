import XCTest
@testable import Ccx

/// The forward-compat shim in WireCompat.swift and the December 2026 API shapes (docs/api-changes-2026-12.md).
final class WireCompatTests: XCTestCase {
    func testTerminalThreadDecodesWithClaudeRunning() {
        let t = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["claudeRunning": true]))
        XCTAssertEqual(t.kind, .terminal)
        XCTAssertEqual(t.claudeRunning, true)
    }

    func testUnknownKindAndStatusFromANewerDaemonDoNotDropTheThread() {
        guard case .threadUpserted(let t) = WireCompat.decodeEvent(
            Fixtures.event("thread.updated", payload: ["thread": Fixtures.threadJSON(status: "pondering", kind: "robot")])) else {
            return XCTFail("expected an upsert")
        }
        XCTAssertEqual(t.kind, .task)
        XCTAssertEqual(t.status, .idle)
    }

    /// An older daemon sends no icon, a newer one may know kinds or choosers this app does not.
    func testIconFromOlderAndNewerDaemons() {
        XCTAssertNil(Fixtures.thread().icon)
        let known = Fixtures.thread(Fixtures.threadJSON(extra: ["icon": ["kind": "auth", "setBy": "user"]]))
        XCTAssertEqual(known.icon?.kind, "auth")
        XCTAssertEqual(known.icon?.setBy, .user)
        XCTAssertEqual(Fixtures.thread(Fixtures.threadJSON(extra: ["icon": ["kind": "brand-new", "setBy": "claude"]])).icon?.kind, "brand-new")
        XCTAssertNil(Fixtures.thread(Fixtures.threadJSON(extra: ["icon": ["kind": "auth", "setBy": "team"]])).icon)
        XCTAssertNil(Fixtures.thread(Fixtures.threadJSON(extra: ["icon": "auth"])).icon)
    }

    func testProjectDeletedEvent() {
        guard case .projectRemoved(let id) = WireCompat.decodeEvent(Fixtures.event("project.deleted", payload: ["projectId": "prj_9"])) else {
            return XCTFail()
        }
        XCTAssertEqual(id, "prj_9")
    }

    func testThreadActivityEventAndClear() {
        let activity: [String: Any] = ["threadId": "thr_1", "state": "working", "verb": "Ideating", "glyph": "✶", "elapsedSec": 17,
                                       "startedAt": 1_000, "tokens": 1500, "tokensDirection": "down",
                                       "text": "✶ Ideating… (17s · ↓ 1.5k tokens)", "updatedAt": 18_000]
        guard case .threadActivity(let id, let a) = WireCompat.decodeEvent(
            Fixtures.event("thread.activity", payload: ["threadId": "thr_1", "activity": activity], threadId: "thr_1")) else {
            return XCTFail()
        }
        XCTAssertEqual(id, "thr_1")
        XCTAssertEqual(a?.verb, "Ideating")
        XCTAssertEqual(a?.tokens, 1500)
        guard case .threadActivity(_, let cleared) = WireCompat.decodeEvent(
            Fixtures.event("thread.activity", payload: ["threadId": "thr_1"], threadId: "thr_1")) else { return XCTFail() }
        XCTAssertNil(cleared)
        // An activity state this app does not know is treated as "cleared", not as an undecodable event.
        guard case .threadActivity(_, let unknown) = WireCompat.decodeEvent(
            Fixtures.event("thread.activity", payload: ["threadId": "thr_1", "activity": ["state": "napping"]], threadId: "thr_1")) else {
            return XCTFail()
        }
        XCTAssertNil(unknown)
    }

    func testOpenElsewhereOnThread() {
        let t = Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": [
            "pid": 84423, "pids": [84423], "sessionId": "s1", "tty": "ttys008", "app": "Warp", "duplicate": false, "since": 1,
        ]]))
        XCTAssertEqual(t.openElsewhere?.pid, 84423)
        XCTAssertEqual(t.openElsewhere?.place, "Warp (ttys008)")
        XCTAssertNil(Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": true])).openElsewhere, "non-object dropped")
    }

    func testSnapshotWithActivitiesAndUnknowns() throws {
        var state = Fixtures.stateJSON(threads: [Fixtures.threadJSON(id: "a", kind: "terminal"), Fixtures.threadJSON(id: "b", kind: "mystery")])
        state["activities"] = [["threadId": "a", "state": "done", "verb": "Brewed", "elapsedSec": 36, "text": "✻ Brewed for 36s", "updatedAt": 1],
                               ["threadId": "b", "state": "unknown-state"]]
        let snap = try WireCompat.decodeSnapshot(Fixtures.data(state))
        XCTAssertEqual(snap.threads.map(\.kind), [.terminal, .task])
        XCTAssertEqual(snap.activities?.count, 1)
        var reduced = DaemonState()
        reduced.load(snap)
        XCTAssertEqual(reduced.activities["a"]?.verb, "Brewed")
    }

    func testUnknownEventTypeIsIgnored() {
        XCTAssertNil(WireCompat.decodeEvent(Fixtures.event("something.new", payload: [:])))
        XCTAssertNil(WireCompat.decodeEvent(Data("not json".utf8)))
    }

    func testPlusMenuRequestBodies() throws {
        func json(_ choice: NewThreadChoice) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(MacDaemonClient.createRequest(projectId: "p", choice: choice, title: nil))) as! [String: Any]
        }
        XCTAssertEqual(try json(.terminal)["kind"] as? String, "terminal")
        XCTAssertNil(try json(.terminal)["worktree"] as? Bool)
        XCTAssertEqual(try json(.worktree)["worktree"] as? Bool, true)
        XCTAssertNil(try json(.claude)["kind"] as? String)
        XCTAssertEqual(try json(.claude)["projectId"] as? String, "p")
    }

    func testHealthCapabilities() throws {
        let h = try JSONDecoder().decode(HealthInfo.self, from: Fixtures.data([
            "ok": true, "version": "0.2.0", "build": "8740614", "pid": 1, "startedAt": 1, "capabilities": ["threads.terminal", "setup"],
        ]))
        XCTAssertTrue(h.supports("threads.terminal"))
        XCTAssertFalse(h.supports("threads.takeover"))
        XCTAssertEqual(h.build, "8740614")
    }
}
