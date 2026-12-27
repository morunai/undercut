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
    @Environment(\.scenePhase) private var scenePhase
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
    @State private var fitting = false

    private var hasTerminal: Bool { store.client.ptyRequest(target, cols: 80, rows: 24, role: .viewer) != nil }
    /// Without a terminal to look at (the mock), the shell counts as empty.
    private var untouched: Bool { !hasTerminal || bridge.screenEmpty && !bridge.typed }

    /// Its program ended: attaching again would start it, which is for the user to ask (`ExitOverTerminal`).
    private static func ended(_ target: PtyTarget, in store: AppStore) -> Bool {
        switch target {
        case .thread(let id): store.state.thread(id).flatMap(ExitState.of)?.action == .reopen
        case .terminal(let id): store.state.terminals.first { $0.id == id }?.exited == true
        case .lane: false
        }
    }

    var body: some View {
        Group {
            if let unavailableReason {
                unavailable(unavailableReason)
            } else if !hasTerminal {
                unavailable("The mock daemon has no terminal. Connect to a real \(Brand.name) daemon to see the Claude Code TUI.")
            } else {
                VStack(spacing: 0) {
                    sizeBar
                    ZStack(alignment: .top) {
                        TerminalHost(client: store.client, target: target, bridge: bridge,
                                     mayReattach: { [store, target] in !Self.ended(target, in: store) }) {
                            link = $0
                            noticeClosed = false
                        }
                        statusBanner
                    }
                    .overlay(alignment: .bottomTrailing) { jumpToLive }
                }
            }
        }
        .background(CCXTerminal.background)
        .overlay(alignment: .bottom) {
            if let thread {
                VStack(spacing: 0) {
                    ExitOverTerminal(thread: thread).padding(.bottom, CCXSpace.s12)
                    // Over the empty rows: the terminal keeps its size when it goes.
                    StartClaudeBar(thread: thread, untouched: untouched)
                }
                .animation(.easeOut(duration: 0.18), value: untouched)
            }
        }
        .onChange(of: store.wakes) { bridge.coordinator?.wake() }
        // The Mac gets its size back when the app goes, not once the daemon finds the socket dead.
        .onChange(of: scenePhase) { _, phase in if phase == .background { bridge.coordinator?.suspend() } }
        // The daemon is back (it restarted, or the phone found it again).
        .onChange(of: store.connectionEpoch) { bridge.coordinator?.wake() }
        // A restarted shell shows itself.
        .onChange(of: Self.ended(target, in: store)) { _, ended in
            if !ended, case .ended = link { bridge.coordinator?.reconnect() }
        }
        .task(id: bridge.lostInput) {
            guard bridge.lostInput != nil else { return }
            noticeClosed = false
            try? await Task.sleep(for: .seconds(8))
            if !Task.isCancelled { bridge.lostInput = nil }
        }
    }

    /// Scrolled back in tmux's history, maybe on the Mac: back to what runs now, for every screen of the thread.
    @ViewBuilder private var jumpToLive: some View {
        if bridge.inHistory, case .thread(let id) = target {
            Button("Jump to Live", systemImage: "arrow.down.to.line") {
                Task { try? await store.client.scrollToLive(threadId: id) }
            }
            .buttonStyle(.plain)
            .font(CCXFont.meta.weight(.medium))
            .foregroundStyle(Color.ccxTextPrimary)
            .padding(.horizontal, CCXSpace.s12)
            .frame(minHeight: Metrics.minTap)
            .glassEffect(.regular.interactive(), in: .capsule)
            .padding(CCXSpace.s12)
            .disabled(store.isOffline)
            .accessibilityIdentifier("terminal.jumpToLive")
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
            if bridge.showsLastScreen {
                AfterAWhile { progress("Attaching…") }
            } else {
                progress("Attaching…")
            }
        case .reattaching:
            progress(bridge.lostInput == nil ? "Reconnecting…" : "Reconnecting… typing isn't sent")
        case .ended(let why):
            // An ended thread has its own card, with the way to go on.
            if !noticeClosed, thread == nil || !Self.ended(target, in: store) {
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
                    .buttonStyle(.primaryAction)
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
            HStack(spacing: CCXSpace.s8) {
                Button { showSizeInfo = true } label: {
                    HStack(spacing: CCXSpace.s6) {
                        Image(systemName: bridge.info.role == .primary ? "iphone" : "laptopcomputer")
                        Text(bridge.info.label).monospacedDigit()
                        Image(systemName: "info.circle")
                        Spacer(minLength: 0)
                    }
                    .contentShape(.rect)
                }
                .accessibilityIdentifier("terminal.size")
                .accessibilityLabel(bridge.info.label)
                .accessibilityValue(bridge.info.role?.rawValue ?? "")
                .popover(isPresented: $showSizeInfo) {
                    SizeControlInfo(bridge: bridge) { showSizeInfo = false }
                        .presentationCompactAdaptation(.popover)
                }
                if bridge.info.role == .viewer {
                    Button {
                        fitting = true
                        Task {
                            if !(await bridge.choose(phoneSize: true)) {
                                store.lastError = AppError(message: "Couldn't change the size. Try again.")
                            }
                            fitting = false
                        }
                    } label: {
                        Text("Fit iPhone")
                            .opacity(fitting ? 0 : 1)
                            .overlay { if fitting { ProgressView().controlSize(.mini) } }
                            // A full-size target in the slim bar.
                            .frame(minHeight: Metrics.minTap)
                            .contentShape(.rect)
                            .padding(.vertical, (32 - Metrics.minTap) / 2)
                    }
                    .fontWeight(.semibold)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .disabled(fitting)
                    .accessibilityIdentifier("terminal.fit")
                }
            }
            .font(CCXFont.meta)
            .foregroundStyle(Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s12)
            .frame(minHeight: 32)
            .background(Color.ccxSurfacePanel)
            .buttonStyle(.plain)
            .zIndex(1)
            .overlay(alignment: .bottom) { Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline) }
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
                 ? "The terminal fits this iPhone, so it is narrow on the Mac too. The Mac gets its size back when you leave or when someone types there. Terminals open like this until you give the size back here."
                 : "Pinch to zoom, drag to scroll; zoomed in, drag to pan. With this iPhone's size the terminal fits the screen, and is narrow on the Mac too until you leave or someone types there.")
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
                        let done = await bridge.choose(phoneSize: bridge.info.role != .primary)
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
        // Another screen may have come or gone since.
        .task { await bridge.coordinator?.refreshSize() }
    }
}

