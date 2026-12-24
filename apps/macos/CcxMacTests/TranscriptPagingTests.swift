import XCTest
@testable import Ccx

/// Paged transcripts (GET /v1/threads/:id/transcript: newest page first, `nextCursor` for the page before it).
@MainActor
final class TranscriptPagingTests: XCTestCase {
    func msg(_ n: Int, session: String = "s") -> TranscriptMessage {
        let json: [String: Any] = ["kind": "user", "uuid": "m\(n)", "sessionId": session, "ts": n * 1000, "text": "m\(n)"]
        return try! JSONDecoder().decode(TranscriptMessage.self, from: Fixtures.data(json))
    }

    func msgs(_ r: ClosedRange<Int>, session: String = "s") -> [TranscriptMessage] { r.map { msg($0, session: session) } }

    func page(_ r: ClosedRange<Int>?, next: String?, session: String = "s") -> TranscriptPage {
        TranscriptPage(agentID: nil, messages: r.map { msgs($0, session: session) } ?? [], nextCursor: next, sessionID: session,
                       threadID: "thr_1")
    }

    /// The review's example: held 1…200, a reconnect fetches 101…300 → 1…300 in order (was 101…300, 1…100).
    func testMergeKeepsOlderHistoryInFront() {
        let merged = TranscriptMerge.newest(held: msgs(1...200), fetched: msgs(101...300))
        XCTAssertEqual(merged.messages.map(\.uuid), (1...300).map { "m\($0)" })
        XCTAssertTrue(merged.keptOlder)
    }

    func testMergeKeepsMessagesStreamedDuringTheRequestBehind() {
        let merged = TranscriptMerge.newest(held: msgs(2...2), fetched: msgs(1...2), streamed: [msg(3)])
        XCTAssertEqual(merged.messages.map(\.uuid), ["m1", "m2", "m3"])
        XCTAssertFalse(merged.keptOlder)
    }

    /// No overlap: older cache is from before a gap (dropped; the cursor reloads it), newer messages stay.
    func testMergeAcrossAGapDropsTheStaleHistory() {
        let merged = TranscriptMerge.newest(held: msgs(1...10), fetched: msgs(300...400), streamed: [msg(500)])
        XCTAssertEqual(merged.messages.map(\.uuid), (300...400).map { "m\($0)" } + ["m500"])
        XCTAssertFalse(merged.keptOlder)
    }

