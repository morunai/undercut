import SwiftUI
import Testing
@testable import Ccx

@MainActor
struct TableLayoutTests {
    @Test func noColumnGetsLessThanItsLongestWord() {
        // An equal share would be 90.
        #expect(TableLayout.widths(natural: [200, 300, 300, 40], least: [120, 60, 60, 40], fitting: 360) == [120, 100, 100, 40])
        #expect(TableLayout.widths(natural: [900, 100, 600], fitting: 700) == [300, 100, 300])
    }

    @Test func aTableOfFourColumnsFitsThePhone() throws {
        let words = [["Page", "Sum today", "After the change", "Risk"], ["Checkout", "In the browser", "From the server", "Medium, it takes the payment"]]
        let table = MarkdownTable(columns: [.leading, .leading, .leading, .leading], rows: words.map { $0.map { AttributedString($0) } })
        let least = table.leastWidths(font: .systemFont(ofSize: 15, weight: .semibold), inset: 10)
        #expect(least.reduce(0, +) < 370)
        // A path does not push the others off the screen by itself.
        let path = MarkdownTable(columns: [.leading], rows: [[AttributedString(String(repeating: "/folder", count: 30))]])
        #expect(path.leastWidths(font: .systemFont(ofSize: 15), inset: 10) == [140])
    }
}
