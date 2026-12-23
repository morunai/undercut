import SwiftUI

/// Chat metrics and type, matched to the official Claude app's Claude Code screen (17 pt prose with 24 pt lines,
/// 16 pt margins); what Claude did is smaller than what it says. Colours come from the design tokens (`color.chat.*`).
enum ChatStyle {
    // Type (Dynamic Type text styles, so they scale).
    static let body = Font.body
    static let activity = Font.subheadline
    static let meta = Font.footnote
    static let sectionLabel = Font.subheadline
    static let code = Font.system(.footnote, design: .monospaced)
    static let inlineCode = Font.system(.subheadline, design: .monospaced)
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
    static let activitySpacing: CGFloat = 14
    /// Room an activity line takes taps in, above and below its text: neighbours touch, no tap falls between them.
    static let activityReach: CGFloat = 7
    static let margin: CGFloat = CCXSpace.s16
    /// The icons of activity lines, and the spark of the working line under them.
    static let activityIcon: CGFloat = 18

    // Shapes.
    static let bubbleRadius: CGFloat = 22
    static let wellRadius: CGFloat = 14
    static let cardRadius: CGFloat = 16
    static let composerHeight: CGFloat = 48
    static let composerButton: CGFloat = 36

    // Colours.
    static let muted = Color.ccxTextTertiary
}

extension EnvironmentValues {
    /// What cards and wells are filled with; sheets, themselves lighter than the chat, set their own.
    @Entry var wellFill = Color.ccxChatWell
}

extension View {
    func well(radius: CGFloat = ChatStyle.wellRadius) -> some View { modifier(Well(radius: radius)) }
}

private struct Well: ViewModifier {
    @Environment(\.wellFill) private var fill
    let radius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content
            .background(fill, in: shape)
            .clipShape(shape)
            // Without the line it is lost on the near-black page.
            .overlay(shape.stroke(Color.ccxBorderDefault, lineWidth: Metrics.hairline).allowsHitTesting(false))
    }
}

/// Long content: its start, fading out, and a button for the rest.
struct Clamped<Content: View>: View {
    let height: CGFloat
    /// Content only a little higher than `height` is shown whole.
    var foldFrom: CGFloat?
    /// Before it is measured.
    var isLong = false
    var more = "Show More"
    var less = "Show Less"
    /// Opened, it scrolls from this height on instead of growing.
    var scrollsFrom: CGFloat?
    var button: HorizontalAlignment = .leading
    let isOpen: Bool
    let toggle: () -> Void
    @ViewBuilder let content: Content
    @State private var full: CGFloat?

    var body: some View {
        let folds = full.map { $0 >= (foldFrom ?? height + 8) } ?? isLong
        VStack(alignment: button, spacing: 0) {
            if isOpen, let scrollsFrom, let full, full > scrollsFrom {
                ScrollView { measured }.frame(height: scrollsFrom)
            } else {
                let cut = folds && !isOpen
                measured
                    .frame(maxHeight: cut ? height : nil, alignment: .top)
                    .clipped()
                    .mask {
                        VStack(spacing: 0) {
                            Color.black
                            LinearGradient(colors: [.black, .black.opacity(cut ? 0 : 1)], startPoint: .top, endPoint: .bottom)
                                .frame(height: 28)
                        }
                    }
            }
            if folds {
                Button(isOpen ? less : more) { withAnimation(.snappy, toggle) }
                    .buttonStyle(.plain)
                    .font(ChatStyle.meta.weight(.medium))
                    .foregroundStyle(Color.ccxTextSecondary)
                    .frame(minHeight: Metrics.minTap)
                    .contentShape(.rect)
                    .accessibilityIdentifier("clamp.toggle")
            }
        }
    }

    private var measured: some View {
        content
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { full = $0 }
    }
}

/// `Clamped` that keeps whether it is open to itself: for sheets and cards, which are not scrolled away.
struct SelfClamped<Content: View>: View {
    let height: CGFloat
    var isLong = false
    var more = "Show More"
    var scrollsFrom: CGFloat?
    @ViewBuilder let content: Content
    @State private var isOpen = false

    var body: some View {
        Clamped(height: height, isLong: isLong, more: more, scrollsFrom: scrollsFrom, isOpen: isOpen, toggle: { isOpen.toggle() }) { content }
    }
}

extension View {
    /// Links in Claude's text: pages open, a file of the Mac offers its path.
    func opensLinks() -> some View { modifier(OpensLinks()) }
}

private struct OpensLinks: ViewModifier {
    @State private var file: FileLink?
    @State private var copies = 0

    func body(content: Content) -> some View {
        content
            .environment(\.openURL, OpenURLAction { url in
                guard let link = FileLink(url) else { return .systemAction }
                file = link
                return .handled
            })
            .confirmationDialog(file?.name ?? "", isPresented: Binding(get: { file != nil }, set: { if !$0 { file = nil } }),
                                titleVisibility: .visible, presenting: file) { file in
                Button("Copy Path") {
                    UIPasteboard.general.string = file.path
                    copies += 1
                }
                .accessibilityIdentifier("link.copyPath")
            } message: { file in
                Text("\(file.path)\nThis file is on your Mac.")
            }
            .sensoryFeedback(.success, trigger: copies)
    }
}
