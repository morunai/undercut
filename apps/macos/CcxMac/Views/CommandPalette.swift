import SwiftUI

/// One palette entry: a thread to jump to or an action.
struct PaletteItem: Identifiable, Equatable {
    enum Kind: Equatable { case thread(String), action(String), lane(String) }
    var id: String
    var kind: Kind
    var title: String
    var subtitle: String
    var symbol: String
    var shortcut: String?
    var tint: GroupColor?
    /// First in the list until something is typed.
    var leads = false
}

/// All query words must appear (title or subtitle), without case and accents; the start of the title ranks first, then the
/// start of any of its words. Only when nothing has them all, letters in order are enough ("flr": Fix login redirect).
enum PaletteSearch {
    /// `words` are folded (`WorkKind.folded`).
    static func score(_ item: PaletteItem, words: [String], loose: Bool) -> Int? {
        let title = WorkKind.folded(item.title), sub = WorkKind.folded(item.subtitle)
        var score = 0
        for word in words {
            if title.hasPrefix(word) { score += 30 }
            else if startsWord(word, in: title) { score += 25 }
            else if title.contains(word) || startsWord(word, in: sub) { score += 8 }
            else if sub.contains(word) { score += 4 }
            else if loose, isSubsequence(word, of: title) { score += 3 }
            else { return nil }
        }
        return score
    }

    private static func startsWord(_ word: String, in text: String) -> Bool {
        text.ranges(of: word).contains { r in
            r.lowerBound == text.startIndex || { !$0.isLetter && !$0.isNumber }(text[text.index(before: r.lowerBound)])
        }
    }

    static func isSubsequence(_ needle: String, of hay: String) -> Bool {
        var it = hay.makeIterator()
        for c in needle {
            var found = false
            while let h = it.next() { if h == c { found = true; break } }
            if !found { return false }
        }
        return true
    }

    /// Before anything is typed: a few actions (what leads first), then the threads used last but the open one.
    static func start(_ items: [PaletteItem], excluding open: String?) -> (actions: [PaletteItem], threads: [PaletteItem]) {
        let actions = items.filter { if case .action = $0.kind { true } else { false } }
        let threads = items.filter { if case .thread(let id) = $0.kind { id != open } else { false } }
        return (Array((actions.filter(\.leads) + actions.filter { !$0.leads }).prefix(6)), Array(threads.prefix(12)))
    }

    static func rank(_ items: [PaletteItem], query: String) -> [PaletteItem] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return items.filter(\.leads) + items.filter { !$0.leads } }
        let words = WorkKind.folded(q).split(separator: " ").map(String.init)
        func ranked(loose: Bool) -> [PaletteItem] {
            items.enumerated()
                .compactMap { i, item in score(item, words: words, loose: loose).map { (item, $0, i) } }
                .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.2 < $1.2 }
                .map(\.0)
        }
        let exact = ranked(loose: false)
        return exact.isEmpty ? ranked(loose: true) : exact
    }

    /// Where the highlight is: on the item it was put on, wherever the list has moved it; else on the first.
    static func index(of selected: String?, in items: [PaletteItem]) -> Int {
        selected.flatMap { id in items.firstIndex { $0.id == id } } ?? 0
    }
}

