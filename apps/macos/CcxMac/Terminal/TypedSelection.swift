import AppKit
import SwiftTerm

/// Words of the line being typed, selected with ⌥⇧← and ⌥⇧→ and deleted or typed over in one go, as in a text field.
/// Shells and Claude Code know no such selection: it is the app's, next to the cursor, which stays where it is until the
/// words go.
struct TypedSelection: Equatable {
    /// Characters from the cursor; negative: before it.
    var count: Int
    var text: String
}

/// The cursor's row as it is typed: characters, not columns (a wide one takes two).
struct TypedLine {
    let characters: [Character]
    /// The column of each character, and the one behind the last.
    let columns: [Int]
    let cursor: Int
    /// What was typed: behind the prompt, up to the last character.
    let typed: Range<Int>

    /// Marks at the end of a shell's prompt.
    private static let shellMarks: Set<Character> = ["%", "$", "#", "❯", "➜", "»", "λ", ">"]
    /// Marks an agent draws before its input.
    private static let agentMarks: Set<Character> = ["❯", "›", ">"]

    /// `rows`: the screen down to the cursor's row. nil: nothing is typed there (an editor, a pager).
    init?(rows: [(text: String, colOf: [Int])], cursorColumn: Int) {
        guard let row = rows.last, !row.colOf.isEmpty else { return nil }
        let characters = Array(row.text)
        var columns: [Int] = [], unit = 0
        for c in characters {
            columns.append(row.colOf[min(unit, row.colOf.count - 1)])
            unit += c.utf16.count
        }
        columns.append(row.colOf.last ?? 0)
        guard let start = Self.start(of: characters, above: rows.dropLast().map(\.text)) else { return nil }
        let cursor = columns.firstIndex { $0 >= cursorColumn } ?? characters.count
        let end = (characters.lastIndex { !$0.isWhitespace } ?? -1) + 1
        guard cursor >= start else { return nil }
        (self.characters, self.columns, self.cursor) = (characters, columns, cursor)
        typed = start..<max(start, end, cursor)
    }

    private static func start(of row: [Character], above: [String]) -> Int? {
        func isGap(_ i: Int) -> Bool { i < row.count && row[i].isWhitespace }
        if let first = row.first, agentMarks.contains(first), isGap(1) { return 2 }
        // An agent's input goes on under its first row, indented.
        if row.starts(with: "  ") {
            for text in above.suffix(12).reversed() {
                if let first = text.first, agentMarks.contains(first) { return 2 }
                if !text.hasPrefix("  ") { break }
            }
        }
        return row.indices.first { shellMarks.contains(row[$0]) && isGap($0 + 1) }.map { $0 + 2 }
    }

    /// The next edge of a word from `index`, to the left or the right.
    func wordEdge(from index: Int, left: Bool) -> Int {
        func isWord(_ i: Int) -> Bool { characters[i].isLetter || characters[i].isNumber || characters[i] == "_" }
        var i = index
        if left {
            while i > typed.lowerBound, !isWord(i - 1) { i -= 1 }
            while i > typed.lowerBound, isWord(i - 1) { i -= 1 }
        } else {
            while i < typed.upperBound, !isWord(i) { i += 1 }
            while i < typed.upperBound, isWord(i) { i += 1 }
        }
        return i
    }

    func range(_ count: Int) -> Range<Int>? {
        let r = min(cursor, cursor + count)..<max(cursor, cursor + count)
        return r.lowerBound >= typed.lowerBound && r.upperBound <= typed.upperBound ? r : nil
    }

    func text(_ count: Int) -> String? { range(count).map { String(characters[$0]) } }
}

extension CcxTerminalView {
    private var typedLine: (line: TypedLine, row: Int)? {
        let t = getTerminal(), at = t.getCursorLocation()
        guard at.y >= 0, at.y < t.rows else { return nil }
        let rows = (max(0, at.y - 12)...at.y).map { GridSearch.rowText(in: t, row: $0) ?? ("", [0]) }
        return TypedLine(rows: rows, cursorColumn: at.x).map { ($0, at.y) }
    }

    /// true: the key was for the selection, or is the selection's end.
    func handleTypedSelection(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection([.shift, .control, .option, .command])
        let key = event.charactersIgnoringModifiers?.unicodeScalars.first.map { Int($0.value) }
        if flags == [.option, .shift], key == NSLeftArrowFunctionKey || key == NSRightArrowFunctionKey, !hasMarkedText() {
            return selectWord(left: key == NSLeftArrowFunctionKey)
        }
        guard typedSelection != nil, !flags.contains(.command) else { return false }
        let isDelete = event.keyCode == 51 || event.keyCode == 117
        if isDelete, flags.isSubset(of: [.option]) { return deleteTypedSelection() }
        let isText = event.characters?.unicodeScalars.first.map { $0.value >= 0x20 && !(0x7f...0x9f).contains($0.value) && !(0xF700...0xF8FF).contains($0.value) } ?? false
        // Typed over: the words go, then the key does what it always does.
        if isText, !isDelete, flags.isSubset(of: [.shift]) { deleteTypedSelection() }
        typedSelection = nil
        return false
    }

    private func selectWord(left: Bool) -> Bool {
        guard let (line, row) = typedLine else { return false }
        let known = typedSelection.flatMap { line.text($0.count) == $0.text ? $0.count : nil } ?? 0
        let count = line.wordEdge(from: line.cursor + known, left: left) - line.cursor
        guard count != 0, let range = line.range(count), let text = line.text(count) else {
            typedSelection = nil
            selection.selectNone()
            return true
        }
        typedSelection = TypedSelection(count: count, text: text)
        let bufferRow = row + getTerminal().getTopVisibleRow()
        selection.setSelection(start: Position(col: line.columns[range.lowerBound], row: bufferRow),
                               end: Position(col: line.columns[range.upperBound], row: bufferRow))
        return true
    }

    /// Only while the words are still what is next to the cursor: the program may have drawn something else since.
    @discardableResult
    func deleteTypedSelection() -> Bool {
        guard let chosen = typedSelection else { return false }
        typedSelection = nil
        selection.selectNone()
        guard let line = typedLine?.line, line.text(chosen.count) == chosen.text else { return false }
        let key: [UInt8] = chosen.count < 0 ? [0x7f] : Array("\u{1b}[3~".utf8)
        send(data: Array(repeating: key, count: abs(chosen.count)).flatMap { $0 }[...])
        return true
    }
}