    /// H6: held 1…200, 201…500 written while offline, 501 streamed in during the reconnect fetch whose page is
    /// 302…501. 501 is on the page, but nothing held connects to it: 1…200 is dropped and the page's cursor kept.
    func testStreamedMessageDoesNotBridgeAGap() {
        var state = DaemonState()
        let key = TranscriptKey(threadId: "thr_1", agentId: nil)
        state.mergeTranscript(msgs(1...200), for: key)
        let heldAtStart = Set(state.transcripts[key]!.map(\.uuid))
        state.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [msg(501)]))
        XCTAssertFalse(state.mergeTranscript(msgs(302...501), for: key, heldAtStart: heldAtStart))
        XCTAssertEqual(state.transcripts[key]?.map(\.uuid), (302...501).map { "m\($0)" })
        // Messages of an abandoned (rewound) branch the page no longer has are dropped, not appended after it.
        let merged = TranscriptMerge.newest(held: msgs(1...6) + [msg(9_000_000).patchedUUID("abandoned", ts: 6_500)],
                                            fetched: msgs(5...9))
        XCTAssertEqual(merged.messages.map(\.uuid), (1...9).map { "m\($0)" })
    }

    func testStoreReloadDoesNotBridgeAGapWithAStreamedMessage() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200, next: nil)]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        store.load(api.snapshot)
        api.transcriptPages[nil] = page(302...501, next: "c301")
        api.duringTranscriptFetch = {
            store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [self.msg(501)], sessionId: "s"))
        }
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (302...501).map { "m\($0)" })
        XCTAssertTrue(store.hasOlderTranscript(threadId: "thr_1", agentId: nil), "201…301 stay reachable")
    }

    /// A fork's first turn copies the conversation it came from: the daemon leaves that out of the stream and sends one
    /// empty `omitted` event. The chat on screen fetches the newest page and holds each message once, also those that
    /// streamed in before the event and while the page was on its way.
    func testHistoryLeftOutOfTheStreamIsFetchedAsTheNewestPage() async throws {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        store.transcriptShown(TranscriptKey(threadId: "thr_1", agentId: nil))
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [msg(201)], sessionId: "s"))
        api.transcriptPages[nil] = page(101...203, next: "c100")
        api.duringTranscriptFetch = {
            store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: self.msgs(202...203), sessionId: "s"))
        }
        let omitted = Fixtures.event("transcript.appended", payload: ["threadId": "thr_1", "sessionId": "s", "messages": [], "omitted": true],
                                     threadId: "thr_1")
        store.apply(try XCTUnwrap(WireCompat.decodeMacEvent(omitted)))
        for _ in 0..<100 where !store.hasOlderTranscript(threadId: "thr_1", agentId: nil) { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (101...203).map { "m\($0)" })
        XCTAssertTrue(store.hasOlderTranscript(threadId: "thr_1", agentId: nil))
    }

    /// S1: `/clear` (the thread's active session changes) replaces the held transcript and reloads; a fetch still
    /// running for the old session is dropped; messages of a session that is not the active one are ignored.
    func testActiveSessionChangeInvalidatesTheTranscript() async throws {
        let api = FakeAPI()
        api.snapshot = try WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [
            Fixtures.threadJSON(extra: ["activeSessionId": "a"])])))
        api.transcriptPages = [nil: page(1...5, next: "c1", session: "a")]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertTrue(store.hasOlderTranscript(threadId: "thr_1", agentId: nil))
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [msg(99, session: "x")], sessionId: "x"))
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).count, 5, "not the active session: ignored")

        // A reload whose page is still the old session's, overtaken by the switch: dropped.
        store.load(api.snapshot)
        api.transcriptPages[nil] = page(1...6, next: "c1", session: "a")
        let cleared = Fixtures.thread(Fixtures.threadJSON(extra: ["activeSessionId": "b"]))
        api.duringTranscriptFetch = {
            api.duringTranscriptFetch = nil
            api.transcriptPages[nil] = self.page(50...51, next: nil, session: "b")
            store.apply(.threadUpserted(cleared))
        }
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertFalse(store.transcript(threadId: "thr_1", agentId: nil).contains { $0.sessionID == "a" })
        XCTAssertFalse(store.hasOlderTranscript(threadId: "thr_1", agentId: nil))
        // The switch reloads the new session's newest page.
        for _ in 0..<100 where store.transcript(threadId: "thr_1", agentId: nil).isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), ["m50", "m51"])
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [msg(52, session: "b")], sessionId: "b"))
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), ["m50", "m51", "m52"])
    }

    func testOlderPageGoesInFront() {
        XCTAssertEqual(TranscriptMerge.older(msgs(1...3), before: msgs(3...5)).map(\.uuid), ["m1", "m2", "m3", "m4", "m5"])
    }

    func testStoreLoadsOlderPagesWithTheCursor() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(201...400, next: "c200"), "c200": page(1...200, next: nil)]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).count, 200)
        XCTAssertTrue(store.hasOlderTranscript(threadId: "thr_1", agentId: nil))
        await store.loadOlderTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (1...400).map { "m\($0)" })
        XCTAssertFalse(store.hasOlderTranscript(threadId: "thr_1", agentId: nil))
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("transcript") }, ["transcript -", "transcript c200"])

        // Reconnect: the newest page moved on; history stays in order and the start is still known.
        store.load(api.snapshot)
        api.transcriptPages[nil] = page(301...450, next: "c300")
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (1...450).map { "m\($0)" })
        XCTAssertFalse(store.hasOlderTranscript(threadId: "thr_1", agentId: nil), "1… is held: no cursor needed")
    }

    func testAnotherSessionReplacesTheHeldTranscript() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...5, next: nil, session: "a")]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        store.load(api.snapshot)
        api.transcriptPages[nil] = page(1...2, next: nil, session: "b")
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.sessionID), ["b", "b"])
    }

    func testStaleCursorReloadsTheNewestPage() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(201...400, next: "c200")]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        api.error = DaemonClientError.http(status: 400, code: "bad_request", message: "transcript cursor no longer on the active chain; reload")
        let reload = Task { await store.loadOlderTranscript(threadId: "thr_1", agentId: nil) }
        await reload.value
        XCTAssertEqual(api.calls.suffix(2), ["transcript c200", "transcript -"])
        XCTAssertNil(store.toast)
    }
}

private extension TranscriptMessage {
    func patchedUUID(_ uuid: String, ts: Int) -> TranscriptMessage {
        var json = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self))) as? [String: Any] ?? [:]
        json["uuid"] = uuid
        json["ts"] = ts
        return try! JSONDecoder().decode(TranscriptMessage.self, from: Fixtures.data(json))
    }
}
