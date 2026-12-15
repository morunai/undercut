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
    /// `-ccxSheet`: open a chat sheet once the transcript is loaded.
    var pendingSheet: String?
    let chatStartsAtTop: Bool
    /// `-ccxFilter`: the thread list's first triage filter.
    var pendingFilter: ThreadFilter?

    init(options: LaunchOptions) {
        path = options.initialPath
        pendingBackgroundSheet = options.screen == .background
        pendingAgentId = options.agentId
        pendingTab = options.screen == .terminal ? .terminal : nil
        pendingSheet = options.sheet
        chatStartsAtTop = options.chatTop
        pendingFilter = options.filter
    }

    func openThread(_ threadId: String, projectId: String) {
        path = [.project(projectId), .thread(threadId)]
    }
}
