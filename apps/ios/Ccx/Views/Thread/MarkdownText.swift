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
    /// Claude still writes the last one.
    var isGrowing = false

    var body: some View {
        VStack(alignment: .leading, spacing: ChatStyle.blockSpacing) {
            ForEach(blocks) { block in
                BlockView(block: block, isGrowing: isGrowing && block.id == blocks.last?.id).transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct BlockView: View {
    let block: MarkdownBlock
    let isGrowing: Bool

    var body: some View {
        switch block.kind {
        case .paragraph(let s):
            Text(s).chatBody()
        case .heading(let level, let s):
            Text(s)
                .font(level <= 1 ? .title3.weight(.semibold) : level == 2 ? .headline : .body.weight(.semibold))
                .foregroundStyle(Color.ccxTextPrimary)
                .lineSpacing(ChatStyle.lineSpacing)
                .padding(.top, ChatStyle.blockSpacing / 2)
        case .list(let items):
            let widest = items.lazy.filter(\.ordered).map(\.marker).max { $0.count < $1.count } ?? ""
            VStack(alignment: .leading, spacing: ChatStyle.listItemSpacing) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 0) {
                        Group {
                            if item.ordered {
                                // As wide as the list's widest number ("10."), on one line, so the texts start in line.
                                ZStack(alignment: .leading) {
                                    Text(widest).padding(.trailing, CCXSpace.s6).hidden()
                                    Text(item.marker)
                                }
                                .font(ChatStyle.body.monospacedDigit())
                                .fixedSize()
                            } else if item.marker != "•" {
                                Text(item.marker).font(ChatStyle.body.monospacedDigit())
                            } else {
                                // A solid dot, like the Claude app (the "•" glyph is too light at 17 pt).
                                Text("●").font(.system(size: 7))
                                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                            }
                        }
                        .foregroundStyle(Color.ccxTextPrimary)
                        .frame(minWidth: ChatStyle.listMarkerWidth, alignment: item.ordered ? .leading : .center)
                        .padding(.trailing, ChatStyle.listMarkerGap)
                        Text(item.text).chatBody()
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
            CodeBlock(code: code, language: language, header: true, isGrowing: isGrowing)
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
    var isGrowing = false
    @State private var wraps: Bool

    init(code: String, language: String? = nil, header: Bool = false, isGrowing: Bool = false) {
        self.code = code
        self.language = language
        self.header = header
        self.isGrowing = isGrowing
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
        Text(SyntaxHighlight.attributed(code, language: language, cached: !isGrowing))
            .font(ChatStyle.code)
            .foregroundStyle(Color.ccxTextPrimary)
            .textSelection(.enabled)
            .padding(.horizontal, CCXSpace.s16)
            .padding(.top, header ? CCXSpace.s4 : CCXSpace.s16)
            .padding(.bottom, header ? 14 : CCXSpace.s16)
    }
}

extension Text {
    /// Assistant / prompt prose: 17 pt with the Claude app's leading.
    func chatBody() -> some View {
        font(ChatStyle.body)
            .foregroundStyle(Color.ccxTextPrimary)
            .tint(Color.ccxTextLink)
            .lineSpacing(ChatStyle.lineSpacing)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
    }
}
