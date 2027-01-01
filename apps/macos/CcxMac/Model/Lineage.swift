import Foundation

/// What a thread has started and what runs under it: its own agents, its workflows with their phases, and the threads below
/// it. What works now comes first, the rest is `previous`. Laid out after T3 Code's list of that name.
struct Lineage: Equatable {
    struct Phase: Equatable, Identifiable {
        var title: String
        var agents: [Agent]
        var id: String { title }
        var ended: Int { agents.count { !$0.isLive } }
        var isLive: Bool { ended < agents.count }

        static func == (a: Phase, b: Phase) -> Bool { a.title == b.title && Lineage.same(a.agents, b.agents) }
    }

    struct Workflow: Equatable {
        var id: String
        var name: String
        /// In the order they began. Agents outside any phase come under "Agents".
        var phases: [Phase]
        var agents: [Agent] { phases.flatMap(\.agents) }
        var isLive: Bool { phases.contains(where: \.isLive) }
        var startedAt: Int { agents.map(\.startedAt).min() ?? 0 }
        var endedAt: Int? { isLive ? nil : agents.compactMap(\.endedAt).max() }
        var failed: Int { agents.count { $0.status == .failed } }
    }

    enum Item: Equatable, Identifiable {
        case agent(Agent)
        case workflow(Workflow)
        case thread(CcxThread)

        var id: String {
            switch self {
            case .agent(let a): a.id
            case .workflow(let w): "workflow:\(w.id)"
            case .thread(let t): t.id
            }
        }

        var isLive: Bool {
            switch self {
            case .agent(let a): a.isLive
            case .workflow(let w): w.isLive
            case .thread(let t): t.status == .working || t.status == .needsInput
            }
        }

        var startedAt: Int {
            switch self {
            case .agent(let a): a.startedAt
            case .workflow(let w): w.startedAt
            case .thread(let t): t.createdAt
            }
        }

        static func == (a: Item, b: Item) -> Bool {
            switch (a, b) {
            case (.agent(let x), .agent(let y)): Lineage.same([x], [y])
            case (.workflow(let x), .workflow(let y)): x == y
            case (.thread(let x), .thread(let y)):
                x.id == y.id && x.status == y.status && x.title == y.title && x.updatedAt == y.updatedAt && x.statusNote == y.statusNote
            default: false
            }
        }
    }

    /// Newest first, both.
    var live: [Item] = []
    var previous: [Item] = []

    var isEmpty: Bool { live.isEmpty && previous.isEmpty }
    /// Each agent of a workflow counts.
    var running: Int {
        live.reduce(0) { n, item in
            if case .workflow(let w) = item { n + w.agents.count(where: \.isLive) } else { n + 1 }
        }
    }
    var previousFailed: Int {
        previous.reduce(0) { n, item in
            switch item {
            case .agent(let a): n + (a.status == .failed ? 1 : 0)
            case .workflow(let w): n + w.failed
            case .thread(let t): n + (t.status == .failed ? 1 : 0)
            }
        }
    }

    init(threadId: String, agents: [Agent], threads: [CcxThread]) {
        var items: [Item] = []
        var runs: [String: [Agent]] = [:]
        for agent in agents {
            if let run = agent.workflow?.id { runs[run, default: []].append(agent) } else { items.append(.agent(agent)) }
        }
        for (run, members) in runs { items.append(.workflow(Self.workflow(run, members))) }
        items += threads.filter { $0.id != threadId && $0.parentThreadID == threadId }.map(Item.thread)
        items.sort { ($0.startedAt, $0.id) > ($1.startedAt, $1.id) }
        live = items.filter(\.isLive)
        previous = items.filter { !$0.isLive }
    }

    private static func workflow(_ id: String, _ members: [Agent]) -> Workflow {
        let sorted = members.sorted { ($0.startedAt, $0.id) < ($1.startedAt, $1.id) }
        var phases: [Phase] = []
        for agent in sorted {
            let title = agent.workflow?.phase ?? "Agents"
            if let i = phases.firstIndex(where: { $0.title == title }) { phases[i].agents.append(agent) } else {
                phases.append(Phase(title: title, agents: [agent]))
            }
        }
        return Workflow(id: id, name: sorted.compactMap { $0.workflow?.name }.first ?? "Workflow", phases: phases)
    }

    private static func same(_ a: [Agent], _ b: [Agent]) -> Bool {
        a.count == b.count && zip(a, b).allSatisfy {
            $0.id == $1.id && $0.status == $1.status && $0.doing == $1.doing && $0.label == $1.label && $0.endedAt == $1.endedAt
        }
    }
}
