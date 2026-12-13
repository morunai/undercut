import Foundation

/// One visible row of a project's thread tree.
struct ThreadTreeRow: Identifiable, Hashable, Sendable {
    var thread: CcxThread
    /// 0 for top-level threads; +1 per fork level.
    var depth: Int
    /// True if this row or any descendant needs input.
    var subtreeNeedsInput: Bool

    var id: String { thread.id }
    var isFork: Bool { depth > 0 }
}

/// Builds the Project → Thread → Fork tree (SPEC §0.5, §5 sidebar rules).
///
/// Ordering, applied at every level of the tree:
/// 1. Threads whose subtree needs input float to the top (SPEC: "needs-input
///    threads float to top of each project"). A fork that needs input lifts its
///    ancestors, but stays nested under its parent.
/// 2. Then most recently updated first.
/// 3. Then by id, for a stable order.
///
/// Forks whose parent is not in the list (deleted, other project) become roots.
enum ThreadTree {
    static func rows(for threads: [CcxThread]) -> [ThreadTreeRow] {
        let ids = Set(threads.map(\.id))
        var children: [String: [CcxThread]] = [:]
        var roots: [CcxThread] = []
        for t in threads {
            if let parent = t.parentThreadId, parent != t.id, ids.contains(parent) {
                children[parent, default: []].append(t)
            } else {
                roots.append(t)
            }
        }

        var needsInputMemo: [String: Bool] = [:]
        func subtreeNeedsInput(_ t: CcxThread, visiting: Set<String>) -> Bool {
            if let cached = needsInputMemo[t.id] { return cached }
            guard !visiting.contains(t.id) else { return false }
            let next = visiting.union([t.id])
            let result = t.status == .needsInput
                || (children[t.id] ?? []).contains { subtreeNeedsInput($0, visiting: next) }
            needsInputMemo[t.id] = result
            return result
        }

        func sorted(_ list: [CcxThread]) -> [CcxThread] {
            list.sorted { a, b in
                let na = subtreeNeedsInput(a, visiting: []), nb = subtreeNeedsInput(b, visiting: [])
                if na != nb { return na }
                if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
                return a.id < b.id
            }
        }

        var out: [ThreadTreeRow] = []
        var emitted = Set<String>()
        func walk(_ t: CcxThread, depth: Int) {
            guard emitted.insert(t.id).inserted else { return } // cycle guard
            out.append(ThreadTreeRow(thread: t, depth: depth, subtreeNeedsInput: subtreeNeedsInput(t, visiting: [])))
            for child in sorted(children[t.id] ?? []) {
                walk(child, depth: depth + 1)
            }
        }
        for root in sorted(roots) { walk(root, depth: 0) }

        // Threads only reachable through a parent cycle: surface them as roots.
        for t in sorted(threads.filter { !emitted.contains($0.id) }) { walk(t, depth: 0) }
        return out
    }
}
