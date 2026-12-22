import SwiftUI

// A thread's icon with its status around it: the leading mark of a thread in the Mac's sidebar, tabs and palette and in
// the phone's list. Shared, so a thread looks the same on both.

/// What a tile says about its thread besides the icon.
enum ThreadIconState: Equatable, Sendable {
    /// Nothing runs or waits: the bare icon.
    case idle
    /// 0…1 of the outline drawn, clockwise from 12 o'clock; nil: all of it (where the turn's time is not followed).
    case working(progress: Double?)
    case waiting, failed, done, exited, dormant
}

/// The status colours of a tile (each app has its own shades of them).
struct ThreadIconPalette: Sendable {
    var working: Color
    /// The icon of a working thread, on the tinted tile.
    var workingInk: Color
    var waiting: Color
    var waitingInk: Color
    var failed: Color
    var failedInk: Color
    var done: Color
    var doneInk: Color
    var exited: Color
    /// The icon and the dashed outline of a resting thread without a tint (done, exited, dormant).
    var quiet: Color
}

/// The icon alone.
struct ThreadIconView: View {
    var icon: WorkIcon
    var size: CGFloat = 11.5
    var box: CGFloat = 16
    /// Instead of the family's tint.
    var color: Color?

    var body: some View {
        Image(systemName: icon.symbol)
            .font(.system(size: size * icon.scale, weight: .medium))
            .foregroundStyle(color ?? icon.tint)
            .frame(width: box, height: box)
            .accessibilityHidden(true)
    }
}

/// The icon and the thread's status in one slot. The icon keeps its size and place in every state, so a column of them
/// stays still while statuses change. No state is told by colour alone:
/// - working: a tinted tile whose outline fills as the turn runs;
/// - waiting: a solid bright tile, dark icon, "!" badge;
/// - failed: a solid deep tile, light icon, × badge;
/// - done / exited: the icon without its tint, with a ✓ / ■ badge;
/// - dormant: the same with a dashed outline;
/// - idle: the bare icon.
struct ThreadIconTile: View {
    var icon: WorkIcon
    var state: ThreadIconState
    var palette: ThreadIconPalette
    var size: CGFloat = 20
    /// Connected; else everything is faded.
    var live = true
    /// The status for VoiceOver; nil where the text next to it already says it.
    var label: String?

    var body: some View {
        ZStack {
            tile
            ThreadIconView(icon: icon, size: size * 0.57, box: size, color: ink)
        }
        // A ring cut out around the badge, so it stands clear on the tile, the icon and any row colour.
        .mask { BadgeCutout(diameter: hasBadge ? badge + size * 0.16 : 0, inset: badge / 2 - overhang).fill(style: FillStyle(eoFill: true)) }
        .overlay(alignment: .bottomTrailing) { if hasBadge { mark.offset(x: overhang, y: overhang) } }
        .frame(width: size, height: size)
        .opacity(live ? 1 : 0.55)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label ?? "")
        .accessibilityHidden(label == nil)
    }

    private var badge: CGFloat { (size * 0.48).rounded() }
    private var overhang: CGFloat { size * 0.15 }

    private var hasBadge: Bool {
        switch state {
        case .waiting, .failed, .done, .exited: true
        case .idle, .working, .dormant: false
        }
    }

    private var ink: Color? {
        switch state {
        case .idle: nil
        case .working: palette.workingInk
        case .waiting: palette.waitingInk
        case .failed: palette.failedInk
        case .done, .exited, .dormant: palette.quiet
        }
    }

    @ViewBuilder private var tile: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
        let line = size * 0.08
        switch state {
        case .working(let progress):
            shape.fill(palette.working.opacity(0.26))
            shape.strokeBorder(palette.working.opacity(0.4), lineWidth: line)
            shape.inset(by: line / 2).trim(from: 0, to: min(max(progress ?? 1, 0.06), 1))
                .stroke(palette.working, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(-90)) // the outline starts at 3 o'clock
        case .waiting: shape.fill(palette.waiting)
        case .failed: shape.fill(palette.failed)
        case .dormant:
            shape.strokeBorder(palette.quiet.opacity(0.75), style: StrokeStyle(lineWidth: size * 0.055, dash: [size * 0.1, size * 0.115]))
        case .idle, .done, .exited: EmptyView()
        }
    }

    @ViewBuilder private var mark: some View {
        ZStack {
            switch state {
            case .waiting:
                Circle().fill(palette.waiting)
                Text("!").font(.system(size: badge * 0.92, weight: .black)).foregroundStyle(palette.waitingInk)
            case .failed:
                Circle().fill(palette.failedInk)
                Image(systemName: "xmark").font(.system(size: badge * 0.62, weight: .black)).foregroundStyle(palette.failed)
            case .done:
                Circle().fill(palette.done)
                Image(systemName: "checkmark").font(.system(size: badge * 0.58, weight: .black)).foregroundStyle(palette.doneInk)
            case .exited:
                Circle().fill(palette.exited)
                RoundedRectangle(cornerRadius: badge * 0.08).fill(palette.doneInk).frame(width: badge * 0.42, height: badge * 0.42)
            case .idle, .working, .dormant: EmptyView()
            }
        }
        .frame(width: badge, height: badge)
    }
}

/// The square with a circle taken out near its bottom right corner (`inset`: from the corner to the circle's centre).
private struct BadgeCutout: Shape {
    var diameter: CGFloat
    var inset: CGFloat

    func path(in r: CGRect) -> Path {
        var p = Path(r)
        guard diameter > 0 else { return p }
        let hole = Path(ellipseIn: CGRect(x: r.maxX - inset - diameter / 2, y: r.maxY - inset - diameter / 2, width: diameter, height: diameter))
        // The part inside the square only: even-odd would fill what hangs over its edge.
        p.addPath(hole.intersection(p))
        return p
    }
}

extension WorkIcon {
    /// One quiet tint per family, all equally light and clear of the status hues (amber, red, blue, terracotta, green);
    /// activities, the most common family, are neutral. A plain mark is darker, as it says less.
    var tint: Color {
        guard case .kind(let k) = self else { return Color(.sRGB, red: 0.545, green: 0.545, blue: 0.58) }
        let (r, g, b): (Double, Double, Double) = switch k.family {
        case .activity: (0.713, 0.708, 0.674)
        case .code: (0.525, 0.733, 0.659)
        case .data: (0.494, 0.729, 0.757)
        case .interface: (0.718, 0.647, 0.808)
        case .product: (0.786, 0.629, 0.713)
        }
        return Color(.sRGB, red: r, green: g, blue: b)
    }
}
