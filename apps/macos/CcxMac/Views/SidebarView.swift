import AppKit
import SwiftUI

/// Projects → groups → threads (direction B of docs/design/sidebar): search, triage filter, project headers with a
/// status bar, coloured group chips with guide lines, one-line rows with a second line only where it helps, the selected
/// thread boxed with its lanes and forks, "No group" and a collapsed "Done" per project.
///
/// Fast with hundreds of threads: the store keeps the sidebar as a memoised value (`MacStore.sidebar`, rebuilt only
/// for events that change it); here it is filtered and flattened (O(n)) and drawn in a lazy stack; rows never read
/// the daemon state themselves.
struct SidebarView: View {
    @Environment(AppModel.self) private var model

    static let topBarHeight: CGFloat = 40

    var body: some View {
        VStack(spacing: 0) {
            SidebarTopBar()
            SearchButton { model.paletteOpen = true }
                .padding(.horizontal, 10)
                .padding(.bottom, 4)
            InboxButton()
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
            TriageBar()
                .padding(.horizontal, 10)
                .padding(.bottom, 10)
            SidebarList()
            // This Mac's app is the one that is updated: not in another Mac's window.
            if model.remote == nil { UpdateNotice() }
            SidebarFooter()
        }
        .background {
            ZStack {
                let settings = TerminalSettings.shared
                if settings.look != .graphite {
                    // macOS's sidebar material is a grey of its own and lets hardly any of the desktop through a dark tint:
                    // here the terminal's blur and opacity, so both sides of the window look alike.
                    if settings.sidebarOpacity < 0.995 { DesktopBlur(radius: settings.blurRadius) }
                    Color(sbHex: settings.look.page(opacity: settings.sidebarOpacity) ?? 0).opacity(settings.sidebarOpacity)
                } else {
                    // The translucent sidebar of Finder, Notes or Xcode, darkened so the colours tuned for SB.background
                    // still read. AppKit makes it opaque by itself in an inactive window and with Reduce Transparency on.
                    SidebarMaterial()
                    SB.background.opacity(SB.materialTint)
                }
            }
            .ignoresSafeArea()
        }
        .overlay(alignment: .trailing) { Rectangle().fill(SB.edge).frame(width: 1) }
    }
}

/// The desktop behind the window, blurred as behind a translucent terminal.
private struct DesktopBlur: NSViewRepresentable {
    var radius: CGFloat

    func makeNSView(context: Context) -> TerminalBlurView {
        let view = TerminalBlurView.behindWindow()
        view.radius = radius
        return view
    }

    func updateNSView(_ view: TerminalBlurView, context: Context) { view.radius = radius }
}

/// macOS's own sidebar material, blurring what is behind the window.
struct SidebarMaterial: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .sidebar
        view.blendingMode = .behindWindow
        view.state = .followsWindowActiveState
        #if DEBUG
        // The preview window for screenshots is never the active one.
        if DebugLaunch.background { view.state = .active }
        #endif
        view.appearance = NSAppearance(named: .darkAqua)
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

/// Room for the traffic lights; "+" (new thread / group / project) and the sidebar toggle on the right.
private struct SidebarTopBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 2) {
            WindowDragArea().frame(maxWidth: .infinity, maxHeight: .infinity)
            Menu {
                Section(model.currentProjectId.flatMap { model.store.project($0)?.name }.map { "In \($0)" } ?? "New") {
                    NewThreadMenuItems(projectId: nil)
                }
                Button { model.newGroup() } label: { Label("New Group", systemImage: "square.grid.2x2") }
                    .disabled(model.currentProjectId == nil)
                Divider()
                Button { model.addProject() } label: { Label("Add Project…", systemImage: "folder.badge.plus") }
            } label: {
                Image(systemName: "plus").font(.system(size: 12.5, weight: .medium)).foregroundStyle(SB.muted)
                    .frame(width: 26, height: 24).contentShape(Rectangle())
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .modifier(BarHighlight())
            .help("New…")
            BarButton(symbol: "sidebar.left", help: "Hide Sidebar (⌃⌘S)") { model.toggleSidebar() }
        }
        .padding(.leading, 78)
        .padding(.trailing, 8)
        .frame(height: SidebarView.topBarHeight)
    }
}

private struct SearchButton: View {
    var action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass").font(.system(size: 11, weight: .medium))
                Text("Jump to thread, group, branch").font(.system(size: 12.5)).lineLimit(1)
                Spacer(minLength: 4)
                Text("⌘K").font(.system(size: 10.5, weight: .medium)).foregroundStyle(SB.muted)
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(RoundedRectangle(cornerRadius: 4).fill(SB.kbd))
                    .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.05)).frame(height: 1).padding(.horizontal, 2) }
            }
            .foregroundStyle(SB.faint2)
            .padding(.horizontal, 8)
            .frame(height: 28)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(hover ? Color(sbHex: 0x202024) : SB.field))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(SB.fieldStroke))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityLabel("Jump to thread, group, branch")
    }
}

