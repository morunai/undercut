import XCTest

/// QA-round flows against the mock daemon and the mock Mac (pairing code K7Q2-M9XD): always run. Screenshots go to
/// `CCX_E2E_SHOTS` when set (apps/ios/screenshots/final).
final class QARoundUITests: XCTestCase {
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

    // MARK: Pairing

    /// Enter code → "Approve on your Mac" → paired → the projects of the paired Mac.
    @MainActor
    func testPairingWithATypedCode() {
        let app = launch(["-ccxResetConfig", "YES", "-ccxMockPairing", "approve"])
        let enter = app.element("pairing.enterCode")
        XCTAssertTrue(enter.waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("pairing.notificationsNote").exists)
        screenshot(app, "pairing-1-start")
        enter.tap()
        let code = app.element("pairing.code")
        XCTAssertTrue(code.waitForExistence(timeout: 5))
        code.typeText("k7q2m9xd")
        XCTAssertEqual(code.value as? String, "K7Q2-M9XD")
        let address = app.element("pairing.address")
        address.tap()
        address.typeText("studio.tail1234.ts.net")
        screenshot(app, "pairing-3-enter-code")
        app.element("pairing.submit").tap()
        XCTAssertTrue(app.element("pairing.waiting").waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Studio")).firstMatch.exists)
        screenshot(app, "pairing-4-waiting-for-approval")
        let done = app.element("pairing.continue")
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        screenshot(app, "pairing-5-paired")
        done.tap()
        XCTAssertTrue(app.element("connection.pill").waitForExistence(timeout: 10))
    }

    @MainActor
    func testPairingWithAWrongCodeSaysSoAndOffersToTypeAgain() {
        let app = launch(["-ccxResetConfig", "YES", "-ccxMockPairing", "approve", "-ccxPairingStep", "code"])
        let code = app.element("pairing.code")
        XCTAssertTrue(code.waitForExistence(timeout: 10))
        code.typeText("AAAABBBB")
        let address = app.element("pairing.address")
        address.tap()
        address.typeText("100.64.0.7")
        app.element("pairing.submit").tap()
        let failure = app.element("pairing.failure")
        XCTAssertTrue(failure.waitForExistence(timeout: 10))
        XCTAssertEqual(failure.label, "That code didn't match")
        app.element("pairing.enterAgain").tap()
        XCTAssertTrue(app.element("pairing.code").waitForExistence(timeout: 5))
    }

    @MainActor
    func testPairingDeniedOnTheMacExplainsAndOffersANewCode() {
        let app = launch(["-ccxResetConfig", "YES", "-ccxMockPairing", "deny", "-ccxPairingStep", "code"])
        let code = app.element("pairing.code")
        XCTAssertTrue(code.waitForExistence(timeout: 10))
        code.typeText("K7Q2M9XD")
        app.element("pairing.address").tap()
        app.element("pairing.address").typeText("100.64.0.7")
        app.element("pairing.submit").tap()
        let failure = app.element("pairing.failure")
        XCTAssertTrue(failure.waitForExistence(timeout: 15))
        XCTAssertEqual(failure.label, "Your Mac said no")
        XCTAssertTrue(app.buttons["Scan New Code"].exists)
    }

    /// The scanner reads a pairing QR (simulated: the simulator has no camera) and pairing starts at once.
    @MainActor
    func testScanningTheMacsCodeStartsPairing() {
        let qr = "ccx-pair:v1:" + Data(#"{"v":1,"hosts":["studio.tail1234.ts.net","100.64.0.7"],"port":47800,"code":"K7Q2-M9XD","fingerprint":"3fa1-09bc-77de-1204","name":"Studio","expiresAt":1797270300000}"#.utf8)
            .base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let app = launch(["-ccxResetConfig", "YES", "-ccxMockPairing", "wait", "-ccxScanPayload", qr])
        let scan = app.element("pairing.scan")
        XCTAssertTrue(scan.waitForExistence(timeout: 10))
        scan.tap()
        XCTAssertTrue(app.element("scan.screen").waitForExistence(timeout: 5))
        screenshot(app, "pairing-2-scan")
        XCTAssertTrue(app.element("pairing.waiting").waitForExistence(timeout: 10))
    }

    // MARK: + choice, Start Claude

    @MainActor
    func testPlusOffersALabeledChoiceAndAShellOpensOnItsTerminal() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads"])
        let plus = app.element("threads.new")
        XCTAssertTrue(plus.waitForExistence(timeout: 10))
        plus.tap()
        let claude = app.element("new.claude")
        XCTAssertTrue(claude.waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("new.terminal").exists)
        XCTAssertTrue(app.element("new.worktree").exists)
        XCTAssertLessThan(claude.frame.minY, app.element("new.terminal").frame.minY) // Claude first
        screenshot(app, "plus-choice")
        app.element("new.terminal").tap()
        let start = app.element("terminal.startClaude")
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        start.tap()
        wait(for: start, "exists == false", timeout: 5)
    }

    @MainActor
    func testEmptyShellChatOffersStartClaudeInsteadOfADeadComposer() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_shell"])
        XCTAssertTrue(app.element("terminal.startClaude").waitForExistence(timeout: 10))
        screenshot(app, "shell-empty-start-claude")
        app.element("thread.menu").tap()
        let toggle = app.element("thread.toggleTerminal")
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        toggle.tap()
        let start = app.element("composer.startClaude")
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("composer.field").exists)
        screenshot(app, "shell-chat-start-claude")
        start.tap()
        XCTAssertTrue(app.element("composer.field").waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("composer.field").isEnabled)
    }

    @MainActor
    func testNewWorktreeOnANewBranchCreatedFromMain() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads"])
        XCTAssertTrue(app.element("threads.new").waitForExistence(timeout: 10))
        app.element("threads.new").tap()
        app.element("new.worktree").tap()
        let create = app.buttons["worktree.create"]
        XCTAssertTrue(create.waitForExistence(timeout: 5))
        XCTAssertFalse(create.isEnabled) // nothing picked yet
        XCTAssertTrue(app.element("branch.develop").waitForExistence(timeout: 5))
        // main is checked out in the project folder: shown, but not pickable.
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Checked out in")).firstMatch.exists)
        screenshot(app, "worktree-1-branches")
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("feat/offline-banner")
        let createNew = app.element("worktree.createNew")
        XCTAssertTrue(createNew.waitForExistence(timeout: 5))
        screenshot(app, "worktree-2-create-new")
        createNew.tap()
        let createFrom = app.element("worktree.createFrom")
        XCTAssertTrue(createFrom.waitForExistence(timeout: 5))
        XCTAssertTrue(app.element("base.chip.main").waitForExistence(timeout: 5))
        wait(for: createFrom, "enabled == true", timeout: 5) // defaults to the default branch
        screenshot(app, "worktree-3-create-from")
        createFrom.tap()
        let branch = app.element("thread.branch")
        XCTAssertTrue(branch.waitForExistence(timeout: 10))
        XCTAssertTrue(branch.label.contains("feat/offline-banner"), branch.label)
        screenshot(app, "worktree-4-thread-on-branch")
    }

    @MainActor
    func testPickingAnExistingBranchStartsAWorktreeOnIt() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads"])
        XCTAssertTrue(app.element("threads.new").waitForExistence(timeout: 10))
        app.element("threads.new").tap()
        app.element("new.worktree").tap()
        XCTAssertTrue(app.element("branch.develop").waitForExistence(timeout: 5))
        let search = app.searchFields.firstMatch
        search.tap()
        search.typeText("flaky")
        let remote = app.element("branch.origin/fix/flaky-e2e")
        XCTAssertTrue(remote.waitForExistence(timeout: 5))
        remote.tap()
        app.buttons["worktree.create"].tap()
        let branch = app.element("thread.branch")
        XCTAssertTrue(branch.waitForExistence(timeout: 10))
        XCTAssertTrue(branch.label.contains("fix/flaky-e2e"), branch.label)
    }

    // MARK: Delete preview

    /// An unmerged fork: the folder goes, the branch stays (switch off, "2 commits not merged"); then a receipt.
    @MainActor
    func testDeleteShowsWhatHappensAndAReceipt() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads", "-ccxProject", "prj_storefront"])
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "try Redis sessions")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.swipeLeft()
        app.buttons["Delete"].firstMatch.tap()
        let summary = app.element("delete.summary")
        XCTAssertTrue(summary.waitForExistence(timeout: 5))
        XCTAssertEqual(summary.label, "Quits Claude; removes the folder; keeps branch feat/auth-redis (2 unmerged commits).")
        XCTAssertTrue(app.element("delete.reassurance").label.contains("not touched"))
        let confirm = app.element("delete.confirm")
        XCTAssertEqual(confirm.label, "Delete Thread")
        screenshot(app, "delete-preview")
        confirm.tap()
        XCTAssertTrue(app.element("delete.receipt").waitForExistence(timeout: 5))
        screenshot(app, "delete-receipt")
        app.element("delete.done").tap()
        wait(for: row, "exists == false", timeout: 5)
    }

    /// Uncommitted changes: the folder is kept by default; turning removal on makes the button say it discards them.
    @MainActor
    func testDirtyWorktreeIsKeptUnlessDiscardIsChosen() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "threads", "-ccxProject", "prj_storefront"])
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "feat-auth passkeys")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.swipeLeft()
        app.buttons["Delete"].firstMatch.tap()
        let folder = app.switches["delete.toggle.folder"]
        XCTAssertTrue(folder.waitForExistence(timeout: 5))
        XCTAssertEqual(folder.value as? String, "0")
        XCTAssertEqual(app.element("delete.confirm").label, "Delete Thread")
        folder.coordinate(withNormalizedOffset: CGVector(dx: 0.94, dy: 0.5)).tap()
        wait(for: app.element("delete.confirm"), "label == %@", "Discard Changes and Delete", timeout: 5)
        screenshot(app, "delete-preview-dirty")
        app.element("delete.cancel").tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5))
    }

    // MARK: States

    @MainActor
    func testExitedShellOffersRestartAndForkIsHiddenWithoutAConversation() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_shell_exited"])
        let action = app.element("exit.action")
        XCTAssertTrue(action.waitForExistence(timeout: 10))
        XCTAssertTrue(action.label.contains("Restart Shell"), action.label)
        screenshot(app, "exit-card-shell")
        app.element("thread.menu").tap()
        XCTAssertTrue(app.element("thread.rename").waitForExistence(timeout: 5))
        XCTAssertFalse(app.element("thread.fork").exists)
    }

    @MainActor
    func testEndedConversationOffersResumeAndFork() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_hook_latency"])
        let action = app.element("exit.action")
        XCTAssertTrue(action.waitForExistence(timeout: 10))
        XCTAssertTrue(action.label.contains("Resume Conversation"), action.label)
        screenshot(app, "exit-card-claude")
        app.element("thread.menu").tap()
        XCTAssertTrue(app.element("thread.fork").waitForExistence(timeout: 5))
    }

    @MainActor
    func testRecoveryBannerOffersResume() {
        let app = launch(["-ccxMockScript", "none", "-ccxMockRecovery", "YES"])
        let banner = app.element("recovery.banner")
        XCTAssertTrue(banner.waitForExistence(timeout: 10))
        let resume = app.element("recovery.resume.thr_ios_shell")
        XCTAssertTrue(resume.exists)
        screenshot(app, "recovery-banner")
        resume.tap()
        XCTAssertTrue(app.element("thread.title").waitForExistence(timeout: 10))
    }

    @MainActor
    func testBackgroundTasksHaveNoDeadStopControl() {
        let app = launch(["-ccxMockScript", "none", "-ccxScreen", "background"])
        XCTAssertTrue(app.element("background.running").waitForExistence(timeout: 10))
        XCTAssertFalse(app.descendants(matching: .any)["Stop (not available yet)"].exists)
    }
}

extension QARoundUITests {
    @MainActor
    func testTerminalsListPortsAndOpensANewOne() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_recovery",
                               "-ccxSheet", "terminals", "-ccxNoNotificationPrompt", "YES"]
        app.launch()
        let dev = app.element("terminals.row.trm_dev")
        XCTAssertTrue(dev.waitForExistence(timeout: 10))
        XCTAssertTrue(app.element("terminals.port.5173").exists)
        screenshot(app, "terminals-sheet")
        app.element("terminals.port.5173").tap()
        XCTAssertTrue(app.alerts["Running on your Mac"].waitForExistence(timeout: 5))
        app.alerts.buttons["OK"].tap()
        app.element("terminals.new").tap()
        let close = app.element("auxterminal.close")
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        close.tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "terminals.row.trm_new_")).firstMatch.waitForExistence(timeout: 5))
    }
}
