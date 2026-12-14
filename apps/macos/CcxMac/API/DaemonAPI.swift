import Foundation

/// Everything the Mac app needs from the daemon (SPEC §4.7 as amended, packages/protocol ROUTES, plus the endpoints
/// in `PendingAPI.swift`). Views and view models depend on this protocol only; `MacDaemonClient` is the live
/// implementation and the tests use a fake.
protocol DaemonAPI: Sendable {
    /// Host label for the connection indicator.
    var label: String { get }

    /// `GET /v1/health` (no state; also tells which daemon version answers).
    func health() async throws -> HealthInfo
    /// `GET /v1/state` plus the fields the generated types do not know yet.
    func fetchState() async throws -> MacSnapshot
    /// `WS /v1/events`, decoded. Finishes when the connection drops.
    func events() async -> AsyncStream<MacEvent>

    /// `POST /v1/projects`: register a git repository or a workspace folder (the daemon picks the kind).
    func createProject(path: String, name: String?) async throws -> Project
    /// Rename a project (see `PendingAPI.swift`).
    func renameProject(id: String, name: String) async throws
    /// Remove a project from ccx (see `PendingAPI.swift`). Files on disk are never touched.
    func deleteProject(id: String, force: Bool) async throws

    /// `POST /v1/threads` (claude / worktree) or a terminal thread (see `PendingAPI.swift`).
    func createThread(projectId: String, kind: NewThreadChoice, title: String?) async throws -> CcxThread
    /// `PATCH /v1/threads/:id`
    func updateThread(id: String, patch: ThreadPatch) async throws
    /// `DELETE /v1/threads/:id[?force=true]`
    func deleteThread(id: String, force: Bool) async throws -> DeleteThreadResponse
    /// `POST /v1/threads/:id/fork`
    func forkThread(id: String) async throws -> CcxThread
    /// `POST /v1/threads/:id/open`: restart an exited claude / release a dormant window.
    func openThread(id: String) async throws
    /// `POST /v1/threads/:id/trust`: the human answers the folder-trust dialog (Q12).
    func trustThread(id: String) async throws
    /// `POST /v1/threads/:id/adopt[?force=true]`: "Move into ccx".
    func adoptThread(id: String, force: Bool) async throws
    /// Close the claude that has this thread's session open in another terminal and continue here
    /// (see `PendingAPI.swift`).
    func takeoverThread(id: String) async throws

    /// `GET /v1/threads/:id/transcript[?agentId]`
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage]
    /// `POST /v1/lanes/:id/shell`
    func openLaneShell(laneId: String) async throws
    /// Upgrade request for `WS /v1/threads/:id/pty` / `WS /v1/lanes/:id/pty` (bearer header set).
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int) -> URLRequest?
}

/// What the "+" menu creates.
enum NewThreadChoice: String, CaseIterable, Sendable, Identifiable {
    /// A shell in the project folder; running `claude` there is tracked (thread kind `terminal`).
    case terminal
    /// `claude` in the project folder.
    case claude
    /// `claude` in a new git worktree + branch.
    case worktree

    var id: String { rawValue }

    var title: String {
        switch self {
        case .terminal: "New Terminal"
        case .claude: "New Claude Thread"
        case .worktree: "New Worktree Thread"
        }
    }

    var subtitle: String {
        switch self {
        case .terminal: "A shell in the project folder. Run claude there and ccx tracks it."
        case .claude: "Claude Code in the project folder."
        case .worktree: "Claude Code in its own git worktree and branch."
        }
    }

    var symbol: String {
        switch self {
        case .terminal: "terminal"
        case .claude: "sparkle"
        case .worktree: "arrow.triangle.branch"
        }
    }
}

/// `PATCH /v1/threads/:id` body. Absent fields are unchanged.
struct ThreadPatch: Encodable, Equatable, Sendable {
    var title: String?
    var pinned: Bool?
    var done: Bool?
}

/// `GET /v1/health`, decoded leniently (older daemons answer fewer fields).
struct HealthInfo: Decodable, Equatable, Sendable {
    var ok: Bool
    var version: String
    var pid: Int?
    var startedAt: Int?

    enum CodingKeys: String, CodingKey { case ok, version, pid, startedAt }

    init(ok: Bool = true, version: String, pid: Int? = nil, startedAt: Int? = nil) {
        self.ok = ok
        self.version = version
        self.pid = pid
        self.startedAt = startedAt
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        version = (try? c.decode(String.self, forKey: .version)) ?? "0.0.0"
        pid = try? c.decode(Int.self, forKey: .pid)
        startedAt = try? c.decode(Int.self, forKey: .startedAt)
    }
}

/// `GET /v1/state` plus per-thread fields the generated protocol types do not have yet.
struct MacSnapshot: Sendable {
    var state: StateSnapshot
    var extras: [String: ThreadExtras]
}

/// One decoded wire event. A wire event can yield several of these (e.g. `.core` + `.extras`).
enum MacEvent: Sendable {
    /// Everything the shared reducer (`DaemonState.apply`) understands.
    case core(DaemonEvent)
    /// Extra fields of one thread object (replace that thread's extras).
    case extras(threadId: String, ThreadExtras)
    /// Extra fields of every thread in a snapshot (replace all extras).
    case snapshotExtras([String: ThreadExtras])
    /// Activity update for a thread (`nil` clears it).
    case activity(threadId: String, ThreadActivity?)
    /// A project was removed from ccx (its threads go with it).
    case projectRemoved(id: String)
}
