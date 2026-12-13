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
        if failing { throw DaemonClientError.http(status: 503) }
        return try await healthy.fetchState()
    }

    func events() async -> AsyncStream<DaemonEvent> {
        // Mirrors LiveDaemonClient: a down daemon also drops the socket.
        if failing { return AsyncStream { $0.finish() } }
        return await healthy.events()
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [ChatMessage] { [] }

    func sendPrompt(threadId: String, text: String) async throws {
        if failing { throw DaemonClientError.http(status: 503) }
    }

    func resolvePermission(id: String, decision: PermissionDecision) async throws {
        if failing { throw DaemonClientError.http(status: 503) }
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

    @Test func failedPermissionDecisionReportsError() async {
        let store = AppStore(client: FlakyClient())
        let ok = await store.resolve("perm_x", .allow)
        #expect(!ok)
        #expect(store.lastError != nil)
    }

    @Test func successfulSendDoesNotSetError() async {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        let ok = await store.sendPrompt("hi", to: MockFixture.IDs.iosShell)
        #expect(ok)
        #expect(store.lastError == nil)
    }
}
