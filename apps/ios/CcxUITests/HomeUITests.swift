import XCTest

/// The home list against the mock daemon: every thread in one list, narrowed by project chips, a filter and search.
final class HomeUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String] = ["-ccxScreen", "home"]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxMockAcme", "YES", "-ccxNoNotificationPrompt", "YES"] + args
        app.launch()
        XCTAssertTrue(app.element("chip.all").waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func selected(_ app: XCUIApplication, _ id: String) -> Bool { app.element(id).isSelected }

    @MainActor
    func testSwitchesBetweenPairedMacs() {
        let app = launch(["-ccxScreen", "home", "-ccxMockMacs", "YES"])
        XCTAssertTrue(app.staticTexts["MacBook Pro"].waitForExistence(timeout: 5), "whose threads these are")
        let pill = app.element("connection.pill")
        pill.tap()
        XCTAssertTrue(app.buttons["Mac mini"].waitForExistence(timeout: 5))
        screenshot(app, "macs-1-menu")
        app.buttons["Mac mini"].tap()
        XCTAssertTrue(app.staticTexts["Mac mini"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("chip.all").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
        screenshot(app, "macs-2-other")
        pill.tap()
        app.element("connection.addMac").tap()
        XCTAssertTrue(app.element("pairing.close").waitForExistence(timeout: 5))
        screenshot(app, "macs-3-pair")
        app.element("pairing.close").tap()
        pill.tap()
        app.element("connection.disconnect").tap()
        let confirm = app.element("connection.disconnect.confirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.staticTexts["Undercut"].waitForExistence(timeout: 5), "one Mac left: it needs no name")
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
    }

    @MainActor
    func testAddsAFolderOfTheMacAsAProject() {
        let app = launch()
        let add = app.element("project.add")
        // At the end of the chips.
        for _ in 0..<6 where add.frame.maxX > app.frame.maxX {
            let row = app.element("chip.prj_acme").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            row.press(forDuration: 0.05, thenDragTo: row.withOffset(CGVector(dx: -250, dy: 0)))
        }
        add.tap()
        let confirm = app.element("project.add.confirm")
        XCTAssertTrue(app.element("project.add.up").waitForExistence(timeout: 5))
        while !app.element("project.add.open.Downloads").exists { app.element("project.add.up").tap() }
        XCTAssertFalse(confirm.isEnabled, "the home folder is no project")
        app.element("project.add.open.work").tap()
        XCTAssertTrue(app.element("project.add.open.invoices").waitForExistence(timeout: 5))
        screenshot(app, "add-1-folders")
        app.element("project.add.open.invoices").tap()
        XCTAssertTrue(app.staticTexts["No folders in here."].waitForExistence(timeout: 5))
        screenshot(app, "add-2-here")
        confirm.tap()
        XCTAssertTrue(app.staticTexts["No threads yet"].waitForExistence(timeout: 5), "it is picked")
        screenshot(app, "add-3-added")

        // Also where a new thread asks for its project.
        app.terminate()
        app.launch()
        XCTAssertTrue(app.element("chip.all").waitForExistence(timeout: 10))
        app.element("threads.new").tap()
        app.element("new.addProject").tap()
        XCTAssertTrue(app.element("project.add.open.work").waitForExistence(timeout: 5), "beside the newest project")
        app.element("project.add.open.work").tap()
        XCTAssertTrue(app.element("project.add.open.landing-page").waitForExistence(timeout: 5))
        app.element("project.add.open.landing-page").tap()
        XCTAssertTrue(app.element("project.add.open.assets").waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertTrue(app.element("new.claude").waitForExistence(timeout: 5), "on with the thread")
    }

    @MainActor
    func testAllThreadsInOneListByWhatTheyNeed() {
        let app = launch()
        XCTAssertTrue(selected(app, "chip.all"))
        let waiting = app.element("section.waiting"), working = app.element("section.working")
        XCTAssertTrue(waiting.waitForExistence(timeout: 5))
        screenshot(app, "home-1-all")
        XCTAssertEqual(app.element("chip.prj_acme").value as? String, "2 waiting for you, 4 working")
        // Threads of two projects next to each other, each naming its own.
        let edit = app.element("thread.row.thr_sk_1400"), trust = app.element("thread.row.thr_onboarding")
        XCTAssertTrue(edit.label.contains("acme-ws · wants Edit"), edit.label)
        XCTAssertTrue(trust.label.contains("storefront · trust this folder"), trust.label)
        XCTAssertLessThan(waiting.frame.minY, edit.frame.minY)
        // The cards of what waits can fill the screen.
        for _ in 0..<3 where !working.exists { app.swipeUp(velocity: .slow) }
        XCTAssertTrue(working.exists)
        if edit.exists { XCTAssertLessThan(edit.frame.minY, working.frame.minY) }
        app.swipeUp()
        screenshot(app, "home-2-scrolled")
        let done = app.element("section.done")
        for _ in 0..<4 where !(done.exists && done.isHittable) { app.swipeUp() }
        XCTAssertEqual(done.value as? String, "collapsed")
        screenshot(app, "home-3-end")
        done.tap()
        app.swipeUp()
        XCTAssertTrue(app.element("thread.row.thr_next16").waitForExistence(timeout: 5))
    }

    @MainActor
    func testAChipNarrowsTheListAndASecondTapShowsAll() {
        let app = launch()
        app.element("chip.prj_undercut").tap()
        XCTAssertTrue(app.element("project.menu").waitForExistence(timeout: 5))
        XCTAssertTrue(selected(app, "chip.prj_undercut"))
        XCTAssertFalse(app.element("section.waiting").exists)
        XCTAssertTrue(app.element("thread.row.thr_recovery_lazy").waitForExistence(timeout: 5))
        // The fork is under its thread, not on its own.
        XCTAssertLessThan(app.element("thread.row.thr_recovery").frame.minY, app.element("thread.row.thr_recovery_lazy").frame.minY)
        screenshot(app, "home-4-project")
        app.element("chip.prj_undercut").tap()
        XCTAssertTrue(app.element("section.waiting").waitForExistence(timeout: 5))
        XCTAssertTrue(selected(app, "chip.all"))
    }

    @MainActor
    func testThePickedProjectAndFoldsAreRemembered() {
        // Without -ccxScreen the list is as it was left.
        var app = launch([])
        app.element("chip.all").tap()
        let recent = app.element("section.recent")
        for _ in 0..<4 where !(recent.exists && recent.isHittable) { app.swipeUp() }
        let before = recent.value as? String
        recent.tap()
        wait(for: recent, "value != %@", before ?? "", timeout: 5)
        let after = recent.value as? String
        app.element("chip.prj_undercut").tap()
        XCTAssertTrue(app.element("project.menu").waitForExistence(timeout: 5))
        app.terminate()

        app = launch([])
        XCTAssertTrue(app.element("project.menu").waitForExistence(timeout: 5))
        XCTAssertTrue(selected(app, "chip.prj_undercut"))
        app.element("chip.all").tap()
        let again = app.element("section.recent")
        for _ in 0..<4 where !(again.exists && again.isHittable) { app.swipeUp() }
        XCTAssertEqual(again.value as? String, after)
        again.tap()
        wait(for: again, "value == %@", before ?? "", timeout: 5)
    }

    @MainActor
    func testFilterShowsOnlyWhatWaits() {
        let app = launch()
        app.element("home.filter").tap()
        app.buttons["Waiting for you"].tap()
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
        wait(for: app.element("section.working"), "exists == false", timeout: 5)
        app.element("chip.prj_dotfiles").tap()
        XCTAssertTrue(app.element("threads.filterEmpty").waitForExistence(timeout: 5))
        screenshot(app, "home-5-nothing-waits")
        app.element("threads.widen").tap()
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
    }

    @MainActor
    func testSearchFindsByTitleProjectAndBranch() {
        let app = launch()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("storefront redis")
        XCTAssertTrue(app.element("thread.row.thr_passkeys_redis").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("thread.row.thr_sk_1400").exists)
        screenshot(app, "home-6-search")
        field.clearAndType("perf/hooks")
        XCTAssertTrue(app.element("thread.row.thr_hook_latency").waitForExistence(timeout: 5))
        field.clearAndType("no such thing")
        XCTAssertTrue(app.element("threads.filterEmpty").waitForExistence(timeout: 5))
    }

    @MainActor
    func testNewThreadAsksForTheProject() {
        let app = launch()
        let new = app.element("threads.new")
        XCTAssertGreaterThan(new.frame.midY, app.frame.height * 0.85, "in reach of the thumb")
        new.tap()
        let project = app.element("new.in.prj_storefront")
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        screenshot(app, "home-7-new")
        project.tap()
        XCTAssertTrue(app.navigationBars["New in storefront"].waitForExistence(timeout: 5))
        app.element("new.claude").tap()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.element("section.waiting").waitForExistence(timeout: 5))
    }

    @MainActor
    func testAProjectIsRenamedAndRemovedFromItsMenu() {
        let app = launch()
        app.element("chip.prj_dotfiles").tap()
        let menu = app.element("project.menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 5))
        menu.tap()
        app.buttons["Rename…"].tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.clearAndType("home setup")
        app.alerts.buttons["Rename"].firstMatch.tap()
        wait(for: app.element("chip.prj_dotfiles"), "label == %@", "home setup", timeout: 5)
        menu.tap()
        app.element("project.remove").tap()
        let confirm = app.element("delete.confirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        screenshot(app, "home-8-remove-project")
    }

    @MainActor
    func testWorkspaceLanesOpenFromTheProjectMenu() {
        let app = launch(["-ccxScreen", "threads", "-ccxProject", "prj_work"])
        XCTAssertTrue(app.element("project.path").label.contains("2 lanes"), app.element("project.path").label)
        app.element("project.menu").tap()
        app.buttons["Lanes"].tap()
        app.buttons["api · fix/webhook-retry"].tap()
        XCTAssertTrue(app.element("lane.close").waitForExistence(timeout: 5))
        app.element("lane.close").tap()
        XCTAssertTrue(app.element("project.menu").waitForExistence(timeout: 5))
    }

    @MainActor
    func testUsageShowsLimitsAndPace() {
        let app = launch()
        let usage = app.element("home.usage")
        XCTAssertTrue(usage.waitForExistence(timeout: 5))
        XCTAssertEqual(usage.value as? String, "5-hour limit 74% used")
        usage.tap()
        let cards = app.descendants(matching: .any).matching(identifier: "usage.limit")
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(cards.element(boundBy: 0).label.contains("Ahead of pace"), cards.element(boundBy: 0).label)
        XCTAssertTrue(cards.element(boundBy: 1).label.contains("Under pace"), cards.element(boundBy: 1).label)
        screenshot(app, "home-9-usage")
        app.element("usage.close").tap()
    }

    /// The largest text sizes: nothing is cut to nothing, the chips and the new-thread button stay.
    @MainActor
    func testLargestTextSize() {
        let app = launch(["-ccxScreen", "home", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("threads.new").isHittable)
        screenshot(app, "home-10-large-text")
    }
}
