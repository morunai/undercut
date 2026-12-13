import Foundation
import Observation

enum ConnectionState: Equatable, Sendable {
    case connecting
    case connected(label: String)
    case offline(reason: String)
}

/// UI-side projection of daemon state. Holds nothing that matters (SPEC §4.6):
/// it is rebuilt from `fetchState()` + `events()` on every launch.
@MainActor
@Observable
final class AppStore {
    private(set) var state = DaemonState()
    private(set) var connection: ConnectionState = .connecting
    private(set) var hasLoaded = false
    var lastError: String?

    @ObservationIgnored let client: any DaemonClient
    @ObservationIgnored private var loadedTranscripts: Set<TranscriptKey> = []
    @ObservationIgnored private var started = false

    init(client: any DaemonClient) {
        self.client = client
    }

    /// Subscribe first, then snapshot, then drain events until the stream ends.
    func run() async {
        guard !started else { return }
        started = true
        let stream = await client.events()
        do {
            state.load(try await client.fetchState())
            connection = .connected(label: client.label)
        } catch {
            connection = .offline(reason: error.localizedDescription)
        }
        hasLoaded = true
        for await event in stream {
            state.apply(event)
        }
        // Keep the snapshot error if that is what failed first.
        if !isOffline { connection = .offline(reason: "Event stream closed") }
        started = false
    }

    /// Retry after a failed snapshot or a dropped stream. If the event stream
    /// is still open only the snapshot is refetched; otherwise reconnect fully.
    /// TODO(M5 live client): automatic reconnect with backoff.
    func retry() async {
        guard started else { return await run() }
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

    /// Returns `false` (and sets `lastError`) if the daemon rejected the prompt,
    /// so the composer can keep the draft instead of silently dropping it.
    @discardableResult
    func sendPrompt(_ text: String, to threadId: String) async -> Bool {
        do {
            _ = try await client.sendPrompt(threadId: threadId, text: text)
            return true
        } catch {
            lastError = "Couldn't send prompt: \(error.localizedDescription)"
            return false
        }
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
