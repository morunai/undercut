import SwiftUI

enum AgentSelection: Hashable, Sendable {
    case main
    case agent(String)

    var agentId: String? {
        if case .agent(let id) = self { return id }
        return nil
    }
}

/// Thread screen, like the Claude app's Claude Code view: native nav bar (back, title, context ring, "…"), the chat
/// with a floating composer; the terminal is one tap away in the "…" and "+" menus. Tool calls, agents and
/// background tasks open bottom sheets (`ChatSheet`).
struct ThreadScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    let threadId: String

    @State private var tab: ThreadTab = .chat
    @State private var sheet: ChatSheet?
    @State private var showStats = false
    @State private var laneTerminal: Lane?
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?
    @State private var defaultTabApplied = false
    @State private var showTerminals = false

    var body: some View {
        Group {
            if let thread = store.state.thread(threadId) {
                content(thread)
            } else if store.isOffline {
                OfflineView()
            } else if store.hasLoaded {
                ContentUnavailableView {
                    Label("Thread not found", systemImage: "questionmark.bubble")
                } description: {
                    Text("It was deleted, or the daemon no longer knows it.")
                } actions: {
                    Button("Back to threads") { if !router.path.isEmpty { router.path.removeLast() } }
                        .buttonStyle(.glass)
                }
            } else {
                ProgressView()
            }
        }
        .background(Color.ccxSurfaceBase)
        .safeAreaInset(edge: .top, spacing: 0) { ConnectionBanner() }
        .environment(\.openChatSheet, { sheet = $0 })
        .sheet(item: $sheet) { ChatSheetHost(root: $0) }
        .manageActions(renaming: $renaming, deleting: $deleting) { _ in
            if router.path.last == .thread(threadId) { router.path.removeLast() }
        }
        .onAppear(perform: consumeDeepLink)
    }

    private func content(_ thread: CcxThread) -> some View {
        let _ = applyDefaultTab(thread)
        let statusline = store.state.statuslines[thread.id]
        let agents = store.stripAgents(threadId: thread.id)
        return Group {
            switch tab {
            case .chat:
                ChatTab(thread: thread, showTerminal: { withAnimation(.snappy) { tab = .terminal } })
            case .terminal:
                TerminalPane(target: .thread(thread.id), thread: thread,
                             unavailableReason: thread.isUnmanaged ? "Started outside \(Brand.name): there is no tmux window to attach to." : nil)
            }
        }
        .navigationTitle(thread.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(thread.title)
                        .font(.headline)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(1)
                        .accessibilityIdentifier("thread.title")
                        .accessibilityValue(thread.status.rawValue)
                    // The worktree's branch, live (Claude may rename it): only for threads with a folder of their own.
                    if let branch = ownBranch(thread) {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                            Text(branch).lineLimit(1).truncationMode(.middle)
                        }
                        .font(.caption2.monospaced())
                        .foregroundStyle(Color.ccxTextTertiary)
                        .contentTransition(.opacity)
                        .animation(.snappy, value: branch)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("thread.branch")
                    }
                }
                .onTapGesture { renaming = .thread(id: thread.id, title: thread.title) }
            }
            if let ctx = statusline?.contextPct {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showStats = true } label: { ContextRing(percent: ctx) }
                        .accessibilityLabel("Context \(Format.pct(ctx))")
                        .accessibilityIdentifier("thread.context")
                        .popover(isPresented: $showStats) {
                            if let statusline {
                                StatuslineText(statusline: statusline, stale: store.isOffline)
                                    .padding(CCXSpace.s16)
                                    .presentationCompactAdaptation(.popover)
                            }
                        }
                }
                ToolbarSpacer(.fixed, placement: .topBarTrailing)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button(tab == .chat ? "Terminal" : "Chat",
                           systemImage: tab == .chat ? "apple.terminal" : "bubble.left.and.text.bubble.right") {
                        withAnimation(.snappy) { tab = tab == .chat ? .terminal : .chat }
                    }
                    .accessibilityIdentifier("thread.toggleTerminal")
                    Button("Background tasks", systemImage: "square.stack.3d.up") { sheet = .background(threadId: thread.id) }
                    if !thread.isUnmanaged {
                        let terminals = store.state.terminals(forThread: thread.id)
                        let ports = terminals.flatMap(\.ports)
                        Button(terminals.isEmpty ? "Terminals" : "Terminals (\(terminals.count))",
                               systemImage: "apple.terminal.on.rectangle") { showTerminals = true }
                            .accessibilityIdentifier("thread.terminals")
                        if !ports.isEmpty {
                            Text("Listening on \(ports.map(String.init).joined(separator: ", "))")
                        }
                    }
                    if !agents.isEmpty {
                        Section("Subagents") {
                            ForEach(agents) { agent in
                                Button(agent.label, systemImage: "diamond") {
                                    sheet = .agent(threadId: thread.id, toolUseId: agent.id)
                                }
                            }
                        }
                    }
                    if showsLanes(thread) {
                        Section("Lanes") {
                            ForEach(store.state.lanes(forThread: thread.id)) { lane in
                                Button("\(lane.repoName) · \(lane.isDetached ? "detached" : lane.branch)",
                                       systemImage: "arrow.triangle.branch") {
                                    laneTerminal = lane
                                }
                            }
                        }
                    }
                    if thread.canFork == true {
                        // Hidden until there is a conversation to fork (QA Q6).
                        Button("Fork conversation", systemImage: "arrow.triangle.branch") {
                            Task {
                                if let id = await store.fork(thread.id) {
                                    router.openThread(id, projectId: thread.projectID)
                                }
                            }
                        }
                        .accessibilityIdentifier("thread.fork")
                    }
                    Section {
                        Button("Rename…", systemImage: "pencil") {
                            renaming = .thread(id: thread.id, title: thread.title)
                        }
                        .accessibilityIdentifier("thread.rename")
                        Button(thread.kind == .terminal && thread.claudeRunning != true ? "End shell…" : "Delete thread…",
                               systemImage: "trash", role: .destructive) {
                            deleting = .thread(id: thread.id, title: thread.title)
                        }
                        .accessibilityIdentifier("thread.delete")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .foregroundStyle(Color.ccxTextPrimary)
                }
                .accessibilityIdentifier("thread.menu")
            }
        }
        .fullScreenCover(item: $laneTerminal) { lane in
            LaneTerminalScreen(lane: lane)
        }
        .sheet(isPresented: $showTerminals) { TerminalsSheet(threadId: thread.id) }
    }

    /// The branch of a thread that has its own worktree (not the project folder), else nil.
    private func ownBranch(_ thread: CcxThread) -> String? {
        guard let branch = thread.branch, !branch.isEmpty, let folder = thread.workingDirectory else { return nil }
        if let repo = store.state.project(thread.projectID)?.repoPath, folder == repo { return nil }
        return branch
    }

    /// Workspace projects (ADR 0003), or any project that has lanes.
    private func showsLanes(_ thread: CcxThread) -> Bool {
        !store.state.lanes(forThread: thread.id).isEmpty
    }

    /// A terminal tab opens on its shell (the chat is there once claude runs in it). Decided once, when the thread is
    /// first known (a deep link can arrive before the snapshot).
    private func applyDefaultTab(_ thread: CcxThread) {
        guard !defaultTabApplied else { return }
        Task { @MainActor in
            guard !defaultTabApplied else { return }
            defaultTabApplied = true
            if let pending = router.pendingTab {
                router.pendingTab = nil
                tab = pending
            } else if thread.kind == .terminal && thread.claudeRunning != true {
                tab = .terminal
            }
        }
    }

    private func consumeDeepLink() {
        if router.pendingSheet == "terminals" {
            router.pendingSheet = nil
            showTerminals = true
        }
        if router.pendingBackgroundSheet {
            router.pendingBackgroundSheet = false
            sheet = .background(threadId: threadId)
        }
        if let agentId = router.pendingAgentId {
            router.pendingAgentId = nil
            sheet = .agent(threadId: threadId, toolUseId: agentId)
        }
    }
}

