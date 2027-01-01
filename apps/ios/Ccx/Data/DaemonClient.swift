import Foundation

/// The app's only dependency on the daemon (SPEC §4.7 as amended, packages/protocol ROUTES). The app holds no
/// state that matters (SPEC §4.6): it renders a snapshot plus the event stream. Wire types are the generated
/// ones in packages/protocol/swift/Protocol.swift.
protocol DaemonClient: Sendable {
    /// Short human label for the connection pill ("Mock daemon", host name, …).
    var label: String { get }

    /// `GET /v1/state`
    func fetchState() async throws -> StateSnapshot

    /// Uses no connection made so far from now on: after a change of network they can look open and reach nothing.
    /// The next snapshot may take `patience` to begin.
    func renewConnections(patience: TimeInterval)

    /// Something came from the Mac a moment ago.
    var heardLately: Bool { get }

    /// Whether the Mac answers within `timeout`. It also leaves an open connection for the request that follows.
    func isReachable(within timeout: TimeInterval) async -> Bool

    /// Whether the open events socket answers a ping within `timeout`. False when there is none.
    func eventsAnswer(within timeout: Duration) async -> Bool

    /// The transcripts on screen: of the others the Mac sends only that something came. It holds for every later stream too.
    func watch(_ shown: Set<TranscriptKey>)

    /// `WS /v1/events`, decoded. The stream finishes when the connection drops.
    func events() async -> AsyncStream<DaemonEvent>

    /// The same from just after `seq` (`StateSnapshot.seq`), so the state is not sent a second time. The daemon sends a
    /// snapshot first when it no longer has all that came since.
    func events(since seq: Int?) async -> AsyncStream<DaemonEvent>

