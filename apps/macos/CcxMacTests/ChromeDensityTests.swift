import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// Chrome density (QA 2026-12-15 P2): 820×560 pt gave 62×22 cells where Terminal.app fits 80×24 in 580×385 pt.
@MainActor
final class ChromeDensityTests: XCTestCase {
    func testDefaultsAreSizedLikeTerminalAndAUserChoiceIsKept() {
        let fresh = TerminalSettings(defaults: scratchDefaults())
        XCTAssertEqual(fresh.fontSize, 12)
        XCTAssertEqual(fresh.lineSpacing, 1.0)
        XCTAssertEqual(fresh.padding, 8)
        fresh.fontSize = 13
        fresh.lineSpacing = 1.12
        fresh.resetFontSize()
        XCTAssertEqual(fresh.fontSize, 12, "⌘0 goes back to the default")

        let defaults = scratchDefaults()
        defaults.set(14.0, forKey: "term.fontSize")
        defaults.set(1.2, forKey: "term.lineSpacing")
        defaults.set(12.0, forKey: "term.padding")
        let chosen = TerminalSettings(defaults: defaults)
        XCTAssertEqual(chosen.fontSize, 14)
        XCTAssertEqual(chosen.lineSpacing, 1.2)
        XCTAssertEqual(chosen.padding, 12)
    }

    /// ⌘+ / ⌘− in a chat change the chat's own size, kept apart from the terminal's and across launches.
    func testChatTextSizeIsItsOwnAndRemembered() {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        XCTAssertEqual(settings.chatFontSize, 14)
        XCTAssertEqual(settings.chatScale, 1)
        settings.bumpChatFontSize(1)
        settings.bumpChatFontSize(1)
        XCTAssertEqual(settings.chatFontSize, 16)
        XCTAssertEqual(settings.chatScale, 16.0 / 14, accuracy: 0.0001)
        XCTAssertEqual(settings.fontSize, 12, "the terminal's size is untouched")
        XCTAssertEqual(TerminalSettings(defaults: defaults).chatFontSize, 16, "remembered")
        for _ in 0..<30 { settings.bumpChatFontSize(-1) }
        XCTAssertEqual(settings.chatFontSize, 10, "smallest")
        for _ in 0..<30 { settings.bumpChatFontSize(1) }
        XCTAssertEqual(settings.chatFontSize, 24, "largest")
        settings.resetChatFontSize()
        XCTAssertEqual(settings.chatFontSize, 14, "⌘0")
    }

    /// The same terminal area holds more cells: rows about 1.25× the font size, as in Terminal.
    func testDefaultCellSize() {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 496, height: 400))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        let cell = view.cellSize
        XCTAssertLessThanOrEqual(cell.height, 15, "12 pt rows")
        XCTAssertLessThanOrEqual(cell.width, 7.5)
        let old = TerminalSettings(defaults: scratchDefaults())
        old.fontSize = 13
        old.lineSpacing = 1.12
        let before = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 496, height: 400))
        before.apply(old)
        XCTAssertGreaterThanOrEqual(view.getTerminal().cols - before.getTerminal().cols, 4)
        XCTAssertGreaterThanOrEqual(view.getTerminal().rows - before.getTerminal().rows, 4)
    }

    func testBannerDropsADetailThatRepeatsTheTitle() {
        XCTAssertNil(bannerDetail("Claude Code is not signed in.", unlike: "Claude Code isn't signed in"))
        XCTAssertNil(bannerDetail("  ", unlike: "Anything"))
        XCTAssertEqual(bannerDetail("Run `claude` once and sign in.", unlike: "Claude Code isn't signed in"),
                       "Run `claude` once and sign in.")
    }
}
