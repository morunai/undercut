import Foundation

/// The sidebar's triage filter row: Input N · Working N · All N, across projects.
enum TriageFilter: String, CaseIterable, Sendable {
    case input, working, all
}

/// The status a row shows around its icon.
enum SidebarGlyph: Equatable, Sendable {
    case working, waiting, idle, dormant, exited, failed, done
    /// A plain shell (terminal thread without claude): it rests like an idle thread.
    case shell
}

/// Where a thread works, when that is not simply Claude in the project folder. In the row's tooltip and VoiceOver label.
enum SidebarPlace: Equatable, Sendable {
    /// A plain shell.
    case shell
    /// A terminal tab running Claude.
    case terminal
    case worktree(branch: String?)

    var text: String {
        switch self {
        case .shell: "Terminal"
        case .terminal: "Terminal tab running Claude"
        case .worktree(let branch): branch.map { "In its own worktree, on \($0)" } ?? "In its own worktree"
        }
    }
}

/// What stands for a thread wherever its title is shown: what it is about, and its status.
struct ThreadMark: Equatable, Sendable {
    var icon: WorkIcon
    var glyph: SidebarGlyph
}

/// What a working or waiting thread does now: "Refactoring", "Update LoginStep.tsx" / "Bash", "pnpm db:migrate".
struct SidebarLive: Equatable, Sendable {
    var verb: String
    var detail: String
    var waiting: Bool
}

struct SidebarLane: Identifiable, Equatable, Sendable {
    var id: String
    var repo: String
    var branch: String
    var dirty: Bool
    var path: String
}

struct SidebarWorktree: Identifiable, Equatable, Sendable {
    var id: String { path }
    var path: String
    var projectId: String
    var branch: String?
    var dirty: Bool
    var owned: Bool
    var name: String { (path as NSString).lastPathComponent }
}

/// A subagent that runs now, on a line of its own under its thread.
struct SidebarAgent: Identifiable, Equatable, Sendable {
    var id: String
    /// What it was asked to do, in a few words.
    var label: String
    /// Epoch ms.
    var startedAt: Int
}

/// One thread row, with everything the view draws (the view never reads the daemon state itself).
struct SidebarRow: Identifiable, Equatable, Sendable {
    var id: String
    var projectId: String
    var groupId: String?
    var rootId: String
    var title: String
    /// Its agent when that is not Claude (`Thread.agent`).
    var agent: String?
    var status: ThreadStatus
    var glyph: SidebarGlyph
    var icon: WorkIcon
    /// The icon in words, when the user picked it (VoiceOver).
    var pickedIcon: String?
    var place: SidebarPlace?
    /// 0 for the tree's root, +1 per fork level.
    var depth: Int
    var isTerminal: Bool
    /// Epoch ms the running turn started (working rows show the live elapsed time).
    var workingSince: Int?
    /// 0 while it works: the row then shows how long, and this moves all the time.
    var updatedAt: Int
    /// What a turn does right now is not in it (`MacStore.toolHint`).
    var live: SidebarLive?
    /// "EXIT 1" / "FAILED" on failed rows.
    var exitTag: String?
    var ports: [Int]
    var lanes: [SidebarLane]
    /// Subagents and background commands that run right now, and what each is called.
    var runningAgents: Int
    var runningShells: Int
    var background: [String] = []
    /// The subagents among them, the oldest first: one that ends leaves its line to the next.
    var agents: [SidebarAgent] = []
    /// Epoch ms the oldest of them started.
    var backgroundSince: Int?
    /// Claude's own turn is over; what still works are the agents it started.
    var awaitsAgents = false
    var pinned: Bool
    /// Its last turn finished and nobody has looked since.
    var unread: Bool
    var unmanaged: Bool
    var openElsewhere: Bool
    var canFork: Bool
    var branch: String?
    var pullRequests: [PullRequest] = []
    var isWorking: Bool { glyph == .working }
    var isWaiting: Bool { glyph == .waiting }
    var isFork: Bool { depth > 0 }
    /// The branch of the thread's own worktree. Threads in the project folder share the one in the project's header.
    var ownBranch: String? {
        guard case .worktree(let branch) = place, let branch, !branch.isEmpty else { return nil }
        return branch
    }
    var dim: Bool { glyph == .exited || glyph == .done || glyph == .dormant }

