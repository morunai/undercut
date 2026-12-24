import Foundation
import Testing
@testable import Ccx

private typealias I = MockFixture.IDs

/// The mock behind a line that loses answers.
private final class LossyClient: DaemonClient, @unchecked Sendable {
    let label = "Lossy"
    let inner = MockDaemonClient(options: .init(script: .none, replyDelay: .seconds(60)))
    private let lock = NSLock()
    private var _snapshotFails = false
    private var _fetches = 0
    /// Prompts, new threads and transcripts end with this; whether the prompt gets there first.
    var failure: (any Error)?
    var delivers = false
    var delivery: PromptDelivery = .submitted
    var transcriptDelay: Duration = .zero
    var transcriptFails = false

    var snapshotFails: Bool {
        get { lock.withLock { _snapshotFails } }
        set { lock.withLock { _snapshotFails = newValue } }
    }
    var fetches: Int { lock.withLock { _fetches } }

    func fetchState() async throws -> StateSnapshot {
        let fails = lock.withLock { _fetches += 1; return _snapshotFails }
        if fails { throw URLError(.timedOut) }
        return try await inner.fetchState()
    }
    func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] {
        // As URLSession: cancelled with the task that asked.
        do { try await Task.sleep(for: transcriptDelay) } catch { throw URLError(.cancelled) }
        if transcriptFails { throw URLError(.timedOut) }
        return try await inner.fetchTranscript(threadId: threadId, agentId: agentId)
    }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        if delivers { _ = try await inner.sendPrompt(threadId: threadId, text: text) }
        if let failure { throw failure }
        return PromptResponse(delivery: delivery, ok: true)
    }
    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?, groupId: String?) async throws -> CcxThread {
        throw failure ?? URLError(.unknown)
    }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
}

@Suite("Answers lost on the way")
@MainActor
struct LostAnswerTests {
    private let id = I.redisFork
    private let client = LossyClient()

    private func eventually(_ what: Comment, _ holds: () async -> Bool) async {
        for _ in 0..<300 {
            if await holds() { return }
            try? await Task.sleep(for: .milliseconds(20))
        }
        Issue.record(what)
    }

    private func connected() async -> AppStore {
        let store = AppStore(client: client)
        Task { await store.run() }
        await eventually("connected") { store.hasLoaded }
        return store
    }

    private func userMessage(_ text: String, uuid: String = UUID().uuidString) -> TranscriptMessage {
        Make.message(.user, uuid: uuid, session: "ses_\(id)", agentId: nil, ts: Date.now.epochMs, text: text)
    }

    // MARK: Prompts

    /// A dialog opened just then: the text is in the terminal's input, not sent.
    @Test func aPromptLeftInTheTerminalStaysInTheComposer() async {
        let store = await connected()
        client.delivery = .pending
        let draft = store.drafts[id]
        draft.edit("ship it")
        _ = await draft.send(through: store)
        #expect(draft.text == "ship it")
        #expect(draft.problem == "Your message is waiting in the terminal. Check it there before sending again.")
        store.stop()
    }

    @Test func aChatOpenedBeforeItsSessionLearnsIt() {
        let feed = TranscriptFeed()
        feed.merge(page: TranscriptPage(agentID: nil, messages: [], nextCursor: nil, sessionID: "", threadID: "t"))
        #expect(feed.sessionId == nil)
        feed.append([Make.message(.user, uuid: "a", session: "s1", agentId: nil, ts: 1, text: "hi")])
        #expect(feed.sessionId == "s1")
    }

    @Test func anOldMessageWithTheSameWordsIsNotTheWaitingPrompt() {
        let feed = TranscriptFeed()
        let now = Date.now.epochMs
        func page(_ messages: [TranscriptMessage]) -> TranscriptPage {
            TranscriptPage(agentID: nil, messages: messages, nextCursor: nil, sessionID: "s", threadID: "t")
        }
        func said(_ uuid: String, _ ts: Int) -> TranscriptMessage {
            Make.message(.user, uuid: uuid, session: "s", agentId: nil, ts: ts, text: "continue")
        }
        feed.queue("continue", earlier: [])
        feed.merge(page: page([said("old", now - 3_600_000)]))
        #expect(feed.queued.count == 1)
        feed.merge(page: page([said("old", now - 3_600_000), said("new", now)]))
        #expect(feed.queued.isEmpty)
    }

