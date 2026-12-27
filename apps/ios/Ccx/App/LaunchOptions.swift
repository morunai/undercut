import Foundation

/// Launch arguments and environment, used for simulator screenshots, UI tests and debugging:
///
///     -ccxMockScript demo|none|offline  use the in-memory mock daemon (`none` freezes it for stable screenshots,
///                               `offline` drops it a second after launch)
///     -ccxScreen home|threads|thread|background|permission|terminal  `home`: all projects; `threads`: the home list
///                               narrowed to one. With it, nothing about the home list is remembered
///     -ccxProject <projectId>   the project the home list is narrowed to (defaults to the mock's pinned one)
///     -ccxThread <threadId>     (defaults per screen)
///     -ccxAgent <agentId>       (preselect a subagent in the agent strip)
///     -ccxResetConfig YES       forget the saved daemon (Keychain) before starting
///     -ccxSheet tool|steps|agent  open a chat sheet of the thread (first tool / first step list / first agent)
///     -ccxChatTop YES           open the chat scrolled to the top (screenshots)
///     -ccxTranscriptPage <n>    the mock serves transcripts in pages of n messages (older pages load on scroll)
///     -ccxMockPairing approve|deny|expire|wait  start on the pairing screen with a mock Mac (code K7Q2-M9XD);
///                               once paired, the mock daemon
///     -ccxPairingStep code|scan open that pairing screen directly
///     -ccxScanPayload <qr>      the scanner "reads" this a moment after it opens (simulator: no camera)
///     -ccxMockRecovery YES      the mock daemon reports a recovery (tmux lost) in its snapshot
///     -ccxMockAcme YES       the mock daemon also has `acme-ws`, a workspace organised in groups
///     -ccxMockError YES         the mock starts with an error card on screen
///     -ccxFilter input|working|all  the home list's triage filter
///     -ccxNoNotificationPrompt YES  never ask for notification permission (UI tests)
///     -ccxNotificationsDenied YES  as if notifications were refused
///     -ccxPhoneOffline YES      as if this iPhone had no network (with `-ccxMockScript offline`)
///     -ccxDraftAttachments YES  the composer starts with a sample photo and file attached (mock screenshots)
///     -ccxMockMacs YES          two paired Macs to switch between (each shows the same mock threads)
///     -ccxKeepDrafts YES        the mock keeps the drafts of the last launch
///     -ccxMockUploadDelay <s>   the mock takes this long to receive a photo or file
///     -ccxMockChat rows|working|question|edit|command|plan|expired|trust  a thread `thr_rows` with every kind of row in its
///                               chat, and what it waits for (anything but `rows`)
///     -ccxMockNew slow|refused  a new thread or fork takes the mock 3 s, or it refuses new threads
///     -ccxMockTranscriptDelay <s>  the mock takes this long to serve a page of a transcript
///     -ccxMockDeepTurns YES     `thr_long` has turns of dozens of steps, and answers from one line to several screens
///     -ccxMockLongTurns YES     a prompt starts a long turn: many steps, screens of text
///     -ccxMockCodex ready|old|refuses|asks  the Mac also has Codex: threads of it, a usage limit and handoffs (`old`: it cannot
///                               start, `refuses`: the first handoff is refused, `asks`: it asks something before it takes over)
///
/// Environment `CCX_CONNECT_URL` / `CCX_CONNECT_TOKEN` pre-fill the connect screen (UI tests pass the sandbox
/// daemon this way; nothing is saved until Connect succeeds). Without `-ccxMockScript` the app talks to the
/// daemon saved in the Keychain, or shows the connect screen.
struct LaunchOptions: Sendable {
    enum Screen: String, Sendable {
        case home, threads, thread, background, permission, terminal
    }

    /// nil: home as it was left.
    var screen: Screen?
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
    var mockPairing: MockPairingAPI.Outcome?
    var pairingStep: String?
    var scanPayload: String?
    var mockRecovery = false
    var mockAcme = false
    var mockError = false
    var filter: ThreadFilter?
    var keepDrafts = false
    var mockMacs: [DaemonEndpoint] = []
    var uploadDelay: Double = 0
    var mockNew: String?
    var transcriptDelay: Double = 0
    var longTurns = false
    var mockChat: String?
    var mockCodex: String?
    var phoneOffline = false
    var notificationsDenied = false

