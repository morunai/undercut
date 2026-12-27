import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

/// Plain rows are laid out from a table of glyphs: it must come out as CoreText lays them out.
@MainActor
final class TerminalPlainCellsTests: XCTestCase {
    /// Every glyph with its place and look, in the order of the columns.
    private func glyphs(_ picture: RowPicture) -> [String] {
        var out: [(CGPoint, String)] = []
        for run in picture.runs {
            let color = NSColor(cgColor: run.color)?.usingColorSpace(.sRGB)?.description ?? "?"
            for (glyph, p) in zip(run.glyphs, run.positions) {
                out.append((p, "\(CTFontCopyPostScriptName(run.font)) \(CTFontGetSize(run.font)) \(glyph) "
                    + String(format: "%.3f %.3f ", p.x, p.y) + color))
            }
        }
        return out.sorted { ($0.0.x, $0.1) < ($1.0.x, $1.1) }.map(\.1)
    }

    private func backgrounds(_ picture: RowPicture, cell: CGFloat, cols: Int) -> [CGColor?] {
        (0..<cols).map { col in
            let x = (CGFloat(col) + 0.5) * cell
            return picture.backgrounds.last { $0.x < x && x < $0.x + $0.width }?.color
        }
    }

    /// Compares the rows on screen; how many of them were plain.
    private func compare(_ view: TerminalView, _ what: String) throws -> Int {
        view.prepareRowPictures()
        let buffer = view.getTerminal().displayBuffer
        var plain = 0
        for row in buffer.yDisp..<buffer.yDisp + buffer.rows {
            let line = buffer.lines[row]
            guard let a = view.layOutPlainRow(line.getData(), marks: .init(), cols: buffer.cols) else { continue }
            let b = view.layOutShapedRow(row, line: line, in: buffer)
            plain += 1
            let one = glyphs(a), other = glyphs(b)
            if one != other {
                let i = zip(one, other).enumerated().first { $1.0 != $1.1 }?.offset ?? min(one.count, other.count)
                XCTFail("\(what) row \(row) glyph \(i) of \(one.count) and \(other.count): \(one.dropFirst(i).first ?? "-") by itself, "
                    + "\(other.dropFirst(i).first ?? "-") by CoreText, in \(line.translateToString(trimRight: true))")
            }
            XCTAssertEqual(backgrounds(a, cell: view.cellSize.width, cols: buffer.cols),
                           backgrounds(b, cell: view.cellSize.width, cols: buffer.cols), "\(what) row \(row)")
            XCTAssertEqual(String(describing: a.boxDrawings), String(describing: b.boxDrawings))
            XCTAssertEqual(String(describing: a.blockElements), String(describing: b.blockElements))
            XCTAssertEqual(String(describing: a.powerlineGlyphs), String(describing: b.powerlineGlyphs))
            XCTAssertEqual(a.above, max(b.above, 0), accuracy: 0.01, "\(what) row \(row)")
            XCTAssertEqual(a.below, max(b.below, 0), accuracy: 0.01, "\(what) row \(row)")
        }
        return plain
    }

    func testRecordedOutputIsLaidOutAsByCoreText() throws {
        for name in ["status", "scroll", "typing", "flood"] {
            let t = DrawnTerminal(cols: TerminalStream.cols, rows: TerminalStream.rows, defaults: scratchDefaults())
            var plain = 0, rows = 0
            for (i, frame) in try TerminalStream(name).frames.prefix(30).enumerated() {
                t.view.feed(byteArray: frame[...])
                if i % 5 == 0 {
                    plain += try compare(t.view, name)
                    rows += TerminalStream.rows
                }
            }
            XCTAssertGreaterThan(plain, rows / 2, "\(name): \(plain) of \(rows) rows are plain")
        }
    }