    /// `GET /v1/threads/:id/transcript[?agentId]`: main session (`agentId == nil`) or a subagent (Claude agent id).
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage]

    /// The same, one page at a time: `cursor == nil` is the newest page (oldest first); its `nextCursor` (absent
    /// at the start of the chain) fetches the page before it.
    func fetchTranscriptPage(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage

    /// The same of any transcript of the thread, also of an earlier session (`TranscriptKey.sessionId`).
    func fetchTranscriptPage(_ key: TranscriptKey, cursor: String?) async throws -> TranscriptPage

    /// `GET /v1/threads/:id/media`: one image the transcript refers to — an image block of line `uuid`
    /// (`.block`) or the `index`-th path of a `SendUserFile` call in that line (`.file`, images only).
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data
    func fetchMedia(_ key: TranscriptKey, uuid: String, index: Int, source: MediaSource) async throws -> Data

    /// `GET /v1/fs/stat`: whether a path is there on the Mac, and how large.
    func statFile(_ path: String) async throws -> PathStatResponse

    /// `GET /v1/fs/file?download=1`: saves a file of the Mac here (`MacFile`) and returns where. `progress`: 0…1.
    func fetchFile(_ path: String, progress: @escaping @Sendable (Double) -> Void) async throws -> URL

    /// `POST /v1/threads/:id/prompt` — gated bracketed paste into the TUI (ADR 0001 D25). A refusal (busy, dialog
    /// on screen, permission pending) is a `DaemonClientError.http(status: 409, …)` carrying the daemon's reason.
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse

    /// The same with explicit intent: `asCommand` sends `/clear` as a Claude command. Without it the daemon
    /// protects slash-leading text (a pasted path) by sending it as an ordinary prompt.
    func sendPrompt(threadId: String, text: String, asCommand: Bool) async throws -> PromptResponse

    /// The same, also while Claude works (capability `thread.interrupt`; 400 from an older daemon): `.queue` = Claude
    /// Code queues it, `.interrupt` = the turn is stopped and Claude reads it now. `nil` = 409 while it works.
    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse

    /// `POST /v1/threads/:id/interrupt`: stop the turn (Esc). Nothing to do when none runs; 409 while a dialog is open,
    /// 404 from an older daemon.
    func interruptThread(threadId: String) async throws

    /// `GET /v1/models` and `POST /v1/threads/:id/model` (capability `thread.model`; 404 from an older daemon).
    func listModels() async throws -> [ClaudeModel]
    /// The models of this thread's agent, when that is not Claude (`?threadId=`).
    func listModels(ofThread threadId: String) async throws -> [ClaudeModel]
    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse

    /// `HealthResponse.capabilities`: what this daemon can do.
    func capabilities() async throws -> Set<String>
    /// `GET /v1/agents`: the agents of `StateSnapshot.availableAgents`, looked up again now.
    func listAgents() async throws -> [AgentInfo]
    /// `GET /v1/threads/:id/handoff?to=` (capability `thread.handoff`): the text a handoff would send.
    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview
    /// `POST /v1/threads/:id/handoff`: the thread's agent stops, the other one goes on in the same thread.
    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread
    /// `POST /v1/threads/:id/handoff/undo`: back to the agent that had the thread.
    func undoHandoff(threadId: String) async throws -> CcxThread

    /// `POST /v1/uploads?name&threadId` (capability `files`): a photo or file for the prompt, saved in a temporary
    /// folder on the Mac, streamed from `file`. Returns its path there. 404 from a daemon too old to take files.
    func upload(fileAt file: URL, name: String, threadId: String?) async throws -> String

    /// `POST /v1/permissions/:id`, bound to id + threadId + inputDigest (ADR 0002 D15).
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws
    /// The same route: the answers to what `AskUserQuestion` asks, by the text of the question.
    func answer(_ request: PermissionRequest, _ answers: [String: String]) async throws

    /// `POST /v1/threads/:id/open`: resume an exited or dormant thread.
    func openThread(threadId: String) async throws

    /// `POST /v1/threads/:id/trust`: the human answers the folder-trust dialog (Q12, never automatic).
    func trustThread(threadId: String) async throws

    /// `POST /v1/threads/:id/adopt[?force=true]`: "Move into ccx" — resume an outside session in a ccx window.
    func adoptThread(threadId: String, force: Bool) async throws
    /// `GET /v1/threads/:id/adopt`: what a move would do now (`writersUnknown`: the process check failed).
    func adoptCheck(threadId: String) async throws -> AdoptCheckResponse

    /// `POST /v1/threads`: a new claude thread (optionally in its own worktree, on a new or an existing branch) or a
    /// terminal tab in the project folder; `groupId` puts it in that group of the project.
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?) async throws -> CcxThread
    /// The same with another agent than Claude (capability `agents.codex`; older daemons refuse the key).
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?, agent: String?) async throws -> CcxThread

    /// `POST /v1/projects/:id/groups`: a new group, last in order (`color` nil: the daemon picks a free one).
    func createGroup(projectId: String, name: String, color: ThreadGroupColor?) async throws -> ThreadGroup

    /// `PATCH /v1/groups/:id`: rename, recolour, move to `order`, collapse (stored, shared with the Mac).
    func updateGroup(groupId: String, _ change: UpdateGroupRequest) async throws -> ThreadGroup

    /// `DELETE /v1/groups/:id`: its threads become ungrouped, never deleted.
    func deleteGroup(groupId: String) async throws -> DeleteGroupResponse

    /// `PATCH /v1/threads/:id {groupId}`: moves the thread's whole tree into that group (`nil` = ungrouped).
    func setThreadGroup(threadId: String, groupId: String?) async throws

    /// `GET /v1/projects/:id/branches[?q=]`: local and remote branches for the "New worktree…" picker.
    func listBranches(projectId: String, query: String) async throws -> BranchList

    /// `POST /v1/threads/:id/fork` (only offered while `Thread.canFork`).
    func forkThread(threadId: String) async throws -> CcxThread

    /// Types `command` + Return into the thread's terminal (a terminal tab's shell): "Start Claude",
    /// "Resume Conversation" (`claude --resume <id>`). Uses its own short viewer connection.
    func typeIntoTerminal(threadId: String, command: String) async throws

    /// `GET /v1/threads/:id/size-control`: who sets the terminal's size, and the terminals showing it.
    func sizeControl(threadId: String) async throws -> SizeControlResponse

    /// `POST /v1/threads/:id/size-control {clientId}`: hand size control to that terminal.
    func giveSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse

    /// `POST /v1/threads/:id/scroll {to: "live"}`: every view of the thread leaves tmux's history.
    func scrollToLive(threadId: String) async throws

    /// `GET /v1/threads/:id/delete-preview[?force=true]`: exactly what the delete would do now.
    func threadDeletePreview(threadId: String, force: Bool) async throws -> ThreadDeletePreview

    /// `GET /v1/projects/:id/delete-preview`: what removing the project (with its threads) would do now.
    func projectDeletePreview(projectId: String) async throws -> ProjectDeletePreview

    /// `POST /v1/threads/:id/terminals`: a new child terminal (a login shell in the thread's folder).
    func createTerminal(threadId: String) async throws -> AuxTerminal

    /// `PATCH /v1/terminals/:id {title}`.
    func renameTerminal(terminalId: String, title: String) async throws -> AuxTerminal

    /// `DELETE /v1/terminals/:id`: what runs in it stops.
    func deleteTerminal(terminalId: String) async throws

    /// This client's paired device id (`DaemonEndpoint.deviceId`), nil for the Mac's own token and the mock.
    var deviceId: String? { get }

    /// The Mac's address as this iPhone reaches it (MagicDNS name or Tailscale IP), for a child terminal's ports.
    var macHost: String? { get }

    /// `PATCH /v1/threads/:id {title}`.
    func renameThread(threadId: String, title: String) async throws

    /// `PATCH /v1/threads/:id {icon}`: the user's choice of icon (`WorkKind`), or `nil` = automatic.
    func setThreadIcon(threadId: String, kind: String?) async throws

    /// `PATCH /v1/threads/:id {read: true}`: the user has seen the thread (`Thread.unread` goes in every app).
    func markThreadRead(threadId: String) async throws

    /// `PATCH /v1/threads/:id {done}`: mark the thread done, or reopen it.
    func setThreadDone(threadId: String, done: Bool) async throws

    /// `PATCH /v1/threads/:id {parentThreadId}`: nest under that thread (same project), or `nil` = top level
    /// (persisted, so fork detection does not nest it again).
    func moveThread(threadId: String, parentThreadId: String?) async throws

    /// `DELETE /v1/threads/:id`: kills the window; `request` says what happens to the worktree folder and the branch
    /// (absent keys: the preview's defaults). `force` (legacy) = remove, delete and discard everything.
    func deleteThread(threadId: String, force: Bool, request: DeleteThreadRequest?) async throws -> DeleteThreadResponse

    /// `POST /v1/threads/:id/takeover`: end the outside claude process(es) running the thread's session
    /// (`openElsewhere.pids` only) and resume it in ccx's window. 409 when it is not open elsewhere.
    /// `processes`: exactly the `openElsewhere.processes` the user confirmed; 409 when that set changed.
    func takeoverThread(threadId: String, processes: [ProcessIdentity]) async throws

    /// `PATCH /v1/projects/:id {name}`: display name only, never the folder.
    func renameProject(projectId: String, name: String) async throws

    /// `GET /v1/fs/list`: a folder of the Mac (`~` is its home). 404 when it is not there.
    func listFolder(_ path: String) async throws -> DirListResponse

    /// `POST /v1/projects`: the folder at `path`, or the repository it is in. The project it is already, when it is one.
    func addProject(path: String) async throws -> Project

    /// `DELETE /v1/projects/:id[?force=true]`: without `force` a project that still has threads is a 409.
    /// The project folder is never touched.
    /// 200: the receipt; 202 (a large project, capability `jobs`): the job that goes on removing it.
    func deleteProject(projectId: String, force: Bool) async throws -> ProjectDeleteAnswer
    /// `GET /v1/jobs/:id` (404 when unknown or older than 24 h).
    func job(id: String) async throws -> Job

    /// `POST /v1/lanes/:id/shell`: make sure the lane's shell window exists (ADR 0003).
    func openLaneShell(laneId: String) async throws

    /// Upgrade request for `WS /v1/threads/:id/pty` or `WS /v1/lanes/:id/pty` (bearer header set), or nil when this
    /// client has no terminal (the mock). `role`: `viewer` never resizes the window (QA Q3); `primary` sets its size.
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest?
}

