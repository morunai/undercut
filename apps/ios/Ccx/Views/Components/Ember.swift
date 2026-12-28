import SwiftUI
import UIKit

/// The light of the app: it is there because something happens, never as decoration. Embers while Claude works, amber while
/// something waits for you, almost nothing at rest.
enum EmberState: Equatable {
    case calm, working, waiting

    /// Amber as light is warmer than the amber of a mark: thin yellow on black turns olive.
    static let amber = CCXStatus.needsInput.dot.mix(with: CCXStatus.working.dot, by: 0.55)

    var color: Color { self == .waiting ? Self.amber : CCXStatus.working.dot }
    fileprivate var strength: Double {
        switch self {
        case .calm: 0.10
        case .working: 0.55
        case .waiting: 0.48
        }
    }
}

/// A glow that rises from one edge and slowly breathes. Core Animation moves it: it costs the app nothing while it runs.
/// It stands still with Reduce Motion and in Low Power Mode.
struct EmberGlow: UIViewRepresentable {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let state: EmberState
    let edge: VerticalEdge

    func makeUIView(context: Context) -> EmberGlowView { EmberGlowView(edge: edge) }
    func updateUIView(_ view: EmberGlowView, context: Context) {
        view.show(state, moves: !reduceMotion && state != .calm)
    }
}

final class EmberGlowView: LoopingView {
    private let edge: VerticalEdge
    /// A wide one, and a hotter one inside it, each at its own pace.
    private let wide = CAGradientLayer(), core = CAGradientLayer()

    init(edge: VerticalEdge) {
        self.edge = edge
        super.init(frame: .zero)
        clipsToBounds = true
        for l in [wide, core] {
            l.type = .radial
            l.startPoint = CGPoint(x: 0.5, y: 0.5)
            l.endPoint = CGPoint(x: 1, y: 1)
            layer.addSublayer(l)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let w = bounds.width, h = bounds.height, y = edge == .top ? 0 : h
        place(wide, CGSize(width: w * 1.9, height: h * 2), CGPoint(x: w * 0.5, y: y))
        place(core, CGSize(width: w * 1.2, height: h * 1.15), CGPoint(x: w * 0.76, y: y))
        CATransaction.commit()
    }

    private func place(_ l: CALayer, _ size: CGSize, _ center: CGPoint) {
        l.bounds = CGRect(origin: .zero, size: size)
        l.position = center
    }

    func show(_ state: EmberState, moves: Bool) {
        let color = UIColor(state.color)
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.8)
        // Eased by hand: two stops would show the edge of the ellipse.
        for (l, share) in [(wide, 0.62), (core, 0.55)] {
            l.colors = [1, 0.62, 0.28, 0.08, 0].map { color.withAlphaComponent(state.strength * share * $0).cgColor }
            l.locations = [0, 0.25, 0.5, 0.75, 1]
        }
        CATransaction.commit()
        loops = moves
    }

    override func addLoops() {
        breathe(wide, "opacity", from: 0.72, to: 1, 3.8)
        breathe(core, "opacity", from: 0.45, to: 1, 2.9)
        breathe(core, "transform.translation.x", from: -bounds.width * 0.34, to: bounds.width * 0.06, 7.3)
    }

    private func breathe(_ l: CALayer, _ key: String, from: CGFloat, to: CGFloat, _ seconds: Double) {
        let a = CABasicAnimation(keyPath: key)
        a.fromValue = from
        a.toValue = to
        a.duration = seconds
        a.autoreverses = true
        a.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        loop(a, on: l)
    }

    override func removeLoops() { [wide, core].forEach { $0.removeAllAnimations() } }
}

/// Light that runs around a rounded box while Claude works.
struct EmberEdge: UIViewRepresentable {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let radius: CGFloat

    func makeUIView(context: Context) -> EmberEdgeView { EmberEdgeView(radius: radius) }
    func updateUIView(_ view: EmberEdgeView, context: Context) { view.loops = !reduceMotion }
}

final class EmberEdgeView: LoopingView {
    private let radius: CGFloat
    private let light = CAGradientLayer(), outline = CAShapeLayer()

