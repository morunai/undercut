import AppKit
import Observation
import SwiftTerm

/// One open tab's terminal: a `CcxTerminalView` fed by a `PtyConnection` to the daemon (`WS /v1/threads/:id/pty` or a
/// lane shell). The daemon attaches a grouped tmux view session, so closing this only closes the view; claude keeps
/// running in tmux. Sessions live as long as their tab, so switching tabs is instant and keeps the screen.
@MainActor
@Observable
final class TerminalSession: NSObject, TerminalViewDelegate {
    enum Phase: Equatable {
        case waitingForLayout
        case connecting
        case ready
        case closed(String)
        case failed(String)
    }

    let target: PtyTarget
    private(set) var phase: Phase = .waitingForLayout
    /// Title the program set (OSC 0/2), informational.
    private(set) var programTitle: String?
    /// Bytes received since the session started (diagnostics, perf test).
    private(set) var bytesReceived = 0

    @ObservationIgnored let view: CcxTerminalView
    @ObservationIgnored private(set) var pty: PtyConnection?
    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private let settings: TerminalSettings
    /// Recent unexpected disconnects (for the automatic re-attach backoff).
    @ObservationIgnored private var dropTimes: [Date] = []
    @ObservationIgnored private var reconnectTask: Task<Void, Never>?
    @ObservationIgnored private var closedByUser = false

    init(target: PtyTarget, api: any DaemonAPI, settings: TerminalSettings = .shared) {
        self.target = target
        self.api = api
        self.settings = settings
        view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 800, height: 500))
        super.init()
        view.terminalDelegate = self
        view.apply(settings)
        observeSettings()
    }

    private func observeSettings() {
        withObservationTracking {
            _ = settings.fontFamily; _ = settings.fontSize; _ = settings.lineSpacing; _ = settings.themeId
            _ = settings.cursorShape; _ = settings.cursorBlink; _ = settings.optionAsMeta; _ = settings.boldIsBright
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.view.apply(self.settings)
                self.observeSettings()
            }
        }
    }

    /// Called by the container once the view has its real size: connect with the right cols/rows the first time.
    func viewDidLayout() {
        if case .waitingForLayout = phase { connect() }
    }

    func connect() {
        // Detach first: the old connection's final `.closed` must not schedule a re-attach of the new one.
        let old = pty
        pty = nil
        old?.close()
        let term = view.getTerminal()
        guard let request = api.ptyRequest(target, cols: term.cols, rows: term.rows) else {
            phase = .failed("This daemon has no terminal bridge.")
            return
        }
        // A fresh attach redraws the whole screen; start from a clean emulator state.
        term.resetToInitialState()
        view.apply(settings)
        let conn = PtyConnection(request: request)
        // Both callbacks hold the connection weakly (it owns them) and ignore it once it is no longer current.
        conn.onOutput = { [weak self, weak conn] bytes in
            guard let self, let conn, conn === self.pty else { return }
            self.bytesReceived += bytes.count
            self.view.feed(byteArray: bytes)
        }
        conn.onState = { [weak self, weak conn] state in
            guard let self, let conn, conn === self.pty else { return }
            switch state {
            case .connecting: self.phase = .connecting
            case .ready:
                self.phase = .ready
                // Re-send the size: the view may have changed while connecting.
                conn.resize(cols: self.view.getTerminal().cols, rows: self.view.getTerminal().rows)
            case .closed(let why):
                self.phase = .closed(why)
                self.scheduleReattach()
            case .failed(let why):
                self.phase = .failed(why)
                self.scheduleReattach()
            }
        }
        pty = conn
        phase = .connecting
        conn.start()
    }

    /// The bridge dropped us (daemon restart, a flood that overran its send buffer, sleep): re-attach. tmux redraws the
    /// current screen, so nothing is lost. Gives up after 5 drops in 30 s (the overlay offers Reconnect).
    private func scheduleReattach() {
        guard !closedByUser else { return }
        let now = Date()
        dropTimes = dropTimes.filter { now.timeIntervalSince($0) < 30 } + [now]
        guard dropTimes.count <= 5 else { return }
        let delay = 0.25 * Double(dropTimes.count)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled else { return }
            switch self.phase {
            case .closed, .failed: self.connect()
            default: break
            }
        }
    }

    /// Reconnect if the socket is gone (daemon restarted, laptop slept).
    func reconnectIfNeeded() {
        switch phase {
        case .closed, .failed:
            dropTimes.removeAll()
            connect()
        default: break
        }
    }

    func close() {
        closedByUser = true
        reconnectTask?.cancel()
        pty?.close()
        pty = nil
        view.terminalDelegate = nil
        view.removeFromSuperview()
    }

    func focus() {
        view.window?.makeFirstResponder(view)
    }

    // MARK: TerminalViewDelegate

    nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        MainActor.assumeIsolated { pty?.resize(cols: newCols, rows: newRows) }
    }

    nonisolated func setTerminalTitle(source: TerminalView, title: String) {
        MainActor.assumeIsolated { programTitle = title }
    }

    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}

    nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
        MainActor.assumeIsolated { pty?.send(data) }
    }

    nonisolated func scrolled(source: TerminalView, position: Double) {}

    nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        MainActor.assumeIsolated {
            if let url = URL(string: link), let scheme = url.scheme, ["http", "https", "file", "mailto"].contains(scheme) {
                NSWorkspace.shared.open(url)
            }
        }
    }

    nonisolated func bell(source: TerminalView) {}

    /// OSC 52 from tmux (`set-clipboard on`): a selection made in tmux lands on the Mac clipboard.
    nonisolated func clipboardCopy(source: TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        MainActor.assumeIsolated {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        }
    }

    /// Never let a program read the clipboard (OSC 52 query).
    nonisolated func clipboardRead(source: TerminalView) -> Data? { nil }

    nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
}

/// Terminal sessions by tab, created on first show and closed with the tab.
@MainActor
final class TerminalPool {
    private var sessions: [PtyTarget: TerminalSession] = [:]
    private let api: any DaemonAPI

    init(api: any DaemonAPI) {
        self.api = api
    }

    func session(for target: PtyTarget) -> TerminalSession {
        if let s = sessions[target] { return s }
        let s = TerminalSession(target: target, api: api)
        sessions[target] = s
        return s
    }

    func existing(_ target: PtyTarget) -> TerminalSession? { sessions[target] }

    func close(_ target: PtyTarget) {
        sessions.removeValue(forKey: target)?.close()
    }

    /// Drop sessions whose tab is gone.
    func retain(only targets: Set<PtyTarget>) {
        for key in sessions.keys where !targets.contains(key) { close(key) }
    }

    func reconnectAll() {
        for s in sessions.values { s.reconnectIfNeeded() }
    }

    var all: [TerminalSession] { Array(sessions.values) }
}
