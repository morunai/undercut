import SwiftUI

/// Every thread of every project in one list: what waits for you, what finished and is unread, what works, the recent ones,
/// and Done, folded. The chips on top narrow it to a project, whose groups are then the sections (shared fold state, a
/// folded group still lists what waits for you) with forks indented under their root (see `ThreadSections`, `ThreadTree`).
struct HomeView: View {
    @Environment(AppStore.self) private var store
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router
    @State private var renaming: ManagedObject?
    @State private var deleting: ManagedObject?
    @State private var creating: NewThreadTarget?
    @State private var nesting: CcxThread?
    @State private var changingIcon: CcxThread?
    @State private var regrouping: CcxThread?
    @State private var newGroupIn: Project?
    @State private var deletingGroup: ThreadGroup?
    @State private var openLane: Lane?
    @State private var showsUsage = false
    @State private var addsProject = false
    @State private var handingOver: HandoffTarget?
    @State private var filter: ThreadFilter = .all
    @State private var query = ""

    struct NewThreadTarget: Identifiable {
        /// Nil: the sheet asks first.
        var projectId: String?
        /// From a group's menu: the new thread goes into it.
        var groupId: String?
        var id: String { (projectId ?? "") + (groupId ?? "") }
    }

    private var project: Project? { router.projectId.flatMap(store.state.project) }
    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }
    /// Results are shown unfolded.
    private var narrowed: Bool { filter != .all || searching }

    /// The list was on screen by itself. One first laid out under a thread (the app opened from a notification) stays blank
    /// after going back, so it is made anew then.
    @State private var settled = false
    @State private var made = 0

    var body: some View {
        list
            .id(made)
            .task {
                try? await Task.sleep(for: .milliseconds(500))
                if router.path.isEmpty { settled = true }
            }
            .onChange(of: router.path.isEmpty) { _, home in
                guard home, !settled else { return }
                settled = true
                made += 1
            }
            .listStyle(.plain)
            .navigationLinkIndicatorVisibility(.hidden)
            .listSectionSpacing(0)
            .environment(\.defaultMinListRowHeight, 0)
            .scrollContentBackground(.hidden)
            .background(alignment: .top) {
                let c = counts
                EmberGlow(state: store.isOffline ? .calm : c.input > 0 ? .waiting : c.working > 0 ? .working : .calm, edge: .top)
                    .frame(height: 460)
                    .ignoresSafeArea()
            }
            .background(Color.ccxSurfaceBase)
            .overlay { empty }
            .safeAreaBar(edge: .top, spacing: 0) {
                if !store.state.projects.isEmpty {
                    VStack(spacing: 0) {
                        ProjectChips(renaming: $renaming, deleting: $deleting) { addsProject = true }
                        ConnectionBanner()
                    }
                }
            }
            // With several Macs: whose threads these are.
            .navigationTitle(model.macs.count > 1 ? model.endpoint?.name ?? Brand.name : Brand.name)
            .toolbarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .searchable(text: $query, prompt: project.map { "Search \($0.name)" } ?? "Search threads")
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .toolbar { bars }
            .modifier(sheets)
            .opensPorts()
            .onChange(of: router.arrivals) {
                (renaming, deleting, creating, nesting) = (nil, nil, nil, nil)
                (changingIcon, regrouping, newGroupIn, deletingGroup, openLane) = (nil, nil, nil, nil, nil)
                (showsUsage, handingOver) = (false, nil)
            }
            .onAppear {
                if let f = router.pendingFilter {
                    filter = f
                    router.pendingFilter = nil
                }
            }
    }

    // MARK: The list

    /// Of what is shown: all projects, or the picked one.
    private var counts: ThreadSections.Counts {
        ThreadSections.counts(project.map { store.state.threads(inProject: $0.id) } ?? store.state.threads)
    }

    private var list: some View {
        let project = project
        let names = project == nil ? Dictionary(store.state.projects.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a }) : [:]
        let threads = HomeFeed.search(project.map { store.state.threads(inProject: $0.id) } ?? store.state.threads,
                                      query: query, projects: names)
        // Where each thread is listed: a change of status moves its row instead of redrawing the list.
        let places = project == nil ? HomeFeed.sections(threads, filter: filter).map { [$0.id] + $0.threads.map(\.id) } : []
        return List {
            RecoveryBanner()
            if !narrowed, !threads.isEmpty {
                HomeHeadline(counts: counts, isShort: project != nil).homeRow(top: CCXSpace.s12)
            }
            if let project {
                projectSections(project, threads)
            } else {
                allSections(threads)
            }
        }
        .animation(.smooth(duration: 0.35), value: places)
    }

    @ViewBuilder
    private func allSections(_ threads: [CcxThread]) -> some View {
        let sections = HomeFeed.sections(threads, filter: filter)
        ForEach(sections) { section in
            let collapsed = !narrowed && section.kind != .waiting && router.folded.contains(section.id)
            Section {
                FoldHeader(title: section.title, count: section.threads.count,
                           // The headline has just said how many.
                           showsCount: narrowed || section.kind != .waiting, collapsed: collapsed,
                           color: section.kind == .waiting ? .ccxTextPrimary : .ccxTextSecondary,
                           countColor: section.kind == .waiting ? CCXStatus.needsInput.dot : .ccxTextTertiary,
                           identifier: "section.\(section.id)",
                           toggle: section.kind == .waiting || narrowed ? nil : { toggleFold(section.id) })
                    .homeRow(top: CCXSpace.s10)
                if !collapsed {
                    ForEach(section.threads) { t in
                        if section.kind == .waiting {
                            threadRow(t, showsProject: true, card: true)
                        } else {
                            threadRow(t, showsProject: true)
                        }
                    }
                }
            }
        }
        if sections.isEmpty { nothing }
    }

    @ViewBuilder
    private func projectSections(_ project: Project, _ threads: [CcxThread]) -> some View {
        let groups = store.state.groups(inProject: project.id)
        let sections = ThreadSections.build(threads: threads, groups: groups, filter: filter,
                                            doneExpanded: !router.folded.contains(HomeSection.Kind.done.rawValue), searching: searching)
        ProjectHeader(project: project, renaming: $renaming, deleting: $deleting, newGroup: { newGroupIn = project },
                      openLane: { openLane = $0 })
            .homeRow(top: CCXSpace.s4)
        ForEach(sections) { section in
            Section {
                // A row, not a section header: that one would stay on top and cut the rows scrolling under it.
                header(section, groups: groups)
                    .homeRow(top: CCXSpace.s8)
                ForEach(section.visibleRows) { row in
                    threadRow(row.thread, depth: row.depth, preview: section.collapsed)
                }
            }
        }
        if sections.isEmpty { nothing }
    }

    /// A filter or a search without a match, and the way out of it.
    @ViewBuilder private var nothing: some View {
        if narrowed {
            VStack(spacing: CCXSpace.s12) {
                Text(searching ? "No thread matches “\(query)”\(project.map { " in \($0.name)" } ?? "")."
                    : filter == .input ? "Nothing is waiting for you." : "Nothing is working right now.")
                    .font(CCXFont.body)
                    .foregroundStyle(Color.ccxTextTertiary)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("threads.filterEmpty")
                if project != nil || filter != .all {
                    Button(searching ? "Search All Threads" : project != nil ? "Look in All Projects" : "Show All Threads") {
                        withAnimation(.snappy) {
                            if searching || project == nil { filter = .all }
                            router.pick(project: nil)
                        }
                    }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("threads.widen")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, CCXSpace.s40)
            .homeRow()
        }
    }

    @ViewBuilder
    private func header(_ section: ThreadSection, groups: [ThreadGroup]) -> some View {
        switch section.kind {
        case .group:
            if let group = section.group {
                GroupHeader(section: section, group: group, isFirst: group.id == groups.first?.id,
                            isLast: group.id == groups.last?.id, offline: store.isOffline,
                            toggle: narrowed ? nil : { Task { await store.setGroupCollapsed(group.id, !group.collapsed) } },
                            newThread: { creating = NewThreadTarget(projectId: group.projectID, groupId: group.id) },
                            action: { groupAction($0, group) })
            }
        case .ungrouped:
            if !groups.isEmpty { UngroupedHeader() }
        case .done:
            FoldHeader(title: "Done", count: section.count, collapsed: section.collapsed, identifier: "section.done",
                       toggle: narrowed ? nil : { toggleFold(section.id) })
        }
    }

    private func toggleFold(_ section: String) {
        withAnimation(.snappy) { router.toggleFold(section) }
    }

    private func groupAction(_ action: GroupHeader.GroupAction, _ group: ThreadGroup) {
        switch action {
        case .rename: renaming = .group(id: group.id, name: group.name)
        case .color(let c): Task { await store.setGroupColor(group.id, c) }
        case .moveUp: Task { await store.moveGroup(group.id, by: -1) }
        case .moveDown: Task { await store.moveGroup(group.id, by: 1) }
        case .newGroup: newGroupIn = store.state.project(group.projectID)
        case .delete: deletingGroup = group
        }
    }

    private func threadRow(_ thread: CcxThread, depth: Int = 0, preview: Bool = false, showsProject: Bool = false, card: Bool = false) -> some View {
        NavigationLink(value: Route.thread(thread.id)) {
            ThreadRow(id: thread.id, isFork: depth > 0, showsProject: showsProject)
        }
        .homeRow(leading: CGFloat(depth) * Metrics.treeIndent, card: card)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Delete", systemImage: "trash") { deleting = .thread(id: thread.id, title: thread.title) }
                .tint(Color.ccxActionDestructiveBg)
                .disabled(store.isOffline)
                .accessibilityIdentifier("thread.swipe.delete")
            Button("Rename", systemImage: "pencil") { renaming = .thread(id: thread.id, title: thread.title) }
                .tint(Color.ccxStatusIdleDot)
                .disabled(store.isOffline)
        }
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            Button("Group", systemImage: "folder") { regrouping = thread }
                .tint(Color.ccxStatusIdleDot)
                .disabled(store.isOffline)
                .accessibilityIdentifier("thread.swipe.group")
        }
        .contextMenu {
            Group {
                if thread.unread != nil {
                    Button("Mark as Read", systemImage: "envelope.open") { Task { await store.markRead(thread.id) } }
                        .disabled(store.isOffline)
                        .accessibilityIdentifier("thread.markRead")
                }
                Button(thread.status == .done ? "Reopen" : "Mark as Done",
                       systemImage: thread.status == .done ? "arrow.uturn.backward" : "checkmark.circle") {
                    Task { await store.setDone(thread.id, thread.status != .done) }
                }
                .accessibilityIdentifier("thread.done")
                Button("Rename…", systemImage: "pencil") { renaming = .thread(id: thread.id, title: thread.title) }
                Button("Change Icon…", systemImage: "square.grid.3x3") { changingIcon = thread }
                Button("Move to Group…", systemImage: "folder") { regrouping = thread }
                if thread.parentThreadID.flatMap(store.state.thread) != nil {
                    Button("Move to Top Level", systemImage: "arrow.up.to.line") {
                        Task { await store.moveThread(thread.id, under: nil) }
                    }
                }
                HandoffMenuItems(thread: thread) { handingOver = $0 }
                Button("Nest Under…", systemImage: "arrow.turn.down.right") { nesting = thread }
                Button("Delete…", systemImage: "trash", role: .destructive) { deleting = .thread(id: thread.id, title: thread.title) }.tint(.red)
            }
            // Like the thread's own menu: a change waits for the connection.
            .disabled(store.isOffline)
            .menuTint()
        }
        .accessibilityIdentifier(preview ? "thread.waiting.\(thread.id)" : "thread.row.\(thread.id)")
    }

    // MARK: Around it

    @ViewBuilder private var empty: some View {
        if store.state.projects.isEmpty, store.isOffline {
            OfflineView()
        } else if !store.hasLoaded {
            ProgressView("Connecting…").foregroundStyle(Color.ccxTextSecondary)
        } else if store.state.projects.isEmpty {
            ContentUnavailableView {
                Label("No projects", systemImage: "folder")
            } description: {
                Text("A project is a folder on your Mac that Claude works in.")
            } actions: {
                Button("Add Project") { addsProject = true }
                    .buttonStyle(.primaryAction)
                    .disabled(store.isOffline)
                    .accessibilityIdentifier("project.add")
            }
        } else if !narrowed, project.map({ store.state.threads(inProject: $0.id).isEmpty && store.state.groups(inProject: $0.id).isEmpty })
            ?? store.state.threads.isEmpty {
            ContentUnavailableView("No threads yet", systemImage: "bubble.left.and.text.bubble.right",
                                   description: Text("Start one with the button below."))
        }
    }

    @ToolbarContentBuilder private var bars: some ToolbarContent {
        // Small: the headline is what the screen says.
        ToolbarItem(placement: .topBarLeading) {
            Text(model.macs.count > 1 ? model.endpoint?.name ?? Brand.name : Brand.name)
                .font(.headline.width(.expanded))
                .foregroundStyle(Color.ccxTextPrimary)
                .fixedSize()
                .padding(.leading, CCXSpace.s4)
        }
        .sharedBackgroundVisibility(.hidden)
        ToolbarItem(placement: .topBarTrailing) { UsageButton { showsUsage = true } }
        ToolbarItem(placement: .topBarTrailing) { ConnectionPill() }
        ToolbarItem(placement: .bottomBar) {
            Menu {
                Picker("Show", selection: $filter.animation(.snappy)) {
                    ForEach([ThreadFilter.all, .input, .working]) { Text($0.title).tag($0) }
                }
            } label: {
                Image(systemName: filter == .all ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease.circle.fill")
                    .foregroundStyle(Color.ccxTextPrimary)
            }
            .accessibilityLabel("Filter")
            .accessibilityValue(filter.title)
            .accessibilityIdentifier("home.filter")
        }
        ToolbarSpacer(.fixed, placement: .bottomBar)
        DefaultToolbarItem(kind: .search, placement: .bottomBar)
        ToolbarSpacer(.fixed, placement: .bottomBar)
        ToolbarItem(placement: .bottomBar) { newThread }
    }

    /// In a picked project (or the only one) it starts there; else it asks where.
    private var newThread: some View {
        let projects = store.sortedProjects
        return Button {
            creating = NewThreadTarget(projectId: project?.id ?? (projects.count == 1 ? projects.first?.id : nil))
        } label: {
            Image(systemName: "square.and.pencil").foregroundStyle(Color.ccxActionPrimaryFg)
        }
        .buttonStyle(.glassProminent)
        .tint(Color.ccxActionPrimaryBg)
        .disabled(store.isOffline || projects.isEmpty)
        .accessibilityLabel("New thread")
        .accessibilityIdentifier("threads.new")
    }

    private var sheets: HomeSheets {
        HomeSheets(renaming: $renaming, deleting: $deleting, creating: $creating, nesting: $nesting, changingIcon: $changingIcon,
                   regrouping: $regrouping, newGroupIn: $newGroupIn, deletingGroup: $deletingGroup, openLane: $openLane, showsUsage: $showsUsage, addsProject: $addsProject, handingOver: $handingOver)
    }
}

