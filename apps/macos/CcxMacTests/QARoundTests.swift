import XCTest
@testable import Ccx

// QA round (docs/api-changes-2026-12.md "QA round", "Branches", "Workspaces"): the Mac's view models and API calls.

final class ErrorTextTests: XCTestCase {
    func testIdsMoveToDetails() {
        let h = ErrorText.humanize(DaemonClientError.http(status: 409, code: "conflict",
                                                          message: "no claude session yet in thr_01J9ABCDEF"))
        XCTAssertFalse(h.sentence.contains("thr_"), h.sentence)
        XCTAssertTrue(h.sentence.hasPrefix("No claude session yet"))
        XCTAssertTrue(h.details?.contains("thr_01J9ABCDEF") == true)
        XCTAssertTrue(h.details?.contains("HTTP 409") == true)
    }

    func testNotFoundBecomesASentence() {
        XCTAssertEqual(ErrorText.humanize("thread thr_x1 not found").sentence, "This thread no longer exists.")
    }

    func testStatusWithoutMessage() {
        let h = ErrorText.humanize(DaemonClientError.http(status: 503, code: nil, message: nil))
        XCTAssertTrue(h.sentence.contains("waiting"))
    }

    func testConnectionRefused() {
        XCTAssertTrue(ErrorText.humanize(URLError(.cannotConnectToHost)).sentence.contains("background service"))
    }
}

final class MacEventDecodingTests: XCTestCase {
    func testPairingRequestedAndResolved() {
        let claim: [String: Any] = ["id": "pai_1", "deviceName": "Alex's iPhone", "status": "pending", "createdAt": 1, "expiresAt": 2,
                                    "peer": ["address": "100.64.0.9", "local": false, "node": "iphone"]]
        guard case .pairingRequested(let c)? = WireCompat.decodeMacEvent(Fixtures.event("pairing.requested", payload: ["claim": claim])) else {
            return XCTFail("pairing.requested")
        }
        XCTAssertEqual(c.deviceName, "Alex's iPhone")
        var done = claim
        done["status"] = "approved"
        guard case .pairingResolved(let r, _)? = WireCompat.decodeMacEvent(Fixtures.event("pairing.resolved", payload: ["claim": done])) else {
            return XCTFail("pairing.resolved")
        }
        XCTAssertEqual(r.status, .approved)
    }

    func testRecoveryAndWorktrees() {
        let rec: [String: Any] = ["reason": "tmux_lost", "at": 5, "windowsRecreated": 2, "agentsInterrupted": 0,
                                  "stopped": [["threadId": "thr_1", "title": "fix cart", "processes": ["claude"], "wasWorking": true]],
                                  "resumable": [["threadId": "thr_1", "title": "fix cart", "sessionId": "s", "resumed": false]]]
        guard case .recovery(let r)? = WireCompat.decodeMacEvent(Fixtures.event("recovery", payload: ["recovery": rec])) else {
            return XCTFail("recovery")
        }
        XCTAssertEqual(r.stopped.first?.title, "fix cart")
        XCTAssertTrue(RecoveryBanner.summary(r).contains("fix cart (Claude, mid-reply)"))
        let wt: [String: Any] = ["projectId": "prj_1", "path": "/tmp/shop-feature", "branch": "feature", "head": "abc",
                                 "ownedByCcx": false, "threadIds": []]
        guard case .projectWorktrees(let pid, let list)? = WireCompat.decodeMacEvent(
            Fixtures.event("project.worktrees", payload: ["projectId": "prj_1", "worktrees": [wt]])) else {
            return XCTFail("project.worktrees")
        }
        XCTAssertEqual(pid, "prj_1")
        XCTAssertEqual(list.first?.branch, "feature")
    }

    func testOrdinaryEventsStillReachTheSharedReducer() {
        let e = WireCompat.decodeMacEvent(Fixtures.event("thread.status", payload: ["threadId": "thr_1", "status": "working"]))
        guard case .daemon(.threadStatus(let id, .working))? = e else { return XCTFail("\(String(describing: e))") }
        XCTAssertEqual(id, "thr_1")
    }
}

@MainActor
final class QAStoreTests: XCTestCase {
    private func claim(_ id: String, status: String = "pending") -> PairingClaim {
        Fixtures.decode(PairingClaim.self, ["id": id, "deviceName": "Phone \(id)", "status": status, "createdAt": 1, "expiresAt": 2,
                                            "peer": ["address": "100.64.0.9", "local": false]])
    }

