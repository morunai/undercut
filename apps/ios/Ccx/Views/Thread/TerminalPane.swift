import SwiftTerm
import SwiftUI
import UIKit

/// The real Claude Code TUI (or a lane shell) over the daemon's WS PTY bridge, rendered by SwiftTerm. No SSH:
/// the daemon attaches a grouped tmux view session (status bar off) and streams its bytes. Leaving the screen
/// closes the view; tmux and claude keep running.
///
/// A thread's terminal is watched as a `viewer` (QA Q3): the phone never resizes the Mac's window. It renders the
/// window at the Mac's columns × rows, fitted to the phone's width, pinch to zoom; "Use this iPhone's size" hands
/// size control to the phone on purpose. Lane shells (opened from the phone) attach as `primary`.
struct TerminalPane: View {
    @Environment(AppStore.self) private var store
    let target: PtyTarget
    /// The thread (terminal tabs: Start Claude / exit states over the terminal).
    var thread: CcxThread?
    /// Shown when the target cannot have a terminal (unmanaged thread).
    var unavailableReason: String?

    @State private var link: TerminalLink = .attaching
    /// The user closed the notice of the last ending; typing into the terminal, or a new ending, brings it back.
    @State private var noticeClosed = false
    @State private var bridge = TerminalBridge()
    @State private var showSizeInfo = false

    var body: some View {
        Group {
            if let unavailableReason {
                unavailable(unavailableReason)
            } else if store.client.ptyRequest(target, cols: 80, rows: 24, role: .viewer) == nil {
                unavailable("The mock daemon has no terminal. Connect to a real \(Brand.name) daemon to see the Claude Code TUI.")
            } else {
                VStack(spacing: 0) {
                    sizeBar
                    ZStack(alignment: .top) {
                        TerminalHost(client: store.client, target: target, bridge: bridge) {
                            link = $0
                            noticeClosed = false
                        }
                        statusBanner
                    }
                }
            }
        }
        .background(CCXTerminal.background)
        .overlay(alignment: .bottom) {
            if let thread { ExitOverTerminal(thread: thread).padding(.bottom, CCXSpace.s12) }
        }
        // Below the terminal, not over its prompt.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let thread { StartClaudeBar(thread: thread) }
        }
        .onChange(of: store.wakes) { bridge.coordinator?.wake() }
        // The daemon is back (it restarted, or the phone found it again).
        .onChange(of: store.connectionEpoch) { bridge.coordinator?.wake() }
        // A restarted shell shows itself.
        .onChange(of: thread?.status == .exited) { _, exited in
            if !exited, case .ended = link { bridge.coordinator?.reconnect() }
        }
        .task(id: bridge.lostInput) {
            guard bridge.lostInput != nil else { return }
            noticeClosed = false
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { bridge.lostInput = nil }
        }
    }

    @ViewBuilder private var statusBanner: some View {
        switch link {
        case .ready:
            if bridge.lostInput != nil {
                notice("The connection dropped. What you typed last may not have arrived.") { bridge.lostInput = nil }
                    .accessibilityIdentifier("terminal.lostInput")
            }
        case .attaching:
            progress("Attaching…")
        case .reattaching:
            progress(bridge.lostInput == nil ? "Reconnecting…" : "Reconnecting… typing isn't sent")
        case .ended(let why):
            if !noticeClosed {
                notice(why, reconnect: { bridge.coordinator?.reconnect() }) { noticeClosed = true }
                    .accessibilityIdentifier("terminal.closed")
            }
        }
    }

    private func progress(_ text: String) -> some View {
        Label(text, systemImage: "apple.terminal")
            .font(CCXFont.meta)
            .foregroundStyle(Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s6)
            .glassEffect(.regular, in: .capsule)
            .padding(.top, CCXSpace.s8)
            .accessibilityIdentifier("terminal.connecting")
    }

    private func notice(_ text: String, reconnect: (() -> Void)? = nil, close: @escaping () -> Void) -> some View {
        HStack(spacing: CCXSpace.s8) {
            Image(systemName: "bolt.horizontal.circle")
            Text(text).lineLimit(3)
            if let reconnect {
                Button("Reconnect", action: reconnect)
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("terminal.reconnect")
            }
            CloseButton(identifier: "terminal.dismiss", action: close)
        }
        .font(CCXFont.meta)
        .foregroundStyle(Color.ccxTextSecondary)
        .padding(.horizontal, CCXSpace.s12)
        .padding(.vertical, CCXSpace.s8)
        .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.lg))
        .padding(CCXSpace.s8)
        .accessibilityElement(children: .contain)
    }

    /// A thin bar above the terminal (never over it): who sets the size; tap for the explanation and
    /// "Use This iPhone's Size".
    @ViewBuilder private var sizeBar: some View {
        if target.sizeControlId != nil, link == .ready || link == .reattaching, bridge.info.role != nil {
            Button { showSizeInfo = true } label: {
                HStack(spacing: CCXSpace.s6) {
                    Image(systemName: bridge.info.role == .primary ? "iphone" : "laptopcomputer")
                    Text(bridge.info.label)
                        .monospacedDigit()
                    Spacer(minLength: CCXSpace.s8)
                    if bridge.info.role == .viewer {
                        Text("Pinch to zoom")
                            .foregroundStyle(Color.ccxTextTertiary)
                    }
                    Image(systemName: "info.circle")
                }
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.horizontal, CCXSpace.s12)
                .frame(minHeight: 32)
                .background(Color.ccxSurfacePanel)
                // A finger gets the usual height, over the terminal's first rows.
                .contentShape(.rect.inset(by: -6))
            }
            .buttonStyle(.plain)
            .zIndex(1)
            .overlay(alignment: .bottom) { Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline) }
            .accessibilityIdentifier("terminal.size")
            .accessibilityLabel(bridge.info.label)
            .accessibilityValue(bridge.info.role?.rawValue ?? "")
            .popover(isPresented: $showSizeInfo) {
                SizeControlInfo(bridge: bridge) { showSizeInfo = false }
                    .presentationCompactAdaptation(.popover)
            }
        }
    }

    private func unavailable(_ text: String) -> some View {
        ContentUnavailableView {
            Label("No terminal", systemImage: "apple.terminal")
        } description: {
            Text(text)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.ccxSurfaceBase)
    }
}

