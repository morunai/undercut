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
    /// Last lane / fork of its level in the tree: the connector ends at its middle.
    var lastInNest = false
    var selected = false
}

enum SidebarLayout {
    static func items(_ m: SidebarModel, selected: String?, expandedDone: Set<String> = [],
                      collapsedProjects: Set<String> = [], filtering: Bool = false) -> [SidebarItem] {
        var out: [SidebarItem] = []
        for (pi, p) in m.projects.enumerated() {
            if pi > 0 { out.append(SidebarItem(id: "gap-\(p.id)", kind: .gap(8))) }
            let collapsed = collapsedProjects.contains(p.id) && !filtering
            out.append(SidebarItem(id: "h-\(p.id)", kind: .project(p, collapsed: collapsed)))
            if collapsed { continue }
            if p.hasNoThreads && p.groups.isEmpty {
                out.append(SidebarItem(id: "e-\(p.id)", kind: .empty(projectId: p.id)))
            }
            for s in p.groups {
                out.append(SidebarItem(id: "g-\(s.id)", kind: .group(s, projectId: p.id), groupColor: s.group.color))
                if s.group.collapsed {
                    for r in s.waitingPreview {
                        out.append(SidebarItem(id: "p-\(r.id)", kind: .row(r, preview: true), groupColor: s.group.color,
                                               selected: r.id == selected))
                    }
                    continue
                }
                if s.trees.isEmpty {
                    out.append(SidebarItem(id: "ge-\(s.id)", kind: .groupEmpty(groupId: s.id), groupColor: s.group.color, inGroupBody: true))
                }
                for t in s.trees { out += treeItems(t, color: s.group.color, inGroup: true, selected: selected) }
                out.append(SidebarItem(id: "gb-\(s.id)", kind: .gap(4)))
            }
            if !p.groups.isEmpty && (!p.ungrouped.isEmpty || !filtering) {
                out.append(SidebarItem(id: "ng-\(p.id)", kind: .noGroup(projectId: p.id)))
            }
            for t in p.ungrouped { out += treeItems(t, color: nil, inGroup: false, selected: selected) }
            for l in p.lanes { out.append(SidebarItem(id: "fl-\(l.id)", kind: .freeLane(l))) }
            for w in p.worktrees { out.append(SidebarItem(id: "wt-\(w.path)", kind: .worktree(w))) }
            if !p.done.isEmpty {
                let open = expandedDone.contains(p.id)
                out.append(SidebarItem(id: "d-\(p.id)", kind: .done(projectId: p.id, count: p.doneCount, expanded: open)))
                if open {
                    for t in p.done { out += treeItems(t, color: nil, inGroup: false, selected: selected) }
                }
            }
        }
        return out
    }

    /// A tree's rows with each row's lanes right under it; boxed when it holds the selected thread.
    static func treeItems(_ t: SidebarTree, color: GroupColor?, inGroup: Bool, selected: String?) -> [SidebarItem] {
        var items: [(SidebarItem, depth: Int)] = []
        for r in t.rows {
            items.append((SidebarItem(id: r.id, kind: .row(r, preview: false), groupColor: color, inGroupBody: inGroup,
                                      selected: r.id == selected), r.depth))
            for l in r.lanes {
                items.append((SidebarItem(id: "l-\(r.id)-\(l.id)", kind: .lane(l, depth: r.depth + 1), groupColor: color,
                                          inGroupBody: inGroup), r.depth + 1))
            }
        }
        for i in items.indices where items[i].depth > 0 {
            let next = items.indices.contains(i + 1) ? items[i + 1].depth : 0
            items[i].0.lastInNest = next < items[i].depth
        }
        if t.contains(selected) {
            for i in items.indices {
                items[i].0.box = items.count == 1 ? .single : i == 0 ? .top : i == items.count - 1 ? .bottom : .middle
            }
        }
        return items.map(\.0)
    }
}
