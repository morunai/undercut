import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Claude Code inside ccx's tmux emits 24-bit colour (the daemon sets CLAUDE_CODE_TMUX_TRUECOLOR=1). The terminal
/// must paint those RGB values exactly: no palette mapping, no contrast or dimming adjustment. Claude orange is
/// rgb(215,119,87); the 256-colour fallback (#d7875f) is the "salmon" it must not become.
@MainActor
final class TerminalColorTests: XCTestCase {
    func render(_ text: String, theme: TerminalTheme = .ccxDark) throws -> NSBitmapImageRep {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        settings.themeId = theme.id
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        view.apply(settings)
        view.feed(text: text)
        view.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep
    }

    /// sRGB 0…255 of the pixel at the centre of cell (col, row).
    func pixel(_ rep: NSBitmapImageRep, col: Int, row: Int, cell: CGSize) -> (Int, Int, Int) {
        let scaleX = CGFloat(rep.pixelsWide) / rep.size.width
        let scaleY = CGFloat(rep.pixelsHigh) / rep.size.height
        let x = Int((CGFloat(col) + 0.5) * cell.width * scaleX)
        let y = Int((CGFloat(row) + 0.5) * cell.height * scaleY)
        let c = rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
        return (Int((c.redComponent * 255).rounded()), Int((c.greenComponent * 255).rounded()),
                Int((c.blueComponent * 255).rounded()))
    }

    func cellSize() -> CGSize {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        let t = view.getTerminal()
        return CGSize(width: view.bounds.width / CGFloat(t.cols), height: view.bounds.height / CGFloat(t.rows))
    }

    func assertColor(_ got: (Int, Int, Int), _ want: (Int, Int, Int), _ what: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertLessThanOrEqual(abs(got.0 - want.0) + abs(got.1 - want.1) + abs(got.2 - want.2), 3,
                                 "\(what): got rgb\(got), want rgb\(want)", file: file, line: line)
    }

    func testTruecolorBackgroundIsPaintedExactly() throws {
        // Row 0: Claude orange background; row 1: Claude Code's dark-theme greys and a blue, as 48;2.
        let text = "\u{1b}[48;2;215;119;87m      \u{1b}[0m\r\n\u{1b}[48;2;55;55;55m   \u{1b}[48;2;177;185;249m   \u{1b}[0m"
        let rep = try render(text)
        let cell = cellSize()
        assertColor(pixel(rep, col: 2, row: 0, cell: cell), (215, 119, 87), "48;2 Claude orange")
        assertColor(pixel(rep, col: 1, row: 1, cell: cell), (55, 55, 55), "48;2 grey")
        assertColor(pixel(rep, col: 4, row: 1, cell: cell), (177, 185, 249), "48;2 blue")
        // Not the 256-colour approximation.
        XCTAssertNotEqual(pixel(rep, col: 2, row: 0, cell: cell).1, 135)
    }

    func testTruecolorForegroundIsPaintedExactly() throws {
        // Full blocks (custom block glyphs fill the cell) in 38;2 colours, under every theme: themes only change
        // the default and the 16 ANSI colours, never RGB.
        for theme in TerminalTheme.all {
            let rep = try render("\u{1b}[38;2;215;119;87m\u{2588}\u{2588}\u{2588}\u{1b}[38;2;255;255;255m\u{2588}\u{2588}\u{1b}[0m",
                                 theme: theme)
            let cell = cellSize()
            assertColor(pixel(rep, col: 1, row: 0, cell: cell), (215, 119, 87), "38;2 orange on \(theme.id)")
            assertColor(pixel(rep, col: 4, row: 0, cell: cell), (255, 255, 255), "38;2 white on \(theme.id)")
        }
    }

    /// 256-colour indices 16…255 are the xterm cube / grey ramp under every theme (no theme-derived remapping).
    func testExtendedPaletteIsTheXtermCube() throws {
        for theme in TerminalTheme.all {
            let rep = try render("\u{1b}[48;5;173m    \u{1b}[48;5;244m    \u{1b}[0m", theme: theme)
            let cell = cellSize()
            assertColor(pixel(rep, col: 1, row: 0, cell: cell), (0xd7, 0x87, 0x5f), "38;5;173 on \(theme.id)")
            assertColor(pixel(rep, col: 5, row: 0, cell: cell), (128, 128, 128), "38;5;244 on \(theme.id)")
        }
    }

    /// Default colours (SGR 39/49) are the theme's, as sRGB, untouched.
    func testDefaultColorsAreTheThemeColors() {
        for theme in TerminalTheme.all {
            let settings = TerminalSettings(defaults: scratchDefaults())
            settings.themeId = theme.id
            let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 120))
            view.apply(settings)
            func rgb(_ c: NSColor) -> (Int, Int, Int) {
                let s = c.usingColorSpace(.sRGB)!
                return (Int((s.redComponent * 255).rounded()), Int((s.greenComponent * 255).rounded()), Int((s.blueComponent * 255).rounded()))
            }
            func hex(_ v: UInt32) -> (Int, Int, Int) { (Int(v >> 16 & 0xFF), Int(v >> 8 & 0xFF), Int(v & 0xFF)) }
            assertColor(rgb(view.nativeBackgroundColor), hex(theme.background), "\(theme.id) background")
            assertColor(rgb(view.nativeForegroundColor), hex(theme.foreground), "\(theme.id) foreground")
        }
    }
}