/// "Size: Mac 119×35": why the phone shows the Mac's size, and the explicit hand-over.
private struct SizeControlInfo: View {
    let bridge: TerminalBridge
    let close: () -> Void
    @State private var working = false
    @State private var failed = false

    var body: some View {
        // Nobody to give the size back to.
        let alone = bridge.info.role == .primary && bridge.previousController == nil
        VStack(alignment: .leading, spacing: CCXSpace.s12) {
            Text(bridge.info.role == .primary ? "This iPhone sets the size" : "Showing your Mac's size")
                .font(CCXFont.bodyStrong)
                .foregroundStyle(Color.ccxTextPrimary)
            Text(alone ? "The terminal is sized for this iPhone. No other screen is showing it." : bridge.info.role == .primary
                 ? "The terminal is sized for this iPhone, on the Mac too. Give the size back so the Mac's window fills its tab again."
                 : "This iPhone only watches, so it never squeezes the terminal on your Mac. Pinch to zoom, drag to pan. Using this iPhone's size makes the window phone-sized everywhere, also on the Mac, until you give it back.")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            if failed {
                Text("Couldn't change the size. Try again.")
                    .font(CCXFont.row)
                    .foregroundStyle(CCXStatus.failed.fg)
                    .accessibilityIdentifier("terminal.sizeFailed")
            }
            if !alone {
                Button {
                    working = true
                    failed = false
                    Task {
                        let done = bridge.info.role == .primary ? await bridge.giveBack() : await bridge.takeSize()
                        working = false
                        if done { close() } else { failed = true }
                    }
                } label: {
                    BusyLabel(bridge.info.role == .primary ? "Give the Size Back" : "Use This iPhone's Size",
                              symbol: bridge.info.role == .primary ? "laptopcomputer" : "iphone", busy: working)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .disabled(working)
                .accessibilityIdentifier("terminal.takeSize")
            }
        }
        .padding(CCXSpace.s16)
        .frame(width: 320)
    }
}

/// A shell at its prompt: start Claude in it.
private struct StartClaudeBar: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @State private var working = false

