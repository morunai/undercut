import XCTest

/// Every kind of row and card of a chat (`-ccxMockChat`), against the mock daemon.
final class ChatRowsUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ chat: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxMockChat", chat, "-ccxScreen", "thread", "-ccxThread", "thr_rows",
                               "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        XCTAssertTrue(app.element("thread.title").waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    func testLongMessagesFoldAndStepsSayWhatFailed() {
        let app = launch("rows")
        let more = app.buttons["Show Full Message"]
        let fold = app.buttons["Worked for 4m 12s"]
        for _ in 0..<12 where !(fold.exists && fold.isHittable && more.exists) { app.swipeDown(velocity: .slow) }
        XCTAssertTrue(more.exists)
        screenshot(app, "rows-1-top")
        fold.tap()
        let failed = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "1 failed")).firstMatch
        XCTAssertTrue(failed.waitForExistence(timeout: 5))
        screenshot(app, "rows-2-unfolded")
        failed.tap()
        let step = app.buttons.matching(NSPredicate(format: "label == %@", "Ran the cart tests")).firstMatch
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        XCTAssertEqual(step.value as? String, "failed")
        screenshot(app, "rows-3-steps")
        step.tap()
        let all = app.element("output.showAll")
        XCTAssertTrue(all.waitForExistence(timeout: 5))
        XCTAssertEqual(all.label, "Show All 214 Lines")
        screenshot(app, "rows-4-output")
        app.navigationBars["Bash"].buttons.firstMatch.tap()
        // The chat behind the sheet has the same line.
        let edits = app.buttons.matching(identifier: "Edited cart.ts")
        (edits.allElementsBoundByIndex.first { $0.isHittable } ?? edits.firstMatch).tap()
        XCTAssertTrue(app.element("diff").waitForExistence(timeout: 5))
        app.swipeUp()
        screenshot(app, "rows-5-diff")
        app.navigationBars["Edit"].buttons.firstMatch.tap()
        app.element("sheet.close").tap()
        more.tap()
        XCTAssertTrue(app.buttons["Show Less"].waitForExistence(timeout: 5))
    }

    /// A button in the chat keeps the keyboard up; a tap on the text closes it.
    @MainActor
    func testButtonsInTheChatKeepTheKeyboard() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxMockChat", "rows", "-ccxScreen", "thread", "-ccxThread", "thr_rows",
                               "-ccxNoNotificationPrompt", "YES", "-ccxChatTop", "YES"]
        app.launch()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        app.element("composer.field").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let more = app.buttons["Show Full Message"]
        for _ in 0..<6 where !(more.exists && more.isHittable) { app.swipeUp(velocity: .slow) }
        more.tap()
        XCTAssertTrue(app.buttons["Show Less"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.exists, "the button kept the keyboard")
        screenshot(app, "button-keeps-keyboard")
        let texts = app.descendants(matching: .any).matching(identifier: "chat.user").allElementsBoundByIndex
        guard let text = texts.first(where: \.isHittable) else { return XCTFail("no message in sight") }
        text.tap()
        wait(for: app.keyboards.firstMatch, "exists == false", timeout: 5)
    }

    /// The first messages are jumped to; an animated scroll over rows not measured yet used to stop halfway at times.
    @MainActor
    func testAChatOpensAtItsEnd() {
        for _ in 0..<4 {
            let app = launch("rows")
            XCTAssertTrue(app.element("chat.usage").waitForExistence(timeout: 10))
            XCTAssertTrue(app.element("chat.usage").isHittable)
            XCTAssertFalse(app.element("chat.scrollToBottom").exists)
            app.terminate()
        }
    }

    @MainActor
    func testCardsForPlansErrorsAndFiles() {
        let app = launch("rows")
        let usage = app.element("chat.usage")
        XCTAssertTrue(usage.waitForExistence(timeout: 10))
        screenshot(app, "cards-1-end")
        usage.tap()
        XCTAssertTrue(app.element("sheet.usage").waitForExistence(timeout: 5))
        screenshot(app, "cards-2-usage")
        app.element("sheet.close").tap()
        let plan = app.buttons["Show Full Plan"]
        for _ in 0..<6 where !(plan.exists && plan.isHittable) { app.swipeDown(velocity: .slow) }
        XCTAssertTrue(plan.isHittable)
        screenshot(app, "cards-3-plan")
        let files = app.element("chat.moreFiles")
        for _ in 0..<4 where !(files.exists && files.isHittable) { app.swipeDown(velocity: .slow) }
        screenshot(app, "cards-4-files")
        files.tap()
        wait(for: files, "exists == false", timeout: 3)
        let summary = app.element("chat.compacted")
        for _ in 0..<4 where !(summary.exists && summary.isHittable) { app.swipeDown(velocity: .slow) }
        screenshot(app, "cards-5-code")
        summary.tap()
        XCTAssertTrue(app.navigationBars["Summary"].waitForExistence(timeout: 5))
    }

    /// A file Claude sent is fetched from the Mac and shown here; one that is only named asks first.
    @MainActor
    func testFilesOfTheMacAreShownHere() {
        let app = launch("rows")
        XCTAssertTrue(app.element("chat.usage").waitForExistence(timeout: 10))
        let file = app.element("chat.file")
        for _ in 0..<8 where !(file.exists && file.isHittable) { app.swipeDown(velocity: .slow) }
        file.tap()
        let done = app.element("QLOverlayDoneButtonAccessibilityIdentifier")
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        sleep(2) // a tap while the page comes up only hides the buttons
        screenshot(app, "files-1-shown")
        done.tap()
        wait(for: done, "exists == false", timeout: 10)
        wait(for: file, "isHittable == true", timeout: 10)
        let link = app.links["cart.ts"].firstMatch
        for _ in 0..<8 where !(link.exists && link.isHittable) { app.swipeDown(velocity: .slow) }
        link.tap()
        XCTAssertTrue(app.element("link.open").waitForExistence(timeout: 5))
        screenshot(app, "files-2-link")
        app.element("link.open").tap()
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        sleep(1)
        screenshot(app, "files-3-code")
    }

    @MainActor
    func testAQuestionIsAnsweredHere() {
        let app = launch("question")
        XCTAssertTrue(app.staticTexts["How should an expired coupon behave?"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Keep it until checkout"].exists)
        XCTAssertFalse(app.element("permission.allow").exists)
        screenshot(app, "ask-1-question")
        app.element("permission.showTerminal").tap()
        XCTAssertTrue(app.staticTexts["No terminal"].waitForExistence(timeout: 5))
        // And back, with one tap.
        app.element("thread.chat").tap()
        XCTAssertTrue(app.element("permission.showTerminal").waitForExistence(timeout: 5))
        // One question at a time, each with an answer.
        let next = app.element("question.next"), send = app.element("question.send"), words = app.element("question.words")
        XCTAssertFalse(next.isEnabled)
        app.element("question.option.1").tap()
        XCTAssertTrue(app.element("question.option.1").isSelected)
        app.element("question.option.0").tap()
        XCTAssertFalse(app.element("question.option.1").isSelected)
        screenshot(app, "ask-1-question-chosen")
        next.tap()
        XCTAssertTrue(app.staticTexts["Which carts should be fixed now?"].waitForExistence(timeout: 5))
        XCTAssertFalse(send.isEnabled)
        app.element("question.option.0").tap()
        app.element("question.option.1").tap()
        words.tap()
        words.typeText("and those with a coupon")
        XCTAssertTrue(send.isHittable, "above the keyboard")
        XCTAssertFalse(app.element("composer.field").exists, "one field at a time")
        screenshot(app, "ask-1-question-words")
        // What was picked is still there after a look at the first question, and in another thread.
        app.element("question.back").tap()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("question.option.0").isSelected)
        next.tap()
        XCTAssertEqual(words.value as? String, "and those with a coupon")
        XCTAssertTrue(app.element("question.option.1").isSelected)
        send.tap()
        wait(for: send, "exists == false", timeout: 5)
        XCTAssertFalse(app.element("permission.showTerminal").exists)
    }

    @MainActor
    func testAnEditIsReviewedBeforeItIsAllowed() {
        let app = launch("edit")
        let review = app.element("permission.review")
        XCTAssertTrue(review.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["src/checkout/cart.ts"].exists)
        screenshot(app, "ask-2-edit")
        review.tap()
        XCTAssertTrue(app.navigationBars["cart.ts"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("diff").waitForExistence(timeout: 5))
        screenshot(app, "ask-3-review")
        // The card under the sheet has the same button.
        let allow = app.descendants(matching: .any).matching(identifier: "permission.allow").allElementsBoundByIndex
        allow.first { $0.isHittable }?.tap()
        wait(for: app.element("permission.allow"), "exists == false", timeout: 5)
    }

    @MainActor
    func testALongCommandSaysHowMuchThereIs() {
        let app = launch("command")
        let all = app.buttons["Show All 25 Lines"]
        XCTAssertTrue(all.waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("permission.howItRuns").label.contains("Runs outside the sandbox."))
        screenshot(app, "ask-4-command")
        all.tap()
        XCTAssertTrue(app.buttons["Show Less"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("permission.allow").isHittable)
        screenshot(app, "ask-5-command-open")
    }

    @MainActor
    func testAPlanAnExpiredRequestAndTheTrustDialog() {
        var app = launch("plan")
        XCTAssertTrue(app.staticTexts["Approve this plan?"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.element("permission.allow").label, "Approve")
        screenshot(app, "ask-6-plan")
        app.terminate()
        app = launch("expired")
        XCTAssertTrue(app.element("permission.expired").waitForExistence(timeout: 10))
        XCTAssertFalse(app.element("permission.allow").exists)
        XCTAssertTrue(app.element("permission.showTerminal").exists)
        screenshot(app, "ask-7-expired")
        app.terminate()
        app = launch("trust")
        XCTAssertTrue(app.element("trust.allow").waitForExistence(timeout: 10))
        XCTAssertEqual(app.element("trust.folder").label, "/Users/me/code/shop")
        screenshot(app, "ask-8-trust")
    }

    @MainActor
    func testTheTitleHasAMenuAndThePullRequestIsInTheHeader() {
        let app = launch("rows")
        XCTAssertTrue(app.element("pull-request").waitForExistence(timeout: 5))
        app.element("thread.title").tap()
        XCTAssertTrue(app.buttons["Copy Branch Name"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Open Pull Request #128"].exists)
        screenshot(app, "title-menu")
    }

    @MainActor
    func testTheJumpButtonSaysThatClaudeWorks() {
        var app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long", "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        let field = app.element("composer.field")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        app.swipeDown()
        var jump = app.element("chat.scrollToBottom")
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        screenshot(app, "jump-1-quiet")
        XCTAssertLessThan(jump.frame.width, 60)
        app.terminate()
        app = launch("working")
        XCTAssertTrue(app.element("chat.working").waitForExistence(timeout: 10))
        screenshot(app, "jump-2-working")
        app.swipeDown()
        app.swipeDown()
        jump = app.element("chat.scrollToBottom")
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        XCTAssertEqual(jump.value as? String, "Claude is working")
        screenshot(app, "jump-3-working-further-up")
    }

    @MainActor
    func testStoppingADevServerAsksFirst() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_recovery", "-ccxSheet", "terminals",
                               "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        let dev = app.element("terminals.row.trm_dev")
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        dev.swipeLeft()
        app.element("terminals.stop").tap()
        let confirm = app.element("terminals.confirmStop")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        XCTAssertTrue(dev.exists)
        screenshot(app, "terminals-stop")
        confirm.tap()
        wait(for: dev, "exists == false", timeout: 5)
    }

    @MainActor
    func testAStoppedTerminalClosesItsScreen() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_recovery", "-ccxSheet", "terminals",
                               "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        let dev = app.element("terminals.row.trm_dev")
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        dev.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap() // the middle is a port
        let close = app.element("auxterminal.close")
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        app.element("auxterminal.more").tap()
        app.element("auxterminal.stop").tap()
        app.element("terminals.confirmStop").tap()
        wait(for: close, "exists == false", timeout: 5)
        XCTAssertTrue(app.element("terminals.sheet").exists)
        XCTAssertFalse(dev.exists)
    }

    @MainActor
    func testOfflineTheWorkingLineStandsStill() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "offline", "-ccxScreen", "thread", "-ccxThread", "thr_recovery", "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        XCTAssertTrue(app.element("chat.wasWorking").waitForExistence(timeout: 15))
        XCTAssertFalse(app.element("chat.working").exists)
        screenshot(app, "offline-was-working")
    }
}
