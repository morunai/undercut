import SwiftUI

/// The Info Panel's list of what works under a thread: agents, workflows by phase, threads below it. A click shows an
/// agent's chat or goes to the thread.
struct LineageSection: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    @State private var showsPrevious = false
    /// What the user opened or closed; else a workflow and a phase are open while something in them runs.
    @State private var folds: [String: Bool] = [:]

    var body: some View {
        let state = model.store.state
        let lineage = Lineage(threadId: thread.id, agents: state.agents(forThread: thread.id), threads: state.threads)
        let shown = model.chatAgent(for: thread)
        if !lineage.isEmpty || shown != nil || state.holdsReport(thread.id) {
            InfoSection(title: "Lineage", note: lineage.running == 0 ? nil : "\(lineage.running) running") {
                if state.holdsReport(thread.id) { HeldReport() }
                if shown != nil {
                    LineageRow(title: "Main", symbol: "sparkle", dot: thread.status.ccxStatus.dot) { model.showChat(thread) }
                        .disabled(!thread.canShowChat)
                }
                // Seconds count only while someone can see them.
                if model.agentsPanelOpen, !lineage.live.isEmpty {
                    TimelineView(.periodic(from: .now, by: 1)) { clock in
                        // Without a stack of its own it can lay the rows over each other.
                        VStack(alignment: .leading, spacing: 1) { rows(lineage.live, shown: shown?.id, now: clock.date) }
                    }
                } else {
                    rows(lineage.live, shown: shown?.id, now: .now)
                }
                if !lineage.previous.isEmpty {
                    PreviousRow(count: lineage.previous.count, failed: lineage.previousFailed, open: showsPrevious) { showsPrevious.toggle() }
                    if showsPrevious {
                        LazyVStack(alignment: .leading, spacing: 1) { rows(lineage.previous, shown: shown?.id, now: .now) }
                    }
                }
            }
        }
    }

    private func rows(_ items: [Lineage.Item], shown: String?, now: Date) -> some View {
        ForEach(items) { item in
            switch item {
            case .agent(let agent): agentRow(agent, shown: shown, now: now)
            case .thread(let child): threadRow(child, now: now)
            case .workflow(let run): workflowRows(run, shown: shown, now: now)
            }
        }
    }

    private func agentRow(_ a: Agent, indent: CGFloat = 0, shown: String?, now: Date) -> some View {
        LineageRow(title: a.label, detail: a.isLive ? a.doing : nil, symbol: a.kind == .shell ? "apple.terminal" : "sparkle",
                   dot: a.status.ccxStatus.dot, trailing: Self.time(from: a.startedAt, to: a.endedAt, now: now),
                   failed: a.status == .failed, indent: indent, selected: shown == a.id) {
            model.showChat(thread, agent: a)
        }
        .disabled(!thread.canShowChat || a.kind != .subagent)
        .accessibilityValue(a.status.label)
    }

    private func threadRow(_ t: CcxThread, now: Date) -> some View {
        LineageRow(title: t.title, detail: t.status == .needsInput ? "Waiting for you" : t.status == .working ? t.statusNote : nil,
                   symbol: "bubble.left", dot: t.status.ccxStatus.dot,
                   trailing: t.status == .working || t.status == .needsInput ? "" : Self.ago(t.updatedAt, now: now),
                   failed: t.status == .failed, attention: t.status == .needsInput) {
            model.goToThread(t.id)
        }
        .accessibilityValue(t.status.label)
        .accessibilityHint("Opens the thread")
    }

    @ViewBuilder private func workflowRows(_ run: Lineage.Workflow, shown: String?, now: Date) -> some View {
        let agents = run.agents
        let key = "workflow:\(run.id)"
        let open = folds[key] ?? run.isLive
        LineageRow(title: run.name, symbol: "point.3.connected.trianglepath.dotted",
                   dot: (run.isLive ? AgentStatus.running : run.failed > 0 ? .failed : .done).ccxStatus.dot,
                   trailing: "\(agents.count { !$0.isLive })/\(agents.count) · " + Self.time(from: run.startedAt, to: run.endedAt, now: now),
                   open: open) { folds[key] = !open }
            .accessibilityValue(open ? "Expanded" : "Collapsed")
        if open {
            ForEach(run.phases) { phase in
                let key = "phase:\(run.id):\(phase.title)"
                let open = folds[key] ?? phase.isLive
                PhaseRow(phase: phase, open: open) { folds[key] = !open }
                if open { ForEach(phase.agents, id: \.id) { agentRow($0, indent: 26, shown: shown, now: now) } }
            }
        }
    }

    private static func time(from start: Int, to end: Int?, now: Date) -> String {
        Format.elapsed(max(0, (end.map { Date(epochMs: $0) } ?? now).timeIntervalSince(Date(epochMs: start))))
    }

    private static func ago(_ at: Int, now: Date) -> String {
        Format.elapsed(max(0, now.timeIntervalSince(Date(epochMs: at)))) + " ago"
    }
}

