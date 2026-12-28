import SwiftTerm
import XCTest
@testable import Ccx

/// ⌘-clicking a Markdown path in a terminal opens it in the pane beside it.
@MainActor
final class MarkdownLinkTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("md-link-\(UUID().uuidString)")
        let fm = FileManager.default
        try fm.createDirectory(at: root.appendingPathComponent("repo/docs"), withIntermediateDirectories: true)
        try fm.createDirectory(at: root.appendingPathComponent("repo/notes.md"), withIntermediateDirectories: true)
        try fm.createDirectory(at: root.appendingPathComponent("shell"), withIntermediateDirectories: true)
        try "# Plan\n".write(to: root.appendingPathComponent("repo/docs/PLAN.md"), atomically: true, encoding: .utf8)
        try "x\n".write(to: root.appendingPathComponent("repo/main.ts"), atomically: true, encoding: .utf8)
        try "# Here\n".write(to: root.appendingPathComponent("shell/HERE.markdown"), atomically: true, encoding: .utf8)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private var repo: String { root.appendingPathComponent("repo").path }
    private var plan: URL { root.appendingPathComponent("repo/docs/PLAN.md").standardizedFileURL }

    func testALinkedFileThatWouldRunIsShownNotOpened() throws {
        let fm = FileManager.default
        func file(_ name: String, mode: Int = 0o644) throws -> URL {
            let url = root.appendingPathComponent(name)
            try "echo hi\n".write(to: url, atomically: true, encoding: .utf8)
            try fm.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
            return url
        }
        let app = root.appendingPathComponent("Setup.app")
        try fm.createDirectory(at: app, withIntermediateDirectories: true)
        XCTAssertTrue(LinkRule.runs(app), "a package")
        XCTAssertTrue(LinkRule.runs(try file("run.sh", mode: 0o755)), "a program")
        for name in ["x.terminal", "install.command", "Notes.WEBLOC", "a.inetloc", "b.fileloc", "c.tool", "d.workflow"] {
            XCTAssertTrue(LinkRule.runs(try file(name)), "\(name) runs without being executable")
        }
        let alias = root.appendingPathComponent("guide.txt")
        try fm.createSymbolicLink(at: alias, withDestinationURL: app)
        XCTAssertTrue(LinkRule.runs(alias), "whatever the link to it is called")

        XCTAssertFalse(LinkRule.runs(root.appendingPathComponent("repo/main.ts")))
        XCTAssertFalse(LinkRule.runs(root.appendingPathComponent("repo/docs")), "a plain folder opens in Finder anyway")
        XCTAssertFalse(LinkRule.runs(try file("notes.txt")))
    }

    func testResolvesMarkdownPathsOnly() {
        XCTAssertEqual(MarkdownLink.file(for: "docs/PLAN.md", in: [repo]), plan)
        XCTAssertEqual(MarkdownLink.file(for: "docs/PLAN.md:12", in: [repo]), plan, "a source location names the file")
        XCTAssertEqual(MarkdownLink.file(for: "docs/PLAN.md:12:4", in: [repo]), plan)
        XCTAssertEqual(MarkdownLink.file(for: plan.path, in: []), plan, "absolute")
        XCTAssertEqual(MarkdownLink.file(for: plan.absoluteString, in: []), plan, "file URL")
        XCTAssertEqual(MarkdownLink.file(for: "./docs/../docs/PLAN.md", in: [repo]), plan, "standardized")
        XCTAssertEqual(MarkdownLink.file(for: "HERE.markdown", in: [root.appendingPathComponent("shell").path, repo]),
                       root.appendingPathComponent("shell/HERE.markdown").standardizedFileURL, "folders in order")
        XCTAssertEqual(MarkdownLink.file(for: "docs/PLAN.md", in: ["/nonexistent", repo]), plan, "next folder")

        XCTAssertNil(MarkdownLink.file(for: "main.ts", in: [repo]), "not Markdown: left to the terminal")
        XCTAssertNil(MarkdownLink.file(for: "https://example.com/README.md", in: [repo]), "web links")
        XCTAssertNil(MarkdownLink.file(for: "docs/GONE.md", in: [repo]), "missing")
        XCTAssertNil(MarkdownLink.file(for: "notes.md", in: [repo]), "a folder")
        XCTAssertNil(MarkdownLink.file(for: "docs/PLAN.md", in: []), "relative with no folder")
    }

    /// SwiftTerm's implicit link detection finds the path inside what Claude Code prints.
    func testTerminalFindsThePathClaudePrints() {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 120))
        let terminal = view.getTerminal()
        view.feed(text: "⏺ Update(docs/PLAN.md)\r\n  Wrote 3 lines to ~/notes/todo.md\r\n")
        XCTAssertEqual(terminal.link(at: .screen(Position(col: 12, row: 0)), mode: .explicitAndImplicit), "docs/PLAN.md")
        XCTAssertEqual(terminal.link(at: .screen(Position(col: 25, row: 1)), mode: .explicitAndImplicit), "~/notes/todo.md")
    }

    /// An agent names another thread as [title](ccx://thread/<id>); a click goes there, from the chat and a terminal.
    func testThreadLinksGoToTheThread() throws {
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47996"]), api: FakeAPI(), defaults: scratchDefaults())
        model.store.load(try WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [
            Fixtures.threadJSON(), Fixtures.threadJSON(extra: ["id": "thr_2"]),
        ]))))
        let text = MarkdownParser.inline("Approve [1431 login](ccx://thread/thr_2) first")
        let link = try XCTUnwrap(text.runs.compactMap(\.link).first)
        XCTAssertEqual(String(text.characters), "Approve 1431 login first")
        model.open(.thread("thr_1"))
        _ = model.openChatLink(link, threadId: "thr_1")
        XCTAssertEqual(model.selectedTab, .thread("thr_2"))
        XCTAssertTrue(model.openTerminalLink("ccx://thread/thr_1", from: .thread("thr_2")))
        XCTAssertEqual(model.selectedTab, .thread("thr_1"))
        XCTAssertNil(model.store.toast)
        _ = model.openChatLink(try XCTUnwrap(URL(string: "ccx://thread/thr_gone")), threadId: "thr_1")
        XCTAssertEqual(model.selectedTab, .thread("thr_1"))
        XCTAssertNotNil(model.store.toast)
        for other in ["ccx://pair/x", "https://thread/thr_2", "ccx://thread/", "ccx://thread/a/b"] {
            XCTAssertNil(ThreadLink.id(try XCTUnwrap(URL(string: other))), other)
        }

        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 120))
        view.feed(text: "Approve 1431 (ccx://thread/thr_2).\r\n")
        XCTAssertEqual(view.getTerminal().link(at: .screen(Position(col: 20, row: 0)), mode: .explicitAndImplicit), "ccx://thread/thr_2")
    }

    func testTerminalLinksPeekAndOpenATab() throws {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47996"])
        let api = FakeAPI()
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                             defaults: defaults)
        var state = Fixtures.stateJSON(threads: [Fixtures.threadJSON(extra: ["cwd": repo])])
        state["terminals"] = [["id": "trm_1", "threadId": "thr_1", "cwd": root.appendingPathComponent("shell").path,
                               "title": "zsh", "createdAt": 1, "ports": []]]
        model.store.load(try WireCompat.decodeSnapshot(Fixtures.data(state)))
        model.open(.thread("thr_1"))

        var opened: [String] = []
        model.openText = { file, _ in opened.append(file.lastPathComponent); return true }
        XCTAssertTrue(model.openTerminalLink("main.ts", from: .thread("thr_1")))
        XCTAssertEqual(opened, ["main.ts"])
        model.openText = { _, _ in false }
        XCTAssertFalse(model.openTerminalLink("main.ts", from: .thread("thr_1")), "no editor: the terminal shows it in Finder")
        XCTAssertFalse(model.openTerminalLink("https://example.com", from: .thread("thr_1")))
        XCTAssertEqual(model.tabs.tabs, [.thread("thr_1")])

        // Peeks over the terminal, which keeps the selection (and the keyboard); its tab is added next to it.
        XCTAssertTrue(model.openTerminalLink("docs/PLAN.md", from: .thread("thr_1")))
        XCTAssertEqual(model.tabs.tabs, [.thread("thr_1"), .file(plan.path)], "a tab next to the thread's")
        XCTAssertEqual(model.selectedTab, .thread("thr_1"))
        XCTAssertEqual(model.visiblePeek, plan.path)

        // A drawer terminal's own folder first, then its thread's; the card shows the last file clicked.
        let here = root.appendingPathComponent("shell/HERE.markdown").standardizedFileURL.path
        XCTAssertTrue(model.openTerminalLink("HERE.markdown", from: .terminal("trm_1")))
        XCTAssertEqual(model.visiblePeek, here)
        XCTAssertTrue(model.openTerminalLink("docs/PLAN.md:3", from: .terminal("trm_1")))
        XCTAssertEqual(model.visiblePeek, plan.path)
        XCTAssertEqual(model.tabs.tabs.count, 3)
        XCTAssertEqual(model.selectedTab, .thread("thr_1"))

        // A click in a terminal sends the card behind (only once one shows); its handle, or another file, brings it back.
        model.terminals.session(for: .thread("thr_1")).view.mouseDown(with: try XCTUnwrap(click()))
        XCTAssertTrue(model.peekBehind)
        XCTAssertEqual(model.visiblePeek, plan.path, "still there, behind")
        model.bringPeekForward()
        XCTAssertFalse(model.peekBehind)
        model.terminals.session(for: .thread("thr_1")).view.mouseDown(with: try XCTUnwrap(click(command: true)))
        XCTAssertFalse(model.peekBehind, "a ⌘-click may open a link: the card stays in front")
        model.terminals.session(for: .thread("thr_1")).view.mouseDown(with: try XCTUnwrap(click()))
        XCTAssertTrue(model.peekBehind)
        model.peek(here)
        XCTAssertFalse(model.peekBehind, "a ⌘-clicked file comes to the front")
        model.peek(plan.path)

        // Open as Tab: full size, the card goes; selecting the file's tab hides the card over it.
        model.expandPeek()
        XCTAssertEqual(model.selectedTab, .file(plan.path))
        XCTAssertNil(model.selectedTab?.ptyTarget, "no terminal")
        XCTAssertNil(model.visiblePeek)
        model.select(.thread("thr_1"))
        model.peek(here)
        XCTAssertEqual(model.visiblePeek, here)
        model.select(.file(here))
        XCTAssertNil(model.visiblePeek, "not over its own tab")
        model.select(.thread("thr_1"))
        XCTAssertEqual(model.visiblePeek, here)
        model.closePeek()
        XCTAssertNil(model.visiblePeek)
        XCTAssertTrue(model.tabs.tabs.contains(.file(here)), "closing the card keeps the tab")
        model.peek(here)
        model.close(.file(here))
        XCTAssertNil(model.visiblePeek, "closing the tab closes the card")

        // Remembered across launches, and kept when the daemon's threads change.
        let restored = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                                defaults: defaults)
        XCTAssertTrue(restored.tabs.tabs.contains(.file(plan.path)))
        XCTAssertEqual(TabDrag.decode(TabDrag.encode(.file(plan.path))), .file(plan.path))
        model.close(.file(plan.path))
        XCTAssertFalse(model.tabs.tabs.contains(.file(plan.path)))
    }

    private func click(command: Bool = false) -> NSEvent? {
        NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 10, y: 10), modifierFlags: command ? .command : [],
                           timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
    }

    func testFileContent() throws {
        XCTAssertEqual(MarkdownFileContent.load(plan), .text("# Plan\n"))
        let stamp = MarkdownFileContent.stamp(plan)
        XCTAssertNotNil(stamp)
        try "# Plan, longer\n".write(to: plan, atomically: true, encoding: .utf8)
        XCTAssertNotEqual(MarkdownFileContent.stamp(plan), stamp, "an atomic save changes the stamp")
        XCTAssertEqual(MarkdownFileContent.load(root.appendingPathComponent("repo/docs/GONE.md")), .missing)
        let big = root.appendingPathComponent("repo/BIG.md")
        try Data(count: MarkdownFileContent.maxBytes + 1).write(to: big)
        XCTAssertEqual(MarkdownFileContent.load(big), .tooLarge)
    }

    /// The view gets a file already parsed: parsing a long one in the view's body would stall the terminal beside it.
    func testAFileIsParsedBeforeTheViewGetsIt() async throws {
        let text = "# Plan \(UUID().uuidString)\n\n```swift\nlet a = 1\n```\n"
        try text.write(to: plan, atomically: true, encoding: .utf8)
        XCTAssertFalse(MarkdownCache.isReady(text))
        let file = plan
        let content = await Task.detached { MarkdownFileContent.loadReady(file) }.value
        XCTAssertEqual(content, .text(text))
        XCTAssertTrue(MarkdownCache.isReady(text))
        XCTAssertEqual(MarkdownFileContent.loadReady(root.appendingPathComponent("repo/docs/GONE.md")), .missing)
    }
}
