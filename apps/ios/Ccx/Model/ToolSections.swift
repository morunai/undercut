import Foundation

/// What the details of a step show for each kind of call.
enum ToolSections {
    enum Body: Equatable {
        case code(String, language: String?)
        /// `fromEnd`: a long one starts with its last lines.
        case output(String, fromEnd: Bool)
        case diff(LineDiff, new: String)
        case placeholder(String)
    }

    struct Section: Identifiable, Equatable {
        let label: String
        let body: Body
        var isError = false
        var footnote: String?
        /// Its text is still to come.
        var isRunning = false
        var id: String { label }

        var copyText: String? {
            switch body {
            case .code(let text, _), .output(let text, _), .diff(_, let text): text
            case .placeholder: nil
            }
        }
    }

    /// `isCut`: the daemon sent only the start of the input. `isOver`: a result that is not here will not come.
    static func sections(name: String, input: JSONValue?, result: TranscriptMessage?, isCut: Bool = false, isOver: Bool = false) -> [Section] {
        func s(_ k: String) -> String? { input?[k]?.stringValue }
        var out: [Section] = []
        switch name {
        case "Bash":
            out.append(Section(label: "Command", body: .code(s("command") ?? "", language: "bash")))
        case "Read", "NotebookEdit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? s("notebook_path") ?? "", language: nil)))
        case "Write":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            out.append(Section(label: "Content", body: .output(s("content") ?? "", fromEnd: false), footnote: isCut ? "Long file, shown in part" : nil))
        case "Edit", "MultiEdit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            if let diff = LineDiff(toolName: name, input: input) {
                out.append(Section(label: "Changes", body: .diff(diff, new: s("new_string") ?? diff.text),
                                   footnote: isCut ? "Long edit, shown in part" : nil))
            }
        case "Grep", "Glob":
            let where_ = s("path").map { " in \($0)" } ?? ""
            out.append(Section(label: "Pattern", body: .code((s("pattern") ?? "") + where_, language: nil)))
        case "WebFetch":
            out.append(Section(label: "URL", body: .code(s("url") ?? "", language: nil)))
        case "WebSearch":
            out.append(Section(label: "Query", body: .code(s("query") ?? "", language: nil)))
        case "Task", "Agent":
            out.append(Section(label: "Prompt", body: .output(s("prompt") ?? s("description") ?? "", fromEnd: false),
                               footnote: isCut ? "Long prompt, shown in part" : nil))
        default:
            if let input { out.append(Section(label: "Input", body: .code(input.prettyPrinted, language: nil))) }
        }
        if let result {
            let text = result.content ?? ""
            out.append(Section(label: result.isError == true ? "Error" : "Output",
                               body: .output(text.isEmpty ? "(no output)" : text, fromEnd: name != "Read"),
                               isError: result.isError == true,
                               footnote: result.truncated == true ? "Long output, shown in part" : nil))
        } else {
            out.append(Section(label: "Output", body: .placeholder(isOver ? "No result" : "Running…"), isRunning: !isOver))
        }
        return out
    }
}
