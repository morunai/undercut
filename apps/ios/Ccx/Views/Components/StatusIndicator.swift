import SwiftUI

/// Thread status glyph: working pulses, needs-input uses the accent.
struct StatusIndicator: View {
    var status: ThreadStatus
    var size: CGFloat = Theme.Size.statusIcon

    var body: some View {
        Image(systemName: status.symbol)
            .font(.system(size: status == .working ? size * Theme.Size.workingGlyphScale : size, weight: .semibold))
            .foregroundStyle(status.tint)
            .symbolEffect(.pulse, options: .repeating, isActive: status == .working)
            .frame(width: size + 2, height: size + 2)
            .accessibilityLabel(status.label)
    }
}

struct AgentStatusDot: View {
    var color: Color
    var active: Bool

    init(status: AgentStatus) {
        color = status == .running ? Theme.Palette.accent : status.tint
        active = status == .running
    }

    /// The "main" chip mirrors the thread's own status, so needs-input reads as
    /// the accent (not "done" green) and idle reads as neutral.
    init(threadStatus: ThreadStatus) {
        color = threadStatus == .working ? Theme.Palette.accent : threadStatus.tint
        active = threadStatus == .working || threadStatus == .needsInput
    }

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: Theme.Size.statusDot, height: Theme.Size.statusDot)
            .opacity(active ? 1 : 0.7)
    }
}

/// Small glass pill showing which daemon we're talking to.
struct ConnectionPill: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        HStack(spacing: Theme.Spacing.xs + 2) {
            Circle().fill(color).frame(width: Theme.Size.connectionDot, height: Theme.Size.connectionDot)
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

/// Daemon unreachable: shown instead of an empty list so "offline" never
/// looks like "no projects".
struct OfflineView: View {
    @Environment(AppStore.self) private var store
    @State private var retrying = false

    var body: some View {
        ContentUnavailableView {
            Label("Can't reach the daemon", systemImage: "wifi.exclamationmark")
        } description: {
            if case .offline(let reason) = store.connection {
                Text("Check that ccx is running on your Mac and Tailscale is connected.\n\(reason)")
            }
        } actions: {
            Button {
                retrying = true
                Task {
                    await store.retry()
                    retrying = false
                }
            } label: {
                Label("Retry", systemImage: "arrow.clockwise")
            }
            .buttonStyle(.glassProminent)
            .disabled(retrying)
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
