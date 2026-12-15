import SwiftUI

/// Pairing until a daemon is configured, then the project → thread navigation for that daemon.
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
            ProjectsView()
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .project(let id): ThreadListView(projectId: id)
                    case .thread(let id): ThreadScreen(threadId: id)
                    }
                }
        }
        .overlay(alignment: .bottom) {
            if let error = store.lastError {
                ErrorCard(error: error) { store.lastError = nil }
                    .padding(.horizontal, CCXSpace.s12)
                    .padding(.bottom, CCXSpace.s8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: store.lastError)
    }
}

/// An error in one plain sentence, with the daemon's raw answer behind "Details" (never ids in the sentence).
struct ErrorCard: View {
    let error: AppError
    let dismiss: () -> Void
    @State private var showDetails = false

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
                Button(action: dismiss) {
                    Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.ccxTextSecondary)
                .accessibilityLabel("Dismiss")
                .accessibilityIdentifier("error.dismiss")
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
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("error.card")
    }
}
