import SwiftUI

/// Thread header menu listing the lanes of a workspace project (ADR 0003): git worktrees the session created in the
/// child repositories. Observed only; tapping one opens a shell in it (`POST /v1/lanes/:id/shell` + lane PTY).
struct LanesMenu: View {
    @Environment(AppStore.self) private var store
    let thread: CcxThread
    let open: (Lane) -> Void

    var body: some View {
        let lanes = store.state.lanes(forThread: thread.id)
        let conflicts = lanes.filter { store.state.laneConflicts[$0.id] != nil }.count
        Menu {
            if lanes.isEmpty {
                Text("No lanes yet. Worktrees this session creates in the workspace's repositories show up here.")
            }
            let mine = lanes.filter { $0.threadID == thread.id }
            let others = lanes.filter { $0.threadID != thread.id }
            if !mine.isEmpty {
                Section("This thread") { ForEach(mine) { row($0) } }
            }
            if !others.isEmpty {
                Section("Other lanes in \(store.state.project(thread.projectID)?.name ?? "workspace")") {
                    ForEach(others) { row($0) }
                }
            }
        } label: {
            Label("Lanes", systemImage: conflicts > 0 ? "arrow.triangle.branch.circle.fill" : "arrow.triangle.branch")
                .labelStyle(.iconOnly)
        }
        .accessibilityIdentifier("thread.lanes")
        .accessibilityLabel("Lanes, \(lanes.count)\(conflicts > 0 ? ", \(conflicts) shared" : "")")
    }

    private func row(_ lane: Lane) -> some View {
        Button {
            open(lane)
        } label: {
            Label {
                Text("\(lane.repoName) · \(lane.isDetached ? "detached" : lane.branch)")
                Text(subtitle(lane))
            } icon: {
                Image(systemName: store.state.laneConflicts[lane.id] != nil ? "exclamationmark.triangle"
                    : lane.dirty == true ? "pencil.circle" : "arrow.triangle.branch")
            }
        }
        .accessibilityIdentifier("lane.\(lane.id)")
    }

    private func subtitle(_ lane: Lane) -> String {
        var parts = [Format.shortPath(lane.worktreePath)]
        if lane.dirty == true { parts.append("uncommitted changes") }
        if let ids = store.state.laneConflicts[lane.id], ids.count > 1 {
            parts.append("also used by \(ids.count - 1) other thread\(ids.count == 2 ? "" : "s")")
        } else if lane.threadID == nil {
            parts.append("unattributed")
        }
        return parts.joined(separator: " · ")
    }
}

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