/// A shell at its prompt: start Claude in it.
private struct StartClaudeBar: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    /// An empty shell nobody typed in: only there "Start Claude" is offered, as on the Mac.
    let untouched: Bool
    @State private var working = false

    var body: some View {
        if untouched || working, ExitState.of(thread) == nil, thread.kind == .terminal, thread.claudeRunning != true, ShellState.atPrompt(thread) {
            Button {
                working = true
                Task {
                    await store.typeIntoTerminal(thread.id, command: "claude")
                    working = false
                }
            } label: {
                BusyLabel("Start Claude", symbol: "sparkle", busy: working).font(CCXFont.bodyStrong)
            }
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(working || store.isOffline)
            .padding(.horizontal, CCXSpace.s16)
            .padding(.vertical, CCXSpace.s8)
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
        if let handoff = store.failedHandoffToShow(thread) {
            HandoffFailedCard(thread: thread, handoff: handoff).padding(.horizontal, CCXSpace.s12)
        // Closed for this exit: the terminal under it is all there is to see.
        } else if let exit = ExitState.of(thread), thread.claudeRunning != true, !store.isExitClosed(thread) {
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
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(working || store.isOffline)
            .accessibilityIdentifier("exit.action")
        }
        .padding(CCXSpace.s16)
        .background(Color.ccxSurfaceRaised, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: CCXRadius.xl, style: .continuous).strokeBorder(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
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
    /// The screen shows little more than a prompt; false until it was looked at.
    var screenEmpty = false
    /// Someone typed here on this iPhone.
    var typed = false
    /// tmux shows its history, here or on another screen of the thread.
    var inHistory = false

    /// tmux's copy mode draws its place (`[9/1980]`) at the right of the top row.
    nonisolated static func showsHistory(topRow: String?) -> Bool {
        guard let match = topRow?.firstMatch(of: /\[(\d+)\/\d+\]$/) else { return false }
        return (Int(match.1) ?? 0) > 0
    }
    /// What shows is from the last time this terminal was open, until the Mac sends its screen.
    var showsLastScreen = false
    /// When typing last went to a connection that was gone.
    var lostInput: Date?
    /// The controller before this iPhone took the size (to give it back).
    var previousController: String?
    @ObservationIgnored weak var coordinator: TerminalHostCoordinator?

    /// Whether terminals open at this iPhone's size; what the size button last chose.
    static var fitsPhone: Bool {
        get { UserDefaults.standard.object(forKey: "ccx.terminal.fitsPhone") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "ccx.terminal.fitsPhone") }
    }

    /// The ids this terminal had: the daemon still lists a dead connection for a while.
    @ObservationIgnored private var mine: Set<String> = []

    func attached(as clientId: String?) {
        info.clientId = clientId
        if let clientId { mine.insert(clientId) }
    }

    /// Who gets the size back: the one it was taken from, else a Mac, else any other screen. nil: there is none.
    func heir(in clients: [TerminalClient]) -> String? {
        let others = clients.filter { !mine.contains($0.clientID) }
        return (others.first { $0.clientID == previousController } ?? others.first { !$0.remote } ?? others.first)?.clientID
    }

    func takeSize() async -> Bool {
        let before = previousController
        if let holder = info.controller?.clientID, !mine.contains(holder) { previousController = holder }
        if await coordinator?.giveSizeControl(to: info.clientId) == true { return true }
        previousController = before
        return false
    }

    func giveBack() async -> Bool {
        guard let clients = await coordinator?.sizeClients() else { return false }
        if let heir = heir(in: clients) {
            guard await coordinator?.giveSizeControl(to: heir) == true else { return false }
        }
        previousController = nil
        return true
    }

    /// The size button's choice, kept for the terminals opened later.
    @discardableResult
    func choose(phoneSize: Bool) async -> Bool {
        guard phoneSize ? await takeSize() : await giveBack() else { return false }
        Self.fitsPhone = phoneSize
        return true
    }
}

/// SwiftTerm `TerminalView` (in a zooming scroll view) ⇄ `PtyConnection`. Connects once the view has a real size.
private struct TerminalHost: UIViewRepresentable {
    let client: any DaemonClient
    let target: PtyTarget
    let bridge: TerminalBridge
    let mayReattach: () -> Bool
    let onLink: (TerminalLink) -> Void

    func makeCoordinator() -> TerminalHostCoordinator {
        let c = TerminalHostCoordinator(client: client, target: target, bridge: bridge, onLink: onLink)
        c.mayReattach = mayReattach
        bridge.coordinator = c
        return c
    }

    func makeUIView(context: Context) -> TerminalZoomView {
        let kept = LastScreens.shared.take(target)
        let zoom = kept ?? newView()
        zoom.terminal.onTyped = { [bridge] in if !bridge.typed { bridge.typed = true } }
        context.coordinator.show(zoom, isKept: kept != nil)
        return zoom
    }

    private func newView() -> TerminalZoomView {
        let regular = UIFont.monospacedSystemFont(ofSize: 10.5, weight: .regular)
        let strong = UIFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold)
        func italic(_ font: UIFont) -> UIFont {
            font.fontDescriptor.withSymbolicTraits(font.fontDescriptor.symbolicTraits.union(.traitItalic))
                .map { UIFont(descriptor: $0, size: 0) } ?? font
        }
        let view = SizedTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), font: regular)
        view.setFonts(normal: regular, bold: strong, italic: italic(regular), boldItalic: italic(strong))
        view.nativeBackgroundColor = UIColor(CCXTerminal.background)
        view.nativeForegroundColor = UIColor(CCXTerminal.foreground)
        view.caretColor = UIColor(CCXTerminal.cursor)
        view.installColors(CCXTerminal.ansiHex.map { hex in
            // 16-bit channels: 0xAB → 0xABAB.
            SwiftTerm.Color(red: UInt16((hex >> 16) & 0xff) * 257, green: UInt16((hex >> 8) & 0xff) * 257,
                            blue: UInt16(hex & 0xff) * 257)
        })
        view.keyboardAppearance = .dark
        view.inputAccessoryView = TerminalKeyBar(terminal: view)
        // Steady cursor: a blinking caret is a never-ending animation (battery, and UI tests never see the app idle).
        view.getTerminal().setCursorStyle(.steadyBlock)
        view.accessibilityIdentifier = "terminal.view"
        let zoom = TerminalZoomView(terminal: view)
        zoom.backgroundColor = UIColor(CCXTerminal.background)
        return zoom
    }

    func updateUIView(_ view: TerminalZoomView, context: Context) {}

    static func dismantleUIView(_ view: TerminalZoomView, coordinator: TerminalHostCoordinator) {
        coordinator.disconnect()
        coordinator.keepScreen()
    }
}

