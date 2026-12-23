import SwiftUI

extension View {
    /// Every sheet around the chat: one step above the near-black page, with a grip, and an error of what it asked for on top
    /// of it (the app's own card lies under the sheet). Cards in it are filled with `ccxFillHover`.
    func sheetSurface() -> some View {
        presentationBackground(Color.ccxSurfaceRaised)
            .presentationDragIndicator(.visible)
            .showsErrors()
    }

    /// For what covers the app's own error card.
    func showsErrors() -> some View { modifier(SheetErrors()) }
}

extension View {
    /// The app tints everything with its accent; in a menu only the text says what is what. Destructive items: `.tint(.red)`.
    func menuTint() -> some View { tint(Color.ccxTextPrimary) }
}

private struct SheetErrors: ViewModifier {
    @Environment(AppStore.self) private var store

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let error = store.lastError {
                    ErrorCard(error: error) { store.lastError = nil }
                        .padding(.horizontal, CCXSpace.s12)
                        .padding(.bottom, CCXSpace.s8)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: store.lastError)
            // An error from before has nothing to do with this sheet, and one shown in it is not said again under it.
            .onAppear {
                store.lastError = nil
                store.sheetsShowingErrors += 1
            }
            .onDisappear {
                store.lastError = nil
                store.sheetsShowingErrors -= 1
            }
    }
}
