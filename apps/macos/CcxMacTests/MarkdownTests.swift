import AppKit
import SwiftUI
import XCTest
@testable import Ccx

final class MarkdownTests: XCTestCase {
    func testProseAndLists() throws {
        let blocks = MarkdownParser.parse("## Plan\nSee [docs](https://example.com) and `help`.\n- one\n  - two\n\n1. first\n2. second\n---")
        XCTAssertEqual(blocks.count, 5)
        guard case .heading(2, _) = blocks[0].kind, case .paragraph(let prose) = blocks[1].kind,
              case .list(let bullets) = blocks[2].kind, case .list(let numbers) = blocks[3].kind,
              case .rule = blocks[4].kind else { return XCTFail("Unexpected blocks") }
        XCTAssertTrue(prose.runs.contains { $0.link?.host == "example.com" })
        XCTAssertTrue(prose.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        XCTAssertEqual(bullets.map(\.depth), [0, 1])
        XCTAssertEqual(numbers.map(\.marker), ["1.", "2."])
    }

    func testTablePipesAlignmentAndInlineMarkup() {
        let blocks = MarkdownParser.parse("""
        Name | State | Count
        :--- | :---: | ---:
        | A \\| B | **Ready** | 2 |
        C || 3 | extra
        > Draft | reply
        """)
        guard blocks.count == 2, case .table(let table) = blocks[0].kind,
              case .quote = blocks[1].kind else { return XCTFail("Expected a table then a quote") }
        XCTAssertEqual(table.columns, [.leading, .center, .trailing])
        XCTAssertEqual(table.rows.map { $0.map { String($0.characters) } },
                       [["Name", "State", "Count"], ["A | B", "Ready", "2"], ["C", "", "3"]])
        XCTAssertTrue(table.rows[1][1].runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
    }

    /// A cell that wraps makes its row taller, instead of spilling its second line over the next row.
    @MainActor func testWrappedTableCellGrowsItsRow() {
        func height(_ cell: String) -> CGFloat {
            guard case .table(let table) = MarkdownParser.parse("A | B\n--- | ---\n\(cell) | x\ny | z").first?.kind
            else { XCTFail("Not a table"); return 0 }
            let view = NSHostingView(rootView: MarkdownTableView(table: table).frame(width: 600))
            view.layoutSubtreeIfNeeded()
            return view.fittingSize.height
        }
        let short = height("one line")
        let long = height(String(repeating: "a long cell that wraps ", count: 8))
        XCTAssertGreaterThan(long, short + 30, "short \(short), long \(long)")
    }

    func testInvalidTablesRemainProse() {
        for input in ["a | b\n| --- |", "a | b\n--- | :abc:", "a \\| b\n| --- |"] {
            guard case .paragraph = MarkdownParser.parse(input).first?.kind else { return XCTFail(input) }
        }
    }

    func testCodeCopyKeepsWhitespaceAndInnerFences() {
        let blocks = MarkdownParser.parse("````md\n  indented\n```\n\n````\n~~~\n  unfinished")
        guard blocks.count == 2, case .code("md", let first) = blocks[0].kind,
              case .code(nil, let second) = blocks[1].kind else { return XCTFail("Expected two code blocks") }
        XCTAssertEqual(first, "  indented\n```\n")
        XCTAssertEqual(second, "  unfinished")
    }

    func testQuoteCopyStripsOnlyMarkerAndOptionalSpace() {
        let blocks = MarkdownParser.parse("> **Hello**,\r\n>\r\n>   two spaces\n>no space\n\n> next")
        guard blocks.count == 2, case .quote(_, let first) = blocks[0].kind,
              case .quote(_, let second) = blocks[1].kind else { return XCTFail("Expected two drafts") }
        XCTAssertEqual(first, "**Hello**,\n\n  two spaces\nno space")
        XCTAssertEqual(second, "next")
    }
}
