import Foundation

/// Where an item sits in the box drawn around the selected thread and its lanes / forks.
enum SidebarBox: Equatable, Sendable {
    case single, top, middle, bottom
}

/// One line of the sidebar's lazy list. The tree is flattened so hundreds of threads render lazily; guide lines,
/// connectors and the selection box are drawn per item from these flags.
struct SidebarItem: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case project(SidebarProject, collapsed: Bool)
        case group(SidebarGroupSection, projectId: String)
        /// A collapsed group with nothing left to show.
        case groupEmpty(groupId: String)
        /// `preview`: a waiting row shown under its collapsed group.
        case row(SidebarRow, preview: Bool)
        case lane(SidebarLane, depth: Int)
        case noGroup(projectId: String)
        case done(projectId: String, count: Int, expanded: Bool)
        case freeLane(SidebarLane)
        /// "Worktrees 29 ● 18 ───" over the worktrees no thread works in, shown only while they are open (the project
        /// header's ⎇ button opens them; folded, they take no line).
        case worktrees(projectId: String, count: Int, dirty: Int, expanded: Bool)
        case worktree(SidebarWorktree)
        case empty(projectId: String)
        case gap(Double)
    }

    var id: String
    var kind: Kind
    /// Inside an expanded group: indented, with the group's guide line on the left.
    var groupColor: GroupColor?
    var inGroupBody = false
    var box: SidebarBox?
    /// The threads of its tree, and where it sits in the box around them: `marked(selected:)`.
    var treeThreads: [String] = []
    var placeInTree: SidebarBox?
    /// Last lane / fork of its level in the tree: the connector ends at its middle.
    var lastInNest = false
    var selected = false
    /// A thread row whose lanes are folded away: they are only the count on its ⎇ button.
    var lanesFolded = false

    /// As it looks while `thread` is the selected one. Apart from the layout, so that selecting another thread draws two
    /// trees again and not the list.
    func marked(selected thread: String?) -> SidebarItem {
        guard let thread, treeThreads.contains(thread) else { return self }
        var item = self
        item.box = placeInTree
        if case .row(let r, _) = kind { item.selected = r.id == thread }
        return item
    }
}

enum SidebarLayout {
    /// The list with `selected` marked in it.
    static func items(_ m: SidebarModel, selected: String?, expandedDone: Set<String> = [],
                      expandedWorktrees: Set<String> = [], collapsedProjects: Set<String> = [],
                      foldedLanes: Set<String> = [], filtering: Bool = false) -> [SidebarItem] {
        items(m, expandedDone: expandedDone, expandedWorktrees: expandedWorktrees, collapsedProjects: collapsedProjects,
              foldedLanes: foldedLanes, filtering: filtering).map { $0.marked(selected: selected) }
    }