    init(radius: CGFloat) {
        self.radius = radius
        super.init(frame: .zero)
        light.type = .conic
        light.startPoint = CGPoint(x: 0.5, y: 0.5)
        light.endPoint = CGPoint(x: 0.5, y: 0)
        let ember = UIColor(CCXStatus.working.dot), hot = UIColor(CCXStatus.working.fg)
        light.colors = [ember.withAlphaComponent(0.12), ember.withAlphaComponent(0.12), ember, hot, ember.withAlphaComponent(0.12)].map(\.cgColor)
        light.locations = [0, 0.5, 0.82, 0.94, 1]
        layer.addSublayer(light)
        outline.fillColor = nil
        outline.strokeColor = UIColor.black.cgColor
        outline.lineWidth = 1.5
        layer.mask = outline
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let side = hypot(bounds.width, bounds.height)
        light.bounds = CGRect(x: 0, y: 0, width: side, height: side)
        light.position = CGPoint(x: bounds.midX, y: bounds.midY)
        outline.frame = bounds
        outline.path = UIBezierPath(roundedRect: bounds.insetBy(dx: 0.75, dy: 0.75), cornerRadius: radius).cgPath
        CATransaction.commit()
    }

    override func addLoops() {
        let a = CABasicAnimation(keyPath: "transform.rotation.z")
        a.fromValue = 0
        a.toValue = 2 * Double.pi
        a.duration = 5
        loop(a, on: light)
    }

    override func removeLoops() { light.removeAllAnimations() }
}

/// Animations that go on for ever, and again after the system dropped them off screen or in the background.
class LoopingView: UIView {
    var loops = false { didSet { if loops != oldValue { restart() } } }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
        for name in [UIApplication.willEnterForegroundNotification, .NSProcessInfoPowerStateDidChange] {
            NotificationCenter.default.addObserver(self, selector: #selector(changed), name: name, object: nil)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    private var laidOut = CGSize.zero

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != laidOut else { return }
        laidOut = bounds.size
        restart()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        restart()
    }

    /// The change of the power state is told on any thread.
    @objc nonisolated private func changed() { Task { @MainActor in self.restart() } }

    private func restart() {
        removeLoops()
        guard loops, window != nil, bounds.width > 0, !ProcessInfo.processInfo.isLowPowerModeEnabled else { return }
        addLoops()
    }

    func addLoops() {}
    func removeLoops() {}

    /// Slow light needs no 120 frames a second.
    func loop(_ a: CABasicAnimation, on l: CALayer) {
        a.repeatCount = .infinity
        a.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 30, preferred: 30)
        l.add(a, forKey: a.keyPath)
    }
}

/// The ground of what waits for you, in the list and over the composer: lit in amber from the corner its icon is in.
struct WaitingCard: View {
    let radius: CGFloat
    let fill: Color

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous), amber = EmberState.amber
        shape.fill(fill)
            .overlay { shape.fill(LinearGradient(colors: [amber.opacity(0.15), amber.opacity(0.01)], startPoint: .topLeading, endPoint: .bottomTrailing)) }
            .overlay {
                shape.strokeBorder(LinearGradient(colors: [amber.opacity(0.6), .white.opacity(0.07), .white.opacity(0.05)],
                                                  startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: Metrics.hairline)
            }
    }
}

/// What the list comes down to, in two lines: what needs you, and what goes on without you.
struct HomeHeadline: View {
    let counts: ThreadSections.Counts
    /// One line, over the groups of a project.
    var isShort = false

    static func words(_ c: ThreadSections.Counts) -> (String, String) {
        let work = c.working == 0 ? "Nothing at work" : "\(c.working) at work"
        if c.input > 0 { return (c.input == 1 ? "1 needs you" : "\(c.input) need you", work) }
        return c.working > 0 ? (work, "Nothing needs you") : ("All quiet", "Nothing needs you")
    }

    var body: some View {
        let (first, second) = Self.words(counts)
        let lines = isShort ? AnyLayout(HStackLayout(spacing: CCXSpace.s12)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        lines {
            Text(first).foregroundStyle(Color.ccxTextPrimary)
            Text(second).foregroundStyle(Color.ccxTextTertiary)
        }
        .font(isShort ? .system(.title3, weight: .bold).width(.expanded) : .display)
        .contentTransition(.numericText())
        .lineLimit(1)
        .minimumScaleFactor(0.6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("home.headline")
    }
}

extension Font {
    /// The app's voice, for the one thing a screen says.
    static let display = Font.system(.largeTitle, weight: .bold).width(.expanded)
}
