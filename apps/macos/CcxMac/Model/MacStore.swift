import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected
    case offline(String)
}

/// Outcome of a thread delete.
enum DeleteThreadResult: Equatable, Sendable {
    case deleted
    /// The daemon refused with `branch_unmerged`: deleting anyway discards that work (the user must confirm).
    case needsForce(String)
    /// Anything else: nothing was deleted; retry the same (non-forced) request.
    case failed(String)
}

/// A command's outcome, shown as a toast: a failure (a sentence; ids and raw codes only under Details) or a short
/// confirmation.
struct Toast: Identifiable, Equatable {
    enum Kind: Equatable { case error, info }
    let id = UUID()
    var message: String
    var details: String?
    var kind: Kind = .error
    /// Kept work the user may want to see: the toast offers "Reveal in Finder".
    var revealPath: String?

    init(message: String, details: String? = nil, kind: Kind = .error, revealPath: String? = nil) {
        self.message = message
        self.details = details
        self.kind = kind
        self.revealPath = revealPath
    }
}

/// UI-side projection of daemon state (SPEC §4.6: holds nothing that matters; rebuilt from `GET /v1/state` + the event
/// stream on every launch and reconnect) plus every command the UI sends. Commands report failures as a toast and
/// return whether they succeeded; state changes arrive through events.
@MainActor
@Observable
final class MacStore {
    private(set) var state = DaemonState()
    private(set) var activity = ActivityTracker()
    private(set) var connection: ConnectionState = .connecting
    private(set) var hasLoaded = false
    /// Bumped on every successful (re)connect (terminals reconnect, transcripts reload).
    private(set) var connectionEpoch = 0
    /// Which threads and lanes exist. Its own property (only assigned when it changes) so tab pruning can observe
    /// it: observing `state` would fire on every transcript, activity or statusline event.
    private(set) var membership = Membership()

    struct Membership: Equatable {
        var threads: Set<String> = []
        var lanes: Set<String> = []
    }
    var toast: Toast?
    /// Phones waiting for "Allow" (Q1): `pairing.requested` events and `GET /v1/pairing/pending` on connect.
    private(set) var pairingClaims: [PairingClaim] = []
    /// Bumped when the devices list may have changed (approved, revoked).
    private(set) var devicesEpoch = 0
    /// The daemon's last recovery (event or snapshot), Q7.
    private(set) var recovery: RecoveryInfo?
    /// Linked git worktrees of repo projects (snapshot `worktrees`, `project.worktrees`), by project.
    private(set) var worktrees: [String: [ProjectWorktree]] = [:]
    /// Every event after it was applied, with the thread's status before it (notifications).
    @ObservationIgnored var onEvent: (@MainActor (MacEvent, _ statusBefore: ThreadStatus?) -> Void)?
    /// Called when the daemon answers 503 `unavailable` (e.g. waiting for macOS folder access), so the app can
    /// re-read health and show the folder-access step.
    @ObservationIgnored var onUnavailable: (@MainActor () -> Void)?

    @ObservationIgnored let api: any DaemonAPI
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var backoff: Task<Void, Never>?
    @ObservationIgnored private let autoReconnect: Bool
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []
    /// Cursor of the page before what `state.transcripts[key]` holds (nil: its start is held).
    private(set) var olderCursors: [TranscriptKey: String] = [:]
    @ObservationIgnored private var transcriptSessions: [TranscriptKey: String] = [:]
    @ObservationIgnored private var loadingOlder: Set<TranscriptKey> = []
    /// Bumped by every newest-page load and every session switch: an overtaken fetch is dropped.
    @ObservationIgnored private var loadGeneration: [TranscriptKey: Int] = [:]

    init(api: any DaemonAPI, autoReconnect: Bool = true) {
        self.api = api
        self.autoReconnect = autoReconnect
    }

    static func reconnectDelay(attempt: Int) -> Duration {
        .seconds(min(10, 1 << min(max(attempt - 1, 0), 4)))
    }

    /// Subscribe, snapshot, drain events; reconnect with backoff.
    func run() async {
        guard !started else { return }
        started = true
        defer { started = false }
        var attempt = 0
        while !stopped && !Task.isCancelled {
            let stream = await api.events()
            do {
                load(try await api.fetchState())
                connection = .connected
                connectionEpoch += 1
                attempt = 0
                Task { await refreshPairingClaims() }
            } catch {
                connection = .offline(error.localizedDescription)
            }
            hasLoaded = true
            for await event in stream { apply(event) }
            if case .connected = connection { connection = .offline("Lost the connection to the daemon") }
            guard autoReconnect, !stopped, !Task.isCancelled else { return }
            attempt += 1
            let delay = Self.reconnectDelay(attempt: attempt)
            let sleeper = Task<Void, Never> { try? await Task.sleep(for: delay) }
            backoff = sleeper
            await sleeper.value
            backoff = nil
            if !stopped { connection = .connecting }
        }
    }

