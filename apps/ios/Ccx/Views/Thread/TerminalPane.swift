import SwiftTerm
import SwiftUI
import UIKit

/// The real Claude Code TUI (or a lane shell) over the daemon's WS PTY bridge, rendered by SwiftTerm. No SSH:
/// the daemon attaches a grouped tmux view session (status bar off) and streams its bytes. Leaving the screen
/// closes the view; tmux and claude keep running.
struct TerminalPane: View {
    @Environment(AppStore.self) private var store
    let target: PtyTarget
    /// Shown when the target cannot have a terminal (unmanaged thread).
    var unavailableReason: String?

    @State private var state: PtyConnection.State = .connecting
    @State private var generation = 0

    var body: some View {
        Group {
            if let unavailableReason {
                unavailable(unavailableReason)
            } else if store.client.ptyRequest(target, cols: 80, rows: 24) == nil {
                unavailable("The mock daemon has no terminal. Connect to a real ccx daemon to see the Claude Code TUI.")
            } else {
                ZStack(alignment: .top) {
                    TerminalHost(client: store.client, target: target, generation: generation) { state = $0 }
                        .id(generation)
                    statusBanner
                }
            }
        }
        .background(CCXTerminal.background)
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

/// SwiftTerm `TerminalView` ⇄ `PtyConnection`. Connects once the view has a real size, so the daemon starts the
/// view session at the phone's columns × rows.
private struct TerminalHost: UIViewRepresentable {
    let client: any DaemonClient
    let target: PtyTarget
    let generation: Int
    let onState: (PtyConnection.State) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(client: client, target: target, onState: onState)
    }

    func makeUIView(context: Context) -> TerminalView {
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
        view.onFirstLayout = { [weak coordinator = context.coordinator] view in coordinator?.connect(view) }
        context.coordinator.view = view
        return view
    }

    func updateUIView(_ view: TerminalView, context: Context) {}

    static func dismantleUIView(_ view: TerminalView, coordinator: Coordinator) {
        coordinator.disconnect()
    }

    @MainActor
    final class Coordinator: NSObject, TerminalViewDelegate {
        private let client: any DaemonClient
        private let target: PtyTarget
        private let onState: (PtyConnection.State) -> Void
        weak var view: TerminalView?
        private var connection: PtyConnection?
        private var screenDump: Task<Void, Never>?

        init(client: any DaemonClient, target: PtyTarget, onState: @escaping (PtyConnection.State) -> Void) {
            self.client = client
            self.target = target
            self.onState = onState
        }

        func connect(_ view: TerminalView) {
            guard connection == nil else { return }
            let terminal = view.getTerminal()
            guard let request = client.ptyRequest(target, cols: terminal.cols, rows: terminal.rows) else { return }
            let connection = PtyConnection(request: request)
            connection.onOutput = { [weak self] bytes in
                guard let self, let view = self.view else { return }
                view.feed(byteArray: bytes)
                self.scheduleScreenDump()
            }
            connection.onState = { [weak self] state in self?.onState(state) }
            self.connection = connection
            Task { [client, target] in
                // A lane shell window is created on demand; a thread window already exists.
                if case .lane(let id) = target { try? await client.openLaneShell(laneId: id) }
                connection.start()
            }
        }

        func disconnect() {
            screenDump?.cancel()
            connection?.close()
            connection = nil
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
}

/// Calls `onFirstLayout` once the view has its real bounds (and SwiftTerm has computed cols × rows from them), and
/// keeps the cursor steady when the program asks for a blinking one (DECSCUSR).
private final class SizedTerminalView: TerminalView {
    var onFirstLayout: ((TerminalView) -> Void)?

    override func cursorStyleChanged(source: Terminal, newStyle: CursorStyle) {
        let steady: CursorStyle = switch newStyle {
        case .blinkBlock, .steadyBlock: .steadyBlock
        case .blinkUnderline, .steadyUnderline: .steadyUnderline
        case .blinkBar, .steadyBar: .steadyBar
        }
        super.cursorStyleChanged(source: source, newStyle: steady)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 50, bounds.height > 50, let callback = onFirstLayout else { return }
        onFirstLayout = nil
        // Let SwiftTerm apply the new size first.
        DispatchQueue.main.async { callback(self) }
    }
}
