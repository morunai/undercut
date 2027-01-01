import AppKit
import Observation
import SwiftTerm

/// A terminal colour scheme: 16 ANSI colours plus the default foreground/background/cursor/selection.
struct TerminalTheme: Identifiable, Equatable, Sendable {
    var id: String
    var name: String
    var background: UInt32
    var foreground: UInt32
    var cursor: UInt32
    var selection: UInt32
    var selectionAlpha: Double = 0.35
    /// black, red, green, yellow, blue, magenta, cyan, white, then the bright variants.
    var ansi: [UInt32]

    /// The ccx dark palette: saturated ANSI colours that stay legible on the near-black well (blue ≈ Tailwind
    /// blue-500, 4.9:1 on the background); the bright row is a step lighter, not pastel, so bold-as-bright and
    /// 90–97 still read as the same hue.
    static let ccxDark = TerminalTheme(
        id: "ccx-dark", name: "\(Brand.name) Dark",
        background: 0x141414, foreground: 0xE4E4EA, cursor: 0xE4E4EA, selection: 0x5B94FF,
        ansi: [0x3A3A40, 0xEF4444, 0x22C55E, 0xEAB308, 0x3B82F6, 0xD946EF, 0x06B6D4, 0xD4D4D8,
               0x71717A, 0xF87171, 0x4ADE80, 0xFACC15, 0x60A5FA, 0xE879F9, 0x22D3EE, 0xFAFAFA])

    /// macOS Terminal's built-in ANSI table as it paints text, in sRGB (measured from Terminal.app 2.15 on macOS
    /// 26 against SGR 30–37/90–97). Terminal.app paints SGR 40–47 backgrounds from a darker xterm-like table that a
    /// single palette cannot reproduce; text is what matters for prompts and Claude Code.
    static let terminalAppANSI: [UInt32] = [
        0x080808, 0xD6492E, 0x42C732, 0xB8B72F, 0x6A42F6, 0xE44CE2, 0x41C4D1, 0xD1D1D1,
        0x909090, 0xFF4B29, 0x39ED2A, 0xEFEF1C, 0x7646FF, 0xFF4CFF, 0x32F4F4, 0xEDEDED,
    ]

    /// Terminal.app's "Basic" profile in Dark mode.
    static let terminalApp = TerminalTheme(
        id: "terminal-app", name: "Terminal.app",
        background: 0x1E1E1E, foreground: 0xFFFFFF, cursor: 0x929292, selection: 0x4A4A4A, selectionAlpha: 0.9,
        ansi: terminalAppANSI)

    /// Deep blue-black, Warp-like.
    static let midnight = TerminalTheme(
        id: "midnight", name: "Midnight",
        background: 0x0E1117, foreground: 0xDCE3EE, cursor: 0x7AA2F7, selection: 0x3D59A1,
        ansi: [0x1D2230, 0xF7768E, 0x9ECE6A, 0xE0AF68, 0x7AA2F7, 0xBB9AF7, 0x7DCFFF, 0xC0CAF5,
               0x565F89, 0xFF899D, 0xB9F27C, 0xFFC777, 0x8DB0FF, 0xC7A9FF, 0xA4DAFF, 0xE6EDF7])

    /// Terminal.app's "Pro" profile (black, light grey text) with its ANSI table.
    static let pro = TerminalTheme(
        id: "pro", name: "Pro",
        background: 0x000000, foreground: 0xF2F2F2, cursor: 0x9B9B9B, selection: 0x414141, selectionAlpha: 0.9,
        ansi: terminalAppANSI)

    /// Light, for daylight.
    static let paper = TerminalTheme(
        id: "paper", name: "Paper",
        background: 0xFAFAF7, foreground: 0x2B2B2B, cursor: 0x2B2B2B, selection: 0xB4D5FE, selectionAlpha: 0.8,
        ansi: [0x2B2B2B, 0xC4372C, 0x2E8B41, 0x9A6B00, 0x2F5FD0, 0x8E44AD, 0x16818A, 0xBDBDBD,
               0x6B6B6B, 0xE0473B, 0x36A34D, 0xB88300, 0x4A79E8, 0xA65AC6, 0x1C9CA6, 0xE5E5E5])

    static let all: [TerminalTheme] = [.ccxDark, .midnight, .terminalApp, .pro, .paper]

