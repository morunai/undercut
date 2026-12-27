import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

@MainActor
final class TerminalCaretTests: XCTestCase {
    private func terminal() -> DrawnTerminal { DrawnTerminal(cols: 40, rows: 10, defaults: scratchDefaults()) }

    private func shown(_ t: DrawnTerminal) -> Bool { t.view.caretView.superview === t.view && !t.view.caretView.isHidden }

    func testTheCaretIsHiddenAndShownAsTheProgramAsks() {
        let t = terminal()
        XCTAssertTrue(shown(t))
        t.view.feed(text: "\u{1b}[?25l")
        t.display()
        XCTAssertFalse(shown(t))
        t.view.feed(text: "\u{1b}[?25h")
        t.display()
        XCTAssertTrue(shown(t))
    }

    /// Claude Code and tmux hide the caret while they draw a screen and show it again: with a view added or removed for
    /// it, the whole window was laid out for every step of a scroll.
    func testAScreenDrawnWithTheCaretHiddenMeanwhileChangesNoViews() {
        let t = terminal()
        let caret = t.view.caretView!
        let watch = caret.observe(\.isHidden) { _, _ in XCTFail("hidden or shown in the middle of a screen") }
        defer { watch.invalidate() }
        for i in 0..<20 {
            t.view.feed(text: "\u{1b}[?25l\u{1b}[H line \(i)")
            XCTAssertTrue(caret.superview === t.view)
            t.view.feed(text: "\u{1b}[5;3H\u{1b}[?25h")
            t.display()
        }
        XCTAssertTrue(shown(t))
    }

    func testAComposedTextKeepsItsCaretWhenTheProgramHidesIt() {
        let t = terminal()
        t.view.setMarkedText("vie", selectedRange: NSRange(location: 3, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        t.view.feed(text: "\u{1b}[?25l")
        t.display()
        XCTAssertTrue(shown(t))
        t.view.unmarkText()
        t.display()
        XCTAssertFalse(shown(t))
    }
}
