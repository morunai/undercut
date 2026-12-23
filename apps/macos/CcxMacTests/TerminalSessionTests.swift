import XCTest
@testable import Ccx

@MainActor
final class TerminalSessionTests: XCTestCase {
    /// The daemon came back: what the user ended must not start again.
    func testOnlyWhatDidNotEndAttachesAgain() async throws {
        let api = FakeAPI()
        api.ptyURL = deadEnd
        let pool = TerminalPool(api: api)
        let (ended, running) = (pool.session(for: .thread("ended")), pool.session(for: .thread("running")))
        ended.shouldReattach = { false }
        defer { for s in pool.all { pool.close(s.target) } }
        for s in [ended, running] {
            s.connect()
            for _ in 0..<200 {
                if case .failed = s.phase { break }
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        let before = ended.pty
        pool.reconnectAll()
        XCTAssertTrue(ended.pty === before)
        XCTAssertEqual(running.phase, .connecting)
    }

    /// Opening the tab of an ended thread only attaches: the daemon is asked not to start it again.
    func testAnEndedThreadIsShownWithoutStartingIt() {
        let api = FakeAPI()
        api.ptyURL = URL(string: "ws://127.0.0.1:9/v1/threads/t/pty?cols=80")!
        let pool = TerminalPool(api: api)
        let (ended, running, child) = (pool.session(for: .thread("ended")), pool.session(for: .thread("running")),
                                       pool.session(for: .terminal("trm_1")))
        defer { for s in pool.all { pool.close(s.target) } }
        ended.shouldReattach = { false }
        running.shouldReattach = { true }
        // A child terminal has no other way to start again than attaching.
        child.shouldReattach = { false }
        for s in [ended, running, child] { s.viewDidLayout() }
        XCTAssertEqual(ended.pty?.request.url?.query, "cols=80&open=false")
        XCTAssertEqual(running.pty?.request.url?.query, "cols=80")
        XCTAssertEqual(child.pty?.request.url?.query, "cols=80")
    }

    /// Nothing listens on port 9: connections fail fast and are never ready.
    let deadEnd = URL(string: "ws://127.0.0.1:9/v1/threads/t/pty")!

    /// A closed connection must not stay alive through its own callbacks (they capture it).
    func testClosedConnectionIsReleased() {
        weak var weakConn: PtyConnection?
        do {
            let conn = PtyConnection(request: URLRequest(url: deadEnd))
            conn.onState = { _ in conn.resize(cols: 80, rows: 24) }  // the retain cycle the old code had
            conn.onOutput = { _ in _ = conn }
            weakConn = conn
            conn.start()
            conn.close()
        }
        XCTAssertNil(weakConn)
    }

    func testReconnectReleasesThePreviousConnection() {
        let api = FakeAPI()
        api.ptyURL = deadEnd
        let session = TerminalSession(target: .thread("t"), api: api, settings: TerminalSettings(defaults: scratchDefaults()))
        session.connect()
        weak var first = session.pty
        XCTAssertNotNil(first)
        session.connect()
        XCTAssertNil(first, "the replaced connection leaked")
        XCTAssertNotNil(session.pty)
        // The old connection's final `.closed` did not touch the new one's phase.
        XCTAssertEqual(session.phase, .connecting)
        weak var second = session.pty
        session.close()
        XCTAssertNil(second)
    }

    // MARK: Hidden terminals

    func testOnlyWhatMayNeedAnAnswerIsUrgent() {
        for quiet in ["plain text", "\u{1b}[1;31mred\u{1b}(B\u{1b}[m\u{1b}[K", "\u{1b}[?25l\u{1b}[12;40H\u{1b}[?25h", "\u{1b}[2J\u{1b}[1;20r\u{1b}[3S",
                      "\u{1b}7\u{1b}8\u{1b}M", "ế 漢字"] {
            XCTAssertFalse(MacPtyConnection.needsTerminal(Data(quiet.utf8)), quiet.debugDescription)
        }
        for urgent in ["\u{1b}[c", "text\u{1b}[>c", "\u{1b}[6n", "\u{1b}[?996n", "\u{1b}[?2026$p", "\u{1b}[>q", "\u{1b}[?u", "\u{1b}[14t",
                       "\u{1b}]52;c;QQ==\u{7}", "\u{1b}]11;?\u{7}", "\u{1b}P+q544e\u{1b}\\", "\u{5}", "cut \u{1b}", "cut \u{1b}[?6"] {
            XCTAssertTrue(MacPtyConnection.needsTerminal(Data(urgent.utf8)), urgent.debugDescription)
        }
    }

    func testAHiddenConnectionAsksForADrainSoonOnlyWhenItCannotWait() async {
        let conn = MacPtyConnection(request: URLRequest(url: deadEnd))
        var wakes: [Bool] = []
        conn.onOutputAvailable = { wakes.append($0) }
        func after(_ text: String) async -> [Bool] {
            wakes = []
            conn.append(Data(text.utf8))
            try? await Task.sleep(for: .milliseconds(20))
            return wakes
        }
        conn.isHidden = true
        var got = await after("one")
        XCTAssertEqual(got, [false])
        got = await after("two")
        XCTAssertEqual(got, [], "one wake until the drain")
        got = await after("\u{1b}[c")
        XCTAssertEqual(got, [true], "a question does not wait")
        got = await after("\u{1b}[c")
        XCTAssertEqual(got, [])
        XCTAssertEqual(String(decoding: conn.drain(), as: UTF8.self), "onetwo\u{1b}[c\u{1b}[c")
        XCTAssertEqual(conn.drain(), [])
        got = await after(String(repeating: "x", count: MacPtyConnection.hiddenBacklog + 1))
        XCTAssertEqual(got, [true], "nor does a lot of output")
        _ = conn.drain()
        conn.isHidden = false
        got = await after("shown")
        XCTAssertEqual(got, [true])
    }

    func testAHiddenTerminalAnswersAndIsUpToDateWhenShown() async throws {
        let api = FakeAPI()
        api.ptyURL = deadEnd
        let session = TerminalSession(target: .thread("t"), api: api, settings: TerminalSettings(defaults: scratchDefaults()))
        session.shouldReattach = { false }
        defer { session.close() }
        session.connect()
        for _ in 0..<200 {
            if case .failed = session.phase { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(200))   // the end of a connection drains it once more
        let sink = TerminalInputTests.Sink()
        session.view.terminalDelegate = sink
        let pty = try XCTUnwrap(session.pty)
        func screen() -> String { session.view.getTerminal().getLine(row: 0)?.translateToString(trimRight: true) ?? "" }

        pty.append(Data("quiet".utf8))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(screen(), "", "held back while nobody sees it")
        pty.append(Data(" asks\u{1b}[6n".utf8))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(screen(), "quiet asks")
        XCTAssertEqual(sink.text, "\u{1b}[1;11R")

        pty.append(Data(" and more".utf8))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(screen(), "quiet asks")
        var shown: [Bool] = []
        session.onShownChange = { shown.append($0) }
        session.setShown(true)
        XCTAssertEqual(screen(), "quiet asks and more", "before the first frame")
        session.setShown(true)
        session.setShown(false)
        XCTAssertEqual(shown, [true, false])

        pty.append(Data("!".utf8))
        try await Task.sleep(for: .milliseconds(1300))
        XCTAssertEqual(screen(), "quiet asks and more!", "fed now and then all the same")
    }
}
