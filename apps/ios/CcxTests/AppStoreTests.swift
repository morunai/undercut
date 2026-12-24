import Foundation
import Testing
@testable import Ccx

/// A daemon that can be switched between failing and healthy.
private actor FlakyClient: DaemonClient {
    nonisolated let label = "Flaky"
    var failing = true
    private let healthy = MockDaemonClient(options: .init(script: .none))

    func setFailing(_ value: Bool) { failing = value }

    func fetchState() async throws -> StateSnapshot {
        if failing { throw DaemonClientError.http(status: 503, code: "unavailable") }
        return try await healthy.fetchState()
    }

    func events() async -> AsyncStream<DaemonEvent> {
        // Mirrors LiveDaemonClient: a down daemon also drops the socket.
        if failing { return AsyncStream { $0.finish() } }
        return await healthy.events()
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }

    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        if failing { throw DaemonClientError.http(status: 503, code: "unavailable") }
        return PromptResponse(delivery: .submitted, ok: true)
    }

    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {
        if failing { throw DaemonClientError.http(status: 503, code: "unavailable") }
    }

    func openThread(threadId: String) async throws {
        if failing { throw DaemonClientError.http(status: 503, code: "unavailable") }
    }

    func trustThread(threadId: String) async throws {
        if failing { throw DaemonClientError.http(status: 503, code: "unavailable") }
    }

    func adoptThread(threadId: String, force: Bool) async throws {}

    func openLaneShell(laneId: String) async throws {}

    nonisolated func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
}

/// Answers prompts with the daemon's gate refusal.
private struct RefusingClient: DaemonClient {
    let label = "Refusing"
    let inner = MockDaemonClient(options: .init(script: .none))
    func fetchState() async throws -> StateSnapshot { try await inner.fetchState() }
    func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        throw DaemonClientError.http(status: 409, code: "conflict",
                                     message: "thread \(threadId) is working; prompts are accepted when idle")
    }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
    /// As a daemon from before Thread.icon answers.
    func setThreadIcon(threadId: String, kind: String?) async throws {
        throw DaemonClientError.http(status: 400, code: "bad_request", message: "UpdateThreadRequest: must NOT have additional properties")
    }
}

/// Answers the end of a terminal with this status; nil: it is stopped.
private struct StoppingClient: DaemonClient {
    let label = "Stopping"
    let status: Int?
    let inner = MockDaemonClient(options: .init(script: .none))
    func fetchState() async throws -> StateSnapshot { try await inner.fetchState() }
    func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { PromptResponse(delivery: nil, ok: true) }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
    func deleteTerminal(terminalId: String) async throws {
        if let status { throw DaemonClientError.http(status: status, code: nil) }
    }
}

/// Pictures that take a while; counts the downloads.
private actor SlowMediaClient: DaemonClient {
    nonisolated let label = "Slow media"
    private(set) var fetches = 0

    func fetchState() async throws -> StateSnapshot { throw DaemonClientError.unsupported }
    func events() async -> AsyncStream<DaemonEvent> { AsyncStream { $0.finish() } }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data {
        fetches += 1
        try await Task.sleep(for: .milliseconds(300))
        return Data("png".utf8)
    }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { throw DaemonClientError.unsupported }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    nonisolated func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
}

@Suite("AppStore errors and offline")
@MainActor
struct AppStoreTests {
    @Test func anOlderMacSaysToUpdateItWhenAnIconIsPicked() async {
        let store = AppStore(client: RefusingClient(), autoReconnect: false)
        #expect(await store.setIcon("thr_x", .game) == false)
        #expect(store.lastError?.message.contains("too old for this") == true)
        #expect(store.lastError?.message.contains("additional properties") == false)
    }

