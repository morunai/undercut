import SwiftUI

/// A group's name on its tinted chip, led by its colour square (sidebar mockup B).
struct GroupChip: View {
    let name: String
    let color: ThreadGroupColor

    var body: some View {
        HStack(spacing: CCXSpace.s6) {
            RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                .fill(color.swatch)
                .frame(width: 9, height: 9)
            Text(name)
                .font(CCXFont.label.weight(.semibold))
                .foregroundStyle(color.text)
                .lineLimit(1)
        }
        .padding(.horizontal, CCXSpace.s8)
        .padding(.vertical, CCXSpace.s4)
        .background(color.chipFill, in: .rect(cornerRadius: CCXRadius.sm, style: .continuous))
    }
}

/// Input · Working · All above a project's threads: what waits for you, what runs, everything.
struct TriageBar: View {
    @Binding var filter: ThreadFilter
    let counts: ThreadSections.Counts

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            ForEach(ThreadFilter.allCases) { f in
                let selected = filter == f
                let status: CCXStatus? = switch f {
                case .input: counts.input > 0 ? .needsInput : nil
                case .working: counts.working > 0 ? .working : nil
                case .all: nil
                }
                Button {
                    withAnimation(.snappy) { filter = selected && f != .all ? .all : f }
                } label: {
                    HStack(spacing: CCXSpace.s6) {
                        if f != .all {
                            Circle().fill(status?.dot ?? Color.ccxTextDisabled).frame(width: 6, height: 6)
                        }
                        Text(f.title)
                        Text("\(counts.count(f))").fontWeight(.bold).monospacedDigit()
                    }
                    .font(CCXFont.label)
                    .foregroundStyle(status?.fg ?? (selected ? Color.ccxTextPrimary : Color.ccxTextSecondary))
                    .frame(maxWidth: .infinity, minHeight: CCXSize.controlMd)
                    .background(selected ? (status?.tint ?? Color.ccxFillPressed) : Color.ccxSurfacePanel,
                                in: .rect(cornerRadius: CCXRadius.md, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: CCXRadius.md, style: .continuous)
                        .stroke(selected ? (status?.border ?? Color.ccxBorderStrong) : Color.ccxBorderSubtle,
                                lineWidth: Metrics.hairline))
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(f.title), \(counts.count(f))")
                .accessibilityValue(selected ? "selected" : "")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("triage.\(f.rawValue)")
            }
        }
    }
}

/// A group's section header: fold chevron, chip, count, what waits or runs inside while folded, + and "…".
struct GroupHeader: View {
    let section: ThreadSection
    let group: ThreadGroup
    let isFirst: Bool
    let isLast: Bool
    let offline: Bool
    var toggle: () -> Void
    var newThread: () -> Void
    var action: (GroupAction) -> Void

    enum GroupAction {
        case rename, color(ThreadGroupColor), moveUp, moveDown, newGroup, delete
    }

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            Button(action: toggle) {
                HStack(spacing: CCXSpace.s8) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: Metrics.glyphSmall, weight: .bold))
                        .foregroundStyle(Color.ccxTextTertiary)
                        .rotationEffect(.degrees(section.collapsed ? 0 : 90))
                        .frame(width: 12)
                    GroupChip(name: group.name, color: group.color)
                    Text("\(section.count)")
                        .font(CCXFont.monoId)
                        .foregroundStyle(Color.ccxTextTertiary)
                    Spacer(minLength: CCXSpace.s4)
                    if section.collapsed && section.working > 0 {
                        Badge(status: .working, count: section.working)
                    }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(group.name), \(Format.count(section.count, "thread"))")
            .accessibilityValue(section.collapsed ? "collapsed" : "expanded")
            .accessibilityHint(section.collapsed ? "Expands the group" : "Collapses the group")
            .accessibilityIdentifier("group.toggle.\(group.name)")

            Button(action: newThread) {
                Image(systemName: "plus")
                    .font(.system(size: Metrics.glyphMedium, weight: .semibold))
                    .frame(width: CCXSize.controlSm, height: CCXSize.controlSm)
                    .background(Color.ccxFillSelected, in: .circle)
                    .frame(width: Metrics.minTap, height: Metrics.minTap) // 44 pt to hit, 28 pt to see
                    .contentShape(.rect)
                    .padding(-(Metrics.minTap - CCXSize.controlSm) / 2) // the header keeps its height and spacing
            }
            .buttonStyle(.plain)
            .foregroundStyle(Color.ccxTextSecondary)
            .disabled(offline)
            .accessibilityLabel("New thread in \(group.name)")
            .accessibilityIdentifier("group.add.\(group.name)")

            Menu {
                Button("New Thread Here", systemImage: "plus", action: newThread)
                Button("Rename…", systemImage: "pencil") { action(.rename) }
                Menu {
                    ForEach(ThreadGroupColor.allCases, id: \.self) { c in
                        Button { action(.color(c)) } label: {
                            Label {
                                Text(c.title)
                            } icon: {
                                Image(systemName: c == group.color ? "checkmark.circle.fill" : "circle.fill")
                                    .foregroundStyle(c.swatch)
                            }
                        }
                    }
                } label: {
                    Label("Colour", systemImage: "paintpalette")
                }
                Button("Move Up", systemImage: "arrow.up") { action(.moveUp) }.disabled(isFirst)
                Button("Move Down", systemImage: "arrow.down") { action(.moveDown) }.disabled(isLast)
                Divider()
                Button("New Group…", systemImage: "folder.badge.plus") { action(.newGroup) }
                Button("Delete Group…", systemImage: "trash", role: .destructive) { action(.delete) }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: Metrics.glyphMedium, weight: .semibold))
                    .frame(width: CCXSize.controlSm, height: CCXSize.controlSm)
                    .background(Color.ccxFillSelected, in: .circle)
                    .frame(width: Metrics.minTap, height: Metrics.minTap)
                    .contentShape(.rect)
                    .padding(-(Metrics.minTap - CCXSize.controlSm) / 2)
            }
            .foregroundStyle(Color.ccxTextSecondary)
            .disabled(offline)
            .accessibilityLabel("\(group.name) options")
            .accessibilityIdentifier("group.menu.\(group.name)")
        }
        .textCase(nil)
    }
}