    func testPairingClaimsComeAndGo() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.apply(MacEvent.pairingRequested(claim("a")))
        store.apply(MacEvent.pairingRequested(claim("b")))
        XCTAssertEqual(store.pairingClaims.map(\.id), ["a", "b"])
        store.apply(MacEvent.pairingResolved(claim("a", status: "denied"), device: nil))
        XCTAssertEqual(store.pairingClaims.map(\.id), ["b"])
        api.decision = Fixtures.decode(PairingDecisionResponse.self, ["claim": ["id": "b", "deviceName": "Phone b", "status": "approved",
                                                                                 "createdAt": 1, "expiresAt": 2,
                                                                                 "peer": ["address": "x", "local": false]],
                                                                       "device": ["id": "dev_1", "name": "Phone b", "createdAt": 3]])
        let r = await store.decidePairing("b", approve: true)
        XCTAssertEqual(r?.device?.id, "dev_1")
        XCTAssertTrue(store.pairingClaims.isEmpty)
        XCTAssertEqual(api.calls.last, "pairing approve b")
    }

    func testEventObserverSeesStatusBefore() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        var seen: [(ThreadStatus?, String)] = []
        store.onEvent = { e, before in if case .daemon(.threadStatus(let id, _)) = e { seen.append((before, id)) } }
        store.apply(MacEvent.daemon(.threadStatus(threadId: "thr_1", status: .working)))
        store.apply(MacEvent.daemon(.threadStatus(threadId: "thr_1", status: .idle)))
        XCTAssertEqual(seen.map(\.0), [.idle, .working])
    }

    func testWorktreesFromEventsAndIdleOnes() {
        let store = MacStore(api: FakeAPI())
        let busy = Fixtures.decode(ProjectWorktree.self, ["projectId": "prj_1", "path": "/a", "head": "1", "ownedByCcx": true, "threadIds": ["thr_1"]])
        let idle = Fixtures.decode(ProjectWorktree.self, ["projectId": "prj_1", "path": "/b", "head": "2", "ownedByCcx": false, "threadIds": []])
        store.apply(MacEvent.projectWorktrees(projectId: "prj_1", [busy, idle]))
        XCTAssertEqual(store.idleWorktrees(projectId: "prj_1").map(\.path), ["/b"])
    }

    func testDeleteWithChoicesSendsThemAndReturnsTheReceipt() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        api.deleteResult = Fixtures.decode(DeleteThreadResponse.self, [
            "threadId": "thr_1", "windowKilled": true, "worktreeRemoved": false, "branchDeleted": false,
            "worktree": ["path": "/tmp/wt/fix", "action": "keep", "reason": "kept"],
            "branch": ["name": "fix", "action": "keep", "reason": "unmerged"]])
        let (r, response) = await store.deleteThreadWithReceipt("thr_1", choices: DeleteRequestChoices(removeWorktree: false, deleteBranch: false))
        XCTAssertEqual(r, .deleted)
        XCTAssertEqual(api.calls.last, "deleteThread thr_1 force=false removeWorktree=false deleteBranch=false")
        let lines = DeletePreviewText.receipt(response!, repoPath: "/tmp/shop")
        XCTAssertTrue(DeletePreviewText.hasKeptWork(lines))
        XCTAssertTrue(lines.contains { $0.revealPath == "/tmp/wt/fix" })
        XCTAssertTrue(lines.last?.text.contains("not touched") == true)
    }

    func testWorktreeDirtyIsADecisionNotAFailure() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        api.error = DaemonClientError.http(status: 409, code: "worktree_dirty", message: "thr_1 has 2 uncommitted changes")
        let (r, _) = await store.deleteThreadWithReceipt("thr_1", choices: DeleteRequestChoices(removeWorktree: true))
        guard case .needsForce(let why) = r else { return XCTFail("\(r)") }
        XCTAssertFalse(why.contains("thr_1"))
    }
}

final class DeleteChoicesPlanTests: XCTestCase {
    private func preview(worktree: [String: Any]?, branch: [String: Any]?, lanes: [[String: Any]]? = nil,
                         processes: [[String: Any]] = [["pid": 1, "what": "claude", "command": "claude"]]) -> ThreadDeletePreview {
        var p: [String: Any] = ["threadId": "thr_1", "title": "Fix cart", "kind": "task", "closesTab": true, "processes": processes,
                                "mainRepoTouched": false, "conversationKept": true, "requiresForce": false, "childrenMovedToTopLevel": []]
        if let worktree { p["worktree"] = worktree }
        if let branch { p["branch"] = branch }
        if let lanes { p["lanes"] = lanes }
        return Fixtures.decode(ThreadDeletePreview.self, p)
    }

    func testCleanOwnedWorktreeAndUnmergedBranch() {
        let p = preview(worktree: ["path": "/wt/fix", "action": "remove", "owned": true, "defaultChecked": true, "dirtyFiles": 0],
                        branch: ["name": "fix", "action": "keep", "reason": "unmerged", "owned": true, "defaultChecked": false,
                                 "merged": false, "aheadBy": 2])
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertTrue(plan.worktreeChoice)
        XCTAssertTrue(plan.branchChoice)
        XCTAssertEqual(plan.branchNote(removeWorktree: true), "2 commits not merged")
        XCTAssertEqual(plan.branchNote(removeWorktree: false), "Kept with its folder.")
        XCTAssertFalse(plan.discardsChanges(removeWorktree: true))
        // A branch can't go while its folder stays.
        XCTAssertEqual(plan.choices(removeWorktree: false, deleteBranch: true), DeleteRequestChoices(removeWorktree: false, deleteBranch: false))
        XCTAssertEqual(plan.stopLines.first?.text, "Quits Claude. A reply in progress is interrupted.")
    }

