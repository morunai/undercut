import AppKit
import SwiftTerm
import XCTest
@testable import Ccx

/// ⌘F marks its matches in the terminal grid (QA 2026-12-15 P2: only the results list showed them).
@MainActor
final class FindHighlightTests: XCTestCase {
    func makeView(_ text: String) -> CcxTerminalView {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 200))
        view.apply(TerminalSettings(defaults: scratchDefaults()))
        view.feed(text: text)
        return view
    }

    func testFindsEveryVisibleMatchWithItsCells() {
        let view = makeView("\u{1b}[34mNormal BLUE  \u{1b}[1mBold BLUE\u{1b}[0m\r\nblue sky\r\n你好 BLUE")
        let t = view.getTerminal()
        let hits = GridSearch.hits(in: t, query: GridQuery(text: "BLUE", caseSensitive: true))
        XCTAssertEqual(hits, [GridHit(row: 0, col: 7, cols: 4), GridHit(row: 0, col: 18, cols: 4),
                              GridHit(row: 2, col: 5, cols: 4)], "wide glyphs before a match count two columns")
        let any = GridSearch.hits(in: t, query: GridQuery(text: "blue"))
        XCTAssertEqual(any.count, 4, "case-insensitive by default, like the history search")
        let regex = GridSearch.hits(in: t, query: GridQuery(text: "B\\w+E", regex: true, caseSensitive: true))
        XCTAssertEqual(regex.count, 3)
        XCTAssertEqual(GridSearch.hits(in: t, query: GridQuery(text: "(", regex: true)), [], "a bad pattern marks nothing")
        XCTAssertEqual(GridSearch.hits(in: t, query: GridQuery(text: "好", caseSensitive: true)),
                       [GridHit(row: 2, col: 2, cols: 2)])
    }

    func testQueryShowsHighlightsAndFollowsOutput() {
        let view = makeView("one BLUE\r\n")
        XCTAssertTrue(view.findHits.isEmpty)
        view.findQuery = GridQuery(text: "blue")
        XCTAssertEqual(view.findHits, [GridHit(row: 0, col: 4, cols: 4)])
        view.feed(text: "two BLUE BLUE\r\n")
        view.refreshFindHighlights()
        XCTAssertEqual(view.findHits.count, 3)
        view.findQuery = nil
        XCTAssertTrue(view.findHits.isEmpty)
    }

    /// Only rows whose line changed are searched again, and lines that scroll are found where they went.
    func testOnlyChangedRowsAreSearchedAgain() {
        let view = makeView((1...5).map { "line \($0) BLUE\r\n" }.joined())
        view.findQuery = GridQuery(text: "blue")
        let all = view.findRows.searched
        XCTAssertGreaterThanOrEqual(all, 5)
        view.feed(text: "\u{1b}[2;1Hno match\u{1b}[K")
        view.refreshFindHighlights()
        XCTAssertEqual(view.findRows.searched, all + 1)
        XCTAssertEqual(view.findHits.map(\.row), [0, 2, 3, 4])
        view.feed(text: "\u{1b}[1;1H\u{1b}[M")
        view.refreshFindHighlights()
        XCTAssertEqual(view.findHits.map(\.row), [1, 2, 3])
        view.findQuery = GridQuery(text: "line")
        XCTAssertEqual(view.findHits.map(\.row), [1, 2, 3])
        XCTAssertEqual(view.findHits, GridSearch.hits(in: view.getTerminal(), query: GridQuery(text: "line")))
    }

    /// The marks are painted over the cells: soft yellow for a match, stronger orange for the current one.
    func testHighlightsArePaintedInTheGrid() throws {
        let view = makeView("BLUE    BLUE\r\nBLUE")
        view.findQuery = GridQuery(text: "BLUE")
        view.findCurrentRow = 1
        view.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: rep)
        let cell = view.cellSize
        func color(col: Int, row: Int) -> NSColor {
            let sx = CGFloat(rep.pixelsWide) / rep.size.width
            // Between glyph strokes: the cell's top edge area, 2 pt below the row's top.
            let x = Int((CGFloat(col) + 0.5) * cell.width * sx)
            let y = Int((CGFloat(row) * cell.height + 2) * sx)
            return rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
        }
        let match = color(col: 1, row: 0)
        let current = color(col: 1, row: 1)
        let plain = color(col: 6, row: 0)
        XCTAssertGreaterThan(match.redComponent - match.blueComponent, 0.1, "match is tinted yellow: \(match)")
        XCTAssertGreaterThan(current.redComponent - current.blueComponent, match.redComponent - match.blueComponent,
                             "current match is stronger: \(current) vs \(match)")
        XCTAssertLessThan(abs(plain.redComponent - plain.blueComponent), 0.05, "no tint outside matches: \(plain)")
    }

    func testCurrentScreenRowComesFromTheMatchAndTheScrollPosition() async throws {
        let api = FakeAPI()
        api.historyResult = Fixtures.decode(HistorySearchResponse.self, [
            "threadId": "thr_1", "query": "ERR", "regex": false, "lines": 1000, "truncated": false,
            "matches": [10, 905].map { ["line": $0, "text": "npm ERR! \($0)", "ranges": [["start": 4, "end": 7]], "before": [], "after": []] },
            "position": ["threadId": "thr_1", "live": true, "offset": 0, "historySize": 960, "paneHeight": 40, "topLine": 960]])
        api.scrollResult = Fixtures.position(live: false, offset: 60, history: 960, pane: 40)
        let h = ThreadHistory(threadId: "thr_1", api: api)
        XCTAssertNil(h.gridQuery, "closed: nothing marked")
        h.open()
        h.query = "ERR"
        XCTAssertEqual(h.gridQuery, GridQuery(text: "ERR"))
        h.search(immediately: true)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(h.current, 1)
        XCTAssertEqual(h.currentScreenRow, 5, "line 905 with the top row at 900")
        h.previous()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(h.currentScreenRow, "line 10 is not on screen at this position")
        h.close()
        XCTAssertNil(h.gridQuery)
    }
}
