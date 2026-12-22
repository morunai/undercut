import XCTest
@testable import Ccx

/// Ahead of, on or under pace: the used share of a limit against the share of its window that has passed.
final class UsagePaceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    private func window(_ pct: Double, resetIn: TimeInterval?, age: TimeInterval = 60) -> LimitWindow {
        LimitWindow(pct: pct, resetsAt: resetIn.map { now.addingTimeInterval($0) }, updatedAt: now.addingTimeInterval(-age), rolledOver: (resetIn ?? 1) < 0)
    }

    private func pace(_ w: LimitWindow) -> UsagePace? { UsagePace.of(w, length: UsagePace.fiveHours, now: now) }
    private func sentence(_ w: LimitWindow) -> String? { UsagePace.sentence(w, pace(w)) }

    func testAheadSaysWhenItRunsOut() throws {
        // 2 of 5 hours have passed, 80% used: 20% are left at 40% an hour.
        let w = window(80, resetIn: 3 * 3600)
        let p = try XCTUnwrap(pace(w))
        XCTAssertEqual(p.verdict, .ahead)
        XCTAssertEqual(p.elapsedPct, 40, accuracy: 0.01)
        XCTAssertEqual(try XCTUnwrap(p.runsOutIn), 1800, accuracy: 0.01)
        XCTAssertEqual(sentence(w), "Ahead of pace, runs out in 30m")
        XCTAssertEqual(UsagePace.reset(w, now: now), "Resets in 3h")
    }

    func testOnAndUnderPace() {
        XCTAssertEqual(sentence(window(44, resetIn: 3 * 3600)), "On pace")
        XCTAssertEqual(sentence(window(36, resetIn: 3 * 3600)), "On pace")
        XCTAssertEqual(sentence(window(10, resetIn: 3 * 3600)), "Under pace")
        XCTAssertNil(pace(window(10, resetIn: 3 * 3600))?.runsOutIn)
    }

    func testNothingIsClaimedWithoutTheData() {
        XCTAssertNil(sentence(window(80, resetIn: nil)), "no reset time")
        XCTAssertNil(sentence(window(6, resetIn: 5 * 3600 - 60)), "one minute in")
        XCTAssertNil(sentence(window(80, resetIn: 6 * 3600)), "a reset further away than the window is long")
        XCTAssertNil(sentence(window(80, resetIn: 3 * 3600, age: 3600)), "an hour old")
        XCTAssertNil(UsagePace.reset(window(80, resetIn: nil), now: now))
    }

    func testTheEndOfAWindow() {
        XCTAssertEqual(sentence(window(100, resetIn: 1200)), "Limit reached")
        let over = window(97, resetIn: -600, age: 7200)
        XCTAssertEqual(sentence(over), "No use reported since the reset")
        XCTAssertEqual(UsagePace.reset(over, now: now), "Reset 10m ago")
    }

    func testAge() {
        XCTAssertEqual(UsagePace.age(window(1, resetIn: nil, age: 5), now: now), "Updated just now")
        XCTAssertEqual(UsagePace.age(window(1, resetIn: nil, age: 240), now: now), "Updated 4m ago")
        XCTAssertEqual(UsagePace.age(window(1, resetIn: nil, age: 7200), now: now), "Last reported 2h ago")
    }
}
