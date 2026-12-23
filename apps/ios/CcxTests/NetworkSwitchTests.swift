import Foundation
import Network
import Testing
@testable import Ccx

private typealias I = MockFixture.IDs

/// Moving between Wi-Fi and cellular under a VPN: the addresses stay, so the connections made before look open, and
/// nothing comes back on them.
@Suite("Another network", .serialized)
@MainActor
struct NetworkSwitchTests {
    private func until(_ timeout: Duration, _ done: () -> Bool) async {
        let end = ContinuousClock.now + timeout
        while !done(), .now < end { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func comingBackDoesNotWaitForConnectionsOfTheOldNetwork() async throws {
        let server = try await HTTPServer()
        let store = AppStore(client: LiveDaemonClient(endpoint: DaemonEndpoint(baseURL: server.url, token: "t")))
        let run = Task { await store.run() }
        await until(.seconds(5)) { store.connectionEpoch == 1 }
        try #require(store.connectionEpoch == 1)
        await until(.seconds(5)) { !server.eventRequests.isEmpty }
        let seq = MockFixture.standard().state.snapshot.seq
        #expect(server.eventRequests == ["/v1/events?since=\(seq)"], "the state is not asked for twice")
        server.silenceConnections()
        let start = ContinuousClock.now
        store.wake()
        await until(.seconds(20)) { store.connectionEpoch == 2 }
        #expect(store.connectionEpoch == 2)
        #expect(.now - start < .seconds(2), "took \(ContinuousClock.now - start)")
        store.stop()
        run.cancel()
    }

    /// A VPN that keeps changing the network must not cut every load before it is done.
    @Test func aLoadGetsThroughWhileTheNetworkKeepsChanging() async throws {
        let server = try await HTTPServer()
        server.stateDelay = .milliseconds(300)
        let store = AppStore(client: LiveDaemonClient(endpoint: DaemonEndpoint(baseURL: server.url, token: "t")))
        let run = Task { await store.run() }
        let end = ContinuousClock.now + .seconds(4)
        while store.connectionEpoch == 0, .now < end {
            try await Task.sleep(for: .milliseconds(50))
            if store.connectionEpoch == 0 { store.wake() }
        }
        #expect(store.connectionEpoch == 1)
        store.wake()
        await until(.seconds(3)) { store.connectionEpoch == 2 }
        #expect(store.connectionEpoch == 2, "once it is up, a change connects afresh again")
        store.stop()
        run.cancel()
    }

    /// iOS does not always tell of a change: the message must find out itself, and go out once.
    @Test func aMessageOverADeadConnectionGoesOutOverANewOne() async throws {
        let server = try await HTTPServer()
        let store = AppStore(client: SilentClient(DaemonEndpoint(baseURL: server.url, token: "t")))
        let run = Task { await store.run() }
        await until(.seconds(5)) { store.connectionEpoch == 1 }
        try #require(store.connectionEpoch == 1)
        server.silenceConnections()
        let draft = store.drafts[I.redisFork]
        draft.edit("ship it")
        let start = ContinuousClock.now
        let sending = Task { await draft.send(through: store) }
        let feed = store.feed(threadId: I.redisFork, agentId: nil)
        await until(.seconds(1)) { !feed.outgoing.isEmpty }
        #expect(feed.outgoing.map(\.text) == ["ship it"], "shown at once")
        #expect(draft.text.isEmpty)
        #expect(draft.saved.text == "ship it", "kept until it has arrived")
        #expect(await sending.value == .sent(.submitted))
        #expect(.now - start < .seconds(7), "took \(ContinuousClock.now - start)")
        #expect(server.prompts == 1)
        feed.append([Make.message(.user, uuid: "u", session: "s", agentId: nil, ts: 0, text: "ship it")])
        #expect(feed.outgoing.isEmpty)
        store.stop()
        run.cancel()
    }

    @Test func aMessageThatCannotGoOutComesBackBeforeWhatWasTypedSince() async throws {
        let server = try await HTTPServer()
        let store = AppStore(client: SilentClient(DaemonEndpoint(baseURL: server.url, token: "t")))
        store.sendPatience = .milliseconds(200)
        let run = Task { await store.run() }
        await until(.seconds(5)) { store.connectionEpoch == 1 }
        server.isDead = true
        let draft = store.drafts[I.redisFork]
        draft.edit("ship it")
        let sending = Task { await draft.send(through: store) }
        await until(.seconds(1)) { draft.text.isEmpty }
        draft.edit("and tag it")
        #expect(await sending.value == .failed("Not sent. Can't reach your Mac."))
        #expect(draft.text == "ship it\nand tag it")
        #expect(draft.problem == "Not sent. Can't reach your Mac.")
        #expect(store.feed(threadId: I.redisFork, agentId: nil).outgoing.isEmpty)
        #expect(server.prompts == 0)
        store.stop()
        run.cancel()
    }
}

/// The live client after a silence: it never counts as heard.
private final class SilentClient: DaemonClient {
    let live: LiveDaemonClient
    init(_ endpoint: DaemonEndpoint) { live = LiveDaemonClient(endpoint: endpoint) }
    var label: String { live.label }
    var heardLately: Bool { false }
    func renewConnections(patience: TimeInterval) { live.renewConnections(patience: patience) }
    func isReachable(within timeout: TimeInterval) async -> Bool { await live.isReachable(within: timeout) }
    func fetchState() async throws -> StateSnapshot { try await live.fetchState() }
    func events() async -> AsyncStream<DaemonEvent> { await live.events() }
    func events(since seq: Int?) async -> AsyncStream<DaemonEvent> { await live.events(since: seq) }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { try await live.sendPrompt(threadId: threadId, text: text) }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
}

/// Answers `GET /v1/state` and prompts over kept-open HTTP/1.1 connections; anything else gets no answer.
@MainActor
final class HTTPServer {
    let url: URL
    private(set) var prompts = 0
    private(set) var eventRequests: [String] = []
    private let listener: NWListener
    private var connections: [NWConnection] = []
    private var silent: Set<ObjectIdentifier> = []
    /// Nothing gets an answer, also over new connections.
    var isDead = false
    /// A slow line.
    var stateDelay: Duration = .zero
    private let state: Data

    init() async throws {
        state = try JSONEncoder().encode(MockFixture.standard().state.snapshot)
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        let accepted = AsyncStream.makeStream(of: NWConnection.self)
        listener.newConnectionHandler = { accepted.continuation.yield($0) }
        listener.start(queue: .main)
        while listener.port == nil || listener.port == .any { try await Task.sleep(for: .milliseconds(10)) }
        url = URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!
        Task { [weak self] in
            for await connection in accepted.stream {
                self?.connections.append(connection)
                connection.start(queue: .main)
                self?.receive(connection, "")
            }
        }
    }

    deinit { listener.cancel() }

    /// The connections made so far stay open and answer nothing more.
    func silenceConnections() { silent.formUnion(connections.map(ObjectIdentifier.init)) }

    private func receive(_ connection: NWConnection, _ held: String) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            let text = held + (data.map { String(decoding: $0, as: UTF8.self) } ?? "")
            let ended = done || error != nil
            Task { @MainActor in
                guard let self, !ended else { return }
                self.receive(connection, self.answer(connection, text) ? "" : text)
            }
        }
    }

    /// False while the request is not all here.
    private func answer(_ connection: NWConnection, _ request: String) -> Bool {
        guard !isDead, !silent.contains(ObjectIdentifier(connection)) else { return true }
        let parts = request.components(separatedBy: "\r\n\r\n")
        guard parts.count > 1 else { return false }
        let body: Data
        if request.hasPrefix("GET /v1/state ") {
            body = state
        } else if request.hasPrefix("GET /v1/health ") {
            body = Data("{}".utf8)
        } else if request.hasPrefix("POST "), request.contains("/prompt ") {
            guard parts[1].hasSuffix("}") else { return false }
            prompts += 1
            body = Data(#"{"ok":true,"delivery":"submitted"}"#.utf8)
        } else {
            if request.hasPrefix("GET /v1/events") { eventRequests.append(String(request.split(separator: " ")[1])) }
            return true
        }
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\n\r\n"
        let wait = request.hasPrefix("GET /v1/state ") ? stateDelay : .zero
        Task {
            if wait > .zero { try? await Task.sleep(for: wait) }
            connection.send(content: Data(head.utf8) + body, completion: .idempotent)
        }
        return true
    }
}
