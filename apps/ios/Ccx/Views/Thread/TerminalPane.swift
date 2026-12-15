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

    @State private var state: PtyConnection.State = .connecting
    @State private var generation = 0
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
                        TerminalHost(client: store.client, target: target, generation: generation, bridge: bridge) { state = $0 }
                            .id(generation)
                        statusBanner
                    }
                }
            }
        }
        .background(CCXTerminal.background)
        .overlay(alignment: .bottom) {
            if let thread { ShellActions(thread: thread).padding(.bottom, CCXSpace.s12) }
        }
    }

    @ViewBuilder private var statusBanner: some View {
        switch state {
        case .ready:
            EmptyView()
        case .connecting:
            Label("Attaching…", systemImage: "apple.terminal")
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.horizontal, CCXSpace.s12)
                .padding(.vertical, CCXSpace.s6)
                .glassEffect(.regular, in: .capsule)
                .padding(.top, CCXSpace.s8)
                .accessibilityIdentifier("terminal.connecting")
        case .closed(let why), .failed(let why):
            HStack(spacing: CCXSpace.s8) {
                Image(systemName: "bolt.horizontal.circle")
                Text(why).lineLimit(2)
                Button("Reconnect") { state = .connecting; generation += 1 }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("terminal.reconnect")
            }
            .font(CCXFont.meta)
            .foregroundStyle(Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s8)
            .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.lg))
            .padding(CCXSpace.s8)
            .accessibilityIdentifier("terminal.closed")
        }
    }

    /// A thin bar above the terminal (never over it): who sets the size; tap for the explanation and
    /// "Use This iPhone's Size".
    @ViewBuilder private var sizeBar: some View {
        if target.sizeControlId != nil, state == .ready, bridge.info.role != nil {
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
                .padding(.vertical, CCXSpace.s6)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .background(Color.ccxSurfacePanel)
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

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s12) {
            Text(bridge.info.role == .primary ? "This iPhone sets the size" : "Showing your Mac's size")
                .font(CCXFont.bodyStrong)
                .foregroundStyle(Color.ccxTextPrimary)
            Text(bridge.info.role == .primary
                 ? "The terminal is sized for this iPhone, on the Mac too. Give the size back so the Mac's window fills its tab again."
                 : "This iPhone only watches, so it never squeezes the terminal on your Mac. Pinch to zoom, drag to pan. Using this iPhone's size makes the window phone-sized everywhere, also on the Mac, until you give it back.")
                .font(CCXFont.row)
                .foregroundStyle(Color.ccxTextSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                working = true
                Task {
                    if bridge.info.role == .primary { await bridge.giveBack() } else { await bridge.takeSize() }
                    working = false
                    close()
                }
            } label: {
                Label(bridge.info.role == .primary ? "Give the Size Back" : "Use This iPhone's Size",
                      systemImage: bridge.info.role == .primary ? "laptopcomputer" : "iphone")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .disabled(working || (bridge.info.role == .primary && bridge.previousController == nil))
            .accessibilityIdentifier("terminal.takeSize")
        }
        .padding(CCXSpace.s16)
        .frame(width: 320)
    }
}

