import SwiftUI
import UIKit

/// Room under what stands on the keyboard. SwiftUI makes it, but on a device the row of suggestions can come up after the
/// keys without being counted, and then it covers the buttons there: the missing part is added here.
struct KeyboardClearance: Equatable {
    private(set) var extra: CGFloat = 0
    /// The bottom edge of the view above `extra`, as laid out.
    private var bottom: CGFloat = 0
    private var top: CGFloat?

    /// The keyboard has come to rest with its upper edge at `top`.
    mutating func keyboard(at top: CGFloat) {
        self.top = top
        extra = missing
    }

    mutating func hidden() {
        top = nil
        extra = 0
    }

    /// The view moved: SwiftUI has caught up, or a finger drags the keyboard down. Neither takes more room than before.
    mutating func moved(to bottom: CGFloat) {
        self.bottom = bottom
        if extra > 0 { extra = min(extra, missing) }
    }

    private var missing: CGFloat {
        guard let top else { return 0 }
        let covered = (bottom + extra - top).rounded()
        return covered > 1 ? covered : 0
    }
}

private struct ClearsKeyboard: ViewModifier {
    @State private var clearance = KeyboardClearance()

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: { clearance.moved(to: $0) }
            .padding(.bottom, clearance.extra)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)) { rest($0) }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification)) { rest($0) }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                withAnimation(.smooth(duration: 0.25)) { clearance.hidden() }
            }
    }

    private func rest(_ note: Notification) {
        guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect, frame.height > 0 else { return }
        withAnimation(.smooth(duration: 0.2)) { clearance.keyboard(at: frame.minY) }
    }
}

extension View {
    /// For what stands at the bottom of the screen and rises with the keyboard.
    func clearsKeyboard() -> some View { modifier(ClearsKeyboard()) }
}
