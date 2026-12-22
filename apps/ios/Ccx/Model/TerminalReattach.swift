import Foundation

/// When a terminal whose connection was lost attaches again by itself. A few quick tries, then the user is asked;
/// coming back to the app or another network starts over.
struct TerminalReattach {
    static let delays: [Duration] = [.milliseconds(300), .seconds(1), .seconds(2), .seconds(4), .seconds(8)]
    /// A connection this old counts as a good one: losing it starts over. One lost sooner does not, or a terminal that
    /// drops right after every attach would go on forever.
    static let stable: Duration = .seconds(10)
    /// A loss shorter than this is not shown.
    static let quiet: Duration = .seconds(3)

    private var tries = 0
    private var readyAt: ContinuousClock.Instant?

    mutating func attached(at now: ContinuousClock.Instant = .now) { readyAt = now }

    /// The wait before the next try; nil when it is the user's turn.
    mutating func lost(at now: ContinuousClock.Instant = .now) -> Duration? {
        if let readyAt, now - readyAt >= Self.stable { tries = 0 }
        readyAt = nil
        guard tries < Self.delays.count else { return nil }
        defer { tries += 1 }
        return Self.delays[tries]
    }

    mutating func startOver() { tries = 0 }
}

/// What the terminal's connection looks like to the user.
enum TerminalLink: Equatable {
    case attaching
    case ready
    /// Lost for longer than a blip; attaching again by itself.
    case reattaching
    /// Over: the terminal ended, was refused, or the tries ran out.
    case ended(String)
}
