import AppKit

/// The app-wide "keyboard is captured" state (QA P0: text typed into ⌘K / ⌘F reached the shell).
///
/// While any overlay that takes text is up (the palette, the find bar, an inline rename field, a sheet), no terminal
/// view accepts typed input: `CcxTerminalView` asks `allowsInput` in its key / text / paste paths and hands every
/// keystroke that still reaches it to the overlay's field (`intercept`) instead of the PTY, and it refuses to become
/// first responder. When the last capture ends the keyboard goes back to the right terminal (`release`).
///
/// Captures come from two places:
/// - fields (`CaptureTextField`) register while they are in a window: the top one owns typing;
/// - model state that has no field in this window (a sheet, the palette before its field exists): `modelCaptured`.
@MainActor
final class InputCapture {
    static let shared = InputCapture()

    /// A field that owns typing while it is in a window (the last one registered is on top).
    private final class Owner {
        let id: String
        weak var field: CaptureTextField?
        init(id: String, field: CaptureTextField) { self.id = id; self.field = field }
    }

    private var owners: [Owner] = []
    /// Model-level captures (AppModel: a sheet is open, the palette is open). Call `refresh()` when they change.
    var modelCaptured: @MainActor () -> Bool = { false }
    /// The window `modelCaptured` belongs to (this Mac's main window): its sheet blocks only that window's terminals.
    var modelWindow: @MainActor () -> NSWindow? = { nil }
    /// Gives the keyboard back when the last capture ends. `previous` is the terminal that had it when the capture
    /// began, `requested` the last terminal something asked to focus meanwhile (a tab opened from the palette).
    var onRelease: (@MainActor (_ previous: NSView?, _ requested: NSView?) -> Void)?

    /// More windows' models (another Mac's window): their captures count too, and each hears the release.
    private final class Extra {
        weak var owner: AnyObject?
        let window: @MainActor () -> NSWindow?
        let captured: @MainActor () -> Bool
        let release: @MainActor (_ previous: NSView?, _ requested: NSView?) -> Void
        init(owner: AnyObject, window: @escaping @MainActor () -> NSWindow?, captured: @escaping @MainActor () -> Bool,
             release: @escaping @MainActor (NSView?, NSView?) -> Void) {
            self.owner = owner
            self.window = window
            self.captured = captured
            self.release = release
        }
    }
    private var extras: [Extra] = []

    /// Register another model's capture (kept while `owner` lives).
    func register(_ owner: AnyObject, window: @escaping @MainActor () -> NSWindow? = { nil },
                  captured: @escaping @MainActor () -> Bool,
                  release: @escaping @MainActor (_ previous: NSView?, _ requested: NSView?) -> Void) {
        extras.removeAll { $0.owner == nil || $0.owner === owner }
        extras.append(Extra(owner: owner, window: window, captured: captured, release: release))
    }

    /// Captured for the terminals of `window`: a field in that window, or a sheet / palette of that window's model
    /// (another window's overlay leaves them alone). nil: any capture anywhere (a view not in a window yet).
    /// `view`: the terminal asking; a field scoped to another terminal (its find bar) does not count for it.
    func isCaptured(in window: NSWindow?, for view: NSView? = nil) -> Bool {
        guard let window else { return isCaptured }
        if disabled { return false }
        owners.removeAll { $0.field?.window == nil }
        extras.removeAll { $0.owner == nil }
        func mine(_ w: NSWindow?) -> Bool { w != nil && (w === window || window.sheetParent === w) }
        // A model whose window is not known yet (or closed) cannot block another window's terminals.
        let local = modelWindow()
        return owners.contains { mine($0.field?.window) && reaches($0, view) }
            || ((local == nil ? extras.isEmpty : mine(local)) && modelCaptured())
            || extras.contains { mine($0.window()) && $0.captured() }
    }

    /// The field that owns typing for `window` (its own, else nil), as seen from the terminal `view`.
    func topField(in window: NSWindow?, for view: NSView? = nil) -> CaptureTextField? {
        guard let window else { return topField }
        owners.removeAll { $0.field?.window == nil }
        return owners.last {
            ($0.field?.window === window || $0.field?.window?.sheetParent === window) && reaches($0, view)
        }?.field
    }

    /// A field scoped to one terminal takes the keyboard from that one only (unknown terminal: from all, to be safe).
    private func reaches(_ owner: Owner, _ view: NSView?) -> Bool {
        guard let view, let scope = owner.field?.scope, let target = scope() else { return true }
        return target === view
    }

