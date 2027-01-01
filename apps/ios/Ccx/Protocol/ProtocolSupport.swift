// App-side helpers around the generated protocol types (packages/protocol/swift/Protocol.swift, compiled into
// this target from project.yml). The generated file is never edited; everything the app needs on top of it
// (Identifiable, Sendable, dates, JSON values, copy-with) lives here.

import Foundation

/// `Thread` is the generated protocol struct; the alias avoids ambiguity with `Foundation.Thread` in tests.
typealias CcxThread = Thread

// MARK: - Conformances
// (Retroactive conformances must be `@unchecked` outside the declaring file; String-backed enums are
// trivially Sendable.)

// The generated structs are immutable value types (`let` properties). `JSONAny` wraps decoded JSON
// (Bool/Int64/Double/String/[Any]/[String: Any]/JSONNull), which is never mutated after decoding, so the
// `@unchecked` conformances are sound.
extension Project: Identifiable, @unchecked Sendable {}
extension Thread: Identifiable, @unchecked Sendable {}
extension Session: Identifiable, @unchecked Sendable {}
extension RecoveryInfo: @unchecked Sendable {}
extension DirListResponse: @unchecked Sendable {}
extension Agent: Identifiable, @unchecked Sendable {}
extension Statusline: @unchecked Sendable {}
extension PermissionRequest: Identifiable, @unchecked Sendable {}
extension Lane: Identifiable, @unchecked Sendable {}
extension ThreadActivity: @unchecked Sendable {}
extension ThreadActivityState: @unchecked Sendable {}
extension AskedThread: @unchecked Sendable {}
extension PromptWhileWorking: @unchecked Sendable {}
extension PtyServerMessage: @unchecked Sendable {}
extension PtyClientMessage: @unchecked Sendable {}
extension StateSnapshot: @unchecked Sendable {}
extension TranscriptMessage: Identifiable, @unchecked Sendable {
    public var id: String { uuid }
}
extension TranscriptPage: @unchecked Sendable {}
extension PromptResponse: @unchecked Sendable {}
extension ClaudeModel: @unchecked Sendable {}
extension SetModelRequest: @unchecked Sendable {}
extension SetModelResponse: @unchecked Sendable {}
extension PromptDelivery: @unchecked Sendable {}
extension Event: @unchecked Sendable {}
extension PairingPayload: @unchecked Sendable, Equatable {
    public static func == (a: PairingPayload, b: PairingPayload) -> Bool {
        a.code == b.code && a.hosts == b.hosts && a.port == b.port && a.fingerprint == b.fingerprint && a.name == b.name
    }
}
extension PairingClaimResponse: @unchecked Sendable {}
extension PairingClaimStatus: @unchecked Sendable {}

extension DeleteWorktreePlan {
    static func make(action: DeleteWorktreePlanAction, defaultChecked: Bool?, dirtyFiles: Int?, owned: Bool?, path: String,
                     reason: DeleteWorktreePlanReason?, reasonText: String?, sharedWith: [String]?,
                     ignoredFiles: [String]? = nil, ignoredCount: Int? = nil, buildOutput: [String]? = nil,
                     looseCommits: Int? = nil) -> DeleteWorktreePlan {
        DeleteWorktreePlan(action: action, buildOutput: buildOutput, defaultChecked: defaultChecked, dirtyFiles: dirtyFiles,
                           ignoredCount: ignoredCount, ignoredFiles: ignoredFiles, looseCommits: looseCommits, owned: owned,
                           path: path, reason: reason, reasonText: reasonText, sharedWith: sharedWith)
    }

    /// Git-ignored files Git cannot restore (`.env.local`, local data): removing the folder loses them.
    var uniqueIgnored: [String] { ignoredFiles ?? [] }
    var uniqueIgnoredCount: Int { max(ignoredCount ?? 0, uniqueIgnored.count) }

    /// ".env.local", ".env.local and data.db", ".env.local, data.db and 3 more".
    var ignoredSummary: String? {
        let files = uniqueIgnored
        guard !files.isEmpty else { return uniqueIgnoredCount > 0 ? "\(uniqueIgnoredCount) ignored files" : nil }
        let more = uniqueIgnoredCount - min(files.count, 2)
        if files.count == 1 && more <= 0 { return files[0] }
        if files.count >= 2 && more <= 0 { return "\(files[0]) and \(files[1])" }
        return "\(files.prefix(2).joined(separator: ", ")) and \(more) more"
    }
}

