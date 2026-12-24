import SwiftUI

/// ⌘F: find in the thread's whole tmux history (Q5). A compact bar over the terminal's top-right corner (like
/// Safari / Warp) with a match count, previous / next, case and regex toggles, and the matches with context below.
struct FindBar: View {
    @Environment(AppModel.self) private var model
    @Bindable var history: ThreadHistory
    @State private var showList = true

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.system(size: 11, weight: .medium)).foregroundStyle(Chrome.textTertiary)
                // Owns the keyboard while the bar is open: the query never reaches the shell behind it. Other
                // terminals of the window (the split's other pane, the drawer) keep theirs.
                CaptureField(captureId: "find-\(history.threadId)", placeholder: "Find in terminal history",
                             text: $history.query, font: .systemFont(ofSize: 12.5),
                             textColor: NSColor(Chrome.textPrimary), selectAll: true,
                             scope: { [model, id = history.threadId] in model.terminals.existing(.thread(id))?.view },
                             focusRequest: history.focusRequest, accessibilityId: "find.field",
                             onSubmit: { shift in shift ? history.previous() : history.next() },
                             onEscape: { close() })
                    // Narrower in a narrow split pane, so the bar is not cut off at its left.
                    .frame(minWidth: 80, maxWidth: 190).frame(height: 18)
                    .onChange(of: history.query) { history.search() }
                if history.searching { ProgressView().controlSize(.mini) }
                Text(history.countText)
                    .font(.system(size: 11)).monospacedDigit()
                    .foregroundStyle(history.matches.isEmpty && !history.query.isEmpty ? Color.ccxStatusNeedsInputFg : Chrome.textTertiary)
                    .fixedSize()
                    .accessibilityIdentifier("find.count")
                Divider().frame(height: 14)
                Toggle(isOn: $history.caseSensitive) { Text("Aa").font(.system(size: 11, weight: .semibold)) }
                    .toggleStyle(FindToggleStyle()).help("Match case").accessibilityLabel("Match case")
                    .onChange(of: history.caseSensitive) { history.search(immediately: true) }
                Toggle(isOn: $history.regex) { Text(".*").font(.system(size: 11, weight: .semibold, design: .monospaced)) }
                    .toggleStyle(FindToggleStyle()).help("Regular expression").accessibilityLabel("Regular expression")
                    .onChange(of: history.regex) { history.search(immediately: true) }
                FindIconButton(symbol: "chevron.up", help: "Previous Match (⇧⌘G)") { history.previous() }
                    .disabled(history.matches.isEmpty)
                FindIconButton(symbol: "chevron.down", help: "Next Match (⌘G)") { history.next() }
                    .disabled(history.matches.isEmpty)
                FindIconButton(symbol: showList ? "list.bullet.rectangle.fill" : "list.bullet.rectangle", help: "Show matches with context") {
                    showList.toggle()
                }
                .disabled(history.matches.isEmpty)
                FindIconButton(symbol: "xmark", help: "Close (Esc)") { close() }
            }
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.white.opacity(0.10)))
            .shadow(color: .black.opacity(0.35), radius: 12, y: 4)

            if let problem = history.problem {
                Text(problem).font(.system(size: 11.5)).foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            } else if showList && !history.matches.isEmpty {
                MatchList(history: history)
            }
        }
    }

    private func close() {
        history.close()
        model.terminals.existing(.thread(history.threadId))?.focus()
    }
}

private struct FindToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            configuration.label
                .foregroundStyle(configuration.isOn ? Chrome.textPrimary : Chrome.textTertiary)
                .frame(width: 22, height: 20)
                .background(RoundedRectangle(cornerRadius: 5).fill(configuration.isOn ? Color.ccxAccentDefault.opacity(0.35) : .clear))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(configuration.isOn ? .isSelected : [])
    }
}

private struct FindIconButton: View {
    var symbol: String
    var help: String
    var action: () -> Void
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(enabled ? Chrome.textSecondary : Chrome.textTertiary.opacity(0.5))
                .frame(width: 20, height: 20).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }
}

