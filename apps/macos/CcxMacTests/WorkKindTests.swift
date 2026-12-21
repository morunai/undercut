import AppKit
import XCTest
@testable import Ccx

/// The kind table and its derivation (shared with the iPhone app): whole words, English and Vietnamese, which kind
/// wins, and that small changes of a title keep its icon.
final class WorkKindTests: XCTestCase {
    private func assertKind(_ title: String, _ kind: WorkKind?, branch: String? = nil, line: UInt = #line) {
        XCTAssertEqual(WorkKind.derive(title: title, branch: branch), kind, "“\(title)”", line: line)
    }

    // MARK: The table

    func testEveryKindHasItsOwnSymbolThatExistsAndALabel() {
        let icons = WorkKind.allCases.map(WorkIcon.kind) + [.claude, .terminal, .worktree]
        for icon in icons {
            XCTAssertNotNil(NSImage(systemSymbolName: icon.symbol, accessibilityDescription: nil), icon.symbol)
            XCTAssertFalse(icon.symbol.contains("circle"), "\(icon.symbol): circles are statuses")
        }
        XCTAssertEqual(Set(icons.map(\.symbol)).count, icons.count)
        XCTAssertEqual(Set(WorkKind.allCases.map(\.label)).count, WorkKind.allCases.count)
    }

    /// macOS 14 and iOS 17 at the latest, from the system's own list of symbols.
    func testSymbolsExistOnTheOldestSupportedSystems() throws {
        let url = URL(fileURLWithPath: "/System/Library/CoreServices/CoreGlyphs.bundle/Contents/Resources/name_availability.plist")
        guard let data = try? Data(contentsOf: url),
              let plist = try PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let years = plist["symbols"] as? [String: String] else { throw XCTSkip("no symbol list on this system") }
        for kind in WorkKind.allCases {
            let year = try XCTUnwrap(years[kind.symbol], kind.symbol)
            XCTAssertLessThanOrEqual(try XCTUnwrap(Double(year)), 2023, "\(kind.symbol) needs a newer system")
        }
    }

    /// A word listed twice would mean whichever kind comes last; also after the accents are gone.
    func testNoWordNamesTwoKinds() {
        var owner: [String: WorkKind] = [:]
        for kind in WorkKind.allCases {
            for term in Set(kind.entry.words.split(separator: ",") + kind.entry.generic.split(separator: ",")) {
                let word = term.trimmingCharacters(in: .whitespaces)
                XCTAssertFalse(word.isEmpty, "\(kind)")
                XCTAssertEqual(word, word.lowercased())
                let keys = word.contains(" ") ? [word, WorkKind.unaccented(word)] : [word]
                for key in Set(keys) {
                    XCTAssertNil(owner[key].flatMap { $0 == kind ? nil : $0 }, "“\(key)” is also in \(kind)")
                    owner[key] = kind
                }
            }
        }
    }

    /// Every listed word leads to its kind as the text it is found in (a typo or an unreachable phrase shows here).
    func testEveryWordFindsItsKind() {
        for kind in WorkKind.allCases {
            for term in kind.entry.words.split(separator: ",") + kind.entry.generic.split(separator: ",") {
                assertKind(term.trimmingCharacters(in: .whitespaces), kind)
            }
        }
    }

    // MARK: Which kind

    func testWholeWordsOnly() {
        assertKind("Read the latest notes", nil)
        assertKind("Contest entry", nil)
        assertKind("Rapid capital", nil)
        assertKind("Fortress", nil)
        assertKind("Prefix the names", nil)
        assertKind("TESTS!", .test)
    }

    func testTheSubjectBeatsAGenericVerb() {
        assertKind("Fix login redirect loop", .auth)
        assertKind("Write the release checklist", .release)
        assertKind("Remove the old webhook", .integration)
        assertKind("Fix it", .fix)
        assertKind("Crash on launch", .fix)
        assertKind("Build a birdhouse", .build)
    }

