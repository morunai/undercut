import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// IME behaviour of the terminal view: marked (composing) text is never sent; only the committed string is.
/// This is what macOS Vietnamese Telex/VNI, Pinyin and Kana input sources drive through NSTextInputClient.
@MainActor
final class TerminalInputTests: XCTestCase {
    final class Sink: TerminalViewDelegate {
        var sent: [UInt8] = []
        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {}
        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        func send(source: TerminalView, data: ArraySlice<UInt8>) { sent += data }
        func scrolled(source: TerminalView, position: Double) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
        var text: String { String(decoding: sent, as: UTF8.self) }
    }

    func makeView() -> (CcxTerminalView, Sink) {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 300))
        let sink = Sink()
        view.terminalDelegate = sink
        return (view, sink)
    }

    func testVietnameseTelexCompositionSendsOnlyCommittedText() {
        let (view, sink) = makeView()
        // Telex: v-i-e-e-t-j → "việt", composed in place.
        for marked in ["v", "vi", "vie", "viê", "viêt", "việt"] {
            view.setMarkedText(marked, selectedRange: NSRange(location: (marked as NSString).length, length: 0),
                               replacementRange: NSRange(location: NSNotFound, length: 0))
            XCTAssertTrue(view.hasMarkedText())
            XCTAssertEqual(view.markedRange().length, (marked as NSString).length)
        }
        XCTAssertTrue(sink.sent.isEmpty, "nothing reaches the PTY while composing")
        view.insertText("việt", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertEqual(sink.text, "việt")
    }

    func testCancelledCompositionSendsNothing() {
        let (view, sink) = makeView()
        view.setMarkedText("nǐ", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        view.unmarkText()
        view.setMarkedText("", selectedRange: NSRange(location: 0, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertTrue(sink.sent.isEmpty)
    }

    func testCaretRectIsOnScreenForTheCandidateWindow() {
        let (view, _) = makeView()
        let window = NSWindow(contentRect: CGRect(x: 100, y: 100, width: 600, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = view
        view.setMarkedText("a", selectedRange: NSRange(location: 1, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        let rect = view.firstRect(forCharacterRange: NSRange(location: 0, length: 1), actualRange: nil)
        XCTAssertGreaterThan(rect.width + rect.height, 0)
        XCTAssertTrue(window.frame.insetBy(dx: -1, dy: -1).intersects(rect))
    }

    func testSettingsApplyFontThemeAndLineSpacing() {
        let defaults = UserDefaults(suiteName: "ccx-term-\(UUID().uuidString)")!
        let settings = TerminalSettings(defaults: defaults)
        settings.fontSize = 15
        settings.lineSpacing = 1.2
        settings.themeId = TerminalTheme.midnight.id
        let (view, _) = makeView()
        view.apply(settings)
        XCTAssertEqual(view.font.pointSize, 15)
        XCTAssertEqual(view.lineSpacing, 1.2, accuracy: 0.001)
        XCTAssertEqual(view.appliedTheme, .midnight)
        XCTAssertEqual(TerminalSettings(defaults: defaults).fontSize, 15, "persisted")
    }

    func testWheelBecomesMouseReportsWhileTmuxOwnsTheMouse() {
        let (view, sink) = makeView()
        view.feed(text: "\u{1b}[?1000h\u{1b}[?1006h") // tmux `mouse on`
        XCTAssertNotEqual(view.getTerminal().mouseMode, .off)
        let event = NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0,
                                       context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
        XCTAssertNotNil(event)
        // A wheel notch produces an SGR wheel-up report (button 64), not arrow keys.
        guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: 3, wheel2: 0, wheel3: 0),
              let wheel = NSEvent(cgEvent: cg) else { return XCTFail("no wheel event") }
        view.scrollWheel(with: wheel)
        XCTAssertTrue(sink.text.contains("\u{1b}[<64;"), "got \(sink.text.debugDescription)")
    }
}
