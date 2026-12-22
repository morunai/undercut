import SwiftUI

/// Full-screen shell in a lane's worktree (the user's `$SHELL`, not claude), in tmux session `ccx` on the Mac.
struct LaneTerminalScreen: View {
    @Environment(\.dismiss) private var dismiss
    let lane: Lane

    var body: some View {
        NavigationStack {
            TerminalPane(target: .lane(lane.id))
                .ignoresSafeArea(.container, edges: .bottom)
                .navigationTitle("\(lane.repoName) · \(lane.isDetached ? "detached" : lane.branch)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Close", systemImage: "xmark") { dismiss() }
                            .accessibilityIdentifier("lane.close")
                    }
                }
        }
    }
}
