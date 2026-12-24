import CryptoKit
import XCTest
@testable import Ccx

@MainActor
final class AppUpdatesTests: XCTestCase {
    private var dir: URL!
    private var suite = ""

    override func setUp() async throws {
        dir = FileManager.default.temporaryDirectory.appending(path: "updates-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        suite = "dev.ccx.mac.tests.\(UUID().uuidString)"
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: dir)
        UserDefaults().removePersistentDomain(forName: suite)
    }

    nonisolated private static func answer(_ version: String, name: String? = nil, digest: String? = "sha256:" + String(repeating: "a", count: 64),
                                           site: String = "https://github.com/morunai/undercut") -> Data {
        let asset: [String: Any?] = ["name": name ?? "Undercut-\(version)-arm64.dmg", "digest": digest,
                                     "browser_download_url": "\(site)/releases/download/v\(version)/Undercut-\(version)-arm64.dmg"]
        return try! JSONSerialization.data(withJSONObject: ["tag_name": "v\(version)", "html_url": "\(site)/releases/tag/v\(version)",
                                                           "assets": [asset.compactMapValues { $0 }]])
    }

    private func updates(_ running: String = "0.2.14", environment: [String: String] = [:], isolated: Bool = false) -> AppUpdates {
        let config = DaemonConfig.fromEnvironment(isolated ? ["CCX_HOME": dir.path, "CCX_PORT": "47992"] : [:])
        return AppUpdates(running: running, app: dir.appending(path: "ccx.app"), config: config, defaults: UserDefaults(suiteName: suite)!, environment: environment)
    }

    func testReadsARelease() throws {
        let release = try XCTUnwrap(AppRelease.parse(Self.answer("0.2.15")))
        XCTAssertEqual(release.version, "0.2.15")
        XCTAssertEqual(release.dmg.lastPathComponent, "Undercut-0.2.15-arm64.dmg")
        XCTAssertEqual(release.sha256.count, 64)
        // Nothing that can't be checked, or comes from elsewhere.
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", digest: nil)))
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", digest: "sha256:abc")))
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", name: "Other.dmg")))
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", site: "https://github.com/someone/undercut")))
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", site: "https://example.com/morunai/undercut")))
        XCTAssertNil(AppRelease.parse(Self.answer("0.2.15", site: "http://github.com/morunai/undercut")))
        XCTAssertNil(AppRelease.parse(Self.answer("0.3.0-beta")))
        XCTAssertNil(AppRelease.parse(Data("<html>".utf8)))
    }

    func testOffersOnlyWhatIsNewer() async {
        for (running, offered) in [("0.2.14", true), ("0.2.14-449dea1", true), ("0.2.9", true), ("0.2.15", false), ("0.2.15-ab12cd3", false), ("0.3.0", false)] {
            let updates = updates(running)
            updates.load = { _ in Self.answer("0.2.15") }
            await updates.check(asked: false)
            XCTAssertEqual(updates.notice != nil, offered, running)
            XCTAssertEqual(updates.phase, .idle)
        }
    }

    func testAClosedNoticeStaysClosedUntilTheNextVersion() async {
        let first = updates()
        first.load = { _ in Self.answer("0.2.15") }
        await first.check(asked: false)
        first.dismiss()
        XCTAssertNil(first.notice)
        let restarted = updates()
        restarted.load = { _ in Self.answer("0.2.15") }
        await restarted.check(asked: false)
        XCTAssertNil(restarted.notice)
        restarted.load = { _ in Self.answer("0.2.16") }
        await restarted.check(asked: false)
        XCTAssertEqual(restarted.notice?.version, "0.2.16")
        restarted.dismiss()
        await restarted.check(asked: true)
        XCTAssertEqual(restarted.notice?.version, "0.2.16", "asked for: shown again")
    }

    func testLooksEveryFewHoursAndIsQuietWhenThatFails() async {
        let updates = updates()
        XCTAssertTrue(updates.isDue(at: .now))
        updates.load = { _ in throw URLError(.notConnectedToInternet) }
        await updates.check(asked: false)
        XCTAssertEqual(updates.phase, .idle)
        XCTAssertNil(updates.lastCheck)
        await updates.check(asked: true)
        XCTAssertEqual(updates.phase, .failed("Couldn't reach GitHub to look for a new version."))
        updates.load = { _ in Self.answer("0.2.14") }
        await updates.check(asked: true)
        XCTAssertFalse(updates.isDue(at: .now))
        XCTAssertTrue(updates.isDue(at: .now + AppUpdates.interval))
        updates.automatic = false
        XCTAssertFalse(updates.isDue(at: .now + AppUpdates.interval))
        XCTAssertFalse(self.updates().automatic, "kept")
    }

