import AppKit
import SwiftTerm

/// What ⌘F looks for, as the find bar sends it to the daemon (plain text or a regular expression).
struct GridQuery: Equatable {
    var text: String
    var regex = false
    var caseSensitive = false
}

/// One match on the visible screen: `cols` cells from `col` on screen row `row` (0 = top).
struct GridHit: Equatable {
    var row: Int
    var col: Int
    var cols: Int
}

/// Find matches on the terminal's visible grid, so ⌘F can mark them in place (the daemon searches tmux's whole
/// history; what is on screen is searched here, cell by cell, so wide glyphs map to the right columns).
enum GridSearch {
    static let maxHits = 2000

    static func hits(in terminal: Terminal, query: GridQuery) -> [GridHit] {
        var rows = Rows()
        return hits(in: terminal, query: query, rows: &rows)
    }

    /// What the rows held at the last search: one whose line did not change since is not searched again.
    struct Rows {
        fileprivate struct Row {
            let line: BufferLine
            let generation: UInt64
            let hits: [GridHit]
        }
        fileprivate var query: GridQuery?
        fileprivate var cols = 0
        fileprivate var rows: [Row?] = []
        /// Rows searched so far (tests).
        fileprivate(set) var searched = 0
    }

    static func hits(in terminal: Terminal, query: GridQuery, rows: inout Rows) -> [GridHit] {
        let needle = query.text
        guard !needle.trimmingCharacters(in: .whitespaces).isEmpty else { return [] }
        if rows.query != query || rows.cols != terminal.cols || rows.rows.count != terminal.rows {
            rows.query = query
            rows.cols = terminal.cols
            rows.rows = Array(repeating: nil, count: terminal.rows)
        }
        var regex: NSRegularExpression?
        if query.regex {
            guard let r = try? NSRegularExpression(pattern: needle, options: query.caseSensitive ? [] : [.caseInsensitive])
            else { return [] }
            regex = r
        }
        var out: [GridHit] = []
        for row in 0..<terminal.rows {
            guard let line = terminal.getLine(row: row) else { continue }
            var found: [GridHit] = []
            if let known = rows.rows[row], known.line === line, known.generation == line.generation {
                found = known.hits
            } else if let (text, colOf) = rowText(in: terminal, row: row) {
                for r in ranges(of: needle, in: text as NSString, regex: regex, caseSensitive: query.caseSensitive) {
                    let start = colOf[r.location]
                    let end = colOf[min(r.location + r.length, colOf.count - 1)]
                    if end > start { found.append(GridHit(row: row, col: start, cols: end - start)) }
                }
                rows.rows[row] = Rows.Row(line: line, generation: line.generation, hits: found)
                rows.searched += 1
            }
            out += found
            if out.count >= maxHits { return Array(out.prefix(maxHits)) }
        }
        return out
    }

    /// A screen row's text, and the column each UTF-16 unit of it starts at (plus the end column).
    static func rowText(in terminal: Terminal, row: Int) -> (text: String, colOf: [Int])? {
        guard let line = terminal.getLine(row: row) else { return nil }
        var text = ""
        var colOf: [Int] = []
        var col = 0
        while col < terminal.cols {
            let cd = line[col]
            let width = max(Int(cd.width), 1)
            if cd.width == 0 {
                col += 1
                continue
            }
            let ch = terminal.getCharacter(for: cd)
            let s = ch == "\0" ? " " : String(ch)
            for _ in 0..<s.utf16.count { colOf.append(col) }
            text += s
            col += width
        }
        colOf.append(min(col, terminal.cols))
        return (text, colOf)
    }

    static func ranges(of needle: String, in text: NSString, regex: NSRegularExpression?, caseSensitive: Bool) -> [NSRange] {
        let all = NSRange(location: 0, length: text.length)
        if let regex {
            return regex.matches(in: text as String, range: all).map(\.range).filter { $0.length > 0 }
        }
        var out: [NSRange] = []
        var search = all
        let options: NSString.CompareOptions = caseSensitive ? [.literal] : [.caseInsensitive]
        while search.length > 0 {
            let r = text.range(of: needle, options: options, range: search)
            guard r.location != NSNotFound, r.length > 0 else { break }
            out.append(r)
            let next = r.location + r.length
            search = NSRange(location: next, length: text.length - next)
        }
        return out
    }
}

/// Drawn over the terminal's cells: every visible match in a soft yellow, the current one stronger with an outline.
/// Never takes the mouse.
final class FindHighlightView: NSView {
    var hits: [GridHit] = [] { didSet { if hits != oldValue { needsDisplay = true } } }
    /// Screen row of the match the find bar points at (its hits draw as current).
    var currentRow: Int? { didSet { if currentRow != oldValue { needsDisplay = true } } }
    var cellSize: CGSize = .zero { didSet { if cellSize != oldValue { needsDisplay = true } } }

    static let matchFill = NSColor(srgbRed: 0.98, green: 0.80, blue: 0.30, alpha: 0.32)
    static let currentFill = NSColor(srgbRed: 1.0, green: 0.62, blue: 0.16, alpha: 0.55)
    static let currentStroke = NSColor(srgbRed: 1.0, green: 0.72, blue: 0.25, alpha: 1)

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override var isOpaque: Bool { false }

    /// Rectangle of a hit in this view (non-flipped, like SwiftTerm's drawing).
    func rect(for hit: GridHit) -> CGRect {
        CGRect(x: CGFloat(hit.col) * cellSize.width, y: bounds.height - CGFloat(hit.row + 1) * cellSize.height,
               width: CGFloat(hit.cols) * cellSize.width, height: cellSize.height)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard cellSize.width > 0, cellSize.height > 0 else { return }
        for hit in hits {
            let current = hit.row == currentRow
            let r = rect(for: hit).insetBy(dx: -0.5, dy: 0.5)
            guard r.intersects(dirtyRect) else { continue }
            let path = NSBezierPath(roundedRect: r, xRadius: 2.5, yRadius: 2.5)
            (current ? Self.currentFill : Self.matchFill).setFill()
            path.fill()
            if current {
                Self.currentStroke.setStroke()
                path.lineWidth = 1.5
                path.stroke()
            }
        }
    }
}
