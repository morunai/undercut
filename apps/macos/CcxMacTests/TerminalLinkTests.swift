import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

/// Links with the address behind their text (OSC 8), as Claude Code prints a Markdown link.
@MainActor
final class TerminalLinkTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appending(path: "link-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root.appending(path: "docs"), withIntermediateDirectories: true)
        for f in ["docs/PLAN.md", "docs/kế hoạch.md", "docs/a#b.md", "main.ts"] { try Data().write(to: root.appending(path: f)) }
    }

    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    private func link(_ address: String, _ text: String) -> String { "\u{1b}]8;id=tmux1;\(address)\u{1b}\\\(text)\u{1b}]8;;\u{1b}\\" }

    private func makeView(_ text: String) -> CcxTerminalView {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 800, height: 400))
        view.fileFolders = { [root] in [root!.path] }
        view.feed(text: text)
        return view
    }

    private func menu(_ view: CcxTerminalView, col: Int, row: Int = 0) -> NSMenu {
        view.contextMenu(at: CGPoint(x: (CGFloat(col) + 0.5) * view.cellSize.width,
                                     y: view.bounds.height - (CGFloat(row) + 0.5) * view.cellSize.height))
    }

    func testTheMenuUsesTheAddressBehindTheText() throws {
        let view = makeView("\(link("docs/PLAN.md#L3", "the plan")) \(link("https://example.com/a;b", "main.ts")) plain")
        XCTAssertEqual(menu(view, col: 2).items.prefix(3).map(\.title), ["Open “PLAN.md”", "Show in Finder", "Copy Path"])
        var shown: URL?
        view.showInFinder = { shown = $0 }
        menu(view, col: 2).performActionForItem(at: 1)
        XCTAssertEqual(shown?.lastPathComponent, "PLAN.md")
        XCTAssertEqual(menu(view, col: 11).items.prefix(2).map(\.title), ["Open Link", "Copy Link"], "not the file its text names")
        XCTAssertEqual(menu(view, col: 18).items.first?.title, "Copy")
    }

    func testCommandClickGetsTheWholeAddress() throws {
        let view = makeView(link("https://example.com/a;b/đ", "web"))
        view.linkHighlightMode = .alwaysWithModifier
        XCTAssertEqual(view.linkForClick(at: Position(col: 1, row: 0), hasCommandModifier: true)?.link, "https://example.com/a;b/đ")
        XCTAssertNil(view.linkForClick(at: Position(col: 1, row: 0), hasCommandModifier: false))
    }

    /// A path at the end of a sentence: the full stop is not part of it.
    func testAPathBeforeAFullStopOpens() throws {
        let path = root.appending(path: "docs/PLAN.md").path
        for end in [".", ". Xem", ", rồi", ":", "…", "; "] {
            let view = makeView("- (tiếng Việt): \(path)\(end)")
            let col = 17 + path.count - 6, at = Position(col: col % view.terminal.cols, row: col / view.terminal.cols)
            let link = try XCTUnwrap(view.terminal.linkMatch(at: .buffer(at), mode: .explicitAndImplicit)?.text, end)
            XCTAssertEqual(MarkdownLink.file(for: link, in: [])?.lastPathComponent, "PLAN.md", end)
        }
    }

    func testAFileThatIsNotMarkdownIsShownInFinder() {
        let session = TerminalSession(target: .thread("t"), api: FakeAPI(), settings: TerminalSettings(defaults: scratchDefaults()))
        defer { session.close() }
        var shown: [String] = [], asked: [String] = []
        session.view.fileFolders = { [root] in [root!.path] }
        session.view.showInFinder = { shown.append($0.lastPathComponent) }
        session.openLink = { asked.append($0); return $0.hasSuffix(".md") }
        session.requestOpenLink(source: session.view, link: "main.ts:3", params: [:])
        session.requestOpenLink(source: session.view, link: root.appending(path: "main.ts").absoluteString, params: [:])
        session.requestOpenLink(source: session.view, link: "docs/PLAN.md", params: [:])
        XCTAssertEqual(shown, ["main.ts", "main.ts"])
        XCTAssertEqual(asked.count, 3)
    }

    func testAddressesNameFiles() {
        func markdown(_ s: String) -> String? { MarkdownLink.file(for: s, in: [root.path])?.lastPathComponent }
        XCTAssertEqual(markdown("docs/PLAN.md#steps"), "PLAN.md")
        XCTAssertEqual(markdown("docs/k%E1%BA%BF%20ho%E1%BA%A1ch.md#L3"), "kế hoạch.md")
        XCTAssertEqual(markdown("docs/kế hoạch.md"), "kế hoạch.md")
        XCTAssertEqual(markdown("docs/a#b.md"), "a#b.md")
        XCTAssertNil(markdown("https://example.com/docs/PLAN.md"))
        XCTAssertNil(TerminalPath.file(linked: "https://main.ts", folders: [root.path]))
        XCTAssertEqual(TerminalPath.file(linked: "main.ts:12", folders: [root.path])?.lastPathComponent, "main.ts")
    }

    /// Claude repaints its screen all day: the same link keeps its code, and links gone from the screen give theirs back.
    func testLinksNeverRunOut() {
        let view = makeView("")
        let t = view.getTerminal()
        func code() -> UInt16 { t.getLine(row: 0)![0].payload.code }
        view.feed(text: "\u{1b}[?1049h\u{1b}[H" + link("docs/PLAN.md", "x"))
        let first = code()
        view.feed(text: "\u{1b}[H" + link("docs/PLAN.md", "x"))
        XCTAssertEqual(code(), first)
        for i in 0..<70_000 { view.feed(text: "\u{1b}[H" + link("https://example.com/\(i)", "x")) }
        XCTAssertEqual(t.link(at: .screen(Position(col: 0, row: 0)), mode: .explicitOnly), "https://example.com/69999")
        view.feed(text: "\u{1b}[H" + link("docs/PLAN.md", "x"))
        XCTAssertEqual(t.link(at: .screen(Position(col: 0, row: 0)), mode: .explicitOnly), "docs/PLAN.md")
    }
}
