import CoreGraphics
import Foundation
import UIKit

/// How the phone shows a terminal it watches as a `viewer` (QA Q3): the tmux window keeps the Mac's columns × rows,
/// the phone renders exactly that grid and fits it to its width; pinch zooms. Pure math, unit tested.
enum TerminalSizing {
    struct Grid: Equatable, Sendable {
        var cols: Int
        var rows: Int
    }

    struct Zoom: Equatable {
        var minimum: CGFloat
        var initial: CGFloat
        var maximum: CGFloat
    }

    /// The cell SwiftTerm uses on iOS: the width of "W", and ceil(ascent + descent + leading).
    static func cellSize(font: UIFont) -> CGSize {
        let width = ("W" as NSString).size(withAttributes: [.font: font]).width
        let ctFont = font as CTFont
        let height = ceil(CTFontGetAscent(ctFont) + CTFontGetDescent(ctFont) + CTFontGetLeading(ctFont))
        return CGSize(width: max(1, width), height: max(1, height))
    }

    /// Bounds that make SwiftTerm compute exactly `grid` (it floors bounds / cell; half a cell of slack absorbs
    /// rounding without reaching the next column).
    static func contentSize(_ grid: Grid, cell: CGSize) -> CGSize {
        CGSize(width: CGFloat(grid.cols) * cell.width + cell.width / 2,
               height: CGFloat(grid.rows) * cell.height + cell.height / 2)
    }

    /// Fit the grid's width to the viewport (never blown up past 1.6×); pinch from there down to the whole grid in
    /// view and up to readable.
    static func zoom(content: CGSize, viewport: CGSize) -> Zoom {
        guard content.width > 0, content.height > 0, viewport.width > 0, viewport.height > 0 else {
            return Zoom(minimum: 1, initial: 1, maximum: 1)
        }
        let fitWidth = viewport.width / content.width
        let fitAll = min(fitWidth, viewport.height / content.height)
        let initial = min(fitWidth, 1.6)
        let minimum = min(initial, fitAll, 1)
        let maximum = max(2.5, initial * 3)
        return Zoom(minimum: minimum, initial: initial, maximum: maximum)
    }

    /// The grid that fills the viewport at this cell size (the phone's own size, when it controls the window).
    static func grid(fitting viewport: CGSize, cell: CGSize) -> Grid {
        Grid(cols: max(1, Int(viewport.width / cell.width)), rows: max(1, Int(viewport.height / cell.height)))
    }

    /// Render resolution for a zoom scale: sharp when zoomed in, but capped so a big grid never needs a huge bitmap.
    static func contentScale(zoom: CGFloat, screenScale: CGFloat) -> CGFloat {
        screenScale * min(max(zoom, 1), 1.5)
    }

    /// "Mac size · 119×35", "This iPhone's size · 52×30", or who else controls it.
    static func label(controller: TerminalClient?, myClientId: String?, myRole: PtyRole?) -> String {
        guard let c = controller else {
            return myRole == .primary ? "This iPhone sets the size" : "No one sets the size"
        }
        let size = "\(c.cols)×\(c.rows)"
        if c.clientID == myClientId { return "This iPhone's size · \(size)" }
        if c.remote { return "Another device's size · \(size)" }
        return "Mac size · \(size)"
    }
}

/// A finger's way over the terminal in whole wheel reports; what is left over counts for the next one.
struct WheelSteps {
    private var rest: CGFloat = 0

    /// Reports for another `distance`: positive when the finger moves down, towards earlier output.
    mutating func take(_ distance: CGFloat, step: CGFloat) -> Int {
        rest += distance
        let n = Int(rest / step)
        rest -= CGFloat(n) * step
        return n
    }
}

/// The way a drag goes on after the finger has left, slowing down like a scroll view.
struct WheelGlide {
    /// Points per second.
    private(set) var velocity: CGFloat

    /// A finger that stopped before it left throws nothing; a hard throw does not run through the whole history.
    init(velocity: CGFloat) {
        self.velocity = abs(velocity) < 150 ? 0 : min(max(velocity, -4000), 4000)
    }

    /// How far it goes in the next `time`; nil once it stands.
    mutating func advance(_ time: TimeInterval) -> CGFloat? {
        guard abs(velocity) > 40, time > 0 else { return nil }
        // A late frame does not leap.
        let time = min(time, 0.05)
        let start = velocity
        velocity *= pow(UIScrollView.DecelerationRate.normal.rawValue, time * 1000)
        return (start + velocity) / 2 * time
    }
}
