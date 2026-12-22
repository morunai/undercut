import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

/// A terminal painted into a bitmap by its own invalidations: whatever it did not ask for keeps its old pixels, each
/// rectangle is drawn by itself, clipped to it, as AppKit does.
@MainActor
private final class PaintedTerminal {
    final class View: TerminalView {
        var invalid: [CGRect] = []
        override func setNeedsDisplay(_ invalidRect: NSRect) {
            invalid.append(invalidRect)
            super.setNeedsDisplay(invalidRect)
        }
        override var needsDisplay: Bool {
            didSet { if needsDisplay { invalid.append(bounds) } }
        }
    }

    let view: View
    let context: CGContext
    private let window: NSWindow
    private let sink = TerminalInputTests.Sink()
    private let scale: CGFloat = 2
    /// Updates that left at least half of the terminal alone.
    private(set) var partial = 0

    init(cols: Int, rows: Int, extraHeight: CGFloat) {
        view = View(frame: CGRect(x: 0, y: 0, width: 800, height: 400), font: .monospacedSystemFont(ofSize: 13, weight: .regular))
        view.terminalDelegate = sink
        view.antiAliasCustomBlockGlyphs = true
        view.useBrightColors = false
        view.keepsSelectionDuringOutput = true
        window = NSWindow(contentRect: view.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView?.addSubview(view)
        view.setFrameSize(NSSize(width: view.getOptimalFrameSize().width, height: 400))
        let cell = view.cellSize
        view.setFrameSize(NSSize(width: view.frame.width - (CGFloat(view.getTerminal().cols - cols)) * cell.width,
                                 height: cell.height * CGFloat(rows) + extraHeight))
        context = CGContext(data: nil, width: Int((view.bounds.width * scale).rounded(.up)),
                            height: Int((view.bounds.height * scale).rounded(.up)), bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.scaleBy(x: scale, y: scale)
        XCTAssertEqual(view.getTerminal().cols, cols)
        XCTAssertEqual(view.getTerminal().rows, rows)
        update()
    }

    func update(inFull: Bool = false) {
        view.updateDisplay()
        if inFull { view.needsDisplay = true }
        let rects = view.invalid.map { r in
            let x = (r.minX * scale).rounded(.down) / scale, y = (r.minY * scale).rounded(.down) / scale
            return CGRect(x: x, y: y, width: (r.maxX * scale).rounded(.up) / scale - x, height: (r.maxY * scale).rounded(.up) / scale - y)
        }
        view.invalid = []
        if rects.reduce(0, { $0 + $1.height }) < view.bounds.height / 2 { partial += 1 }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        for rect in rects {
            context.saveGState()
            context.clip(to: rect)
            view.draw(rect)
            context.restoreGState()
        }
        NSGraphicsContext.restoreGraphicsState()
        view.layer?.displayIfNeeded()
        view.invalid = []
    }

    /// Lines of the bitmap that differ from another's, by more than the rounding of a path's edge (a curly underline)
    /// that is drawn under another clip: one step of a channel.
    func linesDiffering(from other: PaintedTerminal) -> [Int] {
        let n = context.bytesPerRow, a = context.data!, b = other.context.data!
        return (0..<context.height).filter { line in
            let p = (a + line * n).assumingMemoryBound(to: UInt8.self), q = (b + line * n).assumingMemoryBound(to: UInt8.self)
            guard memcmp(p, q, context.width * 4) != 0 else { return false }
            return (0..<context.width * 4).contains { abs(Int(p[$0]) - Int(q[$0])) > 1 }
        }
    }

    var cellLines: Int { Int(view.cellSize.height * scale) }
}

/// Drawing only what changed must leave the same pixels as drawing everything: two terminals get the same bytes, one
/// redraws in full after every update.
@MainActor
final class TerminalRedrawTests: XCTestCase {
    private struct Random: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let x = state ^ (state >> 33)
            return x &* 0xff51afd7ed558ccd ^ (x >> 29)
        }
    }

