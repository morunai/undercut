import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected
    case offline(String)
}

/// A failed command, shown as a toast.
struct Toast: Identifiable, Equatable {
    let id = UUID()
    var message: String
}

/// UI-side projection of daemon state (SPEC §4.6: holds nothing that matters; rebuilt from `GET /v1/state` + the event
/// stream on every launch and reconnect) plus every command the UI sends. Commands report failures as a toast and
/// return whether they succeeded; state changes arrive through events.
@MainActor
@Observable
final class MacStore {
    private(set) var state = DaemonState()
    private(set) var extras: [String: ThreadExtras] = [:]
    private(set) var activity = ActivityTracker()
    private(set) var connection: ConnectionState = .connecting
    private(set) var hasLoaded = false
    /// Bumped on every successful (re)connect (terminals reconnect, transcripts reload).
    private(set) var connectionEpoch = 0
    var toast: Toast?

    @ObservationIgnored let api: any DaemonAPI
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var backoff: Task<Void, Never>?
    @ObservationIgnored private let autoReconnect: Bool
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []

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

    func load(_ snapshot: MacSnapshot) {
        state.load(snapshot.state)
        extras = snapshot.extras
        activity.seed(threads: state.threads)
        loadedTranscripts.removeAll()
    }

    func apply(_ event: MacEvent, now: Date = .now) {
        switch event {
        case .core(let e):
            switch e {
            case .threadStatus(let id, let status):
                activity.observe(threadId: id, from: state.thread(id)?.status, to: status, at: now)
            case .threadUpserted(let t):
                activity.observe(threadId: t.id, from: state.thread(t.id)?.status, to: t.status, at: now)
            case .threadRemoved(let id):
                activity.forget(id)
                extras[id] = nil
            case .snapshot:
                break
            default:
                break
            }
            state.apply(e, now: now)
            if case .snapshot = e { activity.seed(threads: state.threads) }
        case .extras(let id, let x):
            var merged = x
            // A thread object without `activity` keeps the last one from a `thread.activity` event.
            if merged.activity == nil { merged.activity = extras[id]?.activity }
            extras[id] = merged
        case .snapshotExtras(let all):
            extras = all
        case .activity(let id, let a):
            extras[id, default: ThreadExtras()].activity = a
        case .projectRemoved(let id):
            removeProjectLocally(id)
        }
    }

    private func removeProjectLocally(_ id: String) {
        let gone = state.threads.filter { $0.projectID == id }.map(\.id)
        for tid in gone { state.apply(.threadRemoved(id: tid)) }
        state.projects.removeAll { $0.id == id }
        state.lanes.removeAll { $0.projectID == id }
    }

    // MARK: Queries

    func thread(_ id: String) -> CcxThread? { state.thread(id) }
    func project(_ id: String) -> Project? { state.project(id) }
    func extras(for id: String) -> ThreadExtras { extras[id] ?? ThreadExtras() }

    func isTerminalThread(_ t: CcxThread) -> Bool {
        t.kind.rawValue == PendingRoutes.terminalKind || extras[t.id]?.kind == PendingRoutes.terminalKind
    }

    func openElsewhere(_ threadId: String) -> OpenElsewhere? { extras[threadId]?.openElsewhere }

    func indicator(for t: CcxThread, now: Date) -> WorkingIndicator? {
        WorkingIndicator.make(thread: t, activity: extras[t.id]?.activity, local: activity.turns[t.id], now: now)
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

    func loadTranscript(threadId: String, agentId: String?) async {
        let key = TranscriptKey(threadId: threadId, agentId: agentId)
        guard !loadedTranscripts.contains(key) else { return }
        loadedTranscripts.insert(key)
        do {
            state.mergeTranscript(try await api.fetchTranscript(threadId: threadId, agentId: agentId), for: key)
        } catch {
            loadedTranscripts.remove(key)
        }
    }

    // MARK: Commands

    @discardableResult
    func run(_ what: String, _ body: () async throws -> Void) async -> Bool {
        do {
            try await body()
            return true
        } catch {
            toast = Toast(message: "\(what): \(error.localizedDescription)")
            return false
        }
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

    /// Returns the daemon's refusal (e.g. live threads) instead of a toast, so the sheet can offer "Delete anyway".
    func deleteProject(_ id: String, force: Bool) async -> String? {
        do {
            try await api.deleteProject(id: id, force: force)
            removeProjectLocally(id)
            return nil
        } catch let DaemonClientError.http(status, _, message) where status == 409 {
            return message ?? "The project still has running threads."
        } catch {
            return error.localizedDescription
        }
    }

    func newThread(projectId: String, kind: NewThreadChoice, title: String? = nil) async -> CcxThread? {
        var created: CcxThread?
        if kind == .terminal {
            do {
                let t = try await api.createThread(projectId: projectId, kind: kind, title: title)
                state.apply(.threadUpserted(t))
                extras[t.id, default: ThreadExtras()].kind = PendingRoutes.terminalKind
                return t
            } catch let DaemonClientError.http(400, _, message?) where message.contains("kind") {
                toast = Toast(message: "This ccx background service can't open plain terminals yet. Reinstall it from Settings → Background Service, or start a Claude thread (⌘N).")
                return nil
            } catch {
                toast = Toast(message: "Couldn't create the terminal: \(error.localizedDescription)")
                return nil
            }
        }
        await run("Couldn't create the thread") {
            let t = try await api.createThread(projectId: projectId, kind: kind, title: title)
            state.apply(.threadUpserted(t))
            if kind == .terminal { extras[t.id, default: ThreadExtras()].kind = PendingRoutes.terminalKind }
            created = t
        }
        return created
    }

    func renameThread(_ id: String, to title: String) async -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await run("Couldn't rename the thread") { try await api.updateThread(id: id, patch: ThreadPatch(title: trimmed)) }
    }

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

    /// Returns nil on success, else the daemon's message (e.g. unmerged work → offer force).
    func deleteThread(_ id: String, force: Bool) async -> String? {
        do {
            _ = try await api.deleteThread(id: id, force: force)
            state.apply(.threadRemoved(id: id))
            return nil
        } catch let DaemonClientError.http(_, _, message?) {
            return message
        } catch {
            return error.localizedDescription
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

    func resume(_ id: String) async {
        await run("Couldn't resume the thread") { try await api.openThread(id: id) }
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
            return error.localizedDescription
        }
    }

    func takeover(_ id: String) async -> Bool {
        let ok = await run("Couldn't open the session here") { try await api.takeoverThread(id: id) }
        if ok { extras[id, default: ThreadExtras()].openElsewhere = nil }
        return ok
    }

    func openLaneShell(_ laneId: String) async -> Bool {
        await run("Couldn't open a shell in the lane") { try await api.openLaneShell(laneId: laneId) }
    }
}