    func testEveryPlainCharacterInEveryFace() throws {
        for font in ["SF Mono", "Menlo", "Monaco", "Courier New", "Andale Mono"] {
            let t = DrawnTerminal(cols: 100, rows: 30, defaults: scratchDefaults())
            t.view.font = font == "SF Mono" ? .monospacedSystemFont(ofSize: 13, weight: .regular)
                : try XCTUnwrap(NSFont(name: font, size: 13), font)
            let cols = t.view.getTerminal().cols, rows = t.view.getTerminal().rows
            let codes = [0x21...0x7e, 0xa1...0x2ff, 0x370...0x52f, 0x1e00...0x1fff, 0x2010...0x205e, 0x2070...0x20cf, 0x2100...0x2bff]
                .flatMap { $0 }.compactMap { UnicodeScalar($0) }
            var plain = 0
            for (n, sgr) in ["0", "1", "3", "1;3;31;44", "7", "2;38;2;200;100;50"].enumerated() {
                for start in stride(from: n * 40, to: codes.count, by: cols * rows) {
                    var text = "\u{1b}[H\u{1b}[2J\u{1b}[\(sgr)m"
                    for (i, scalar) in codes[start..<min(codes.count, start + cols * rows - 1)].enumerated() {
                        text += "\u{1b}[\(i / cols + 1);\(i % cols + 1)H\(Character(scalar))"
                    }
                    t.view.feed(text: text)
                    plain += try compare(t.view, "\(font) \(sgr)")
                }
            }
            XCTAssertGreaterThan(plain, 20, font)
        }
    }

    /// What depends on more than the cell itself goes to CoreText.
    func testOtherRowsAreLeftToCoreText() {
        let t = DrawnTerminal(cols: 40, rows: 4, defaults: scratchDefaults())
        func isPlain(_ text: String) -> Bool {
            t.view.feed(text: "\u{1b}[0m\u{1b}[H\u{1b}[2J\(text)")
            t.view.prepareRowPictures()
            return t.view.layOutPlainRow(t.view.getTerminal().displayBuffer.lines[0].getData(), marks: .init(), cols: 40) != nil
        }
        XCTAssertTrue(isPlain("Tiếng Việt: xin chào │ └ • … != ==="))
        for text in ["⎿", "漢字", "😀", "e\u{301}\u{302}", "\u{1b}[4munderlined", "\u{1b}[9mstruck", "שלום", "ไทย"] {
            XCTAssertFalse(isPlain(text), text)
        }
    }

    /// The emulator stores these without the checks other characters need: all of them must pass those.
    func testLettersAndLinesTakeOneCellEach() {
        let t = Terminal(delegate: SilentDelegate(), options: TerminalOptions(cols: 10, rows: 2))
        for value in UInt32(0x80)...0x2fff where Terminal.isPlainLetterOrLine(value) {
            let scalar = Unicode.Scalar(value)!
            XCTAssertEqual(UnicodeUtil.columnWidth(rune: scalar), 1, String(value, radix: 16))
            XCTAssertEqual(scalar.properties.canonicalCombiningClass, .notReordered)
            // Also right after what joins with an emoji, and before a mark.
            t.feed(text: "\u{1b}[H\u{1b}[2K👩\u{200d}\(scalar)a\u{323}")
            XCTAssertEqual(t.getCharacter(for: t.buffer.lines[0][2]), Character(scalar))
            XCTAssertEqual(t.getCharacter(for: t.buffer.lines[0][3]), "a\u{323}")
            XCTAssertEqual(t.buffer.x, 4)
        }
        t.feed(text: "\u{1b}[H\u{1b}[2K\u{1b}[1;10H─│ế\u{323}")
        XCTAssertEqual(t.buffer.lines[0][9].code, 0x2500)
        XCTAssertEqual(t.buffer.lines[1][0].code, 0x2502, "wraps")
        XCTAssertEqual(t.getCharacter(for: t.buffer.lines[1][1]), "ế\u{323}")
    }

    private final class SilentDelegate: TerminalDelegate {
        func send(source: Terminal, data: ArraySlice<UInt8>) {}
    }
}
