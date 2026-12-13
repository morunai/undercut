import Foundation

/// The app's only dependency on the daemon (SPEC §4.7). The app holds no state
/// that matters (SPEC §4.6): it renders a snapshot plus the event stream.
protocol DaemonClient: Sendable {
    /// Short human label for the connection pill ("Mock daemon", host name, …).
    var label: String { get }

    /// `GET /v1/state`
    func fetchState() async throws -> StateSnapshot

    /// `WS /v1/events`, decoded. The stream finishes when the connection drops.
    func events() async -> AsyncStream<DaemonEvent>

    /// Normalized transcript for the main agent (`agentId == nil`) or a subagent.
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [ChatMessage]

    /// `POST /v1/threads/:id/prompt` — delivered to the TUI via `tmux send-keys`.
    func sendPrompt(threadId: String, text: String) async throws

    /// `POST /v1/permissions/:id`
    func resolvePermission(id: String, decision: PermissionDecision) async throws
}

/// Typed view of `EventEnvelope`.
enum DaemonEvent: Sendable, Hashable {
    case projectUpserted(Project)
    case threadUpserted(CcxThread)
    case threadRemoved(id: String)
    case threadStatus(threadId: String, status: ThreadStatus)
    case agentUpserted(Agent)
    case statusline(Statusline)
    case message(ChatMessage)
    case permissionRequested(PermissionRequest)
    case permissionResolved(id: String)
}

extension DaemonEvent {
    // TEMPORARY — event `type` strings are guesses until packages/protocol pins them.
    init?(envelope e: EventEnvelope) {
        do {
            switch e.type {
            case "project.upserted": self = .projectUpserted(try e.payload.decode(Project.self))
            case "thread.upserted": self = .threadUpserted(try e.payload.decode(CcxThread.self))
            case "thread.removed":
                guard let id = e.payload["id"]?.stringValue ?? e.threadId else { return nil }
                self = .threadRemoved(id: id)
            case "thread.status":
                guard let tid = e.threadId ?? e.payload["threadId"]?.stringValue,
                      let raw = e.payload["status"]?.stringValue,
                      let status = ThreadStatus(rawValue: raw) else { return nil }
                self = .threadStatus(threadId: tid, status: status)
            case "agent.upserted": self = .agentUpserted(try e.payload.decode(Agent.self))
            case "statusline": self = .statusline(try e.payload.decode(Statusline.self))
            case "message": self = .message(try e.payload.decode(ChatMessage.self))
            case "permission.requested": self = .permissionRequested(try e.payload.decode(PermissionRequest.self))
            case "permission.resolved":
                guard let id = e.payload["id"]?.stringValue else { return nil }
                self = .permissionResolved(id: id)
            default: return nil
            }
        } catch {
            return nil
        }
    }
}

struct TranscriptKey: Hashable, Sendable {
    var threadId: String
    /// `nil` = main agent.
    var agentId: String?
}

/// Pure reducer shared by the store (UI) and the mock daemon, so both agree on
/// how an event mutates state.
struct DaemonState: Sendable, Hashable {
    var projects: [Project] = []
    var threads: [CcxThread] = []
    var agents: [Agent] = []
    var statuslines: [String: Statusline] = [:]
    var permissions: [PermissionRequest] = []
    var transcripts: [TranscriptKey: [ChatMessage]] = [:]

    init() {}

    init(snapshot s: StateSnapshot) {
        load(s)
    }

    mutating func load(_ s: StateSnapshot) {
        projects = s.projects
        threads = s.threads
        agents = s.agents
        statuslines = Dictionary(s.statuslines.map { ($0.threadId, $0) }, uniquingKeysWith: { _, b in b })
        permissions = s.permissions
    }

    var snapshot: StateSnapshot {
        StateSnapshot(
            projects: projects,
            threads: threads,
            agents: agents,
            statuslines: statuslines.values.sorted { $0.threadId < $1.threadId },
            permissions: permissions
        )
    }

    mutating func apply(_ event: DaemonEvent) {
        switch event {
        case .projectUpserted(let p):
            Self.upsert(&projects, p)
        case .threadUpserted(let t):
            Self.upsert(&threads, t)
        case .threadRemoved(let id):
            threads.removeAll { $0.id == id }
            agents.removeAll { $0.threadId == id }
            permissions.removeAll { $0.threadId == id }
            statuslines[id] = nil
            transcripts = transcripts.filter { $0.key.threadId != id }
        case .threadStatus(let tid, let status):
            if let i = threads.firstIndex(where: { $0.id == tid }) {
                threads[i].status = status
                threads[i].updatedAt = .now
            }
        case .agentUpserted(let a):
            Self.upsert(&agents, a)
        case .statusline(let s):
            statuslines[s.threadId] = s
        case .message(let m):
            let key = TranscriptKey(threadId: m.threadId, agentId: m.agentId)
            var list = transcripts[key] ?? []
            if let i = list.firstIndex(where: { $0.uuid == m.uuid }) {
                list[i] = m
            } else {
                list.append(m)
            }
            transcripts[key] = list
        case .permissionRequested(let p):
            Self.upsert(&permissions, p)
        case .permissionResolved(let id):
            permissions.removeAll { $0.id == id }
        }
    }

    /// Merge a fetched transcript with anything that streamed in meanwhile.
    mutating func mergeTranscript(_ messages: [ChatMessage], for key: TranscriptKey) {
        let streamed = transcripts[key] ?? []
        let known = Set(messages.map(\.uuid))
        transcripts[key] = messages + streamed.filter { !known.contains($0.uuid) }
    }

    private static func upsert<T: Identifiable>(_ list: inout [T], _ item: T) where T.ID == String {
        if let i = list.firstIndex(where: { $0.id == item.id }) { list[i] = item } else { list.append(item) }
    }
}

// MARK: - Queries

extension DaemonState {
    func thread(_ id: String) -> CcxThread? { threads.first { $0.id == id } }
    func project(_ id: String) -> Project? { projects.first { $0.id == id } }

    func threads(inProject projectId: String) -> [CcxThread] {
        threads.filter { $0.projectId == projectId }
    }

    func agents(forThread threadId: String) -> [Agent] {
        agents.filter { $0.threadId == threadId }
    }

    func pendingPermission(forThread threadId: String) -> PermissionRequest? {
        permissions.filter { $0.threadId == threadId }.min { $0.createdAt < $1.createdAt }
    }
}
