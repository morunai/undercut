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
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_ios_shell"])
        let field = app.element("composer.field")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("hello from the ui test")
        app.element("composer.send").tap()
        let reply = app.elements("chat.assistant", where: "label CONTAINS %@", "hello from the ui test").firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        wait(for: app.element("thread.status"), "value == %@", "idle", timeout: 10)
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
        let lanes = app.element("thread.lanes")
        XCTAssertTrue(lanes.waitForExistence(timeout: 10))
        // Workspace threads have no branch: the header shows the folder.
        XCTAssertTrue(app.staticTexts["~/work"].exists)
        lanes.tap()
        let lane = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "api · fix/webhook-retry")).firstMatch
        XCTAssertTrue(lane.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "web · detached")).firstMatch.exists)
        lane.tap()
        XCTAssertTrue(app.staticTexts["No terminal"].waitForExistence(timeout: 10))
        app.element("lane.close").tap()
        XCTAssertTrue(lanes.waitForExistence(timeout: 5))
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
