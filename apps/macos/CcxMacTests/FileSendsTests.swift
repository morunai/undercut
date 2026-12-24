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
        sends.patience = []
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

        sends.patience = []
        let failing = Task { await sends.send(self.file) { _, _ in throw URLError(.networkConnectionLost) } }
        try await until("failure") { sends.items.first?.phase == .failed("The connection was lost.") }
        sends.cancel(try XCTUnwrap(sends.items.first).id)
        let dismissed = await failing.value
        XCTAssertNil(dismissed)
        XCTAssertTrue(sends.items.isEmpty)
    }

    /// A picture of 72 kB stood at "Zero kB of 72 kB": its connection never came up.
    func testAConnectionThatNeverCarriesAByteIsReplaced() async throws {
        let picture = FileManager.default.temporaryDirectory.appending(path: "send-\(UUID().uuidString).png")
        try Data(count: 72_000).write(to: picture)
        defer { try? FileManager.default.removeItem(at: picture) }
        let sends = FileSends()
        sends.patience = [.milliseconds(60), .milliseconds(60)]
        var attempts = 0
        let hangs = Task { await sends.send(picture) { _, report in
            attempts += 1
            if attempts < 3 {
                do { try await Task.sleep(for: .seconds(60)) } catch {
                    report(72_000, 72_000) // too late to count
                    throw URLError(.cancelled)
                }
            }
            report(72_000, 72_000)
            try await Task.sleep(for: .milliseconds(200)) // slow to answer, but not stuck
            return "/remote/a"
        } }
        try await until("connecting") { sends.items.first?.status == "Connecting to the other Mac…" }
        let path = await hangs.value
        XCTAssertEqual(path, "/remote/a")
        XCTAssertEqual(attempts, 3)
        XCTAssertTrue(sends.items.isEmpty)

        // Cancel while a try hangs ends it: no other try.
        attempts = 0
        sends.patience = [.seconds(30)]
        let cancelled = Task { await sends.send(picture) { _, _ in attempts += 1; try await Task.sleep(for: .seconds(60)); return "/late" } }
        try await until("started") { attempts == 1 }
        sends.cancel(try XCTUnwrap(sends.items.first).id)
        let none = await cancelled.value
        XCTAssertNil(none)
        XCTAssertEqual(attempts, 1)
    }

    func testABrokenConnectionIsTriedAgainWithoutAsking() async throws {
        let sends = FileSends()
        sends.pause = .milliseconds(5)
        var errors: [URLError.Code] = [.networkConnectionLost, .timedOut, .cannotFindHost]
        let path = await sends.send(file) { _, _ in
            if !errors.isEmpty { throw URLError(errors.removeFirst()) }
            return "/remote/a"
        }
        XCTAssertEqual(path, "/remote/a")

        // What the other Mac refuses is told at once.
        var attempts = 0
        let refused = Task { await sends.send(self.file) { _, _ in attempts += 1; throw DaemonClientError.http(status: 413, code: nil) } }
        try await until("failure") { sends.items.first?.phase == .failed("Too big: at most 50 MB can be sent.") }
        XCTAssertEqual(attempts, 1)
        sends.cancel(try XCTUnwrap(sends.items.first).id)
        _ = await refused.value
    }

    func testABiggerFileMayStaySilentLonger() {
        XCTAssertEqual(MacDaemonClient.uploadTimeout(bytes: 20_000), 30)
        XCTAssertEqual(MacDaemonClient.uploadTimeout(bytes: 15_000_000), 600)
        XCTAssertEqual(MacDaemonClient.makeUploadSession(bytes: 15_000_000).configuration.timeoutIntervalForRequest, 600)
    }
}
