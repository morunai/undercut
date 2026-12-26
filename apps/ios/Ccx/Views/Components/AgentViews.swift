import SwiftUI

/// The small mark of a thread that runs another agent than Claude. Threads of Claude have none.
struct AgentMark: View {
    let agent: String
    var font = Font.caption2
    var color = Color.ccxTextTertiary

    var body: some View {
        Image(systemName: CodingAgent.symbol(agent))
            .font(font.weight(.semibold))
            .foregroundStyle(color)
            .fixedSize()
            .accessibilityLabel(CodingAgent.name(agent))
    }
}

/// An agent at work: Claude's own mark, and three quiet dots for any other.
struct WorkingMark: View {
    private let agent: String?
    private let size: CGFloat
    private let style: Font.TextStyle
    @ScaledMetric private var dots: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// `agent`: `CcxThread.otherAgent`.
    init(agent: String?, size: CGFloat, relativeTo style: Font.TextStyle = .footnote) {
        (self.agent, self.size, self.style) = (agent, size, style)
        _dots = ScaledMetric(wrappedValue: size * 0.8, relativeTo: style)
    }

    var body: some View {
        if agent == nil {
            ClaudeSpark(size: size, relativeTo: style)
        } else {
            Image(systemName: "ellipsis")
                .font(.system(size: dots, weight: .bold))
                .foregroundStyle(Color.ccxTextSecondary)
                .symbolEffect(.variableColor.iterative, options: .repeat(.continuous), isActive: !reduceMotion)
                .accessibilityHidden(true)
        }
    }
}

/// Claude | Codex: who works in a new thread of this project, remembered for it. Nothing where there is only Claude. An agent
/// that cannot start now is greyed, with the reason below.
struct AgentSwitch: View {
    @Environment(AppStore.self) private var store
    let projectId: String

    var body: some View {
        let others = store.otherAgents
        if !others.isEmpty {
            let chosen = store.newThreadAgent(projectId)
            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                HStack(spacing: 0) {
                    segment(CodingAgent.claude, chosen: chosen == CodingAgent.claude)
                    ForEach(others, id: \.id) { segment($0.id, chosen: chosen == $0.id, ready: $0.ready, reason: $0.reason) }
                }
                .background(Color.ccxFillHover, in: .capsule)
                .overlay(Capsule().strokeBorder(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Agent for new threads")
                ForEach(others.filter { !$0.ready }, id: \.id) { agent in
                    Text(agent.reason ?? "\(agent.name) isn't ready.")
                        .font(CCXFont.meta)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, CCXSpace.s12)
                        .accessibilityIdentifier("agent.reason")
                }
            }
            .sensoryFeedback(.selection, trigger: chosen)
        }
    }

    private func segment(_ id: String, chosen: Bool, ready: Bool = true, reason: String? = nil) -> some View {
        Button { withAnimation(.snappy(duration: 0.2)) { store.chooseAgent(id, projectId: projectId) } } label: {
            HStack(spacing: CCXSpace.s6) {
                Image(systemName: CodingAgent.symbol(id)).imageScale(.small)
                Text(CodingAgent.name(id)).lineLimit(1).minimumScaleFactor(0.8)
            }
            .font(.subheadline.weight(chosen ? .semibold : .medium))
            .foregroundStyle(chosen ? Color.ccxTextPrimary : Color.ccxTextSecondary)
            .padding(.horizontal, CCXSpace.s8)
            // iOS draws a sheet that is not full height a little smaller: still 44 pt then.
            .frame(maxWidth: .infinity, minHeight: Metrics.minTap + CCXSpace.s2)
            .background { if chosen { Capsule().fill(Color.ccxFillSelected).padding(3) } }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(!ready)
        .opacity(ready ? 1 : 0.45)
        .accessibilityHint(ready ? "" : reason ?? "")
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier("agent.\(id)")
    }
}

/// "Continue in Codex…" for a thread's menus: one item per agent that can go on with its work. While one has not got it yet,
/// the way back.
struct HandoffMenuItems: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let open: (HandoffTarget) -> Void

    var body: some View {
        ForEach(store.handoffTargets(thread), id: \.id) { agent in
            Button { open(HandoffTarget(threadId: thread.id, to: agent.id)) } label: {
                Label("Continue in \(agent.name)…", systemImage: CodingAgent.symbol(agent.id))
                if !agent.ready, let reason = agent.reason { Text(reason) }
            }
            .disabled(!agent.ready || store.isOffline)
            .accessibilityIdentifier("thread.handoff.\(agent.id)")
        }
        if let handoff = thread.unfinishedHandoff {
            Button { Task { await store.undoHandoff(thread) } } label: {
                Label("Back to \(CodingAgent.name(handoff.from))", systemImage: "arrow.uturn.backward")
            }
            .disabled(store.isOffline)
            .accessibilityIdentifier("thread.handoff.undo")
        }
    }
}

/// A thread to give to another agent, by its id.
struct HandoffTarget: Hashable, Identifiable {
    let threadId: String
    let to: String
    var id: Self { self }
}