/// Small ring with the context percentage inside (amber / red at the meter thresholds).
private struct ContextRing: View {
    let percent: Double

    var body: some View {
        let fraction = min(max(percent / 100, 0), 1)
        let color: Color = percent >= CCXMeter.critical ? .ccxMeterCritical : percent >= CCXMeter.warn ? .ccxMeterWarn : .ccxAccentDefault
        ZStack {
            Circle().stroke(Color.ccxBorderDefault, lineWidth: 2.5)
            Circle().trim(from: 0, to: fraction)
                .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            Text("\(Int(percent.rounded()))")
                .font(.system(size: 10, weight: .semibold).monospacedDigit())
                .foregroundStyle(Color.ccxTextPrimary)
        }
        .frame(width: 26, height: 26)
        .animation(.snappy, value: fraction)
    }
}

// MARK: - Chat tab

private struct ChatTab: View {
    let thread: CcxThread
    let showTerminal: () -> Void

    var body: some View {
        ChatTranscriptView(threadId: thread.id, agentId: nil)
            .background(Color.ccxSurfaceBase)
            // Messages fade out well before they reach the translucent title (QA P2: text competed with it): the
            // hard edge keeps a solid backing under the bar, which the soft default let text show through.
            .scrollEdgeEffectStyle(.hard, for: .top)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ComposerArea(thread: thread, selection: .main, showTerminal: showTerminal)
            }
    }
}

/// "Opus 4.5 · ctx 42% · 5h 31% · 7d 12% · $3.84". Missing fields are left out; a value turns amber/red only
/// at `meter.threshold.warn` / `.critical` (patterns §20). Dims when the daemon is offline.
struct StatuslineText: View {
    let statusline: Statusline
    var stale = false

    var body: some View {
        let s = statusline
        let sep = Text(" · ").foregroundStyle(Color.ccxTextTertiary)
        var parts: [Text] = []
        if let model = s.model { parts.append(Text(model).foregroundStyle(Color.ccxTextSecondary)) }
        if let v = s.contextPct { parts.append(metric("ctx", v)) }
        if let v = s.limit5HPct { parts.append(metric("5h", v)) }
        if let v = s.limit7DPct { parts.append(metric("7d", v)) }
        if let cost = s.costUsd { parts.append(Text(Format.usd(cost)).foregroundStyle(Color.ccxTextSecondary)) }
        let line = parts.dropFirst().reduce(parts.first ?? Text("")) { Text("\($0)\(sep)\($1)") }
        return line
            .font(CCXFont.monoId)
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .contentTransition(.numericText())
            .opacity(stale ? CCXOpacity.stale : 1)
            .animation(.snappy, value: Format.statusline(s))
            .accessibilityLabel(Format.statusline(s))
    }

    private func metric(_ name: String, _ v: Double) -> Text {
        let color: Color = v >= CCXMeter.critical ? .ccxMeterCritical : v >= CCXMeter.warn ? .ccxMeterWarn : .ccxTextSecondary
        let value = Text(Format.pct(v)).foregroundStyle(color)
        return Text("\(Text(name).foregroundStyle(Color.ccxTextTertiary)) \(value)")
    }
}
