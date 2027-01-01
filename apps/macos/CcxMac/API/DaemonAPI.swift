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
    /// `WS /v1/events`: the shared reducer's events plus pairing / device / recovery. Finishes when the connection drops.
    func events() async -> AsyncStream<MacEvent>
    /// The same from the state with this `seq` on; without a snapshot, unless the daemon no longer has what came since.
    func events(since seq: Int) async -> AsyncStream<MacEvent>
    /// Uses no connection made so far from now on: after a change of network they can look open and reach nothing.
    func renewConnections()

    /// `POST /v1/projects`: register a git repository or a workspace folder (the daemon picks the kind).
    func createProject(path: String, name: String?) async throws -> Project
    /// `PATCH /v1/projects/:id {name}` (display name only).
    func renameProject(id: String, name: String) async throws
    /// `DELETE /v1/projects/:id[?force=true]`: 409 while it has threads and no `force`. Files are never touched.
    /// 200: the receipt; 202 (a large project, capability `jobs`): the job that goes on removing it.
    func deleteProject(id: String, force: Bool) async throws -> ProjectDeleteAnswer
    /// `GET /v1/jobs/:id`.
    func job(id: String) async throws -> Job
    /// `GET /v1/projects/:id/delete-preview`: exactly what a forced delete would do now.
    func projectDeletePreview(id: String) async throws -> ProjectDeletePreview

    /// `POST /v1/threads`: a terminal (`kind: terminal`), claude in the project folder, or claude in a worktree;
    /// `groupId`: the new thread's group (§10). `agent`: another agent than Claude (capability `agents.codex`).
    func createThread(projectId: String, kind: NewThreadChoice, title: String?, groupId: String?, agent: String?) async throws -> CcxThread
    /// `PATCH /v1/threads/:id`
    func updateThread(id: String, patch: ThreadPatch) async throws
    /// `PATCH /v1/threads/:id {icon}`: the user's choice of icon (`WorkKind`), or `nil` = automatic (capability
    /// `thread.icon`).
    func setIcon(id: String, kind: String?) async throws
    /// `PATCH /v1/threads/:id {parentThreadId}`: nest under that thread, or `nil` = top level (explicit null,
    /// remembered so fork detection does not nest it again). Returns the updated thread.
    func moveThread(id: String, parentThreadId: String?) async throws -> CcxThread?
    /// `DELETE /v1/threads/:id` with the user's choices (absent: the preview's defaults); `.force` = all three.
    func deleteThread(id: String, choices: DeleteRequestChoices) async throws -> DeleteThreadResponse
    /// `GET /v1/threads/:id/delete-preview[?force=true]`: exactly what `DELETE` with the same `force` would do now.
    func threadDeletePreview(id: String, choices: DeleteRequestChoices) async throws -> ThreadDeletePreview
    /// `POST /v1/threads/:id/fork`
    func forkThread(id: String) async throws -> CcxThread
    /// `POST /v1/threads/:id/open`: restart an exited claude / release a dormant window.
    func openThread(id: String) async throws
    /// `POST /v1/threads/:id/trust`: the human answers the folder-trust dialog (Q12).
    func trustThread(id: String) async throws
    /// `POST /v1/threads/:id/adopt[?force=true]`: "Move into ccx".
    func adoptThread(id: String, force: Bool) async throws
    /// `GET /v1/threads/:id/adopt`: what a move would do now (`writersUnknown`: the process check itself failed).
    func adoptCheck(id: String) async throws -> AdoptCheckResponse
    /// `POST /v1/threads/:id/takeover`: end the claude that has this session open in another terminal
    /// (`Thread.openElsewhere.pids`) and resume it in ccx's window.
    /// `processes`: exactly the `openElsewhere.processes` the user confirmed; 409 when that set changed.
    func takeoverThread(id: String, processes: [ProcessIdentity]) async throws -> CcxThread?

    /// `POST /v1/threads/:id/prompt`: ordinary prompt text, including a leading slash.
    /// `whileWorking` (capability `thread.interrupt`): `.queue` or `.interrupt` a turn; `nil` = 409 while Claude works.
    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse
    /// `POST /v1/threads/:id/interrupt`: stop the turn (Esc). 409 while a dialog is open, 404 from an older daemon.
    func interruptThread(id: String) async throws
    /// `POST /v1/threads/:id/view-agent` (capability `thread.viewAgent`): the terminal shows that agent, or Claude (`nil`).
    func viewAgent(threadId: String, agentId: String?) async throws
    /// `GET /v1/models`, `POST /v1/threads/:id/model` (capability `thread.model`): for this session only.
    /// `threadId`: of that thread's agent, when it is not Claude.
    func listModels(threadId: String?) async throws -> [ClaudeModel]
    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse
    /// `GET /v1/threads/:id/transcript[?agentId][&cursor]`: the newest page (`cursor == nil`) or the page before
    /// `cursor`; `nextCursor` is absent at the start of the chain.
    /// `sessionId`: an earlier session of the thread (default: its active one).
    func fetchTranscript(threadId: String, agentId: String?, cursor: String?, sessionId: String?) async throws -> TranscriptPage
    /// `GET /v1/threads/:id/media`: an image the transcript refers to.
    func fetchMedia(_ ref: ChatImageRef) async throws -> Data
    /// `GET /v1/fs/stat`: whether a path is there on the daemon's Mac, and how large.
    func statFile(_ path: String) async throws -> PathStatResponse
    /// `GET /v1/fs/file?download=1`: saves a file of the daemon's Mac here (`MacFile`) and returns where.
    func fetchFile(_ path: String) async throws -> URL
    /// `POST /v1/folder-access`: probe the protected folders again (this is what makes the macOS prompt appear);
    /// the answer shows up in later `GET /v1/health` responses.
    func requestFolderAccess() async throws -> [FolderAccess]
    /// `POST /v1/lanes/:id/shell`
    func openLaneShell(laneId: String) async throws
    /// Upgrade request for `WS /v1/threads/:id/pty` / `WS /v1/lanes/:id/pty` (bearer header set).
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int) -> URLRequest?

    // MARK: QA round

    /// `GET /v1/threads/:id/history?q=…`: matches in the tab's tmux history, oldest first.
    func searchHistory(threadId: String, query: HistoryQuery) async throws -> HistorySearchResponse
    /// `POST /v1/threads/:id/scroll`: scroll every view of the thread (tmux copy mode) or back to live.
    func scroll(threadId: String, to target: ScrollTarget) async throws -> ScrollPosition
    /// `GET /v1/threads/:id/scroll`
    func scrollPosition(threadId: String) async throws -> ScrollPosition
    /// `GET /v1/threads/:id/size-control`: who sets the terminal size.
    func sizeControl(threadId: String) async throws -> SizeControlResponse
    /// `POST /v1/threads/:id/size-control {clientId}`: hand size control to that terminal connection.
    func takeSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse

    /// `POST /v1/pairing`: open the pairing window (replaces an earlier code).
    func createPairingOffer() async throws -> PairingOffer
    /// `DELETE /v1/pairing`: close it (sheet dismissed).
    func cancelPairing() async throws
    /// `GET /v1/pairing/pending`
    func pendingPairingClaims() async throws -> [PairingClaim]
    /// `POST /v1/pairing/:id/approve` / `deny`
    func decidePairing(claimId: String, approve: Bool) async throws -> PairingDecisionResponse
    /// `GET /v1/devices`
    func listDevices() async throws -> [Device]
    /// `DELETE /v1/devices/:id`
    func revokeDevice(id: String) async throws

    /// `GET /v1/projects/:id/branches?q=&title=`: local then remote branches, fuzzy-filtered.
    func listBranches(projectId: String, query: String?, title: String?) async throws -> ListBranchesResponse
    /// `POST /v1/threads/:id/move-worktree {name?}`: rename the worktree folder (default: after its branch).
    func moveWorktree(threadId: String, name: String?) async throws -> MoveWorktreeResponse
    /// `POST /v1/threads {worktreePath}`: a thread in an existing worktree (made outside ccx); never owned by ccx.
    func createThread(projectId: String, kind: NewThreadChoice, inWorktree path: String, agent: String?) async throws -> CcxThread
    /// `POST /v1/threads` for a worktree thread on a picked branch.
    func createWorktreeThread(projectId: String, branch: BranchPick, agent: String?) async throws -> CcxThread

    // MARK: Other agents

    /// `GET /v1/agents`: the agents of `StateSnapshot.availableAgents`, looked up again now.
    func listAgents() async throws -> [AgentInfo]
    /// `GET /v1/threads/:id/handoff?to=` (capability `thread.handoff`): the text a handoff would send.
    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview
    /// `POST /v1/threads/:id/handoff`: the thread's agent stops, the other one goes on in the same tab.
    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread
    /// `POST /v1/threads/:id/handoff/undo`: back to the agent and session it was handed over from.
    func undoHandoff(threadId: String) async throws -> CcxThread

    /// `POST /v1/prerequisites`: check tmux / claude / git again now.
    func recheckPrerequisites() async throws -> PrerequisitesResponse
    /// `GET /v1/settings/claude`
    func claudeSettings() async throws -> ClaudeLaunchSettings
    /// `GET /v1/usage`; `agent` nil: all of them.
    func usage(range: String, agent: String?, refresh: Bool) async throws -> UsageSummary
    /// `GET /v1/usage/limits`
    func usageLimits(refresh: Bool) async throws -> UsageLimits
    /// `PUT /v1/settings/claude`
    func setClaudeSettings(_ settings: ClaudeLaunchSettings) async throws -> ClaudeLaunchSettings
    /// `GET /v1/settings/outside-sessions`
    func outsideSessions() async throws -> OutsideSessionsSettings
    /// `PUT /v1/settings/outside-sessions {enabled}`
    func setOutsideSessions(enabled: Bool) async throws -> OutsideSessionsSettings
    /// `POST /v1/permissions/:id`: answer a permission request (allow / deny).
    func decidePermission(id: String, threadId: String, inputDigest: String, allow: Bool, message: String?) async throws
    /// The answers to what `AskUserQuestion` asks, by the text of the question (capability `permission.answers`).
    func answerQuestion(id: String, threadId: String, inputDigest: String, answers: [String: String]) async throws

    // MARK: Groups (§10)

    /// `POST /v1/projects/:id/groups {name, color?}`: last in order.
    func createGroup(projectId: String, name: String, color: GroupColor?) async throws -> GroupInfo
    /// `PATCH /v1/groups/:id {name?, color?, order?, collapsed?}`.
    func updateGroup(id: String, patch: GroupPatch) async throws -> GroupInfo
    /// `DELETE /v1/groups/:id`: its threads become ungrouped, never deleted.
    func deleteGroup(id: String) async throws
    /// `PATCH /v1/threads/:id {groupId}` (`nil` = ungroup, sent as an explicit null): moves the thread's whole tree.
    func setThreadGroup(threadId: String, groupId: String?) async throws -> CcxThread?
    /// `POST /v1/threads {home: true, kind: "terminal"}`: a shell in the home folder, in no project (`terminals.home`).
    func createHomeTerminal() async throws -> CcxThread
    /// `PATCH /v1/threads/:id {projectId, groupId?}`: a plain terminal into another project (and one of its groups);
    /// nil: out of every project (`terminals.home`).
    func moveTerminal(threadId: String, projectId: String?, groupId: String?) async throws -> CcxThread?

    // MARK: Child terminals (§11)

    /// `POST /v1/threads/:id/terminals {cwd?}`: a new login shell in the thread's folder (or a lane).
    func createTerminal(threadId: String, cwd: String?) async throws -> AuxTerminal
    /// `PATCH /v1/terminals/:id {title}` (stops the automatic title).
    func renameTerminal(id: String, title: String) async throws -> AuxTerminal
    /// `DELETE /v1/terminals/:id`: the window is killed, what ran in it stops.
    func deleteTerminal(id: String) async throws

    /// `GET /v1/threads/:id/changes` (capability `thread.changes`); `nil`: its folder is not in a git repository.
    func threadChanges(id: String) async throws -> ThreadChanges?
    /// `GET /v1/threads/:id/folder` (capability `thread.folder`): where the program in its terminal works now.
    func threadFolder(id: String) async throws -> String?
}

