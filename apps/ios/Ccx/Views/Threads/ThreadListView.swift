import SwiftUI

/// Project → Thread → Fork tree. Forks are indented with "↳"; threads whose
/// subtree needs input float to the top (see `ThreadTree`).
struct ThreadListView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    var projectId: String
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?

    var body: some View {
        let rows = store.treeRows(projectId: projectId)
        List {
            ForEach(rows) { row in
                NavigationLink(value: Route.thread(row.id)) {
                    ThreadRow(row: row)
                }
                .listRowBackground(Color.ccxSurfacePanel)
                .listRowSeparatorTint(Color.ccxBorderSubtle)
                .listRowInsets(EdgeInsets(top: 0, leading: CCXSpace.s16 + CGFloat(row.depth) * Metrics.treeIndent,
                                          bottom: 0, trailing: CCXSpace.s16))
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button("Delete", systemImage: "trash") {
                        deleting = .thread(id: row.id, title: row.thread.title)
                    }
                    .tint(Color.ccxActionDestructiveBg)
                    .accessibilityIdentifier("thread.swipe.delete")
                    Button("Rename", systemImage: "pencil") {
                        renaming = .thread(id: row.id, title: row.thread.title)
                    }
                    .tint(Color.ccxStatusIdleDot)
                }
                .contextMenu {
                    Button("Rename…", systemImage: "pencil") { renaming = .thread(id: row.id, title: row.thread.title) }
                    Button("Delete…", systemImage: "trash", role: .destructive) {
                        deleting = .thread(id: row.id, title: row.thread.title)
                    }
                }
            }
        }
        .manageActions(renaming: $renaming, deleting: $deleting)
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceBase)
        .animation(Animation.snappy, value: rows.map(\.id))
        .overlay {
            if rows.isEmpty && store.isOffline {
                OfflineView()
            } else if rows.isEmpty && store.hasLoaded {
                ContentUnavailableView("No threads", systemImage: "point.3.connected.trianglepath.dotted")
            }
        }
        .overlay {
            if store.hasLoaded && !store.isOffline && store.state.project(projectId) == nil {
                ContentUnavailableView {
                    Label("Project removed", systemImage: "folder.badge.minus")
                } actions: {
                    Button("Back to projects") { router.path = [] }
                        .buttonStyle(.glass)
                }
                .background(Color.ccxSurfaceBase)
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

        HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
            if row.isFork {
                Text("↳")
                    .font(CCXFont.monoCode)
                    .foregroundStyle(Color.ccxTextTertiary)
            }
            StatusIndicator(status: t.status)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }

            VStack(alignment: .leading, spacing: CCXSpace.s2 + 1) {
                Text(t.title)
                    .font(CCXFont.bodyStrong)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .lineLimit(2)
                HStack(spacing: CCXSpace.s4) {
                    let sentence = subtitle(t, permission: permission, running: running.count { $0.kind == .subagent })
                    Text(sentence.text)
                        .foregroundStyle(sentence.color)
                    if t.isUnmanaged {
                        Text("·")
                        Label("read-only", systemImage: "eye").labelStyle(.titleAndIcon)
                    }
                    Text("·")
                    Text(Format.ago(t.updatedDate))
                }
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .lineLimit(1)
            }

            Spacer(minLength: CCXSpace.s4)

            if !running.isEmpty {
                HStack(spacing: 3) {
                    Image(systemName: "diamond").font(.system(size: Metrics.glyphTiny, weight: .bold))
                    Text("\(running.count)").font(CCXFont.label.monospacedDigit())
                }
                .foregroundStyle(Color.ccxTextSecondary)
                .accessibilityLabel("\(running.count) running in background")
            }
        }
        .padding(.vertical, CCXSpace.s8 + 2)
    }

    /// The status sentence replaces the subtitle while something needs attention (patterns §1.2).
    private func subtitle(_ t: CcxThread, permission: PermissionRequest?, running: Int) -> (text: String, color: Color) {
        if t.awaitingTrust == true { return ("Needs input · trust this folder", CCXStatus.needsInput.fg) }
        switch t.status {
        case .needsInput:
            return (permission.map { "Needs input · permission for \($0.toolName)" } ?? "Needs input · question",
                    CCXStatus.needsInput.fg)
        case .failed: return ("Failed · could not start", CCXStatus.failed.fg)
        case .exited: return ("Exited · code \(t.exitCode.map(String.init) ?? "?")", CCXStatus.interrupted.fg)
        case .dormant: return ("Resumes when opened", Color.ccxTextTertiary)
        case .working where running > 0:
            return ("Working · \(running) subagent\(running == 1 ? "" : "s")", CCXStatus.working.fg)
        default: return (t.statusNote ?? t.status.label, Color.ccxTextSecondary)
        }
    }
}
