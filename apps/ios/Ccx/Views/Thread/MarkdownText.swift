import SwiftUI

/// Block-level markdown for assistant prose, like the Claude app: paragraphs, bullet / numbered lists, headings,
/// quotes, fenced code and rules; inline bold / italic / `code` / links inside each block. Parsed blocks are
/// cached per text, so scrolling a long transcript never re-parses.
struct MarkdownText: View {
    let text: String

    var body: some View {
        let blocks = MarkdownCache.blocks(for: text)
        VStack(alignment: .leading, spacing: ChatStyle.blockSpacing) {
            ForEach(blocks) { block in
                BlockView(block: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct BlockView: View {
    let block: MarkdownBlock

    var body: some View {
        switch block.kind {
        case .paragraph(let s):
            InlineText.make(s).chatBody(code: InlineText.hasCode(s))
        case .heading(let level, let s):
            Text(s)
                .font(level <= 1 ? .title3.weight(.semibold) : level == 2 ? .headline : .body.weight(.semibold))
                .foregroundStyle(Color.ccxTextPrimary)
                .lineSpacing(ChatStyle.lineSpacing)
                .padding(.top, ChatStyle.blockSpacing / 2)
        case .list(let items):
            VStack(alignment: .leading, spacing: ChatStyle.listItemSpacing) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Group {
                            if item.ordered {
                                Text(item.marker).font(ChatStyle.body.monospacedDigit())
                            } else {
                                // A solid dot, like the Claude app (the "•" glyph is too light at 17 pt).
                                Text("●").font(.system(size: 7))
                                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                            }
                        }
                        .foregroundStyle(Color.ccxTextPrimary)
                        .frame(width: ChatStyle.listMarkerWidth, alignment: item.ordered ? .leading : .center)
                        .padding(.trailing, ChatStyle.listMarkerGap)
                        InlineText.make(item.text).chatBody(code: InlineText.hasCode(item.text))
                    }
                    .padding(.leading, CGFloat(item.depth) * ChatStyle.listIndent)
                }
            }
            // A list hugs the paragraph that introduces it.
            .padding(.top, block.id > 0 ? -ChatStyle.blockSpacing / 2 : 0)
        case .quote(let s):
            Text(s)
                .chatBody()
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.leading, CCXSpace.s12)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Color.ccxBorderStrong).frame(width: 2)
                }
        case .code(let language, let code):
            CodeBlock(code: code, language: language)
        case .rule:
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
                .padding(.vertical, CCXSpace.s4)
        }
    }
}

/// Monospaced code well (also used by the tool sheets): rounded, hairline border, wraps like the Claude app.
struct CodeBlock: View {
    let code: String
    var language: String? = nil
    var maxLines: Int? = nil

    var body: some View {
        Text(SyntaxHighlight.attributed(code, language: language))
            .font(ChatStyle.code)
            .foregroundStyle(Color.ccxTextPrimary)
            .lineLimit(maxLines)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, CCXSpace.s16)
            .padding(.vertical, CCXSpace.s16)
            .background(ChatStyle.wellFill, in: .rect(cornerRadius: ChatStyle.wellRadius, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: ChatStyle.wellRadius, style: .continuous)
                .stroke(Color.ccxBorderSubtle, lineWidth: Metrics.hairline))
    }
}

/// Prose with `inline code` drawn on rounded pills (a `TextRenderer` paints behind runs tagged as code).
enum InlineText {
    static func hasCode(_ s: AttributedString) -> Bool {
        s.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true }
    }

    static func make(_ s: AttributedString) -> Text {
        var segments: [Text] = []
        var current = AttributedString()
        var currentIsCode = false
        func flush() {
            guard !current.characters.isEmpty else { return }
            let t = Text(current)
            segments.append(currentIsCode ? t.customAttribute(InlineCodeAttribute()) : t)
            current = AttributedString()
        }
        for run in s.runs {
            let isCode = run.inlinePresentationIntent?.contains(.code) == true
            if isCode != currentIsCode { flush(); currentIsCode = isCode }
            current.append(s[run.range])
        }
        flush()
        guard var text = segments.first else { return Text("") }
        for next in segments.dropFirst() { text = Text("\(text)\(next)") }
        return text
    }
}

struct InlineCodeAttribute: TextAttribute {}

struct InlineCodeRenderer: TextRenderer {
    func draw(layout: Text.Layout, in ctx: inout GraphicsContext) {
        for line in layout {
            for run in line {
                if run[InlineCodeAttribute.self] != nil {
                    let rect = run.typographicBounds.rect.insetBy(dx: -3, dy: 0)
                    ctx.fill(Path(roundedRect: rect, cornerRadius: 5, style: .continuous),
                             with: .color(ChatStyle.inlineCodeFill))
                }
                ctx.draw(run)
            }
        }
    }
}

extension Text {
    /// Assistant / prompt prose: 17 pt with the Claude app's leading; `code` draws inline code on pills (a custom
    /// renderer costs layout time, so plain prose skips it).
    @MainActor
    func chatBody(code: Bool = false) -> some View {
        modifier(ChatProse(code: code))
    }
}

private struct ChatProse: ViewModifier {
    let code: Bool

    func body(content: Content) -> some View {
        if code {
            styled(content.textRenderer(InlineCodeRenderer()))
        } else {
            styled(content)
        }
    }