/// The matches, newest at the bottom, with a line of context; the current one is highlighted. Click to jump.
private struct MatchList: View {
    var history: ThreadHistory

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(history.matches.enumerated()), id: \.offset) { i, m in
                        MatchRow(match: m, current: history.current == i) { history.jump(to: i) }
                            .id(i)
                    }
                }
                .padding(4)
            }
            .frame(maxWidth: 420, maxHeight: 230)
            .fixedSize(horizontal: false, vertical: true)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.white.opacity(0.10)))
            .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
            .onChange(of: history.current) { if let c = history.current { withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(c, anchor: .center) } } }
            .onAppear { proxy.scrollTo(history.current ?? history.matches.count - 1, anchor: .bottom) }
        }
        .accessibilityIdentifier("find.matches")
    }
}

private struct MatchRow: View {
    var match: HistoryMatch
    var current: Bool
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 1) {
                if let before = match.before.last, !before.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text(before).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                }
                MatchRow.highlighted(match).lineLimit(1)
                if let after = match.after.first, !after.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text(after).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                }
            }
            .font(.system(size: 11, design: .monospaced))
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(current ? Color.ccxAccentDefault.opacity(0.28) : hover ? Color.white.opacity(0.06) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }

    /// The line with its match ranges (UTF-16 offsets) highlighted; a match far into a long line is brought into
    /// view by cutting the start ("…").
    static func highlighted(_ m: HistoryMatch) -> Text {
        Text(attributed(m))
    }

    static func attributed(_ m: HistoryMatch, lead: Int = 24) -> AttributedString {
        let ns = m.text as NSString
        let ranges = m.ranges.filter { $0.start >= 0 && $0.end <= ns.length && $0.end > $0.start }.sorted { $0.start < $1.start }
        let cut = max(0, (ranges.first?.start ?? 0) - lead)
        var out = AttributedString(cut > 0 ? "…" : "")
        out.foregroundColor = Chrome.textTertiary
        var cursor = cut
        for r in ranges where r.start >= cursor {
            if r.start > cursor {
                var plain = AttributedString(ns.substring(with: NSRange(location: cursor, length: r.start - cursor)))
                plain.foregroundColor = Chrome.textSecondary
                out += plain
            }
            var hit = AttributedString(ns.substring(with: NSRange(location: r.start, length: r.end - r.start)))
            hit.foregroundColor = .black
            hit.backgroundColor = Color(red: 0.98, green: 0.80, blue: 0.30)
            out += hit
            cursor = r.end
        }
        if cursor < ns.length {
            var rest = AttributedString(ns.substring(from: cursor))
            rest.foregroundColor = Chrome.textSecondary
            out += rest
        }
        return out
    }
}

/// While the view is scrolled back: how far, a position track on the right edge, and "Jump to Live".
struct ScrollPositionOverlay: View {
    @Environment(AppModel.self) private var model
    var history: ThreadHistory

    var body: some View {
        if let p = history.position, !p.live {
            ZStack(alignment: .bottomTrailing) {
                // Position track: where the visible rows are in the whole history.
                GeometryReader { geo in
                    let h = geo.size.height - 16
                    let visible = max(18, h * Double(p.paneHeight) / Double(max(1, p.historySize + p.paneHeight)))
                    let top = (h - visible) * min(1, max(0, Double(p.topLine) / Double(max(1, p.historySize))))
                    Capsule().fill(Color.white.opacity(0.30))
                        .frame(width: 4, height: visible)
                        .offset(x: geo.size.width - 8, y: 8 + top)
                        .animation(.easeOut(duration: 0.15), value: p.topLine)
                }
                .allowsHitTesting(false)
                HStack(spacing: 8) {
                    Image(systemName: "arrow.up.to.line").font(.system(size: 10, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                    Text(ThreadHistory.linesBack(p)).font(.system(size: 11.5)).monospacedDigit().foregroundStyle(Chrome.textSecondary)
                    Button {
                        model.jumpToLive()
                    } label: {
                        Label("Jump to Live", systemImage: "arrow.down.to.line")
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .help("Back to the live terminal (typing jumps there too)")
                    .accessibilityIdentifier("jumpToLive")
                }
                .padding(.leading, 12).padding(.trailing, 5).padding(.vertical, 4)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(Color.white.opacity(0.10)))
                .shadow(color: .black.opacity(0.35), radius: 10, y: 3)
                .padding(.trailing, 16).padding(.bottom, 12)
            }
            .transition(.opacity)
        }
    }
}

/// Shown once after the first drag in a terminal: how selecting and copying work while tmux owns the mouse.
struct SelectionHint: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.selectionHintVisible {
            HStack(spacing: 10) {
                Image(systemName: "text.cursor").foregroundStyle(Color.ccxAccentDefault)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Dragging selects and copies when you let go.").font(.system(size: 12, weight: .medium))
                    Text("It stays selected until you click or type. Right-click a path to open it or show it in Finder.")
                        .font(.system(size: 11)).foregroundStyle(Chrome.textSecondary)
                }
                Button("Got It") { model.selectionHintVisible = false }.buttonStyle(SecondaryButtonStyle())
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.white.opacity(0.10)))
            .shadow(color: .black.opacity(0.35), radius: 12, y: 4)
            .padding(.bottom, 14)
            .task {
                try? await Task.sleep(for: .seconds(12))
                model.selectionHintVisible = false
            }
        }
    }
}