    func stop() {
        stopped = true
        backoff?.cancel()
    }

    /// Cut a reconnect wait short.
    func retryNow() {
        backoff?.cancel()
    }

    var isConnected: Bool { connection == .connected }

    // MARK: Reducer

    func load(_ snapshot: StateSnapshot) {
        state.load(snapshot)
        if let r = snapshot.recovery, (recovery?.at ?? 0) < r.at { recovery = r }
        worktrees = Dictionary(grouping: snapshot.worktrees ?? [], by: \.projectID)
        activity.seed(threads: state.threads)
        loadedTranscripts.removeAll()
        updateMembership()
    }

    private func updateMembership() {
        let m = Membership(threads: Set(state.threads.map(\.id)), lanes: Set(state.lanes.map(\.id)))
        if m != membership { membership = m }
    }

    /// Pairing / device / recovery events here; everything else through the shared reducer.
    func apply(_ event: MacEvent, now: Date = .now) {
        switch event {
        case .daemon(let e):
            let before = Self.threadId(of: e).flatMap { state.thread($0)?.status }
            apply(e, now: now)
            onEvent?(event, before)
            return
        case .pairingRequested(let claim):
            if claim.status == .pending {
                pairingClaims.removeAll { $0.id == claim.id }
                pairingClaims.append(claim)
            }
        case .pairingResolved(let claim, _):
            pairingClaims.removeAll { $0.id == claim.id }
            devicesEpoch += 1
        case .deviceRevoked:
            devicesEpoch += 1
        case .recovery(let r):
            recovery = r
        case .projectWorktrees(let pid, let list):
            worktrees[pid] = list
        }
        onEvent?(event, nil)
    }

    private static func threadId(of e: DaemonEvent) -> String? {
        switch e {
        case .threadStatus(let id, _): id
        case .threadUpserted(let t): t.id
        case .permission(let p): p.threadID
        default: nil
        }
    }

    /// Worktrees of a project that no thread works in (made outside ccx, or left behind): "Open Terminal Here".
    func idleWorktrees(projectId: String) -> [ProjectWorktree] {
        (worktrees[projectId] ?? []).filter { $0.threadIDS.isEmpty }
    }

    func newThread(projectId: String, kind: NewThreadChoice, inWorktree path: String) async -> CcxThread? {
        do {
            let t = try await api.createThread(projectId: projectId, kind: kind, inWorktree: path)
            state.apply(.threadUpserted(t))
            return t
        } catch {
            report(error, doing: "Couldn't open a thread in that worktree")
            return nil
        }
    }

    func refreshPairingClaims() async {
        guard let claims = try? await api.pendingPairingClaims() else { return }
        pairingClaims = claims.filter { $0.status == .pending }
    }

    /// Approve / deny a phone; the claim disappears either way (the `pairing.resolved` event confirms it).
    func decidePairing(_ claimId: String, approve: Bool) async -> PairingDecisionResponse? {
        do {
            let r = try await api.decidePairing(claimId: claimId, approve: approve)
            pairingClaims.removeAll { $0.id == claimId }
            devicesEpoch += 1
            return r
        } catch {
            pairingClaims.removeAll { $0.id == claimId }
            report(error, doing: approve ? "Couldn't allow the device" : "Couldn't deny the device")
            return nil
        }
    }

    func noteDevicesChanged() { devicesEpoch += 1 }

    func apply(_ event: DaemonEvent, now: Date = .now) {
        if case .transcriptAppended(let threadId, .none, _, let sessionId?) = event {
            let key = TranscriptKey(threadId: threadId, agentId: nil)
            if let held = transcriptSessions[key], held != sessionId {
                // Another session of this thread: the new active one (`/clear`), else an old one still written to.
                let active = state.thread(threadId)?.activeSessionID
                guard active == nil || active == sessionId else { return }
                switchSession(key, to: sessionId)
            }
        }
        switch event {
        case .threadStatus(let id, let status):
            activity.observe(threadId: id, from: state.thread(id)?.status, to: status, at: now)
        case .threadUpserted(let t):
            activity.observe(threadId: t.id, from: state.thread(t.id)?.status, to: t.status, at: now)
        case .threadRemoved(let id):
            activity.forget(id)
        default:
            break
        }
        state.apply(event, now: now)
        if case .snapshot = event { activity.seed(threads: state.threads) }
        if case .threadUpserted(let t) = event, let active = t.activeSessionID, !active.isEmpty {
            let key = TranscriptKey(threadId: t.id, agentId: nil)
            if let held = transcriptSessions[key], held != active { switchSession(key, to: active) }
        }
        switch event {
        case .snapshot, .projectRemoved, .threadUpserted, .threadRemoved, .laneUpserted, .laneRemoved, .laneConflict:
            updateMembership()
        default:
            break
        }
    }