/// Needs You N · Working N · All N: filters every project at once.
private struct TriageBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let c = model.store.counts
        HStack(spacing: 4) {
            TriageButton(filter: .input, label: "Needs You", count: c.input)
            TriageButton(filter: .working, label: "Working", count: c.working)
            TriageButton(filter: .all, label: "All", count: c.all)
        }
    }
}

private struct TriageButton: View {
    @Environment(AppModel.self) private var model
    var filter: TriageFilter
    var label: String
    var count: Int
    @State private var hover = false

    var body: some View {
        let on = model.sidebarFilter == filter
        Button {
            model.sidebarFilter = on && filter != .all ? .all : filter
        } label: {
            HStack(spacing: 5) {
                if filter != .all {
                    Circle().fill(filter == .input ? SB.waiting : SB.working).frame(width: 6, height: 6)
                }
                Text(label)
                Text("\(count)").monospacedDigit().opacity(0.8)
            }
            .font(.system(size: 11.5, weight: .medium))
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(on ? .white : SB.muted)
            .opacity(count > 0 || on ? 1 : 0.5)
            .frame(maxWidth: .infinity)
            .frame(height: 24)
            .background(RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(on ? 0.12 : hover ? 0.05 : 0)))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color.white.opacity(on ? 0.1 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(filter == .all ? "Show every thread" : filter == .input ? "Only threads waiting for you" : "Only threads Claude is working in")
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// One clock for every "8m" and "Working 3m". Beside the list, not around it: only what says a time follows a tick.
@MainActor
@Observable
final class SidebarClock {
    var now = Date.now

    struct Tick: View {
        let clock: SidebarClock

        var body: some View {
            TimelineView(.aligned(every: 30)) { ctx in
                Color.clear.onChange(of: ctx.date, initial: true) { clock.now = ctx.date }
            }
            .accessibilityHidden(true)
        }
    }
}

/// Where the threads and groups on screen are in the list: a click on one gives the list the keyboard. One on a header or
/// beside them leaves it where it is, in the terminal mostly. Not observed: nothing is drawn from it.
@MainActor
final class SidebarPlaces {
    static let space = "sidebar.list"
    fileprivate var frames: [String: CGRect] = [:]

    func takesKeyboard(at point: CGPoint) -> Bool { frames.values.contains { $0.contains(point) } }
}

/// The flattened, filtered sidebar in a lazy stack. Keyboard (SidebarKeyboard) while it has focus (⌘⇧E or a click
/// on it): ↑/↓ move the selection, ←/→ collapse / expand, Enter opens, Delete asks to delete.
private struct SidebarList: View {
    @Environment(AppModel.self) private var model
    @FocusState private var focused: Bool
    @State private var clock = SidebarClock()
    @State private var places = SidebarPlaces()

    var body: some View {
        let filter = model.sidebarFilter
        let base = model.store.sidebar
        let shown = base.filtered(filter)
        let items = SidebarLayout.items(shown, expandedDone: model.expandedDone,
                                        expandedWorktrees: model.expandedWorktrees,
                                        collapsedProjects: model.collapsedProjects, foldedLanes: model.foldedLanes,
                                        filtering: filter != .all)
        ScrollViewReader { proxy in
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in
                        SidebarItemView(item: item, places: places, keyboard: focused && model.sidebarCursor == item.id)
                            .id(item.id)
                    }
                    if items.isEmpty, filter != .all {
                        Text(filter == .input ? "Nothing is waiting for you." : "Claude isn't working anywhere right now.")
                            .font(.system(size: 12)).foregroundStyle(SB.faint)
                            .frame(maxWidth: .infinity).padding(.top, 24)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
                .coordinateSpace(.named(SidebarPlaces.space))
                .background(MouseDownWatcher { [places] in if places.takesKeyboard(at: $0) { focused = true } })
                .environment(clock)
            }
            .background(SidebarClock.Tick(clock: clock))
            .scrollIndicators(.never)
            // Beside the rows (the room under them): a terminal leaves its project.
            .dropDestination(for: String.self) { items, _ in
                guard let id = items.first.flatMap(ThreadDrag.threadId),
                      model.store.canMoveTerminal(id, toProject: nil) else { return false }
                Task { await model.store.moveTerminal(id, toProject: nil) }
                return true
            }
            // The keyboard's place is under the list, not around it: focus is part of the environment, and every change of
            // it in the window (two for each tab switch) went through all the rows.
            .background {
                Color.clear
                    .focusable()
                    .focusEffectDisabled()
                    .focused($focused)
                    .onKeyPress(keys: [.upArrow, .downArrow, .leftArrow, .rightArrow, .return, .delete, .deleteForward]) { press in
                        // ⌃⌘↓ is Go to Next Waiting Thread, not a move of the selection.
                        guard !press.modifiers.contains(.control), let key = Self.key(press.key) else { return .ignored }
                        if model.sidebarCursor == nil || !items.contains(where: { $0.id == model.sidebarCursor }) {
                            model.sidebarCursor = SidebarKeyboard.initialCursor(items, selectedThread: model.sidebarSelection)
                            if key == .up || key == .down { return .handled }
                        }
                        apply(SidebarKeyboard.handle(key, cursor: model.sidebarCursor, items: items), proxy: proxy)
                        return .handled
                    }
                    .accessibilityHidden(true)
            }
            .onChange(of: focused) {
                guard focused, !items.contains(where: { $0.id == model.sidebarCursor }) else { return }
                model.sidebarCursor = SidebarKeyboard.initialCursor(items, selectedThread: model.sidebarSelection)
            }
            .onChange(of: model.sidebarFocusRequest) { focused = true }
            .accessibilityLabel("Threads")
            .onChange(of: model.revealGroup) {
                guard let g = model.revealGroup else { return }
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("g-\(g)", anchor: .center) }
                model.revealGroup = nil
            }
        }
    }
}

extension SidebarList {
    static func key(_ k: KeyEquivalent) -> SidebarKey? {
        switch k {
        case .upArrow: .up
        case .downArrow: .down
        case .leftArrow: .left
        case .rightArrow: .right
        case .return: .enter
        case .delete, .deleteForward: .delete
        default: nil
        }
    }

