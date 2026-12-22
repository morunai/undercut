import Foundation

/// The file or folder a terminal shows under the pointer, for the right-click menu: a path as programs print it
/// (`src/app.ts:12`, `Read(docs/PLAN.md)`, `~/notes/a b.txt`, `"/tmp/x y.png"`, `/tmp/My\ File.txt`), also one that
/// wraps onto the next row. Text is only a path if something exists there: each reading of the text is checked on
/// disk, and the longest one that exists wins.
enum TerminalPath {
    /// `rows`: the clicked row's text and its neighbours'; `row` indexes the clicked one, `index` its character.
    static func file(in rows: [String], row: Int, index: Int, folders: [String],
                     fileManager: FileManager = .default) -> URL? {
        guard rows.indices.contains(row), index >= 0, index < rows[row].count else { return nil }
        var best: (length: Int, url: URL)?
        func consider(_ line: String, _ index: Int) {
            for text in candidates(in: line, at: index) where text.count > (best?.length ?? 0) {
                if let url = existing(text, in: folders, fileManager: fileManager) { best = (text.count, url) }
            }
        }
        let clicked = rows[row]
        consider(clicked, index)
        // A path the program or the terminal broke at the end of a row.
        let next = row + 1 < rows.count ? trimmed(rows[row + 1], leading: true) : ""
        if !next.isEmpty { consider(trimmed(clicked, leading: false) + next, index) }
        if row > 0 {
            let previous = trimmed(rows[row - 1], leading: false)
            let own = trimmed(clicked, leading: true)
            let offset = previous.count + index - (clicked.count - own.count)
            if !previous.isEmpty, offset >= previous.count {
                consider(previous + own, offset)
                if !next.isEmpty { consider(previous + trimmed(own, leading: false) + next, offset) }
            }
        }
        return best?.url
    }

    /// A text that is one path (the selection).
    static func file(named text: String, folders: [String], fileManager: FileManager = .default) -> URL? {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count < 1024, !text.contains(where: \.isNewline) else { return nil }
        return [text, text.trimmingCharacters(in: wrapping)].lazy
            .compactMap { existing($0, in: folders, fileManager: fileManager) }.first
    }

    /// The file or folder a link's address names: a path (`docs/PLAN.md#L3`, `my%20notes.md`) or a `file:` URL.
    static func file(linked address: String, folders: [String], fileManager: FileManager = .default) -> URL? {
        for form in addressForms(address) {
            if let file = file(named: form, folders: folders, fileManager: fileManager) { return file }
        }
        return nil
    }

    /// An address as it is, then as links write paths: without the `#…` part, percent-decoded. None for a web address.
    static func addressForms(_ address: String) -> [String] {
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if address.lowercased().hasPrefix("file:") {
            guard let path = URL(string: address)?.path, !path.isEmpty else { return [] }
            return [path]
        }
        guard address.range(of: "^[A-Za-z][A-Za-z0-9+.-]*://|^(?i:mailto|javascript|data):", options: .regularExpression) == nil else { return [] }
        var forms = [address]
        if let hash = address.lastIndex(of: "#"), hash != address.startIndex { forms.append(String(address[..<hash])) }
        for form in forms { if let decoded = form.removingPercentEncoding, !forms.contains(decoded) { forms.append(decoded) } }
        return forms
    }

    // MARK: Reading a line

    private static let wrapping = CharacterSet(charactersIn: "()[]{}<>\"'`“”‘’,;:!?…@")
    private static let delimiters: Set<Character> = Set("()[]{}<>\"'`“”‘’,;=|│")