    private static let cols = 60, rows = 16
    private static let words = [
        "plain text", "ẾỆỖ Ợ ữ ẵ", "ÅÊŨ|_gjpqy", "漢字かな", "😀👩‍👩‍👧🇻🇳❤️", "e\u{301}\u{302}\u{303}\u{304}\u{306}", "q\u{323}\u{324}\u{325}\u{331}",
        "├──┤║╬╝", "▁▄█▓▒░▀", "\u{e0b0}\u{e0b2}", "ﷺ", "✓ → ⏺ ✻", "        ", "fi fl -> != ===",
    ]

    private func update(_ r: inout Random, bidi: Bool, blocks: Bool) -> String {
        let e = "\u{1b}"
        func n(_ upper: Int) -> Int { Int.random(in: 1...upper, using: &r) }
        let place = "\(e)[\(n(Self.rows));\(n(Self.cols))H"
        switch n(blocks ? 22 : 16) {
        case 1...9:
            let sgr = ["0", "1", "3", "4", "4:2", "4:3", "4:3;58:2::255:80:80", "4:4", "4:5", "7", "9", "2", "38;5;\(n(255))",
                       "38;2;\(n(255));\(n(255));90", "48;5;\(n(255))", "48;2;\(n(255));60;\(n(255))"].randomElement(using: &r)!
            let word = bidi && n(6) == 1 ? "שלום العربية abc" : Self.words.randomElement(using: &r)!
            return "\(place)\(e)[\(sgr)m\(word)\(n(2) == 1 ? "\(e)[0m" : "")"
        case 10: return "\(place)\(e)[\(n(3) - 1)K"
        case 11: return "\(place)\(e)[\(n(4))\(["P", "@", "X"].randomElement(using: &r)!)"
        case 12: return "\(place)\(n(9))"
        // The far ends in one update, as a status line and an input line.
        case 13, 14: return "\(e)[1;1H\(n(999)) Working…\(e)[K\(e)[\(Self.rows - 1);3H\(Self.words.randomElement(using: &r)!)\(e)[K"
        case 15: return "\(place)\r\n"
        case 16: return "\(place)" + String(repeating: Self.words.randomElement(using: &r)!, count: 12)
        case 17: return "\(place)\(e)[\(n(3))\(["L", "M"].randomElement(using: &r)!)"
        case 18:
            let top = n(Self.rows - 3)
            return "\(e)[\(top);\(top + n(Self.rows - top))r\(e)[\(n(3))\(["S", "T"].randomElement(using: &r)!)\(e)[r"
        case 19: return "\(e)[\(Self.rows);1H" + String(repeating: "\r\nline \(n(99))", count: n(4))
        case 20: return "\(e)]4;\(n(15));rgb:\(n(9))0/\(n(9))0/\(n(9))0\u{7}"
        case 21: return n(4) == 1 ? "\(e)[2J" : "\(e)[?5\(n(2) == 1 ? "h" : "l")"
        default: return "\(place)\(e)#\([3, 4, 5, 5, 5, 6].randomElement(using: &r)!)"
        }
    }

    private func compare(seed: UInt64, steps: Int, extraHeight: CGFloat = 0, bidi: Bool = false, blocks: Bool = true,
                         file: StaticString = #filePath, line: UInt = #line) {
        var r = Random(state: seed)
        let a = PaintedTerminal(cols: Self.cols, rows: Self.rows, extraHeight: extraHeight)
        let b = PaintedTerminal(cols: Self.cols, rows: Self.rows, extraHeight: extraHeight)
        for step in 0..<steps {
            var text = ""
            for _ in 0..<Int.random(in: 1...3, using: &r) { text += update(&r, bidi: bidi, blocks: blocks) }
            let select = Int.random(in: 0..<12, using: &r)
            let ends = (0..<4).map { _ in Int.random(in: 0..<Self.rows, using: &r) }
            for t in [a, b] {
                autoreleasepool {
                    t.view.feed(text: text)
                    if select == 0 {
                        t.view.selection.setSelection(start: Position(col: ends[0], row: min(ends[1], ends[2])),
                                                      end: Position(col: ends[3], row: max(ends[1], ends[2])))
                    } else if select == 1 {
                        t.view.selection.active = false
                    }
                    t.update(inFull: t === b)
                }
            }
            let wrong = a.linesDiffering(from: b)
            guard !wrong.isEmpty else { continue }
            XCTFail("seed \(seed) step \(step): \(wrong.count) pixel lines differ, in rows \(Set(wrong.map { $0 / a.cellLines }).sorted()) "
                + "after \(text.debugDescription)", file: file, line: line)
            return
        }
        // Rows with right-to-left text are drawn whenever they lie between two touched ones.
        if !bidi { XCTAssertGreaterThan(a.partial, steps / 5, "most updates touch a few rows", file: file, line: line) }
    }

    func testRandomUpdatesDrawAsAFullRedraw() {
        for seed in 1...4 { compare(seed: UInt64(seed), steps: 120) }
    }

    /// Rows start between two pixels when the height is no whole number of them (the app's padding).
    func testAtAFractionalHeight() {
        for seed in 11...13 { compare(seed: UInt64(seed), steps: 100, extraHeight: 7.4) }
    }

    func testRightToLeftText() {
        for seed in 21...22 { compare(seed: UInt64(seed), steps: 100, bidi: true, blocks: false) }
    }

    /// The recorded streams, frame by frame.
    func testRecordedOutput() throws {
        for name in ["status", "scroll", "typing", "flood"] {
            let a = PaintedTerminal(cols: TerminalStream.cols, rows: TerminalStream.rows, extraHeight: 5)
            let b = PaintedTerminal(cols: TerminalStream.cols, rows: TerminalStream.rows, extraHeight: 5)
            for (i, frame) in try TerminalStream(name).frames.prefix(20).enumerated() {
                autoreleasepool {
                    for t in [a, b] {
                        t.view.feed(byteArray: frame[...])
                        t.update(inFull: t === b)
                    }
                    XCTAssertEqual(a.linesDiffering(from: b), [], "\(name) frame \(i)")
                }
            }
        }
    }

    /// A program that rewrites its status and input lines with much the same text costs those lines only.
    func testOnlyRowsThatLookDifferentAreDrawnAgain() throws {
        let t = PaintedTerminal(cols: Self.cols, rows: Self.rows, extraHeight: 0)
        t.view.feed(text: (1...Self.rows).map { "\u{1b}[\($0);1Hrow \($0)" }.joined())
        t.update()
        let built = t.view.rowPictures.built
        t.view.feed(text: "\u{1b}[1;1Hrow X\u{1b}[\(Self.rows);1Hrow Y" + (2...8).map { "\u{1b}[\($0);1Hrow \($0)" }.joined())
        t.view.updateDisplay()
        XCTAssertEqual(t.view.rowPictures.built, built + 2)
        XCTAssertEqual(t.view.invalid.count, 2, "two bands, not everything between them: \(t.view.invalid)")
        t.update()
        // What scrolls keeps its layout.
        t.view.feed(text: "\u{1b}[\(Self.rows);1H\r\nnew")
        t.update()
        XCTAssertEqual(t.view.rowPictures.built, built + 3)
    }

    /// A draw that ran between output and its update must not make the update skip a row.
    func testADrawBetweenOutputAndUpdateHidesNothing() {
        let a = PaintedTerminal(cols: Self.cols, rows: Self.rows, extraHeight: 0)
        let b = PaintedTerminal(cols: Self.cols, rows: Self.rows, extraHeight: 0)
        a.view.feed(text: "\u{1b}[3;1Hbefore")
        a.update()
        a.view.feed(text: "\u{1b}[3;1Hbetween")
        a.view.needsDisplay = true
        a.view.displayIfNeeded()   // into the layer, not into the bitmap
        a.view.feed(text: "\u{1b}[3;1Hbefore\u{1b}[K")
        a.view.invalid = []
        a.view.updateDisplay()
        XCTAssertFalse(a.view.invalid.isEmpty)
        a.update()
        b.view.feed(text: "\u{1b}[3;1Hbefore")
        b.update(inFull: true)
        XCTAssertEqual(a.linesDiffering(from: b), [])
    }
}
