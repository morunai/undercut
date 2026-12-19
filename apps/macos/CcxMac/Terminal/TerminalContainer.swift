import AppKit
import SwiftUI

/// Hosts a session's terminal view inside SwiftUI with padding on the theme background. The terminal view itself is
/// owned by the session (not by SwiftUI), so switching tabs re-parents an existing view instead of rebuilding it.
struct TerminalContainer: NSViewRepresentable {
    let session: TerminalSession
    var padding: CGFloat
    var background: NSColor
    var focusOnAppear: Bool = true
    /// The wheel / trackpad scrolled the terminal (tmux copy mode: the position indicator refreshes).
    var onScroll: () -> Void = {}
    /// A plain drag (no Shift) in the terminal: tmux selects; the hint explains it once.
    var onDrag: () -> Void = {}

    func makeNSView(context: Context) -> TerminalHostView {
        let host = TerminalHostView()
        host.install(session: session, padding: padding, background: background, focus: focusOnAppear)
        host.onScroll = onScroll
        host.onDrag = onDrag
        return host
    }

    func updateNSView(_ host: TerminalHostView, context: Context) {
        host.install(session: session, padding: padding, background: background, focus: false)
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
    func install(session: TerminalSession, padding: CGFloat, background: NSColor, focus: Bool) {
        setBlur(background.alphaComponent < 0.995)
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
    private var blur: NSVisualEffectView?
    /// The theme colour at the chosen opacity, over the blur and under the terminal.
    private var tint: NSView?

    private func setBlur(_ on: Bool) {
        if on, blur == nil {
            let view = NSVisualEffectView()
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
