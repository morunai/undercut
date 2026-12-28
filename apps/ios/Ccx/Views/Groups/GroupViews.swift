import SwiftUI

/// A group's name on its tinted chip, led by its color square (sidebar mockup B).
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

/// Points right while folded, down while open.
private struct FoldChevron: View {
    let collapsed: Bool

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.system(size: Metrics.glyphSmall, weight: .semibold))
            .foregroundStyle(Color.ccxTextTertiary)
            .rotationEffect(.degrees(collapsed ? 0 : 90))
    }
}

/// A group's section header: color, name, count, what runs inside while folded, and "…" (a new thread is first there).
struct GroupHeader: View {
    let section: ThreadSection
    let group: ThreadGroup
    let isFirst: Bool
    let isLast: Bool
    let offline: Bool
    /// Nil: it doesn't fold.
    var toggle: (() -> Void)?
    var newThread: () -> Void
    var action: (GroupAction) -> Void

    enum GroupAction {
        case rename, color(ThreadGroupColor), moveUp, moveDown, newGroup, delete
    }

    private var label: some View {
        HStack(spacing: CCXSpace.s8) {
            Circle().fill(group.color.swatch).frame(width: 8, height: 8)
            Text(group.name)
                .font(.footnote.weight(.semibold).width(.expanded))
                .foregroundStyle(Color.ccxTextSecondary)
                .lineLimit(1)
            Text("\(section.count)")
                .font(.subheadline.monospacedDigit())
                .foregroundStyle(Color.ccxTextTertiary)
            if toggle != nil { FoldChevron(collapsed: section.collapsed) }
            Spacer(minLength: CCXSpace.s4)
            if section.collapsed && section.working > 0 {
                Badge(status: .working, count: section.working)
            }
        }
        .frame(minHeight: CCXSize.controlMd)
        .contentShape(.rect)
    }

    var body: some View {
        HStack(spacing: CCXSpace.s8) {
            if let toggle {
                Button(action: toggle) { label }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(group.name), \(Format.count(section.count, "thread"))")
                    .accessibilityValue(section.collapsed ? "collapsed" : "expanded")
                    .accessibilityHint(section.collapsed ? "Expands the group" : "Collapses the group")
                    .accessibilityIdentifier("group.toggle.\(group.name)")
            } else {
                label
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(group.name), \(Format.count(section.count, "thread"))")
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("group.toggle.\(group.name)")
            }

            Menu {
                Group {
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
                        Label("Color", systemImage: "paintpalette")
                    }
                    Button("Move Up", systemImage: "arrow.up") { action(.moveUp) }.disabled(isFirst)
                    Button("Move Down", systemImage: "arrow.down") { action(.moveDown) }.disabled(isLast)
                    Divider()
                    Button("New Group…", systemImage: "folder.badge.plus") { action(.newGroup) }
                    Button("Delete Group…", systemImage: "trash", role: .destructive) { action(.delete) }.tint(.red)
                }
                .menuTint()
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: Metrics.glyphMedium, weight: .semibold))
                    .frame(width: CCXSize.controlSm, height: CCXSize.controlSm)
                    .frame(width: Metrics.minTap, height: Metrics.minTap) // 44 pt to hit; the header keeps its height
                    .contentShape(.rect)
                    .padding(-(Metrics.minTap - CCXSize.controlSm) / 2)
            }
            .foregroundStyle(Color.ccxTextTertiary)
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
            .font(.subheadline.weight(.semibold))
            .textCase(nil)
            .foregroundStyle(Color.ccxTextSecondary)
            .frame(maxWidth: .infinity, minHeight: CCXSize.controlMd, alignment: .leading)
            .accessibilityIdentifier("section.ungrouped")
    }
}

/// "Working 3 ›": a section of the home list that is no group; what waits for you never folds.
struct FoldHeader: View {
    let title: String
    let count: Int
    var showsCount = true
    let collapsed: Bool
    var color: Color = .ccxTextSecondary
    var countColor: Color = .ccxTextTertiary
    let identifier: String
    /// Nil: it doesn't fold.
    var toggle: (() -> Void)?

    var body: some View {
        if let toggle {
            Button(action: toggle) { label }
                .buttonStyle(.plain)
                .accessibilityLabel("\(title), \(Format.count(count, "thread"))")
                .accessibilityValue(collapsed ? "collapsed" : "expanded")
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(identifier)
        } else {
            label
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(title), \(Format.count(count, "thread"))")
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(identifier)
        }
    }

    private var label: some View {
        HStack(spacing: CCXSpace.s8) {
            Text(title)
                .font(.footnote.weight(.semibold).width(.expanded))
                .foregroundStyle(color)
            if showsCount {
                Text("\(count)")
                    .font(.subheadline.monospacedDigit())
                    .foregroundStyle(countColor)
            }
            if toggle != nil { FoldChevron(collapsed: collapsed) }
            Spacer(minLength: 0)
        }
        .frame(minHeight: CCXSize.controlMd)
        .contentShape(.rect)
    }
}

// MARK: - New group

/// Name + color for a new group. Used from the "+" sheet, a group's "…" menu and "Move to Group…".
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
                    .background(Color.ccxFillHover, in: .rect(cornerRadius: CCXRadius.lg, style: .continuous))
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
                Text("Color")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Color.ccxTextSecondary)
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
            .buttonStyle(.primaryAction)
            .controlSize(.large)
            .disabled(!typed || problem != nil || saving || store.isOffline)
            .accessibilityIdentifier("group.create")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, CCXSpace.s16)
        .padding(.top, CCXSpace.s8)
        .background(Color.ccxSurfaceRaised)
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
        .sheetSurface()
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
    /// The row tapped, until the Mac has moved the thread ("" for No group).
    @State private var moving: String?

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
                        row(g.id, selected: current == g.id) { GroupChip(name: g.name, color: g.color) } action: { move(to: g.id) }
                            .accessibilityIdentifier("moveGroup.\(g.name)")
                    }
                    row("", selected: current == nil) {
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
                    .listRowBackground(Color.ccxFillHover)
                    .disabled(store.isOffline)
                    .accessibilityIdentifier("moveGroup.new")
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.ccxSurfaceRaised)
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
        .sheetSurface()
        .accessibilityIdentifier("moveGroup.sheet")
    }

    private func row(_ key: String, selected: Bool, @ViewBuilder label: () -> some View, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                label()
                Spacer()
                if moving == key {
                    ProgressView()
                } else if selected {
                    Image(systemName: "checkmark").font(.system(size: Metrics.glyphRegular, weight: .semibold))
                        .foregroundStyle(Color.ccxTextPrimary)
                }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .listRowBackground(Color.ccxFillHover)
        .disabled(store.isOffline || moving != nil)
    }

    private func move(to groupId: String?) {
        moving = groupId ?? ""
        Task {
            if await store.moveThread(thread.id, toGroup: groupId) { dismiss() } else { moving = nil }
        }
    }
}
