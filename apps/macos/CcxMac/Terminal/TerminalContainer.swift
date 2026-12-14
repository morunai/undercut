import AppKit
import SwiftUI

/// Hosts a session's terminal view inside SwiftUI with padding on the theme background. The terminal view itself is
/// owned by the session (not by SwiftUI), so switching tabs re-parents an existing view instead of rebuilding it.
struct TerminalContainer: NSViewRepresentable {
    let session: TerminalSession
    var padding: CGFloat
    var background: NSColor
    var focusOnAppear: Bool = true

    func makeNSView(context: Context) -> TerminalHostView {
        let host = TerminalHostView()
        host.install(session: session, padding: padding, background: background, focus: focusOnAppear)
        return host
    }

    func updateNSView(_ host: TerminalHostView, context: Context) {
        host.install(session: session, padding: padding, background: background, focus: false)
    }

    static func dismantleNSView(_ host: TerminalHostView, coordinator: ()) {
        host.detach()
    }
}

final class TerminalHostView: NSView {
    private weak var session: TerminalSession?
    private var padding: CGFloat = 12

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override var isFlipped: Bool { true }

    @MainActor
    func install(session: TerminalSession, padding: CGFloat, background: NSColor, focus: Bool) {
        layer?.backgroundColor = background.cgColor
        let changed = self.session !== session || self.padding != padding
        self.padding = padding
        if self.session !== session {
            self.session?.view.removeFromSuperview()
            self.session = session
            session.view.removeFromSuperview()
            addSubview(session.view)
        }
        if changed { needsLayout = true }
        if focus {
            DispatchQueue.main.async { [weak self] in
                guard let self, let window = self.window, let view = self.session?.view else { return }
                window.makeFirstResponder(view)
            }
        }
    }

    @MainActor
    func detach() {
        session?.view.removeFromSuperview()
    }

    override func layout() {
        super.layout()
        guard let session else { return }
        let r = bounds.insetBy(dx: padding, dy: max(6, padding * 0.6))
        // Keep whole cells: SwiftTerm computes cols/rows from the frame.
        if session.view.frame != r { session.view.frame = r }
        if r.width > 40, r.height > 20 {
            MainActor.assumeIsolated { session.viewDidLayout() }
        }
    }

    override func mouseDown(with event: NSEvent) {
        if let view = session?.view { window?.makeFirstResponder(view) }
    }
}