    static func items(_ m: SidebarModel, expandedDone: Set<String> = [],
                      expandedWorktrees: Set<String> = [], collapsedProjects: Set<String> = [],
                      foldedLanes: Set<String> = [], filtering: Bool = false) -> [SidebarItem] {
        var out: [SidebarItem] = []
        for (pi, p) in m.projects.enumerated() {
            if pi > 0 { out.append(SidebarItem(id: "gap-\(p.id)", kind: .gap(8))) }
            let collapsed = collapsedProjects.contains(p.id) && !filtering
            out.append(SidebarItem(id: "h-\(p.id)", kind: .project(p.header, collapsed: collapsed)))
            if collapsed { continue }
            // A repo's idle worktrees and a workspace's unclaimed lanes (its child repos' worktrees) fold the same way:
            // folded (the default) they are only a count on the project header; shown, they open right under it,
            // where its button was clicked, above the threads.
            if p.idleWorktreeCount > 0, expandedWorktrees.contains(p.id) {
                out.append(SidebarItem(id: "wh-\(p.id)", kind: .worktrees(projectId: p.id, count: p.idleWorktreeCount,
                                                                         dirty: p.idleWorktreeDirty, expanded: true)))
                // Unfinished work first; otherwise git's order (lanes: by repo).
                for w in p.worktrees.filter(\.dirty) + p.worktrees.filter({ !$0.dirty }) {
                    out.append(SidebarItem(id: "wt-\(w.path)", kind: .worktree(w)))
                }
                for l in p.lanes.filter(\.dirty) + p.lanes.filter({ !$0.dirty }) {
                    out.append(SidebarItem(id: "fl-\(l.id)", kind: .freeLane(l)))
                }
                out.append(SidebarItem(id: "wg-\(p.id)", kind: .gap(6)))
            }
            if p.hasNoThreads && p.groups.isEmpty {
                out.append(SidebarItem(id: "e-\(p.id)", kind: .empty(projectId: p.id)))
            }
            for s in p.groups {
                out.append(SidebarItem(id: "g-\(s.id)", kind: .group(s, projectId: p.id), groupColor: s.group.color))
                if s.group.collapsed {
                    for r in s.waitingPreview {
                        out.append(SidebarItem(id: "p-\(r.id)", kind: .row(r, preview: true), groupColor: s.group.color,
                                               treeThreads: [r.id]))
                    }
                    continue
                }
                if s.trees.isEmpty {
                    out.append(SidebarItem(id: "ge-\(s.id)", kind: .groupEmpty(groupId: s.id), groupColor: s.group.color, inGroupBody: true))
                }
                for t in s.trees { out += treeItems(t, color: s.group.color, inGroup: true, foldedLanes: foldedLanes) }
                out.append(SidebarItem(id: "gb-\(s.id)", kind: .gap(4)))
            }
            if !p.groups.isEmpty && (!p.ungrouped.isEmpty || !filtering) {
                out.append(SidebarItem(id: "ng-\(p.id)", kind: .noGroup(projectId: p.id)))
            }
            for t in p.ungrouped { out += treeItems(t, color: nil, inGroup: false, foldedLanes: foldedLanes) }
            if !p.done.isEmpty {
                let open = expandedDone.contains(p.id)
                out.append(SidebarItem(id: "d-\(p.id)", kind: .done(projectId: p.id, count: p.doneCount, expanded: open)))
                if open {
                    for t in p.done { out += treeItems(t, color: nil, inGroup: false, foldedLanes: foldedLanes) }
                }
            }
        }
        return out
    }

    /// A tree's rows with each row's lanes right under it, unless they are folded. Forks never fold: they are threads that may wait for the user.
    static func treeItems(_ t: SidebarTree, color: GroupColor?, inGroup: Bool,
                          foldedLanes: Set<String> = []) -> [SidebarItem] {
        var items: [(SidebarItem, depth: Int)] = []
        for r in t.rows {
            let folded = !r.lanes.isEmpty && foldedLanes.contains(r.id)
            items.append((SidebarItem(id: r.id, kind: .row(r, preview: false), groupColor: color, inGroupBody: inGroup,
                                      lanesFolded: folded), r.depth))
            if folded { continue }
            for l in r.lanes {
                items.append((SidebarItem(id: "l-\(r.id)-\(l.id)", kind: .lane(l, depth: r.depth + 1), groupColor: color,
                                          inGroupBody: inGroup), r.depth + 1))
            }
        }
        for i in items.indices where items[i].depth > 0 {
            let next = items.indices.contains(i + 1) ? items[i + 1].depth : 0
            items[i].0.lastInNest = next < items[i].depth
        }
        let threads = t.rows.map(\.id)
        for i in items.indices {
            items[i].0.treeThreads = threads
            items[i].0.placeInTree = items.count == 1 ? .single : i == 0 ? .top : i == items.count - 1 ? .bottom : .middle
        }
        return items.map(\.0)
    }
}

// MARK: Keyboard

/// Keys the sidebar handles while it has keyboard focus.
enum SidebarKey: Sendable {
    case up, down, left, right, enter, delete
}

/// What a key does in the sidebar; the view applies it.
enum SidebarKeyAction: Equatable, Sendable {
    case none
    /// Move the keyboard selection to this item.
    case move(String)
    case openThread(String)
    case openLane(String)
    case setGroupCollapsed(String, Bool)
    case setProjectCollapsed(String, Bool)
    case setDoneExpanded(String, Bool)
    case setWorktreesExpanded(String, Bool)
    case setLanesFolded(String, Bool)
    case deleteThread(String)
    case deleteGroup(String)
    case deleteProject(String)
}

/// Keyboard navigation of the custom sidebar (what `List` gave the old one): ↑/↓ move the selection over project,
/// group and Done headers, threads and lanes; ← collapses a header or a thread's lanes, or goes up to what an item is
/// under; → expands;
/// Enter opens a thread or lane (toggles a header); Delete asks to delete the thread, group or project.
enum SidebarKeyboard {
    static func isNavigable(_ item: SidebarItem) -> Bool {
        switch item.kind {
        case .project, .group, .row, .lane, .freeLane, .done, .worktrees: true
        case .groupEmpty, .noGroup, .worktree, .empty, .gap: false
        }
    }

