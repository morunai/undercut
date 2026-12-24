import XCTest

/// What happens around a chat while something else goes on: other threads, sheets, things that take the Mac a while.
final class AroundTheChatUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    private func launch(_ args: [String], script: String = "none") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", script, "-ccxMockAcme", "YES", "-ccxNoNotificationPrompt", "YES"] + args
        app.launch()
        return app
    }

    /// The demo has another thread ask something after ten seconds.
    @MainActor
    func testAnotherThreadThatNeedsYouIsAnnouncedAndOneTapAway() {
        let app = launch(["-ccxScreen", "thread", "-ccxThread", "thr_passkeys_redis"], script: "demo")
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        let notice = app.element("notice.thr_passkeys")
        XCTAssertTrue(notice.waitForExistence(timeout: 20))
        screenshot(app, "around-1-notice")
        notice.tap()
        wait(for: app.element("thread.title"), "label CONTAINS %@", "feat-auth passkeys", timeout: 5)
        XCTAssertFalse(notice.exists)
    }

    /// Offline, the notice of another thread sits under the banner, not on its Retry.
    @MainActor
    func testANoticeLeavesTheOfflineBannerFree() {
        let app = launch(["-ccxScreen", "thread", "-ccxThread", "thr_passkeys_redis"], script: "waitsOffline")
        let notice = app.element("notice.thr_passkeys"), banner = app.element("banner.offline")
        XCTAssertTrue(notice.waitForExistence(timeout: 10))
        XCTAssertTrue(banner.waitForExistence(timeout: 15))
        sleep(1)
        screenshot(app, "around-10-notice-offline")
        XCTAssertFalse(notice.frame.intersects(banner.frame))
        XCTAssertTrue(app.element("banner.retry").isHittable)
    }

    @MainActor
    func testAfterAnAnswerTheNextThreadThatWaitsIsOneTapAway() {
        let app = launch(["-ccxScreen", "permission"])
        let deny = app.element("permission.deny"), next = app.element("composer.next")
        XCTAssertTrue(deny.waitForExistence(timeout: 10))
        XCTAssertFalse(next.exists)
        deny.tap()
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        XCTAssertEqual(next.label, "Next: fix-cart totals rounding")
        XCTAssertGreaterThanOrEqual(next.frame.height, 44)
        screenshot(app, "around-9-next")
        next.tap()
        wait(for: app.element("thread.title"), "label CONTAINS %@", "fix-cart totals rounding", timeout: 5)
        wait(for: next, "exists == false", timeout: 5)
    }

    @MainActor
    func testWritingTakesTheWayToTheNextThreadAway() {
        let app = launch(["-ccxScreen", "permission"])
        let deny = app.element("permission.deny"), next = app.element("composer.next")
        XCTAssertTrue(deny.waitForExistence(timeout: 10))
        deny.tap()
        XCTAssertTrue(next.waitForExistence(timeout: 5))
        app.element("composer.field").tap()
        app.element("composer.field").typeText("then")
        wait(for: next, "exists == false", timeout: 5)
        XCTAssertTrue(app.element("thread.title").label.contains("lazy resume on tab open"))
    }

    @MainActor
    func testAnUnreadThreadIsMarkedReadFromItsMenu() {
        let app = launch(["-ccxScreen", "threads", "-ccxProject", "prj_acme"])
        let row = app.element("thread.row.thr_sk_1302")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.label.contains("Unread"), row.label)
        XCTAssertTrue(row.label.contains("Pull request 407") || app.element("pull-request").exists, row.label)
        screenshot(app, "around-2-unread")
        row.press(forDuration: 1)
        let read = app.buttons["Mark as Read"].firstMatch
        XCTAssertTrue(read.waitForExistence(timeout: 5))
        screenshot(app, "around-3-menu")
        read.tap()
        wait(for: row, "NOT label CONTAINS %@", "Unread", timeout: 5)
    }

    /// Offline, a row's menu offers no change the Mac cannot take, as the thread's own menu.
    @MainActor
    func testOfflineARowCannotBeChanged() {
        let app = launch(["-ccxScreen", "threads", "-ccxProject", "prj_acme"], script: "offline")
        let row = app.element("thread.row.thr_sk_1302")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        wait(for: app.element("connection.pill"), "value CONTAINS[c] %@", "offline", timeout: 15)
        row.press(forDuration: 1)
        let rename = app.buttons["Rename…"].firstMatch
        XCTAssertTrue(rename.waitForExistence(timeout: 5))
        screenshot(app, "around-11-offline-menu")
        XCTAssertFalse(rename.isEnabled)
        XCTAssertFalse(app.buttons["Mark as Done"].firstMatch.isEnabled)
    }

    @MainActor
    func testARefusedNewThreadIsSaidInTheSheet() {
        let app = launch(["-ccxScreen", "threads", "-ccxMockNew", "refused"])
        app.element("threads.new").tap()
        let claude = app.element("new.claude")
        XCTAssertTrue(claude.waitForExistence(timeout: 5))
        claude.tap()
        let message = app.element("error.message")
        XCTAssertTrue(message.waitForExistence(timeout: 5))
        XCTAssertTrue(message.isHittable)
        XCTAssertTrue(message.label.contains("No free terminal is left"), message.label)
        screenshot(app, "around-4-sheet-error")
        // The choices under the error can still be reached.
        let group = app.element("new.group")
        app.element("new.claude").swipeUp()
        XCTAssertTrue(group.isHittable)
        screenshot(app, "around-4-sheet-error-scrolled")
        app.element("error.dismiss").tap()
        wait(for: message, "exists == false", timeout: 5)
        group.tap()
        XCTAssertTrue(app.element("group.name").waitForExistence(timeout: 5))
    }

    @MainActor
    func testACancelledNewThreadDoesNotPullYouAway() {
        let app = launch(["-ccxScreen", "threads", "-ccxMockNew", "slow"])
        app.element("threads.new").tap()
        app.element("new.claude").tap()
        app.buttons["Cancel"].tap()
        let made = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "thread.row.thr_new_")).firstMatch
        XCTAssertTrue(made.waitForExistence(timeout: 10), "it is in the list")
        XCTAssertFalse(app.element("composer.field").waitForExistence(timeout: 2), "and was not opened")
    }

    @MainActor
    func testForkingShowsProgressAndOnlyOpensWhenYouStay() {
        let app = launch(["-ccxScreen", "thread", "-ccxThread", "thr_passkeys_redis", "-ccxMockNew", "slow"])
        let menu = app.element("thread.menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        app.element("thread.fork").tap()
        XCTAssertTrue(app.element("Forking").waitForExistence(timeout: 2) || app.buttons["Forking"].exists)
        screenshot(app, "around-5-forking")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.element("threads.new").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("composer.field").waitForExistence(timeout: 4))
    }

    /// The app was opened by a notification: the home list was never on screen before.
    @MainActor
    func testTheListIsThereAfterOpeningTheAppInAThread() {
        let app = launch(["-ccxScreen", "thread", "-ccxThread", "thr_passkeys_redis", "-ccxProject", "prj_storefront"])
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 10))
        app.element("composer.field").tap()
        app.navigationBars.buttons.firstMatch.tap()
        let row = app.element("thread.row.thr_onboarding")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        XCTAssertTrue(row.isHittable, "\(row.frame)")
        XCTAssertLessThan(row.frame.minY, 300)
        screenshot(app, "around-8-back-to-list")
    }

    /// Swiped away or not: after a delete the thread's own screen is left.
    @MainActor
    func testAfterADeleteTheListIsBack() {
        let app = launch(["-ccxScreen", "thread", "-ccxThread", "thr_passkeys", "-ccxProject", "prj_storefront"])
        let menu = app.element("thread.menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
        app.element("thread.delete").tap()
        let confirm = app.element("delete.confirm")
        wait(for: confirm, "enabled == true", timeout: 5)
        screenshot(app, "around-6-delete")
        confirm.tap()
        // Its folder has changes and stays: that is said.
        let receipt = app.element("delete.receipt")
        XCTAssertTrue(receipt.waitForExistence(timeout: 5))
        screenshot(app, "around-7-receipt")
        let title = app.navigationBars["Deleted"]
        title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.99)))
        XCTAssertTrue(app.element("threads.new").waitForExistence(timeout: 5))
    }
}