    private func styled(_ v: some View) -> some View {
        v.font(ChatStyle.body)
            .foregroundStyle(Color.ccxTextPrimary)
            .tint(Color.ccxTextLink)
            .lineSpacing(ChatStyle.lineSpacing)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}

// MARK: - Model

struct MarkdownBlock: Identifiable, Sendable {
    enum Kind: Sendable {
        case paragraph(AttributedString)
        case heading(Int, AttributedString)
        case list([ListItem])
        case quote(AttributedString)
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

enum MarkdownCache {
    private final class Box: NSObject {
        let blocks: [MarkdownBlock]
        init(_ blocks: [MarkdownBlock]) { self.blocks = blocks }
    }

    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 4000
        return c
    }()

    static func blocks(for text: String) -> [MarkdownBlock] {
        let key = text as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let blocks = MarkdownParser.parse(text)
        cache.setObject(Box(blocks), forKey: key)
        return blocks
    }
}

enum MarkdownParser {
    static func parse(_ text: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var listItems: [MarkdownBlock.ListItem] = []
        var quote: [String] = []
        var lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")[...]

        func add(_ kind: MarkdownBlock.Kind) { blocks.append(MarkdownBlock(id: blocks.count, kind: kind)) }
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
            add(.quote(inline(quote.joined(separator: "\n"))))
            quote = []
        }
        func flushAll() { flushParagraph(); flushList(); flushQuote() }

        while let raw = lines.popFirst() {
            let line = raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flushAll()
                let fence = String(trimmed.prefix(3))
                let language = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                while let next = lines.popFirst() {
                    if next.trimmingCharacters(in: .whitespaces).hasPrefix(fence) { break }
                    code.append(next)
                }
                add(.code(language.isEmpty ? nil : language, code.joined(separator: "\n")))
                continue
            }
            if trimmed.isEmpty {
                flushAll()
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
                quote.append(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))
                continue
            }
            if let item = listItem(line) {
                flushParagraph(); flushQuote()
                listItems.append(MarkdownBlock.ListItem(id: listItems.count, marker: item.marker, ordered: item.ordered,
                                                        depth: item.depth, text: inline(item.text)))
                continue
            }
            if !listItems.isEmpty, line.first == " " {
                // Continuation of the previous list item.
                let last = listItems.removeLast()
                var text = last.text
                text.append(AttributedString(" "))
                text.append(inline(trimmed))
                listItems.append(MarkdownBlock.ListItem(id: last.id, marker: last.marker, ordered: last.ordered,
                                                        depth: last.depth, text: text))
                continue
            }
            flushList(); flushQuote()
            paragraph.append(line)
        }
        flushAll()
        return blocks
    }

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
            return ("•", false, depth, String(body.dropFirst(2)))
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

    /// Inline markdown (bold, italic, `code`, links); keeps line breaks.
    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var s = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in s.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                s[run.range].font = ChatStyle.inlineCode
            }
            if run.link != nil {
                s[run.range].foregroundColor = Color.ccxTextLink
                s[run.range].underlineStyle = .single
            }
        }
        return s
    }
}

// MARK: - Syntax highlight

/// Tiny shell / generic highlighter for code wells: strings, `$vars`, comments and shell keywords.
enum SyntaxHighlight {
    private static let keywords: Set<String> = [
        "for", "in", "do", "done", "if", "then", "else", "elif", "fi", "while", "until", "case", "esac", "function",
        "echo", "export", "return", "local", "cd", "let", "const", "var", "import", "from", "def", "class",
    ]

    static func attributed(_ code: String, language: String?) -> AttributedString {
        // Big outputs: highlighting is not worth the cost.
        guard code.utf8.count < 6000 else { return AttributedString(code) }
        var out = AttributedString()
        var i = code.startIndex
        var word = ""
        func flushWord() {
            guard !word.isEmpty else { return }
            var a = AttributedString(word)
            if keywords.contains(word) { a.foregroundColor = Color.ccxTerminalAnsiMagenta }
            out.append(a)
            word = ""
        }
        while i < code.endIndex {
            let c = code[i]
            if c == "\"" || c == "'" {
                flushWord()
                var j = code.index(after: i)
                while j < code.endIndex, code[j] != c {
                    if code[j] == "\\", code.index(after: j) < code.endIndex { j = code.index(after: j) }
                    j = code.index(after: j)
                }
                let end = j < code.endIndex ? code.index(after: j) : j
                var a = AttributedString(String(code[i..<end]))
                a.foregroundColor = Color.ccxTerminalAnsiBrightGreen
                out.append(a)
                i = end
                continue
            }
            if c == "$" {
                flushWord()
                var j = code.index(after: i)
                while j < code.endIndex, code[j].isLetter || code[j].isNumber || code[j] == "_" || code[j] == "{" || code[j] == "}" {
                    j = code.index(after: j)
                }
                var a = AttributedString(String(code[i..<j]))
                a.foregroundColor = Color.ccxTerminalAnsiYellow
                out.append(a)
                i = j
                continue
            }
            if c == "#", word.isEmpty, i == code.startIndex || code[code.index(before: i)].isWhitespace {
                var j = i
                while j < code.endIndex, code[j] != "\n" { j = code.index(after: j) }
                var a = AttributedString(String(code[i..<j]))
                a.foregroundColor = Color.ccxTextTertiary
                out.append(a)
                i = j
                continue
            }
            if c.isLetter || c == "_" || (c.isNumber && !word.isEmpty) {
                word.append(c)
            } else {
                flushWord()
                out.append(AttributedString(String(c)))
            }
            i = code.index(after: i)
        }
        flushWord()
        return out
    }
}