    func testCommitsOnNoBranchNeedDiscard() {
        let p = preview(worktree: ["path": "/wt/fix", "action": "keep", "reason": "unmerged", "owned": true, "defaultChecked": false,
                                   "dirtyFiles": 0, "looseCommits": 2], branch: nil)
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertTrue(plan.worktreeChoice)
        XCTAssertFalse(plan.discardsChanges(removeWorktree: false))
        XCTAssertEqual(plan.choices(removeWorktree: true, deleteBranch: false).discardChanges, true)
        XCTAssertEqual(plan.discardTitle, "Discard Commits and Delete")
        XCTAssertEqual(plan.looseCommitsNote(2, removing: true), "2 commits are on no branch and will be lost")
        XCTAssertEqual(plan.looseCommitsNote(1, removing: false), "1 commit is on no branch — kept unless you check this")
        XCTAssertNil(plan.looseCommitsNote(nil, removing: true))
    }

    func testDirtyWorktreeNeedsDiscard() {
        let p = preview(worktree: ["path": "/wt/fix", "action": "keep", "reason": "dirty", "owned": true, "defaultChecked": false, "dirtyFiles": 3],
                        branch: nil)
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertTrue(plan.discardsChanges(removeWorktree: true))
        XCTAssertEqual(plan.choices(removeWorktree: true, deleteBranch: false).discardChanges, true)
        XCTAssertNil(plan.choices(removeWorktree: false, deleteBranch: false).discardChanges)
    }

    func testNotOwnedItemsAreLinesNotCheckboxes() {
        let p = preview(worktree: ["path": "/src/shop", "action": "keep", "reason": "main_repo", "owned": false],
                        branch: ["name": "main", "action": "keep", "reason": "not_owned", "owned": false], processes: [])
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertFalse(plan.worktreeChoice)
        XCTAssertFalse(plan.branchChoice)
        XCTAssertNil(plan.choices(removeWorktree: true, deleteBranch: true).removeWorktree, "never asks to remove the project folder")
        XCTAssertEqual(plan.keptBranchLine(p.branch!).text, "Branch main kept — existing branch, not created by \(Brand.name).")
        XCTAssertNil(plan.keptFolderLine(p.worktree!).revealPath)
        XCTAssertEqual(plan.stopLines.first?.text, "Nothing is running in it right now.")
    }

    func testDirtyLaneDiscards() {
        let p = preview(worktree: nil, branch: nil, lanes: [["laneId": "lane_1", "path": "/ws/.worktrees/api-1", "repo": "api", "branch": "x",
                                                              "action": "keep", "branchAction": "keep", "defaultChecked": false,
                                                              "dirtyFiles": 1]])
        let plan = DeleteChoicesPlan(preview: p)
        XCTAssertFalse(plan.discardsChanges(removeWorktree: false))
        XCTAssertTrue(plan.discardsChanges(removeWorktree: false, lanes: ["lane_1"]))
        var c = DeleteRequestChoices()
        c.removeLanes = ["lane_1"]
        c.deleteLaneBranches = ["lane_1"]
        let body = try! JSONSerialization.jsonObject(with: JSONEncoder().encode(c.body!)) as! [String: Any]
        XCTAssertEqual(body["removeLanes"] as? [String], ["lane_1"])
        XCTAssertEqual(body["deleteLaneBranches"] as? [String], ["lane_1"])
    }

    func testProjectPreviewSaysTheFolderIsNotTouched() {
        let thread: [String: Any] = ["threadId": "thr_1", "title": "Fix", "kind": "task", "closesTab": true,
                                     "processes": [["pid": 1, "what": "claude", "command": "claude"], ["pid": 2, "what": "shell", "command": "/bin/zsh -l"]],
                                     "worktree": ["path": "/wt/dirty", "action": "keep", "reason": "dirty"],
                                     "mainRepoTouched": false, "conversationKept": true, "requiresForce": false, "childrenMovedToTopLevel": []]
        let p = Fixtures.decode(ProjectDeletePreview.self, ["projectId": "prj_1", "name": "shop", "repoPath": "/src/shop", "threads": [thread],
                                                            "removedPaths": ["/wt/clean"], "keptPaths": ["/wt/dirty"], "deletedBranches": ["done"],
                                                            "lanes": [], "mainRepoTouched": false, "requiresForce": true])
        let text = DeletePreviewText.projectLines(p).map(\.text).joined(separator: "\n")
        XCTAssertTrue(text.contains("Quits the Claude session"))
        XCTAssertTrue(text.contains("zsh -l"))
        XCTAssertTrue(text.contains("Removes the worktree folder /wt/clean"))
        XCTAssertTrue(text.contains("uncommitted changes"))
        XCTAssertTrue(text.contains("/src/shop and its files are not touched"))
        XCTAssertTrue(DeletePreviewText.projectLines(p).contains { $0.revealPath == "/wt/dirty" })
    }
}