    static func named(_ id: String) -> TerminalTheme { all.first { $0.id == id } ?? .ccxDark }

    var isDark: Bool { NSColor(hex: background).perceivedBrightness < 0.5 }
}

extension NSColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }

    var perceivedBrightness: CGFloat {
        guard let c = usingColorSpace(.sRGB) else { return 0 }
        return 0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent
    }
}

extension SwiftTerm.Color {
    convenience init(hex: UInt32) {
        self.init(red: UInt16((hex >> 16) & 0xFF) * 257, green: UInt16((hex >> 8) & 0xFF) * 257,
                  blue: UInt16(hex & 0xFF) * 257)
    }
}

enum CursorShape: String, CaseIterable, Identifiable, Sendable {
    case bar, block, underline
    var id: String { rawValue }
    var label: String { rawValue.capitalized }

    func swiftTermStyle(blink: Bool) -> CursorStyle {
        switch self {
        case .bar: blink ? .blinkBar : .steadyBar
        case .block: blink ? .blinkBlock : .steadyBlock
        case .underline: blink ? .blinkUnderline : .steadyUnderline
        }
    }
}

/// A dark colour for the whole app. `page` is what is read on, `card` what stands on it or beside it.
enum AppLook: String, CaseIterable, Identifiable, Sendable {
    case black, graphite, midnight, forest, plum, wine, coffee

    var id: String { rawValue }
    var name: String { rawValue.capitalized }

    /// Graphite is the design tokens' greys with macOS's own sidebar: no colours of its own here.
    var page: UInt32? {
        switch self {
        case .graphite: nil
        case .black: 0x000000
        case .midnight: 0x0A1022
        case .forest: 0x08160F
        case .plum: 0x150C22
        case .wine: 0x1C0A10
        case .coffee: 0x1A120A
        }
    }

    /// The page where the desktop shows through: with more colour, which the wallpaper's would otherwise drown.
    func page(opacity: CGFloat) -> UInt32? {
        guard let page else { return nil }
        let strong: UInt32 = switch self {
        case .black, .graphite: page
        case .midnight: 0x0F1C42
        case .forest: 0x0A291A
        case .plum: 0x28143F
        case .wine: 0x3A0F1D
        case .coffee: 0x33210E
        }
        let part = Double(min(max((1 - opacity) / 0.3, 0), 1))
        return [16, 8, 0].reduce(UInt32(0)) { mixed, shift in
            let a = Double(page >> UInt32(shift) & 0xFF), b = Double(strong >> UInt32(shift) & 0xFF)
            return mixed | UInt32((a + (b - a) * part).rounded()) << UInt32(shift)
        }
    }

    var card: UInt32? {
        switch self {
        case .graphite: nil
        case .black: 0x111111
        case .midnight: 0x141C33
        case .forest: 0x12241A
        case .plum: 0x211633
        case .wine: 0x2B131B
        case .coffee: 0x291D12
        }
    }
}

/// Terminal preferences (Settings → Terminal), persisted in UserDefaults. Open terminals follow changes live.
@MainActor
@Observable
final class TerminalSettings {
    /// An isolated instance (own port / launchd label) keeps its settings in its own suite, never the real app's.
    static let shared = TerminalSettings(defaults: AppModel.sharedDefaults)

