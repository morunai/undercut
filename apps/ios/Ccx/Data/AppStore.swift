import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected(label: String)
    case offline(reason: String)
}

/// Outcome of a composer send, so the composer can keep the draft and say why.
enum PromptOutcome: Equatable, Sendable {
    case sent(PromptDelivery?)
    /// The daemon's gate said no (409): claude is busy, a dialog or a permission prompt is on screen, ….
    case refused(String)
    case failed(String)
}

/// UI-side projection of daemon state. Holds nothing that matters (SPEC §4.6):
/// it is rebuilt from `fetchState()` + `events()` on every launch and every reconnect.
@MainActor
@Observable
final class AppStore {
    private(set) var state = DaemonState()
    private(set) var connection: ConnectionState = .connecting
    private(set) var hasLoaded = false
    /// Bumped on every successful (re)connect; transcript views reload on change (events may have been missed).
    private(set) var connectionEpoch = 0
    var lastError: String?

    @ObservationIgnored let client: any DaemonClient
    @ObservationIgnored private let autoReconnect: Bool
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []
    @ObservationIgnored private let mediaCache = NSCache<NSString, NSData>()
    @ObservationIgnored private var started = false
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var backoff: Task<Void, Never>?

    /// `autoReconnect: false` makes `run()` return when the stream ends (tests).
    init(client: any DaemonClient, autoReconnect: Bool = true) {
        self.client = client
        self.autoReconnect = autoReconnect
    }

    /// Reconnect delays: 1, 2, 4, 8, then every 15 s.
    static func reconnectDelay(attempt: Int) -> Duration {
        .seconds(min(15, 1 << min(max(attempt - 1, 0), 4)))
    }