    func apply(_ action: SidebarKeyAction, proxy: ScrollViewProxy) {
        switch action {
        case .none: break
        case .move(let id):
            model.sidebarCursor = id
            proxy.scrollTo(id)
        case .openThread(let id): model.open(.thread(id))
        case .openLane(let id): model.openLane(id)
        case .setGroupCollapsed(let id, let collapsed):
            if model.store.group(id)?.collapsed != collapsed { model.toggleGroup(id) }
        case .setProjectCollapsed(let id, let collapsed):
            if collapsed { model.collapsedProjects.insert(id) } else { model.collapsedProjects.remove(id) }
        case .setDoneExpanded(let id, let expanded):
            if model.expandedDone.contains(id) != expanded { model.toggleDone(id) }
        case .setWorktreesExpanded(let id, let expanded):
            if model.expandedWorktrees.contains(id) != expanded { model.toggleWorktrees(id) }
            // Hiding removes the row the cursor is on: keep it on the project, not wherever the next key would reset it.
            if !expanded { model.sidebarCursor = "h-\(id)" }
        case .setLanesFolded(let id, let folded):
            if model.foldedLanes.contains(id) != folded { model.toggleLanes(id) }
        case .deleteThread(let id): model.sheet = .deleteThread(id)
        case .deleteGroup(let id): model.askDeleteGroup(id)
        case .deleteProject(let id): model.sheet = .deleteProject(id)
        }
    }
}

/// One item with its chrome: the group's indent and guide line, the selection box and bar, fork connectors.
private struct SidebarItemView: View {
    @Environment(AppModel.self) private var model
    /// Without the selection.
    var item: SidebarItem
    let places: SidebarPlaces
    /// The sidebar's keyboard selection is on this item (and the sidebar has focus).
    var keyboard = false

    var body: some View {
        let item = item.marked(selected: item.treeThreads.first { model.isSidebarSelection($0) })
        content(item)
            .overlay {
                if keyboard {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .strokeBorder(SB.working.opacity(0.85), lineWidth: 1.5)
                        .allowsHitTesting(false)
                }
            }
            .modifier(ItemChrome(item: item))
            .accessibilityAddTraits(keyboard ? .isSelected : [])
            .onGeometryChange(for: CGRect?.self) { [isPlace] in isPlace ? $0.frame(in: .named(SidebarPlaces.space)) : nil } action: { [places, id = item.id] in
                places.frames[id] = $0
            }
            .onDisappear { [places, id = item.id] in places.frames[id] = nil }
    }

    private var isPlace: Bool {
        switch item.kind {
        case .row, .group: true
        default: false
        }
    }