@MainActor
final class ThreadHistoryTests: XCTestCase {
    private func response(_ lines: [Int]) -> HistorySearchResponse {
        Fixtures.decode(HistorySearchResponse.self, [
            "threadId": "thr_1", "query": "ERR", "regex": false, "lines": 1000, "truncated": false,
            "matches": lines.map { ["line": $0, "text": "npm ERR! \($0)", "ranges": [["start": 4, "end": 7]], "before": [], "after": []] },
            "position": ["threadId": "thr_1", "live": true, "offset": 0, "historySize": 960, "paneHeight": 40, "topLine": 960]])
    }

    func testSearchJumpsToTheNewestMatchAndCycles() async throws {
        let api = FakeAPI()
        api.historyResult = response([10, 20, 30])
        api.scrollResult = Fixtures.position(live: false, offset: 900)
        let h = ThreadHistory(threadId: "thr_1", api: api)
        h.debounce = .zero
        h.open()
        h.query = "ERR"
        h.search(immediately: true)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(h.matches.count, 3)
        XCTAssertEqual(h.current, 2, "the newest match first")
        XCTAssertEqual(h.countText, "3 of 3")
        XCTAssertTrue(api.calls.contains("scroll thr_1 line(30)"))
        h.next()
        XCTAssertEqual(h.current, 0, "wraps")
        h.previous()
        XCTAssertEqual(h.current, 2)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(h.isScrolledBack)
        h.close()
    }

    func testBadPatternIsASentence() async throws {
        let api = FakeAPI()
        api.historyError = DaemonClientError.http(status: 400, code: "bad_request", message: "invalid regular expression")
        let h = ThreadHistory(threadId: "thr_1", api: api)
        h.query = "(a"
        h.regex = true
        h.search(immediately: true)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(h.problem, "Invalid regular expression.")
        XCTAssertTrue(api.calls.last?.contains("regex=true") == true)
    }

    func testJumpToLive() async {
        let api = FakeAPI()
        let h = ThreadHistory(threadId: "thr_1", api: api)
        await h.jumpToLive()
        XCTAssertEqual(api.calls.last, "scroll thr_1 live")
        XCTAssertFalse(h.isScrolledBack)
    }

    private func polls(_ api: FakeAPI) -> Int { api.calls.filter { $0 == "scrollPosition thr_1" }.count }

    func testThePositionIsPolledOnlyWhileTheTerminalIsShown() async throws {
        let api = FakeAPI()
        let h = ThreadHistory(threadId: "thr_1", api: api)
        h.findOpen = true
        h.startPolling(interval: .milliseconds(20))
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertGreaterThan(polls(api), 2)
        h.isShown = false
        try await Task.sleep(for: .milliseconds(50))
        let hidden = polls(api)
        h.startPolling(interval: .milliseconds(20))
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(polls(api), hidden)
        h.isShown = true
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(polls(api), hidden + 1, "read at once when it is seen again")
        h.close()
    }

    func testATabScrolledBackElsewhereShowsItWhenItIsSeenAgain() async throws {
        let api = FakeAPI()
        let h = ThreadHistory(threadId: "thr_1", api: api)
        await h.refreshPosition()
        XCTAssertFalse(h.isScrolledBack)
        h.isShown = false
        api.scrollResult = Fixtures.position(live: false, offset: 40)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(polls(api), 1, "not read while nobody sees it")
        h.isShown = true
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(h.isScrolledBack, "Jump to Live is offered")
        h.isShown = false
    }

    /// Hidden and shown again while a read was under way: the stopped poll must not make room for a second one.
    func testStoppingAndStartingLeavesOnePoll() async throws {
        let api = FakeAPI()
        let h = ThreadHistory(threadId: "thr_1", api: api)
        h.findOpen = true
        for _ in 0..<5 {
            h.startPolling(interval: .milliseconds(20))
            await Task.yield()
            h.stopPolling()
        }
        h.startPolling(interval: .milliseconds(20))
        try await Task.sleep(for: .milliseconds(100))
        h.startPolling(interval: .milliseconds(20))
        h.stopPolling()
        try await Task.sleep(for: .milliseconds(50))
        let stopped = polls(api)
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(polls(api), stopped, "none is left that nothing can stop")
    }