/// What the "+" menu creates.
enum NewThreadChoice: String, CaseIterable, Sendable, Identifiable {
    /// A shell in the project folder; running `claude` there is tracked (thread kind `terminal`).
    case terminal
    /// `claude`, or another agent, in the project folder.
    case claude
    /// The same in a new git worktree + branch.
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
        case .terminal: "A shell in the project folder. Run claude there and \(Brand.name) tracks it."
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
    var read: Bool?
}

/// `GET /v1/health`, decoded leniently (older daemons answer fewer fields).
struct HealthInfo: Decodable, Equatable, @unchecked Sendable {
    var ok: Bool
    var version: String
    var build: String?
    /// When that build was made (epoch ms); nil from an older daemon, or one run from source.
    var builtAt: Int?
    var pid: Int?
    var startedAt: Int?
    var executable: String?
    var capabilities: [String]
    /// Protected macOS folders (Desktop, Documents, …) that hold projects, and whether the daemon may read them.
    var folderAccess: [FolderAccess] = []
    /// Full Disk Access of the helper app macOS asks about; nil: no helper runs the daemon, or not known yet.
    var fullDiskAccess: FullDiskAccess?
    /// "Service running" / "Ready to start Claude" (Q9); absent from older daemons.
    var ready: Readiness?
    /// tmux / claude / git as the daemon runs them; absent until its first check finished.
    var prerequisites: Prerequisites?
    var fingerprint: String?
    /// How many terminals (tmux panes, each a pty) ccx holds open; shown when the Mac runs out of them.
    var shells: Int?

