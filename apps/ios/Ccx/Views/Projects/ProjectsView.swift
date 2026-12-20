import SwiftUI

struct ProjectsView: View {
    @Environment(AppStore.self) private var store
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?

    var body: some View {
        List {
            RecoveryBanner()
            let projects = store.sortedProjects
            let pinned = projects.filter(\.pinned)
            let others = projects.filter { !$0.pinned }
            if !pinned.isEmpty {
                Section { ForEach(pinned) { row($0) } } header: { SectionLabel(text: "Pinned") }
            }
            if !others.isEmpty {
                Section { ForEach(others) { row($0) } } header: { SectionLabel(text: "Projects") }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceBase)
        .overlay {
            if store.isOffline && store.state.projects.isEmpty {
                OfflineView()
            } else if store.hasLoaded && store.state.projects.isEmpty {
                ContentUnavailableView("No projects", systemImage: "folder",
                                       description: Text("Add a folder in \(Brand.name) on your Mac and it shows up here."))
            } else if !store.hasLoaded {
                ProgressView()
            }
        }
        .manageActions(renaming: $renaming, deleting: $deleting)
        .safeAreaInset(edge: .top, spacing: 0) { if !store.state.projects.isEmpty { ConnectionBanner() } }
        .navigationTitle("Projects")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { ConnectionPill() }
        }
    }

    private func row(_ project: Project) -> some View {
        NavigationLink(value: Route.project(project.id)) {
            ProjectRow(project: project)
        }
        .listRowBackground(Color.ccxSurfacePanel)
        .listRowSeparatorTint(Color.ccxBorderSubtle)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Remove", systemImage: "trash") { deleting = .project(id: project.id, name: project.name) }
                .tint(Color.ccxActionDestructiveBg)
                .accessibilityIdentifier("project.swipe.delete")
            Button("Rename", systemImage: "pencil") { renaming = .project(id: project.id, name: project.name) }
                .tint(Color.ccxStatusIdleDot)
        }
        .contextMenu {
            Button("Rename…", systemImage: "pencil") { renaming = .project(id: project.id, name: project.name) }
            Button("Remove from \(Brand.name)…", systemImage: "trash", role: .destructive) {
                deleting = .project(id: project.id, name: project.name)
            }
        }
    }
}

private struct ProjectRow: View {
    @Environment(AppStore.self) private var store
    var project: Project

    var body: some View {
        let threads = store.state.threads(inProject: project.id)
        let needsInput = store.needsInputCount(projectId: project.id)
        let working = store.workingCount(projectId: project.id)

        HStack(spacing: CCXSpace.s12) {
            Image(systemName: project.pinned ? "pin.fill" : project.isWorkspace ? "square.stack.3d.down.right" : "folder")
                .font(.system(size: Metrics.glyphLarge, weight: .medium))
                .foregroundStyle(Color.ccxTextSecondary)
                .frame(width: Metrics.projectIconColumn)

            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                Text(project.name)
                    .font(CCXFont.bodyStrong)
                    .foregroundStyle(Color.ccxTextPrimary)
                Text(Format.shortPath(project.repoPath))
                    .font(CCXFont.monoId)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .lineLimit(1)
                HStack(spacing: CCXSpace.s8) {
                    Text(([Format.count(threads.count, "thread")]
                          + (project.isWorkspace ? [project.workspaceSummary(lanes: store.state.lanes)] : []))
                        .joined(separator: " · "))
                    if working > 0 {
                        Label("\(working) working", systemImage: "circle.fill")
                            .labelStyle(DotLabelStyle(color: CCXStatus.working.dot))
                    }
                }
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.top, CCXSpace.s2)
            }

            Spacer(minLength: CCXSpace.s8)

            if needsInput > 0 {
                // Status chip recipe: tint fill, border, fg text (patterns §1.1).
                Label("\(needsInput) waiting", systemImage: CCXStatus.needsInput.symbolName)
                    .font(CCXFont.label.monospacedDigit())
                    .foregroundStyle(CCXStatus.needsInput.fg)
                    .padding(.horizontal, CCXSpace.s8)
                    .padding(.vertical, CCXSpace.s2 + 1)
                    .background(CCXStatus.needsInput.tint, in: .capsule)
                    .overlay(Capsule().stroke(CCXStatus.needsInput.border))
                    .accessibilityLabel("\(needsInput) need input")
            }
        }
        .padding(.vertical, CCXSpace.s4)
        // The separator starts under the name, not under the badge's text.
        .alignmentGuide(.listRowSeparatorLeading) { d in d[.leading] + Metrics.projectIconColumn + CCXSpace.s12 }
    }
}

struct DotLabelStyle: LabelStyle {
    var color: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: CCXSpace.s4) {
            Circle().fill(color).frame(width: Metrics.countDot, height: Metrics.countDot)
            configuration.title
        }
    }
}
