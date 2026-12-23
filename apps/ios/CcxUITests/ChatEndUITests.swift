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
        for _ in 0..<12 where working.exists {
            missed = working.exists && !working.isHittable ? missed + 1 : 0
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
            XCTAssertTrue(working.waitForExistence(timeout: 5))
            for _ in 0..<2 {
                app.navigationBars.buttons.element(boundBy: 0).tap()
                let row = app.element("thread.row.thr_long")
                XCTAssertTrue(row.waitForExistence(timeout: 5))
                row.tap()
                XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
                usleep(500_000)
                screenshot(app, "working-again-\(round)")
                let shown = app.descendants(matching: .any).matching(identifier: "chat.assistant").allElementsBoundByIndex
                XCTAssertTrue(shown.contains { $0.exists && $0.isHittable }, "nothing in sight")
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