    enum CodingKeys: String, CodingKey {
        case ok, version, build, builtAt, pid, startedAt, executable, capabilities, folderAccess, fullDiskAccess, ready, prerequisites, fingerprint, shells
    }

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
        builtAt = try? c.decode(Int.self, forKey: .builtAt)
        pid = try? c.decode(Int.self, forKey: .pid)
        startedAt = try? c.decode(Int.self, forKey: .startedAt)
        executable = try? c.decode(String.self, forKey: .executable)
        folderAccess = FolderAccess.lenientList(try? c.decode([JSONValue].self, forKey: .folderAccess))
        fullDiskAccess = try? c.decode(FullDiskAccess.self, forKey: .fullDiskAccess)
        capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
        ready = try? c.decode(Readiness.self, forKey: .ready)
        prerequisites = try? c.decode(Prerequisites.self, forKey: .prerequisites)
        shells = (try? c.decode(ShellCount.self, forKey: .shells))?.live
        fingerprint = try? c.decode(String.self, forKey: .fingerprint)
    }

    func supports(_ capability: String) -> Bool { capabilities.contains(capability) }

    static func == (a: HealthInfo, b: HealthInfo) -> Bool {
        a.ok == b.ok && a.version == b.version && a.build == b.build && a.pid == b.pid && a.startedAt == b.startedAt
            && a.executable == b.executable && a.capabilities == b.capabilities && a.folderAccess == b.folderAccess
            && a.fullDiskAccess?.status == b.fullDiskAccess?.status && a.fullDiskAccess?.sessions == b.fullDiskAccess?.sessions
            && a.ready?.claude == b.ready?.claude && a.ready?.service == b.ready?.service
            && a.prerequisites?.checkedAt == b.prerequisites?.checkedAt && a.fingerprint == b.fingerprint
    }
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

extension DaemonAPI {
    func events(since seq: Int) async -> AsyncStream<MacEvent> { await events() }
    func renewConnections() {}
    func statFile(_ path: String) async throws -> PathStatResponse { throw MacFile.Failure.missing }
    func threadFolder(id: String) async throws -> String? { nil }
    func fetchFile(_ path: String) async throws -> URL { throw MacFile.Failure.missing }
}
