import SwiftUI

struct MarkdownBlock: Identifiable, Sendable {
    enum Kind: Sendable {
        case paragraph(AttributedString)
        case heading(Int, AttributedString)
        case list([ListItem])
        case quote(AttributedString, source: String)
        case table(MarkdownTable)
        case code(String?, String)
        case rule
    }

    struct ListItem: Identifiable, Sendable {
        let id: Int
        let marker: String
        let ordered: Bool
        let depth: Int
        let text: AttributedString
    }

    let id: Int
    let kind: Kind
}

/// The blocks of a text that grows at its end. The ones no later text can change are kept, and only what follows them is
/// parsed again: always the same blocks as `MarkdownParser.parse` of the whole text.
struct GrowingMarkdown: Sendable {
    /// The start of the text, up to the last place where a block had ended for good.
    private(set) var settled = ""
    private var blocks: [MarkdownBlock] = []

    private func continues(_ text: String) -> Bool { text.utf8.starts(with: settled.utf8) }

    /// Bytes `parse(text)` has to go through.
    func open(in text: String) -> Int { text.utf8.count - (continues(text) ? settled.utf8.count : 0) }

    mutating func parse(_ text: String) -> [MarkdownBlock] {
        if !continues(text) { self = GrowingMarkdown() }
        let rest = String(text[text.utf8.index(text.startIndex, offsetBy: settled.utf8.count)...])
        let parsed = MarkdownParser.parse(rest, firstId: blocks.count)
        let all = blocks + parsed.blocks
        // The parser takes "\r\n" as "\n", so its count is only that of a text without.
        if parsed.settledBytes > 0, !rest.utf8.contains(UInt8(ascii: "\r")) {
            settled += rest[..<rest.utf8.index(rest.startIndex, offsetBy: parsed.settledBytes)]
            blocks += parsed.blocks.prefix(parsed.settledBlocks)
        }
        return all
    }
}

/// The blocks of a text that grows (`LiveReply`). Where much of it is still open it is parsed off the main actor, one
/// version at a time, and versions that came meanwhile are skipped; nothing is cached, as no version is shown twice.
@MainActor
@Observable
final class LiveMarkdown {
    private(set) var blocks: [MarkdownBlock] = []
    @ObservationIgnored private var growing = GrowingMarkdown()
    @ObservationIgnored private var newest: String?
    @ObservationIgnored private var parsing = false

    func show(_ text: String) {
        if !parsing, growing.open(in: text) < MarkdownCache.prepareFrom {
            blocks = growing.parse(text)
            return
        }
        newest = text
        guard !parsing else { return }
        parsing = true
        Task {
            while let text = newest {
                newest = nil
                (growing, blocks) = await Task.detached { [held = growing] in
                    var growing = held
                    let blocks = growing.parse(text)
                    return (growing, blocks)
                }.value
            }
            parsing = false
        }
    }
}

enum MarkdownCache {
    private final class Box: NSObject {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
    }

    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 4000
        c.totalCostLimit = 64 * 1024 * 1024
        return c
    }()

    /// Bytes a parsed text takes, roughly: the text as key and source, and its attributed runs.
    private static func cost(_ text: String) -> Int { 512 + text.utf8.count * 12 }

    static func blocks(for text: String) -> [MarkdownBlock] {
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let blocks = MarkdownParser.parse(text)
        cache.setObject(Box(blocks), forKey: key, cost: cost(text))
        return blocks
    }

    /// Already parsed (tests).
    static func isReady(_ text: String) -> Bool { cache.object(forKey: text as NSString) != nil }

    /// Replies from this size are parsed before they reach a view; a shorter one costs less than a frame's share.
    static let prepareFrom = 1_000

    private static func long(_ messages: [TranscriptMessage]) -> [String] {
        messages.compactMap { m in
            guard m.kind == .assistantText || m.kind == .agentMessage, let text = m.text, text.utf8.count >= prepareFrom else { return nil }
            return text
        }
    }

    /// Parse the long replies among `messages` now, so the view that shows them finds them ready. Call it off the main
    /// actor, before the messages are published: the chat then never shows a reply without its layout.
    static func prepare(_ messages: [TranscriptMessage]) {
        for text in long(messages) { colourCode(in: blocks(for: text)) }
    }

    /// The same for one text (a Markdown file). Call it off the main actor.
    static func prepare(text: String) { colourCode(in: blocks(for: text)) }

    /// The same for a fetched page or rows about to be revealed: the newest replies, as many as a chat shows at once.
    nonisolated static func prepareOffMain(_ messages: [TranscriptMessage]) async {
        let texts = long(messages).suffix(60)
        for text in texts { _ = blocks(for: text) }
        // Colours take longer: only for what the end of the chat shows.
        for text in texts.suffix(10) { colourCode(in: blocks(for: text)) }
    }

    /// Its code is in the highlighter's cache then.
    private static func colourCode(in blocks: [MarkdownBlock]) {
        for block in blocks {
            if case .code(let language, let code) = block.kind { _ = SyntaxHighlight.attributed(code, language: language) }
        }
    }
}