/// What the home list's menus and buttons open.
private struct HomeSheets: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Binding var renaming: ManagedObject?
    @Binding var deleting: ManagedObject?
    @Binding var creating: HomeView.NewThreadTarget?
    @Binding var nesting: CcxThread?
    @Binding var changingIcon: CcxThread?
    @Binding var regrouping: CcxThread?
    @Binding var newGroupIn: Project?
    @Binding var deletingGroup: ThreadGroup?
    @Binding var openLane: Lane?
    @Binding var showsUsage: Bool
    @Binding var addsProject: Bool
    @Binding var handingOver: HandoffTarget?

    func body(content: Content) -> some View {
        content
            .manageActions(renaming: $renaming, deleting: $deleting)
            .sheet(item: $nesting) { NestPicker(thread: $0) }
            .sheet(item: $changingIcon) { ThreadIconSheet(threadId: $0.id) }
            .sheet(item: $regrouping) { MoveToGroupSheet(thread: $0) }
            .sheet(item: $creating) { target in
                NewThreadFlow(target: target) { id in
                    // Cancelled meanwhile: it is in the list, and what you do now goes on.
                    guard creating?.id == target.id else { return }
                    creating = nil
                    router.path.append(.thread(id))
                }
            }
            .sheet(item: $newGroupIn) { NewGroupSheet(projectId: $0.id) }
            .sheet(item: $handingOver) { target in
                HandoffSheet(target: target) {
                    if let thread = store.state.thread(target.threadId) { router.openThread(thread.id, projectId: thread.projectID) }
                }
            }
            .sheet(isPresented: $showsUsage) { AccountUsageSheet() }
            .sheet(isPresented: $addsProject) {
                AddProjectSheet { project in
                    addsProject = false
                    withAnimation(.snappy) { router.pick(project: project.id) }
                }
            }
            .fullScreenCover(item: $openLane) { LaneTerminalScreen(lane: $0) }
            .confirmationDialog("Delete “\(deletingGroup?.name ?? "")”?",
                                isPresented: Binding(get: { deletingGroup != nil }, set: { if !$0 { deletingGroup = nil } }),
                                titleVisibility: .visible, presenting: deletingGroup) { group in
                Button("Delete Group", role: .destructive) { Task { await store.deleteGroup(group.id) } }
                    .accessibilityIdentifier("group.delete.confirm")
                Button("Cancel", role: .cancel) {}
            } message: { group in
                let n = store.state.threads(inProject: group.projectID).count { $0.groupID == group.id }
                Text(n == 0 ? "The group is empty." : "Its \(n) thread\(n == 1 ? "" : "s") move to No group. No thread is deleted.")
            }
    }
}

