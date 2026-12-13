import Foundation

enum Format {
    /// "Opus 4.5 · ctx 42% · 5h 31% · 7d 12% · $3.84" (SPEC §5 header order).
    static func statusline(_ s: Statusline) -> String {
        [s.model, "ctx \(pct(s.contextPct))", "5h \(pct(s.limit5hPct))", "7d \(pct(s.limit7dPct))", usd(s.costUsd)]
            .joined(separator: " · ")
    }

    static func pct(_ v: Double) -> String { "\(Int(v.rounded()))%" }

    static func usd(_ v: Double) -> String {
        v.formatted(.currency(code: "USD").precision(.fractionLength(2)).locale(Locale(identifier: "en_US")))
    }

    /// "12s", "4m", "2h 5m", "3d".
    static func duration(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        switch s {
        case ..<60: return "\(s)s"
        case ..<3600: return "\(s / 60)m"
        case ..<86400:
            let m = (s % 3600) / 60
            return m == 0 ? "\(s / 3600)h" : "\(s / 3600)h \(m)m"
        default: return "\(s / 86400)d"
        }
    }

    static func ago(_ date: Date, now: Date = .now) -> String {
        let d = now.timeIntervalSince(date)
        return d < 10 ? "now" : duration(d) + " ago"
    }

    static func shortPath(_ path: String) -> String {
        path.replacingOccurrences(of: "/Users/[^/]+", with: "~", options: .regularExpression)
    }
}