    func testClosingATabEndsItsPolling() async throws {
        let api = FakeAPI()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: api, defaults: scratchDefaults())
        model.open(.thread("thr_1"))
        weak var history = model.history("thr_1")
        history?.open()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertGreaterThan(polls(api), 0)
        model.close(.thread("thr_1"))
        try await Task.sleep(for: .milliseconds(800))
        let closed = polls(api)
        XCTAssertLessThanOrEqual(closed, 1)
        XCTAssertNil(history, "gone with its tab")
        XCTAssertFalse(model.history("thr_1").findOpen)
    }

    func testPositionText() {
        XCTAssertTrue(ThreadHistory.linesBack(Fixtures.position(live: false, offset: 1234)).hasSuffix("234 lines back"))
        XCTAssertEqual(Fixtures.position(live: true).fraction, 1)
    }
}

final class QAClientRequestTests: XCTestCase {
    var client: MacDaemonClient!
    var home: URL!

    override func setUp() {
        home = FileManager.default.temporaryDirectory.appending(path: "ccx-qa-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try! "tok\n".write(to: home.appending(path: "token"), atomically: true, encoding: .utf8)
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [StubProtocol.self]
        client = MacDaemonClient(config: DaemonConfig.fromEnvironment(["CCX_HOME": home.path, "CCX_PORT": "47998"]),
                                 session: URLSession(configuration: c))
        StubProtocol.requests = []
    }

    override func tearDown() { try? FileManager.default.removeItem(at: home) }

    private func body(_ r: URLRequest) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: r.httpBody ?? Data())) as? [String: Any] ?? [:]
    }

    func testHistoryAndScroll() async throws {
        StubProtocol.handler = { r in
            if r.url!.path.hasSuffix("/history") {
                return (200, Fixtures.data(["threadId": "t", "query": "x", "regex": true, "lines": 1, "truncated": false, "matches": [],
                                            "position": ["threadId": "t", "live": true, "offset": 0, "historySize": 0, "paneHeight": 1, "topLine": 0]]))
            }
            return (200, Fixtures.data(["threadId": "t", "live": false, "offset": 3, "historySize": 10, "paneHeight": 5, "topLine": 7]))
        }
        _ = try await client.searchHistory(threadId: "t", query: HistoryQuery(text: "npm ERR", regex: true))
        let h = try XCTUnwrap(StubProtocol.requests.last)
        let items = URLComponents(url: h.url!, resolvingAgainstBaseURL: false)!.queryItems ?? []
        XCTAssertTrue(items.contains(URLQueryItem(name: "q", value: "npm ERR")))
        XCTAssertTrue(items.contains(URLQueryItem(name: "regex", value: "true")))
        let p = try await client.scroll(threadId: "t", to: .line(17))
        XCTAssertEqual(p.offset, 3)
        XCTAssertEqual(body(StubProtocol.requests.last!)["line"] as? Int, 17)
        _ = try await client.scroll(threadId: "t", to: .live)
        XCTAssertEqual(body(StubProtocol.requests.last!)["to"] as? String, "live")
    }

    func testDeleteChoicesTravelAsQueryAndLanesAsBody() async throws {
        StubProtocol.handler = { _ in (200, Fixtures.data(["threadId": "t", "windowKilled": true, "worktreeRemoved": true, "branchDeleted": false])) }
        _ = try await client.deleteThread(id: "t", choices: DeleteRequestChoices(removeWorktree: true, deleteBranch: false, discardChanges: true))
        var r = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(r.httpMethod, "DELETE")
        XCTAssertEqual(r.url?.query, "removeWorktree=true&deleteBranch=false&discardChanges=true")
        var lanes = DeleteRequestChoices()
        lanes.removeLanes = ["lane_1"]
        _ = try await client.deleteThread(id: "t", choices: lanes)
        r = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(body(r)["removeLanes"] as? [String], ["lane_1"])
        _ = try await client.deleteThread(id: "t", choices: .forced)
        XCTAssertEqual(StubProtocol.requests.last?.url?.query, "force=true")
    }

    func testWorktreeThreadBodies() async throws {
        StubProtocol.handler = { _ in (200, Fixtures.data(["thread": Fixtures.threadJSON()])) }
        _ = try await client.createWorktreeThread(projectId: "p", branch: .existing("origin/release"), agent: nil)
        var b = body(StubProtocol.requests.last!)
        XCTAssertEqual(b["branch"] as? String, "origin/release")
        XCTAssertEqual(b["useExistingBranch"] as? Bool, true)
        XCTAssertEqual(b["worktree"] as? Bool, true)
        XCTAssertNil(b["baseRef"])
        _ = try await client.createWorktreeThread(projectId: "p", branch: .new(name: "fix-login", base: "main", fetch: true), agent: nil)
        b = body(StubProtocol.requests.last!)
        XCTAssertEqual(b["baseRef"] as? String, "main")
        XCTAssertEqual(b["fetch"] as? Bool, true)
        XCTAssertNil(b["useExistingBranch"])
        _ = try await client.createThread(projectId: "p", kind: .terminal, inWorktree: "/src/shop-feature", agent: nil)
        b = body(StubProtocol.requests.last!)
        XCTAssertEqual(b["worktreePath"] as? String, "/src/shop-feature")
        XCTAssertEqual(b["kind"] as? String, "terminal")
        XCTAssertNil(b["worktree"])
    }

    func testPairingRoutes() async throws {
        StubProtocol.handler = { r in
            switch (r.httpMethod, r.url!.path) {
            case ("GET", "/v1/devices"): return (200, Fixtures.data(["devices": [["id": "dev_1", "name": "iPhone", "createdAt": 1]]]))
            case ("GET", "/v1/pairing/pending"): return (200, Fixtures.data(["claims": []]))
            default: return (200, Fixtures.data(["ok": true]))
            }
        }
        let devices = try await client.listDevices()
        XCTAssertEqual(devices.first?.name, "iPhone")
        try await client.revokeDevice(id: "dev_1")
        XCTAssertEqual(StubProtocol.requests.last?.httpMethod, "DELETE")
        XCTAssertEqual(StubProtocol.requests.last?.url?.path, "/v1/devices/dev_1")
        try await client.cancelPairing()
        XCTAssertEqual(StubProtocol.requests.last?.url?.path, "/v1/pairing")
        try await client.decidePermission(id: "prm_1", threadId: "t", inputDigest: "d", allow: true, message: nil)
        let b = body(StubProtocol.requests.last!)
        XCTAssertEqual(b["decision"] as? String, "allow")
        XCTAssertEqual(b["inputDigest"] as? String, "d")
        try await client.decidePermission(id: "prm_1", threadId: "t", inputDigest: "d", allow: false, message: nil)
        XCTAssertNil(body(StubProtocol.requests.last!)["message"], "Deny in a banner is not from a notification")
        try await client.decidePermission(id: "prm_1", threadId: "t", inputDigest: "d", allow: false, message: "No.")
        XCTAssertEqual(body(StubProtocol.requests.last!)["message"] as? String, "No.")
        XCTAssertNil(body(StubProtocol.requests.last!)["answers"], "an older daemon refuses what it does not know")
        try await client.answerQuestion(id: "prm_1", threadId: "t", inputDigest: "d", answers: ["Which database?": "Postgres"])
        let answer = body(StubProtocol.requests.last!)
        XCTAssertEqual(answer["decision"] as? String, "allow")
        XCTAssertEqual(answer["answers"] as? [String: String], ["Which database?": "Postgres"])
    }
}

