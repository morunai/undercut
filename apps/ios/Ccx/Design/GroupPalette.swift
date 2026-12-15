import SwiftUI

/// Shades for the daemon's fixed group palette (`ThreadGroupColor`, api-changes §10: "clients pick their own shade
/// per name"). tokens.json has no group palette yet, so the shades follow the sidebar mockups (docs/design/sidebar);
/// blue, green and gray reuse the status tokens. Kept in this one place.
extension ThreadGroupColor {
    /// The square in the chip, the swatch in the colour picker.
    var swatch: Color {
        switch self {
        case .violet: rgb(0xa184f6)
        case .pink: rgb(0xee6aa7)
        case .teal: rgb(0x2fc3c3)
        case .blue: .ccxStatusWorkingDot
        case .orange: rgb(0xf0883e)
        case .green: .ccxStatusDoneDot
        case .yellow: rgb(0xe2c04a)
        case .gray: .ccxStatusIdleDot
        }
    }

    /// The group name on its tinted chip.
    var text: Color {
        switch self {
        case .violet: rgb(0xc3b0ff)
        case .pink: rgb(0xf7a3cb)
        case .teal: rgb(0x8fe0e0)
        case .blue: .ccxStatusWorkingFg
        case .orange: rgb(0xf8b98c)
        case .green: .ccxStatusDoneFg
        case .yellow: rgb(0xf2da8a)
        case .gray: .ccxStatusIdleFg
        }
    }

    var chipFill: Color { swatch.opacity(self == .gray ? 0.12 : 0.16) }

    var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}

private func rgb(_ hex: UInt32) -> Color {
    Color(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,
          blue: Double(hex & 0xFF) / 255)
}
