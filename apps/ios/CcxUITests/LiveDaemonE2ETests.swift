import XCTest

/// End to end against a REAL sandbox daemon and REAL claude (haiku), driven by apps/ios/e2e/run-e2e.ts, which
/// starts the daemon (temp CCX_HOME, private tmux socket, --model haiku --permission-mode default wrapper),
/// creates the project and thread, and passes everything through `TEST_RUNNER_CCX_E2E_*` (xcodebuild hands those
/// to this process without the prefix). Skipped when they are absent, e.g. in a plain `xcodebuild test`.
///
/// Flow: connect screen → the project's chip → thread → composer prompt → assistant reply in chat → status idle →
/// terminal tab shows the TUI with that reply → permission card → Allow → the tool runs → idle.
final class LiveDaemonE2ETests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testRealDaemonRealClaude() throws {
        let env = ProcessInfo.processInfo.environment
        guard let url = env["CCX_E2E_URL"], let token = env["CCX_E2E_TOKEN"], let project = env["CCX_E2E_PROJECT"],
              let threadTitle = env["CCX_E2E_THREAD"], let word = env["CCX_E2E_WORD"],
              let permWord = env["CCX_E2E_PERM_WORD"]
        else {
            throw XCTSkip("no sandbox daemon: run apps/ios/e2e/run-e2e.ts")
        }
        let turn: TimeInterval = 150

        let app = XCUIApplication()
        // Forget any saved daemon; the URL + token only pre-fill the connect form.
        app.launchArguments = ["-ccxResetConfig", "YES"]
        app.launchEnvironment = ["CCX_CONNECT_URL": url, "CCX_CONNECT_TOKEN": token]
        app.launch()

        // 1. Connect.
        let submit = app.element("connect.submit")
        XCTAssertTrue(submit.waitForExistence(timeout: 20))
        screenshot(app, "e2e-01-connect")
        submit.tap()

        // 2. Project → thread.
        let projectRow = app.buttons[project].firstMatch
        XCTAssertTrue(projectRow.waitForExistence(timeout: 20), "project \(project) not listed")
        wait(for: app.element("connection.pill"), "value CONTAINS %@", "127.0.0.1", timeout: 10)
        screenshot(app, "e2e-02-projects")
        projectRow.tap()
        let threadRow = app.staticTexts[threadTitle]
        XCTAssertTrue(threadRow.waitForExistence(timeout: 20), "thread \(threadTitle) not listed")
        threadRow.tap()
        let status = app.element("thread.status")
        XCTAssertTrue(status.waitForExistence(timeout: 20))
        wait(for: status, "value == %@", "idle", timeout: turn)

        // 3. Prompt from the composer → assistant reply in chat → idle.
        let field = app.element("composer.field")
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Do not use any tools. Reply with only this codeword and nothing else: \(word)")
        app.element("composer.send").tap()
        let reply = app.elements("chat.assistant", where: "label CONTAINS %@", word).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: turn), "no assistant reply containing \(word)")
        wait(for: status, "value == %@", "idle", timeout: turn)
        screenshot(app, "e2e-03-chat-reply")

        // 4. Terminal tab: the real Claude Code TUI over the WS PTY, showing the same conversation.
        app.buttons["Terminal"].firstMatch.tap()
        let terminal = app.element("terminal.view")
        XCTAssertTrue(terminal.waitForExistence(timeout: 20))
        wait(for: terminal, "value CONTAINS %@", word, timeout: 30)
        screenshot(app, "e2e-04-terminal")
        app.buttons["Chat"].firstMatch.tap()

        // 5. Permission card (thread runs with --permission-mode default) → Allow → the tool runs.
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Use the Bash tool to run exactly this command, nothing else: echo \(permWord) > perm.txt "
            + "Then reply with only: WROTE")
        app.element("composer.send").tap()
        let allow = app.element("permission.allow")
        XCTAssertTrue(allow.waitForExistence(timeout: turn), "no permission card")
        wait(for: status, "value == %@", "needs_input", timeout: 15)
        screenshot(app, "e2e-05-permission-card")
        allow.tap()
        let ran = app.elements("tool.Bash", where: "value == %@ AND label CONTAINS %@", "done", permWord).firstMatch
        XCTAssertTrue(ran.waitForExistence(timeout: turn), "Bash tool row never finished")
        wait(for: status, "value == %@", "idle", timeout: turn)
        XCTAssertFalse(app.element("permission.allow").exists)
        screenshot(app, "e2e-06-tool-ran")
    }
}
