import SwiftUI

/// The small mark of a thread that runs another agent than Claude. Threads of Claude have none.
struct AgentMark: View {
    var agent: String
    var size: CGFloat = 8.5
    var color: Color = SB.faint

    var body: some View {
        Image(systemName: CodingAgent.symbol(agent))
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(color)
            .fixedSize()
            .help("Runs \(CodingAgent.name(agent))")
            .accessibilityLabel(CodingAgent.name(agent))
    }
}

/// Claude | Codex: who works in a new thread of this project, remembered for it. Nothing where there is only Claude. An agent
/// that cannot start now is greyed, with the reason below.
struct AgentSwitch: View {
    @Environment(AppModel.self) private var model
    var projectId: String
    var alignment: HorizontalAlignment = .center

    var body: some View {
        let others = model.otherAgents
        if !others.isEmpty {
            let chosen = model.newThreadAgent(projectId)
            VStack(alignment: alignment, spacing: 6) {
                HStack(spacing: 2) {
                    segment(CodingAgent.claude, chosen: chosen == CodingAgent.claude)
                    ForEach(others, id: \.id) { segment($0.id, chosen: chosen == $0.id, ready: $0.ready, reason: $0.reason) }
                }
                .padding(2)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.05)))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.white.opacity(0.07)))
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Agent for new threads")
                ForEach(others.filter { !$0.ready }, id: \.id) { agent in
                    Text(agent.reason ?? "\(agent.name) isn't ready.")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                        .multilineTextAlignment(alignment == .leading ? .leading : .center)
                        // No fixedSize: measured at no width at all, it would ask for a window as high as a line per letter.
                        .frame(maxWidth: 440, alignment: alignment == .leading ? .leading : .center)
                }
            }
            .task { await model.store.refreshAgents() }
        }
    }

    private func segment(_ id: String, chosen: Bool, ready: Bool = true, reason: String? = nil) -> some View {
        Button { model.chooseAgent(id, projectId: projectId) } label: {
            HStack(spacing: 5) {
                Image(systemName: CodingAgent.symbol(id)).font(.system(size: id == CodingAgent.claude ? 10.5 : 9, weight: .semibold))
                Text(CodingAgent.name(id)).font(.system(size: 12, weight: .medium))
            }
            .foregroundStyle(chosen ? Chrome.textPrimary : Chrome.textSecondary)
            .frame(minWidth: 84, minHeight: 22)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(chosen ? Color.white.opacity(0.13) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!ready)
        .opacity(ready ? 1 : 0.45)
        .help(ready ? "New threads in this project start with \(CodingAgent.name(id))" : reason ?? "")
        .accessibilityAddTraits(chosen ? .isSelected : [])
        .accessibilityIdentifier("agent.\(id)")
    }
}

/// "Continue in Codex…" for a thread's menus: one item per agent that can go on with its work. While one has not got it yet,
/// the way back.
struct HandoffMenuItems: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        ForEach(model.handoffTargets(thread), id: \.id) { agent in
            Button("Continue in \(agent.name)…") { model.sheet = .handoff(thread.id, to: agent.id) }
                .disabled(!agent.ready)
                .help(agent.reason ?? "")
        }
        if let handoff = thread.unfinishedHandoff {
            Button("Back to \(CodingAgent.name(handoff.from))") { model.undoHandoff(thread) }
        }
    }
}

/// A handoff that did not get through. The new agent has the thread but not the text, or the thread is back with the first one.
struct HandoffFailedBanner: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    var handoff: ThreadHandoff

    var body: some View {
        Banner(symbol: "exclamationmark.triangle", tint: .ccxStatusFailedDot, title: "\(CodingAgent.name(handoff.to)) didn't take over",
               detail: handoff.error ?? "The conversation with \(CodingAgent.name(handoff.from)) is unchanged.") {
            if thread.agentId == handoff.to {
                Button("Try Again") { model.retryHandoff(thread) }.buttonStyle(SecondaryButtonStyle())
                Button("Back to \(CodingAgent.name(handoff.from))") { model.undoHandoff(thread) }.buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier("handoff.undo")
            } else {
                Button("Try Again") { model.retryHandoff(thread) }.buttonStyle(PrimaryButtonStyle())
            }
            CardCloseButton { model.dismissHandoff(thread) }
        }
        .accessibilityIdentifier("banner.handoff")
    }
}
