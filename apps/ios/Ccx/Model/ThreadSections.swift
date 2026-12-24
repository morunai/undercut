import Foundation

/// The home list's triage filter: everything, only what waits for you, or only what is running.
enum ThreadFilter: String, CaseIterable, Identifiable, Sendable {
    case input, working, all

    var id: String { rawValue }

    var title: String {
        switch self {
        case .input: "Waiting for you"
        case .working: "Working"
        case .all: "All threads"
        }
    }

    func matches(_ t: CcxThread) -> Bool {
        switch self {
        case .input: ThreadSections.waitsForYou(t)
        case .working: t.status == .working && !ThreadSections.needsYou(t)
        case .all: true
        }
    }
}

/// One section of a project's thread list: a user group (api-changes §10), the threads in no group, or the derived
/// "Done" bucket (`status == done`; not a group, a done thread keeps its `groupId`).
struct ThreadSection: Identifiable, Sendable {
    enum Kind: Hashable, Sendable {
        case group(String)
        case ungrouped
        case done
    }

    var kind: Kind
    var group: ThreadGroup?
    /// Every row of the section in tree order (after the filter).
    var rows: [ThreadTreeRow]
    /// Shown folded: only `waiting` rows are listed.
    var collapsed: Bool
    /// Rows a folded section still shows inline: threads that wait for you (flat, newest first).
    var waiting: [ThreadTreeRow]
    var needsInput: Int
    var working: Int

    var id: String {
        switch kind {
        case .group(let id): "group-\(id)"
        case .ungrouped: "ungrouped"
        case .done: "done"
        }
    }

    var count: Int { rows.count }
    /// What the list shows under the header.
    var visibleRows: [ThreadTreeRow] { collapsed ? waiting : rows }
}

enum ThreadSections {
    /// Waits for the human: a permission prompt or question, or the folder-trust dialog.
    static func needsYou(_ t: CcxThread) -> Bool { t.status == .needsInput || t.awaitingTrust == true }

    /// Also one that an error or a usage limit stopped and nobody has read yet: it waits to be sent on.
    static func waitsForYou(_ t: CcxThread) -> Bool {
        needsYou(t) || (t.status != .working && t.unread?.failed == true)
    }

    struct Counts: Equatable, Sendable {
        var input = 0
        var working = 0
        var all = 0

        func count(_ filter: ThreadFilter) -> Int {
            switch filter {
            case .input: input
            case .working: working
            case .all: all
            }
        }
    }

    static func counts(_ threads: [CcxThread]) -> Counts {
        Counts(input: threads.count { ThreadFilter.input.matches($0) },
               working: threads.count { ThreadFilter.working.matches($0) }, all: threads.count)
    }

    /// The group a thread shows in: its root's (forks follow their root, api-changes §10; the daemon enforces it,
    /// this keeps a fork under its root while an event for the tree is still on its way). Unknown ids = no group.
    static func groupIds(_ threads: [CcxThread], known: Set<String>) -> [String: String] {
        var out: [String: String] = [:]
        for (t, root) in roots(threads) {
            if let g = root.groupID ?? t.groupID, known.contains(g) { out[t.id] = g }
        }
        return out
    }

    /// Each thread with the root of its tree (itself when it has no parent in `threads`).
    static func roots(_ threads: [CcxThread]) -> [(CcxThread, CcxThread)] {
        let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return threads.map { t in
            var root = t
            var seen: Set<String> = [t.id]
            while let p = root.parentThreadID, let parent = byId[p], seen.insert(p).inserted { root = parent }
            return (t, root)
        }
    }

