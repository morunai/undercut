import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Selecting, copying and the right-click menu of the terminal view.
@MainActor
final class TerminalSelectionTests: XCTestCase {
    private var board: NSPasteboard!

    override func setUp() async throws { board = NSPasteboard.withUniqueName() }
    override func tearDown() async throws { board.releaseGlobally() }

    private func makeView(mouse: String = "") -> (CcxTerminalView, TerminalInputTests.Sink, NSWindow) {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 800, height: 400))
        let sink = TerminalInputTests.Sink()
        view.terminalDelegate = sink
        view.pasteboard = board
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = view
        view.feed(text: mouse)
        sink.sent = []
        return (view, sink, window)
    }

    /// The middle of a cell, in the window (the view fills it).
    private func point(_ view: CcxTerminalView, _ col: Int, _ row: Int) -> CGPoint {
        CGPoint(x: (CGFloat(col) + 0.5) * view.cellSize.width, y: view.bounds.height - (CGFloat(row) + 0.5) * view.cellSize.height)
    }

    private func mouse(_ type: NSEvent.EventType, _ p: CGPoint, _ window: NSWindow, flags: NSEvent.ModifierFlags = [], clicks: Int = 1) -> NSEvent {
        NSEvent.mouseEvent(with: type, location: p, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber,
                           context: nil, eventNumber: 0, clickCount: clicks, pressure: 1)!
    }

    private func shiftDrag(_ view: CcxTerminalView, _ window: NSWindow, from a: (Int, Int), to b: (Int, Int)) {
        view.mouseDown(with: mouse(.leftMouseDown, point(view, a.0, a.1), window, flags: .shift))
        view.mouseDragged(with: mouse(.leftMouseDragged, point(view, a.0, a.1), window, flags: .shift))
        view.mouseDragged(with: mouse(.leftMouseDragged, point(view, b.0, b.1), window, flags: .shift))
        view.mouseUp(with: mouse(.leftMouseUp, point(view, b.0, b.1), window, flags: .shift))
    }

    private let tmuxMouse = "\u{1b}[?1000h\u{1b}[?1002h\u{1b}[?1006h"
    private let programMouse = "\u{1b}[?1000h\u{1b}[?1002h\u{1b}[?1003h\u{1b}[?1006h"

    // MARK: Selection

    func testASelectionStaysWhileOtherLinesChange() {
        let (view, _, window) = makeView(mouse: tmuxMouse + "\u{1b}[?1049h")
        view.feed(text: "\u{1b}[1;1Hhello world\u{1b}[5;1Hworking")
        shiftDrag(view, window, from: (0, 0), to: (5, 0))
        let text = view.selection.getSelectedText()
        XCTAssertTrue(text.hasPrefix("hello"), text)
        for i in 0..<20 { view.feed(text: "\u{1b}[5;1Hworking \(i)\u{1b}[6;1H\n") }   // a spinner
        XCTAssertTrue(view.selection.active)
        view.copy(self)
        XCTAssertEqual(board.string(forType: .string), text)
    }

    func testASelectionGoesWhenItsTextIsRewritten() {
        let (view, _, window) = makeView(mouse: tmuxMouse + "\u{1b}[?1049h")
        view.feed(text: "\u{1b}[1;1Hhello world")
        shiftDrag(view, window, from: (0, 0), to: (5, 0))
        view.feed(text: "\u{1b}[1;1HHELLO")
        XCTAssertFalse(view.selection.active)
    }

    // MARK: Drags

    func testATremblingClickIsNoDrag() {
        let (view, sink, window) = makeView(mouse: tmuxMouse)
        let p = point(view, 10, 5)
        view.mouseDown(with: mouse(.leftMouseDown, p, window))
        for dx in [1.0, 2.0, 3.0] { view.mouseDragged(with: mouse(.leftMouseDragged, CGPoint(x: p.x + dx, y: p.y), window)) }
        view.mouseUp(with: mouse(.leftMouseUp, CGPoint(x: p.x + 3, y: p.y), window))
        XCTAssertEqual(sink.text, "\u{1b}[<0;11;6M\u{1b}[<0;11;6m")
    }

    func testADragReportsEachCellOnce() {
        let (view, sink, window) = makeView(mouse: tmuxMouse)
        view.mouseDown(with: mouse(.leftMouseDown, point(view, 10, 5), window))
        for col in [11, 11, 11, 12, 12, 14] { view.mouseDragged(with: mouse(.leftMouseDragged, point(view, col, 5), window)) }
        view.mouseUp(with: mouse(.leftMouseUp, point(view, 14, 5), window))
        XCTAssertEqual(sink.text, "\u{1b}[<0;11;6M\u{1b}[<32;12;6M\u{1b}[<32;13;6M\u{1b}[<32;15;6M\u{1b}[<0;15;6m")
    }

    // MARK: Clipboard

    func testABlankCopyFromTheProgramKeepsTheClipboard() {
        let (view, _, _) = makeView()
        board.clearContents()
        board.setData(Data([1, 2, 3]), forType: .png)
        view.copyFromProgram("")
        view.copyFromProgram(" \n")
        XCTAssertEqual(board.data(forType: .png), Data([1, 2, 3]))
        view.copyFromProgram("text")
        XCTAssertEqual(board.string(forType: .string), "text")
    }

    func testCommandCCopiesWhatTmuxStillHighlights() {
        let (view, _, window) = makeView(mouse: tmuxMouse)
        XCTAssertFalse(view.canCopy)
        view.mouseDown(with: mouse(.leftMouseDown, point(view, 1, 1), window))
        view.mouseDragged(with: mouse(.leftMouseDragged, point(view, 8, 1), window))
        view.mouseUp(with: mouse(.leftMouseUp, point(view, 8, 1), window))
        view.copyFromProgram("picked")
        board.clearContents()
        board.setString("copied elsewhere", forType: .string)
        XCTAssertTrue(view.canCopy)
        view.copy(self)
        XCTAssertEqual(board.string(forType: .string), "picked")
        // A click drops the highlight there: nothing left to copy. Nor after leaving the terminal.
        view.mouseDown(with: mouse(.leftMouseDown, point(view, 1, 1), window))
        XCTAssertFalse(view.canCopy)
        view.mouseDragged(with: mouse(.leftMouseDragged, point(view, 8, 1), window))
        view.mouseUp(with: mouse(.leftMouseUp, point(view, 8, 1), window))
        view.copyFromProgram("again")
        XCTAssertTrue(view.canCopy)
        view.reportFocusLost()
        XCTAssertFalse(view.canCopy)
        view.copyFromProgram("a program's own, right after")
        XCTAssertFalse(view.canCopy)
    }

    func testACopyTheUserDidNotMakeIsNotASelection() {
        let (view, _, _) = makeView()
        view.copyFromProgram("a program's own copy")
        XCTAssertFalse(view.canCopy)
    }

    func testALongCopyIsRecognisedAcrossFrames() {
        var scan = ClipboardScan()
        XCTAssertFalse(scan.carriesCopy(Array("plain \u{1b}[31mtext".utf8)))
        XCTAssertTrue(scan.carriesCopy(Array("x\u{1b}]52;c;QUJD".utf8)))
        XCTAssertTrue(scan.carriesCopy(Array("REVG".utf8)))
        XCTAssertTrue(scan.carriesCopy(Array("R0hJ\u{7}after".utf8)))
        XCTAssertFalse(scan.carriesCopy(Array("next".utf8)))
        XCTAssertTrue(scan.carriesCopy(Array("\u{1b}]52;;QQ==\u{1b}\\".utf8)))
        XCTAssertFalse(scan.isOpen)
        XCTAssertFalse(scan.carriesCopy(Array("text\u{1b}]5".utf8)))
        XCTAssertTrue(scan.carriesCopy(Array("2;c;QUJD".utf8)), "the start split between two frames")
        XCTAssertTrue(scan.isOpen)
        XCTAssertTrue(scan.carriesCopy(Array("\u{7}".utf8)))
        XCTAssertFalse(scan.carriesCopy(Array("next".utf8)))
    }

    func testAMegabyteCopyArrivesWhole() {
        let (view, sink, _) = makeView()
        let text = String(repeating: "tiếng Việt ", count: 80_000)
        view.feed(text: "\u{1b}]52;c;\(Data(text.utf8).base64EncodedString())\u{7}")
        XCTAssertEqual(sink.copied.count, text.utf8.count)
    }

    // MARK: Wheel

    func testTheWheelSendsOneReportPerLineToAProgramThatOwnsTheMouse() {
        func reports(_ mode: String, perReport: CGFloat? = nil, slow: Bool = false) -> Int {
            let (view, sink, _) = makeView(mouse: mode)
            if let perReport { view.wheelLinesPerReport = perReport }
            let cg = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: 10, wheel2: 0, wheel3: 0)!
            if slow { cg.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: 0.1) }
            view.scrollWheel(with: NSEvent(cgEvent: cg)!)
            return sink.text.components(separatedBy: "\u{1b}[<64;").count - 1
        }
        XCTAssertEqual(reports(programMouse), 10)
        XCTAssertEqual(reports(tmuxMouse), 4, "tmux scrolls several lines per report")
        XCTAssertEqual(reports(tmuxMouse, perReport: 1), 30, "three lines a notch where it scrolls one per report")
        XCTAssertEqual(reports(tmuxMouse, perReport: 1, slow: true), 3, "a slow notch is a whole one")
        XCTAssertEqual(reports(programMouse, slow: true), 1)
    }

    // MARK: Another app

    func testSwitchingAppsWithASelectionTellsTmuxOnceAndOnlyThen() {
        let (view, sink, window) = makeView(mouse: tmuxMouse + "\u{1b}[?1004h")
        XCTAssertTrue(window.makeFirstResponder(view))
        func key(_ name: Notification.Name) { NotificationCenter.default.post(name: name, object: window) }
        func select() {
            view.mouseDown(with: mouse(.leftMouseDown, point(view, 1, 1), window))
            view.mouseDragged(with: mouse(.leftMouseDragged, point(view, 8, 1), window))
            view.mouseUp(with: mouse(.leftMouseUp, point(view, 8, 1), window))
            view.copyFromProgram("picked")
            sink.sent = []
        }
        sink.sent = []
        key(NSWindow.didResignKeyNotification); key(NSWindow.didBecomeKeyNotification)
        XCTAssertEqual(sink.text, "", "nothing selected")
        select()
        key(NSWindow.didResignKeyNotification); key(NSWindow.didBecomeKeyNotification)
        XCTAssertEqual(sink.text, "\u{1b}[O\u{1b}[I")
        XCTAssertFalse(view.canCopy)
        // In the history (a tab whose position the app does not follow: tmux's indicator says so) the selection stays.
        view.feed(text: "\u{1b}[1;60H15:50 [9/1980]")
        select()
        key(NSWindow.didResignKeyNotification); key(NSWindow.didBecomeKeyNotification)
        XCTAssertEqual(sink.text, "")
        view.reportFocusLost()          // another tab
        XCTAssertTrue(view.canCopy)
        view.feed(text: "\u{1b}[1;60H\u{1b}[K15:50 [0/1980]")
        XCTAssertFalse(view.showsTmuxHistory, "copy mode at the live screen")
        view.feed(text: "\u{1b}[1;60H\u{1b}[K")
        // In the history the selection stays, and so does what ⌘C copies.
        view.isScrolledBack = { true }
        select()
        key(NSWindow.didResignKeyNotification); key(NSWindow.didBecomeKeyNotification)
        XCTAssertEqual(sink.text, "")
        XCTAssertTrue(view.canCopy)
    }

    // MARK: Menu

    func testTheMenuOpensAndRevealsAFileUnderThePointer() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: dir.appending(path: "src"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try Data().write(to: dir.appending(path: "src/app.ts"))
        let (view, _, _) = makeView()
        view.fileFolders = { [dir.path] }
        view.feed(text: "\u{1b}[1;1Hsửa 漢字 src/app.ts:12 xong\r\nhttps://example.com/x\r\nnothing here")
        var opened: URL?
        view.openFile = { opened = $0 }
        let menu = view.contextMenu(at: point(view, 12, 0))
        XCTAssertEqual(menu.items.map(\.title), ["Open “app.ts”", "Show in Finder", "Copy Path", "", "Copy", "Paste", "",
                                                 "Show Working Folder in Finder"])
        menu.performActionForItem(at: 0)
        XCTAssertEqual(opened?.lastPathComponent, "app.ts")
        menu.performActionForItem(at: 2)
        XCTAssertEqual(board.string(forType: .string)?.hasSuffix("/src/app.ts"), true)
        XCTAssertEqual(view.contextMenu(at: point(view, 10, 1)).items.prefix(2).map(\.title), ["Open Link", "Copy Link"])
        XCTAssertEqual(view.contextMenu(at: point(view, 2, 2)).items.first?.title, "Copy")
        // Another Mac's terminal: its files are not here.
        view.fileFolders = { nil }
        XCTAssertEqual(view.contextMenu(at: point(view, 12, 0)).items.map(\.title), ["Copy", "Paste"])
    }

    func testPathsAsProgramsPrintThem() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: dir.appending(path: "docs/long folder name"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        for f in ["docs/PLAN.md", "docs/My File.txt", "docs/long folder name/ảnh.png", "README"] {
            try Data().write(to: dir.appending(path: f))
        }
        func find(_ rows: [String], _ row: Int = 0, at needle: String) -> String? {
            let r = rows[row].range(of: needle)!
            let i = rows[row].distance(from: rows[row].startIndex, to: r.lowerBound)
            return TerminalPath.file(in: rows, row: row, index: i, folders: [dir.path])
                .map { String($0.path.replacingOccurrences(of: "/private/", with: "/").dropFirst(dir.path.replacingOccurrences(of: "/private/", with: "/").count + 1)) }
        }
        XCTAssertEqual(find(["⏺ Read(docs/PLAN.md)"], at: "PLAN"), "docs/PLAN.md")
        XCTAssertEqual(find(["see docs/PLAN.md:12:3, then"], at: "docs"), "docs/PLAN.md")
        XCTAssertEqual(find(["see `docs/PLAN.md`."], at: "docs"), "docs/PLAN.md")
        XCTAssertEqual(find(["+++ b/docs/PLAN.md"], at: "PLAN"), "docs/PLAN.md")
        XCTAssertEqual(find(["open ./docs/My File.txt now"], at: "My"), "docs/My File.txt")
        XCTAssertEqual(find(["open ./docs/My File.txt now"], at: "File"), "docs/My File.txt")
        XCTAssertEqual(find([#"cat docs/My\ File.txt"#], at: "File"), "docs/My File.txt")
        XCTAssertEqual(find([#""docs/long folder name/ảnh.png""#], at: "folder"), "docs/long folder name/ảnh.png")
        XCTAssertEqual(find(["wrote \(dir.path)/docs/PLAN.md"], at: "PLAN"), "docs/PLAN.md")
        // Broken at the end of a row, clicked on either half.
        XCTAssertEqual(find(["  wrote \(dir.path)/docs/PL", "  AN.md (12 lines)"], at: "docs"), "docs/PLAN.md")
        XCTAssertEqual(find(["  wrote \(dir.path)/docs/PL", "  AN.md (12 lines)"], 1, at: "AN"), "docs/PLAN.md")
        XCTAssertNil(find(["no such/file.md here"], at: "such"))
        XCTAssertNil(find(["a / b"], at: "/"))
    }
}