/// The terminals left last, with what they showed: opening one again shows that at once, also when the Mac is far away.
@MainActor
final class LastScreens {
    static let shared = LastScreens()
    static let limit = 4
    /// The one left last at the end.
    private var kept: [(target: PtyTarget, view: TerminalZoomView)] = []

    init() {
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil,
                                               queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.kept.removeAll() }
        }
    }

    func keep(_ view: TerminalZoomView, for target: PtyTarget) {
        kept.removeAll { $0.target == target }
        kept.append((target, view))
        if kept.count > Self.limit { kept.removeFirst() }
    }

    func take(_ target: PtyTarget) -> TerminalZoomView? {
        guard let at = kept.firstIndex(where: { $0.target == target }) else { return nil }
        return kept.remove(at: at).view
    }
}

/// Shows its content only when it is still there after a moment.
private struct AfterAWhile<Content: View>: View {
    @ViewBuilder var content: Content
    @State private var shows = false

    var body: some View {
        ZStack { if shows { content } }
            .task {
                try? await Task.sleep(for: .seconds(2))
                if !Task.isCancelled { shows = true }
            }
    }
}

@MainActor
final class TerminalHostCoordinator: NSObject, TerminalViewDelegate {
    private let client: any DaemonClient
    private let target: PtyTarget
    private let bridge: TerminalBridge
    private let onLink: (TerminalLink) -> Void
    weak var view: SizedTerminalView?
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
    /// Asked before attaching again unasked.
    var mayReattach: () -> Bool = { true }
    /// The Mac took the size back while this terminal was open: it keeps it, also after a lost connection.
    private var reclaimed = false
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

