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
        #expect(s.threads.contains { $0.parentThreadID == I.recovery })
        #expect(Set(s.threads.map(\.status)) == Set(ThreadStatus.allCases))
        #expect(s.threads.contains { $0.awaitingTrust == true })
        #expect(s.threads.contains { $0.isUnmanaged })
        #expect(s.agents.contains { $0.kind == .shell && $0.status == .running })
        #expect(s.agents.contains { $0.kind == .subagent && $0.status == .starting && $0.agentID == nil })
        #expect(s.permissions.map(\.id) == [I.lazyPermission])
        #expect(s.permissions.first?.inputDigest.count == 64)
        #expect(Set(s.statuslines.map(\.threadID)).contains(I.recovery))
    }

    @Test func transcriptsExistForMainAndSubagents() async throws {
        let client = frozen()
        let main = try await client.fetchTranscript(threadId: I.recovery, agentId: nil)
        let explore = try await client.fetchTranscript(threadId: I.recovery, agentId: I.exploreAgent)
        #expect(Set(main.map(\.kind)) == [.user, .thinking, .toolUse, .toolResult, .assistantText])
        #expect(!explore.isEmpty)
        #expect(explore.allSatisfy { $0.agentID == I.exploreAgent })
        #expect(main.filter { $0.kind == .toolResult }.allSatisfy { $0.content != nil && $0.isError != nil })
    }

    @Test func sendPromptEchoesUserMessageThenReplies() async throws {
        let client = frozen()
        let stream = await client.events()
        let response = try await client.sendPrompt(threadId: I.iosShell, text: "  ship it  ")
        #expect(response.delivery == .submitted)
        let events = await collect(stream) { seen in
            seen.contains { if case .threadStatus(I.iosShell, .idle) = $0 { true } else { false } }
        }
        let messages = events.flatMap { e -> [TranscriptMessage] in
            if case .transcriptAppended(_, _, let m) = e { return m } else { return [] }
        }
        #expect(messages.first?.kind == .user)
        #expect(messages.first?.text == "ship it")
        #expect(messages.contains { $0.kind == .assistantText })
        #expect(events.contains { if case .threadStatus(I.iosShell, .working) = $0 { true } else { false } })
        #expect(await client.currentState.thread(I.iosShell)?.status == .idle)
    }

    @Test func promptToAnExitedThreadLaunchesIt() async throws {
        let client = frozen()
        #expect(try await client.sendPrompt(threadId: I.hookLatency, text: "again").delivery == .launched)
    }

    @Test func emptyPromptIsIgnored() async throws {
        let client = frozen()
        let before = await client.currentState.seq
        _ = try await client.sendPrompt(threadId: I.iosShell, text: "   ")
        #expect(await client.currentState.seq == before)
    }

    @Test func unknownAndUnmanagedThreadsThrow() async {
        let client = frozen()
        await #expect(throws: MockError.unknownThread("nope")) {
            _ = try await client.sendPrompt(threadId: "nope", text: "hi")
        }
        await #expect(throws: MockError.readOnly(I.zshProfiling)) {
            _ = try await client.sendPrompt(threadId: I.zshProfiling, text: "hi")
        }
    }

    private func pending(_ client: MockDaemonClient) async throws -> PermissionRequest {
        try #require(await client.currentState.permissions.first { $0.id == I.lazyPermission })
    }

    @Test func allowResolvesPermissionAndCompletesTool() async throws {
        let client = frozen()
        let stream = await client.events()
        try await client.decide(try await pending(client), decision: .allow)
        let events = await collect(stream) { seen in
            seen.contains { if case .threadStatus(I.lazyResumeFork, .idle) = $0 { true } else { false } }
        }
        guard case .permission(let settled) = events.first else { Issue.record("expected permission event"); return }
        #expect(settled.status == .allowed)
        #expect(settled.decidedBy == .remote)
        let state = await client.currentState
        #expect(state.permissions.isEmpty)
        let main = state.transcripts[TranscriptKey(threadId: I.lazyResumeFork, agentId: nil)] ?? []
        let result = main.last { $0.kind == .toolResult }
        #expect(result?.toolUseID == "tu_launchctl")
        #expect(result?.isError == false)
    }

    @Test func denyRecordsRejectedToolResult() async throws {
        let client = frozen()
        try await client.decide(try await pending(client), decision: .deny)
        let state = await client.currentState
        #expect(state.permissions.isEmpty)
        #expect(state.thread(I.lazyResumeFork)?.status == .idle)
        let result = state.transcripts[TranscriptKey(threadId: I.lazyResumeFork, agentId: nil)]?.last
        #expect(result?.kind == .toolResult)
        #expect(result?.isError == true)
        #expect(result?.toolUseID == "tu_launchctl")
    }

    @Test func decisionMustEchoTheInputDigest() async throws {
        let client = frozen()
        let forged = try await pending(client).patched(["inputDigest": .string(String(repeating: "0", count: 64))])
        await #expect(throws: MockError.digestMismatch(I.lazyPermission)) {
            try await client.decide(forged, decision: .allow)
        }
        #expect(await client.currentState.permissions.count == 1)
    }

    @Test func unknownPermissionThrows() async throws {
        let client = frozen()
        let other = try await pending(client).patched(["id": .string("nope")])
        await #expect(throws: MockError.unknownPermission("nope")) {
            try await client.decide(other, decision: .allow)
        }
    }

    @Test func demoScriptStreamsStatusChanges() async throws {
        let fast = MockScript(steps: MockScript.demo.steps.map { MockScript.Step(after: .milliseconds(5), events: $0.events) },
                              statuslineTick: nil)
        let client = MockDaemonClient(options: .init(script: fast))
        let stream = await client.events()
        let events = await collect(stream) { seen in
            seen.contains { if case .permission = $0 { true } else { false } }
        }
        #expect(events.contains { if case .threadStatus(I.passkeys, .needsInput) = $0 { true } else { false } })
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

    @Test func settledPermissionsLeaveThePendingList() throws {
        var s = MockFixture.standard().state
        let p = try #require(s.permissions.first)
        s.apply(.permission(p.patched(["status": .string("cancelled")])))
        #expect(s.permissions.isEmpty)
    }

    @Test func appendedMessagesUpsertByUuid() {
        var s = DaemonState()
        let m = Make.message(.assistantText, uuid: "x", session: "s", agentId: nil, ts: 0, text: "a")
        s.apply(.transcriptAppended(threadId: "t", agentId: nil, messages: [m]))
        s.apply(.transcriptAppended(threadId: "t", agentId: nil, messages: [m.patched(["text": .string("b")])]))
        #expect(s.transcripts[TranscriptKey(threadId: "t", agentId: nil)]?.map(\.text) == ["b"])
    }

    @Test func mergeKeepsStreamedMessagesNotInFetch() {
        var s = DaemonState()
        let key = TranscriptKey(threadId: "t", agentId: nil)
        func m(_ id: String) -> TranscriptMessage {
            Make.message(.user, uuid: id, session: "s", agentId: nil, ts: 0, text: id)
        }
        s.apply(.transcriptAppended(threadId: "t", agentId: nil, messages: [m("2"), m("3")]))
        s.mergeTranscript([m("1"), m("2")], for: key)
        #expect(s.transcripts[key]?.map(\.uuid) == ["1", "2", "3"])
    }

    @Test func decodesProtocolEvents() throws {
        let json = """
        {"type":"thread.status","seq":4,"threadId":"t1","payload":{"threadId":"t1","status":"needs_input"},"ts":1767225600123}
        """
        let wire = try JSONDecoder().decode(Event.self, from: Data(json.utf8))
        guard case .threadStatus("t1", .needsInput) = DaemonEvent(event: wire) else {
            Issue.record("expected thread.status"); return
        }
        let deleted = """
        {"type":"thread.deleted","seq":5,"payload":{"threadId":"t2"},"ts":1}
        """
        guard case .threadRemoved("t2") = DaemonEvent(event: try JSONDecoder().decode(Event.self, from: Data(deleted.utf8))) else {
            Issue.record("expected thread.deleted"); return
        }
    }

    @Test func snapshotRoundTripsThroughJSON() throws {
        let snapshot = MockFixture.standard(now: Date(timeIntervalSince1970: 1_800_000_000)).state.snapshot
        let data = try JSONEncoder().encode(snapshot)
        let decoded = try JSONDecoder().decode(StateSnapshot.self, from: data)
        #expect(decoded.threads.map(\.id) == snapshot.threads.map(\.id))
        #expect(decoded.permissions.map(\.inputDigest) == snapshot.permissions.map(\.inputDigest))
        #expect(decoded.agents.map(\.status) == snapshot.agents.map(\.status))
        #expect(decoded.threads.map(\.updatedAt) == snapshot.threads.map(\.updatedAt))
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