    @Test(arguments: [URLError.Code.timedOut, .networkConnectionLost])
    func aPromptWithoutAnAnswerIsNotCalledUnsentAndLeavesTheComposerOnceItIsInTheChat(_ code: URLError.Code) async {
        let store = await connected()
        store.feedShown(TranscriptKey(threadId: id, agentId: nil))
        await store.loadTranscript(threadId: id, agentId: nil)
        client.failure = URLError(code)
        let draft = store.drafts[id]
        draft.edit("ship it")
        _ = await draft.send(through: store)
        #expect(draft.text == "ship it")
        #expect(draft.problem == "This may have been sent. Check the chat before sending again.")

        store.apply(.transcriptAppended(threadId: id, agentId: nil, messages: [userMessage("something else")]))
        #expect(draft.text == "ship it")
        store.apply(.transcriptAppended(threadId: id, agentId: nil, messages: [userMessage("ship it")]))
        #expect(draft.text.isEmpty)
        #expect(draft.problem == nil)
        store.stop()
    }

    @Test func aPromptThatIsInTheChatBeforeItsAnswerIsLostCountsAsSent() async {
        let store = await connected()
        store.feedShown(TranscriptKey(threadId: id, agentId: nil))
        await store.loadTranscript(threadId: id, agentId: nil)
        client.failure = URLError(.timedOut)
        client.delivers = true
        store.batchInterval = .zero
        let outcome = await store.sendPrompt("ship it", to: id)
        // The event and the failure race: either way it is never "not sent".
        #expect(outcome == .sent(nil) || outcome == .unsure("This may have been sent. Check the chat before sending again."))
        store.stop()
    }

    @Test func whatWasTypedSinceStays() async {
        let store = await connected()
        await store.loadTranscript(threadId: id, agentId: nil)
        client.failure = URLError(.timedOut)
        let draft = store.drafts[id]
        draft.edit("ship it")
        _ = await draft.send(through: store)
        draft.edit("ship it tomorrow")
        store.feed(threadId: id, agentId: nil).append([userMessage("ship it")])
        #expect(draft.text == "ship it tomorrow")
        store.stop()
    }

    /// The same words said long ago, in a page loaded later, are not this prompt.
    @Test func anOlderPageIsNoProof() async {
        let feed = TranscriptFeed()
        feed.merge(page: TranscriptPage(agentID: nil, messages: [userMessage("one")], nextCursor: "c", sessionID: "ses_\(id)", threadID: id))
        var arrived = 0
        feed.awaitUnsure("continue", earlier: feed.said("continue")) { arrived += 1 }
        feed.queue("continue", earlier: feed.said("continue"))
        feed.prepend(page: TranscriptPage(agentID: nil, messages: [userMessage("continue")], nextCursor: nil, sessionID: "ses_\(id)", threadID: id))
        #expect(arrived == 0)
        #expect(feed.queued.count == 1)
        feed.append([userMessage("continue")])
        #expect(arrived == 1)
        #expect(feed.queued.isEmpty)
    }

    @Test func aRefusedConnectionIsStillNotSent() async {
        let store = await connected()
        client.failure = URLError(.cannotConnectToHost)
        guard case .failed(let why) = await store.sendPrompt("hi", to: id) else { Issue.record("not failed"); return }
        #expect(why.hasPrefix("Not sent."))
        store.stop()
    }

    @Test func aNewThreadWithoutAnAnswerMayStillCome() async {
        let store = await connected()
        client.failure = URLError(.timedOut)
        #expect(await store.createThread(projectId: I.undercut, kind: .task, worktree: true) == nil)
        #expect(store.lastError?.message == "Your Mac may still be working on it. The thread appears in the list when it's ready.")
        store.stop()
    }

    // MARK: Going away

    @Test func leavingBeforeTheHistoryIsThereIsNoError() async {
        let store = await connected()
        client.transcriptDelay = .milliseconds(200)
        let view = Task { await store.loadTranscript(threadId: I.recovery, agentId: nil) }
        try? await Task.sleep(for: .milliseconds(30))
        view.cancel()
        await view.value
        #expect(store.lastError == nil)
        #expect(!store.feed(threadId: I.recovery, agentId: nil).messages.isEmpty)
        store.stop()
    }

