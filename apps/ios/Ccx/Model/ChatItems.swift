import Foundation

/// What the chat view renders: normalized messages, with each `tool_use`
/// paired with its `tool_result` so tools collapse into a single row.
enum ChatItem: Identifiable, Hashable, Sendable {
    case user(ChatMessage)
    case assistant(ChatMessage)
    case thinking(ChatMessage)
    case tool(use: ChatMessage, result: ChatMessage?)
    /// A `tool_result` whose `tool_use` is not in this transcript (e.g. truncated).
    case orphanResult(ChatMessage)

    var id: String {
        switch self {
        case .user(let m), .assistant(let m), .thinking(let m), .orphanResult(let m): m.uuid
        case .tool(let use, _): use.uuid
        }
    }

    static func items(from messages: [ChatMessage]) -> [ChatItem] {
        var resultsByToolUse: [String: ChatMessage] = [:]
        let toolUseIds = Set(messages.filter { $0.kind == .toolUse }.compactMap(\.toolUseId))
        for m in messages where m.kind == .toolResult {
            if let id = m.toolUseId, toolUseIds.contains(id) { resultsByToolUse[id] = m }
        }

        var out: [ChatItem] = []
        for m in messages {
            switch m.kind {
            case .user: out.append(.user(m))
            case .assistantText: out.append(.assistant(m))
            case .thinking: out.append(.thinking(m))
            case .toolUse: out.append(.tool(use: m, result: m.toolUseId.flatMap { resultsByToolUse[$0] }))
            case .toolResult:
                if let id = m.toolUseId, toolUseIds.contains(id) { continue }
                out.append(.orphanResult(m))
            }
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
