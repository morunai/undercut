import SwiftUI

/// Markdown drawn as in a chat reply (also the Markdown pane beside a terminal). Sized by `chatScale` around a
/// 14 pt body font set by the caller.
struct MarkdownBody: View {
    let markdown: String

    var body: some View { MarkdownBlocksView(blocks: MarkdownCache.blocks(for: markdown)) }
}

struct MarkdownBlocksView: View {
    @Environment(\.chatScale) private var k
    let blocks: [MarkdownBlock]
    /// Claude has finished it: only then is it worth colouring the code.
    var settled = true
    /// Its blocks appear one after the other.
    var fadesIn = false

    var body: some View {
        VStack(alignment: .leading, spacing: 13 * k) {
            ForEach(blocks) { block in
                render(block.kind).padding(.top, block.id > 0 && isHeading(block.kind) ? 8 * k : 0).modifier(FadeIn(isOn: fadesIn))
            }
        }
        .lineSpacing(6 * k)
        .tint(Color.ccxTextLink)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func isHeading(_ kind: MarkdownBlock.Kind) -> Bool {
        if case .heading = kind { true } else { false }
    }

    @ViewBuilder private func render(_ kind: MarkdownBlock.Kind) -> some View {
        switch kind {
        case .paragraph(let text):
            Text(text)
        case .heading(let level, let text):
            Text(text).font(.system(size: (level == 1 ? 20 : level == 2 ? 17 : 15) * k, weight: .semibold)).lineSpacing(3 * k)
        case .list(let items):
            VStack(alignment: .leading, spacing: 7 * k) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.marker).monospacedDigit().foregroundStyle(Chrome.textTertiary).frame(minWidth: 14, alignment: .trailing)
                        Text(item.text)
                    }
                    .padding(.leading, CGFloat(item.depth) * 18)
                }
            }
        case .table(let table):
            MarkdownTableView(table: table).lineSpacing(3)
        case .quote(let text, let source):
            HStack(alignment: .top) {
                Text(text).foregroundStyle(Chrome.textSecondary).frame(maxWidth: .infinity, alignment: .leading)
                ChatCopy(text: source, help: "Copy quote")
            }
            .padding(.leading, 14)
            .overlay(alignment: .leading) { Capsule().fill(Color.ccxBorderStrong).frame(width: 2) }
        case .code(let language, let code):
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(language ?? "Code").font(.system(size: 11 * k)).foregroundStyle(Chrome.textTertiary)
                    Spacer()
                    ChatCopy(text: code, help: "Copy code")
                }
                CodeText(code: code, language: settled ? language : nil, size: 12.5 * k)
            }
            .padding(.leading, 14).padding(.trailing, 10).padding(.top, 6).padding(.bottom, 12)
            .modifier(ChatWell())
        case .rule:
            Divider()
        }
    }
}

/// The one box of the chat: code, a step's output, a plan.
struct ChatWell: ViewModifier {
    func body(content: Content) -> some View {
        content.frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.ccxChatWell, in: .rect(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Chrome.hairline))
    }
}

struct CodeText: View {
    let code: String
    let language: String?
    let size: CGFloat

    var body: some View {
        Group {
            if let language, !["text", "txt", "plaintext", "md", "markdown", "diff"].contains(language.lowercased()) {
                Text(SyntaxHighlight.attributed(code, language: language))
            } else {
                Text(verbatim: code)
            }
        }
        .font(.system(size: size, design: .monospaced)).lineSpacing(size * 0.25)
    }
}

struct ChatCopy: View {
    @Environment(\.chatScale) private var k
    let text: String
    let help: String
    @State private var copied = false
    /// Another one in tests.
    static var pasteboard = NSPasteboard.general

    var body: some View {
        Button {
            copy(text, to: Self.pasteboard)
            copied = true
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11 * k, weight: .medium))
                .foregroundStyle(copied ? Color.ccxStatusDoneDot : Chrome.textTertiary)
                .frame(width: 20 * k, height: 20 * k)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(copied ? "Copied" : help)
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
        }
    }
}

/// Content taller than `limit` shows its start, fading into `fade`, with a button for the rest.
struct Clamped<Content: View>: View {
    @Environment(\.chatScale) private var k
    @Environment(ChatEnd.self) private var end: ChatEnd?
    let height: CGFloat
    let limit: CGFloat
    let fade: Color
    let more: String
    /// Until it is measured: whether it looks too tall.
    let looksLong: Bool
    @ViewBuilder let content: Content
    @State private var isLong: Bool?
    @State private var open = false

    var body: some View {
        let long = isLong ?? looksLong
        VStack(alignment: .leading, spacing: 6) {
            content
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: Bool.self) { [limit, k] in $0.size.height >= limit * k } action: { isLong = $0 }
                .frame(height: long && !open ? height * k : nil, alignment: .top)
                .clipped()
                .overlay(alignment: .bottom) {
                    if long && !open {
                        LinearGradient(colors: [fade.opacity(0), fade], startPoint: .top, endPoint: .bottom)
                            .frame(height: 36 * k).allowsHitTesting(false)
                    }
                }
            if long {
                Button(open ? "Show less" : more) {
                    end?.rowOpens()
                    open.toggle()
                }
                .buttonStyle(.plain).font(.system(size: 12 * k, weight: .medium)).foregroundStyle(Chrome.textSecondary)
                .accessibilityIdentifier("chat.showMore")
            }
        }
    }
}