extension DeleteBranchPlan {
    /// The generated enum's name follows quicktype's merging (`DeleteBranchPlanAction`, `BranchActionEnum`, …).
    typealias Action = BranchActionEnum
}
extension PairingPollResponse: @unchecked Sendable {}
extension ThreadDeletePreview: @unchecked Sendable {}
extension ProjectDeletePreview: @unchecked Sendable {}
extension DeleteThreadResponse: @unchecked Sendable {}
extension DeleteProjectResponse: @unchecked Sendable {}
extension DeleteThreadRequest: @unchecked Sendable, Equatable {
    public static func == (a: DeleteThreadRequest, b: DeleteThreadRequest) -> Bool {
        a.removeWorktree == b.removeWorktree && a.deleteBranch == b.deleteBranch && a.discardChanges == b.discardChanges
    }
}
extension SizeControlResponse: @unchecked Sendable {}
extension TerminalClient: @unchecked Sendable, Equatable {
    public static func == (a: TerminalClient, b: TerminalClient) -> Bool {
        a.clientID == b.clientID && a.cols == b.cols && a.rows == b.rows && a.role == b.role && a.remote == b.remote
    }
}
extension ListBranchesResponse: @unchecked Sendable, Equatable {
    public static func == (a: ListBranchesResponse, b: ListBranchesResponse) -> Bool {
        a.branches == b.branches && a.currentHead == b.currentHead && a.defaultBranch == b.defaultBranch
    }
}
extension BranchInfo: @unchecked Sendable {}
extension AuxTerminal: Identifiable, @unchecked Sendable, JSONPatchable {}
extension CreateThreadRequest: @unchecked Sendable {}
extension ThreadGroup: Identifiable, @unchecked Sendable, JSONPatchable, Equatable {
    public static func == (a: ThreadGroup, b: ThreadGroup) -> Bool {
        a.id == b.id && a.name == b.name && a.color == b.color && a.order == b.order && a.collapsed == b.collapsed
            && a.projectID == b.projectID
    }
}
extension ThreadGroupColor: @unchecked Sendable, CaseIterable {
    /// The daemon's palette order (its default colour is the first one no other group of the project uses).
    public static let allCases: [ThreadGroupColor] = [.violet, .pink, .teal, .blue, .orange, .green, .yellow, .gray]
}
extension DeleteGroupResponse: @unchecked Sendable {}
extension UpdateGroupRequest: @unchecked Sendable {}
extension CreateGroupRequest: @unchecked Sendable {}
extension GroupResponse: @unchecked Sendable {}
extension EventPayload: @unchecked Sendable {}
extension JSONAny: @unchecked Sendable {}

extension ThreadStatus: @unchecked Sendable, CaseIterable {
    public static let allCases: [ThreadStatus] = [.working, .needsInput, .idle, .exited, .dormant, .done, .failed]
}
extension ThreadKind: @unchecked Sendable {}
extension NewThreadKind: @unchecked Sendable {}
extension OpenElsewhere: @unchecked Sendable {}
extension ProcessIdentity: @unchecked Sendable, Equatable {
    public static func == (a: ProcessIdentity, b: ProcessIdentity) -> Bool {
        a.pid == b.pid && a.started == b.started && a.sessionID == b.sessionID
    }
}

extension OpenElsewhere {
    /// What a take over confirms (`TakeoverRequest.processes`): exactly the processes shown to the user, each with
    /// the session it was writing then (the daemon refuses if a process now writes another one). A process listed
    /// without its session is confirmed for the session shown (`sessionId`). A daemon that predates `processes`
    /// gets the pids (it ignores the body).
    var confirmedProcesses: [ProcessIdentity] {
        guard let processes else { return pids.map { ProcessIdentity(pid: $0, sessionID: sessionID, started: "") } }
        return processes.map { p in
            if let own = p.sessionID, !own.isEmpty { return p }
            return ProcessIdentity(pid: p.pid, sessionID: sessionID, started: p.started)
        }
    }

    /// Why a take over cannot be confirmed (nil: it can): the daemon does not end a process it cannot tell apart
    /// from a reused pid (no start time reported).
    var takeoverBlocker: String? {
        guard let processes, processes.contains(where: { $0.started.isEmpty }) else { return nil }
        return "\(Brand.name) can't identify that claude process for sure, so it won't end it. Quit claude there, then continue here."
    }
}
extension AgentStatus: @unchecked Sendable {}
extension AgentKind: @unchecked Sendable {}
extension PermissionStatus: @unchecked Sendable {}
extension PermissionDecision: @unchecked Sendable {}
extension PermissionDecidedBy: @unchecked Sendable {}
extension TranscriptMessageKind: @unchecked Sendable {}
extension SessionSource: @unchecked Sendable {}
extension EventType: @unchecked Sendable {}
extension ProjectKind: @unchecked Sendable {}
extension PathStatResponse: @unchecked Sendable {}
extension DirEntryKind: @unchecked Sendable {}

