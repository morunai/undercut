import Foundation
import Observation

/// The work of a finished turn behind one line: "Worked for 4m 12s". What you said and Claude's last reply stay.
struct TurnFold: Sendable, Equatable {
    /// From the turn's last reply, so it stays the same when earlier messages are loaded.
    let id: String
    /// Nil when the turn began before the messages held.
    let seconds: TimeInterval?
    let stopped: Bool
    let isOpen: Bool

    var title: String {
        guard let seconds else { return stopped ? "Stopped" : "Worked" }
        return (stopped ? "Stopped after " : "Worked for ") + Format.elapsed(seconds)
    }

    /// Fewer rows than this are left as they are.
    static let minimum = 3

    /// What a row is to its turn; kept in its box, so folding a long transcript does not look into every message.
    enum Role: Sendable {
        /// Your message: it starts a turn.
        case user
        /// A background task reports back. After a reply that starts a turn too: the reply was an answer.
        case wake
        case reply, work, stop, error
        case other
    }

    /// The rows as the chat shows them: each finished turn's work replaced by a `.fold` row, followed by that work when
    /// its fold is in `open`. `working`: the last turn still runs and is left alone.
    static func rows(_ rows: [ChatRowBox], working: Bool, open: Set<String> = []) -> [ChatRowBox] {
        var out: [ChatRowBox] = []
        out.reserveCapacity(rows.count)
        var start = 0
        var last = Role.other
        for (i, row) in rows.enumerated() where row.role != .other {
            if row.role == .user || (row.role == .wake && last == .reply) {
                append(rows[start..<i], open, to: &out)
                start = i
            }
            last = row.role
        }
        if working { out += rows[start...] } else { append(rows[start...], open, to: &out) }
        return out
    }

    private static func append(_ turn: ArraySlice<ChatRowBox>, _ open: Set<String>, to out: inout [ChatRowBox]) {
        let reply = turn.lastIndex { $0.role == .reply }
        func isWork(_ i: Int) -> Bool {
            switch turn[i].role {
            case .work: true
            case .wake: i != turn.startIndex
            case .reply: i != reply
            default: false
            }
        }
        var work = 0
        for i in turn.indices where isWork(i) { work += 1 }
        guard work >= minimum, let first = turn.indices.first(where: isWork), let lastWork = turn.indices.last(where: isWork),
              let end = turn.lastIndex(where: { $0.role != .other }) else {
            out += turn
            return
        }
        let head = turn[turn.startIndex]
        let started = head.role == .user || head.role == .wake ? head.item.date : nil
        let id = "fold-" + turn[reply ?? lastWork].id
        let stopped = turn.contains { $0.role == .stop }
        let isOpen = open.contains(id)
        for i in turn.indices {
            if i == first {
                let seconds = started.flatMap { from in turn[end].item.date.map { max(0, $0.timeIntervalSince(from)) } }
                out.append(ChatRowBox(.fold(TurnFold(id: id, seconds: seconds, stopped: stopped, isOpen: isOpen))))
            }
            // The fold says "Stopped" itself.
            if isOpen || !(isWork(i) || turn[i].role == .stop) { out.append(turn[i]) }
        }
    }
}

/// The finished turns a reader unfolded in one chat. An object: the rows can hold it and still be skipped when a message
/// arrives, unlike a closure.
@MainActor
@Observable
final class OpenFolds {
    private(set) var ids: Set<String> = []
    /// Before the rows change.
    @ObservationIgnored var willToggle: () -> Void = {}

    func toggle(_ fold: TurnFold) { toggle(fold.id) }
    /// Also long messages, by their row's id.
    func toggle(_ id: String) {
        willToggle()
        ids.formSymmetricDifference([id])
    }
}

/// Whether the last turn is shown as still running. It is until the reader is back at the end: folding a turn while it is
/// read would pull the text away.
@MainActor
final class RunningTurn {
    private var wasOpen = false

    func isOpen(_ open: Bool, atEnd: Bool) -> Bool {
        wasOpen = open || (wasOpen && !atEnd)
        return wasOpen
    }
}

/// The rows at the end of a chat that are built as one piece. Where they begin stays put while rows come in on either side:
/// a row that changed sides would be built again.
@MainActor
final class LatestRows {
    static let count = 30
    private var first: String?

    func start(in rows: ArraySlice<ChatRowBox>) -> Int {
        let atMost = max(rows.startIndex, rows.endIndex - Self.count)
        let start = min(atMost, first.flatMap { id in rows.firstIndex { $0.id == id } } ?? atMost)
        first = start < rows.endIndex ? rows[start].id : nil
        return start
    }
}

/// What the hand feels when the chat on screen stops working.
enum TurnHaptic {
    case finished, needsYou

    /// `worked`: how long the turn took, nil when it was not seen to begin. A short one, or one you stopped, says nothing.
    static func of(from old: ThreadStatus?, to new: ThreadStatus?, worked: TimeInterval?, stopped: Bool) -> TurnHaptic? {
        guard let old, let new, old != new else { return nil }
        if new == .needsInput { return .needsYou }
        guard old == .working, new == .idle || new == .done, !stopped, let worked, worked >= 5 else { return nil }
        return .finished
    }
}

extension ChatItem {
    var role: TurnFold.Role {
        switch self {
        case .user: .user
        case .assistant: .reply
        // An agent still at work is not folded away.
        case .tool(_, nil): .other
        case .thinking, .tool, .orphanResult, .activity: .work
        case .note(let m): m.kind == .taskNotification ? .wake : m.isInterruption ? .stop : .other
        case .error: .error
        case .boundary, .sentFiles, .plan, .timestamp, .turnActions, .fold: .other
        }
    }
}