    /// With what its turn does now, where that is known.
    func at(_ hint: String?) -> SidebarRow {
        guard let hint else { return self }
        var row = self
        row.live?.detail = hint
        return row
    }
}

/// A root thread and its forks (depth-first, oldest fork first). Forks always follow their root's group.
struct SidebarTree: Identifiable, Equatable, Sendable {
    var rows: [SidebarRow]
    var id: String { rows.first?.id ?? "" }
    var root: SidebarRow? { rows.first }
    func contains(_ threadId: String?) -> Bool { threadId.map { id in rows.contains { $0.id == id } } ?? false }
}

struct SidebarGroupSection: Identifiable, Equatable, Sendable {
    var group: GroupInfo
    var trees: [SidebarTree]
    var id: String { group.id }
    var count: Int { trees.count }
    var waiting: Int { trees.reduce(0) { $0 + $1.rows.count(where: \.isWaiting) } }
    var working: Int { trees.reduce(0) { $0 + $1.rows.count(where: \.isWorking) } }
    /// Shown inline under a collapsed group (rows that need the human), so collapsing never hides a question.
    var waitingPreview: [SidebarRow] {
        trees.flatMap { $0.rows.filter(\.isWaiting) }.map { var r = $0; r.depth = 0; return r }
    }
}

/// Waiting / working / failed counts of a project's open threads (the triage filter row adds them up).
struct SidebarDistribution: Equatable, Sendable {
    var waiting = 0
    var working = 0
    var failed = 0
    var total = 0
}

struct SidebarProject: Identifiable, Equatable, Sendable {
    var id: String
    var name: String
    var monogram: String
    var isWorkspace: Bool
    /// The terminals of no project.
    var isHome = false
    var repoPath: String
    /// "8 repos" / "main".
    var subtitle: String
    var distribution: SidebarDistribution
    var groups: [SidebarGroupSection]
    var ungrouped: [SidebarTree]
    /// Threads whose status is `done` (a done thread keeps its group; reopening puts it back).
    var done: [SidebarTree]
    /// Lanes no thread claimed (workspaces).
    var lanes: [SidebarLane]
    /// Linked worktrees no thread works in (repos).
    var worktrees: [SidebarWorktree]
    /// No thread at all (offers "Start Claude or a terminal…").
    var hasNoThreads: Bool
    /// Without its threads, which have items of their own: a change in one of them is none in the project's.
    var header: SidebarProject {
        var project = self
        (project.groups, project.ungrouped, project.done) = ([], [], [])
        project.distribution = SidebarDistribution()
        return project
    }
    var doneCount: Int { done.reduce(0) { $0 + $1.rows.count } }
    /// Worktrees no thread works in: a repo's idle worktrees, a workspace's unclaimed lanes (the header's ⎇ button).
    var idleWorktreeCount: Int { worktrees.count + lanes.count }
    var idleWorktreeDirty: Int { worktrees.count(where: \.dirty) + lanes.count(where: \.dirty) }
}

struct SidebarCounts: Equatable, Sendable {
    var input = 0
    var working = 0
    var all = 0
}

/// The sidebar as data: built once per relevant daemon change (MacStore keeps it), filtered cheaply in the view.
/// Pure and unit-tested: grouping, ordering, the Done bucket, collapsed previews, the triage filter.
struct SidebarModel: Equatable, Sendable {
    var projects: [SidebarProject] = []
    var counts = SidebarCounts()
    /// Thread id → its group's colour (tabs show it as a square).
    var threadColors: [String: GroupColor] = [:]
    /// Thread id → its icon and status, as its row shows them (tabs, palette, pickers).
    var marks: [String: ThreadMark] = [:]

