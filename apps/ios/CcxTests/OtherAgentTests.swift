import Foundation
import SwiftUI
import Testing
@testable import Ccx

/// Threads of another agent than Claude: how they are named and marked, starting one, and handing a thread over.
@Suite("Other agents", .serialized)
@MainActor
struct OtherAgentTests {
    private typealias C = MockFixture.Codex

    private func fixture(ready: Bool = true) -> MockFixture {
        var f = MockFixture.standard()
        MockFixture.addCodex(to: &f.state, ready: ready, now: .now)
        return f
    }

    private func store(_ fixture: MockFixture? = nil, refuses: Bool = false) async throws -> (AppStore, MockDaemonClient) {
        let client = MockDaemonClient(fixture: fixture ?? self.fixture(), options: .init(script: .none, replyDelay: .zero, refusesHandoff: refuses))
        let store = AppStore(client: client)
        Task { await store.run() }
        try await until { store.hasLoaded && (store.state.availableAgents.isEmpty || !store.capabilities.isEmpty) }
        return (store, client)
    }

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<300 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(done())
    }

    // MARK: Name, features

    @Test func textsNameTheThreadsAgent() async throws {
        let (store, _) = try await store()
        let codex = try #require(store.state.thread(C.thread)), claude = try #require(store.state.thread(C.limit))
        #expect(codex.otherAgent == "codex")
        #expect(claude.otherAgent == nil)
        let asks: [String: JSONValue?] = ["status": .string("needs_input"), "pendingInput": .object(["kind": .string("terminal"), "text": .string("Trust?"), "since": .number(1)])]
        #expect(SendBlock.reason(codex.patched(asks), offline: false, permission: false) == "Codex is waiting for an answer in the terminal.")
        #expect(SendBlock.reason(claude.patched(asks), offline: false, permission: false) == "Claude is waiting for an answer in the terminal.")
        #expect(AppStore.refusalText("thread thr_a is working", threadId: "thr_a", agent: "Codex") == "Codex is working")

        let ended = codex.patched(["status": .string("exited"), "resumable": .bool(true), "lastExit": .object(["what": .string("claude"), "at": .number(1)])])
        #expect(ExitState.of(ended)?.title == "Codex ended")
        #expect(ExitState.of(ended)?.action == .reopen)

        let unread = codex.patched(["unread": .object(["at": .number(9), "failed": .bool(true)])])
        #expect(Attention.detect(.threadUpserted(unread), in: store.state.current)?.body == "Codex hit an error.")
    }

    @Test func aDeleteSaysWhoseHistoryKeepsTheConversation() throws {
        let t = Make.thread(id: "t", project: "p", title: "T", kind: .task, status: .idle, createdAt: 0, updatedAt: 0, branch: nil)
        let p = MockDaemonClient.preview(t, project: nil, threads: [t], request: nil)
        func kept(_ agent: String?) -> String? { DeletePlan.thread(p, repoPath: nil, agent: agent).keeps.map(\.text).first { $0.contains("history") } }
        #expect(kept(nil) == "The conversation stays in Claude Code's history; claude --resume can open it.")
        #expect(kept("codex") == "The conversation stays in Codex's history; codex resume can open it.")
        #expect(kept("other") == "The conversation stays in other's history.")
    }

    @Test func whatCodexCannotDoIsNotOffered() async throws {
        let (store, _) = try await store()
        let codex = try #require(store.state.thread(C.thread)), claude = try #require(store.state.thread(C.limit))
        #expect(store.supports(.fork, codex))
        #expect(!store.supports(.trustButton, codex))
        #expect(!store.supports(.takeover, codex))
        #expect(store.supports(.takeover, claude))
        let (plain, _) = try await self.store(.standard())
        #expect(plain.supports(.takeover, claude), "a daemon that lists no agents")
        #expect(plain.otherAgents.isEmpty)
        #expect(plain.handoffTargets(claude).isEmpty)
    }

    // MARK: New threads

    @Test func theChoiceIsRememberedPerProjectAndNamedOnlyForCodex() async throws {
        let before = UserDefaults.standard.dictionary(forKey: "ccx.newThreadAgents")
        defer { UserDefaults.standard.set(before, forKey: "ccx.newThreadAgents") }
        let (first, _) = try await store()
        let id = MockFixture.IDs.undercut, other = MockFixture.IDs.dotfiles
        first.chooseAgent("claude", projectId: id)
        first.chooseAgent("claude", projectId: other)
        let one = try #require(await first.createThread(projectId: id, kind: .task))
        #expect(first.state.thread(one)?.agent == nil)
        first.chooseAgent("codex", projectId: id)
        let two = try #require(await first.createThread(projectId: id, kind: .task))
        #expect(first.state.thread(two)?.agent == "codex")
        let shell = try #require(await first.createThread(projectId: id, kind: .terminal))
        #expect(first.state.thread(shell)?.agent == nil)

        let (next, _) = try await store()
        #expect(next.newThreadAgent(id) == "codex")
        #expect(next.newThreadAgent(other) == "claude")
        let (old, _) = try await store(fixture(ready: false))
        #expect(old.newThreadAgent(id) == "claude", "not while it is not ready")
        #expect(old.otherAgents.first?.reason?.contains("too old") == true)
        next.chooseAgent("claude", projectId: id)
        #expect(next.newThreadAgent(id) == "claude")
    }

    @Test func olderDaemonsNeverSeeTheKey() throws {
        func agent(_ kind: NewThreadKind, _ agent: String?) throws -> String? {
            CreateThreadRequest.make(projectId: "p", kind: kind, worktree: false, branch: nil, agent: agent).agent
        }
        #expect(try agent(.task, "codex") == "codex")
        #expect(try agent(.task, "claude") == nil)
        #expect(try agent(.task, nil) == nil)
        #expect(try agent(.terminal, "codex") == nil)
    }

    // MARK: Limits

    @Test func codexLimitsAreNotClaudes() async throws {
        let (store, _) = try await store()
        let codex = store.state.agentLimits(now: .now)
        #expect(codex.map(\.agent) == ["codex"])
        #expect(codex.first?.windows.map(\.name) == ["5-hour limit", "Weekly limit"])
        #expect(codex.first?.windows.map(\.limit.pct) == [23, 58])
        #expect(store.state.accountLimits(now: .now).fiveHour?.pct == 100)
    }

    // MARK: Handoff

    @Test func whoCanGoOnWithAThread() async throws {
        let (store, _) = try await store()
        func targets(_ id: String, _ more: [String: JSONValue?] = [:]) throws -> [String] {
            store.handoffTargets(try #require(store.state.thread(id)).patched(more)).map(\.id)
        }
        #expect(try targets(C.limit) == ["codex"])
        #expect(try targets(C.thread) == ["claude"])
        #expect(try targets(C.limit, ["activeSessionId": nil]) == [], "no conversation yet")
        #expect(try targets(C.limit, ["kind": .string("terminal")]) == [])
        #expect(try targets(C.limit, ["unmanaged": .bool(true)]) == [])
    }

    @Test func theSheetSendsWhatWasShown() async throws {
        let (store, client) = try await store()
        let key = TranscriptKey(threadId: C.limit, agentId: nil)
        store.feedShown(key)
        await store.loadTranscript(key)
        let old = store.feed(key).messages.map(\.uuid)
        let draft = store.handoffDraft(C.limit, to: "codex")
        #expect(!draft.canSend, "not before the text is there")
        await draft.load()
        #expect(await client.handoffs.isEmpty, "opening it changes nothing")
        draft.note = String(repeating: "ệ", count: 1400)
        #expect(draft.noteIsTooLong, "bytes, not letters")
        draft.note = "  Nhớ thêm test  "
        #expect(await draft.send())
        let sent = await client.handoffs
        #expect(sent.map(\.note) == ["Nhớ thêm test"])
        #expect(sent.map(\.stopWork) == [nil])
        #expect(store.state.thread(C.limit)?.agentName == "Codex")

        // Codex's conversation takes the place of Claude's, which stays to be read.
        try await until { store.feed(key).messages.contains { $0.handoff != nil } }
        #expect(!store.feed(key).messages.contains { old.contains($0.uuid) })
        let session = try #require(store.state.thread(C.limit)?.handoff?.sessionID)
        let earlier = TranscriptKey(threadId: C.limit, agentId: nil, sessionId: session)
        await store.loadTranscript(earlier)
        #expect(store.feed(earlier).messages.map(\.uuid) == old)
        #expect(!store.isTurnOpen(earlier))
    }

    @Test func aRefusalShowsTheNewTextAndAsksAgain() async throws {
        let (store, client) = try await store(refuses: true)
        let draft = store.handoffDraft(C.limit, to: "codex")
        await draft.load()
        #expect(draft.preview?.digest == "d0")
        #expect(await draft.send() == false)
        #expect(draft.problem == "The conversation has changed. Read the new text first.")
        #expect(draft.preview?.digest == "d1")
        #expect(await client.handoffs.isEmpty, "never by itself")
        #expect(await draft.send())
        #expect(await client.handoffs.map(\.stopWork) == [true], "only a turn the sheet spoke of is stopped")
    }

    @Test func aHandedOverChatStartsEmptyAndTheLastWordsOfTheOldAgentStayOut() async throws {
        let (store, _) = try await store()
        let key = TranscriptKey(threadId: C.limit, agentId: nil), old = "ses_\(C.limit)"
        store.feedShown(key)
        await store.loadTranscript(key)
        #expect(!store.feed(key).messages.isEmpty)
        let thread = try #require(store.state.thread(C.limit))
        let over = thread.patched(["agent": .string("codex"), "activeSessionId": nil, "handoff": .object([
            "from": .string("claude"), "to": .string("codex"), "at": .number(Double(Date.now.epochMs + 1000)), "state": .string("starting"), "sessionId": .string(old)])])
        #expect(store.statusline(C.limit) != nil)
        store.apply(.threadUpserted(over))
        #expect(store.feed(key).messages.isEmpty)
        #expect(store.statusline(C.limit) == nil, "Claude's model and context")
        let late = Make.message(.assistantText, uuid: "late", session: old, agentId: nil, ts: 1, text: "Stopped.")
        store.apply(.transcriptAppended(threadId: C.limit, agentId: nil, messages: [late], sessionId: old))
        #expect(store.feed(key).messages.isEmpty)
        // Back again: Claude's conversation is loaded anew.
        store.apply(.threadUpserted(thread))
        try await until { !store.feed(key).messages.isEmpty }
    }

    /// Whatever the chat did meanwhile: stayed, was opened anew, or was left and is opened later.
    @Test(arguments: ["stays", "opened anew", "left"]) func backWithTheFirstAgentItsConversationIsThereAgain(_ how: String) async throws {
        let (store, _) = try await store()
        let key = TranscriptKey(threadId: C.limit, agentId: nil)
        store.feedShown(key)
        await store.loadTranscript(key)
        let held = store.feed(key).messages.map(\.uuid)
        let thread = try #require(store.state.thread(C.limit)), session = try #require(thread.activeSessionID)
        store.apply(.threadUpserted(thread.patched(["agent": .string("codex"), "activeSessionId": nil, "handoff": .object([
            "from": .string("claude"), "to": .string("codex"), "at": .number(1), "state": .string("starting"), "sessionId": .string(session)])])))
        #expect(store.feed(key).messages.isEmpty)
        if how != "stays" {
            // The mock has the conversation still: what Codex has is nothing.
            await store.loadTranscript(key)
            store.feed(key).reset()
        }
        if how == "left" { store.feedHidden(key) }
        store.apply(.threadUpserted(thread))
        if how == "left" {
            store.feedShown(key)
            await store.loadTranscript(key)
        }
        try await until { store.feed(key).messages.map(\.uuid) == held }
    }

    @Test func whileTheOtherAgentHasNotGotTheWorkNothingIsSent() async throws {
        let (store, _) = try await store()
        let failed = try #require(store.state.thread(C.failed)), done = try #require(store.state.thread(C.handed))
        func block(_ t: CcxThread) -> String? { SendBlock.reason(t, offline: false, permission: false) }
        #expect(block(failed) == "Codex didn't get the work. Try the handoff again or go back to Claude first.")
        #expect(block(done) == nil)
        #expect(failed.unfinishedHandoff?.from == "claude")
        #expect(done.unfinishedHandoff == nil)
        let handoff: JSONValue = .object(["from": .string("claude"), "to": .string("codex"), "at": .number(1), "state": .string("starting"), "sessionId": .string("s")])
        #expect(block(failed.patched(["handoff": handoff])) == "Codex is taking over. You can send this in a moment.")
        #expect(block(failed.patched(["handoff": handoff, "agent": nil])) == nil, "still with Claude")
    }

    @Test func aCardShowsTheTimeOnlyWhenItRunsOut() {
        #expect(Answer<EmptyView>.note(left: 86_398) == "You can also answer in the terminal.")
        #expect(Answer<EmptyView>.note(left: 581) == "9:41 left to answer here. The terminal can answer too.")
    }

    @Test func aFailedHandoffIsUndoneBeforeItIsTriedAgain() async throws {
        let (store, _) = try await store()
        let failed = try #require(store.state.thread(C.failed))
        #expect(store.failedHandoffToShow(failed)?.error == "Codex ended before it took over.")
        #expect(await store.canRetryHandoff(failed))
        let back = try #require(store.state.thread(C.failed))
        #expect(back.agentName == "Claude")
        #expect(store.handoffTargets(back).map(\.id) == ["codex"])
        store.dismissHandoff(failed)
        #expect(store.failedHandoffToShow(failed) == nil)
    }

    @Test func aLimitNamesWhoCanGoOnInItsNotification() async throws {
        let (store, _) = try await store()
        var told: [Attention] = []
        store.onAttention = { told.append($0) }
        func stop(_ id: String, _ text: String) throws {
            let unread: JSONValue = .object(["at": .number(Double(Date.now.epochMs + 5000)), "failed": .bool(true), "text": .string(text)])
            store.apply(.threadUpserted(try #require(store.state.thread(id)).patched(["unread": unread])))
        }
        try stop(C.limit, "Claude usage limit reached. Resets 3pm")
        try stop(C.thread, "Something broke")
        #expect(told.map(\.handoffTo) == ["codex", nil])
        #expect(told.map(\.body) == ["Usage limit reached. Resets 3pm.", "Something broke"])
    }

    @Test func longTextIsShownWhole() {
        let text = (0..<500).map { "line \($0) – ệ" }.joined(separator: "\n") + "\n\n"
        #expect(PlainLongText.parts(text).joined(separator: "\n") == text)
        #expect(PlainLongText.parts(text).count > 1)
    }
}