/// Start Claude in a shell, or the way back after something ended (QA P1 #3, Q6), over the terminal.
private struct ShellActions: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @State private var working = false

    var body: some View {
        if let exit = ExitState.of(thread), thread.claudeRunning != true {
            card(title: exit.title, message: exit.message, button: exit.buttonTitle, symbol: exit.symbol) {
                await store.perform(exit, on: thread.id)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("terminal.exit")
        } else if thread.kind == .terminal, thread.claudeRunning != true, ShellState.atPrompt(thread) {
            Button {
                working = true
                Task {
                    await store.typeIntoTerminal(thread.id, command: "claude")
                    working = false
                }
            } label: {
                HStack(spacing: CCXSpace.s8) {
                    if working { ProgressView().controlSize(.small) } else { Image(systemName: "sparkle") }
                    Text("Start Claude").font(CCXFont.bodyStrong)
                }
                .padding(.horizontal, CCXSpace.s8)
            }
            .buttonStyle(.glassProminent)
            .controlSize(.large)
            .disabled(working || store.isOffline)
            .accessibilityIdentifier("terminal.startClaude")
        }
    }

    private func card(title: String, message: String, button: String, symbol: String,
                      action: @escaping () async -> Void) -> some View {
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            Text(title).font(CCXFont.bodyStrong).foregroundStyle(Color.ccxTextPrimary)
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

/// Whether a terminal tab sits at its shell prompt: the daemon titles it "zsh — folder" there, and after the
/// foreground job otherwise ("npm run dev"). A user's own title can't tell, so it counts as at the prompt.
enum ShellState {
    static func atPrompt(_ t: CcxThread) -> Bool {
        guard t.kind == .terminal, t.status != .exited else { return false }
        return t.titleSource != .job || t.title.contains(" — ")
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
    /// The controller before this iPhone took the size (to give it back).
    var previousController: String?
    @ObservationIgnored weak var coordinator: TerminalHostCoordinator?

    func takeSize() async {
        previousController = info.controller?.clientID == info.clientId ? previousController : info.controller?.clientID
        await coordinator?.giveSizeControl(to: info.clientId)
    }

    func giveBack() async {
        guard let previous = previousController else { return }
        await coordinator?.giveSizeControl(to: previous)
        previousController = nil
    }
}

/// SwiftTerm `TerminalView` (in a zooming scroll view) ⇄ `PtyConnection`. Connects once the view has a real size.
private struct TerminalHost: UIViewRepresentable {
    let client: any DaemonClient
    let target: PtyTarget
    let generation: Int
    let bridge: TerminalBridge
    let onState: (PtyConnection.State) -> Void

    func makeCoordinator() -> TerminalHostCoordinator {
        let c = TerminalHostCoordinator(client: client, target: target, bridge: bridge, onState: onState)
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
    private let onState: (PtyConnection.State) -> Void
    weak var view: TerminalView?
    weak var zoom: TerminalZoomView?
    private var connection: PtyConnection?
    private var screenDump: Task<Void, Never>?
    private var sizePoll: Task<Void, Never>?

    /// How often a viewer asks who controls the size (the Mac's window can be resized any time).
    static let sizePollInterval: Duration = .seconds(3)

    init(client: any DaemonClient, target: PtyTarget, bridge: TerminalBridge, onState: @escaping (PtyConnection.State) -> Void) {
        self.client = client
        self.target = target
        self.bridge = bridge
        self.onState = onState
    }

    /// Threads and child terminals attach as viewers (the daemon makes a phone-only one primary by itself); a lane
    /// shell is opened from the phone.
    private var role: PtyRole {
        if case .lane = target { return .primary }
        return .viewer
    }

    func connect() {
        guard connection == nil, let view else { return }
        let terminal = view.getTerminal()
        guard let request = client.ptyRequest(target, cols: terminal.cols, rows: terminal.rows, role: role) else { return }
        let connection = PtyConnection(request: request)
        connection.onOutput = { [weak self] bytes in
            guard let self, let view = self.view else { return }
            view.feed(byteArray: bytes)
            self.scheduleScreenDump()
        }
        connection.onState = { [weak self] state in
            self?.onState(state)
            if case .ready = state {} else { self?.sizePoll?.cancel() }
        }
        connection.onRole = { [weak self] role, clientId in self?.roleChanged(role, clientId: clientId) }
        self.connection = connection
        Task { [client, target] in
            // A lane shell window is created on demand; a thread window already exists.
            if case .lane(let id) = target { try? await client.openLaneShell(laneId: id) }
            connection.start()
        }
    }

    func disconnect() {
        screenDump?.cancel()
        sizePoll?.cancel()
        connection?.close()
        connection = nil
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

    func giveSizeControl(to clientId: String?) async {
        guard let id = target.sizeControlId, let clientId else { return }
        do {
            let answer = try await client.giveSizeControl(threadId: id, clientId: clientId)
            bridge.info.controller = answer.controller
            // The `role` frame follows and switches the layout.
        } catch {
            bridge.info.controller = bridge.info.controller
        }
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
        MainActor.assumeIsolated { connection?.send(data) }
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
