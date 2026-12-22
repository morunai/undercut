import Foundation

/// What the chat view renders: normalized transcript messages (`TranscriptMessage`, SPEC §4.3), with each
/// `tool_use` paired with its `tool_result` so tools collapse into a single row.
enum ChatItem: Identifiable, Sendable {
    case user(TranscriptMessage)
    case assistant(TranscriptMessage)
    case thinking(TranscriptMessage)
    case tool(use: TranscriptMessage, result: TranscriptMessage?)
    /// A `tool_result` whose `tool_use` is not in this transcript (e.g. truncated).
    case orphanResult(TranscriptMessage)
    /// Compaction boundary: "Context compacted" divider (patterns §21).
    case boundary(TranscriptMessage)
    /// system / local command / task notification: one muted line.
    case note(TranscriptMessage)
    /// A run of thinking / tool calls between two pieces of prose, collapsed to one summary line
    /// ("Ran 5 commands, edited 1 file") that expands to the individual rows.
    case activity(id: String, items: [ChatItem])
    /// `SendUserFile`: Claude shared files with the user (rendered as images / file chips, never collapsed).
    case sentFiles(TranscriptMessage)
    /// "22:52 Today" above a user message that starts a new stretch of conversation.
    case timestamp(id: String, date: Date)
    /// Copy / read-aloud under the last assistant message of a turn; `text` is the turn's prose.
    case turnActions(id: String, text: String)

    var id: String {
        switch self {
        case .user(let m), .assistant(let m), .thinking(let m), .orphanResult(let m), .boundary(let m), .note(let m): m.uuid
        case .tool(let use, _): use.uuid
        case .activity(let id, _): "activity-\(id)"
        case .sentFiles(let m): "files-\(m.uuid)"
        case .timestamp(let id, _): "time-\(id)"
        case .turnActions(let id, _): "turn-\(id)"
        }
    }

    /// Task / Agent calls get their own row ("Running agent …"); every other tool folds into activity groups.
    static func isAgentCall(_ name: String?) -> Bool { name == "Task" || name == "Agent" }

    /// A new stretch starts when the previous message is older than this.
    static let timestampGap: TimeInterval = 10 * 60

    /// Thinking and tool rows are folded into `.activity` groups (agent calls stay separate); turn-duration notes
    /// are dropped. Adds a timestamp above user messages that start a new stretch, and turn actions under the
    /// last assistant message before the next user message (or at the end).
    /// `previousDate`: date of the last row before `messages` when grouping a tail (decides its first timestamp).
    static func grouped(from messages: [TranscriptMessage], previousDate: Date? = nil) -> [ChatItem] {
        var out: [ChatItem] = []
        var run: [ChatItem] = []
        var turnText: [String] = []
        var lastAssistant: String?
        var lastDate: Date? = previousDate
        func flush() {
            guard let first = run.first else { return }
            out.append(.activity(id: first.id, items: run))
            run = []
        }
        func closeTurn() {
            if let id = lastAssistant, !turnText.isEmpty {
                // Directly after that assistant message, or after anything that followed it in the same turn.
                out.append(.turnActions(id: id, text: turnText.joined(separator: "\n\n")))
            }
            lastAssistant = nil
            turnText = []
        }
        for item in items(from: messages) {
            switch item {
            case .tool(let use, _) where use.name == "SendUserFile":
                flush()
                out.append(.sentFiles(use))
            case .tool(let use, _) where isAgentCall(use.name):
                flush()
                out.append(item)
            case .thinking, .tool, .orphanResult:
                run.append(item)
            case .note(let m) where m.kind == .system && m.subtype == "turn_duration":
                continue
            case .user(let m):
                flush()
                closeTurn()
                if m.agentID == nil, lastDate.map({ m.date.timeIntervalSince($0) >= timestampGap }) ?? true {
                    out.append(.timestamp(id: m.uuid, date: m.date))
                }
                out.append(item)
            case .assistant(let m):
                flush()
                out.append(item)
                if let text = m.text, !text.isEmpty { turnText.append(text) }
                lastAssistant = m.uuid
            default:
                flush()
                out.append(item)
            }
            if case .note = item {} else if let d = item.date { lastDate = d }
        }
        flush()
        closeTurn()
        return out
    }

