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

    static func pullRequestJSON(_ number: Int = 12, state: String = "open", checks: String? = "passed") -> [String: Any] {
        var pr: [String: Any] = ["number": number, "title": "Add login", "url": "https://github.com/acme/shop/pull/\(number)",
                                 "state": state, "repository": "acme/shop", "branch": "feature/login"]
        pr["checks"] = checks
        return pr
    }

    static func project(_ json: [String: Any] = projectJSON()) -> Project {
        try! JSONDecoder().decode(Project.self, from: data(json))
    }

    static func position(live: Bool, offset: Int = 0, history: Int = 1000, pane: Int = 40) -> ScrollPosition {
        ScrollPosition(historySize: history, live: live, offset: offset, paneHeight: pane, threadID: "thr_1", topLine: history - offset)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ json: [String: Any]) -> T {
        try! JSONDecoder().decode(T.self, from: data(json))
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
    /// Recorded requests. Locked: async callers (find-in-history jumps) record from other threads.
    var calls: [String] {
        get { lock.withLock { storedCalls } }
        set { lock.withLock { storedCalls = newValue } }
    }
    private var storedCalls: [String] = []
    private let lock = NSLock()
    var error: (any Error)?
    var createdThread = Fixtures.thread(Fixtures.threadJSON(id: "thr_new", title: "New"))
    var eventsToSend: [DaemonEvent] = []
    var macEventsToSend: [MacEvent] = []

    private func record(_ s: String) throws {
        lock.withLock { storedCalls.append(s) }
        if let error { throw error }
    }

    /// Health that takes this long to answer (a stalled service).
    var healthDelay: Duration?
    func health() async throws -> HealthInfo {
        try record("health")
        if let healthDelay { try? await Task.sleep(for: healthDelay) }
        return healthResult
    }
    /// A slow line.
    var stateDelay: Duration?
    func fetchState() async throws -> StateSnapshot {
        try record("state")
        if let stateDelay { try await Task.sleep(for: stateDelay) }
        return snapshot
    }
    /// A stream the test feeds, instead of `eventsToSend`.
    var liveEvents: AsyncStream<MacEvent>?
    /// Every stream stays open and says nothing, as over a connection the network dropped.
    var silent = false
    func renewConnections() { try? record("renew") }
    func events() async -> AsyncStream<MacEvent> {
        if let liveEvents { return liveEvents }
        if silent { return AsyncStream { $0.onTermination = { _ in } } }
        let events = eventsToSend.map { MacEvent.daemon($0) } + macEventsToSend
        return AsyncStream { c in
            for e in events { c.yield(e) }
            c.finish()
        }
    }
    /// Answers of the next calls, before it works (the folder's macOS prompt is still open).
    var createProjectErrors: [any Error] = []
    func createProject(path: String, name: String?) async throws -> Project {
        try record("createProject \(path)")
        if !createProjectErrors.isEmpty { throw createProjectErrors.removeFirst() }
        return Fixtures.project()
    }
    func renameProject(id: String, name: String) async throws { try record("renameProject \(id) \(name)") }
    var deleteProjectResult: DeleteProjectResponse?
    /// A 202 answer instead of the receipt.
    var deleteProjectJob: Job?
    func deleteProject(id: String, force: Bool) async throws -> ProjectDeleteAnswer {
        try record("deleteProject \(id) force=\(force)")
        if let deleteProjectJob { return .job(deleteProjectJob) }
        return .done(deleteProjectResult)
    }
    /// What `GET /v1/jobs/:id` answers, in order (the last one repeats).
    var jobAnswers: [Job] = []
    func job(id: String) async throws -> Job {
        try record("job \(id)")
        let next = lock.withLock { jobAnswers.count > 1 ? jobAnswers.removeFirst() : jobAnswers.first }
        guard let next else { throw DaemonClientError.http(status: 404, code: "not_found", message: nil) }
        return next
    }
    var projectPreview: ProjectDeletePreview?
    func projectDeletePreview(id: String) async throws -> ProjectDeletePreview {
        try record("projectPreview \(id)")
        guard let projectPreview else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return projectPreview
    }
    var threadPreview: ThreadDeletePreview?
    func threadDeletePreview(id: String, choices: DeleteRequestChoices) async throws -> ThreadDeletePreview {
        try record("threadPreview \(id)" + choices.items.map { " \($0.name)=\($0.value ?? "")" }.joined())
        guard let threadPreview else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return threadPreview
    }
    var historyResult: HistorySearchResponse?
    var historyError: (any Error)?
    func searchHistory(threadId: String, query: HistoryQuery) async throws -> HistorySearchResponse {
        try record("history \(threadId) q=\(query.text) regex=\(query.regex) case=\(query.caseSensitive)")
        if let historyError { throw historyError }
        guard let historyResult else { throw DaemonClientError.http(status: 409, code: nil, message: nil) }
        return historyResult
    }
    var scrollResult = Fixtures.position(live: true)
    func scroll(threadId: String, to target: ScrollTarget) async throws -> ScrollPosition {
        try record("scroll \(threadId) \(target)")
        return scrollResult
    }
    func scrollPosition(threadId: String) async throws -> ScrollPosition { try record("scrollPosition \(threadId)"); return scrollResult }
    func sizeControl(threadId: String) async throws -> SizeControlResponse {
        try record("sizeControl \(threadId)")
        return SizeControlResponse(clients: [], controller: nil, threadID: threadId)
    }
    func takeSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse {
        try record("takeSizeControl \(threadId) \(clientId)")
        return SizeControlResponse(clients: [], controller: nil, threadID: threadId)
    }
    var offer: PairingOffer?
    func createPairingOffer() async throws -> PairingOffer {
        try record("pairingOffer")
        guard let offer else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return offer
    }
    func cancelPairing() async throws { try record("pairingCancel") }
    var pendingClaims: [PairingClaim] = []
    func pendingPairingClaims() async throws -> [PairingClaim] { try record("pairingPending"); return pendingClaims }
    var decision: PairingDecisionResponse?
    func decidePairing(claimId: String, approve: Bool) async throws -> PairingDecisionResponse {
        try record("pairing \(approve ? "approve" : "deny") \(claimId)")
        guard let decision else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return decision
    }
    var devices: [Device] = []
    func listDevices() async throws -> [Device] { try record("devices"); return devices }
    func revokeDevice(id: String) async throws { try record("revoke \(id)") }
    var prerequisitesResult: PrerequisitesResponse?
    func recheckPrerequisites() async throws -> PrerequisitesResponse {
        try record("prerequisites")
        guard let prerequisitesResult else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return prerequisitesResult
    }
    var outside: OutsideSessionsSettings?
    func outsideSessions() async throws -> OutsideSessionsSettings {
        try record("outsideSessions")
        guard let outside else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return outside
    }
    var claude = ClaudeLaunchSettings(offerBypass: true, skipLastChecks: false, skipPermissions: false)
    func claudeSettings() async throws -> ClaudeLaunchSettings { claude }
    var usageResults: [UsageSummary] = []
    func usage(range: String, agent: String?, refresh: Bool) async throws -> UsageSummary {
        try record("usage \(range) \(agent ?? "all")\(refresh ? " refresh" : "")")
        guard let first = usageResults.first else { throw DaemonClientError.http(status: 501, code: nil, message: nil) }
        if usageResults.count > 1 { usageResults.removeFirst() }
        return first
    }
    var limitsResult = UsageLimits(accounts: [])
    func usageLimits(refresh: Bool) async throws -> UsageLimits { try record("limits\(refresh ? " refresh" : "")"); return limitsResult }
    func setClaudeSettings(_ settings: ClaudeLaunchSettings) async throws -> ClaudeLaunchSettings {
        try record("setClaudeSettings \(settings.skipPermissions) \(settings.skipLastChecks)")
        claude = settings
        return claude
    }

    func setOutsideSessions(enabled: Bool) async throws -> OutsideSessionsSettings {
        try record("setOutsideSessions \(enabled)")
        guard let outside else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return outside
    }
    var branches: ListBranchesResponse?
    func listBranches(projectId: String, query: String?, title: String?) async throws -> ListBranchesResponse {
        try record("branches \(projectId) q=\(query ?? "")")
        guard let branches else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return branches
    }
    var moveResponse: MoveWorktreeResponse?
    func moveWorktree(threadId: String, name: String?) async throws -> MoveWorktreeResponse {
        try record("moveWorktree \(threadId)")
        guard let moveResponse else { throw DaemonClientError.http(status: 409, code: nil, message: "claude is running in it") }
        return moveResponse
    }
    func createThread(projectId: String, kind: NewThreadChoice, inWorktree path: String, agent: String?) async throws -> CcxThread {
        try record("createThread \(projectId) \(kind.rawValue) in \(path)" + (agent.map { " agent=\($0)" } ?? ""))
        return createdThread
    }
    func createWorktreeThread(projectId: String, branch: BranchPick, agent: String?) async throws -> CcxThread {
        try record("createWorktree \(projectId) \(branch)" + (agent.map { " agent=\($0)" } ?? ""))
        return createdThread
    }
    func decidePermission(id: String, threadId: String, inputDigest: String, allow: Bool, message: String?) async throws {
        try record("permission \(id) \(allow ? "allow" : "deny")" + (message.map { ": \($0)" } ?? ""))
    }
    func answerQuestion(id: String, threadId: String, inputDigest: String, answers: [String: String]) async throws {
        try record("answer \(id) " + answers.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "; "))
    }
    func createThread(projectId: String, kind: NewThreadChoice, title: String?, groupId: String?, agent: String?) async throws -> CcxThread {
        try record("createThread \(projectId) \(kind.rawValue)" + (groupId.map { " group=\($0)" } ?? "") + (agent.map { " agent=\($0)" } ?? ""))
        return createdThread
    }
    var groupResult: GroupInfo?
    func createGroup(projectId: String, name: String, color: GroupColor?) async throws -> GroupInfo {
        try record("createGroup \(projectId) \(name) \(color?.rawValue ?? "-")")
        return groupResult ?? GroupInfo(id: "grp_new", projectId: projectId, name: name, color: color ?? .violet, order: 0)
    }
    func updateGroup(id: String, patch: GroupPatch) async throws -> GroupInfo {
        try record("updateGroup \(id) name=\(patch.name ?? "-") color=\(patch.color?.rawValue ?? "-") order=\(patch.order.map(String.init) ?? "-") collapsed=\(patch.collapsed.map(String.init) ?? "-")")
        guard let groupResult else { throw DaemonClientError.http(status: 404, code: "not_found", message: "Unknown group.") }
        return groupResult
    }
    func deleteGroup(id: String) async throws { try record("deleteGroup \(id)") }
    var groupedThread: CcxThread?
    func setThreadGroup(threadId: String, groupId: String?) async throws -> CcxThread? {
        try record("setThreadGroup \(threadId) \(groupId ?? "null")")
        return groupedThread
    }
    func createHomeTerminal() async throws -> CcxThread {
        try record("createHomeTerminal")
        return createdThread
    }
    func moveTerminal(threadId: String, projectId: String?, groupId: String?) async throws -> CcxThread? {
        try record("moveTerminal \(threadId) \(projectId ?? "null")" + (groupId.map { " group=\($0)" } ?? ""))
        return groupedThread
    }
    var terminalResult: AuxTerminal?
    func createTerminal(threadId: String, cwd: String?) async throws -> AuxTerminal {
        try record("createTerminal \(threadId)")
        guard let terminalResult else { throw DaemonClientError.http(status: 409, code: "conflict", message: "unmanaged") }
        return terminalResult
    }
    func renameTerminal(id: String, title: String) async throws -> AuxTerminal {
        try record("renameTerminal \(id) \(title)")
        guard let terminalResult else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return terminalResult
    }
    func deleteTerminal(id: String) async throws { try record("deleteTerminal \(id)") }
    var changesResult: ThreadChanges?
    func threadChanges(id: String) async throws -> ThreadChanges? { try record("changes \(id)"); return changesResult }
    var folderResult: String?
    func threadFolder(id: String) async throws -> String? { try record("folder \(id)"); return folderResult }
    func updateThread(id: String, patch: ThreadPatch) async throws { try record("updateThread \(id) \(patch)") }
    func setIcon(id: String, kind: String?) async throws { try record("setIcon \(id) \(kind ?? "automatic")") }
    var moveResult: CcxThread?
    func moveThread(id: String, parentThreadId: String?) async throws -> CcxThread? {
        try record("move \(id) under \(parentThreadId ?? "top")")
        return moveResult
    }
    var deleteResult: DeleteThreadResponse?
    func deleteThread(id: String, choices: DeleteRequestChoices) async throws -> DeleteThreadResponse {
        try record("deleteThread \(id) force=\(choices.force)" + (choices.force ? "" : choices.items.map { " \($0.name)=\($0.value ?? "")" }.joined()))
        return deleteResult ?? Fixtures.decode(DeleteThreadResponse.self, ["threadId": id, "windowKilled": true,
                                                                            "worktreeRemoved": false, "branchDeleted": false])
    }
    func forkThread(id: String) async throws -> CcxThread { try record("fork \(id)"); return createdThread }
    func openThread(id: String) async throws { try record("open \(id)") }
    func trustThread(id: String) async throws { try record("trust \(id)") }
    func adoptThread(id: String, force: Bool) async throws { try record("adopt \(id) force=\(force)") }
    var adoptCheckResult: AdoptCheckResponse?
    func adoptCheck(id: String) async throws -> AdoptCheckResponse {
        try record("adoptCheck \(id)")
        guard let adoptCheckResult else { throw DaemonClientError.http(status: 404, code: nil, message: nil) }
        return adoptCheckResult
    }
    var takeoverResult: CcxThread?
    func takeoverThread(id: String, processes: [ProcessIdentity]) async throws -> CcxThread? {
        try record("takeover \(id) \(processes.map { "\($0.pid)@\($0.started)" }.joined(separator: ","))")
        return takeoverResult
    }
    /// Transcript pages by cursor (nil = newest).
    var transcriptPages: [String?: TranscriptPage] = [:]
    /// Runs while a transcript fetch is in flight (after the page is chosen, before it is returned).
    var duringTranscriptFetch: (@MainActor () -> Void)?
    /// Files of the other Mac by path.
    var files: [String: Data] = [:]
    func statFile(_ path: String) async throws -> PathStatResponse {
        try record("stat \(path)")
        guard let data = files[path] else { throw DaemonClientError.http(status: 404, code: "not_found", message: nil) }
        return PathStatResponse(kind: .file, modifiedAt: 0, path: path, size: data.count)
    }
    func fetchFile(_ path: String) async throws -> URL {
        try record("fetch \(path)")
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try (files[path] ?? Data()).write(to: file)
        return try MacFile.keep(file, name: (path as NSString).lastPathComponent)
    }
    var media: Data?
    func fetchMedia(_ ref: ChatImageRef) async throws -> Data {
        try record("media \(ref.uuid) \(ref.index) \(ref.source.rawValue)")
        guard let media else { throw DaemonClientError.http(status: 404, code: "not_found", message: nil) }
        return media
    }
    var promptResult = PromptResponse(delivery: .submitted, ok: true)
    /// The next prompt alone is refused with this.
    var promptRefusal: (any Error)?
    /// What the daemon does once a turn is stopped (the status event).
    var onInterrupt: (@MainActor () -> Void)?
    func interruptThread(id: String) async throws {
        try record("interrupt \(id)")
        await onInterrupt?()
    }
    var viewRefusal: (any Error)?
    func viewAgent(threadId: String, agentId: String?) async throws {
        try record("view \(threadId) \(agentId ?? "main")")
        if let viewRefusal { throw viewRefusal }
    }
    var models: [ClaudeModel] = []
    func listModels(threadId: String?) async throws -> [ClaudeModel] {
        if let threadId { try record("models \(threadId)") }
        return models
    }
    var agentsResult: [AgentInfo] = []
    func listAgents() async throws -> [AgentInfo] { try record("agents"); return agentsResult }
    var handoffPreviews: [HandoffPreview] = []
    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview {
        try record("handoffPreview \(threadId) \(agent)")
        let next = lock.withLock { handoffPreviews.count > 1 ? handoffPreviews.removeFirst() : handoffPreviews.first }
        guard let next else { throw DaemonClientError.http(status: 409, code: "conflict", message: "This thread has no conversation yet.") }
        return next
    }
    /// The next handoff alone is refused with this.
    var handoffRefusal: (any Error)?
    var handedOver: CcxThread?
    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread {
        try record("handoff \(threadId) \(request.to) \(request.digest) note=\(request.note ?? "-") stop=\(request.stopWork == true)")
        if let refusal = handoffRefusal {
            handoffRefusal = nil
            throw refusal
        }
        return handedOver ?? createdThread
    }
    var undoneHandoff: CcxThread?
    func undoHandoff(threadId: String) async throws -> CcxThread { try record("undoHandoff \(threadId)"); return undoneHandoff ?? createdThread }
    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse {
        try record("model \(threadId) \(request.model ?? "-") \(request.effort ?? "-")")
        return SetModelResponse(applied: true, confirm: nil)
    }
    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse {
        try record("prompt \(threadId) \(text)" + (asCommand ? " as command" : "") + (whileWorking.map { " (\($0.rawValue))" } ?? ""))
        if let refusal = promptRefusal {
            promptRefusal = nil
            throw refusal
        }
        return promptResult
    }

    func fetchTranscript(threadId: String, agentId: String?, cursor: String?, sessionId: String?) async throws -> TranscriptPage {
        try record("transcript \(cursor ?? "-")" + (sessionId.map { " of \($0)" } ?? ""))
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
