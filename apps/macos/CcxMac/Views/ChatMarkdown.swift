import SwiftUI

/// Markdown drawn as in a chat reply (also the Markdown pane beside a terminal). Sized by `chatScale` around a
/// 14 pt body font set by the caller.
struct MarkdownBody: View {
    let markdown: String
    /// Of its text, before `chatScale`.
    var size: CGFloat = 14
    var color = Chrome.textPrimary

    var body: some View { MarkdownBlocksView(blocks: MarkdownCache.blocks(for: markdown), size: size, color: color) }
}

struct MarkdownBlocksView: View {
    @Environment(\.chatScale) private var k
    let blocks: [MarkdownBlock]
    /// Claude has finished it: only then is it worth colouring the code.
    var settled = true
    /// It is being written: its blocks appear one after the other.
    var fadesIn = false
    var size: CGFloat = 14
    var color = Chrome.textPrimary

    /// Paragraphs, headings and lists that follow each other are one text, so that a selection goes on from one to the
    /// next. Not while it is being written: each block fades in by itself then.
    struct Part: Identifiable {
        var blocks: [MarkdownBlock]
        var id: Int { blocks[0].id }
    }

    static func parts(_ blocks: [MarkdownBlock], joined: Bool) -> [Part] {
        var parts: [Part] = []
        for block in blocks {
            if joined, isProse(block.kind), let last = parts.last?.blocks.last, isProse(last.kind) {
                parts[parts.count - 1].blocks.append(block)
            } else {
                parts.append(Part(blocks: [block]))
            }
        }
        return parts
    }

    private static func isProse(_ kind: MarkdownBlock.Kind) -> Bool {
        switch kind {
        case .paragraph, .heading, .list: true
        default: false
        }
    }

    /// One paragraph or heading alone is selected as a whole anyway, and a `Text` is cheaper.
    static func needsOneText(_ part: Part) -> Bool {
        if part.blocks.count > 1 { return true }
        if case .list(let items) = part.blocks[0].kind { return items.count > 1 }
        return false
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 13 * k) {
            ForEach(Self.parts(blocks, joined: !fadesIn)) { part in
                let block = part.blocks[0]
                Group {
                    if !fadesIn, Self.needsOneText(part) {
                        ProseText(text: ProseText.text(part.blocks, size: size * k, scale: k, color: NSColor(color)))
                    } else {
                        render(block.kind)
                    }
                }
                .padding(.top, block.id > 0 && isHeading(block.kind) ? 8 * k : 0).modifier(FadeIn(isOn: fadesIn))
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

/// Several paragraphs as one text. A `Text` for each looks the same, but a selection ends where a `Text` ends.
struct ProseText: NSViewRepresentable {
    let text: NSAttributedString

    func makeNSView(context: Context) -> ProseTextView { ProseTextView() }

    func updateNSView(_ view: ProseTextView, context: Context) {
        let openURL = context.environment.openURL
        view.open = { openURL($0) }
        view.show(text)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ProseTextView, context: Context) -> CGSize? {
        nsView.show(text)
        return nsView.size(fitting: proposal.width ?? .greatestFiniteMagnitude)
    }

    /// The text of the blocks, with the distances `MarkdownBlocksView` has between them.
    static func text(_ blocks: [MarkdownBlock], size: CGFloat, scale k: CGFloat, color: NSColor) -> NSAttributedString {
        let out = NSMutableAttributedString()
        func add(_ text: NSAttributedString, lineSpacing: CGFloat, before: CGFloat = 0, after: CGFloat, indent: (CGFloat, CGFloat)? = nil) {
            let style = NSMutableParagraphStyle()
            style.lineSpacing = lineSpacing
            if let (marker, start) = indent {
                style.tabStops = [NSTextTab(textAlignment: .right, location: marker), NSTextTab(textAlignment: .left, location: start)]
                style.headIndent = start
            }
            let part = NSMutableAttributedString(attributedString: text)
            part.append(NSAttributedString(string: "\n", attributes: [.font: NSFont.systemFont(ofSize: size)]))
            part.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: part.length))
            // Only the last line has the distance to the next block below it: a block may hold line breaks.
            let string = part.string as NSString
            let first = string.paragraphRange(for: NSRange(location: 0, length: 0))
            let last = string.paragraphRange(for: NSRange(location: part.length - 1, length: 0))
            func change(_ range: NSRange, _ edit: (NSMutableParagraphStyle) -> Void) {
                let old = part.attribute(.paragraphStyle, at: range.location, effectiveRange: nil) as? NSParagraphStyle
                guard let new = (old ?? style).mutableCopy() as? NSMutableParagraphStyle else { return }
                edit(new)
                part.addAttribute(.paragraphStyle, value: new, range: range)
            }
            if indent != nil, last.location > first.location {
                change(NSRange(location: NSMaxRange(first), length: part.length - NSMaxRange(first))) { $0.firstLineHeadIndent = $0.headIndent }
            }
            if before > 0, out.length > 0 { change(first) { $0.paragraphSpacingBefore = before } }
            change(last) { $0.paragraphSpacing = after - lineSpacing }
            out.append(part)
        }
        for block in blocks {
            switch block.kind {
            case .paragraph(let text):
                add(styled(text, size: size, color: color), lineSpacing: 6 * k, after: 13 * k)
            case .heading(let level, let text):
                add(styled(text, size: (level == 1 ? 20 : level == 2 ? 17 : 15) * k, weight: .semibold, color: color),
                    lineSpacing: 3 * k, before: 8 * k, after: 13 * k)
            case .list(let items):
                for item in items {
                    let font = NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
                    let marker = NSAttributedString(string: item.marker, attributes: [.font: font, .foregroundColor: NSColor(Chrome.textTertiary)])
                    let line = NSMutableAttributedString(string: "\t", attributes: [.font: font])
                    line.append(marker)
                    line.append(NSAttributedString(string: "\t", attributes: [.font: font]))
                    line.append(styled(item.text, size: size, color: color))
                    let end = CGFloat(item.depth) * 18 + max(14, marker.size().width.rounded(.up))
                    add(line, lineSpacing: 6 * k, after: (item.id == items.last?.id ? 13 : 7) * k, indent: (end, end + 8))
                }
            default:
                break
            }
        }
        if out.length > 0 { out.deleteCharacters(in: NSRange(location: out.length - 1, length: 1)) }
        return out
    }

    private static func styled(_ text: AttributedString, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor) -> NSAttributedString {
        let out = NSMutableAttributedString()
        for run in text.runs {
            let intent = run.inlinePresentationIntent ?? []
            let weight = intent.contains(.stronglyEmphasized) ? NSFont.Weight.bold : weight
            var font = intent.contains(.code) ? NSFont.monospacedSystemFont(ofSize: size, weight: weight) : .systemFont(ofSize: size, weight: weight)
            if intent.contains(.emphasized) { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
            var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: run.foregroundColor.map { NSColor($0) } ?? color]
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if run.underlineStyle != nil { attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue }
            if let back = run.backgroundColor { attributes[.backgroundColor] = NSColor(back) }
            if let link = run.link { attributes[.link] = link }
            out.append(NSAttributedString(string: String(text[run.range].characters), attributes: attributes))
        }
        return out
    }
}

final class ProseTextView: NSTextView, NSTextViewDelegate {
    var open: ((URL) -> Void)?
    private var measured: (width: CGFloat, size: CGSize)?

