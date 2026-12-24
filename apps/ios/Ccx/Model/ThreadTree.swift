import Foundation

/// One visible row of a project's thread tree.
struct ThreadTreeRow: Identifiable, Sendable {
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
/// 2. Then, as on the Mac, pinned threads, newest created first; forks oldest first under their parent. Not by last
///    activity: rows do not jump while they work.
/// 3. Then by id, for a stable order.
///
/// Forks whose parent is not in the list (deleted, other project) become roots.
enum ThreadTree {
    static func rows(for threads: [CcxThread]) -> [ThreadTreeRow] {
        let ids = Set(threads.map(\.id))
        var children: [String: [CcxThread]] = [:]
        var roots: [CcxThread] = []
        for t in threads {
            if let parent = t.parentThreadID, parent != t.id, ids.contains(parent) {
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

        func sorted(_ list: [CcxThread], forks: Bool = false) -> [CcxThread] {
            list.sorted { a, b in
                let na = subtreeNeedsInput(a, visiting: []), nb = subtreeNeedsInput(b, visiting: [])
                if na != nb { return na }
                if forks { return (a.createdAt, a.id) < (b.createdAt, b.id) }
                if a.pinned != b.pinned { return a.pinned }
                return (a.createdAt, a.id) > (b.createdAt, b.id)
            }
        }

        var out: [ThreadTreeRow] = []
        var emitted = Set<String>()
        func walk(_ t: CcxThread, depth: Int) {
            guard emitted.insert(t.id).inserted else { return } // cycle guard
            out.append(ThreadTreeRow(thread: t, depth: depth, subtreeNeedsInput: subtreeNeedsInput(t, visiting: [])))
            for child in sorted(children[t.id] ?? [], forks: true) {
                walk(child, depth: depth + 1)
            }
        }
        for root in sorted(roots) { walk(root, depth: 0) }

        // Threads only reachable through a parent cycle: surface them as roots.
        for t in sorted(threads.filter { !emitted.contains($0.id) }) { walk(t, depth: 0) }
        return out
    }
}

/// Moving threads in the tree (`PATCH /v1/threads/:id {parentThreadId}`), with the daemon's rules: same project,
/// not itself, not under one of its own descendants.
enum ThreadNesting {
    /// Threads `thread` can be nested under, in tree order (its current parent excluded). Linear in the number of
    /// threads (one index of children, one walk of `thread`'s subtree), not one ancestor walk per candidate.
    static func candidates(for thread: CcxThread, in threads: [CcxThread]) -> [CcxThread] {
        var blocked = descendants(of: thread.id, in: threads)
        blocked.insert(thread.id)
        if let parent = thread.parentThreadID { blocked.insert(parent) }
        return ThreadTree.rows(for: threads.filter { $0.projectID == thread.projectID }).map(\.thread)
            .filter { !blocked.contains($0.id) }
    }

    /// Every thread whose parent chain reaches `id` (its forks, their forks, …). Cycle-safe.
    static func descendants(of id: String, in threads: [CcxThread]) -> Set<String> {
        var children: [String: [String]] = [:]
        for t in threads {
            if let p = t.parentThreadID { children[p, default: []].append(t.id) }
        }
        var out: Set<String> = []
        var stack = [id]
        while let cur = stack.popLast() {
            for c in children[cur] ?? [] where out.insert(c).inserted { stack.append(c) }
        }
        return out
    }

    static func canNest(_ thread: CcxThread, under parent: CcxThread, in threads: [CcxThread]) -> Bool {
        guard parent.id != thread.id, parent.projectID == thread.projectID else { return false }
        let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var seen: Set<String> = []
        var cur: CcxThread? = parent
        while let c = cur, seen.insert(c.id).inserted {
            if c.id == thread.id { return false }
            cur = c.parentThreadID.flatMap { byId[$0] }
        }
        return true
    }

    /// Nested under a thread that is still listed (else it shows at the top level anyway).
    static func isNested(_ thread: CcxThread, in threads: [CcxThread]) -> Bool {
        guard let p = thread.parentThreadID else { return false }
        return threads.contains { $0.id == p }
    }

    /// "forked from <title>" for a fork shown at the top level (moved out, or its tree parent is gone).
    static func forkedFromHint(_ thread: CcxThread, in threads: [CcxThread]) -> String? {
        guard !isNested(thread, in: threads),
              let source = thread.forkedFromThreadID, let from = threads.first(where: { $0.id == source }) else { return nil }
        return "forked from \(from.title)"
    }
}
