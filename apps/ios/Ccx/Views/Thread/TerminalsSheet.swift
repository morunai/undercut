import SwiftUI
import UIKit

/// A thread's child terminals (api-changes §11, the Mac's bottom drawer): dev servers, watchers, scratch shells, with
/// the ports they listen on. New terminal, open full screen, rename, stop.
struct TerminalsSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String

    @State private var open: AuxTerminal?
    @State private var renaming: AuxTerminal?
    @State private var stopping: AuxTerminal?
    @State private var newTitle = ""
    @State private var creating = false

    var body: some View {
        let terminals = store.state.terminals(forThread: threadId)
        NavigationStack {
            List {
                Section {
                    ForEach(terminals) { t in
                        Button { open = t } label: { TerminalRow(terminal: t) }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.ccxFillHover)
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button("Stop", systemImage: "stop.circle", role: t.stopWarning == nil ? .destructive : nil) { stop(t) }
                                    .tint(.red)
                                .accessibilityIdentifier("terminals.stop")
                                Button("Rename", systemImage: "pencil") { renaming = t; newTitle = t.title }
                                    .tint(Color.ccxStatusIdleDot)
                            }
                            .contextMenu {
                                Button("Rename…", systemImage: "pencil") { renaming = t; newTitle = t.title }
                                Button("Stop", systemImage: "stop.circle", role: t.stopWarning == nil ? .destructive : nil) { stop(t) }
                                    .tint(.red)
                            }
                            .accessibilityIdentifier("terminals.row.\(t.id)")
                    }
                } footer: {
                    if !terminals.isEmpty {
                        Text("They keep running when you leave; Stop ends what runs in one. Tap a port to open it.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .contentMargins(.top, CCXSpace.s8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color.ccxSurfaceRaised)
            .overlay {
                if terminals.isEmpty {
                    ContentUnavailableView {
                        Label("No terminals yet", systemImage: "apple.terminal.on.rectangle")
                    } description: {
                        Text("Extra shells for this thread, like a dev server or a test watcher. They run on your Mac next to Claude.")
                    }
                }
            }
            .safeAreaBar(edge: .bottom, spacing: 0) {
                Button {
                    creating = true
                    Task {
                        if let t = await store.createTerminal(threadId: threadId) { open = t }
                        creating = false
                    }
                } label: {
                    HStack(spacing: CCXSpace.s8) {
                        if creating { ProgressView().controlSize(.small) } else { Image(systemName: "plus") }
                        Text("New Terminal").font(CCXFont.bodyStrong)
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.glassProminent).tint(Color.ccxAccentSolid)
                .controlSize(.large)
                .disabled(creating || store.isOffline)
                .padding(.horizontal, CCXSpace.s16)
                .padding(.top, CCXSpace.s16)
                .padding(.bottom, CCXSpace.s8)
                .accessibilityIdentifier("terminals.new")
            }
            .navigationTitle("Other Terminals")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .close) { dismiss() }
                        .tint(Color.ccxTextPrimary)
                        .accessibilityIdentifier("sheet.close")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .sheetSurface()
        .fullScreenCover(item: $open) { t in AuxTerminalScreen(terminalId: t.id) }
        .confirmsStop($stopping) { t in Task { await store.deleteTerminal(t.id) } }
        .alert("Rename Terminal", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                if let t = renaming { Task { await store.renameTerminal(t.id, to: newTitle) } }
            }
            .disabled(newTitle.allSatisfy(\.isWhitespace))
        }
        .opensPorts()
        .accessibilityIdentifier("terminals.sheet")
    }

    /// An idle shell just closes.
    private func stop(_ t: AuxTerminal) {
        if t.stopWarning == nil { Task { await store.deleteTerminal(t.id) } } else { stopping = t }
    }
}

extension AuxTerminal {
    /// What ends with it: "This stops pnpm dev (port 5173)."; nil when nothing runs in it.
    var stopWarning: String? {
        guard exited != true else { return nil }
        let where_ = ports.isEmpty ? nil : (ports.count == 1 ? "port " : "ports ") + ports.map(String.init).joined(separator: ", ")
        if let command { return "This stops \(command)" + (where_.map { " (\($0))" } ?? "") + "." }
        return where_.map { "This stops what listens on \($0)." }
    }
}

private extension View {
    func confirmsStop(_ terminal: Binding<AuxTerminal?>, stop: @escaping (AuxTerminal) -> Void) -> some View {
        confirmationDialog("Stop \"\(terminal.wrappedValue?.title ?? "")\"?",
                           isPresented: Binding(get: { terminal.wrappedValue != nil }, set: { if !$0 { terminal.wrappedValue = nil } }),
                           titleVisibility: .visible, presenting: terminal.wrappedValue) { t in
            Button("Stop", role: .destructive) { stop(t) }.accessibilityIdentifier("terminals.confirmStop")
            Button("Cancel", role: .cancel) {}
        } message: { t in
            Text(t.stopWarning ?? "")
        }
    }
}

private struct TerminalRow: View {
    let terminal: AuxTerminal

    var body: some View {
        HStack(alignment: .top, spacing: CCXSpace.s12) {
            Image(systemName: terminal.exited == true ? "apple.terminal" : "apple.terminal.fill")
                .font(.system(size: 17))
                .foregroundStyle(terminal.exited == true ? Color.ccxTextTertiary : Color.ccxTextSecondary)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: CCXSpace.s4) {
                Text(terminal.title)
                    .font(CCXFont.bodyStrong)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(2)
                Text(terminal.summary)
                    .font(CCXFont.meta)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if !terminal.ports.isEmpty {
                    HStack(spacing: CCXSpace.s6) {
                        ForEach(terminal.ports, id: \.self) { port in
                            PortChip(port: port)
                                .accessibilityIdentifier("terminals.port.\(port)")
                        }
                    }
                    .padding(.top, CCXSpace.s2)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.ccxTextTertiary)
                .padding(.top, CCXSpace.s4)
        }
        .padding(.vertical, CCXSpace.s6)
        .contentShape(.rect)
    }
}

extension AuxTerminal {
    /// What it does, and where: "Running bun dev · ~/app".
    var summary: String {
        var parts: [String] = []
        if exited == true {
            parts.append(lastExit?.code.map { "Exited (code \($0)) · reopens a fresh shell" } ?? "Exited · reopens a fresh shell")
        } else if let command {
            parts.append("Running \(command)")
        } else {
            parts.append("At the prompt")
        }
        parts.append(Format.shortPath(cwd))
        return parts.joined(separator: " · ")
    }
}

/// One child terminal full screen (viewer of the Mac's size, or this iPhone's when only it shows the terminal).
struct AuxTerminalScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let terminalId: String
    @State private var stopping: AuxTerminal?

    var body: some View {
        let t = store.state.terminals.first { $0.id == terminalId }
        NavigationStack {
            TerminalPane(target: .terminal(terminalId))
                .ignoresSafeArea(.container, edges: .bottom)
                .navigationTitle(t?.title ?? "Terminal")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Close", systemImage: "xmark") { dismiss() }
                            .accessibilityIdentifier("auxterminal.close")
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button("Stop", systemImage: "stop.circle", role: .destructive) {
                                if t?.stopWarning == nil { stop() } else { stopping = t }
                            }
                            .accessibilityIdentifier("auxterminal.stop")
                        } label: {
                            Image(systemName: "ellipsis")
                        }
                        .accessibilityLabel("More")
                        .accessibilityIdentifier("auxterminal.more")
                    }
                }
        }
        .confirmsStop($stopping) { _ in stop() }
        .showsErrors()
        // Stopped, here or elsewhere. One that could not be stopped stays on screen.
        .onChange(of: t == nil) { _, gone in
            if gone { dismiss() }
        }
    }

    private func stop() {
        Task { await store.deleteTerminal(terminalId) }
    }
}

enum PortProbe {
    /// `http://<host>:<port>/` when anything answers HTTP there within 2 s (a dev server bound to all addresses and
    /// reached over Tailscale), else nil (bound to localhost on the Mac, or nothing HTTP).
    static func reachableURL(host: String?, port: Int) async -> URL? {
        guard let host, !host.isEmpty, (1...65535).contains(port),
              DaemonURLPolicy.allowsPlainHTTP(host: host) || host.hasSuffix(".ts.net"),
              let url = URL(string: "http://\(host.contains(":") ? "[\(host)]" : host):\(port)/") else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 2)
        request.httpMethod = "HEAD"
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        guard let (_, response) = try? await URLSession(configuration: config).data(for: request),
              response is HTTPURLResponse else { return nil }
        return url
    }
}