    // MARK: Queries

    func thread(_ id: String) -> CcxThread? { state.thread(id) }
    func project(_ id: String) -> Project? { state.project(id) }
    func isTerminalThread(_ t: CcxThread) -> Bool { t.kind == .terminal }

    /// A terminal thread with no claude running in it: show it as a plain shell.
    func isPlainShell(_ t: CcxThread) -> Bool { t.kind == .terminal && t.claudeRunning != true }

    func openElsewhere(_ threadId: String) -> OpenElsewhere? { state.thread(threadId)?.openElsewhere }

    func indicator(for t: CcxThread, now: Date) -> WorkingIndicator? {
        if isPlainShell(t) && t.status != .working { return nil }
        return WorkingIndicator.make(thread: t, activity: state.activities[t.id], local: activity.turns[t.id], now: now)
    }

    /// Projects: pinned first, then by name.
    var sortedProjects: [Project] {
        state.projects.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    func treeRows(projectId: String) -> [ThreadTreeRow] {
        ThreadTree.rows(for: state.threads(inProject: projectId))
    }

    func workingCount(projectId: String) -> Int {
        state.threads(inProject: projectId).count { $0.status == .working }
    }

    func needsInputCount(projectId: String) -> Int {
        state.threads(inProject: projectId).count { $0.status == .needsInput }
    }

    func runningAgents(threadId: String) -> [Agent] {
        state.agents(forThread: threadId).filter(\.isLive).sorted { $0.startedAt < $1.startedAt }
    }

    func recentAgents(threadId: String, now: Date = .now) -> [Agent] {
        state.agents(forThread: threadId)
            .filter { $0.isLive || ($0.endedDate.map { now.timeIntervalSince($0) < 3600 } ?? false) }
            .sorted { a, b in
                if a.isLive != b.isLive { return a.isLive }
                return a.startedAt > b.startedAt
            }
    }

    func transcript(threadId: String, agentId: String?) -> [TranscriptMessage] {
        state.transcripts[TranscriptKey(threadId: threadId, agentId: agentId)] ?? []
    }

    /// The newest page, merged with older pages and streamed messages already held; a page from another session
    /// replaces what is held. Only messages held when the fetch started can connect older history to the page (a
    /// message streamed in meanwhile may be on the page across a gap). A completion that a newer load or a session
    /// switch overtook is dropped.
    func loadTranscript(threadId: String, agentId: String?) async {
        let key = TranscriptKey(threadId: threadId, agentId: agentId)
        guard !loadedTranscripts.contains(key) else { return }
        loadedTranscripts.insert(key)
        loadGeneration[key, default: 0] += 1
        let generation = loadGeneration[key]
        let heldAtStart = Set(state.transcripts[key]?.map(\.uuid) ?? [])
        do {
            let page = try await api.fetchTranscript(threadId: threadId, agentId: agentId, cursor: nil)
            guard loadGeneration[key] == generation else { return }
            if let held = transcriptSessions[key], !page.sessionID.isEmpty, held != page.sessionID {
                state.keepTranscript(for: key, session: page.sessionID)
                olderCursors[key] = nil
            }
            if !page.sessionID.isEmpty { transcriptSessions[key] = page.sessionID }
            if !state.mergeTranscript(page.messages, for: key, heldAtStart: heldAtStart) { olderCursors[key] = page.nextCursor }
        } catch {
            guard loadGeneration[key] == generation else { return }
            loadedTranscripts.remove(key)
        }
    }

    /// The thread's active session changed: keep only that session's messages, drop a fetch still running for the
    /// old one, and load the new session's newest page.
    private func switchSession(_ key: TranscriptKey, to session: String) {
        state.keepTranscript(for: key, session: session)
        transcriptSessions[key] = session
        olderCursors[key] = nil
        loadGeneration[key, default: 0] += 1
        loadedTranscripts.remove(key)
        Task { await loadTranscript(threadId: key.threadId, agentId: key.agentId) }
    }

    func hasOlderTranscript(threadId: String, agentId: String?) -> Bool {
        olderCursors[TranscriptKey(threadId: threadId, agentId: agentId)] != nil
    }

    /// The page before what is held. A cursor the daemon no longer accepts (400: the chain changed) reloads.
    func loadOlderTranscript(threadId: String, agentId: String?) async {
        let key = TranscriptKey(threadId: threadId, agentId: agentId)
        guard let cursor = olderCursors[key], !loadingOlder.contains(key) else { return }
        loadingOlder.insert(key)
        defer { loadingOlder.remove(key) }
        do {
            let page = try await api.fetchTranscript(threadId: threadId, agentId: agentId, cursor: cursor)
            guard olderCursors[key] == cursor, page.sessionID.isEmpty || transcriptSessions[key].map({ $0 == page.sessionID }) ?? true
            else { return }
            state.prependTranscript(page.messages, for: key)
            olderCursors[key] = page.nextCursor
        } catch let DaemonClientError.http(status, _, _) where status == 400 {
            state.resetTranscript(for: key)
            olderCursors[key] = nil
            loadedTranscripts.remove(key)
            await loadTranscript(threadId: threadId, agentId: agentId)
        } catch {
            report(error, doing: "Couldn't load earlier messages")
        }
    }

    // MARK: Commands

    @discardableResult
    func run(_ what: String, _ body: () async throws -> Void) async -> Bool {
        do {
            try await body()
            return true
        } catch {
            report(error, doing: what)
            return false
        }
    }

    /// A failure as a sentence the user can act on; ids and status codes go under Details.
    func report(_ error: any Error, doing what: String) {
        let human = ErrorText.humanize(error)
        toast = Toast(message: "\(what). \(human.sentence)", details: human.details)
        noteUnavailable(error)
    }

    func info(_ message: String, revealPath: String? = nil) {
        toast = Toast(message: message, kind: .info, revealPath: revealPath)
    }

    private func noteUnavailable(_ error: any Error) {
        if case DaemonClientError.http(503, _, _) = error { onUnavailable?() }
    }

    func addProject(path: String) async -> Project? {
        var project: Project?
        await run("Couldn't add the project") {
            let p = try await api.createProject(path: path, name: nil)
            state.apply(.projectUpserted(p))
            project = p
        }
        return project
    }

    func renameProject(_ id: String, to name: String) async -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the project") { try await api.renameProject(id: id, name: trimmed) }
    }

