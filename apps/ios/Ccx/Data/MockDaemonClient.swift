import Foundation

/// In-memory daemon used until the real daemon (apps/daemon) is reachable.
/// Simulates status changes, subagents, background shells, statusline ticks,
/// a pending permission request, and replies to prompts.
actor MockDaemonClient: DaemonClient {
    struct Options: Sendable {
        /// `.demo` plays a scripted sequence of events; `.none` keeps state frozen (screenshots, tests).
        var script: MockScript = .demo
        /// How long the mock "Claude" takes to answer a prompt / approved tool.
        var replyDelay: Duration = .milliseconds(1400)
    }

    nonisolated let label = "Mock daemon"

    private var state: DaemonState
    private let options: Options
    private var subscribers: [UUID: AsyncStream<DaemonEvent>.Continuation] = [:]
    private var scriptTask: Task<Void, Never>?
    private var seq = 0

    init(fixture: MockFixture = .standard(), options: Options = .init()) {
        self.state = fixture.state
        self.options = options
    }

    deinit {
        scriptTask?.cancel()
    }

    // MARK: DaemonClient

    func fetchState() async throws -> StateSnapshot {
        state.snapshot
    }

    func events() async -> AsyncStream<DaemonEvent> {
        let (stream, continuation) = AsyncStream.makeStream(of: DaemonEvent.self, bufferingPolicy: .bufferingNewest(512))
        let id = UUID()
        subscribers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.unsubscribe(id) }
        }
        startScriptIfNeeded()
        return stream
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [ChatMessage] {
        state.transcripts[TranscriptKey(threadId: threadId, agentId: agentId)] ?? []
    }

    func sendPrompt(threadId: String, text: String) async throws {
        guard let thread = state.thread(threadId) else { throw MockError.unknownThread(threadId) }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        emit(.message(message(thread, .user, trimmed)))
        emit(.threadStatus(threadId: threadId, status: .working))

        let delay = options.replyDelay
        Task { [weak self] in
            try? await Task.sleep(for: delay)
            await self?.finishReply(threadId: threadId, prompt: trimmed)
        }
    }

    func resolvePermission(id: String, decision: PermissionDecision) async throws {
        guard let request = state.permissions.first(where: { $0.id == id }),
              let thread = state.thread(request.threadId) else { throw MockError.unknownPermission(id) }
        emit(.permissionResolved(id: id))

        let toolUseId = state.transcripts[TranscriptKey(threadId: thread.id, agentId: request.agentId)]?
            .last(where: { $0.kind == .toolUse && $0.toolName == request.toolName })?.toolUseId
        switch decision {
        case .allow:
            emit(.threadStatus(threadId: thread.id, status: .working))
            let delay = options.replyDelay
            Task { [weak self] in
                try? await Task.sleep(for: delay)
                await self?.finishApprovedTool(threadId: thread.id, toolUseId: toolUseId)
            }
        case .deny:
            var result = message(thread, .toolResult, "The user doesn't want to proceed with this tool use. The tool use was rejected.")
            result.toolUseId = toolUseId
            result.isError = true
            emit(.message(result))
            emit(.threadStatus(threadId: thread.id, status: .idle))
        }
    }

    // MARK: Internals

    /// Test hook: push an arbitrary event through the reducer and to subscribers.
    func inject(_ event: DaemonEvent) { emit(event) }

    var currentState: DaemonState { state }

    private func unsubscribe(_ id: UUID) {
        subscribers[id] = nil
    }

    private func emit(_ event: DaemonEvent) {
        state.apply(event)
        for c in subscribers.values { c.yield(event) }
    }

    private func startScriptIfNeeded() {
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
            guard state.thread(line.threadId)?.status == .working else { continue }
            var next = line
            next.contextPct = min(99, line.contextPct + 1)
            next.contextTokens = Int(next.contextPct * 2000)
            next.costUsd += 0.03
            emit(.statusline(next))
        }
    }

    private func finishReply(threadId: String, prompt: String) {
        guard let thread = state.thread(threadId) else { return }
        emit(.message(message(thread, .thinking, "The user sent a prompt from the phone. Acknowledge it and continue the current plan.")))
        emit(.message(message(thread, .assistantText, "On it — \"\(prompt.prefix(80))\". I'll report back here when it's done.")))
        if var line = state.statuslines[threadId] {
            line.contextPct = min(99, line.contextPct + 2)
            line.costUsd += 0.12
            emit(.statusline(line))
        }
        emit(.threadStatus(threadId: threadId, status: .idle))
    }

    private func finishApprovedTool(threadId: String, toolUseId: String?) {
        guard let thread = state.thread(threadId) else { return }
        var result = message(thread, .toolResult, "Loaded dev.ccx.daemon (pid 48213)")
        result.toolUseId = toolUseId
        emit(.message(result))
        emit(.message(message(thread, .assistantText, "The launch agent is loaded and `KeepAlive` is on. Killing the daemon now restarts it within a second.")))
        emit(.threadStatus(threadId: threadId, status: .idle))
    }

    private func message(_ thread: CcxThread, _ kind: MessageKind, _ text: String, agentId: String? = nil) -> ChatMessage {
        seq += 1
        return ChatMessage(uuid: "mock_\(thread.id)_\(seq)_\(UUID().uuidString.prefix(6))", threadId: thread.id,
                           sessionId: thread.activeSessionId, agentId: agentId, kind: kind, text: text,
                           toolName: nil, toolUseId: nil, input: nil, isError: nil, ts: .now)
    }
}

