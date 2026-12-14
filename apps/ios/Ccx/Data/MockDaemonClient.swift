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
        /// Simulate the daemon going away this long after the first subscriber (offline banner, retry).
        var offlineAfter: Duration?
        /// Serve transcripts in pages of this many messages, newest first, like the daemon (nil: all at once).
        var transcriptPageSize: Int?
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
        let all = try await fetchTranscript(threadId: threadId, agentId: agentId)
        let session = state.thread(threadId)?.activeSessionID ?? ""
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

    /// Texts sent with `asCommand` (tests: the slash-command path).
    private(set) var sentCommands: [String] = []

    func sendPrompt(threadId: String, text: String, asCommand: Bool) async throws -> PromptResponse {
        guard asCommand else { return try await sendPrompt(threadId: threadId, text: text) }
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if thread.isUnmanaged { throw MockError.readOnly(threadId) }
        sentCommands.append(text)
        return PromptResponse(delivery: .submitted, ok: true)
    }

    /// Like the daemon: same project, not itself, not under one of its own descendants; `nil` = top level and
    /// remembered (`userDetached`).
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
            emit(.threadUpserted(thread.patched(["parentThreadId": .string(parentThreadId), "userDetached": nil])))
        } else {
            emit(.threadUpserted(thread.patched(["parentThreadId": nil, "userDetached": .bool(true)])))
        }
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
        Task { [weak self] in
            try? await Task.sleep(for: delay)
            await self?.finishReply(threadId: threadId, prompt: trimmed)
        }
        return PromptResponse(delivery: launched ? .launched : .submitted, ok: true)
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

    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool) async throws -> CcxThread {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        let id = "thr_new_\(UUID().uuidString.prefix(6).lowercased())"
        let now = Date.now.epochMs
        let threadKind: ThreadKind = kind == .terminal ? .terminal : kind == .issue ? .issue : .task
        var thread = Make.thread(id: id, project: projectId, title: kind == .terminal ? "Terminal" : "New thread",
                                 kind: threadKind, status: .idle, createdAt: now, updatedAt: now,
                                 branch: worktree ? "ccx/\(id)" : nil, cwd: worktree ? nil : project.repoPath)
        if kind == .terminal { thread = thread.patched(["claudeRunning": .bool(false)]) }
        emit(.threadUpserted(thread))
        return thread
    }

    func renameThread(threadId: String, title: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        emit(.threadUpserted(thread.patched(["title": .string(title), "updatedAt": .number(Double(Date.now.epochMs))])))
    }

    /// Like the daemon, an unmerged branch is refused without `force` (the mock treats open fork branches as
    /// unmerged).
    func deleteThread(threadId: String, force: Bool) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        if !force, thread.status != .done, let branch = thread.branch, branch != "main", thread.worktreePath != nil,
           thread.kind == .fork {
            throw DaemonClientError.http(status: 409, code: "branch_unmerged",
                                         message: "Branch \(branch) is not merged. Delete anyway to discard it.")
        }
        emit(.threadRemoved(id: threadId))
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

    func renameProject(projectId: String, name: String) async throws {
        guard let project = state.project(projectId) else { throw MockError.unknownProject(projectId) }
        emit(.projectUpserted(Project(createdAt: project.createdAt, id: project.id, kind: project.kind, name: name,
                                      pinned: project.pinned, repoPath: project.repoPath)))
    }

    func deleteProject(projectId: String, force: Bool) async throws {
        guard state.project(projectId) != nil else { throw MockError.unknownProject(projectId) }
        let count = state.threads(inProject: projectId).count
        if !force, count > 0 {
            throw DaemonClientError.http(status: 409, code: "conflict",
                                         message: "The project has \(count) thread\(count == 1 ? "" : "s").")
        }
        emit(.projectRemoved(id: projectId))
    }

    func openLaneShell(laneId: String) async throws {
        guard state.lanes.contains(where: { $0.id == laneId }) else { throw MockError.unknownLane(laneId) }
    }

    /// The mock has no tmux: the terminal tab says so.
    nonisolated func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int) -> URLRequest? { nil }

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
            scriptTask = Task { [weak self] in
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

    private func finishReply(threadId: String, prompt: String) {
        guard let thread = state.thread(threadId) else { return }
        emit(.transcriptAppended(threadId: threadId, agentId: nil, messages: [
            message(thread, .thinking, "The user sent a prompt from the phone. Acknowledge it and continue the current plan."),
            message(thread, .assistantText, "On it — \"\(prompt.prefix(80))\". I'll report back here when it's done."),
        ]))
        if let line = state.statuslines[threadId] {
            emit(.statusline(line.patched([
                "contextPct": .number(min(99, (line.contextPct ?? 0) + 2)),
                "costUsd": .number((line.costUsd ?? 0) + 0.12),
            ])))
        }
        emit(.threadStatus(threadId: threadId, status: .idle))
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
