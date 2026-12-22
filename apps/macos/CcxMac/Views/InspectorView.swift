import SwiftUI

/// Subagents and background shells for the focused pane. Transcripts open in Chat.
struct InspectorView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            Text("Agents")
                .font(.system(size: 13, weight: .semibold)).foregroundStyle(Chrome.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16).frame(height: 40)
            Divider().opacity(0.4)
            if let t = model.activeThread {
                AgentsList(thread: t)
            } else {
                Text("Open a thread to see its agents.")
                    .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.ccxSurfacePanel.opacity(0.6))
    }
}

private struct AgentsList: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let selected = model.chatAgent(for: thread)
        let agents = model.store.recentAgents(threadId: thread.id)
        let all = model.store.state.agents(forThread: thread.id)
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                AgentRow(title: "Main", subtitle: thread.status.label, symbol: "sparkle",
                         status: nil, threadStatus: thread.status, selected: model.showsChat(thread) && selected == nil) {
                    model.showChat(thread)
                }
                .disabled(!thread.canShowChat)
                if agents.isEmpty {
                    Text("No subagents or background shells in the last hour.")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                        .padding(.horizontal, 8).padding(.top, 8)
                }
                ForEach(agents, id: \.id) { a in
                    if a.isLive {
                        TimelineView(.aligned(every: 1)) { ctx in row(a, selected: selected?.id == a.id, now: ctx.date) }
                    } else {
                        row(a, selected: selected?.id == a.id, now: .now)
                    }
                }
                let done = all.count { $0.status == .done }, failed = all.count { $0.status == .failed }
                if done + failed > 0 {
                    Text("\(done) finished\(failed > 0 ? " · \(failed) failed" : "")")
                        .font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
                        .padding(.horizontal, 8).padding(.top, 6)
                }
            }
            .padding(8)
        }
    }

    private func row(_ a: Agent, selected: Bool, now: Date) -> some View {
        AgentRow(title: a.label, subtitle: subtitle(a, now: now), symbol: a.kind == .shell ? "apple.terminal" : "diamond",
                 status: a.status, threadStatus: nil, selected: selected) {
            model.showChat(thread, agent: a)
        }
        .disabled(!thread.canShowChat || a.kind != .subagent)
    }

    private func subtitle(_ a: Agent, now: Date) -> String {
        let start = a.startedDate
        if a.isLive { return "\(a.status.label) · \(Format.duration(now.timeIntervalSince(start)))" }
        let end = a.endedDate ?? start
        return "\(a.status.label) · took \(Format.duration(end.timeIntervalSince(start)))"
    }
}

private struct AgentRow: View {
    var title: String
    var subtitle: String
    var symbol: String
    var status: AgentStatus?
    var threadStatus: ThreadStatus?
    var selected: Bool
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: symbol).font(.system(size: 11)).foregroundStyle(Chrome.textSecondary).frame(width: 16)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
                        .help(title)
                    Text(subtitle).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary).lineLimit(1)
                }
                Spacer()
                if let status {
                    Circle().fill(status.ccxStatus.dot).frame(width: 6, height: 6)
                } else if let threadStatus {
                    StatusDot(status: threadStatus, size: 6)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(selected ? Color.white.opacity(0.09) : hover ? Color.white.opacity(0.04) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}
