import XCTest

/// Scrolling a 2,000-message transcript and cold launch, against the mock daemon. The numbers land in the test
/// report (hitch time ratio, launch duration); the baselines are not enforced, the tests fail only on errors.
final class PerformanceUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    @MainActor
    func testLongTranscriptScrolling() {
        let app = XCUIApplication()
        app.launchArguments = ["-ccxMockScript", "none", "-ccxScreen", "thread", "-ccxThread", "thr_long",
                               "-ccxHitchLog", "YES"]
        app.launch()
        let field = app.descendants(matching: .any).matching(identifier: "composer.field").firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        let scroll = app.scrollViews.firstMatch
        XCTAssertTrue(scroll.waitForExistence(timeout: 5))

        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTOSSignpostMetric.scrollingAndDecelerationMetric], options: options) {
            scroll.swipeDown(velocity: .fast)
            scroll.swipeDown(velocity: .fast)
            scroll.swipeUp(velocity: .fast)
        }
    }

    @MainActor
    func testLaunch() {
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTApplicationLaunchMetric()], options: options) {
            let app = XCUIApplication()
            app.launchArguments = ["-ccxMockScript", "none"]
            app.launch()
        }
    }
}
