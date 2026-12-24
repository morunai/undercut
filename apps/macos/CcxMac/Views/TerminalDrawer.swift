import AppKit
import SwiftUI

/// The main terminal, plus the thread's child terminals (§11) in a VS Code-style drawer under it (or on its right,
/// Settings → Terminal). ⌃` shows / focuses / hides it; the split is resizable and remembered.
struct ThreadTerminalArea: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var pane: CGSize = .zero

    /// The most the drawer may take of a pane this wide (or high): the main terminal keeps `main`, or half of a pane
    /// too small for that. The saved size is not changed, so the drawer is itself again on a larger screen.
    static func mostDrawer(of pane: CGFloat, main: CGFloat, upTo: CGFloat) -> CGFloat {
        pane > 0 ? min(upTo, max(pane - main, pane / 2)) : upTo
    }

    // As on a tab switch, only detach the host. The pool keeps the view, PTY and scrollback alive.
    @ViewBuilder private var mainPane: some View {
        if model.showsChat(thread) {
            ThreadChat(thread: thread).id(thread.id)
        } else {
            TerminalWell(target: .thread(thread.id), thread: thread,
                         focusOnAppear: !drawerVisible && model.activeThread?.id == thread.id)
        }
    }

    private var drawerVisible: Bool {
        model.isDrawerOpen(thread.id) && !model.store.terminals(forThread: thread.id).isEmpty
    }

    var body: some View {
        @Bindable var model = model
        let onRight = model.drawerOnRight
        // One structure for every state of the drawer: the main pane stays the same view, so a chat keeps its place.
        let layout = onRight ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        let widest = Self.mostDrawer(of: pane.width, main: 240, upTo: 1200), highest = Self.mostDrawer(of: pane.height, main: 160, upTo: 900)
        layout {
            mainPane
                .padding(.trailing, drawerVisible && onRight ? -8 : 0)
                .padding(.bottom, drawerVisible && !onRight ? -8 : 0)
            if drawerVisible {
                if onRight {
                    TerminalDrawer(thread: thread)
                        .frame(width: min(model.drawerWidth, widest))
                        .overlay(alignment: .leading) { DrawerWidthHandle(width: $model.drawerWidth, most: widest) }
                } else {
                    TerminalDrawer(thread: thread)
                        .frame(height: min(model.drawerHeight, highest))
                        .overlay(alignment: .top) { DrawerHeightHandle(height: $model.drawerHeight, most: highest) }
                }
            }
        }
        .onGeometryChange(for: CGSize.self) { $0.size } action: { pane = $0 }
        // Also when its last terminal went away by itself: the keyboard would be left nowhere.
        .onChange(of: drawerVisible) { _, visible in
            if !visible, model.activeThread?.id == thread.id { model.focusMain(thread.id) }
        }
    }
}

/// Tabs of the thread's child terminals and the one shown.
struct TerminalDrawer: View {
    @Environment(AppModel.self) private var model
    @Environment(TerminalSettings.self) private var settings
    var thread: CcxThread

    var body: some View {
        let list = model.store.terminals(forThread: thread.id)
        let current = model.drawerTerminal(thread.id)
        let theme = settings.theme
        VStack(spacing: 0) {
            HStack(spacing: 2) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        ForEach(list, id: \.id) { t in
                            DrawerTab(terminal: t, selected: t.id == current?.id)
                        }
                    }
                }
                .layoutPriority(1)
                BarButton(symbol: "plus", help: "New Terminal") { model.newDrawerTerminal(thread.id) }
                Spacer(minLength: 4)
                BarButton(symbol: model.drawerOnRight ? "rectangle.split.1x2" : "rectangle.split.2x1",
                          help: model.drawerOnRight ? "Move Terminals Below" : "Move Terminals to the Right") {
                    model.drawerOnRight.toggle()
                }
                BarButton(symbol: model.drawerOnRight ? "chevron.right" : "chevron.down", help: "Hide Terminals (⌃`)") {
                    model.hideDrawer(thread.id)
                }
            }
            .padding(.leading, 6)
            .padding(.trailing, 4)
            .frame(height: 30)
            .background(Color.white.opacity(0.025))
            .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.06)).frame(height: 1) }
            if let current {
                let session = model.terminalSession(.terminal(current.id))
                ZStack {
                    TerminalContainer(session: session, padding: CGFloat(max(6, settings.padding - 4)),
                                      background: settings.wellBackground, blur: settings.blurRadius, focusOnAppear: false)
                    DrawerConnectionOverlay(session: session, exited: current.exited == true)
                }
                .id(current.id)
            }
        }
        .background(Color(nsColor: NSColor(hex: theme.background)))
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.white.opacity(0.07)))
        .padding(8)
        .accessibilityIdentifier("terminal-drawer")
    }
}