    func testAnActivityTheTitleStartsWithWins() {
        assertKind("Research payment providers", .research)
        assertKind("Test the upload flow", .test)
        assertKind("Review payments PR", .review)
        assertKind("docs: explain the cache", .docs)
        assertKind("Speed up search", .performance)
        // Not at the start: the subject named first.
        assertKind("Payments: research providers", .payments)
    }

    func testOfEnglishWordsSideBySideTheLastIsTheSubject() {
        assertKind("Write login tests", .test)
        assertKind("Database migration for orders", .migration)
        assertKind("Add a payments API", .api)
        assertKind("Login for the payments page", .auth)
        assertKind("Login, tests", .auth)
        assertKind("Sign-in button", .layout)
    }

    func testVietnamese() {
        assertKind("Sửa lỗi đăng nhập", .auth)
        assertKind("Sửa lỗi nhỏ", .fix)
        assertKind("Viết tài liệu cho người mới", .docs)
        assertKind("Kiểm thử thanh toán", .test)
        assertKind("Tối ưu hiệu năng cuộn danh sách", .performance)
        assertKind("Thêm giao diện chế độ tối", .design)
        assertKind("Màn hình tìm kiếm", .layout)
        // Typed without accents: phrases only, a lone syllable is too ambiguous.
        assertKind("sua loi dang nhap", .auth)
        assertKind("Viet tai lieu", .docs)
        assertKind("anh", nil)
        // Decomposed accents, as some editors save them.
        assertKind("Đăng nhập".decomposedStringWithCanonicalMapping, .auth)
    }

    func testTheBranchOnlyHelpsWhenTheTitleSaysNothing() {
        assertKind("Second attempt", .auth, branch: "fix/login-redirect")
        assertKind("Second attempt", .fix, branch: "fix/spacing")
        assertKind("Fix the invoice total", .payments, branch: "feat/search")
        assertKind("Second attempt", nil, branch: "main")
        assertKind("", nil)
    }

    func testSmallChangesOfATitleKeepItsIcon() {
        for title in ["Fix login redirect", "FIX LOGIN REDIRECT!", "Fix the login redirect", "Fix login redirect (fork)",
                      "Fix login redirect on slow phones", "Fix logins redirect 2", "Login redirect"] {
            assertKind(title, .auth)
        }
    }

    // MARK: Resolution

    func testAChosenKindWinsAndAnUnknownNameFallsBackToTheDerivedOne() {
        func icon(_ chosen: String?, _ title: String) -> WorkIcon {
            WorkIcon.resolve(chosen: chosen, title: title, branch: nil, plain: .worktree)
        }
        XCTAssertEqual(icon("game", "Fix login"), .kind(.game))
        XCTAssertEqual(icon(nil, "Fix login"), .kind(.auth))
        XCTAssertEqual(icon("from-a-newer-version", "Fix login"), .kind(.auth))
        XCTAssertEqual(icon("from-a-newer-version", "Second attempt"), .worktree)
    }

    func testPlainMarkPerThreadKind() {
        func plain(_ kind: String, _ extra: [String: Any] = [:]) -> WorkIcon {
            WorkIcon.plain(for: Fixtures.thread(Fixtures.threadJSON(kind: kind, extra: extra)))
        }
        XCTAssertEqual(plain("task"), .claude)
        XCTAssertEqual(plain("terminal"), .terminal)
        XCTAssertEqual(plain("task", ["worktreePath": "/tmp/app-second"]), .worktree)
        XCTAssertEqual(plain("task", ["ownsWorktree": true]), .worktree)
    }

    /// The names go over the wire and into the database: a renamed case would lose people's choices.
    func testNamesAreStable() {
        XCTAssertEqual(WorkKind.allCases.map(\.rawValue).joined(separator: " "), """
        fix test review research experiment plan docs writing cleanup refactor migration performance release deploy build \
        git terminal config packages automation ai algorithm api server network cloud integration logs hardware security \
        auth database storage data files search design layout image motion form keyboard browser desktop mobile language \
        accessibility account payments shop email chat notifications schedule video audio game map learning
        """)
    }
}
