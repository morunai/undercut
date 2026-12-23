import Foundation

/// A Markdown file named by a ⌘-clicked terminal link: `docs/PLAN.md`, `~/notes/todo.md`, `/abs/README.md:12`,
/// `file:///…/x.md`, `docs/my%20plan.md#steps`. Relative paths are tried in each folder given (the terminal's, then its thread's), in order.
enum MarkdownLink {
    static let extensions: Set<String> = ["md", "markdown", "mdown", "mkd"]

    /// The existing Markdown file the link names, or nil (a web URL, another kind of file, nothing there).
    static func file(for link: String, in folders: [String], fileManager: FileManager = .default) -> URL? {
        for form in TerminalPath.addressForms(link) {
            if let file = existing(form, in: folders, fileManager: fileManager) { return file }
        }
        return nil
    }

    private static func existing(_ link: String, in folders: [String], fileManager: FileManager) -> URL? {
        // What ends the sentence behind a path (`read /tmp/PLAN.md.`) is not part of it.
        var path = link.replacingOccurrences(of: #"[.,;:!?…)\]}'"”’]+$"#, with: "", options: .regularExpression)
        // A source location (`README.md:12`, `README.md:12:4`) names the file.
        if let r = path.range(of: #":[0-9]+(?::[0-9]+)?$"#, options: .regularExpression) {
            path = String(path[..<r.lowerBound])
        }
        path = NSString(string: path).expandingTildeInPath
        guard extensions.contains((path as NSString).pathExtension.lowercased()) else { return nil }

        let candidates = path.hasPrefix("/") ? [path] : folders.map { ($0 as NSString).appendingPathComponent(path) }
        for candidate in candidates {
            var isDir: ObjCBool = false
            if fileManager.fileExists(atPath: candidate, isDirectory: &isDir), !isDir.boolValue {
                return URL(fileURLWithPath: candidate).standardizedFileURL
            }
        }
        return nil
    }
}

/// What the Markdown pane shows: the file's text, or why there is none.
enum MarkdownFileContent: Equatable, Sendable {
    case text(String)
    case missing
    case tooLarge
    case unreadable

    static let maxBytes = 2_000_000

    /// The file's modification date and size: the pane reloads when either changes (an editor's atomic save
    /// replaces the file, so the date of the path is what counts, not a handle on the old one).
    static func stamp(_ url: URL) -> String? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path) else { return nil }
        let date = (a[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return "\(date)-\((a[.size] as? NSNumber)?.intValue ?? 0)"
    }

    static func load(_ url: URL) -> MarkdownFileContent {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path) else { return .missing }
        if let size = (a[.size] as? NSNumber)?.intValue, size > maxBytes { return .tooLarge }
        guard let data = try? Data(contentsOf: url) else { return .unreadable }
        return .text(String(decoding: data, as: UTF8.self))
    }

    /// `load`, with the text parsed and its code coloured already: call it off the main actor, so a long file that is
    /// rewritten again and again does not stall the terminal beside it.
    static func loadReady(_ url: URL) -> MarkdownFileContent {
        let content = load(url)
        if case .text(let text) = content { MarkdownCache.prepare(text: text) }
        return content
    }
}