    @ViewBuilder private func content(_ item: SidebarItem) -> some View {
        switch item.kind {
        case .project(let p, let collapsed): ProjectHeader(project: p, collapsed: collapsed)
        case .group(let s, let pid): GroupHeader(section: s, projectId: pid)
        case .groupEmpty: GroupEmptyHint()
        case .row(let r, let preview): ThreadRow(row: r, preview: preview, selected: item.selected, boxed: item.box,
                                               lanesFolded: item.lanesFolded)
        case .lane(let l, _): LaneRow(lane: l)
        case .noGroup(let pid): NoGroupLabel(projectId: pid)
        case .done(let pid, let count, let expanded): DoneHeader(projectId: pid, count: count, expanded: expanded)
        case .freeLane(let l): FreeLaneRow(lane: l)
        case .worktrees(let pid, let count, let dirty, let expanded):
            WorktreesHeader(projectId: pid, count: count, dirty: dirty, expanded: expanded)
        case .worktree(let w): WorktreeRow(worktree: w)
        case .empty(let pid): EmptyProjectRow(projectId: pid)
        case .gap(let h): Color.clear.frame(height: h)
        }
    }
}

/// Indent, guide line, box segment, selection bar and fork / lane connectors of one item.
private struct ItemChrome: ViewModifier {
    var item: SidebarItem

    private var depth: Int {
        switch item.kind {
        case .row(let r, let preview): preview ? 0 : r.depth
        case .lane(_, let d): d
        default: 0
        }
    }

    func body(content: Content) -> some View {
        let d = depth
        content
            .padding(.leading, CGFloat(d) * SB.nestIndent)
            .overlay(alignment: .topLeading) {
                if d > 0 { Connector(depth: d, last: item.lastInNest, lane: { if case .lane = item.kind { true } else { false } }()) }
            }
            .background { if let box = item.box { BoxSegment(position: box) } }
            .overlay(alignment: .topLeading) {
                if item.selected {
                    Capsule().fill(item.groupColor?.base ?? SB.working)
                        .frame(width: 3, height: 15)
                        .offset(x: item.inGroupBody ? -(SB.groupIndent - SB.guideX) - 1.5 : -6.5, y: 5.5)
                }
            }
            .padding(.leading, item.inGroupBody ? SB.groupIndent : 0)
            .background(alignment: .leading) {
                if item.inGroupBody {
                    Rectangle().fill(SB.guide).frame(width: 1).padding(.leading, SB.guideX)
                }
            }
    }
}

/// "├─" / "└─" from the parent row down to a lane or fork.
private struct Connector: View {
    var depth: Int
    var last: Bool
    var lane: Bool

    var body: some View {
        let x = CGFloat(depth - 1) * SB.nestIndent + 12
        let mid: CGFloat = lane ? 10.5 : 12
        Canvas { ctx, size in
            var v = Path()
            v.move(to: CGPoint(x: x + 0.5, y: 0))
            v.addLine(to: CGPoint(x: x + 0.5, y: last ? mid : size.height))
            var h = Path()
            h.move(to: CGPoint(x: x, y: mid + 0.5))
            h.addLine(to: CGPoint(x: x + 9, y: mid + 0.5))
            ctx.stroke(v, with: .color(SB.nest), lineWidth: 1)
            ctx.stroke(h, with: .color(SB.nest), lineWidth: 1)
        }
        .allowsHitTesting(false)
    }
}

/// One segment of the rounded box around the selected tree (its top, middle or bottom item, or all of it).
private struct BoxSegment: View {
    var position: SidebarBox

    var body: some View {
        let r: CGFloat = 6
        let top: CGFloat = position == .top || position == .single ? r : 0
        let bottom: CGFloat = position == .bottom || position == .single ? r : 0
        let shape = UnevenRoundedRectangle(topLeadingRadius: top, bottomLeadingRadius: bottom,
                                           bottomTrailingRadius: bottom, topTrailingRadius: top, style: .continuous)
        ZStack {
            shape.fill(SB.boxFill)
            shape.strokeBorder(SB.boxStroke, lineWidth: 1)
                // Hide the edge shared with the next / previous segment.
                .padding(.top, position == .middle || position == .bottom ? -2 : 0)
                .padding(.bottom, position == .middle || position == .top ? -2 : 0)
        }
        .clipped()
        .padding(.bottom, position == .bottom || position == .single ? -3 : 0)
        .allowsHitTesting(false)
    }
}

/// Project: monogram tile, name, "8 repos" / branch, and the waiting / working / failed bar.
private struct ProjectHeader: View {
    @Environment(AppModel.self) private var model
    var project: SidebarProject
    var collapsed: Bool
    @State private var hover = false
    @State private var dropTarget = false

