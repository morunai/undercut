import SwiftUI

/// The small "x" of a card or notice, with a full-size target that reaches into the padding around it, so the card
/// keeps its size.
struct CloseButton: View {
    let identifier: String
    let action: () -> Void
    private static let size: CGFloat = 28

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.system(size: 13, weight: .semibold))
                .frame(width: Metrics.minTap, height: Metrics.minTap)
                // Without it only the strokes of the "x" take a tap; the rest goes to what is behind the card.
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding((Self.size - Metrics.minTap) / 2)
        .foregroundStyle(Color.ccxTextSecondary)
        .accessibilityLabel("Dismiss")
        .accessibilityIdentifier(identifier)
    }
}
