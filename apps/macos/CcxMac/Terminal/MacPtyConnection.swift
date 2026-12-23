import Foundation

/// The Mac's terminal socket (`WS /v1/threads/:id/pty`, `WS /v1/lanes/:id/pty`), built for heavy output:
///
/// - Frames are received **off the main thread** and appended to one buffer. The main thread is woken at most once
///   until it drains that buffer, so a burst of 100 000 small frames costs one wake-up per drawn frame instead of one
///   main-thread hop per frame (that backlog is what made the terminal trail a finished command by seconds).
/// - The owner drains the buffer once per display refresh (`TerminalSession`'s display link) and feeds the emulator
///   everything that arrived, so the screen always shows the newest state.
/// - Keystrokes go straight to the socket, never behind output.
/// - `ready` / `role` frames carry this connection's `clientId` and its size role (Q3).
final class MacPtyConnection: @unchecked Sendable {
    enum State: Equatable, Sendable {
        case connecting
        case ready
        case closed(String)
        case failed(String)
    }

    /// Main thread: output is waiting in the buffer (called once until the next `drain()`; while `isHidden`, once more
    /// when it can wait no longer, `soon`).
    var onOutputAvailable: @MainActor (_ soon: Bool) -> Void = { _ in }
    var onState: @MainActor (State) -> Void = { _ in }
    /// Main thread: this connection's id and role (from `ready`, and `role` when size control moves).
    var onRole: @MainActor (_ clientId: String?, _ role: PtyRole?) -> Void = { _, _ in }

    private let request: URLRequest
    private let session: URLSession
    private let lock = NSLock()
    private var buffer: [UInt8] = []
    private var wakePending = false
    private var soonPending = false
    private var hidden = false
    private var socket: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?
    private var pinger: Task<Void, Never>?
    private var pendingSize: (cols: Int, rows: Int)?
    private var lastSentSize: (cols: Int, rows: Int)?
    private var isReady = false
    private var finished = false
    /// Frames and bytes received (perf diagnostics).
    private(set) var framesReceived = 0
    /// tmux scrolls one line per wheel report here (from `ready`; false: five, an older daemon).
    @MainActor private(set) var scrollsByLine = false

    init(request: URLRequest, session: URLSession = .shared) {
        self.request = request
        self.session = session
    }

