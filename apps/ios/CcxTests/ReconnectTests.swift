import Foundation
import Network
import SwiftTerm
import Testing
import UIKit
@testable import Ccx

private typealias I = MockFixture.IDs

@Suite("Coming back")
@MainActor
struct ReconnectTests {
    private func until(_ timeout: Duration = .seconds(5), _ done: () -> Bool) async {
        let end = ContinuousClock.now + timeout
        while !done(), .now < end { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func wakingConnectsAfreshWithoutLookingOffline() async {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        let run = Task { await store.run() }
        await until { store.connectionEpoch == 1 }
        store.wake()
        #expect(!store.isOffline)
        await until { store.connectionEpoch == 2 }
        #expect(store.connectionEpoch == 2)
        #expect(store.connection == .connected(label: "Mock daemon"))
        #expect(store.wakes == 1)
        store.stop()
        run.cancel()
    }

    /// Back on screen, a connection whose socket still answers is kept with what it shows; a silent one is made again.
    @Test(arguments: [true, false]) func backOnScreenOnlyASilentConnectionIsMadeAgain(answers: Bool) async throws {
        let store = AppStore(client: PingClient(answers: answers))
        let run = Task { await store.run() }
        await until { store.connectionEpoch == 1 }
        store.resume()
        #expect(store.wakes == 1, "the terminal checks its own")
        if answers {
            try await Task.sleep(for: .seconds(1))
            #expect(store.connectionEpoch == 1)
            #expect(!store.isReconnecting)
        } else {
            await until { store.connectionEpoch == 2 }
            #expect(store.connectionEpoch == 2)
            #expect(store.wakes == 1)
        }
        #expect(store.connection == .connected(label: "Mock daemon"))
        store.stop()
        run.cancel()
    }

    @Test func wakingCutsTheWaitForTheNextTryShort() async {
        let client = SwitchedClient(failing: true)
        let store = AppStore(client: client)
        let run = Task { await store.run() }
        await until { store.isOffline }
        // Two failures in a row: the next try is 2 s away.
        await until { client.fetches == 2 }
        client.failing = false
        let start = ContinuousClock.now
        try? await Task.sleep(for: .milliseconds(100))
        store.wake()
        await until { !store.isOffline }
        #expect(!store.isOffline)
        #expect(.now - start < .milliseconds(1500))
        store.stop()
        run.cancel()
    }

    @Test func aBlipIsNotShownAndALossIs() async throws {
        let client = SwitchedClient(failing: false)
        let store = AppStore(client: client)
        store.offlineGrace = .milliseconds(1600)
        let run = Task { await store.run() }
        await until { store.connectionEpoch == 1 }
        client.dropStream()
        try await Task.sleep(for: .milliseconds(300))
        #expect(!store.isOffline)
        await until { store.connectionEpoch == 2 } // the first try is a second later
        #expect(store.connectionEpoch == 2)
        #expect(!store.isOffline)

        client.failing = true
        client.dropStream()
        try await Task.sleep(for: .milliseconds(300))
        #expect(!store.isOffline)
        await until { store.isOffline }
        #expect(store.isOffline)
        store.stop()
        run.cancel()
    }

    /// First nothing, then that it is reconnecting, then offline.
    @Test func aLossIsSaidInSteps() async {
        let client = SwitchedClient(failing: false)
        let store = AppStore(client: client)
        (store.blipGrace, store.offlineGrace) = (.seconds(1), .seconds(2))
        let run = Task { await store.run() }
        await until { store.connectionEpoch == 1 }
        client.failing = true
        client.dropStream()
        try? await Task.sleep(for: .milliseconds(100))
        #expect(!store.isReconnecting && !store.isOffline)
        await until { store.isReconnecting }
        #expect(store.isReconnecting && !store.isOffline)
        await until { store.isOffline }
        #expect(store.isOffline && !store.isReconnecting)
        client.failing = false
        store.wake()
        await until { store.connectionEpoch == 2 }
        #expect(!store.isReconnecting && !store.isOffline)
        store.stop()
        run.cancel()
    }

    @Test func onlyAnotherOrARegainedNetworkIsWorthReconnecting() {
        let wifi = NetworkWatcher.Path(online: true, interfaces: ["en0"])
        let cellular = NetworkWatcher.Path(online: true, interfaces: ["pdp_ip0"])
        let none = NetworkWatcher.Path(online: false, interfaces: [])
        #expect(!NetworkWatcher.isWorthReconnecting(from: nil, to: wifi)) // the first report
        #expect(!NetworkWatcher.isWorthReconnecting(from: wifi, to: wifi))
        #expect(NetworkWatcher.isWorthReconnecting(from: wifi, to: cellular))
        #expect(!NetworkWatcher.isWorthReconnecting(from: wifi, to: none))
        #expect(NetworkWatcher.isWorthReconnecting(from: none, to: wifi))
    }

    // MARK: The terminal

    @Test func theSizeGoesToAScreenThatIsStillThere() {
        func client(_ id: String, remote: Bool) -> TerminalClient {
            TerminalClient(clientID: id, cols: 119, deviceID: nil, remote: remote, role: .viewer, rows: 35)
        }
        let bridge = TerminalBridge()
        bridge.attached(as: "old")
        bridge.attached(as: "new")
        bridge.previousController = "mac-1"
        let ghost = client("old", remote: true), me = client("new", remote: true)
        #expect(bridge.heir(in: [ghost, me, client("mac-2", remote: false), client("mac-1", remote: false)]) == "mac-1")
        // The Mac attached again under another id.
        #expect(bridge.heir(in: [ghost, me, client("pad", remote: true), client("mac-2", remote: false)]) == "mac-2")
        #expect(bridge.heir(in: [ghost, me]) == nil)
    }

    @Test func whatEndedDoesNotStartAgainUnasked() async throws {
        let server = try await PtyServer()
        let terminal = AttachedTerminal(server)
        await until { terminal.coordinator.link == .ready }
        terminal.coordinator.mayReattach = { false }
        server.dropAll()
        await until { terminal.coordinator.link != .ready }
        if case .ended = terminal.coordinator.link {} else { Issue.record("\(terminal.coordinator.link)") }
        terminal.coordinator.wake()
        try await Task.sleep(for: .milliseconds(500))
        #expect(server.attaches == 1)
        terminal.coordinator.reconnect()
        await until { terminal.coordinator.link == .ready }
        #expect(server.attaches == 2)
        terminal.coordinator.disconnect()
    }

    @Test func aTerminalTriesAFewTimesAndStartsOverAfterAGoodConnection() {
        var r = TerminalReattach()
        let now = ContinuousClock.now
        #expect((0..<6).map { _ in r.lost(at: now) } == TerminalReattach.delays + [nil])
        // Dropped right after attaching: still the same series.
        r.attached(at: now)
        #expect(r.lost(at: now + .seconds(1)) == nil)
        r.attached(at: now)
        #expect(r.lost(at: now + .seconds(60)) == TerminalReattach.delays[0])
        r.startOver()
        #expect(r.lost(at: now) == TerminalReattach.delays[0])
    }

    @Test func onlyALostConnectionAttachesAgain() {
        #expect(PtyConnection.canReattach(httpStatus: 101, closeCode: 0)) // no close frame: the network went
        #expect(PtyConnection.canReattach(httpStatus: 101, closeCode: 1011))
        #expect(PtyConnection.canReattach(httpStatus: nil, closeCode: 0))
        #expect(PtyConnection.canReattach(httpStatus: 503, closeCode: 0))
        #expect(!PtyConnection.canReattach(httpStatus: 101, closeCode: 1000)) // the terminal ended
        #expect(!PtyConnection.canReattach(httpStatus: 101, closeCode: 1008))
        #expect(!PtyConnection.canReattach(httpStatus: 101, closeCode: LiveDaemonClient.revokedCloseCode))
        #expect(!PtyConnection.canReattach(httpStatus: 401, closeCode: 0))
        #expect(!PtyConnection.canReattach(httpStatus: 404, closeCode: 0))
    }

    @Test func aDroppedTerminalAttachesAgainWithoutANotice() async throws {
        let server = try await PtyServer()
        let terminal = AttachedTerminal(server)
        await until { terminal.coordinator.link == .ready }
        #expect(terminal.coordinator.link == .ready)
        server.dropAll()
        await until { server.attaches == 2 && server.isAttached }
        #expect(server.attaches == 2)
        #expect(terminal.links == [.ready]) // the blip never showed
        terminal.coordinator.send(source: terminal.view, data: ArraySlice("ls".utf8))
        await until { server.typed == "ls" }
        #expect(server.typed == "ls")
        terminal.coordinator.disconnect()
    }

    @Test func aTerminalOpenedAgainShowsItsLastScreenUntilTheNewOneComes() async throws {
        func firstRow(_ view: TerminalView) -> String? { view.getTerminal().getLine(row: 0)?.translateToString(trimRight: true) }
        let server = try await PtyServer()
        let first = AttachedTerminal(server, target: .lane("kept"))
        await until { first.coordinator.link == .ready }
        server.draw("before")
        await until { firstRow(first.view) == "before" }
        first.coordinator.disconnect()
        first.coordinator.keepScreen()

        let zoom = try #require(LastScreens.shared.take(.lane("kept")))
        #expect(zoom === first.zoom)
        #expect(LastScreens.shared.take(.lane("kept")) == nil)
        let bridge = TerminalBridge()
        let again = TerminalHostCoordinator(client: SwitchedClient(failing: false, terminal: server.url), target: .lane("kept"),
                                            bridge: bridge) { _ in }
        again.show(zoom, isKept: true)
        #expect(bridge.showsLastScreen && firstRow(zoom.terminal) == "before")
        // The one that was left no longer has a say.
        first.coordinator.keepScreen()
        #expect(LastScreens.shared.take(.lane("kept")) == nil)
        // Laid out at the size it had before: it still connects.
        zoom.layoutIfNeeded()
        await until { again.link == .ready }
        #expect(server.attaches == 2)
        #expect(firstRow(zoom.terminal) == "before")
        server.draw("now")
        await until { !bridge.showsLastScreen }
        #expect(!bridge.showsLastScreen && firstRow(zoom.terminal) == "now")
        again.disconnect()
    }

    @Test func onlyTheTerminalsLeftLastAreKept() {
        let screens = LastScreens()
        func view() -> TerminalZoomView {
            TerminalZoomView(terminal: SizedTerminalView(frame: .zero, font: .monospacedSystemFont(ofSize: 10, weight: .regular)))
        }
        for n in 0...LastScreens.limit { screens.keep(view(), for: .thread("\(n)")) }
        #expect(screens.take(.thread("0")) == nil)
        #expect(screens.take(.thread("1")) != nil)
        #expect(screens.take(.terminal("2")) == nil)
    }

    @Test func aTerminalThatEndedStaysEndedUntilAsked() async throws {
        let server = try await PtyServer()
        let terminal = AttachedTerminal(server)
        await until { terminal.coordinator.link == .ready }
        server.send(#"{"type":"exit","code":0}"#)
        await until { terminal.coordinator.link != .ready }
        #expect(terminal.coordinator.link == .ended("Terminal closed (code 0)"))
        terminal.coordinator.wake()
        try await Task.sleep(for: .milliseconds(500))
        #expect(server.attaches == 1)
        // Typing into it is answered, not swallowed.
        terminal.coordinator.send(source: terminal.view, data: ArraySlice("ls".utf8))
        #expect(terminal.bridge.lostInput != nil)
        terminal.coordinator.reconnect()
        await until { terminal.coordinator.link == .ready }
        #expect(server.attaches == 2)
        terminal.coordinator.disconnect()
    }
}

/// A coordinator with its views, outside any window.
@MainActor
private final class AttachedTerminal {
    let bridge = TerminalBridge()
    let view = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 600),
                                 font: UIFont.monospacedSystemFont(ofSize: 10, weight: .regular))
    let zoom: TerminalZoomView
    private(set) var coordinator: TerminalHostCoordinator!
    private(set) var links: [TerminalLink] = []

    init(_ server: PtyServer, target: PtyTarget = .lane("l")) {
        zoom = TerminalZoomView(terminal: view)
        let client = SwitchedClient(failing: false, terminal: server.url)
        coordinator = TerminalHostCoordinator(client: client, target: target, bridge: bridge) { [weak self] in
            self?.links.append($0)
        }
        coordinator.show(zoom, isKept: false)
        coordinator.connect()
    }
}

/// A WebSocket on a free loopback port that greets like the daemon's PTY bridge.
@MainActor
private final class PtyServer {
    private(set) var attaches = 0
    private(set) var typed = ""
    var isAttached: Bool { connections.last?.state == .ready }
    let url: URL
    private let listener: NWListener
    private var connections: [NWConnection] = []

