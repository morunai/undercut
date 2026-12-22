import Foundation

/// The lines an edit changes, with a little of what is around them.
struct LineDiff: Equatable, Sendable {
    enum Row: Hashable, Sendable {
        case context(String), removed(String), added(String)
        /// Unchanged lines left out.
        case unchanged(Int)
    }

    private(set) var rows: [Row] = []
    private(set) var added = 0
    private(set) var removed = 0

    /// Unchanged lines kept on each side of a change.
    static let around = 3
    /// Longer texts are not compared line by line: the old lines, then the new ones.
    private static let most = 3000

    init(old: String, new: String) {
        add(Self.lines(old), Self.lines(new))
    }

    /// What an `Edit`, `MultiEdit` or `Write` call changes; nil for other tools.
    init?(toolName: String, input: JSONValue?) {
        func s(_ v: JSONValue?, _ k: String) -> String { v?[k]?.stringValue ?? "" }
        switch toolName {
        case "Edit":
            self.init(old: s(input, "old_string"), new: s(input, "new_string"))
        case "Write":
            self.init(old: "", new: s(input, "content"))
        case "MultiEdit":
            guard case .array(let edits)? = input?["edits"], let first = edits.first else { return nil }
            self.init(old: s(first, "old_string"), new: s(first, "new_string"))
            for edit in edits.dropFirst() {
                rows.append(.unchanged(0))
                add(Self.lines(s(edit, "old_string")), Self.lines(s(edit, "new_string")))
            }
        default:
            return nil
        }
    }

    /// The first `n` lines that changed, or are around the change.
    func preview(_ n: Int) -> ArraySlice<Row> {
        let first = rows.firstIndex { if case .context = $0 { false } else if case .unchanged = $0 { false } else { true } } ?? 0
        return rows[max(0, first - 1)...].prefix(n)
    }

    /// As text, "+" and "-" in front, to copy.
    var text: String {
        rows.map {
            switch $0 {
            case .context(let line): "  " + line
            case .removed(let line): "- " + line
            case .added(let line): "+ " + line
            case .unchanged: "…"
            }
        }.joined(separator: "\n")
    }

    private static func lines(_ text: String) -> [String] {
        if text.isEmpty { return [] }
        var lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        if lines.last == "" { lines.removeLast() }
        return lines
    }

    private mutating func add(_ old: [String], _ new: [String]) {
        var gone = Set(old.indices), come = Set(new.indices)
        if old.count + new.count <= Self.most {
            gone = []
            come = []
            for change in new.difference(from: old) {
                switch change {
                case .remove(let at, _, _): gone.insert(at)
                case .insert(let at, _, _): come.insert(at)
                }
            }
        }
        removed += gone.count
        added += come.count
        var same: [String] = []
        var changed = false
        /// The unchanged run that ended; `last`: nothing follows it.
        func flush(last: Bool) {
            let head = changed ? Self.around : 0, tail = last ? 0 : Self.around
            // A gap of one line would take the room of the line itself.
            if same.count > head + tail + 1 {
                rows += same.prefix(head).map(Row.context)
                rows.append(.unchanged(same.count - head - tail))
                rows += same.suffix(tail).map(Row.context)
            } else {
                rows += same.map(Row.context)
            }
            same = []
        }
        var i = 0, j = 0
        while i < old.count || j < new.count {
            if gone.contains(i) || come.contains(j) {
                flush(last: false)
                changed = true
                while gone.contains(i) { rows.append(.removed(old[i])); i += 1 }
                while come.contains(j) { rows.append(.added(new[j])); j += 1 }
            } else {
                same.append(old[i])
                i += 1
                j += 1
            }
        }
        flush(last: true)
    }
}