// MARK: - Dates (the protocol uses Unix epoch milliseconds)

extension Date {
    init(epochMs: Int) { self.init(timeIntervalSince1970: TimeInterval(epochMs) / 1000) }
    var epochMs: Int { Int((timeIntervalSince1970 * 1000).rounded()) }
}

extension Thread {
    var updatedDate: Date { Date(epochMs: updatedAt) }
    /// Started outside ccx: read-only in the app, no prompts, no permission cards (Q6).
    var isUnmanaged: Bool { unmanaged == true }
    /// Folder claude runs in: `cwd` (daemons since ADR 0003), else the worktree (older daemons).
    var workingDirectory: String? { cwd ?? worktreePath }
    /// Branch, else the folder (workspace threads have no branch, ADR 0003).
    var locationLabel: String {
        if let branch, !branch.isEmpty { return branch }
        return workingDirectory.map(Format.shortPath) ?? ""
    }
}

extension Project {
    var isWorkspace: Bool { kind == .workspace }
    /// No git here: neither a repository nor any inside it.
    var isPlainFolder: Bool { isWorkspace && childRepoCount == 0 }
}

extension Lane {
    /// Last path component of the child repository ("api" for /Users/me/work/api).
    var repoName: String { (repo as NSString).lastPathComponent }
    var isDetached: Bool { branch == "HEAD" }
}

extension Statusline {
    /// Whether any meter has data (API / Bedrock / GLM backends report no limits and maybe no cost or context).
    var hasAnyMeter: Bool {
        model != nil || contextPct != nil || limit5HPct != nil || limit7DPct != nil || costUsd != nil
    }
}

extension Agent {
    var startedDate: Date { Date(epochMs: startedAt) }
    var endedDate: Date? { endedAt.map(Date.init(epochMs:)) }
    /// `starting` or `running`.
    var isLive: Bool { status == .running || status == .starting }
}

extension PermissionRequest {
    var createdDate: Date { Date(epochMs: createdAt) }
    var expiresDate: Date { Date(epochMs: expiresAt) }
    var input: JSONValue { .object(toolInput.mapValues(\.jsonValue)) }
}

extension TranscriptMessage {
    var date: Date { Date(epochMs: ts) }
    var inputValue: JSONValue? { input.map { .object($0.mapValues(\.jsonValue)) } }
}

// MARK: - Copy with changes

/// Generated structs have `let` properties; mocks and the reducer derive changed copies through JSON.
protocol JSONPatchable: Codable {}

extension JSONPatchable {
    /// A copy with the given top-level JSON keys replaced (`nil` removes the key).
    func patched(_ changes: [String: JSONValue?]) -> Self {
        guard case .object(var fields) = (try? JSONValue(encoding: self)) ?? .null else { return self }
        for (key, value) in changes { fields[key] = value }
        return (try? JSONValue.object(fields).decode(Self.self)) ?? self
    }
}

extension Thread: JSONPatchable {
    func with(status: ThreadStatus, at ms: Int) -> Thread {
        patched(["status": .string(status.rawValue), "updatedAt": .number(Double(ms))])
    }
}
extension Agent: JSONPatchable {
    func with(status: AgentStatus, endedAt: Int? = nil) -> Agent {
        patched(["status": .string(status.rawValue), "endedAt": endedAt.map { .number(Double($0)) }])
    }
}
extension Statusline: JSONPatchable {}
extension PermissionRequest: JSONPatchable {}
extension OpenElsewhere: JSONPatchable {}
extension TranscriptMessage: JSONPatchable {}

// MARK: - JSON value