/// Defaults for the management calls, so test doubles and other clients only implement what they use.
extension DaemonClient {
    func events(since seq: Int?) async -> AsyncStream<DaemonEvent> { await events() }
    func renewConnections(patience: TimeInterval) {}
    func statFile(_ path: String) async throws -> PathStatResponse { throw MacFile.Failure.missing }
    func fetchFile(_ path: String, progress: @escaping @Sendable (Double) -> Void) async throws -> URL { throw MacFile.Failure.missing }
    func watch(_ shown: Set<TranscriptKey>) {}
    var heardLately: Bool { true }
    func isReachable(within timeout: TimeInterval) async -> Bool { true }
    func eventsAnswer(within timeout: Duration) async -> Bool { false }
    func fetchTranscriptPage(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage {
        TranscriptPage(agentID: agentId, messages: cursor == nil ? try await fetchTranscript(threadId: threadId, agentId: agentId) : [],
                       nextCursor: nil, sessionID: "", threadID: threadId)
    }
    func fetchTranscriptPage(_ key: TranscriptKey, cursor: String?) async throws -> TranscriptPage {
        guard key.sessionId == nil else { throw DaemonClientError.unsupported }
        return try await fetchTranscriptPage(threadId: key.threadId, agentId: key.agentId, cursor: cursor)
    }
    func fetchMedia(_ key: TranscriptKey, uuid: String, index: Int, source: MediaSource) async throws -> Data {
        guard key.sessionId == nil else { throw DaemonClientError.unsupported }
        return try await fetchMedia(threadId: key.threadId, agentId: key.agentId, uuid: uuid, index: index, source: source)
    }
    func capabilities() async throws -> Set<String> { [] }
    func listAgents() async throws -> [AgentInfo] { throw DaemonClientError.unsupported }
    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview { throw DaemonClientError.unsupported }
    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread { throw DaemonClientError.unsupported }
    func undoHandoff(threadId: String) async throws -> CcxThread { throw DaemonClientError.unsupported }
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?, agent: String?) async throws -> CcxThread {
        guard agent == nil else { throw DaemonClientError.unsupported }
        return try await createThread(projectId: projectId, kind: kind, worktree: worktree, branch: branch, groupId: groupId)
    }
    func sendPrompt(threadId: String, text: String, asCommand: Bool) async throws -> PromptResponse {
        try await sendPrompt(threadId: threadId, text: text)
    }
    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse {
        try await sendPrompt(threadId: threadId, text: text, asCommand: asCommand)
    }
    func answer(_ request: PermissionRequest, _ answers: [String: String]) async throws { throw DaemonClientError.unsupported }
    func interruptThread(threadId: String) async throws { throw DaemonClientError.unsupported }
    func listModels() async throws -> [ClaudeModel] { throw DaemonClientError.unsupported }
    func listModels(ofThread threadId: String) async throws -> [ClaudeModel] { throw DaemonClientError.unsupported }
    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse { throw DaemonClientError.unsupported }
    func upload(fileAt file: URL, name: String, threadId: String?) async throws -> String {
        throw DaemonClientError.unsupported
    }
    func moveThread(threadId: String, parentThreadId: String?) async throws { throw DaemonClientError.unsupported }
    func setThreadIcon(threadId: String, kind: String?) async throws { throw DaemonClientError.unsupported }
    func markThreadRead(threadId: String) async throws { throw DaemonClientError.unsupported }
    func setThreadDone(threadId: String, done: Bool) async throws { throw DaemonClientError.unsupported }
    func renameThread(threadId: String, title: String) async throws { throw DaemonClientError.unsupported }
    func takeoverThread(threadId: String, processes: [ProcessIdentity]) async throws { throw DaemonClientError.unsupported }
    func adoptCheck(threadId: String) async throws -> AdoptCheckResponse { throw DaemonClientError.unsupported }
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?) async throws -> CcxThread {
        throw DaemonClientError.unsupported
    }
    func createGroup(projectId: String, name: String, color: ThreadGroupColor?) async throws -> ThreadGroup {
        throw DaemonClientError.unsupported
    }
    func updateGroup(groupId: String, _ change: UpdateGroupRequest) async throws -> ThreadGroup {
        throw DaemonClientError.unsupported
    }
    func deleteGroup(groupId: String) async throws -> DeleteGroupResponse { throw DaemonClientError.unsupported }
    func setThreadGroup(threadId: String, groupId: String?) async throws { throw DaemonClientError.unsupported }
    func listBranches(projectId: String, query: String) async throws -> BranchList { throw DaemonClientError.unsupported }
    func forkThread(threadId: String) async throws -> CcxThread { throw DaemonClientError.unsupported }
    func typeIntoTerminal(threadId: String, command: String) async throws { throw DaemonClientError.unsupported }
    func sizeControl(threadId: String) async throws -> SizeControlResponse { throw DaemonClientError.unsupported }
    func giveSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse {
        throw DaemonClientError.unsupported
    }
    func scrollToLive(threadId: String) async throws { throw DaemonClientError.unsupported }
    func threadDeletePreview(threadId: String, force: Bool) async throws -> ThreadDeletePreview {
        throw DaemonClientError.unsupported
    }
    func projectDeletePreview(projectId: String) async throws -> ProjectDeletePreview { throw DaemonClientError.unsupported }
    func deleteThread(threadId: String, force: Bool, request: DeleteThreadRequest?) async throws -> DeleteThreadResponse {
        throw DaemonClientError.unsupported
    }
    func renameProject(projectId: String, name: String) async throws { throw DaemonClientError.unsupported }
    func listFolder(_ path: String) async throws -> DirListResponse { throw DaemonClientError.unsupported }
    func addProject(path: String) async throws -> Project { throw DaemonClientError.unsupported }
    func deleteProject(projectId: String, force: Bool) async throws -> ProjectDeleteAnswer {
        throw DaemonClientError.unsupported
    }
    func job(id: String) async throws -> Job { throw DaemonClientError.unsupported }
    var deviceId: String? { nil }
    var macHost: String? { nil }
    func createTerminal(threadId: String) async throws -> AuxTerminal { throw DaemonClientError.unsupported }
    func renameTerminal(terminalId: String, title: String) async throws -> AuxTerminal { throw DaemonClientError.unsupported }
    func deleteTerminal(terminalId: String) async throws { throw DaemonClientError.unsupported }
}

