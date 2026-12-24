import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Dropping onto a terminal, as in Terminal.app: files type their shell-quoted paths, links their URL, text itself.
@MainActor
final class TerminalDropTests: XCTestCase {
    /// The minimum of a drag a destination reads: its pasteboard.
    @MainActor final class FakeDrag: NSObject, @preconcurrency NSDraggingInfo {
        let draggingPasteboard: NSPasteboard
        init(_ pasteboard: NSPasteboard) { draggingPasteboard = pasteboard }
        var draggingDestinationWindow: NSWindow? { nil }
        var draggingSourceOperationMask: NSDragOperation { .copy }
        var draggingLocation: NSPoint { .zero }
        var draggedImageLocation: NSPoint { .zero }
        var draggedImage: NSImage? { nil }
        var draggingSource: Any? { nil }
        var draggingSequenceNumber: Int { 1 }
        func slideDraggedImage(to screenPoint: NSPoint) {}
        var draggingFormation: NSDraggingFormation = .default
        var animatesToDestination = false
        var numberOfValidItemsForDrop = 1
        func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions = [], for view: NSView?,
                                    classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any] = [:],
                                    using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
        var springLoadingHighlight: NSSpringLoadingHighlight { .none }
        func resetSpringLoading() {}
    }

    private var pasteboard: NSPasteboard!

    override func setUp() async throws {
        pasteboard = NSPasteboard(name: NSPasteboard.Name("dev.ccx.mac.tests.drop.\(UUID().uuidString)"))
        pasteboard.clearContents()
    }

    override func tearDown() async throws {
        pasteboard.releaseGlobally()
    }

    private func makeView() -> (CcxTerminalView, TerminalInputTests.Sink) {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 300))
        let sink = TerminalInputTests.Sink()
        view.terminalDelegate = sink
        return (view, sink)
    }

    func testPathsAreQuotedLikeTerminalApp() {
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/a.png"), "/tmp/a.png")
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/My Shot (2).png"), "/tmp/My\\ Shot\\ \\(2\\).png")
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/it's $HOME & `x`;*?"),
                       "/tmp/it\\'s\\ \\$HOME\\ \\&\\ \\`x\\`\\;\\*\\?")
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/Ảnh chụp 🇻🇳.png"), "/tmp/Ảnh\\ chụp\\ 🇻🇳.png",
                       "letters beyond ASCII stay as they are")
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/~x/a,b:c@d+e=f%g"), "/tmp/\\~x/a,b:c@d+e=f%g")
        XCTAssertEqual(TerminalDrop.shellQuoted("/tmp/two\nlines'q"), "'/tmp/two\nlines'\\''q'")
    }

    func testFilesTypeTheirPathsSeparatedBySpaces() {
        let urls = [URL(fileURLWithPath: "/tmp/a b.png"), URL(fileURLWithPath: "/tmp/c.txt")]
        pasteboard.writeObjects(urls as [NSURL])
        XCTAssertEqual(TerminalDrop.files(from: pasteboard), urls)
        XCTAssertEqual(TerminalDrop.text(forFiles: urls), "/tmp/a\\ b.png /tmp/c.txt")
        XCTAssertNil(TerminalDrop.text(forFiles: []))
    }

    func testDroppedFilesArePastedThenASpaceIsTyped() {
        let (view, sink) = makeView()
        pasteboard.writeObjects([URL(fileURLWithPath: "/tmp/Screen Shot.png")] as [NSURL])
        let drag = FakeDrag(pasteboard)
        XCTAssertEqual(view.draggingEntered(drag), .copy)
        XCTAssertTrue(view.performDragOperation(drag))
        XCTAssertEqual(sink.text, "/tmp/Screen\\ Shot.png ")
    }

    func testBracketedPasteWrapsTheDropWhenTheProgramAskedForIt() {
        let (view, sink) = makeView()
        view.feed(text: "\u{1b}[?2004h")
        pasteboard.writeObjects([URL(fileURLWithPath: "/tmp/a.png")] as [NSURL])
        XCTAssertTrue(view.performDragOperation(FakeDrag(pasteboard)))
        XCTAssertEqual(sink.text, "\u{1b}[200~/tmp/a.png\u{1b}[201~ ", "the space is typed after the paste")

        sink.sent = []
        pasteboard.clearContents()
        pasteboard.setString("line one\nline two", forType: .string)
        XCTAssertTrue(view.performDragOperation(FakeDrag(pasteboard)))
        XCTAssertEqual(sink.text, "\u{1b}[200~line one\nline two\u{1b}[201~", "dropped text never runs line by line")
    }

    func testLinksTypeTheirURLAndTextItself() {
        let (view, sink) = makeView()
        pasteboard.writeObjects([URL(string: "https://example.com/a?b=c")!] as [NSURL])
        XCTAssertTrue(view.performDragOperation(FakeDrag(pasteboard)))
        XCTAssertEqual(sink.text, "https://example.com/a?b=c")

        sink.sent = []
        pasteboard.clearContents()
        pasteboard.setString("hello", forType: .string)
        XCTAssertEqual(TerminalDrop.text(from: pasteboard), "hello", "plain text is not read as a relative URL")
        XCTAssertTrue(view.performDragOperation(FakeDrag(pasteboard)))
        XCTAssertEqual(sink.text, "hello")
    }

    /// A tab or sidebar row let go a little too low must not type its id into the shell.
    func testTheAppsOwnDragsAreNotText() {
        let (view, sink) = makeView()
        for payload in [TabDrag.encode(.thread("abc")), ThreadDrag.payload("abc"), GroupDrag.payload("grp_1")] {
            pasteboard.clearContents()
            pasteboard.setString(payload, forType: .string)
            XCTAssertNil(TerminalDrop.text(from: pasteboard), payload)
            let drag = FakeDrag(pasteboard)
            XCTAssertEqual(view.draggingEntered(drag), [], payload)
            XCTAssertFalse(view.performDragOperation(drag), payload)
        }
        XCTAssertEqual(sink.sent, [])
        pasteboard.clearContents()
        pasteboard.setString("ccx attach", forType: .string)
        XCTAssertEqual(TerminalDrop.text(from: pasteboard), "ccx attach")
    }

    func testNothingTakesNoDrop() {
        let (view, sink) = makeView()
        pasteboard.setData(Data([1, 2, 3]), forType: NSPasteboard.PasteboardType("dev.ccx.tests.opaque"))
        let drag = FakeDrag(pasteboard)
        XCTAssertEqual(view.draggingEntered(drag), [])
        XCTAssertFalse(view.performDragOperation(drag))
        XCTAssertTrue(sink.sent.isEmpty)
    }

    func testPromisedFilesTypeInDragOrderOnceAllArrived() {
        var typed: [URL]?
        let drop = PromisedDrop(expected: 3) { typed = $0 }
        drop.deliver(2, URL(fileURLWithPath: "/tmp/c"))
        drop.deliver(0, URL(fileURLWithPath: "/tmp/a"))
        XCTAssertNil(typed)
        drop.deliver(1, nil)
        XCTAssertEqual(typed?.map(\.path), ["/tmp/a", "/tmp/c"], "a failed file is left out, the rest keep their order")
    }
}
