import XCTest
@testable import Ccx

@MainActor
final class FileSendsTests: XCTestCase {
    private func until(_ what: String, _ condition: @MainActor () -> Bool) async throws {
        for _ in 0..<400 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("never happened: \(what)")
    }

    private let file = URL(fileURLWithPath: "/tmp/Pasted Image.png")

    func testShowsProgressThenWaitsForTheOtherMac() async throws {
        let sends = FileSends()
        let gate = AsyncStream<Void>.makeStream()
        let result = Task { await sends.send(self.file) { _, report in
            report(40, 100)
            for await _ in gate.stream { break }
            report(100, 100)
            for await _ in gate.stream { break }
            return "/remote/Pasted Image.png"
        } }
        try await until("40%") { sends.items.first?.fraction == 0.4 }
        XCTAssertEqual(sends.items.first?.phase, .sending)
        XCTAssertEqual(sends.items.first?.name, "Pasted Image.png")
        XCTAssertEqual(sends.items.first?.visible, false, "a quick send shows nothing")
        try await until("the card shows") { sends.items.first?.visible == true }
        gate.continuation.yield()
        try await until("all handed over") { sends.items.first?.phase == .confirming }
        gate.continuation.yield()
        let path = await result.value
        XCTAssertEqual(path, "/remote/Pasted Image.png")
        XCTAssertTrue(sends.items.isEmpty)
    }

    func testAFailedSendStaysUntilRetried() async throws {
        let sends = FileSends()
        var attempts = 0
        let result = Task { await sends.send(self.file) { _, _ in
            attempts += 1
            if attempts == 1 { throw URLError(.timedOut) }
            return "/remote/a"
        } }
        try await until("failure") { sends.items.first?.phase == .failed("The other Mac stopped answering.") }
        XCTAssertEqual(sends.items.first?.visible, true)
        sends.retry(try XCTUnwrap(sends.items.first).id)
        let path = await result.value
        XCTAssertEqual(path, "/remote/a")
        XCTAssertEqual(attempts, 2)
        XCTAssertTrue(sends.items.isEmpty)
    }

    func testCancelStopsASendAndDismissesAFailure() async throws {
        let sends = FileSends()
        let running = Task { await sends.send(self.file) { _, _ in try await Task.sleep(for: .seconds(60)); return "/late" } }
        try await until("started") { !sends.items.isEmpty }
        try await Task.sleep(for: .milliseconds(20))
        sends.cancel(try XCTUnwrap(sends.items.first).id)
        let stopped = await running.value
        XCTAssertNil(stopped)
        XCTAssertTrue(sends.items.isEmpty)

        let failing = Task { await sends.send(self.file) { _, _ in throw URLError(.networkConnectionLost) } }
        try await until("failure") { sends.items.first?.phase == .failed("The connection was lost.") }
        sends.cancel(try XCTUnwrap(sends.items.first).id)
        let dismissed = await failing.value
        XCTAssertNil(dismissed)
        XCTAssertTrue(sends.items.isEmpty)
    }

    func testABiggerFileMayStaySilentLonger() {
        XCTAssertEqual(MacDaemonClient.uploadTimeout(bytes: 20_000), 120)
        XCTAssertEqual(MacDaemonClient.uploadTimeout(bytes: 15_000_000), 600)
        XCTAssertEqual(MacDaemonClient.makeUploadSession(bytes: 15_000_000).configuration.timeoutIntervalForRequest, 600)
    }
}
