import AppKit
import SwiftTerm

/// SwiftTerm's AppKit view with the ccx look and the input behaviour a tmux-backed terminal needs:
///
/// - IME: SwiftTerm's NSTextInputClient keeps marked text in an overlay at the caret and sends only committed text, so
///   Vietnamese Telex/VNI, Pinyin, Kana… compose in place. Input-source hotkeys are system shortcuts and never reach
///   the view.
/// - Wheel / trackpad: precise deltas accumulate per cell; while tmux has mouse mode on (daemon sets `mouse on`) they
///   become wheel reports, so the trackpad scrolls tmux history as far as the finger (`wheelLinesPerReport`). A program that takes the mouse itself (Claude Code's
///   fullscreen view) scrolls one line per report and gets one per line.
/// - Selection: Shift-drag selects locally even while tmux owns the mouse; a tmux selection is copied through OSC 52.
///   Either stays until a click or a key (one in tmux at the live screen also until the terminal loses focus, since
///   tmux holds output back meanwhile); output that leaves the selected text alone does not drop it.
final class CcxTerminalView: TerminalView {
    /// Finger travel per wheel report while tmux scrolls five lines for each (an older daemon).
    static let linesPerFiveLineReport: CGFloat = 2.5
    /// How many lines of finger travel make one wheel report while tmux owns the mouse. One where the daemon scrolls
    /// one line per report (`MacPtyConnection.scrollsByLine`), so the text moves with the finger instead of in jumps.
    var wheelLinesPerReport: CGFloat = linesPerFiveLineReport

    // MARK: Copying what the program selected

    /// The clipboard this terminal reads and writes (tests use their own).
    var pasteboard: NSPasteboard = .general
    /// What the last mouse selection in tmux or the program copied, while it is still highlighted there: ⌘C and the
    /// menu's Copy take it when nothing is selected here.
    private(set) var programSelection: String?
    /// When a drag or a double click last ended: a copy that follows is that selection.
    private var selectingGestureEnded: TimeInterval = -.infinity

    /// Whether the view shows history (AppModel, from the daemon's scroll position; threads only): tmux keeps a
    /// selection there when the terminal loses focus.
    var isScrolledBack: () -> Bool = { false }

    /// Scrolled back in tmux's history, as the screen shows it: copy mode draws its position (`[9/1980]`, after a time
    /// on newer tmux) at the right of the top row, also in tabs whose position the app does not follow.
    var showsTmuxHistory: Bool {
        guard let line = getTerminal().getLine(row: 0)?.translateToString(trimRight: true),
              let match = line.firstMatch(of: /\[(\d+)\/\d+\]$/) else { return false }
        return (Int(match.1) ?? 0) > 0
    }

    private var inHistory: Bool { isScrolledBack() || showsTmuxHistory }

    /// Words selected with ⌥⇧← and ⌥⇧→ (`TypedSelection`).
    var typedSelection: TypedSelection?

    /// Asked with every step of the wheel, where `inHistory` reads the screen.
    private var hasProgramSelection: Bool { programSelection != nil || selectingGestureEnded > -.infinity }

    /// The highlight there is gone, or may be: ⌘C must not bring back what it copied.
    func forgetProgramSelection() {
        programSelection = nil
        selectingGestureEnded = -.infinity
    }

    /// OSC 52: the program copied `text`. Blank text is ignored: tmux copies nothing after a click it takes for a drag,
    /// and that must not wipe what the user copied elsewhere (an image about to be pasted).
    func copyFromProgram(_ text: String) {
        guard text.contains(where: { !$0.isWhitespace }) else { return }
        if ProcessInfo.processInfo.systemUptime - selectingGestureEnded < 2 { programSelection = text }
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    var canCopy: Bool { selection.active || programSelection != nil }

    override func copy(_ sender: Any) {
        let text = selection.active ? selection.getSelectedText() : programSelection ?? ""
        guard !text.isEmpty else { return }
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    override func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(copy(_:)) { return canCopy }
        return super.validateUserInterfaceItem(item)
    }

    // MARK: Right-click menu

    /// Folders relative paths are taken from (the terminal's, then its thread's); nil: another Mac's terminal, whose
    /// files are not here.
    var fileFolders: (() -> [String]?)?
    /// Open a file from the menu (AppModel shows Markdown in the app).
    var openFile: ((URL) -> Void)?
    var showInFinder: (URL) -> Void = { NSWorkspace.shared.activateFileViewerSelecting([$0]) }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard InputCapture.shared.allowsInput(to: self) else { return nil }
        if window?.firstResponder !== self { window?.makeFirstResponder(self) }
        return contextMenu(at: convert(event.locationInWindow, from: nil))
    }