extension URLRequest {
    /// The same terminal request with `open=false`: attach only, without starting what ended there.
    var attachingOnly: URLRequest {
        guard let url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return self }
        parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "open", value: "false")]
        var request = self
        request.url = parts.url ?? url
        return request
    }
}

enum PtyTarget: Hashable, Sendable {
    case thread(String)
    case lane(String)
    /// A thread's child terminal (`AuxTerminal`, `WS /v1/terminals/:id/pty`).
    case terminal(String)

    var id: String {
        switch self {
        case .thread(let id), .lane(let id), .terminal(let id): id
        }
    }

    /// What `…/size-control` takes: a thread id or a child terminal id (lanes have none).
    var sizeControlId: String? {
        switch self {
        case .thread(let id), .terminal(let id): id
        case .lane: nil
        }
    }
}

enum DaemonClientError: Error, Equatable, LocalizedError {
    /// Non-2xx answer. `message` is the daemon's `ErrorResponse.error.message` when it sent one.
    case http(status: Int, code: String?, message: String? = nil)

    var errorDescription: String? {
        switch self {
        case .http(let status, let code, let message):
            if let message, !message.isEmpty { return message }
            switch status {
            case 401: return "The daemon rejected the token."
            case 404: return "Not found on the daemon."
            case 429: return "Too many failed attempts; wait a few minutes."
            default: return "The daemon answered \(status)\(code.map { " (\($0))" } ?? "")."
            }
        }
    }

    var status: Int {
        switch self {
        case .http(let status, _, _): status
        }
    }

    static let unsupported = DaemonClientError.http(status: 501, code: "unsupported",
                                                    message: "This daemon does not support that yet.")

    var code: String? {
        switch self {
        case .http(_, let code, _): code
        }
    }
}

/// Why Move into ccx / Take over did not happen, as shown on the card. `writersUnknown` (409 `writers_unknown`, QA
/// P0): ccx could not check which claude processes run, so it started nothing; the only action is to check again,
/// never Move / Move Anyway / a confirmation.
struct ProcessCheckRefusal: Equatable, Sendable {
    var message: String
    var writersUnknown: Bool

    static let writersUnknownCode = "writers_unknown"

    init(message: String, writersUnknown: Bool) {
        self.message = message
        self.writersUnknown = writersUnknown
    }

    init(_ error: Error) {
        let e = error as? DaemonClientError
        writersUnknown = e?.code == Self.writersUnknownCode
        if case .http(_, _, let m?)? = e, !m.isEmpty {
            message = HumanError.sentence(HumanError.stripIds(m))
        } else if writersUnknown {
            message = "\(Brand.name) couldn't check which claude processes are running, so nothing was started. Check again in a moment."
        } else {
            message = HumanError.describe(error).sentence
        }
    }
}