/// "◌ 2" on a folded group: how many threads in it are working.
private struct Badge: View {
    let status: CCXStatus
    let count: Int

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: status.symbolName).font(.system(size: Metrics.glyphSmall, weight: .semibold))
            Text("\(count)").font(CCXFont.label.monospacedDigit().weight(.semibold))
        }
        .foregroundStyle(status.fg)
        .padding(.horizontal, CCXSpace.s6)
        .padding(.vertical, CCXSpace.s2)
        .background(status.tint, in: .capsule)
        .accessibilityLabel("\(count) \(status == .working ? "working" : "waiting")")
    }
}

/// "No group" over the threads in no group (only when the project has groups).
struct UngroupedHeader: View {
    var body: some View {
        Text("No group")
            .font(CCXFont.eyebrow)
            .tracking(CCXTracking.eyebrow)
            .textCase(.uppercase)
            .foregroundStyle(Color.ccxTextTertiary)
            .accessibilityIdentifier("section.ungrouped")
    }
}

/// "✓ Done 6": the derived bucket of finished threads, folded by default.
struct DoneHeader: View {
    let count: Int
    let collapsed: Bool
    var toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: CCXSpace.s8) {
                Image(systemName: "chevron.right")
                    .font(.system(size: Metrics.glyphSmall, weight: .bold))
                    .foregroundStyle(Color.ccxTextTertiary)
                    .rotationEffect(.degrees(collapsed ? 0 : 90))
                    .frame(width: 12)
                HStack(spacing: CCXSpace.s6) {
                    Image(systemName: "checkmark.circle")
                    Text("Done")
                }
                .font(CCXFont.label.weight(.semibold))
                .foregroundStyle(CCXStatus.done.fg)
                .padding(.vertical, CCXSpace.s4)
                Text("\(count)")
                    .font(CCXFont.monoId)
                    .foregroundStyle(Color.ccxTextTertiary)
                Spacer(minLength: 0)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .textCase(nil)
        .accessibilityLabel("Done, \(count) threads")
        .accessibilityValue(collapsed ? "collapsed" : "expanded")
        .accessibilityIdentifier("section.done")
    }
}

// MARK: - New group

/// Name + colour for a new group. Used from the "+" sheet, a group's "…" menu and "Move to Group…".
struct GroupEditorView: View {
    @Environment(AppStore.self) private var store
    let projectId: String
    /// Called with the new group.
    let created: (ThreadGroup) -> Void

    @State private var name = ""
    @State private var color: ThreadGroupColor?
    @State private var saving = false
    @FocusState private var focused: Bool

