import AppKit
import SwiftUI
import XCTest
@testable import Ccx
@testable import SwiftTerm

@MainActor
final class TerminalCaretTests: XCTestCase {
    private func terminal() -> DrawnTerminal { DrawnTerminal(cols: 40, rows: 10, defaults: scratchDefaults()) }

    private func shown(_ t: DrawnTerminal) -> Bool { t.view.caretView.layer.superlayer === t.view.layer && !t.view.caretView.isHidden }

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
        let caret = t.view.caretView.layer
        let watch = caret.observe(\.isHidden) { _, _ in XCTFail("hidden or shown in the middle of a screen") }
        defer { watch.invalidate() }
        for i in 0..<20 {
            t.view.feed(text: "\u{1b}[?25l\u{1b}[H line \(i)")
            XCTAssertTrue(caret.superlayer === t.view.layer)
            t.view.feed(text: "\u{1b}[5;3H\u{1b}[?25h")
            t.display()
        }
        XCTAssertTrue(shown(t))
    }

    /// At the display's own rate the fading caret alone kept the window server at half a core.
    func testTheBlinkAsksForFewFrames() throws {
        let caret: CaretView = terminal().view.caretView
        caret.updateAnimation(to: true)
        let blink = try XCTUnwrap(caret.layer.animation(forKey: "opacity"))
        XCTAssertEqual(blink.preferredFrameRateRange.maximum, 30)
        XCTAssertEqual(blink.repeatCount, .infinity)
        caret.updateAnimation(to: false)
        XCTAssertNil(caret.layer.animation(forKey: "opacity"))
    }

    func testAComposedTextKeepsItsCaretWhenTheProgramHidesIt() {
        let t = terminal()
        t.view.setMarkedText("vie", selectedRange: NSRange(location: 3, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        t.view.feed(text: "\u{1b}[?25l")
        t.display()
        XCTAssertTrue(shown(t))
        XCTAssertGreaterThan(t.view.caretView.layer.zPosition, 0, "above the composed text")
        t.view.unmarkText()
        t.display()
        XCTAssertFalse(shown(t))
    }

    private final class CountingHost: NSHostingView<AnyView> {
        var layouts = 0
        override func layout() {
            layouts += 1
            super.layout()
        }
    }

    private struct Holder: NSViewRepresentable {
        let view: NSView
        func makeNSView(context: Context) -> NSView { view }
        func updateNSView(_ view: NSView, context: Context) {}
    }

    /// A caret that is a view, moved, went through the window's layout engine, which laid out all of SwiftUI's views.
    func testTypingLaysOutNothingAroundTheTerminal() {
        let t = terminal()
        t.view.removeFromSuperview()
        let host = CountingHost(rootView: AnyView(Holder(view: t.view).frame(width: 400, height: 200)))
        t.window.contentView = host
        host.layoutSubtreeIfNeeded()
        t.display()
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.layouts, 0)
        host.layouts = 0
        for i in 0..<20 {
            t.view.feed(text: i % 5 == 4 ? "\r\n漢\u{8}" : "a")
            t.display()
            host.layoutSubtreeIfNeeded()
        }
        XCTAssertEqual(host.layouts, 0)
    }

    /// Telex composes every word: the preview of it neither comes nor goes nor moves for the window's layout engine.
    func testComposingInTheSameLineLaysOutNothingAroundTheTerminal() {
        let t = terminal()
        t.view.removeFromSuperview()
        let host = CountingHost(rootView: AnyView(Holder(view: t.view).frame(width: 400, height: 200)))
        t.window.contentView = host
        func compose(_ words: [String]) {
            for word in words {
                for i in 1...word.count {
                    t.view.setMarkedText(String(word.prefix(i)), selectedRange: NSRange(location: i, length: 0),
                                         replacementRange: NSRange(location: NSNotFound, length: 0))
                    t.display()
                    host.layoutSubtreeIfNeeded()
                }
                t.view.insertText(word, replacementRange: NSRange(location: NSNotFound, length: 0))
                t.view.feed(text: word)
                t.display()
                host.layoutSubtreeIfNeeded()
            }
        }
        compose(["xin"])
        host.layouts = 0
        compose(["chào", "các", "bạn"])
        XCTAssertEqual(host.layouts, 0)
        XCTAssertEqual(t.view.caretFrame.minX, 13 * t.view.cellSize.width, accuracy: 0.01)
    }

    func testTheCaretFollowsTheCursorAndCoversWideGlyphs() {
        let t = terminal()
        let cell = t.view.cellSize
        t.view.feed(text: "abc")
        t.display()
        XCTAssertEqual(t.view.caretFrame.minX, 3 * cell.width, accuracy: 0.01)
        XCTAssertEqual(t.view.caretFrame.maxY, t.view.bounds.height, accuracy: 0.01)
        t.view.feed(text: "\r\n漢\r")
        t.display()
        XCTAssertEqual(t.view.caretFrame, CGRect(x: 0, y: t.view.bounds.height - 2 * cell.height, width: 2 * cell.width, height: cell.height))
    }

    func testTheCaretIsDrawnAgainOnlyWhenItLooksDifferent() {
        let t = terminal()
        t.view.getTerminal().setCursorStyle(.steadyBlock)
        t.view.feed(text: "a")
        t.display()
        let before = t.view.caretView.drawn
        for _ in 0..<10 {
            t.view.feed(text: "a")
            t.display()
        }
        XCTAssertEqual(t.view.caretView.drawn, before, "an empty cell under it each time")
        t.view.feed(text: "\u{1b}[D")
        t.display()
        XCTAssertEqual(t.view.caretView.drawn, before + 1, "over the letter now")
        t.view.caretColor = .systemRed
        t.display()
        XCTAssertEqual(t.view.caretView.drawn, before + 2)
    }

    /// The letter under a block caret is upright and in the caret's own text colour, also in a flipped view as in the app.
    func testTheLetterUnderABlockCaretIsUpright() throws {
        final class Flipped: NSView { override var isFlipped: Bool { true } }
        let t = terminal()
        let flipped = Flipped(frame: t.view.frame)
        flipped.wantsLayer = true
        t.view.removeFromSuperview()
        flipped.addSubview(t.view)
        t.window.contentView = flipped
        t.view.caretViewTracksFocus = false
        t.view.getTerminal().setCursorStyle(.steadyBlock)
        t.view.caretColor = NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)
        t.view.caretTextColor = NSColor(srgbRed: 0, green: 0, blue: 1, alpha: 1)
        t.view.feed(text: "L\u{8}")
        t.display()
        let layer = t.view.caretView.layer
        layer.displayIfNeeded()
        let w = Int(layer.bounds.width * 2), h = Int(layer.bounds.height * 2)
        let context = try XCTUnwrap(CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                              space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.scaleBy(x: 2, y: 2)
        layer.render(in: context)
        let pixels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        let blue = (0..<h).map { y in (0..<w).filter { pixels[(y * w + $0) * 4 + 2] > 128 }.count }
        let ink = try XCTUnwrap(blue.firstIndex { $0 > 0 })..<(try XCTUnwrap(blue.lastIndex { $0 > 0 }) + 1)
        XCTAssertGreaterThan(blue[ink.upperBound - 1], 2 * blue[ink.lowerBound], "the foot of the L is at the bottom")
        XCTAssertGreaterThan(pixels[0], 200, "the block around it")
    }
}
