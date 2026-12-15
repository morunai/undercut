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
    }

    /// Keystrokes / pasted bytes from the terminal view.
    func send(_ bytes: ArraySlice<UInt8>) {
        guard let socket, !bytes.isEmpty else { return }
        socket.send(.data(Data(bytes))) { _ in }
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
            var resumed = false
            func finish(_ ok: Bool) {
                guard !resumed else { return }
                resumed = true
                c.resume(returning: ok)
            }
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
        switch message {
        case .data(let data):
            onOutput(ArraySlice(data))
        case .string(let text):
            guard let msg = Self.decodeServerMessage(text) else { return }
            switch msg.type {
            case .ready:
                clientId = msg.clientID ?? clientId
                role = msg.role ?? role
                state = .ready
                if let role { onRole(role, clientId) }
                if let size = pendingSize {
                    pendingSize = nil
                    resize(cols: size.cols, rows: size.rows)
                }
            case .exit:
                state = .closed(msg.code.map { "Terminal closed (code \($0))" } ?? "Terminal closed")
            case .error:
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
        switch state {
        case .closed, .failed: return
        default: break
        }
        if let http = ended.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode), http.statusCode != 101 {
            state = .failed(Self.upgradeFailure(status: http.statusCode))
        } else if ended.closeCode.rawValue == LiveDaemonClient.revokedCloseCode {
            state = .failed("This iPhone was unpaired on your Mac.")
        } else if ended.closeCode != .invalid {
            state = .closed(ended.closeReason.flatMap { String(data: $0, encoding: .utf8) }.map { "Closed: \($0)" } ?? "Closed")
        } else {
            state = .failed(error.localizedDescription)
        }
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
