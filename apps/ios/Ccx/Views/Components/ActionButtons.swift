import SwiftUI

/// The one button a surface wants you to press: ivory with dark text.
struct PrimaryActionStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        ActionLabel(configuration: configuration, ink: .ccxActionPrimaryFg, fill: .ccxActionPrimaryBg)
    }
}

/// The other choice beside it.
struct QuietActionStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        ActionLabel(configuration: configuration, ink: .ccxTextPrimary, fill: .ccxFillSelected)
    }
}

extension ButtonStyle where Self == PrimaryActionStyle { static var primaryAction: Self { .init() } }
extension ButtonStyle where Self == QuietActionStyle { static var quietAction: Self { .init() } }

private struct ActionLabel: View {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.controlSize) private var size
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let configuration: ButtonStyleConfiguration
    let ink: Color
    let fill: Color

    var body: some View {
        let pressed = configuration.isPressed
        configuration.label
            .font(size == .small || size == .mini ? .footnote.weight(.semibold) : .callout.weight(.semibold))
            .foregroundStyle(enabled ? ink : Color.ccxTextTertiary)
            .tint(ink) // a spinner in it
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .padding(.horizontal, size == .small ? CCXSpace.s12 : CCXSpace.s16)
            .frame(minHeight: height)
            .background(enabled ? fill : Color.ccxFillSelected, in: .capsule)
            .contentShape(.capsule)
            .opacity(pressed ? 0.8 : 1)
            .scaleEffect(pressed && !reduceMotion ? 0.97 : 1)
            .animation(.snappy(duration: 0.15), value: pressed)
    }

    private var height: CGFloat {
        switch size {
        case .mini, .small: 32
        case .regular: Metrics.minTap
        default: 48
        }
    }
}
