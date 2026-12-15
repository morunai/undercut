import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Emoji grapheme clusters (ZWJ sequences, flags, skin tones, VS16) must land in the same cells however the bytes are
/// split across feeds, and match what tmux thinks the screen is. The fixtures are the exact bytes tmux 3.6 sends its
/// client for `printf '… 🧑‍💻 🇻🇳\n'`: it writes the first scalar of a cluster, backspaces (or `CHA`) over it and
/// rewrites the cell as the sequence grows (QA 2026-12-15 P1: the flag fragmented until the next redraw).
@MainActor
final class TerminalGraphemeTests: XCTestCase {
    /// tmux's live output for the type.sh line (bytes as tmux sent them, BS = \u{8}).
    static let tmuxTypeLine = "✓ ⚠ 你好 Tiếng Việt có dấu    🧑\u{8}\u{8}🧑\u{200D}\u{8}\u{8}🧑\u{200D}💻 🇻\u{8}🇻🇳\r\n"
    static let typeLine = "✓ ⚠ 你好 Tiếng Việt có dấu    🧑‍💻 🇻🇳"
    /// tmux's live output for wide.sh rows 4 and 5 (`CHA` and BS rewrites), and its echo of a typed flag.
    static let tmuxWideRows = "|🇻🇳🇺\u{1b}[2G🇻🇳🇺🇸ABCD|\r\n" +
        "|🧑\u{1b}[2G🧑\u{200D}\u{1b}[2G🧑\u{200D}💻🧑\u{8}\u{8}🧑\u{200D}\u{8}\u{8}🧑\u{200D}💻ABCD|\r\n" +
        "|🇻\u{8}🇻🇳|\r\n"
    static let wideRows = ["|🇻🇳🇺🇸ABCD|", "|🧑‍💻🧑‍💻ABCD|", "|🇻🇳|"]
    /// A program writing clusters directly (no tmux in between).
    static let rawClusters = "a🧑‍💻b🇻🇳c👍🏽d❤️e\u{65}\u{301}f👩‍👩‍👦g🇺🇸🇻🇳h"

    static let wide: Set<String> = ["你", "好", "🧑‍💻", "🇻🇳", "🇺🇸", "👍🏽", "❤️", "👩‍👩‍👦"]

    func makeView(cols: Int = 80) -> CcxTerminalView {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 900, height: 200))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        view.getTerminal().resize(cols: cols, rows: 8)
        return view
    }

    /// (grapheme, width) of each glyph on `row`, up to the last non-empty cell; fails on a stray trailing cell.
    func cells(_ view: CcxTerminalView, row: Int, file: StaticString = #filePath, line: UInt = #line) -> [String] {
        let t = view.getTerminal()
        guard let bufferLine = t.getLine(row: row) else { return [] }
        var out: [String] = []
        var col = 0
        while col < t.cols {
            let cd = bufferLine[col]
            let ch = t.getCharacter(for: cd)
            if (ch == "\0" || ch == " ") && cd.width == 1 { out.append(" "); col += 1; continue }
            XCTAssertGreaterThan(cd.width, 0, "row \(row) col \(col): trailing cell without its glyph", file: file, line: line)
            let width = max(Int(cd.width), 1)
            for tail in 1..<width where col + tail < t.cols {
                XCTAssertEqual(bufferLine[col + tail].width, 0, "row \(row) col \(col + tail): wide glyph's second cell",
                               file: file, line: line)
            }
            out.append("\(ch)/\(width)")
            col += width
        }
        while out.last == " " { out.removeLast() }
        return out
    }

    func expected(_ text: String) -> [String] {
        text.map { $0 == " " ? " " : "\($0)/\(Self.wide.contains(String($0)) ? 2 : 1)" }
    }

    func feedSplit(_ view: CcxTerminalView, _ bytes: [UInt8], at split: Int) {
        view.getTerminal().resetToInitialState()
        view.feed(byteArray: bytes[..<split])
        view.feed(byteArray: bytes[split...])
    }

    func testTmuxEmojiLineSplitAtEveryByte() {
        let view = makeView()
        let bytes = Array(Self.tmuxTypeLine.utf8)
        let want = expected(Self.typeLine)
        for split in 0...bytes.count {
            feedSplit(view, bytes, at: split)
            XCTAssertEqual(cells(view, row: 0), want, "split at byte \(split)")
            XCTAssertEqual(view.getTerminal().getCursorLocation().y, 1, "split at byte \(split)")
            if cells(view, row: 0) != want { return }
        }
        // Every flag and ZWJ sequence takes exactly two cells: 35 columns, as tmux counts them.
        XCTAssertEqual(want.reduce(0) { $0 + ($1 == " " ? 1 : Int($1.split(separator: "/").last!)!) }, 35)
    }

    func testTmuxEmojiLineFedByteByByte() {
        let view = makeView()
        for byte in Array(Self.tmuxTypeLine.utf8) { view.feed(byteArray: [byte][...]) }
        XCTAssertEqual(cells(view, row: 0), expected(Self.typeLine))
    }

    /// The same at 62 and 94 columns (the widths QA ran): the next character lands where tmux puts it.
    func testTmuxEmojiLineAtQAWidths() {
        for cols in [62, 94] {
            let view = makeView(cols: cols)
            view.feed(text: Self.tmuxTypeLine + "X")
            XCTAssertEqual(cells(view, row: 0), expected(Self.typeLine), "\(cols) columns")
            XCTAssertEqual(cells(view, row: 1), ["X/1"], "\(cols) columns")
        }
    }

    func testTmuxWideRowsSplitAtEveryByte() {
        let view = makeView()
        let bytes = Array(Self.tmuxWideRows.utf8)
        for split in 0...bytes.count {
            feedSplit(view, bytes, at: split)
            for (row, text) in Self.wideRows.enumerated() {
                XCTAssertEqual(cells(view, row: row), expected(text), "row \(row), split at byte \(split)")
            }
        }
    }

    func testDirectClustersSplitAtEveryByte() {
        let view = makeView()
        let bytes = Array(Self.rawClusters.utf8)
        let want = expected(Self.rawClusters)
        for split in 0...bytes.count {
            feedSplit(view, bytes, at: split)
            XCTAssertEqual(cells(view, row: 0), want, "split at byte \(split)")
            XCTAssertEqual(view.getTerminal().getCursorLocation().x, want.reduce(0) { $0 + ($1 == " " ? 1 : Int($1.split(separator: "/").last!)!) },
                           "cursor after the line, split at byte \(split)")
        }
    }

    /// Writing over half of a wide glyph leaves an empty cell, never half a glyph (xterm behaviour).
    func testOverwritingHalfAWideGlyphClearsTheOtherHalf() {
        let view = makeView()
        view.feed(text: "你好\u{1b}[2Gx\r\n🧑‍💻\u{1b}[1Gy")
        XCTAssertEqual(cells(view, row: 0), [" ", "x/1", "好/2"])
        XCTAssertEqual(cells(view, row: 1), ["y/1"])
    }

    /// What is drawn after the streamed tmux bytes is what a clean redraw of the same line draws.
    func testStreamedEmojiLineRendersLikeARedraw() throws {
        let streamed = makeView()
        for byte in Array(Self.tmuxTypeLine.utf8) { streamed.feed(byteArray: [byte][...]) }
        let redrawn = makeView()
        redrawn.feed(text: Self.typeLine + "\r\n")
        XCTAssertEqual(try snapshot(streamed), try snapshot(redrawn))
    }

    func snapshot(_ view: CcxTerminalView) throws -> Data {
        view.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        return try XCTUnwrap(rep.representation(using: .png, properties: [:]))
    }
}
