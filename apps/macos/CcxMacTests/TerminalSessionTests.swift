import XCTest
@testable import Ccx

@MainActor
final class TerminalSessionTests: XCTestCase {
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
}
