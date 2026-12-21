import SwiftUI

/// View-local layout metrics. Everything with a design token comes from the generated `CCX*` constants
/// (Ccx/Design/DesignTokens.swift ← packages/design/tokens.json); colours never appear here.
enum Metrics {
    static let statusIcon: CGFloat = CCXSize.iconXs
    static let headerStatusIcon: CGFloat = CCXSize.iconSm
    /// Fixed-width leading icon columns so row text aligns.
    static let toolIconColumn: CGFloat = CCXSize.iconMd
    static let rowIconColumn: CGFloat = CCXSpace.s20
    static let projectIconColumn: CGFloat = CCXSpace.s24
    /// A thread's icon with its status (`ThreadIconTile`) in lists.
    static let threadIcon: CGFloat = CCXSpace.s24
    static let treeIndent: CGFloat = CCXSpace.s16
    static let sendButton: CGFloat = CCXSize.controlMd
    static let hairline: CGFloat = CCXSize.border
    /// Apple's minimum tap target: small controls keep their look and get this much room to hit.
    static let minTap: CGFloat = 44
    static let toolRowMaxLines = 14
    /// SF Symbol point sizes for small inline glyphs (chevrons, badges, row icons).
    static let glyphTiny: CGFloat = 9
    static let glyphSmall: CGFloat = 10
    static let glyphMedium: CGFloat = CCXSize.iconXs
    static let glyphRegular: CGFloat = 13
    static let glyphLarge: CGFloat = 15
    static let statusDot: CGFloat = CCXSize.dot
    static let connectionDot: CGFloat = CCXSpace.s6
    static let countDot: CGFloat = CCXSpace.s6
    /// Working renders as a smaller filled dot than the other glyphs.
    static let workingGlyphScale: CGFloat = 0.7
}