    init() async throws {
        let parameters = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        let accepted = AsyncStream.makeStream(of: NWConnection.self)
        listener.newConnectionHandler = { accepted.continuation.yield($0) }
        listener.start(queue: .main)
        while listener.port == nil || listener.port == .any { try await Task.sleep(for: .milliseconds(10)) }
        url = URL(string: "ws://127.0.0.1:\(listener.port!.rawValue)")!
        Task { [weak self] in for await connection in accepted.stream { self?.accept(connection) } }
    }

    deinit { listener.cancel() }

    private func accept(_ connection: NWConnection) {
        attaches += 1
        connections.append(connection)
        connection.start(queue: .main)
        send(#"{"type":"ready","clientId":"pty-1","role":"primary"}"#)
        receive(connection)
    }

    private func receive(_ connection: NWConnection) {
        connection.receiveMessage { [weak self] data, context, _, error in
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            let text = metadata?.opcode == .binary ? data.flatMap { String(data: $0, encoding: .utf8) } : nil
            let ended = error != nil
            Task { @MainActor in
                self?.typed += text ?? ""
                if !ended { self?.receive(connection) }
            }
        }
    }

    func send(_ text: String) {
        let context = NWConnection.ContentContext(identifier: "text", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        connections.last?.send(content: Data(text.utf8), contentContext: context, completion: .idempotent)
    }

    func draw(_ text: String) {
        let context = NWConnection.ContentContext(identifier: "bytes", metadata: [NWProtocolWebSocket.Metadata(opcode: .binary)])
        connections.last?.send(content: Data(text.utf8), contentContext: context, completion: .idempotent)
    }

    /// As when the network goes: no close frame.
    func dropAll() {
        for c in connections { c.forceCancel() }
    }
}

/// The mock's state behind a switch: snapshots can fail, and the stream can drop. Terminals are at `terminal`.
private final class SwitchedClient: DaemonClient, @unchecked Sendable {
    let label = "Switched"
    private let lock = NSLock()
    private var _failing: Bool
    private var _fetches = 0
    private var stream: AsyncStream<DaemonEvent>.Continuation?
    private let snapshot = MockFixture.standard().state.snapshot

    private let terminal: URL?

    init(failing: Bool, terminal: URL? = nil) {
        _failing = failing
        self.terminal = terminal
    }

    var failing: Bool {
        get { lock.withLock { _failing } }
        set { lock.withLock { _failing = newValue } }
    }
    var fetches: Int { lock.withLock { _fetches } }

    func dropStream() { lock.withLock { stream }?.finish() }

    func fetchState() async throws -> StateSnapshot {
        try lock.withLock {
            _fetches += 1
            if _failing { throw URLError(.cannotConnectToHost) }
            return snapshot
        }
    }

    func events() async -> AsyncStream<DaemonEvent> {
        let (s, c) = AsyncStream.makeStream(of: DaemonEvent.self)
        lock.withLock {
            stream = c
            if _failing { c.finish() }
        }
        return s
    }

    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { terminal.map { URLRequest(url: $0) } }

    func openLaneShell(laneId: String) async throws {}
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { PromptResponse(delivery: nil, ok: true) }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
}

@Suite("Live replies on the phone")
@MainActor
struct LiveReplyTests {
    private let key = TranscriptKey(threadId: "t", agentId: nil)

    private func part(_ n: Int, _ text: String, final: Bool = false) -> DaemonEvent {
        .transcriptPartial(LivePart(threadId: "t", sessionId: "s", messageId: "live", part: n, text: text, isFinal: final))
    }

    private func appended(_ uuid: String, _ kind: TranscriptMessageKind, _ text: String) -> DaemonEvent {
        .transcriptAppended(threadId: "t", agentId: nil, messages: [
            Make.message(kind, uuid: uuid, session: "s", agentId: nil, ts: 0, text: text),
        ], sessionId: "s")
    }

    @Test func aChatOpenedHalfwayShowsAllOfTheReply() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        store.receive(part(0, "First\n"))
        store.receive(part(1, "Second\n"))
        #expect(store.feed(threadId: "t", agentId: nil).live?.text == "First\nSecond\n")
    }

    @Test func aFinishedReplyNeverComesBack() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        let feed = store.feed(threadId: "t", agentId: nil)
        store.feedShown(key)
        store.receive(part(0, "First", final: true))
        #expect(feed.live != nil)
        store.receive(appended("m1", .assistantText, "First"))
        for n in 2...12 { store.receive(appended("m\(n)", .thinking, "x")) }
        store.receive(.threadStatus(threadId: "other", status: .idle))
        #expect(feed.live == nil)
        store.receive(.threadStatus(threadId: "t", status: .idle))
        #expect(feed.live == nil)
    }

