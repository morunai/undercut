import SwiftUI

enum AgentSelection: Hashable, Sendable {
    case main
    case agent(String)

    var agentId: String? {
        if case .agent(let id) = self { return id }
        return nil
    }
}

/// Thread screen, like the Claude app's Claude Code view: native nav bar (back, title, terminals, "…"), the chat
/// with a floating composer; the terminal button lists Claude's terminal and the others, and in Claude's terminal the same
/// button leads back to the chat. Tool calls, agents and background tasks open bottom sheets (`ChatSheet`).
struct ThreadScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    let threadId: String

    @State private var tab: ThreadTab = .chat
    @State private var width: CGFloat?
    @State private var sheet: ChatSheet?
    @State private var laneTerminal: Lane?
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?
    @State private var defaultTabApplied = false
    @State private var showTerminals = false
    @State private var auxTerminal: AuxTerminal?
    @State private var openingTerminal = false
    @State private var forking = false
    @State private var handingOver: HandoffTarget?

    var body: some View {
        Group {
            if let thread = store.state.thread(threadId) {
                content(thread)
            } else if store.isOffline {
                OfflineView()
            } else if deleting != nil {
                Color.clear // just deleted: its receipt is up
            } else if store.hasLoaded {
                ContentUnavailableView {
                    Label("Thread not found", systemImage: "questionmark.bubble")
                } description: {
                    Text("It was deleted on your Mac.")
                } actions: {
                    Button("Back to Threads") { if !router.path.isEmpty { router.path.removeLast() } }
                        .buttonStyle(.glass)
                }
            } else {
                ProgressView()
            }
        }
        .background(Color.ccxSurfaceBase)
        .safeAreaInset(edge: .top, spacing: 0) { ConnectionBanner() }
        .environment(\.openChatSheet, { opened in
            // The keyboard goes with the chat; it does not come back when the sheet closes.
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            sheet = opened
        })
        .environment(\.openHandoff, { target in
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            handingOver = target
        })
        .sheet(item: $sheet) { ChatSheetHost(root: $0) }
        .sheet(item: $handingOver) { HandoffSheet(target: $0) }
        .manageActions(renaming: $renaming, deleting: $deleting) { _ in
            if router.path.last == .thread(threadId) { router.path.removeLast() }
        }
        .onAppear(perform: consumeDeepLink)
        .onDisappear { store.forgetAnswer(in: threadId) }
        // Opened from a notification while something lies over it: show what it is about.
        .onChange(of: router.arrivals) {
            (sheet, laneTerminal, renaming, deleting) = (nil, nil, nil, nil)
            (showTerminals, auxTerminal, handingOver) = (false, nil, nil)
            if let t = store.state.thread(threadId), t.status == .needsInput { tab = .chat }
            takeHandoff()
        }
    }

    /// "Continue in Codex…" was tapped in a notification.
    private func takeHandoff() {
        guard let agent = router.pendingHandoff else { return }
        router.pendingHandoff = nil
        handingOver = HandoffTarget(threadId: threadId, to: agent)
    }

    private func content(_ thread: CcxThread) -> some View {
        let _ = applyDefaultTab(thread)
        let statusline = store.statusline(thread.id)
        let hasLimits = thread.otherAgent.map { agent in store.state.agentLimits(now: .now).contains { $0.agent == agent } }
            ?? (store.state.accountLimits(now: .now) != (nil, nil))
        let agents = store.stripAgents(threadId: thread.id)
        return Group {
            switch tab {
            case .chat:
                ChatTab(thread: thread, showTerminal: { withAnimation(.snappy) { tab = .terminal } })
            case .terminal:
                TerminalPane(target: .thread(thread.id), thread: thread,
                             unavailableReason: thread.isUnmanaged ? "Started outside \(Brand.name), so its terminal can't be shown here." : nil)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: tab) { router.tabs[threadId] = tab }
        .onChange(of: store.isWaiting(thread)) { _, waits in
            if waits { store.forgetAnswer(in: threadId) } else { store.answered(threadId, after: .seconds(1.2)) }
        }
        .navigationTitle(thread.title)
        .navigationBarTitleDisplayMode(.inline)
        // The bar's glass follows what is behind it; the labels on it are light at all times.
        .toolbarColorScheme(.dark, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(alignment: .leading, spacing: 1) {
                    Menu { titleMenu(thread) } label: {
                        HStack(spacing: CCXSpace.s6) {
                            if store.isWorking(thread.id), !store.isOffline {
                                WorkingMark(agent: thread.otherAgent, size: 15, relativeTo: .headline).frame(width: 18).transition(.opacity)
                            } else {
                                ThreadIconView(icon: store.state.icon(thread.id) ?? .of(thread), size: 13, box: 18, color: .ccxTextSecondary)
                            }
                            Text(thread.title)
                                .font(.headline)
                                .foregroundStyle(Color.ccxTextPrimary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(Color.ccxTextTertiary)
                        }
                        // Clear of the one button on its left and the two on its right.
                        .frame(width: width.map { max(120, $0 - 196) }, alignment: .leading)
                        .contentShape(.rect)
                    }
                    .menuTint()
                    .accessibilityLabel(thread.title)
                    .accessibilityValue(thread.status.rawValue)
                    .accessibilityIdentifier("thread.title")
                    let branch = ownBranch(thread), pullRequests = store.state.pullRequests(thread.id)
                    if branch != nil || !pullRequests.isEmpty || thread.otherAgent != nil {
                        HStack(spacing: CCXSpace.s6) {
                            if let agent = thread.otherAgent {
                                HStack(spacing: 3) {
                                    AgentMark(agent: agent)
                                    Text(CodingAgent.name(agent))
                                }
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Color.ccxTextSecondary)
                                .fixedSize()
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("Runs \(CodingAgent.name(agent))")
                                .accessibilityIdentifier("thread.agent")
                            }
                            // The worktree's branch, live (Claude may rename it): only for threads with a folder of their own.
                            if let branch {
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
                            PullRequestBadge(pullRequests: pullRequests, style: .plain)
                        }
                        .padding(.leading, 18 + CCXSpace.s6)
                    }
                }
            }
            if tab == .terminal {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Chat", systemImage: "bubble.left.and.text.bubble.right") { withAnimation(.snappy) { tab = .chat } }
                        .tint(Color.ccxTextPrimary)
                        .accessibilityIdentifier("thread.chat")
                }
                ToolbarSpacer(.fixed, placement: .topBarTrailing)
            } else {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu { terminalMenu(thread) } label: {
                        if openingTerminal {
                            ProgressView().accessibilityLabel("Opening a terminal")
                        } else {
                            Image(systemName: "apple.terminal")
                                .foregroundStyle(Color.ccxTextPrimary)
                                .accessibilityLabel("Terminals")
                        }
                    }
                    .menuTint()
                    .accessibilityIdentifier("thread.terminals")
                }
                ToolbarSpacer(.fixed, placement: .topBarTrailing)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if statusline?.contextTokens != nil || statusline?.contextPct != nil || hasLimits {
                        Button("Usage", systemImage: "gauge.with.dots.needle.33percent") { sheet = .usage(threadId: thread.id) }
                            .accessibilityIdentifier("thread.usage")
                    }
                    Button("Background Tasks", systemImage: "gearshape.2") { sheet = .background(threadId: thread.id) }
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
                                       systemImage: "square.stack.3d.up") {
                                    laneTerminal = lane
                                }
                            }
                        }
                    }
                    HandoffMenuItems(thread: thread) { handingOver = $0 }
                    if thread.canFork == true, store.supports(.fork, thread) {
                        // Hidden until there is a conversation to fork (QA Q6).
                        Button("Fork Conversation", systemImage: "arrow.turn.down.right") {
                            forking = true
                            Task {
                                let id = await store.fork(thread.id)
                                forking = false
                                if let id, router.openThreadId == thread.id { router.openThread(id, projectId: thread.projectID) }
                            }
                        }
                        .disabled(forking || store.isOffline)
                        .accessibilityIdentifier("thread.fork")
                    }
                    Section {
                        Button("Rename…", systemImage: "pencil") {
                            renaming = .thread(id: thread.id, title: thread.title)
                        }
                        .disabled(store.isOffline)
                        .accessibilityIdentifier("thread.rename")
                        Button(thread.kind == .terminal && thread.claudeRunning != true ? "End Shell…" : "Delete Thread…",
                               systemImage: "trash", role: .destructive) {
                            deleting = .thread(id: thread.id, title: thread.title)
                        }
                        .tint(.red)
                        .disabled(store.isOffline)
                        .accessibilityIdentifier("thread.delete")
                    }
                } label: {
                    if forking {
                        ProgressView().accessibilityLabel("Forking")
                    } else {
                        Image(systemName: "ellipsis")
                            .foregroundStyle(Color.ccxTextPrimary)
                            .accessibilityLabel("More")
                    }
                }
                .menuTint()
                .accessibilityIdentifier("thread.menu")
            }
        }
        .fullScreenCover(item: $auxTerminal) { AuxTerminalScreen(terminalId: $0.id) }
        .fullScreenCover(item: $laneTerminal) { lane in
            LaneTerminalScreen(lane: lane)
        }
        .sheet(isPresented: $showTerminals) { TerminalsSheet(threadId: thread.id) }
    }

    /// Claude's own terminal first, then the shells beside it with what they do, and a new one.
    @ViewBuilder private func terminalMenu(_ thread: CcxThread) -> some View {
        Button { withAnimation(.snappy) { tab = .terminal } } label: {
            Label(thread.kind == .terminal ? "Terminal" : "\(thread.agentName)'s Terminal", systemImage: "apple.terminal")
            if let folder = thread.workingDirectory { Text(Format.shortPath(folder)) }
        }
        .accessibilityIdentifier("thread.toggleTerminal")
        if !thread.isUnmanaged {
            let terminals = store.state.terminals(forThread: thread.id)
            Section {
                ForEach(terminals) { t in
                    Button { auxTerminal = t } label: {
                        Label(t.title, systemImage: t.exited == true ? "apple.terminal" : "apple.terminal.fill")
                        Text(t.ports.isEmpty ? t.summary : "Port \(t.ports.map(String.init).joined(separator: ", ")) · \(t.summary)")
                    }
                }
                Button("New Terminal", systemImage: "plus") {
                    openingTerminal = true
                    Task {
                        auxTerminal = await store.createTerminal(threadId: thread.id)
                        openingTerminal = false
                    }
                }
                .disabled(openingTerminal || store.isOffline)
                .accessibilityIdentifier("thread.newTerminal")
                if !terminals.isEmpty {
                    Button("Manage Terminals…", systemImage: "slider.horizontal.3") { showTerminals = true }
                        .accessibilityIdentifier("thread.manageTerminals")
                }
            }
        }
    }

    @ViewBuilder private func titleMenu(_ thread: CcxThread) -> some View {
        Button("Rename…", systemImage: "pencil") { renaming = .thread(id: thread.id, title: thread.title) }
            .disabled(store.isOffline)
        if let branch = thread.branch, !branch.isEmpty {
            Button("Copy Branch Name", systemImage: "arrow.triangle.branch") { UIPasteboard.general.string = branch }
        }
        let pullRequests = store.state.pullRequests(thread.id)
        if !pullRequests.isEmpty { Section { PullRequestMenuItems(pullRequests: pullRequests) } }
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
            } else if let left = router.tabs[threadId], thread.status != .needsInput {
                tab = left
            } else if thread.kind == .terminal && thread.claudeRunning != true {
                tab = .terminal
            }
        }
    }

    private func consumeDeepLink() {
        takeHandoff()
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
struct ContextRing: View {
    let percent: Double

    var body: some View {
        let p = percent
        let fraction = min(max(p / 100, 0), 1)
        let color: Color = p >= CCXMeter.critical ? .ccxMeterCritical : p >= CCXMeter.warn ? .ccxMeterWarn : .ccxMeterFill
        ZStack {
            Circle().stroke(Color.ccxBorderDefault, lineWidth: 2.5)
            Circle().trim(from: 0, to: fraction)
                .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
            // The number once it matters; a tap says it at all times.
            if p >= CCXMeter.warn {
                Text("\(Int(percent.rounded()))")
                    .font(.system(size: 10, weight: .semibold).monospacedDigit())
                    .foregroundStyle(Color.ccxTextPrimary)
            }
        }
        .frame(width: p >= CCXMeter.warn ? 26 : 18, height: p >= CCXMeter.warn ? 26 : 18)
        .animation(.snappy, value: fraction)
    }
}

// MARK: - Chat tab

private struct ChatTab: View {
    let thread: CcxThread
    let showTerminal: () -> Void
    @State private var sends = 0

    var body: some View {
        ChatTranscriptView(threadId: thread.id, agentId: nil, sends: sends)
            .background(Color.ccxSurfaceBase)
            // Messages must not show through the title (QA P2: text competed with it). The page's own colour under the
            // bar, not the hard scroll edge: with that one a device showed the bar's glass buttons light, their labels lost.
            .toolbarBackground(Color.ccxSurfaceBase, for: .navigationBar)
            .toolbarBackgroundVisibility(.visible, for: .navigationBar)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ComposerArea(thread: thread, selection: .main, showTerminal: showTerminal, sent: { sends += 1 })
                    .clearsKeyboard()
            }
    }
}
