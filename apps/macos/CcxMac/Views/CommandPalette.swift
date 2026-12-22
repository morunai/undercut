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
    /// First in the list until something is typed.
    var leads = false
}

/// Fuzzy-ish ranking: all query words must appear (title, then subtitle); prefix and title hits rank higher.
enum PaletteSearch {
    static func score(_ item: PaletteItem, query: String) -> Int? {
        let q = query.lowercased().split(separator: " ").map(String.init)
        guard !q.isEmpty else { return 0 }
        let title = item.title.lowercased(), sub = item.subtitle.lowercased()
        var score = 0
        for word in q {
            if title.hasPrefix(word) { score += 30 }
            else if title.contains(word) { score += 20 }
            else if sub.contains(word) { score += 8 }
            else if isSubsequence(word, of: title) { score += 3 }
            else { return nil }
        }
        return score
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

    static func rank(_ items: [PaletteItem], query: String) -> [PaletteItem] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return items.filter(\.leads) + items.filter { !$0.leads } }
        return items.enumerated()
            .compactMap { i, item in score(item, query: q).map { (item, $0, i) } }
            .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.2 < $1.2 }
            .map(\.0)
    }
}

/// ⌘K: jump to any thread across projects, or run an action.
struct CommandPalette: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openSettings) private var openSettings
    @State private var query = ""
    @State private var index = 0

    var body: some View {
        // The keyboard moves through these and Return runs one of them: only what is drawn.
        let items = Array(PaletteSearch.rank(allItems, query: query).prefix(60))
        ZStack(alignment: .top) {
            Color.black.opacity(0.25)
                .ignoresSafeArea()
                .onTapGesture { model.paletteOpen = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Chrome.textTertiary)
                    // Owns the keyboard while the palette is up: nothing typed here can reach a terminal.
                    CaptureField(captureId: "palette", placeholder: "Search threads and commands", text: $query,
                                 font: .systemFont(ofSize: 15), textColor: NSColor(Chrome.textPrimary),
                                 accessibilityId: "palette-field",
                                 onSubmit: { _ in run(items) },
                                 onEscape: { model.paletteOpen = false },
                                 onMove: { delta in
                                     index = delta > 0 ? min(index + 1, max(items.count - 1, 0)) : max(index - 1, 0)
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
                                PaletteRow(item: item, selected: i == index)
                                    .id(item.id)
                                    .onTapGesture { index = i; run(items) }
                            }
                            if items.isEmpty {
                                Text("No matches").font(.system(size: 12.5)).foregroundStyle(Chrome.textTertiary)
                                    .frame(maxWidth: .infinity).frame(height: 33)
                            }
                        }
                        .padding(6)
                    }
                    .frame(height: min(360, CGFloat(max(items.count, 1)) * 33 + 12))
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
        .onAppear { index = 0 }
        .onChange(of: query) { index = 0 }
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
        out += groupItems
        let actions: [(String, String, String, String?)] = [
            ("new-terminal", "New Terminal", "terminal", "⌘T"),
            ("new-claude", "New Claude Thread", "sparkle", "⌘N"),
            ("new-worktree", "New Worktree Thread", "arrow.triangle.branch", "⇧⌘N"),
            ("add-project", "Add Project…", "folder.badge.plus", "⌘O"),
            ("fork", "Fork Current Thread", "arrow.turn.down.right", nil),
            ("rename", "Rename Current Thread…", "pencil", nil),
            ("inbox", "Inbox", "tray", "⌘I"),
            ("usage", "Usage", "gauge.with.dots.needle.33percent", "⌘U"),
            ("panel", "Toggle Agents Panel", "sidebar.right", "⌘B"),
            ("settings", "Settings…", "gearshape", "⌘,"),
        ]
        let waiting = model.waitingCount
        if waiting > 0 {
            out.append(PaletteItem(id: "a-next-waiting", kind: .action("next-waiting"), title: "Go to Next Waiting Thread",
                                   subtitle: "\(waiting) waiting", symbol: "exclamationmark.circle", shortcut: "⌃⌘↓", leads: true))
        }
        let projectName = model.currentProjectId.flatMap { store.project($0)?.name } ?? ""
        for a in actions {
            out.append(PaletteItem(id: "a-\(a.0)", kind: .action(a.0), title: a.1,
                                   subtitle: a.0.hasPrefix("new") ? projectName : "", symbol: a.2, shortcut: a.3))
        }
        return out
    }

    private func run(_ items: [PaletteItem]) {
        guard index < items.count else { return }
        let item = items[index]
        model.paletteOpen = false
        switch item.kind {
        case .thread(let id): model.open(.thread(id))
        case .action(let a):
            switch a {
            case "new-terminal": model.newThread(.terminal)
            case "new-claude": model.newThread(.claude)
            case "new-worktree": model.newThread(.worktree)
            case "add-project": model.addProject()
            case "fork": if let t = model.selectedThread { model.fork(t.id) }
            case "rename": if let t = model.selectedThread { model.sheet = .renameThread(t.id) }
            case "inbox": if !model.inboxOpen { model.toggleInbox() }
            case "usage": model.toggleUsage()
            case "panel": model.toggleAgentsPanel()
            case "settings": openSettings()
            case "next-waiting": model.goToNextWaiting()
            case "new-group": model.newGroup()
            case "drawer": model.toggleDrawer()
            case "drawer-new": if let t = model.activeThread { model.newDrawerTerminal(t.id) }
            case "ungroup": if let t = model.selectedThread { Task { await model.store.moveThread(t.id, toGroup: nil) } }
            default: runGroupAction(a)
            }
        case .lane(let id): model.openLane(id)
        }
    }

    /// Group commands of the current project: jump, new thread in, move the thread to, rename, collapse, colour,
    /// delete. Ids: `g:<verb>:<group id>[:<colour>]`.
    private var groupItems: [PaletteItem] {
        let store = model.store
        guard let pid = model.currentProjectId else { return [] }
        let project = store.project(pid)?.name ?? ""
        var out = [PaletteItem(id: "a-new-group", kind: .action("new-group"), title: "New Group", subtitle: project,
                               symbol: "square.grid.2x2", shortcut: "⌥⌘N")]
        let current = model.selectedThread
        let currentGroup = model.currentGroupId
        if current != nil, currentGroup != nil {
            out.append(PaletteItem(id: "a-ungroup", kind: .action("ungroup"), title: "Remove Thread from Group",
                                   subtitle: current?.title ?? "", symbol: "square.dashed"))
        }
        for g in store.groups(inProject: pid) {
            func item(_ verb: String, _ title: String, _ symbol: String, extra: String = "") -> PaletteItem {
                PaletteItem(id: "a-g:\(verb):\(g.id)\(extra)", kind: .action("g:\(verb):\(g.id)\(extra)"), title: title,
                            subtitle: "Group · \(project)", symbol: symbol)
            }
            out.append(item("jump", "Go to Group “\(g.name)”", "square.grid.2x2"))
            out.append(item("new", "New Claude Thread in “\(g.name)”", "sparkle"))
            out.append(item("term", "New Terminal in “\(g.name)”", "terminal"))
            if let current, current.projectID == pid, currentGroup != g.id {
                out.append(item("move", "Move Thread to “\(g.name)”", "arrow.right.square"))
            }
            out.append(item("rename", "Rename Group “\(g.name)”", "pencil"))
            if g.order > 0 { out.append(item("up", "Move Group “\(g.name)” Up", "arrow.up")) }
            if g.order < store.groups(inProject: pid).count - 1 { out.append(item("down", "Move Group “\(g.name)” Down", "arrow.down")) }
            out.append(item("toggle", g.collapsed ? "Expand Group “\(g.name)”" : "Collapse Group “\(g.name)”",
                            g.collapsed ? "chevron.down" : "chevron.right"))
            for c in GroupColor.allCases where c != g.color {
                out.append(item("color", "Color Group “\(g.name)” \(c.label)", "paintpalette", extra: ":\(c.rawValue)"))
            }
            out.append(item("delete", "Delete Group “\(g.name)”…", "trash"))
        }
        if let t = model.activeThread, !t.isUnmanaged {
            out.append(PaletteItem(id: "a-drawer", kind: .action("drawer"), title: "Toggle Terminals", subtitle: t.title,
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
        case "move": if let t = model.selectedThread { Task { await model.store.moveThread(t.id, toGroup: g.id) } }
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

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                if case .thread(let id) = item.kind {
                    ThreadMarkView(threadId: id, size: 20)
                } else {
                    Image(systemName: item.symbol).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                }
            }
            .frame(width: 20)
            Text(item.title).font(.system(size: 13)).foregroundStyle(Chrome.textPrimary).lineLimit(1)
            if !item.subtitle.isEmpty {
                Text(item.subtitle).font(.system(size: 11.5)).foregroundStyle(selected ? Chrome.textSecondary : Chrome.textTertiary).lineLimit(1)
            }
            Spacer()
            if let s = item.shortcut {
                Text(s).font(.system(size: 11)).foregroundStyle(Chrome.textTertiary)
            }
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(selected ? Color.white.opacity(0.1) : .clear))
        .contentShape(Rectangle())
    }
}
