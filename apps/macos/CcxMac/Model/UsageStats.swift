import Foundation
import Observation

/// What the usage page shows: the figures of one range, asked again while the histories are still being read.
@MainActor @Observable
final class UsageStats {
    enum Range: String, CaseIterable, Identifiable {
        case day = "24h", week = "7d", month = "30d", quarter = "90d"
        var id: String { rawValue }
        var label: String {
            switch self {
            case .day: "Past 24h"
            case .week: "7 days"
            case .month: "30 days"
            case .quarter: "90 days"
            }
        }
    }

    private(set) var summary: UsageSummary?
    private(set) var accounts: [UsageAccount]?
    private(set) var problem: String?
    private(set) var limitsProblem: String?
    private(set) var isLoading = false
    private(set) var isAskingLimits = false

    /// Ends with everything counted, or cancelled with the view that asked.
    func load(_ api: any DaemonAPI, range: Range, agent: String?, refresh: Bool = false, pause: Duration = .seconds(1)) async {
        isLoading = true
        defer { isLoading = false }
        var refresh = refresh
        while !Task.isCancelled {
            do {
                let got = try await api.usage(range: range.rawValue, agent: agent, refresh: refresh)
                guard !Task.isCancelled else { return }
                summary = got
                problem = nil
                refresh = false
                if !got.scanning { return }
            } catch {
                if !Task.isCancelled { problem = ErrorText.humanize(error).sentence }
                return
            }
            try? await Task.sleep(for: pause)
        }
    }

    func loadLimits(_ api: any DaemonAPI, refresh: Bool = false) async {
        isAskingLimits = true
        defer { isAskingLimits = false }
        do {
            let got = try await api.usageLimits(refresh: refresh)
            guard !Task.isCancelled else { return }
            accounts = got.accounts
            limitsProblem = nil
        } catch {
            if !Task.isCancelled { limitsProblem = ErrorText.humanize(error).sentence }
        }
    }
}

/// One point of the chart.
struct UsageSpot: Identifiable, Equatable {
    var date: Date
    var agent: String
    var value: Double
    var id: String { "\(agent)-\(date.timeIntervalSince1970)" }
}

enum UsageFormat {
    /// "$7,493.87"
    static func dollars(_ v: Double) -> String { v.formatted(.currency(code: "USD").locale(Locale(identifier: "en_US"))) }

    /// "14.8B", "322M", "999".
    static func tokens(_ n: Double) -> String {
        var v = abs(n), unit = ""
        for next in ["K", "M", "B", "T"] where v >= 999.5 {
            v /= 1000
            unit = next
        }
        if unit.isEmpty { return "\(Int(n.rounded()))" }
        let digits = v >= 99.95 ? 0 : v >= 9.995 ? 1 : 2
        let text = String(format: "%.\(digits)f", locale: Locale(identifier: "en_US"), v)
        return (n < 0 ? "-" : "") + (digits > 0 && text.hasSuffix(digits == 1 ? ".0" : ".00") ? String(text.prefix { $0 != "." }) : text) + unit
    }

    /// "94.6%"; what is there but rounds to nothing says so.
    static func share(_ part: Double, of all: Double) -> String {
        guard all > 0 else { return "–" }
        let pct = part / all * 100
        return pct > 0 && pct < 0.1 ? "<0.1%" : String(format: "%.1f%%", locale: Locale(identifier: "en_US"), pct)
    }

    /// "6d 18h", "3h 58m", "12m".
    static func duration(_ seconds: TimeInterval) -> String {
        let m = max(0, Int(seconds / 60))
        if m >= 24 * 60 { return "\(m / (24 * 60))d \(m % (24 * 60) / 60)h" }
        return m >= 60 ? "\(m / 60)h \(m % 60)m" : "\(m)m"
    }

    /// "Max", "Pro", "Plus"; "default_claude_max_20x" reads "Claude Max 20x".
    static func plan(_ raw: String) -> String {
        raw.split(whereSeparator: { $0 == "_" || $0 == " " }).filter { $0 != "default" }
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
    }
}

extension UsageSummary {
    /// Every bucket of the range for every agent: a day without use is a zero, not a line across it.
    func spots(cost: Bool, calendar: Calendar = .current) -> [UsageSpot] {
        let start = Date(timeIntervalSince1970: Double(from) / 1000), end = Date(timeIntervalSince1970: Double(to) / 1000)
        var dates: [Date] = []
        var at = start
        while at <= end, dates.count < 400 {
            dates.append(at)
            guard let next = calendar.date(byAdding: bucket == "hour" ? .hour : .day, value: 1, to: at) else { break }
            at = next
        }
        let values = Dictionary(series.map { ("\($0.agent)-\($0.at)", cost ? $0.cost : Double($0.tokens)) }, uniquingKeysWith: +)
        return agents.map(\.agent).sorted().flatMap { agent in
            dates.map { UsageSpot(date: $0, agent: agent, value: values["\(agent)-\(Int($0.timeIntervalSince1970 * 1000))"] ?? 0) }
        }
    }
}

extension UsageWindow {
    var leftPct: Double { max(0, 100 - usedPct) }

    func resetsIn(_ now: Date) -> TimeInterval? {
        resetsAt.map { Double($0) / 1000 - now.timeIntervalSince1970 }.flatMap { $0 > 0 ? $0 : nil }
    }

    /// What would be left now with the same use all the time.
    func evenLeftPct(_ now: Date) -> Double? {
        guard let left = resetsIn(now), let lengthMS, lengthMS > 0 else { return nil }
        let pct = left / (Double(lengthMS) / 1000) * 100
        return pct <= 100 ? pct : nil
    }
}
