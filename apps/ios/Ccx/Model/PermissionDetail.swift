import Foundation

/// What a pending request is about: a question and a plan are not "Allow <tool>?".
enum PermissionAsk: Equatable {
    case question([ClaudeQuestion])
    case plan
    case tool(String)

    init(_ request: PermissionRequest) {
        let questions = ClaudeQuestion.all(toolName: request.toolName, input: request.input)
        self = !questions.isEmpty ? .question(questions) : request.toolName == "ExitPlanMode" ? .plan : .tool(request.toolName)
    }

    var title: String { title(agent: CodingAgent.name(nil)) }
    func title(agent: String) -> String {
        switch self {
        case .question: "\(agent) has a question"
        case .plan: "Approve this plan?"
        case .tool(let name): "Allow \(name)?"
        }
    }

    var symbol: String {
        switch self {
        case .question: "questionmark.bubble"
        case .plan: "list.bullet.clipboard"
        case .tool: "shield.lefthalf.filled"
        }
    }
}

/// Everything a permission request asks for, and whether the banner's one line says all of it. The daemon's summary is
/// at most 200 characters with the spacing collapsed, and only the name of a tool it does not know.
struct PermissionDetail: Equatable {
    /// The complete command or path; every input of a tool that has neither.
    var full: String
    /// The other inputs that go with a command or path: the change of an edit, how a command is run.
    var rest: String?
    /// What Claude says a command is for.
    var note: String?
    /// The summary leaves something out, so the full text comes before Allow.
    var omitted: Bool

    init(_ request: PermissionRequest) {
        let fields = request.toolInput
        let subject = ToolSummary.approvalDetail(toolName: request.toolName, input: request.input)
        full = subject.map(Self.visible) ?? Self.lines(fields)
        let key = Self.subjectKeys.first { subject != nil && fields[$0]?.value as? String == subject }
        let others = fields.filter { $0.key != key && $0.key != "description" }
        rest = subject == nil || others.isEmpty ? nil : Self.lines(others)
        note = subject == nil ? nil : (fields["description"]?.value as? String).map(Self.visible)
        // Without a command or path, one text input is all there is to say: the summary can hold it.
        let said = subject ?? (fields.count == 1 ? fields.first?.value.value as? String : nil)
        let line = said.map { "\(request.toolName): \($0.trimmingCharacters(in: .whitespacesAndNewlines))" }
        omitted = !full.isEmpty && (request.summary != line || said.map(Self.visible) != said
            || request.toolName == "Bash" && others.contains(where: Self.changesTheRun))
    }

    /// The inputs `ToolSummary.approvalDetail` reads.
    private static let subjectKeys = ["command", "file_path", "url", "plan"]

    /// A command that runs outside the sandbox or in the background is not what its text alone says; a time limit, or a
    /// flag that is off, is.
    private static func changesTheRun(_ key: String, _ value: JSONAny) -> Bool {
        key != "timeout" && value.value as? Bool != false
    }

    /// `name: value` per input. The lines of a longer value are indented, so text in it cannot pass for another input.
    private static func lines(_ fields: [String: JSONAny]) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return fields.sorted { $0.key < $1.key }.map { key, value in
            let text = value.value as? String ?? (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
            // Spelled out first: a carriage return joins the line break after it and would hide it here.
            let shown = visible(text)
            guard shown.contains("\n") else { return "\(visible(key)): \(shown)" }
            return "\(visible(key)):\n" + shown.split(separator: "\n", omittingEmptySubsequences: false).map { "  \($0)" }.joined(separator: "\n")
        }.joined(separator: "\n")
    }

    /// Characters that draw nothing or reorder the text around them (control, bidi, zero-width) are spelled out: a
    /// command must not read differently than it runs. Tabs, line breaks and emoji joiners stay.
    static func visible(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        for c in text.unicodeScalars {
            let hidden = switch c.properties.generalCategory {
            case .control: c != "\n" && c != "\t"
            case .format: c.value != 0x200C && c.value != 0x200D
            case .lineSeparator, .paragraphSeparator: true
            default: false
            }
            if hidden { out.append(contentsOf: String(format: "‹U+%04X›", c.value).unicodeScalars) } else { out.append(c) }
        }
        return String(out)
    }
}
