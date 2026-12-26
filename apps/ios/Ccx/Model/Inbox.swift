import Foundation

/// A thread that has something for the user: a question, a failure, or a finished turn nobody read yet.
struct InboxItem: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable { case waiting, failed, finished }

    /// The thread.
    var id: String
    var projectId: String
    var project: String
    var title: String
    var kind: Kind
    /// What is asked, or the last line of the reply; empty when the daemon does not say.
    var text: String
    /// Epoch ms: since when it waits, or when it finished.
    var at: Int
    /// The title of the thread it was started from.
    var from: String?
    /// The request an app can answer (`PermissionRequest`); nil: answer it in the thread.
    var permissionId: String?
    /// A question goes when it is answered, not when it is read.
    var canMarkRead: Bool { kind != .waiting }
}

/// A thread Claude works in now.
struct RunningThread: Identifiable, Equatable, Sendable {
    var id: String
    var projectId: String
    var project: String
    var title: String
    /// "Refactoring… Edit Login.tsx"
    var doing: String
    /// Epoch ms, when known.
    var since: Int?
    /// Started by the running thread listed above it: 1 under it, 2 under that one…
    var depth = 0
    /// The title of the thread it was started from, when that one is not listed above it.
    var from: String?
}

/// What waits for the user and what runs, across all projects.
struct Inbox: Equatable, Sendable {
    /// Newest first.
    var items: [InboxItem] = []
    /// Longest running first, each followed by the running threads it started.
    var running: [RunningThread] = []

    /// Longest waiting first: a new request goes below the others, so no button moves under the pointer.
    var needsYou: [InboxItem] { items.filter { $0.kind != .finished }.reversed() }
    var finished: [InboxItem] { items.filter { $0.kind == .finished } }
    var isEmpty: Bool { items.isEmpty && running.isEmpty }

    /// One project's share; nil: all.
    func filtered(project id: String?) -> Inbox {
        guard let id else { return self }
        return Inbox(items: items.filter { $0.projectId == id }, running: running.filter { $0.projectId == id })
    }

    /// The projects in it with how many threads each has here, by name.
    var projects: [(id: String, name: String, count: Int)] {
        var counts: [String: (name: String, count: Int)] = [:]
        for (id, name) in items.map({ ($0.projectId, $0.project) }) + running.map({ ($0.projectId, $0.project) }) {
            counts[id, default: (name, 0)].count += 1
        }
        return counts.map { ($0.key, $0.value.name, $0.value.count) }
            .sorted { ($0.name.lowercased(), $0.id) < ($1.name.lowercased(), $1.id) }
    }

    /// "3 working · 2 waiting · longest 14m"
    func summary(now: Date) -> String {
        let waiting = items.count { $0.kind == .waiting }
        var parts = ["\(running.count) working"]
        if waiting > 0 { parts.append("\(waiting) waiting") }
        if running.count > 1, let first = running.compactMap(\.since).min() {
            parts.append("longest \(AccountLimits.span(now.timeIntervalSince1970 - Double(first) / 1000))")
        }
        return parts.joined(separator: " · ")
    }