    /// Only looking at it reads it (`ReadsOpenThread`): a chat that is open on a locked iPhone stays unread.
    @Test func aFinishedTurnIsReadOnRequestOnly() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        let state = try await client.fetchState()
        store.apply(.snapshot(state))
        let events = await client.events()
        let pump = Task { for await e in events { store.apply(e) } }
        defer { pump.cancel() }
        let (a, b) = (state.threads[0], state.threads[1])
        let unread: [String: JSONValue?] = ["unread": .object(["at": .number(1), "text": .string("Done.")])]
        store.apply(.threadUpserted(a.patched(unread)))
        store.apply(.threadUpserted(b.patched(unread)))
        #expect(store.state.thread(a.id)?.unread?.text == "Done.")
        let key = TranscriptKey(threadId: a.id, agentId: nil)
        store.feedShown(key)
        try await Task.sleep(for: .milliseconds(100))
        #expect(store.state.thread(a.id)?.unread != nil)
        await store.markRead(a.id)
        for _ in 0..<100 where store.state.thread(a.id)?.unread != nil { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.thread(a.id)?.unread == nil)
        #expect(store.state.thread(b.id)?.unread != nil)
    }

    /// A picture whose view went away halfway is not fetched again from the start.
    @Test func aPictureDownloadOutlivesItsView() async throws {
        let client = SlowMediaClient()
        let store = AppStore(client: client, autoReconnect: false)
        let first = Task { await store.media(threadId: "t", agentId: nil, uuid: "u", index: 0, source: .block) }
        try await Task.sleep(for: .milliseconds(100))
        first.cancel()
        let data = await store.media(threadId: "t", agentId: nil, uuid: "u", index: 0, source: .block)
        #expect(data == Data("png".utf8))
        #expect(await client.fetches == 1)
    }

    /// Done from the phone puts the thread in the Done section; Reopen takes it out.
    @Test func aThreadIsMarkedDoneAndReopened() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        let state = try await client.fetchState()
        store.apply(.snapshot(state))
        let events = await client.events()
        let pump = Task { for await e in events { store.apply(e) } }
        defer { pump.cancel() }
        let id = try #require(state.threads.first { $0.status == .idle && $0.unread == nil }).id
        await store.setDone(id, true)
        for _ in 0..<100 where store.state.thread(id)?.status != .done { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.thread(id).map(HomeFeed.kind) == .done)
        await store.setDone(id, false)
        for _ in 0..<100 where store.state.thread(id)?.status == .done { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.state.thread(id).map(HomeFeed.kind) == .recent)
        #expect(store.lastError == nil)
    }

    /// The screen of a terminal closes with the terminal: it stays when the Mac could not stop it.
    @Test(arguments: [nil, 404, 503]) func aTerminalGoesOnlyWhenItIsStopped(status: Int?) async throws {
        let client = StoppingClient(status: status)
        let store = AppStore(client: client, autoReconnect: false)
        store.apply(.snapshot(try await client.fetchState()))
        #expect(store.state.terminals.contains { $0.id == "trm_dev" })
        await store.deleteTerminal("trm_dev")
        #expect(store.state.terminals.contains { $0.id == "trm_dev" } == (status == 503))
        #expect((store.lastError != nil) == (status == 503))
    }

    @Test func offlineBlamesTheRightDevice() {
        let mac = OfflineNotice.of(reason: "Timed out.", phoneOffline: false)
        #expect(mac.showsRetry && mac.detail.hasSuffix("Timed out.") && mac.bannerDetail == "Timed out.")
        let phone = OfflineNotice.of(reason: "Timed out.", phoneOffline: true)
        #expect(!phone.showsRetry && phone.title == "This iPhone is offline" && phone.banner == phone.title)
        #expect(!(phone.detail + phone.bannerDetail).contains("Mac") && !phone.detail.contains("Timed out."))
    }

    @Test func failedSnapshotGoesOfflineInsteadOfLookingEmpty() async {
        let store = AppStore(client: FlakyClient(), autoReconnect: false)
        await store.run()
        #expect(store.isOffline)
        #expect(!store.hasLoaded)
        #expect(store.state.projects.isEmpty)
    }

    @Test func retryRecoversOnceTheDaemonIsBack() async throws {
        let client = FlakyClient()
        let store = AppStore(client: client, autoReconnect: false)
        await store.run()
        #expect(store.isOffline)

        await client.setFailing(false)
        let task = Task { await store.retry() }
        // `retry()` reconnects and then drains the event stream; wait for the snapshot.
        for _ in 0..<100 where store.state.projects.isEmpty {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(!store.isOffline)
        #expect(store.state.projects.count == 4)
        task.cancel()
    }

    @Test func failedSendIsReportedToTheComposer() async {
        let store = AppStore(client: FlakyClient())
        let outcome = await store.sendPrompt("hi", to: "t_any")
        guard case .failed(let why) = outcome else { Issue.record("expected failure, got \(outcome)"); return }
        #expect(why.hasPrefix("Not sent."))
        #expect(store.lastError == nil) // inline in the composer, not an alert
    }

    @Test func gateRefusalCarriesTheDaemonReason() async {
        let store = AppStore(client: RefusingClient())
        let outcome = await store.sendPrompt("hi", to: "thr_x")
        #expect(outcome == .refused("Claude is working; prompts are accepted when idle"))
    }

    @Test func refusalTextKeepsUnknownMessages() {
        #expect(AppStore.refusalText("thread thr_a shows a dialog; answer it first", threadId: "thr_a")
            == "Claude shows a dialog; answer it first")
        #expect(AppStore.refusalText("something else", threadId: "thr_a") == "something else")
    }

    @Test func reconnectBacksOffUpTo5Seconds() {
        #expect((1...7).map { AppStore.reconnectDelay(attempt: $0) }
            == [.seconds(1), .seconds(2), .seconds(4), .seconds(5), .seconds(5), .seconds(5), .seconds(5)])
    }

    @Test func reconnectsAfterTheStreamDrops() async throws {
        let client = FlakyClient()
        let store = AppStore(client: client)
        let task = Task { await store.run() }
        for _ in 0..<100 where !store.isOffline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.isOffline)
        await client.setFailing(false)
        // First retry is 1 s after the drop.
        for _ in 0..<300 where store.state.projects.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(!store.isOffline)
        #expect(store.connectionEpoch == 1)
        store.stop()
        task.cancel()
    }

    @Test func unknownPermissionIsRefusedWithoutCallingTheDaemon() async {
        let store = AppStore(client: FlakyClient())
        let held = await store.resolve("prm_x", .allow)
        #expect(held == nil)
        #expect(store.lastError?.contains("already answered") == true)
    }

    @Test func decidesPendingPermissionsFromTheSnapshot() async throws {
        let client = MockDaemonClient(options: .init(script: .none, replyDelay: .milliseconds(10), lineDelay: .milliseconds(5)))
        let store = AppStore(client: client)
        let task = Task { await store.run() }
        for _ in 0..<100 where store.state.permissions.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await store.resolve(MockFixture.IDs.lazyPermission, .deny) == .deny)
        #expect(await client.currentState.permissions.isEmpty)
        task.cancel()
    }

    @Test func resumeAndTrustGoThroughTheClient() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        #expect(await store.resume(MockFixture.IDs.hookLatency))
        #expect(await store.trust(MockFixture.IDs.onboarding))
        let state = await client.currentState
        #expect(state.thread(MockFixture.IDs.hookLatency)?.status == .idle)
        #expect(state.thread(MockFixture.IDs.onboarding)?.awaitingTrust == nil)
        #expect(await !store.trust(MockFixture.IDs.onboarding)) // no dialog any more
    }

    @Test func successfulSendDoesNotSetError() async {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        let outcome = await store.sendPrompt("hi", to: MockFixture.IDs.iosShell)
        #expect(outcome == .sent(.queued)) // it works
        #expect(store.lastError == nil)
    }
}

