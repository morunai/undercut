import SwiftUI

/// A project's threads (api-changes §10): the Input · Working · All triage bar, then its groups as sections (shared
/// fold state, a folded group still lists what waits for you), the threads in no group, and a folded Done bucket.
/// Inside a section forks are indented with "↳" under their root; threads whose subtree needs input float to the
/// top (see `ThreadTree`).
struct ThreadListView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    var projectId: String
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?
    @State private var creating: NewThreadTarget?
    @State private var nesting: CcxThread?
    @State private var changingIcon: CcxThread?
    @State private var regrouping: CcxThread?
    @State private var newGroup = false
    @State private var deletingGroup: ThreadGroup?
    @State private var filter: ThreadFilter = .all
    @State private var doneExpanded = false

    /// "+" on the project or on a group's header (then the new thread goes into that group).
    struct NewThreadTarget: Identifiable {
        var groupId: String?
        var id: String { groupId ?? "project" }
    }

    var body: some View {
        let threads = store.state.threads(inProject: projectId)
        let groups = store.state.groups(inProject: projectId)
        let counts = ThreadSections.counts(threads)
        let sections = store.sections(projectId: projectId, filter: filter, doneExpanded: doneExpanded)
        List {
            RecoveryBanner()
            if !threads.isEmpty {
                Section {
                    TriageBar(filter: $filter, counts: counts)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: CCXSpace.s4, leading: CCXSpace.s16, bottom: CCXSpace.s4, trailing: CCXSpace.s16))
                }
            }
            ForEach(sections) { section in
                Section {
                    // A row, not a section header: that one would stay on top and cut the rows scrolling under it.
                    header(section, groups: groups)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: CCXSpace.s12, leading: CCXSpace.s16, bottom: 0, trailing: CCXSpace.s16))
                    ForEach(section.visibleRows) { row in
                        threadRow(row, preview: section.collapsed)
                    }
                }
            }
            if filter != .all && sections.isEmpty && !threads.isEmpty {
                Section {
                    Text(filter == .input ? "Nothing is waiting for you." : "Nothing is working right now.")
                        .font(CCXFont.body)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, CCXSpace.s16)
                        .listRowBackground(Color.clear)
                        .accessibilityIdentifier("threads.filterEmpty")
                }
            }
        }
        .manageActions(renaming: $renaming, deleting: $deleting)
        .sheet(item: $nesting) { thread in NestPicker(thread: thread) }
        .sheet(item: $changingIcon) { thread in ThreadIconSheet(threadId: thread.id) }
        .sheet(item: $regrouping) { thread in MoveToGroupSheet(thread: thread) }
        .sheet(item: $creating) { target in
            NewThreadSheet(projectId: projectId, groupId: target.groupId) { id in router.path.append(.thread(id)) }
        }
        .sheet(isPresented: $newGroup) { NewGroupSheet(projectId: projectId) }
        .confirmationDialog("Delete “\(deletingGroup?.name ?? "")”?",
                            isPresented: Binding(get: { deletingGroup != nil }, set: { if !$0 { deletingGroup = nil } }),
                            titleVisibility: .visible, presenting: deletingGroup) { group in
            Button("Delete Group", role: .destructive) { Task { await store.deleteGroup(group.id) } }
                .accessibilityIdentifier("group.delete.confirm")
            Button("Cancel", role: .cancel) {}
        } message: { group in
            let n = threads.count { $0.groupID == group.id }
            Text(n == 0 ? "The group is empty." : "Its \(n) thread\(n == 1 ? "" : "s") move to No group. No thread is deleted.")
        }
        .opensPorts()
        .safeAreaInset(edge: .top, spacing: 0) { if !threads.isEmpty { ConnectionBanner() } }
        .listStyle(.plain)
        .navigationLinkIndicatorVisibility(.hidden)
        .listSectionSpacing(0)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .background(Color.ccxSurfaceBase)
        .animation(.snappy, value: sections.map { "\($0.id):\($0.visibleRows.map(\.id))" })
        .onAppear {
            if let f = router.pendingFilter {
                filter = f
                router.pendingFilter = nil
            }
        }
        .overlay {
            if threads.isEmpty && groups.isEmpty && store.isOffline {
                OfflineView()
            } else if threads.isEmpty && groups.isEmpty && store.hasLoaded {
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
                // A labeled choice (Claude first), not a hidden long press (QA P1 #3).
                Button { creating = NewThreadTarget(groupId: nil) } label: {
                    Image(systemName: "plus")
                }
                .disabled(store.isOffline)
                .accessibilityLabel("New")
                .accessibilityIdentifier("threads.new")
            }
        }
    }

    @ViewBuilder
    private func header(_ section: ThreadSection, groups: [ThreadGroup]) -> some View {
        switch section.kind {
        case .group:
            if let group = section.group {
                GroupHeader(section: section, group: group, isFirst: group.id == groups.first?.id,
                            isLast: group.id == groups.last?.id, offline: store.isOffline,
                            toggle: {
                                guard filter == .all else { return }
                                Task { await store.setGroupCollapsed(group.id, !group.collapsed) }
                            },
                            newThread: { creating = NewThreadTarget(groupId: group.id) },
                            action: { groupAction($0, group) })
            }
        case .ungrouped:
            if !groups.isEmpty { UngroupedHeader() }
        case .done:
            DoneHeader(count: section.count, collapsed: section.collapsed) {
                guard filter == .all else { return }
                withAnimation(.snappy) { doneExpanded.toggle() }
            }
        }
    }

    private func groupAction(_ action: GroupHeader.GroupAction, _ group: ThreadGroup) {
        switch action {
        case .rename: renaming = .group(id: group.id, name: group.name)
        case .color(let c): Task { await store.setGroupColor(group.id, c) }
        case .moveUp: Task { await store.moveGroup(group.id, by: -1) }
        case .moveDown: Task { await store.moveGroup(group.id, by: 1) }
        case .newGroup: newGroup = true
        case .delete: deletingGroup = group
        }
    }

    private func threadRow(_ row: ThreadTreeRow, preview: Bool) -> some View {
        NavigationLink(value: Route.thread(row.id)) {
            ThreadRow(row: row)
        }
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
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
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            Button("Group", systemImage: "folder") { regrouping = row.thread }
                .tint(Color.ccxAccentSolid)
                .accessibilityIdentifier("thread.swipe.group")
        }
        .contextMenu {
            Button("Rename…", systemImage: "pencil") { renaming = .thread(id: row.id, title: row.thread.title) }
            Button("Change Icon…", systemImage: "square.grid.3x3") { changingIcon = row.thread }
            Button("Move to Group…", systemImage: "folder") { regrouping = row.thread }
            if ThreadNesting.isNested(row.thread, in: store.state.threads) {
                Button("Move to Top Level", systemImage: "arrow.up.to.line") {
                    Task { await store.moveThread(row.id, under: nil) }
                }
            }
            Button("Nest Under…", systemImage: "arrow.turn.down.right") { nesting = row.thread }
            Button("Delete…", systemImage: "trash", role: .destructive) {
                deleting = .thread(id: row.id, title: row.thread.title)
            }
        }
        .accessibilityIdentifier(preview ? "thread.waiting.\(row.id)" : "thread.row.\(row.id)")
    }
}

