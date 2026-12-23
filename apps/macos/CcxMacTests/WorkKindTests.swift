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
            for term in Set(kind.entry.words.split(separator: ",") + kind.entry.things.split(separator: ",") + kind.entry.generic.split(separator: ",")) {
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
            for term in kind.entry.words.split(separator: ",") + kind.entry.things.split(separator: ",") + kind.entry.generic.split(separator: ",") {
                assertKind(term.trimmingCharacters(in: .whitespaces), kind)
            }
        }
    }

    // MARK: Which kind

    func testWholeWordsOnly() {
        assertKind("Read the latest entry", nil)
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

    /// Orders, users, comments: nearly every app has them, so the work named beside them says more.
    func testWhatEveryAppHasYieldsToTheWork() {
        assertKind("Move orders to the new schema", .database)
        assertKind("Search orders by customer name", .search)
        assertKind("Import customers from CSV", .data)
        assertKind("User roles and permissions", .security)
        assertKind("Webhook retries", .integration)
        assertKind("Fix login session", .auth)
        // With nothing else they say what it is about, the last of a pair being the subject; a verb still counts less.
        assertKind("Sort the orders", .shop)
        assertKind("Fix user comments", .chat)
        assertKind("Add retry with backoff", .network)
        assertKind("Move it", .migration)
    }

    /// Titles as people and Claude write them: how many get an icon at all, so the plain sparkle stays the exception.
    /// Not a list of right answers; a change of the table that loses many of them shows here.
    func testMostTitlesGetAnIcon() {
        let titles = """
        Checkout crashes on iPad · Add a health check endpoint · Batch the analytics events · Avatar upload is blurry
        Move the settings into a sheet · Make the header sticky · Two users edit the same document · Drop support for Node 18
        Cancel a running export · Printer friendly receipts · Unread badge count is wrong · Recurring invoices
        Sort by distance · Why does the socket hang · Improve cold start · Draft the launch email · Swap icons in the tab bar
        Write a changelog entry · Password reset link expires · Snapshot tests for the card · Duplicate rows after import
        Merge the two user tables · Cache headers for static files · Replace moment with date-fns · Handle empty CSV files
        Trim the Docker image · Clean up old branches · Voice input for search · Prototype the new onboarding
        Investigate the memory spike · Localize the receipts · Speed up cold builds · Track shipping status
        Dark theme contrast · Notify the team on failure · Reorder the columns · Schedule posts · Podcast feed importer
        List virtualization · Implement undo for deletes · Fix cart rounding · Sidebar flickers on resize · README rewrite
        Reduce bundle size · Pagination for the activity feed · Session expires too early · Bluetooth pairing · Diff viewer
        Rebase onto main · Terminal selection survives output · Queue workers stall · SQL query is slow · Show who is typing
        Sửa lỗi upload ảnh · Thêm trang thống kê doanh số · Đăng nhập bằng Google · Tách component dùng chung
        Thử thư viện biểu đồ mới · Gộp hai bảng người dùng · Sao lưu dữ liệu hằng ngày · Rà soát quyền truy cập
        Màn hình trắng khi mở app · Hẹn giờ gửi tin nhắn · Dọn code cũ · Phân trang danh sách · Lên kế hoạch tuần sau
        """.replacingOccurrences(of: "\n", with: " · ").components(separatedBy: " · ")
        let without = titles.filter { WorkKind.derive(title: $0) == nil }
        XCTAssertGreaterThan(titles.count, 60)
        XCTAssertLessThanOrEqual(without.count * 20, titles.count, "without an icon: \(without)")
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
            WorkIcon.plain(for: Fixtures.thread(Fixtures.threadJSON(kind: kind, extra: extra)), project: "/tmp/app")
        }
        XCTAssertEqual(plain("task"), .claude)
        XCTAssertEqual(plain("terminal"), .terminal)
        XCTAssertEqual(plain("task", ["worktreePath": "/tmp/app-second"]), .worktree)
        XCTAssertEqual(plain("task", ["worktreePath": "/tmp/app"]), .claude)
        XCTAssertEqual(plain("task", ["ownsWorktree": true]), .worktree)
    }

    private func thread(_ title: String, kind: String = "task", _ extra: [String: Any] = [:]) -> CcxThread {
        var json = Fixtures.threadJSON(kind: kind, extra: extra)
        json["title"] = title
        return Fixtures.thread(json)
    }

    func testAShellKeepsTheTerminalMarkUntilClaudeRanOrAnIconWasChosen() {
        var never: [String: Any] = [:]
        never["activeSessionId"] = NSNull()
        XCTAssertEqual(WorkIcon.of(thread("Dev server", kind: "terminal", never)), .terminal)
        XCTAssertEqual(WorkIcon.of(thread("Dev server", kind: "terminal", ["activeSessionId": "s1"])), .kind(.server))
        XCTAssertEqual(WorkIcon.of(thread("Dev server", kind: "terminal", ["claudeRunning": true])), .kind(.server))
        XCTAssertEqual(WorkIcon.of(thread("Dev server", kind: "terminal", ["icon": ["kind": "game", "setBy": "claude"]])), .kind(.game))
    }

    /// After claude ended (its session stays on the thread) the daemon titles a terminal by its foreground job again:
    /// that must not change the icon with every command.
    func testATerminalTitledByItsJobKeepsTheTerminalMark() {
        var state = DaemonState()
        func icon(_ title: String, _ source: String, claudeRunning: Bool = false, _ extra: [String: Any] = [:]) -> WorkIcon? {
            var fields: [String: Any] = ["activeSessionId": "s1", "titleSource": source, "claudeRunning": claudeRunning, "branch": "fix/login"]
            fields.merge(extra) { $1 }
            state.apply(.threadUpserted(thread(title, kind: "terminal", fields)))
            return state.icons["thr_1"]
        }
        XCTAssertEqual(icon("claude — shop", "job", claudeRunning: true), .terminal, "a folder's name is not the work")
        XCTAssertEqual(icon("Fix login redirect", "prompt", claudeRunning: true), .kind(.auth))
        for job in ["zsh — shop", "npm test", "git status", "vim notes.md", "ssh prod"] {
            XCTAssertEqual(icon(job, "job"), .terminal, job)
        }
        XCTAssertEqual(icon("npm test", "job", ["icon": ["kind": "game", "setBy": "user"]]), .kind(.game))
        // Renamed: the title stays, so it says what the tab is for.
        XCTAssertEqual(icon("Fix login redirect", "user"), .kind(.auth))
    }

    /// The shared state keeps the icons: a new title or choice changes one, a status does not, a deleted thread is gone.
    func testTheStateKeepsEachThreadsIcon() {
        var state = DaemonState()
        var json = Fixtures.threadJSON()
        json["title"] = "Fix login"
        let id = json["id"] as! String
        func apply(_ change: (inout [String: Any]) -> Void) -> WorkIcon? {
            change(&json)
            state.apply(.threadUpserted(Fixtures.thread(json)))
            return state.icons[id]
        }
        XCTAssertEqual(apply { _ in }, .kind(.auth))
        XCTAssertEqual(apply { $0["title"] = "Fix the login redirect" }, .kind(.auth))
        XCTAssertEqual(apply { $0["title"] = "Release checklist" }, .kind(.release))
        XCTAssertEqual(apply { $0["icon"] = ["kind": "docs", "setBy": "claude"] }, .kind(.docs))
        XCTAssertEqual(apply { $0["title"] = "Fix login" }, .kind(.docs), "a choice survives a rename")
        XCTAssertEqual(apply { $0["icon"] = ["kind": "from-a-newer-version", "setBy": "user"] }, .kind(.auth))
        XCTAssertEqual(apply { $0["icon"] = nil }, .kind(.auth))
        state.apply(.threadStatus(threadId: id, status: .working))
        XCTAssertEqual(state.icons[id], .kind(.auth))
        state.apply(.threadRemoved(id: id))
        XCTAssertNil(state.icons[id])
    }

    func testOnlyAPickedIconIsSaid() {
        XCTAssertNil(thread("Fix login").pickedIconLabel)
        XCTAssertNil(thread("Fix login", ["icon": ["kind": "docs", "setBy": "claude"]]).pickedIconLabel)
        XCTAssertNil(thread("Fix login", ["icon": ["kind": "unknown", "setBy": "user"]]).pickedIconLabel)
        XCTAssertEqual(thread("Fix login", ["icon": ["kind": "docs", "setBy": "user"]]).pickedIconLabel, "Docs")
    }

    // MARK: The picker's search

    func testSearchFindsKindsByAnyOfTheirWords() {
        XCTAssertEqual(WorkKind.matching(""), WorkKind.allCases)
        XCTAssertEqual(WorkKind.matching("game").first, .game)
        XCTAssertEqual(WorkKind.matching("Docs").first, .docs)
        XCTAssertTrue(WorkKind.matching("login").contains(.auth))
        XCTAssertTrue(WorkKind.matching("đăng nh").contains(.auth))
        XCTAssertTrue(WorkKind.matching("dang nhap").contains(.auth))
        XCTAssertEqual(WorkKind.matching("zzz"), [])
        // The start of a word, not its middle.
        XCTAssertFalse(WorkKind.matching("est").contains(.test))
    }

    /// ↑ ↓ move by a row, ← → by a cell; at an edge the mark stays.
    func testArrowKeysMoveThroughThePickersGrid() {
        let row = ThreadIconPicker.columns, count = row * 2 + 3
        func step(_ from: Int?, _ by: Int) -> Int? { ThreadIconPicker.step(from: from, by: by, of: count) }
        XCTAssertEqual(step(nil, row), 0)
        XCTAssertEqual(step(1, row), row + 1)
        XCTAssertEqual(step(row + 1, -row), 1)
        XCTAssertEqual(step(1, -row), 1)
        XCTAssertEqual(step(0, 1), 1)
        XCTAssertEqual(step(0, -1), 0)
        XCTAssertEqual(step(row * 2 - 1, row), count - 1, "the last row is shorter")
        XCTAssertEqual(step(count - 1, row), count - 1)
        XCTAssertEqual(step(count - 1, 1), count - 1)
        XCTAssertNil(ThreadIconPicker.step(from: 0, by: row, of: 0))
    }

    /// The search field hands the arrow keys over, and keeps ← → for its text cursor when they are not taken.
    @MainActor func testTheSearchFieldHandsOverTheArrowKeys() {
        var moves: [String] = []
        var taken = true
        let field = CaptureField(captureId: "test", placeholder: "", text: .constant(""),
                                 onMove: { moves.append("row \($0)"); return true },
                                 onMoveSideways: { moves.append("cell \($0)"); return taken })
        let coordinator = field.makeCoordinator()
        func press(_ key: Selector) -> Bool { coordinator.control(NSTextField(), textView: NSTextView(), doCommandBy: key) }
        XCTAssertTrue(press(#selector(NSResponder.moveUp(_:))))
        XCTAssertTrue(press(#selector(NSResponder.moveDown(_:))))
        XCTAssertTrue(press(#selector(NSResponder.moveLeft(_:))))
        taken = false
        XCTAssertFalse(press(#selector(NSResponder.moveRight(_:))))
        XCTAssertEqual(moves, ["row -1", "row 1", "cell -1", "cell 1"])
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