    func contextMenu(at point: CGPoint) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        func add(_ title: String, enabled: Bool = true, _ action: @escaping () -> Void) {
            menu.addItem(ClosureMenuItem(title: title, enabled: enabled, action: action))
        }
        let folders = fileFolders?()
        if let file = folders.flatMap({ self.file(at: point, folders: $0) }) {
            add("Open “\(file.lastPathComponent)”") { [weak self] in
                if let open = self?.openFile { open(file) } else { LinkRule.show(file) }
            }
            add("Show in Finder") { [weak self] in self?.showInFinder(file) }
            add("Copy Path") { [weak self] in self?.setClipboard(file.path) }
            menu.addItem(.separator())
        } else if let link = webLink(at: point) {
            add("Open Link") { [weak self] in
                guard let self else { return }
                self.terminalDelegate?.requestOpenLink(source: self, link: link, params: [:])
            }
            add("Copy Link") { [weak self] in self?.setClipboard(link) }
            menu.addItem(.separator())
        }
        add("Copy", enabled: canCopy) { [weak self] in self?.copy(menu) }
        add("Paste") { [weak self] in self?.paste(menu) }
        if let folder = folders?.first {
            menu.addItem(.separator())
            add("Show Working Folder in Finder") {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: folder)])
            }
        }
        return menu
    }

    private func setClipboard(_ text: String) {
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    /// Screen cell (0-based) under a point of this view.
    private func cell(at point: CGPoint) -> Position? {
        guard cellSize.width > 0, cellSize.height > 0, bounds.contains(point) else { return nil }
        let t = getTerminal()
        let col = Int(point.x / cellSize.width), row = Int((bounds.height - point.y) / cellSize.height)
        guard (0..<t.cols).contains(col), (0..<t.rows).contains(row) else { return nil }
        return Position(col: col, row: row)
    }

    /// The file or folder named under `point` (or by the selection), if it exists.
    func file(at point: CGPoint, folders: [String]) -> URL? {
        if selection.active, let file = TerminalPath.file(named: selection.getSelectedText(), folders: folders) { return file }
        guard let cell = cell(at: point) else { return nil }
        let t = getTerminal()
        // The address behind a link's text says what it is, whatever the text looks like.
        if let address = t.link(at: .screen(cell), mode: .explicitOnly) {
            return TerminalPath.file(linked: address, folders: folders)
        }
        let first = max(0, cell.row - 1), last = min(t.rows - 1, cell.row + 1)
        let texts = (first...last).map { GridSearch.rowText(in: t, row: $0) ?? ("", []) }
        // Characters, not columns: a wide one takes two.
        let clicked = texts[cell.row - first]
        guard let unit = clicked.colOf.dropLast().lastIndex(where: { $0 <= cell.col }) else { return nil }
        let index = clicked.text.distance(from: clicked.text.startIndex, to: String.Index(utf16Offset: unit, in: clicked.text))
        let rows = texts.map(\.text)
        return TerminalPath.file(in: rows, row: cell.row - first, index: index, folders: folders)
    }

    private func webLink(at point: CGPoint) -> String? {
        guard let cell = cell(at: point),
              let link = getTerminal().link(at: .screen(cell), mode: .explicitAndImplicit),
              let scheme = URL(string: link)?.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return nil }
        return link
    }

    private(set) var appliedTheme: TerminalTheme?

    // MARK: Find highlights (⌘F marks its matches in the grid, not only in the results list)

    private let findOverlay = FindHighlightView()
    private(set) var findRows = GridSearch.Rows()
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

    /// Search the visible grid again (after output, a resize or a query change). Cheap:
    /// only the rows that changed.
    func refreshFindHighlights() {
        guard let findQuery else {
            findOverlay.hits = []
            findOverlay.isHidden = true
            findRows = GridSearch.Rows()
            return
        }
        if findOverlay.superview !== self {
            findOverlay.frame = bounds
            findOverlay.autoresizingMask = [.width, .height]
            addSubview(findOverlay)
        }
        findOverlay.isHidden = false
        findOverlay.cellSize = cellSize
        findOverlay.hits = GridSearch.hits(in: getTerminal(), query: findQuery, rows: &findRows)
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
        keepsSelectionDuringOutput = true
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
        guard InputCapture.shared.allowsInput(to: self), !TerminalDrop.isInternal(sender.draggingPasteboard),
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
        if PromisedDrop.receive(from: pasteboard, done: { [weak self] in self?.dropFiles($0) }) { return true }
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

    /// Text as a paste: bracketed when the program asked for it (DECSET 2004, which tmux passes on), so a dropped
    /// multi-line text never runs line by line and Claude Code takes it as one paste.
    func pasteText(_ text: String) {
        let bracketed = getTerminal().bracketedPasteMode
        if bracketed { send(txt: "\u{1b}[200~") }
        send(txt: Self.pasteable(text))
        if bracketed { send(txt: "\u{1b}[201~") }
    }

    /// Without control characters: an Esc in a clipboard or a dropped text could end the paste early, and what
    /// follows it would be typed as keys.
    static func pasteable(_ text: String) -> String {
        var clean = String.UnicodeScalarView()
        clean.append(contentsOf: text.unicodeScalars.filter { $0.properties.generalCategory != .control || "\t\r\n".unicodeScalars.contains($0) })
        return String(clean)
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
        observeKeyWindow()
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
        occlusionObserver = nil
        if let window {
            occlusionObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: nil) { [weak self] _ in
                    MainActor.assumeIsolated { self?.onVisibilityChange?() }
                }
        }
        onVisibilityChange?()
    }

    /// In a window of which something can be seen.
    var isOnScreen: Bool { window?.occlusionState.contains(.visible) ?? false }
    /// `isOnScreen` may have changed.
    var onVisibilityChange: (() -> Void)?
    nonisolated(unsafe) private var occlusionObserver: (any NSObjectProtocol)?

    deinit {
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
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
        focusLeft()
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

    private func focusLeft() {
        if !inHistory { forgetProgramSelection() }
    }

    /// Another app or window took over while something is selected at the live screen, where tmux holds output back:
    /// the program hears of it, as it does of a tab switch, and tmux goes on (daemon tmux/server.ts). Only then:
    /// otherwise the terminal keeps its focus in an inactive window, as before.
    private var reportedInactive = false

    private func windowKeyChanged(_ isKey: Bool) {
        if !isKey, programSelection != nil, !inHistory, window?.firstResponder === self {
            reportedInactive = true
            forgetProgramSelection()
            getTerminal().setTerminalFocus(false)
        } else if isKey, reportedInactive {
            reportedInactive = false
            // Not if the keyboard went elsewhere meanwhile: becoming first responder reports it then.
            if window?.firstResponder === self { getTerminal().setTerminalFocus(true) }
        }
    }

    private var keyObservers: [NSObjectProtocol] = []

    private func observeKeyWindow() {
        for o in keyObservers { NotificationCenter.default.removeObserver(o) }
        keyObservers = []
        reportedInactive = false
        guard let window else { return }
        for (name, isKey) in [(NSWindow.didResignKeyNotification, false), (NSWindow.didBecomeKeyNotification, true)] {
            keyObservers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.windowKeyChanged(isKey) }
            })
        }
    }

    override func resignFirstResponder() -> Bool {
        focusLeft()
        return super.resignFirstResponder()
    }

    /// `notches`: a wheel's movement; 0 for a trackpad.
    private func updateScrollSensitivity(notches: CGFloat = 0) {
        switch getTerminal().mouseMode {
        // tmux asks for every movement only while the program in the pane does: the wheel is that program's.
        case .off, .anyEvent: scrollSensitivity = 1
        // A wheel notch is three lines of history, and one report to a program (tmux passes on one in three). A slow
        // notch comes as a tenth of a line: it counts as a whole one.
        case _ where notches != 0 && wheelLinesPerReport == 1:
            scrollSensitivity = 3 * max(1, abs(notches).rounded()) / abs(notches)
        default: scrollSensitivity = 1 / max(wheelLinesPerReport, 0.1)
        }
    }

    override func scrollWheel(with event: NSEvent) {
        updateScrollSensitivity(notches: event.hasPreciseScrollingDeltas ? 0 : event.scrollingDeltaY)
        // Back down at the live screen tmux's selection ends.
        if event.scrollingDeltaY < 0, hasProgramSelection, !inHistory { forgetProgramSelection() }
        super.scrollWheel(with: event)
    }

    /// A plain click (not ⌘, which may open a link): the terminal comes to the front over a Markdown card.
    var onClick: (() -> Void)?
    /// Someone types here (a shortcut of the app is not typing).
    var onKey: (() -> Void)?

    // Keep keyboard focus on the terminal when it is clicked inside a SwiftUI hierarchy.
    override func mouseDown(with event: NSEvent) {
        if !event.modifierFlags.contains(.command) { onClick?() }
        forgetProgramSelection()
        typedSelection = nil
        if window?.firstResponder !== self, InputCapture.shared.allowsInput(to: self) { window?.makeFirstResponder(self) }
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        if reportedDrag || event.clickCount > 1 { selectingGestureEnded = ProcessInfo.processInfo.systemUptime }
        // Before the program hears of the click and draws something else there.
        let isClick = event.clickCount == 1 && !reportedDrag && !selection.active
            && event.modifierFlags.isDisjoint(with: [.command, .shift, .option, .control])
        let link = isClick ? programLink(at: convert(event.locationInWindow, from: nil)) : nil
        super.mouseUp(with: event)
        if let link { terminalDelegate?.requestOpenLink(source: self, link: link, params: [:]) }
    }

    /// What the program itself shows as a link: a text with an address behind it, or an underlined path. A plain click opens
    /// those; other addresses and paths take ⌘.
    func programLink(at point: CGPoint) -> String? {
        guard let cell = cell(at: point) else { return nil }
        let t = getTerminal()
        if let address = t.link(at: .screen(cell), mode: .explicitOnly) { return address }
        guard let line = t.getLine(row: cell.row), let folders = fileFolders?() else { return nil }
        func underlined(_ col: Int) -> Bool { col < line.count && line[col].attribute.style.contains(.underline) }
        guard underlined(cell.col) else { return nil }
        if let file = file(at: point, folders: folders) { return file.path }
        var from = cell.col, to = cell.col
        while from > 0, underlined(from - 1) { from -= 1 }
        while underlined(to + 1) { to += 1 }
        let text = line.translateToString(startCol: from, endCol: to + 1).trimmingCharacters(in: .whitespaces)
        // Underlined words are emphasis; a path has no spaces, and a slash or an extension.
        return text.wholeMatch(of: /[^\s]*(\/[^\s]+|\.[A-Za-z0-9]{1,8}(:\d+)*)/) == nil ? nil : text
    }

    // MARK: Input gate (InputCapture): while an overlay owns the keyboard nothing typed reaches the PTY.

    /// Refused while captured, so focusing a terminal cannot take the keyboard from the overlay's field.
    override var acceptsFirstResponder: Bool { InputCapture.shared.allowsInput(to: self) }

    override func becomeFirstResponder() -> Bool {
        guard InputCapture.shared.allowsInput(to: self) else {
            // AppKit then makes the window first responder: give the keyboard back to the overlay's field.
            DispatchQueue.main.async { [weak self] in InputCapture.shared.topField(in: self?.window, for: self)?.takeFocus() }
            return false
        }
        return super.becomeFirstResponder()
    }

    override func keyDown(with event: NSEvent) {
        if InputCapture.shared.intercept(event, from: self) { return }
        if !event.modifierFlags.contains(.command) {
            forgetProgramSelection()
            onKey?()
        }
        if handleTypedSelection(event) { return }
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
        if !InputCapture.shared.allowsInput(to: self) {
            _ = InputCapture.shared.interceptText(pasteboard.string(forType: .string) ?? "", from: self)
            return
        }
        if pasteUploadsIfRemote(pasteboard) { return }
        deleteTypedSelection()
        paste(text: Self.pasteable(pasteboard.string(forType: .string) ?? ""))
    }
}

/// A menu item that runs a closure.
final class ClosureMenuItem: NSMenuItem {
    private let run: () -> Void

    init(title: String, enabled: Bool = true, action: @escaping () -> Void) {
        run = action
        super.init(title: title, action: #selector(fire), keyEquivalent: "")
        target = self
        isEnabled = enabled
    }

    required init(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    @objc private func fire() { run() }
}