/// Typed view of the generated `Event` (whose payload is a merged struct of optional fields).
enum DaemonEvent: Sendable {
    case snapshot(StateSnapshot)
    case projectUpserted(Project)
    case projectRemoved(id: String)
    case threadUpserted(CcxThread)
    case threadRemoved(id: String)
    case threadStatus(threadId: String, status: ThreadStatus)
    /// The TUI's working / done indicator line (`nil` = cleared).
    case threadActivity(threadId: String, activity: ThreadActivity?)
    /// All pull requests of the thread's branches (empty: none any more).
    case threadPullRequests(threadId: String, pullRequests: [PullRequest])
    /// The threads whose reports it waits for (empty: none any more).
    case threadWaits(threadId: String, asked: [AskedThread], held: Bool = false)
    case sessionUpserted(Session)
    case agentUpserted(Agent)
    case statusline(Statusline)
    /// `sessionId`: the session the messages belong to (a thread's earlier sessions and its active one share the
    /// thread id; nil from sources that do not say).
    case transcriptAppended(threadId: String, agentId: String?, messages: [TranscriptMessage], sessionId: String? = nil)
    /// Something came in a transcript the Mac did not think is on screen (`DaemonClient.watch`): it is to be fetched.
    case transcriptGap(TranscriptKey)
    /// More of the reply Claude is writing (main agent).
    case transcriptPartial(LivePart)
    /// requested / updated / resolved: the reducer keeps pending requests only.
    case permission(PermissionRequest)
    case laneUpserted(Lane)
    case laneRemoved(laneId: String)
    /// Two or more live threads touched the same lane worktree (ADR 0003). Informational.
    case laneConflict(Lane, threadIds: [String])
    /// The daemon rebuilt lost terminals (QA Q7): what stopped and which conversations continue.
    case recovery(RecoveryInfo)
    /// A child terminal opened or changed (title, foreground command, ports, exit).
    case terminalUpserted(AuxTerminal)
    case terminalRemoved(terminalId: String)
    /// A thread group was created or changed (name, colour, order, collapsed).
    case groupUpserted(ThreadGroup)
    /// Its threads already arrived ungrouped (`thread.updated`).
    case groupRemoved(groupId: String)
    /// A paired device was revoked on the Mac. `deviceId` empty: this connection was closed with 4401 (this
    /// iPhone's own token stopped working).
    case deviceRevoked(deviceId: String)
    /// A long-running daemon job (a large project removal) progressed or finished (`job.updated`).
    case jobUpdated(Job)
}

extension DaemonEvent {
    init?(event e: Event) {
        let p = e.payload
        switch e.type {
        case .snapshot:
            guard let s = p.state else { return nil }
            self = .snapshot(s)
        case .projectCreated, .projectUpdated:
            guard let project = p.project else { return nil }
            self = .projectUpserted(project)
        case .projectDeleted:
            guard let id = p.projectID ?? p.project?.id else { return nil }
            self = .projectRemoved(id: id)
        case .threadActivity:
            guard let id = p.threadID ?? e.threadID ?? p.activity?.threadID else { return nil }
            self = .threadActivity(threadId: id, activity: p.activity)
        case .threadPullRequests:
            guard let id = p.threadID ?? e.threadID else { return nil }
            self = .threadPullRequests(threadId: id, pullRequests: p.pullRequests ?? [])
        case .threadWaits:
            guard let id = p.threadID ?? e.threadID else { return nil }
            self = .threadWaits(threadId: id, asked: p.asked ?? [], held: p.held == true)
        case .threadCreated, .threadUpdated:
            guard let thread = p.thread else { return nil }
            self = .threadUpserted(thread)
        case .threadDeleted:
            guard let id = p.threadID ?? e.threadID else { return nil }
            self = .threadRemoved(id: id)
        case .threadStatus:
            guard let id = p.threadID ?? e.threadID, let status = p.status else { return nil }
            self = .threadStatus(threadId: id, status: status)
        case .sessionStarted, .sessionUpdated:
            guard let session = p.session else { return nil }
            self = .sessionUpserted(session)
        case .agentStarted, .agentUpdated, .agentEnded:
            guard let agent = p.agent else { return nil }
            self = .agentUpserted(agent)
        case .statusline:
            guard let line = p.statusline else { return nil }
            self = .statusline(line)
        case .transcriptAppended:
            guard let id = p.threadID ?? e.threadID, let messages = p.messages else { return nil }
            let session = p.sessionID ?? messages.first?.sessionID
            self = .transcriptAppended(threadId: id, agentId: p.agentID, messages: messages,
                                       sessionId: session.flatMap { $0.isEmpty ? nil : $0 })
        case .transcriptPartial:
            guard let id = p.threadID ?? e.threadID, let session = p.sessionID, let message = p.messageID, let part = p.part,
                  let text = p.text else { return nil }
            self = .transcriptPartial(LivePart(threadId: id, sessionId: session, messageId: message, part: part, text: text,
                                               isFinal: p.payloadFinal ?? false, isWhole: p.whole ?? false))
        case .permissionRequested, .permissionUpdated, .permissionResolved:
            guard let request = p.permission else { return nil }
            self = .permission(request)
        case .laneUpdated:
            guard let lane = p.lane else { return nil }
            self = .laneUpserted(lane)
        case .laneRemoved:
            guard let id = p.laneID else { return nil }
            self = .laneRemoved(laneId: id)
        case .laneConflict:
            guard let lane = p.lane, let ids = p.threadIDS else { return nil }
            self = .laneConflict(lane, threadIds: ids)
        case .recovery:
            guard let info = p.recovery else { return nil }
            self = .recovery(info)
        case .terminalCreated, .terminalUpdated:
            guard let terminal = p.terminal else { return nil }
            self = .terminalUpserted(terminal)
        case .terminalDeleted:
            guard let id = p.terminalID ?? p.terminal?.id else { return nil }
            self = .terminalRemoved(terminalId: id)
        case .deviceRevoked:
            guard let id = p.deviceID else { return nil }
            self = .deviceRevoked(deviceId: id)
        case .groupCreated, .groupUpdated:
            guard let group = p.group else { return nil }
            self = .groupUpserted(group)
        case .groupDeleted:
            guard let id = p.groupID ?? p.group?.id else { return nil }
            self = .groupRemoved(groupId: id)
        case .jobUpdated:
            guard let job = p.job else { return nil }
            self = .jobUpdated(job)
        default:
            // The Mac's side of pairing, worktree lists and whatever the daemon adds next: nothing the
            // phone shows yet. (A default, not a list: the protocol grows faster than this app.)
            return nil
        }
    }
}

