import Foundation

/// Everything the Mac app needs from the daemon (SPEC §4.7 as amended, packages/protocol ROUTES, plus the endpoints
/// in `PendingAPI.swift`). Views and view models depend on this protocol only; `MacDaemonClient` is the live
/// implementation and the tests use a fake.
protocol DaemonAPI: Sendable {
    /// Host label for the connection indicator.
    var label: String { get }

    /// `GET /v1/health` (no state; also tells which daemon version answers).
    func health() async throws -> HealthInfo
    /// `GET /v1/state`
    func fetchState() async throws -> StateSnapshot
    /// `WS /v1/events`, decoded for the shared reducer. Finishes when the connection drops.
    func events() async -> AsyncStream<DaemonEvent>

    /// `POST /v1/projects`: register a git repository or a workspace folder (the daemon picks the kind).
    func createProject(path: String, name: String?) async throws -> Project
    /// `PATCH /v1/projects/:id {name}` (display name only).
    func renameProject(id: String, name: String) async throws
    /// `DELETE /v1/projects/:id[?force=true]`: 409 while it has threads and no `force`. Files are never touched.
    func deleteProject(id: String, force: Bool) async throws

    /// `POST /v1/threads`: a terminal (`kind: terminal`), claude in the project folder, or claude in a worktree.
    func createThread(projectId: String, kind: NewThreadChoice, title: String?) async throws -> CcxThread
    /// `PATCH /v1/threads/:id`
    func updateThread(id: String, patch: ThreadPatch) async throws
    /// `PATCH /v1/threads/:id {parentThreadId}`: nest under that thread, or `nil` = top level (explicit null,
    /// remembered so fork detection does not nest it again). Returns the updated thread.
    func moveThread(id: String, parentThreadId: String?) async throws -> CcxThread?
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
    /// `POST /v1/threads/:id/takeover`: end the claude that has this session open in another terminal
    /// (`Thread.openElsewhere.pids`) and resume it in ccx's window.
    /// `processes`: exactly the `openElsewhere.processes` the user confirmed; 409 when that set changed.
    func takeoverThread(id: String, processes: [ProcessIdentity]) async throws -> CcxThread?

    /// `GET /v1/threads/:id/transcript[?agentId][&cursor]`: the newest page (`cursor == nil`) or the page before
    /// `cursor`; `nextCursor` is absent at the start of the chain.
    func fetchTranscript(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage
    /// `POST /v1/folder-access`: probe the protected folders again (this is what makes the macOS prompt appear);
    /// the answer shows up in later `GET /v1/health` responses.
    func requestFolderAccess() async throws -> [FolderAccess]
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
    var build: String?
    var pid: Int?
    var startedAt: Int?
    var executable: String?
    var capabilities: [String]
    /// Protected macOS folders (Desktop, Documents, …) that hold projects, and whether the daemon may read them.
    var folderAccess: [FolderAccess] = []

    enum CodingKeys: String, CodingKey { case ok, version, build, pid, startedAt, executable, capabilities, folderAccess }

    init(ok: Bool = true, version: String, build: String? = nil, pid: Int? = nil, capabilities: [String] = []) {
        self.ok = ok
        self.version = version
        self.build = build
        self.pid = pid
        self.capabilities = capabilities
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decode(Bool.self, forKey: .ok)) ?? true
        version = (try? c.decode(String.self, forKey: .version)) ?? "0.0.0"
        build = try? c.decode(String.self, forKey: .build)
        pid = try? c.decode(Int.self, forKey: .pid)
        startedAt = try? c.decode(Int.self, forKey: .startedAt)
        executable = try? c.decode(String.self, forKey: .executable)
        folderAccess = FolderAccess.lenientList(try? c.decode([JSONValue].self, forKey: .folderAccess))
        capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
    }

    func supports(_ capability: String) -> Bool { capabilities.contains(capability) }
}

extension FolderAccess: Equatable, @unchecked Sendable {
    public static func == (a: FolderAccess, b: FolderAccess) -> Bool {
        a.path == b.path && a.kind == b.kind && a.status == b.status && a.projects == b.projects && a.checkedAt == b.checkedAt
    }

    /// Entries this app understands (an unknown kind or status from a newer daemon is skipped, not fatal).
    static func lenientList(_ raw: [JSONValue]?) -> [FolderAccess] {
        (raw ?? []).compactMap { try? $0.decode(FolderAccess.self) }
    }

    /// "Desktop", "Documents", "Downloads", "iCloud Drive", or the volume's name.
    var displayName: String {
        switch kind {
        case .desktop: "Desktop"
        case .documents: "Documents"
        case .downloads: "Downloads"
        case .icloud: "iCloud Drive"
        case .volume: (path as NSString).lastPathComponent
        }
    }
}
