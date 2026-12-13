import SwiftUI

/// Terminal tab (SPEC §2, §6).
///
/// TODO(M5): SwiftTerm over SSH (Tailscale) running `tmux attach -t <tmuxWindow>`,
/// so the phone shows the same untouched Claude Code TUI (SPEC §0.2).
struct TerminalPlaceholderView: View {
    let thread: CcxThread

    var body: some View {
        VStack(spacing: Theme.Spacing.lg) {
            ContentUnavailableView {
                Label("Terminal coming soon", systemImage: "apple.terminal")
            } description: {
                Text("This tab will attach to the real Claude Code TUI over SSH.")
            }
            .frame(maxHeight: 260)

            Text("$ ssh mac tmux attach -t \(thread.tmuxWindow)")
                .font(Theme.Typography.mono)
                .foregroundStyle(Theme.Palette.textSecondary)
                .padding(.horizontal, Theme.Spacing.lg)
                .padding(.vertical, Theme.Spacing.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Palette.surfaceSunken, in: .rect(cornerRadius: Theme.Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.md).stroke(Theme.Palette.border))
                .textSelection(.enabled)
                .padding(.horizontal, Theme.Spacing.xl)
            Spacer()
        }
        .padding(.top, Theme.Spacing.xxl)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.Palette.background)
    }
}