    /// Takes the view: a new one, or one kept with the last screen of this terminal.
    func show(_ zoom: TerminalZoomView, isKept: Bool) {
        self.zoom = zoom
        view = zoom.terminal
        zoom.terminal.terminalDelegate = self
        zoom.startOver { [weak self] in self?.connect() }
        screenUsed = isKept
        bridge.showsLastScreen = isKept
        if isKept { scheduleScreenDump() }
    }

    /// This terminal was left: what it shows is there when it opens again.
    func keepScreen() {
        guard screenUsed, let zoom, zoom.terminal.terminalDelegate === self else { return }
        zoom.terminal.terminalDelegate = nil
        zoom.terminal.onTyped = nil
        zoom.removeFromSuperview()
        LastScreens.shared.keep(zoom, for: target)
    }

    func connect() {
        guard connection == nil, let view else { return }
        nextTry?.cancel()
        nextTry = nil
        let terminal = view.getTerminal()
        guard var request = client.ptyRequest(target, cols: terminal.cols, rows: terminal.rows, role: role) else { return }
        // An ended thread shows its last screen; only its Resume / Restart button starts it again.
        if case .thread = target, !mayReattach() { request = request.attachingOnly }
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
            if self.bridge.showsLastScreen { self.bridge.showsLastScreen = false }
            view.feed(byteArray: bytes)
            self.scheduleScreenDump()
        }
        connection.onState = { [weak self, weak connection] state in
            guard let self, let connection, connection === self.connection else { return }
            self.changed(state, of: connection)
        }
        connection.onRole = { [weak self] role, clientId in self?.roleChanged(role, clientId: clientId) }
        self.connection = connection
        bridge.info.role = nil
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