    var date: Date? {
        switch self {
        case .user(let m), .assistant(let m), .thinking(let m), .orphanResult(let m), .boundary(let m), .note(let m),
             .sentFiles(let m): m.date
        case .tool(let use, let result): (result ?? use).date
        case .activity(_, let items): items.last?.date
        case .timestamp(_, let date): date
        case .turnActions: nil
        }
    }

    /// Row title of an activity group: the tool's own description for a single call ("Inspected the failing
    /// run"), else counts ("Ran 2 commands, read 1 file").
    static func activityTitle(_ items: [ChatItem]) -> String {
        let tools = items.compactMap { item -> (TranscriptMessage, TranscriptMessage?)? in
            if case .tool(let use, let result) = item { return (use, result) }
            return nil
        }
        if tools.count == 1, let (use, _) = tools.first {
            return ToolSummary.title(toolName: use.name ?? "Tool", input: use.inputValue)
        }
        return activitySummary(items)
    }

    /// "Ran 5 commands, edited 1 file, read 3 files" for an activity group.
    static func activitySummary(_ items: [ChatItem]) -> String {
        var counts: [(String, String, Int)] = []  // (singular, plural, n) in first-seen order
        func bump(_ one: String, _ many: String) {
            if let i = counts.firstIndex(where: { $0.0 == one }) { counts[i].2 += 1 } else { counts.append((one, many, 1)) }
        }
        var thought = false
        for item in items {
            switch item {
            case .thinking: thought = true
            case .tool(let use, _):
                switch use.name ?? "" {
                case "Bash", "BashOutput", "KillShell": bump("ran 1 command", "ran %d commands")
                case "Edit", "MultiEdit", "Write", "NotebookEdit": bump("edited 1 file", "edited %d files")
                case "Read": bump("read 1 file", "read %d files")
                case "Grep", "Glob": bump("searched 1 time", "searched %d times")
                case "Agent", "Task": bump("started 1 subagent", "started %d subagents")
                case "WebFetch", "WebSearch": bump("browsed 1 page", "browsed %d pages")
                default: bump("used 1 tool", "used %d tools")
                }
            case .orphanResult: bump("used 1 tool", "used %d tools")
            default: break
            }
        }
        let parts = counts.map { $0.2 == 1 ? $0.0 : String(format: $0.1, $0.2) }
        let text = parts.isEmpty ? (thought ? "thinking" : "worked") : parts.joined(separator: ", ")
        return text.prefix(1).uppercased() + text.dropFirst()
    }

    /// True while the group's last tool call has no result yet.
    static func activityRunning(_ items: [ChatItem]) -> Bool {
        if case .tool(_, let result) = items.last { return result == nil }
        return false
    }

    static func items(from messages: [TranscriptMessage]) -> [ChatItem] {
        var resultsByToolUse: [String: TranscriptMessage] = [:]
        let toolUseIds = Set(messages.filter { $0.kind == .toolUse }.compactMap(\.toolUseID))
        for m in messages where m.kind == .toolResult {
            if let id = m.toolUseID, toolUseIds.contains(id) { resultsByToolUse[id] = m }
        }

        var out: [ChatItem] = []
        for m in messages {
            switch m.kind {
            case .user: out.append(m.isInterruption ? .note(m) : .user(m))
            case .assistantText, .agentMessage: out.append(.assistant(m))
            case .thinking: out.append(.thinking(m))
            case .toolUse: out.append(.tool(use: m, result: m.toolUseID.flatMap { resultsByToolUse[$0] }))
            case .toolResult:
                if let id = m.toolUseID, toolUseIds.contains(id) { continue }
                out.append(.orphanResult(m))
            case .compactBoundary: out.append(.boundary(m))
            case .system, .localCommand, .taskNotification: out.append(.note(m))
            }
        }
        return out
    }
}