/// One drawer tab: shell icon, title (double-click renames), port chip, close (asks first while a job runs).
private struct DrawerTab: View {
    @Environment(AppModel.self) private var model
    var terminal: AuxTerminal
    var selected: Bool
    @State private var hover = false
    @State private var editing = false
    @State private var draft = ""

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: terminal.exited == true ? "stop.circle" : "apple.terminal")
                .font(.system(size: 10.5))
                .foregroundStyle(terminal.command != nil ? SB.workingFg : SB.muted)
            if editing {
                CaptureField(captureId: "drawer-rename", placeholder: "Name", text: $draft,
                             font: .systemFont(ofSize: 12), textColor: NSColor(Chrome.textPrimary), selectAll: true,
                             accessibilityId: "drawer.renameField",
                             onSubmit: { _ in commit() }, onEscape: { editing = false },
                             onFocusLost: { if editing { commit() } })
                    .frame(width: 130, height: 16)
            } else {
                Text(terminal.title)
                    .font(.system(size: 12, weight: selected ? .medium : .regular))
                    .foregroundStyle(selected ? Chrome.textPrimary : Chrome.textSecondary)
                    .lineLimit(1)
                    .frame(maxWidth: 170, alignment: .leading)
                    .fixedSize(horizontal: true, vertical: false)
            }
            if !terminal.ports.isEmpty { PortChip(ports: terminal.ports) }
            TabCloseButton(help: terminal.command.map { "Close (stops \($0))" } ?? "Close Terminal", label: "Close terminal") { close() }
                .opacity(hover || selected ? 1 : 0)
        }
        .padding(.leading, 8)
        .padding(.trailing, 1)
        .frame(height: 24)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(selected ? Chrome.tabSelected : hover ? Chrome.tabHover : .clear))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        // One tap gesture reading the click count: a second gesture for the double click fired after the first
        // click had already focused the terminal, which took the focus back from the name field at once.
        .gesture(TapGesture().onEnded {
            switch DrawerText.click(count: Click.count, editing: editing) {
            case .select: model.selectDrawerTerminal(terminal.threadID, terminal.id)
            case .rename: beginRename()
            case .none: break
            }
        })
        .overlay(MiddleClickCatcher { close() })
        .help(terminal.command.map { "\($0) — \(Format.shortPath(terminal.cwd))" } ?? Format.shortPath(terminal.cwd))
        .contextMenu {
            Button("Rename…") { beginRename() }
            if let p = terminal.ports.first { Button("Open localhost:\(String(p))") { model.openPort(p) } }
            Button("Reveal Folder in Finder") { model.revealInFinder(terminal.cwd) }.disabled(!model.canRevealInFinder)
            Divider()
            Button("Close Terminal", role: .destructive) { close() }
        }
        .accessibilityElement(children: editing ? .contain : .combine)
        .accessibilityLabel("Terminal \(terminal.title)\(DrawerText.runningJob(terminal).map { ", running \($0)" } ?? "")")
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction { model.selectDrawerTerminal(terminal.threadID, terminal.id) }
        .accessibilityAction(named: "Rename") { beginRename() }
        .accessibilityAction(named: "Close") { close() }
    }

    private func beginRename() {
        draft = terminal.title
        editing = true
    }

    private func commit() {
        guard editing else { return }
        editing = false
        let name = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, name != terminal.title {
            let id = terminal.id
            Task { await model.store.renameTerminal(id, to: name) }
        }
    }

    private func close() {
        if let job = DrawerText.runningJob(terminal) {
            guard confirmAlert(title: "Close “\(terminal.title)”?", message: "This stops \(job).", button: "Close Terminal") else { return }
        }
        model.closeDrawerTerminal(terminal)
    }
}