enum MarkdownParser {
    static func parse(_ text: String) -> [MarkdownBlock] { parse(text, firstId: 0).blocks }

    /// `settledBlocks`: the leading blocks that stay as they are whatever is added to `text`, and `settledBytes` how much of
    /// the text (with "\n" line ends) they take: up to the start of a line with nothing open before it. The line itself has
    /// to be complete, as the blocks before it can end because of what it says.
    static func parse(_ text: String, firstId: Int) -> (blocks: [MarkdownBlock], settledBlocks: Int, settledBytes: Int) {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var listItems: [MarkdownBlock.ListItem] = []
        var afterBlank = false
        var quote: [String] = []
        var lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")[...]
        let all = lines
        var settled = (blocks: 0, line: all.startIndex)

        func add(_ kind: MarkdownBlock.Kind) { blocks.append(MarkdownBlock(id: firstId + blocks.count, kind: kind)) }
        func flushParagraph() {
            guard !paragraph.isEmpty else { return }
            add(.paragraph(inline(paragraph.joined(separator: "\n"))))
            paragraph = []
        }
        func flushList() {
            guard !listItems.isEmpty else { return }
            add(.list(listItems))
            listItems = []
        }
        func flushQuote() {
            guard !quote.isEmpty else { return }
            let source = quote.joined(separator: "\n")
            add(.quote(inline(source), source: source))
            quote = []
        }
        /// Whether the list goes on with `next`, the first line after a blank one: an item of the same kind or a nested
        /// one, or more text of the last item. Code stays a block of its own.
        func listContinues(_ next: String) -> Bool {
            if let item = listItem(next) {
                guard let peer = listItems.last(where: { $0.depth <= item.depth }) else { return true }
                return peer.depth < item.depth || peer.ordered == item.ordered
            }
            return next.hasPrefix("  ") && !isFence(next.trimmingCharacters(in: .whitespaces))
        }
        func flushAll() { flushParagraph(); flushList(); flushQuote() }

        while true {
            if lines.count > 1, paragraph.isEmpty, listItems.isEmpty, quote.isEmpty { settled = (blocks.count, lines.startIndex) }
            guard let raw = lines.popFirst() else { break }
            let line = raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if isFence(trimmed) {
                flushAll()
                let fence = trimmed.prefix { $0 == trimmed.first }
                let language = trimmed.dropFirst(fence.count).split(whereSeparator: \.isWhitespace).first.map(String.init)
                let indent = line.prefix { $0 == " " }.count
                var code: [String] = []
                while let next = lines.popFirst() {
                    let end = next.trimmingCharacters(in: .whitespaces)
                    if end.hasPrefix(fence), end.allSatisfy({ $0 == fence.first }) { break }
                    // The fence's own indentation (it sits under a list item) is not part of the code.
                    code.append(String(next.dropFirst(next.prefix(indent).prefix { $0 == " " }.count)))
                }
                add(.code(language, code.joined(separator: "\n")))
                continue
            }
            if trimmed.isEmpty {
                while let next = lines.first, next.allSatisfy(\.isWhitespace) { lines.removeFirst() }
                if !listItems.isEmpty, let next = lines.first, listContinues(next) {
                    afterBlank = true
                } else {
                    flushAll()
                }
                continue
            }
            if let heading = headingLevel(trimmed) {
                flushAll()
                add(.heading(heading.level, inline(heading.text)))
                continue
            }
            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                flushAll()
                add(.rule)
                continue
            }
            if trimmed.hasPrefix(">") {
                flushParagraph(); flushList()
                // Strip just the marker and its optional space. Preserve draft formatting for Copy.
                let body = line.drop(while: { $0.isWhitespace }).dropFirst()
                quote.append(String(body.first == " " ? body.dropFirst() : body))
                continue
            }
            if let item = listItem(line) {
                flushParagraph(); flushQuote()
                afterBlank = false
                listItems.append(MarkdownBlock.ListItem(id: listItems.count, marker: item.marker, ordered: item.ordered,
                                                        depth: item.depth, text: inline(item.text)))
                continue
            }
            if line.contains("|"), let separator = lines.first,
               let columns = MarkdownTable.columns(separator), let header = MarkdownTable.cells(line),
               columns.count == header.count {
                flushAll()
                lines.removeFirst()
                var rows = [header.map(inline)]
                while let next = lines.first, let cells = MarkdownTable.cells(next),
                      !next.trimmingCharacters(in: .whitespaces).hasPrefix(">"),
                      headingLevel(next) == nil, listItem(next) == nil {
                    rows.append(cells.prefix(columns.count).map(inline))
                    lines.removeFirst()
                }
                add(.table(MarkdownTable(columns: columns, rows: rows)))
                continue
            }
            if !listItems.isEmpty, line.first == " " {
                // Continuation of the previous list item.
                let last = listItems.removeLast()
                var text = last.text
                text.append(AttributedString(afterBlank ? "\n" : " "))
                afterBlank = false
                text.append(inline(trimmed))
                listItems.append(MarkdownBlock.ListItem(id: last.id, marker: last.marker, ordered: last.ordered,
                                                        depth: last.depth, text: text))
                continue
            }
            flushList(); flushQuote()
            paragraph.append(line)
        }
        flushAll()
        return (blocks, settled.blocks, all[..<settled.line].reduce(0) { $0 + $1.utf8.count + 1 })
    }

    private static func isFence(_ trimmed: String) -> Bool { trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") }

    private static func headingLevel(_ line: String) -> (level: Int, text: String)? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return (hashes, String(line.dropFirst(hashes + 1)))
    }

    private static func listItem(_ line: String) -> (marker: String, ordered: Bool, depth: Int, text: String)? {
        let indent = line.prefix { $0 == " " || $0 == "\t" }.count
        let body = line.dropFirst(indent)
        let depth = min(indent / 2, 3)
        if let first = body.first, "-*+".contains(first), body.dropFirst().first == " " {
            let text = body.dropFirst(2)
            if text.hasPrefix("[ ] ") { return ("☐", false, depth, String(text.dropFirst(4))) }
            if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") { return ("☑", false, depth, String(text.dropFirst(4))) }
            return ("•", false, depth, String(text))
        }
        let digits = body.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 3 {
            let rest = body.dropFirst(digits.count)
            if let dot = rest.first, dot == "." || dot == ")", rest.dropFirst().first == " " {
                return ("\(digits).", true, depth, String(rest.dropFirst(2)))
            }
        }
        return nil
    }

    /// Text the inline parser would give back as it is: no character that starts markup, an entity, an escape, or a link by
    /// itself (`://`, `@`, `www.`). Most table cells and list items are, and the parser costs five times the copy.
    static func isPlain(_ text: String) -> Bool {
        var w = 0
        for byte in text.utf8 {
            switch byte {
            case UInt8(ascii: "w"), UInt8(ascii: "W"):
                w += 1
                if w == 3 { return false }
            case UInt8(ascii: "*"), UInt8(ascii: "_"), UInt8(ascii: "`"), UInt8(ascii: "["), UInt8(ascii: "]"), UInt8(ascii: "<"),
                 UInt8(ascii: "&"), UInt8(ascii: "\\"), UInt8(ascii: "!"), UInt8(ascii: "~"), UInt8(ascii: ":"), UInt8(ascii: "@"), 0, 13:
                return false
            default:
                w = 0
            }
        }
        return true
    }

    /// A file named in the text by its path: absolute or from home, or a Markdown file from the working folder
    /// (`docs/PLAN.md`), with a line after it or not. What ends the sentence is not part of it.
    private static let filePath = {
        let part = #"[^\s()\[\]{}<>"'`“”‘’,;:|*…]"#
        return try! NSRegularExpression(pattern: #"(?<![\p{L}\p{N}_/.~:\\-])(?:(?:~|\.{1,2})?/"# + part + #"*\.[A-Za-z][A-Za-z0-9]{0,9}|[\p{L}\p{N}_.-]+/"#
            + part + #"*\.(?:md|markdown))(?::\d+(?::\d+)?)?(?![\p{L}\p{N}_/-])"#)
    }()

    /// Such paths become links, as in a terminal.
    private static func linkFiles(in s: inout AttributedString, text: String) {
        guard text.utf8.contains(UInt8(ascii: "/")), text.utf8.contains(UInt8(ascii: ".")) else { return }
        let shown = String(s.characters)
        for match in filePath.matches(in: shown, range: NSRange(shown.startIndex..., in: shown)) {
            guard let path = Range(match.range, in: shown), let range = Range(match.range, in: s),
                  !s[range].runs.contains(where: { $0.link != nil }),
                  let address = shown[path].addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { continue }
            s[range].link = URL(string: address)
        }
    }

    /// Inline markdown (bold, italic, `code`, links); keeps line breaks.
    static func inline(_ text: String) -> AttributedString {
        if isPlain(text) {
            var s = AttributedString(text)
            linkFiles(in: &s, text: text)
            showLinks(in: &s)
            return s
        }
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var s = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        linkFiles(in: &s, text: text)
        for run in s.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                #if os(macOS)
                // No fixed size: Text draws `code` in the monospaced face of the surrounding font, so it follows
                // the chat's text size (⌘+ / ⌘−).
                #else
                s[run.range].font = ChatStyle.inlineCode
                #endif
            }
        }
        showLinks(in: &s)
        return s
    }

    private static func showLinks(in s: inout AttributedString) {
        for run in s.runs {
            guard let link = run.link else { continue }
            s[run.range].foregroundColor = Color.ccxTextLink
            if ThreadLink.id(link) != nil {
                s[run.range].backgroundColor = Color.ccxTextLink.opacity(0.14)
            } else {
                s[run.range].underlineStyle = .single
            }
        }
    }
}

