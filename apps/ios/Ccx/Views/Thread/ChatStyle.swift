import SwiftUI

/// Chat metrics and type, matched to the official Claude app's Claude Code screen (17 pt prose with 24 pt lines,
/// 16 pt margins, muted 17 pt activity rows). Colours come from the design tokens (`color.chat.*`).
enum ChatStyle {
    // Type (Dynamic Type text styles, so they scale).
    static let body = Font.body
    static let activity = Font.body
    static let meta = Font.footnote
    static let sectionLabel = Font.subheadline
    static let code = Font.system(size: 11.5, design: .monospaced)
    static let inlineCode = Font.system(.footnote, design: .monospaced)
    static let sheetTitle = Font.headline

    // Rhythm.
    static let lineSpacing: CGFloat = 2
    static let blockSpacing: CGFloat = 16
    static let listItemSpacing: CGFloat = 9
    static let listIndent: CGFloat = 20
    static let listMarkerWidth: CGFloat = 24
    static let listMarkerGap: CGFloat = 0
    /// Vertical space between transcript rows.
    static let rowSpacing: CGFloat = 22
    /// Between activity lines that follow each other ("Searched…", "Running agent…", "Ran 1 command…").
    static let activitySpacing: CGFloat = 10
    static let margin: CGFloat = CCXSpace.s16

    // Shapes.
    static let bubbleRadius: CGFloat = 22
    static let wellRadius: CGFloat = 18
    static let cardRadius: CGFloat = 16
    static let composerHeight: CGFloat = 56
    static let composerButton: CGFloat = 40

    // Colours.
    static let wellFill = Color.ccxChatWell
    static let inlineCodeFill = Color.ccxChatInlineCode
    static let muted = Color.ccxTextTertiary
}
