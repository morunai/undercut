import Foundation

/// Launch arguments and environment, used for simulator screenshots, UI tests and debugging:
///
///     -ccxMockScript demo|none|offline  use the in-memory mock daemon (`none` freezes it for stable screenshots,
///                               `offline` drops it a second after launch)
///     -ccxScreen projects|threads|thread|background|permission|terminal
///     -ccxProject <projectId>   (defaults to the mock's pinned project)
///     -ccxThread <threadId>     (defaults per screen)
///     -ccxAgent <agentId>       (preselect a subagent in the agent strip)
///     -ccxResetConfig YES       forget the saved daemon (Keychain) before starting
///     -ccxSheet tool|steps|agent  open a chat sheet of the thread (first tool / first step list / first agent)
///     -ccxChatTop YES           open the chat scrolled to the top (screenshots)
///     -ccxTranscriptPage <n>    the mock serves transcripts in pages of n messages (older pages load on scroll)
///
/// Environment `CCX_CONNECT_URL` / `CCX_CONNECT_TOKEN` pre-fill the connect screen (UI tests pass the sandbox
/// daemon this way; nothing is saved until Connect succeeds). Without `-ccxMockScript` the app talks to the
/// daemon saved in the Keychain, or shows the connect screen.
struct LaunchOptions: Sendable {
    enum Screen: String, Sendable {
        case projects, threads, thread, background, permission, terminal
    }

    var screen: Screen = .projects
    var projectId: String?
    var threadId: String?
    var agentId: String?
    /// nil = live daemon.
    var mockScript: String?
    var resetConfig = false
    var sheet: String?
    var chatTop = false
    var transcriptPage: Int?
    var prefillURL: String?
    var prefillToken: String?

    var usesMock: Bool { mockScript != nil }

    static func fromProcess(_ defaults: UserDefaults = .standard,
                            environment: [String: String] = ProcessInfo.processInfo.environment) -> LaunchOptions {
        var o = LaunchOptions()
        if let s = defaults.string(forKey: "ccxScreen"), let screen = Screen(rawValue: s) { o.screen = screen }
        o.projectId = defaults.string(forKey: "ccxProject")
        o.threadId = defaults.string(forKey: "ccxThread")
        o.agentId = defaults.string(forKey: "ccxAgent")
        o.mockScript = defaults.string(forKey: "ccxMockScript")
        o.resetConfig = defaults.bool(forKey: "ccxResetConfig")
        o.sheet = defaults.string(forKey: "ccxSheet")
        o.chatTop = defaults.bool(forKey: "ccxChatTop")
        let page = defaults.integer(forKey: "ccxTranscriptPage")
        o.transcriptPage = page > 0 ? page : nil
        o.prefillURL = environment["CCX_CONNECT_URL"].flatMap { $0.isEmpty ? nil : $0 }
        o.prefillToken = environment["CCX_CONNECT_TOKEN"].flatMap { $0.isEmpty ? nil : $0 }
        return o
    }

    func makeMockClient() -> MockDaemonClient {
        MockDaemonClient(fixture: .standard(longTranscript: threadId == MockFixture.CI.longThread),
                         options: .init(script: mockScript == "demo" ? .demo : .none,
                                        offlineAfter: mockScript == "offline" ? .seconds(1) : nil,
                                        transcriptPageSize: transcriptPage))
    }

    /// Initial navigation path for the requested screen (mock ids by default).
    var initialPath: [Route] {
        typealias I = MockFixture.IDs
        switch screen {
        case .projects:
            return []
        case .threads:
            return [.project(projectId ?? I.undercut)]
        case .thread, .background, .terminal:
            return [.project(projectId ?? I.undercut), .thread(threadId ?? I.recovery)]
        case .permission:
            return [.project(projectId ?? I.undercut), .thread(threadId ?? I.lazyResumeFork)]
        }
    }
}
