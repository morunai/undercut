import Foundation
import Testing
@testable import Ccx

@Suite("Transcript paging and incremental grouping")
@MainActor
struct TranscriptPagingTests {
    private func m(_ n: Int, _ kind: TranscriptMessageKind = .user, session: String = "s") -> TranscriptMessage {
        Make.message(kind, uuid: "m\(n)", session: session, agentId: nil, ts: n * 1000, text: "m\(n)")
    }

    private func page(_ r: ClosedRange<Int>, next: String?, session: String = "s") -> TranscriptPage {
        TranscriptPage(agentID: nil, messages: r.map { m($0, session: session) }, nextCursor: next, sessionID: session,
                       threadID: "t")
    }

    private func longTranscript() async throws -> [TranscriptMessage] {
        let client = MockDaemonClient(fixture: .standard(longTranscript: true), options: .init(script: .none))
        return try await client.fetchTranscript(threadId: MockFixture.CI.longThread, agentId: nil)
    }

    /// The review's example: holding 1…200, a reconnect fetch of 101…300 gives 1…300 in order.
    @Test func reconnectMergeKeepsTranscriptOrder() {
        let feed = TranscriptFeed()
        feed.merge(page: page(1...200, next: nil))
        feed.merge(page: page(101...300, next: "c100"))
        #expect(feed.messages.map(\.uuid) == (1...300).map { "m\($0)" })
        #expect(!feed.hasOlder, "1… is held, the page's cursor does not apply")
    }

    @Test func olderPagesGoInFrontAndTheCursorAdvances() {
        let feed = TranscriptFeed()
        feed.merge(page: page(201...400, next: "c200"))
        #expect(feed.olderCursor == "c200")
        feed.prepend(page: page(1...200, next: nil))
        #expect(feed.messages.map(\.uuid) == (1...400).map { "m\($0)" })
        #expect(!feed.hasOlder)
    }

    @Test func anotherSessionReplacesTheOldOne() {
        let feed = TranscriptFeed()
        feed.merge(page: page(1...5, next: "x", session: "a"))
        feed.append([m(9, session: "b")])
        feed.merge(page: page(6...7, next: nil, session: "b"))
        #expect(feed.messages.map(\.sessionID).allSatisfy { $0 == "b" })
        #expect(feed.messages.map(\.uuid) == ["m6", "m7", "m9"])
        #expect(feed.sessionId == "b")
    }

    /// Streaming a long transcript message by message regroups only the open turn, and ends with exactly the
    /// items a full regroup gives.
    @Test func incrementalGroupingMatchesAFullRegroup() async throws {
        let all = try await longTranscript()
        #expect(all.count >= 1000)
        let feed = TranscriptFeed()
        feed.merge(fetched: Array(all.prefix(500)))
        var maxRegroup = 0
        var i = 500
        var step = 1
        while i < all.count {
            let batch = Array(all[i..<min(all.count, i + step)])
            feed.append(batch)
            maxRegroup = max(maxRegroup, feed.lastRegroupCount)
            // Re-deliver an earlier message with new text (an upsert in the middle of the open turn).
            if i % 97 == 0, let last = batch.last {
                feed.append([last])
            }
            i += step
            step = step % 4 + 1
        }
        let full = ChatItem.grouped(from: feed.messages)
        #expect(feed.items.map(\.id) == full.map(\.id))
        #expect(String(describing: feed.items) == String(describing: full))
        #expect(feed.rows.map(\.id) == full.map(\.id))
        #expect(maxRegroup < 200, "a streamed message regroups one turn, not \(maxRegroup) messages")
    }

    @Test func toolResultForAnEarlierTurnFallsBackToAFullRegroup() {
        let feed = TranscriptFeed()
        let use = Make.message(.toolUse, uuid: "use", session: "s", agentId: nil, ts: 1000, name: "Bash", toolUseId: "b1",
                               input: ["command": .string("sleep 60")])
        feed.merge(fetched: [m(0), use, m(2)])
        let result = Make.message(.toolResult, uuid: "res", session: "s", agentId: nil, ts: 3000, toolUseId: "b1",
                                  content: "done", isError: false)
        feed.append([result])
        let full = ChatItem.grouped(from: feed.messages)
        #expect(String(describing: feed.items) == String(describing: full))
    }

