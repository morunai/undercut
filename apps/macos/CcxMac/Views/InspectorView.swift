import SwiftUI

/// Right panel: the thread's subagents and background shells (SPEC §5 agent strip + background panel) and a read-only
/// transcript of the main session or a selected subagent.
struct InspectorView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            Picker("", selection: Binding(get: { model.rightPanel ?? .agents }, set: { model.rightPanel = $0 })) {
                ForEach(RightPanel.allCases) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(10)
            Divider().opacity(0.4)
            if let t = model.selectedThread {
                switch model.rightPanel ?? .agents {
                case .agents: AgentsList(thread: t)
                case .transcript: TranscriptList(threadId: t.id, agentId: selectedAgentClaudeId(t))
                }
            } else {
                Text("Open a thread to see its agents.")
                    .font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.ccxSurfacePanel.opacity(0.6))
    }

    private func selectedAgentClaudeId(_ t: CcxThread) -> String? {
        guard let id = model.selectedAgentId else { return nil }
        return model.store.state.agents.first { $0.id == id && $0.threadID == t.id }?.agentID
    }
}

private struct AgentsList: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let agents = model.store.recentAgents(threadId: thread.id)
        let all = model.store.state.agents(forThread: thread.id)
        ScrollView {
            VStack(alignment: .leading, spacing: 4) {
                AgentRow(title: "Main", subtitle: thread.status.label, symbol: "sparkle",
                         status: nil, threadStatus: thread.status, selected: model.selectedAgentId == nil) {
                    model.selectedAgentId = nil
                    model.rightPanel = .transcript
                }
                if agents.isEmpty {
                    Text("No subagents or background shells in the last hour.")
                        .font(.system(size: 11.5)).foregroundStyle(Chrome.textTertiary)
                        .padding(.horizontal, 8).padding(.top, 8)
                }
                ForEach(agents, id: \.id) { a in
                    AgentRow(title: a.label, subtitle: subtitle(a), symbol: a.kind == .shell ? "apple.terminal" : "diamond",
                             status: a.status, threadStatus: nil, selected: model.selectedAgentId == a.id) {
                        guard a.kind == .subagent else { return }
                        model.selectedAgentId = a.id
                        model.rightPanel = .transcript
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

    private func subtitle(_ a: Agent) -> String {
        let start = a.startedDate
        if a.isLive { return "\(a.status.label) · \(Format.duration(Date().timeIntervalSince(start)))" }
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

/// Read-only transcript (rendered from the session jsonl through the daemon), newest at the bottom.
private struct TranscriptList: View {
    @Environment(AppModel.self) private var model
    var threadId: String
    var agentId: String?

    var body: some View {
        let messages = model.store.transcript(threadId: threadId, agentId: agentId)
        let items = ChatItem.grouped(from: messages)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if agentId != nil {
                        Button { model.selectedAgentId = nil } label: {
                            Label("Back to main", systemImage: "chevron.left").font(.system(size: 11.5))
                        }
                        .buttonStyle(.plain).foregroundStyle(Color.ccxTextLink)
                    }
                    if model.store.hasOlderTranscript(threadId: threadId, agentId: agentId) {
                        Button("Load earlier messages") {
                            Task { await model.store.loadOlderTranscript(threadId: threadId, agentId: agentId) }
                        }
                        .buttonStyle(.plain).font(.system(size: 11.5)).foregroundStyle(Color.ccxTextLink)
                        .frame(maxWidth: .infinity)
                    }
                    if items.isEmpty {
                        Text("No messages yet.").font(.system(size: 12)).foregroundStyle(Chrome.textTertiary)
                    }
                    ForEach(items) { item in
                        TranscriptItemView(item: item).id(item.id)
                    }
                }
                .padding(12)
            }
            // Follow new messages at the end (loading an earlier page must not jump to the bottom).
            .onChange(of: items.last?.id) { _, _ in
                if let last = items.last { proxy.scrollTo(last.id, anchor: .bottom) }
            }
            .onAppear { if let last = items.last { proxy.scrollTo(last.id, anchor: .bottom) } }
        }
        .task(id: "\(threadId)|\(agentId ?? "")|\(model.store.connectionEpoch)") {
            await model.store.loadTranscript(threadId: threadId, agentId: agentId)
        }
    }
}

private struct TranscriptItemView: View {
    var item: ChatItem

    var body: some View {
        switch item {
        case .user(let m):
            Text(m.text ?? "")
                .font(.system(size: 12.5))
                .foregroundStyle(Chrome.textPrimary)
                .textSelection(.enabled)
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.07)))
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .assistant(let m):
            Text(LocalizedStringKey(m.text ?? ""))
                .font(.system(size: 12.5))
                .foregroundStyle(Chrome.textPrimary)
                .textSelection(.enabled)
        case .activity(_, let items):
            HStack(spacing: 6) {
                Image(systemName: "wrench.and.screwdriver").font(.system(size: 10))
                Text(ChatItem.activitySummary(items)).font(.system(size: 11.5))
            }
            .foregroundStyle(Chrome.textTertiary)
        case .boundary:
            HStack { Rectangle().fill(Chrome.hairline).frame(height: 1); Text("Context compacted").font(.system(size: 10.5)); Rectangle().fill(Chrome.hairline).frame(height: 1) }
                .foregroundStyle(Chrome.textTertiary)
        case .note(let m):
            Text(m.noteText).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
        case .tool(let use, _):
            Text("\(use.name ?? "Tool") \(ToolSummary.summary(toolName: use.name ?? "", input: use.inputValue))")
                .font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Chrome.textTertiary).lineLimit(2)
        default:
            EmptyView()
        }
    }
}
