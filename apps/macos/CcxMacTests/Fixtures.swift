import Foundation
@testable import Ccx

/// Wire JSON builders for tests (the shapes the daemon sends).
enum Fixtures {
    static func threadJSON(id: String = "thr_1", project: String = "prj_1", title: String = "Fix login",
                           status: String = "idle", kind: String = "task", extra: [String: Any] = [:]) -> [String: Any] {
        var t: [String: Any] = [
            "id": id, "projectId": project, "title": title, "kind": kind, "status": status,
            "tmuxWindow": id, "pinned": false, "sessionIds": [], "createdAt": 1_000, "updatedAt": 2_000,
        ]
        for (k, v) in extra { t[k] = v }
        return t
    }

    static func projectJSON(id: String = "prj_1", name: String = "app") -> [String: Any] {
        ["id": id, "name": name, "repoPath": "/tmp/\(name)", "kind": "repo", "createdAt": 1, "pinned": false]
    }

    static func stateJSON(projects: [[String: Any]] = [projectJSON()], threads: [[String: Any]] = [threadJSON()]) -> [String: Any] {
        ["projects": projects, "threads": threads, "sessions": [], "agents": [], "statuslines": [], "permissions": [],
         "lanes": [], "seq": 1]
    }

    static func data(_ obj: Any) -> Data { try! JSONSerialization.data(withJSONObject: obj) }

    static func thread(_ json: [String: Any] = threadJSON()) -> CcxThread {
        try! WireCompat.decodeThread(json)
    }

    static func activity(_ thread: String = "thr_1", state: String = "working", verb: String = "Ideating", elapsed: Int? = 17,
                         startedAt: Int? = nil, tokens: Int? = nil, updatedAt: Int = 20_000) -> ThreadActivity {
        var a: [String: Any] = ["threadId": thread, "state": state, "verb": verb, "text": "\(verb)…", "updatedAt": updatedAt]
        if let elapsed { a["elapsedSec"] = elapsed }
        if let startedAt { a["startedAt"] = startedAt }
        if let tokens { a["tokens"] = tokens; a["tokensDirection"] = "down" }
        return try! JSONDecoder().decode(ThreadActivity.self, from: data(a))
    }

    static func project(_ json: [String: Any] = projectJSON()) -> Project {
        try! JSONDecoder().decode(Project.self, from: data(json))
    }

    static func event(_ type: String, payload: [String: Any], threadId: String? = nil) -> Data {
        var e: [String: Any] = ["type": type, "seq": 2, "ts": 3_000, "payload": payload]
        if let threadId { e["threadId"] = threadId }
        return data(e)
    }
}

/// In-memory `DaemonAPI` recording calls.
final class FakeAPI: DaemonAPI, @unchecked Sendable {
    var label: String { "fake" }
    var snapshot = try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON()))
    var calls: [String] = []
    var error: (any Error)?
    var createdThread = Fixtures.thread(Fixtures.threadJSON(id: "thr_new", title: "New"))
    var eventsToSend: [DaemonEvent] = []

    private func record(_ s: String) throws {
        calls.append(s)
        if let error { throw error }
    }

    func health() async throws -> HealthInfo { try record("health"); return healthResult }
    func fetchState() async throws -> StateSnapshot { try record("state"); return snapshot }
    func events() async -> AsyncStream<DaemonEvent> {
        let events = eventsToSend
        return AsyncStream { c in
            for e in events { c.yield(e) }
            c.finish()
        }
    }
    func createProject(path: String, name: String?) async throws -> Project { try record("createProject \(path)"); return Fixtures.project() }
    func renameProject(id: String, name: String) async throws { try record("renameProject \(id) \(name)") }
    func deleteProject(id: String, force: Bool) async throws { try record("deleteProject \(id) force=\(force)") }
    func createThread(projectId: String, kind: NewThreadChoice, title: String?) async throws -> CcxThread {
        try record("createThread \(projectId) \(kind.rawValue)")
        return createdThread
    }
    func updateThread(id: String, patch: ThreadPatch) async throws { try record("updateThread \(id) \(patch)") }
    var moveResult: CcxThread?
    func moveThread(id: String, parentThreadId: String?) async throws -> CcxThread? {
        try record("move \(id) under \(parentThreadId ?? "top")")
        return moveResult
    }
    func deleteThread(id: String, force: Bool) async throws -> DeleteThreadResponse {
        try record("deleteThread \(id) force=\(force)")
        return DeleteThreadResponse(branch: nil, branchDeleted: false, keptWorktree: nil, stopped: nil, threadID: id, windowKilled: true,
                                    worktree: nil, worktreeRemoved: false)
    }
    func forkThread(id: String) async throws -> CcxThread { try record("fork \(id)"); return createdThread }
    func openThread(id: String) async throws { try record("open \(id)") }
    func trustThread(id: String) async throws { try record("trust \(id)") }
    func adoptThread(id: String, force: Bool) async throws { try record("adopt \(id) force=\(force)") }
    var takeoverResult: CcxThread?
    func takeoverThread(id: String, processes: [ProcessIdentity]) async throws -> CcxThread? {
        try record("takeover \(id) \(processes.map { "\($0.pid)@\($0.started)" }.joined(separator: ","))")
        return takeoverResult
    }
    /// Transcript pages by cursor (nil = newest).
    var transcriptPages: [String?: TranscriptPage] = [:]
    /// Runs while a transcript fetch is in flight (after the page is chosen, before it is returned).
    var duringTranscriptFetch: (@MainActor () -> Void)?
    func fetchTranscript(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage {
        try record("transcript \(cursor ?? "-")")
        let page = transcriptPages[cursor] ?? TranscriptPage(agentID: agentId, messages: [], nextCursor: nil, sessionID: "s", threadID: threadId)
        if let hook = duringTranscriptFetch { await hook() }
        return page
    }
    func openLaneShell(laneId: String) async throws { try record("laneShell \(laneId)") }
    var healthResult = HealthInfo(version: "0.1.0")
    var folderAccessAfterRequest: [FolderAccess] = []
    func requestFolderAccess() async throws -> [FolderAccess] { try record("folderAccess"); return folderAccessAfterRequest }
    /// Set to hand out PTY requests (e.g. to a closed port, for connection lifecycle tests).
    var ptyURL: URL?
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int) -> URLRequest? { ptyURL.map { URLRequest(url: $0) } }
}

import XCTest

extension XCTestCase {
    /// A throwaway defaults suite, deleted (with its plist) when the test ends.
    func scratchDefaults() -> UserDefaults {
        let name = "ccx-tests-\(UUID().uuidString)"
        addTeardownBlock {
            UserDefaults().removePersistentDomain(forName: name)
            let plist = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/Preferences/\(name).plist")
            try? FileManager.default.removeItem(at: plist)
        }
        return UserDefaults(suiteName: name)!
    }
}
