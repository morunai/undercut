import SwiftUI

/// Pairing until a daemon is configured, then the threads of that daemon.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router

    var body: some View {
        Group {
            if let store = model.store {
                ConnectedRoot()
                    .environment(store)
                    .task { await store.run() }
                    // Nothing on screen (a search, a sheet) is about another Mac's threads.
                    .id(ObjectIdentifier(store))
            } else {
                PairingView()
            }
        }
        .onChange(of: model.endpoint?.baseURL) { router.macChanged() }
        .fullScreenCover(isPresented: Binding(get: { model.isAddingMac }, set: { if !$0 { model.stopAddingMac() } })) {
            PairingView(close: model.stopAddingMac)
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
                            // From one thread straight to another nothing of the first is kept: its sheets, chat or terminal.
                            .id(id)
                    }
                }
        }
        .overlay(alignment: router.path.isEmpty ? .bottom : .top) {
            // In a thread: under the navigation bar and the connection banner, the notice and then the error, so neither
            // covers the other or the banner's Retry.
            VStack(spacing: 0) {
                ThreadNotice()
                if let error = store.lastError, store.sheetsShowingErrors == 0 {
                    ErrorCard(error: error) { store.lastError = nil }
                        .padding(.horizontal, CCXSpace.s12)
                        .padding(.top, CCXSpace.s8)
                        .transition(.move(edge: router.path.isEmpty ? .bottom : .top).combined(with: .opacity))
                }
            }
            // Home's search and new-thread button, and a thread's composer, stay in reach.
            .padding(router.path.isEmpty ? .bottom : .top, router.path.isEmpty ? CCXSize.touchTarget + CCXSpace.s16
                     : CCXSize.touchTarget + CCXSpace.s8 + (store.isOffline || store.isReconnecting ? Metrics.minTap : 0))
            .animation(.snappy, value: store.isOffline || store.isReconnecting)
        }
        .animation(.snappy, value: store.lastError)
        // What went wrong in one thread is not the next one's.
        .onChange(of: router.path) { store.lastError = nil }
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
            .updating($drag) { value, offset, _ in offset = value.translation.height }
            .onEnded { if abs($0.translation.height) > 40 || abs($0.predictedEndTranslation.height) > 120 { dismiss() } })
        .animation(.snappy, value: drag)
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape, dismiss)
        .accessibilityIdentifier("error.card")
    }
}
