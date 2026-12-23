import Foundation

/// A sent prompt as a person reads it: the text, and the photos and files whose paths end it
/// (`Attachments.prompt`, or files dropped on the Mac's composer).
struct SentAttachments: Equatable, Sendable {
    struct File: Identifiable, Equatable, Sendable {
        let path: String
        var id: String { path }
        var name: String { (path as NSString).lastPathComponent }
        var isImage: Bool {
            ["png", "jpg", "jpeg", "gif", "webp", "heic"].contains((path as NSString).pathExtension.lowercased())
        }
        var symbol: String { isImage ? "photo" : MacFile.isVideo(name) ? "play.rectangle" : "doc" }
    }

    var text: String
    var files: [File] = []

    init(_ prompt: String) {
        var rest = prompt[...]
        while true {
            let end = rest.lastIndex { !$0.isWhitespace }.map(rest.index(after:)) ?? rest.startIndex
            let start = rest[..<end].lastIndex(where: \.isNewline).map(rest.index(after:)) ?? rest.startIndex
            let line = rest[start..<end]
            // Only uploads: a path the user wrote is part of what they said.
            guard line.contains(Self.uploads), let paths = Self.words(line),
                  paths.allSatisfy({ $0.hasPrefix("/") && $0.contains(Self.uploads) }) else { break }
            files.insert(contentsOf: paths.map(File.init), at: 0)
            rest = rest[..<start]
        }
        text = files.isEmpty ? prompt : rest.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The other way round: the text, then the paths, shell-quoted, one per line.
    static func prompt(text: String, paths: [String]) -> String {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = paths.map(ShellQuote.path).joined(separator: "\n")
        if files.isEmpty { return text }
        return text.isEmpty ? files : text + "\n\n" + files
    }

    /// Claude Code writes "[Image #1]" where it took a pasted path's picture in.
    static func withoutImageMarks(_ text: String) -> String {
        text.replacing(/\[Image #\d+\]/, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static let uploads = "/.ccx/uploads/"

    /// The words of a line quoted with `ShellQuote.path`; nil when a quote stays open.
    private static func words(_ line: Substring) -> [String]? {
        var out: [String] = [], word = "", quoted = false, escaped = false
        for c in line {
            if escaped {
                word.append(c)
                escaped = false
            } else if c == "'" {
                quoted.toggle()
            } else if quoted {
                word.append(c)
            } else if c == "\\" {
                escaped = true
            } else if c == " " {
                if !word.isEmpty { out.append(word) }
                word = ""
            } else {
                word.append(c)
            }
        }
        if !word.isEmpty { out.append(word) }
        return quoted || escaped ? nil : out
    }
}
