import Foundation
import Observation

enum Route: Hashable, Sendable {
    case project(String)
    case thread(String)
}

enum ThreadTab: Hashable, Sendable {
    case chat, terminal
}

@MainActor
@Observable
final class Router {
    var path: [Route]

    /// One-shot deep-link state consumed by the first ThreadScreen that appears.
    var pendingBackgroundSheet: Bool
    var pendingAgentId: String?
    var pendingTab: ThreadTab?

    init(options: LaunchOptions) {
        path = options.initialPath
        pendingBackgroundSheet = options.screen == .background
        pendingAgentId = options.agentId
        pendingTab = options.screen == .terminal ? .terminal : nil
    }

    func openThread(_ threadId: String, projectId: String) {
        path = [.project(projectId), .thread(threadId)]
    }
}