private struct ThreadRow: View {
    @Environment(AppStore.self) private var store
    var row: ThreadTreeRow

    var body: some View {
        let t = row.thread
        let running = store.runningAgents(threadId: t.id)
        let permission = store.state.pendingPermission(forThread: t.id)
        let activity = store.activity(threadId: t.id).flatMap { t.status == .working && $0.state == .working ? $0 : nil }

        HStack(alignment: .center, spacing: CCXSpace.s8) {
            HStack(alignment: .firstTextBaseline, spacing: CCXSpace.s8) {
                if row.isFork {
                    Text("↳")
                        .font(CCXFont.monoCode)
                        .foregroundStyle(Color.ccxTextTertiary)
                }
                ThreadMark(thread: t, activity: activity)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }

                VStack(alignment: .leading, spacing: CCXSpace.s2 + 1) {
                    Text(t.title)
                        .font(CCXFont.bodyStrong)
                        .foregroundStyle(t.status == .done ? Color.ccxTextSecondary : Color.ccxTextPrimary)
                        .lineLimit(2)
                    if let activity {
                        RowActivityLine(activity: activity)
                    } else {
                        HStack(spacing: CCXSpace.s4) {
                            let sentence = subtitle(t, permission: permission, running: running.count { $0.kind == .subagent })
                            Text(sentence.text)
                                .foregroundStyle(sentence.color)
                            if t.isUnmanaged {
                                Text("·")
                                Label("read-only", systemImage: "eye").labelStyle(.titleAndIcon)
                            }
                            if let hint = store.state.forkedFromHint(t) {
                                Text("·")
                                Text(hint).accessibilityIdentifier("thread.forkedFrom")
                            }
                            Text("·")
                            Text(Format.ago(t.updatedDate))
                        }
                        .font(CCXFont.meta)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: CCXSpace.s4)

            if let port = t.ports?.first {
                HStack(spacing: 3) {
                    PortChip(port: port, compact: true)
                        .accessibilityIdentifier("thread.port.\(port)")
                    if let more = t.ports?.count, more > 1 {
                        Text("+\(more - 1)").font(CCXFont.meta.monospacedDigit()).foregroundStyle(Color.ccxTextTertiary)
                    }
                }
            }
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
            return ("Needs input · " + ThreadSections.wants(t, permission: permission), CCXStatus.needsInput.fg)
        case .failed: return ("Failed · could not start", CCXStatus.failed.fg)
        case .exited:
            // A clean exit is quiet; a non-zero code reads as a failure.
            let color = (t.exitCode ?? 0) == 0 ? CCXStatus.interrupted.fg : CCXStatus.failed.fg
            return ("Exited · code \(t.exitCode.map(String.init) ?? "?")", color)
        case .dormant: return ("Resumes when opened", Color.ccxTextTertiary)
        case .idle where t.kind == .terminal:
            return (t.claudeRunning == true ? "Terminal · claude running" : "Terminal", Color.ccxTextSecondary)
        case .working where running > 0:
            return ("Working · \(running) subagent\(running == 1 ? "" : "s")", CCXStatus.working.fg)
        default: return (t.statusNote ?? t.status.label, Color.ccxTextSecondary)
        }
    }
}

/// "✻ Refactoring… · 2m 14s": the TUI's working line, its timer ticking locally.
private struct RowActivityLine: View {
    let activity: ThreadActivity