    var body: some View {
        HStack(spacing: 8) {
            if project.isHome {
                Image(systemName: "terminal").font(.system(size: 11, weight: .semibold)).foregroundStyle(SB.muted)
                    .frame(width: 18, height: 18)
            } else {
                Monogram(text: project.monogram, seed: project.name)
            }
            Text(project.name)
                .font(.system(size: 12.5, weight: .bold))
                .foregroundStyle(SB.textStrong)
                .lineLimit(1)
                .layoutPriority(1)
                // As a group's name: double-click renames, a click still folds.
                .onTapGesture {
                    toggleCollapsed()
                    if Click.count == 2, !project.isHome { model.sheet = .renameProject(project.id) }
                }
                .help(project.isHome ? "Terminals in no project" : "\(project.repoPath)\nDouble-click to rename")
            if !project.subtitle.isEmpty {
                Text(project.subtitle).font(SB.mono).foregroundStyle(SB.faint).lineLimit(1)
            }
            if collapsed {
                Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold)).foregroundStyle(SB.faint)
            }
            Spacer(minLength: 4)
            Menu {
                NewThreadMenuItems(projectId: project.id)
                Divider()
                Button { model.newGroup(projectId: project.id) } label: { Label("New Group", systemImage: "square.grid.2x2") }
            } label: {
                Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(SB.muted)
                    .frame(width: 20, height: 20).contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .shownOnHover(hover)
            .help("New in \(project.name)")
            if project.idleWorktreeCount > 0 {
                WorktreesButton(project: project, collapsed: collapsed)
            }
        }
        .padding(.leading, 4)
        // A thread row's content ends 6 in; the ⎇ button's own 5 of padding (its hover fill) makes up the rest.
        .padding(.trailing, project.idleWorktreeCount > 0 ? 1 : 6)
        .frame(height: 30)
        .background(RoundedRectangle(cornerRadius: 5).fill(dropTarget ? SB.working.opacity(0.12) : .clear))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { toggleCollapsed() }
        .help(project.repoPath)
        // A terminal of another project: into this one. A thread of this one: out of its group or nest.
        .dropDestination(for: String.self) { items, _ in
            guard let id = items.first.flatMap(ThreadDrag.threadId) else { return false }
            return model.store.dropThread(id, onProject: project.id)
        } isTargeted: { dropTarget = $0 }
        .contextMenu { ProjectMenuItems(projectId: project.id, worktrees: project.idleWorktreeCount) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(project.isHome ? "" : "Project ")\(project.name)\(project.subtitle.isEmpty ? "" : ", \(project.subtitle)"), \(collapsed ? "collapsed" : "expanded")")
        .accessibilityAddTraits(.isHeader)
        .accessibilityAction { toggleCollapsed() }
        .accessibilityAction(named: "Rename") { model.sheet = .renameProject(project.id) }
    }

    private func toggleCollapsed() {
        if model.collapsedProjects.contains(project.id) { model.collapsedProjects.remove(project.id) }
        else { model.collapsedProjects.insert(project.id) }
    }
}

/// "⎇ 39 ●" at the right of a project header: the worktrees no thread works in (Claude's own, a tool's, a workspace's
/// unclaimed lanes). Folded by default, since a worktree a thread works in already has its row; a click (or Show
/// Worktrees in the project's menu) lists them under the header. The amber dot: some have uncommitted changes.
private struct WorktreesButton: View {
    @Environment(AppModel.self) private var model
    var project: SidebarProject
    var collapsed: Bool
    @State private var hover = false

