import Foundation

/// A tool's output as a sheet shows it: without terminal colours, and a long one only in part at first.
struct ToolOutput: Equatable, Sendable {
    let text: String
    /// The part to start with; nil when all of it is short enough.
    let excerpt: String?
    let lineCount: Int

    static let shortLines = 60
    static let excerptLines = 40

    /// `fromEnd`: the end matters most (a command's result), else the start (a file).
    init(_ raw: String, fromEnd: Bool) {
        text = Self.withoutEscapes(raw)
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        while lines.last?.allSatisfy(\.isWhitespace) == true { lines.removeLast() }
        lineCount = lines.count
        excerpt = lines.count > Self.shortLines
            ? (fromEnd ? lines.suffix(Self.excerptLines) : lines.prefix(Self.excerptLines)).joined(separator: "\n") : nil
    }

    /// All of it in pieces, so a long text is laid out as it scrolls into view.
    var pieces: [String] {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        return stride(from: 0, to: lines.count, by: 100).map { lines[$0..<min($0 + 100, lines.count)].joined(separator: "\n") }
    }

    /// Without the escape sequences programs colour their output with.
    static func withoutEscapes(_ text: String) -> String {
        guard text.contains("\u{1B}") else { return text }
        return text.replacing(/\x1B\[[0-?]*[ -\/]*[@-~]/, with: "")
    }
}