/// `ChatItem.grouped(from:)`, kept up to date one batch at a time: appending messages costs the batch plus the open
/// activity group, not the transcript or the turn. Gives exactly the items a full `grouped(from:)` gives.
///
/// Tool results pair with their call in place (inside an activity group, or an agent row). The few cases a full
/// regroup would answer differently are rebuilt: a result that arrives before its call, a repeated call id, or a
/// new result for a call in an earlier turn (it can move that turn's timestamp). Upserts of a held message restart
/// from the turn before it (state at each user message is checkpointed).
struct ChatGrouper {
    /// `.turnActions` rows under each turn (the Mac copies per reply instead and leaves them out).
    let turnActions: Bool
    /// Final items (activity groups and agent rows may still receive tool results).
    private(set) var committed: [ChatItem] = []
    /// Leading committed items unchanged since `markSynced()`, apart from `patched`.
    private(set) var stablePrefix = 0
    /// Committed items below `stablePrefix` replaced in place since `markSynced()`.
    private(set) var patched: Set<Int> = []
    /// Messages processed by the last `append` / `rebuild` / `replace` (tests, signposts).
    private(set) var lastProcessed = 0

    private var run: [ChatItem] = []
    private var turnText: [String] = []
    private var lastAssistant: String?
    private var lastDate: Date?
    /// Tool call (toolUseID) whose row set `lastDate`: its result moves it.
    private var lastDateToolUse: String?
    /// Committed index of the last user message.
    private var lastUserItem = -1
    /// toolUseID → message index of the call / of the first result held as an orphan row / of a result that
    /// came before its call in the same batch (paired up front).
    private var useAt: [String: Int] = [:]
    private var orphanAt: [String: Int] = [:]
    private var earlyResultAt: [String: Int] = [:]
    private var location: [String: Location] = [:]
    private var duplicated: Set<String> = []
    private var checkpoints: [Checkpoint] = []
    /// Messages processed so far.
    private(set) var count = 0

    init(turnActions: Bool = true) {
        self.turnActions = turnActions
    }

    private enum Location {
        case committed(Int)
        case run(Int)
        case activity(Int, Int)
        /// `SendUserFile` (its row ignores the result; only the date matters).
        case sentFiles(Int)

        var committedIndex: Int? {
            switch self {
            case .committed(let i), .activity(let i, _), .sentFiles(let i): i
            case .run: nil
            }
        }
    }

    /// State right after a user message (nothing open): enough to continue from there.
    private struct Checkpoint {
        var messageIndex: Int
        var committedCount: Int
        var lastDate: Date?
    }

    /// The open activity group and the open turn's actions, after `committed`.
    var tail: [ChatItem] {
        var out: [ChatItem] = []
        if let first = run.first { out.append(.activity(id: first.id, items: run)) }
        if let id = lastAssistant, !turnText.isEmpty { out.append(.turnActions(id: id, text: turnText.joined(separator: "\n\n"))) }
        return out
    }

    var items: [ChatItem] { committed + tail }

    mutating func markSynced() {
        stablePrefix = committed.count
        patched = []
    }

    /// Everything from scratch.
    mutating func rebuild(_ messages: [TranscriptMessage]) {
        self = ChatGrouper(turnActions: turnActions)
        _ = process(messages[...], from: 0)
        lastProcessed = messages.count
    }

    /// `messages` is what was processed so far plus new messages at the end.
    mutating func append(_ messages: [TranscriptMessage]) {
        let start = count
        guard start <= messages.count else { return rebuild(messages) }
        if !process(messages[start...], from: start) { return rebuild(messages) }
        lastProcessed = messages.count - start
    }

    /// `messages[index]` changed in place (an upsert): continue from the last user message before it.
    mutating func replace(at index: Int, in messages: [TranscriptMessage]) {
        guard index < count, duplicated.isEmpty, let cp = checkpoints.last(where: { $0.messageIndex < index }) else {
            return rebuild(messages)
        }
        restore(cp)
        if !process(messages[(cp.messageIndex + 1)...], from: cp.messageIndex + 1) { return rebuild(messages) }
        lastProcessed = messages.count - cp.messageIndex - 1
    }