    var body: some View {
        let open = !collapsed && model.expandedWorktrees.contains(project.id)
        let count = project.idleWorktreeCount, dirty = project.idleWorktreeDirty
        Button(action: toggle) {
            // Laid out like a thread row's "⎇ 28m" (same spacing, same "000m" column), so header and row marks share
            // one column.
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.branch").font(.system(size: 9.5, weight: .medium))
                ZStack(alignment: .trailing) {
                    Text("000m").font(SB.mono).hidden()
                    HStack(spacing: 3) {
                        Text("\(count)").font(SB.mono)
                        if dirty > 0 { Circle().fill(SB.waiting).frame(width: 5, height: 5) }
                    }
                }
                .fixedSize()
            }
            .foregroundStyle(open || hover ? SB.muted : SB.faint)
            .padding(.horizontal, 5)
            .frame(height: 18)
            .background(RoundedRectangle(cornerRadius: 4).fill(open ? SB.hover : hover ? SB.hover.opacity(0.6) : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .onHover { hover = $0 }
        .help("\(count) worktree\(count == 1 ? "" : "s") no thread works in\(dirty > 0 ? ", \(dirty) with uncommitted changes" : "")"
              + "\n\(open ? "Click to hide them" : "Click to show them")")
        .accessibilityLabel("Worktrees, \(count)\(dirty > 0 ? ", \(dirty) with changes" : ""), \(open ? "shown" : "hidden")")
    }

    private func toggle() {
        if collapsed {
            model.collapsedProjects.remove(project.id)
            model.toggleWorktreesShown(project.id, true)
        } else {
            model.toggleWorktrees(project.id)
        }
    }
}

private struct ProjectMenuItems: View {
    @Environment(AppModel.self) private var model
    var projectId: String
    var worktrees = 0

    var body: some View {
        if let project = model.store.project(projectId) {
            NewThreadMenuItems(projectId: project.id)
            Button("New Group") { model.newGroup(projectId: project.id) }
            if worktrees > 0 {
                let shown = model.expandedWorktrees.contains(project.id) && !model.collapsedProjects.contains(project.id)
                Button(shown ? "Hide Worktrees" : "Show Worktrees (\(worktrees))") {
                    model.collapsedProjects.remove(project.id)
                    model.toggleWorktreesShown(project.id, !shown)
                }
            }
            if !project.isHome {
                Divider()
                Button("Rename Project…") { model.sheet = .renameProject(project.id) }
                Button("Reveal in Finder") { model.revealInFinder(project.repoPath) }.disabled(!model.canRevealInFinder)
                Button("Copy Path") { copy(project.repoPath) }
                Divider()
                Button("Remove Project…", role: .destructive) { model.sheet = .deleteProject(project.id) }
            }
        }
    }
}

/// Two letters on a gradient tile, colour picked from the name.
private struct Monogram: View {
    var text: String
    var seed: String

    private static let gradients: [(UInt32, UInt32)] = [
        (0x7da7ff, 0x4b78ea), (0xffa07a, 0xe0603f), (0xb39dff, 0x7b5ce6), (0x6fdcc4, 0x2aa58b),
        (0xf7a3cb, 0xd65a95), (0xf5d68f, 0xd9a432), (0x9fd36f, 0x5fa33a),
    ]

    var body: some View {
        let g = Self.gradients[abs(seed.unicodeScalars.reduce(7) { ($0 &* 31 &+ Int($1.value)) % 9973 }) % Self.gradients.count]
        Text(text)
            .font(.system(size: 9.5, weight: .heavy))
            .tracking(-0.2)
            .foregroundStyle(Color(sbHex: 0x0e0e10))
            .frame(width: 18, height: 18)
            .background(RoundedRectangle(cornerRadius: 5, style: .continuous)
                .fill(LinearGradient(colors: [Color(sbHex: g.0), Color(sbHex: g.1)], startPoint: .topLeading, endPoint: .bottomTrailing)))
    }
}

private struct EmptyProjectRow: View {
    @Environment(AppModel.self) private var model
    var projectId: String

    var body: some View {
        Button { model.projectLanding = projectId; model.focusedProjectId = projectId } label: {
            HStack(spacing: 8) {
                Image(systemName: "plus").font(.system(size: 10, weight: .semibold)).frame(width: 14)
                Text("Start \(CodingAgent.name(model.newThreadAgent(projectId))) or a terminal…").font(.system(size: 12))
            }
            .foregroundStyle(SB.faint)
            .padding(.horizontal, 6)
            .frame(height: SB.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// The ways to start something in a project (+ menu, project header, context menus).
struct NewThreadMenuItems: View {
    @Environment(AppModel.self) private var model
    var projectId: String?
    /// New threads go into this group (the group header's "+").
    var groupId: String? = nil

    var body: some View {
        let shortcuts = projectId == nil && groupId == nil
        Button { model.newThread(.terminal, projectId: projectId, groupId: groupId) } label: {
            Label("New Terminal", systemImage: "terminal")
        }
        .keyboardShortcut(shortcuts ? KeyboardShortcut("t", modifiers: .command) : nil)
        // ⌘N starts the one chosen last in the project.
        let next = model.newThreadAgent(projectId ?? model.currentProjectId)
        Button { model.newThread(.claude, projectId: projectId, groupId: groupId, agent: CodingAgent.claude) } label: {
            Label("New Claude Thread", systemImage: "sparkle")
        }
        .keyboardShortcut(shortcuts && next == CodingAgent.claude ? KeyboardShortcut("n", modifiers: .command) : nil)
        ForEach(model.otherAgents, id: \.id) { agent in
            Button { model.newThread(.claude, projectId: projectId, groupId: groupId, agent: agent.id) } label: {
                Label("New \(agent.name) Thread", systemImage: CodingAgent.symbol(agent.id))
            }
            .keyboardShortcut(shortcuts && next == agent.id ? KeyboardShortcut("n", modifiers: .command) : nil)
            .disabled(!agent.ready)
            .help(agent.reason ?? "")
        }
        // Workspace projects (a folder of repositories): the session's own skills create lanes, so no branch picker.
        if !(model.store.project(projectId ?? model.currentProjectId ?? "")?.isWorkspace ?? false) {
            Button { model.newThread(.worktree, projectId: projectId, groupId: groupId) } label: {
                Label("New Worktree Thread…", systemImage: "arrow.triangle.branch")
            }
            .keyboardShortcut(shortcuts ? KeyboardShortcut("n", modifiers: [.command, .shift]) : nil)
        }
    }
}

enum SidebarStatus {
    /// "Working", "Needs input", "Shell exited", "from fix login", "feat/auth · 5m"…
    @MainActor
    static func text(_ t: CcxThread, store: MacStore) -> String {
        if let note = t.statusNote, !note.isEmpty { return note }
        if t.status != .needsInput, let a = store.state.activity(t.id), a.state == .working { return "\(a.verb)…" }
        switch t.status {
        case .working:
            return "Working…"
        case .needsInput:
            return store.state.pendingPermission(forThread: t.id).map { "Wants to use \($0.toolName)" } ?? "Needs your input"
        case .failed: return "Failed"
        case .exited:
            if t.lastExit?.what == .shell || (t.kind == .terminal && t.lastExit == nil) { return "Shell exited" }
            return t.resumable == true ? "\(t.agentName) ended" : "\(t.agentName) didn't start"
        case .dormant: return "Resumes when opened"
        case .done: return "Done"
        case .idle:
            break
        }
        if let hint = store.forkedFromHint(t) { return hint }
        if t.kind == .terminal && t.claudeRunning != true { return t.branch.map { "Shell · \($0)" } ?? "Shell" }
        if let branch = t.branch, !branch.isEmpty, t.kind != .terminal, t.ownsBranch == true { return "\(branch) · \(Format.ago(t.updatedDate))" }
        return "Idle · \(Format.ago(t.updatedDate))"
    }
}

/// Context menu shared by sidebar rows and tabs.
struct ThreadMenuItems: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread
    /// Where "Change Icon…" opens its picker (default: the thread's tab).
    var iconPicker: IconPickerTarget?
    /// Renames in place (a tab); nil: in a sheet.
    var rename: (() -> Void)?

    var body: some View {
        let t = thread
        Button("Open") { model.open(.thread(t.id)) }
        if let rename {
            Button("Rename", action: rename)
        } else {
            Button("Rename…") { model.sheet = .renameThread(t.id) }
        }
        if model.daemon.supports("thread.icon") {
            Button("Change Icon…") { model.iconPicker = iconPicker ?? .tab(t.id) }
        }
        if t.kind == .terminal, t.claudeRunning != true, t.status != .exited {
            Button("Start Claude") { model.startClaude(t.id) }
        }
        if !t.isUnmanaged && t.canFork != false && model.supports(.fork, t) {
            Button("Fork") { model.fork(t.id) }
        }
        HandoffMenuItems(thread: t)
        if model.selectedTab != .thread(t.id) {
            Button("Open Side by Side") {
                model.setSplit(.thread(t.id))
            }
        }
        Divider()
        if ThreadNesting.isNested(t, in: model.store.state.threads) {
            Button("Move to Top Level") { Task { await model.store.moveThread(t.id, under: nil) } }
        }
        Button("Nest Under…") { model.sheet = .nestThread(t.id) }
        MoveToGroupMenu(thread: t)
        MoveToProjectMenu(thread: t)
        Divider()
        Button(t.pinned ? "Unpin" : "Pin") { Task { await model.store.setPinned(t.id, !t.pinned) } }
        Button(t.status == .done ? "Reopen" : "Mark as Done") { Task { await model.store.setDone(t.id, t.status != .done) } }
        if let exit = TabExitState.of(t) {
            switch exit {
            case .shellExited: Button("Restart Shell") { model.restartShell(t.id) }
            case .claudeEnded(let sid, _): Button("Resume Conversation") { model.startClaude(t.id, resume: sid) }
            case .claudeFailed: Button("Retry \(t.agentName)") { model.startClaude(t.id) }
            }
        }
        Divider()
        Button("Reveal in Finder") { model.revealInFinder(t.workingDirectory) }.disabled(!model.canRevealInFinder)
        if WorktreeFolder.mismatched(t) {
            Button("Rename Folder to Match Branch…") { model.sheet = .moveWorktree(t.id) }
        }
        if let sid = t.activeSessionID, let command = CodingAgent.resumeCommand(t.agent, session: sid) {
            Button("Copy Resume Command") { copy(command) }
        }
        let pullRequests = model.store.state.pullRequests(t.id)
        if !pullRequests.isEmpty {
            Divider()
            PullRequestMenuItems(pullRequests: pullRequests)
        }
        Divider()
        Button(t.kind == .terminal ? "End Shell…" : "Delete Thread…", role: .destructive) { model.sheet = .deleteThread(t.id) }
    }
}

/// "Move to Group ▸": the project's groups (✓ current), No Group, New Group.
struct MoveToGroupMenu: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let current = ThreadGroupingRules.root(of: thread, in: model.store.state.threads).groupID
        Menu("Move to Group") {
            ForEach(model.store.groups(inProject: thread.projectID)) { g in
                Button {
                    Task { await model.store.moveThread(thread.id, toGroup: g.id) }
                } label: {
                    Label { Text(g.name) } icon: { Image(nsImage: g.color.menuImage) }
                }
                .disabled(current == g.id)
            }
            Divider()
            Button("No Group") { Task { await model.store.moveThread(thread.id, toGroup: nil) } }
                .disabled(current == nil)
            Button("New Group…") {
                let pid = thread.projectID, tid = thread.id
                Task {
                    if let g = await model.store.createGroup(projectId: pid, name: GroupRules.nextName(projectId: pid, in: model.store.groups)) {
                        await model.store.moveThread(tid, toGroup: g.id)
                        model.revealGroup = g.id
                        model.renamingGroup = g.id
                    }
                }
            }
        }
    }
}

/// "Move to Project ▸" of a plain terminal: No Project, and every other project.
struct MoveToProjectMenu: View {
    @Environment(AppModel.self) private var model
    var thread: CcxThread

    var body: some View {
        let store = model.store
        let targets = store.sortedProjects.filter { store.canMoveTerminal(thread.id, toProject: $0.id) }
        let out = store.canMoveTerminal(thread.id, toProject: nil)
        if out || !targets.isEmpty {
            Menu("Move to Project") {
                ForEach(targets) { p in
                    Button(p.name) { Task { await store.moveTerminal(thread.id, toProject: p.id) } }
                }
                Divider()
                Button("No Project") { Task { await store.moveTerminal(thread.id, toProject: nil) } }.disabled(!out)
            }
        }
    }
}

private struct SidebarFooter: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(dotColor).frame(width: 6, height: 6)
            Text(statusText)
                .font(.system(size: 11))
                .foregroundStyle(SB.faint2)
                .lineLimit(1)
                .help(model.daemon.runningVersion.map { "\(Brand.name)'s background service \($0)" } ?? "")
            if let remote = model.remote, model.daemon.remoteIsOlder {
                Text("Older version")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(Color.ccxStatusNeedsInputFg)
                    .lineLimit(1)
                    .help("\(remote.name) runs an older \(Brand.name) than this Mac. Update it there to get the same fixes.")
            }
            Spacer(minLength: 4)
            UsageButton()
            Button { model.addProject() } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(Color(sbHex: 0x9a9aa3))
                    .modifier(BarHighlight())
            }
            .buttonStyle(.plain)
            .help("Add Project… (⌘O)")
            .accessibilityLabel("Add Project")
        }
        .padding(.horizontal, 12)
        .frame(height: 34)
        .overlay(alignment: .top) { Rectangle().fill(Color(sbHex: 0x232326)).frame(height: 1) }
    }