    /// The receipt (what was kept on disk), or the daemon's refusal as a sentence.
    func deleteProject(_ id: String, force: Bool) async -> Result<DeleteProjectResponse?, DeleteFailure> {
        do {
            let r = try await api.deleteProject(id: id, force: force)
            state.apply(.projectRemoved(id: id))
            return .success(r)
        } catch let DaemonClientError.http(status, _, message) where status == 409 {
            return .failure(DeleteFailure(sentence: ErrorText.humanize(message ?? "The project still has running threads.").sentence,
                                          details: message))
        } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: h.sentence, details: h.details))
        }
    }

    func newThread(projectId: String, kind: NewThreadChoice, title: String? = nil) async -> CcxThread? {
        do {
            // No title: the daemon names it ("Terminal", the foreground job, the first prompt) until the user renames it.
            let t = try await api.createThread(projectId: projectId, kind: kind, title: title)
            state.apply(.threadUpserted(t))
            return t
        } catch let DaemonClientError.http(400, _, message?) where kind == .terminal && message.contains("kind") {
            toast = Toast(message: "This ccx background service can't open plain terminals yet. Update it in Settings → Background Service, or start a Claude thread (⌘N).")
        } catch {
            report(error, doing: "Couldn't create the \(kind == .terminal ? "terminal" : "thread")")
        }
        return nil
    }

    func renameThread(_ id: String, to title: String) async -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the thread") { try await api.updateThread(id: id, patch: ThreadPatch(title: trimmed)) }
    }

    /// Nest `id` under `parent` (`nil`: top level). Checked here first with the daemon's rules, so a drop on an
    /// invalid target does nothing.
    @discardableResult
    func moveThread(_ id: String, under parent: String?) async -> Bool {
        guard let t = state.thread(id) else { return false }
        if let parent {
            guard let p = state.thread(parent), ThreadNesting.canNest(t, under: p, in: state.threads),
                  t.parentThreadID != parent else { return false }
        } else if !ThreadNesting.isNested(t, in: state.threads) && t.parentThreadID == nil {
            return false
        }
        return await run(parent == nil ? "Couldn't move the thread to the top level" : "Couldn't nest the thread") {
            if let updated = try await api.moveThread(id: id, parentThreadId: parent) { state.apply(.threadUpserted(updated)) }
        }
    }

    func canNest(_ id: String, under parent: String) -> Bool {
        guard let t = state.thread(id), let p = state.thread(parent) else { return false }
        return ThreadNesting.canNest(t, under: p, in: state.threads) && t.parentThreadID != parent
    }

    func forkedFromHint(_ t: CcxThread) -> String? { ThreadNesting.forkedFromHint(t, in: state.threads) }

    func setPinned(_ id: String, _ pinned: Bool) async {
        await run("Couldn't \(pinned ? "pin" : "unpin") the thread") {
            try await api.updateThread(id: id, patch: ThreadPatch(pinned: pinned))
        }
    }

    func setDone(_ id: String, _ done: Bool) async {
        await run("Couldn't \(done ? "mark the thread done" : "reopen the thread")") {
            try await api.updateThread(id: id, patch: ThreadPatch(done: done))
        }
    }

    /// Only the daemon's explicit `branch_unmerged` refusal may lead to a forced retry (it discards uncommitted
    /// files and an unmerged branch); any other failure (connection, 404, 500) is retried without force.
    func deleteThread(_ id: String, force: Bool) async -> DeleteThreadResult {
        await deleteThreadWithReceipt(id, force: force).result
    }

    /// The delete and what the daemon reports it did (stopped processes, folder and branch removed or kept).
    func deleteThreadWithReceipt(_ id: String, force: Bool) async -> (result: DeleteThreadResult, response: DeleteThreadResponse?) {
        await deleteThreadWithReceipt(id, choices: force ? .forced : .defaults)
    }

    func deleteThreadWithReceipt(_ id: String, choices: DeleteRequestChoices) async -> (result: DeleteThreadResult, response: DeleteThreadResponse?) {
        let force = choices.force
        do {
            let r = try await api.deleteThread(id: id, choices: choices)
            state.apply(.threadRemoved(id: id))
            return (.deleted, r)
        } catch let DaemonClientError.http(_, code, message) where (code == "branch_unmerged" || code == "worktree_dirty") && !force {
            return (.needsForce(ErrorText.humanize(message ?? "The branch has work that is not merged.").sentence), nil)
        } catch {
            return (.failed(ErrorText.humanize(error).sentence), nil)
        }
    }

    func threadDeletePreview(_ id: String, choices: DeleteRequestChoices = .defaults) async -> Result<ThreadDeletePreview, DeleteFailure> {
        do { return .success(try await api.threadDeletePreview(id: id, choices: choices)) } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: h.sentence, details: h.details))
        }
    }

    func projectDeletePreview(_ id: String) async -> Result<ProjectDeletePreview, DeleteFailure> {
        do { return .success(try await api.projectDeletePreview(id: id)) } catch {
            let h = ErrorText.humanize(error)
            return .failure(DeleteFailure(sentence: h.sentence, details: h.details))
        }
    }

    func fork(_ id: String) async -> CcxThread? {
        var created: CcxThread?
        await run("Couldn't fork the thread") {
            let t = try await api.forkThread(id: id)
            state.apply(.threadUpserted(t))
            created = t
        }
        return created
    }

    @discardableResult
    func resume(_ id: String, doing what: String = "Couldn't resume the thread") async -> Bool {
        await run(what) { try await api.openThread(id: id) }
    }

    func trust(_ id: String) async {
        await run("Couldn't trust the folder") { try await api.trustThread(id: id) }
    }

    func adopt(_ id: String, force: Bool) async -> String? {
        do {
            try await api.adoptThread(id: id, force: force)
            return nil
        } catch let DaemonClientError.http(_, _, message?) {
            return message
        } catch {
            return ErrorText.humanize(error).sentence
        }
    }

    /// `confirmed`: the `openElsewhere` the sheet showed; only those processes are ended.
    func takeover(_ id: String, confirmed: OpenElsewhere) async -> Bool {
        await run("Couldn't open the session here") {
            if let t = try await api.takeoverThread(id: id, processes: confirmed.confirmedProcesses) { state.apply(.threadUpserted(t)) }
        }
    }

    func openLaneShell(_ laneId: String) async -> Bool {
        await run("Couldn't open a shell in the lane") { try await api.openLaneShell(laneId: laneId) }
    }
}
