import Foundation

/// What the details of a step show for each kind of call.
enum ToolSections {
    enum Body: Hashable {
        case code(String, language: String?)
        case diff(old: String, new: String)
        case placeholder(String)
    }

    struct Section: Identifiable, Hashable {
        let label: String
        let body: Body
        var isError = false
        var id: String { label }

        var copyText: String? {
            switch body {
            case .code(let text, _): text
            case .diff(_, let new): new
            case .placeholder: nil
            }
        }
    }

    static func sections(name: String, input: JSONValue?, result: TranscriptMessage?) -> [Section] {
        func s(_ k: String) -> String? { input?[k]?.stringValue }
        var out: [Section] = []
        switch name {
        case "Bash":
            out.append(Section(label: "Command", body: .code(s("command") ?? "", language: "bash")))
        case "Read", "NotebookEdit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? s("notebook_path") ?? "", language: nil)))
        case "Write":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            out.append(Section(label: "Content", body: .code(s("content") ?? "", language: nil)))
        case "Edit":
            out.append(Section(label: "File", body: .code(s("file_path") ?? "", language: nil)))
            out.append(Section(label: "Changes", body: .diff(old: s("old_string") ?? "", new: s("new_string") ?? "")))
        case "Grep", "Glob":
            let where_ = s("path").map { " in \($0)" } ?? ""
            out.append(Section(label: "Pattern", body: .code((s("pattern") ?? "") + where_, language: nil)))
        case "WebFetch":
            out.append(Section(label: "URL", body: .code(s("url") ?? "", language: nil)))
        case "WebSearch":
            out.append(Section(label: "Query", body: .code(s("query") ?? "", language: nil)))
        default:
            if let input { out.append(Section(label: "Input", body: .code(input.prettyPrinted, language: nil))) }
        }
        if let result {
            let text = result.content ?? ""
            out.append(Section(label: result.isError == true ? "Error" : "Output",
                               body: .code(text.isEmpty ? "(no output)" : text, language: nil),
                               isError: result.isError == true))
        } else {
            out.append(Section(label: "Output", body: .placeholder("Running…")))
        }
        return out
    }
}