    var body: some View {
        if ExitState.of(thread) == nil, thread.kind == .terminal, thread.claudeRunning != true, ShellState.atPrompt(thread) {
            Button {
                working = true
                Task {
                    await store.typeIntoTerminal(thread.id, command: "claude")
                    working = false
                }
            } label: {
                BusyLabel("Start Claude", symbol: "sparkle", busy: working).font(CCXFont.bodyStrong)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(working || store.isOffline)
            .padding(.horizontal, CCXSpace.s16)
            .padding(.vertical, CCXSpace.s8)
            .background(CCXTerminal.background)
            .accessibilityIdentifier("terminal.startClaude")
        }
    }
}

/// The way back after something ended (QA P1 #3, Q6), over the terminal.
private struct ExitOverTerminal: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @State private var working = false

    var body: some View {
        // Closed for this exit: the terminal under it is all there is to see.
        if let exit = ExitState.of(thread), thread.claudeRunning != true, !store.isExitClosed(thread) {
            card(title: exit.title, message: exit.message, button: exit.buttonTitle, symbol: exit.symbol) {
                await store.perform(exit, on: thread.id)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("terminal.exit")
        }
    }

    private func card(title: String, message: String, button: String, symbol: String,
                      action: @escaping () async -> Void) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            HStack {
                Text(title).font(CCXFont.bodyStrong).foregroundStyle(Color.ccxTextPrimary)
                Spacer(minLength: CCXSpace.s8)
                CloseButton(identifier: "exit.dismiss") { store.closeExit(thread) }
            }
            Text(message).font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                working = true
                Task {
                    await action()
                    working = false
                }
            } label: {
                Label(button, systemImage: symbol).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(working || store.isOffline)
            .accessibilityIdentifier("exit.action")
        }
        .padding(CCXSpace.s16)
        .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .padding(.horizontal, CCXSpace.s12)
    }
}

/// What the terminal view tells SwiftUI (role, who controls the size) and the size actions it offers.
@MainActor
@Observable
final class TerminalBridge {
    struct Info: Equatable {
        var role: PtyRole?
        var clientId: String?
        var controller: TerminalClient?
        var label: String { TerminalSizing.label(controller: controller, myClientId: clientId, myRole: role) }
    }

    var info = Info()
    /// When typing last went to a connection that was gone.
    var lostInput: Date?
    /// The controller before this iPhone took the size (to give it back).
    var previousController: String?
    @ObservationIgnored weak var coordinator: TerminalHostCoordinator?

    func takeSize() async -> Bool {
        let before = previousController
        if info.controller?.clientID != info.clientId { previousController = info.controller?.clientID }
        if await coordinator?.giveSizeControl(to: info.clientId) == true { return true }
        previousController = before
        return false
    }

    func giveBack() async -> Bool {
        guard await coordinator?.giveSizeControl(to: previousController) == true else { return false }
        previousController = nil
        return true
    }
}

/// SwiftTerm `TerminalView` (in a zooming scroll view) ⇄ `PtyConnection`. Connects once the view has a real size.
private struct TerminalHost: UIViewRepresentable {
    let client: any DaemonClient
    let target: PtyTarget
    let bridge: TerminalBridge
    let onLink: (TerminalLink) -> Void

    func makeCoordinator() -> TerminalHostCoordinator {
        let c = TerminalHostCoordinator(client: client, target: target, bridge: bridge, onLink: onLink)
        bridge.coordinator = c
        return c
    }

    func makeUIView(context: Context) -> TerminalZoomView {
        let view = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 600),
                                     font: UIFont.monospacedSystemFont(ofSize: 10, weight: .regular))
        view.terminalDelegate = context.coordinator
        view.nativeBackgroundColor = UIColor(CCXTerminal.background)
        view.nativeForegroundColor = UIColor(CCXTerminal.foreground)
        view.caretColor = UIColor(CCXTerminal.cursor)
        view.installColors(CCXTerminal.ansiHex.map { hex in
            // 16-bit channels: 0xAB → 0xABAB.
            SwiftTerm.Color(red: UInt16((hex >> 16) & 0xff) * 257, green: UInt16((hex >> 8) & 0xff) * 257,
                            blue: UInt16(hex & 0xff) * 257)
        })
        view.keyboardAppearance = .dark
        // Steady cursor: a blinking caret is a never-ending animation (battery, and UI tests never see the app idle).
        view.getTerminal().setCursorStyle(.steadyBlock)
        view.accessibilityIdentifier = "terminal.view"
        let zoom = TerminalZoomView(terminal: view)
        zoom.backgroundColor = UIColor(CCXTerminal.background)
        zoom.onFirstLayout = { [weak coordinator = context.coordinator] in coordinator?.connect() }
        context.coordinator.zoom = zoom
        context.coordinator.view = view
        return zoom
    }

    func updateUIView(_ view: TerminalZoomView, context: Context) {}

    static func dismantleUIView(_ view: TerminalZoomView, coordinator: TerminalHostCoordinator) {
        coordinator.disconnect()
    }
}