    @Test func storePagesThroughTheDaemonAndIgnoresUnopenedTranscripts() async throws {
        let client = MockDaemonClient(fixture: .standard(longTranscript: true), options: .init(script: .none, transcriptPageSize: 200))
        let store = AppStore(client: client)
        let id = MockFixture.CI.longThread
        let all = try await client.fetchTranscript(threadId: id, agentId: nil)
        await store.loadTranscript(threadId: id, agentId: nil)
        let feed = store.feed(threadId: id, agentId: nil)
        #expect(feed.messages.count == 200)
        #expect(feed.hasOlder)
        while feed.hasOlder { await store.loadOlder(threadId: id, agentId: nil) }
        #expect(feed.messages.map(\.uuid) == all.map(\.uuid))

        // A transcript nobody opened does not get a feed (no regrouping for background threads).
        store.apply(.transcriptAppended(threadId: MockFixture.IDs.hookLatency, agentId: nil, messages: [m(1)]))
        #expect(!store.heldFeeds.contains(TranscriptKey(threadId: MockFixture.IDs.hookLatency, agentId: nil)))
    }

    @Test func inactiveFeedsAreBounded() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        for n in 0..<(AppStore.maxFeeds + 5) { _ = store.feed(threadId: "t\(n)", agentId: nil) }
        #expect(store.heldFeeds.count == AppStore.maxFeeds)
        #expect(store.heldFeeds.contains(TranscriptKey(threadId: "t\(AppStore.maxFeeds + 4)", agentId: nil)))
        #expect(!store.heldFeeds.contains(TranscriptKey(threadId: "t0", agentId: nil)))
    }
}

@Suite("Slash commands and moving threads")
@MainActor
struct ComposerIntentTests {
    @Test func typedSlashIsACommandPastedPathIsNot() {
        #expect(SlashCommandIntent.after(edit: "", to: "/", wasCommand: false))
        #expect(SlashCommandIntent.after(edit: "/", to: "/cl", wasCommand: true))
        #expect(!SlashCommandIntent.after(edit: "", to: "/Users/me/file.txt", wasCommand: false), "a paste")
        #expect(!SlashCommandIntent.after(edit: "/clear", to: "clear", wasCommand: true), "removing the slash ends it")
        #expect(!SlashCommandIntent.after(edit: "a", to: "a/", wasCommand: false))
    }

    @Test func commandIntentReachesTheDaemon() async {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        #expect(await store.sendPrompt("/clear", to: MockFixture.IDs.iosShell, asCommand: true) == .sent(.submitted))
        #expect(await client.sentCommands == ["/clear"])
        _ = await store.sendPrompt("/Users/me/notes.txt", to: MockFixture.IDs.iosShell)
        #expect(await client.sentCommands == ["/clear"])
    }

    /// Take over ends exactly the processes the user confirmed; a changed set is refused (nothing is signalled).
    @Test func takeoverSendsTheConfirmedProcesses() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        let id = MockFixture.IDs.zshProfiling
        let shown = try #require(await client.currentState.thread(id)?.openElsewhere)
        #expect(shown.confirmedProcesses.map(\.pid) == [48213])
        let stale = shown.patched(["processes": .array([.object(["pid": .number(48213), "started": .string("earlier")])])])
        #expect(await store.takeover(id, confirmed: stale) != nil)
        #expect(await client.currentState.thread(id)?.openElsewhere != nil)
        #expect(await store.takeover(id, confirmed: shown) == nil)
        #expect(await client.currentState.thread(id)?.openElsewhere == nil)
        let body = String(data: try JSONEncoder().encode(TakeoverRequest(processes: shown.confirmedProcesses)), encoding: .utf8) ?? ""
        #expect(body.contains("\"started\":\"Tue Dec 15 00:58:02 2026\""))
    }

    @Test func liveClientSendsAsCommandAndExplicitNullParent() throws {
        let body = PromptRequest(asCommand: true, submit: nil, text: "/clear")
        let json = String(data: try JSONEncoder().encode(body), encoding: .utf8) ?? ""
        #expect(json.contains("\"asCommand\":true"))
        let top = String(data: try JSONEncoder().encode(ThreadMoveBody(parentThreadId: nil)), encoding: .utf8)
        #expect(top == #"{"parentThreadId":null}"#)
        let nest = String(data: try JSONEncoder().encode(ThreadMoveBody(parentThreadId: "thr_a")), encoding: .utf8)
        #expect(nest == #"{"parentThreadId":"thr_a"}"#)
        #expect(LiveDaemonClient.transcriptQuery(agentId: "a1", cursor: "c9").map(\.name) == ["agentId", "cursor"])
    }
}