    /// Font family name; `systemMono` = SF Mono (the system monospaced font).
    var fontFamily: String { didSet { save() } }
    var fontSize: Double { didSet { save() } }
    /// Cell height multiplier (1.0 = font metrics: SF Mono's own line height, about 1.2× the size, as in Terminal).
    var lineSpacing: Double { didSet { save() } }
    var themeId: String { didSet { save() } }
    var cursorShape: CursorShape { didSet { save() } }
    var cursorBlink: Bool { didSet { save() } }
    /// Option sends Esc+key (Claude Code uses Meta-Enter for newlines). Off = Option types special characters.
    var optionAsMeta: Bool { didSet { save() } }
    /// Inner padding of the terminal well, in points.
    var padding: Double { didSet { save() } }
    /// Bold text in colours 0–7 is drawn with the bright variant (xterm `boldColors`). Off (default, like
    /// Terminal.app's Basic profile): bold keeps its colour and uses the bold face, so `git:(main)` in
    /// oh-my-zsh's robbyrussell stays the same blue as the rest of the prompt.
    var boldIsBright: Bool { didSet { save() } }
    /// Chat text size (⌘+ / ⌘− while a chat shows). Its own size: chat uses the proportional system font, whose
    /// comfortable size differs from the terminal's monospaced one.
    var chatFontSize: Double { didSet { save() } }
    /// Opacity of the terminal's default background (1 = opaque). Below 1 the desktop behind the window shows
    /// through, blurred, as with Terminal.app's opacity and blur; text and coloured cells stay opaque.
    var backgroundOpacity: Double { didSet { save() } }
    /// Blur radius of the desktop behind a translucent terminal, in points. Not below minBlur: the desktop is
    /// sampled at 1/8 resolution, which a lighter blur shows as blocks.
    var backgroundBlur: Double { didSet { save() } }
    /// "Show a thread's terminals on the right" (beside the main terminal instead of under it).
    var drawerOnRight: Bool { didSet { defaults.set(drawerOnRight, forKey: "ccx.drawerOnRight") } }
    /// The background of the whole app: chat, sidebar, cards and terminal. A terminal theme brings the colours of the text;
    /// only a light one keeps its own background. How much shows through stays the user's choice (backgroundOpacity); the sidebar follows it.
    var look: AppLook { didSet { defaults.set(look.rawValue, forKey: "ccx.look") } }
    /// Running agents and shells as a small count beside a thread's title, not on a line of their own under it.
    var compactBackground: Bool { didSet { defaults.set(compactBackground, forKey: "ccx.compactBackground") } }
    /// Out of the box a little of the desktop shows through, so the blur is seen; 100% turns it off.
    static let defaultOpacity = 0.85
    static let defaultBlur = 30.0
    static let minBlur = 8.0
    static let maxBlur = 60.0

