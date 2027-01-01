import AppKit
import QuartzCore
import Observation
import SwiftTerm

/// One open tab's terminal: a `CcxTerminalView` fed by a `MacPtyConnection` to the daemon (`WS /v1/threads/:id/pty` or a
/// lane shell). The daemon attaches a grouped tmux view session, so closing this only closes the view; claude keeps
/// running in tmux. Sessions live as long as their tab, so switching tabs is instant and keeps the screen.
///
/// Output is coalesced: the connection buffers frames off the main thread and this session feeds the emulator once
/// per display refresh (a `CADisplayLink` on the view, paused while nothing arrives), so a flood never queues work
/// behind the newest screen and keystrokes are never stuck behind output.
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
    /// Bytes received since the session started (diagnostics, perf test). Not observed (changes every frame).
    @ObservationIgnored private(set) var bytesReceived = 0
    /// This connection's id (`ready.clientId`) and size role (Q3): `viewer` = another terminal sets the size.
    private(set) var clientId: String?
    private(set) var role: PtyRole?
    /// A plain shell whose screen is (nearly) empty and nothing was typed yet: the "Start Claude" card may show.
    private(set) var screenLooksEmpty = true
    private(set) var userTyped = false
    @ObservationIgnored private var takingSize = false
    /// tmux copy mode (scrolled back), as last reported by the find bar / scroll tracker: input jumps to live first.
    @ObservationIgnored var scrolledBack = false
    /// Jump to live before typing while scrolled back (set by the owner; returns when done).
    @ObservationIgnored var jumpToLive: (@MainActor () async -> Void)?
    /// Whether to re-attach after the bridge closed: not when the tab's shell or claude ended (the exit banner offers
    /// Restart / Resume instead of silently starting a new shell).
    @ObservationIgnored var shouldReattach: (@MainActor () -> Bool)?
    @ObservationIgnored private var heldInput: [UInt8] = []
    @ObservationIgnored private var jumping = false
    @ObservationIgnored private var displayLink: CADisplayLink?
    @ObservationIgnored private var hiddenDrain: (work: DispatchWorkItem, soon: Bool)?
    /// The terminal is in a window that can be seen. Hidden (another tab, a minimised window), its output is fed only
    /// now and then, and in full before it is seen again.
    @ObservationIgnored private(set) var isShown = false
    @ObservationIgnored var onShownChange: ((Bool) -> Void)?
    @ObservationIgnored private var emptyCheckPending = false
    /// Perf probe (env `CCX_PERF_PROBE=1`): logs how long after a `PERFMARK <epoch ms>` line was printed it reached
    /// the screen. `CCX_PTY_DIRECT=1` feeds every frame as it arrives (the old path), for comparison.
    nonisolated static let perfProbe = ProcessInfo.processInfo.environment["CCX_PERF_PROBE"] == "1"
    nonisolated static let directFeed = ProcessInfo.processInfo.environment["CCX_PTY_DIRECT"] == "1"
    @ObservationIgnored private var lastPerfMark = ""
    /// Output that cannot be parsed within a frame or two (a flood: `yes`, a huge build log) is not queued: it is
    /// dropped and the terminal re-attaches, and tmux redraws the current screen. The screen jumps to the newest
    /// state instead of replaying seconds of scrolled-away lines.
    nonisolated static let resyncThreshold = 256 * 1024
    @ObservationIgnored private var resyncing = false
    @ObservationIgnored private var clipboardScan = ClipboardScan()
    @ObservationIgnored private var lastResync = Date.distantPast
    @ObservationIgnored private var resetOnFirstOutput = false
    @ObservationIgnored private(set) var resyncCount = 0

    @ObservationIgnored let view: CcxTerminalView
    @ObservationIgnored private(set) var pty: MacPtyConnection?
    @ObservationIgnored private let api: any DaemonAPI
    @ObservationIgnored private let settings: TerminalSettings
    /// Recent unexpected disconnects (for the automatic re-attach backoff).
    @ObservationIgnored private var dropTimes: [Date] = []
    @ObservationIgnored private var reconnectTask: Task<Void, Never>?
    @ObservationIgnored private var closedByUser = false
    /// A ⌘-clicked link goes here first (a Markdown file opens in the app); false: the terminal's own handling.
    @ObservationIgnored var openLink: ((String) -> Bool)?
    /// Another Mac's terminal: that Mac's address (links to localhost go there; file links are not opened here).
    @ObservationIgnored var remoteHost: String?

    init(target: PtyTarget, api: any DaemonAPI, settings: TerminalSettings = .shared) {
        self.target = target
        self.api = api
        self.settings = settings
        view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 800, height: 500))
        super.init()
        view.terminalDelegate = self
        view.apply(settings)
        view.onVisibilityChange = { [weak self] in self?.setShown(self?.view.isOnScreen ?? false) }
        view.onKey = { [weak self] in self?.takeSizeBack() }
        observeSettings()
    }

    private func observeSettings() {
        withObservationTracking {
            _ = settings.fontFamily; _ = settings.fontSize; _ = settings.lineSpacing; _ = settings.themeId
            _ = settings.cursorShape; _ = settings.cursorBlink; _ = settings.optionAsMeta; _ = settings.boldIsBright
            _ = settings.backgroundOpacity; _ = settings.look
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

    /// Re-attach to get tmux's redraw of the current screen (at most every 0.3 s; output meanwhile is dropped).
    private func resync() {
        resyncing = true
        resyncCount += 1
        let wait = max(0, 0.3 - Date().timeIntervalSince(lastResync))
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
            guard let self, !self.closedByUser else { return }
            self.lastResync = Date()
            self.connect(quiet: true)
        }
    }

    func connect() { connect(quiet: false) }

    /// `quiet`: a resync — keep showing the current screen (no reset, no "connecting" state) until the redraw arrives.
    private func connect(quiet: Bool) {
        // Detach first: the old connection's final `.closed` must not schedule a re-attach of the new one.
        let old = pty
        pty = nil
        old?.close()
        let term = view.getTerminal()
        guard var request = api.ptyRequest(target, cols: term.cols, rows: term.rows) else {
            phase = .failed("This daemon has no terminal bridge.")
            return
        }
        // An ended thread shows its last screen; only its Resume / Restart button starts it again.
        if case .thread = target, shouldReattach?() == false { request = request.attachingOnly }
        // A fresh attach redraws the whole screen; start from a clean emulator state.
        if quiet {
            resetOnFirstOutput = true
        } else {
            term.resetToInitialState()
            view.apply(settings)
        }
        resyncing = false
        let conn = MacPtyConnection(request: request)
        conn.isHidden = !isShown
        // The callbacks hold the connection weakly (it owns them) and ignore it once it is no longer current.
        conn.onOutputAvailable = { [weak self, weak conn] soon in
            guard let self, let conn, conn === self.pty else { return }
            self.outputAvailable(soon: soon)
        }
        conn.onRole = { [weak self, weak conn] id, role in
            guard let self, let conn, conn === self.pty else { return }
            if let id, id != self.clientId { self.clientId = id }
            if let role, role != self.role { self.role = role }
        }
        conn.onState = { [weak self, weak conn] state in
            guard let self, let conn, conn === self.pty else { return }
            switch state {
            case .connecting: if !quiet { self.phase = .connecting }
            case .ready:
                self.phase = .ready
                self.view.wheelLinesPerReport = conn.scrollsByLine ? 1 : CcxTerminalView.linesPerFiveLineReport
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
        if !quiet {
            phase = .connecting
            clientId = nil
            role = nil
        }
        conn.start()
    }

    // MARK: Output (coalesced per display refresh)

    /// How long output waits while the terminal is hidden; `soon` when tmux may be waiting for an answer or a lot came.
    static let hiddenDelay = 1.0
    static let hiddenSoonDelay = 0.1

    private func outputAvailable(soon: Bool) {
        if Self.directFeed {
            flush()
            return
        }
        if view.window != nil, let link = ensureDisplayLink() {
            link.isPaused = false
            if isShown { return }
        }
        // Not on screen: the display link fires for a covered window, but not for a minimised one, one on another
        // Space, or a background tab.
        if let hiddenDrain {
            guard soon, !hiddenDrain.soon else { return }
            hiddenDrain.work.cancel()
        }
        let work = DispatchWorkItem { [weak self] in self?.flush() }
        hiddenDrain = (work, soon)
        DispatchQueue.main.asyncAfter(deadline: .now() + (soon ? Self.hiddenSoonDelay : Self.hiddenDelay), execute: work)
    }

    /// Called when the view enters or leaves a window, or the window is covered or uncovered.
    func setShown(_ shown: Bool) {
        guard shown != isShown else { return }
        isShown = shown
        pty?.isHidden = !shown
        if shown {
            // What came meanwhile, before the first frame.
            flush()
            view.showNow()
        } else {
            if (pty?.pendingBytes ?? 0) > 0 { outputAvailable(soon: true) }
        }
        onShownChange?(shown)
    }

    private func ensureDisplayLink() -> CADisplayLink? {
        if let displayLink { return displayLink }
        let link = view.displayLink(target: self, selector: #selector(displayTick))
        link.add(to: .main, forMode: .common)
        displayLink = link
        return link
    }

    @objc private func displayTick(_ link: CADisplayLink) {
        flush()
        // Nothing new: stop ticking until the connection wakes us again.
        if (pty?.pendingBytes ?? 0) == 0 { link.isPaused = true }
    }

    /// Feed everything that arrived since the last frame in one go (or skip to the newest screen, see above).
    func flush() {
        hiddenDrain?.work.cancel()
        hiddenDrain = nil
        guard let pty else { return }
        let bytes = pty.drain()
        guard !bytes.isEmpty else { return }
        // A long copy (OSC 52) is no flood: dropping it would lose what the user just selected.
        let carriesCopy = clipboardScan.carriesCopy(bytes)
        if resyncing { return }
        if bytes.count > Self.resyncThreshold, !carriesCopy, !Self.directFeed, phase == .ready {
            resync()
            return
        }
        if resetOnFirstOutput {
            resetOnFirstOutput = false
            view.getTerminal().resetToInitialState()
            view.apply(settings)
        }
        bytesReceived += bytes.count
        let t0 = Self.perfProbe ? CFAbsoluteTimeGetCurrent() : 0
        view.feed(byteArray: bytes[...])
        if view.findQuery != nil { view.refreshFindHighlights() }
        if Self.perfProbe {
            let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000
            if ms > 30 || bytes.count > 300_000 { print("FLUSH bytes=\(bytes.count) ms=\(Int(ms))"); fflush(stdout) }
            probePerfMark()
        }
        scheduleEmptyCheck()
    }

    private func probePerfMark() {
        let t = view.getTerminal()
        for row in 0..<t.rows {
            guard let line = t.getLine(row: row)?.translateToString(trimRight: true),
                  let r = line.range(of: "PERFMARK ") else { continue }
            let mark = String(line[r.upperBound...].prefix(while: \.isNumber))
            guard mark.count >= 13, mark != lastPerfMark, let ms = Double(mark) else { continue }
            lastPerfMark = mark
            let lag = Date().timeIntervalSince1970 * 1000 - ms
            print("PERF lag_ms=\(Int(lag)) frames=\(pty?.framesReceived ?? 0) bytes=\(bytesReceived) direct=\(Self.directFeed)")
            fflush(stdout)
        }
    }

    /// Whether the visible screen has at most a prompt line on it (throttled to a few times a second).
    private func scheduleEmptyCheck() {
        guard !emptyCheckPending else { return }
        emptyCheckPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self else { return }
            self.emptyCheckPending = false
            let t = self.view.getTerminal()
            var nonEmpty = 0
            for row in 0..<t.rows where !(t.getLine(row: row)?.translateToString(trimRight: true).isEmpty ?? true) {
                nonEmpty += 1
                if nonEmpty > 2 { break }
            }
            let empty = nonEmpty <= 2
            if Self.perfProbe { print("EMPTYCHECK \(self.target.id) nonEmpty=\(nonEmpty)"); fflush(stdout) }
            if empty != self.screenLooksEmpty { self.screenLooksEmpty = empty }
        }
    }

    /// Run `action` once the terminal is attached (up to 10 s), after the shell had a moment to print its prompt.
    @discardableResult
    func whenReady(_ action: @escaping @MainActor () -> Void) async -> Bool {
        for _ in 0..<100 {
            if phase == .ready { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        guard phase == .ready else { return false }
        try? await Task.sleep(for: .milliseconds(250))
        action()
        return true
    }

    /// Type text into the terminal as if the user did (Start Claude, Resume Conversation).
    func sendText(_ text: String) {
        noteUserTyped()
        deliver(Array(text.utf8)[...])
    }

    /// A key press in this terminal (not the emulator's own replies to tmux's queries).
    func noteUserTyped() {
        if !userTyped { userTyped = true }
    }

    /// Someone types here while a phone sets the size: this Mac takes it back.
    func takeSizeBack() {
        guard role == .viewer, !takingSize, let id = target.sizeControlId, let clientId else { return }
        takingSize = true
        Task {
            _ = try? await api.takeSizeControl(threadId: id, clientId: clientId)
            takingSize = false
        }
    }

    private func deliver(_ data: ArraySlice<UInt8>) {
        guard scrolledBack || jumping, let jumpToLive else {
            pty?.send(data)
            return
        }
        // Typing while scrolled back would go to tmux's copy mode: jump to live first, then send.
        heldInput.append(contentsOf: data)
        guard !jumping else { return }
        jumping = true
        Task { @MainActor [weak self] in
            await jumpToLive()
            guard let self else { return }
            self.scrolledBack = false
            self.jumping = false
            let held = self.heldInput
            self.heldInput = []
            self.pty?.send(held[...])
        }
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
            // Give the daemon's thread.updated (lastExit) a moment to arrive first.
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled, self.shouldReattach?() ?? true else { return }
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
        default:
            // It may look open and reach nothing.
            if let pty { Task { await pty.check() } }
        }
    }

    func close() {
        closedByUser = true
        reconnectTask?.cancel()
        displayLink?.invalidate()
        displayLink = nil
        hiddenDrain?.work.cancel()
        hiddenDrain = nil
        pty?.close()
        pty = nil
        view.terminalDelegate = nil
        view.removeFromSuperview()
    }

    /// Give this terminal the keyboard (while an overlay owns it: once the overlay is gone, `InputCapture`).
    func focus() {
        guard InputCapture.shared.allowsInput(to: view) else {
            InputCapture.shared.deferFocus(view)
            return
        }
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
        MainActor.assumeIsolated { deliver(data) }
    }

    nonisolated func scrolled(source: TerminalView, position: Double) {}

    nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        MainActor.assumeIsolated {
            if openLink?(link) == true { return }
            // Another file is shown, not opened: a link's text need not say what it leads to, and it may be a program.
            if let folders = view.fileFolders?(), let file = TerminalPath.file(linked: link, folders: folders) {
                view.showInFinder(file)
                return
            }
            if let url = Self.linkToOpen(link, remoteHost: remoteHost) { NSWorkspace.shared.open(url) }
        }
    }

    /// What a ⌘-clicked link opens: never a file (one that exists is shown in Finder above). In another Mac's
    /// terminal `localhost` is that Mac: its Tailscale address instead.
    static func linkToOpen(_ link: String, remoteHost: String?) -> URL? {
        guard var url = URL(string: link), let scheme = url.scheme?.lowercased(),
              ["http", "https", "mailto"].contains(scheme) else { return nil }
        guard let remoteHost else { return url }
        if ["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"].contains(url.host()?.lowercased() ?? ""),
           var c = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            c.host = remoteHost
            url = c.url ?? url
        }
        return url
    }

    nonisolated func bell(source: TerminalView) {}

    /// OSC 52 from tmux (`set-clipboard on`): a selection made in tmux lands on the Mac clipboard.
    nonisolated func clipboardCopy(source: TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        MainActor.assumeIsolated { view.copyFromProgram(text) }
    }

    /// Never let a program read the clipboard (OSC 52 query).
    nonisolated func clipboardRead(source: TerminalView) -> Data? { nil }

    nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
}

/// Follows OSC 52 copies through the output's frames.
struct ClipboardScan {
    private static let start = Data("\u{1b}]52;".utf8)
    /// The last frame ended inside a copy.
    private(set) var isOpen = false
    /// The end of the last frame: a copy's start may be split between two.
    private var tail = Data()

    /// Whether `bytes` has a copy in it, or part of one.
    mutating func carriesCopy(_ bytes: [UInt8]) -> Bool {
        let data = tail + bytes
        // After a copy's start the tail would find it again.
        defer { tail = isOpen ? Data() : Data(data.suffix(Self.start.count - 1)) }
        let wasOpen = isOpen
        var from = data.startIndex
        if let last = data.range(of: Self.start, options: .backwards) {
            isOpen = true
            from = last.upperBound
        } else if !wasOpen {
            return false
        }
        // BEL or ESC \ ends it.
        if data[from...].contains(where: { $0 == 0x07 || $0 == 0x1b }) { isOpen = false }
        return true
    }
}

/// Terminal sessions by tab, created on first show and closed with the tab.
@MainActor
final class TerminalPool {
    private var sessions: [PtyTarget: TerminalSession] = [:]
    private let api: any DaemonAPI
    /// ⌘-clicked links from every terminal (AppModel opens Markdown files).
    var onLink: ((String, PtyTarget) -> Bool)?
    /// Folders a target's relative paths are taken from; nil: another Mac's (AppModel).
    var folders: ((PtyTarget) -> [String]?)?
    /// Whether a target shows its history (AppModel).
    var isScrolledBack: ((PtyTarget) -> Bool)?
    /// A plain click in any terminal (AppModel sends a Markdown card behind it).
    var onClick: (() -> Void)?

    init(api: any DaemonAPI) {
        self.api = api
    }

    func session(for target: PtyTarget) -> TerminalSession {
        if let s = sessions[target] { return s }
        let s = TerminalSession(target: target, api: api)
        s.openLink = { [weak self] link in self?.onLink?(link, target) ?? false }
        s.view.onClick = { [weak self] in self?.onClick?() }
        s.view.uploader = uploader(for: target)
        s.view.fileFolders = { [weak self] in self?.folders?(target) }
        s.view.isScrolledBack = { [weak self] in self?.isScrolledBack?(target) ?? false }
        s.view.openFile = { [weak self] file in
            if self?.onLink?(file.absoluteString, target) != true { LinkRule.show(file) }
        }
        if let remote = (api as? MacDaemonClient)?.remote { s.remoteHost = remote.baseURL.host() }
        sessions[target] = s
        return s
    }

    func existing(_ target: PtyTarget) -> TerminalSession? { sessions[target] }

    /// For another Mac's target: sends local files there and gives their paths there. nil: this Mac (type local paths).
    func uploader(for target: PtyTarget) -> (@MainActor ([URL]) async -> [String]?)? {
        guard let client = api as? MacDaemonClient, client.remote != nil else { return nil }
        return { [weak self] urls in await self?.upload(urls, through: client, for: target) }
    }

    /// Pictures for a chat prompt go to the daemon's uploads folder on this Mac too: a pasted one has no file of its own,
    /// and there both apps know them for attachments.
    func attacher(for target: PtyTarget) -> @MainActor ([URL]) async -> [String]? {
        { [weak self] urls in
            guard let self, let client = api as? MacDaemonClient else { return nil }
            return await upload(urls, through: client, for: target)
        }
    }

    /// Files on their way to another Mac (`FileSendsView` shows them).
    let sends = FileSends()

    /// Something dropped or pasted can't be sent to another Mac (AppModel shows why).
    var onUploadProblem: ((String) -> Void)?

    /// Send dropped / pasted files to the other Mac (into the terminal's own uploads folder there); the paths there of
    /// those that arrived (a cancelled one is left out).
    private func upload(_ urls: [URL], through client: MacDaemonClient, for target: PtyTarget) async -> [String]? {
        var paths: [String] = []
        for url in urls {
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue {
                onUploadProblem?("“\(url.lastPathComponent)” is a folder: only files can be sent to another Mac.")
                continue
            }
            var tries = 0
            guard let path = await sends.send(url, with: { file, progress in
                tries += 1
                return try await client.upload(file, threadId: target.id, onKeptConnection: tries.isMultiple(of: 2), progress: progress)
            }) else { continue }
            paths.append(path)
        }
        return paths
    }

    /// A tab's terminal is closed (also one that was never opened): AppModel drops what it kept for it.
    var onClose: ((PtyTarget) -> Void)?

    func close(_ target: PtyTarget) {
        sessions.removeValue(forKey: target)?.close()
        onClose?(target)
    }

    /// Drop sessions whose tab is gone.
    func retain(only targets: Set<PtyTarget>) {
        for key in sessions.keys where !targets.contains(key) { close(key) }
    }

    /// The daemon is back. What ended there stays ended: attaching would start it again.
    func reconnectAll() {
        for s in sessions.values {
            switch s.phase {
            case .closed, .failed: if s.shouldReattach?() ?? true { s.reconnectIfNeeded() }
            default: s.reconnectIfNeeded()
            }
        }
    }

    var all: [TerminalSession] { Array(sessions.values) }
}
