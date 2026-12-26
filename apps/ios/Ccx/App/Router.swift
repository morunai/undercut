import Foundation
import Observation

enum Route: Hashable, Sendable {
    case thread(String)
}

enum ThreadTab: Hashable, Sendable {
    case chat, terminal
}

@MainActor
@Observable
final class Router {
    var path: [Route]
    /// Bumped by `openThread`: what lies over a screen (sheets, covers) closes then.
    private(set) var arrivals = 0
    /// The project the home list is narrowed to; nil: all of them. Kept between launches, like the folded sections.
    private(set) var projectId: String?
    /// Folded sections of the home list (`HomeSection.id`, and "done" of a picked project). Groups keep theirs on the Mac.
    private(set) var folded: Set<String>

    /// One-shot deep-link state consumed by the first ThreadScreen that appears.
    var pendingBackgroundSheet: Bool
    var pendingAgentId: String?
    var pendingTab: ThreadTab?
    /// Chat or terminal, as each thread was left.
    @ObservationIgnored var tabs: [String: ThreadTab] = [:]
    /// `-ccxSheet`: open a chat sheet once the transcript is loaded.
    var pendingSheet: String?
    /// The agent the thread just opened is to be given to: its sheet comes up.
    var pendingHandoff: String?
    let chatStartsAtTop: Bool
    /// `-ccxFilter`: the home list's first triage filter.
    var pendingFilter: ThreadFilter?

    /// Nil when launch options say what to show: then nothing is read or remembered.
    @ObservationIgnored private let defaults: UserDefaults?
    private static let projectKey = "ccx.home.project", foldedKey = "ccx.home.folded"

    init(options: LaunchOptions, defaults: UserDefaults = .standard) {
        self.defaults = options.screen == nil ? defaults : nil
        path = options.initialPath
        projectId = options.initialProject ?? self.defaults?.string(forKey: Self.projectKey)
        folded = Set(self.defaults?.stringArray(forKey: Self.foldedKey) ?? [HomeSection.Kind.done.rawValue])
        pendingBackgroundSheet = options.screen == .background
        pendingAgentId = options.agentId
        pendingTab = options.screen == .terminal ? .terminal : nil
        pendingSheet = options.sheet
        chatStartsAtTop = options.chatTop
        pendingFilter = options.filter
    }

    /// Narrow the home list to a project; again, or nil: all of them.
    func pick(project id: String?) {
        projectId = id == projectId ? nil : id
        defaults?.set(projectId, forKey: Self.projectKey)
    }

    func toggleFold(_ section: String) {
        folded.formSymmetricDifference([section])
        defaults?.set(folded.sorted(), forKey: Self.foldedKey)
    }

    /// The thread on screen.
    var openThreadId: String? {
        if case .thread(let id)? = path.last { id } else { nil }
    }

    /// Another Mac's threads are shown now.
    func macChanged() {
        path = []
        tabs = [:]
        arrivals += 1
    }

    /// From a notification, a fork, the recovery banner. A list narrowed to another project shows all again, so the thread
    /// is on it after going back.
    func openThread(_ threadId: String, projectId: String, handoffTo agent: String? = nil) {
        if let picked = self.projectId, picked != projectId { pick(project: nil) }
        path = [.thread(threadId)]
        pendingHandoff = agent
        arrivals += 1
    }
}