    /// `hints`: thread id → what its turn does now, where the app knows it.
    static func build(_ state: DaemonState, hints: [String: String] = [:]) -> Inbox {
        let projects = Dictionary(state.projects.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
        let titles = Dictionary(state.threads.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
        let permissions = Dictionary(state.permissions.filter { $0.status == .pending }.map { ($0.threadID, $0) },
                                     uniquingKeysWith: { $0.createdAt <= $1.createdAt ? $0 : $1 })
        let background = Dictionary(grouping: state.agents.filter(\.keepsThreadWorking), by: \.threadID)
        var inbox = Inbox()
        var running: [(thread: RunningThread, parent: String?)] = []
        for t in state.threads where t.status != .done {
            let project = projects[t.projectID] ?? ""
            let parent = t.spawnedBy ?? t.parentThreadID
            func add(_ kind: InboxItem.Kind, _ text: String, at: Int, permission: String? = nil) {
                inbox.items.append(InboxItem(id: t.id, projectId: t.projectID, project: project, title: t.title, kind: kind, text: text,
                                             at: at, from: parent.flatMap { titles[$0] }, permissionId: permission))
            }
            let activity = state.activities[t.id]
            let agents = t.status == .idle ? (background[t.id] ?? []).sorted { $0.startedAt < $1.startedAt } : []
            if t.status == .needsInput {
                if let p = permissions[t.id] {
                    let summary = ToolSummary.summary(toolName: p.toolName, input: p.input)
                    let detail = summary.isEmpty ? p.summary ?? "" : summary
                    let text = ClaudeQuestion.all(toolName: p.toolName, input: p.input).first?.text
                        ?? (p.toolName == "ExitPlanMode" ? "Plan to approve"
                            : detail.isEmpty || detail == p.toolName ? p.toolName : "\(p.toolName) · \(firstLine(detail))")
                    add(.waiting, text, at: p.createdAt, permission: p.id)
                } else if let q = t.terminalQuestion(hasPermission: false) {
                    add(.waiting, q.rowText, at: q.since)
                } else {
                    add(.waiting, t.awaitingTrust == true ? "Trust this folder?" : "\(t.agentName) is waiting for you", at: t.updatedAt)
                }
            } else if t.isWorking(activity) || !agents.isEmpty {
                var doing = hints[t.id] ?? agents.first?.label ?? ""
                if activity?.state == .working, let verb = activity?.verb, !verb.isEmpty { doing = "\(verb)… \(doing)" }
                let since = activity?.state == .working ? activity?.startedAt : agents.first?.startedAt
                running.append((RunningThread(id: t.id, projectId: t.projectID, project: project, title: t.title,
                                              doing: doing.trimmingCharacters(in: .whitespaces), since: since), parent))
            } else if let unread = t.unread {
                if unread.failed == true {
                    add(.failed, ChatError.notice(unread.text, agent: t.agentName), at: unread.at)
                } else if t.status == .failed || t.status == .exited, unread.text == nil {
                    let code = (t.exitCode ?? t.lastExit?.code).map { " (exit code \($0))" } ?? ""
                    add(.failed, t.status == .failed ? "\(t.agentName) couldn't start\(code)" : "\(t.agentName) stopped by itself\(code)", at: unread.at)
                } else {
                    add(.finished, unread.text ?? "", at: unread.at)
                }
            }
        }
        inbox.items.sort { ($0.at, $0.id) > ($1.at, $1.id) }
        inbox.running = nested(running, titles: titles)
        return inbox
    }

    private static func nested(_ threads: [(thread: RunningThread, parent: String?)], titles: [String: String]) -> [RunningThread] {
        let ids = Set(threads.map(\.thread.id))
        let sorted = threads.sorted { ($0.thread.since ?? .max, $0.thread.id) < ($1.thread.since ?? .max, $1.thread.id) }
        let children = Dictionary(grouping: sorted.filter { $0.parent.map(ids.contains) == true }, by: { $0.parent ?? "" })
        var out: [RunningThread] = []
        var listed: Set<String> = []
        func walk(_ entry: (thread: RunningThread, parent: String?), depth: Int) {
            guard listed.insert(entry.thread.id).inserted else { return }
            var t = entry.thread
            t.depth = depth
            if depth == 0 { t.from = entry.parent.flatMap { titles[$0] } }
            out.append(t)
            for child in children[t.id] ?? [] { walk(child, depth: depth + 1) }
        }
        for entry in sorted where entry.parent.map(ids.contains) != true { walk(entry, depth: 0) }
        // Threads only reachable through a parent cycle.
        for entry in sorted { walk(entry, depth: 0) }
        return out
    }

    private static func firstLine(_ s: String) -> String {
        s.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? s
    }
}

extension CcxThread {
    /// Claude's turn runs: its status says so, or the spinner on its screen does.
    func isWorking(_ activity: ThreadActivity?) -> Bool {
        switch status {
        case .working: true
        case .needsInput, .exited, .failed, .done: false
        case .idle, .dormant: activity?.state == .working
        }
    }
}

extension Agent {
    /// Claude ended its turn, but this background subagent still runs: it picks up again when the agent reports. Not
    /// background shells (a dev server can run for days), nor a foreground agent, which has no id: interrupted or
    /// denied, it can stay open until the session ends.
    var keepsThreadWorking: Bool { kind == .subagent && status == .running && agentID?.isEmpty == false }
}