struct TranscriptKey: Hashable, Sendable {
    var threadId: String
    /// Claude agent id (`Agent.agentID`); `nil` = main agent.
    var agentId: String?
    /// An earlier session of the thread, to read; `nil` = its active one.
    var sessionId: String?

    /// The conversation as it is now, where one can write.
    var isMain: Bool { agentId == nil && sessionId == nil }
}

/// Pure reducer shared by the store (UI) and the mock daemon, so both agree on how an event mutates state.
struct DaemonState: Sendable {
    var projects: [Project] = []
    var threads: [CcxThread] = []
    var sessions: [Session] = []
    var agents: [Agent] = []
    var statuslines: [String: Statusline] = [:]
    /// Thread id → the TUI's working / done line (daemons from 2026-12).
    var activities: [String: ThreadActivity] = [:]
    /// Thread id → the pull requests of its branches, the most relevant first (daemons with the `pullRequests` capability).
    var pullRequests: [String: [PullRequest]] = [:]
    /// Thread id → the threads it asked and whose reports have not come yet (daemons with the `thread.waits` capability).
    var waits: [String: [AskedThread]] = [:]
    /// Threads whose report is ready and waits for what the user is typing in their terminal.
    var heldReports: Set<String> = []
    /// Pending requests only (like `StateSnapshot.permissions`).
    var permissions: [PermissionRequest] = []
    /// Observed worktrees of workspace projects (ADR 0003).
    var lanes: [Lane] = []
    /// Lane id → live threads that touched it (`lane.conflict`); cleared when the lane goes away.
    var laneConflicts: [String: [String]] = [:]
    var transcripts: [TranscriptKey: [TranscriptMessage]] = [:]
    /// The daemon's last recovery (snapshot `recovery`), kept as received.
    var recovery: RecoveryInfo?
    /// Child terminals of every thread (`StateSnapshot.terminals`, daemons with the `terminals` capability).
    var terminals: [AuxTerminal] = []
    /// Thread groups of every project (`StateSnapshot.groups`, daemons with the `groups` capability).
    var groups: [ThreadGroup] = []
    /// The coding agents this Mac knows (`StateSnapshot.availableAgents`); none from daemons that know only Claude.
    var availableAgents: [AgentInfo] = []
    /// What each thread is about, as an icon (kept in step with `threads` by `load` and `apply`).
    private(set) var icons = ThreadIcons()
    var seq = 0

    init() {}

    init(snapshot s: StateSnapshot) {
        load(s)
    }

    mutating func load(_ s: StateSnapshot) {
        projects = s.projects
        threads = s.threads
        icons.load(threads, projects: Dictionary(projects.map { ($0.id, $0.repoPath) }, uniquingKeysWith: { _, b in b }))
        sessions = s.sessions
        agents = s.agents
        statuslines = Dictionary(s.statuslines.map { ($0.threadID, $0) }, uniquingKeysWith: { _, b in b })
        activities = Dictionary((s.activities ?? []).map { ($0.threadID, $0) }, uniquingKeysWith: { _, b in b })
        pullRequests = Dictionary((s.pullRequests ?? []).map { ($0.threadID, $0.pullRequests) }, uniquingKeysWith: { _, b in b })
        waits = Dictionary((s.waits ?? []).map { ($0.threadID, $0.asked) }, uniquingKeysWith: { _, b in b })
        heldReports = Set((s.waits ?? []).filter { $0.held == true }.map(\.threadID))
        permissions = s.permissions.filter { $0.status == .pending }
        lanes = s.lanes ?? []
        recovery = s.recovery
        terminals = s.terminals ?? []
        groups = s.groups ?? []
        availableAgents = s.availableAgents ?? []
        let laneIds = Set(lanes.map(\.id))
        laneConflicts = laneConflicts.filter { laneIds.contains($0.key) }
        seq = s.seq
    }

    var snapshot: StateSnapshot {
        StateSnapshot.make(
            activities: activities.isEmpty ? nil : activities.values.sorted { $0.threadID < $1.threadID },
            agents: agents,
            lanes: lanes,
            permissions: permissions,
            projects: projects,
            recovery: recovery,
            seq: seq,
            sessions: sessions,
            statuslines: statuslines.values.sorted { $0.threadID < $1.threadID },
            threads: threads,
            terminals: terminals.isEmpty ? nil : terminals,
            groups: groups.isEmpty ? nil : groups,
            pullRequests: pullRequests.isEmpty ? nil : pullRequests.sorted { $0.key < $1.key }
                .map { ThreadPullRequests(pullRequests: $0.value, threadID: $0.key) },
            availableAgents: availableAgents.isEmpty ? nil : availableAgents,
            waits: waits.isEmpty ? nil : waits.sorted { $0.key < $1.key }.map { ThreadWaits(asked: $0.value, held: heldReports.contains($0.key) ? true : nil, threadID: $0.key) }
        )
    }