/// Arbitrary JSON (tool inputs, statusline `raw`), as a Sendable value type the views can switch over.
enum JSONValue: Codable, Sendable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n):
            // Keep integers integral on the wire (epoch ms, counts).
            if n.rounded() == n, abs(n) < 9e15 { try c.encode(Int64(n)) } else { try c.encode(n) }
        case .bool(let b): try c.encode(b)
        case .object(let o): try c.encode(o)
        case .array(let a): try c.encode(a)
        case .null: try c.encodeNil()
        }
    }

    init<T: Encodable>(encoding value: T) throws {
        self = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
    }

    subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var stringValue: String? {
        switch self {
        case .string(let s): return s
        case .number(let n): return n.rounded() == n ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }

    /// Pretty-printed JSON for expanded tool rows.
    var prettyPrinted: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self), let s = String(data: data, encoding: .utf8) else { return "" }
        return s
    }

    /// Decode into a concrete type (round-trips through JSON).
    func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONEncoder().encode(self))
    }

    /// As the generated `JSONAny` (for building protocol values such as `PermissionRequest.toolInput`).
    var jsonAny: JSONAny { (try? decode(JSONAny.self)) ?? (try! JSONValue.null.decode(JSONAny.self)) }
}

extension JSONAny {
    var jsonValue: JSONValue { Self.jsonValue(value) }

    /// By the types `JSONAny` decodes to. Encoding and decoding each value again took most of the time of a tool row's title.
    private static func jsonValue(_ value: Any) -> JSONValue {
        switch value {
        case let s as String: .string(s)
        case let b as Bool: .bool(b)
        case let n as Int64: .number(Double(n))
        case let n as Double: .number(n)
        case let a as [Any]: .array(a.map(jsonValue))
        case let o as [String: Any]: .object(o.mapValues(jsonValue))
        default: .null
        }
    }
}

extension Dictionary where Key == String, Value == JSONValue {
    var jsonAny: [String: JSONAny] { mapValues(\.jsonAny) }
}

// MARK: - Builders for generated types whose memberwise initializers keep growing (QA-round delete API). App code,
// the mock and tests build them through these, so a new optional field touches only this file.

extension DeleteThreadRequest {
    static func make(deleteBranch: Bool?, discardChanges: Bool?, removeWorktree: Bool?, branchTip: String? = nil) -> DeleteThreadRequest {
        DeleteThreadRequest(branchTip: branchTip, deleteBranch: deleteBranch, deleteLaneBranches: nil, discardChanges: discardChanges,
                            removeLanes: nil, removeWorktree: removeWorktree)
    }
}

extension DeleteBranchPlan {
    static func make(action: DeleteBranchPlan.Action, aheadBy: Int?, defaultChecked: Bool?, merged: Bool?, name: String,
                     owned: Bool?, reason: DeleteBranchPlanReason?, reasonText: String?, commit: String? = nil) -> DeleteBranchPlan {
        DeleteBranchPlan(action: action, aheadBy: aheadBy, commit: commit, defaultChecked: defaultChecked, merged: merged,
                         name: name, owned: owned, reason: reason, reasonText: reasonText)
    }
}

extension DeleteProcess {
    init(command: String, pid: Int, what: What) { self.init(command: command, foreground: nil, pid: pid, what: what) }
}

extension ThreadDeletePreview {
    static func make(blocked: String?, branch: DeleteBranchPlan?, childrenMovedToTopLevel: [String], closesTab: Bool,
                     conversationKept: Bool, kind: ThreadKind, mainRepoTouched: Bool, newWorktreeOwner: String?,
                     processes: [DeleteProcess], requiresForce: Bool, threadID: String, title: String,
                     worktree: DeleteWorktreePlan?) -> ThreadDeletePreview {
        ThreadDeletePreview(blocked: blocked, branch: branch, childrenMovedToTopLevel: childrenMovedToTopLevel,
                            closesTab: closesTab, conversationKept: conversationKept, kind: kind, lanes: nil,
                            mainRepoTouched: mainRepoTouched, newWorktreeOwner: newWorktreeOwner, processes: processes,
                            requiresForce: requiresForce, terminals: nil, threadID: threadID, title: title, worktree: worktree)
    }
}

extension DeleteThreadResponse {
    static func make(branch: DeleteBranchPlan?, branchDeleted: Bool, keptWorktree: String?, stopped: [DeleteProcess]?,
                     threadID: String, windowKilled: Bool, worktree: DeleteWorktreePlan?, worktreeRemoved: Bool) -> DeleteThreadResponse {
        DeleteThreadResponse(branch: branch, branchDeleted: branchDeleted, keptWorktree: keptWorktree, lanes: nil,
                             stopped: stopped, terminals: nil, threadID: threadID, windowKilled: windowKilled, worktree: worktree,
                             worktreeRemoved: worktreeRemoved)
    }
}

