import XCTest

/// Queue, Send now, Stop and drafts, against the mock daemon. `thr_ios_shell` works and never ends by itself.
final class ComposerUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ thread: String = "thr_ios_shell", _ args: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", thread,
                               "-ccxNoNotificationPrompt", "YES"] + args
        app.launch()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func write(_ app: XCUIApplication, _ text: String) {
        app.element("composer.field").tap()
        app.element("composer.field").typeText(text)
    }

    @MainActor
    func testAMessageWhileClaudeWorksIsQueuedThenSentNow() {
        let app = launch()
        write(app, "next, the icon")
        screenshot(app, "working-draft")
        app.element("composer.send").tap()
        let queued = app.elements("chat.queued", where: "label == %@", "next, the icon").firstMatch
        XCTAssertTrue(queued.waitForExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.exists) // more may follow
        write(app, "and the About window")
        app.element("composer.send").tap()
        let second = app.elements("chat.queued", where: "label == %@", "and the About window").firstMatch
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        wait(for: second, "hittable == true", timeout: 3)
        XCTAssertGreaterThan(second.frame.minY, app.element("chat.working").frame.minY)
        screenshot(app, "queued")
        app.element("chat.sendNow").tap()
        XCTAssertTrue(app.elements("chat.user", where: "label == %@", "next, the icon").firstMatch.waitForExistence(timeout: 5))
        wait(for: queued, "exists == false", timeout: 5)
        XCTAssertFalse(second.exists)
        screenshot(app, "sent-now")
    }

    @MainActor
    func testTheModelIsSwitchedAfterClaudeCodesQuestion() {
        let app = launch()
        let pill = app.element("composer.model")
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        XCTAssertEqual(pill.label, "Model, Opus 5.6, effort High")
        pill.tap()
        let sonnet = app.element("model.sonnet")
        XCTAssertTrue(sonnet.waitForExistence(timeout: 5))
        screenshot(app, "model-sheet")
        sonnet.tap()
        let ok = app.alerts.buttons["Switch"]
        XCTAssertTrue(ok.waitForExistence(timeout: 5))
        screenshot(app, "model-question")
        ok.tap()
        wait(for: sonnet, "selected == true", timeout: 5)
        app.buttons["Max"].tap()
        app.element("sheet.close").tap()
        wait(for: pill, "label == %@", "Model, Sonnet 5.6, effort Max", timeout: 5)
        screenshot(app, "model-switched")
    }

    /// Every terminal of the thread is one menu away, and the chat is one tap back.
    @MainActor
    func testTheTerminalMenuListsThemAll() {
        let app = launch()
        app.element("thread.terminals").tap()
        XCTAssertTrue(app.element("thread.toggleTerminal").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("thread.newTerminal").exists)
        screenshot(app, "terminal-menu")
        app.element("thread.toggleTerminal").tap()
        let chat = app.element("thread.chat")
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
    }

    @MainActor
    func testSendNowFromTheSendButtonsMenu() {
        let app = launch()
        write(app, "stop, wrong file")
        app.element("composer.send").press(forDuration: 1)
        let now = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'Send now'")).firstMatch
        XCTAssertTrue(now.waitForExistence(timeout: 5))
        screenshot(app, "send-menu")
        now.tap()
        XCTAssertTrue(app.staticTexts["Stopped"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.elements("chat.user", where: "label == %@", "stop, wrong file").firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("chat.queued").exists)
    }

    @MainActor
    func testStopAndSendKeepTheirPlaces() {
        let app = launch()
        let stop = app.element("composer.stop"), send = app.element("composer.send")
        XCTAssertTrue(stop.waitForExistence(timeout: 5))
        XCTAssertFalse(send.isEnabled)
        XCTAssertFalse(stop.frame.intersects(send.frame))
        let places = (stop: stop.frame.midX, send: send.frame.midX)
        screenshot(app, "working")
        write(app, "a draft")
        XCTAssertTrue(send.isEnabled)
        XCTAssertTrue(stop.isHittable) // also with a draft
        XCTAssertEqual(stop.frame.midX, places.stop, accuracy: 1)
        XCTAssertEqual(send.frame.midX, places.send, accuracy: 1)
        stop.tap()
        wait(for: stop, "exists == false", timeout: 5)
        XCTAssertEqual(send.frame.midX, places.send, accuracy: 1)
        XCTAssertTrue(app.staticTexts["Stopped"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("chat.working").exists)
        XCTAssertEqual(app.element("composer.field").value as? String, "a draft")
        screenshot(app, "stopped")
    }

    @MainActor
    func testADraftWithAttachmentsSurvivesBackAndRelaunch() {
        let app = launch("thr_passkeys_redis", ["-ccxProject", "prj_storefront", "-ccxDraftAttachments", "YES", "-ccxMockUploadDelay", "12"])
        write(app, "look at these")
        XCTAssertTrue(app.element("composer.attachments").waitForExistence(timeout: 5))
        // Away while they are still being sent.
        XCTAssertFalse(app.element("composer.send").isEnabled)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        wait(for: app.element("composer.field"), "exists == false", timeout: 5)
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'try Redis sessions'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        for _ in 0..<6 where !row.isHittable { app.swipeUp() }
        row.tap()
        check(app, "draft-after-back")

        app.terminate()
        let again = launch("thr_passkeys_redis", ["-ccxKeepDrafts", "YES"])
        check(again, "draft-after-relaunch")
        again.element("composer.send").tap()
        XCTAssertTrue(again.elements("chat.user", where: "label CONTAINS %@", "look at these").firstMatch.waitForExistence(timeout: 5))
        wait(for: again.element("composer.attachments"), "exists == false", timeout: 5)

        again.terminate()
        let sent = launch("thr_passkeys_redis", ["-ccxKeepDrafts", "YES"])
        XCTAssertFalse(sent.element("composer.attachments").exists)
        XCTAssertNotEqual(sent.element("composer.field").value as? String, "look at these")
    }

    @MainActor
    private func check(_ app: XCUIApplication, _ shot: String) {
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
        XCTAssertEqual(app.element("composer.field").value as? String, "look at these")
        for name in ["Photo.jpg", "crash-log.txt"] {
            XCTAssertTrue(app.buttons["Remove \(name)"].waitForExistence(timeout: 5), name)
        }
        wait(for: app.element("composer.send"), "enabled == true", timeout: 20)
        screenshot(app, shot)
    }

    /// The text has the whole width above the buttons, and grows without losing the keyboard.
    @MainActor
    func testALongDraftGrowsAboveTheButtons() {
        let app = launch("thr_passkeys_redis")
        let field = app.element("composer.field"), plus = app.element("composer.plus")
        write(app, "short")
        XCTAssertLessThanOrEqual(field.frame.maxY, plus.frame.minY + 10)
        let low = field.frame.height
        field.typeText(" at first, but then it goes on for long enough to need a second line and a third one")
        wait(for: field, "value CONTAINS 'third one'", timeout: 5)
        XCTAssertGreaterThan(field.frame.height, low + 15)
        XCTAssertLessThanOrEqual(field.frame.maxY, plus.frame.minY + 10)
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        screenshot(app, "long-draft")
    }

    /// A permission card that comes while you write takes the keyboard's room; the draft stays.
    @MainActor
    func testACardThatComesWhileYouWriteClosesTheKeyboard() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "demo", "-ccxScreen", "thread", "-ccxThread", "thr_ios_shell",
                               "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        write(app, "and the icon")
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertTrue(app.element("permission.allow").waitForExistence(timeout: 40))
        wait(for: app.keyboards.firstMatch, "exists == false", timeout: 5)
        wait(for: app.element("permission.allow"), "hittable == true", timeout: 5)
        XCTAssertEqual(app.element("composer.field").value as? String, "and the icon")
        screenshot(app, "card-while-writing")
    }

    @MainActor
    func testATapInTheChatClosesTheKeyboard() {
        let app = launch("thr_ci_triage", ["-ccxChatTop", "YES"])
        app.element("composer.field").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.element("chat.user").tap()
        wait(for: app.keyboards.firstMatch, "exists == false", timeout: 5)
        app.element("chat.fold").tap()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Inspected the failing run")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        app.element("composer.field").tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        wait(for: row, "hittable == true", timeout: 5)
        row.tap()
        XCTAssertTrue(app.staticTexts["Command"].waitForExistence(timeout: 5))
        app.element("sheet.close").tap()
        wait(for: app.keyboards.firstMatch, "exists == false", timeout: 5)
    }
}
