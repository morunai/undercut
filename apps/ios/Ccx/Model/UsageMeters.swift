import Foundation

/// One rate-limit window of the account (5-hour, 7-day) as the statuslines of all threads report it.
/// Limits belong to the account, not to a thread: any thread's sample is a word on them.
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
        window(lines, now: now, pct: { $0.limit5HPct }, resetsAt: { $0.limit5HResetsAt })
    }

    static func sevenDay(_ lines: some Sequence<Statusline>, now: Date) -> LimitWindow? {
        window(lines, now: now, pct: { $0.limit7DPct }, resetsAt: { $0.limit7DResetsAt })
    }

    /// The current window (the latest reset time any sample carries) at its highest figure. A session's figure is
    /// from its own last reply and its statusline keeps re-rendering it, so the newest sample can be a stale, lower
    /// one (1% while another thread already saw 8%); within a window use only grows. Samples without a reset time
    /// (a figure the daemon carried over) count only when none has one: then the newest wins.
    fileprivate static func window(_ lines: some Sequence<Statusline>, now: Date, pct: (Statusline) -> Double?,
                                   resetsAt: (Statusline) -> Int?) -> LimitWindow? {
        let known = lines.filter { pct($0)?.isFinite == true }
        let latestReset = known.compactMap(resetsAt).max()
        let pick: Statusline?
        let updated: Int
        if let latestReset {
            let current = known.filter { resetsAt($0) == latestReset }
            pick = current.max { (pct($0) ?? 0, $0.updatedAt) < (pct($1) ?? 0, $1.updatedAt) }
            updated = current.map(\.updatedAt).max() ?? 0
        } else {
            pick = known.max { $0.updatedAt < $1.updatedAt }
            updated = pick?.updatedAt ?? 0
        }
        guard let pick, let value = pct(pick) else { return nil }
        let reset = resetsAt(pick).map { Date(timeIntervalSince1970: Double($0) / 1000) }
        return LimitWindow(pct: value, resetsAt: reset, updatedAt: Date(timeIntervalSince1970: Double(updated) / 1000),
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

/// The usage windows of an agent other than Claude (`Statusline.agentLimits`): another account, never part of
/// `AccountLimits`.
struct AgentLimits: Equatable, Sendable, Identifiable {
    struct Window: Equatable, Sendable, Identifiable {
        /// Its length; a window is named by this, not by its place in what the agent reports.
        let minutes: Int
        let limit: LimitWindow
        var id: Int { minutes }

        private var hours: Int { max(1, Int((Double(minutes) / 60).rounded())) }
        private var days: Int? { hours % 24 == 0 ? hours / 24 : nil }
        /// "5h", "7d".
        var label: String { days.map { "\($0)d" } ?? "\(hours)h" }
        /// "5-hour limit", "Weekly limit".
        var name: String { days == 7 ? "Weekly limit" : days == 1 ? "Daily limit" : days.map { "\($0)-day limit" } ?? "\(hours)-hour limit" }
        var length: TimeInterval { Double(minutes) * 60 }

        /// Claude's two, as the statuslines name them.
        static func claude(_ limits: (fiveHour: LimitWindow?, sevenDay: LimitWindow?)) -> [Window] {
            [limits.fiveHour.map { Window(minutes: 300, limit: $0) }, limits.sevenDay.map { Window(minutes: 10_080, limit: $0) }].compactMap(\.self)
        }
    }

    let agent: String
    /// The shortest first.
    let windows: [Window]
    var id: String { agent }

    static func all(_ lines: some Sequence<Statusline>, thread: (String) -> CcxThread?, now: Date) -> [AgentLimits] {
        let reported = lines.filter { $0.agentLimits?.isEmpty == false }
        guard !reported.isEmpty else { return [] }
        return Dictionary(grouping: reported) { thread($0.threadID).flatMap(agent) }.compactMap { agent, lines in
            guard let agent else { return nil }
            let lengths = Set(lines.flatMap { ($0.agentLimits ?? []).map(\.windowMin) })
            return AgentLimits(agent: agent, windows: lengths.sorted().compactMap { minutes in
                func limit(_ line: Statusline) -> AgentLimit? { line.agentLimits?.first { $0.windowMin == minutes } }
                return AccountLimits.window(lines, now: now, pct: { limit($0)?.usedPct }, resetsAt: { limit($0)?.resetsAt })
                    .map { Window(minutes: minutes, limit: $0) }
            })
        }
        .sorted { $0.agent < $1.agent }
    }

    /// Whose limits a thread reports. Handed over to Claude, it keeps the last word on the agent it came from.
    private static func agent(of thread: CcxThread) -> String? {
        thread.otherAgent ?? [thread.handoff?.from, thread.handoff?.to].compactMap(\.self).first { $0 != CodingAgent.claude }
    }
}

/// The context window as one thread's statusline reports it.
enum ContextWindow {
    /// The window's size from the tokens used and the percentage, snapped to the sizes Claude models have
    /// (200K, 1M); nil when the figures fit neither (too early in a session to tell, or a size not known here).
    static func size(tokens: Int, pct: Double) -> Int? {
        guard pct >= 1, tokens > 0 else { return nil }
        let estimate = Double(tokens) * 100 / pct
        return [200_000, 1_000_000].first { abs(estimate - Double($0)) / Double($0) < 0.1 }
    }

    /// "950", "17K", "173K", "1M", "1.2M".
    static func tokens(_ n: Int) -> String {
        switch n {
        case ..<1000: return "\(n)"
        case ..<1_000_000: return "\(Int((Double(n) / 1000).rounded()))K"
        default:
            let m = Double(n) / 1_000_000
            return m == m.rounded() ? "\(Int(m))M" : String(format: "%.1fM", m)
        }
    }

    /// "173K of 1M tokens", or "173K tokens" when the size is not known; nil without a token count. The size is
    /// Claude Code's own `context_window.context_window_size` when the statusline carries it.
    static func caption(_ s: Statusline) -> String? {
        guard let used = s.contextTokens else { return nil }
        var size: Int?
        if case .number(let n)? = s.raw["context_window"]?.jsonValue["context_window_size"], n > 0 { size = Int(n) }
        if size == nil, let pct = s.contextPct { size = self.size(tokens: used, pct: pct) }
        guard let size else { return "\(tokens(used)) tokens" }
        return "\(tokens(used)) of \(tokens(size)) tokens"
    }
}
