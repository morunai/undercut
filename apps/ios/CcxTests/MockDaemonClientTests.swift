import Foundation
import Testing
@testable import Ccx

@Suite("MockDaemonClient")
struct MockDaemonClientTests {
    typealias I = MockFixture.IDs

    private func frozen(replyDelay: Duration = .milliseconds(20)) -> MockDaemonClient {
        MockDaemonClient(options: .init(script: .none, replyDelay: replyDelay))
    }

    /// Collect events until `predicate` matches or the timeout passes.
    private func collect(_ stream: AsyncStream<DaemonEvent>, timeout: Duration = .seconds(3),
                         until predicate: @escaping @Sendable ([DaemonEvent]) -> Bool) async -> [DaemonEvent] {
        await withTaskGroup(of: [DaemonEvent]?.self) { group in
            group.addTask {
                var seen: [DaemonEvent] = []
                for await e in stream {
                    seen.append(e)
                    if predicate(seen) { return seen }
                }
                return seen
            }
            group.addTask {
                try? await Task.sleep(for: timeout)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first ?? []
        }
    }

    @Test func snapshotHasProjectsThreadsAgentsAndAPendingPermission() async throws {
        let client = frozen()
        let s = try await client.fetchState()
        #expect(s.projects.count == 3)
        #expect(s.threads.contains { $0.parentThreadId == I.recovery })
        #expect(s.agents.contains { $0.kind == .shell && $0.status == .running })
        #expect(s.agents.contains { $0.kind == .subagent && $0.status == .running })
        #expect(s.permissions.map(\.id) == [I.lazyPermission])
        #expect(Set(s.statuslines.map(\.threadId)).contains(I.recovery))
    }

    @Test func transcriptsExistForMainAndSubagents() async throws {
        let client = frozen()
        let main = try await client.fetchTranscript(threadId: I.recovery, agentId: nil)
        let explore = try await client.fetchTranscript(threadId: I.recovery, agentId: I.explore)
        #expect(Set(main.map(\.kind)) == [.user, .thinking, .toolUse, .toolResult, .assistantText])
        #expect(!explore.isEmpty)
        #expect(explore.allSatisfy { $0.agentId == I.explore })
    }

    @Test func sendPromptEchoesUserMessageThenReplies() async throws {
        let client = frozen()
        let stream = await client.events()
        try await client.sendPrompt(threadId: I.iosShell, text: "  ship it  ")
        let events = await collect(stream) { seen in
            seen.contains(.threadStatus(threadId: I.iosShell, status: .idle))
        }
        let messages = events.compactMap { e -> ChatMessage? in
            if case .message(let m) = e { return m } else { return nil }
        }
        #expect(messages.first?.kind == .user)
        #expect(messages.first?.text == "ship it")
        #expect(messages.contains { $0.kind == .assistantText })
        #expect(events.contains(.threadStatus(threadId: I.iosShell, status: .working)))
        #expect(await client.currentState.thread(I.iosShell)?.status == .idle)
    }

    @Test func emptyPromptIsIgnored() async throws {
        let client = frozen()
        let before = await client.currentState
        try await client.sendPrompt(threadId: I.iosShell, text: "   ")
        #expect(await client.currentState == before)
    }

    @Test func unknownThreadThrows() async {
        let client = frozen()
        await #expect(throws: MockError.unknownThread("nope")) {
            try await client.sendPrompt(threadId: "nope", text: "hi")
        }
    }

    @Test func allowResolvesPermissionAndCompletesTool() async throws {
        let client = frozen()
        let stream = await client.events()
        try await client.resolvePermission(id: I.lazyPermission, decision: .allow)
        let events = await collect(stream) { seen in
            seen.contains(.threadStatus(threadId: I.lazyResumeFork, status: .idle))
        }
        #expect(events.first == .permissionResolved(id: I.lazyPermission))
        let state = await client.currentState
        #expect(state.permissions.isEmpty)
        let main = state.transcripts[TranscriptKey(threadId: I.lazyResumeFork, agentId: nil)] ?? []
        let result = main.last { $0.kind == .toolResult }
        #expect(result?.toolUseId == "tu_launchctl")
        #expect(result?.isError != true)
    }

    @Test func denyRecordsRejectedToolResult() async throws {
        let client = frozen()
        try await client.resolvePermission(id: I.lazyPermission, decision: .deny)
        let state = await client.currentState
        #expect(state.permissions.isEmpty)
        #expect(state.thread(I.lazyResumeFork)?.status == .idle)
        let result = state.transcripts[TranscriptKey(threadId: I.lazyResumeFork, agentId: nil)]?.last
        #expect(result?.kind == .toolResult)
        #expect(result?.isError == true)
        #expect(result?.toolUseId == "tu_launchctl")
    }

