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

    var body: some View {
        Group {
            if let thread = store.state.thread(threadId) {
                content(thread)
            } else if store.hasLoaded {
                ContentUnavailableView("Thread not found", systemImage: "questionmark.bubble")
            } else {
                ProgressView()
            }
        }
        .background(Theme.Palette.background)
        .onAppear(perform: consumeDeepLink)
    }

    private func content(_ thread: CcxThread) -> some View {
        TabView(selection: $tab) {
            Tab("Chat", systemImage: "text.bubble", value: ThreadTab.chat) {
                ChatTab(thread: thread, selection: $selection)
            }
            Tab("Terminal", systemImage: "apple.terminal", value: ThreadTab.terminal) {
                TerminalPlaceholderView(thread: thread)
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        .navigationTitle(thread.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                BackgroundToolbarButton(threadId: thread.id) { showBackground = true }
            }
        }
        .sheet(isPresented: $showBackground) {
            BackgroundSheet(threadId: thread.id)
        }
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
            HStack(spacing: Theme.Spacing.xs) {
                Image(systemName: "square.stack.3d.up")
                Text("\(running)")
                    .font(Theme.Typography.captionStrong.monospacedDigit())
                    .contentTransition(.numericText())
            }
            .padding(.horizontal, Theme.Spacing.xs)
        }
        .accessibilityLabel("Background, \(running) running")
        .animation(Theme.Motion.snappy, value: running)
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
                ChatTranscriptView(threadId: thread.id, agentId: agent.id)
                    .tag(AgentSelection.agent(agent.id))
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .background(Theme.Palette.background)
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
        GlassEffectContainer(spacing: Theme.Spacing.sm) {
            VStack(spacing: Theme.Spacing.sm) {
                HStack(spacing: Theme.Spacing.md) {
                    StatusIndicator(status: thread.status, size: 14)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(thread.title)
                            .font(.headline)
                            .foregroundStyle(Theme.Palette.textPrimary)
                            .lineLimit(1)
                        if let parent = thread.parentThreadId.flatMap(store.state.thread) {
                            Text("↳ branched from \(parent.title)")
                                .font(Theme.Typography.caption)
                                .foregroundStyle(Theme.Palette.textTertiary)
                                .lineLimit(1)
                        }
                        if let statusline {
                            StatuslineText(statusline: statusline)
                        } else {
                            Text(thread.branch)
                                .font(Theme.Typography.monoSmall)
                                .foregroundStyle(Theme.Palette.textTertiary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, Theme.Spacing.lg)
                .padding(.vertical, Theme.Spacing.md - 2)
                .glassEffect(.regular, in: .rect(cornerRadius: Theme.Radius.xl))

                AgentStrip(threadStatus: thread.status, agents: agents, selection: $selection)
            }
        }
        .padding(.horizontal, Theme.Spacing.md)
        .padding(.bottom, Theme.Spacing.sm)
    }
}

/// "Opus 4.5 · ctx 42% · 5h 31% · 7d 12% · $3.84", with hot values in the accent.
struct StatuslineText: View {
    let statusline: Statusline

    var body: some View {
        let s = statusline
        let sep = Text(" · ").foregroundStyle(Theme.Palette.textTertiary)
        let model = Text(s.model).foregroundStyle(Theme.Palette.textSecondary)
        let cost = Text(Format.usd(s.costUsd)).foregroundStyle(Theme.Palette.textSecondary)
        Text("\(model)\(sep)\(metric("ctx", s.contextPct))\(sep)\(metric("5h", s.limit5hPct))\(sep)\(metric("7d", s.limit7dPct))\(sep)\(cost)")
            .font(Theme.Typography.monoSmall)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .contentTransition(.numericText())
            .animation(Theme.Motion.snappy, value: s)
            .accessibilityLabel(Format.statusline(s))
    }

    private func metric(_ name: String, _ v: Double) -> Text {
        let value = Text(Format.pct(v)).foregroundStyle(v >= 80 ? Theme.Palette.accent : Theme.Palette.textSecondary)
        return Text("\(Text(name).foregroundStyle(Theme.Palette.textTertiary)) \(value)")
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
                HStack(spacing: Theme.Spacing.xxs) {
                    segment(.main, label: "main",
                            dot: threadStatus == .working ? .running : (threadStatus == .failed ? .failed : .done),
                            symbol: "sparkle")
                    ForEach(agents) { a in
                        segment(.agent(a.id), label: a.label, dot: a.status, symbol: "diamond")
                    }
                }
                .padding(Theme.Spacing.xs)
            }
            .onChange(of: selection) { _, new in
                withAnimation(Theme.Motion.snappy) { proxy.scrollTo(new, anchor: .center) }
            }
        }
        .glassEffect(.regular, in: .capsule)
    }

    private func segment(_ value: AgentSelection, label: String, dot: AgentStatus, symbol: String) -> some View {
        let selected = selection == value
        return Button {
            withAnimation(Theme.Motion.snappy) { selection = value }
        } label: {
            HStack(spacing: Theme.Spacing.xs + 2) {
                AgentStatusDot(status: dot)
                Text(label)
                    .font(.footnote.weight(selected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(selected ? Theme.Palette.textPrimary : Theme.Palette.textSecondary)
            .padding(.horizontal, Theme.Spacing.md)
            .padding(.vertical, Theme.Spacing.sm - 1)
            .background {
                if selected {
                    Capsule()
                        .fill(Theme.Palette.selectionFill)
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
