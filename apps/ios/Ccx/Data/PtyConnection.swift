import Foundation

/// One terminal over `WS /v1/threads/:id/pty` or `WS /v1/lanes/:id/pty` (packages/protocol PTY_PARAMS): binary
/// frames are raw terminal bytes both ways, text frames are `PtyClientMessage` / `PtyServerMessage` JSON. The
/// daemon attaches a grouped tmux view session (status bar off) to the real window, so this is the same
/// Claude Code TUI as on the Mac. Closing the socket closes only the view; tmux and claude keep running.
@MainActor
final class PtyConnection {
    enum State: Equatable, Sendable {
        case connecting
        case ready
        /// The attach client ended or the socket closed normally.
        case closed(String)
        case failed(String)
    }

    var onOutput: (ArraySlice<UInt8>) -> Void = { _ in }
    var onState: (State) -> Void = { _ in }
    /// This connection's role and id, from `ready` and later `role` frames (size control moved, QA Q3).
    var onRole: (PtyRole, String?) -> Void = { _, _ in }

    /// `pty-…` from the `ready` frame: what `POST …/size-control` takes.
    private(set) var clientId: String?
    private(set) var role: PtyRole?
    /// The daemon scrolls one line per wheel report; older ones five.
    private(set) var scrollsByLine = false

    /// Whether attaching again can help: the connection was lost, as opposed to a program that ended or a refusal.
    private(set) var canReattach = false
    /// Something was typed and nothing has come back since: it may not have arrived.
    private(set) var hasUnansweredInput = false

    private(set) var state: State = .connecting {
        didSet { if state != oldValue { onState(state) } }
    }

    private let request: URLRequest
    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var receiver: Task<Void, Never>?
    /// Size to send once `ready` arrives (the daemon refuses `resize` before that).
    private var pendingSize: (cols: Int, rows: Int)?
    private var lastSentSize: (cols: Int, rows: Int)?
    private var attachTimer: Task<Void, Never>?
    private var pinger: Task<Void, Never>?
    /// Typed before there was a socket (a branch shell is opened first); sent once attached.
    private var early: [UInt8] = []
    private var checking = false
    private var framesHeard = 0
    private var awaitingAnswer = false

    /// How long the daemon may take to answer an attach.
    static let attachTimeout: Duration = .seconds(15)

    init(request: URLRequest, session: URLSession = .shared) {
        self.request = request
        self.session = session
    }

    func start() {
        guard socket == nil else { return }
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 16 * 1024 * 1024
        self.socket = socket
        state = .connecting
        socket.resume()
        receiver = Task { [weak self] in
            while !Task.isCancelled {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch {
                    self?.socketEnded(socket, error: error)
                    return
                }
                self?.handle(message)
            }
        }
        attachTimer = Task { [weak self] in
            try? await Task.sleep(for: Self.attachTimeout)
            if !Task.isCancelled, self?.state == .connecting { self?.lost("Your Mac didn't answer in time.") }
        }
    }

    /// Asks the daemon for a sign of life: iOS can leave a socket open that no longer reaches anything (locked
    /// phone, other network), and it takes what is typed without an error.
    func checkAlive(timeout: Duration = .seconds(4)) {
        guard let socket, state == .ready, !checking else { return }
        checking = true
        Task { [weak self] in
            let before = self?.framesHeard
            let answered = await SocketPing.ping(socket, timeout: timeout)
            guard let self else { return }
            // The answer waits behind the output on its way: on a slow line that itself is the sign of life.
            let alive = answered || self.framesHeard != before
            self.checking = false
            guard self.socket === socket else { return }
            if alive {
                self.hasUnansweredInput = false
            } else if self.state == .ready {
                self.lost("The connection to your Mac was lost.")
            }
        }
    }

