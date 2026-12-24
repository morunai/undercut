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

    /// What the Mac left out, thinking the chat is not on screen, is fetched; for one that is not, when it is shown.
    @Test func aGapInTheChatOnScreenIsFetched() async throws {
        let store = AppStore(client: MockDaemonClient(fixture: .standard(longTranscript: true), options: .init(script: .none)))
        let key = TranscriptKey(threadId: MockFixture.CI.longThread, agentId: nil)
        await store.loadTranscript(threadId: key.threadId, agentId: nil)
        let feed = store.feed(threadId: key.threadId, agentId: nil)
        let held = feed.messages.map(\.uuid)
        #expect(!held.isEmpty)
        feed.reset()
        store.apply(.transcriptGap(key))
        try await Task.sleep(for: .milliseconds(200))
        #expect(feed.messages.isEmpty)
        store.feedShown(key)
        store.apply(.transcriptGap(key))
        let end = ContinuousClock.now + .seconds(5)
        while feed.messages.isEmpty, .now < end { try await Task.sleep(for: .milliseconds(20)) }
        #expect(feed.messages.map(\.uuid) == held)
    }

    /// H6: a message streamed in during the reconnect fetch is on the newest page, but the held history (1…200)
    /// ends before a gap: it must not pass for history that connects to the page.
    @Test func streamedMessageDoesNotBridgeAGap() {
        let feed = TranscriptFeed()
        feed.merge(page: page(1...200, next: nil))
        let heldAtStart = Set(feed.messages.map(\.uuid))
        feed.append([m(501)])
        feed.merge(page: page(302...501, next: "c301"), heldAtStart: heldAtStart)
        #expect(feed.messages.map(\.uuid) == (302...501).map { "m\($0)" })
        #expect(feed.olderCursor == "c301", "201…301 stay reachable")
        // A real overlap still keeps the history in front.
        let held = Set(feed.messages.map(\.uuid))
        feed.append([m(502)])
        feed.merge(page: page(401...502, next: "c400"), heldAtStart: held)
        #expect(feed.messages.map(\.uuid) == (302...502).map { "m\($0)" })
        #expect(feed.olderCursor == "c301")
    }

    /// H6: messages of a rewound (abandoned) branch the newest page no longer has are dropped, not appended after it.
    @Test func supersededMessagesAreDropped() {
        let abandoned = Make.message(.assistantText, uuid: "old-branch", session: "s", agentId: nil, ts: 6_500, text: "x")
        let merged = TranscriptMerge.newest(held: (1...6).map { m($0) } + [abandoned], fetched: (5...9).map { m($0) })
        #expect(merged.messages.map(\.uuid) == (1...9).map { "m\($0)" })
        #expect(merged.keptOlder)
        let streamed = TranscriptMerge.newest(held: (1...6).map { m($0) }, fetched: (5...9).map { m($0) }, streamed: [m(10)])
        #expect(streamed.messages.map(\.uuid) == (1...10).map { "m\($0)" })
    }

    /// S1: the daemon's `sessionId` reaches the reducer, and a `/clear` (new active session) replaces the held
    /// transcript instead of mixing the two; messages of a session that is not the active one are ignored.
    @Test func activeSessionChangeInvalidatesTheFeed() async throws {
        let client = MockDaemonClient(fixture: .standard(longTranscript: true), options: .init(script: .none, transcriptPageSize: 50))
        let store = AppStore(client: client)
        store.apply(.snapshot(try await client.fetchState()))
        let id = MockFixture.CI.longThread
        let key = TranscriptKey(threadId: id, agentId: nil)
        store.feedShown(key)
        await store.loadTranscript(threadId: id, agentId: nil)
        let feed = store.feed(threadId: id, agentId: nil)
        let old = try #require(feed.sessionId)
        #expect(feed.hasOlder)
        // Wire mapping keeps the session.
        // Decoded from JSON, not the generated memberwise initializer (it grows with every new event field).
        let messages = String(decoding: try! JSONEncoder().encode([m(1, session: "other")]), as: UTF8.self)
        let json = #"{"type":"transcript.appended","seq":1,"ts":1,"threadId":"\#(id)","payload":{"threadId":"\#(id)","sessionId":"other","messages":\#(messages)}}"#
        let wire = try! JSONDecoder().decode(Event.self, from: Data(json.utf8))
        guard case .transcriptAppended(_, _, _, let session)? = DaemonEvent(event: wire) else { Issue.record("not mapped"); return }
        #expect(session == "other")
        // A session that is not the thread's active one: ignored.
        let count = feed.messages.count
        store.apply(.transcriptAppended(threadId: id, agentId: nil, messages: [m(9001, session: "other")], sessionId: "other"))
        #expect(feed.messages.count == count)
        // `/clear`: the thread's active session moves on; the old session's messages go, so does its cursor.
        let thread = try #require(store.state.thread(id))
        store.apply(.threadUpserted(thread.patched(["activeSessionId": .string("new")])))
        #expect(feed.sessionId == "new")
        #expect(feed.messages.isEmpty)
        #expect(!feed.hasOlder)
        store.apply(.transcriptAppended(threadId: id, agentId: nil, messages: [m(9002, session: "new")], sessionId: "new"))
        #expect(feed.messages.map(\.uuid) == ["m9002"])
        #expect(old != "new")
    }

    /// S3: a feed nobody shows takes no streamed messages (marked stale instead); batches already buffered are
    /// coalesced into one grouping pass.
    @Test func hiddenFeedsSkipStreamingAndBatchesCoalesce() async throws {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        let key = TranscriptKey(threadId: "t", agentId: nil)
        let feed = store.feed(threadId: "t", agentId: nil)
        feed.merge(fetched: [m(1)])
        store.apply(.transcriptAppended(threadId: "t", agentId: nil, messages: [m(2)]))
        #expect(feed.messages.map(\.uuid) == ["m1"], "hidden: not regrouped in the background")
        store.feedShown(key)
        store.receive(.transcriptAppended(threadId: "t", agentId: nil, messages: [m(3, .assistantText)]))
        store.receive(.transcriptAppended(threadId: "t", agentId: nil, messages: [m(4, .assistantText)]))
        #expect(feed.messages.count == 1, "buffered until the stream has nothing more")
        store.flushTranscripts()
        #expect(feed.messages.map(\.uuid) == ["m1", "m3", "m4"])
        #expect(feed.lastRegroupCount == 2, "one pass for both batches")
        store.receive(.transcriptAppended(threadId: "t", agentId: nil, messages: [m(5, .assistantText)]))
        store.receive(.threadRemoved(id: "other"))
        #expect(feed.messages.last?.uuid == "m5", "another event applies what is pending first")
        store.feedHidden(key)
        #expect(!store.isShown(key))
    }

    /// S3: one long autonomous turn (a single user message, thousands of tool calls, results a batch later)
    /// streams at the cost of each batch, and ends with exactly the items of a full regroup.
    @Test func longSingleTurnStreamsIncrementally() {
        var all: [TranscriptMessage] = [m(0)]
        for n in 1...1500 {
            let use = Make.message(.toolUse, uuid: "u\(n)", session: "s", agentId: nil, ts: n * 10, name: n % 50 == 0 ? "Agent" : "Bash",
                                   toolUseId: "tu\(n)", input: ["command": .string("ls \(n)")])
            all.append(use)
            if n % 7 == 0 { all.append(Make.message(.thinking, uuid: "th\(n)", session: "s", agentId: nil, ts: n * 10 + 1, text: "hmm")) }
            if n > 1 {
                all.append(Make.message(.toolResult, uuid: "r\(n - 1)", session: "s", agentId: nil, ts: n * 10 + 2,
                                        toolUseId: "tu\(n - 1)", content: "ok", isError: false))
            }
            if n % 100 == 0 { all.append(Make.message(.assistantText, uuid: "a\(n)", session: "s", agentId: nil, ts: n * 10 + 3, text: "progress \(n)")) }
        }
        let feed = TranscriptFeed()
        feed.merge(fetched: Array(all.prefix(10)))
        var i = 10
        var maxPass = 0
        while i < all.count {
            let batch = Array(all[i..<min(all.count, i + 3)])
            feed.append(batch)
            maxPass = max(maxPass, feed.lastRegroupCount)
            i += 3
        }
        #expect(maxPass <= 3, "each batch costs itself, not the turn (\(maxPass))")
        let full = ChatItem.grouped(from: feed.messages)
        #expect(String(describing: feed.items) == String(describing: full))
        #expect(feed.rows.map(\.id) == full.map(\.id))
    }

    /// The incremental grouper against a full regroup on random transcripts: results late, early (before their
    /// call), for earlier turns, repeated; upserts; agent calls, shared files, notes, turn durations.
    @Test func incrementalGrouperMatchesFullRegroupOnRandomTranscripts() {
        var rng = SplitMix(seed: 7)
        for round in 0..<60 {
            var all: [TranscriptMessage] = []
            var open: [String] = []
            var ts = 0
            for n in 0..<Int.random(in: 20...160, using: &rng) {
                ts += Int.random(in: 1...400_000, using: &rng)
                switch Int.random(in: 0..<12, using: &rng) {
                case 0: all.append(Make.message(.user, uuid: "x\(n)", session: "s", agentId: nil, ts: ts, text: "q\(n)"))
                case 1, 2: all.append(Make.message(.assistantText, uuid: "x\(n)", session: "s", agentId: nil, ts: ts, text: "a\(n)"))
                case 3: all.append(Make.message(.thinking, uuid: "x\(n)", session: "s", agentId: nil, ts: ts, text: "t"))
                case 4, 5, 6:
                    let names = ["Bash", "Read", "Agent", "SendUserFile", "Task", "Edit", "ExitPlanMode"]
                    let tool = "tu\(Int.random(in: 0..<(n + 2), using: &rng))"
                    open.append(tool)
                    all.append(Make.message(.toolUse, uuid: "x\(n)", session: "s", agentId: nil, ts: ts,
                                            name: names.randomElement(using: &rng), toolUseId: tool, input: ["plan": .string("p")]))
                case 7, 8, 9:
                    let tool = Bool.random(using: &rng) || open.isEmpty ? "tu\(Int.random(in: 0..<(n + 2), using: &rng))"
                        : open.randomElement(using: &rng)!
                    all.append(Make.message(.toolResult, uuid: "x\(n)", session: "s", agentId: nil, ts: ts, toolUseId: tool,
                                            content: "r\(n)", isError: false))
                case 10:
                    all.append(Make.message(.system, uuid: "x\(n)", session: "s", agentId: nil, ts: ts, text: "n")
                        .patched(["subtype": ["turn_duration", "api_error", nil].randomElement(using: &rng)!.map(JSONValue.string)]))
                default:
                    all.append(Make.message(.compactBoundary, uuid: "x\(n)", session: "s", agentId: nil, ts: ts))
                }
            }
            let feed = TranscriptFeed()
            var i = 0
            while i < all.count {
                let size = Int.random(in: 1...6, using: &rng)
                var batch = Array(all[i..<min(all.count, i + size)])
                if i > 0, Int.random(in: 0..<5, using: &rng) == 0 {
                    // Re-deliver a held message (an upsert), sometimes with new text.
                    let old = all[Int.random(in: 0..<i, using: &rng)]
                    let changed = old.patched(["text": .string("edited \(round)")])
                    if let k = all.firstIndex(where: { $0.uuid == old.uuid }) { all[k] = changed }
                    batch.append(changed)
                }
                feed.append(batch)
                i += size
            }
            let full = ChatItem.grouped(from: feed.messages)
            #expect(feed.messages.map(\.uuid) == all.map(\.uuid))
            #expect(String(describing: feed.items) == String(describing: full), "round \(round)")
            #expect(feed.rows.map(\.id) == full.map(\.id), "round \(round)")
        }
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
        #expect(body.contains("\"sessionId\":\"ses_\(id)\""), "B5: each process is confirmed with the session it wrote")
    }

    /// B5: the confirmation names the session per process (a process listed without one gets the session shown);
    /// a process whose start time the daemon could not read cannot be taken over at all.
    @Test func takeoverConfirmsTheSessionPerProcess() throws {
        let base = OpenElsewhere(app: "Warp", duplicate: false, pid: 7, pids: [7, 8],
                                 processes: [ProcessIdentity(pid: 7, sessionID: nil, started: "Mon"),
                                             ProcessIdentity(pid: 8, sessionID: "ses_b", started: "Tue")],
                                 sessionID: "ses_a", since: 0, tty: nil)
        #expect(base.confirmedProcesses.map(\.sessionID) == ["ses_a", "ses_b"])
        #expect(base.takeoverBlocker == nil)
        let moved = base.patched(["processes": .array([.object(["pid": .number(7), "started": .string("Mon"), "sessionId": .string("ses_c")]),
                                                       .object(["pid": .number(8), "started": .string("Tue"), "sessionId": .string("ses_b")])])])
        #expect(moved.confirmedProcesses != base.confirmedProcesses, "same pids and start times, another session")
        let unknown = base.patched(["processes": .array([.object(["pid": .number(7), "started": .string(""), "sessionId": .string("ses_a")])])])
        #expect(unknown.takeoverBlocker != nil)
        let old = base.patched(["processes": nil])
        #expect(old.confirmedProcesses == [ProcessIdentity(pid: 7, sessionID: "ses_a", started: ""),
                                           ProcessIdentity(pid: 8, sessionID: "ses_a", started: "")])
    }

    @Test func liveClientSendsAsCommandAndExplicitNullParent() throws {
        let body = PromptRequest(asCommand: true, reportBack: nil, submit: nil, text: "/clear", whileWorking: nil)
        let json = String(data: try JSONEncoder().encode(body), encoding: .utf8) ?? ""
        #expect(json.contains("\"asCommand\":true"))
        let top = String(data: try JSONEncoder().encode(ThreadMoveBody(parentThreadId: nil)), encoding: .utf8)
        #expect(top == #"{"parentThreadId":null}"#)
        let nest = String(data: try JSONEncoder().encode(ThreadMoveBody(parentThreadId: "thr_a")), encoding: .utf8)
        #expect(nest == #"{"parentThreadId":"thr_a"}"#)
        #expect(LiveDaemonClient.transcriptQuery(agentId: "a1", cursor: "c9").map(\.name) == ["agentId", "cursor"])
    }
}

/// Deterministic random numbers for the grouping fuzz test.
struct SplitMix: RandomNumberGenerator {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