    func testOnlyAnInstalledCopyIsReplacedAndOnlyATestCopyTakesAnotherFeed() async {
        XCTAssertFalse(updates().isInstalled, "a build folder")
        let home = DaemonConfig.fromEnvironment([:])
        XCTAssertTrue(AppUpdates(running: "1", app: URL(fileURLWithPath: "/Applications/ccx.app"), config: home, defaults: UserDefaults(suiteName: suite)!, environment: [:]).isInstalled)
        XCTAssertFalse(AppUpdates(running: "1", app: URL(fileURLWithPath: "/Volumes/Undercut/ccx.app"), config: home, defaults: UserDefaults(suiteName: suite)!, environment: [:]).isInstalled)
        for (isolated, feed, asked) in [(false, "http://127.0.0.1:9/x", AppRelease.latest.absoluteString), (true, "http://example.com/x", AppRelease.latest.absoluteString),
                                        (true, "http://127.0.0.1:9/x", "http://127.0.0.1:9/x")] {
            let updates = updates(environment: ["CCX_UPDATE_FEED": feed], isolated: isolated)
            nonisolated(unsafe) var url = ""
            updates.load = { url = $0.absoluteString; return Data() }
            await updates.check(asked: false)
            XCTAssertEqual(url, asked)
        }
    }

    /// The script with folders for apps and a process that ends when told to.
    func testTheSwapWaitsForTheAppAndKeepsTheOldOneWhenItCannotFinish() async throws {
        let app = dir.appending(path: "ccx.app"), new = dir.appending(path: ".new"), old = dir.appending(path: ".old")
        func put(_ url: URL, _ text: String) throws {
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
            try Data(text.utf8).write(to: url.appending(path: "v"))
        }
        func content() -> String? { try? String(contentsOf: app.appending(path: "v"), encoding: .utf8) }
        func swap(after pid: Int32) throws -> Process {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/bin/sh")
            p.arguments = ["-c", AppUpdates.swapScript, "t", String(pid), app.path, new.path, old.path, "0"]
            try p.run()
            return p
        }
        try put(app, "1"); try put(new, "2")
        let running = Process()
        running.executableURL = URL(fileURLWithPath: "/bin/sleep")
        running.arguments = ["60"]
        try running.run()
        let first = try swap(after: running.processIdentifier)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(content(), "1", "the app still runs")
        running.terminate()
        running.waitUntilExit()
        first.waitUntilExit()
        XCTAssertEqual(content(), "2")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), ["ccx.app"], "nothing left behind")

        // The new one is gone: the old one goes back.
        let second = try swap(after: running.processIdentifier)
        second.waitUntilExit()
        XCTAssertEqual(content(), "2")
    }

    func testChecksum() async throws {
        let file = dir.appending(path: "f"), data = Data((0..<3_000_000).map { UInt8(truncatingIfNeeded: $0) })
        try data.write(to: file)
        let sum = try await AppUpdates.sha256(of: file)
        XCTAssertEqual(sum, SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined())
    }

    func testTellsAnOlderMacByItsBuild() throws {
        func health(_ build: String?, _ at: Int?) -> HealthInfo {
            var json: [String: Any] = ["ok": true, "version": "0.2.0", "capabilities": [String]()]
            json["build"] = build; json["builtAt"] = at
            return Fixtures.decode(HealthInfo.self, json)
        }
        let hour = 3_600_000, mine = BundledDaemon(executable: dir, version: "0.2.0", build: "449dea1.aaaa", builtAt: 100 * hour)
        XCTAssertTrue(RemoteAge.isOlder(health("3cd9e61.bbbb", 90 * hour), than: mine))
        XCTAssertTrue(RemoteAge.isOlder(health("3cd9e61.bbbb", nil), than: mine), "from before builds had a time")
        XCTAssertFalse(RemoteAge.isOlder(health("449dea1.cccc", 90 * hour), than: mine), "the same change, built elsewhere")
        XCTAssertFalse(RemoteAge.isOlder(health("5555555.cccc", 110 * hour), than: mine))
        XCTAssertFalse(RemoteAge.isOlder(health(nil, nil), than: mine), "run from source")
    }
}
