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
}

@Suite("AppStore errors and offline")
@MainActor
struct AppStoreTests {
    @Test func failedSnapshotGoesOfflineInsteadOfLookingEmpty() async {
        let store = AppStore(client: FlakyClient())
        await store.run()
        #expect(store.isOffline)
        #expect(store.hasLoaded)
        #expect(store.state.projects.isEmpty)
    }

    @Test func retryRecoversOnceTheDaemonIsBack() async throws {
        let client = FlakyClient()
        let store = AppStore(client: client)
        await store.run()
        #expect(store.isOffline)

        await client.setFailing(false)
        let task = Task { await store.retry() }
        // `retry()` reconnects and then drains the event stream; wait for the snapshot.
        for _ in 0..<100 where store.state.projects.isEmpty {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(!store.isOffline)
        #expect(store.state.projects.count == 3)
        task.cancel()
    }

    @Test func failedSendReportsErrorAndReturnsFalse() async {
        let store = AppStore(client: FlakyClient())
        let ok = await store.sendPrompt("hi", to: "t_any")
        #expect(!ok)
        #expect(store.lastError?.contains("Couldn't send prompt") == true)
    }

    @Test func unknownPermissionIsRefusedWithoutCallingTheDaemon() async {
        let store = AppStore(client: FlakyClient())
        let ok = await store.resolve("prm_x", .allow)
        #expect(!ok)
        #expect(store.lastError?.contains("no longer pending") == true)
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
        let ok = await store.sendPrompt("hi", to: MockFixture.IDs.iosShell)
        #expect(ok)
        #expect(store.lastError == nil)
    }
}
