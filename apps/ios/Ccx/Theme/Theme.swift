// TEMPORARY — replace with packages/design tokens.
//
// Every color, size, radius and font used by the iOS app lives here so the M1
// design tokens (packages/design/tokens.json → generated Swift constants,
// SPEC §7) can be dropped in by replacing this one file.
//
// Dark-first: near-black surfaces, subtle borders, ONE accent. Glass itself is
// never faked here — views use the system `.glassEffect()` / glass button styles.

import SwiftUI

enum Theme {
    enum Palette {
        // Surfaces (near-black, stepped by elevation)
        static let background = Color(hex: 0x09090B)
        static let surface = Color(hex: 0x111114)
        static let surfaceRaised = Color(hex: 0x19191D)
        static let surfaceSunken = Color(hex: 0x0D0D0F)

        // Borders
        static let border = Color.white.opacity(0.07)
        static let borderStrong = Color.white.opacity(0.13)

        // Fills layered on top of surfaces / glass
        static let fillSubtle = Color.white.opacity(0.04)
        static let selectionFill = Color.white.opacity(0.12)

        // Text
        static let textPrimary = Color(hex: 0xEDEDEF)
        static let textSecondary = Color(hex: 0xA1A1AA)
        static let textTertiary = Color(hex: 0x6B6B76)

        /// The one accent. Also used for "needs input" — the state that wants you.
        static let accent = Color(hex: 0xE2805A)

        // Semantic status (muted so the accent stays the only loud color)
        static let success = Color(hex: 0x5FB98A)
        static let danger = Color(hex: 0xE2655F)
        static let neutral = Color(hex: 0x8A8A94)
    }

    enum Spacing {
        static let xxs: CGFloat = 2
        static let xs: CGFloat = 4
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 16
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 32
    }

    enum Radius {
        static let sm: CGFloat = 8
        static let md: CGFloat = 12
        static let lg: CGFloat = 18
        static let xl: CGFloat = 24
        static let xxl: CGFloat = 28
    }

    enum Size {
        static let statusIcon: CGFloat = 12
        static let headerStatusIcon: CGFloat = 14
        /// Fixed-width leading icon columns so row text aligns.
        static let toolIconColumn: CGFloat = 16
        static let rowIconColumn: CGFloat = 20
        static let projectIconColumn: CGFloat = 22
        static let treeIndent: CGFloat = 18
        static let sendButton: CGFloat = 30
        static let hairline: CGFloat = 1
        static let toolRowMaxLines = 14
        /// SF Symbol point sizes for small inline glyphs (chevrons, badges, row icons).
        static let glyphTiny: CGFloat = 9
        static let glyphSmall: CGFloat = 10
        static let glyphMedium: CGFloat = 12
        static let glyphRegular: CGFloat = 13
        static let glyphLarge: CGFloat = 15
        static let statusDot: CGFloat = 6
        static let connectionDot: CGFloat = 7
        static let countDot: CGFloat = 5
        /// Working status renders as a smaller filled dot than the other glyphs.
        static let workingGlyphScale: CGFloat = 0.7
        static let userBubbleMaxWidthFraction: CGFloat = 0.82
    }

    enum Typography {
        static let screenTitle = Font.system(.title3, design: .default).weight(.semibold)
        static let rowTitle = Font.system(.body).weight(.medium)
        static let rowSubtitle = Font.system(.footnote)
        static let body = Font.system(.body)
        static let caption = Font.system(.caption)
        static let captionStrong = Font.system(.caption).weight(.semibold)
        static let mono = Font.system(.footnote, design: .monospaced)
        static let monoSmall = Font.system(.caption, design: .monospaced)
        static let monoStrong = Font.system(.footnote, design: .monospaced).weight(.semibold)
        static let sectionHeader = Font.system(.caption).weight(.semibold)
    }

    enum Motion {
        static let snappy = Animation.snappy(duration: 0.28)
        static let spring = Animation.spring(response: 0.38, dampingFraction: 0.82)
    }
}

// MARK: - Status mapping

extension ThreadStatus {
    var tint: Color {
        switch self {
        case .working: Theme.Palette.textPrimary
        case .needsInput: Theme.Palette.accent
        case .idle: Theme.Palette.neutral
        case .done: Theme.Palette.success
        case .failed: Theme.Palette.danger
        }
    }

    var symbol: String {
        switch self {
        case .working: "circle.fill"
        case .needsInput: "exclamationmark.circle.fill"
        case .idle: "circle"
        case .done: "checkmark.circle.fill"
        case .failed: "xmark.circle.fill"
        }
    }

    var label: String {
        switch self {
        case .working: "Working"
        case .needsInput: "Needs input"
        case .idle: "Idle"
        case .done: "Done"
        case .failed: "Failed"
        }
    }
}

extension AgentStatus {
    var tint: Color {
        switch self {
        case .running: Theme.Palette.textPrimary
        case .done: Theme.Palette.success
        case .failed: Theme.Palette.danger
        case .interrupted: Theme.Palette.neutral
        }
    }
}

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}
