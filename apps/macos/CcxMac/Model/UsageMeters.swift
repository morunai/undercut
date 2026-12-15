import Foundation

/// One rate-limit window of the account (5-hour, 7-day) as the newest statusline that reported it saw it.
/// Limits belong to the account, not to a thread: any thread's sample is the latest word on them.
struct LimitWindow: Equatable, Sendable {
    /// Percentage used, 0…100, at `updatedAt`.
    var pct: Double
    var resetsAt: Date?
    var updatedAt: Date
    /// The window reset after that sample. Any use since would have sent a newer sample, so none is known: 0%.
    var rolledOver: Bool

    var shownPct: Double { rolledOver ? 0 : min(max(pct, 0), 100) }
}

enum AccountLimits {
    static func fiveHour(_ lines: some Sequence<Statusline>, now: Date) -> LimitWindow? {
        window(lines, now: now, pct: \.limit5HPct, resetsAt: \.limit5HResetsAt)
    }

    static func sevenDay(_ lines: some Sequence<Statusline>, now: Date) -> LimitWindow? {
        window(lines, now: now, pct: \.limit7DPct, resetsAt: \.limit7DResetsAt)
    }

    private static func window(_ lines: some Sequence<Statusline>, now: Date, pct: KeyPath<Statusline, Double?>,
                               resetsAt: KeyPath<Statusline, Int?>) -> LimitWindow? {
        guard let newest = lines.filter({ $0[keyPath: pct]?.isFinite == true }).max(by: { $0.updatedAt < $1.updatedAt }),
              let value = newest[keyPath: pct] else { return nil }
        let reset = newest[keyPath: resetsAt].map { Date(timeIntervalSince1970: Double($0) / 1000) }
        return LimitWindow(pct: value, resetsAt: reset, updatedAt: Date(timeIntervalSince1970: Double(newest.updatedAt) / 1000),
                           rolledOver: reset.map { $0 <= now } ?? false)
    }

    /// "5-hour limit: 12% used · resets in 3h 9m · updated 2m ago"
    static func help(_ name: String, _ w: LimitWindow, now: Date) -> String {
        var parts = ["\(name): \(Int(w.shownPct.rounded()))% used"]
        if let r = w.resetsAt {
            parts.append(w.rolledOver ? "reset \(span(now.timeIntervalSince(r))) ago" : "resets in \(span(r.timeIntervalSince(now)))")
        }
        parts.append(now.timeIntervalSince(w.updatedAt) < 60 ? "updated just now" : "updated \(span(now.timeIntervalSince(w.updatedAt))) ago")
        return parts.joined(separator: " · ")
    }

    /// "45s", "9m", "3h 9m", "1d 17h".
    static func span(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        switch s {
        case ..<60: return "\(s)s"
        case ..<3600: return "\(s / 60)m"
        case ..<86400:
            let m = (s % 3600) / 60
            return m == 0 ? "\(s / 3600)h" : "\(s / 3600)h \(m)m"
        default:
            let h = (s % 86400) / 3600
            return h == 0 ? "\(s / 86400)d" : "\(s / 86400)d \(h)h"
        }
    }
}