    /// Back from the background: the parts before the new connection are not replayed, the daemon sends the text so far
    /// once, whole, and the reply streams on from there.
    @Test func aWholePartAfterAReconnectTakesTheReplyUpAgain() throws {
        func live(_ n: Int, _ text: String, final: Bool = false, whole: Bool = false) -> LivePart {
            LivePart(threadId: "t", sessionId: "s", messageId: "live", part: n, text: text, isFinal: final, isWhole: whole)
        }
        var replies = LiveReplies()
        _ = replies.take(live(0, "One\n"))
        replies.forgetAll()
        let missed = replies.take(live(1, "Two\n"))
        #expect(missed == nil)
        let caughtUp = replies.take(live(2, "One\nTwo\nThree\n", whole: true))
        #expect(caughtUp?.text == "One\nTwo\nThree\n")
        let taken = replies.take(live(3, "Four", final: true))
        let next = try #require(taken)
        #expect(next.text == "One\nTwo\nThree\nFour")
        #expect(next.isFinal)

        let wire = try JSONDecoder().decode(Event.self, from: Data(#"""
        {"type":"transcript.partial","seq":9,"ts":1,"threadId":"t","payload":{"threadId":"t","sessionId":"s","messageId":"live",
         "part":2,"text":"One\n","final":false,"whole":true}}
        """#.utf8))
        guard case .transcriptPartial(let part)? = DaemonEvent(event: wire) else { Issue.record("not decoded"); return }
        #expect(part.isWhole)
    }

    @Test func aMessageForAChatNeverOpenedEndsItsReply() {
        let store = AppStore(client: MockDaemonClient(options: .init(script: .none)))
        store.receive(part(0, "First", final: true))
        store.receive(appended("m1", .assistantText, "First"))
        #expect(store.feed(threadId: "t", agentId: nil).live == nil)
    }
}

@Suite("What counts as typed in a terminal")
struct TypedInputTests {
    @Test(arguments: ["ls", "\u{1b}", "\u{1b}[A", "\u{1b}OB", "\u{1b}[Z", "\u{1b}[3~", "\u{1b}[13;2u", "\u{1b}b"])
    func keys(_ s: String) { #expect(PtyConnection.isTyped(Array(s.utf8)[...])) }

    @Test(arguments: ["\u{1b}[?1;2c", "\u{1b}[24;80R", "\u{1b}[0n", "\u{1b}]11;rgb:0/0/0\u{1b}\\", "\u{1b}[I", "\u{1b}[O",
                      "\u{1b}[<0;3;4M", "\u{1b}P1$r0m\u{1b}\\"])
    func answers(_ s: String) { #expect(!PtyConnection.isTyped(Array(s.utf8)[...])) }
}

/// The mock daemon, with an events socket that answers a ping or stays silent.
private struct PingClient: DaemonClient {
    let answers: Bool
    let inner = MockDaemonClient(options: .init(script: .none))
    var label: String { inner.label }
    func eventsAnswer(within timeout: Duration) async -> Bool {
        if !answers { try? await Task.sleep(for: timeout) }
        return answers
    }
    func fetchState() async throws -> StateSnapshot { try await inner.fetchState() }
    func events() async -> AsyncStream<DaemonEvent> { await inner.events() }
    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] { [] }
    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data { Data() }
    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse { throw DaemonClientError.unsupported }
    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {}
    func openThread(threadId: String) async throws {}
    func trustThread(threadId: String) async throws {}
    func adoptThread(threadId: String, force: Bool) async throws {}
    func openLaneShell(laneId: String) async throws {}
    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? { nil }
}