    private mutating func restore(_ cp: Checkpoint) {
        truncate(to: cp.committedCount)
        run = []
        turnText = []
        lastAssistant = nil
        lastDate = cp.lastDate
        lastDateToolUse = nil
        lastUserItem = cp.committedCount - 1
        let keep = cp.messageIndex
        for (id, i) in useAt where i > keep {
            useAt[id] = nil
            location[id] = nil
        }
        orphanAt = orphanAt.filter { $0.value <= keep }
        earlyResultAt = earlyResultAt.filter { $0.value <= keep }
        checkpoints.removeAll { $0.messageIndex > keep }
        count = keep + 1
    }

    private mutating func truncate(to n: Int) {
        guard n < committed.count else { return }
        committed.removeSubrange(n...)
        stablePrefix = min(stablePrefix, n)
        patched = patched.filter { $0 < n }
    }

    private mutating func commit(_ item: ChatItem) {
        committed.append(item)
    }

    private mutating func patch(_ i: Int, _ item: ChatItem) {
        committed[i] = item
        if i < stablePrefix { patched.insert(i) }
    }

    /// False: a full regroup would differ (the caller rebuilds).
    private mutating func process(_ slice: ArraySlice<TranscriptMessage>, from start: Int) -> Bool {
        // Calls and results of this slice pair with each other up front, like `items(from:)` does.
        var uses: Set<String> = []
        var results: [String: TranscriptMessage] = [:]
        for m in slice {
            guard let id = m.toolUseID else { continue }
            if m.kind == .toolUse { uses.insert(id) }
        }
        var seenUses: Set<String> = []
        for m in slice where m.kind == .toolResult {
            if let id = m.toolUseID, uses.contains(id) { results[id] = m }
        }
        var i = start
        for m in slice {
            defer {
                i += 1
                count = i
            }
            switch m.kind {
            case .toolResult:
                if let id = m.toolUseID, uses.contains(id) {
                    // Paired with its call up front; one that comes before its call is remembered, so continuing
                    // from a checkpoint between the two regroups instead.
                    if !seenUses.contains(id), earlyResultAt[id] == nil { earlyResultAt[id] = i }
                    continue
                }
                if let id = m.toolUseID, location[id] != nil {
                    if !pair(id, m) { return false }
                    continue
                }
                if let id = m.toolUseID, orphanAt[id] == nil { orphanAt[id] = i }
                add(.orphanResult(m), at: i)
            case .toolUse:
                if let id = m.toolUseID {
                    seenUses.insert(id)
                    if orphanAt[id] != nil { return false }
                    if let early = earlyResultAt[id], early < start { return false }
                    if let earlier = useAt[id] {
                        // The same call id twice: fine within one slice (both rows get its result), else regroup.
                        if earlier < start { return false }
                        duplicated.insert(id)
                    }
                    useAt[id] = i
                }
                add(.tool(use: m, result: m.toolUseID.flatMap { results[$0] }), at: i)
            case .user: add(m.isInterruption ? .note(m) : .user(m), at: i)
            case .assistantText, .agentMessage: add(.assistant(m), at: i)
            case .thinking: add(.thinking(m), at: i)
            case .compactBoundary: add(.boundary(m), at: i)
            case .system, .localCommand, .taskNotification: add(.note(m), at: i)
            }
        }
        return true
    }

    /// A result for a call already placed.
    private mutating func pair(_ id: String, _ result: TranscriptMessage) -> Bool {
        guard let loc = location[id], !duplicated.contains(id) else { return false }
        if let ci = loc.committedIndex, ci < lastUserItem {
            // An earlier turn: only a re-delivery of the same result is safe in place.
            guard pairedResult(loc)?.uuid == result.uuid else { return false }
        }
        switch loc {
        case .committed(let i):
            guard case .tool(let use, _) = committed[i] else { return false }
            patch(i, .tool(use: use, result: result))
        case .run(let j):
            guard case .tool(let use, _) = run[j] else { return false }
            run[j] = .tool(use: use, result: result)
        case .activity(let i, let j):
            guard case .activity(let aid, var inner) = committed[i], case .tool(let use, _) = inner[j] else { return false }
            inner[j] = .tool(use: use, result: result)
            patch(i, .activity(id: aid, items: inner))
        case .sentFiles:
            break
        }
        if lastDateToolUse == id { lastDate = result.date }
        return true
    }

