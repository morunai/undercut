import Foundation

/// How fast a rate-limit window is used, compared with the time that has passed in it.
struct UsagePace: Equatable, Sendable {
    enum Verdict: Equatable, Sendable { case ahead, on, under }

    var verdict: Verdict
    /// How much of the window has passed, 0…100: where the marker stands on the bar.
    var elapsedPct: Double
    /// Seconds until the limit at this rate, when that comes before the reset.
    var runsOutIn: TimeInterval?

    static let fiveHours: TimeInterval = 5 * 3600
    static let sevenDays: TimeInterval = 7 * 86_400
    /// Figures come with each reply: one older than this may miss use from elsewhere (claude.ai, another Mac).
    static let staleAfter: TimeInterval = 30 * 60
    /// Within this many points of the clock is "on pace".
    static let tolerance = 5.0

    static func isStale(_ w: LimitWindow, now: Date) -> Bool { now.timeIntervalSince(w.updatedAt) > staleAfter }

    /// nil when it can't be told: no reset time, a window that rolled over, an old figure, or a window just begun.
    static func of(_ w: LimitWindow, length: TimeInterval, now: Date) -> UsagePace? {
        guard let reset = w.resetsAt, !w.rolledOver, !isStale(w, now: now) else { return nil }
        let elapsed = length - reset.timeIntervalSince(now)
        guard elapsed >= length * 0.03, elapsed <= length else { return nil }
        let elapsedPct = 100 * elapsed / length
        let used = w.shownPct
        let ahead = used - elapsedPct
        var runsOut: TimeInterval?
        if ahead > tolerance, used < 100 {
            runsOut = (100 - used) * elapsed / used
        }
        return UsagePace(verdict: ahead > tolerance ? .ahead : ahead < -tolerance ? .under : .on, elapsedPct: elapsedPct, runsOutIn: runsOut)
    }

    /// One plain sentence on a window, with or without a pace; nil when there is nothing sure to say.
    static func sentence(_ w: LimitWindow, _ pace: UsagePace?) -> String? {
        if w.rolledOver { return "No use reported since the reset" }
        if w.shownPct >= 100 { return "Limit reached" }
        guard let pace else { return nil }
        switch pace.verdict {
        case .ahead: return pace.runsOutIn.map { "Ahead of pace, runs out in \(AccountLimits.span($0))" } ?? "Ahead of pace"
        case .on: return "On pace"
        case .under: return "Under pace"
        }
    }

    /// "Resets in 3h 9m", "Reset 10m ago"; nil without a reset time.
    static func reset(_ w: LimitWindow, now: Date) -> String? {
        guard let r = w.resetsAt else { return nil }
        return w.rolledOver ? "Reset \(AccountLimits.span(now.timeIntervalSince(r))) ago" : "Resets in \(AccountLimits.span(r.timeIntervalSince(now)))"
    }

    /// "Updated just now", "Updated 4m ago", "Last reported 2h 5m ago".
    static func age(_ w: LimitWindow, now: Date) -> String {
        let age = now.timeIntervalSince(w.updatedAt)
        if age < 60 { return "Updated just now" }
        return "\(isStale(w, now: now) ? "Last reported" : "Updated") \(AccountLimits.span(age)) ago"
    }
}
