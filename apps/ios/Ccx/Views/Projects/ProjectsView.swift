import SwiftUI

struct ProjectsView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        List {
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
        .background(Theme.Palette.background)
        .overlay {
            if store.isOffline && store.state.projects.isEmpty {
                OfflineView()
            } else if store.hasLoaded && store.state.projects.isEmpty {
                ContentUnavailableView("No projects", systemImage: "folder",
                                       description: Text("Run `ccx` on your Mac to register a repo."))
            } else if !store.hasLoaded {
                ProgressView()
            }
        }
        .navigationTitle("Projects")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { ConnectionPill() }
        }
    }

    private func row(_ project: Project) -> some View {
        NavigationLink(value: Route.project(project.id)) {
            ProjectRow(project: project)
        }
        .listRowBackground(Theme.Palette.surface)
        .listRowSeparatorTint(Theme.Palette.border)
    }
}

private struct ProjectRow: View {
    @Environment(AppStore.self) private var store
    var project: Project

    var body: some View {
        let threads = store.state.threads(inProject: project.id)
        let needsInput = store.needsInputCount(projectId: project.id)
        let working = store.workingCount(projectId: project.id)

        HStack(spacing: Theme.Spacing.md) {
            Image(systemName: project.pinned ? "pin.fill" : "folder")
                .font(.system(size: Theme.Size.glyphLarge, weight: .medium))
                .foregroundStyle(project.pinned ? Theme.Palette.accent : Theme.Palette.textSecondary)
                .frame(width: Theme.Size.projectIconColumn)

            VStack(alignment: .leading, spacing: Theme.Spacing.xxs) {
                Text(project.name)
                    .font(Theme.Typography.rowTitle)
                    .foregroundStyle(Theme.Palette.textPrimary)
                Text(Format.shortPath(project.repoPath))
                    .font(Theme.Typography.monoSmall)
                    .foregroundStyle(Theme.Palette.textTertiary)
                    .lineLimit(1)
                HStack(spacing: Theme.Spacing.sm) {
                    Text("\(threads.count) threads")
                    if working > 0 {
                        Label("\(working) working", systemImage: "circle.fill")
                            .labelStyle(DotLabelStyle(color: Theme.Palette.textPrimary))
                    }
                }
                .font(Theme.Typography.caption)
                .foregroundStyle(Theme.Palette.textSecondary)
                .padding(.top, Theme.Spacing.xxs)
            }

            Spacer(minLength: Theme.Spacing.sm)

            if needsInput > 0 {
                Text("\(needsInput)")
                    .font(Theme.Typography.captionStrong.monospacedDigit())
                    .foregroundStyle(Theme.Palette.background)
                    .padding(.horizontal, Theme.Spacing.sm)
                    .padding(.vertical, Theme.Spacing.xxs + 1)
                    .background(Theme.Palette.accent, in: .capsule)
                    .accessibilityLabel("\(needsInput) need input")
            }
        }
        .padding(.vertical, Theme.Spacing.xs)
    }
}

struct DotLabelStyle: LabelStyle {
    var color: Color

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: Theme.Spacing.xs) {
            Circle().fill(color).frame(width: Theme.Size.countDot, height: Theme.Size.countDot)
            configuration.title
        }
    }
}
