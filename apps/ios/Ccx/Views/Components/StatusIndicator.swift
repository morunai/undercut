import SwiftUI

/// Thread status glyph: working pulses, needs-input uses the accent.
struct StatusIndicator: View {
    var status: ThreadStatus
    var size: CGFloat = Theme.Size.statusIcon

    var body: some View {
        Image(systemName: status.symbol)
            .font(.system(size: status == .working ? size * 0.7 : size, weight: .semibold))
            .foregroundStyle(status.tint)
            .symbolEffect(.pulse, options: .repeating, isActive: status == .working)
            .frame(width: size + 2, height: size + 2)
            .accessibilityLabel(status.label)
    }
}

struct AgentStatusDot: View {
    var status: AgentStatus

    var body: some View {
        Circle()
            .fill(status == .running ? Theme.Palette.accent : status.tint)
            .frame(width: 6, height: 6)
            .opacity(status == .running ? 1 : 0.7)
    }
}

/// Small glass pill showing which daemon we're talking to.
struct ConnectionPill: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        HStack(spacing: Theme.Spacing.xs + 2) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text)
                .font(Theme.Typography.captionStrong)
                .foregroundStyle(Theme.Palette.textSecondary)
        }
        .padding(.horizontal, Theme.Spacing.md)
        .padding(.vertical, Theme.Spacing.xs + 2)
        .accessibilityElement(children: .combine)
    }

    private var text: String {
        switch store.connection {
        case .connecting: "Connecting"
        case .connected(let label): label
        case .offline: "Offline"
        }
    }

    private var color: Color {
        switch store.connection {
        case .connecting: Theme.Palette.neutral
        case .connected: Theme.Palette.success
        case .offline: Theme.Palette.danger
        }
    }
}

/// Uppercase section header used by lists.
struct SectionLabel: View {
    var text: String

    var body: some View {
        Text(text.uppercased())
            .font(Theme.Typography.sectionHeader)
            .tracking(0.6)
            .foregroundStyle(Theme.Palette.textTertiary)
    }
}
