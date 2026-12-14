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

    static let spinnerFrames: [String] = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"]
    static let doneGlyph = "✻"
    private static let workingVerbs = ["Working", "Brewing", "Cooking", "Churning", "Pondering", "Crunching", "Musing", "Noodling"]
    private static let doneVerbs = ["Worked", "Brewed", "Cooked", "Churned", "Pondered", "Crunched", "Mused", "Noodled"]

    /// Combines the thread status, the daemon's `activity` (preferred) and the local turn timing.
    static func make(thread: CcxThread, activity: ThreadActivity?, local: LocalTurn?, now: Date) -> WorkingIndicator? {
        let working = thread.status == .working || (activity?.isWorking == true && thread.status != .needsInput)
        let started = activity?.startedAt.map(Date.init(epochMs:)) ?? local?.startedAt
        let seed = verbSeed(thread.id, started)
        if thread.status == .needsInput {
            return WorkingIndicator(phase: .waiting, verb: "Waiting for you", elapsed: 0, tokens: nil)
        }
        if working {
            let start = started ?? Date(epochMs: thread.updatedAt)
            let verb = activity?.verb.flatMap(Self.presentVerb) ?? workingVerbs[seed % workingVerbs.count]
            return WorkingIndicator(phase: .working, verb: verb, elapsed: max(0, now.timeIntervalSince(start)),
                                    tokens: activity?.outputTokens)
        }
        guard thread.status == .idle || thread.status == .done else { return nil }
        let ended = activity?.endedAt.map(Date.init(epochMs:)) ?? local?.endedAt
        guard let start = started, let end = ended, end >= start else { return nil }
        let duration = end.timeIntervalSince(start)
        guard duration >= 1 else { return nil }
        let verb = activity?.verb.flatMap(Self.pastVerb) ?? doneVerbs[seed % doneVerbs.count]
        return WorkingIndicator(phase: .done, verb: verb, elapsed: duration, tokens: activity?.outputTokens)
    }

    /// Spinner glyph for a point in time (cycles ~8 frames per second).
    static func glyph(at date: Date) -> String {
        spinnerFrames[Int(date.timeIntervalSinceReferenceDate * 8) % spinnerFrames.count]
    }

    var text: String {
        switch phase {
        case .working:
            var s = "\(verb)… \(Self.duration(elapsed))"
            if let tokens, tokens > 0 { s += " · ↓ \(Self.tokens(tokens)) tokens" }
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

    private static func verbSeed(_ id: String, _ start: Date?) -> Int {
        var h = 5381
        for b in id.utf8 { h = (h &* 33) &+ Int(b) }
        if let start { h = h &+ Int(start.timeIntervalSince1970) }
        return abs(h % 997)
    }

    private static func presentVerb(_ v: String) -> String? {
        let t = v.trimmingCharacters(in: CharacterSet(charactersIn: "…. ")).capitalizedFirst
        return t.isEmpty ? nil : t
    }

    private static func pastVerb(_ v: String) -> String? {
        let t = v.trimmingCharacters(in: CharacterSet(charactersIn: "…. ")).capitalizedFirst
        guard !t.isEmpty else { return nil }
        if t.hasSuffix("ed") { return t }
        if t.hasSuffix("ing") {
            let stem = String(t.dropLast(3))
            return stem.hasSuffix("e") ? stem + "d" : stem + "ed"
        }
        return t
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
