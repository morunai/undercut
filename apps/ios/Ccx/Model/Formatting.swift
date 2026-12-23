import Foundation

enum Format {
    /// "Opus 5.6 · ctx 42% · 5h 31% · 7d 12% · $3.84" (SPEC §5 header order).
    /// Fields Claude Code did not report are left out, never shown as 0 (patterns §6).
    static func statusline(_ s: Statusline) -> String {
        [s.model, s.contextPct.map { "ctx \(pct($0))" }, s.limit5HPct.map { "5h \(pct($0))" },
         s.limit7DPct.map { "7d \(pct($0))" }, s.costUsd.map(usd)]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    static func pct(_ v: Double) -> String { "\(Int(v.rounded()))%" }

    /// "1 thread", "2 threads".
    static func count(_ n: Int, _ noun: String) -> String { "\(n) \(noun)\(n == 1 ? "" : "s")" }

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

    /// "48s", "2m 14s", "1h 5m": a running turn's elapsed time (seconds shown below an hour).
    static func elapsed(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m \(String(format: "%02d", s % 60))s" }
        return duration(seconds)
    }

    /// 980 → "980", 1532 → "1.5k", 18_200 → "18k", 1_260_000 → "1.3M".
    static func tokens(_ n: Int) -> String {
        switch n {
        case ..<1000: "\(n)"
        case ..<1_000_000: String(format: n < 10_000 ? "%.1fk" : "%.0fk", Double(n) / 1000)
        default: String(format: "%.1fM", Double(n) / 1_000_000)
        }
    }

    /// "9:41" (minutes:seconds) for the permission countdown.
    static func countdown(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        return "\(s / 60):" + String(format: "%02d", s % 60)
    }

    static func ago(_ date: Date, now: Date = .now) -> String {
        let d = now.timeIntervalSince(date)
        return d < 10 ? "now" : duration(d) + " ago"
    }

    /// "src/cart.ts" for a file in `folder`, else the path without the home folder.
    static func relativePath(_ path: String, to folder: String?) -> String {
        guard let folder, !folder.isEmpty, path.hasPrefix(folder + "/") else { return shortPath(path) }
        return String(path.dropFirst(folder.count + 1))
    }

    static func shortPath(_ path: String) -> String {
        path.replacingOccurrences(of: "/Users/[^/]+", with: "~", options: .regularExpression)
    }
}