    var usesMock: Bool { mockScript != nil && mockPairing == nil }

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
        o.mockPairing = defaults.string(forKey: "ccxMockPairing").flatMap(MockPairingAPI.Outcome.init(rawValue:))
        o.pairingStep = defaults.string(forKey: "ccxPairingStep")
        o.scanPayload = defaults.string(forKey: "ccxScanPayload")
        o.mockRecovery = defaults.bool(forKey: "ccxMockRecovery")
        o.mockAcme = defaults.bool(forKey: "ccxMockAcme")
        o.mockError = defaults.bool(forKey: "ccxMockError")
        o.filter = defaults.string(forKey: "ccxFilter").flatMap(ThreadFilter.init(rawValue:))
        if defaults.bool(forKey: "ccxMockMacs") {
            o.mockMacs = [("MacBook Pro", 7), ("Mac mini", 8)].map { name, n in
                DaemonEndpoint(baseURL: URL(string: "http://100.64.0.\(n):47800")!, token: "mock", deviceId: "dev_mock", macName: name)
            }
        }
        o.keepDrafts = defaults.bool(forKey: "ccxKeepDrafts")
        o.uploadDelay = defaults.double(forKey: "ccxMockUploadDelay")
        o.mockChat = defaults.string(forKey: "ccxMockChat")
        o.mockCodex = defaults.string(forKey: "ccxMockCodex")
        o.phoneOffline = defaults.bool(forKey: "ccxPhoneOffline")
        o.notificationsDenied = defaults.bool(forKey: "ccxNotificationsDenied")
        o.mockNew = defaults.string(forKey: "ccxMockNew")
        o.transcriptDelay = defaults.double(forKey: "ccxMockTranscriptDelay")
        o.longTurns = defaults.bool(forKey: "ccxMockLongTurns")
        o.prefillURL = environment["CCX_CONNECT_URL"].flatMap { $0.isEmpty ? nil : $0 }
        o.prefillToken = environment["CCX_CONNECT_TOKEN"].flatMap { $0.isEmpty ? nil : $0 }
        return o
    }

    func makeMockClient() -> MockDaemonClient {
        var fixture = MockFixture.standard(longTranscript: threadId == MockFixture.CI.longThread,
                                           deepTurns: UserDefaults.standard.bool(forKey: "ccxMockDeepTurns"))
        if mockRecovery { fixture.state.recovery = MockFixture.recovery(now: .now) }
        if mockAcme { MockFixture.addAcme(to: &fixture.state, now: .now) }
        if let mockChat { MockFixture.addChatRows(to: &fixture.state, waitsFor: mockChat, now: .now) }
        if let mockCodex { MockFixture.addCodex(to: &fixture.state, ready: mockCodex != "old", now: .now) }
        return MockDaemonClient(fixture: fixture,
                         options: .init(script: mockScript == "demo" ? .demo : mockScript == "waitsOffline" ? .waitsElsewhere : .none,
                                        offlineAfter: mockScript == "offline" || mockScript == "waitsOffline" ? .seconds(1) : nil,
                                        transcriptPageSize: transcriptPage,
                                        uploadDelay: .seconds(uploadDelay),
                                        createDelay: mockNew == "slow" ? .seconds(3) : .zero,
                                        refusesNew: mockNew == "refused",
                                        transcriptDelay: .seconds(transcriptDelay),
                                        longTurns: longTurns,
                                        refusesHandoff: mockCodex == "refuses", asksFirst: mockCodex == "asks"))
    }

    /// The project the home list starts narrowed to.
    var initialProject: String? {
        switch screen {
        case nil, .home: projectId
        default: projectId ?? MockFixture.IDs.undercut
        }
    }

    /// Initial navigation path for the requested screen (mock ids by default).
    var initialPath: [Route] {
        typealias I = MockFixture.IDs
        switch screen {
        case nil, .home, .threads: return []
        case .thread, .background, .terminal: return [.thread(threadId ?? I.recovery)]
        case .permission: return [.thread(threadId ?? I.lazyResumeFork)]
        }
    }
}
