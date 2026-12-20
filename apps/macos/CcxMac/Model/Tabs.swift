import Foundation

/// What a tab shows: a thread's terminal or a lane shell (ADR 0003).
enum TabID: Hashable, Codable, Sendable {
    case thread(String)
    case lane(String)
    /// A Markdown file read in its own tab (absolute path), opened by ⌘-clicking its path in a terminal.
    case file(String)

    var rawId: String {
        switch self {
        case .thread(let id), .lane(let id), .file(let id): id
        }
    }

    /// The tab's terminal; a file tab has none.
    var ptyTarget: PtyTarget? {
        switch self {
        case .thread(let id): .thread(id)
        case .lane(let id): .lane(id)
        case .file: nil
        }
    }
}

/// Open tabs and the selected one. Pure value type: every rule (where a new tab goes, who gets selected after a close,
/// reordering, pruning deleted threads) is unit-tested.
struct TabsModel: Equatable, Codable, Sendable {
    private(set) var tabs: [TabID] = []
    private(set) var selected: TabID?

    init(tabs: [TabID] = [], selected: TabID? = nil) {
        self.tabs = []
        for t in tabs where !self.tabs.contains(t) { self.tabs.append(t) }
        self.selected = selected.flatMap { self.tabs.contains($0) ? $0 : nil } ?? self.tabs.first
    }

    /// Open (or focus) a tab. New tabs go right after the selected one, like Safari/Warp.
    mutating func open(_ id: TabID) {
        add(id)
        selected = id
    }

    /// Add a tab without selecting it (right after the selected one), or leave it where it is.
    mutating func add(_ id: TabID) {
        if !tabs.contains(id) {
            if let sel = selected, let i = tabs.firstIndex(of: sel) {
                tabs.insert(id, at: i + 1)
            } else {
                tabs.append(id)
            }
            if selected == nil { selected = id }
        }
    }

    mutating func select(_ id: TabID) {
        if tabs.contains(id) { selected = id }
    }

    /// Close a tab; selection moves to the right neighbour, else the left one.
    mutating func close(_ id: TabID) {
        guard let i = tabs.firstIndex(of: id) else { return }
        tabs.remove(at: i)
        if selected == id {
            selected = tabs.isEmpty ? nil : tabs[min(i, tabs.count - 1)]
        }
    }

    mutating func closeOthers(_ id: TabID) {
        guard tabs.contains(id) else { return }
        tabs = [id]
        selected = id
    }

    /// Move `id` to `index` (index in the array before the move, as drag and drop reports it).
    mutating func move(_ id: TabID, to index: Int) {
        guard let from = tabs.firstIndex(of: id) else { return }
        tabs.remove(at: from)
        let dest = max(0, min(index > from ? index - 1 : index, tabs.count))
        tabs.insert(id, at: dest)
    }

    mutating func selectNext() { step(1) }
    mutating func selectPrevious() { step(-1) }

    /// ⌘1…⌘8 select that tab, ⌘9 the last one (browser convention).
    mutating func select(number n: Int) {
        guard !tabs.isEmpty, n >= 1 else { return }
        selected = n >= 9 ? tabs.last : tabs[min(n, tabs.count) - 1]
    }

    /// Remove tabs whose thread/lane no longer exists.
    mutating func prune(keeping valid: (TabID) -> Bool) {
        let before = tabs
        for t in before where !valid(t) { close(t) }
    }

    private mutating func step(_ d: Int) {
        guard !tabs.isEmpty else { return }
        guard let sel = selected, let i = tabs.firstIndex(of: sel) else {
            selected = tabs.first
            return
        }
        selected = tabs[(i + d + tabs.count) % tabs.count]
    }
}
