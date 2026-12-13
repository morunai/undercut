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
                            .font(Theme.Typography.rowSubtitle)
                            .foregroundStyle(Theme.Palette.textTertiary)
                    }
                    ForEach(running) { AgentRow(agent: $0) }
                } header: {
                    SectionLabel(text: "Running")
                }
                .listRowBackground(Theme.Palette.surface)

                if !recent.isEmpty {
                    Section {
                        ForEach(recent) { AgentRow(agent: $0) }
                    } header: {
                        SectionLabel(text: "Recently ended")
                    }
                    .listRowBackground(Theme.Palette.surface)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .animation(Theme.Motion.snappy, value: running.map(\.id))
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
            .filter { $0.status != .running }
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
        GlassEffectContainer(spacing: Theme.Spacing.sm) {
            HStack(spacing: Theme.Spacing.sm) {
                tile("\(running)", "running", tint: Theme.Palette.accent)
                tile("\(finished)", "finished", tint: Theme.Palette.success)
                tile("\(failed)", "failed", tint: failed > 0 ? Theme.Palette.danger : Theme.Palette.textSecondary)
                if interrupted > 0 {
                    tile("\(interrupted)", "interrupted", tint: Theme.Palette.neutral)
                }
            }
        }
        .padding(.vertical, Theme.Spacing.xs)
    }

    private func tile(_ value: String, _ label: String, tint: Color) -> some View {
        VStack(spacing: Theme.Spacing.xxs) {
            Text(value)
                .font(.title3.weight(.semibold).monospacedDigit())
                .foregroundStyle(tint)
                .contentTransition(.numericText())
            Text(label)
                .font(Theme.Typography.caption)
                .foregroundStyle(Theme.Palette.textSecondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Theme.Spacing.md)
        .glassEffect(.regular, in: .rect(cornerRadius: Theme.Radius.lg))
        .accessibilityElement(children: .combine)
    }
}

private struct AgentRow: View {
    let agent: Agent

    var body: some View {
        HStack(spacing: Theme.Spacing.md) {
            Image(systemName: agent.kind == .shell ? "apple.terminal" : "diamond")
                .font(.system(size: Theme.Size.glyphRegular, weight: .semibold))
                .foregroundStyle(Theme.Palette.textSecondary)
                .frame(width: Theme.Size.rowIconColumn)

            VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
                Text(agent.label)
                    .font(agent.kind == .shell ? Theme.Typography.monoStrong : Theme.Typography.rowTitle)
                    .foregroundStyle(Theme.Palette.textPrimary)
                    .lineLimit(1)
                HStack(spacing: Theme.Spacing.xs) {
                    AgentStatusDot(status: agent.status)
                    Text(agent.kind == .shell ? "shell" : "subagent")
                    Text("·")
                    elapsed
                }
                .font(Theme.Typography.caption)
                .foregroundStyle(Theme.Palette.textTertiary)
            }

            Spacer(minLength: Theme.Spacing.sm)

            if agent.status == .running {
                // Stopping an individual subagent is "Later" in SPEC §1.
                Button("Stop", systemImage: "stop.fill") {}
                    .labelStyle(.iconOnly)
                    .buttonStyle(.glass)
                    .disabled(true)
                    .accessibilityHint("Not available yet")
            } else {
                Text(statusText)
                    .font(Theme.Typography.captionStrong)
                    .foregroundStyle(agent.status.tint)
            }
        }
        .padding(.vertical, Theme.Spacing.xxs)
    }

    @ViewBuilder private var elapsed: some View {
        if agent.status == .running {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                Text(Format.duration(ctx.date.timeIntervalSince(agent.startedAt)))
                    .monospacedDigit()
            }
        } else if let end = agent.endedAt {
            Text("ran \(Format.duration(end.timeIntervalSince(agent.startedAt))) · \(Format.ago(end))")
        } else {
            Text(Format.ago(agent.startedAt))
        }
    }

    private var statusText: String {
        switch agent.status {
        case .running: "Running"
        case .done: "Done"
        case .failed: "Failed"
        case .interrupted: "Interrupted"
        }
    }
}