    private func pairedResult(_ loc: Location) -> TranscriptMessage? {
        switch loc {
        case .committed(let i):
            if case .tool(_, let r) = committed[i] { return r }
        case .run(let j):
            if case .tool(_, let r) = run[j] { return r }
        case .activity(let i, let j):
            if case .activity(_, let inner) = committed[i], case .tool(_, let r) = inner[j] { return r }
        case .sentFiles:
            return nil
        }
        return nil
    }

    private mutating func flush() {
        guard let first = run.first else { return }
        let at = committed.count
        for (j, item) in run.enumerated() {
            if case .tool(let use, _) = item, let id = use.toolUseID, case .run = location[id] { location[id] = .activity(at, j) }
        }
        commit(.activity(id: first.id, items: run))
        run = []
    }

    private mutating func closeTurn() {
        if let id = lastAssistant, !turnText.isEmpty {
            commit(.turnActions(id: id, text: turnText.joined(separator: "\n\n")))
        }
        lastAssistant = nil
        turnText = []
    }

    /// One item, as `grouped(from:)` places it.
    private mutating func add(_ item: ChatItem, at index: Int) {
        switch item {
        case .tool(let use, _) where use.name == "SendUserFile":
            flush()
            if let id = use.toolUseID { location[id] = .sentFiles(committed.count) }
            commit(.sentFiles(use))
        case .tool(let use, _) where ChatItem.isAgentCall(use.name):
            flush()
            if let id = use.toolUseID { location[id] = .committed(committed.count) }
            commit(item)
        case .thinking, .tool, .orphanResult:
            if case .tool(let use, _) = item, let id = use.toolUseID { location[id] = .run(run.count) }
            run.append(item)
        case .note(let m) where m.kind == .system && m.subtype == "turn_duration":
            return
        case .user(let m):
            flush()
            closeTurn()
            if m.agentID == nil, lastDate.map({ m.date.timeIntervalSince($0) >= ChatItem.timestampGap }) ?? true {
                commit(.timestamp(id: m.uuid, date: m.date))
            }
            commit(item)
            lastUserItem = committed.count - 1
        case .assistant(let m):
            flush()
            commit(item)
            if turnActions, let text = m.text, !text.isEmpty { turnText.append(text) }
            lastAssistant = m.uuid
        default:
            flush()
            commit(item)
        }
        if case .note = item {} else if let d = item.date {
            lastDate = d
            if case .tool(let use, _) = item { lastDateToolUse = use.toolUseID } else { lastDateToolUse = nil }
        }
        if case .user = item {
            checkpoints.append(Checkpoint(messageIndex: index, committedCount: committed.count, lastDate: lastDate))
        }
    }
}

extension TranscriptMessage {
    /// One line for `.note` items.
    /// Claude Code's own line about a stopped turn, written as if the user had said it.
    var isInterruption: Bool { kind == .user && text?.hasPrefix("[Request interrupted by user") == true }

    var noteText: String {
        switch kind {
        case .user where isInterruption: "Stopped"
        case .system where subtype == "turn_duration":
            durationMS.map { "Turn took \(Format.duration(Double($0) / 1000))" } ?? "Turn ended"
        case .system: text ?? subtype ?? "system"
        case .localCommand: [command, output].compactMap { $0 }.joined(separator: " → ")
        case .taskNotification: "\(summary ?? taskID ?? "task") · \(status ?? "")"
        default: text ?? ""
        }
    }
}

extension ChatItem {
    /// Activity rows (tool groups, single tool calls, agents) shown as grey one-line disclosures.
    var isActivityLine: Bool {
        switch self {
        case .activity, .tool, .thinking: return true
        default: return false
        }
    }

    /// Ids of rows that directly follow another activity row: drawn closer to it.
    static func tightRows(_ items: [ChatItem]) -> Set<String> {
        var out = Set<String>()
        for (prev, item) in zip(items, items.dropFirst()) where prev.isActivityLine && item.isActivityLine {
            out.insert(item.id)
        }
        return out
    }
}