    mutating func apply(_ event: DaemonEvent, now: Date = .now) {
        switch event {
        case .snapshot(let s):
            load(s)
        case .projectUpserted(let p):
            Self.upsert(&projects, p)
        case .projectRemoved(let id):
            projects.removeAll { $0.id == id }
            for t in threads where t.projectID == id { apply(.threadRemoved(id: t.id), now: now) }
            lanes.removeAll { $0.projectID == id }
            groups.removeAll { $0.projectID == id }
        case .threadUpserted(let t):
            Self.upsert(&threads, t)
            icons.update(t, project: projects.first { $0.id == t.projectID }?.repoPath)
        case .threadRemoved(let id):
            activities[id] = nil
            pullRequests[id] = nil
            waits[id] = nil
            heldReports.remove(id)
            icons.remove(id)
            threads.removeAll { $0.id == id }
            sessions.removeAll { $0.threadID == id }
            agents.removeAll { $0.threadID == id }
            permissions.removeAll { $0.threadID == id }
            statuslines[id] = nil
            terminals.removeAll { $0.threadID == id }
            transcripts = transcripts.filter { $0.key.threadId != id }
        case .threadStatus(let tid, let status):
            if let i = threads.firstIndex(where: { $0.id == tid }) {
                threads[i] = threads[i].with(status: status, at: now.epochMs)
            }
        case .threadActivity(let tid, let activity):
            activities[tid] = activity
        case .threadPullRequests(let tid, let list):
            pullRequests[tid] = list.isEmpty ? nil : list
        case .threadWaits(let tid, let asked, let held):
            waits[tid] = asked.isEmpty ? nil : asked
            if held { heldReports.insert(tid) } else { heldReports.remove(tid) }
        case .sessionUpserted(let s):
            Self.upsert(&sessions, s)
        case .agentUpserted(let a):
            Self.upsert(&agents, a)
        case .statusline(let s):
            statuslines[s.threadID] = s
        case .transcriptAppended(let threadId, let agentId, let messages, _):
            let key = TranscriptKey(threadId: threadId, agentId: agentId)
            var list = transcripts[key] ?? []
            for m in messages {
                if let i = list.firstIndex(where: { $0.uuid == m.uuid }) { list[i] = m } else { list.append(m) }
            }
            transcripts[key] = list
        case .permission(let p):
            if p.status == .pending { Self.upsert(&permissions, p) } else { permissions.removeAll { $0.id == p.id } }
        case .laneUpserted(let lane):
            Self.upsert(&lanes, lane)
        case .laneRemoved(let id):
            lanes.removeAll { $0.id == id }
            laneConflicts[id] = nil
        case .laneConflict(let lane, let threadIds):
            Self.upsert(&lanes, lane)
            laneConflicts[lane.id] = threadIds
        case .recovery(let info):
            recovery = info
        case .terminalUpserted(let t):
            Self.upsert(&terminals, t)
        case .terminalRemoved(let id):
            terminals.removeAll { $0.id == id }
        case .groupUpserted(let g):
            Self.upsert(&groups, g)
        case .groupRemoved(let id):
            groups.removeAll { $0.id == id }
        case .transcriptPartial, .transcriptGap, .deviceRevoked, .jobUpdated:
            break
        }
    }

    /// Merge a fetched newest page with what is held (older pages, messages streamed in meanwhile). Returns
    /// whether older history in front of the page was kept (then the held older-page cursor still applies).
    /// `heldAtStart`: uuids held when the fetch started (default: everything held now), so messages streamed in
    /// during the fetch never pass for history that connects to the page.
    @discardableResult
    mutating func mergeTranscript(_ messages: [TranscriptMessage], for key: TranscriptKey,
                                  heldAtStart: Set<String>? = nil) -> Bool {
        let current = transcripts[key] ?? []
        let merged = TranscriptMerge.newest(current: current, heldAtStart: heldAtStart ?? Set(current.map(\.uuid)),
                                            fetched: messages)
        transcripts[key] = merged.messages
        return merged.keptOlder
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
        threads.filter { $0.projectID == projectId }
    }

    /// A project's groups, by `order`.
    func groups(inProject projectId: String) -> [ThreadGroup] {
        groups.filter { $0.projectID == projectId }.sorted { ($0.order, $0.name) < ($1.order, $1.name) }
    }

    func group(_ id: String) -> ThreadGroup? { groups.first { $0.id == id } }

    /// A thread's child terminals, oldest first.
    func terminals(forThread threadId: String) -> [AuxTerminal] {
        terminals.filter { $0.threadID == threadId }.sorted { $0.createdAt < $1.createdAt }
    }

    func agents(forThread threadId: String) -> [Agent] {
        agents.filter { $0.threadID == threadId }
    }

    func pendingPermission(forThread threadId: String) -> PermissionRequest? {
        permissions.filter { $0.threadID == threadId && $0.status == .pending }.min { $0.createdAt < $1.createdAt }
    }

    /// Lanes of the thread's project: the thread's own lanes first, then unattributed ones, then other threads'.
    func lanes(forThread threadId: String) -> [Lane] {
        guard let thread = thread(threadId) else { return [] }
        func rank(_ l: Lane) -> Int { l.threadID == threadId ? 0 : l.threadID == nil ? 1 : 2 }
        return lanes.filter { $0.projectID == thread.projectID }
            .sorted { a, b in
                if rank(a) != rank(b) { return rank(a) < rank(b) }
                return a.worktreePath < b.worktreePath
            }
    }
}

enum MediaSource: String, Sendable {
    case block, file
}