    /// The item the keyboard selection starts on: the selected thread's row, else the first item.
    static func initialCursor(_ items: [SidebarItem], selectedThread: String?) -> String? {
        if let s = selectedThread, let row = items.first(where: { item in
            if case .row(let r, _) = item.kind { return r.id == s } else { return false }
        }) { return row.id }
        return items.first(where: isNavigable)?.id
    }

    static func handle(_ key: SidebarKey, cursor: String?, items: [SidebarItem]) -> SidebarKeyAction {
        let nav = items.filter(isNavigable)
        guard !nav.isEmpty else { return .none }
        guard let cursor, let i = nav.firstIndex(where: { $0.id == cursor }),
              let at = items.firstIndex(where: { $0.id == cursor }) else {
            return .move((key == .up ? nav.last : nav.first)?.id ?? "")
        }
        let item = nav[i]
        switch key {
        case .up: return i > 0 ? .move(nav[i - 1].id) : .none
        case .down: return i + 1 < nav.count ? .move(nav[i + 1].id) : .none
        case .left:
            switch item.kind {
            case .project(let p, let collapsed):
                return collapsed ? .none : .setProjectCollapsed(p.id, true)
            case .group(let s, _) where !s.group.collapsed:
                return .setGroupCollapsed(s.id, true)
            case .done(let pid, _, let expanded) where expanded:
                return .setDoneExpanded(pid, false)
            case .worktrees(let pid, _, _, let expanded) where expanded:
                return .setWorktreesExpanded(pid, false)
            case .row(let r, false) where !r.lanes.isEmpty && !item.lanesFolded:
                return .setLanesFolded(r.id, true)
            default:
                return parent(of: at, in: items).map { .move($0) } ?? .none
            }
        case .right:
            switch item.kind {
            case .project(let p, let collapsed) where collapsed: return .setProjectCollapsed(p.id, false)
            case .group(let s, _) where s.group.collapsed: return .setGroupCollapsed(s.id, false)
            case .done(let pid, _, let expanded) where !expanded: return .setDoneExpanded(pid, true)
            case .worktrees(let pid, _, _, let expanded) where !expanded: return .setWorktreesExpanded(pid, true)
            case .row(let r, _) where item.lanesFolded: return .setLanesFolded(r.id, false)
            case .project, .group, .done, .worktrees: return i + 1 < nav.count ? .move(nav[i + 1].id) : .none
            default: return .none
            }
        case .enter:
            switch item.kind {
            case .row(let r, _): return .openThread(r.id)
            case .lane(let l, _), .freeLane(let l): return .openLane(l.id)
            case .project(let p, let collapsed): return .setProjectCollapsed(p.id, !collapsed)
            case .group(let s, _): return .setGroupCollapsed(s.id, !s.group.collapsed)
            case .done(let pid, _, let expanded): return .setDoneExpanded(pid, !expanded)
            case .worktrees(let pid, _, _, let expanded): return .setWorktreesExpanded(pid, !expanded)
            default: return .none
            }
        case .delete:
            switch item.kind {
            case .row(let r, _): return .deleteThread(r.id)
            case .group(let s, _): return .deleteGroup(s.id)
            case .project(let p, _): return p.isHome ? .none : .deleteProject(p.id)
            default: return .none
            }
        }
    }

    /// What an item sits under: a thread's lane under that thread, else the header: its group (in a group's body, or a waiting row shown under a collapsed group),
    /// the Worktrees header (a lane folded under it), else the project's Done header (Done rows) or the project header.
    static func parent(of index: Int, in items: [SidebarItem]) -> String? {
        let item = items[index]
        let inGroup: Bool = {
            if item.inGroupBody { return true }
            if case .row(_, let preview) = item.kind { return preview }
            return false
        }()
        var j = index - 1
        while j >= 0 {
            let candidate = items[j]
            switch candidate.kind {
            case .row: if case .lane = item.kind { return candidate.id }
            case .group: if inGroup { return candidate.id }
            case .done: if !inGroup, item.groupColor == nil { return candidate.id }
            case .worktrees: if case .freeLane = item.kind { return candidate.id }
            case .project: return candidate.id
            default: break
            }
            j -= 1
        }
        return nil
    }
}