@MainActor
final class TerminalHostCoordinator: NSObject, TerminalViewDelegate {
    private let client: any DaemonClient
    private let target: PtyTarget
    private let bridge: TerminalBridge
    private let onLink: (TerminalLink) -> Void
    weak var view: TerminalView?
    weak var zoom: TerminalZoomView?
    private var connection: PtyConnection?
    private var screenUsed = false
    private var screenDump: Task<Void, Never>?
    private var sizePoll: Task<Void, Never>?
    private(set) var link: TerminalLink = .attaching {
        didSet { if link != oldValue { onLink(link) } }
    }
    private var reattach = TerminalReattach()
    private var nextTry: Task<Void, Never>?
    /// Turns a loss that lasts into "Reconnecting…".
    private var quiet: Task<Void, Never>?
    /// The last ending was a lost connection: coming back to the app tries again.
    private var canReattach = false
    private var startedAt = ContinuousClock.now

    /// How often a viewer asks who controls the size (the Mac's window can be resized any time).
    static let sizePollInterval: Duration = .seconds(3)

    init(client: any DaemonClient, target: PtyTarget, bridge: TerminalBridge, onLink: @escaping (TerminalLink) -> Void) {
        self.client = client
        self.target = target
        self.bridge = bridge
        self.onLink = onLink
    }

    /// Threads and child terminals attach as viewers (the daemon makes a phone-only one primary by itself); a lane
    /// shell is opened from the phone.
    private var role: PtyRole {
        if case .lane = target { return .primary }
        return .viewer
    }

    func connect() {
        guard connection == nil, let view else { return }
        nextTry?.cancel()
        nextTry = nil
        let terminal = view.getTerminal()
        guard let request = client.ptyRequest(target, cols: terminal.cols, rows: terminal.rows, role: role) else { return }
        let connection = PtyConnection(request: request)
        // The screen of the connection before stays up until this one draws; then it starts from a clean terminal.
        var clear = screenUsed
        connection.onOutput = { [weak self] bytes in
            guard let self, let view = self.view else { return }
            if clear {
                clear = false
                view.feed(text: "\u{1b}c")
            }
            self.screenUsed = true
            view.feed(byteArray: bytes)
            self.scheduleScreenDump()
        }
        connection.onState = { [weak self, weak connection] state in
            guard let self, let connection, connection === self.connection else { return }
            self.changed(state, of: connection)
        }
        connection.onRole = { [weak self] role, clientId in self?.roleChanged(role, clientId: clientId) }
        self.connection = connection
        startedAt = .now
        Task { [weak self, client, target] in
            // A lane shell window is created on demand; a thread window already exists.
            if case .lane(let id) = target { try? await client.openLaneShell(laneId: id) }
            if self?.connection === connection { connection.start() }
        }
    }

    func disconnect() {
        screenDump?.cancel()
        nextTry?.cancel()
        quiet?.cancel()
        drop()
    }

    private func drop() {
        sizePoll?.cancel()
        let old = connection
        connection = nil
        old?.close()
    }

    // MARK: Staying connected

    private func changed(_ state: PtyConnection.State, of connection: PtyConnection) {
        switch state {
        case .connecting:
            break
        case .ready:
            quiet?.cancel()
            quiet = nil
            reattach.attached()
            link = .ready
        case .closed(let why), .failed(let why):
            if connection.hasUnansweredInput { bridge.lostInput = .now }
            canReattach = connection.canReattach
            drop()
            guard canReattach, let delay = reattach.lost() else {
                quiet?.cancel()
                quiet = nil
                link = .ended(why)
                return
            }
            nextTry = Task { [weak self] in
                try? await Task.sleep(for: delay)
                if !Task.isCancelled { self?.connect() }
            }
            guard link == .ready, quiet == nil else { return }
            quiet = Task { [weak self] in
                try? await Task.sleep(for: TerminalReattach.quiet)
                if !Task.isCancelled { self?.link = .reattaching }
            }
        }
    }

