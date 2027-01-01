import Foundation
import Observation

/// The daemon state as views read it: the reducer's `DaemonState`, observed in parts. As one observed value every event
/// of every thread re-rendered every view that read anything of it. Here a read registers for the part it reads
/// (`threads`), or for one thread's or project's share of it (`thread(id)`, `activity(id)`), and an event only reports the
/// parts it changed.
///
/// Transcripts are not in here: the stores keep them in a `TranscriptFeed` per chat.
@MainActor
final class ObservedState {
    /// The plain value, unobserved (reducers, code outside views).
    private(set) var current = DaemonState()

    enum Part: CaseIterable, Sendable {
        case projects, threads, sessions, agents, statuslines, limits, activities, permissions, lanes, laneConflicts, recovery,
             terminals, groups, pullRequests, waits, availableAgents
    }

    /// `scope`: a thread or project id, nil for the whole part.
    private struct Key: Hashable {
        var part: Part
        var scope: String?
    }

    @MainActor
    @Observable
    final class Signal {
        fileprivate(set) var changes = 0
        func bump() { changes &+= 1 }
    }

    /// Only for what somebody read.
    @ObservationIgnored private var signals: [Key: Signal] = [:]
    private var limits = AccountLimits.Figures()
    /// Live agents by thread, from `current.agents` (nil: agents changed since). A list asks once per row, and the agents of
    /// every past turn stay in the state.
    private var liveAgents: [String: [Agent]]?

    private func read(_ part: Part, _ scope: String? = nil) {
        let key = Key(part: part, scope: scope)
        if let signal = signals[key] {
            _ = signal.changes
        } else {
            let signal = Signal()
            signals[key] = signal
            _ = signal.changes
        }
    }

    private func changed(_ part: Part, _ scopes: String?...) {
        signals[Key(part: part, scope: nil)]?.changes &+= 1
        for case let scope? in scopes { signals[Key(part: part, scope: scope)]?.changes &+= 1 }
    }

    /// Looked up again (`GET /v1/agents`), without a snapshot.
    func set(availableAgents: [AgentInfo]) {
        current.availableAgents = availableAgents
        changed(.availableAgents)
    }

    private func figures() -> AccountLimits.Figures {
        AccountLimits.Figures(current.statuslines.values, thread: current.thread)
    }

    private func everythingChanged() {
        liveAgents = nil
        limits = figures()
        for signal in signals.values { signal.changes &+= 1 }
    }

    // MARK: Changes

    func load(_ snapshot: StateSnapshot) {
        current.load(snapshot)
        everythingChanged()
    }

    func apply(_ event: DaemonEvent, now: Date = .now) {
        switch event {
        case .transcriptAppended, .transcriptPartial, .transcriptGap, .deviceRevoked, .jobUpdated:
            return
        case .snapshot, .projectRemoved, .threadRemoved:
            current.apply(event, now: now)
            everythingChanged()
            if case .threadRemoved(let id) = event {
                for part in Part.allCases { signals[Key(part: part, scope: id)] = nil }
            }
            return
        case .terminalRemoved(let id):
            let thread = current.terminals.first { $0.id == id }?.threadID
            current.apply(event, now: now)
            changed(.terminals, thread)
            return
        default:
            current.apply(event, now: now)
        }
        switch event {
        case .projectUpserted: changed(.projects)
        case .threadUpserted(let t): changed(.threads, t.id, t.projectID)
        case .threadStatus(let id, _): changed(.threads, id, current.thread(id)?.projectID)
        case .threadActivity(let id, _): changed(.activities, id)
        case .threadPullRequests(let id, _): changed(.pullRequests, id)
        case .threadWaits(let id, _, _): changed(.waits, id)
        case .sessionUpserted: changed(.sessions)
        case .agentUpserted(let a):
            liveAgents = nil
            changed(.agents, a.threadID)
        case .statusline(let s):
            changed(.statuslines, s.threadID)
            let next = figures()
            if next != limits {
                limits = next
                changed(.limits)
            }
        case .permission(let p): changed(.permissions, p.threadID)
        case .laneUpserted: changed(.lanes)
        case .laneRemoved, .laneConflict:
            changed(.lanes)
            changed(.laneConflicts)
        case .recovery: changed(.recovery)
        case .terminalUpserted(let t): changed(.terminals, t.threadID)
        case .groupUpserted, .groupRemoved: changed(.groups)
        default: break
        }
    }

    // MARK: Whole parts

    var projects: [Project] { read(.projects); return current.projects }
    var threads: [CcxThread] { read(.threads); return current.threads }
    var agents: [Agent] { read(.agents); return current.agents }
    var statuslines: [String: Statusline] { read(.statuslines); return current.statuslines }
    var activities: [String: ThreadActivity] { read(.activities); return current.activities }
    var permissions: [PermissionRequest] { read(.permissions); return current.permissions }
    var lanes: [Lane] { read(.lanes); return current.lanes }
    var laneConflicts: [String: [String]] { read(.laneConflicts); return current.laneConflicts }
    var recovery: RecoveryInfo? { read(.recovery); return current.recovery }
    var terminals: [AuxTerminal] { read(.terminals); return current.terminals }
    var groups: [ThreadGroup] { read(.groups); return current.groups }
    var availableAgents: [AgentInfo] { read(.availableAgents); return current.availableAgents }

