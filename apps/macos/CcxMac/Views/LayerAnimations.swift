import AppKit
import SwiftUI

// The animations that run as long as Claude works. SwiftUI computes each of their frames in the app (three breathing dots: 4.5 %
// of a core, as much for a spinner's 8 frames a second); as Core Animation loops the window server draws them and the app
// does nothing. A smooth loop says how often it needs a frame: at the display's own rate (120 Hz) a single 7-point ring kept the
// window server at half a core.

/// A view that only shows a looping layer: no clicks, not for VoiceOver.
class LoopingLayerView: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.masksToBounds = false
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { nil }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    /// Layers lose their animations when they leave a window.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { startLoop() }
    }

    func startLoop() {}
}

/// The ring that grows and fades around a working dot: 1 → 2.1 times its size and back, 1.3 s each way.
struct BreathingRing: NSViewRepresentable {
    var color: Color

    func makeNSView(context: Context) -> RingView { RingView() }
    func updateNSView(_ view: RingView, context: Context) { view.color = NSColor(color) }

    final class RingView: LoopingLayerView {
        private static let frameRate = CAFrameRateRange(minimum: 15, maximum: 30, preferred: 30)
        private let ring: CAShapeLayer = {
            let ring = CAShapeLayer()
            ring.fillColor = nil
            ring.lineWidth = 1.5
            ring.opacity = 0.8
            return ring
        }()
        var color = NSColor.clear {
            didSet { ring.strokeColor = color.withAlphaComponent(color.alphaComponent * 0.5).cgColor }
        }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            ring.frame = bounds
            ring.path = CGPath(ellipseIn: bounds, transform: nil)
            ring.contentsScale = window?.backingScaleFactor ?? 2
            CATransaction.commit()
        }

        override func startLoop() {
            if ring.superlayer == nil { layer?.addSublayer(ring) }
            func there(_ keyPath: String, _ from: Double, _ to: Double) -> CAKeyframeAnimation {
                let a = CAKeyframeAnimation(keyPath: keyPath)
                a.values = [from, to, from]
                a.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeOut)]
                a.preferredFrameRateRange = Self.frameRate
                return a
            }
            let breathe = CAAnimationGroup()
            breathe.animations = [there("transform.scale", 1, 2.1), there("opacity", 0.8, 0)]
            breathe.duration = 2.6
            breathe.repeatCount = .infinity
            breathe.isRemovedOnCompletion = false
            breathe.preferredFrameRateRange = Self.frameRate
            ring.add(breathe, forKey: "breathe")
        }
    }
}

/// Claude Code's working spinner ("·✢✳✶✻✽…", 8 a second) as text of `size` points.
struct SpinnerGlyph: View {
    var size: CGFloat

    var body: some View {
        Text(WorkingIndicator.doneGlyph).font(.system(size: size)).hidden()
            .frame(width: 10)
            .overlay { Frames(size: size) }
            .accessibilityHidden(true)
    }

    private struct Frames: NSViewRepresentable {
        var size: CGFloat
        func makeNSView(context: Context) -> FramesView { FramesView() }
        func updateNSView(_ view: FramesView, context: Context) { view.size = size }
    }

    final class FramesView: LoopingLayerView {
        var size: CGFloat = 0 {
            didSet { if size != oldValue, window != nil { startLoop() } }
        }

        override func viewDidChangeBackingProperties() {
            super.viewDidChangeBackingProperties()
            if window != nil { startLoop() }
        }

        override func startLoop() {
            guard size > 0, let layer else { return }
            let scale = window?.backingScaleFactor ?? 2
            let images = SpinnerGlyph.images(size: size, scale: scale)
            layer.contentsScale = scale
            layer.contentsGravity = .center
            layer.contents = images.first
            let cycle = CAKeyframeAnimation(keyPath: "contents")
            cycle.values = images
            cycle.calculationMode = .discrete
            cycle.duration = Double(images.count) / 8
            cycle.repeatCount = .infinity
            cycle.isRemovedOnCompletion = false
            layer.add(cycle, forKey: "cycle")
        }
    }

    private struct ImageKey: Hashable { var size, scale: CGFloat }
    @MainActor private static var rendered: [ImageKey: [CGImage]] = [:]

    /// The frames as SwiftUI's own text draws them, once per size and screen scale.
    @MainActor static func images(size: CGFloat, scale: CGFloat) -> [CGImage] {
        let key = ImageKey(size: size, scale: scale)
        if let images = rendered[key] { return images }
        let images = WorkingIndicator.spinnerFrames.compactMap { glyph -> CGImage? in
            // Placed in the line's box as in the line, with room at the sides: centred as a whole, every frame then sits on the
            // same pixels the text would (glyphs differ in width, and half a pixel blurs on a 1x screen).
            let renderer = ImageRenderer(content: Text(glyph).font(.system(size: size)).foregroundStyle(Color.ccxChatWorking)
                .fixedSize().frame(width: 10).padding(.horizontal, ceil(size / 2)))
            renderer.scale = scale
            return renderer.cgImage
        }
        rendered[key] = images
        return images
    }
}

/// What arrives in an open chat fades in, from under a sheet of the chat's colour. An animated opacity would run through all of
/// the chat for each frame; this one is Core Animation's. Whether it does is decided when it first appears.
struct FadeIn: ViewModifier {
    @State private var isOn: Bool

    init(isOn: Bool) { _isOn = State(initialValue: isOn) }

    func body(content: Content) -> some View {
        if isOn {
            content.overlay { Sheet().allowsHitTesting(false).accessibilityHidden(true) }
        } else {
            content
        }
    }

    private struct Sheet: NSViewRepresentable {
        func makeNSView(context: Context) -> SheetView { SheetView() }
        func updateNSView(_ view: SheetView, context: Context) {}
    }

    final class SheetView: NSView {
        init() {
            super.init(frame: .zero)
            wantsLayer = true
            layer?.backgroundColor = NSColor(Color.ccxSurfaceTerminal).cgColor
            layer?.opacity = 0
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil, !isHidden else { return }
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 1
            fade.toValue = 0
            fade.duration = 0.2
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            CATransaction.begin()
            CATransaction.setCompletionBlock { [weak self] in self?.isHidden = true }
            layer?.add(fade, forKey: "fade")
            CATransaction.commit()
        }
    }
}