    /// Sections in display order: groups (by `order`), then threads in no group, then Done.
    ///
    /// - `all`: every group is listed (an empty one too, so a new group shows at once) and folds as stored; a folded
    ///   group still lists the threads that wait for you. "No group" and Done show when they have threads; Done is
    ///   folded unless `doneExpanded`.
    /// - `input` / `working`: only sections with matching threads, unfolded (the filter is the triage view).
    /// - `searching`: `threads` are search results; shown like a filter's.
    static func build(threads: [CcxThread], groups: [ThreadGroup], filter: ThreadFilter = .all,
                      doneExpanded: Bool = false, searching: Bool = false) -> [ThreadSection] {
        let sortedGroups = groups.sorted { ($0.order, $0.name) < ($1.order, $1.name) }
        let groupOf = groupIds(threads, known: Set(groups.map(\.id)))
        let visible = threads.filter(filter.matches)
        // As on the Mac, a tree is Done once all of it is: a fork stays under its open root, and the other way round.
        let rootOf = Dictionary(roots(threads).map { ($0.0.id, $0.1.id) }, uniquingKeysWith: { a, _ in a })
        let openTrees = Set(threads.filter { $0.status != .done }.compactMap { rootOf[$0.id] })
        let filtering = filter != .all || searching

        var byGroup: [String: [CcxThread]] = [:]
        var ungrouped: [CcxThread] = []
        var done: [CcxThread] = []
        for t in visible {
            if !openTrees.contains(rootOf[t.id] ?? t.id) {
                done.append(t)
            } else if let g = groupOf[t.id] {
                byGroup[g, default: []].append(t)
            } else {
                ungrouped.append(t)
            }
        }

        func section(_ kind: ThreadSection.Kind, _ group: ThreadGroup?, _ list: [CcxThread], collapsed: Bool) -> ThreadSection {
            let rows = ThreadTree.rows(for: list)
            let waiting = collapsed
                ? list.filter(waitsForYou).sorted { ($0.updatedAt, $1.id) > ($1.updatedAt, $0.id) }
                    .map { ThreadTreeRow(thread: $0, depth: 0, subtreeNeedsInput: true) }
                : []
            return ThreadSection(kind: kind, group: group, rows: rows, collapsed: collapsed, waiting: waiting,
                                 needsInput: list.count(where: waitsForYou),
                                 working: list.count { $0.status == .working && !needsYou($0) })
        }

        var out: [ThreadSection] = []
        for g in sortedGroups {
            let list = byGroup[g.id] ?? []
            if filtering && list.isEmpty { continue }
            out.append(section(.group(g.id), g, list, collapsed: !filtering && g.collapsed))
        }
        if !ungrouped.isEmpty { out.append(section(.ungrouped, nil, ungrouped, collapsed: false)) }
        if !done.isEmpty { out.append(section(.done, nil, done, collapsed: !filtering && !doneExpanded)) }
        return out
    }

    /// What a waiting thread wants, short ("wants Edit", "asks a question", "trust this folder").
    static func wants(_ t: CcxThread, permission: PermissionRequest?) -> String {
        if t.awaitingTrust == true { return "trust this folder" }
        if let permission { return "wants \(permission.toolName)" }
        if let q = t.terminalQuestion(hasPermission: false) { return "in the terminal: \(q.rowText)" }
        return "asks a question"
    }

    /// The first palette colour no other group of the project uses (the daemon's default), cycling when all are taken.
    static func defaultColor(existing: [ThreadGroup]) -> ThreadGroupColor {
        let used = Set(existing.map(\.color))
        return ThreadGroupColor.allCases.first { !used.contains($0) }
            ?? ThreadGroupColor.allCases[existing.count % ThreadGroupColor.allCases.count]
    }

    /// Why a group name can't be used (nil: it can). Names are single line, 1–100 characters, unique per project
    /// ignoring case; `except` is the group being renamed.
    static func nameProblem(_ name: String, existing: [ThreadGroup], except: String? = nil) -> String? {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if n.isEmpty { return "Give the group a name." }
        if n.count > 100 { return "Keep it under 100 characters." }
        if n.contains(where: \.isNewline) { return "Use a single line." }
        if existing.contains(where: { $0.id != except && $0.name.compare(n, options: .caseInsensitive) == .orderedSame }) {
            return "There's already a group called \(n)."
        }
        return nil
    }
}