    /// Texts around the character at `index` that may be a path.
    static func candidates(in line: String, at index: Int) -> [String] {
        let chars = Array(line)
        guard chars.indices.contains(index), !chars[index].isWhitespace else { return [] }
        var out: [String] = []
        func add(_ range: Range<Int>) {
            guard !range.isEmpty else { return }
            out.append(String(chars[range]))
        }
        func isGap(_ i: Int) -> Bool { chars[i].isWhitespace && !(i > 0 && chars[i - 1] == "\\") }
        func expand(while inside: (Int) -> Bool) -> Range<Int> {
            var lo = index, hi = index
            while lo > 0, inside(lo - 1) { lo -= 1 }
            while hi + 1 < chars.count, inside(hi + 1) { hi += 1 }
            return lo..<(hi + 1)
        }
        // The word, and the part of it between brackets, quotes and separators.
        let word = expand { !isGap($0) }
        add(word)
        if !delimiters.contains(chars[index]) { add(expand { !isGap($0) && !delimiters.contains(chars[$0]) }) }
        // Between quotes.
        for quote: Character in ["\"", "'", "`"] where chars[index] != quote {
            guard let lo = chars[..<index].lastIndex(of: quote), let hi = chars[index...].firstIndex(of: quote) else { continue }
            add((lo + 1)..<hi)
        }
        // Unquoted, with spaces: from a word that starts a path, up to eight words past the pointer.
        var starts: [Int] = []
        var i = word.upperBound - 1
        while i >= 0, starts.count < 3 {
            if chars[i] == "/" || chars[i] == "~" || chars[i] == ".", i <= index,
               i == 0 || isGap(i - 1) || delimiters.contains(chars[i - 1]) { starts.append(i) }
            i -= 1
        }
        var ends: [Int] = [word.upperBound]
        while ends.count < 9, var j = ends.last, j < chars.count {
            while j < chars.count, isGap(j) { j += 1 }
            guard j < chars.count else { break }
            while j < chars.count, !isGap(j) { j += 1 }
            ends.append(j)
        }
        for s in starts { for e in ends where e > s { add(s..<e) } }
        return out
    }

    // MARK: On disk

    /// The existing file or folder `text` names: as printed, without what surrounds it, without `:line:column`.
    private static func existing(_ text: String, in folders: [String], fileManager: FileManager) -> URL? {
        var forms = [text]
        func also(_ s: String) { if !s.isEmpty, !forms.contains(s) { forms.append(s) } }
        also(text.trimmingCharacters(in: wrapping))
        for f in forms { also(f.replacingOccurrences(of: #"[.,;:!?…]+$"#, with: "", options: .regularExpression)) }
        for f in forms { also(f.replacingOccurrences(of: #"(?::[0-9]+(?:[:-][0-9]+)?|#L[0-9]+(?:-L?[0-9]+)?|\([0-9]+(?:,[0-9]+)?\))$"#, with: "", options: .regularExpression)) }
        for f in forms where f.contains("\\") { also(f.replacingOccurrences(of: #"\\(.)"#, with: "$1", options: .regularExpression)) }
        // git diff: a/src/x.ts, b/src/x.ts
        for f in forms where f.hasPrefix("a/") || f.hasPrefix("b/") { also(String(f.dropFirst(2))) }
        for form in forms {
            var path = form
            if path.hasPrefix("file://") {
                guard let url = URL(string: path) else { continue }
                path = url.path
            }
            // Automounted and network paths can take seconds to answer; the menu is waiting.
            guard !["/net/", "/Network/", "/home/"].contains(where: path.hasPrefix) else { continue }
            // "/", ".", ".." and the like are punctuation far more often than places.
            guard path.contains(where: { $0.isLetter || $0.isNumber }), !path.contains("\0") else { continue }
            path = (path as NSString).expandingTildeInPath
            let places = path.hasPrefix("/") ? [path] : folders.map { ($0 as NSString).appendingPathComponent(path) }
            for place in places where fileManager.fileExists(atPath: place) {
                return URL(fileURLWithPath: place).standardizedFileURL
            }
        }
        return nil
    }

    private static func trimmed(_ s: String, leading: Bool) -> String {
        if leading { return String(s.drop(while: \.isWhitespace)) }
        var s = Substring(s)
        while s.last?.isWhitespace == true { s.removeLast() }
        return String(s)
    }
}