    /// The user asks to attach again.
    func reconnect() {
        reattach.startOver()
        drop()
        link = .reattaching
        connect()
    }

    /// The app is back on screen, on another network, or found the daemon again: find out now whether this terminal
    /// still works. One that ended for good stays as it is.
    func wake() {
        if let connection {
            if connection.state == .ready {
                connection.checkAlive(timeout: .seconds(3))
            } else if .now - startedAt > .seconds(1) {
                // An attach begun on the old network can hang.
                drop()
                connect()
            }
        } else if canReattach {
            reattach.startOver()
            if case .ended = link { link = .reattaching }
            connect()
        }
    }

    /// Keys pressed while nothing is connected go nowhere: say so, and try again at once.
    private func inputLost(_ data: ArraySlice<UInt8>) {
        guard PtyConnection.isTyped(data) else { return }
        bridge.lostInput = .now
        if canReattach { wake() }
    }

    // MARK: Size control

    private func roleChanged(_ role: PtyRole, clientId: String?) {
        bridge.info.role = role
        bridge.info.clientId = clientId
        sizePoll?.cancel()
        switch role {
        case .primary:
            // This terminal sets the window size: fill the phone.
            zoom?.setGrid(nil)
            if let terminal = view?.getTerminal() { connection?.resize(cols: terminal.cols, rows: terminal.rows) }
            Task { await refreshSize() }
        case .viewer:
            sizePoll = Task { [weak self] in
                while !Task.isCancelled {
                    await self?.refreshSize()
                    try? await Task.sleep(for: Self.sizePollInterval)
                }
            }
        }
    }

    /// Render at the controller's grid (a viewer) and size the tmux client to match, so tmux draws the whole window.
    func refreshSize() async {
        guard let id = target.sizeControlId, let answer = try? await client.sizeControl(threadId: id) else { return }
        apply(answer)
    }

    private func apply(_ answer: SizeControlResponse) {
        bridge.info.controller = answer.controller
        guard bridge.info.role == .viewer else { return }
        if let c = answer.controller, c.clientID != bridge.info.clientId {
            zoom?.setGrid(TerminalSizing.Grid(cols: c.cols, rows: c.rows))
        }
    }

    func giveSizeControl(to clientId: String?) async -> Bool {
        guard let id = target.sizeControlId, let clientId,
              let answer = try? await client.giveSizeControl(threadId: id, clientId: clientId) else { return false }
        bridge.info.controller = answer.controller
        // The `role` frame follows and switches the layout.
        return true
    }

    /// The visible screen as the view's accessibility value (VoiceOver, and how UI tests read the TUI).
    private func scheduleScreenDump() {
        guard screenDump == nil else { return }
        screenDump = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard let self, let view = self.view else { return }
            let terminal = view.getTerminal()
            view.accessibilityValue = (0..<terminal.rows)
                .compactMap { terminal.getLine(row: $0)?.translateToString(trimRight: true) }
                .joined(separator: "\n")
            self.screenDump = nil
        }
    }

    // MARK: TerminalViewDelegate

    nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
        MainActor.assumeIsolated {
            if let connection { connection.send(data) } else { inputLost(data) }
        }
    }

    nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        // A viewer's resize sizes only its own tmux client (ignore-size): the window stays the Mac's.
        MainActor.assumeIsolated { connection?.resize(cols: newCols, rows: newRows) }
    }

    nonisolated func setTerminalTitle(source: TerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    nonisolated func scrolled(source: TerminalView, position: Double) {}
    nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        guard let url = URL(string: link), ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return }
        MainActor.assumeIsolated { UIApplication.shared.open(url) }
    }
    nonisolated func bell(source: TerminalView) {}
    nonisolated func clipboardCopy(source: TerminalView, content: Data) {
        guard let text = String(data: content, encoding: .utf8) else { return }
        MainActor.assumeIsolated { UIPasteboard.general.string = text }
    }
    nonisolated func clipboardRead(source: TerminalView) -> Data? { nil }
    nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
    nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}

