import XCTest

/// Thread groups (api-changes §10) against the mock daemon's `acme-ws` workspace: "Auth renew" (open), "Bugs on staging"
/// (collapsed, a thread waiting for an Edit), "Sprint 47", No group and Done. Screenshots go to `CCX_E2E_SHOTS` when
/// set (apps/ios/screenshots/final/groups-*.png).
final class GroupsUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxMockAcme", "YES", "-ccxScreen", "threads",
                               "-ccxProject", "prj_acme", "-ccxNoNotificationPrompt", "YES"] + extra
        app.launch()
        XCTAssertTrue(app.element("group.toggle.Auth renew").waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func filter(_ app: XCUIApplication, _ title: String) {
        app.element("home.filter").tap()
        let choice = app.buttons[title]
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        choice.tap()
    }

    /// The list as the Mac shows it: groups with their chips, the folded "Bugs on staging" still showing what waits, No group,
    /// a folded Done; the triage filters.
    @MainActor
    func testGroupedListAndTriageFilters() {
        let app = launch()
        XCTAssertEqual(app.element("group.toggle.Bugs on staging").value as? String, "collapsed")
        XCTAssertTrue(app.element("thread.waiting.thr_sk_1400").exists, "a folded group shows its waiting thread")
        XCTAssertFalse(app.element("thread.row.thr_sk_1395").exists, "and nothing else")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "wants Edit")).firstMatch.exists)
        XCTAssertTrue(app.element("thread.activity").exists, "working rows show the live activity line")
        screenshot(app, "groups-1-list")

        app.swipeUp()
        XCTAssertTrue(app.element("section.ungrouped").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("thread.port.5173").exists)
        let done = app.element("section.done")
        XCTAssertTrue(done.exists)
        XCTAssertEqual(done.value as? String, "collapsed")
        XCTAssertFalse(app.element("thread.row.thr_sk_done_0").exists)
        screenshot(app, "groups-2-no-group-and-done")
        done.tap()
        XCTAssertTrue(app.element("thread.row.thr_sk_done_0").waitForExistence(timeout: 5))
        app.swipeUp()
        screenshot(app, "groups-3-done-open")

        app.swipeDown()
        app.swipeDown()
        filter(app, "Waiting for you")
        XCTAssertTrue(app.element("thread.row.thr_sk_1400").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("thread.row.thr_sk_1291").exists)
        XCTAssertFalse(app.element("thread.row.thr_sk_1280").exists)
        XCTAssertFalse(app.element("group.toggle.Sprint 47").exists, "groups with nothing waiting are hidden")
        screenshot(app, "groups-4-filter-input")

        filter(app, "Working")
        XCTAssertTrue(app.element("thread.row.thr_sk_1395").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("thread.row.thr_sk_1400").exists)
        filter(app, "All threads")
        XCTAssertTrue(app.element("thread.waiting.thr_sk_1400").waitForExistence(timeout: 5))
    }

    @MainActor
    func testCollapseAndExpandAGroup() {
        let app = launch()
        let auth = app.element("group.toggle.Auth renew")
        XCTAssertEqual(auth.value as? String, "expanded")
        XCTAssertTrue(app.element("thread.row.thr_sk_1280").exists)
        auth.tap()
        wait(for: auth, "value == %@", "collapsed", timeout: 5)
        XCTAssertFalse(app.element("thread.row.thr_sk_1280").exists)
        XCTAssertTrue(app.element("thread.waiting.thr_sk_1291").exists, "its waiting thread stays visible")
        auth.tap()
        wait(for: auth, "value == %@", "expanded", timeout: 5)
        XCTAssertTrue(app.element("thread.row.thr_sk_1280").waitForExistence(timeout: 5))

        let bug = app.element("group.toggle.Bugs on staging")
        bug.tap()
        wait(for: bug, "value == %@", "expanded", timeout: 5)
        XCTAssertTrue(app.element("thread.row.thr_sk_1395").waitForExistence(timeout: 5))
    }

    /// A folded group's waiting thread opens on its permission card.
    @MainActor
    func testWaitingThreadOpensThePermissionCard() {
        let app = launch()
        let review = app.element("thread.waiting.thr_sk_1400")
        XCTAssertTrue(review.exists)
        review.tap()
        XCTAssertTrue(app.element("permission.allow").waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Allow Edit?"].exists)
        screenshot(app, "groups-8-review-permission")
        app.element("permission.allow").tap()
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.element("group.toggle.Bugs on staging").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("thread.waiting.thr_sk_1400").waitForExistence(timeout: 2), "answered: no longer waiting")
    }

    @MainActor
    func testCreateAGroupFromThePlusSheet() {
        let app = launch()
        app.element("threads.new").tap()
        let newGroup = app.element("new.group")
        XCTAssertTrue(newGroup.waitForExistence(timeout: 5))
        screenshot(app, "groups-5-plus-sheet")
        newGroup.tap()
        let name = app.element("group.name")
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText("Release 2.14")
        app.element("group.color.orange").tap()
        screenshot(app, "groups-6-new-group")
        app.element("group.create").tap()
        app.swipeUp()
        let header = app.element("group.toggle.Release 2.14")
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        XCTAssertEqual(header.label, "Release 2.14, 0 threads")
    }

    @MainActor
    func testANameInUseIsRefusedInline() {
        let app = launch()
        app.element("threads.new").tap()
        app.element("new.group").tap()
        let name = app.element("group.name")
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.typeText("bugs on staging")
        XCTAssertTrue(app.element("group.problem").waitForExistence(timeout: 3))
        XCTAssertFalse(app.element("group.create").isEnabled)
    }

    /// Long press → Move to Group… → Auth renew: the thread (with its tree) moves there.
    @MainActor
    func testMoveAThreadToAGroup() {
        let app = launch()
        let row = app.element("thread.row.thr_sk_1302")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.press(forDuration: 1.0)
        let move = app.buttons["Move to Group…"].firstMatch
        XCTAssertTrue(move.waitForExistence(timeout: 5))
        move.tap()
        let target = app.element("moveGroup.Auth renew")
        XCTAssertTrue(target.waitForExistence(timeout: 5))
        screenshot(app, "groups-7-move-to-group")
        target.tap()
        let auth = app.element("group.toggle.Auth renew")
        // The row was near the bottom: holding it can have scrolled the first group away.
        if !auth.waitForExistence(timeout: 2) { app.swipeDown() }
        wait(for: auth, "label == %@", "Auth renew, 5 threads", timeout: 5)
        wait(for: app.element("group.toggle.Sprint 47"), "label == %@", "Sprint 47, 2 threads", timeout: 5)
    }

    /// Long press → Change Icon… → search → pick: the row says the picked icon after its status; Automatic takes it back.
    @MainActor
    func testChangeAThreadsIcon() {
        let app = launch()
        let row = app.element("thread.row.thr_sk_1302")
        func openPicker() {
            XCTAssertTrue(row.waitForExistence(timeout: 5))
            row.press(forDuration: 1.0)
            let change = app.buttons["Change Icon…"].firstMatch
            XCTAssertTrue(change.waitForExistence(timeout: 5))
            change.tap()
        }
        XCTAssertFalse(row.label.contains("icon:"), "a derived icon is decoration: \(row.label)")
        openPicker()
        XCTAssertTrue(app.element("icon.fix").waitForExistence(timeout: 5))
        screenshot(app, "icons-1-picker")
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("game")
        let game = app.element("icon.game")
        wait(for: app.element("icon.fix"), "exists == false", timeout: 5)
        screenshot(app, "icons-2-search")
        game.tap()
        wait(for: row, "label CONTAINS %@", "Idle, icon: Games", timeout: 5)
        screenshot(app, "icons-3-picked")
        openPicker()
        let automatic = app.element("icon.automatic")
        XCTAssertTrue(automatic.waitForExistence(timeout: 5))
        automatic.tap()
        wait(for: row, "NOT label CONTAINS %@", "icon:", timeout: 5)
    }

    /// "+" on a group's header: the + choices, and the new thread lands in that group.
    @MainActor
    func testNewThreadInsideAGroup() {
        let app = launch()
        app.element("group.menu.Sprint 47").tap()
        app.buttons["New Thread Here"].tap()
        XCTAssertTrue(app.navigationBars["New in Sprint 47"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("new.group").exists)
        app.element("new.claude").tap()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        app.navigationBars.buttons.firstMatch.tap()
        wait(for: app.element("group.toggle.Sprint 47"), "label == %@", "Sprint 47, 4 threads", timeout: 5)
    }

    /// The header's "…": rename, colour, move, delete (threads become ungrouped, never deleted).
    @MainActor
    func testGroupMenuRenameMoveAndDelete() {
        let app = launch()
        app.element("group.menu.Sprint 47").tap()
        XCTAssertTrue(app.buttons["Delete Group…"].waitForExistence(timeout: 5))
        screenshot(app, "groups-9-group-menu")
        app.buttons["Rename…"].tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.clearAndType("Sprint 48")
        app.alerts.buttons["Rename"].firstMatch.tap()
        XCTAssertTrue(app.element("group.toggle.Sprint 48").waitForExistence(timeout: 5))

        app.element("group.menu.Sprint 48").tap()
        app.buttons["Move Up"].tap()
        let headers = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "group.toggle."))
        wait(for: headers.element(boundBy: 1), "identifier == %@", "group.toggle.Sprint 48", timeout: 5)

        app.element("group.menu.Sprint 48").tap()
        app.buttons["Delete Group…"].tap()
        let confirm = app.element("group.delete.confirm")
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        XCTAssertFalse(app.element("group.toggle.Sprint 48").waitForExistence(timeout: 2))
        XCTAssertTrue(app.element("thread.row.thr_sk_1297").exists, "its threads stay, in No group")
    }
}