extension StateSnapshot {
    /// The fields the app uses; newer optional fields (worktrees, …) stay absent.
    static func make(activities: [ThreadActivity]?, agents: [Agent], lanes: [Lane]?, permissions: [PermissionRequest],
                     projects: [Project], recovery: RecoveryInfo?, seq: Int, sessions: [Session], statuslines: [Statusline],
                     threads: [Thread], terminals: [AuxTerminal]? = nil, groups: [ThreadGroup]? = nil,
                     pullRequests: [ThreadPullRequests]? = nil, availableAgents: [AgentInfo]? = nil,
                     waits: [ThreadWaits]? = nil) -> StateSnapshot {
        StateSnapshot(activities: activities, agents: agents, availableAgents: availableAgents, groups: groups, lanes: lanes, permissions: permissions,
                      projects: projects, pullRequests: pullRequests, recovery: recovery, seq: seq, sessions: sessions, statuslines: statuslines,
                      terminals: terminals, threads: threads, waits: waits, worktrees: nil)
    }
}

// MARK: - Recovery: running again vs ready to resume (QA P1)

extension RecoveryResumable {
    /// Running again for real: the daemon verified it (`resumed`, not merely `attempted`) and the thread does not
    /// say otherwise now (no claude exit since, a terminal tab still runs its claude). Anything else is "Ready to
    /// resume": never "Already running again" above "Claude ended".
    func isRunningAgain(_ thread: CcxThread?) -> Bool {
        guard resumed, let thread else { return false }
        if thread.lastExit != nil || thread.status == .exited || thread.status == .failed { return false }
        if thread.kind == .terminal && thread.claudeRunning != true { return false }
        return true
    }
}

extension RecoveryInfo {
    /// The resumable conversations split into those running again and those ready to resume.
    func resumeSplit(_ thread: (String) -> CcxThread?) -> (running: [RecoveryResumable], ready: [RecoveryResumable]) {
        var running: [RecoveryResumable] = [], ready: [RecoveryResumable] = []
        for r in resumable {
            if r.isRunningAgain(thread(r.threadID)) { running.append(r) } else { ready.append(r) }
        }
        return (running, ready)
    }
}

// MARK: - Workspace subtitle (QA P2: "1 repo" counted only repos that had a lane)

extension Project {
    static func make(createdAt: Int, id: String, kind: ProjectKind?, name: String, pinned: Bool, repoPath: String,
                     childRepos: [String]? = nil, childRepoCount: Int? = nil, home: Bool? = nil) -> Project {
        Project(childRepoCount: childRepoCount, childRepos: childRepos, createdAt: createdAt, home: home, id: id, kind: kind, name: name,
                pinned: pinned, repoPath: repoPath)
    }

    /// The place of terminals that belong to no project ("Terminals").
    var isHome: Bool { home == true }

    /// "3 repos · 1 lane": the git repositories in the workspace folder (`childRepoCount`, whether or not a lane
    /// exists in them) and its lanes. Older daemons: the repos its lanes span. "workspace" when nothing is known.
    func workspaceSummary(lanes: [Lane]) -> String {
        let own = lanes.filter { $0.projectID == id }
        let repos = childRepoCount ?? childRepos?.count ?? Set(own.map(\.repoName)).count
        var parts: [String] = []
        if repos > 0 { parts.append("\(repos) repo\(repos == 1 ? "" : "s")") }
        if !own.isEmpty { parts.append("\(own.count) lane\(own.count == 1 ? "" : "s")") }
        return parts.isEmpty ? (isPlainFolder ? "no git" : "workspace") : parts.joined(separator: " · ")
    }
}

// MARK: - Asked in the terminal (Thread.pendingInput, §12)

extension Thread {
    /// A question only the terminal can answer (an expired / hook-less dialog): `needs_input` with `pendingInput`
    /// and no answerable permission card. nil otherwise.
    func terminalQuestion(hasPermission: Bool) -> PendingInput? {
        guard status == .needsInput, !hasPermission, let p = pendingInput, p.kind == .terminal else { return nil }
        return p
    }
}

extension PendingInput {
    /// "Claude is asking in the terminal: Bash: pnpm db:migrate --env stg".
    var sentence: String { sentence(agent: CodingAgent.name(nil)) }

    func sentence(agent: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? "\(agent) is asking in the terminal." : "\(agent) is asking in the terminal: \(t)"
    }

    /// The same for an agent that was given a thread and asks before it takes the work.
    func beforeHandoff(to agent: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: ["."])
        return (t.isEmpty ? "" : t + ". ") + "Once it is answered, \(agent) takes over."
    }

    /// Short form for a list row: the first line of `text`, or the tool.
    var rowText: String {
        let first = text.split(separator: "\n", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        return first.isEmpty ? (toolName ?? "a question") : first
    }
}
