import Foundation

/// The fixed group palette (docs/api-changes-2026-12.md §10 `ThreadGroupColor`); each client picks its own shade.
enum GroupColor: String, CaseIterable, Sendable, Codable, Hashable {
    case violet, pink, teal, blue, orange, green, yellow, gray

    var label: String { rawValue.capitalized }
}

/// A project's thread group (`ThreadGroup`), decoded leniently: an unknown colour from a newer daemon shows as gray
/// instead of failing the whole snapshot. Value type of the app's own, so it can be `Equatable` / `Sendable`.
struct GroupInfo: Identifiable, Equatable, Hashable, Sendable, Decodable {
    var id: String
    var projectId: String
    var name: String
    var color: GroupColor
    var order: Int
    var collapsed: Bool
    var createdAt: Int

    init(id: String, projectId: String, name: String, color: GroupColor = .violet, order: Int = 0,
         collapsed: Bool = false, createdAt: Int = 0) {
        self.id = id
        self.projectId = projectId
        self.name = name
        self.color = color
        self.order = order
        self.collapsed = collapsed
        self.createdAt = createdAt
    }

    init(_ g: ThreadGroup) {
        self.init(id: g.id, projectId: g.projectID, name: g.name, color: GroupColor(rawValue: g.color.rawValue) ?? .gray,
                  order: g.order, collapsed: g.collapsed, createdAt: g.createdAt)
    }

    enum CodingKeys: String, CodingKey { case id, projectId, name, color, order, collapsed, createdAt }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        projectId = try c.decode(String.self, forKey: .projectId)
        name = try c.decode(String.self, forKey: .name)
        color = (try? c.decode(String.self, forKey: .color)).flatMap(GroupColor.init(rawValue:)) ?? .gray
        order = (try? c.decode(Int.self, forKey: .order)) ?? 0
        collapsed = (try? c.decode(Bool.self, forKey: .collapsed)) ?? false
        createdAt = (try? c.decode(Int.self, forKey: .createdAt)) ?? 0
    }

    /// Groups from a raw snapshot / list (`[{…}]`), skipping malformed entries.
    static func list(_ raw: Any?) -> [GroupInfo] {
        guard let array = raw as? [Any] else { return [] }
        return array.compactMap { item in
            guard let d = try? JSONSerialization.data(withJSONObject: item) else { return nil }
            return try? JSONDecoder().decode(GroupInfo.self, from: d)
        }
    }
}

/// `PATCH /v1/groups/:id` body (`UpdateGroupRequest`). Absent keys are unchanged.
struct GroupPatch: Encodable, Equatable, Sendable {
    var name: String?
    var color: GroupColor?
    var order: Int?
    var collapsed: Bool?
}

/// Group rules the app checks before asking the daemon (same as its 400 / 409 answers).
enum GroupRules {
    /// Trimmed single-line name of 1–100 characters, or nil.
    static func cleanName(_ raw: String) -> String? {
        let name = raw.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 100 else { return nil }
        return name
    }

    /// Another group of the project already has this name (ignoring case).
    static func nameTaken(_ name: String, projectId: String, except id: String? = nil, in groups: [GroupInfo]) -> Bool {
        groups.contains { $0.projectId == projectId && $0.id != id && $0.name.caseInsensitiveCompare(name) == .orderedSame }
    }

    /// The daemon's default for a new group: the first palette colour no other group of the project uses.
    static func defaultColor(projectId: String, in groups: [GroupInfo]) -> GroupColor {
        let used = Set(groups.filter { $0.projectId == projectId }.map(\.color))
        return GroupColor.allCases.first { !used.contains($0) } ?? .violet
    }

    /// "Group 2", "Group 3"… a name not yet used in the project.
    static func nextName(projectId: String, in groups: [GroupInfo]) -> String {
        let base = "New Group"
        if !nameTaken(base, projectId: projectId, in: groups) { return base }
        var n = 2
        while nameTaken("\(base) \(n)", projectId: projectId, in: groups) { n += 1 }
        return "\(base) \(n)"
    }

    /// `order` after moving `id` to `index` among the project's groups (what the daemon does on PATCH {order}).
    static func reordered(_ groups: [GroupInfo], moving id: String, to index: Int) -> [GroupInfo] {
        guard let g = groups.first(where: { $0.id == id }) else { return groups }
        var project = groups.filter { $0.projectId == g.projectId }.sorted { $0.order < $1.order }
        project.removeAll { $0.id == id }
        project.insert(g, at: max(0, min(index, project.count)))
        var out = groups.filter { $0.projectId != g.projectId }
        for (i, var p) in project.enumerated() {
            p.order = i
            out.append(p)
        }
        return out
    }
}

/// Forks follow their root (§10): a thread's group is the group of the top of its `parentThreadId` chain.
enum ThreadGroupingRules {
    static func root(of thread: CcxThread, in threads: [CcxThread]) -> CcxThread {
        let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var cur = thread
        var seen: Set<String> = [thread.id]
        while let p = cur.parentThreadID, let parent = byId[p], seen.insert(p).inserted { cur = parent }
        return cur
    }
}

/// Terminals of no project (`Project.home`, shown as "Terminals") and moving terminals in and out of projects: the
/// daemon's rules, checked before asking it.
enum TerminalMoving {
    /// A plain terminal without a worktree of its own and without threads under it.
    static func canMove(_ t: CcxThread, in threads: [CcxThread]) -> Bool {
        t.kind == .terminal && !t.isUnmanaged && t.ownsWorktree != true && !threads.contains { $0.parentThreadID == t.id }
    }
}
