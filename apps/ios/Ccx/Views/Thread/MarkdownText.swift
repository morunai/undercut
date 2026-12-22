import SwiftUI

/// Block-level markdown for assistant prose, like the Claude app: paragraphs, bullet / numbered lists, headings,
/// quotes, fenced code and rules; inline bold / italic / `code` / links inside each block. Parsed blocks are
/// cached per text, so scrolling a long transcript never re-parses.
struct MarkdownText: View {
    let text: String

    var body: some View { MarkdownBlocksView(blocks: MarkdownCache.blocks(for: text)) }
}

struct MarkdownBlocksView: View {
    let blocks: [MarkdownBlock]

    var body: some View {
        VStack(alignment: .leading, spacing: ChatStyle.blockSpacing) {
            ForEach(blocks) { block in
                BlockView(block: block).transition(.opacity)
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
        case .table(let table):
            MarkdownTableView(table: table)
        case .quote(let s, _):
            Text(s)
                .chatBody()
                .foregroundStyle(Color.ccxTextSecondary)
                .padding(.leading, CCXSpace.s12)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Color.ccxBorderStrong).frame(width: 2)
                }
        case .code(let language, let code):
            CodeBlock(code: code, language: language, header: true)
        case .rule:
            Rectangle().fill(Color.ccxBorderSubtle).frame(height: Metrics.hairline)
                .padding(.vertical, CCXSpace.s4)
        }
    }
}

/// Monospaced code well (also used by the tool sheets). In a reply it has a header: the language, wrap and copy.
struct CodeBlock: View {
    let code: String
    var language: String? = nil
    var header = false
    @State private var wraps: Bool

    init(code: String, language: String? = nil, header: Bool = false) {
        self.code = code
        self.language = language
        self.header = header
        _wraps = State(initialValue: !header || Self.wrapsAtFirst(language))
    }

    /// Commands and prose read on in the next line; code keeps its lines and scrolls sideways.
    static func wrapsAtFirst(_ language: String?) -> Bool {
        guard let language, !language.isEmpty else { return true }
        return ["sh", "bash", "zsh", "shell", "console", "text", "txt", "md", "markdown"].contains(language.lowercased())
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if header {
                HStack(spacing: 0) {
                    Text(language.flatMap { $0.isEmpty ? nil : $0 } ?? "Code").font(ChatStyle.meta).foregroundStyle(ChatStyle.muted).lineLimit(1)
                    Spacer(minLength: CCXSpace.s8)
                    Button { wraps.toggle() } label: {
                        Image(systemName: "text.word.spacing")
                            .font(.system(size: 14))
                            .foregroundStyle(wraps ? Color.ccxTextSecondary : ChatStyle.muted.opacity(0.6))
                            .frame(width: Metrics.minTap, height: Metrics.minTap)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Wrap lines")
                    .accessibilityAddTraits(wraps ? .isSelected : [])
                    CopyButton(text: code)
                }
                .frame(height: 32)
                .padding(.leading, CCXSpace.s16)
                .padding(.trailing, CCXSpace.s4)
                .padding(.top, CCXSpace.s4)
            }
            if wraps {
                text.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            } else {
                ScrollView(.horizontal) { text.fixedSize() }.scrollIndicators(.hidden)
            }
        }
        .well()
    }

    private var text: some View {
        Text(SyntaxHighlight.attributed(code, language: language))
            .font(ChatStyle.code)
            .foregroundStyle(Color.ccxTextPrimary)
            .textSelection(.enabled)
            .padding(.horizontal, CCXSpace.s16)
            .padding(.top, header ? CCXSpace.s4 : CCXSpace.s16)
            .padding(.bottom, header ? 14 : CCXSpace.s16)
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