    /// An empty chat means "no messages" only once it is loaded.
    @Test func aChatKnowsWhetherItIsLoaded() async {
        let store = await connected()
        let key = TranscriptKey(threadId: I.recovery, agentId: nil), feed = store.feed(threadId: I.recovery, agentId: nil)
        store.feedShown(key)
        #expect(feed.load == .loading)
        client.transcriptFails = true
        await store.loadTranscript(threadId: I.recovery, agentId: nil)
        #expect(feed.load == .failed)
        #expect(store.lastError == nil, "the empty chat says it, with a button")
        client.transcriptFails = false
        await store.loadTranscript(threadId: I.recovery, agentId: nil)
        #expect(feed.load == .loaded)
        #expect(!feed.rows.isEmpty)
        store.stop()
    }

    // MARK: Connecting

    @Test func aFailedSnapshotIsTriedAgainAlthoughTheEventsConnect() async {
        client.snapshotFails = true
        let store = AppStore(client: client)
        Task { await store.run() }
        await eventually("offline") { store.isOffline }
        #expect(!store.hasLoaded, "an empty state is not the Mac's state")
        await store.retry()
        #expect(store.isOffline && store.retrying, "nothing looks connected before the Mac has answered")
        #expect(!store.hasLoaded)
        await eventually("still offline") { store.isOffline && !store.retrying }
        client.snapshotFails = false
        await eventually("connected by itself") { store.hasLoaded && !store.isOffline }
        #expect(store.connectionEpoch == 1)
        store.stop()
    }

    @Test func aPromptQueuedInATurnThatEndedUnseenIsLetGo() async throws {
        let store = await connected()
        store.apply(.threadStatus(threadId: id, status: .working))
        let feed = store.feed(threadId: id, agentId: nil)
        feed.queue("and the docs", earlier: [])
        var state = await client.inner.currentState
        state.apply(.threadStatus(threadId: id, status: .idle))
        store.apply(.snapshot(state.snapshot))
        #expect(feed.queued.count == 1, "its message may be on the way")
        await eventually("let go") { feed.queued.isEmpty }
        store.stop()
    }

    @Test func aLateAnswerSaysWhatTheMacSays() {
        let gone = DaemonClientError.http(status: 410, code: "gone", message: "this request expired; answer it in the terminal")
        #expect(HumanError.describe(gone).sentence == "This request expired; answer it in the terminal.")
    }

    // MARK: Other threads

    @Test func aThreadThatWaitsIsNoticedUntilItIsAnswered() async {
        let store = await connected()
        store.apply(.threadStatus(threadId: id, status: .working))
        store.apply(.threadStatus(threadId: id, status: .needsInput))
        #expect(store.notices.map(\.threadId) == [id])
        #expect(store.notices.first?.isWaiting == true)
        store.apply(.threadStatus(threadId: id, status: .working))
        #expect(store.notices.isEmpty)
        store.stop()
    }

    @Test func anAnswerLeadsOnToTheThreadThatWaitsLongest() throws {
        let store = AppStore(client: client, autoReconnect: false)
        store.apply(.snapshot(MockFixture.standard().state.snapshot))
        let here = I.lazyResumeFork
        func next() -> String? { store.nextWaiting(after: here)?.id }
        #expect(next() == nil, "nothing was answered")
        store.answered(here)
        #expect(next() == nil, "it still waits itself")
        let request = try #require(store.state.pendingPermission(forThread: here))
        store.apply(.permission(request.patched(["status": .string("allowed")])))
        store.apply(.threadStatus(threadId: here, status: .working))
        #expect(next() == I.cartRounding)
        store.apply(.threadStatus(threadId: I.cartRounding, status: .working))
        #expect(next() == I.onboarding)
        #expect(store.nextWaiting(after: I.recovery) == nil, "only where you answered")
        store.forgetAnswer(in: I.recovery)
        #expect(next() == I.onboarding)
        let trust = try #require(store.state.thread(I.onboarding))
        store.apply(.threadUpserted(trust.patched(["unmanaged": .bool(true)])))
        #expect(next() == nil, "it can't be answered here")
        store.apply(.threadUpserted(trust))
        store.forgetAnswer(in: here)
        #expect(next() == nil, "left, or something is written")
        store.apply(.threadStatus(threadId: here, status: .exited))
        store.answered(here)
        #expect(next() == nil, "ended is not answered")
    }

