import XCTest

/// UI flows against the in-memory mock daemon (no network): always run.
final class MockFlowUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String], env: [String: String] = [:]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = args
        app.launchEnvironment = env
        app.launch()
        return app
    }

    @MainActor
    func testComposerSendsAndTheReplyStreamsIn() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_passkeys_redis"])
        let field = app.element("composer.field")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("hello from the ui test")
        app.element("composer.send").tap()
        let reply = app.elements("chat.assistant", where: "label CONTAINS %@", "hello from the ui test").firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        wait(for: app.element("thread.title"), "value == %@", "idle", timeout: 10)
    }

    /// The daemon serves the newest page first (here 16 messages, two steps): scrolling up fetches earlier pages.
    @MainActor
    func testLongTranscriptLoadsEarlierPagesOnScroll() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long",
                          "-ccxTranscriptPage", "16"])
        XCTAssertTrue(app.elements("chat.user", where: "label CONTAINS %@", "Step 250:").firstMatch.waitForExistence(timeout: 10))
        // The first page holds steps 249–250: any other step came from an earlier page, fetched at the top.
        let older = app.descendants(matching: .any).matching(identifier: "chat.user")
            .matching(NSPredicate(format: "NOT (label BEGINSWITH 'Step 249:') AND NOT (label BEGINSWITH 'Step 250:')")).firstMatch
        for _ in 0..<10 where !older.exists {
            app.swipeDown()
            _ = older.waitForExistence(timeout: 1)
        }
        XCTAssertTrue(older.exists)
        XCTAssertTrue(older.label.hasPrefix("Step "), older.label)
    }

    /// A newest page shorter than the screen brings the ones before it at once: the chat still opens at its end, and does
    /// not run through all of it.
    @MainActor
    func testAShortNewestPageLeavesTheChatAtItsEnd() {
        for page in ["4", "12", "16", "20", "24"] {
            let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long", "-ccxTranscriptPage", page])
            let last = app.elements("chat.user", where: "label CONTAINS %@", "Step 250:").firstMatch
            XCTAssertTrue(last.waitForExistence(timeout: 10), "pages of \(page)")
            Thread.sleep(forTimeInterval: 2)
            XCTAssertTrue(last.exists && last.isHittable, "pages of \(page)")
            XCTAssertFalse(app.elements("chat.user", where: "label CONTAINS %@", "Step 1:").firstMatch.exists)
            app.terminate()
        }
    }

    @MainActor
    func testTerminalTabExplainsTheMockHasNoTerminal() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "terminal"])
        XCTAssertTrue(app.staticTexts["No terminal"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testWorkspaceThreadListsItsLanes() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxProject", "prj_work",
                          "-ccxThread", "thr_billing"])
        let menu = app.element("thread.menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        let lane = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "api · fix/webhook-retry")).firstMatch
        XCTAssertTrue(lane.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "web · detached")).firstMatch.exists)
        lane.tap()
        XCTAssertTrue(app.staticTexts["No terminal"].waitForExistence(timeout: 10))
        app.element("lane.close").tap()
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
    }

    @MainActor
    func testToolRowOpensCommandAndOutputSheet() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ci_triage",
                          "-ccxChatTop", "YES"])
        let fold = app.element("chat.fold")
        XCTAssertTrue(fold.waitForExistence(timeout: 10))
        screenshot(app, "turn-folded")
        fold.tap()
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Inspected the failing run")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.staticTexts["Command"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Output"].exists)
        app.element("sheet.close").tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5))
    }

    @MainActor
    func testAgentRowOpensPromptAndSteps() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ci_triage"])
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Running agent")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.staticTexts["Prompt"].waitForExistence(timeout: 5))
        let steps = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Ran 17 commands")).firstMatch
        XCTAssertTrue(steps.waitForExistence(timeout: 5))
        steps.tap()
        let step = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Created worktree")).firstMatch
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        step.tap()
        XCTAssertTrue(app.staticTexts["Command"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testTasksRunningRowOpensBackgroundTasks() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ci_triage"])
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "1 task running")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.element("background.running").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("background.task").exists)
    }

    @MainActor
    func testSwipeDeletesAThreadAfterConfirming() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads"])
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "iOS Liquid Glass shell")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.swipeLeft()
        let delete = app.buttons["Delete"].firstMatch
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        delete.tap()
        let confirm = app.element("delete.confirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        wait(for: row, "exists == false", timeout: 5)
    }

    @MainActor
    func testRenameThreadFromTheMenu() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ios_shell"])
        let menu = app.element("thread.menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        app.buttons["Rename…"].firstMatch.tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.clearAndType("Glass shell v2")
        app.buttons["Rename"].firstMatch.tap()
        wait(for: app.element("thread.title"), "label == %@", "Glass shell v2", timeout: 5)
    }

    /// A nested fork moves to the top level (and says where it was forked from), then back under a thread.
    @MainActor
    func testMoveForkToTopLevelAndNestItAgain() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads", "-ccxProject", "prj_undercut"])
        let fork = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "lazy resume on tab open")).firstMatch
        XCTAssertTrue(fork.waitForExistence(timeout: 10))
        // The row's label combines its texts; the hint is part of it.
        let hint = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@",
                                                    "lazy resume on tab open", "forked from")).firstMatch
        XCTAssertFalse(hint.exists)
        fork.press(forDuration: 1)
        let toTop = app.buttons["Move to Top Level"].firstMatch
        XCTAssertTrue(toTop.waitForExistence(timeout: 5))
        toTop.tap()
        XCTAssertTrue(hint.waitForExistence(timeout: 5))

        fork.press(forDuration: 1)
        let nest = app.buttons["Nest Under…"].firstMatch
        XCTAssertTrue(nest.waitForExistence(timeout: 5))
        nest.tap()
        let target = app.element("nest.thr_recovery")
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        target.tap()
        wait(for: hint, "exists == false", timeout: 5)
    }

    @MainActor
    func testTakeOverWarnsBeforeClosingTheOtherClaude() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxProject", "prj_dotfiles",
                          "-ccxThread", "thr_zsh"])
        let start = app.element("takeover.start")
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        let confirm = app.element("takeover.confirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        wait(for: start, "exists == false", timeout: 5)
        XCTAssertTrue(app.element("composer.field").isEnabled)
    }

    @MainActor
    func testOfflineBannerOffersRetry() {
        let app = launch(["-ccxMockScript", "offline", "-ccxScreen", "thread", "-ccxThread", "thr_ci_triage"])
        XCTAssertTrue(app.element("banner.offline").waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("banner.retry").exists)
    }

    @MainActor
    func testWithoutANetworkTheBannerSaysItIsThisIPhone() {
        let app = launch(["-ccxMockScript", "offline", "-ccxScreen", "thread", "-ccxThread", "thr_ci_triage", "-ccxPhoneOffline", "YES"])
        XCTAssertTrue(app.element("banner.offline").waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["This iPhone is offline"].exists)
        XCTAssertFalse(app.element("banner.retry").exists)
        screenshot(app, "offline-iphone")
    }

    @MainActor
    func testTheConnectionMenuSaysWhenNotificationsAreOff() {
        for denied in [true, false] {
            let app = launch(["-ccxMockScript", "none", "-ccxScreen", "home"] + (denied ? ["-ccxNotificationsDenied", "YES"] : []))
            let pill = app.element("connection.pill")
            XCTAssertTrue(pill.waitForExistence(timeout: 10))
            pill.tap()
            XCTAssertTrue(app.buttons["Reconnect"].waitForExistence(timeout: 5))
            XCTAssertEqual(app.buttons["Notifications Are Off"].exists, denied)
            if denied { screenshot(app, "notifications-off") }
        }
    }

    @MainActor
    func testConnectScreenRefusesPlainHTTPOutsideTailscale() {
        let app = launch(["-ccxResetConfig", "YES"],
                         env: ["CCX_CONNECT_URL": "http://192.168.1.20:47800", "CCX_CONNECT_TOKEN": "not-a-real-token"])
        let submit = app.element("connect.submit")
        XCTAssertTrue(submit.waitForExistence(timeout: 10))
        submit.tap()
        let error = app.element("connect.error")
        XCTAssertTrue(error.waitForExistence(timeout: 5))
        XCTAssertTrue(error.label.contains("Tailscale"), error.label)
    }
}
