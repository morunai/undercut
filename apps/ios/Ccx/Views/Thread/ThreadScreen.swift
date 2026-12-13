import SwiftUI

enum AgentSelection: Hashable, Sendable {
    case main
    case agent(String)

    var agentId: String? {
        if case .agent(let id) = self { return id }
        return nil
    }
}

/// Thread screen: compact native nav bar (title + one small status line, context ring, "…" menu),
/// the main chat with a floating composer; a nav-bar icon flips to the terminal (no bottom tab bar).
/// Subagents and background shells live behind the "…" menu / background sheet instead of a strip.
struct ThreadScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    let threadId: String

    @State private var tab: ThreadTab = .chat
    @State private var showBackground = false
    @State private var showStats = false
    @State private var openAgent: Agent?
    @State private var laneTerminal: Lane?

    var body: some View {
        Group {
            if let thread = store.state.thread(threadId) {
                content(thread)
            } else if store.isOffline {
                OfflineView()
            } else if store.hasLoaded {
                ContentUnavailableView("Thread not found", systemImage: "questionmark.bubble")
            } else {
                ProgressView()
            }
        }
        .background(Color.ccxSurfaceBase)
        .onAppear(perform: consumeDeepLink)
    }

    private func content(_ thread: CcxThread) -> some View {
        let statusline = store.state.statuslines[thread.id]
        let agents = store.stripAgents(threadId: thread.id)
        return Group {
            switch tab {
            case .chat:
                ChatTab(thread: thread)
            case .terminal:
                TerminalPane(target: .thread(thread.id),
                             unavailableReason: thread.isUnmanaged ? "Started outside ccx: there is no tmux window to attach to." : nil)
            }
        }
        .navigationTitle(thread.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(thread.title)
                        .font(.headline)
                        .foregroundStyle(Color.ccxTextPrimary)
                        .lineLimit(1)
                    subtitle(thread, agents: agents)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("thread.title")
            }
            ToolbarItem(placement: .topBarTrailing) {
                // Chat ⇄ Terminal: one small icon instead of a bottom tab bar.
                Button {
                    withAnimation(Animation.snappy) { tab = tab == .chat ? .terminal : .chat }
                } label: {
                    Image(systemName: tab == .chat ? "apple.terminal" : "bubble.left.and.text.bubble.right")
                }
                .accessibilityLabel(tab == .chat ? "Show terminal" : "Show chat")
                .accessibilityIdentifier("thread.toggleTerminal")
            }
            if let ctx = statusline?.contextPct {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showStats = true } label: { ContextRing(percent: ctx) }
                        .accessibilityLabel("Context \(Format.pct(ctx))")
                        .popover(isPresented: $showStats) {
                            if let statusline {
                                StatuslineText(statusline: statusline, stale: store.isOffline)
                                    .padding(CCXSpace.s16)
                                    .presentationCompactAdaptation(.popover)
                            }
                        }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Background tasks", systemImage: "square.stack.3d.up") { showBackground = true }
                    if !agents.isEmpty {
                        Section("Subagents") {
                            ForEach(agents) { agent in
                                Button(agent.label, systemImage: "diamond") { openAgent = agent }
                            }
                        }
                    }
                    if showsLanes(thread) {
                        Section("Lanes") {
                            ForEach(store.state.lanes(forThread: thread.id)) { lane in
                                Button("\(lane.repo) @ \(lane.branch)", systemImage: "arrow.triangle.branch") {
                                    laneTerminal = lane
                                }
                            }
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .accessibilityIdentifier("thread.menu")
            }
        }
        .sheet(isPresented: $showBackground) {
            BackgroundSheet(threadId: thread.id)
        }
        .sheet(item: $openAgent) { agent in
            NavigationStack {
                ChatTranscriptView(threadId: thread.id, agentId: agent.agentID, pendingAgent: agent.agentID == nil)
                    .background(Color.ccxSurfaceBase)
                    .navigationTitle(agent.label)
                    .navigationBarTitleDisplayMode(.inline)
            }
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .fullScreenCover(item: $laneTerminal) { lane in
            LaneTerminalScreen(lane: lane)
        }
    }

    /// One small line under the title: status, then background work or where claude runs.
    private func subtitle(_ thread: CcxThread, agents: [Agent]) -> some View {
        let running = store.runningAgents(threadId: thread.id).count
        var parts: [String] = [thread.status.label]
        if running > 0 { parts.append(running == 1 ? "1 background task" : "\(running) background tasks") }
        else if thread.isUnmanaged { parts.append("outside ccx") }
        return Text(parts.joined(separator: " · "))
            .font(CCXFont.meta)
            .foregroundStyle(thread.status == .needsInput ? Color.ccxStatusNeedsInputFg : Color.ccxTextTertiary)
            .lineLimit(1)
            .contentTransition(.numericText())
            .onTapGesture { if running > 0 { showBackground = true } }
    }

    /// Workspace projects (ADR 0003), or any project that has lanes.
    private func showsLanes(_ thread: CcxThread) -> Bool {
        !store.state.lanes(forThread: thread.id).isEmpty
    }

    private func consumeDeepLink() {
        if router.pendingBackgroundSheet {
            router.pendingBackgroundSheet = false
            showBackground = true
        }
        if let agentId = router.pendingAgentId {
            router.pendingAgentId = nil
            openAgent = store.stripAgents(threadId: threadId).first { $0.id == agentId }
        }
        if let pendingTab = router.pendingTab {
            router.pendingTab = nil
            tab = pendingTab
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

    var body: some View {
        ChatTranscriptView(threadId: thread.id, agentId: nil)
            .background(Color.ccxSurfaceBase)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                ComposerArea(thread: thread, selection: .main)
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
