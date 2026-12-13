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

    var id: String {
        switch self {
        case .user(let m), .assistant(let m), .thinking(let m), .orphanResult(let m), .boundary(let m), .note(let m): m.uuid
        case .tool(let use, _): use.uuid
        }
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
