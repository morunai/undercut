import SwiftUI

/// Connect screen until a daemon is configured, then the project → thread navigation for that daemon.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let store = model.store {
            ConnectedRoot()
                .environment(store)
                .task(id: ObjectIdentifier(store)) { await store.run() }
        } else {
            ConnectView()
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
        .alert("Something went wrong", isPresented: Binding(
            get: { store.lastError != nil },
            set: { if !$0 { store.lastError = nil } }
        )) {
            Button("OK", role: .cancel) { store.lastError = nil }
        } message: {
            Text(store.lastError ?? "")
        }
    }
}
