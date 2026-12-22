import SwiftUI

extension TimelineSchedule where Self == PeriodicTimelineSchedule {
    /// Ticks at whole multiples of `interval`, not counted from when the view appeared: every clock on screen moves in the same
    /// update. Clocks with a phase of their own cost an update each (measured: 40 one-second clocks in a window, 9 % of a
    /// core; aligned, 0.6 %).
    static func aligned(every interval: TimeInterval) -> PeriodicTimelineSchedule {
        .periodic(from: Date(timeIntervalSinceReferenceDate: 0), by: interval)
    }
}