/// One-line, human summary of a tool call's input, shared by tool rows and the
/// permission card.
enum ToolSummary {
    static func summary(toolName: String, input: JSONValue?) -> String {
        guard let input else { return "" }
        func s(_ k: String) -> String? { input[k]?.stringValue }
        switch toolName {
        case "Bash":
            return s("command") ?? compact(input)
        case "Read", "Write", "Edit", "MultiEdit", "NotebookEdit":
            return s("file_path").map(shortPath) ?? compact(input)
        case "Grep":
            let pattern = s("pattern").map { "\"\($0)\"" } ?? ""
            let path = s("path").map { " in \(shortPath($0))" } ?? ""
            return pattern + path
        case "Glob":
            return s("pattern") ?? compact(input)
        case "Task", "Agent":
            return s("description") ?? s("subagent_type") ?? compact(input)
        case "WebFetch":
            return s("url") ?? compact(input)
        case "WebSearch":
            return s("query") ?? compact(input)
        default:
            return compact(input)
        }
    }

    /// What a permission card shows: the whole command or path, never shortened, since the user is approving
    /// exactly that. Other tools: their summary.
    static func approvalDetail(toolName: String, input: JSONValue?) -> String? {
        func s(_ k: String) -> String? { input?[k]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } }
        switch toolName {
        case "Bash": return s("command")
        case "Read", "Write", "Edit", "MultiEdit", "NotebookEdit": return s("file_path")
        case "WebFetch": return s("url")
        default: return nil
        }
    }

    /// Row / sheet title of one call: Claude's own `description` when it wrote one, else a short sentence.
    static func title(toolName: String, input: JSONValue?) -> String {
        func s(_ k: String) -> String? { input?[k]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } }
        if let d = s("description"), !ChatItem.isAgentCall(toolName) { return d }
        func file(_ k: String) -> String { s(k).map { ($0 as NSString).lastPathComponent } ?? "a file" }
        switch toolName {
        case "Bash": return "Ran " + firstLine(s("command") ?? "a command")
        case "BashOutput": return "Read shell output"
        case "KillShell": return "Stopped a shell"
        case "Read": return "Read " + file("file_path")
        case "Write": return "Wrote " + file("file_path")
        case "Edit", "MultiEdit": return "Edited " + file("file_path")
        case "NotebookEdit": return "Edited " + file("notebook_path")
        case "Grep": return "Searched for " + (s("pattern").map { "\"\($0)\"" } ?? "text")
        case "Glob": return "Found files " + (s("pattern") ?? "")
        case "WebFetch": return "Fetched " + (s("url").flatMap { URL(string: $0)?.host() } ?? "a page")
        case "WebSearch": return "Searched the web for " + (s("query") ?? "")
        case "TodoWrite": return "Updated the todo list"
        case "Task", "Agent": return s("description") ?? s("subagent_type") ?? "Agent"
        default: return "Used " + toolName
        }
    }

    private static func firstLine(_ text: String) -> String {
        let line = text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text
        return line.count > 80 ? String(line.prefix(80)) + "…" : line
    }

    static func symbol(for toolName: String) -> String {
        switch toolName {
        case "Bash": "apple.terminal"
        case "Read": "doc.text"
        case "Write": "square.and.pencil"
        case "Edit", "MultiEdit", "NotebookEdit": "pencil.line"
        case "Grep", "Glob": "magnifyingglass"
        case "Task", "Agent": "diamond"
        case "WebFetch", "WebSearch": "globe"
        case "TodoWrite": "checklist"
        default: "wrench.and.screwdriver"
        }
    }

    static func shortPath(_ path: String) -> String {
        let parts = path.split(separator: "/")
        guard parts.count > 2 else { return path }
        return "…/" + parts.suffix(2).joined(separator: "/")
    }

    private static func compact(_ v: JSONValue) -> String {
        let flat = v.prettyPrinted
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "  ", with: "")
        return flat.count > 120 ? String(flat.prefix(120)) + "…" : flat
    }
}
