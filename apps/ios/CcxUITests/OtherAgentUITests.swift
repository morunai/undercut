import XCTest

/// A Mac with Codex beside Claude: marks, the choice for a new thread, and giving a thread to the other agent.
final class OtherAgentUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String], codex: String = "ready") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxMockCodex", codex, "-ccxNoNotificationPrompt", "YES", "-ccx.newThreadAgents", "{}"] + args
        app.launch()
        return app
    }

    @MainActor
    private func open(_ thread: String, codex: String = "ready", _ args: [String] = []) -> XCUIApplication {
        launch(["-ccxScreen", "thread", "-ccxThread", thread] + args, codex: codex)
    }

    @MainActor
    func testFromTheLimitCardToCodexAndTheEarlierConversation() {
        let app = open("thr_limit")
        let go = app.element("chat.handoff.codex")
        XCTAssertTrue(go.waitForExistence(timeout: 10))
        XCTAssertGreaterThan(go.frame.height, 43.9)
        sleep(1)
        screenshot(app, "agent-1-limit-card")
        go.tap()

        let confirm = app.element("handoff.confirm"), text = app.element("handoff.text")
        XCTAssertTrue(text.waitForExistence(timeout: 10))
        wait(for: confirm, "enabled == true", timeout: 5)
        sleep(1)
        screenshot(app, "agent-2-sheet")
        let note = app.element("handoff.note")
        note.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        note.typeText("Nhớ thêm test cho trường hợp đổi địa chỉ hai lần, và đừng sửa phần giao hàng vì bạn khác đang làm.")
        sleep(1)
        screenshot(app, "agent-5-sheet-keyboard")
        XCTAssertLessThanOrEqual(note.frame.maxY, confirm.frame.minY)
        XCTAssertTrue(confirm.isHittable)
        app.element("handoff.warnings").tap() // puts the keyboard away
        wait(for: app.keyboards.firstMatch, "exists == false", timeout: 5)
        text.tap()
        sleep(1)
        screenshot(app, "agent-3-sheet-open")
        for _ in 0..<8 { app.swipeUp(velocity: .fast) }
        sleep(1)
        screenshot(app, "agent-4-sheet-text-end")
        XCTAssertTrue(confirm.isHittable)
        confirm.tap()

        XCTAssertTrue(app.element("chat.handedOver").waitForExistence(timeout: 5))
        screenshot(app, "agent-6-handing-over")
        XCTAssertTrue(app.element("chat.handoffText").waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("thread.agent").exists)
        sleep(2)
        screenshot(app, "agent-7-divider")
        app.element("chat.handoffText").tap()
        XCTAssertTrue(app.element("sheet.handoff").waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-8-what-was-given")
        app.element("sheet.close").tap()
        let earlier = app.element("chat.earlier")
        wait(for: earlier, "hittable == true", timeout: 5)
        XCTAssertGreaterThan(earlier.frame.height, 43.9)
        earlier.tap()
        XCTAssertTrue(app.element("sheet.earlier").waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-9-earlier")
    }

    @MainActor
    func testARefusalStaysInTheSheet() {
        let app = open("thr_limit", codex: "refuses")
        XCTAssertTrue(app.element("chat.handoff.codex").waitForExistence(timeout: 10))
        app.element("chat.handoff.codex").tap()
        let confirm = app.element("handoff.confirm")
        wait(for: confirm, "enabled == true", timeout: 10)
        confirm.tap()
        XCTAssertTrue(app.element("handoff.problem").waitForExistence(timeout: 5))
        wait(for: confirm, "enabled == true", timeout: 5)
        screenshot(app, "agent-10-refused")
        app.element("handoff.cancel").tap()
        XCTAssertFalse(app.element("thread.agent").exists)
    }

    @MainActor
    func testAFailedHandoffLeadsBack() {
        let app = open("thr_handoff_failed")
        XCTAssertTrue(app.element("handoff.undo").waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("chat.earlier").waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-11-failed")
        app.element("handoff.undo").tap()
        wait(for: app.element("handoff.undo"), "exists == false", timeout: 5)
        XCTAssertFalse(app.element("thread.agent").exists)
    }

    /// Codex asks whether to trust the folder: its card leads back too, and the conversation with Claude is there again.
    @MainActor
    func testAQuestionBeforeItTakesOverLeadsBackToo() {
        let app = open("thr_limit", codex: "asks")
        XCTAssertTrue(app.element("chat.handoff.codex").waitForExistence(timeout: 10))
        app.element("chat.handoff.codex").tap()
        let confirm = app.element("handoff.confirm")
        wait(for: confirm, "enabled == true", timeout: 10)
        confirm.tap()
        let back = app.element("handoff.undo")
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("pendingInput.text").label.hasSuffix("Once it is answered, Codex takes over."))
        XCTAssertGreaterThan(back.frame.height, 43.9)
        sleep(1)
        screenshot(app, "agent-21-asks-first")
        app.element("thread.menu").tap()
        XCTAssertTrue(app.element("thread.handoff.undo").waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-22-asks-menu")
        app.element("thread.handoff.undo").tap()
        XCTAssertTrue(app.element("chat.handoff.codex").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("thread.agent").exists)
        XCTAssertFalse(back.exists)
    }

    @MainActor
    func testAllLevelsOfEffortCanBeChosen() {
        let app = open("thr_codex")
        XCTAssertTrue(app.element("composer.model").waitForExistence(timeout: 10))
        app.element("composer.model").tap()
        let effort = app.element("model.effort")
        XCTAssertTrue(effort.waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-23-effort")
        effort.tap()
        XCTAssertTrue(app.buttons["Persistent"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Low"].exists)
        screenshot(app, "agent-24-effort-menu")
        app.buttons["Persistent"].tap()
        wait(for: effort, "label CONTAINS %@ OR value CONTAINS 'Persistent'", "Persistent", timeout: 5)
    }

    @MainActor
    func testANewThreadCanBeCodex() {
        let app = launch(["-ccxScreen", "threads", "-ccxProject", "prj_storefront"])
        XCTAssertTrue(app.element("thread.row.thr_codex").waitForExistence(timeout: 10))
        sleep(1)
        screenshot(app, "agent-12-project-list")
        app.element("threads.new").tap()
        let codex = app.element("agent.codex")
        XCTAssertTrue(codex.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(codex.frame.height, 43.9)
        sleep(1)
        screenshot(app, "agent-13-new")
        codex.tap()
        wait(for: app.element("new.claude"), "label CONTAINS %@", "New Codex Thread", timeout: 5)
        sleep(1)
        screenshot(app, "agent-14-new-codex")
        app.element("new.claude").tap()
        XCTAssertTrue(app.element("thread.agent").waitForExistence(timeout: 10))
    }

    @MainActor
    func testWhatIsNotReadySaysWhy() {
        let app = launch(["-ccxScreen", "threads"], codex: "old")
        XCTAssertTrue(app.element("threads.new").waitForExistence(timeout: 10))
        app.element("threads.new").tap()
        XCTAssertTrue(app.element("agent.reason").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("agent.codex").isEnabled)
        sleep(1)
        screenshot(app, "agent-15-not-ready")
    }

    @MainActor
    func testScreens() {
        var app = launch(["-ccxScreen", "home"])
        XCTAssertTrue(app.element("home.usage").waitForExistence(timeout: 10))
        sleep(1)
        app.swipeUp()
        XCTAssertTrue(app.element("thread.row.thr_codex").waitForExistence(timeout: 5))
        screenshot(app, "agent-16-home")
        app.element("home.usage").tap()
        XCTAssertTrue(app.element("usage.agent.codex").waitForExistence(timeout: 5))
        app.swipeUp()
        sleep(1)
        screenshot(app, "agent-17-usage")
        app = open("thr_codex")
        XCTAssertTrue(app.element("thread.agent").waitForExistence(timeout: 10))
        sleep(1)
        screenshot(app, "agent-18-codex-chat")
        app.element("thread.menu").tap()
        XCTAssertTrue(app.element("thread.handoff.claude").waitForExistence(timeout: 5))
        sleep(1)
        screenshot(app, "agent-19-menu")
        app = open("thr_codex_busy")
        XCTAssertTrue(app.element("chat.working").waitForExistence(timeout: 10))
        screenshot(app, "agent-20-working")
    }
}