    private(set) var wasCaptured = false
    private weak var previousResponder: NSView?
    private weak var requestedFocus: NSView?
    /// Keystrokes that reached a terminal before the capturing field existed (⌘K then typing at once).
    private var pending: [NSEvent] = []
    /// Keystrokes kept from reaching a terminal (diagnostics, tests).
    private(set) var blockedCount = 0

    init() {}

    #if DEBUG
    /// Debug builds only: `CCX_DISABLE_INPUT_GATE=1` turns the gate off, to check that the UI test still catches the
    /// leak without it.
    private let disabled = ProcessInfo.processInfo.environment["CCX_DISABLE_INPUT_GATE"] == "1"
    #else
    private let disabled = false
    #endif

    /// True while typing must not reach any terminal.
    var isCaptured: Bool {
        if disabled { return false }
        owners.removeAll { $0.field?.window == nil }
        extras.removeAll { $0.owner == nil }
        return !owners.isEmpty || modelCaptured() || extras.contains { $0.captured() }
    }

    /// The field that owns typing now (nil: captured by a sheet / an overlay whose field is not there yet).
    var topField: CaptureTextField? {
        owners.removeAll { $0.field?.window == nil }
        return owners.last?.field
    }

    /// Whether a terminal view may take typed input (or first responder).
    func allowsInput(to view: NSView) -> Bool { !isCaptured(in: view.window, for: view) }

    // MARK: Registration

    func begin(_ id: String, field: CaptureTextField) {
        owners.removeAll { $0.field === field || $0.field == nil }
        noteCaptureStarting(window: field.window)
        owners.append(Owner(id: id, field: field))
        refresh()
    }

    func end(field: CaptureTextField) {
        let before = owners.count
        owners.removeAll { $0.field === field || $0.field == nil }
        if owners.count != before { refresh() }
    }

    /// Model state changed (sheet, palette): start or end a capture.
    func refresh() {
        let now = isCaptured
        if now && !wasCaptured {
            noteCaptureStarting(window: NSApp?.keyWindow ?? NSApp?.mainWindow)
        }
        if !now && wasCaptured {
            wasCaptured = false
            pending.removeAll()
            let previous = previousResponder, requested = requestedFocus
            previousResponder = nil
            requestedFocus = nil
            onRelease?(previous, requested)
            for extra in extras where extra.owner != nil { extra.release(previous, requested) }
            return
        }
        wasCaptured = now
    }

    private func noteCaptureStarting(window: NSWindow?) {
        guard !wasCaptured else { return }
        wasCaptured = true
        if let terminal = window?.firstResponder as? NSView, terminal is CcxTerminalView {
            previousResponder = terminal
            // Leave the terminal at once: a field that cannot take focus yet must not leave it typing into the PTY.
            window?.makeFirstResponder(nil)
        }
    }

    /// Something asked a terminal to take the keyboard while captured: do it when the capture ends.
    func deferFocus(_ view: NSView) {
        requestedFocus = view
    }

    // MARK: Routing

    /// A key event reached a terminal view. Returns true when it was taken away from the terminal: handed to the
    /// capturing field (focused first), or held until that field exists.
    func intercept(_ event: NSEvent, from view: NSView) -> Bool {
        guard isCaptured(in: view.window, for: view) else { return false }
        blockedCount += 1
        if let field = topField(in: view.window, for: view), field.takeFocus(), let responder = field.window?.firstResponder, responder !== view {
            responder.keyDown(with: event)
        } else if event.type == .keyDown {
            pending.append(event)
            if pending.count > 64 { pending.removeFirst(pending.count - 64) }
        }
        return true
    }

    /// Typed text (IME commit, services) or a paste reached a terminal while captured: drop it from the terminal and
    /// give it to the field when there is one.
    func interceptText(_ text: String, from view: NSView) -> Bool {
        guard isCaptured(in: view.window, for: view) else { return false }
        blockedCount += 1
        if let field = topField(in: view.window, for: view), field.takeFocus(), let editor = field.currentEditor() as? NSTextView {
            editor.insertText(text, replacementRange: editor.selectedRange())
        }
        return true
    }

    /// A capturing field just took focus: replay the keystrokes that arrived before it existed (at most 2 s old).
    func fieldFocused(_ field: CaptureTextField) {
        guard field === topField, !pending.isEmpty, let responder = field.window?.firstResponder else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let events = pending.filter { now - $0.timestamp < 2 }
        pending.removeAll()
        for e in events { responder.keyDown(with: e) }
    }

    /// Tests: forget everything.
    func reset() {
        owners.removeAll()
        pending.removeAll()
        previousResponder = nil
        requestedFocus = nil
        wasCaptured = false
        blockedCount = 0
        modelCaptured = { false }
        modelWindow = { nil }
        onRelease = nil
        extras.removeAll()
    }
}