    // MARK: One thread, one project

    func thread(_ id: String) -> CcxThread? { read(.threads, id); return current.thread(id) }
    func threads(inProject projectId: String) -> [CcxThread] { read(.threads, projectId); return current.threads(inProject: projectId) }
    func session(_ id: String) -> Session? { read(.sessions); return current.sessions.first { $0.id == id } }
    func project(_ id: String) -> Project? { read(.projects); return current.project(id) }
    func groups(inProject projectId: String) -> [ThreadGroup] { read(.groups); return current.groups(inProject: projectId) }
    func group(_ id: String) -> ThreadGroup? { read(.groups); return current.group(id) }
    func terminals(forThread threadId: String) -> [AuxTerminal] { read(.terminals, threadId); return current.terminals(forThread: threadId) }
    func agents(forThread threadId: String) -> [Agent] { read(.agents, threadId); return current.agents(forThread: threadId) }
    func agent(_ id: String, forThread threadId: String) -> Agent? { read(.agents, threadId); return current.agents.first { $0.id == id } }
    func pendingPermission(forThread threadId: String) -> PermissionRequest? {
        read(.permissions, threadId)
        return current.pendingPermission(forThread: threadId)
    }
    func activity(_ threadId: String) -> ThreadActivity? { read(.activities, threadId); return current.activities[threadId] }
    /// Pull requests of a thread's branches, the most relevant first.
    func pullRequests(_ threadId: String) -> [PullRequest] { read(.pullRequests, threadId); return current.pullRequests[threadId] ?? [] }
    /// A report for it is ready and waits for what the user is typing there.
    func holdsReport(_ threadId: String) -> Bool { read(.waits, threadId); return current.heldReports.contains(threadId) }
    /// The threads whose reports a thread waits for, the first asked first.
    func waits(_ threadId: String) -> [AskedThread] { read(.waits, threadId); return current.waits[threadId] ?? [] }
    func statusline(_ threadId: String) -> Statusline? { read(.statuslines, threadId); return current.statuslines[threadId] }
    /// The icon worked out for a thread; it changes only with the thread itself.
    func icon(_ threadId: String) -> WorkIcon? { read(.threads, threadId); return current.icons[threadId] }

    func lanes(forThread threadId: String) -> [Lane] {
        read(.lanes)
        read(.threads, threadId)
        return current.lanes(forThread: threadId)
    }

    /// `ThreadNesting.forkedFromHint` from the two threads it names, not from all of them.
    func forkedFromHint(_ t: CcxThread) -> String? {
        ThreadNesting.forkedFromHint(t, in: [t.parentThreadID, t.forkedFromThreadID].compactMap { $0.flatMap(thread) })
    }

    /// Agents of a thread that run now, oldest first.
    func liveAgents(forThread threadId: String) -> [Agent] {
        read(.agents, threadId)
        if let liveAgents { return liveAgents[threadId] ?? [] }
        let live = Dictionary(grouping: current.agents.filter(\.isLive).sorted { $0.startedAt < $1.startedAt }, by: \.threadID)
        liveAgents = live
        return live[threadId] ?? []
    }

    /// The account's rate limits, from the statuslines of all threads. Registers for a changed figure, not for every sample
    /// (statuslines repeat the same figures all the time).
    ///
    /// Claude's; those of another agent are `agentLimits`.
    func accountLimits(now: Date) -> (fiveHour: LimitWindow?, sevenDay: LimitWindow?) {
        read(.limits)
        let lines = current.statuslines.values
        return (AccountLimits.fiveHour(lines, now: now), AccountLimits.sevenDay(lines, now: now))
    }

    /// The limits of the other agents' accounts, as far as their threads report them.
    func agentLimits(now: Date) -> [AgentLimits] {
        read(.limits)
        return AgentLimits.all(current.statuslines.values, thread: current.thread, now: now)
    }
}

extension AccountLimits {
    /// What the limits show, without the age of the samples.
    struct Figures: Equatable, Sendable {
        var fiveHour: Double?
        var fiveHourResetsAt: Date?
        var sevenDay: Double?
        var sevenDayResetsAt: Date?
        /// Per agent and length of the window: used, and when it resets.
        var others: [String: [Int: [Double]]] = [:]

        init() {}

        init(_ lines: some Sequence<Statusline>, thread: (String) -> CcxThread? = { _ in nil }) {
            let five = AccountLimits.fiveHour(lines, now: .distantPast), seven = AccountLimits.sevenDay(lines, now: .distantPast)
            fiveHour = five?.pct
            fiveHourResetsAt = five?.resetsAt
            sevenDay = seven?.pct
            sevenDayResetsAt = seven?.resetsAt
            for agent in AgentLimits.all(lines, thread: thread, now: .distantPast) {
                others[agent.agent] = Dictionary(uniqueKeysWithValues: agent.windows.map {
                    ($0.minutes, [$0.limit.pct, $0.limit.resetsAt?.timeIntervalSince1970 ?? 0])
                })
            }
        }
    }
}