@Suite("Event batches and observation")
@MainActor
struct EventBatchTests {
    private final class Flag: @unchecked Sendable { var hit = false }

    private func reports(_ read: () -> Void, _ change: () -> Void) -> Bool {
        let flag = Flag()
        withObservationTracking(read) { flag.hit = true }
        change()
        return flag.hit
    }

    /// A burst goes in as a few batches, in order, and nothing is lost at the end of the stream.
    @Test func burstsAreAppliedInBatchesInOrder() async {
        let (stream, continuation) = AsyncStream.makeStream(of: Int.self)
        var batches: [[Int]] = []
        for i in 0..<500 { continuation.yield(i) }
        continuation.finish()
        await EventBatches.drain(stream, interval: { .milliseconds(5) }) { batches.append($0) }
        #expect(batches.flatMap { $0 } == Array(0..<500))
        #expect(batches.count < 50)
    }

    @Test func theStoreAppliesTheStreamItIsGiven() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        store.apply(.snapshot(try await client.fetchState()))
        let id = MockFixture.IDs.iosShell
        let key = TranscriptKey(threadId: id, agentId: nil)
        store.feedShown(key)
        _ = store.feed(threadId: id, agentId: nil)
        let (stream, continuation) = AsyncStream.makeStream(of: DaemonEvent.self)
        for n in 0..<100 {
            continuation.yield(.threadStatus(threadId: id, status: n.isMultiple(of: 2) ? .working : .idle))
            continuation.yield(.transcriptAppended(threadId: id, agentId: nil, messages: [
                Make.message(.assistantText, uuid: "m\(n)", session: "s", agentId: nil, ts: n, text: "Reply \(n)")]))
        }
        continuation.yield(.threadStatus(threadId: id, status: .done))
        continuation.finish()
        await store.drain(stream)
        #expect(store.state.thread(id)?.status == .done)
        #expect(store.feed(threadId: id, agentId: nil).messages.map(\.uuid) == (0..<100).map { "m\($0)" })
    }

    /// A row of the thread list hears of its own thread only; the list hears of its project's threads.
    @Test func rowsHearOnlyOfTheirThread() async throws {
        let client = MockDaemonClient(options: .init(script: .none))
        let store = AppStore(client: client)
        store.apply(.snapshot(try await client.fetchState()))
        let (a, b) = (MockFixture.IDs.iosShell, MockFixture.IDs.redisFork)
        let row = { _ = store.runningAgents(threadId: a); _ = store.state.pendingPermission(forThread: a); _ = store.activity(threadId: a) }
        #expect(!reports(row) { store.apply(.threadStatus(threadId: b, status: .working)) })
        #expect(!reports(row) { store.apply(.threadActivity(threadId: b, activity: nil)) })
        #expect(reports(row) { store.apply(.threadActivity(threadId: a, activity: nil)) })
        let thread = try #require(store.state.thread(a))
        #expect(reports({ _ = store.state.threads(inProject: thread.projectID) }) { store.apply(.threadStatus(threadId: a, status: .working)) })
        #expect(store.state.agent("none", forThread: a) == nil)
        // The hint reads the two threads it names, and answers as the search over all of them does.
        for t in store.state.threads { #expect(store.state.forkedFromHint(t) == ThreadNesting.forkedFromHint(t, in: store.state.threads)) }
    }
}
