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

@Suite("AppStore errors and offline")
@MainActor
struct AppStoreTests {
    @Test func anOlderMacSaysToUpdateItWhenAnIconIsPicked() async {
        let store = AppStore(client: RefusingClient(), autoReconnect: false)
        #expect(await store.setIcon("thr_x", .game) == false)
        #expect(store.lastError?.message.contains("too old for this") == true)
        #expect(store.lastError?.message.contains("additional properties") == false)
    }

    @Test func failedSnapshotGoesOfflineInsteadOfLookingEmpty() async {
        let store = AppStore(client: FlakyClient(), autoReconnect: false)
        await store.run()
        #expect(store.isOffline)
        #expect(store.hasLoaded)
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

    @Test func reconnectBacksOffUpTo15Seconds() {
        #expect((1...7).map { AppStore.reconnectDelay(attempt: $0) }
            == [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(15), .seconds(15)])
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
        let ok = await store.resolve("prm_x", .allow)
        #expect(!ok)
        #expect(store.lastError?.contains("already answered") == true)
    }

    @Test func decidesPendingPermissionsFromTheSnapshot() async throws {
        let client = MockDaemonClient(options: .init(script: .none, replyDelay: .milliseconds(10)))
        let store = AppStore(client: client)
        let task = Task { await store.run() }
        for _ in 0..<100 where store.state.permissions.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await store.resolve(MockFixture.IDs.lazyPermission, .deny))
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
        #expect(outcome == .sent(.submitted))
        #expect(store.lastError == nil)
    }
}
