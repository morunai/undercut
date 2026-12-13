import SwiftUI

/// Terminal tab (SPEC §2, §6).
///
/// TODO(M5): SwiftTerm over SSH (Tailscale) running `ccx attach <thread>` (a grouped view session on the
/// dedicated `tmux -L ccx` server, DECISIONS 2026-12-13 / ADR 0001 D32), colours from `CCXTerminal`, so the
/// phone shows the same untouched Claude Code TUI (SPEC §0.2).
struct TerminalPlaceholderView: View {
    let thread: CcxThread

    var body: some View {
        VStack(spacing: CCXSpace.s16) {
            ContentUnavailableView {
                Label("Terminal coming soon", systemImage: "apple.terminal")
            } description: {
                Text("This tab will attach to the real Claude Code TUI over SSH.")
            }
            .frame(maxHeight: 260)

            Text(thread.isUnmanaged ? "Started outside ccx: no window to attach to" : "$ ssh mac ccx attach \(thread.id)")
                .font(CCXFont.monoCode)
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.horizontal, CCXSpace.s16)
                .padding(.vertical, CCXSpace.s12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CCXTerminal.background, in: .rect(cornerRadius: CCXRadius.lg))
                .overlay(RoundedRectangle(cornerRadius: CCXRadius.lg).stroke(Color.ccxBorderSubtle))
                .textSelection(.enabled)
                .padding(.horizontal, CCXSpace.s24)
            Spacer()
        }
        .padding(.top, CCXSpace.s32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.ccxSurfaceBase)
    }
}