@MainActor
final class PresentationRulesTests: XCTestCase {
    func testPairingCodeAndAdvice() {
        XCTAssertEqual(PairingModel.formattedCode("k7q2m9xd"), "K7Q2-M9XD")
        let r = Fixtures.decode(PairingReachability.self, [
            "ok": false, "listening": ["127.0.0.1"], "hosts": [],
            "tailscale": ["enabled": true, "installed": false, "running": false, "ips": [], "listening": false],
            "problems": [["code": "tailscale_missing", "message": "Tailscale is not installed"]]])
        let advice = PairingModel.advice(r)
        XCTAssertEqual(advice.first?.action, .downloadTailscale)
        let withoutCommand = Fixtures.decode(PairingReachability.self, [
            "ok": false, "listening": ["127.0.0.1", "100.64.0.1"], "hosts": [],
            "tailscale": ["enabled": true, "installed": false, "running": true, "ips": ["100.64.0.1"], "listening": true],
            "problems": []])
        XCTAssertEqual(PairingModel.advice(withoutCommand).first?.title, "Tailscale's command is missing")
        XCTAssertNotNil(PairingModel.qrImage("ccx-pair:v1:abc", size: 150))
    }

    func testExitStates() {
        let shell = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["lastExit": ["what": "shell", "code": 0, "at": 1]]))
        XCTAssertEqual(TabExitState.of(shell), .shellExited(code: 0))
        let resumable = Fixtures.thread(Fixtures.threadJSON(extra: ["lastExit": ["what": "claude", "reason": "prompt_input_exit", "at": 1],
                                                                    "resumable": true, "activeSessionId": "s1"]))
        XCTAssertEqual(TabExitState.of(resumable), .claudeEnded(sessionId: "s1", reason: "prompt_input_exit"))
        let failed = Fixtures.thread(Fixtures.threadJSON(extra: ["lastExit": ["what": "claude", "code": 1, "at": 1], "resumable": false]))
        XCTAssertEqual(TabExitState.of(failed), .claudeFailed(reason: "exit code 1"))
        XCTAssertNil(TabExitState.of(Fixtures.thread()))
    }

    func testBranchNames() {
        XCTAssertNil(BranchName.problem("feature/login"))
        XCTAssertNotNil(BranchName.problem("has space"))
        XCTAssertNotNil(BranchName.problem("a..b"))
        XCTAssertNotNil(BranchName.problem("-x"))
        XCTAssertNotNil(BranchName.problem("x.lock"))
        XCTAssertNotNil(BranchName.problem("x~1"))
        XCTAssertNil(BranchName.problem(""))
    }

    func testWorktreeFolderMatching() {
        XCTAssertEqual(WorktreeFolder.name(for: "feature/Login"), "feature-login")
        let owned = Fixtures.thread(Fixtures.threadJSON(extra: ["worktreePath": "/wt/shop/fix-login-ab12cd", "branch": "fix-login-redirect",
                                                                "ownsWorktree": true]))
        XCTAssertTrue(WorktreeFolder.mismatched(owned))
        let matching = Fixtures.thread(Fixtures.threadJSON(extra: ["worktreePath": "/wt/shop/fix-login-redirect-2", "branch": "fix-login-redirect",
                                                                   "ownsWorktree": true]))
        XCTAssertFalse(WorktreeFolder.mismatched(matching))
        let notOwned = Fixtures.thread(Fixtures.threadJSON(extra: ["worktreePath": "/src/shop", "branch": "main"]))
        XCTAssertFalse(WorktreeFolder.mismatched(notOwned))
    }

    func testBranchListOrderWithAnEmptyField() {
        let r = Fixtures.decode(ListBranchesResponse.self, [
            "projectId": "p", "defaultBranch": "main", "currentHead": "develop", "truncated": false,
            "branches": [["name": "fix", "isRemote": false, "commit": "1"], ["name": "develop", "isRemote": false, "commit": "2"],
                         ["name": "main", "isRemote": false, "commit": "3"], ["name": "origin/x", "isRemote": true, "commit": "4"]]])
        XCTAssertEqual(BranchPickerModel.emptyOrder(r).map(\.name), ["main", "develop", "fix", "origin/x"])
    }

    @MainActor
    func testBranchRowsOfferCreateOnlyForNewNames() {
        let picker = BranchPickerModel(projectId: "p", api: FakeAPI())
        picker.query = "fix"
        XCTAssertEqual(NewWorktreeSheet.rows(picker).last?.id, "c:fix")
        picker.query = "bad name"
        guard case .create(_, let problem)? = NewWorktreeSheet.rows(picker).last else { return XCTFail() }
        XCTAssertNotNil(problem)
        XCTAssertFalse(NewWorktreeSheet.rows(picker).last!.pickable)
    }

    @MainActor
    func testSidebarStatusIsShort() {
        let store = MacStore(api: FakeAPI())
        let t = Fixtures.thread(Fixtures.threadJSON(status: "needs_input"))
        XCTAssertEqual(SidebarStatus.text(t, store: store), "Needs your input")
        let shell = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["branch": "main"]))
        XCTAssertEqual(SidebarStatus.text(shell, store: store), "Shell · main")
    }
}

