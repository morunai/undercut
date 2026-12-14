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

    /// The ccx dark palette (packages/design tokens `terminal.*`).
    static let ccxDark = TerminalTheme(
        id: "ccx-dark", name: "ccx Dark",
        background: 0x141414, foreground: 0xE4E4EA, cursor: 0xE4E4EA, selection: 0x5B94FF,
        ansi: [0x2A2A31, 0xF0605D, 0x3FCF8E, 0xF2B84B, 0x5C9DFF, 0xC58AF9, 0x4FC8D6, 0xC9C9D1,
               0x7E7E88, 0xFF8F8B, 0x71DCAA, 0xFCD27E, 0x9CC0FF, 0xDCB3FF, 0x8EE0EA, 0xF2F2F5])

    /// Deep blue-black, Warp-like.
    static let midnight = TerminalTheme(
        id: "midnight", name: "Midnight",
        background: 0x0E1117, foreground: 0xDCE3EE, cursor: 0x7AA2F7, selection: 0x3D59A1,
        ansi: [0x1D2230, 0xF7768E, 0x9ECE6A, 0xE0AF68, 0x7AA2F7, 0xBB9AF7, 0x7DCFFF, 0xC0CAF5,
               0x565F89, 0xFF899D, 0xB9F27C, 0xFFC777, 0x8DB0FF, 0xC7A9FF, 0xA4DAFF, 0xE6EDF7])

    /// Close to Terminal.app's "Pro".
    static let pro = TerminalTheme(
        id: "pro", name: "Pro",
        background: 0x000000, foreground: 0xF2F2F2, cursor: 0x9B9B9B, selection: 0x414141, selectionAlpha: 0.9,
        ansi: [0x000000, 0xC23621, 0x25BC24, 0xADAD27, 0x492EE1, 0xD338D3, 0x33BBC8, 0xCBCCCD,
               0x818383, 0xFC391F, 0x31E722, 0xEAEC23, 0x5833FF, 0xF935F8, 0x14F0F0, 0xE9EBEB])

    /// Light, for daylight.
    static let paper = TerminalTheme(
        id: "paper", name: "Paper",
        background: 0xFAFAF7, foreground: 0x2B2B2B, cursor: 0x2B2B2B, selection: 0xB4D5FE, selectionAlpha: 0.8,
        ansi: [0x2B2B2B, 0xC4372C, 0x2E8B41, 0x9A6B00, 0x2F5FD0, 0x8E44AD, 0x16818A, 0xBDBDBD,
               0x6B6B6B, 0xE0473B, 0x36A34D, 0xB88300, 0x4A79E8, 0xA65AC6, 0x1C9CA6, 0xE5E5E5])

    static let all: [TerminalTheme] = [.ccxDark, .midnight, .pro, .paper]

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

/// Terminal preferences (Settings → Terminal), persisted in UserDefaults. Open terminals follow changes live.
@MainActor
@Observable
final class TerminalSettings {
    static let shared = TerminalSettings()

    /// Font family name; `systemMono` = SF Mono (the system monospaced font).
    var fontFamily: String { didSet { save() } }
    var fontSize: Double { didSet { save() } }
    /// Cell height multiplier (1.0 = font metrics).
    var lineSpacing: Double { didSet { save() } }
    var themeId: String { didSet { save() } }
    var cursorShape: CursorShape { didSet { save() } }
    var cursorBlink: Bool { didSet { save() } }
    /// Option sends Esc+key (Claude Code uses Meta-Enter for newlines). Off = Option types special characters.
    var optionAsMeta: Bool { didSet { save() } }
    /// Inner padding of the terminal well, in points.
    var padding: Double { didSet { save() } }

    static let systemMono = "SF Mono"
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        fontFamily = defaults.string(forKey: "term.fontFamily") ?? Self.systemMono
        fontSize = defaults.object(forKey: "term.fontSize") as? Double ?? 13
        lineSpacing = defaults.object(forKey: "term.lineSpacing") as? Double ?? 1.12
        themeId = defaults.string(forKey: "term.theme") ?? TerminalTheme.ccxDark.id
        cursorShape = defaults.string(forKey: "term.cursorShape").flatMap(CursorShape.init) ?? .bar
        cursorBlink = defaults.object(forKey: "term.cursorBlink") as? Bool ?? true
        optionAsMeta = defaults.object(forKey: "term.optionAsMeta") as? Bool ?? true
        padding = defaults.object(forKey: "term.padding") as? Double ?? 12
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
    }

    var theme: TerminalTheme { TerminalTheme.named(themeId) }

    var font: NSFont {
        let size = CGFloat(min(max(fontSize, 8), 32))
        if fontFamily != Self.systemMono, let f = NSFont(name: fontFamily, size: size) { return f }
        return NSFont.monospacedSystemFont(ofSize: size, weight: .regular)
    }

    func bumpFontSize(_ delta: Double) { fontSize = min(max(fontSize + delta, 9), 28) }
    func resetFontSize() { fontSize = 13 }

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