/// The new-thread sheet, after "which project" where that is open.
private struct NewThreadFlow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let target: HomeView.NewThreadTarget
    let created: (String) -> Void
    @State private var picked: String?
    @State private var addsProject = false

    var body: some View {
        if let id = target.projectId ?? picked {
            NewThreadSheet(projectId: id, groupId: target.groupId, created: created)
        } else if addsProject {
            AddProjectSheet { picked = $0.id }
        } else {
            NavigationStack {
                List(store.sortedProjects) { project in
                    Button { withAnimation(.snappy) { picked = project.id } } label: {
                        HStack(spacing: CCXSpace.s12) {
                            Image(systemName: project.symbol)
                                .foregroundStyle(Color.ccxTextSecondary)
                                .frame(width: CCXSpace.s24)
                            VStack(alignment: .leading, spacing: CCXSpace.s2) {
                                Text(project.name).font(.callout.weight(.medium)).foregroundStyle(Color.ccxTextPrimary)
                                Text(Format.shortPath(project.repoPath))
                                    .font(CCXFont.meta)
                                    .foregroundStyle(Color.ccxTextTertiary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: CCXSize.touchTarget, alignment: .leading)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .accessibilityIdentifier("new.in.\(project.id)")
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .background(Color.ccxSurfaceRaised)
                .navigationTitle("New Thread In")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Add Project", systemImage: "folder.badge.plus") { addsProject = true }
                            .disabled(store.isOffline)
                            .accessibilityIdentifier("new.addProject")
                    }
                }
            }
            .presentationDetents([.medium, .large])
            .sheetSurface()
        }
    }
}

private extension View {
    /// A row on the page itself: no card, no separator.
    func homeRow(top: CGFloat = 0, leading: CGFloat = 0, card: Bool = false) -> some View {
        let side = card ? CCXSpace.s12 + CCXSpace.s16 : CCXSpace.s16, room = card ? CCXSpace.s4 : 0
        return listRowBackground(Group {
                if card {
                    WaitingCard(radius: 24, fill: .ccxSurfacePanel).padding(.horizontal, CCXSpace.s12).padding(.vertical, CCXSpace.s4)
                } else {
                    Color.clear
                }
            })
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: top + room, leading: side + leading, bottom: room, trailing: side))
    }
}