enum DrawerText {
    enum Click: Equatable { case select, rename, none }

    /// A tab click: the first selects (and focuses that terminal), a double click renames; clicks while the name
    /// field is open stay in it.
    static func click(count: Int, editing: Bool) -> Click {
        if editing { return .none }
        return count >= 2 ? .rename : .select
    }

    /// "pnpm dev (port 5173)" while a job runs, nil at the prompt or after the shell exited.
    static func runningJob(_ t: AuxTerminal) -> String? {
        guard t.exited != true, let cmd = t.command, !cmd.isEmpty else { return nil }
        if t.ports.isEmpty { return cmd }
        let ports = t.ports.map(String.init).joined(separator: ", ")
        return "\(cmd) (port\(t.ports.count == 1 ? "" : "s") \(ports))"
    }
}

private struct DrawerConnectionOverlay: View {
    var session: TerminalSession
    /// Its shell ended; attaching starts a new one.
    var exited: Bool

    var body: some View {
        switch session.phase {
        case .ready where exited, .closed where exited, .failed where exited:
            VStack {
                Spacer()
                HStack(spacing: 10) {
                    Text("The shell ended.").font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                    Button("Restart Shell") { session.connect() }.buttonStyle(SecondaryButtonStyle())
                        .accessibilityIdentifier("drawer.restart")
                }
                .padding(10)
                .background(.ultraThinMaterial, in: .rect(cornerRadius: 10))
                .padding(.bottom, 12)
            }
        case .ready, .waitingForLayout: EmptyView()
        case .connecting: ProgressView().controlSize(.small)
        case .closed(let why), .failed(let why):
            VStack(spacing: 8) {
                Text(why).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary).multilineTextAlignment(.center)
                Button("Reconnect") { session.connect() }.buttonStyle(SecondaryButtonStyle())
            }
            .padding(12)
            .background(.ultraThinMaterial, in: .rect(cornerRadius: 10))
        }
    }
}

/// Drag the drawer's top edge to resize it (kept across launches).
private struct DrawerHeightHandle: View {
    @Binding var height: CGFloat
    var most: CGFloat = 900
    @State private var start: CGFloat?
    @State private var hover = false

    var body: some View {
        Rectangle().fill(hover ? SB.working.opacity(0.5) : .clear)
            .frame(height: 2)
            .padding(.horizontal, 16)
            .frame(height: 8)
            .contentShape(Rectangle())
            .offset(y: 1)
            .onHover { inside in
                hover = inside
                if inside { NSCursor.resizeUpDown.push() } else { NSCursor.pop() }
            }
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { v in
                    let base = start ?? min(height, most)
                    if start == nil { start = base }
                    height = min(max(base - v.translation.height, 90), most)
                }
                .onEnded { _ in start = nil })
            .help("Drag to resize")
    }
}

struct DrawerWidthHandle: View {
    @Binding var width: CGFloat
    var most: CGFloat = 1200
    @State private var start: CGFloat?
    @State private var hover = false

    var body: some View {
        Rectangle().fill(hover ? SB.working.opacity(0.5) : .clear)
            .frame(width: 2)
            .padding(.vertical, 16)
            .frame(width: 8)
            .contentShape(Rectangle())
            .offset(x: 1)
            .onHover { inside in
                hover = inside
                if inside { NSCursor.resizeLeftRight.push() } else { NSCursor.pop() }
            }
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .onChanged { v in
                    let base = start ?? min(width, most)
                    if start == nil { start = base }
                    width = min(max(base - v.translation.width, 240), most)
                }
                .onEnded { _ in start = nil })
    }
}
