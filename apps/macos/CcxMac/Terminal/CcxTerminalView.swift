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
    }

    /// tmux owns the history (the attached view is an alternate screen), so SwiftTerm's own scroller would only
    /// show an empty track.
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        hideScroller()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        hideScroller()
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
            layer?.backgroundColor = NSColor(hex: theme.background).cgColor
        }
        // Wheel reports while tmux owns the mouse; plain scrollback otherwise (scrollSensitivity scales both).
        updateScrollSensitivity()
        needsDisplay = true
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

    // Keep keyboard focus on the terminal when it is clicked inside a SwiftUI hierarchy.
    override func mouseDown(with event: NSEvent) {
        if window?.firstResponder !== self { window?.makeFirstResponder(self) }
        super.mouseDown(with: event)
    }
}
