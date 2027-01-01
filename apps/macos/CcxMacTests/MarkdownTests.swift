import AppKit
import SwiftUI
import XCTest
@testable import Ccx

final class MarkdownTests: XCTestCase {
    /// A path in the text opens like a link; its full stop, a web address and ordinary slashes are left alone.
    func testPathsOfFilesAreLinks() {
        func links(_ text: String) -> [String] {
            MarkdownParser.inline(text).runs.compactMap { $0.link?.absoluteString.removingPercentEncoding }
        }
        XCTAssertEqual(links("Đọc chữ (tiếng Việt): /Users/me.name/Downloads/store-info.md. App để làm gì"), ["/Users/me.name/Downloads/store-info.md"])
        XCTAssertEqual(links("see /tmp/kế-hoạch.md, ~/notes/todo.md:12 and `docs/PLAN.md`"), ["/tmp/kế-hoạch.md", "~/notes/todo.md:12", "docs/PLAN.md"])
        XCTAssertEqual(links("Open /tmp/a.swift:3:4…"), ["/tmp/a.swift:3:4"])
        XCTAssertEqual(links("[the plan](docs/PLAN.md) at https://example.com/x/y.md"), ["docs/PLAN.md", "https://example.com/x/y.md"])
        for text in ["and/or", "5 km/h. Then", "1/2.5", "/clear", "src/app.ts", "GET /v1/state", "e.g. a/b"] { XCTAssertEqual(links(text), [], text) }
    }

