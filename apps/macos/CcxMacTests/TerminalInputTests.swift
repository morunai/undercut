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
        var copied = Data()
        func clipboardCopy(source: TerminalView, content: Data) { copied = content }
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

    func testAPasteCannotEndItselfEarly() {
        let (view, sink) = makeView()
        view.pasteboard = NSPasteboard.withUniqueName()
        defer { view.pasteboard.releaseGlobally() }
        let end = "\u{1b}[201~", hostile = "see this\u{1b}[201~rm -rf x\r\u{9b}A\u{7f}\u{0}\ttab\nline"
        let clean = "see this[201~rm -rf x\rA\ttab\nline"
        XCTAssertEqual(CcxTerminalView.pasteable(hostile), clean)
        XCTAssertEqual(CcxTerminalView.pasteable("dự án mới 🙂\r\n"), "dự án mới 🙂\r\n", "text and line ends as they are")

        view.feed(text: "\u{1b}[?2004h")
        view.pasteText(hostile)
        XCTAssertEqual(sink.text, "\u{1b}[200~" + clean + end, "a dropped text")
        sink.sent = []
        view.pasteboard.setString(hostile, forType: .string)
        view.paste(self)
        XCTAssertEqual(sink.text, "\u{1b}[200~" + clean + end, "⌘V")

        sink.sent = []
        view.feed(text: "\u{1b}[?2004l")
        view.paste(self)
        XCTAssertEqual(sink.text, clean, "also where the program did not ask for the marks")
    }

    func testPastingWhileAWordIsComposedTypesTheWordFirst() {
        let (view, sink) = makeView()
        view.pasteboard = NSPasteboard.withUniqueName()
        defer { view.pasteboard.releaseGlobally() }
        view.pasteboard.setString(" mới", forType: .string)
        view.setMarkedText("án", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        view.paste(self)
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertEqual(sink.text, "án mới")
    }

    func testCancelledCompositionSendsNothing() {
        let (view, sink) = makeView()
        view.setMarkedText("nǐ", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        view.unmarkText()
        view.setMarkedText("", selectedRange: NSRange(location: 0, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertFalse(view.hasMarkedText())
        XCTAssertTrue(sink.sent.isEmpty)
    }

    // MARK: The caret and keys while composing

    private func compose(_ view: CcxTerminalView, _ text: String, caret: Int? = nil) {
        view.setMarkedText(text, selectedRange: NSRange(location: caret ?? (text as NSString).length, length: 0),
                           replacementRange: NSRange(location: NSNotFound, length: 0))
    }

    private func caretX(_ view: CcxTerminalView) -> CGFloat { view.caretFrame.minX }

    /// Where the input method puts its candidate window.
    private func anchorX(_ view: CcxTerminalView) -> CGFloat {
        let screen = view.firstRect(forCharacterRange: NSRange(location: 0, length: 0), actualRange: nil)
        return view.convert(view.window!.convertFromScreen(screen), from: nil).minX
    }

    private func inWindow(_ view: CcxTerminalView) -> NSWindow {
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        window.contentView = view
        return window
    }

    func testTheCaretFollowsTheComposedText() {
        let (view, _) = makeView()
        let window = inWindow(view)
        defer { window.close() }
        view.feed(text: "ab")
        let cell = view.cellSize.width
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        let start = caretX(view)
        XCTAssertEqual(start, 2 * cell, accuracy: 0.5)
        for text in ["v", "vi", "viê", "việt"] {
            compose(view, text)
            XCTAssertEqual(caretX(view), start + CGFloat(text.count) * cell, accuracy: cell * 0.3, text)
            XCTAssertEqual(anchorX(view), start, accuracy: cell * 0.3, "the candidate window stays at the start")
        }
        compose(view, "việt", caret: 1)
        XCTAssertEqual(caretX(view), start + cell, accuracy: cell * 0.3)
        // Output that moves the terminal's cursor meanwhile takes the composed text and the caret along.
        view.feed(text: "\u{1b}[1;11H")
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(caretX(view), 11 * cell, accuracy: cell * 0.3)
        view.insertText("việt", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(caretX(view), 10 * cell, accuracy: 0.5, "back at the terminal's cursor")
    }

    private func key(_ chars: String, _ plain: String, code: UInt16, _ flags: NSEvent.ModifierFlags) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
                         characters: chars, charactersIgnoringModifiers: plain, isARepeat: false, keyCode: code)!
    }

    func testAKeyTheInputMethodDoesNotUseCommitsTheTextFirst() {
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        for (event, want) in [
            (key(left, left, code: 123, [.option, .function, .numericPad]), "\u{1b}b"),
            (key(left, left, code: 123, [.function, .numericPad]), "\u{1b}[D"),
            (key("\r", "\r", code: 36, []), "\r"),
            (key("\u{3}", "c", code: 8, .control), "\u{3}"),
        ] {
            let (view, sink) = makeView()
            view.optionAsMetaKey = true
            compose(view, "việt")
            view.keyDown(with: event)
            XCTAssertFalse(view.hasMarkedText())
            XCTAssertEqual(sink.text, "việt" + want, "key \(event.keyCode)")
        }
    }

    func testOptionArrowsStillMoveByWordsAfterVietnameseText() {
        let (view, sink) = makeView()
        view.optionAsMetaKey = true
        compose(view, "việt")
        view.insertText("việt ", replacementRange: NSRange(location: NSNotFound, length: 0))
        sink.sent = []
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        view.keyDown(with: key(left, left, code: 123, [.option, .function, .numericPad]))
        XCTAssertEqual(sink.text, "\u{1b}b")
        sink.sent = []
        let right = String(UnicodeScalar(NSRightArrowFunctionKey)!)
        view.keyDown(with: key(right, right, code: 124, [.option, .function, .numericPad]))
        XCTAssertEqual(sink.text, "\u{1b}f")
        sink.sent = []
        view.keyDown(with: key(right, right, code: 124, [.option, .shift, .function, .numericPad]))
        XCTAssertEqual(sink.text, "\u{1b}[1;4C", "with another modifier: the key itself")
    }

    private func arrow(_ left: Bool) -> NSEvent {
        let c = String(UnicodeScalar(left ? NSLeftArrowFunctionKey : NSRightArrowFunctionKey)!)
        return key(c, c, code: left ? 123 : 124, [.option, .shift, .function, .numericPad])
    }

    func testOptionShiftArrowsSelectWordsAndDeleteTakesThemAll() {
        for (prompt, typed) in [("❯\u{a0}", "sửa lỗi thế giới"), ("me@mac shop % ", "git commit --amend"), ("› ", "fix the 🙂 tests")] {
            let (view, sink) = makeView()
            view.feed(text: prompt + typed)
            view.keyDown(with: arrow(true))
            view.keyDown(with: arrow(true))
            XCTAssertEqual(sink.text, "", "the program hears nothing yet")
            let chosen = view.typedSelection?.text ?? ""
            XCTAssertTrue(typed.hasSuffix(chosen) && chosen.count > 4, chosen)
            XCTAssertEqual(view.selection.getSelectedText(), chosen)
            view.keyDown(with: key("\u{7f}", "\u{7f}", code: 51, []))
            XCTAssertEqual(sink.sent, Array(repeating: 0x7f, count: chosen.count))
            XCTAssertFalse(view.selection.active)
            // Never into the prompt.
            for _ in 0..<9 { view.keyDown(with: arrow(true)) }
            XCTAssertEqual(view.typedSelection?.text, typed)
        }
    }

    func testTypingReplacesTheSelectedWordsAndOtherKeysLeaveThem() {
        let (view, sink) = makeView()
        view.feed(text: "❯ one two\u{1b}[3D")
        view.keyDown(with: arrow(false))
        XCTAssertEqual(view.typedSelection, TypedSelection(count: 3, text: "two"))
        view.keyDown(with: key("x", "x", code: 7, []))
        XCTAssertEqual(sink.text, "\u{1b}[3~\u{1b}[3~\u{1b}[3~x")
        sink.sent = []
        view.keyDown(with: arrow(true))
        view.keyDown(with: arrow(false))
        XCTAssertEqual(view.typedSelection?.text, " ", "to the end of the word before, as in a text field")
        view.keyDown(with: arrow(true))
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        view.keyDown(with: key(left, left, code: 123, [.function, .numericPad]))
        XCTAssertNil(view.typedSelection)
        XCTAssertEqual(sink.text, "\u{1b}[D")
        // The program drew something else there meanwhile: one character goes, as without a selection.
        sink.sent = []
        view.keyDown(with: arrow(true))
        view.feed(text: "\r❯ other ")
        view.keyDown(with: key("\u{7f}", "\u{7f}", code: 51, []))
        XCTAssertEqual(sink.sent, [0x7f])
    }

    func testTheSecondRowOfAnAgentsInputIsTypedTextToo() {
        let (view, _) = makeView()
        view.feed(text: "❯ a long prompt that goes\r\n  on here")
        view.keyDown(with: arrow(true))
        XCTAssertEqual(view.typedSelection?.text, "here")
        // An editor, a pager: the key is the program's.
        let (other, sink) = makeView()
        other.feed(text: "plain text")
        other.keyDown(with: arrow(true))
        XCTAssertNil(other.typedSelection)
        XCTAssertEqual(sink.text, "\u{1b}[1;4D")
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
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        settings.fontSize = 15
        settings.lineSpacing = 1.2
        settings.themeId = TerminalTheme.midnight.id
        let (view, _) = makeView()
        view.apply(settings)
        XCTAssertEqual(view.font.pointSize, 15)
        XCTAssertEqual(view.lineSpacing, 1.2, accuracy: 0.001)
        XCTAssertEqual(view.appliedTheme, settings.onLook(.midnight))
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

    /// QA P2 "Returning to a tab loses scrollback": a tab switch takes the focused terminal out of the window, which
    /// AppKit does without `resignFirstResponder`. The program must still hear a focus-out then, so the focus-in on
    /// return is a focus change for tmux and not a key typed in copy mode (which leaves the scrolled-back view).
    func testLeavingTheWindowWhileFocusedReportsFocusOutAndReturningReportsFocusIn() {
        let (view, sink) = makeView()
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 600, height: 300), styleMask: [.titled], backing: .buffered, defer: true)
        let host = NSView(frame: window.contentLayoutRect)
        window.contentView = host
        host.addSubview(view)
        view.feed(text: "\u{1b}[?1004h")       // tmux asks for focus reports (focus-events on)
        XCTAssertTrue(window.makeFirstResponder(view))
        sink.sent = []

        view.removeFromSuperview()              // another tab is shown
        XCTAssertTrue(window.firstResponder === window, "AppKit hands the keyboard to the window")
        XCTAssertEqual(sink.text, "\u{1b}[O")
        XCTAssertFalse(view.hasFocus)

        sink.sent = []
        host.addSubview(view)                   // back to the tab
        XCTAssertTrue(window.makeFirstResponder(view))
        XCTAssertEqual(sink.text, "\u{1b}[I")
    }

    func testLeavingTheWindowWithoutTheKeyboardReportsNothing() {
        let (view, sink) = makeView()
        let other = NSTextField(frame: CGRect(x: 0, y: 0, width: 50, height: 20))
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 600, height: 300), styleMask: [.titled], backing: .buffered, defer: true)
        let host = NSView(frame: window.contentLayoutRect)
        window.contentView = host
        host.addSubview(view)
        host.addSubview(other)
        view.feed(text: "\u{1b}[?1004h")
        XCTAssertTrue(window.makeFirstResponder(view))
        XCTAssertTrue(window.makeFirstResponder(other))   // the find bar took the keyboard: focus-out already sent
        XCTAssertEqual(sink.text.components(separatedBy: "\u{1b}[O").count - 1, 1)
        sink.sent = []
        view.removeFromSuperview()
        XCTAssertEqual(sink.text, "", "no second focus-out")
    }
}
