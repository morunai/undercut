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
        let merged = TranscriptMerge.newest(cached: msgs(1...200), fetched: msgs(101...300))
        XCTAssertEqual(merged.messages.map(\.uuid), (1...300).map { "m\($0)" })
        XCTAssertTrue(merged.keptOlder)
    }

    func testMergeKeepsMessagesStreamedDuringTheRequestBehind() {
        let merged = TranscriptMerge.newest(cached: msgs(2...3), fetched: msgs(1...2))
        XCTAssertEqual(merged.messages.map(\.uuid), ["m1", "m2", "m3"])
        XCTAssertFalse(merged.keptOlder)
    }

    /// No overlap: older cache is from before a gap (dropped; the cursor reloads it), newer messages stay.
    func testMergeAcrossAGapDropsTheStaleHistory() {
        let merged = TranscriptMerge.newest(cached: msgs(1...10) + [msg(500)], fetched: msgs(300...400))
        XCTAssertEqual(merged.messages.map(\.uuid), (300...400).map { "m\($0)" } + ["m500"])
        XCTAssertFalse(merged.keptOlder)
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
