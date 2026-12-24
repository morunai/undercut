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
        XCTAssertEqual(Fixtures.thread(Fixtures.threadJSON(extra: ["icon": ["kind": "auth", "setBy": "team"]])).icon?.setBy, .claude)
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
        // An activity state this app does not know shows as done, not as an undecodable event.
        guard case .threadActivity(_, let unknown) = WireCompat.decodeEvent(
            Fixtures.event("thread.activity", payload: ["threadId": "thr_1", "activity": activity.merging(["state": "napping"]) { $1 }], threadId: "thr_1")) else {
            return XCTFail()
        }
        XCTAssertEqual(unknown?.state, .done)
        XCTAssertEqual(unknown?.verb, "Ideating")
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
                               ["threadId": "b", "state": "unknown-state", "verb": "Napped", "text": "x", "updatedAt": 1]]
        let snap = try WireCompat.decodeSnapshot(Fixtures.data(state))
        XCTAssertEqual(snap.threads.map(\.kind), [.terminal, .task])
        XCTAssertEqual(snap.activities?.map(\.state), [.done, .done])
        var reduced = DaemonState()
        reduced.load(snap)
        XCTAssertEqual(reduced.activities["a"]?.verb, "Brewed")
    }

    func testUnknownEventTypeIsIgnored() {
        XCTAssertNil(WireCompat.decodeEvent(Fixtures.event("something.new", payload: [:])))
        XCTAssertNil(WireCompat.decodeEvent(Data("not json".utf8)))
    }

    /// Every event decoded at once gives exactly what the path through JSON objects gives (that one normalizes unknown
    /// values), whether it needed normalizing or not.
    func testEventsDecodedAtOnceMatchTheNormalizedPath() throws {
        let thread = Fixtures.threadJSON(extra: ["activeSessionId": "s", "ports": [3000], "openElsewhere": ["pid": 5, "pids": [5], "sessionId": "s",
                                                                                                           "duplicate": false, "since": 1]])
        let agent: [String: Any] = ["id": "ag", "threadId": "thr_1", "sessionId": "s", "kind": "subagent", "label": "Check", "startedAt": 1, "status": "running"]
        let lane: [String: Any] = ["id": "ln", "projectId": "prj_1", "repoName": "app", "repoPath": "/tmp/app", "worktreePath": "/tmp/app-x",
                                   "branch": "x", "head": "abc", "createdAt": 1, "updatedAt": 1, "isDetached": false]
        let permission: [String: Any] = ["id": "prm", "threadId": "thr_1", "toolName": "Bash", "toolInput": ["command": "ls", "timeout": 1.5, "deep": ["a": [1, true, NSNull()]]],
                                         "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2]
        let status: [String: Any] = ["threadId": "thr_1", "contextPct": 42.5, "costUsd": 0.1, "limit5hPct": 7, "updatedAt": 1,
                                     "raw": ["model": ["id": "x"], "cost": ["total_cost_usd": 0.1, "lines": 12], "exceeds": false, "none": NSNull()]]
        let messages = try JSONSerialization.jsonObject(with: JSONEncoder().encode(PerformanceTests.messages(0..<30)))
        let group: [String: Any] = ["id": "g", "projectId": "prj_1", "name": "Auth", "color": "blue", "order": 0, "collapsed": false, "createdAt": 1, "updatedAt": 1]
        var state = Fixtures.stateJSON(threads: [thread, Fixtures.threadJSON(id: "b", kind: "terminal")])
        state["agents"] = [agent]
        state["statuslines"] = [status]
        state["permissions"] = [permission]
        state["groups"] = [group]
        state["activities"] = [["threadId": "thr_1", "state": "working", "verb": "Ideating", "text": "x", "updatedAt": 1]]
        var newer = state
        newer["threads"] = [Fixtures.threadJSON(status: "pondering", kind: "robot"), Fixtures.threadJSON(id: "b", extra: ["openElsewhere": true])]
        newer["groups"] = [group.merging(["color": "ultraviolet"]) { $1 }]
        newer["activities"] = [["threadId": "thr_1", "state": "napping", "verb": "Napped", "text": "x", "updatedAt": 1]]
        state["pullRequests"] = [["threadId": "thr_1", "pullRequests": [Fixtures.pullRequestJSON()]]]
        newer["pullRequests"] = [["threadId": "thr_1", "pullRequests": [Fixtures.pullRequestJSON(state: "queued")]]]
        newer["projects"] = [Fixtures.projectJSON().merging(["kind": "galaxy"]) { $1 }]
        let activity: [String: Any] = ["threadId": "thr_1", "state": "working", "verb": "Ideating", "text": "✶ Ideating…", "updatedAt": 1, "elapsedSec": 3]
        // Only values the generated decoders map themselves: this one is decoded at once.
        var unknowns = state
        unknowns["threads"] = [Fixtures.threadJSON(extra: ["icon": ["kind": "auth", "setBy": "team"]])]
        unknowns["activities"] = [activity.merging(["state": "napping"]) { $1 }]
        unknowns["projects"] = [Fixtures.projectJSON().merging(["kind": "galaxy"]) { $1 }]
        XCTAssertNoThrow(try JSONDecoder().decode(StateSnapshot.self, from: Fixtures.data(unknowns)))
        let events: [(String, [String: Any])] = [
            ("snapshot", ["state": state]), ("snapshot", ["state": newer]), ("snapshot", ["state": unknowns]),
            ("project.created", ["project": Fixtures.projectJSON()]), ("project.deleted", ["projectId": "prj_1"]),
            ("thread.created", ["thread": thread]), ("thread.updated", ["thread": Fixtures.threadJSON(status: "pondering", kind: "robot")]),
            ("thread.updated", ["thread": Fixtures.threadJSON(extra: ["openElsewhere": NSNull(), "somethingNew": [1, 2]])]),
            ("thread.deleted", ["threadId": "thr_1"]), ("thread.status", ["threadId": "thr_1", "status": "working", "previousStatus": "idle"]),
            ("thread.status", ["threadId": "thr_1", "status": "pondering"]),
            ("thread.activity", ["threadId": "thr_1", "activity": activity]), ("thread.activity", ["threadId": "thr_1", "activity": NSNull()]),
            ("thread.activity", ["threadId": "thr_1", "activity": ["state": "napping"]]), ("thread.activity", ["threadId": "thr_1"]),
            ("thread.activity", ["threadId": "thr_1", "activity": activity.merging(["state": "napping"]) { $1 }]),
            ("thread.pullRequests", ["threadId": "thr_1", "pullRequests": [Fixtures.pullRequestJSON(), Fixtures.pullRequestJSON(3, state: "queued")]]),
            ("thread.pullRequests", ["threadId": "thr_1", "pullRequests": []]),
            ("agent.started", ["agent": agent]), ("agent.ended", ["agent": agent.merging(["status": "vanished"]) { $1 }]),
            ("statusline", ["statusline": status]), ("lane.updated", ["lane": lane]), ("lane.removed", ["laneId": "ln"]),
            ("lane.conflict", ["lane": lane, "threadIds": ["a", "b"]]),
            ("permission.requested", ["permission": permission]),
            ("transcript.appended", ["threadId": "thr_1", "sessionId": "s", "messages": messages]),
            ("transcript.appended", ["threadId": "thr_1", "agentId": "ag", "messages": [["kind": "assistant_text", "uuid": "u", "sessionId": "", "ts": 1,
                                                                                          "text": "tab\t \"q\" \u{1F600} \u{2028} Dự án \\ /"]]]),
            ("transcript.appended", ["threadId": "thr_1", "messages": [["kind": "hologram", "uuid": "u", "sessionId": "s", "ts": 1]]]),
            ("group.created", ["group": group]), ("group.updated", ["group": group.merging(["color": "ultraviolet"]) { $1 }]),
            ("group.deleted", ["groupId": "g", "projectId": "prj_1"]), ("device.revoked", ["deviceId": "dev"]),
            ("recovery", ["recovery": ["at": 1]]), ("something.new", ["x": 1]), ("terminal.deleted", ["terminalId": "t"]), ("terminal.created", [:]),
        ]
        /// Every field by name, dictionaries by key (their order is random).
        func text(_ value: Any) -> String {
            if let json = value as? JSONAny { return "\(text(json.jsonValue))" }
            if let json = value as? JSONValue { return json.prettyPrinted }
            let mirror = Mirror(reflecting: value)
            guard !mirror.children.isEmpty else { return "\(value)" }
            if mirror.displayStyle == .dictionary, let pairs = value as? [String: Any] {
                return "{" + pairs.sorted { $0.key < $1.key }.map { "\($0.key): \(text($0.value))" }.joined(separator: ", ") + "}"
            }
            return "(" + mirror.children.map { "\($0.label ?? ""): \(text($0.value))" }.joined(separator: ", ") + ")"
        }
        var decoded = 0
        for (type, payload) in events {
            let data = Fixtures.event(type, payload: payload, threadId: "thr_1")
            let direct = WireCompat.decodeMacEvent(data)
            if direct != nil { decoded += 1 }
            XCTAssertEqual(text(direct as Any), text(WireCompat.decodeMacEventNormalized(data) as Any), type)
            XCTAssertEqual(text(WireCompat.decodeEvent(data) as Any), text(WireCompat.decodeEventNormalized(data) as Any), type)
        }
        XCTAssertGreaterThanOrEqual(decoded, 24)
        XCTAssertTrue(text(WireCompat.decodeMacEvent(Fixtures.event("permission.requested", payload: ["permission": permission])) as Any).contains("1.5"), "compares values, not types")
        for s in [state, newer, unknowns] {
            XCTAssertEqual(text(try WireCompat.decodeSnapshot(Fixtures.data(s))), text(try WireCompat.decodeSnapshotNormalized(Fixtures.data(s))))
        }
        // Text cut in the middle of an emoji (the daemon's length limit): both paths agree on it too.
        let cut = Data(#"{"type":"transcript.appended","seq":1,"ts":1,"payload":{"threadId":"t","messages":[{"kind":"user","uuid":"u","sessionId":"s","ts":1,"text":"a\ud83d"}]}}"#.utf8)
        XCTAssertEqual(WireCompat.decodeMacEvent(cut) == nil, WireCompat.decodeMacEventNormalized(cut) == nil)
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
