import SwiftUI
import XCTest
@testable import Ccx

/// The info panel (⌘B): what it reads and when, and that it fits its narrowest width.
@MainActor
final class InspectorTests: XCTestCase {
    private static let changes: [String: Any] = [
        "folder": "/Users/me/work/shop", "branch": "feature/login", "base": "main", "readAt": 1_000,
        "files": [["path": "src/checkout/very/deep/folder/LoginStep.tsx", "added": 820, "removed": 71, "uncommitted": true],
                  ["path": "src/login.ts", "added": 40, "removed": 0], ["path": "assets/logo.png"]],
        "fileCount": 12, "added": 8_402, "removed": 71, "uncommitted": ["files": 3, "added": 40, "removed": 2],
    ]

    private func changes(_ extra: [String: Any] = [:]) -> ThreadChanges {
        Fixtures.decode(ThreadChanges.self, Self.changes.merging(extra) { $1 })
    }

    private func makeModel(_ api: FakeAPI, remote: RemoteMac? = nil, thread extra: [String: Any] = [:]) -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: api, defaults: scratchDefaults(), remote: remote)
        let thread = Fixtures.threadJSON(status: "working", extra: ["worktreePath": "/Users/me/work/.ccx-worktrees/shop/feature-login",
                                                                    "branch": "feature/login"].merging(extra) { $1 })
        model.store.load(try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [thread, Fixtures.threadJSON(id: "thr_2")]))))
        model.open(.thread("thr_1"))
        return model
    }

    private func window(_ model: AppModel) -> NSWindow {
        let host = NSHostingView(rootView: InspectorView().environment(model).environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 260, height: 620), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        return window
    }

    private func settle(_ window: NSWindow) async {
        for _ in 0..<10 {
            window.contentView?.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    private func reads(_ api: FakeAPI) -> [String] { api.calls.filter { $0.hasPrefix("changes") } }

    func testChangesAreReadWhileThePanelIsOpenAndWhenATurnEnds() async {
        let api = FakeAPI()
        api.healthResult = HealthInfo(version: "1", capabilities: ["thread.changes"])
        api.changesResult = changes()
        let model = makeModel(api)
        await model.daemon.refreshHealth()
        let window = window(model)
        await settle(window)
        XCTAssertEqual(reads(api), [], "closed")
        model.toggleAgentsPanel()
        await settle(window)
        XCTAssertEqual(reads(api), ["changes thr_1"])
        XCTAssertEqual(model.changes.answers["thr_1"]?.fileCount, 12)
        model.store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        await settle(window)
        XCTAssertEqual(reads(api).count, 2, "the turn ended")
        model.open(.thread("thr_2"))
        await settle(window)
        XCTAssertEqual(reads(api).last, "changes thr_2")
        model.toggleAgentsPanel()
        model.store.apply(.threadStatus(threadId: "thr_2", status: .working))
        await settle(window)
        XCTAssertEqual(reads(api).count, 3)
        window.close()
    }

    func testAnOlderDaemonIsNotAsked() async {
        let api = FakeAPI(), model = makeModel(api)
        await model.daemon.refreshHealth()
        model.toggleAgentsPanel()
        let window = window(model)
        await settle(window)
        XCTAssertEqual(reads(api), [])
        window.close()
    }

    func testAnswersStayUntilANewerOneComes() async {
        let api = FakeAPI(), model = ThreadChangesModel(api: api)
        api.changesResult = changes(["readAt": 5, "fileCount": 5])
        await model.load("a")
        api.changesResult = changes(["readAt": 4, "fileCount": 4])
        await model.load("a")
        XCTAssertEqual(model.answers["a"]?.fileCount, 5, "overtaken")
        api.error = DaemonClientError.http(status: 500, code: "internal", message: "git diff timed out")
        await model.load("a")
        XCTAssertEqual(model.answers["a"]?.fileCount, 5)
        XCTAssertEqual(model.failed, ["a"])
        api.error = nil
        api.changesResult = nil
        await model.load("a")
        XCTAssertNil(model.answers["a"], "no repository any more")
        XCTAssertEqual(model.failed, [])
    }

    func testChangesInWords() {
        XCTAssertEqual(changes().summary, "12 files vs main · 3 not committed")
        XCTAssertEqual(changes(["fileCount": 1, "uncommitted": ["files": 0, "added": 0, "removed": 0]]).summary, "1 file vs main")
        var json = Self.changes
        json["base"] = nil
        XCTAssertEqual(Fixtures.decode(ThreadChanges.self, json).summary, "12 files not committed")
        XCTAssertTrue(changes(["partial": true]).details.contains("at least"))
        XCTAssertFalse(changes(["fileCount": 0]).isEmpty, "work undone back to the base is still not committed")
        XCTAssertTrue(changes(["fileCount": 0, "uncommitted": ["files": 0, "added": 0, "removed": 0]]).isEmpty)
    }

    func testServersNameTheirTerminalAndFollowTheMac() throws {
        let terminal = Fixtures.decode(AuxTerminal.self, ["id": "trm_1", "threadId": "thr_1", "title": "web", "cwd": "/", "createdAt": 1,
                                                          "ports": [5173], "command": "pnpm dev"])
        XCTAssertEqual(ThreadServer.list(ports: [5173, 8080, 52_000], terminals: [terminal]),
                       [ThreadServer(port: 5173, command: "pnpm dev"), ThreadServer(port: 8080, command: nil)])
        XCTAssertEqual(makeModel(FakeAPI()).portAddress(5173), "localhost:5173")
        let endpoint = DaemonEndpoint(baseURL: URL(string: "http://studio.tail1234.ts.net:47800")!, token: "t")
        let remote = makeModel(FakeAPI(), remote: RemoteMac(id: "mac-1", name: "studio", endpoint: endpoint))
        XCTAssertEqual(remote.portAddress(5173), "studio.tail1234.ts.net:5173")
        XCTAssertFalse(remote.canRevealInFinder)
    }

    /// Everything at once, at the narrowest width: nothing asks for more room than the panel has.
    func testFitsItsNarrowestWidth() async throws {
        let api = FakeAPI()
        api.healthResult = HealthInfo(version: "1", capabilities: ["thread.changes"])
        api.changesResult = changes(["branch": "feature/a-branch-name-nobody-would-type-twice"])
        let model = makeModel(api, thread: ["ports": [3000, 4000, 5173, 6006, 8080, 8443, 9229]])
        for (i, status) in ["running", "starting", "done", "failed"].enumerated() {
            model.store.apply(.agentUpserted(Fixtures.decode(Agent.self, [
                "id": "a\(i)", "threadId": "thr_1", "sessionId": "s", "kind": i == 1 ? "shell" : "subagent",
                "label": "Check the checkout flow in the embedded shop \(i)", "startedAt": Int(Date.now.timeIntervalSince1970 * 1000) - 95_000,
                "endedAt": i > 1 ? Int(Date.now.timeIntervalSince1970 * 1000) : nil, "status": status,
            ].compactMapValues { $0 })))
        }
        await model.daemon.refreshHealth()
        model.toggleAgentsPanel()
        let window = window(model)
        await settle(window)
        XCTAssertNotNil(model.changes.answers["thr_1"])
        let smallest = NSHostingController(rootView: InspectorView().environment(model)).sizeThatFits(in: NSSize(width: 1, height: 620))
        XCTAssertGreaterThan(smallest.width, 100, "measures the rows, not only the scroll view")
        XCTAssertLessThanOrEqual(smallest.width, 260)
        window.close()
    }
}
