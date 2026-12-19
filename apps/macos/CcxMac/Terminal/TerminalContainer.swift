import AppKit
import SwiftUI

/// Hosts a session's terminal view inside SwiftUI with padding on the theme background. The terminal view itself is
/// owned by the session (not by SwiftUI), so switching tabs re-parents an existing view instead of rebuilding it.
struct TerminalContainer: NSViewRepresentable {
    let session: TerminalSession
    var padding: CGFloat
    var background: NSColor
    /// Blur radius behind a translucent background.
    var blur: CGFloat = TerminalSettings.defaultBlur
    var focusOnAppear: Bool = true
    /// The wheel / trackpad scrolled the terminal (tmux copy mode: the position indicator refreshes).
    var onScroll: () -> Void = {}
    /// A plain drag (no Shift) in the terminal: tmux selects; the hint explains it once.
    var onDrag: () -> Void = {}

    func makeNSView(context: Context) -> TerminalHostView {
        let host = TerminalHostView()
        host.install(session: session, padding: padding, background: background, blur: blur, focus: focusOnAppear)
        host.onScroll = onScroll
        host.onDrag = onDrag
        return host
    }

    func updateNSView(_ host: TerminalHostView, context: Context) {
        host.install(session: session, padding: padding, background: background, blur: blur, focus: false)
        host.onScroll = onScroll
        host.onDrag = onDrag
    }

    static func dismantleNSView(_ host: TerminalHostView, coordinator: ()) {
        host.detach()
    }
}

final class TerminalHostView: NSView {
    private weak var session: TerminalSession?
    private var padding: CGFloat = 8
    var onScroll: () -> Void = {}
    var onDrag: () -> Void = {}
    nonisolated(unsafe) private var monitor: Any?
    private var dragReported = false

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        guard window != nil else { return }
        // Observe (never consume) wheel and drag events aimed at this terminal.
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .leftMouseDragged, .leftMouseUp, .keyDown]) { [weak self] event in
            guard let self, event.window === self.window, let view = self.session?.view else { return event }
            if event.type == .keyDown {
                if self.window?.firstResponder === view { MainActor.assumeIsolated { self.session?.noteUserTyped() } }
                return event
            }
            let p = view.convert(event.locationInWindow, from: nil)
            guard view.bounds.contains(p) else { return event }
            switch event.type {
            case .scrollWheel:
                if event.scrollingDeltaY != 0 { self.onScroll() }
            case .leftMouseDragged:
                if !self.dragReported, !event.modifierFlags.contains(.shift) {
                    self.dragReported = true
                    self.onDrag()
                }
            case .leftMouseUp:
                self.dragReported = false
            default: break
            }
            return event
        }
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var isFlipped: Bool { true }

    @MainActor
    func install(session: TerminalSession, padding: CGFloat, background: NSColor, blur radius: CGFloat, focus: Bool) {
        setBlur(background.alphaComponent < 0.995)
        blur?.radius = radius
        layer?.backgroundColor = blur == nil ? background.cgColor : NSColor.clear.cgColor
        tint?.layer?.backgroundColor = background.cgColor
        let changed = self.session !== session || self.padding != padding
        self.padding = padding
        if self.session !== session {
            if let old = self.session?.view, old.superview === self { old.removeFromSuperview() }
            self.session = session
            session.view.removeFromSuperview()
            addSubview(session.view)
        }
        if changed { needsLayout = true }
        if focus {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.window != nil, let session = self.session else { return }
                MainActor.assumeIsolated { session.focus() }
            }
        }
    }

    /// Under a translucent background: the desktop behind the window, blurred (the window itself stays opaque; a
    /// behind-window material shows what is under it). It stays blurred in an inactive window, as Terminal's does.
    private var blur: TerminalBlurView?
    /// The theme colour at the chosen opacity, over the blur and under the terminal.
    private var tint: NSView?

    private func setBlur(_ on: Bool) {
        if on, blur == nil {
            let view = TerminalBlurView()
            view.material = .underWindowBackground
            view.blendingMode = .behindWindow
            view.state = .active
            view.appearance = NSAppearance(named: .darkAqua)
            let tint = NSView()
            tint.wantsLayer = true
            for v in [view, tint] as [NSView] {
                v.autoresizingMask = [.width, .height]
                v.frame = bounds
            }
            addSubview(view, positioned: .below, relativeTo: nil)
            addSubview(tint, positioned: .above, relativeTo: view)
            blur = view
            self.tint = tint
        } else if !on, let view = blur {
            view.removeFromSuperview()
            tint?.removeFromSuperview()
            blur = nil
            tint = nil
        }
    }

    @MainActor
    func detach() {
        // Only if it is still ours: a new host (split, tab switch) may already have taken the view.
        if let view = session?.view, view.superview === self { view.removeFromSuperview() }
    }

    override func layout() {
        super.layout()
        guard let session else { return }
        let r = bounds.insetBy(dx: padding, dy: max(4, padding * 0.6))
        // Keep whole cells: SwiftTerm computes cols/rows from the frame.
        if session.view.frame != r { session.view.frame = r }
        if r.width > 40, r.height > 20 {
            MainActor.assumeIsolated { session.viewDidLayout() }
        }
    }

    override func mouseDown(with event: NSEvent) {
        if let session { MainActor.assumeIsolated { session.focus() } }
    }
}

/// A behind-window blur whose radius can be set, and without the material's own colour (the host's tint is the
/// background). macOS has no public radius: this sets the radius of the material's backdrop layer, which AppKit
/// builds lazily and may rebuild, so it is applied again on layout. Should the layer not be found (a future macOS),
/// the material's own blur stays: still a blur, only not adjustable.
final class TerminalBlurView: NSVisualEffectView {
    var radius: CGFloat = TerminalSettings.defaultBlur {
        didSet { if radius != oldValue { applyRadius() } }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        // The backdrop layer appears on the first display after joining a window.
        DispatchQueue.main.async { [weak self] in self?.applyRadius() }
    }

    override func layout() {
        super.layout()
        applyRadius()
    }

    private func applyRadius() {
        guard let root = layer else { return }
        Self.walk(root) { layer in
            if NSStringFromClass(type(of: layer)).contains("Backdrop") {
                if (layer.value(forKeyPath: "filters.gaussianBlur.inputRadius") as? CGFloat) != radius {
                    layer.setValue(radius, forKeyPath: "filters.gaussianBlur.inputRadius")
                }
                // The backdrop samples the desktop at 1/8 resolution, hidden by a wide blur; a small radius would
                // show it as 8-pixel blocks. Sample finer as the blur narrows (full resolution when sharp).
                let scale = Self.sampleScale(radius)
                if (layer.value(forKey: "scale") as? CGFloat) != scale { layer.setValue(scale, forKey: "scale") }
            } else if ["fill", "tone", "desktop tint"].contains(layer.name ?? "") {
                layer.opacity = 0
            }
        }
    }

    /// Sampling scale of the backdrop for a blur radius: about two samples per radius point, between the system's
    /// 1/8 and full resolution.
    static func sampleScale(_ radius: CGFloat) -> CGFloat {
        radius <= 0 ? 1 : min(1, max(0.125, 2 / radius))
    }

    private static func walk(_ layer: CALayer, _ body: (CALayer) -> Void) {
        body(layer)
        for sub in layer.sublayers ?? [] { walk(sub, body) }
    }
}
