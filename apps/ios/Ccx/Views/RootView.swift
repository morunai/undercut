import SwiftUI

/// Pairing until a daemon is configured, then the threads of that daemon.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let store = model.store {
            ConnectedRoot()
                .environment(store)
                .task(id: ObjectIdentifier(store)) { await store.run() }
        } else {
            PairingView()
        }
    }
}

private struct ConnectedRoot: View {
    @Environment(Router.self) private var router
    @Environment(AppStore.self) private var store

    var body: some View {
        @Bindable var router = router
        NavigationStack(path: $router.path) {
            HomeView()
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .thread(let id): ThreadScreen(threadId: id)
                    }
                }
        }
        .overlay(alignment: .bottom) {
            if let error = store.lastError, store.sheetsShowingErrors == 0 {
                ErrorCard(error: error) { store.lastError = nil }
                    .padding(.horizontal, CCXSpace.s12)
                    // Home's search and new-thread button stay in reach.
                    .padding(.bottom, router.path.isEmpty ? CCXSize.touchTarget + CCXSpace.s16 : CCXSpace.s8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: store.lastError)
        // Under the navigation bar.
        .overlay(alignment: .top) { ThreadNotice().padding(.top, 56) }
    }
}

/// An error in one plain sentence, with the daemon's raw answer behind "Details" (never ids in the sentence).
struct ErrorCard: View {
    let error: AppError
    let dismiss: () -> Void
    @State private var showDetails = false
    @GestureState private var drag: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: CCXSpace.s8) {
            HStack(alignment: .top, spacing: CCXSpace.s10) {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(CCXStatus.failed.fg)
                Text(error.message)
                    .font(CCXFont.row)
                    .foregroundStyle(Color.ccxTextPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("error.message")
                Spacer(minLength: 0)
                CloseButton(identifier: "error.dismiss", action: dismiss)
            }
            if let details = error.details, !details.isEmpty {
                DisclosureGroup(isExpanded: $showDetails) {
                    Text(details)
                        .font(CCXFont.monoId)
                        .foregroundStyle(Color.ccxTextTertiary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, CCXSpace.s4)
                } label: {
                    Text("Details").font(CCXFont.meta).foregroundStyle(Color.ccxTextSecondary)
                }
                .tint(Color.ccxTextSecondary)
                .padding(.leading, 26)
                .accessibilityIdentifier("error.details")
            }
        }
        .padding(CCXSpace.s16)
        .glassEffect(.regular, in: .rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .contentShape(.rect(cornerRadius: CCXRadius.xl, style: .continuous))
        .offset(y: drag)
        .gesture(DragGesture(minimumDistance: 10)
            .updating($drag) { value, offset, _ in offset = max(0, value.translation.height) }
            .onEnded { if $0.translation.height > 40 || $0.predictedEndTranslation.height > 120 { dismiss() } })
        .animation(.snappy, value: drag)
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape, dismiss)
        .accessibilityIdentifier("error.card")
    }
}