/// `ccx://thread/<id>`: how an agent names another thread, so that a click goes there.
enum ThreadLink {
    static func id(_ link: URL) -> String? {
        guard link.scheme?.lowercased() == "ccx", link.host() == "thread" else { return nil }
        let parts = link.pathComponents.filter { $0 != "/" }
        return parts.count == 1 ? parts[0] : nil
    }
}

/// GFM tables have optional outside pipes and a delimiter cell for each header cell.
struct MarkdownTable: Sendable {
    let columns: [HorizontalAlignment]
    let rows: [[AttributedString]]

    static func columns(_ line: String) -> [HorizontalAlignment]? {
        guard line.contains("-"), let parts = cells(line) else { return nil }
        var result: [HorizontalAlignment] = []
        for part in parts {
            let left = part.hasPrefix(":"), right = part.hasSuffix(":")
            let dashes = part.dropFirst(left ? 1 : 0).dropLast(right ? 1 : 0)
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            result.append(right ? (left ? .center : .trailing) : .leading)
        }
        return result
    }

    static func cells(_ line: String) -> [String]? {
        guard line.contains("|") else { return nil }
        var cells: [String] = []
        var part = ""
        var escaped = false
        for ch in line.trimmingCharacters(in: .whitespaces) {
            if ch == "|", !escaped {
                cells.append(part)
                part = ""
            } else {
                if ch == "|", escaped { part.removeLast() }
                part.append(ch)
            }
            escaped = ch == "\\" && !escaped
        }
        guard !cells.isEmpty else { return nil }
        if cells.first == "" { cells.removeFirst() }
        if !part.isEmpty { cells.append(part) }
        return cells.isEmpty ? nil : cells.map { $0.trimmingCharacters(in: .whitespaces) }
    }
}

