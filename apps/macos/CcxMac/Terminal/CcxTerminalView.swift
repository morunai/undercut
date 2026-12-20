import AppKit
import SwiftTerm

/// SwiftTerm's AppKit view with the ccx look and the input behaviour a tmux-backed terminal needs:
///
/// - IME: SwiftTerm's NSTextInputClient keeps marked text in an overlay at the caret and sends only committed text, so
///   Vietnamese Telex/VNI, Pinyin, Kana… compose in place. Input-source hotkeys are system shortcuts and never reach
///   the view.
/// - Wheel / trackpad: precise deltas accumulate per cell; while tmux has mouse mode on (daemon sets `mouse on`) they
///   become wheel reports, so the trackpad scrolls tmux history. `wheelLinesPerReport` compensates tmux's 5 lines per
///   report so a swipe moves the text about as far as the finger.
/// - Selection: Shift-drag selects locally even while tmux owns the mouse; a tmux selection is copied through OSC 52.
final class CcxTerminalView: TerminalView {
    /// Lines tmux scrolls per wheel report (copy-mode `WheelUpPane` default is 5).
    static let tmuxLinesPerWheelReport: CGFloat = 5
    /// How many lines of finger travel make one wheel report while tmux owns the mouse.
    var wheelLinesPerReport: CGFloat = 2.5

    private(set) var appliedTheme: TerminalTheme?

    // MARK: Find highlights (⌘F marks its matches in the grid, not only in the results list)

    private let findOverlay = FindHighlightView()
    /// The find bar's query while it is open with text; nil hides the highlights.
    var findQuery: GridQuery? {
        didSet { if findQuery != oldValue { refreshFindHighlights() } }
    }
    /// Screen row (0 = top) of the find bar's current match: its hits are drawn stronger.
    var findCurrentRow: Int? {
        get { findOverlay.currentRow }
        set { findOverlay.currentRow = newValue }
    }
    /// Visible matches as last computed (tests, diagnostics).
    var findHits: [GridHit] { findOverlay.hits }

    /// Search the visible grid again (after output, a resize or a query change). Cheap: the screen only.
    func refreshFindHighlights() {
        guard let findQuery else {
            findOverlay.hits = []
            findOverlay.isHidden = true
            return
        }
        if findOverlay.superview !== self {
            findOverlay.frame = bounds
            findOverlay.autoresizingMask = [.width, .height]
            addSubview(findOverlay)
        }
        findOverlay.isHidden = false
        findOverlay.cellSize = cellSize
        findOverlay.hits = GridSearch.hits(in: getTerminal(), query: findQuery)
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        scrollerStyle = .overlay
        customBlockGlyphs = true
        antiAliasCustomBlockGlyphs = true
        bellStyle = .none
        linkReporting = .implicit
        caretViewTracksFocus = true
        // macOS font smoothing (stem darkening) as in Terminal.app; without it SF Mono Regular draws ~25% less ink
        // on screen and reads thin. SwiftTerm's default, pinned here; bold uses SF Mono's real Bold face.
        fontSmoothing = true
        // Colours 16–255 are the standard xterm cube and grey ramp (what Claude Code and every TUI assume), not
        // SwiftTerm's default of re-deriving them from the theme in LAB space (38;5;173 would not be #d7875f).
        getTerminal().ansi256PaletteStrategy = .xterm
        // A lone regional indicator is one column, as for tmux (wcwidth): tmux prints 🇻, backspaces one column and
        // rewrites the cell as 🇻🇳. With SwiftTerm's default (two columns) the cursor landed inside the first glyph and
        // the flag fragmented until the next redraw. A pair still takes two columns.
        getTerminal().options.regionalIndicatorWidth = .narrow
        registerForDraggedTypes(TerminalDrop.types)
    }

    // MARK: Drag and drop (as in Terminal.app: a file types its quoted path, a link its URL, text itself)

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { dropOperation(sender) }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation { dropOperation(sender) }

    private func dropOperation(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard InputCapture.shared.allowsInput(to: self),
              sender.draggingPasteboard.availableType(from: TerminalDrop.types) != nil else { return [] }
        return .copy
    }

