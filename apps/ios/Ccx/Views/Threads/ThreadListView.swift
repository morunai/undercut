import SwiftUI

/// Project → Thread → Fork tree. Forks are indented with "↳"; threads whose
/// subtree needs input float to the top (see `ThreadTree`).
struct ThreadListView: View {
    @Environment(AppStore.self) private var store
    var projectId: String

    var body: some View {
        let rows = store.treeRows(projectId: projectId)
        List {
            ForEach(rows) { row in
                NavigationLink(value: Route.thread(row.id)) {
                    ThreadRow(row: row)
                }
                .listRowBackground(Theme.Palette.surface)
                .listRowSeparatorTint(Theme.Palette.border)
                .listRowInsets(EdgeInsets(top: 0, leading: Theme.Spacing.lg + CGFloat(row.depth) * Theme.Size.treeIndent,
                                          bottom: 0, trailing: Theme.Spacing.lg))
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.Palette.background)
        .animation(Theme.Motion.snappy, value: rows.map(\.id))
        .overlay {
            if rows.isEmpty && store.isOffline {
                OfflineView()
            } else if rows.isEmpty && store.hasLoaded {
                ContentUnavailableView("No threads", systemImage: "point.3.connected.trianglepath.dotted")
            }
        }
        .navigationTitle(store.state.project(projectId)?.name ?? "Threads")
        .toolbarTitleDisplayMode(.inlineLarge)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                // TODO(M5): POST /v1/threads — new-thread sheet.
                Button("New thread", systemImage: "plus") {}
                    .disabled(true)
            }
        }
    }
}

private struct ThreadRow: View {
    @Environment(AppStore.self) private var store
    var row: ThreadTreeRow

    var body: some View {
        let t = row.thread
        let running = store.runningAgents(threadId: t.id)
        let permission = store.state.pendingPermission(forThread: t.id)

        HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.sm) {
            if row.isFork {
                Text("↳")
                    .font(Theme.Typography.mono)
                    .foregroundStyle(Theme.Palette.textTertiary)
            }
            StatusIndicator(status: t.status)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }

            VStack(alignment: .leading, spacing: Theme.Spacing.xxs + 1) {
                Text(t.title)
                    .font(Theme.Typography.rowTitle)
                    .foregroundStyle(Theme.Palette.textPrimary)
                    .lineLimit(2)
                HStack(spacing: Theme.Spacing.xs) {
                    Text(t.branch).font(Theme.Typography.monoSmall)
                    Text("·")
                    Text(permission.map { "Approve \($0.toolName)" } ?? t.status.label)
                        .foregroundStyle(t.status == .needsInput ? Theme.Palette.accent : Theme.Palette.textSecondary)
                    Text("·")
                    Text(Format.ago(t.updatedAt))
                }
                .font(Theme.Typography.caption)
                .foregroundStyle(Theme.Palette.textTertiary)
                .lineLimit(1)
            }

            Spacer(minLength: Theme.Spacing.xs)

            if !running.isEmpty {
                HStack(spacing: 3) {
                    Image(systemName: "diamond").font(.system(size: Theme.Size.glyphTiny, weight: .bold))
                    Text("\(running.count)").font(Theme.Typography.captionStrong.monospacedDigit())
                }
                .foregroundStyle(Theme.Palette.textSecondary)
                .accessibilityLabel("\(running.count) running in background")
            }
        }
        .padding(.vertical, Theme.Spacing.sm + 2)
    }
}
