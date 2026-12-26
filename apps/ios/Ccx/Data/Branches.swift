import Foundation

/// Which branch a new worktree thread starts on ("New worktree…" sheet).
enum BranchChoice: Equatable, Hashable, Sendable {
    /// A new branch `name`, created from `baseRef`; `fetch`: fetch the remote first ("Fetch latest first").
    case new(name: String, baseRef: String, fetch: Bool)
    /// Check out a branch that exists already (`useExistingBranch: true`): a local name or `origin/x`.
    case existing(String)
    /// Open the thread in a folder that already has the branch (a worktree made outside ccx): `worktreePath`.
    case folder(String)
}

typealias BranchList = ListBranchesResponse

extension BranchInfo: Identifiable, Equatable, Hashable {
    public var id: String { name }

    public static func == (a: BranchInfo, b: BranchInfo) -> Bool {
        a.name == b.name && a.checkedOutAt == b.checkedOutAt && a.commit == b.commit && a.isRemote == b.isRemote
    }

    public func hash(into hasher: inout Hasher) { hasher.combine(name) }

    /// Checked out in some folder (the project folder or another worktree): git refuses a second checkout. A remote
    /// branch whose local branch exists is picked through that local one instead.
    var isUnavailable: Bool { (checkedOutAt != nil && external != true) || hasLocal == true }

    /// Checked out in a worktree ccx didn't make: the thread can open in that folder instead.
    var externalFolder: String? { external == true ? checkedOutAt : nil }

    /// `origin/feat-x` → `feat-x` (what checking it out creates).
    var shortName: String { localName ?? name }

    init(name: String, checkedOutAt: String? = nil, isRemote: Bool = false, lastCommitAt: Int? = nil,
         subject: String? = nil, hasLocal: Bool? = nil, external: Bool? = nil) {
        let remote = isRemote ? name.split(separator: "/").first.map(String.init) : nil
        self.init(checkedOutAt: checkedOutAt, commit: String(repeating: "0", count: 40), external: external, hasLocal: hasLocal,
                  isRemote: isRemote, lastCommitAt: lastCommitAt,
                  localName: isRemote ? name.split(separator: "/").dropFirst().joined(separator: "/") : nil,
                  name: name, remote: remote, subject: subject, threadID: nil, upstream: nil)
    }
}

extension ListBranchesResponse {
    /// Local branches first (most recent commit first), then remote ones; filtered by `query` (case-insensitive).
    func ordered(matching query: String = "") -> [BranchInfo] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return branches
            .filter { q.isEmpty || $0.name.lowercased().contains(q) }
            .sorted { a, b in
                if a.isRemote != b.isRemote { return !a.isRemote }
                if (a.lastCommitAt ?? 0) != (b.lastCommitAt ?? 0) { return (a.lastCommitAt ?? 0) > (b.lastCommitAt ?? 0) }
                return a.name.localizedStandardCompare(b.name) == .orderedAscending
            }
    }

    /// Whether `name` names an existing branch (local, or a remote one by either name).
    func contains(_ name: String) -> Bool {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return branches.contains { $0.name == n || $0.shortName == n }
    }

    /// "Create from" default: the daemon's default branch, else main / master / develop / HEAD.
    var suggestedBase: String? {
        let names = Set(branches.map(\.name))
        if let d = defaultBranch { return d }
        return ["main", "master", "develop"].first(where: names.contains) ?? currentHead ?? branches.first?.name
    }

    /// Chips over the "Create from" list: the default branch, main, develop, the project folder's HEAD.
    var baseChips: [String] {
        let names = Set(branches.map(\.name))
        var out: [String] = []
        for n in [defaultBranch, "main", "develop", currentHead].compactMap({ $0 }) where names.contains(n) && !out.contains(n) {
            out.append(n)
        }
        return out
    }

    /// Everything seen so far plus a fresh answer (a filtered `?q=` answer must not hide what the local filter shows).
    func merging(_ fresh: ListBranchesResponse) -> ListBranchesResponse {
        var byName = Dictionary(branches.map { ($0.name, $0) }, uniquingKeysWith: { a, _ in a })
        for b in fresh.branches { byName[b.name] = b }
        return ListBranchesResponse(branches: Array(byName.values), currentHead: fresh.currentHead ?? currentHead,
                                    defaultBranch: fresh.defaultBranch ?? defaultBranch, projectID: projectID,
                                    suggested: fresh.suggested ?? suggested, truncated: fresh.truncated)
    }
}

extension CreateThreadRequest {
    /// `POST /v1/threads` for the "+" choices and the worktree sheet.
    static func make(projectId: String, kind: NewThreadKind, worktree: Bool, branch choice: BranchChoice?,
                     groupId: String? = nil, agent: String? = nil) -> CreateThreadRequest {
        var branch: String?
        var baseRef: String?
        var fetch: Bool?
        var existing: Bool?
        var folder: String?
        switch choice {
        case .new(let name, let base, let fetchFirst)?:
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            branch = trimmed.isEmpty ? nil : trimmed
            baseRef = base
            fetch = fetchFirst ? true : nil
        case .existing(let name)?:
            branch = name
            existing = true
        case .folder(let path)?:
            folder = path
        case nil:
            break
        }
        let ownWorktree = folder == nil && (worktree || choice != nil)
        // Through JSON: the generated memberwise initializer grows with every new optional field.
        var o: [String: JSONValue] = ["projectId": .string(projectId), "kind": .string(kind.rawValue)]
        if let baseRef { o["baseRef"] = .string(baseRef) }
        if let branch { o["branch"] = .string(branch) }
        if let fetch { o["fetch"] = .bool(fetch) }
        if let existing { o["useExistingBranch"] = .bool(existing) }
        if ownWorktree { o["worktree"] = .bool(true) }
        if let folder { o["worktreePath"] = .string(folder) }
        if let groupId { o["groupId"] = .string(groupId) }
        // Only for another agent: older daemons refuse the key.
        if let agent, agent != CodingAgent.claude, kind != .terminal { o["agent"] = .string(agent) }
        return try! JSONDecoder().decode(CreateThreadRequest.self, from: JSONEncoder().encode(JSONValue.object(o)))
    }
}

enum BranchNames {
    /// Why git would refuse this as a new branch name, or nil (a subset of `git check-ref-format --branch`; the
    /// daemon checks for real).
    static func problem(_ name: String, existing: Set<String>) -> String? {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if n.isEmpty { return "Give the branch a name." }
        if existing.contains(n) { return "\(n) exists already: pick it in the list." }
        let bad = [" ", "~", "^", ":", "?", "*", "[", "\\", "..", "@{", "//"]
        if bad.contains(where: n.contains) || n.hasPrefix("/") || n.hasSuffix("/") || n.hasSuffix(".")
            || n.hasSuffix(".lock") || n.hasPrefix("-") {
            return "Branch names can't contain spaces or ~ ^ : ? * [ \\, or start with - or /."
        }
        return nil
    }
}
