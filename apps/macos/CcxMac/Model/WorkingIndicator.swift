import Foundation

/// Local turn timing, used when the daemon sends no `activity`: a turn starts when the thread's status becomes
/// `working` and ends when it leaves it.
struct LocalTurn: Equatable, Sendable {
    var startedAt: Date
    var endedAt: Date?
}

struct ActivityTracker: Equatable, Sendable {
    private(set) var turns: [String: LocalTurn] = [:]

    /// Status transition of one thread.
    mutating func observe(threadId: String, from old: ThreadStatus?, to new: ThreadStatus, at now: Date) {
        let wasWorking = old == .working
        let isWorking = new == .working
        if isWorking && !wasWorking {
            turns[threadId] = LocalTurn(startedAt: now)
        } else if !isWorking && wasWorking, var turn = turns[threadId] {
            turn.endedAt = now
            turns[threadId] = turn
        }
    }

    /// After a (re)load: working threads without a local record started at their last update.
    mutating func seed(threads: [CcxThread]) {
        for t in threads {
            let updated = Date(epochMs: t.updatedAt)
            if t.status == .working {
                if turns[t.id] == nil || turns[t.id]?.endedAt != nil { turns[t.id] = LocalTurn(startedAt: updated) }
            } else if var turn = turns[t.id], turn.endedAt == nil {
                turn.endedAt = max(updated, turn.startedAt)
                turns[t.id] = turn
            }
        }
    }

    mutating func forget(_ threadId: String) { turns[threadId] = nil }
}

/// The line under a working thread, like the official Claude app: "✶ Working… 17s · ↓ 1.5k tokens" while a turn
/// runs, "✻ Brewed for 36s" after it.
struct WorkingIndicator: Equatable, Sendable {
    enum Phase: Equatable, Sendable { case working, done, waiting }

    var phase: Phase
    var verb: String
    var elapsed: TimeInterval
    var tokens: Int?
    /// ↑ (sent) instead of ↓ (received).
    var tokensUp: Bool = false

    /// Claude Code's spinner, 8 frames a second (`SpinnerGlyph`).
    static let spinnerFrames: [String] = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"]
    static let doneGlyph = "✻"

    /// Combines the thread status, the daemon's `thread.activity` (the TUI's own spinner line, preferred) and the
    /// local turn timing (older daemons).
    static func make(thread: CcxThread, activity: ThreadActivity?, local: LocalTurn?, now: Date) -> WorkingIndicator? {
        if thread.status == .needsInput {
            return WorkingIndicator(phase: .waiting, verb: "Waiting for you", elapsed: 0, tokens: nil)
        }
        if let a = activity, !a.verb.isEmpty {
            let tokens = a.tokens
            let up = a.tokensDirection == .up
            switch a.state {
            case .working:
                // Tick locally from startedAt; else from the last captured elapsed time.
                let elapsed = a.startedAt.map { now.timeIntervalSince(Date(epochMs: $0)) }
                    ?? Double(a.elapsedSEC ?? 0) + max(0, now.timeIntervalSince(Date(epochMs: a.updatedAt)))
                return WorkingIndicator(phase: .working, verb: a.verb, elapsed: max(0, elapsed), tokens: tokens, tokensUp: up)
            case .done:
                guard let secs = a.elapsedSEC else { return nil }
                return WorkingIndicator(phase: .done, verb: a.verb, elapsed: Double(secs), tokens: nil)
            }
        }
        if thread.status == .working {
            let start = local?.startedAt ?? Date(epochMs: thread.updatedAt)
            return WorkingIndicator(phase: .working, verb: "Working", elapsed: max(0, now.timeIntervalSince(start)), tokens: nil)
        }
        guard thread.status == .idle || thread.status == .done,
              let turn = local, let end = turn.endedAt, end >= turn.startedAt else { return nil }
        let duration = end.timeIntervalSince(turn.startedAt)
        guard duration >= 1 else { return nil }
        return WorkingIndicator(phase: .done, verb: "Worked", elapsed: duration, tokens: nil)
    }

    /// `text` while working, and shorter ones for less room.
    var shorterTexts: [String] {
        let time = Self.duration(elapsed)
        return tokens ?? 0 > 0 ? [text, "\(verb)… \(time)", time] : [text, time]
    }

    var text: String {
        switch phase {
        case .working:
            var s = "\(verb)… \(Self.duration(elapsed))"
            if let tokens, tokens > 0 { s += " · \(tokensUp ? "↑" : "↓") \(Self.tokens(tokens)) tokens" }
            return s
        case .done:
            return "\(verb) for \(Self.duration(elapsed))"
        case .waiting:
            return verb
        }
    }

    /// "17s", "2m 05s", "1h 02m".
    static func duration(_ t: TimeInterval) -> String {
        let s = Int(t)
        if s < 60 { return "\(s)s" }
        if s < 3600 { return "\(s / 60)m " + String(format: "%02ds", s % 60) }
        return "\(s / 3600)h " + String(format: "%02dm", (s % 3600) / 60)
    }

    /// 980 → "980", 1532 → "1.5k", 12_400 → "12.4k", 1_250_000 → "1.3M".
    static func tokens(_ n: Int) -> String {
        switch n {
        case ..<1000: return "\(n)"
        case ..<1_000_000:
            let k = Double(n) / 1000
            return k >= 100 ? "\(Int(k.rounded()))k" : String(format: "%.1fk", k)
        default: return String(format: "%.1fM", Double(n) / 1_000_000)
        }
    }

}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
