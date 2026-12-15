import Foundation
import Testing
@testable import Ccx

/// A daemon for the final QA round: a large project removal answers 202 + a job; Move / Take over can fail the
/// process check (`writers_unknown`).
private final class JobClient: DaemonClient, @unchecked Sendable {
    let label = "Jobs"
    let inner = MockDaemonClient(options: .init(script: .none))
    let lock = NSLock()
    var jobs: [Job] = []
    var adoptError: DaemonClientError?
    var check: AdoptCheckResponse?

    func fetchState() async throws -> StateSnapshot { try await inner.fetchState() }
    func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { PromptResponse(delivery: .submitted, ok: true) }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws { if let adoptError { throw adoptError } }
    func adoptCheck(threadId: String) async throws -> AdoptCheckResponse {
        guard let check else { throw DaemonClientError.unsupported }
        return check
    }
    func takeoverThread(threadId: String, processes: [ProcessIdentity]) async throws { if let adoptError { throw adoptError } }
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }

    func deleteProject(projectId: String, force: Bool) async throws -> ProjectDeleteAnswer {
        .job(QAFinal.job("running", done: 1, updated: 1, project: projectId))
    }
    func job(id: String) async throws -> Job {
        lock.withLock { jobs.count > 1 ? jobs.removeFirst() : jobs[0] }
    }
}

enum QAFinal {
    static func job(_ state: String, done: Int, updated: Int, project: String = "p", result: [String: Any]? = nil,
                    error: [String: Any]? = nil) -> Job {
        var j: [String: Any] = ["id": "job_1", "kind": "project.delete", "state": state, "projectId": project, "createdAt": 1,
                                "updatedAt": updated, "progress": ["done": done, "total": 10]]
        if let result { j["result"] = result }
        if let error { j["error"] = error }
        return try! JSONDecoder().decode(Job.self, from: JSONSerialization.data(withJSONObject: j))
    }
}

@Suite("Final QA round")
@MainActor
struct QAFinalTests {
    /// QA P1: removing a 195-thread workspace answered nothing. 202 → progress → the receipt.
    @Test func largeProjectRemovalFollowsTheJobToItsReceipt() async throws {
        let client = JobClient()
        let store = AppStore(client: client, autoReconnect: false)
        store.apply(.snapshot(try await client.fetchState()))
        let pid = try #require(store.state.projects.first?.id)
        client.jobs = [QAFinal.job("running", done: 6, updated: 2, project: pid),
                       QAFinal.job("succeeded", done: 10, updated: 3, project: pid,
                                   result: ["projectId": pid, "repoPath": "/r", "keptPaths": ["/wt/kept"], "threads": []])]
        store.jobPollInterval = .milliseconds(5)
        let outcome = await store.deleteProject(pid, force: true)
        guard case .deleted(let receipt) = outcome else { Issue.record("\(outcome)"); return }
        #expect(receipt.keptPaths == ["/wt/kept"])
        #expect(store.state.project(pid) == nil)
        #expect(store.projectJobs[pid] == nil)
    }

    @Test func failedRemovalSaysWhatStaysRemoved() async throws {
        let client = JobClient()
        let store = AppStore(client: client, autoReconnect: false)
        store.apply(.snapshot(try await client.fetchState()))
        let pid = try #require(store.state.projects.first?.id)
        client.jobs = [QAFinal.job("failed", done: 4, updated: 2, project: pid,
                                   error: ["code": "unavailable", "message": "the daemon restarted"])]
        store.jobPollInterval = .milliseconds(5)
        let outcome = await store.deleteProject(pid, force: true)
        guard case .failed(let why) = outcome else { Issue.record("\(outcome)"); return }
        #expect(why.contains("stays removed"))
    }

    /// QA P0: a failed process check is never "no writers": the card offers only Check Again.
    @Test func writersUnknownRefusalAndRecheck() async {
        let client = JobClient()
        client.adoptError = .http(status: 409, code: "writers_unknown", message: "ccx could not check which claude processes run in /x")
        let store = AppStore(client: client, autoReconnect: false)
        let r = await store.adopt("thr_1")
        #expect(r?.writersUnknown == true)
        client.check = try! JSONDecoder().decode(AdoptCheckResponse.self, from: Data(#"{"cwd":"/x","ok":true,"needsConfirmation":false,"writers":[]}"#.utf8))
        #expect(await store.adoptRecheck("thr_1") == nil)
        let t = await store.takeover("thr_1", confirmed: try! JSONDecoder().decode(OpenElsewhere.self, from: Data(#"{"pid":5,"pids":[5],"sessionId":"s","duplicate":false,"since":1}"#.utf8)))
        #expect(t?.writersUnknown == true)
    }

    @Test func pendingInputIsSaidInTheList() throws {
        let json = #"{"id":"t","projectId":"p","title":"x","kind":"task","status":"needs_input","tmuxWindow":"t","pinned":false,"sessionIds":[],"createdAt":1,"updatedAt":2,"pendingInput":{"kind":"terminal","text":"Bash: pnpm db:migrate","since":1}}"#
        let t = try JSONDecoder().decode(CcxThread.self, from: Data(json.utf8))
        #expect(ThreadSections.wants(t, permission: nil) == "in the terminal: Bash: pnpm db:migrate")
        #expect(t.terminalQuestion(hasPermission: false)?.sentence == "Claude is asking in the terminal: Bash: pnpm db:migrate")
    }

    @Test func outOfTerminalsShowsTheDaemonSentence() {
        let e = DaemonClientError.http(status: 503, code: "unavailable",
                                       message: "the Mac has no free terminal left (tmux: fork failed): too many shells are open")
        #expect(HumanError.describe(e).sentence.contains("no free terminal"))
    }
}