    @Test func unknownPermissionThrows() async {
        let client = frozen()
        await #expect(throws: MockError.unknownPermission("nope")) {
            try await client.resolvePermission(id: "nope", decision: .allow)
        }
    }

    @Test func demoScriptStreamsStatusChanges() async throws {
        let fast = MockScript(steps: MockScript.demo.steps.map { MockScript.Step(after: .milliseconds(5), events: $0.events) },
                              statuslineTick: nil)
        let client = MockDaemonClient(options: .init(script: fast))
        let stream = await client.events()
        let events = await collect(stream) { seen in
            seen.contains { if case .permissionRequested = $0 { true } else { false } }
        }
        #expect(events.contains(.threadStatus(threadId: I.passkeys, status: .needsInput)))
        #expect(events.contains { if case .agentUpserted(let a) = $0 { a.id == I.explore && a.status == .done } else { false } })
        #expect(events.contains { if case .agentUpserted(let a) = $0 { a.kind == .shell && a.status == .running } else { false } })
        #expect(await client.currentState.pendingPermission(forThread: I.iosShell) != nil)
    }
}

@Suite("DaemonState reducer")
struct DaemonStateTests {
    typealias I = MockFixture.IDs

    @Test func threadRemovedDropsDependents() {
        var s = MockFixture.standard().state
        s.apply(.threadRemoved(id: I.recovery))
        #expect(s.thread(I.recovery) == nil)
        #expect(s.agents(forThread: I.recovery).isEmpty)
        #expect(s.statuslines[I.recovery] == nil)
        #expect(!s.transcripts.keys.contains { $0.threadId == I.recovery })
    }

    @Test func messageUpsertReplacesByUuid() {
        var s = DaemonState()
        let m = ChatMessage(uuid: "x", threadId: "t", sessionId: "s", agentId: nil, kind: .assistantText, text: "a",
                            toolName: nil, toolUseId: nil, input: nil, isError: nil, ts: .now)
        s.apply(.message(m))
        var edited = m
        edited.text = "b"
        s.apply(.message(edited))
        #expect(s.transcripts[TranscriptKey(threadId: "t", agentId: nil)]?.map(\.text) == ["b"])
    }

    @Test func mergeKeepsStreamedMessagesNotInFetch() {
        var s = DaemonState()
        let key = TranscriptKey(threadId: "t", agentId: nil)
        func m(_ id: String) -> ChatMessage {
            ChatMessage(uuid: id, threadId: "t", sessionId: "s", agentId: nil, kind: .user, text: id,
                        toolName: nil, toolUseId: nil, input: nil, isError: nil, ts: .now)
        }
        s.apply(.message(m("2")))
        s.apply(.message(m("3")))
        s.mergeTranscript([m("1"), m("2")], for: key)
        #expect(s.transcripts[key]?.map(\.uuid) == ["1", "2", "3"])
    }

    @Test func decodesEventEnvelopes() throws {
        let json = """
        {"type":"thread.status","threadId":"t1","payload":{"status":"needs_input"},"ts":"2026-01-01T00:00:00.123Z"}
        """
        let env = try JSONDecoder.ccx.decode(EventEnvelope.self, from: Data(json.utf8))
        #expect(DaemonEvent(envelope: env) == .threadStatus(threadId: "t1", status: .needsInput))

        let unknown = EventEnvelope(type: "nope", threadId: nil, payload: .null, ts: .now)
        #expect(DaemonEvent(envelope: unknown) == nil)
    }

    @Test func snapshotRoundTripsThroughJSON() throws {
        // Whole-second clock: the wire format keeps milliseconds, not nanoseconds.
        let snapshot = MockFixture.standard(now: Date(timeIntervalSince1970: 1_800_000_000)).state.snapshot
        let data = try JSONEncoder.ccx.encode(snapshot)
        let decoded = try JSONDecoder.ccx.decode(StateSnapshot.self, from: data)
        #expect(decoded.threads.map(\.id) == snapshot.threads.map(\.id))
        #expect(decoded.permissions == snapshot.permissions)
        #expect(decoded.agents == snapshot.agents)
    }
}

@Suite("Push notification category")
struct PermissionNotificationTests {
    @Test func categoryHasAllowAndDeny() {
        let category = PermissionNotifications.category
        #expect(category.identifier == "CCX_PERMISSION")
        #expect(category.actions.map(\.title) == ["Allow", "Deny"])
        #expect(PermissionNotifications.decision(forAction: PermissionNotifications.allowActionId) == .allow)
        #expect(PermissionNotifications.decision(forAction: PermissionNotifications.denyActionId) == .deny)
        #expect(PermissionNotifications.decision(forAction: "other") == nil)
    }
}
