import SwiftUI

/// Shades for the daemon's fixed group palette (`ThreadGroupColor`, api-changes §10: "clients pick their own shade
/// per name"), from the shared design tokens (`color.group.*` in packages/design/tokens.json, also used by the Mac).
extension ThreadGroupColor {
    /// The square in the chip, the swatch in the colour picker.
    var swatch: Color {
        switch self {
        case .violet: .ccxGroupVioletSwatch
        case .pink: .ccxGroupPinkSwatch
        case .teal: .ccxGroupTealSwatch
        case .blue: .ccxGroupBlueSwatch
        case .orange: .ccxGroupOrangeSwatch
        case .green: .ccxGroupGreenSwatch
        case .yellow: .ccxGroupYellowSwatch
        case .gray: .ccxGroupGraySwatch
        }
    }

    /// The group name on its tinted chip.
    var text: Color {
        switch self {
        case .violet: .ccxGroupVioletText
        case .pink: .ccxGroupPinkText
        case .teal: .ccxGroupTealText
        case .blue: .ccxGroupBlueText
        case .orange: .ccxGroupOrangeText
        case .green: .ccxGroupGreenText
        case .yellow: .ccxGroupYellowText
        case .gray: .ccxGroupGrayText
        }
    }

    var chipFill: Color { swatch.opacity(self == .gray ? 0.12 : 0.16) }

    var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}
