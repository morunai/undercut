import SwiftUI

/// One palette entry: a thread to jump to or an action.
struct PaletteItem: Identifiable, Equatable {
    enum Kind: Equatable { case thread(String), action(String) }
    var id: String
    var kind: Kind
    var title: String
    var subtitle: String
    var symbol: String
    var status: ThreadStatus?
    var shortcut: String?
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
        guard !q.isEmpty else { return items }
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
    @FocusState private var focused: Bool

    var body: some View {
        let items = PaletteSearch.rank(allItems, query: query)
        ZStack(alignment: .top) {
            Color.black.opacity(0.25)
                .ignoresSafeArea()
                .onTapGesture { model.paletteOpen = false }
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Chrome.textTertiary)
                    TextField("Search threads and commands", text: $query)
                        .textFieldStyle(.plain)
                        .font(.system(size: 15))
                        .focused($focused)
                        .onSubmit { run(items) }
                        .onKeyPress(.downArrow) { index = min(index + 1, max(items.count - 1, 0)); return .handled }
                        .onKeyPress(.upArrow) { index = max(index - 1, 0); return .handled }
                        .onKeyPress(.escape) { model.paletteOpen = false; return .handled }
                        .accessibilityIdentifier("palette-field")
                }
                .padding(.horizontal, 16)
                .frame(height: 48)
                Divider().opacity(0.5)
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: 1) {
                            ForEach(Array(items.prefix(60).enumerated()), id: \.element.id) { i, item in
                                PaletteRow(item: item, selected: i == index)
                                    .id(item.id)
                                    .onTapGesture { index = i; run(items) }
                            }
                            if items.isEmpty {
                                Text("No matches").font(.system(size: 12.5)).foregroundStyle(Chrome.textTertiary).padding(20)
                            }
                        }
                        .padding(6)
                    }
                    .frame(height: min(360, CGFloat(max(items.prefix(60).count, 1)) * 33 + 12))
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
        .onAppear { focused = true; index = 0 }
        .onChange(of: query) { index = 0 }
    }

    private var allItems: [PaletteItem] {
        let store = model.store
        var out: [PaletteItem] = []
        let threads = store.state.threads.sorted { $0.updatedAt > $1.updatedAt }
        for t in threads {
            let project = store.project(t.projectID)?.name ?? ""
            let sub = [project, t.branch].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            out.append(PaletteItem(id: "t-\(t.id)", kind: .thread(t.id), title: t.title, subtitle: sub,
                                   symbol: store.isTerminalThread(t) ? "terminal" : "sparkle", status: t.status))
        }
        let actions: [(String, String, String, String?)] = [
            ("new-terminal", "New Terminal", "terminal", "⌘T"),
            ("new-claude", "New Claude Thread", "sparkle", "⌘N"),
            ("new-worktree", "New Worktree Thread", "arrow.triangle.branch", "⇧⌘N"),
            ("add-project", "Add Project…", "folder.badge.plus", "⌘O"),
            ("fork", "Fork Current Thread", "arrow.triangle.branch", nil),
            ("rename", "Rename Current Thread…", "pencil", nil),
            ("panel", "Toggle Agents Panel", "sidebar.right", "⌘B"),
            ("settings", "Settings…", "gearshape", "⌘,"),
        ]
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
            case "panel": model.toggleRightPanel()
            case "settings": openSettings()
            default: break
            }
        }
    }
}

private struct PaletteRow: View {
    var item: PaletteItem
    var selected: Bool

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                if let status = item.status {
                    StatusDot(status: status, size: 7)
                } else {
                    Image(systemName: item.symbol).font(.system(size: 12)).foregroundStyle(Chrome.textSecondary)
                }
            }
            .frame(width: 18)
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
