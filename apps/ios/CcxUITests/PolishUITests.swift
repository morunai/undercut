import XCTest

/// Cards that must be closable, and a composer that stays usable, against the mock daemon.
final class PolishUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = args + ["-ccxNoNotificationPrompt", "YES"]
        app.launch()
        return app
    }

    /// The whole target closes the card, not just the strokes of the "x". It must go at once: it leaves by itself later.
    @MainActor
    func testErrorCardClosesNearTheCornerOfItsButton() {
        let app = launch(["-ccxMockScript", "none", "-ccxMockError", "YES"])
        let close = app.element("error.dismiss")
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        XCTAssertGreaterThanOrEqual(close.frame.width, 44)
        XCTAssertGreaterThanOrEqual(close.frame.height, 44)
        close.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.1)).tap()
        wait(for: app.element("error.card"), "exists == false", timeout: 2)
    }

    @MainActor
    func testExitCardOverTheTerminalClosesAndStaysClosed() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "terminal", "-ccxThread", "thr_shell_exited"])
        let close = app.element("exit.dismiss")
        XCTAssertTrue(close.waitForExistence(timeout: 10))
        close.tap()
        wait(for: app.element("terminal.exit"), "exists == false", timeout: 3)
        // To the chat, which still offers the restart, and back.
        for card in ["exit.card", "No terminal"] {
            app.element("thread.menu").tap()
            app.element("thread.toggleTerminal").tap()
            XCTAssertTrue(app.descendants(matching: .any)[card].firstMatch.waitForExistence(timeout: 5), card)
        }
        XCTAssertFalse(app.element("terminal.exit").exists)
    }

    @MainActor
    func testComposerTakesADraftDuringAPermissionRequest() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "permission"])
        XCTAssertTrue(app.element("permission.allow").waitForExistence(timeout: 10))
        draft(app, "after this, run the tests", blocked: "card above")
        app.element("permission.deny").tap()
        wait(for: app.element("composer.send"), "enabled == true", timeout: 5)
        XCTAssertEqual(app.element("composer.field").value as? String, "after this, run the tests")
    }

    @MainActor
    func testComposerTakesADraftWhileOffline() {
        let app = launch(["-ccxMockScript", "offline", "-ccxScreen", "thread", "-ccxThread", "thr_ios_shell"])
        XCTAssertTrue(app.element("banner.offline").waitForExistence(timeout: 15))
        draft(app, "for later", blocked: "Offline")
    }

    @MainActor
    func testComposerTakesADraftWhileClaudeWorks() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ios_shell"])
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        draft(app, "next, the icon", blocked: "Claude is working")
    }

    @MainActor
    func testSendingFromFurtherUpShowsTheSentMessage() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long"])
        let field = app.element("composer.field")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("where am I")
        app.swipeDown()
        app.swipeDown()
        XCTAssertTrue(app.element("chat.scrollToBottom").waitForExistence(timeout: 5))
        app.element("composer.send").tap()
        let mine = app.elements("chat.user", where: "label == %@", "where am I").firstMatch
        XCTAssertTrue(mine.waitForExistence(timeout: 5))
        wait(for: mine, "hittable == true", timeout: 5)
        wait(for: app.element("chat.scrollToBottom"), "exists == false", timeout: 5)
        screenshot(app, "sent-from-further-up")
    }

    /// A tab running something else names it and leads to it, without a push to start Claude.
    @MainActor
    func testATabRunningAnotherProgramJustShowsIt() {
        let app = launch(["-ccxMockScript", "none", "-ccxMockAcme", "YES", "-ccxScreen", "thread",
                          "-ccxProject", "prj_acme", "-ccxThread", "thr_sk_dev"])
        XCTAssertTrue(app.element("thread.menu").waitForExistence(timeout: 10))
        XCTAssertFalse(app.element("terminal.startClaude").exists)
        app.element("thread.menu").tap()
        app.element("thread.toggleTerminal").tap()
        let program = app.element("composer.program")
        XCTAssertTrue(program.waitForExistence(timeout: 5))
        XCTAssertTrue(program.label.contains("dev server"), program.label)
        XCTAssertFalse(app.element("composer.startClaude").exists)
        screenshot(app, "terminal-other-program")
        app.element("composer.openTerminal").tap()
        XCTAssertTrue(app.staticTexts["No terminal"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func draft(_ app: XCUIApplication, _ text: String, blocked: String) {
        let field = app.element("composer.field")
        XCTAssertTrue(field.isEnabled)
        field.tap()
        field.typeText(text)
        XCTAssertFalse(app.element("composer.send").isEnabled)
        let why = app.element("composer.blocked")
        XCTAssertTrue(why.waitForExistence(timeout: 3))
        XCTAssertTrue(why.label.contains(blocked), why.label)
        XCTAssertEqual(field.value as? String, text)
    }
}