    convenience init() {
        let storage = NSTextStorage(), layout = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        storage.addLayoutManager(layout)
        layout.addTextContainer(container)
        self.init(frame: .zero, textContainer: container)
        isEditable = false
        isSelectable = true
        drawsBackground = false
        textContainerInset = .zero
        isVerticallyResizable = false
        isHorizontallyResizable = false
        container.widthTracksTextView = false
        // The links look as `MarkdownParser` made them.
        linkTextAttributes = [.cursor: NSCursor.pointingHand]
        delegate = self
    }

    // The text system is the one made above, which its views keep.
    override init(frame: NSRect, textContainer: NSTextContainer?) { super.init(frame: frame, textContainer: textContainer) }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func show(_ text: NSAttributedString) {
        guard let textStorage, !textStorage.isEqual(to: text) else { return }
        textStorage.setAttributedString(text)
        measured = nil
    }

    func size(fitting width: CGFloat) -> CGSize {
        if let measured, measured.width == width { return measured.size }
        guard let textContainer, let layoutManager else { return .zero }
        textContainer.size = CGSize(width: width, height: .greatestFiniteMagnitude)
        layoutManager.ensureLayout(for: textContainer)
        let used = layoutManager.usedRect(for: textContainer)
        let size = CGSize(width: min(width, used.maxX.rounded(.up)), height: used.maxY.rounded(.up))
        measured = (width, size)
        return size
    }

    override func setFrameSize(_ new: NSSize) {
        super.setFrameSize(new)
        // SwiftUI may ask for other widths after the one it takes.
        if let measured, measured.size.width != new.width { _ = size(fitting: new.width) }
    }

    func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
        guard let link = link as? URL else { return false }
        open?(link)
        return true
    }

    // As with every other text: a click elsewhere ends the selection.
    override func resignFirstResponder() -> Bool {
        guard super.resignFirstResponder() else { return false }
        setSelectedRange(NSRange(location: 0, length: 0))
        return true
    }

    /// Without a selection the menu is the message's.
    override func menu(for event: NSEvent) -> NSMenu? { selectedRange().length > 0 ? super.menu(for: event) : nil }

    /// Keys scroll the chat, but for those that change the selection.
    override func keyDown(with event: NSEvent) {
        if event.modifierFlags.contains(.shift), selectedRange().length > 0 { super.keyDown(with: event) } else { nextResponder?.keyDown(with: event) }
    }

    override var writablePasteboardTypes: [NSPasteboard.PasteboardType] { [.string] }

    override func writeSelection(to pasteboard: NSPasteboard, type: NSPasteboard.PasteboardType) -> Bool {
        pasteboard.setString(Self.plain((string as NSString).substring(with: selectedRange())), forType: .string)
    }

    /// The tabs only place a list's markers.
    static func plain(_ text: String) -> String {
        text.replacing(/(^|\n)\t([^\t\n]+)\t/) { "\($0.1)\($0.2) " }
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
