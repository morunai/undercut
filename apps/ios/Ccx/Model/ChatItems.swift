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
            case .user: out.append(.user(m))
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

extension TranscriptMessage {
    /// One line for `.note` items.
    var noteText: String {
        switch kind {
        case .system where subtype == "turn_duration":
            durationMS.map { "Turn took \(Format.duration(Double($0) / 1000))" } ?? "Turn ended"
        case .system: text ?? subtype ?? "system"
        case .localCommand: [command, output].compactMap { $0 }.joined(separator: " → ")
        case .taskNotification: "\(summary ?? taskID ?? "task") · \(status ?? "")"
        default: text ?? ""
        }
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