    /// Subscribe first, then snapshot, then drain events until the stream ends; reconnect with backoff.
    func run() async {
        guard !started else { return }
        started = true
        defer { started = false }
        var attempt = 0
        while !stopped && !Task.isCancelled {
            let stream = await client.events()
            do {
                state.load(try await client.fetchState())
                connection = .connected(label: client.label)
                loadedTranscripts.removeAll()
                connectionEpoch += 1
                attempt = 0
            } catch {
                connection = .offline(reason: error.localizedDescription)
            }
            hasLoaded = true
            for await event in stream {
                state.apply(event)
            }
            // Keep the snapshot error if that is what failed first.
            if !isOffline { connection = .offline(reason: "Event stream closed") }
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

    /// Stop reconnecting (disconnect / switching daemons).
    func stop() {
        stopped = true
        backoff?.cancel()
    }

    /// Retry now: cut the reconnect wait short, or refetch the snapshot if the stream is still open.
    func retry() async {
        guard started else { return await run() }
        if let backoff {
            backoff.cancel()
            return
        }
        connection = .connecting
        do {
            state.load(try await client.fetchState())
            connection = .connected(label: client.label)
        } catch {
            connection = .offline(reason: error.localizedDescription)
        }
    }

    var isOffline: Bool {
        if case .offline = connection { return true }
        return false
    }

    /// `agentId` is the Claude agent id (`Agent.agentID`); `nil` = main session.
    /// Image bytes for a transcript reference, cached in memory (the daemon also sends cache headers).
    func media(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async -> Data? {
        let key = "\(threadId)|\(agentId ?? "")|\(uuid)|\(index)|\(source.rawValue)" as NSString
        if let hit = mediaCache.object(forKey: key) { return hit as Data }
        guard let data = try? await client.fetchMedia(threadId: threadId, agentId: agentId, uuid: uuid,
                                                      index: index, source: source) else { return nil }
        mediaCache.setObject(data as NSData, forKey: key, cost: data.count)
        return data
    }

    func loadTranscript(threadId: String, agentId: String?) async {
        let key = TranscriptKey(threadId: threadId, agentId: agentId)
        guard !loadedTranscripts.contains(key) else { return }
        loadedTranscripts.insert(key)
        do {
            let messages = try await client.fetchTranscript(threadId: threadId, agentId: agentId)
            state.mergeTranscript(messages, for: key)
        } catch {
            loadedTranscripts.remove(key)
            lastError = "Couldn't load transcript: \(error.localizedDescription)"
        }
    }

    /// Sends a composer prompt. A refusal is not an alert: the composer shows it inline and keeps the draft.
    func sendPrompt(_ text: String, to threadId: String) async -> PromptOutcome {
        do {
            let response = try await client.sendPrompt(threadId: threadId, text: text)
            return .sent(response.delivery)
        } catch let error as DaemonClientError where error.status == 409 {
            return .refused(Self.refusalText(error.localizedDescription, threadId: threadId))
        } catch {
            return .failed("Couldn't send prompt: \(error.localizedDescription)")
        }
    }

    /// "thread thr_x is working; prompts are accepted when idle" → "Claude is working; prompts are accepted when idle".
    static func refusalText(_ message: String, threadId: String) -> String {
        let prefix = "thread \(threadId) "
        guard message.hasPrefix(prefix) else { return message }
        return "Claude " + message.dropFirst(prefix.count)
    }

    /// Decide a pending request. The decision echoes threadId + inputDigest of the record (ADR 0002 D15), so it
    /// needs the request from the snapshot; a push action for a request we no longer hold is refused.
    @discardableResult
    func resolve(_ permissionId: String, _ decision: PermissionDecision) async -> Bool {
        guard let request = state.permissions.first(where: { $0.id == permissionId }) else {
            lastError = "Couldn't \(decision.rawValue) the request: it is no longer pending"
            return false
        }
        do {
            try await client.decide(request, decision: decision)
            return true
        } catch {
            lastError = "Couldn't \(decision.rawValue) the request: \(error.localizedDescription)"
            return false
        }
    }

    /// Resume an exited or dormant thread (`POST /v1/threads/:id/open`).
    @discardableResult
    func resume(_ threadId: String) async -> Bool {
        do {
            try await client.openThread(threadId: threadId)
            return true
        } catch {
            lastError = "Couldn't resume the thread: \(error.localizedDescription)"
            return false
        }
    }

    /// "Move into ccx": returns the daemon's refusal (e.g. still running in another terminal) or nil on success.
    func adopt(_ threadId: String, force: Bool = false) async -> String? {
        do {
            try await client.adoptThread(threadId: threadId, force: force)
            return nil
        } catch let DaemonClientError.http(_, _, message?) {
            return message
        } catch {
            return error.localizedDescription
        }
    }

    /// One-click human answer to the folder-trust dialog (Q12: never automatic).
    @discardableResult
    func trust(_ threadId: String) async -> Bool {
        do {
            try await client.trustThread(threadId: threadId)
            return true
        } catch {
            lastError = "Couldn't trust the folder: \(error.localizedDescription)"
            return false
        }
    }

    // MARK: Derived

    func transcript(threadId: String, agentId: String?) -> [TranscriptMessage] {
        state.transcripts[TranscriptKey(threadId: threadId, agentId: agentId)] ?? []
    }

    func treeRows(projectId: String) -> [ThreadTreeRow] {
        ThreadTree.rows(for: state.threads(inProject: projectId))
    }

    /// Projects: pinned first, then those needing input, then by name.
    var sortedProjects: [Project] {
        state.projects.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            let na = needsInputCount(projectId: a.id), nb = needsInputCount(projectId: b.id)
            if (na > 0) != (nb > 0) { return na > 0 }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
    }

    func needsInputCount(projectId: String) -> Int {
        state.threads(inProject: projectId).filter { $0.status == .needsInput }.count
    }

    func workingCount(projectId: String) -> Int {
        state.threads(inProject: projectId).filter { $0.status == .working }.count
    }

    /// Subagents for the agent strip (main is implicit): starting/running ones, plus
    /// those that ended within the last hour. Live first, then newest.
    func stripAgents(threadId: String, now: Date = .now) -> [Agent] {
        state.agents(forThread: threadId)
            .filter { a in
                a.kind == .subagent
                    && (a.isLive || a.endedDate.map { now.timeIntervalSince($0) < 3600 } == true)
            }
            .sorted { a, b in
                if a.isLive != b.isLive { return a.isLive }
                return a.startedAt > b.startedAt
            }
    }

    func runningAgents(threadId: String) -> [Agent] {
        state.agents(forThread: threadId).filter(\.isLive).sorted { $0.startedAt < $1.startedAt }
    }

    func agentCounts(threadId: String) -> (finished: Int, failed: Int, interrupted: Int) {
        let all = state.agents(forThread: threadId)
        return (all.count { $0.status == .done }, all.count { $0.status == .failed },
                all.count { $0.status == .interrupted || $0.status == .stopped })
    }
}