enum MockError: Error, Equatable {
    case unknownThread(String)
    case unknownPermission(String)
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
        @Sendable func agentUpdate(_ id: String, _ s: DaemonState, _ change: (inout Agent) -> Void) -> [DaemonEvent] {
            guard var a = s.agents.first(where: { $0.id == id }) else { return [] }
            change(&a)
            return [.agentUpserted(a)]
        }
        return MockScript(steps: [
            Step(after: .seconds(3)) { _ in [.threadStatus(threadId: I.iosShell, status: .idle)] },
            Step(after: .seconds(2)) { s in
                agentUpdate(I.explore, s) { $0.status = .done; $0.endedAt = .now } + [
                    .message(ChatMessage(uuid: "demo_explore_done", threadId: I.recovery, sessionId: "s_\(I.recovery)",
                                         agentId: I.explore, kind: .assistantText,
                                         text: "Done. `prompt.ts` and `fork.ts` need a lazy-attach guard; `pty.ts` already retries.",
                                         toolName: nil, toolUseId: nil, input: nil, isError: nil, ts: .now)),
                ]
            },
            Step(after: .seconds(2)) { _ in
                [.agentUpserted(Agent(id: "toolu_demo_lint", threadId: I.recovery, sessionId: "s_\(I.recovery)", kind: .shell,
                                      label: "bun run lint --watch", status: .running, startedAt: .now, endedAt: nil, transcriptPath: nil))]
            },
            Step(after: .seconds(3)) { _ in [.threadStatus(threadId: I.passkeys, status: .needsInput)] },
            Step(after: .seconds(4)) { s in
                agentUpdate(I.e2e, s) { $0.status = .failed; $0.endedAt = .now }
            },
            Step(after: .seconds(3)) { _ in
                [
                    .permissionRequested(PermissionRequest(
                        id: "perm_demo_rm", threadId: I.iosShell, sessionId: "s_\(I.iosShell)", agentId: nil,
                        toolName: "Bash", input: .object(["command": .string("rm -rf apps/ios/DerivedData")]), createdAt: .now)),
                    .threadStatus(threadId: I.iosShell, status: .needsInput),
                ]
            },
        ], statuslineTick: .seconds(5))
    }
}
