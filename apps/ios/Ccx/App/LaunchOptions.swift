import Foundation

/// Launch-argument deep links, used for simulator screenshots and UI debugging:
///
///     -ccxScreen projects|threads|thread|background|permission|terminal
///     -ccxProject <projectId>   (defaults to the mock's pinned project)
///     -ccxThread <threadId>     (defaults per screen)
///     -ccxAgent <agentId>       (preselect a subagent in the agent strip)
///     -ccxMockScript demo|none  (default demo; `none` freezes the mock for stable screenshots)
///     -ccxDaemonURL <url> -ccxDaemonToken <token>   (use LiveDaemonClient instead of the mock)
struct LaunchOptions: Sendable {
    enum Screen: String, Sendable {
        case projects, threads, thread, background, permission, terminal
    }

    var screen: Screen = .projects
    var projectId: String?
    var threadId: String?
    var agentId: String?
    var mockScript: String = "demo"
    var daemonURL: URL?
    var daemonToken: String?

    static func fromProcess(_ defaults: UserDefaults = .standard) -> LaunchOptions {
        var o = LaunchOptions()
        if let s = defaults.string(forKey: "ccxScreen"), let screen = Screen(rawValue: s) { o.screen = screen }
        o.projectId = defaults.string(forKey: "ccxProject")
        o.threadId = defaults.string(forKey: "ccxThread")
        o.agentId = defaults.string(forKey: "ccxAgent")
        o.mockScript = defaults.string(forKey: "ccxMockScript") ?? "demo"
        o.daemonURL = defaults.string(forKey: "ccxDaemonURL").flatMap(URL.init(string:))
        o.daemonToken = defaults.string(forKey: "ccxDaemonToken")
        return o
    }

    func makeClient() -> any DaemonClient {
        if let daemonURL, let daemonToken {
            return LiveDaemonClient(endpoint: DaemonEndpoint(baseURL: daemonURL, token: daemonToken))
        }
        return MockDaemonClient(options: .init(script: mockScript == "none" ? .none : .demo))
    }

    /// Initial navigation path for the requested screen.
    var initialPath: [Route] {
        typealias I = MockFixture.IDs
        let project = projectId ?? I.undercut
        switch screen {
        case .projects:
            return []
        case .threads:
            return [.project(project)]
        case .thread, .background, .terminal:
            return [.project(project), .thread(threadId ?? I.recovery)]
        case .permission:
            return [.project(project), .thread(threadId ?? I.lazyResumeFork)]
        }
    }
}
