import AppKit
import XCTest
@testable import Ccx

/// Working on another Mac's threads: the paired Macs file, the client's key, the remote window's model.
@MainActor
final class RemoteMacTests: XCTestCase {
    private var dir: URL!

    override func setUpWithError() throws {
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("remote-macs-\(UUID().uuidString)")
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: dir)
    }

    private func mac(_ id: String, host: String = "studio.tail1234.ts.net", name: String = "Studio") -> RemoteMac {
        RemoteMac(id: id, name: name, endpoint: DaemonEndpoint(baseURL: URL(string: "http://\(host):47800")!,
                                                               token: "ccxd_\(id).secret", deviceId: id, macName: name))
    }

    func testPairedMacsAreKeptPrivatelyAndReplacedOnRepairing() throws {
        let file = dir.appendingPathComponent("remotes.json")
        let store = RemoteMacs(file: file)
        XCTAssertTrue(store.all.isEmpty)
        try store.save(mac("dev_a"))
        try store.save(mac("dev_b", host: "100.64.0.9", name: "Laptop"))
        XCTAssertEqual(RemoteMacs(file: file).all.map(\.id), ["dev_a", "dev_b"], "read back")

        let attrs = try FileManager.default.attributesOfItem(atPath: file.path)
        XCTAssertEqual((attrs[.posixPermissions] as? NSNumber)?.intValue, 0o600, "only this user")
        let dirAttrs = try FileManager.default.attributesOfItem(atPath: dir.path)
        XCTAssertEqual((dirAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o700)

        // Pairing again with the same Mac gives a new device id: the old entry for that address goes.
        try store.save(mac("dev_c"))
        XCTAssertEqual(store.all.map(\.id), ["dev_b", "dev_c"])
        store.remove("dev_b")
        XCTAssertEqual(RemoteMacs(file: file).all.map(\.id), ["dev_c"])
        XCTAssertEqual(store.mac("dev_c")?.host, "studio.tail1234.ts.net")
    }

    func testRemoteClientUsesItsDeviceKeyAndAddress() async throws {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test-nonexistent", "CCX_PORT": "47993"])
        let remote = mac("dev_a").endpoint
        let client = MacDaemonClient(config: config, remote: remote)
        XCTAssertEqual(client.token, "ccxd_dev_a.secret", "the device key, not this Mac's token file")
        XCTAssertEqual(client.label, "studio.tail1234.ts.net:47800")
        let req = try XCTUnwrap(client.ptyRequest(.thread("thr_1"), cols: 80, rows: 24))
        XCTAssertEqual(req.url?.host(), "studio.tail1234.ts.net")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer ccxd_dev_a.secret")
        XCTAssertEqual(MacDaemonClient(config: config).label, "127.0.0.1:47993")
    }

    func testRemoteWindowKeepsItsOwnTabsAndInstallsNothing() async throws {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47992"])
        let api = FakeAPI()
        func model(_ remote: RemoteMac?) -> AppModel {
            let daemon = DaemonManager(config: config, api: api, bundled: nil, defaults: defaults)
            daemon.remoteName = remote?.name
            return AppModel(config: config, api: api, daemon: daemon, defaults: defaults, remote: remote)
        }
        let local = model(nil)
        let studio = model(mac("dev_a"))
        local.open(.thread("thr_local"))
        studio.open(.thread("thr_remote"))
        XCTAssertEqual(model(nil).tabs.tabs, [.thread("thr_local")])
        XCTAssertEqual(model(mac("dev_a")).tabs.tabs, [.thread("thr_remote")], "kept per Mac")
        XCTAssertFalse(studio.canRevealInFinder)
        XCTAssertTrue(local.canRevealInFinder)

        // Another Mac's daemon is only checked: never set up from here.
        await studio.daemon.start()
        XCTAssertEqual(studio.daemon.phase, .ready)
        XCTAssertEqual(api.calls.filter { $0 == "health" }.count, 1)
        api.error = DaemonClientError.http(status: 503, code: nil, message: nil)
        await studio.daemon.start()
        guard case .unavailable(let why) = studio.daemon.phase else { return XCTFail("\(studio.daemon.phase)") }
        XCTAssertTrue(why.contains("Studio"), why)
        XCTAssertTrue(studio.daemon.foldersNeedingAccess.isEmpty, "its privacy prompts are answered there")
    }

    func testAnotherWindowsOverlayHoldsTheKeyboardToo() {
        let capture = InputCapture()
        let owner = NSObject()
        var open = false
        var released = 0
        capture.register(owner, captured: { open }, release: { _, _ in released += 1 })
        XCTAssertFalse(capture.isCaptured)
        open = true
        capture.refresh()
        XCTAssertTrue(capture.isCaptured)
        open = false
        capture.refresh()
        XCTAssertFalse(capture.isCaptured)
        XCTAssertEqual(released, 1, "told when the capture ends")
    }

    func testRemoteNotificationsNameTheMac() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let n = Notifier()
        n.titlePrefix = "Studio"
        n.isWindowKey = { false }
        n.handle(.daemon(.threadStatus(threadId: "thr_1", status: .idle)), statusBefore: .working, store: store)
        XCTAssertTrue(n.posted.last?.title.hasPrefix("Studio: ") == true, n.posted.last?.title ?? "none")
    }
}
