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

        // Pairing again with the same Mac (same id) replaces its key; another entry for the same address goes too.
        var again = mac("dev_a")
        again.endpoint.token = "ccxd_new.secret"
        try store.save(again)
        XCTAssertEqual(store.all.map(\.id), ["dev_b", "dev_a"])
        XCTAssertEqual(store.mac("dev_a")?.endpoint.token, "ccxd_new.secret")
        try store.save(mac("dev_c"))
        XCTAssertEqual(store.all.map(\.id), ["dev_b", "dev_c"])
        store.remove("dev_b")
        XCTAssertEqual(RemoteMacs(file: file).all.map(\.id), ["dev_c"])
        XCTAssertEqual(store.mac("dev_c")?.host, "studio.tail1234.ts.net")
    }

    func testAppTransportSecurityAllowsBothTailscalePairingAddresses() throws {
        // Check the built app. URLSession otherwise rejects the request before the daemon sees it.
        let ats = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any])
        XCTAssertNotEqual(ats["NSAllowsArbitraryLoads"] as? Bool, true)
        let domains = try XCTUnwrap(ats["NSExceptionDomains"] as? [String: [String: Any]])
        XCTAssertEqual(Set(domains.keys), ["100.64.0.0/10", "ts.net"])
        XCTAssertEqual(domains["100.64.0.0/10"]?["NSExceptionAllowsInsecureHTTPLoads"] as? Bool, true)
        XCTAssertEqual(domains["ts.net"]?["NSExceptionAllowsInsecureHTTPLoads"] as? Bool, true)
        XCTAssertEqual(domains["ts.net"]?["NSIncludesSubdomains"] as? Bool, true)
    }

    /// Try Again keeps the page that says why, until the other Mac answers.
    func testTryingAgainKeepsTheReasonOnScreen() async {
        let api = FakeAPI()
        api.error = URLError(.timedOut)
        let daemon = DaemonManager(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47992"]), api: api,
                                   bundled: nil, defaults: scratchDefaults())
        daemon.remoteName = "Studio"
        await daemon.start()
        guard case .unavailable = daemon.phase else { return XCTFail("\(daemon.phase)") }
        XCTAssertFalse(daemon.retrying)
        api.error = nil
        api.healthDelay = .milliseconds(200)
        let again = Task { await daemon.start() }
        while !daemon.retrying { await Task.yield() }
        guard case .unavailable = daemon.phase else { return XCTFail("\(daemon.phase)") }
        await again.value
        XCTAssertEqual(daemon.phase, .ready)
        XCTAssertFalse(daemon.retrying)
    }

    func testNoAnswerIsNoFailure() async throws {
        let api = FakeAPI()
        api.error = URLError(.timedOut)
        let store = MacStore(api: api)
        store.load(api.snapshot)
        guard case .unanswered(let why) = await store.deleteThreadWithReceipt("thr_1", choices: .defaults).result else { return XCTFail() }
        XCTAssertEqual(why, "No answer yet, so it may still be under way. The thread leaves the sidebar when it's deleted.")
        let thread = await store.newThread(projectId: "prj_1", kind: .claude)
        XCTAssertNil(thread)
        XCTAssertEqual(store.toast?.message, "No answer yet, so it may still be under way. The thread appears in the sidebar when it's ready.")
        api.error = URLError(.cannotConnectToHost)
        guard case .failed = await store.deleteThreadWithReceipt("thr_1", choices: .defaults).result else { return XCTFail() }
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

    /// Settings binds this Mac's window only: what it changes must show in another Mac's open window too.
    func testLayoutSettingsApplyToEveryOpenWindow() {
        let defaults = scratchDefaults()
        let settings = TerminalSettings(defaults: defaults)
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let here = AppModel(config: config, api: FakeAPI(), defaults: defaults, settings: settings)
        let studio = AppModel(config: config, api: FakeAPI(), defaults: defaults, remote: mac("dev_a"), settings: settings)
        XCTAssertFalse(studio.drawerOnRight)
        here.drawerOnRight = true
        here.compactBackground = true
        XCTAssertTrue(studio.drawerOnRight)
        XCTAssertTrue(studio.compactBackground)
        studio.drawerOnRight = false
        XCTAssertFalse(here.drawerOnRight, "the drawer's own button in the other window")
        XCTAssertTrue(TerminalSettings(defaults: defaults).compactBackground, "kept")
    }

    func testAnOverlayHoldsOnlyItsOwnWindowsKeyboard() {
        let capture = InputCapture()
        func window() -> (NSWindow, NSView) {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 100), styleMask: [.titled], backing: .buffered, defer: true)
            let v = NSView(frame: w.contentLayoutRect)
            w.contentView = v
            return (w, v)
        }
        let (mainWindow, mainTerminal) = window()
        let (studioWindow, studioTerminal) = window()
        let owner = NSObject()
        var studioSheet = false
        var mainSheet = false
        var released = 0
        capture.modelWindow = { mainWindow }
        capture.modelCaptured = { mainSheet }
        capture.register(owner, window: { studioWindow }, captured: { studioSheet }, release: { _, _ in released += 1 })
        XCTAssertTrue(capture.allowsInput(to: mainTerminal))
        studioSheet = true
        capture.refresh()
        XCTAssertFalse(capture.allowsInput(to: studioTerminal), "its own window")
        XCTAssertTrue(capture.allowsInput(to: mainTerminal), "the other window keeps typing")
        studioSheet = false
        mainSheet = true
        capture.refresh()
        XCTAssertFalse(capture.allowsInput(to: mainTerminal))
        XCTAssertTrue(capture.allowsInput(to: studioTerminal))
        mainSheet = false
        capture.refresh()
        XCTAssertEqual(released, 1, "told when a capture ends")
        withExtendedLifetime((mainWindow, studioWindow, owner)) {}
    }

    func testEachWindowKeepsItsOwnChatAndExpansionState() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47990"])
        let api = FakeAPI()
        func model(_ remote: RemoteMac?) -> AppModel {
            AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                     defaults: defaults, remote: remote)
        }
        XCTAssertEqual(AppModel.stateKey("ccx.chatThreads", nil), "ccx.chatThreads", "this Mac's key as before")
        XCTAssertEqual(AppModel.stateKey("ccx.chatThreads", mac("mac-1")), "ccx.chatThreads.remote.mac-1")
        defaults.set(["thr_local"], forKey: "ccx.chatThreads")
        defaults.set(["thr_remote"], forKey: "ccx.chatThreads.remote.mac-1")
        XCTAssertTrue(model(nil).chatThreads == ["thr_local"])
        XCTAssertTrue(model(mac("mac-1")).chatThreads == ["thr_remote"])
    }

    #if DEBUG
    /// Another Mac that sleeps is out of reach: its window does not say that a background service hangs.
    func testAnotherMacThatStopsAnsweringIsNotCalledAStalledService() async {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47990"])
        for remote in [nil, mac("mac-1")] {
            let api = FakeAPI()
            let daemon = DaemonManager(config: config, api: api, bundled: nil, defaults: defaults)
            daemon.remoteName = remote?.name
            let model = AppModel(config: config, api: api, daemon: daemon, defaults: defaults, remote: remote)
            await daemon.start()
            api.silent = true
            let run = Task { await model.store.run() }
            while !model.store.isConnected { try? await Task.sleep(for: .milliseconds(5)) }
            model.store.debugMarkStalled()
            let notices = WindowNotice.present(model)
            XCTAssertEqual(notices.contains(.stalled), remote == nil)
            XCTAssertEqual(notices.contains(.reconnecting), remote != nil)
            model.store.stop()
            run.cancel()
            await run.value
        }
    }
    #endif

    /// Removed on the other Mac: said at the first refused request, not after the address was blocked for retrying.
    func testAKeyTheOtherMacRefusesMeansThisMacWasRemoved() async {
        let api = FakeAPI()
        api.error = DaemonClientError.http(status: 401, code: nil, message: nil)
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47990"])
        let defaults = scratchDefaults()
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                             defaults: defaults, remote: mac("mac-1"))
        XCTAssertFalse(model.remoteRevoked)
        await model.store.run()
        XCTAssertTrue(model.remoteRevoked)
        XCTAssertEqual(api.calls.filter { $0 == "state" }.count, 1, "not asked again")
    }

    /// Connect to Another Mac runs the iPhone's pairing flow: what it says must fit a Mac.
    func testPairingProblemsNameThisMacNotAnIPhone() async {
        let failures: [PairingFailure] = [.invalidCode, .noAddress, .tailscaleOff(tried: ["studio"]), .unreachable(tried: ["studio"]),
                                          .wrongCode, .codeExpired, .denied, .rateLimited, .wrongMac, .fromThisMac, .otherAccount]
        for failure in failures {
            XCTAssertFalse((failure.title + failure.message).contains("iPhone"), "\(failure)")
        }
        XCTAssertTrue(PairingFailure.tailscaleOff(tried: []).message.contains("this Mac isn't connected"))
        XCTAssertEqual(PairingFailure.fromThisMac.title, "That's this Mac's own link")
        XCTAssertTrue(PairingFailure.fromThisMac.message.contains("on that Mac, copy its link and paste it here"))

        struct Approves: PairingAPI {
            func claim(baseURL: URL, code: String, deviceName: String) async throws -> PairingClaimResponse {
                Fixtures.decode(PairingClaimResponse.self, ["claimId": "c", "expiresAt": 9_999_999_999_999, "fingerprint": "f",
                                                            "pollToken": "p", "status": "pending"])
            }
            func poll(baseURL: URL, pollToken: String) async throws -> PairingPollResponse {
                Fixtures.decode(PairingPollResponse.self, ["deviceId": "dev_a", "expiresAt": 9_999_999_999_999, "fingerprint": "f",
                                                           "status": "approved", "token": "t"])
            }
        }
        let flow = PairingFlow(api: Approves(), pollInterval: .milliseconds(1))
        flow.onApproved = { _ in throw URLError(.cannotWriteToFile) }
        await flow.run(PairingTarget(code: "K7Q2-M9XD", hosts: ["studio.tail1234.ts.net"]), deviceName: "Laptop")
        XCTAssertEqual(flow.phase, .failed(.other("Paired, but this Mac couldn't save the key. Pair again.")))
    }

    func testWhoHoldsATerminalsSizeInAnotherMacsWindow() {
        let studio = mac("dev_a")
        func client(_ device: String?, remote: Bool) -> TerminalClient {
            TerminalClient(clientID: "c", cols: 80, deviceID: device, remote: remote, role: .primary, rows: 24)
        }
        XCTAssertEqual(SizeControlChip.holder(client(nil, remote: false), on: studio), "Studio's own window", "not a window on this Mac")
        XCTAssertEqual(SizeControlChip.holder(client("dev_phone", remote: true), on: studio), "another device")
        XCTAssertEqual(SizeControlChip.holder(client("dev_a", remote: true), on: studio), "another window on this Mac")
    }

    func testLinksInAnotherMacsTerminalOpenThere() {
        let host = "studio.tail1234.ts.net"
        XCTAssertEqual(TerminalSession.linkToOpen("http://localhost:3000/a?b=1", remoteHost: host)?.absoluteString,
                       "http://studio.tail1234.ts.net:3000/a?b=1")
        XCTAssertEqual(TerminalSession.linkToOpen("http://127.0.0.1:5173", remoteHost: host)?.host(), host)
        XCTAssertEqual(TerminalSession.linkToOpen("https://example.com/x", remoteHost: host)?.absoluteString, "https://example.com/x")
        XCTAssertNil(TerminalSession.linkToOpen("file:///Applications/Calculator.app", remoteHost: host), "never a local file")
        XCTAssertEqual(TerminalSession.linkToOpen("http://localhost:3000", remoteHost: nil)?.host(), "localhost", "this Mac: as is")
        XCTAssertNil(TerminalSession.linkToOpen("file:///tmp/x.txt", remoteHost: nil), "a file is shown, not opened")
        XCTAssertNil(TerminalSession.linkToOpen("file:///tmp/Evil.app%20", remoteHost: nil))
        XCTAssertNil(TerminalSession.linkToOpen("javascript:alert(1)", remoteHost: nil))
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

    // MARK: Files on another Mac

    private func stubbedRemoteClient() -> MacDaemonClient {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test-nonexistent", "CCX_PORT": "47991"])
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [StubProtocol.self]
        let session = URLSession(configuration: c)
        let client = MacDaemonClient(config: config, remote: mac("dev_a").endpoint, session: session)
        client.uploadSessionOverride = session
        StubProtocol.requests = []
        return client
    }

    func testUploadAndListGoToTheOtherMacWithItsKey() async throws {
        let client = stubbedRemoteClient()
        StubProtocol.handler = { req in
            if req.url?.path == "/v1/uploads" { return (201, Data(#"{"path":"/Users/x/.ccx/uploads/thr_1/1-ab/shot 1.png","name":"shot 1.png","size":3}"#.utf8)) }
            return (200, Data(#"{"path":"/Users/x","home":"/Users/x","truncated":false,"entries":[{"name":"code","kind":"dir"},{"name":"a.txt","kind":"file","size":1}]}"#.utf8))
        }
        let file = dir.appendingPathComponent("shot 1.png")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data([1, 2, 3]).write(to: file)
        let path = try await client.upload(file, threadId: "thr_1")
        XCTAssertEqual(path, "/Users/x/.ccx/uploads/thr_1/1-ab/shot 1.png")
        let up = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(up.httpMethod, "POST")
        XCTAssertEqual(up.url?.host(), "studio.tail1234.ts.net")
        let items = URLComponents(url: up.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(items.first { $0.name == "name" }?.value, "shot 1.png")
        XCTAssertEqual(items.first { $0.name == "threadId" }?.value, "thr_1")
        XCTAssertEqual(up.value(forHTTPHeaderField: "Authorization"), "Bearer ccxd_dev_a.secret")
        // Not through a session of its own: the connections this client has open.
        let stub = client.uploadSessionOverride
        client.uploadSessionOverride = nil
        let kept = try await client.upload(file, threadId: "thr_1", onKeptConnection: true)
        client.uploadSessionOverride = stub
        XCTAssertEqual(kept, path)

        let listing = try await client.listFolder("~", hidden: true)
        XCTAssertEqual(listing.entries.map(\.name), ["code", "a.txt"])
        let list = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(list.url?.path, "/v1/fs/list")
        let q = URLComponents(url: list.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(q.first { $0.name == "path" }?.value, "~")
        XCTAssertEqual(q.first { $0.name == "hidden" }?.value, "1")

        StubProtocol.handler = { _ in (413, Data(#"{"error":{"code":"payload_too_large","message":"uploads are at most 52428800 bytes"}}"#.utf8)) }
        do {
            _ = try await client.upload(file, threadId: nil)
            XCTFail("413")
        } catch let error as DaemonClientError {
            XCTAssertEqual(error.status, 413)
        }
    }

    func testPastingOnAnotherMacSendsFilesAndImagesNotText() throws {
        let view = CcxTerminalView(frame: CGRect(x: 0, y: 0, width: 300, height: 100))
        let board = NSPasteboard(name: NSPasteboard.Name("ccx-test-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        XCTAssertFalse(view.pasteUploadsIfRemote(board), "this Mac's terminal: pasted as usual")

        var sent: [[URL]] = []
        view.uploader = { urls in sent.append(urls); return urls.map { "/remote/\($0.lastPathComponent)" } }
        board.clearContents()
        board.setString("just text", forType: .string)
        XCTAssertFalse(view.pasteUploadsIfRemote(board), "text is typed, not sent")

        board.clearContents()
        let image = NSImage(size: NSSize(width: 4, height: 4))
        image.lockFocus(); NSColor.red.setFill(); NSRect(x: 0, y: 0, width: 4, height: 4).fill(); image.unlockFocus()
        board.writeObjects([image])
        XCTAssertTrue(view.pasteUploadsIfRemote(board), "a screenshot goes to the other Mac")
        XCTAssertNotNil(TerminalDrop.pastedImagePNG(board))

        board.clearContents()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("notes.txt")
        try "x".write(to: file, atomically: true, encoding: .utf8)
        board.writeObjects([file as NSURL])
        XCTAssertTrue(view.pasteUploadsIfRemote(board), "copied files too")
    }
}