    @Test func requestsInARowDoNotLeadOnInBetween() async throws {
        let store = AppStore(client: client, autoReconnect: false)
        store.apply(.snapshot(MockFixture.standard().state.snapshot))
        let here = I.lazyResumeFork
        let request = try #require(store.state.pendingPermission(forThread: here))
        store.apply(.permission(request.patched(["status": .string("allowed")])))
        store.apply(.threadStatus(threadId: here, status: .working))
        store.answered(here, after: .milliseconds(50))
        store.forgetAnswer(in: here)
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.nextWaiting(after: here) == nil, "the next request came")
        store.answered(here, after: .milliseconds(50))
        await eventually("leads on after the pause") { store.nextWaiting(after: here) != nil }
    }

    @Test func aFinishedTurnIsNoticedOnceAndUntilItIsRead() async throws {
        let store = await connected()
        store.apply(.threadStatus(threadId: id, status: .idle))
        let t = try #require(store.state.thread(id))
        let unread = t.patched(["unread": .object(["at": .number(5), "text": .string("Done.")])])
        store.apply(.threadUpserted(unread))
        #expect(store.notices.first?.kind == .finished(text: "Done."))
        #expect(store.notices.first?.title == "\(t.title) finished")
        store.dismissNotice(id)
        store.apply(.threadUpserted(unread.patched(["title": .string("renamed")])))
        #expect(store.notices.isEmpty)
        store.apply(.threadUpserted(unread.patched(["unread": .object(["at": .number(6)])])))
        #expect(store.notices.count == 1)
        store.apply(.threadUpserted(t))
        #expect(store.notices.isEmpty)
        let failed = t.patched(["unread": .object(["at": .number(7)]), "status": .string("failed")])
        store.apply(.threadUpserted(failed))
        #expect(store.notices.first?.kind == .stopped())
        // A usage limit ended the turn: stopped, never finished.
        store.apply(.threadUpserted(t))
        let limit: JSONValue = .object(["at": .number(8), "text": .string("You've hit your limit · resets 3pm (Asia/Saigon)"), "failed": .bool(true)])
        store.apply(.threadUpserted(t.patched(["unread": limit])))
        #expect(store.notices.first?.title == "\(t.title) stopped")
        #expect(store.notices.first?.body == "Usage limit reached. Resets 3pm (Asia/Saigon).")
        store.stop()
    }

    @Test func openingAThreadClosesWhatLiesOverIt() {
        let router = Router(options: LaunchOptions())
        router.path = [.thread("a")]
        let before = router.arrivals
        router.openThread("a", projectId: "p")
        #expect(router.arrivals == before + 1)
        #expect(router.openThreadId == "a")
    }
}

/// Notes the time limit of each request and answers none.
private final class LimitRecorder: URLProtocol {
    nonisolated(unsafe) static var limits: [String: TimeInterval] = [:]

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.limits["\(request.httpMethod ?? "") \(request.url?.path() ?? "")"] = request.timeoutInterval
        client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
    }
    override func stopLoading() {}
}

@Suite("Time limits", .serialized)
struct TimeLimitTests {
    @Test func aBigFileGetsTimeForItsSize() {
        #expect(LiveDaemonClient.uploadTimeout(bytes: 1_000_000) == 120)
        #expect(LiveDaemonClient.uploadTimeout(bytes: 40_000_000) == 1600)
    }

    /// The daemon allows `git fetch` alone 20 s, then checks out the folder.
    @Test func whatTakesTheMacAWhileMayTakeAWhile() async {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LimitRecorder.self]
        let client = LiveDaemonClient(endpoint: DaemonEndpoint(baseURL: URL(string: "http://127.0.0.1:9")!, token: "t"),
                                      session: URLSession(configuration: config))
        _ = try? await client.createThread(projectId: "p", kind: .task, worktree: true, branch: nil, groupId: nil)
        _ = try? await client.forkThread(threadId: "t")
        _ = try? await client.deleteThread(threadId: "t", force: false, request: nil)
        _ = try? await client.deleteProject(projectId: "p", force: true)
        try? await client.adoptThread(threadId: "t", force: false)
        try? await client.takeoverThread(threadId: "t", processes: [])
        #expect(LimitRecorder.limits.count == 6)
        #expect(LimitRecorder.limits.values.allSatisfy { $0 == LiveDaemonClient.slowTimeout }, "\(LimitRecorder.limits)")
    }
}