    /// The app left the screen: let go of the terminal. Back on screen, `wake()` attaches again.
    func suspend() {
        guard connection != nil else { return }
        disconnect()
        canReattach = true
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
            view?.linesPerReport = connection.scrollsByLine ? 1 : 5
            link = .ready
        case .closed(let why), .failed(let why):
            if connection.hasUnansweredInput { bridge.lostInput = .now }
            canReattach = connection.canReattach
            drop()
            guard canReattach, mayReattach(), let delay = reattach.lost() else {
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
        } else if canReattach, mayReattach() || link == .ready {
            // `.ready`: it was let go in `suspend()`; also an ended thread's, which shows what restarts in it.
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
        let before = bridge.info.role
        if before == .primary, role == .viewer { reclaimed = true }
        if role == .primary { reclaimed = false }
        bridge.info.role = role
        bridge.attached(as: clientId)
        sizePoll?.cancel()
        switch role {
        case .primary:
            // This terminal sets the window size: fill the phone.
            zoom?.setGrid(nil)
            zoom?.layoutIfNeeded()
            if let terminal = view?.getTerminal() { connection?.resize(cols: terminal.cols, rows: terminal.rows) }
            sizePoll = Task { [weak self] in
                // The daemon has the new size a moment later; the bar says it.
                for wait in [Duration.milliseconds(400), .seconds(2)] {
                    try? await Task.sleep(for: wait)
                    if Task.isCancelled { return }
                    await self?.refreshSize()
                }
            }
        case .viewer:
            let fits = before == nil && !reclaimed && TerminalBridge.fitsPhone
            sizePoll = Task { [weak self] in
                if fits {
                    // Who has the size now is who gets it back.
                    await self?.refreshSize()
                    // On its own: the `role` frame that answers it cancels this poll, and a cancelled request counts as refused.
                    _ = await Task { await self?.bridge.takeSize() }.value
                }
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

    func sizeClients() async -> [TerminalClient]? {
        guard let id = target.sizeControlId else { return nil }
        return try? await client.sizeControl(threadId: id).clients
    }

    private func apply(_ answer: SizeControlResponse) {
        bridge.info.controller = answer.controller
        if bridge.info.role == .primary { bridge.previousController = bridge.heir(in: answer.clients) }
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
            let lines = (0..<terminal.rows).compactMap { terminal.getLine(row: $0)?.translateToString(trimRight: true) }
            view.accessibilityValue = lines.joined(separator: "\n")
            let empty = lines.count { !$0.isEmpty } <= 2
            if empty != self.bridge.screenEmpty { self.bridge.screenEmpty = empty }
            let history = TerminalBridge.showsHistory(topRow: lines.first)
            if history != self.bridge.inHistory { self.bridge.inHistory = history }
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
/// and this scroll view fits it to the width, pinch to zoom, drag to pan when that makes it taller than the view; without
/// one it fills the view (the phone sets the size).
final class TerminalZoomView: UIScrollView, UIScrollViewDelegate {
    let terminal: SizedTerminalView
    private(set) var grid: TerminalSizing.Grid?
    private var onFirstLayout: (() -> Void)?
    private var laidOutFor: (CGSize, TerminalSizing.Grid?)?
    private var userZoomed = false

    init(terminal: SizedTerminalView) {
        self.terminal = terminal
        super.init(frame: terminal.frame)
        addSubview(terminal)
        // What is attached is tmux's alternate screen: the history is tmux's, there is none to scroll here.
        terminal.isScrollEnabled = false
        // SwiftTerm reports each tap and drag as the middle button, and tmux pastes on that.
        terminal.allowMouseReporting = false
        terminal.addGestureRecognizer(terminal.wheelPan)
        panGestureRecognizer.require(toFail: terminal.wheelPan)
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

    /// Nothing to pan up or down: a drag is for the terminal.
    var fitsHeight: Bool { contentSize.height <= bounds.height + 1 }

    /// In a new place: laid out afresh, then `then`.
    func startOver(then: @escaping () -> Void) {
        onFirstLayout = then
        laidOutFor = nil
        setNeedsLayout()
    }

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
        // Without a grid nothing zooms any more, so the scroll view leaves the last scale on the terminal.
        terminal.transform = .identity
        if let grid {
            let content = TerminalSizing.contentSize(grid, cell: TerminalSizing.cellSize(font: terminal.font))
            terminal.frame = CGRect(origin: .zero, size: content)
            contentSize = content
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

/// Turns a finger drag into the mouse wheel, cleans what is pasted, and keeps the cursor steady when the program asks for
/// a blinking one (DECSCUSR).
final class SizedTerminalView: TerminalView {
    /// A key, a paste or a key of the bar; not the emulator's own replies.
    var onTyped: (() -> Void)?

    /// How far tmux scrolls for one wheel report.
    var linesPerReport = 5
    private(set) lazy var wheelPan: UIPanGestureRecognizer = {
        let pan = UIPanGestureRecognizer(target: self, action: #selector(wheel))
        pan.maximumNumberOfTouches = 1
        return pan
    }()
    private var steps = WheelSteps()

    override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard recognizer === wheelPan else { return super.gestureRecognizerShouldBegin(recognizer) }
        let v = wheelPan.velocity(in: self)
        // With a selection a drag moves its ends (SwiftTerm).
        return abs(v.y) > abs(v.x) && !selectionActive && (superview as? TerminalZoomView)?.fitsHeight != false
    }

    @objc private func wheel(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            coast?.invalidate()
            steps = WheelSteps()
        case .changed:
            turnWheel(by: pan.translation(in: self).y, at: pan.location(in: self))
            pan.setTranslation(.zero, in: self)
        case .ended:
            glide = WheelGlide(velocity: pan.velocity(in: self).y)
            glideAt = pan.location(in: self)
            let link = CADisplayLink(target: self, selector: #selector(coasting))
            link.preferredFrameRateRange = .init(minimum: 30, maximum: 60, preferred: 60)
            link.add(to: .main, forMode: .common)
            coast = link
        default:
            coast?.invalidate()
        }
    }

    private func turnWheel(by distance: CGFloat, at: CGPoint) {
        let cell = TerminalSizing.cellSize(font: font)
        let n = steps.take(distance, step: cell.height * CGFloat(linesPerReport))
        let t = getTerminal()
        guard n != 0, t.mouseMode != .off else { return }
        let flags = t.encodeButton(button: n > 0 ? 4 : 5, release: false, shift: false, meta: false, control: false)
        for _ in 0..<min(abs(n), 50) {
            t.sendEvent(buttonFlags: flags, x: min(max(Int(at.x / cell.width), 0), t.cols - 1),
                        y: min(max(Int(at.y / cell.height), 0), t.rows - 1))
        }
    }

    // MARK: Going on after the finger has left, as everywhere on the iPhone

    private var coast: CADisplayLink?
    private var glide = WheelGlide(velocity: 0)
    private var glideAt = CGPoint.zero

    @objc private func coasting(_ link: CADisplayLink) {
        guard window != nil, let distance = glide.advance(link.targetTimestamp - link.timestamp) else { return link.invalidate() }
        turnWheel(by: distance, at: glideAt)
    }

    /// A finger on the screen holds it.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        if event?.type == .touches { coast?.invalidate() }
        return super.hitTest(point, with: event)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        // The display link holds on to this view.
        if newWindow == nil { coast?.invalidate() }
    }

    /// SwiftTerm would add its own drag here.
    override func mouseModeChanged(source: Terminal) {}

    override func insertText(_ text: String) {
        onTyped?()
        super.insertText(text)
    }

    override func paste(_ sender: Any?) {
        controlModifier = false
        let text = TerminalPaste.clean(UIPasteboard.general.string ?? "")
        guard !text.isEmpty else { return }
        onTyped?()
        send(txt: getTerminal().bracketedPasteMode ? "\u{1b}[200~\(text)\u{1b}[201~" : text)
    }

    override func cursorStyleChanged(source: Terminal, newStyle: CursorStyle) {
        let steady: CursorStyle = switch newStyle {
        case .blinkBlock, .steadyBlock: .steadyBlock
        case .blinkUnderline, .steadyUnderline: .steadyUnderline
        case .blinkBar, .steadyBar: .steadyBar
        }
        super.cursorStyleChanged(source: source, newStyle: steady)
    }
}

enum TerminalPaste {
    /// Without control characters, of which Esc could end the paste early, and with Return for line ends as a keyboard types.
    static func clean(_ text: String) -> String {
        var clean = String.UnicodeScalarView()
        clean.append(contentsOf: text.unicodeScalars.filter { $0.properties.generalCategory != .control || "\t\r\n".unicodeScalars.contains($0) })
        return String(clean).replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r")
    }
}