/// ⌘K: jump to any thread across projects, or run an action.
struct CommandPalette: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openSettings) private var openSettings
    @State private var query = ""
    /// The highlighted item, by id: the list reorders while it is open (a thread starts waiting, another gets a reply).
    @State private var selected: String?
    /// The second step of "Color Group": the group whose color is picked.
    @State private var coloring: String?

    var body: some View {
        let (start, items) = shown
        let headers = start.map { [0: "Actions", $0.actions.count: "Recent Threads"].filter { $0.key < items.count } } ?? [:]
        let index = PaletteSearch.index(of: selected, in: items)
        ZStack(alignment: .top) {
            Color.black.opacity(0.25)
                .ignoresSafeArea()
                .onTapGesture { model.paletteOpen = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Chrome.textTertiary)
                    // Owns the keyboard while the palette is up: nothing typed here can reach a terminal.
                    CaptureField(captureId: "palette", placeholder: coloring == nil ? "Search threads and commands" : "Color for the group", text: $query,
                                 font: .systemFont(ofSize: 15), textColor: NSColor(Chrome.textPrimary),
                                 accessibilityId: "palette-field",
                                 onSubmit: { _ in
                                     let index = PaletteSearch.index(of: selected, in: items)
                                     if index < items.count { run(items[index]) }
                                 },
                                 onEscape: { if coloring == nil { model.paletteOpen = false } else { step(nil) } },
                                 onMove: { delta in
                                     let index = PaletteSearch.index(of: selected, in: items)
                                     let next = delta > 0 ? min(index + 1, max(items.count - 1, 0)) : max(index - 1, 0)
                                     selected = next < items.count ? items[next].id : nil
                                     return true
                                 })
                        .frame(height: 22)
                }
                .padding(.horizontal, 16)
                .frame(height: 48)
                Divider().opacity(0.5)
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                                if let header = headers[i] {
                                    Text(header).font(.system(size: 11, weight: .semibold)).foregroundStyle(Chrome.textTertiary)
                                        .padding(.horizontal, 10)
                                        .frame(maxWidth: .infinity, alignment: .leading).frame(height: 24)
                                        .accessibilityAddTraits(.isHeader)
                                }
                                PaletteRow(item: item, selected: i == index) { run(item) }
                                    .id(item.id)
                                    // Only when the pointer moves: rows scrolling under it by keyboard keep the highlight.
                                    .onContinuousHover { if case .active = $0, NSApp.currentEvent?.type == .mouseMoved { selected = item.id } }
                            }
                            if items.isEmpty {
                                Text("No matches for “\(query)”").lineLimit(1).font(.system(size: 12.5)).foregroundStyle(Chrome.textTertiary)
                                    .frame(maxWidth: .infinity).frame(height: 33)
                            }
                        }
                        .padding(6)
                    }
                    .frame(height: min(420, CGFloat(max(items.count, 1)) * 33 + CGFloat(headers.count) * 25 + 12))
                    .onChange(of: index) { _, i in
                        if i < items.count { proxy.scrollTo(items[i].id) }
                    }
                }
            }
            .frame(width: 560)
            .background(.regularMaterial, in: .rect(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color.white.opacity(0.1)))
            .shadow(color: .black.opacity(0.4), radius: 30, y: 10)
            .padding(.top, 80)
        }
        // On the first item, by id: it stays there when another item comes before it.
        .onAppear { selected = shown.items.first?.id }
        .onChange(of: query) { selected = shown.items.first?.id }
    }

    /// What is drawn: the start lists until something is typed, else the matches. The keyboard moves through
    /// `items` and Return runs one of them.
    private var shown: (start: (actions: [PaletteItem], threads: [PaletteItem])?, items: [PaletteItem]) {
        let typed = !query.trimmingCharacters(in: .whitespaces).isEmpty
        let start = typed || coloring != nil ? nil : PaletteSearch.start(allItems, excluding: model.activeThread?.id)
        let items = start.map { $0.actions + $0.threads }
            ?? Array(PaletteSearch.rank(coloring.map(colorItems) ?? allItems, query: query).prefix(60))
        return (start, items)
    }

    private var allItems: [PaletteItem] {
        let store = model.store
        var out: [PaletteItem] = []
        let threads = store.state.threads.sorted { $0.updatedAt > $1.updatedAt }
        let groupNames = Dictionary(store.groups.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
        for t in threads {
            let project = store.project(t.projectID)?.name ?? ""
            let group = t.groupID.flatMap { groupNames[$0] }
            let sub = [project, group, t.branch].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            out.append(PaletteItem(id: "t-\(t.id)", kind: .thread(t.id), title: t.title, subtitle: sub, symbol: "sparkle"))
        }
        for l in store.state.lanes {
            out.append(PaletteItem(id: "l-\(l.id)", kind: .lane(l.id), title: "\(l.repoName) · \(l.branch)",
                                   subtitle: "Lane · " + (store.project(l.projectID)?.name ?? ""), symbol: "arrow.triangle.branch"))
        }
        let project = model.currentProjectId
        let current = model.activeThread
        // ⌘N's first, then the others that can start now.
        let next = model.newThreadAgent(project)
        let agents = [next] + ([CodingAgent.claude] + model.otherAgents.filter(\.ready).map(\.id)).filter { $0 != next }
        // Only what can run now.
        var actions: [(id: String, title: String, symbol: String, keys: String?, can: Bool)] = [
            ("new-terminal", "New Terminal", "terminal", "⌘T", project != nil),
            ("new-claude", "New \(CodingAgent.name(agents[0])) Thread", CodingAgent.symbol(agents[0]), "⌘N", project != nil),
            ("new-worktree", "New Worktree Thread…", "arrow.triangle.branch", "⇧⌘N", project != nil),
            ("inbox", "Inbox", "tray", "⌘I", !model.inboxOpen),
            ("add-project", "Add Project…", "folder.badge.plus", "⌘O", true),
            ("settings", "Settings…", "gearshape", "⌘,", true),
            ("fork", "Fork Current Thread", "arrow.turn.down.right", "⇧⌘F",
             current.map { !$0.isUnmanaged && $0.canFork != false && model.supports(.fork, $0) } ?? false),
            ("rename", "Rename Current Thread…", "pencil", "⌘R", current != nil),
            ("usage", "Usage", "gauge.with.dots.needle.33percent", "⌘U", true),
            ("panel", "Show or Hide Info Panel", "sidebar.right", "⌘B", true),
        ]
        let others = agents.dropFirst().map { (id: "new-with:\($0)", title: "New \(CodingAgent.name($0)) Thread", symbol: CodingAgent.symbol($0)) }
        actions.insert(contentsOf: others.map { ($0.id, $0.title, $0.symbol, nil, project != nil) }, at: 2)
        for agent in current.map(model.handoffTargets) ?? [] where agent.ready {
            actions.append(("handoff:\(agent.id)", "Continue in \(agent.name)…", CodingAgent.symbol(agent.id), nil, true))
        }
        let waiting = model.waitingCount
        if waiting > 0 {
            out.append(PaletteItem(id: "a-next-waiting", kind: .action("next-waiting"), title: "Go to Next Waiting Thread",
                                   subtitle: "\(waiting) waiting", symbol: "exclamationmark.circle", shortcut: "⌃⌘↓", leads: true))
        }
        let projectName = model.currentProjectId.flatMap { store.project($0)?.name } ?? ""
        for a in actions where a.can {
            out.append(PaletteItem(id: "a-\(a.id)", kind: .action(a.id), title: a.title,
                                   subtitle: a.id.hasPrefix("new") ? projectName : a.id.hasPrefix("handoff") ? current?.title ?? "" : "", symbol: a.symbol, shortcut: a.keys))
        }
        return out + groupItems
    }

    private func run(_ item: PaletteItem) {
        if case .action(let a) = item.kind, a.hasPrefix("g:colors:") { return step(String(a.dropFirst("g:colors:".count))) }
        model.paletteOpen = false
        switch item.kind {
        case .thread(let id): model.open(.thread(id))
        case .action(let a):
            switch a {
            case "new-terminal": model.newThread(.terminal)
            case "new-claude": model.newThread(.claude)
            case "new-worktree": model.newThread(.worktree)
            case "add-project": model.addProject()
            case "fork": if let t = model.activeThread { model.fork(t.id) }
            case "rename": if let t = model.activeThread { model.sheet = .renameThread(t.id) }
            case "inbox": if !model.inboxOpen { model.toggleInbox() }
            case "usage": model.toggleUsage()
            case "panel": model.toggleAgentsPanel()
            case "settings": openSettings()
            case "next-waiting": model.goToNextWaiting()
            case "new-group": model.newGroup()
            case "drawer": model.toggleDrawer()
            case "drawer-new": if let t = model.activeThread { model.newDrawerTerminal(t.id) }
            case "ungroup": if let t = model.activeThread { Task { await model.store.moveThread(t.id, toGroup: nil) } }
            case _ where a.hasPrefix("new-with:"): model.newThread(.claude, agent: String(a.dropFirst("new-with:".count)))
            case _ where a.hasPrefix("handoff:"):
                if let t = model.activeThread { model.sheet = .handoff(t.id, to: String(a.dropFirst("handoff:".count))) }
            default: runGroupAction(a)
            }
        case .lane(let id): model.openLane(id)
        }
    }

    private func step(_ group: String?) {
        coloring = group
        query = ""
        selected = shown.items.first?.id
    }

    private func colorItems(_ groupId: String) -> [PaletteItem] {
        let current = model.store.group(groupId)
        return GroupColor.allCases.map { c in
            PaletteItem(id: "c-\(c.rawValue)", kind: .action("g:color:\(groupId):\(c.rawValue)"), title: c.label,
                        subtitle: c == current?.color ? "Now" : "", symbol: "circle.fill", tint: c)
        }
    }

    /// Group commands of the current project: jump, new thread in, move the thread to, rename, collapse, color,
    /// delete. Ids: `g:<verb>:<group id>[:<color>]`.
    private var groupItems: [PaletteItem] {
        let store = model.store
        guard let pid = model.currentProjectId else { return [] }
        let project = store.project(pid)?.name ?? "", agent = model.newThreadAgent(pid)
        var out = [PaletteItem(id: "a-new-group", kind: .action("new-group"), title: "New Group", subtitle: project,
                               symbol: "square.grid.2x2", shortcut: "⌥⌘N")]
        let current = model.activeThread
        let currentGroup = model.currentGroupId
        if current != nil, currentGroup != nil {
            out.append(PaletteItem(id: "a-ungroup", kind: .action("ungroup"), title: "Remove Thread from Group",
                                   subtitle: current?.title ?? "", symbol: "square.dashed"))
        }
        for g in store.groups(inProject: pid) {
            func item(_ verb: String, _ title: String, _ symbol: String) -> PaletteItem {
                PaletteItem(id: "a-g:\(verb):\(g.id)", kind: .action("g:\(verb):\(g.id)"), title: title,
                            subtitle: "Group · \(project)", symbol: symbol)
            }
            out.append(item("jump", "Go to Group “\(g.name)”", "square.grid.2x2"))
            out.append(item("new", "New \(CodingAgent.name(agent)) Thread in “\(g.name)”", CodingAgent.symbol(agent)))
            out.append(item("term", "New Terminal in “\(g.name)”", "terminal"))
            if let current, current.projectID == pid, currentGroup != g.id {
                out.append(item("move", "Move Thread to “\(g.name)”", "arrow.right.square"))
            }
            out.append(item("rename", "Rename Group “\(g.name)”", "pencil"))
            if g.order > 0 { out.append(item("up", "Move Group “\(g.name)” Up", "arrow.up")) }
            if g.order < store.groups(inProject: pid).count - 1 { out.append(item("down", "Move Group “\(g.name)” Down", "arrow.down")) }
            out.append(item("toggle", g.collapsed ? "Expand Group “\(g.name)”" : "Collapse Group “\(g.name)”",
                            g.collapsed ? "chevron.down" : "chevron.right"))
            out.append(item("colors", "Color Group “\(g.name)”…", "paintpalette"))
            out.append(item("delete", "Delete Group “\(g.name)”…", "trash"))
        }
        if let t = model.activeThread, !t.isUnmanaged {
            out.append(PaletteItem(id: "a-drawer", kind: .action("drawer"), title: "Show or Hide Terminals", subtitle: t.title,
                                   symbol: "rectangle.bottomthird.inset.filled", shortcut: "⌃`"))
            out.append(PaletteItem(id: "a-drawer-new", kind: .action("drawer-new"), title: "New Terminal in Drawer",
                                   subtitle: t.title, symbol: "plus.rectangle", shortcut: "⌃⇧`"))
        }
        return out
    }

    private func runGroupAction(_ action: String) {
        let parts = action.split(separator: ":").map(String.init)
        guard parts.count >= 3, parts[0] == "g", let g = model.store.group(parts[2]) else { return }
        switch parts[1] {
        case "jump":
            if g.collapsed { model.toggleGroup(g.id) }
            model.sidebarFilter = .all
            model.collapsedProjects.remove(g.projectId)
            model.revealGroup = g.id
        case "new": model.newThread(.claude, projectId: g.projectId, groupId: g.id)
        case "term": model.newThread(.terminal, projectId: g.projectId, groupId: g.id)
        case "move": if let t = model.activeThread { Task { await model.store.moveThread(t.id, toGroup: g.id) } }
        case "rename":
            model.sidebarFilter = .all
            model.revealGroup = g.id
            model.renamingGroup = g.id
        case "toggle": model.toggleGroup(g.id)
        case "up": Task { await model.store.moveGroup(g.id, to: g.order - 1) }
        case "down": Task { await model.store.moveGroup(g.id, to: g.order + 1) }
        case "color": if parts.count > 3, let c = GroupColor(rawValue: parts[3]) { Task { await model.store.recolorGroup(g.id, c) } }
        case "delete":
            if confirmAlert(title: "Delete the group “\(g.name)”?", message: "Its threads stay, ungrouped. Nothing is stopped or deleted.",
                            button: "Delete Group") {
                Task { await model.store.deleteGroup(g.id) }
            }
        default: break
        }
    }
}

private struct PaletteRow: View {
    var item: PaletteItem
    var selected: Bool
    var run: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                if case .thread(let id) = item.kind {
                    ThreadMarkView(threadId: id, size: 20)
                } else {
                    Image(systemName: item.symbol).font(.system(size: 12)).foregroundStyle(item.tint?.base ?? Chrome.textSecondary)
                }
            }
            .frame(width: 20)
            Text(item.title).font(.system(size: 13)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
            if !item.subtitle.isEmpty {
                Text(item.subtitle).font(.system(size: 11.5)).foregroundStyle(selected ? Chrome.textSecondary : Chrome.textTertiary).lineLimit(1)
            }
            Spacer()
            if let s = item.shortcut { Keycaps(s) }
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(selected ? Color.white.opacity(0.1) : .clear))
        .contentShape(Rectangle())
        .onTapGesture(perform: run)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([item.title, item.subtitle].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        .accessibilityAction(.default, run)
    }
}
