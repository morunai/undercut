import AppKit
import XCTest
@testable import Ccx
@testable import SwiftTerm

/// Main-thread CPU of one frame of terminal output: feeding it to the emulator, and drawing what it changed. Prints
/// one line per scenario ("TERMINAL-PERF …"); more passes for a steadier number:
///
///     TEST_RUNNER_CCX_TERMINAL_BENCH=20 xcodebuild … test -only-testing:CcxMacTests/TerminalPerfTests
@MainActor
final class TerminalPerfTests: XCTestCase {
    private static let passes = ProcessInfo.processInfo.environment["CCX_TERMINAL_BENCH"].flatMap(Int.init) ?? 1

    private func cpu() -> Double { Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) / 1_000_000 }

    private func measure(_ stream: String, as name: String? = nil, prepare: (DrawnTerminal) -> Void = { _ in }) throws {
        let frames = try TerminalStream(stream).frames
        var feeds: [Double] = [], draws: [Double] = []
        for _ in 0..<Self.passes {
            let t = DrawnTerminal(cols: TerminalStream.cols, rows: TerminalStream.rows, defaults: scratchDefaults())
            XCTAssertEqual(t.view.getTerminal().cols, TerminalStream.cols)
            XCTAssertEqual(t.view.getTerminal().rows, TerminalStream.rows)
            t.view.feed(byteArray: frames[0][...])
            t.display()
            prepare(t)
            t.display()
            for frame in frames.dropFirst() {
                autoreleasepool {
                    let start = cpu()
                    t.view.feed(byteArray: frame[...])
                    if t.view.findQuery != nil { t.view.refreshFindHighlights() }
                    let fed = cpu()
                    t.display()
                    feeds.append(fed - start)
                    draws.append(cpu() - fed)
                }
            }
        }
        func line(_ v: [Double]) -> String {
            let s = v.sorted()
            return String(format: "mean %.3f p10 %.3f median %.3f p95 %.3f", v.reduce(0, +) / Double(v.count),
                          s[s.count / 10], s[s.count / 2], s[s.count * 95 / 100])
        }
        print("TERMINAL-PERF \(name ?? stream) frames=\(feeds.count) scale=\(NSScreen.main?.backingScaleFactor ?? 0) "
            + "feed ms: \(line(feeds)) | draw ms: \(line(draws))")
    }

    /// A spinner line at the top and the input line at the bottom change together.
    func testStatusAndInputLine() throws { try measure("status") }
    func testScrollingStyledText() throws { try measure("scroll") }
    func testTypedCharacters() throws { try measure("typing") }
    func testFlood() throws { try measure("flood") }

    func testStatusLineWhileTextIsSelected() throws {
        try measure("status", as: "status+selection") { t in
            t.view.selection.setSelection(start: Position(col: 0, row: 5), end: Position(col: 40, row: 35))
        }
    }

    func testStatusLineWhileFindIsOpen() throws {
        try measure("status", as: "status+find") { $0.view.findQuery = GridQuery(text: "value") }
    }

    /// Ten tabs nobody looks at, each with a spinner: main-thread CPU for a second of their output.
    func testHiddenTabs() async throws {
        let frames = try TerminalStream("status").frames
        let api = FakeAPI()
        api.ptyURL = URL(string: "ws://127.0.0.1:9/v1/threads/t/pty")!
        let sessions = (0..<10).map { TerminalSession(target: .thread("t\($0)"), api: api, settings: TerminalSettings(defaults: scratchDefaults())) }
        defer { sessions.forEach { $0.close() } }
        for s in sessions {
            s.shouldReattach = { false }
            s.connect()
        }
        try await Task.sleep(for: .milliseconds(1500))
        for s in sessions { s.pty?.append(Data(frames[0])) }
        try await Task.sleep(for: .milliseconds(300))
        let start = cpu(), seconds = 4.0
        // From another thread, as the socket's output comes.
        let sockets = sessions.compactMap(\.pty)
        await Task.detached {
            for i in 0..<Int(seconds * 12) {
                for socket in sockets { socket.append(Data(frames[1 + i % (frames.count - 1)])) }
                try? await Task.sleep(for: .milliseconds(80))
            }
        }.value
        print(String(format: "TERMINAL-PERF hidden tabs=10 main-thread ms per second: %.2f", (cpu() - start) / seconds))
    }
}