    static let systemMono = "SF Mono"
    static let defaultFontSize = 12.0
    static let defaultLineSpacing = 1.0
    static let defaultPadding = 8.0
    static let defaultChatFontSize = 14.0
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        fontFamily = defaults.string(forKey: "term.fontFamily") ?? Self.systemMono
        // Defaults sized like Terminal.app's (QA 2026-12-15 P2: 13 pt × 1.12 gave 62×22 cells where Terminal fits
        // 80×24): 12 pt SF Mono on its own line height. A size or spacing the user chose is kept.
        fontSize = defaults.object(forKey: "term.fontSize") as? Double ?? Self.defaultFontSize
        lineSpacing = defaults.object(forKey: "term.lineSpacing") as? Double ?? Self.defaultLineSpacing
        themeId = defaults.string(forKey: "term.theme") ?? TerminalTheme.ccxDark.id
        cursorShape = defaults.string(forKey: "term.cursorShape").flatMap(CursorShape.init) ?? .bar
        cursorBlink = defaults.object(forKey: "term.cursorBlink") as? Bool ?? true
        optionAsMeta = defaults.object(forKey: "term.optionAsMeta") as? Bool ?? true
        padding = defaults.object(forKey: "term.padding") as? Double ?? Self.defaultPadding
        boldIsBright = defaults.object(forKey: "term.boldIsBright") as? Bool ?? false
        chatFontSize = defaults.object(forKey: "chat.fontSize") as? Double ?? Self.defaultChatFontSize
        backgroundOpacity = defaults.object(forKey: "term.backgroundOpacity") as? Double ?? Self.defaultOpacity
        backgroundBlur = defaults.object(forKey: "term.backgroundBlur") as? Double ?? Self.defaultBlur
        drawerOnRight = defaults.bool(forKey: "ccx.drawerOnRight")
        look = defaults.string(forKey: "ccx.look").flatMap(AppLook.init) ?? .black
        compactBackground = defaults.bool(forKey: "ccx.compactBackground")
    }

    private func save() {
        defaults.set(fontFamily, forKey: "term.fontFamily")
        defaults.set(fontSize, forKey: "term.fontSize")
        defaults.set(lineSpacing, forKey: "term.lineSpacing")
        defaults.set(themeId, forKey: "term.theme")
        defaults.set(cursorShape.rawValue, forKey: "term.cursorShape")
        defaults.set(cursorBlink, forKey: "term.cursorBlink")
        defaults.set(optionAsMeta, forKey: "term.optionAsMeta")
        defaults.set(padding, forKey: "term.padding")
        defaults.set(boldIsBright, forKey: "term.boldIsBright")
        defaults.set(chatFontSize, forKey: "chat.fontSize")
        defaults.set(backgroundOpacity, forKey: "term.backgroundOpacity")
        defaults.set(backgroundBlur, forKey: "term.backgroundBlur")
    }

    /// The opacity in use: clamped, so a hand-edited default cannot make text float on nothing.
    var opacity: CGFloat { CGFloat(min(max(backgroundOpacity, 0.3), 1)) }
    /// The sidebar's on every look but graphite: the terminal's, but never so low that its small grey text gets lost.
    var sidebarOpacity: CGFloat { max(opacity, 0.6) }
    var isTranslucent: Bool { opacity < 0.995 }
    /// The terminal wells' background: the theme's, at the chosen opacity.
    var wellBackground: NSColor {
        let theme = theme
        return NSColor(hex: theme.isDark ? look.page(opacity: opacity) ?? theme.background : theme.background).withAlphaComponent(opacity)
    }
    var blurRadius: CGFloat { CGFloat(min(max(backgroundBlur, Self.minBlur), Self.maxBlur)) }

    var theme: TerminalTheme { onLook(TerminalTheme.named(themeId)) }

    /// `theme` on the app's background, unless it is a light one.
    func onLook(_ theme: TerminalTheme) -> TerminalTheme {
        guard theme.isDark else { return theme }
        var theme = theme
        theme.background = look.page ?? TerminalTheme.ccxDark.background
        return theme
    }

    var font: NSFont {
        let size = CGFloat(min(max(fontSize, 8), 32))
        if fontFamily != Self.systemMono, let f = NSFont(name: fontFamily, size: size) {
            return Self.withSymbolFallback(f)
        }
        return Self.withSymbolFallback(NSFont.monospacedSystemFont(ofSize: size, weight: .regular))
    }

    /// An installed Nerd Font, for the icons (private-use glyphs: branch, folder, language logos…) prompts and TUIs
    /// draw and SF Mono or Menlo lack. Nil when none is installed: those cells keep the system's fallback.
    static let nerdFontFamily: String? = nerdFontFamily(in: NSFontManager.shared.availableFontFamilies)

    /// The symbols-only family first (made for this), then any monospaced Nerd Font, then any.
    static func nerdFontFamily(in families: [String]) -> String? {
        let nerd = families.filter { $0.localizedCaseInsensitiveContains("Nerd Font") }
        return nerd.first { $0 == "Symbols Nerd Font Mono" } ?? nerd.first { $0 == "Symbols Nerd Font" }
            ?? nerd.first { $0.hasSuffix("Nerd Font Mono") } ?? nerd.first
    }

    /// `font` with a Nerd Font in its cascade list (CoreText's fallback asks it first for missing glyphs).
    static func withSymbolFallback(_ font: NSFont, family: String? = nerdFontFamily) -> NSFont {
        guard let family, !(font.familyName ?? "").localizedCaseInsensitiveContains("Nerd Font") else { return font }
        let cascade = NSFontDescriptor(fontAttributes: [.family: family])
        let descriptor = font.fontDescriptor.addingAttributes([.cascadeList: [cascade]])
        return NSFont(descriptor: descriptor, size: font.pointSize) ?? font
    }

    func bumpFontSize(_ delta: Double) { fontSize = min(max(fontSize + delta, 9), 28) }
    func resetFontSize() { fontSize = Self.defaultFontSize }
    func bumpChatFontSize(_ delta: Double) { chatFontSize = min(max(chatFontSize + delta, 10), 24) }
    func resetChatFontSize() { chatFontSize = Self.defaultChatFontSize }
    /// Every chat size is its 14 pt design size times this.
    var chatScale: CGFloat { CGFloat(chatFontSize / Self.defaultChatFontSize) }

    /// Installed fixed-pitch families, SF Mono first.
    static func monospacedFamilies() -> [String] {
        let fm = NSFontManager.shared
        let mono = fm.availableFontFamilies.filter { family in
            guard let members = fm.availableMembers(ofFontFamily: family), let first = members.first,
                  let name = first[0] as? String, let font = NSFont(name: name, size: 12) else { return false }
            return font.isFixedPitch && !family.hasPrefix(".")
        }
        return [systemMono] + mono.filter { $0 != systemMono }.sorted()
    }
}