    var body: some View {
        TimelineView(.aligned(every: 1)) { ctx in
            let elapsed = activity.startedDate.map { ctx.date.timeIntervalSince($0) } ?? Double(activity.elapsedSEC ?? 0)
            HStack(spacing: CCXSpace.s4) {
                Text("\((activity.glyph ?? "✻").asTextGlyph) \(activity.verb)…")
                    .foregroundStyle(Color.ccxChatWorking)
                Text("·")
                Text(Format.elapsed(elapsed)).monospacedDigit()
            }
            .font(CCXFont.meta)
            .foregroundStyle(Color.ccxTextTertiary)
            .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("thread.activity")
    }
}

/// A thread's icon with its status around it; VoiceOver says the status, and the icon only when the user picked it.
struct ThreadMark: View {
    @Environment(AppStore.self) private var store
    var thread: CcxThread
    /// The running turn, for the outline that fills with it (`RowActivityLine` shows the seconds).
    var activity: ThreadActivity?

    var body: some View {
        if thread.status == .working {
            TimelineView(.periodic(from: .now, by: 5)) { ctx in tile(.working(progress: progress(at: ctx.date))) }
        } else {
            tile(thread.status.iconState)
        }
    }

    private func tile(_ state: ThreadIconState) -> some View {
        ThreadIconTile(icon: store.state.icon(thread.id) ?? .of(thread), state: state, palette: .phone,
                       size: Metrics.threadIcon, live: !store.isOffline,
                       label: [thread.status.label, thread.pickedIconLabel.map { "icon: \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }

    /// Half at two minutes, as on the Mac.
    private func progress(at date: Date) -> Double? {
        guard let start = activity?.startedDate else { return nil }
        let s = max(0, date.timeIntervalSince(start))
        return s / (s + 120)
    }
}

extension ThreadStatus {
    var iconState: ThreadIconState {
        switch self {
        case .working: .working(progress: nil)
        case .needsInput: .waiting
        case .idle: .idle
        case .exited: .exited
        case .dormant: .dormant
        case .done: .done
        case .failed: .failed
        }
    }
}

extension ThreadIconPalette {
    static let phone = ThreadIconPalette(
        working: CCXStatus.working.dot, workingInk: CCXStatus.working.fg, waiting: CCXStatus.needsInput.dot, waitingInk: Color(white: 0.09),
        failed: Color(.sRGB, red: 0.84, green: 0.247, blue: 0.235), failedInk: .white, done: CCXStatus.done.dot, doneInk: Color(white: 0.07),
        exited: CCXStatus.interrupted.dot, quiet: Color.ccxTextTertiary)
}

/// "Nest Under…": threads of the same project that can hold this one (not itself, not one of its own forks).
private struct NestPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let thread: CcxThread

    var body: some View {
        let candidates = ThreadNesting.candidates(for: thread, in: store.state.threads)
        NavigationStack {
            List(candidates, id: \.id) { c in
                Button {
                    Task {
                        if await store.moveThread(thread.id, under: c.id) { dismiss() }
                    }
                } label: {
                    HStack(spacing: CCXSpace.s8) {
                        ThreadMark(thread: c)
                        Text(c.title).foregroundStyle(Color.ccxTextPrimary).lineLimit(1)
                    }
                }
                .accessibilityIdentifier("nest.\(c.id)")
            }
            .overlay {
                if candidates.isEmpty {
                    ContentUnavailableView("Nowhere to nest", systemImage: "arrow.turn.down.right",
                                           description: Text("No other thread in this project can hold it."))
                }
            }
            .navigationTitle("Nest “\(thread.title)” under")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