/// Hosts the terminal. With a grid (viewer of the Mac's window) the terminal gets exactly that many columns × rows
/// and this scroll view fits it to the width, pinch to zoom, drag to pan; without one it fills the view (the phone
/// sets the size).
final class TerminalZoomView: UIScrollView, UIScrollViewDelegate {
    let terminal: SizedTerminalView
    private(set) var grid: TerminalSizing.Grid?
    var onFirstLayout: (() -> Void)?
    private var laidOutFor: (CGSize, TerminalSizing.Grid?)?
    private var userZoomed = false

    init(terminal: SizedTerminalView) {
        self.terminal = terminal
        super.init(frame: terminal.frame)
        addSubview(terminal)
        delegate = self
        bouncesZoom = true
        showsVerticalScrollIndicator = true
        showsHorizontalScrollIndicator = true
        indicatorStyle = .white
        contentInsetAdjustmentBehavior = .never
        accessibilityIdentifier = "terminal.zoom"
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func setGrid(_ new: TerminalSizing.Grid?) {
        guard new != grid else { return }
        grid = new
        userZoomed = false
        laidOutFor = nil
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 50, bounds.height > 50 else { return }
        if laidOutFor == nil || laidOutFor!.0 != bounds.size || laidOutFor!.1 != grid {
            laidOutFor = (bounds.size, grid)
            relayout()
            if let callback = onFirstLayout {
                onFirstLayout = nil
                // Let SwiftTerm apply the new size first.
                DispatchQueue.main.async { callback() }
            }
        }
        center()
    }

    private func relayout() {
        let wasZoom = zoomScale
        zoomScale = 1
        if let grid {
            let content = TerminalSizing.contentSize(grid, cell: TerminalSizing.cellSize(font: terminal.font))
            terminal.frame = CGRect(origin: .zero, size: content)
            contentSize = content
            terminal.isScrollEnabled = false
            let z = TerminalSizing.zoom(content: content, viewport: bounds.size)
            minimumZoomScale = z.minimum
            maximumZoomScale = z.maximum
            zoomScale = userZoomed ? min(max(wasZoom, z.minimum), z.maximum) : z.initial
            accessibilityValue = "\(grid.cols)x\(grid.rows) zoom \(String(format: "%.2f", zoomScale))"
        } else {
            minimumZoomScale = 1
            maximumZoomScale = 1
            terminal.frame = CGRect(origin: .zero, size: bounds.size)
            contentSize = bounds.size
            terminal.isScrollEnabled = true
            accessibilityValue = "fill"
        }
        updateRenderScale()
    }

    /// Keep a grid narrower than the view centred horizontally (top-aligned, like a terminal).
    private func center() {
        let dx = max(0, (bounds.width - terminal.frame.width) / 2)
        if abs(contentInset.left - dx) > 0.5 { contentInset = UIEdgeInsets(top: 0, left: dx, bottom: 0, right: 0) }
    }

    private func updateRenderScale() {
        let screen = window?.windowScene?.screen.scale ?? traitCollection.displayScale
        let scale = TerminalSizing.contentScale(zoom: zoomScale, screenScale: max(screen, 1))
        if abs(terminal.contentScaleFactor - scale) > 0.01 {
            terminal.contentScaleFactor = scale
            terminal.setNeedsDisplay()
        }
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { grid == nil ? nil : terminal }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        userZoomed = true
        center()
    }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        updateRenderScale()
        if let grid { accessibilityValue = "\(grid.cols)x\(grid.rows) zoom \(String(format: "%.2f", scale))" }
    }
}

/// Keeps the cursor steady when the program asks for a blinking one (DECSCUSR).
final class SizedTerminalView: TerminalView {
    override func cursorStyleChanged(source: Terminal, newStyle: CursorStyle) {
        let steady: CursorStyle = switch newStyle {
        case .blinkBlock, .steadyBlock: .steadyBlock
        case .blinkUnderline, .steadyUnderline: .steadyUnderline
        case .blinkBar, .steadyBar: .steadyBar
        }
        super.cursorStyleChanged(source: source, newStyle: steady)
    }
}
