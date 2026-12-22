import Foundation

/// What Claude asks with `AskUserQuestion`. It is read here and answered in the terminal: a hook can allow or refuse the
/// call, but not pick an option.
struct ClaudeQuestion: Equatable, Sendable {
    struct Option: Equatable, Sendable {
        let label: String
        let detail: String?
    }

    let text: String
    let options: [Option]

    /// Empty when `toolName` asks nothing.
    static func all(toolName: String, input: JSONValue?) -> [ClaudeQuestion] {
        guard toolName == "AskUserQuestion", case .array(let questions)? = input?["questions"] else { return [] }
        return questions.compactMap { q in
            guard let text = q["question"]?.stringValue, !text.isEmpty else { return nil }
            var options: [Option] = []
            if case .array(let all)? = q["options"] {
                options = all.compactMap { o in
                    (o["label"]?.stringValue ?? o.stringValue).map { Option(label: $0, detail: o["description"]?.stringValue) }
                }
            }
            return ClaudeQuestion(text: text, options: options)
        }
    }
}
