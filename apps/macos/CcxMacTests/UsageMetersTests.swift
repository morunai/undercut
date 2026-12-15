import XCTest
@testable import Ccx

/// The account's 5-hour / weekly limits in the thread header come from the newest statusline of any thread.
final class UsageMetersTests: XCTestCase {
    private func line(_ thread: String, at ms: Int, h5: Double? = nil, h5Reset: Int? = nil, d7: Double? = nil,
                      d7Reset: Int? = nil) -> Statusline {
        Statusline(contextPct: nil, contextTokens: nil, costUsd: nil, limit5HPct: h5, limit5HResetsAt: h5Reset,
                   limit7DPct: d7, limit7DResetsAt: d7Reset, model: nil, raw: [:], threadID: thread, updatedAt: ms)
    }

    private let now = Date(timeIntervalSince1970: 1_000_000)
    private func ms(_ offset: TimeInterval) -> Int { Int((now.timeIntervalSince1970 + offset) * 1000) }

    func testNewestSampleOfAnyThreadWinsPerWindow() {
        let lines = [
            line("thr_a", at: ms(-600), h5: 40, d7: 90),
            line("thr_b", at: ms(-60), h5: 12, h5Reset: ms(3 * 3600 + 540)),
            line("thr_c", at: ms(-30)), // no limits (API backend, or before the first reply)
        ]
        let five = AccountLimits.fiveHour(lines, now: now)
        XCTAssertEqual(five?.pct, 12)
        XCTAssertEqual(five?.rolledOver, false)
        XCTAssertEqual(AccountLimits.sevenDay(lines, now: now)?.pct, 90, "thr_b had no weekly figure: thr_a's is the newest")
        XCTAssertEqual(AccountLimits.help("5-hour limit", five!, now: now), "5-hour limit: 12% used · resets in 3h 9m · updated 1m ago")
    }

    func testAWindowThatResetSinceItsSampleShowsZero() {
        let lines = [line("thr_a", at: ms(-7200), h5: 97, h5Reset: ms(-600))]
        let five = AccountLimits.fiveHour(lines, now: now)
        XCTAssertEqual(five?.rolledOver, true)
        XCTAssertEqual(five?.shownPct, 0)
        XCTAssertEqual(AccountLimits.help("5-hour limit", five!, now: now), "5-hour limit: 0% used · reset 10m ago · updated 2h ago")
    }

    func testNoLimitsNoMeter() {
        XCTAssertNil(AccountLimits.fiveHour([line("thr_a", at: ms(0))], now: now))
        XCTAssertNil(AccountLimits.sevenDay([Statusline](), now: now))
    }

    func testSpans() {
        XCTAssertEqual(AccountLimits.span(45), "45s")
        XCTAssertEqual(AccountLimits.span(9 * 60), "9m")
        XCTAssertEqual(AccountLimits.span(3 * 3600), "3h")
        XCTAssertEqual(AccountLimits.span(86400 + 17 * 3600 + 120), "1d 17h")
    }
}
