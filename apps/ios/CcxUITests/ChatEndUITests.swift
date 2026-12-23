import XCTest

/// The chat opens at its end and stays there while Claude writes, unless the reader leaves it.
final class ChatEndUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long", "-ccxTranscriptPage", "60",
                               "-ccxNoNotificationPrompt", "YES"] + args
        app.launch()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        return app
    }

    /// The last message stands right above the composer.
    @MainActor
    private func assertAtEnd(_ app: XCUIApplication, _ last: XCUIElement, line: UInt = #line) {
        wait(for: last, "hittable == true", timeout: 5, line: line)
        let gap = app.element("composer.field").frame.minY - last.frame.maxY
        XCTAssertGreaterThan(gap, 0, line: line)
        XCTAssertLessThan(gap, 90, line: line)
    }

    @MainActor
    func testAThreadOpensAtItsEndEachTime() {
        let app = launch(["-ccxMockTranscriptDelay", "0.4"])
        for _ in 0..<4 {
            let replies = app.descendants(matching: .any).matching(identifier: "chat.assistant")
            XCTAssertTrue(replies.firstMatch.waitForExistence(timeout: 5))
            assertAtEnd(app, replies.element(boundBy: replies.count - 1))
            app.navigationBars.buttons.element(boundBy: 0).tap()
            let row = app.element("thread.row.thr_long")
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.tap()
        }
    }

    /// Older pages come in while it opens, and a row is anything from a line to several screens.
    @MainActor
    func testAThreadOfDeepTurnsOpensAtItsEndEachTime() {
        let app = launch(["-ccxMockDeepTurns", "YES", "-ccxMockTranscriptDelay", "0.15", "-ccxTranscriptPage", "200"])
        for n in 0..<6 {
            XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
            usleep(300_000)
            screenshot(app, "deep-\(n)a")
            usleep(1_000_000)
            screenshot(app, "deep-\(n)b")
            assertInSight(app)
            app.navigationBars.buttons.element(boundBy: 0).tap()
            let row = app.element("thread.row.thr_long")
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.tap()
        }
    }

    /// Earlier rows come in above what is read, which stays where it is.
    @MainActor
    func testScrollingBackBringsEarlierMessagesWithoutAJump() {
        let app = launch(["-ccxMockTranscriptDelay", "0.3"])
        /// Label and place of each message of the user that is built.
        func mine() -> [(label: String, y: CGFloat)] {
            var out: [(String, CGFloat)] = [], open: [any XCUIElementSnapshot] = []
            if let root = try? app.snapshot() { open = [root] }
            while let next = open.popLast() {
                if next.identifier == "chat.user" { out.append((next.label, next.frame.minY)) }
                open += next.children
            }
            return out
        }
        /// "Step 225: …" is the 225th; the last one is 250.
        func oldest() -> Int { mine().compactMap { Int($0.label.split(separator: ":")[0].split(separator: " ").last ?? "") }.min() ?? .max }
        let atFirst = oldest()
        for swipe in 0..<8 {
            app.scrollViews.firstMatch.swipeDown(velocity: .fast)
            usleep(1_200_000)
            let before = mine(), from = oldest()
            guard let read = before.first(where: { $0.y > 150 && $0.y < 650 }) else { continue }
            usleep(700_000)
            XCTAssertEqual(mine().first { $0.label == read.label }?.y ?? 0, read.y, accuracy: 2, "it moved after swipe \(swipe)")
            XCTAssertEqual(oldest(), from, "more came without scrolling")
        }
        XCTAssertLessThan(oldest(), atFirst - 10, "earlier messages")
        screenshot(app, "scrolled-back")
    }

    /// Something Claude wrote is right above the composer. By frames: the middle of a long message can be above the screen.
    @MainActor
    private func assertInSight(_ app: XCUIApplication, line: UInt = #line) {
        let bottom = app.element("composer.field").frame.minY
        let sight = CGRect(x: 0, y: bottom - 260, width: app.frame.width, height: 260)
        let shown = app.descendants(matching: .any).matching(identifier: "chat.assistant").allElementsBoundByIndex
        XCTAssertTrue(shown.contains { $0.exists && $0.frame.intersection(sight).height > 40 }, "nothing in sight", line: line)
    }

    @MainActor
    func testTheChatStaysAtItsEndWhileClaudeWritesALot() {
        let app = launch(["-ccxMockLongTurns", "YES"])
        app.element("composer.field").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.element("composer.field").typeText("go on")
        app.element("composer.send").tap()
        let working = app.element("chat.working")
        XCTAssertTrue(working.waitForExistence(timeout: 5))
        // Out of sight for a moment is a row on its way; twice in a row the chat has lost its end.
        var missed = 0
        let sight = app.element("composer.field").frame.minY
        for _ in 0..<12 {
            // One look: the turn can end between two questions.
            guard let line = try? working.snapshot().frame else { break }
            missed = line.midY > 0 && line.midY < sight ? 0 : missed + 1
            XCTAssertLessThan(missed, 2)
            usleep(300_000)
        }
        wait(for: working, "exists == false", timeout: 20)
        XCTAssertTrue(app.elements("chat.user", where: "label == %@", "go on").firstMatch.isHittable)
        screenshot(app, "after-a-long-turn")
    }

    /// In and out while the turn goes on: rows come and go meanwhile, and the chat must not open behind its end.
    @MainActor
    func testAWorkingThreadOpensAtItsEndEachTime() {
        let app = launch(["-ccxMockLongTurns", "YES"])
        for round in 0..<2 {
            app.element("composer.field").tap()
            app.element("composer.field").typeText("go on")
            app.element("composer.send").tap()
            let working = app.element("chat.working")
            if !working.waitForExistence(timeout: 5) { screenshot(app, "not-working-\(round)") }
            XCTAssertTrue(working.waitForExistence(timeout: 5))
            for _ in 0..<2 {
                app.navigationBars.buttons.element(boundBy: 0).tap()
                let row = app.element("thread.row.thr_long")
                XCTAssertTrue(row.waitForExistence(timeout: 5))
                row.tap()
                XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
                usleep(500_000)
                screenshot(app, "working-again-\(round)")
                assertInSight(app)
                if working.exists { wait(for: working, "hittable == true OR exists == false", timeout: 2) }
            }
            wait(for: working, "exists == false", timeout: 25)
        }
    }

    @MainActor
    func testAReaderWhoLeftTheEndIsNotPulledBack() {
        let app = launch(["-ccxMockLongTurns", "YES"])
        app.element("composer.field").tap()
        app.element("composer.field").typeText("go on")
        app.element("composer.send").tap()
        XCTAssertTrue(app.element("chat.working").waitForExistence(timeout: 5))
        app.scrollViews.firstMatch.swipeDown()
        let jump = app.element("chat.scrollToBottom")
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        wait(for: app.element("chat.working"), "exists == false", timeout: 25)
        XCTAssertTrue(jump.exists)
        screenshot(app, "left-the-end")
        jump.tap()
        wait(for: jump, "exists == false", timeout: 5)
    }
}
