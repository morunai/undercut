import XCTest

/// Pairing end to end against a REAL sandbox daemon (CCX_PAIRING_ALLOW_LOOPBACK=1, so the simulator on the same Mac may
/// claim), driven by apps/ios/e2e/run-pairing-e2e.ts: it opens the pairing window, approves the claim through the
/// loopback API with that daemon's own token, plays the Mac's terminal (a primary PTY at 120×36), and finally revokes
/// this device. Skipped without `TEST_RUNNER_CCX_PAIR_*`.
///
/// Flow: Enter code → waiting for approval → paired (device token in the Keychain) → projects → the terminal tab as a
/// viewer at the Mac's size → "Use this iPhone's size" → a drag scrolls, a tap pastes nothing → revoked on the Mac → back to pairing with the explanation.
final class LivePairingE2ETests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testPairApproveViewRevoke() throws {
        let env = ProcessInfo.processInfo.environment
        guard let code = env["CCX_PAIR_CODE"], let address = env["CCX_PAIR_ADDRESS"], let project = env["CCX_PAIR_PROJECT"],
              let thread = env["CCX_PAIR_THREAD"]
        else {
            throw XCTSkip("no sandbox daemon: run apps/ios/e2e/run-pairing-e2e.ts")
        }
        let app = XCUIApplication()
        app.launchArguments = ["-ccxResetConfig", "YES", "-ccxNoNotificationPrompt", "YES"]
        app.launch()

        // 1. Enter the code the Mac shows, and its address.
        let enter = app.element("pairing.enterCode")
        XCTAssertTrue(enter.waitForExistence(timeout: 20))
        enter.tap()
        let field = app.element("pairing.code")
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText(code)
        app.element("pairing.address").tap()
        app.element("pairing.address").typeText(address)
        screenshot(app, "live-pairing-enter-code")
        app.element("pairing.submit").tap()

        // 2. Waiting until the driver approves on the "Mac" (loopback API).
        XCTAssertTrue(app.element("pairing.waiting").waitForExistence(timeout: 20))
        screenshot(app, "live-pairing-waiting")
        let done = app.element("pairing.continue")
        XCTAssertTrue(done.waitForExistence(timeout: 60), "the Mac never approved")
        screenshot(app, "live-pairing-paired")
        done.tap()

        // 3. The paired daemon's projects, with the device token.
        let projectRow = app.buttons[project].firstMatch
        XCTAssertTrue(projectRow.waitForExistence(timeout: 20), "project \(project) not listed")
        screenshot(app, "live-paired-projects")
        projectRow.tap()
        let threadRow = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", thread)).firstMatch
        XCTAssertTrue(threadRow.waitForExistence(timeout: 20), "thread \(thread) not listed")
        threadRow.tap()

        // 4. A terminal tab opens on its terminal at this iPhone's size, and the Mac gets its 120×36 back when asked.
        let size = app.element("terminal.size")
        XCTAssertTrue(size.waitForExistence(timeout: 30))
        wait(for: size, "value == %@", "primary", timeout: 20)
        wait(for: size, "NOT label CONTAINS %@", "· 120×", timeout: 10)
        screenshot(app, "live-phone-size-at-once")
        size.tap()
        let handOver = app.element("terminal.takeSize")
        XCTAssertTrue(handOver.waitForExistence(timeout: 5))
        handOver.tap()
        wait(for: size, "label CONTAINS %@", "120×36", timeout: 20)
        XCTAssertEqual(size.value as? String, "viewer")
        let zoom = app.element("terminal.zoom")
        wait(for: zoom, "value BEGINSWITH %@", "120x36", timeout: 10)
        let screen = app.element("terminal.view")
        wait(for: screen, "value CONTAINS %@", "MAC-SIDE-MARKER", timeout: 30)
        screenshot(app, "live-viewer-terminal")
        // Pinch to zoom in on the left half.
        zoom.pinch(withScale: 2.2, velocity: 2)
        screenshot(app, "live-viewer-terminal-zoomed")

        // 5. Hand size control to the phone, on purpose.
        size.tap()
        let take = app.element("terminal.takeSize")
        XCTAssertTrue(take.waitForExistence(timeout: 5))
        screenshot(app, "live-viewer-size-control")
        take.tap()
        wait(for: size, "value == %@", "primary", timeout: 15)
        wait(for: size, "NOT label CONTAINS %@", "· 120×", timeout: 10)
        screenshot(app, "live-phone-size")

        // 6. With the keyboard up a drag scrolls tmux's history and back, and neither it nor a tap pastes (the driver left
        // a tmux buffer for a middle click to paste). Then tell the driver, which looks at the pane itself.
        screen.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.typeText("clear; seq 1 300\n")
        let last = #"(?s).*\n300(\n.*)?"#
        wait(for: screen, "value MATCHES %@", last, timeout: 15)
        func drag(from: CGFloat, to: CGFloat) {
            screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from))
                .press(forDuration: 0.05, thenDragTo: screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: to)))
        }
        drag(from: 0.2, to: 0.9)
        wait(for: screen, "NOT value MATCHES %@", last, timeout: 5)
        screenshot(app, "live-scrolled-back")
        drag(from: 0.9, to: 0.1)
        drag(from: 0.9, to: 0.1)
        wait(for: screen, "value MATCHES %@", last, timeout: 5)
        for x in [0.3, 0.6] {
            screen.coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.4)).tap()
            Thread.sleep(forTimeInterval: 1)
        }
        XCTAssertFalse((screen.value as? String ?? "").contains("MIDDLE-CLICK"))
        app.typeText("echo phone-is-done\n")
        wait(for: screen, "value CONTAINS %@", "\nphone-is-done", timeout: 10)
        screenshot(app, "live-scrolled-and-tapped")

        // 7. The driver revokes this device on the Mac: back to pairing, with the reason.
        let notice = app.element("pairing.notice")
        XCTAssertTrue(notice.waitForExistence(timeout: 60), "revocation never reached the app")
        screenshot(app, "live-revoked")
    }
}
