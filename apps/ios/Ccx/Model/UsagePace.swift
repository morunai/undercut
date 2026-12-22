import Foundation

/// Whether a limit's use is ahead of the clock: 60% used with half of the window gone will not last until it resets.
struct UsagePace: Equatable, Sendable {
    enum Verdict: Equatable, Sendable {
        case under, on
        /// When the limit is reached at the average rate so far, before it resets.
        case ahead(runsOut: Date)
        case reached
    }

    static let fiveHours: TimeInterval = 5 * 3600
    static let sevenDays: TimeInterval = 7 * 86400

    /// How much of the window has passed, in percent: where even use would be now.
    var expected: Double
    var verdict: Verdict

    /// Nil when there is nothing to compare: no reset time, a window that has reset, or one that only just began.
    init?(_ w: LimitWindow, length: TimeInterval, now: Date) {
        guard let reset = w.resetsAt, !w.rolledOver else { return nil }
        let elapsed = length - reset.timeIntervalSince(now)
        guard elapsed >= length * 0.03, elapsed <= length else { return nil }
        expected = elapsed / length * 100
        let used = w.shownPct
        if used >= 100 {
            verdict = .reached
        } else if used > expected + 5 {
            verdict = .ahead(runsOut: now.addingTimeInterval((100 - used) / used * elapsed))
        } else {
            verdict = used < expected - 5 ? .under : .on
        }
    }

    var title: String {
        switch verdict {
        case .under: "Under pace"
        case .on: "On pace"
        case .ahead: "Ahead of pace"
        case .reached: "Limit reached"
        }
    }
}