    func testProseAndLists() throws {
        let blocks = MarkdownParser.parse("## Plan\nSee [docs](https://example.com) and `help`.\n- one\n  - two\n\n1. first\n2. second\n---")
        XCTAssertEqual(blocks.count, 5)
        guard case .heading(2, _) = blocks[0].kind, case .paragraph(let prose) = blocks[1].kind,
              case .list(let bullets) = blocks[2].kind, case .list(let numbers) = blocks[3].kind,
              case .rule = blocks[4].kind else { return XCTFail("Unexpected blocks") }
        XCTAssertTrue(prose.runs.contains { $0.link?.host == "example.com" })
        XCTAssertTrue(prose.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        XCTAssertEqual(bullets.map(\.depth), [0, 1])
        XCTAssertEqual(numbers.map(\.marker), ["1.", "2."])
    }

    func testTablePipesAlignmentAndInlineMarkup() {
        let blocks = MarkdownParser.parse("""
        Name | State | Count
        :--- | :---: | ---:
        | A \\| B | **Ready** | 2 |
        C || 3 | extra
        > Draft | reply
        """)
        guard blocks.count == 2, case .table(let table) = blocks[0].kind,
              case .quote = blocks[1].kind else { return XCTFail("Expected a table then a quote") }
        XCTAssertEqual(table.columns, [.leading, .center, .trailing])
        XCTAssertEqual(table.rows.map { $0.map { String($0.characters) } },
                       [["Name", "State", "Count"], ["A | B", "Ready", "2"], ["C", "", "3"]])
        XCTAssertTrue(table.rows[1][1].runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
    }

    /// What skips the inline parser reads exactly as it would have come out of it; what it would change never skips it.
    func testPlainTextSkipsTheInlineParserOnlyWhenItWouldChangeNothing() throws {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let plain = ["The total follows the cart.", "  spaces around  ", "a\nb\n\n c  \nd", "tab\there", "", " ", "1. first", "# no heading", "- dash", "> q",
                     "a - b (c), d; e? \"q\" 'r' 5% + 3 = 8 / 2", "Dự án mới — xong…", "👩‍👩‍👧 🏳️‍🌈", "\u{00a0}", "a|b", "$x {y} ^ #5", "a\n===", "ww. new web"]
        for text in plain {
            XCTAssertTrue(MarkdownParser.isPlain(text), text)
            XCTAssertEqual(MarkdownParser.inline(text), try AttributedString(markdown: text, options: options), text)
        }
        for text in ["**b**", "_i_", "`c`", "[a](b)", "<b>", "&amp;", "\\*", "~~s~~", "www.example.com", "see WWW.example.com", "http://x.com", "me@x.com",
                     "a\r\nb", "nul\0", "![i](u)"] {
            XCTAssertFalse(MarkdownParser.isPlain(text), text)
        }
        // Every printable ASCII character between letters and on its own.
        for c in (32...126).map({ String(UnicodeScalar($0)!) }) {
            for text in [c, "a\(c)b", "\(c)\(c)a\(c)\(c)", "a \(c) b"] where MarkdownParser.isPlain(text) {
                XCTAssertEqual(AttributedString(text), try AttributedString(markdown: text, options: options), text)
            }
        }
    }

    /// Long replies are parsed ahead, off the main actor; the view then finds the very same blocks.
    func testLongRepliesAreParsedAhead() async {
        let long = PerformanceTests.markdown(bytes: 4_000) + UUID().uuidString
        let message = Fixtures.decode(TranscriptMessage.self, ["kind": "assistant_text", "uuid": "u", "sessionId": "s", "ts": 1, "text": long])
        XCTAssertFalse(MarkdownCache.isReady(long))
        await MarkdownCache.prepareOffMain([message])
        XCTAssertTrue(MarkdownCache.isReady(long))
        XCTAssertEqual(MarkdownCache.blocks(for: long).count, MarkdownParser.parse(long).count)
    }

    /// A cell that wraps makes its row taller, instead of spilling its second line over the next row.
    @MainActor func testWrappedTableCellGrowsItsRow() {
        func height(_ cell: String) -> CGFloat {
            guard case .table(let table) = MarkdownParser.parse("A | B\n--- | ---\n\(cell) | x\ny | z").first?.kind
            else { XCTFail("Not a table"); return 0 }
            let view = NSHostingView(rootView: MarkdownTableView(table: table).frame(width: 600))
            view.layoutSubtreeIfNeeded()
            return view.fittingSize.height
        }
        let short = height("one line")
        let long = height(String(repeating: "a long cell that wraps ", count: 24))
        XCTAssertGreaterThan(long, short + 60, "short \(short), long \(long)")
    }

    /// Long cells wrap where the chat is too narrow for them; only too many columns make a table scroll.
    @MainActor func testTableFitsTheWidthThereIs() {
        XCTAssertEqual(TableLayout.widths(natural: [100, 200], fitting: 700), [100, 200])
        XCTAssertEqual(TableLayout.widths(natural: [900, 100, 600], fitting: 700), [300, 100, 300])
        func scrolls(_ columns: Int) -> Bool {
            let row = Array(repeating: "a long cell that says what was changed in there", count: columns).joined(separator: " | ")
            guard case .table(let table) = MarkdownParser.parse("\(row)|\n\(String(repeating: "---|", count: columns))\n\(row)|\nshort|").first?.kind
            else { XCTFail("Not a table"); return false }
            let view = NSHostingView(rootView: MarkdownTableView(table: table).frame(width: 700))
            view.frame.size = CGSize(width: 700, height: 400)
            view.layoutSubtreeIfNeeded()
            func hasScroll(_ view: NSView) -> Bool { view is NSScrollView || view.subviews.contains(where: hasScroll) }
            return hasScroll(view)
        }
        XCTAssertFalse(scrolls(4))
        XCTAssertTrue(scrolls(9))
    }

    private static let prose = """
    First a paragraph that is long enough to need a second line at the width it has here, with **bold** words and `code` in it.

    ## What changed

    1. The first point, which also goes on for so long that it needs more than the one line there is for it in here
    2. The second point
       - One below it

    The last [paragraph](https://example.com).
    """

    @MainActor private func hosted(_ view: some View) -> NSHostingView<AnyView> {
        let host = NSHostingView(rootView: AnyView(view.font(.system(size: 14)).foregroundStyle(Chrome.textPrimary).textSelection(.enabled)
            .frame(width: 480).background(Color.ccxSurfaceBase)))
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame.size = host.fittingSize
        host.layoutSubtreeIfNeeded()
        return host
    }

    @MainActor private func proseView(in view: NSView) -> ProseTextView? {
        view as? ProseTextView ?? view.subviews.lazy.compactMap { self.proseView(in: $0) }.first
    }

    /// A selection goes on from one paragraph or list item to the next, and what it copies reads like the reply.
    @MainActor func testASelectionCrossesParagraphsAndListItems() throws {
        let host = hosted(MarkdownBlocksView(blocks: MarkdownParser.parse(Self.prose)))
        let view = try XCTUnwrap(proseView(in: host))
        view.selectAll(nil)
        let board = NSPasteboard(name: NSPasteboard.Name("ccx-test-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        XCTAssertTrue(view.writeSelection(to: board, types: view.writablePasteboardTypes))
        let copied = try XCTUnwrap(board.string(forType: .string))
        XCTAssertTrue(copied.hasPrefix("First a paragraph"), copied)
        XCTAssertTrue(copied.contains("\nWhat changed\n1. The first point"), copied)
        XCTAssertTrue(copied.contains("\n2. The second point\n"), copied)
        XCTAssertTrue(copied.hasSuffix("The last paragraph."), copied)

        var opened: URL?
        view.open = { opened = $0 }
        let link = try XCTUnwrap(view.textStorage?.attribute(.link, at: (view.string as NSString).range(of: "paragraph", options: .backwards).location, effectiveRange: nil))
        XCTAssertTrue(view.textView(view, clickedOnLink: link, at: 0))
        XCTAssertEqual(opened?.host(), "example.com")

        // One paragraph alone, a table and code keep their own views.
        XCTAssertNil(proseView(in: hosted(MarkdownBlocksView(blocks: MarkdownParser.parse("One paragraph.")))))
        XCTAssertEqual(MarkdownBlocksView.parts(MarkdownParser.parse("a\n\nb\n\n```\nc\n```\n\nd\n\ne"), joined: true).map(\.blocks.count), [2, 1, 2])
    }

    /// When a reply is finished its text must not move: as high as it was while it was being written.
    @MainActor func testJoinedTextIsAsHighAsItsParts() throws {
        for (name, text) in ["all": Self.prose, "paragraphs": "One line.\n\nAnother line.\n\nA third.", "list": "- a\n- b\n- c"] {
            let blocks = MarkdownParser.parse(text)
            let live = hosted(MarkdownBlocksView(blocks: blocks, fadesIn: true)), done = hosted(MarkdownBlocksView(blocks: blocks))
            XCTAssertEqual(live.frame.height, done.frame.height, accuracy: 3, name)
            guard let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"] else { continue }
            for (kind, view) in ["live": live, "done": done] {
                let window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.contentView = view
                RunLoop.main.run(until: Date() + 0.6)
                let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: rep)
                try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appending(path: "prose-\(name)-\(kind).png"))
                window.close()
            }
        }
    }

    func testInvalidTablesRemainProse() {
        for input in ["a | b\n| --- |", "a | b\n--- | :abc:", "a \\| b\n| --- |"] {
            guard case .paragraph = MarkdownParser.parse(input).first?.kind else { return XCTFail(input) }
        }
    }

    func testCodeCopyKeepsWhitespaceAndInnerFences() {
        let blocks = MarkdownParser.parse("````md\n  indented\n```\n\n````\n~~~\n  unfinished")
        guard blocks.count == 2, case .code("md", let first) = blocks[0].kind,
              case .code(nil, let second) = blocks[1].kind else { return XCTFail("Expected two code blocks") }
        XCTAssertEqual(first, "  indented\n```\n")
        XCTAssertEqual(second, "  unfinished")
    }

    func testQuoteCopyStripsOnlyMarkerAndOptionalSpace() {
        let blocks = MarkdownParser.parse("> **Hello**,\r\n>\r\n>   two spaces\n>no space\n\n> next")
        guard blocks.count == 2, case .quote(_, let first) = blocks[0].kind,
              case .quote(_, let second) = blocks[1].kind else { return XCTFail("Expected two drafts") }
        XCTAssertEqual(first, "**Hello**,\n\n  two spaces\nno space")
        XCTAssertEqual(second, "next")
    }

    func testCodeUnderAListItemLosesTheItemsIndentation() {
        let blocks = MarkdownParser.parse("1. Install:\n\n   ```bash\n   bun install\n     --frozen\n ls\n   ```\n\n2. Run")
        guard blocks.count == 3, case .list(let first) = blocks[0].kind, case .code("bash", let code) = blocks[1].kind,
              case .list(let second) = blocks[2].kind else { return XCTFail("Expected list, code, list") }
        XCTAssertEqual(code, "bun install\n  --frozen\nls")
        XCTAssertEqual((first + second).map(\.marker), ["1.", "2."])
    }

    func testBlankLinesInsideAList() {
        func lists(_ text: String) -> [[String]?] {
            MarkdownParser.parse(text).map { if case .list(let items) = $0.kind { items.map { String($0.text.characters) } } else { nil } }
        }
        XCTAssertEqual(lists("- a\n\n- b\n\n\n- c"), [["a", "b", "c"]])
        XCTAssertEqual(lists("- a\n\n  more\n  text"), [["a\nmore text"]])
        XCTAssertEqual(lists("1. a\n\n   - x\n\n2. b"), [["a", "x", "b"]])
        XCTAssertEqual(lists("- a\n\n1. b"), [["a"], ["b"]], "another kind of list")
        XCTAssertEqual(lists("- a\n\ntext"), [["a"], nil])
        XCTAssertEqual(lists("- a\n\n"), [["a"]])
    }

    func testTaskItemsAndFenceInfo() {
        guard case .list(let items) = MarkdownParser.parse("- [ ] todo\n- [x] done\n- [link](a)").first?.kind else { return XCTFail("No list") }
        XCTAssertEqual(items.map(\.marker), ["☐", "☑", "•"])
        XCTAssertEqual(items.map { String($0.text.characters) }, ["todo", "done", "link"])
        guard case .code("ts", "x") = MarkdownParser.parse("```ts title=\"a.ts\"\nx\n```").first?.kind else { return XCTFail("Not ts") }
    }
}