    private var statusText: String {
        if let remote = model.remote {
            switch model.store.connection {
            case .connected: return model.latencyMs.map { "\(remote.name) · \($0) ms" } ?? remote.name
            case .connecting: return "\(remote.name) · connecting…"
            case .offline: return "\(remote.name) · offline"
            }
        }
        switch model.store.connection {
        case .connected: return "Connected"
        case .connecting: return "Connecting…"
        case .offline: return "Reconnecting…"
        }
    }

    private var dotColor: Color {
        switch model.store.connection {
        case .connected: .ccxStatusDoneDot
        case .connecting: .ccxStatusIdleDot
        case .offline: .ccxStatusFailedDot
        }
    }
}

func copy(_ text: String, to pasteboard: NSPasteboard = .general) {
    pasteboard.clearContents()
    pasteboard.setString(text, forType: .string)
}

/// Group chip drag payload (reorder groups).
enum GroupDrag {
    static let prefix = "ccx-group:"
    static func payload(_ id: String) -> String { prefix + id }
    static func groupId(_ payload: String) -> String? {
        payload.hasPrefix(prefix) ? String(payload.dropFirst(prefix.count)) : nil
    }
}

/// Sidebar drag payload: a thread id, prefixed so plain text dropped from elsewhere is never taken for one.
enum ThreadDrag {
    static let prefix = "ccx-thread:"
    static func payload(_ id: String) -> String { prefix + id }
    static func threadId(_ payload: String) -> String? {
        payload.hasPrefix(prefix) ? String(payload.dropFirst(prefix.count)) : nil
    }
}