/// As wide as its text, up to the width there is: then long cells wrap. Only a table whose columns would get too
/// narrow to read scrolls sideways.
struct MarkdownTableView: View {
    let table: MarkdownTable
    #if os(iOS)
    // A phone has room for about four columns: smaller text, and no column narrower than its longest word.
    private static let font = Font.subheadline
    private static let inset: CGFloat = 10
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var hidden = HiddenSides()
    #else
    private static let font: Font? = nil
    private static let inset: CGFloat = 12
    #endif

    var body: some View {
        ViewThatFits(in: .horizontal) {
            grid(scrolls: false)
            #if os(iOS)
            // The side with more to see fades out: cut off sharply, the table looks broken instead of scrollable.
            ScrollView(.horizontal) { grid(scrolls: true) }
                .scrollIndicators(.hidden)
                .onScrollGeometryChange(for: HiddenSides.self) { HiddenSides($0) } action: { hidden = $1 }
                .mask {
                    HStack(spacing: 0) {
                        LinearGradient(colors: [.black.opacity(hidden.left ? 0 : 1), .black], startPoint: .leading, endPoint: .trailing).frame(width: 32)
                        Color.black
                        LinearGradient(colors: [.black, .black.opacity(hidden.right ? 0 : 1)], startPoint: .leading, endPoint: .trailing).frame(width: 32)
                    }
                }
            #else
            ScrollView(.horizontal) { grid(scrolls: true) }
            #endif
        }
    }