/// An agent's answer or a report is ready, but the box it must go through holds what the user typed.
private struct HeldReport: View {
    var body: some View {
        Text("A report is ready. It waits until you send or clear what you typed in the terminal.")
            .font(.system(size: 13.5)).foregroundStyle(CCXStatus.needsInput.fg)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 8).padding(.bottom, 4)
            .accessibilityIdentifier("lineage.held")
    }
}

private struct LineageRow: View {
    var title: String
    var detail: String?
    var symbol: String
    var dot: Color
    var trailing = ""
    var failed = false
    var attention = false
    var indent: CGFloat = 0
    var selected = false
    /// A row that folds has a chevron at its end.
    var open: Bool?
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 11) {
                Image(systemName: symbol).font(.system(size: 14)).foregroundStyle(Chrome.textSecondary)
                    .frame(width: 20, height: 20)
                    .overlay(alignment: .topTrailing) { Circle().fill(dot).frame(width: 6, height: 6).offset(x: 1, y: -1) }
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.system(size: 15)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
                    if let detail, !detail.isEmpty {
                        Text(detail).font(.system(size: 12.5)).lineLimit(1)
                            .foregroundStyle(attention ? CCXStatus.needsInput.fg : Chrome.textTertiary)
                    }
                }
                Spacer(minLength: 4)
                Text(trailing).font(.system(size: 12.5)).monospacedDigit().fixedSize()
                    .foregroundStyle(failed ? Color.ccxStatusFailedDot : Chrome.textTertiary)
                if let open { FoldChevron(open: open) }
            }
            .padding(.leading, 8 + indent).padding(.trailing, 8)
            .padding(.vertical, 6)
            .frame(minHeight: 37)
            .modifier(RowHighlight(selected: selected))
        }
        .buttonStyle(.plain)
        .help(detail.map { "\(title)\n\($0)" } ?? title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct PhaseRow: View {
    var phase: Lineage.Phase
    var open: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                FoldChevron(open: open).frame(width: 10)
                Text(phase.title).lineLimit(1)
                Spacer(minLength: 4)
                Text("\(phase.ended)/\(phase.agents.count)").monospacedDigit().fixedSize()
            }
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(phase.isLive ? Chrome.textSecondary : Chrome.textTertiary)
            .padding(.leading, 39).padding(.trailing, 8)
            .frame(height: 30)
            .modifier(RowHighlight())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }
}

private struct PreviousRow: View {
    var count: Int
    var failed: Int
    var open: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 11) {
                Image(systemName: "clock.arrow.circlepath").font(.system(size: 14)).foregroundStyle(Chrome.textTertiary).frame(width: 20)
                    .accessibilityHidden(true)
                Text("Previous").foregroundStyle(Chrome.textSecondary)
                Spacer(minLength: 4)
                if failed > 0 { Text("\(failed) failed").font(.system(size: 12.5)).foregroundStyle(Color.ccxStatusFailedDot) }
                Text("\(count)").foregroundStyle(Chrome.textTertiary).monospacedDigit()
                FoldChevron(open: open)
            }
            .font(.system(size: 15)).lineLimit(1)
            .padding(.horizontal, 8).frame(height: 37)
            .modifier(RowHighlight())
        }
        .buttonStyle(.plain)
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("lineage.previous")
    }
}