    @MainActor
    func start() {
        guard socket == nil else { return }
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 16 * 1024 * 1024
        self.socket = socket
        emit(.connecting)
        socket.resume()
        receiver = Task.detached(priority: .userInitiated) { [weak self] in
            while !Task.isCancelled {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch {
                    self?.socketEnded(socket, error: error)
                    return
                }
                guard let self else { return }
                switch message {
                case .data(let data): self.append(data)
                case .string(let text): self.handleControl(text)
                @unknown default: break
                }
            }
        }
        // To this Mac's own daemon a socket does not die in silence.
        guard isRemote else { return }
        pinger = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: MacDaemonClient.pingInterval)
                guard !Task.isCancelled, let self else { return }
                await self.check()
            }
        }
    }

    private var isRemote: Bool { !["127.0.0.1", "localhost", "::1"].contains(request.url?.host() ?? "localhost") }

    /// Ends a socket to another Mac that no longer answers, so the terminal attaches again.
    @MainActor
    func check() async {
        guard isRemote, let socket else { return }
        let heard = framesReceived
        // The answer waits behind the output on its way: on a slow line that itself is the sign of life.
        guard await !SocketPing.ping(socket), lock.withLock({ framesReceived }) == heard else { return }
        socket.cancel(with: .goingAway, reason: nil)
        if self.socket === socket { finish(.failed("The connection was lost")) }
    }

    /// Everything received since the last drain (main thread).
    @MainActor
    func drain() -> [UInt8] {
        lock.lock()
        defer { lock.unlock() }
        wakePending = false
        soonPending = false
        // Handed over, not copied: emptying it with its capacity kept would allocate that capacity again every time.
        let out = buffer
        buffer = []
        return out
    }

    /// Nobody sees the terminal: only output that cannot wait asks for a drain soon.
    var isHidden: Bool {
        get { lock.withLock { hidden } }
        set { lock.withLock { hidden = newValue } }
    }

    /// Output a hidden terminal does not hold back: more than this, or something the emulator answers or passes on.
    static let hiddenBacklog = 64 * 1024

    /// Whether `data` may ask the terminal something (device attributes, status, modes, colours) or hand it something
    /// (a copy, a title): anything but text, SGR, cursor, erase, scroll and mode changes. A sequence cut off at the end
    /// counts, its rest is not known yet.
    static func needsTerminal(_ data: Data) -> Bool {
        data.withUnsafeBytes { (p: UnsafeRawBufferPointer) in
            guard let base = p.baseAddress else { return false }
            if memchr(base, 0x05, p.count) != nil { return true }   // ENQ
            var i = 0
            while i < p.count, let esc = memchr(base + i, 0x1b, p.count - i) {
                i = base.distance(to: UnsafeRawPointer(esc)) + 1
                guard i < p.count else { return true }
                switch p[i] {
                case UInt8(ascii: "]"), UInt8(ascii: "P"), UInt8(ascii: "_"), UInt8(ascii: "^"), UInt8(ascii: "X"), UInt8(ascii: "Z"):
                    return true
                case UInt8(ascii: "["):
                    i += 1
                    while i < p.count, (0x20...0x3f).contains(p[i]) { i += 1 }
                    guard i < p.count else { return true }
                    if !Self.quietFinals.contains(p[i]) { return true }
                default: break
                }
            }
            return false
        }
    }

    /// CSI finals that only change the screen or a mode.
    private static let quietFinals = Set("@ABCDEFGHIJKLMPSTXZ`abdefghlmr".utf8)

    var pendingBytes: Int {
        lock.lock()
        defer { lock.unlock() }
        return buffer.count
    }

    func send(_ bytes: ArraySlice<UInt8>) {
        lock.lock()
        let socket = self.socket
        lock.unlock()
        guard let socket, !bytes.isEmpty else { return }
        socket.send(.data(Data(bytes))) { _ in }
    }

    @MainActor
    func resize(cols: Int, rows: Int) {
        let size = (LiveDaemonClient.clamp(cols), LiveDaemonClient.clamp(rows))
        lock.lock()
        let ready = isReady
        if !ready { pendingSize = size }
        lock.unlock()
        guard ready else { return }
        if let last = lastSentSize, last == size { return }
        lastSentSize = size
        sendControl(PtyClientMessage(cols: size.0, rows: size.1, threadID: nil, type: .resize))
    }

    /// Closes the socket; the callbacks are dropped so nothing they capture stays alive.
    @MainActor
    func close() {
        lock.lock()
        let wasFinished = finished
        finished = true
        let socket = self.socket
        self.socket = nil
        lock.unlock()
        receiver?.cancel()
        receiver = nil
        pinger?.cancel()
        pinger = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        if !wasFinished { onState(.closed("Closed")) }
        onOutputAvailable = { _ in }
        onState = { _ in }
        onRole = { _, _ in }
    }

    // MARK: Receive side (background)

    private static let perfNeedle = Data("PERFMARK ".utf8)

    /// Output from the socket (internal: tests hand it in).
    func append(_ data: Data) {
        if TerminalSession.perfProbe, let r = data.range(of: Self.perfNeedle) {
            let digits = data[r.upperBound...].prefix { $0 >= 0x30 && $0 <= 0x39 }
            if let ms = Double(String(decoding: digits, as: UTF8.self)), digits.count >= 13 {
                print("PERF arrived_ms=\(Int(Date().timeIntervalSince1970 * 1000 - ms)) frames=\(framesReceived)")
                fflush(stdout)
            }
        }
        lock.lock()
        buffer.append(contentsOf: data)
        framesReceived += 1
        let soon = !soonPending && (!hidden || buffer.count > Self.hiddenBacklog || Self.needsTerminal(data))
        let wake = !wakePending || soon && hidden
        wakePending = true
        if soon { soonPending = true }
        lock.unlock()
        if wake {
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { self?.onOutputAvailable(soon) }
            }
        }
    }

    private func handleControl(_ text: String) {
        guard let msg = PtyConnection.decodeServerMessage(text) else { return }
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated { self?.handle(msg) }
        }
    }

    @MainActor
    private func handle(_ msg: PtyServerMessage) {
        switch msg.type {
        case .ready:
            lock.lock()
            isReady = true
            let size = pendingSize
            pendingSize = nil
            lock.unlock()
            onRole(msg.clientID, msg.role)
            scrollsByLine = msg.lineScroll == true
            emit(.ready)
            if let size { resize(cols: size.cols, rows: size.rows) }
        case .role:
            onRole(msg.clientID, msg.role)
        case .selected:
            if msg.clientID != nil || msg.role != nil { onRole(msg.clientID, msg.role) }
        case .exit:
            finish(.closed(msg.code.map { "Terminal closed (code \($0))" } ?? "Terminal closed"))
        case .error:
            finish(.failed(msg.message ?? "Terminal error"))
        }
    }

    private func socketEnded(_ ended: URLSessionWebSocketTask, error: any Error) {
        let state: State
        if let http = ended.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode), http.statusCode != 101 {
            state = .failed(PtyConnection.upgradeFailure(status: http.statusCode))
        } else if ended.closeCode != .invalid {
            state = .closed(ended.closeReason.flatMap { String(data: $0, encoding: .utf8) }.map { "Closed: \($0)" } ?? "Closed")
        } else {
            state = .failed(error.localizedDescription)
        }
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.lock.lock()
                let current = self.socket === ended
                self.lock.unlock()
                if current { self.finish(state) }
            }
        }
    }

    @MainActor
    private func finish(_ state: State) {
        lock.lock()
        let was = finished
        finished = true
        lock.unlock()
        guard !was else { return }
        // Output that arrived before the end is still drawn.
        onOutputAvailable(true)
        onState(state)
    }

    @MainActor
    private func emit(_ state: State) { onState(state) }

    private func sendControl(_ message: PtyClientMessage) {
        lock.lock()
        let socket = self.socket
        lock.unlock()
        guard let socket, let text = PtyConnection.encode(message) else { return }
        socket.send(.string(text)) { _ in }
    }
}