/// Transcript paging (GET /v1/threads/:id/transcript serves the newest page first, `nextCursor` the one before):
/// how a fetched page goes together with what a client already holds.
enum TranscriptMerge {
    struct Merged {
        var messages: [TranscriptMessage]
        /// Older history in front of the fetched page was kept (it overlaps the page, so nothing is missing between).
        var keptOlder: Bool
    }

    /// `held`: what was held when the fetch started, in transcript order. `fetched`: the newest page, oldest first.
    /// `streamed`: messages that arrived through the event stream while the fetch ran (always newer than the page
    /// unless it has them).
    ///
    /// Only `held` can prove continuity: held messages before the first one the page also has are older history and
    /// stay in front (`keptOlder`). Without that overlap the held history is from before a gap and is dropped (the
    /// page's cursor reloads it), even when a streamed message also appears on the page. Held messages behind the
    /// overlap that the page lacks were superseded (a rewound conversation) and are dropped, unless they are not older
    /// than the page. Streamed messages the page lacks go behind it.
    static func newest(held: [TranscriptMessage], fetched: [TranscriptMessage], streamed: [TranscriptMessage] = []) -> Merged {
        guard let last = fetched.last else {
            var seen = Set(held.map(\.uuid))
            return Merged(messages: held + streamed.filter { seen.insert($0.uuid).inserted }, keptOlder: !held.isEmpty)
        }
        let known = Set(fetched.map(\.uuid))
        var older: ArraySlice<TranscriptMessage> = []
        var behind: [TranscriptMessage]
        if let first = held.firstIndex(where: { known.contains($0.uuid) }) {
            older = held[..<first]
            behind = held[first...].filter { $0.ts >= last.ts }
        } else {
            behind = held.filter { $0.ts >= last.ts }
        }
        var seen = known.union(older.map(\.uuid))
        behind = (behind + streamed).filter { seen.insert($0.uuid).inserted }
        return Merged(messages: Array(older) + fetched + behind, keptOlder: !older.isEmpty)
    }

    /// The same for a store that kept receiving events during the fetch: `current` is what it holds now,
    /// `heldAtStart` the uuids it held when the fetch started. Messages behind the last of those streamed in.
    static func newest(current: [TranscriptMessage], heldAtStart: Set<String>, fetched: [TranscriptMessage]) -> Merged {
        let split = current.lastIndex { heldAtStart.contains($0.uuid) }.map { $0 + 1 } ?? 0
        return newest(held: Array(current[..<split]), fetched: fetched, streamed: Array(current[split...]))
    }

    /// An older page in front of what is held (duplicates dropped).
    static func older(_ page: [TranscriptMessage], before cached: [TranscriptMessage]) -> [TranscriptMessage] {
        let known = Set(cached.map(\.uuid))
        return page.filter { !known.contains($0.uuid) } + cached
    }
}


// MARK: - Jobs (QA P1: removing a large project answered nothing)

/// What `DELETE /v1/projects/:id` answered: done (200), or a job that goes on (202 `JobAccepted`).
enum ProjectDeleteAnswer: Sendable {
    case done(DeleteProjectResponse?)
    case job(Job)

    /// 202 → the job; anything else 2xx → the receipt (nil when the body is not one).
    static func decode(status: Int, data: Data) -> ProjectDeleteAnswer {
        if status == 202, let accepted = try? JSONDecoder().decode(JobAccepted.self, from: data) { return .job(accepted.job) }
        if let job = try? JSONDecoder().decode(JobAccepted.self, from: data) { return .job(job.job) }
        return .done(try? JSONDecoder().decode(DeleteProjectResponse.self, from: data))
    }
}

extension Job: @unchecked Sendable {}

extension Job {
    var isFinished: Bool { state != .running }

    /// 0…1 for a progress bar (nil while the total is unknown).
    var fraction: Double? {
        guard progress.total > 0 else { return nil }
        return min(1, Double(progress.done) / Double(progress.total))
    }

    /// "Removing threads: 12 of 195 · fix cart".
    var progressText: String {
        let p = progress
        var text = p.total > 0 ? "Removing threads: \(p.done) of \(p.total)" : "Removing…"
        if let c = p.current, !c.isEmpty { text += " · \(c)" }
        return text
    }

    /// The failure as a sentence: what was removed before it stays removed.
    var failureText: String {
        let why = error.map { HumanError.sentence(HumanError.stripIds($0.message)) } ?? "The removal stopped."
        return "\(why) What was removed before that stays removed; Retry continues with the rest."
    }
}

/// Follows a job to its end: `job.updated` events update it (`update`), and a poll every `interval` covers a dropped
/// event stream or a reconnect (a daemon restart ends a running job `failed`). Gives up after `limit`.
enum JobFollower {
    static func follow(_ job: Job, interval: Duration = .seconds(1), limit: Duration = .seconds(1800),
                       fetch: @escaping @Sendable (String) async throws -> Job,
                       latest: @escaping @MainActor () -> Job?,
                       update: @escaping @MainActor (Job) -> Void) async -> Job {
        var current = job
        let clock = ContinuousClock()
        let start = clock.now
        while !current.isFinished, clock.now - start < limit, !Task.isCancelled {
            try? await Task.sleep(for: interval)
            if let pushed = await latest(), pushed.updatedAt >= current.updatedAt { current = pushed }
            if current.isFinished { break }
            if let fetched = try? await fetch(current.id), fetched.updatedAt >= current.updatedAt {
                current = fetched
                await update(fetched)
            }
        }
        return current
    }
}