    var body: some View {
        let existing = store.state.groups(inProject: projectId)
        let chosen = color ?? ThreadSections.defaultColor(existing: existing)
        let typed = !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let problem = typed ? ThreadSections.nameProblem(name, existing: existing) : nil
        VStack(alignment: .leading, spacing: CCXSpace.s16) {
            VStack(alignment: .leading, spacing: CCXSpace.s6) {
                TextField("Group name", text: $name)
                    .font(CCXFont.body)
                    .focused($focused)
                    .submitLabel(.done)
                    .onSubmit(create)
                    .padding(.horizontal, CCXSpace.s12)
                    .frame(minHeight: CCXSize.touchTarget)
                    .background(Color.ccxSurfacePanel, in: .rect(cornerRadius: CCXRadius.lg, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: CCXRadius.lg, style: .continuous)
                        .stroke(focused ? Color.ccxBorderFocus.opacity(0.6) : Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
                    .accessibilityIdentifier("group.name")
                if let problem {
                    Text(problem)
                        .font(CCXFont.meta)
                        .foregroundStyle(CCXStatus.failed.fg)
                        .accessibilityIdentifier("group.problem")
                }
            }

            VStack(alignment: .leading, spacing: CCXSpace.s8) {
                Text("Colour")
                    .font(CCXFont.eyebrow)
                    .tracking(CCXTracking.eyebrow)
                    .textCase(.uppercase)
                    .foregroundStyle(Color.ccxTextTertiary)
                HStack(spacing: 0) {
                    ForEach(ThreadGroupColor.allCases, id: \.self) { c in
                        Button { color = c } label: {
                            ZStack {
                                Circle().fill(c.swatch).frame(width: 28, height: 28)
                                if c == chosen {
                                    Circle().stroke(Color.ccxTextPrimary, lineWidth: 2).frame(width: 36, height: 36)
                                    Image(systemName: "checkmark")
                                        .font(.system(size: Metrics.glyphMedium, weight: .heavy))
                                        .foregroundStyle(Color.ccxSurfaceBase)
                                }
                            }
                            .frame(maxWidth: .infinity, minHeight: CCXSize.touchTarget)
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(c.title)
                        .accessibilityAddTraits(c == chosen ? .isSelected : [])
                        .accessibilityIdentifier("group.color.\(c.rawValue)")
                    }
                }
            }

            HStack {
                Text("Preview").font(CCXFont.meta).foregroundStyle(Color.ccxTextTertiary)
                GroupChip(name: typed ? name.trimmingCharacters(in: .whitespacesAndNewlines) : "New group", color: chosen)
                Spacer()
            }

            Button(action: create) {
                Group {
                    if saving { ProgressView() } else { Text("Create Group") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(!typed || problem != nil || saving || store.isOffline)
            .accessibilityIdentifier("group.create")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, CCXSpace.s16)
        .padding(.top, CCXSpace.s8)
        .background(Color.ccxSurfaceBase)
        .navigationTitle("New Group")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { focused = true }
    }

    private func create() {
        let existing = store.state.groups(inProject: projectId)
        guard !saving, ThreadSections.nameProblem(name, existing: existing) == nil else { return }
        saving = true
        let pick = color ?? ThreadSections.defaultColor(existing: existing)
        Task {
            let group = await store.createGroup(projectId: projectId, name: name, color: pick)
            saving = false
            if let group { created(group) }
        }
    }
}

/// "New Group…" on its own (a group's "…" menu).
struct NewGroupSheet: View {
    @Environment(\.dismiss) private var dismiss
    let projectId: String
    var created: (ThreadGroup) -> Void = { _ in }

    var body: some View {
        NavigationStack {
            GroupEditorView(projectId: projectId) { group in
                dismiss()
                created(group)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .presentationDetents([.height(360), .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Move to group

/// "Move to Group…": the project's groups, no group, or a new one. Moves the thread's whole tree (forks follow
/// their root).
struct MoveToGroupSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: CcxThread

    @State private var path: [String] = []

    var body: some View {
        let groups = store.state.groups(inProject: thread.projectID)
        let current = ThreadSections.groupIds(store.state.threads(inProject: thread.projectID),
                                              known: Set(groups.map(\.id)))[thread.id]
        let hasForks = !ThreadNesting.descendants(of: thread.id, in: store.state.threads).isEmpty
        let nested = ThreadNesting.isNested(thread, in: store.state.threads)
        NavigationStack(path: $path) {
            List {
                Section {
                    ForEach(groups) { g in
                        row(selected: current == g.id) { GroupChip(name: g.name, color: g.color) } action: { move(to: g.id) }
                            .accessibilityIdentifier("moveGroup.\(g.name)")
                    }
                    row(selected: current == nil) {
                        Text("No group").font(CCXFont.body).foregroundStyle(Color.ccxTextSecondary)
                    } action: { move(to: nil) }
                        .accessibilityIdentifier("moveGroup.none")
                } footer: {
                    if nested {
                        Text("A fork is always in its root's group: this moves the whole tree.")
                    } else if hasForks {
                        Text("Its forks move with it.")
                    }
                }
                Section {
                    Button { path.append("new") } label: {
                        Label("New Group…", systemImage: "folder.badge.plus")
                    }
                    .disabled(store.isOffline)
                    .accessibilityIdentifier("moveGroup.new")
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.ccxSurfaceBase)
            .navigationTitle("Move to Group")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .navigationDestination(for: String.self) { _ in
                GroupEditorView(projectId: thread.projectID) { group in move(to: group.id) }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("moveGroup.sheet")
    }

    private func row(selected: Bool, @ViewBuilder label: () -> some View, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                label()
                Spacer()
                if selected {
                    Image(systemName: "checkmark").font(.system(size: Metrics.glyphRegular, weight: .semibold))
                        .foregroundStyle(Color.ccxAccentDefault)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.ccxSurfacePanel)
        .disabled(store.isOffline)
    }

    private func move(to groupId: String?) {
        Task {
            if await store.moveThread(thread.id, toGroup: groupId) { dismiss() }
        }
    }
}