    /// Another Mac's terminal: local files are sent there first; this returns their paths there (nil: failed, said).
    var uploader: (@MainActor ([URL]) async -> [String]?)?

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard InputCapture.shared.allowsInput(to: self) else { return false }
        let pasteboard = sender.draggingPasteboard
        let files = TerminalDrop.files(from: pasteboard)
        if !files.isEmpty, uploader != nil {
            dropFiles(files)
            return true
        }
        if let text = TerminalDrop.text(forFiles: files) {
            typeDropped(paths: text)
            return true
        }
        if let promises = pasteboard.readObjects(forClasses: [NSFilePromiseReceiver.self]) as? [NSFilePromiseReceiver],
           !promises.isEmpty {
            receive(promises)
            return true
        }
        guard let text = TerminalDrop.text(from: pasteboard) else { return false }
        focusForDrop()
        pasteText(text)
        return true
    }

    /// Paths go in as one paste (Claude Code sees exactly the paths and attaches images), then a typed space, so the
    /// next word does not join the last path.
    private func typeDropped(paths: String) {
        focusForDrop()
        pasteText(paths)
        send(txt: " ")
    }

    /// Files to type as paths: here, theirs; on another Mac, the paths of their copies there.
    private func dropFiles(_ urls: [URL]) {
        guard let uploader else {
            if let text = TerminalDrop.text(forFiles: urls) { typeDropped(paths: text) }
            return
        }
        focusForDrop()
        Task { @MainActor [weak self] in
            guard let paths = await uploader(urls), !paths.isEmpty else { return }
            self?.typeDropped(paths: paths.map(TerminalDrop.shellQuoted).joined(separator: " "))
        }
    }

    /// On another Mac, ⌘V or ⌃V with copied files or an image (a screenshot) sends them there and types their paths:
    /// Claude Code over there would read that Mac's clipboard, not this one's. Text is pasted as usual.
    func pasteUploadsIfRemote(_ pasteboard: NSPasteboard = .general) -> Bool {
        guard uploader != nil else { return false }
        let files = TerminalDrop.files(from: pasteboard)
        if !files.isEmpty {
            dropFiles(files)
            return true
        }
        guard pasteboard.string(forType: .string) == nil, let png = TerminalDrop.pastedImagePNG(pasteboard),
              let file = try? TerminalDrop.writePasted(png) else { return false }
        dropFiles([file])
        return true
    }

    /// The drop lands where the pointer is: that terminal takes the keyboard, as a click would.
    private func focusForDrop() {
        if window?.firstResponder !== self { window?.makeFirstResponder(self) }
    }

    /// Promised files are written to a fresh temporary folder, then their paths are typed in drag order.
    private func receive(_ promises: [NSFilePromiseReceiver]) {
        guard let destination = try? TerminalDrop.promiseDestination() else { return }
        let drop = PromisedDrop(expected: promises.reduce(0) { $0 + max($1.fileTypes.count, 1) }) { [weak self] urls in
            self?.dropFiles(urls)
        }
        for (index, promise) in promises.enumerated() {
            promise.receivePromisedFiles(atDestination: destination, options: [:], operationQueue: Self.promiseQueue) { url, error in
                let file: URL? = error == nil ? url : nil
                Task { @MainActor in drop.deliver(index, file) }
            }
        }
    }

    private static let promiseQueue: OperationQueue = {
        let q = OperationQueue()
        q.qualityOfService = .userInitiated
        q.name = "dev.ccx.mac.terminal-drop"
        return q
    }()

    /// Text as a paste: bracketed when the program asked for it (DECSET 2004, which tmux passes on), so a dropped
    /// multi-line text never runs line by line and Claude Code takes it as one paste.
    func pasteText(_ text: String) {
        let bracketed = getTerminal().bracketedPasteMode
        if bracketed { send(txt: "\u{1b}[200~") }
        send(txt: text)
        if bracketed { send(txt: "\u{1b}[201~") }
    }

    /// tmux owns the history (the attached view is an alternate screen), so SwiftTerm's own scroller would only
    /// show an empty track.
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        hideScroller()
        if findQuery != nil { refreshFindHighlights() }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        hideScroller()
    }

    /// Leaving the window while it has the keyboard (another tab selected, a split or drawer closed): AppKit makes the
    /// window first responder without `resignFirstResponder`, so the program (tmux) would never hear a focus-out. The
    /// `becomeFirstResponder` on return then sends a focus-in tmux takes for a key typed in copy mode, which leaves
    /// the scrolled-back view (daemon tmux/server.ts COPY_MODE_ANY: a focus-in only keeps it after a focus-out).
    /// Report the focus loss here, as a resign would.
    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if let window, newWindow !== window, window.firstResponder === self { reportFocusLost() }
        super.viewWillMove(toWindow: newWindow)
    }

    /// What `resignFirstResponder` does for focus: the caret shows unfocused and a focus-out goes to the program
    /// (only while it asked for focus reports, DECSET 1004).
    func reportFocusLost() {
        hasFocus = false
        getTerminal().setTerminalFocus(false)
    }

    private func hideScroller() {
        for case let scroller as NSScroller in subviews where !scroller.isHidden { scroller.isHidden = true }
    }

    @MainActor
    func apply(_ settings: TerminalSettings) {
        let theme = settings.theme
        let newFont = settings.font
        if font.fontName != newFont.fontName || font.pointSize != newFont.pointSize {
            font = newFont
        }
        if abs(lineSpacing - CGFloat(settings.lineSpacing)) > 0.001 {
            lineSpacing = CGFloat(settings.lineSpacing)
        }
        optionAsMetaKey = settings.optionAsMeta
        getTerminal().setCursorStyle(settings.cursorShape.swiftTermStyle(blink: settings.cursorBlink))
        if appliedTheme != theme || useBrightColors != settings.boldIsBright {
            appliedTheme = theme
            // Bold + colour 0–7 → bright variant only when asked; otherwise bold keeps its colour and gets the bold
            // face (Terminal.app's default). installColors also drops SwiftTerm's per-attribute cache, so a toggle
            // repaints text that is already on screen.
            useBrightColors = settings.boldIsBright
            installColors(theme.ansi.map { SwiftTerm.Color(hex: $0) })
            nativeBackgroundColor = NSColor(hex: theme.background)
            nativeForegroundColor = NSColor(hex: theme.foreground)
            caretColor = NSColor(hex: theme.cursor)
            caretTextColor = NSColor(hex: theme.background)
            selectedTextBackgroundColor = NSColor(hex: theme.selection, alpha: theme.selectionAlpha)
        }
        // Translucent: the host's tint over the blur is the background, padding included, so the terminal's own
        // default background is clear (two translucent layers would darken the cells). After the theme: a new
        // background colour comes opaque. Text, the caret and coloured cells stay opaque.
        let opacity: CGFloat = settings.isTranslucent ? 0 : 1
        if abs(backgroundOpacity - opacity) > 0.001 { backgroundOpacity = opacity }
        // Wheel reports while tmux owns the mouse; plain scrollback otherwise (scrollSensitivity scales both).
        updateScrollSensitivity()
        needsDisplay = true
        if findQuery != nil { refreshFindHighlights() }
    }

    private func updateScrollSensitivity() {
        if getTerminal().mouseMode != .off {
            scrollSensitivity = 1 / max(wheelLinesPerReport, 0.1)
        } else {
            scrollSensitivity = 1
        }
    }

    override func scrollWheel(with event: NSEvent) {
        updateScrollSensitivity()
        super.scrollWheel(with: event)
    }

    /// A plain click (not ⌘, which may open a link): the terminal comes to the front over a Markdown card.
    var onClick: (() -> Void)?

    // Keep keyboard focus on the terminal when it is clicked inside a SwiftUI hierarchy.
    override func mouseDown(with event: NSEvent) {
        if !event.modifierFlags.contains(.command) { onClick?() }
        if window?.firstResponder !== self, InputCapture.shared.allowsInput(to: self) { window?.makeFirstResponder(self) }
        super.mouseDown(with: event)
    }

    // MARK: Input gate (InputCapture): while an overlay owns the keyboard nothing typed reaches the PTY.

    /// Refused while captured, so focusing a terminal cannot take the keyboard from the overlay's field.
    override var acceptsFirstResponder: Bool { InputCapture.shared.allowsInput(to: self) }

    override func becomeFirstResponder() -> Bool {
        guard InputCapture.shared.allowsInput(to: self) else {
            // AppKit then makes the window first responder: give the keyboard back to the overlay's field.
            DispatchQueue.main.async { InputCapture.shared.topField?.takeFocus() }
            return false
        }
        return super.becomeFirstResponder()
    }

    override func keyDown(with event: NSEvent) {
        if InputCapture.shared.intercept(event, from: self) { return }
        // ⌃V is Claude Code's "paste image": on another Mac it would read that Mac's clipboard.
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .control,
           event.charactersIgnoringModifiers == "v", pasteUploadsIfRemote() { return }
        super.keyDown(with: event)
    }

    override func keyUp(with event: NSEvent) {
        guard InputCapture.shared.allowsInput(to: self) else { return }
        super.keyUp(with: event)
    }

    override func flagsChanged(with event: NSEvent) {
        guard InputCapture.shared.allowsInput(to: self) else { return }
        super.flagsChanged(with: event)
    }

    override func insertText(_ string: Any, replacementRange: NSRange) {
        let text = (string as? NSAttributedString)?.string ?? (string as? String) ?? ""
        if InputCapture.shared.interceptText(text, from: self) { return }
        super.insertText(string, replacementRange: replacementRange)
    }

    override func paste(_ sender: Any) {
        if InputCapture.shared.isCaptured(in: window) {
            _ = InputCapture.shared.interceptText(NSPasteboard.general.string(forType: .string) ?? "", from: self)
            return
        }
        if pasteUploadsIfRemote() { return }
        super.paste(sender)
    }
}
