import SwiftUI

/// All · one chip per project above the home list: picks what it shows, and says where something waits or works.
struct ProjectChips: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?
    let add: () -> Void

    private static let all = "all"

    var body: some View {
        let counts = HomeFeed.counts(store.state.threads)
        let picked = router.projectId.flatMap(store.state.project)?.id
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: CCXSpace.s8) {
                    ProjectChip(name: "All", symbol: nil, counts: .init(), selected: picked == nil) { pick(nil) }
                        .id(Self.all)
                        .accessibilityIdentifier("chip.all")
                    ForEach(store.sortedProjects) { project in
                        ProjectChip(name: project.name, symbol: project.symbol, counts: counts[project.id] ?? .init(),
                                    selected: project.id == picked) { pick(project.id) }
                            .id(project.id)
                            .contextMenu { ProjectActions(project: project, renaming: $renaming, deleting: $deleting) }
                            .accessibilityIdentifier("chip.\(project.id)")
                    }
                    Button(action: add) {
                        Image(systemName: "plus")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.ccxTextSecondary)
                            .frame(width: CCXSize.controlLg, height: CCXSize.controlLg)
                            .background(Color.ccxSurfacePanel, in: .circle)
                            .glossyEdge(0.2)
                            .frame(minWidth: Metrics.minTap, minHeight: Metrics.minTap)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.isOffline)
                    .accessibilityLabel("Add project")
                    .accessibilityIdentifier("project.add")
                }
                .padding(.horizontal, CCXSpace.s16)
            }
            .scrollIndicators(.hidden)
            .onAppear { proxy.scrollTo(picked ?? Self.all, anchor: .center) }
            .onChange(of: picked) { _, id in withAnimation(.snappy) { proxy.scrollTo(id ?? Self.all, anchor: .center) } }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Projects")
    }

    private func pick(_ id: String?) {
        withAnimation(.snappy) { router.pick(project: id) }
    }
}

private struct ProjectChip: View {
    let name: String
    let symbol: String?
    let counts: ThreadSections.Counts
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: CCXSpace.s6) {
                if let symbol {
                    Image(systemName: symbol)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(selected ? Color.ccxActionPrimaryFg : .ccxTextTertiary)
                }
                Text(name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(selected ? Color.ccxActionPrimaryFg : .ccxTextSecondary)
                    .lineLimit(1)
                if counts.input > 0 {
                    Text("\(counts.input)")
                        .font(.caption.weight(.bold).monospacedDigit())
                        .foregroundStyle(Color.ccxActionPrimaryFg)
                        .padding(.horizontal, CCXSpace.s6)
                        .padding(.vertical, 1)
                        .background(CCXStatus.needsInput.dot, in: .capsule)
                } else if counts.working > 0 {
                    HStack(spacing: CCXSpace.s4) {
                        Circle().frame(width: Metrics.countDot, height: Metrics.countDot)
                        Text("\(counts.working)").font(.caption.weight(.semibold).monospacedDigit())
                    }
                    .foregroundStyle(selected ? Color.ccxActionPrimaryFg : CCXStatus.working.fg)
                }
            }
            .padding(.horizontal, CCXSpace.s12 + 2)
            .frame(minHeight: CCXSize.controlLg)
            .background(selected ? Color.ccxActionPrimaryBg : .ccxSurfacePanel, in: .capsule)
            .glossyEdge(selected ? 0 : 0.2)
            .padding(.vertical, (Metrics.minTap - CCXSize.controlLg) / 2) // 44 pt to hit
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue([counts.input > 0 ? "\(counts.input) waiting for you" : nil,
                             counts.working > 0 ? "\(counts.working) working" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
    }
}

/// What can be done with a project: on its chip (hold) and in the header of its list.
struct ProjectActions: View {
    let project: Project
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?

    var body: some View {
        // The terminals of no project are not a project to rename or remove.
        if !project.isHome {
            Button("Rename…", systemImage: "pencil") { renaming = .project(id: project.id, name: project.name) }
                .menuTint()
            Button("Remove from \(Brand.name)…", systemImage: "trash", role: .destructive) {
                deleting = .project(id: project.id, name: project.name)
            }
            .tint(.red)
            .accessibilityIdentifier("project.remove")
        }
    }
}

/// Over a picked project's list: where it is, what is in it, and its menu.
struct ProjectHeader: View {
    @Environment(AppStore.self) private var store
    let project: Project
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?
    var newGroup: () -> Void
    var openLane: (Lane) -> Void

    var body: some View {
        let lanes = project.isWorkspace ? store.state.lanes : []
        HStack(spacing: CCXSpace.s8) {
            Text(([Format.shortPath(project.repoPath)] + (project.isWorkspace && !project.isHome ? [project.workspaceSummary(lanes: lanes)] : []))
                .joined(separator: " · "))
                .font(CCXFont.meta)
                .foregroundStyle(Color.ccxTextTertiary)
                .lineLimit(1)
                .truncationMode(.middle)
                .accessibilityIdentifier("project.path")
            Spacer(minLength: 0)
            Menu {
                Button("New Group…", systemImage: "folder.badge.plus", action: newGroup).disabled(store.isOffline).menuTint()
                let own = lanes.filter { $0.projectID == project.id }
                if !own.isEmpty {
                    Menu("Lanes", systemImage: "arrow.triangle.branch") {
                        ForEach(own) { lane in
                            Button("\(lane.repoName) · \(lane.isDetached ? "detached" : lane.branch)") { openLane(lane) }
                        }
                    }
                    .menuTint()
                }
                Divider()
                ProjectActions(project: project, renaming: $renaming, deleting: $deleting)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: Metrics.glyphMedium, weight: .semibold))
                    .frame(width: CCXSize.controlSm, height: CCXSize.controlSm)
                    .frame(width: Metrics.minTap, height: Metrics.minTap)
                    .contentShape(.rect)
                    .padding(-(Metrics.minTap - CCXSize.controlSm) / 2)
            }
            .foregroundStyle(Color.ccxTextTertiary)
            .accessibilityLabel("\(project.name) options")
            .accessibilityIdentifier("project.menu")
        }
    }
}

extension Project {
    var symbol: String { isHome ? "terminal" : pinned ? "pin.fill" : isWorkspace && !isPlainFolder ? "square.stack.3d.down.right" : "folder" }
}

extension View {
    /// A hairline around a capsule that catches the light: brightest at the top, nearly gone at the sides, a little back at
    /// the bottom.
    func glossyEdge(_ strength: Double = 0.24) -> some View {
        overlay {
            Capsule().strokeBorder(
                LinearGradient(stops: [.init(color: .white.opacity(strength), location: 0),
                                       .init(color: .white.opacity(strength * 0.4), location: 0.5),
                                       .init(color: .white.opacity(strength * 0.6), location: 1)],
                               startPoint: .top, endPoint: .bottom),
                lineWidth: 1)
        }
    }
}
