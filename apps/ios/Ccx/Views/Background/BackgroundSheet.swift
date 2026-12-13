import SwiftUI

/// Running subagents and background shells for a thread, plus finished /
/// failed / interrupted counts (SPEC §6, mirrors Claude Remote's sheet).
struct BackgroundSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String

    var body: some View {
        let running = store.runningAgents(threadId: threadId)
        let counts = store.agentCounts(threadId: threadId)
        let recent = recentlyEnded

        NavigationStack {
            List {
                Section {
                    CountsRow(running: running.count, finished: counts.finished,
                              failed: counts.failed, interrupted: counts.interrupted)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }

                Section {
                    if running.isEmpty {
                        Text("Nothing running")
                            .font(CCXFont.row)
                            .foregroundStyle(Color.ccxTextTertiary)
                    }
                    ForEach(running) { AgentRow(agent: $0) }
                } header: {
                    SectionLabel(text: "Running")
                }
                .listRowBackground(Color.ccxSurfacePanel)

                if !recent.isEmpty {
                    Section {
                        ForEach(recent) { AgentRow(agent: $0) }
                    } header: {
                        SectionLabel(text: "Recently ended")
                    }
                    .listRowBackground(Color.ccxSurfacePanel)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .animation(Animation.snappy, value: running.map(\.id))
            .navigationTitle("Background")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done", systemImage: "checkmark") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    /// Failed / interrupted agents plus the latest few finished ones.
    private var recentlyEnded: [Agent] {
        let ended = store.state.agents(forThread: threadId)
            .filter { !$0.isLive }
            .sorted { ($0.endedAt ?? $0.startedAt) > ($1.endedAt ?? $1.startedAt) }
        let notable = ended.filter { $0.status != .done }
        let done = ended.filter { $0.status == .done }.prefix(3)
        return Array(notable + done)
    }
}

private struct CountsRow: View {
    let running: Int
    let finished: Int
    let failed: Int
    let interrupted: Int

    var body: some View {
        GlassEffectContainer(spacing: CCXSpace.s8) {
            HStack(spacing: CCXSpace.s8) {
                tile("\(running)", "running", tint: running > 0 ? CCXStatus.working.fg : Color.ccxTextSecondary)
                tile("\(finished)", "finished", tint: Color.ccxTextPrimary)
                tile("\(failed)", "failed", tint: failed > 0 ? CCXStatus.failed.fg : Color.ccxTextSecondary)
                if interrupted > 0 {
                    tile("\(interrupted)", "interrupted", tint: CCXStatus.interrupted.fg)
                }
            }
        }
        .padding(.vertical, CCXSpace.s4)
    }

    private func tile(_ value: String, _ label: String, tint: Color) -> some View {
        VStack(spacing: CCXSpace.s2) {
            Text(value)
                .font(.title3.weight(.semibold).monospacedDigit())
                .foregroundStyle(tint)
                .contentTransition(.numericText())
            Text(label)
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, CCXSpace.s12)
        .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.lg))
        .accessibilityElement(children: .combine)
    }
}

private struct AgentRow: View {
    let agent: Agent

    var body: some View {
        HStack(spacing: CCXSpace.s12) {
            Image(systemName: agent.kind == .shell ? "apple.terminal" : "diamond")
                .font(.system(size: Metrics.glyphRegular, weight: .semibold))
                .foregroundStyle(Color.ccxTextSecondary)
                .frame(width: Metrics.rowIconColumn)

            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text(agent.label)
                    .font(agent.kind == .shell ? CCXFont.monoCode.weight(.semibold) : CCXFont.bodyStrong)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(1)
                HStack(spacing: CCXSpace.s4) {
                    AgentStatusDot(status: agent.status)
                    Text(agent.kind == .shell ? "shell" : "subagent")
                    Text("·")
                    elapsed
                }
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
            }

            Spacer(minLength: CCXSpace.s8)

            if agent.isLive {
                // Stopping an individual subagent is "Later" in SPEC §1.
                Button("Stop", systemImage: "stop.fill") {}
                    .labelStyle(.iconOnly)
                    .buttonStyle(.glass)
                    .disabled(true)
                    .accessibilityHint("Not available yet")
            } else {
                Text(statusText)
                    .font(CCXFont.label)
                    .foregroundStyle(agent.status.ccxStatus.fg)
            }
        }
        .padding(.vertical, CCXSpace.s2)
    }

    @ViewBuilder private var elapsed: some View {
        if agent.isLive {
            // The system keeps it ticking (patterns §25).
            Text(timerInterval: agent.startedDate...Date.distantFuture, countsDown: false)
                .monospacedDigit()
        } else if let end = agent.endedDate {
            Text("ran \(Format.duration(end.timeIntervalSince(agent.startedDate))) · \(Format.ago(end))")
        } else {
            Text(Format.ago(agent.startedDate))
        }
    }

    private var statusText: String {
        agent.exitCode.map { "\(agent.status.label) · exit \($0)" } ?? agent.status.label
    }
}