    /// The least width of each column.
    private var least: [CGFloat] {
        #if os(iOS)
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        let size = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits).pointSize
        return table.leastWidths(font: .systemFont(ofSize: size, weight: .semibold), inset: Self.inset)
        #else
        return [CGFloat](repeating: TableLayout.narrowest, count: table.columns.count)
        #endif
    }

    private func grid(scrolls: Bool) -> some View {
        TableLayout(least: least, scrolls: scrolls) {
            ForEach(table.rows.indices, id: \.self) { row in
                ForEach(table.columns.indices, id: \.self) { col in
                    // A row may have fewer cells than the header.
                    Text(col < table.rows[row].count ? table.rows[row][col] : AttributedString())
                        .font(Self.font)
                        .fontWeight(row == 0 ? .semibold : .regular)
                        .multilineTextAlignment(table.columns[col] == .trailing ? .trailing : table.columns[col] == .center ? .center : .leading)
                        .padding(.horizontal, Self.inset).padding(.vertical, 7)
                        // The background and the rule are drawn per cell: each takes the full height of its row.
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: Alignment(horizontal: table.columns[col], vertical: .top))
                        .background(row == 0 ? Color.ccxSurfaceRaised : Color.clear)
                        .overlay(alignment: .bottom) { Divider() }
                }
            }
        }
        .foregroundStyle(Color.ccxTextPrimary)
        .clipShape(.rect(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.ccxBorderDefault))
        .textSelection(.enabled)
    }
}

#if os(iOS)
/// The sides of a sideways scroller with more behind them.
private struct HiddenSides: Equatable {
    var left = false
    var right = true

    init() {}
    init(_ g: ScrollGeometry) {
        left = g.contentOffset.x > 1
        right = g.contentOffset.x + g.containerSize.width < g.contentSize.width - 1
    }
}