@MainActor
final class NotifierTests: XCTestCase {
    func testNotifiesOnlyWhenNotLookingAndOncePerPermission() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let n = Notifier()
        var key = true
        n.isWindowKey = { key }
        n.isOnScreen = { _ in true }
        n.handle(.daemon(.threadStatus(threadId: "thr_1", status: .needsInput)), statusBefore: .working, store: store)
        XCTAssertTrue(n.posted.isEmpty, "the window is key and shows the thread")
        key = false
        n.handle(.daemon(.threadStatus(threadId: "thr_1", status: .idle)), statusBefore: .working, store: store)
        XCTAssertEqual(n.posted.last?.kind, .finished)
        let perm = Fixtures.decode(PermissionRequest.self, ["id": "prm_1", "threadId": "thr_1", "toolName": "Bash", "toolInput": [:],
                                                            "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2])
        n.handle(.daemon(.permission(perm)), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(perm)), statusBefore: nil, store: store)
        XCTAssertEqual(n.posted.filter { $0.kind == .permission }.count, 1)
        XCTAssertEqual(n.posted.last?.title, "Claude wants to use Bash")
        func ask(_ id: String, _ tool: String, _ input: [String: Any]) {
            let p = Fixtures.decode(PermissionRequest.self, ["id": id, "threadId": "thr_1", "toolName": tool, "toolInput": input,
                                                             "summary": tool, "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2])
            n.handle(.daemon(.permission(p)), statusBefore: nil, store: store)
        }
        ask("prm_2", "AskUserQuestion", ["questions": [["question": "Which database?", "options": [["label": "Postgres"]]]]])
        XCTAssertEqual(n.posted.last?.title, "Claude has a question")
        XCTAssertEqual(n.posted.last?.body, "Fix login — Which database?")
        ask("prm_3", "ExitPlanMode", ["plan": "# Move the cart"])
        XCTAssertEqual(n.posted.last?.title, "Claude proposes a plan")
        XCTAssertEqual(n.posted.last?.body, "Fix login")
    }

    func testAllowOnceIsOfferedOnlyForARequestTheNotificationSaysWhole() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let n = Notifier()
        n.isWindowKey = { false }
        func ask(_ id: String, _ tool: String, _ input: [String: Any], summary: String) {
            let p = Fixtures.decode(PermissionRequest.self, ["id": id, "threadId": "thr_1", "toolName": tool, "toolInput": input,
                                                             "summary": summary, "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2])
            n.handle(.daemon(.permission(p)), statusBefore: nil, store: store)
        }
        ask("prm_1", "Bash", ["command": "ls"], summary: "Bash: ls")
        XCTAssertEqual(n.posted.last?.category, Notifier.permissionCategory)
        ask("prm_2", "Bash", ["command": "ls", "dangerouslyDisableSandbox": true], summary: "Bash: ls")
        XCTAssertNil(n.posted.last?.category, "outside the sandbox: not what the line says")
        ask("prm_3", "Bash", ["command": "ls", "run_in_background": true], summary: "Bash: ls")
        XCTAssertNil(n.posted.last?.category)
        let long = String(repeating: "a", count: 300)
        ask("prm_4", "Bash", ["command": long], summary: "Bash: " + long.prefix(200))
        XCTAssertNil(n.posted.last?.category, "the summary is cut")
        ask("prm_5", "mcp__x__y", ["repo": "acme/shop", "number": 4], summary: "mcp__x__y")
        XCTAssertNil(n.posted.last?.category, "only the tool's name is said")
        XCTAssertEqual(n.posted.count, 5)
    }

    func testARequestThatRanOutWhileClaudeStillWaitsLeavesAPlainNotification() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [
            Fixtures.threadJSON(status: "needs_input"), Fixtures.threadJSON(id: "thr_2", title: "Docs")]))))
        let n = Notifier()
        n.isWindowKey = { false }
        func permission(_ id: String, _ thread: String, _ status: String) -> PermissionRequest {
            Fixtures.decode(PermissionRequest.self, ["id": id, "threadId": thread, "toolName": "Bash", "toolInput": [:],
                                                     "inputDigest": "d", "status": status, "createdAt": 1, "expiresAt": 2])
        }
        n.handle(.daemon(.permission(permission("prm_1", "thr_1", "pending"))), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(permission("prm_1", "thr_1", "expired"))), statusBefore: nil, store: store)
        XCTAssertEqual(n.withdrawn, ["perm-prm_1"], "Allow and Deny could only fail now")
        XCTAssertEqual(n.posted.map(\.title), ["Claude wants to use Bash", "Fix login needs your input"])
        XCTAssertNil(n.posted.last?.category)
        // Answered in the terminal, or its thread went on: nothing takes its place.
        n.handle(.daemon(.permission(permission("prm_2", "thr_1", "pending"))), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(permission("prm_2", "thr_1", "cancelled"))), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(permission("prm_3", "thr_2", "pending"))), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(permission("prm_3", "thr_2", "expired"))), statusBefore: nil, store: store)
        XCTAssertEqual(n.posted.filter { $0.kind == .needsInput }.count, 1)
    }

    func testADeletedThreadTakesItsNotificationsWithIt() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let n = Notifier()
        n.isWindowKey = { false }
        func permission(_ id: String, _ thread: String) -> PermissionRequest {
            Fixtures.decode(PermissionRequest.self, ["id": id, "threadId": thread, "toolName": "Bash", "toolInput": [:],
                                                     "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2])
        }
        n.handle(.daemon(.permission(permission("prm_1", "thr_1"))), statusBefore: nil, store: store)
        n.handle(.daemon(.permission(permission("prm_2", "thr_2"))), statusBefore: nil, store: store)
        n.handle(.daemon(.threadRemoved(id: "thr_1")), statusBefore: nil, store: store)
        XCTAssertEqual(n.withdrawn, ["perm-prm_1", "input-thr_1", "done-thr_1"])
        n.reloaded(from: store.state.current, store: store)
        XCTAssertEqual(n.withdrawn.filter { $0.hasPrefix("perm-") }, ["perm-prm_1", "perm-prm_2"], "the other thread's only when it is answered")
    }

    func testAnAnsweredPermissionIsWithdrawnOnceNotAtEveryReload() {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let n = Notifier()
        n.isWindowKey = { false }
        func permission(_ id: String, _ status: String) -> PermissionRequest {
            Fixtures.decode(PermissionRequest.self, ["id": id, "threadId": "thr_1", "toolName": "Bash", "toolInput": [:],
                                                     "inputDigest": "d", "status": status, "createdAt": 1, "expiresAt": 2])
        }
        for id in ["prm_1", "prm_2", "prm_3"] { n.handle(.daemon(.permission(permission(id, "pending"))), statusBefore: nil, store: store) }
        XCTAssertEqual(n.posted.count, 3)
        // Answered while the Mac slept: the new state has none of them.
        n.reloaded(from: store.state.current, store: store)
        XCTAssertEqual(Set(n.withdrawn.filter { $0.hasPrefix("perm-") }), ["perm-prm_1", "perm-prm_2", "perm-prm_3"])
        let once = n.withdrawn.count
        n.reloaded(from: store.state.current, store: store)
        n.reloaded(from: store.state.current, store: store)
        XCTAssertEqual(n.withdrawn.count, once, "not again at every reconnect")
    }
}
