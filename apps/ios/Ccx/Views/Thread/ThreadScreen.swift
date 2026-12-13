import SwiftUI

enum AgentSelection: Hashable, Sendable {
    case main
    case agent(String)

    var agentId: String? {
        if case .agent(let id) = self { return id }
        return nil
    }
}

/// Thread screen: glass header + agent strip, swipeable chat per agent,
/// floating composer, and a glass tab bar (Chat / Terminal).
struct ThreadScreen: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    let threadId: String

    @State private var tab: ThreadTab = .chat
    @State private var selection: AgentSelection = .main
    @State private var showBackground = false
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
        TabView(selection: $tab) {
            Tab("Chat", systemImage: "text.bubble", value: ThreadTab.chat) {
                ChatTab(thread: thread, selection: $selection)
            }
            Tab("Terminal", systemImage: "apple.terminal", value: ThreadTab.terminal) {
                TerminalPane(target: .thread(thread.id),
                             unavailableReason: thread.isUnmanaged ? "Started outside ccx: there is no tmux window to attach to." : nil)
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .navigationTitle(thread.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar {
            if showsLanes(thread) {
                ToolbarItem(placement: .topBarTrailing) {
                    LanesMenu(thread: thread) { laneTerminal = $0 }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                BackgroundToolbarButton(threadId: thread.id) { showBackground = true }
            }
        }
        .sheet(isPresented: $showBackground) {
            BackgroundSheet(threadId: thread.id)
        }
        .fullScreenCover(item: $laneTerminal) { lane in
            LaneTerminalScreen(lane: lane)
        }
    }

    /// Workspace projects (ADR 0003), or any project that has lanes.
    private func showsLanes(_ thread: CcxThread) -> Bool {
        store.state.project(thread.projectID)?.isWorkspace == true || !store.state.lanes(forThread: thread.id).isEmpty
    }

    private func consumeDeepLink() {
        if router.pendingBackgroundSheet {
            router.pendingBackgroundSheet = false
            showBackground = true
        }
        if let agentId = router.pendingAgentId {
            router.pendingAgentId = nil
            selection = .agent(agentId)
        }
        if let pendingTab = router.pendingTab {
            router.pendingTab = nil
            tab = pendingTab
        }
    }
}

private struct BackgroundToolbarButton: View {
    @Environment(AppStore.self) private var store
    let threadId: String
    let action: () -> Void

    var body: some View {
        let running = store.runningAgents(threadId: threadId).count
        Button(action: action) {
            HStack(spacing: CCXSpace.s4) {
                Image(systemName: "square.stack.3d.up")
                Text("\(running)")
                    .font(CCXFont.label.monospacedDigit())
                    .contentTransition(.numericText())
            }
            .padding(.horizontal, CCXSpace.s4)
        }
        .accessibilityLabel("Background, \(running) running")
        .animation(Animation.snappy, value: running)
    }
}

// MARK: - Chat tab

private struct ChatTab: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    @Binding var selection: AgentSelection

    var body: some View {
        let agents = store.stripAgents(threadId: thread.id)
        TabView(selection: $selection) {
            ChatTranscriptView(threadId: thread.id, agentId: nil)
                .tag(AgentSelection.main)
            ForEach(agents) { agent in
                // Transcripts are keyed by the Claude agent id; a `starting` agent has none yet.
                ChatTranscriptView(threadId: thread.id, agentId: agent.agentID, pendingAgent: agent.agentID == nil)
                    .tag(AgentSelection.agent(agent.id))
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .background(Color.ccxSurfaceBase)
        .safeAreaInset(edge: .top, spacing: 0) {
            ThreadHeader(thread: thread, statusline: store.state.statuslines[thread.id],
                         agents: agents, selection: $selection)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ComposerArea(thread: thread, selection: selection)
        }
        .onChange(of: agents.map(\.id)) { _, ids in
            // Keep the selection valid if a subagent drops out of the strip.
            if let id = selection.agentId, !ids.contains(id) { selection = .main }
        }
    }
}

// MARK: - Header

private struct ThreadHeader: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let statusline: Statusline?
    let agents: [Agent]
    @Binding var selection: AgentSelection

    var body: some View {
        GlassEffectContainer(spacing: CCXSpace.s8) {
            VStack(spacing: CCXSpace.s8) {
                HStack(spacing: CCXSpace.s12) {
                    StatusIndicator(status: thread.status, size: Metrics.headerStatusIcon)
                        .accessibilityIdentifier("thread.status")
                        .accessibilityValue(thread.status.rawValue)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(thread.title)
                            .font(.headline)
                            .foregroundStyle(Color.ccxTextPrimary)
                            .lineLimit(1)
                        if let parent = thread.parentThreadID.flatMap(store.state.thread) {
                            Text("↳ from \(parent.title)\(thread.forkPointMessageIndex.map { " · #\($0)" } ?? "")")
                                .font(CCXFont.meta)
                                .foregroundStyle(Color.ccxTextTertiary)
                                .lineLimit(1)
                        }
                        // Meters only when the backend reported them (API / Bedrock / GLM may report none).
                        if let statusline, statusline.hasAnyMeter {
                            StatuslineText(statusline: statusline, stale: store.isOffline)
                        } else {
                            Text(thread.locationLabel)
                                .font(CCXFont.monoId)
                                .foregroundStyle(Color.ccxTextTertiary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s12 - 2)
                .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.xl))

                AgentStrip(threadStatus: thread.status, agents: agents, selection: $selection)
            }
        }
        .padding(.horizontal, CCXSpace.s12)
        .padding(.bottom, CCXSpace.s8)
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

// MARK: - Agent strip

/// Segmented strip: main + each subagent. Tapping selects; the chat below is
/// a paged TabView, so swiping moves the selection too.
private struct AgentStrip: View {
    let threadStatus: ThreadStatus
    let agents: [Agent]
    @Binding var selection: AgentSelection
    @Namespace private var pill

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: CCXSpace.s2) {
                    segment(.main, label: "main", dot: AgentStatusDot(threadStatus: threadStatus))
                    ForEach(agents) { a in
                        segment(.agent(a.id), label: a.label, dot: AgentStatusDot(status: a.status))
                    }
                }
                .padding(CCXSpace.s4)
            }
            .onChange(of: selection) { _, new in
                withAnimation(Animation.snappy) { proxy.scrollTo(new, anchor: .center) }
            }
        }
        .glassEffect(.regular, in: .capsule)
    }

    private func segment(_ value: AgentSelection, label: String, dot: AgentStatusDot) -> some View {
        let selected = selection == value
        return Button {
            withAnimation(Animation.snappy) { selection = value }
        } label: {
            HStack(spacing: CCXSpace.s4 + 2) {
                dot
                Text(label)
                    .font(.footnote.weight(selected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(selected ? Color.ccxTextPrimary : Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s12)
            .padding(.vertical, CCXSpace.s8 - 1)
            .background {
                if selected {
                    // Selection is the one accent (patterns §0.3, §22).
                    Capsule()
                        .fill(Color.ccxAccentTint)
                        .stroke(Color.ccxAccentDefault, lineWidth: Metrics.hairline)
                        .matchedGeometryEffect(id: "selected", in: pill)
                }
            }
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .id(value)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
