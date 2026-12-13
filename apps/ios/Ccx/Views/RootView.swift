import SwiftUI

struct RootView: View {
    @Environment(Router.self) private var router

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
    }
}