extension MarkdownTable {
    /// Each column as wide as its longest word, so that none breaks in the middle. Paths and addresses still do.
    func leastWidths(font: UIFont, inset: CGFloat) -> [CGFloat] {
        columns.indices.map { col in
            let words = rows.lazy.filter { col < $0.count }.flatMap { String($0[col].characters).split(whereSeparator: \.isWhitespace) }
            let widest = words.reduce(0) { max($0, (String($1) as NSString).size(withAttributes: [.font: font]).width) }
            return min(max(widest.rounded(.up) + 1, 32), 120) + 2 * inset
        }
    }
}
#endif

/// Lays out cells, given row by row. Each row is as tall as its tallest cell at the width its column really gets.
struct TableLayout: Layout {
    /// Below this a column that has more to say is too narrow to read.
    let least: [CGFloat]
    /// In a horizontal scroll view: no width to fit, so columns are as wide as their text, up to `cap`.
    let scrolls: Bool
    static let cap: CGFloat = 320
    static let narrowest: CGFloat = 96

    private var columns: Int { least.count }

    struct Cache {
        /// The width of each column with no cell wrapped.
        var natural: [CGFloat]
        var widths: [CGFloat] = []
        var heights: [CGFloat] = []
    }

    /// Columns that need less than an equal share keep their width; the others share what is left. None gets less than its
    /// `least` while there is room for all of them.
    static func widths(natural: [CGFloat], least: [CGFloat] = [], fitting width: CGFloat) -> [CGFloat] {
        guard natural.reduce(0, +) > width else { return natural }
        var result = natural, open = Array(natural.indices), room = width
        while true {
            var left = room, count = open.count
            for i in open.sorted(by: { natural[$0] < natural[$1] }) {
                result[i] = min(natural[i], max(0, left) / CGFloat(count))
                left -= result[i]
                count -= 1
            }
            let short = open.filter { $0 < least.count && result[$0] < min(natural[$0], least[$0]) - 0.01 }
            guard !short.isEmpty, short.count < open.count else { return result }
            for i in short {
                result[i] = min(natural[i], least[i])
                room -= result[i]
            }
            open.removeAll(where: short.contains)
        }
    }

    func makeCache(subviews: Subviews) -> Cache {
        var natural = [CGFloat](repeating: 0, count: columns)
        for (i, cell) in subviews.enumerated() {
            natural[i % columns] = max(natural[i % columns], cell.sizeThatFits(.unspecified).width.rounded(.up))
        }
        return Cache(natural: natural)
    }

    private func measure(_ width: CGFloat?, _ subviews: Subviews, _ cache: inout Cache) {
        let widths = if scrolls {
            cache.natural.map { min($0, Self.cap) }
        } else {
            // Asked for its own size, it says the least it can do with: that is what `ViewThatFits` compares.
            Self.widths(natural: cache.natural, least: least, fitting: max(width ?? 0, zip(cache.natural, least).reduce(0) { $0 + min($1.0, $1.1) }))
        }
        guard widths != cache.widths else { return }
        cache.widths = widths
        cache.heights = [CGFloat](repeating: 0, count: (subviews.count + columns - 1) / columns)
        for (i, cell) in subviews.enumerated() {
            let height = cell.sizeThatFits(ProposedViewSize(width: widths[i % columns], height: nil)).height
            cache.heights[i / columns] = max(cache.heights[i / columns], height)
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        measure(proposal.width, subviews, &cache)
        return CGSize(width: cache.widths.reduce(0, +), height: cache.heights.reduce(0, +))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        measure(bounds.width, subviews, &cache)
        var y = bounds.minY
        for row in cache.heights.indices {
            var x = bounds.minX
            for col in 0..<columns where row * columns + col < subviews.count {
                subviews[row * columns + col].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: cache.widths[col], height: cache.heights[row]))
                x += cache.widths[col]
            }
            y += cache.heights[row]
        }
    }
}