    /// Whether marking this thread done moves its row to Done: a root and its forks go there together, once all are done.
    func movesToDone(_ id: String) -> Bool {
        for tree in projects.flatMap({ $0.groups.flatMap(\.trees) + $0.ungrouped }) where tree.rows.contains(where: { $0.id == id }) {
            return tree.rows.allSatisfy { $0.id == id || $0.status == .done }
        }
        return true
    }

    // MARK: Build

    static func build(state: DaemonState, groups: [GroupInfo], worktrees: [String: [ProjectWorktree]] = [:]) -> SidebarModel {
        var model = SidebarModel()
        // Terminals of no project: first, and only while there are some.
        let used = Set(state.threads.map(\.projectID)).union(groups.map(\.projectId))
        let projects = state.projects.filter { !$0.isHome || used.contains($0.id) }.sorted { a, b in
            if a.isHome != b.isHome { return a.isHome }
            if a.pinned != b.pinned { return a.pinned }
            return a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
        let threadsByProject = Dictionary(grouping: state.threads, by: \.projectID)
        let groupsByProject = Dictionary(grouping: groups, by: \.projectId)
        let lanesByThread = Dictionary(grouping: state.lanes.filter { $0.threadID != nil }, by: { $0.threadID ?? "" })
        let permissionByThread = Dictionary(state.permissions.filter { $0.status == .pending }.map { ($0.threadID, $0) },
                                            uniquingKeysWith: { a, b in a.createdAt <= b.createdAt ? a : b })
        var agentsByThread: [String: [Agent]] = [:]
        for a in state.agents where a.isLive { agentsByThread[a.threadID, default: []].append(a) }

        let repoPaths = Dictionary(projects.map { ($0.id, $0.repoPath) }, uniquingKeysWith: { a, _ in a })

        func row(_ t: CcxThread, depth: Int, rootId: String, groupId: String?) -> SidebarRow {
            let activity = state.activities[t.id]
            let plainShell = t.kind == .terminal && t.claudeRunning != true
            let activelyWorking = t.isWorking(activity)
            // Background shells don't keep a row working; they have their own count.
            let subagents = (agentsByThread[t.id] ?? []).filter(\.keepsThreadWorking).sorted { $0.startedAt < $1.startedAt }
            let awaitingAgents = !activelyWorking && t.status == .idle && !subagents.isEmpty
            let glyph: SidebarGlyph
            switch t.status {
            case .needsInput: glyph = .waiting
            case .failed: glyph = .failed
            case .done: glyph = .done
            case .exited: glyph = .exited
            case .dormant: glyph = activelyWorking ? .working : .dormant
            case .working, .idle: glyph = activelyWorking || awaitingAgents ? .working : (plainShell ? .shell : .idle)
            }
            let place: SidebarPlace? = if t.kind == .terminal {
                plainShell ? .shell : .terminal
            } else if t.isApart(from: repoPaths[t.projectID]) {
                .worktree(branch: t.branch)
            } else {
                nil
            }
            var live: SidebarLive?
            if awaitingAgents {
                let n = subagents.count
                live = SidebarLive(verb: "\(n) agent\(n == 1 ? "" : "s") running", detail: subagents[0].label, waiting: false)
            } else if glyph == .working {
                let verb = activity?.state == .working ? activity?.verb ?? "Working" : "Working"
                let agents = agentsByThread[t.id] ?? []
                let detail = agents.min { $0.startedAt < $1.startedAt }?.label ?? ""
                live = SidebarLive(verb: verb.isEmpty ? "Working" : verb, detail: detail, waiting: false)
            } else if glyph == .waiting {
                if let p = permissionByThread[t.id] {
                    switch PermissionAsk(p) {
                    case .question(let questions):
                        live = SidebarLive(verb: "Question", detail: firstLine(questions[0].text), waiting: true)
                    case .plan:
                        live = SidebarLive(verb: "Plan to approve", detail: "", waiting: true)
                    case .tool(let name):
                        let summary = ToolSummary.summary(toolName: name, input: p.input)
                        live = SidebarLive(verb: name, detail: firstLine(summary.isEmpty ? p.summary ?? "" : summary), waiting: true)
                    }
                } else if let q = t.terminalQuestion(hasPermission: false) {
                    // Answerable only in the terminal (§12): what it asks, Review opens the terminal on it.
                    live = SidebarLive(verb: "In the terminal", detail: q.rowText, waiting: true)
                } else if t.awaitingTrust == true {
                    live = SidebarLive(verb: "Trust this folder?", detail: "", waiting: true)
                } else {
                    // Not the status note: it is from earlier work, not the reason for this wait.
                    live = SidebarLive(verb: "Needs your input", detail: "", waiting: true)
                }
            }
            var exitTag: String?
            if t.status == .failed {
                let code = t.exitCode ?? t.lastExit?.code
                exitTag = code.map { "EXIT \($0)" } ?? "FAILED"
            }
            let since: Int? = awaitingAgents ? subagents[0].startedAt
                : glyph == .working && activity?.state == .working ? activity?.startedAt : nil
            // An agent stopped with Esc can stay open in the records of a thread that rests; nothing of an ended one runs.
            let background = (t.status == .exited || t.status == .failed ? [] : agentsByThread[t.id] ?? [])
                .filter { $0.kind == .shell || activelyWorking || $0.keepsThreadWorking }
                .sorted { ($0.startedAt, $0.id) < ($1.startedAt, $1.id) }
            let shells = background.count { $0.kind == .shell }
            let lanes = (lanesByThread[t.id] ?? []).sorted { $0.repoName < $1.repoName }.map(SidebarLane.init)
            return SidebarRow(id: t.id, projectId: t.projectID, groupId: groupId, rootId: rootId, title: t.title, agent: t.otherAgent,
                              status: t.status, glyph: glyph, icon: state.icons[t.id] ?? .of(t), pickedIcon: t.pickedIconLabel, place: place,
                              depth: depth, isTerminal: t.kind == .terminal,
                              workingSince: since, updatedAt: glyph == .working ? 0 : t.updatedAt, live: live, exitTag: exitTag, ports: userPorts(t.ports),
                              lanes: lanes, runningAgents: background.count - shells, runningShells: shells,
                              background: background.map { firstLine($0.label) },
                              agents: background.filter { $0.kind == .subagent }
                                  .map { SidebarAgent(id: $0.id, label: firstLine($0.label), startedAt: $0.startedAt) },
                              backgroundSince: background.first?.startedAt,
                              awaitsAgents: awaitingAgents, pinned: t.pinned,
                              unread: t.unread != nil && [.idle, .shell, .dormant, .exited, .failed].contains(glyph),
                              unmanaged: t.isUnmanaged, openElsewhere: t.openElsewhere != nil, canFork: !t.isUnmanaged && t.canFork != false,
                              branch: t.branch, pullRequests: state.pullRequests[t.id] ?? [])
        }

        for p in projects {
            let threads = threadsByProject[p.id] ?? []
            let projectGroups = (groupsByProject[p.id] ?? []).sorted { $0.order != $1.order ? $0.order < $1.order : $0.createdAt < $1.createdAt }
            let groupIds = Set(projectGroups.map(\.id))
            let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            var children: [String: [CcxThread]] = [:]
            var roots: [CcxThread] = []
            for t in threads {
                if let parent = t.parentThreadID, parent != t.id, byId[parent] != nil {
                    children[parent, default: []].append(t)
                } else {
                    roots.append(t)
                }
            }
            for k in children.keys { children[k]?.sort { $0.createdAt != $1.createdAt ? $0.createdAt < $1.createdAt : $0.id < $1.id } }

            var emitted = Set<String>()
            func tree(_ root: CcxThread) -> SidebarTree {
                let gid = root.groupID.flatMap { groupIds.contains($0) ? $0 : nil }
                var rows: [SidebarRow] = []
                func walk(_ t: CcxThread, _ depth: Int) {
                    guard emitted.insert(t.id).inserted else { return }
                    rows.append(row(t, depth: depth, rootId: root.id, groupId: gid))
                    for c in children[t.id] ?? [] { walk(c, depth + 1) }
                }
                walk(root, 0)
                return SidebarTree(rows: rows)
            }
            var trees = roots.map(tree)
            // Threads only reachable through a parent cycle surface as roots.
            for t in threads where !emitted.contains(t.id) { trees.append(tree(t)) }
            trees = trees.filter { !$0.rows.isEmpty }
            trees.sort(by: treeOrder)

            var open: [SidebarTree] = []
            var done: [SidebarTree] = []
            for t in trees {
                if t.rows.allSatisfy({ $0.status == .done }) { done.append(t) } else { open.append(t) }
            }
            done.sort { ($0.root?.updatedAt ?? 0) > ($1.root?.updatedAt ?? 0) }
            let sections = projectGroups.map { g in SidebarGroupSection(group: g, trees: open.filter { $0.root?.groupId == g.id }) }
            let ungrouped = open.filter { $0.root?.groupId == nil }

            var dist = SidebarDistribution()
            for t in open {
                for r in t.rows where r.status != .done {
                    dist.total += 1
                    if r.isWaiting { dist.waiting += 1 } else if r.isWorking { dist.working += 1 } else if r.glyph == .failed { dist.failed += 1 }
                }
            }
            model.counts.input += dist.waiting
            model.counts.working += dist.working
            model.counts.all += dist.total
            for t in trees {
                for r in t.rows {
                    model.marks[r.id] = ThreadMark(icon: r.icon, glyph: r.glyph)
                    if let gid = r.groupId, let g = projectGroups.first(where: { $0.id == gid }) { model.threadColors[r.id] = g.color }
                }
            }

            let freeLanes = state.lanes.filter { $0.projectID == p.id && $0.threadID == nil }
                .sorted { $0.repoName != $1.repoName ? $0.repoName < $1.repoName : $0.worktreePath < $1.worktreePath }
                .map(SidebarLane.init)
            let idle = p.isWorkspace ? [] : (worktrees[p.id] ?? []).filter { $0.threadIDS.isEmpty }.map {
                SidebarWorktree(path: $0.path, projectId: $0.projectID, branch: $0.branch, dirty: $0.dirty == true, owned: $0.ownedByCcx)
            }
            model.projects.append(SidebarProject(
                id: p.id, name: p.name, monogram: monogram(p.name), isWorkspace: p.isWorkspace, isHome: p.isHome, repoPath: p.repoPath,
                subtitle: subtitle(p, threads: threads, lanes: state.lanes), distribution: dist, groups: sections,
                ungrouped: ungrouped, done: done, lanes: freeLanes, worktrees: idle, hasNoThreads: threads.isEmpty))
        }
        return model
    }

    /// Roots: a tree with a question first, then pinned, then newest first (creation time: rows never jump while
    /// they work), then id.
    static func treeOrder(_ a: SidebarTree, _ b: SidebarTree) -> Bool {
        let wa = a.rows.contains(where: \.isWaiting), wb = b.rows.contains(where: \.isWaiting)
        if wa != wb { return wa }
        let pa = a.root?.pinned ?? false, pb = b.root?.pinned ?? false
        if pa != pb { return pa }
        return a.id > b.id
    }

    /// Ports worth a chip: a dev server's (5173, 3000, 8080…), not the ephemeral ones Claude Code itself listens on
    /// (its IDE / MCP bridges get a random port ≥ 49152, which `Thread.ports` includes).
    static func userPorts(_ ports: [Int]?) -> [Int] {
        (ports ?? []).filter { $0 > 0 && $0 < 49152 }
    }

    /// "AC" for acme-ws, "PW" for pit-wall, "SH" for shop.
    static func monogram(_ name: String) -> String {
        let words = name.split { !$0.isLetter && !$0.isNumber }.map(String.init)
        guard let first = words.first, !first.isEmpty else { return "?" }
        if words.count >= 2, words[1].count > 2, let a = first.first, let b = words[1].first {
            return "\(a)\(b)".uppercased()
        }
        return String(first.prefix(2)).uppercased()
    }

    /// Workspace: "3 repos" (its lanes are counted on the header's ⎇ button); repo: the branch of the main checkout
    /// (from a thread working there), else nothing.
    static func subtitle(_ p: Project, threads: [CcxThread], lanes: [Lane]) -> String {
        if p.isHome { return "" }
        if p.isWorkspace {
            let repos = p.childRepoCount ?? p.childRepos?.count ?? Set(lanes.filter { $0.projectID == p.id }.map(\.repoName)).count
            return repos > 0 ? "\(repos) repo\(repos == 1 ? "" : "s")" : p.isPlainFolder ? "no git" : "workspace"
        }
        let main = threads.filter { !$0.isApart(from: p.repoPath) && !($0.branch ?? "").isEmpty }
            .max { $0.updatedAt < $1.updatedAt }
        return main?.branch ?? ""
    }

    private static func firstLine(_ s: String) -> String {
        s.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? s
    }

    // MARK: Filter

    /// Only rows that match (and the forks' ancestors, for context), groups expanded, no Done / lanes / worktrees.
    func filtered(_ filter: TriageFilter) -> SidebarModel {
        guard filter != .all else { return self }
        let match: (SidebarRow) -> Bool = filter == .input ? { $0.isWaiting } : { $0.isWorking }
        func keep(_ tree: SidebarTree) -> SidebarTree? {
            var keep = [Bool](repeating: false, count: tree.rows.count)
            for (i, r) in tree.rows.enumerated() where match(r) {
                keep[i] = true
                var depth = r.depth
                var j = i - 1
                while depth > 0, j >= 0 {
                    if tree.rows[j].depth == depth - 1 {
                        keep[j] = true
                        depth -= 1
                    }
                    j -= 1
                }
            }
            let rows = tree.rows.enumerated().filter { keep[$0.offset] }.map(\.element)
            return rows.isEmpty ? nil : SidebarTree(rows: rows)
        }
        var out = self
        out.projects = projects.compactMap { p in
            var q = p
            q.groups = p.groups.compactMap { s in
                var s2 = s
                s2.trees = s.trees.compactMap(keep)
                s2.group.collapsed = false
                return s2.trees.isEmpty ? nil : s2
            }
            q.ungrouped = p.ungrouped.compactMap(keep)
            q.done = []
            q.lanes = []
            q.worktrees = []
            q.hasNoThreads = false
            return q.groups.isEmpty && q.ungrouped.isEmpty ? nil : q
        }
        return out
    }

    func project(_ id: String) -> SidebarProject? { projects.first { $0.id == id } }

    /// The next row that waits for you after `current` (⌃⌘↓): the sidebar's full order, whatever is folded or filtered
    /// away, wrapping around once. `current` itself when nothing else waits; the first one when it is not in the list.
    func nextWaiting(after current: String?) -> SidebarRow? {
        let rows = projects.flatMap { p in (p.groups.flatMap(\.trees) + p.ungrouped).flatMap(\.rows) }
        let start = rows.firstIndex { $0.id == current }.map { $0 + 1 } ?? 0
        return (rows[start...] + rows[..<start]).first(where: \.isWaiting)
    }

    /// Every visible row id in order (keyboard navigation, tests).
    func rowIds(expandedDone: Set<String> = []) -> [String] {
        var out: [String] = []
        for p in projects {
            for s in p.groups {
                if s.group.collapsed { out += s.waitingPreview.map(\.id) } else { out += s.trees.flatMap { $0.rows.map(\.id) } }
            }
            out += p.ungrouped.flatMap { $0.rows.map(\.id) }
            if expandedDone.contains(p.id) { out += p.done.flatMap { $0.rows.map(\.id) } }
        }
        return out
    }
}

extension SidebarLane {
    init(_ lane: Lane) {
        self.init(id: lane.id, repo: lane.repoName, branch: lane.isDetached ? String(lane.head.prefix(7)) : lane.branch,
                  dirty: lane.dirty == true, path: lane.worktreePath)
    }
}
