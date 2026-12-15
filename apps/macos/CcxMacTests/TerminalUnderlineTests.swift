import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Extended underlines (QA 2026-12-15 P2): with the daemon's `usstyle` terminal feature tmux sends SGR 4:2…4:5 and
/// 58 as below (bytes captured from tmux 3.6 with TERM=xterm-256color); each style must reach the cells and draw
/// differently from a plain underline.
@MainActor
final class TerminalUnderlineTests: XCTestCase {
    static let tmuxBytes = "\u{1b}[4mSingle\u{1b}(B\u{1b}[m \u{1b}[4:2mDouble\u{1b}(B\u{1b}[m \u{1b}[4:3mCurly\u{1b}[58:2:255:0:0mRed" +
        "\u{1b}(B\u{1b}[m \u{1b}[4:4mDot\u{1b}[58:5:196mX\u{1b}(B\u{1b}[m \u{1b}[4:5mDash\u{1b}(B\u{1b}[m\r\n"

    func makeView(_ text: String) -> CcxTerminalView {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 640, height: 120))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        view.feed(text: text)
        return view
    }

    func attr(_ view: CcxTerminalView, col: Int) -> Attribute {
        view.getTerminal().getCharData(col: col, row: 0)!.attribute
    }

    func testTmuxUnderlineSequencesReachTheCells() {
        let view = makeView(Self.tmuxBytes)
        // "Single Double CurlyRed DotX Dash"
        XCTAssertEqual(attr(view, col: 0).underlineStyle, .single)
        XCTAssertEqual(attr(view, col: 7).underlineStyle, .double)
        XCTAssertEqual(attr(view, col: 14).underlineStyle, .curly)
        XCTAssertNil(attr(view, col: 14).underlineColor)
        XCTAssertEqual(attr(view, col: 19).underlineStyle, .curly)
        XCTAssertEqual(attr(view, col: 19).underlineColor, .trueColor(red: 255, green: 0, blue: 0))
        XCTAssertEqual(attr(view, col: 23).underlineStyle, .dotted)
        XCTAssertEqual(attr(view, col: 26).underlineColor, .ansi256(code: 196))
        XCTAssertEqual(attr(view, col: 28).underlineStyle, .dashed)
        XCTAssertEqual(attr(view, col: 27).underlineStyle, .none, "reset between words")
    }

    /// Each style paints its own pixels under the same text.
    func testEachStyleDrawsDifferently() throws {
        var images: [UnderlineStyle: Data] = [:]
        for (style, sgr) in [(UnderlineStyle.single, "4"), (.double, "4:2"), (.curly, "4:3"), (.dotted, "4:4"), (.dashed, "4:5")] {
            let view = makeView("\u{1b}[\(sgr)mUnderline\u{1b}[m\r\n")
            view.layoutSubtreeIfNeeded()
            let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: rep)
            images[style] = rep.representation(using: .png, properties: [:])
        }
        XCTAssertEqual(Set(images.values).count, 5, "five distinct renderings")
    }
}

/// Nerd Font icons: an installed Nerd Font backs the terminal font for the glyphs it lacks.
@MainActor
final class SymbolFallbackTests: XCTestCase {
    func testPrefersTheSymbolsOnlyNerdFont() {
        XCTAssertNil(TerminalSettings.nerdFontFamily(in: ["SF Mono", "Menlo"]))
        XCTAssertEqual(TerminalSettings.nerdFontFamily(in: ["FiraCode Nerd Font", "JetBrainsMono Nerd Font Mono", "Menlo"]),
                       "JetBrainsMono Nerd Font Mono")
        XCTAssertEqual(TerminalSettings.nerdFontFamily(in: ["FiraCode Nerd Font", "Symbols Nerd Font Mono"]),
                       "Symbols Nerd Font Mono")
    }

    func testFallbackIsInTheCascadeListAndKeepsTheFont() throws {
        let base = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        let font = TerminalSettings.withSymbolFallback(base, family: "Menlo")
        XCTAssertEqual(font.fontName, base.fontName)
        XCTAssertEqual(font.pointSize, 12)
        let cascade = try XCTUnwrap(font.fontDescriptor.fontAttributes[.cascadeList] as? [NSFontDescriptor])
        XCTAssertEqual(cascade.first?.fontAttributes[.family] as? String, "Menlo")
        XCTAssertTrue(TerminalSettings.withSymbolFallback(base, family: nil) === base, "none installed: unchanged")
    }
}
