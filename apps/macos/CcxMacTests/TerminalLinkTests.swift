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

    /// A plain click: on what the program shows as a link, not on every path it prints.
    func testAPlainClickOpensWhatIsShownAsALink() {
        let u = "\u{1b}[4m", off = "\u{1b}[24m"
        let view = makeView("\(link("docs/PLAN.md", "plan")) \(u)main.ts\(off) \(u)docs/gone.md\(off) \(u)important\(off) main.ts")
        func click(_ col: Int) -> String? {
            view.programLink(at: CGPoint(x: (CGFloat(col) + 0.5) * view.cellSize.width, y: view.bounds.height - 0.5 * view.cellSize.height))
        }
        XCTAssertEqual(click(1), "docs/PLAN.md")
        XCTAssertEqual(click(6), root.appending(path: "main.ts").path)
        XCTAssertEqual(click(15), "docs/gone.md", "said to be missing, not ignored")
        XCTAssertNil(click(29), "an underlined word")
        XCTAssertNil(click(38), "a path without an underline takes ⌘")
        XCTAssertNil(click(4))
    }

    /// Claude works in a repository below the folder its thread was started in.
    func testAPathIsLookedForWhereClaudeWorksNow() async throws {
        let repo = root.appending(path: "repo")
        for d in ["repo/.git", "repo/src", "repo/notes"] { try FileManager.default.createDirectory(at: root.appending(path: d), withIntermediateDirectories: true) }
        for f in ["repo/src/app.ts", "repo/notes/a.md"] { try Data().write(to: root.appending(path: f)) }
        XCTAssertEqual(CodeEditor.upToCheckout(repo.appending(path: "src").path), [repo.appending(path: "src").path, repo.path])
        XCTAssertEqual(CodeEditor.upToCheckout(root.path), [root.path])

        let api = FakeAPI()
        api.healthResult = HealthInfo(version: "1", capabilities: ["thread.folder"])
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: scratchDefaults())
        await model.daemon.refreshHealth()
        api.folderResult = repo.appending(path: "src").path
        var opened: [String] = []
        model.openText = { file, line in opened.append("\(file.lastPathComponent):\(line ?? 0)"); return true }
        func until(_ done: () -> Bool) async throws { for _ in 0..<100 where !done() { try await Task.sleep(for: .milliseconds(20)) } }
        model.openPath("src/app.ts:12", ofThread: "t1")
        try await until { !opened.isEmpty }
        XCTAssertEqual(opened, ["app.ts:12"])
        model.openPath("notes/a.md", ofThread: "t1")
        try await until { model.peekFile != nil }
        XCTAssertEqual(model.peekFile.map { ($0 as NSString).lastPathComponent }, "a.md")
        model.openPath("docs/none.md", ofThread: "t1")
        try await until { model.store.toast != nil }
        XCTAssertEqual(model.store.toast?.message, "File not found: docs/none.md")
    }

    func testWhatOpensInTheEditor() throws {
        for f in ["a.yml", "Dockerfile", "a.sh", "a.astro"] { try Data().write(to: root.appending(path: f)) }
        for (f, takes) in [("main.ts", true), ("a.yml", true), ("Dockerfile", true), ("a.sh", true), ("a.astro", true), ("docs", false), ("none.ts", false)] {
            XCTAssertEqual(CodeEditor.takes(root.appending(path: f)), takes, f)
        }
        try Data().write(to: root.appending(path: "a.png"))
        XCTAssertFalse(CodeEditor.takes(root.appending(path: "a.png")))
        XCTAssertEqual(CodeEditor.line(in: "src/app.ts:12:4"), 12)
        XCTAssertEqual(CodeEditor.line(in: "src/app.ts#L7"), 7)
        XCTAssertNil(CodeEditor.line(in: "src/app.ts"))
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