    private func startPinging() {
        pinger?.cancel()
        pinger = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: LiveDaemonClient.pingInterval)
                if Task.isCancelled { return }
                // Nobody waits for this one: a phone line that stalls for a few seconds is not lost.
                self?.checkAlive(timeout: .seconds(10))
            }
        }
    }

    /// A terminal echoes what is typed. When nothing comes back for a moment, make sure someone is still there.
    private func expectAnswer() {
        guard !awaitingAnswer else { return }
        awaitingAnswer = true
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard let self else { return }
            self.awaitingAnswer = false
            if self.hasUnansweredInput { self.checkAlive() }
        }
    }

    private func lost(_ why: String) {
        canReattach = true
        pinger?.cancel()
        state = .failed(why)
        socket?.cancel(with: .goingAway, reason: nil)
    }

    /// Keystrokes / pasted bytes from the terminal view.
    func send(_ bytes: ArraySlice<UInt8>) {
        guard !bytes.isEmpty else { return }
        let typed = Self.isTyped(bytes)
        guard let socket else {
            if typed, state == .connecting {
                early += bytes
                hasUnansweredInput = true
            }
            return
        }
        if typed {
            hasUnansweredInput = true
            expectAnswer()
        }
        socket.send(.data(Data(bytes))) { [weak self] error in
            guard let error else { return }
            Task { @MainActor in
                guard let self, self.socket === socket, self.state == .ready else { return }
                self.lost(HumanError.describe(error).sentence)
            }
        }
    }

    /// Whether someone typed this. The terminal's own answers to a program go out the same way: device and cursor
    /// reports, colours, focus and the mouse. Esc and the arrow keys are escape sequences too.
    nonisolated static func isTyped(_ bytes: ArraySlice<UInt8>) -> Bool {
        let b = Array(bytes)
        guard b.count > 1, b[0] == 0x1b else { return true }
        switch b[1] {
        case UInt8(ascii: "]"), UInt8(ascii: "P"), UInt8(ascii: "_"), UInt8(ascii: "^"): return false
        case UInt8(ascii: "["):
            guard b.count > 2 else { return true }
            if [UInt8(ascii: "<"), UInt8(ascii: "?"), UInt8(ascii: ">"), UInt8(ascii: "M")].contains(b[2]) { return false }
            if b.count == 3, b[2] == UInt8(ascii: "I") || b[2] == UInt8(ascii: "O") { return false }
            return !"cRnyt".utf8.contains(b[b.count - 1])
        default: return true
        }
    }

    func resize(cols: Int, rows: Int) {
        let size = (LiveDaemonClient.clamp(cols), LiveDaemonClient.clamp(rows))
        guard state == .ready else {
            pendingSize = size
            return
        }
        if let last = lastSentSize, last == size { return }
        lastSentSize = size
        sendControl(PtyClientMessage(cols: size.0, rows: size.1, threadID: nil, type: .resize))
    }

    /// Closes the socket, reports `.closed` one last time, then drops both callbacks so nothing they capture (the
    /// owner, or this connection itself) is kept alive by a dead connection.
    func close() {
        attachTimer?.cancel()
        pinger?.cancel()
        receiver?.cancel()
        receiver = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        if case .closed = state {} else { state = .closed("Closed") }
        onOutput = { _ in }
        onState = { _ in }
        onRole = { _, _ in }
    }

    /// Attach, wait for `ready`, type `text`, give tmux a moment to take it, close. "Start Claude" in a terminal tab.
    static func type(_ text: String, request: URLRequest, timeout: Duration = .seconds(8)) async throws {
        let connection = PtyConnection(request: request)
        defer { connection.close() }
        let ready: Bool = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let once = ResumeOnce(c)
            func finish(_ ok: Bool) { once.resume(ok) }
            connection.onState = { state in
                switch state {
                case .ready: finish(true)
                case .closed, .failed: finish(false)
                case .connecting: break
                }
            }
            connection.start()
            Task { @MainActor in
                try? await Task.sleep(for: timeout)
                finish(false)
            }
        }
        guard ready else {
            if case .failed(let why) = connection.state {
                throw DaemonClientError.http(status: 0, code: "pty", message: why)
            }
            throw DaemonClientError.http(status: 0, code: "pty", message: "The terminal did not open in time.")
        }
        connection.send(ArraySlice(Array(text.utf8)))
        try? await Task.sleep(for: .milliseconds(300))
    }

    // MARK: Internals

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        hasUnansweredInput = false
        framesHeard += 1
        switch message {
        case .data(let data):
            onOutput(ArraySlice(data))
        case .string(let text):
            guard let msg = Self.decodeServerMessage(text) else { return }
            switch msg.type {
            case .ready:
                clientId = msg.clientID ?? clientId
                role = msg.role ?? role
                scrollsByLine = msg.lineScroll == true
                attachTimer?.cancel()
                state = .ready
                startPinging()
                if let role { onRole(role, clientId) }
                if let size = pendingSize {
                    pendingSize = nil
                    resize(cols: size.cols, rows: size.rows)
                }
                if !early.isEmpty {
                    let typed = early
                    early = []
                    send(typed[...])
                }
            case .exit:
                state = .closed(msg.code.map { "Terminal closed (code \($0))" } ?? "Terminal closed")
            case .error:
                // Once attached, an error answers one control message; the terminal goes on.
                guard state != .ready else { return }
                state = .failed(msg.message ?? "Terminal error")
            case .role:
                clientId = msg.clientID ?? clientId
                if let r = msg.role {
                    role = r
                    onRole(r, clientId)
                }
            case .selected:
                break
            }
        @unknown default:
            break
        }
    }

    private func socketEnded(_ ended: URLSessionWebSocketTask, error: any Error) {
        guard ended === socket else { return }
        pinger?.cancel()
        switch state {
        case .closed, .failed: return
        default: break
        }
        let status = (ended.response as? HTTPURLResponse)?.statusCode
        canReattach = Self.canReattach(httpStatus: status, closeCode: ended.closeCode.rawValue)
        if let http = ended.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode), http.statusCode != 101 {
            state = .failed(Self.upgradeFailure(status: http.statusCode))
        } else if ended.closeCode.rawValue == LiveDaemonClient.revokedCloseCode {
            state = .failed("This iPhone was unpaired on your Mac.")
        } else if ended.closeCode != .invalid {
            state = canReattach ? .failed("The connection to your Mac was lost.")
                : .closed(ended.closeReason.flatMap { String(data: $0, encoding: .utf8) }.map { "Closed: \($0)" } ?? "Closed")
        } else {
            state = .failed(HumanError.describe(error).sentence)
        }
    }

    /// A lost network, a restarting daemon or a slow phone (the daemon drops a client that falls behind) are worth
    /// another try; a terminal that ended, a refusal and a revoked key are not.
    nonisolated static func canReattach(httpStatus: Int?, closeCode: Int) -> Bool {
        if let httpStatus, httpStatus != 101, !(200..<300).contains(httpStatus) {
            return httpStatus == 502 || httpStatus == 503 || httpStatus == 504
        }
        return ![1000, 1008, LiveDaemonClient.revokedCloseCode].contains(closeCode)
    }

    private func sendControl(_ message: PtyClientMessage) {
        guard let socket, let text = Self.encode(message) else { return }
        socket.send(.string(text)) { _ in }
    }

    nonisolated static func encode(_ message: PtyClientMessage) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(message)).flatMap { String(data: $0, encoding: .utf8) }
    }

    nonisolated static func decodeServerMessage(_ text: String) -> PtyServerMessage? {
        try? JSONDecoder().decode(PtyServerMessage.self, from: Data(text.utf8))
    }

    nonisolated static func upgradeFailure(status: Int) -> String {
        switch status {
        case 401: "Your Mac no longer accepts this iPhone's key."
        case 403, 421: "Your Mac refused this terminal connection (\(status))."
        case 404: "No terminal for this thread (it may have been deleted)."
        case 501: "This daemon has no terminal bridge."
        default: "Terminal connection failed (\(status))."
        }
    }
}
