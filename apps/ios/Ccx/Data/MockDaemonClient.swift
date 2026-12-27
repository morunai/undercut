import CoreGraphics
import Foundation

/// In-memory daemon used until the real daemon (apps/daemon) is reachable.
/// Simulates status changes, subagents, background shells, statusline ticks,
/// a pending permission request, and replies to prompts. Emits the same event
/// kinds as the protocol (`Event` union), through the shared `DaemonState` reducer.
actor MockDaemonClient: DaemonClient {
    struct Options: Sendable {
        /// `.demo` plays a scripted sequence of events; `.none` keeps state frozen (screenshots, tests).
        var script: MockScript = .demo
        /// How long the mock "Claude" takes to answer a prompt / approved tool.
        var replyDelay: Duration = .milliseconds(1400)
        /// Between the lines of a reply that streams in.
        var lineDelay: Duration = .milliseconds(250)
        /// Simulate the daemon going away this long after the first subscriber (offline banner, retry).
        var offlineAfter: Duration?
        /// Serve transcripts in pages of this many messages, newest first, like the daemon (nil: all at once).
        var transcriptPageSize: Int?
        var uploadDelay: Duration = .zero
        /// Before a new thread or a fork is there.
        var createDelay: Duration = .zero
        /// New threads are refused.
        var refusesNew = false
        /// Before a page of a transcript is there.
        var transcriptDelay: Duration = .zero
        /// Each prompt starts a long turn: many steps with screens of text between them, quickly.
        var longTurns = false
        /// Refuses the first handoff, as when the conversation went on meanwhile.
        var refusesHandoff = false
        /// The agent that takes over asks something in its terminal first, and nobody answers.
        var asksFirst = false
    }

    nonisolated let label = "Mock daemon"

    private var state: DaemonState
    private let options: Options
    private var subscribers: [UUID: AsyncStream<DaemonEvent>.Continuation] = [:]
    private var scriptTask: Task<Void, Never>?
    private var seq = 0
    private var offline = false

    init(fixture: MockFixture = .standard(), options: Options = .init()) {
        self.state = fixture.state
        self.options = options
    }

    deinit {
        scriptTask?.cancel()
    }

    // MARK: DaemonClient

    func fetchState() async throws -> StateSnapshot {
        if offline { throw DaemonClientError.http(status: 503, code: "unavailable", message: "The mock daemon went away.") }
        return state.snapshot
    }

    func events() async -> AsyncStream<DaemonEvent> {
        let (stream, continuation) = AsyncStream.makeStream(of: DaemonEvent.self, bufferingPolicy: .bufferingNewest(512))
        if offline {
            continuation.finish()
            return stream
        }
        let id = UUID()
        subscribers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.unsubscribe(id) }
        }
        startScriptIfNeeded()
        return stream
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] {
        state.transcripts[TranscriptKey(threadId: threadId, agentId: agentId)] ?? []
    }

    /// Pages like the daemon when `options.transcriptPageSize` is set (the cursor is the index of the page's
    /// first message); otherwise the whole transcript in one page.
    func fetchTranscriptPage(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage {
        try await fetchTranscriptPage(TranscriptKey(threadId: threadId, agentId: agentId), cursor: cursor)
    }

    func fetchTranscriptPage(_ key: TranscriptKey, cursor: String?) async throws -> TranscriptPage {
        let (threadId, agentId) = (key.threadId, key.agentId)
        if options.transcriptDelay > .zero { try await Task.sleep(for: options.transcriptDelay) }
        let all = state.transcripts[key] ?? []
        let session = key.sessionId ?? state.thread(threadId)?.activeSessionID ?? ""
        guard let size = options.transcriptPageSize, size > 0 else {
            return TranscriptPage(agentID: agentId, messages: cursor == nil ? all : [], nextCursor: nil, sessionID: session,
                                  threadID: threadId)
        }
        let end = cursor.flatMap(Int.init).map { min($0, all.count) } ?? all.count
        let start = max(0, end - size)
        return TranscriptPage(agentID: agentId, messages: Array(all[start..<end]), nextCursor: start > 0 ? String(start) : nil,
                              sessionID: session, threadID: threadId)
    }

    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data {
        throw MockError.unknownThread(threadId)  // the mock transcripts carry no images
    }

    /// Files whose name says so are there: `chart.png`, `notes.md`; `slow.mov` takes its time.
    func statFile(_ path: String) async throws -> PathStatResponse {
        if path.contains("gone") { throw DaemonClientError.http(status: 404, code: "not_found", message: nil) }
        return PathStatResponse(kind: path.hasSuffix("/") || (path as NSString).pathExtension.isEmpty ? .dir : .file, modifiedAt: 0,
                                path: path, size: path.contains("large") ? 80_000_000 : 1_000)
    }

    func fetchFile(_ path: String, progress: @escaping @Sendable (Double) -> Void) async throws -> URL {
        for step in 1...(path.contains("slow") ? 40 : 2) {
            try await Task.sleep(for: .milliseconds(100))
            progress(Double(step) / 40)
        }
        let name = (path as NSString).lastPathComponent
        let data = name.hasSuffix(".pdf") ? Self.samplePDF() : MacFile.isMedia(name) ? await Attachments.sampleImage() : nil
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try (data ?? Data("Kept on the Mac.\n".utf8)).write(to: file)
        return try MacFile.keep(file, name: name)
    }

    private static func samplePDF() -> Data {
        let data = NSMutableData()
        var page = CGRect(x: 0, y: 0, width: 420, height: 595)
        guard let to = CGDataConsumer(data: data), let ctx = CGContext(consumer: to, mediaBox: &page, nil) else { return Data() }
        ctx.beginPDFPage(nil)
        for (i, width) in [260, 340, 340, 180].enumerated() {
            ctx.setFillColor(gray: i == 0 ? 0.2 : 0.75, alpha: 1)
            ctx.fill(CGRect(x: 40, y: 520 - i * 34, width: width, height: 14))
        }
        ctx.endPDFPage()
        ctx.closePDF()
        return data as Data
    }

    /// Texts sent with `asCommand` (tests: the slash-command path).
    private(set) var sentCommands: [String] = []

    func sendPrompt(threadId: String, text: String, asCommand: Bool) async throws -> PromptResponse {
        guard asCommand else { return try await sendPrompt(threadId: threadId, text: text) }
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if thread.isUnmanaged { throw MockError.readOnly(threadId) }
        sentCommands.append(text)
        return PromptResponse(delivery: .submitted, ok: true)
    }

    /// Uploads (tests): name and size of each file sent.
    private(set) var uploads: [(name: String, bytes: Int)] = []
    /// Errors for the next uploads, one each (tests).
    private var uploadFailures: [any Error] = []

    func failUploads(_ errors: [any Error]) { uploadFailures = errors }

    /// Like the daemon: a fresh folder per upload under the uploads folder, the name kept.
    func upload(fileAt file: URL, name: String, threadId: String?) async throws -> String {
        if options.uploadDelay > .zero { try await Task.sleep(for: options.uploadDelay) }
        if !uploadFailures.isEmpty { throw uploadFailures.removeFirst() }
        let size = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        uploads.append((name, size))
        return "~/.ccx/uploads/\(threadId ?? "drops")/\(uploads.count)/\(name)"
    }

    /// Like the daemon: same project, not itself, not under one of its own descendants; `nil` = top level and
    /// remembered (`userDetached`).
    func setThreadIcon(threadId: String, kind: String?) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        let icon = kind.map { JSONValue.object(["kind": .string($0), "setBy": .string("user")]) }
        emit(.threadUpserted(thread.patched(["icon": icon])))
    }

    func markThreadRead(threadId: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        emit(.threadUpserted(thread.patched(["unread": nil])))
    }

    func setThreadDone(threadId: String, done: Bool) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        emit(.threadUpserted(thread.with(status: done ? .done : .idle, at: Date.now.epochMs)))
    }

    func moveThread(threadId: String, parentThreadId: String?) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if let parentThreadId {
            guard let parent = state.thread(parentThreadId), parent.projectID == thread.projectID, parent.id != thread.id else {
                throw DaemonClientError.http(status: 400, code: "bad_request", message: "cannot nest under \(parentThreadId)")
            }
            var p: CcxThread? = parent
            while let cur = p {
                if cur.id == thread.id {
                    throw DaemonClientError.http(status: 400, code: "bad_request", message: "cannot nest under its own descendant")
                }
                p = cur.parentThreadID.flatMap { state.thread($0) }
            }
            // Nesting puts it, and everything below it, in the new tree's group.
            let group = root(of: parent).groupID
            emit(.threadUpserted(thread.patched(["parentThreadId": .string(parentThreadId), "userDetached": nil])))
            regroup(tree: thread.id, to: group)
        } else {
            emit(.threadUpserted(thread.patched(["parentThreadId": nil, "userDetached": .bool(true)])))
        }
    }

    /// Like Claude Code: a prompt sent while it works waits, and is read when the turn ends or is stopped.
    private var queue: [String: [String]] = [:]
    /// Counts the turns stopped: a reply under way ends with its own.
    private var turns: [String: Int] = [:]

    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse {
        guard let thread = state.thread(threadId), thread.status == .working, !asCommand else {
            return try await sendPrompt(threadId: threadId, text: text, asCommand: asCommand)
        }
        guard let whileWorking else {
            throw DaemonClientError.http(status: 409, code: "conflict",
                                         message: "thread \(threadId) is working; prompts are accepted when idle")
        }
        queue[threadId, default: []].append(text)
        guard whileWorking == .interrupt else { return PromptResponse(delivery: .queued, ok: true) }
        try await interruptThread(threadId: threadId)
        return PromptResponse(delivery: .submitted, ok: true)
    }

    func interruptThread(threadId: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        guard thread.status == .working else { return }
        turns[threadId, default: 0] += 1
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [message(thread, .user, "[Request interrupted by user]")]))
        emit(.threadActivity(threadId: threadId, activity: nil))
        emit(.threadStatus(threadId: threadId, status: .idle))
        try await readQueue(threadId)
    }

    func listModels() async throws -> [ClaudeModel] { MockFixture.models }
    func listModels(ofThread threadId: String) async throws -> [ClaudeModel] { MockFixture.codexModels }

    /// Asks before another model, as Claude Code does once there is a conversation.
    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse {
        try? await Task.sleep(for: .milliseconds(300))
        guard let line = state.statuslines[threadId] else { throw MockError.unknownThread(threadId) }
        if request.model != nil, request.confirm != true {
            return SetModelResponse(applied: false, confirm: "Your next response will be slower and use more tokens. This conversation is cached for the current model.")
        }
        var changes: [String: JSONValue?] = [:]
        if let model = MockFixture.models.first(where: { $0.id == request.model }) {
            changes["model"] = .string(ModelChoice.words(model).title)
            changes["modelId"] = model.modelID.map(JSONValue.string)
        }
        if let effort = request.effort { changes["effort"] = .string(effort) }
        emit(.statusline(line.patched(changes)))
        return SetModelResponse(applied: true, confirm: nil)
    }

    func capabilities() async throws -> Set<String> { state.availableAgents.isEmpty ? [] : MockFixture.capabilities }
    func listAgents() async throws -> [AgentInfo] { state.availableAgents }

    /// What came with a handoff (tests).
    private(set) var handoffs: [HandoffRequest] = []
    private var refusals = 0

    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if options.replyDelay > .zero { try? await Task.sleep(for: .milliseconds(400)) }
        let working = thread.status == .working || refusals > 0
        var warnings = working ? [HandoffWarning(kind: "working", text: "\(thread.agentName) is working. It is stopped first.")] : []
        if threadId == MockFixture.Codex.limit {
            warnings.append(HandoffWarning(kind: "sameFolder", text: "“Upgrade to Next 16” works in this folder too. Both may change the same files."))
        }
        return HandoffPreview(digest: "d\(refusals)", from: thread.agentId, recipient: agent == "codex" ? "OpenAI" : "Anthropic",
                              removedSecrets: threadId == MockFixture.Codex.limit ? 2 : 0, resumes: thread.handoff.map { $0.from == agent },
                              text: MockFixture.handoffText(from: CodingAgent.product(thread.agent), title: thread.title),
                              threadID: threadId, to: agent, warnings: warnings)
    }

    func handOff(threadId: String, _ request: HandoffRequest) async throws -> CcxThread {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if options.replyDelay > .zero { try? await Task.sleep(for: .milliseconds(600)) }
        if options.refusesHandoff, refusals == 0 {
            refusals += 1
            throw DaemonClientError.http(status: 409, code: "conflict", message: "The conversation has changed. Read the new text first.")
        }
        handoffs.append(request)
        let old = thread.activeSessionID ?? "ses_\(threadId)", new = "ses_\(UUID().uuidString.prefix(6))"
        var handoff: [String: JSONValue] = ["from": .string(thread.agentId), "to": .string(request.to), "at": .number(Double(Date.now.epochMs)),
                                            "state": .string("starting"), "sessionId": .string(old)]
        let main = TranscriptKey(threadId: threadId, agentId: nil)
        state.transcripts[TranscriptKey(threadId: threadId, agentId: nil, sessionId: old)] = state.transcripts[main]
        state.transcripts[main] = nil
        let started = thread.patched(["agent": request.to == "claude" ? nil : .string(request.to), "handoff": .object(handoff), "activeSessionId": nil, "unread": nil])
        emit(.threadUpserted(started))
        if options.asksFirst {
            let asks = started.patched(["status": .string("needs_input"), "pendingInput": .object([
                "kind": .string("terminal"), "text": .string("A question before it starts, usually whether you trust this folder"), "since": .number(Double(Date.now.epochMs))])])
            emit(.threadUpserted(asks))
            return asks
        }
        let text = MockFixture.handoffText(from: CodingAgent.product(thread.agent), title: thread.title)
            + (request.note.map { "\n\nThe user adds:\n\($0)" } ?? "")
        handoff["state"] = .string("done")
        Task { [options, handoff] in
            try? await Task.sleep(for: options.replyDelay * 2)
            guard let now = state.thread(threadId), now.isHandingOver else { return }
            let taken = now.patched(["handoff": .object(handoff), "activeSessionId": .string(new), "status": .string("working")])
            emit(.threadUpserted(taken))
            emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [message(taken, .user, text)], sessionId: new))
            try? await Task.sleep(for: options.replyDelay)
            emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [message(taken, .assistantText, "Mình đã đọc phần trước. Phần sửa đã xong, còn thiếu test. Mình viết test bây giờ.")],
                                     sessionId: new))
            emit(.threadStatus(threadId: threadId, status: .idle))
        }
        return started
    }

    func undoHandoff(threadId: String) async throws -> CcxThread {
        guard let thread = state.thread(threadId), let handoff = thread.handoff else { throw MockError.unknownThread(threadId) }
        let back = TranscriptKey(threadId: threadId, agentId: nil, sessionId: handoff.sessionID)
        state.transcripts[TranscriptKey(threadId: threadId, agentId: nil)] = state.transcripts[back]
        let undone = thread.patched(["agent": handoff.from == "claude" ? nil : .string(handoff.from), "handoff": nil, "status": .string("idle"), "pendingInput": nil,
                                     "activeSessionId": .string(handoff.sessionID)])
        emit(.threadUpserted(undone))
        return undone
    }

    private func readQueue(_ threadId: String) async throws {
        guard let next = queue[threadId], !next.isEmpty else { return }
        queue[threadId] = nil
        for text in next { _ = try await sendPrompt(threadId: threadId, text: text) }
    }

    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if thread.isUnmanaged { throw MockError.readOnly(threadId) }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return PromptResponse(delivery: nil, ok: true) }
        let launched = thread.status == .exited || thread.status == .dormant
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [message(thread, .user, trimmed)]))
        emit(.threadStatus(threadId: threadId, status: .working))

        let delay = options.replyDelay
        let turn = turns[threadId, default: 0]
        Task { [weak self] in
            try? await Task.sleep(for: delay)
            await self?.finishReply(threadId: threadId, prompt: trimmed, turn: turn)
        }
        return PromptResponse(delivery: launched ? .launched : .submitted, ok: true)
    }

    func answer(_ request: PermissionRequest, _ answers: [String: String]) async throws {
        try await decide(request, decision: .allow)
    }

    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {
        guard let current = state.permissions.first(where: { $0.id == request.id }),
              let thread = state.thread(current.threadID) else { throw MockError.unknownPermission(request.id) }
        // Same binding as the daemon: id + threadId + inputDigest (ADR 0002 D15).
        guard current.threadID == request.threadID, current.inputDigest == request.inputDigest else {
            throw MockError.digestMismatch(request.id)
        }
        let settled = current.patched([
            "status": .string(decision == .allow ? PermissionStatus.allowed.rawValue : PermissionStatus.denied.rawValue),
            "decidedBy": .string(PermissionDecidedBy.remote.rawValue),
            "resolvedAt": .number(Double(Date.now.epochMs)),
        ])
        emit(.permission(settled))

        let toolUseId = state.transcripts[TranscriptKey(threadId: thread.id, agentId: nil)]?
            .last(where: { $0.kind == .toolUse && $0.name == current.toolName })?.toolUseID
        switch decision {
        case .allow:
            emit(.threadStatus(threadId: thread.id, status: .working))
            let delay = options.replyDelay
            Task { [weak self] in
                try? await Task.sleep(for: delay)
                await self?.finishApprovedTool(threadId: thread.id, toolUseId: toolUseId)
            }
        case .deny:
            emit(.transcriptAppended(threadId: thread.id, agentId: nil, messages: [
                toolResult(thread, "The user doesn't want to proceed with this tool use. The tool use was rejected.",
                           toolUseId: toolUseId, isError: true),
            ]))
            emit(.threadStatus(threadId: thread.id, status: .idle))
        }
    }

    func openThread(threadId: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if thread.isUnmanaged { throw MockError.readOnly(threadId) }
        guard thread.status == .exited || thread.status == .dormant else { return }
        emit(.threadUpserted(thread.patched(["status": .string(ThreadStatus.idle.rawValue), "exitCode": nil,
                                             "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    func trustThread(threadId: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        guard thread.awaitingTrust == true else { throw MockError.noTrustDialog(threadId) }
        emit(.threadUpserted(thread.patched(["awaitingTrust": nil, "status": .string(ThreadStatus.idle.rawValue),
                                             "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    func adoptThread(threadId: String, force: Bool) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        emit(.threadUpserted(thread.patched(["unmanaged": nil, "tmuxWindow": .string(threadId),
                                             "status": .string(ThreadStatus.idle.rawValue),
                                             "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?) async throws -> CcxThread {
        try await createThread(projectId: projectId, kind: kind, worktree: worktree, branch: branch, groupId: groupId, agent: nil)
    }

    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?, agent: String?) async throws -> CcxThread {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        try? await Task.sleep(for: options.createDelay)
        if options.refusesNew {
            throw DaemonClientError.http(status: 503, code: "unavailable", message: "No free terminal is left. Close one you don't use.")
        }
        if let groupId, state.group(groupId)?.projectID != projectId {
            throw DaemonClientError.http(status: 400, code: "bad_request", message: "group \(groupId) is not in this project")
        }
        let id = "thr_new_\(UUID().uuidString.prefix(6).lowercased())"
        let now = Date.now.epochMs
        let threadKind: ThreadKind = kind == .terminal ? .terminal : kind == .issue ? .issue : .task
        let branchName: String? = switch branch {
        case .new(let name, _, _)?: name
        case .existing(let name)?: name.hasPrefix("origin/") ? String(name.dropFirst(7)) : name
        case .folder?: "spike/external"
        case nil: worktree ? "ccx/\(id)" : "main"
        }
        var thread = Make.thread(id: id, project: projectId, title: kind == .terminal ? "Terminal" : "New thread",
                                 kind: threadKind, status: .idle, createdAt: now, updatedAt: now,
                                 branch: branchName, cwd: {
                                     if case .folder(let path)? = branch { return path }
                                     return worktree || branch != nil ? nil : project.repoPath
                                 }())
        thread = thread.patched(["titleSource": .string(TitleSource.titleSourceDefault.rawValue),
                                 "canFork": .bool(false), "resumable": .bool(false)])
        if kind == .terminal {
            thread = thread.patched(["claudeRunning": .bool(false), "title": .string("zsh — \(project.name)"),
                                     "titleSource": .string(TitleSource.job.rawValue)])
        }
        if worktree, branch.map({ if case .folder = $0 { false } else { true } }) ?? true {
            thread = thread.patched(["ownsWorktree": .bool(true),
                                     "ownsBranch": .bool(branch.map { if case .new = $0 { true } else { false } } ?? true)])
        }
        if let groupId { thread = thread.patched(["groupId": .string(groupId)]) }
        if let agent { thread = thread.patched(["agent": .string(agent)]) }
        emit(.threadUpserted(thread))
        return thread
    }

    /// Branches of the mock repos: `main` checked out in the project folder, threads' branches in their worktrees,
    /// a few remote-only ones. `query` filters like the daemon's `?q=`.
    func listBranches(projectId: String, query: String) async throws -> BranchList {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        let now = Date.now.epochMs
        let inUse = Dictionary(state.threads(inProject: projectId).compactMap { t in
            t.branch.flatMap { $0 == "main" ? nil : ($0, t.worktreePath ?? "") }
        }, uniquingKeysWith: { a, _ in a })
        let subjects = ["Merge pull request #212 from fix/flaky-e2e", "Bump version to 0.3.0-rc1", "Cut 0.3 release branch",
                        "Try Ghostty's renderer for big outputs", "Bump SwiftTerm to 1.11.2"]
        var local = ["main", "develop", "release/0.3", "spike/ghostty-renderer", "chore/bump-swiftterm"]
        local += inUse.keys.filter { !local.contains($0) }.sorted()
        var all = local.enumerated().map { i, name in
            BranchInfo(name: name, checkedOutAt: name == "main" ? project.repoPath : inUse[name],
                       lastCommitAt: now - (i + 1) * 3_600_000 * (i < 2 ? 1 : 6), subject: i < subjects.count ? subjects[i] : nil)
        }
        all.append(BranchInfo(name: "spike/external", checkedOutAt: "/Users/me/code/undercut-spike", lastCommitAt: now - 30 * 3_600_000,
                              subject: "Worktree made by hand", external: true))
        all += ["origin/main", "origin/feat/passkeys-ui", "origin/fix/flaky-e2e"].enumerated().map { i, name in
            BranchInfo(name: name, isRemote: true, lastCommitAt: now - (i + 2) * 5_400_000, hasLocal: name == "origin/main")
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ListBranchesResponse(branches: all.filter { q.isEmpty || $0.name.lowercased().contains(q) }, currentHead: "main",
                                    defaultBranch: "main", projectID: projectId, suggested: nil, truncated: false)
    }

    func forkThread(threadId: String) async throws -> CcxThread {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        guard thread.canFork != false else {
            throw DaemonClientError.http(status: 409, code: "conflict",
                                         message: "Nothing to fork yet: Claude has not started a conversation in this thread.")
        }
        try? await Task.sleep(for: options.createDelay)
        let now = Date.now.epochMs
        // Forks follow their root's group (api-changes §10).
        let fork = Make.thread(id: "thr_fork_\(UUID().uuidString.prefix(6).lowercased())", project: thread.projectID,
                               title: "\(thread.title) (fork)", kind: .fork, status: .idle, createdAt: now, updatedAt: now,
                               parent: thread.id, branch: thread.branch, cwd: thread.cwd, groupId: root(of: thread).groupID)
        emit(.threadUpserted(fork))
        return fork
    }

    /// Typed commands (tests). `claude…` starts claude in a terminal tab, like the shim reporting SessionStart.
    private(set) var typedCommands: [String] = []

    func typeIntoTerminal(threadId: String, command: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        typedCommands.append(command)
        guard command.hasPrefix("claude") else { return }
        emit(.threadUpserted(thread.patched(["claudeRunning": .bool(true), "lastExit": nil,
                                             "status": .string(ThreadStatus.idle.rawValue),
                                             "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    func createTerminal(threadId: String) async throws -> AuxTerminal {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        let n = state.terminals(forThread: threadId).count + 1
        let t = MockFixture.auxTerminal(id: "trm_new_\(UUID().uuidString.prefix(6).lowercased())", thread: thread.id,
                                        title: "zsh — \(n)", cwd: thread.workingDirectory ?? "/", command: nil, ports: [],
                                        createdAt: Date.now.epochMs)
        emit(.terminalUpserted(t))
        return t
    }

    func renameTerminal(terminalId: String, title: String) async throws -> AuxTerminal {
        guard let t = state.terminals.first(where: { $0.id == terminalId }) else { throw MockError.unknownThread(terminalId) }
        let renamed = t.patched(["title": .string(title), "userTitle": .bool(true)])
        emit(.terminalUpserted(renamed))
        return renamed
    }

    func deleteTerminal(terminalId: String) async throws {
        guard state.terminals.contains(where: { $0.id == terminalId }) else { throw MockError.unknownThread(terminalId) }
        emit(.terminalRemoved(terminalId: terminalId))
    }

    func sizeControl(threadId: String) async throws -> SizeControlResponse {
        let mac = TerminalClient(clientID: "pty-mock-mac", cols: 119, deviceID: nil, remote: false, role: .primary, rows: 35)
        return SizeControlResponse(clients: [mac], controller: mac, threadID: threadId)
    }

    func threadDeletePreview(threadId: String, force: Bool) async throws -> ThreadDeletePreview {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        return Self.preview(thread, project: state.project(thread.projectID), threads: state.threads,
                            request: force ? DeleteThreadRequest.make(deleteBranch: true, discardChanges: true, removeWorktree: true) : nil)
    }

    /// Delete bodies received (tests).
    private(set) var deleteRequests: [String: DeleteThreadRequest] = [:]

    func projectDeletePreview(projectId: String) async throws -> ProjectDeletePreview {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        let previews = state.threads(inProject: projectId).map {
            Self.preview($0, project: project, threads: state.threads, request: nil)
        }
        return ProjectDeletePreview(
            deletedBranches: previews.compactMap { $0.branch?.action == .delete ? $0.branch?.name : nil },
            keptPaths: previews.compactMap { p in p.worktree.flatMap { $0.action == .keep && $0.reason != .mainRepo ? $0.path : nil } },
            lanes: state.lanes.filter { $0.projectID == projectId }.map(\.worktreePath), mainRepoTouched: false,
            name: project.name, projectID: projectId,
            removedPaths: previews.compactMap { $0.worktree?.action == .remove ? $0.worktree?.path : nil },
            repoPath: project.repoPath, requiresForce: !previews.isEmpty, threads: previews)
    }

    /// Threads whose worktree has uncommitted changes in the mock (3 files).
    static let dirtyThreads: Set<String> = [MockFixture.IDs.passkeys, MockFixture.IDs.recovery]

    /// What deleting `thread` with `request` would do, by the daemon's rules (final delete design): the project folder
    /// and branches ccx didn't create are never touched; by default a clean owned worktree is removed, a dirty one kept,
    /// a merged owned branch deleted, an unmerged one (open forks here, 2 commits ahead) kept.
    static func preview(_ thread: CcxThread, project: Project?, threads: [CcxThread],
                        request: DeleteThreadRequest?) -> ThreadDeletePreview {
        var processes: [DeleteProcess] = []
        let live = thread.status != .exited && thread.status != .dormant && !thread.isUnmanaged
        if thread.kind == .terminal {
            if live { processes.append(DeleteProcess(command: "-zsh", pid: 4242, what: .shell)) }
            if thread.claudeRunning == true { processes.append(DeleteProcess(command: "claude", pid: 4250, what: .claude)) }
        } else if live {
            processes.append(DeleteProcess(command: "claude --resume \(thread.activeSessionID ?? "")", pid: 4301, what: .claude))
        }
        let isMain = thread.workingDirectory == project?.repoPath || thread.branch == "main" || thread.branch == nil
        let unmerged = thread.kind == .fork && thread.status != .done
        let dirtyFiles = dirtyThreads.contains(thread.id) && !isMain ? 3 : 0
        var worktree: DeleteWorktreePlan?
        var branch: DeleteBranchPlan?
        if let path = thread.workingDirectory {
            if isMain {
                worktree = DeleteWorktreePlan.make(action: .keep, defaultChecked: false, dirtyFiles: nil, owned: false, path: path,
                                              reason: thread.isUnmanaged ? .notOwned : .mainRepo, reasonText: nil, sharedWith: nil)
                if let b = thread.branch {
                    branch = DeleteBranchPlan.make(action: .keep, aheadBy: nil, defaultChecked: false, merged: nil, name: b,
                                              owned: false, reason: .notOwned, reasonText: nil)
                }
            } else {
                let removeDefault = dirtyFiles == 0
                let remove = request?.removeWorktree ?? removeDefault
                let removed = remove && (dirtyFiles == 0 || request?.discardChanges == true)
                worktree = DeleteWorktreePlan.make(action: removed ? .remove : .keep, defaultChecked: removeDefault,
                                              dirtyFiles: dirtyFiles > 0 ? dirtyFiles : nil, owned: true, path: path,
                                              reason: removed ? nil : (dirtyFiles > 0 ? .dirty : .kept), reasonText: nil, sharedWith: nil)
                if let b = thread.branch {
                    let deleteDefault = !unmerged && removeDefault
                    let delete = (request?.deleteBranch ?? deleteDefault) && removed
                    branch = DeleteBranchPlan.make(action: delete ? .delete : .keep, aheadBy: unmerged ? 2 : 0,
                                              defaultChecked: deleteDefault, merged: !unmerged, name: b, owned: true,
                                              reason: delete ? nil : (!removed ? .worktreeKept : unmerged ? .unmerged : .kept),
                                              reasonText: nil)
                }
            }
        }
        let children = threads.filter { $0.parentThreadID == thread.id }.map(\.id)
        return ThreadDeletePreview.make(
            blocked: nil, branch: branch, childrenMovedToTopLevel: children,
            closesTab: !thread.isUnmanaged && thread.status != .dormant,
            conversationKept: thread.kind != .terminal || thread.claudeRunning == true,
            kind: thread.kind, mainRepoTouched: false, newWorktreeOwner: nil, processes: processes,
            requiresForce: false, threadID: thread.id, title: thread.title, worktree: worktree)
    }

    func renameThread(threadId: String, title: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        emit(.threadUpserted(thread.patched(["title": .string(title), "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    /// Like the daemon: the request (or the preview's defaults) decides; removing a dirty worktree without
    /// `discardChanges` is a 409.
    func deleteThread(threadId: String, force: Bool, request: DeleteThreadRequest?) async throws -> DeleteThreadResponse {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if let request { deleteRequests[threadId] = request }
        let effective = force ? DeleteThreadRequest.make(deleteBranch: true, discardChanges: true, removeWorktree: true) : request
        if effective?.removeWorktree == true, effective?.discardChanges != true, Self.dirtyThreads.contains(threadId) {
            throw DaemonClientError.http(status: 409, code: "worktree_dirty",
                                         message: "worktree has 3 uncommitted files: keep it, or discard the changes")
        }
        let plan = Self.preview(thread, project: state.project(thread.projectID), threads: state.threads, request: effective)
        emit(.threadRemoved(id: threadId))
        return DeleteThreadResponse.make(branch: plan.branch, branchDeleted: plan.branch?.action == .delete,
                                    keptWorktree: plan.worktree?.action == .keep && plan.worktree?.owned == true ? plan.worktree?.path : nil,
                                    stopped: plan.processes, threadID: threadId, windowKilled: plan.closesTab,
                                    worktree: plan.worktree, worktreeRemoved: plan.worktree?.action == .remove)
    }

    func takeoverThread(threadId: String, processes: [ProcessIdentity]) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        guard let elsewhere = thread.openElsewhere else {
            throw DaemonClientError.http(status: 409, code: "conflict", message: "The session is not open elsewhere.")
        }
        // Like the daemon: only the processes the user confirmed, else nothing is signalled.
        guard elsewhere.confirmedProcesses == processes else {
            throw DaemonClientError.http(status: 409, code: "conflict", message: "The processes changed since you confirmed; check again.")
        }
        emit(.threadUpserted(thread.patched(["openElsewhere": nil, "unmanaged": nil, "tmuxWindow": .string(threadId),
                                             "status": .string(ThreadStatus.idle.rawValue),
                                             "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    /// The made-up projects' folders, and two that are none yet.
    func listFolder(_ path: String) async throws -> DirListResponse {
        let home = "/Users/me"
        let path = path == "~" ? home : path
        let known = state.projects.filter { !$0.isHome }.map { $0.repoPath.replacingOccurrences(of: "~", with: home) }
            + ["\(home)/work/invoices", "\(home)/work/landing-page/assets", "\(home)/Downloads"]
        let prefix = path == "/" ? "/" : path + "/"
        let names = Set(known.filter { $0.hasPrefix(prefix) }.compactMap { $0.dropFirst(prefix.count).split(separator: "/").first.map(String.init) })
        guard !names.isEmpty || known.contains(path) else {
            throw DaemonClientError.http(status: 404, code: "not_found", message: "no such file or folder: \(path)")
        }
        return DirListResponse(entries: names.sorted().map { DirEntry(hidden: nil, kind: .dir, modifiedAt: nil, name: $0, size: nil) },
                               home: home, parent: path == "/" ? nil : (path as NSString).deletingLastPathComponent, path: path, truncated: false)
    }

    func addProject(path: String) async throws -> Project {
        if let project = state.projects.first(where: { $0.repoPath == path }) { return project }
        let project = Project.make(createdAt: Date.now.epochMs, id: "prj_new_\(UUID().uuidString.prefix(6).lowercased())", kind: .repo,
                                   name: (path as NSString).lastPathComponent, pinned: false, repoPath: path)
        emit(.projectUpserted(project))
        return project
    }

    func renameProject(projectId: String, name: String) async throws {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        emit(.projectUpserted(Project.make(createdAt: project.createdAt, id: project.id, kind: project.kind, name: name,
                                      pinned: project.pinned, repoPath: project.repoPath)))
    }

    func deleteProject(projectId: String, force: Bool) async throws -> ProjectDeleteAnswer {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        let count = state.threads(inProject: projectId).count
        if !force, count > 0 {
            throw DaemonClientError.http(status: 409, code: "conflict",
                                         message: "The project has \(count) thread\(count == 1 ? "" : "s").")
        }
        let preview = try await projectDeletePreview(projectId: projectId)
        emit(.projectRemoved(id: projectId))
        return .done(DeleteProjectResponse(keptPaths: preview.keptPaths, projectID: projectId, repoPath: project.repoPath, threads: []))
    }

    // MARK: Groups (api-changes §10)

    /// Like the daemon: unique name per project ignoring case (409), last in order, default colour = first unused.
    func createGroup(projectId: String, name: String, color: ThreadGroupColor?) async throws -> ThreadGroup {
        guard state.project(projectId) != nil else { throw MockError.unknownProject(projectId) }
        let existing = state.groups(inProject: projectId)
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 100 else {
            throw DaemonClientError.http(status: 400, code: "bad_request", message: "name must be 1-100 characters")
        }
        if existing.contains(where: { $0.name.compare(trimmed, options: .caseInsensitive) == .orderedSame }) {
            throw DaemonClientError.http(status: 409, code: "conflict", message: "a group named \(trimmed) exists already")
        }
        let group = ThreadGroup(collapsed: false, color: color ?? ThreadSections.defaultColor(existing: existing),
                                createdAt: Date.now.epochMs, id: "grp_\(UUID().uuidString.prefix(8).lowercased())",
                                name: trimmed, order: existing.count, projectID: projectId)
        emit(.groupUpserted(group))
        return group
    }

    /// Group PATCHes received (tests: collapse is stored on the daemon).
    private(set) var groupUpdates: [String: [UpdateGroupRequest]] = [:]

    func updateGroup(groupId: String, _ change: UpdateGroupRequest) async throws -> ThreadGroup {
        guard var group = state.group(groupId) else {
            throw DaemonClientError.http(status: 404, code: "not_found", message: "no group \(groupId)")
        }
        groupUpdates[groupId, default: []].append(change)
        let siblings = state.groups(inProject: group.projectID)
        if let name = change.name?.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard !name.isEmpty else { throw DaemonClientError.http(status: 400, code: "bad_request", message: "blank name") }
            if siblings.contains(where: { $0.id != groupId && $0.name.compare(name, options: .caseInsensitive) == .orderedSame }) {
                throw DaemonClientError.http(status: 409, code: "conflict", message: "a group named \(name) exists already")
            }
            group = group.patched(["name": .string(name)])
        }
        if let color = change.color { group = group.patched(["color": .string(color.rawValue)]) }
        if let collapsed = change.collapsed { group = group.patched(["collapsed": .bool(collapsed)]) }
        var shifted: [ThreadGroup] = []
        if let order = change.order {
            var ids = siblings.map(\.id).filter { $0 != groupId }
            ids.insert(groupId, at: min(max(order, 0), ids.count))
            for (i, id) in ids.enumerated() {
                if id == groupId {
                    group = group.patched(["order": .number(Double(i))])
                } else if let g = state.group(id), g.order != i {
                    shifted.append(g.patched(["order": .number(Double(i))]))
                }
            }
        }
        if group != state.group(groupId) { emit(.groupUpserted(group)) }
        for g in shifted { emit(.groupUpserted(g)) }
        return group
    }

    func deleteGroup(groupId: String) async throws -> DeleteGroupResponse {
        guard let group = state.group(groupId) else {
            throw DaemonClientError.http(status: 404, code: "not_found", message: "no group \(groupId)")
        }
        let members = state.threads.filter { $0.groupID == groupId }
        for t in members { emit(.threadUpserted(t.patched(["groupId": nil]))) }
        emit(.groupRemoved(groupId: groupId))
        for (i, g) in state.groups(inProject: group.projectID).enumerated() where g.order != i {
            emit(.groupUpserted(g.patched(["order": .number(Double(i))])))
        }
        return DeleteGroupResponse(groupID: groupId, projectID: group.projectID, threadIDS: members.map(\.id))
    }

    /// Like the daemon: moves the whole tree (root and every thread below it), also when called on a fork.
    func setThreadGroup(threadId: String, groupId: String?) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if let groupId, state.group(groupId)?.projectID != thread.projectID {
            throw DaemonClientError.http(status: 400, code: "bad_request", message: "group \(groupId) is not in this project")
        }
        regroup(tree: root(of: thread).id, to: groupId)
    }

    /// Top of `thread`'s `parentThreadId` chain.
    private func root(of thread: CcxThread) -> CcxThread {
        var cur = thread
        var seen: Set<String> = [thread.id]
        while let p = cur.parentThreadID, let parent = state.thread(p), seen.insert(p).inserted { cur = parent }
        return cur
    }

    /// `id` and everything below it into `groupId`; `thread.updated` for each thread whose group changed.
    private func regroup(tree id: String, to groupId: String?) {
        let ids = [id] + ThreadNesting.descendants(of: id, in: state.threads)
        for tid in ids {
            guard let t = state.thread(tid), t.groupID != groupId else { continue }
            emit(.threadUpserted(t.patched(["groupId": groupId.map(JSONValue.string)])))
        }
    }

    func openLaneShell(laneId: String) async throws {
        guard state.lanes.contains(where: { $0.id == laneId }) else { throw MockError.unknownLane(laneId) }
    }

    /// The mock has no tmux: the terminal tab says so.
    nonisolated func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }

    // MARK: Internals

    /// Test hook: push an arbitrary event through the reducer and to subscribers.
    func inject(_ event: DaemonEvent) { emit(event) }

    var currentState: DaemonState { state }

    private func unsubscribe(_ id: UUID) {
        subscribers[id] = nil
    }

    private func emit(_ event: DaemonEvent) {
        seq += 1
        state.seq = seq
        state.apply(event)
        for c in subscribers.values { c.yield(event) }
    }

    private func goOffline() {
        offline = true
        for c in subscribers.values { c.finish() }
        subscribers.removeAll()
    }

    private func startScriptIfNeeded() {
        if let after = options.offlineAfter, scriptTask == nil {
            let steps = options.script.steps
            scriptTask = Task { [weak self] in
                // The script's steps first, then the connection goes.
                for step in steps {
                    try? await Task.sleep(for: step.after)
                    await self?.run(step)
                }
                try? await Task.sleep(for: after)
                await self?.goOffline()
            }
            return
        }
        guard scriptTask == nil, !options.script.steps.isEmpty else { return }
        let steps = options.script.steps
        let loopTick = options.script.statuslineTick
        scriptTask = Task { [weak self] in
            for step in steps {
                try? await Task.sleep(for: step.after)
                guard !Task.isCancelled, let self else { return }
                await self.run(step)
            }
            guard let loopTick else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: loopTick)
                guard let self else { return }
                await self.tickStatuslines()
            }
        }
    }

    private func run(_ step: MockScript.Step) {
        for e in step.events(state) { emit(e) }
    }

    private func tickStatuslines() {
        for (_, line) in state.statuslines {
            guard state.thread(line.threadID)?.status == .working else { continue }
            let ctx = min(99, (line.contextPct ?? 0) + 1)
            emit(.statusline(line.patched([
                "contextPct": .number(ctx), "contextTokens": .number((ctx * 2000).rounded()),
                "costUsd": .number((line.costUsd ?? 0) + 0.03), "updatedAt": .number(Double(Date.now.epochMs)),
            ])))
        }
    }

    private func finishReply(threadId: String, prompt: String, turn: Int) async {
        guard turns[threadId, default: 0] == turn, let thread = state.thread(threadId) else { return }
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [
            message(thread, .thinking, "The user sent a prompt from the phone. Acknowledge it and continue the current plan."),
        ]))
        if options.longTurns { await work(thread, turn: turn) }
        guard turns[threadId, default: 0] == turn else { return }
        let lines = ["On it — \"\(prompt.prefix(80))\". I'll report back here when it's done.\n", "\n", "What happens next:\n", "\n",
                     "- Read the failing test\n", "- Fix the **smallest** thing that makes it pass\n", "- Run the whole suite"]
        let id = UUID().uuidString
        for (n, line) in lines.enumerated() {
            guard turns[threadId, default: 0] == turn else { return }
            emit(.transcriptPartial(LivePart(threadId: threadId, sessionId: thread.activeSessionID ?? "ses_\(threadId)", messageId: id,
                                             part: n, text: line, isFinal: n == lines.count - 1)))
            try? await Task.sleep(for: options.lineDelay)
        }
        guard turns[threadId, default: 0] == turn else { return }
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [message(thread, .assistantText, lines.joined())]))
        if let line = state.statuslines[threadId] {
            emit(.statusline(line.patched([
                "contextPct": .number(min(99, (line.contextPct ?? 0) + 2)),
                "costUsd": .number((line.costUsd ?? 0) + 0.12),
            ])))
        }
        emit(.threadActivity(threadId: threadId, activity: nil))
        emit(.threadStatus(threadId: threadId, status: .idle))
        if let t = state.thread(threadId) {
            emit(.threadUpserted(t.patched(["unread": .object(["at": .number(Double(Date.now.epochMs)),
                                                               "text": .string("Run the whole suite")])])))
        }
        try? await readQueue(threadId)
    }

    private func work(_ thread: CcxThread, turn: Int) async {
        for step in 1...12 {
            guard turns[thread.id, default: 0] == turn else { return }
            let id = "mock_step_\(UUID().uuidString)"
            emit(.transcriptAppended(threadId: thread.id, agentId: nil, messages: [
                Make.message(.toolUse, uuid: nextUuid(thread), session: thread.activeSessionID ?? "ses_\(thread.id)", agentId: nil,
                             ts: Date.now.epochMs, name: "Bash", toolUseId: id,
                             input: ["command": .string("bun test --filter step\(step)"), "description": .string("Ran the tests for step \(step)")]),
                toolResult(thread, "42 pass\n0 fail", toolUseId: id, isError: false),
            ]))
            try? await Task.sleep(for: options.lineDelay)
            guard step.isMultiple(of: 3) else { continue }
            let paragraph = "Step \(step) is done: the socket is reused, the token is cached, and the health check is skipped while the last answer is fresh."
            emit(.transcriptAppended(threadId: thread.id, agentId: nil, messages: [
                message(thread, .assistantText, Array(repeating: paragraph, count: 7).joined(separator: "\n\n")),
            ]))
            try? await Task.sleep(for: options.lineDelay)
        }
    }

    private func finishApprovedTool(threadId: String, toolUseId: String?) {
        guard let thread = state.thread(threadId) else { return }
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [
            toolResult(thread, "Loaded dev.ccx.daemon (pid 48213)", toolUseId: toolUseId, isError: false),
            message(thread, .assistantText, "The launch agent is loaded and `KeepAlive` is on. Killing the daemon now restarts it within a second."),
        ]))
        emit(.threadStatus(threadId: threadId, status: .idle))
    }

    private func nextUuid(_ thread: CcxThread) -> String {
        seq += 1
        return "mock_\(thread.id)_\(seq)_\(UUID().uuidString.prefix(6))"
    }

    private func message(_ thread: CcxThread, _ kind: TranscriptMessageKind, _ text: String) -> TranscriptMessage {
        Make.message(kind, uuid: nextUuid(thread), session: thread.activeSessionID ?? "ses_\(thread.id)", agentId: nil,
                     ts: Date.now.epochMs, text: text)
    }

    private func toolResult(_ thread: CcxThread, _ content: String, toolUseId: String?, isError: Bool) -> TranscriptMessage {
        Make.message(.toolResult, uuid: nextUuid(thread), session: thread.activeSessionID ?? "ses_\(thread.id)",
                     agentId: nil, ts: Date.now.epochMs, toolUseId: toolUseId, content: content, isError: isError)
    }
}

enum MockError: Error, Equatable {
    case unknownThread(String)
    case unknownPermission(String)
    case digestMismatch(String)
    case readOnly(String)
    case noTrustDialog(String)
    case unknownLane(String)
    case unknownProject(String)
}

/// A timed sequence of events the mock plays after the first subscriber connects.
struct MockScript: Sendable {
    struct Step: Sendable {
        var after: Duration
        var events: @Sendable (DaemonState) -> [DaemonEvent]
    }

    var steps: [Step]
    /// After the script, keep nudging statuslines of working threads.
    var statuslineTick: Duration?

    static let none = MockScript(steps: [], statuslineTick: nil)

    /// Another thread starts to wait for an answer.
    static let waitsElsewhere = MockScript(steps: [
        Step(after: .seconds(1)) { _ in [.threadStatus(threadId: MockFixture.IDs.passkeys, status: .needsInput)] },
    ], statuslineTick: nil)

    static var demo: MockScript {
        typealias I = MockFixture.IDs
        @Sendable func agentUpdate(_ id: String, _ s: DaemonState, _ status: AgentStatus, ended: Bool) -> [DaemonEvent] {
            guard let a = s.agents.first(where: { $0.id == id }) else { return [] }
            return [.agentUpserted(a.with(status: status, endedAt: ended ? Date.now.epochMs : nil))]
        }
        return MockScript(steps: [
            Step(after: .seconds(3)) { _ in [.threadStatus(threadId: I.iosShell, status: .idle)] },
            Step(after: .seconds(2)) { s in
                agentUpdate(I.explore, s, .done, ended: true) + [
                    .transcriptAppended(threadId: I.recovery, agentId: I.exploreAgent, messages: [
                        Make.message(.assistantText, uuid: "demo_explore_done", session: "ses_\(I.recovery)",
                                     agentId: I.exploreAgent, ts: Date.now.epochMs,
                                     text: "Done. `prompt.ts` and `fork.ts` need a lazy-attach guard; `pty.ts` already retries."),
                    ]),
                ]
            },
            Step(after: .seconds(2)) { _ in
                [.agentUpserted(Make.agent(id: "toolu_demo_lint", thread: I.recovery, kind: .shell,
                                           label: "bun run lint --watch", status: .running, startedAt: Date.now.epochMs))]
            },
            Step(after: .seconds(3)) { _ in [.threadStatus(threadId: I.passkeys, status: .needsInput)] },
            Step(after: .seconds(4)) { s in agentUpdate(I.e2e, s, .failed, ended: true) },
            Step(after: .seconds(3)) { _ in
                [
                    .permission(Make.permission(
                        id: "prm_demo_rm", thread: I.iosShell, tool: "Bash",
                        input: ["command": .string("rm -rf apps/ios/DerivedData")],
                        summary: "rm -rf apps/ios/DerivedData", createdAt: Date.now.epochMs)),
                    .threadStatus(threadId: I.iosShell, status: .needsInput),
                ]
            },
        ], statuslineTick: .seconds(5))
    }
}
