import Foundation

/// What Claude asks with `AskUserQuestion`.
struct ClaudeQuestion: Equatable, Sendable {
    struct Option: Equatable, Sendable {
        let label: String
        let detail: String?
        /// What choosing it would look like: a sketch or code.
        var preview: String?
    }

    let text: String
    let options: [Option]
    /// More than one option may be chosen.
    var multiple = false

    /// Empty when `toolName` asks nothing.
    static func all(toolName: String, input: JSONValue?) -> [ClaudeQuestion] {
        guard toolName == "AskUserQuestion", case .array(let questions)? = input?["questions"] else { return [] }
        return questions.compactMap { q in
            guard let text = q["question"]?.stringValue, !text.isEmpty else { return nil }
            var options: [Option] = []
            if case .array(let all)? = q["options"] {
                options = all.compactMap { o in
                    (o["label"]?.stringValue ?? o.stringValue).map {
                        Option(label: $0, detail: o["description"]?.stringValue, preview: o["preview"]?.stringValue)
                    }
                }
            }
            return ClaudeQuestion(text: text, options: options, multiple: q["multiSelect"] == .bool(true))
        }
    }
}

/// What a person picked so far, per question: options, and words of their own.
struct QuestionAnswers: Equatable, Sendable {
    private var chosen: [Int: Set<Int>] = [:]
    private var words: [Int: String] = [:]
    /// The question the phone shows; the others are a step away.
    var step = 0

    func isChosen(_ option: Int, of question: Int) -> Bool { chosen[question]?.contains(option) == true }

    /// Of a question that takes one answer, the option takes the place of the last one, and of what was written.
    mutating func choose(_ option: Int, of question: Int, in questions: [ClaudeQuestion]) {
        guard questions.indices.contains(question) else { return }
        if questions[question].multiple {
            chosen[question, default: []].formSymmetricDifference([option])
        } else {
            chosen[question] = [option]
            words[question] = nil
        }
    }

    func words(for question: Int) -> String { words[question] ?? "" }

    mutating func write(_ text: String, for question: Int, in questions: [ClaudeQuestion]) {
        guard questions.indices.contains(question) else { return }
        words[question] = text
        if !questions[question].multiple, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { chosen[question] = nil }
    }

    /// nil until there is one.
    func answer(to question: Int, in questions: [ClaudeQuestion]) -> String? {
        guard questions.indices.contains(question) else { return nil }
        let options = questions[question].options
        var parts = (chosen[question] ?? []).sorted().filter(options.indices.contains).map { options[$0].label }
        let own = words(for: question).trimmingCharacters(in: .whitespacesAndNewlines)
        if !own.isEmpty { parts.append(own) }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// By the text of the question, as the daemon takes them; nil while one is open.
    func all(_ questions: [ClaudeQuestion]) -> [String: String]? {
        var all: [String: String] = [:]
        for n in questions.indices {
            guard let answer = answer(to: n, in: questions) else { return nil }
            all[questions[n].text] = answer
        }
        return all.isEmpty ? nil : all
    }
}