/// Another device (a phone) sets this terminal's size (Q3): say who, and offer to take it back.
struct SizeControlChip: View {
    @Environment(AppModel.self) private var model
    var threadId: String
    var session: TerminalSession
    @State private var controller: String?
    @State private var busy = false

    var body: some View {
        if session.role == .viewer {
            HStack(spacing: 10) {
                Image(systemName: "iphone.gen3").font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textSecondary)
                Text("Fitted to \(controller ?? "another device")").font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textPrimary)
                Button("Take Over") { take() }
                    .buttonStyle(.borderedProminent).controlSize(.small).disabled(busy || session.clientId == nil)
                    .help("Fit the terminal to this window again. Typing here does it too.")
                    .accessibilityIdentifier("sizeControl.take")
            }
            .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 7)
            .background(.regularMaterial, in: Capsule())
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.14)))
            .shadow(color: .black.opacity(0.35), radius: 10, y: 3)
            .padding(.top, 10)
            .task(id: session.role) { await loadController() }
            .accessibilityIdentifier("sizeControl")
        }
    }

    private func loadController() async {
        guard let r = try? await model.api.sizeControl(threadId: threadId) else { return }
        if let c = r.controller {
            if let mac = model.remote {
                controller = Self.holder(c, on: mac)
            } else if let dev = c.deviceID {
                if !model.pairing.devicesLoaded { await model.pairing.loadDevices() }
                controller = model.pairing.devices.first { $0.id == dev }?.name ?? "your phone"
            } else {
                controller = c.remote ? "another device" : "another window on this Mac"
            }
        }
    }

    /// Who holds the size of a terminal in another Mac's window. There "this Mac" would be the wrong one: a holder
    /// that is no paired device is that Mac's own window, and its list of devices is not given to another Mac.
    static func holder(_ c: TerminalClient, on mac: RemoteMac) -> String {
        guard let device = c.deviceID else { return c.remote ? "another device" : "\(mac.name)'s own window" }
        return device == mac.endpoint.deviceId ? "another window on this Mac" : "another device"
    }

    private func take() {
        guard let id = session.clientId else { return }
        busy = true
        Task {
            await model.store.run("Couldn't take back the terminal size") {
                _ = try await model.api.takeSizeControl(threadId: threadId, clientId: id)
            }
            busy = false
        }
    }
}

/// An empty plain shell: the prominent way to start Claude in it (Q6).
struct StartClaudeCard: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        VStack(spacing: 10) {
            Text("A plain shell in \(thread.workingDirectory.map { ($0 as NSString).lastPathComponent } ?? "the project folder"). Claude isn't running here yet.")
                .font(.system(size: 12.5)).foregroundStyle(Chrome.textSecondary)
            HStack(spacing: 8) {
                Button { model.startClaude(thread.id) } label: {
                    Label("Start Claude", systemImage: "sparkle").padding(.horizontal, 6).padding(.vertical, 2)
                }
                .buttonStyle(PrimaryButtonStyle())
                .accessibilityIdentifier("startClaude")
                Text("or just type a command").font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
            }
        }
        .padding(.horizontal, 22).padding(.vertical, 16)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.white.opacity(0.10)))
        .shadow(color: .black.opacity(0.35), radius: 16, y: 6)
    }
}
