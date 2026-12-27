import XCTest
@testable import Ccx

@MainActor
final class MacStoreTests: XCTestCase {
    func testRunLoadsSnapshotAndAppliesEvents() async {
        let api = FakeAPI()
        api.eventsToSend = [
            .threadStatus(threadId: "thr_1", status: .working),
            .threadActivity(threadId: "thr_1", activity: Fixtures.activity()),
        ]
        let store = MacStore(api: api, autoReconnect: false)
        await store.run()
        XCTAssertTrue(store.hasLoaded)
        XCTAssertEqual(store.thread("thr_1")?.status, .working)
        XCTAssertNotNil(store.activity.turns["thr_1"])
        XCTAssertEqual(store.indicator(for: store.thread("thr_1")!, now: .now)?.verb, "Ideating")
        XCTAssertEqual(store.connectionEpoch, 1)
    }

    // MARK: Event batches (QA P1: the sidebar fell 80 s behind a burst of events)

    private func upsert(_ id: String, status: String = "idle") -> MacEvent {
        .daemon(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: id, status: status, kind: "terminal"))))
    }

    func testBatchKeepsOrderSoADeleteAfterAnUpdateWins() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        store.apply(batch: [upsert("t2"), .daemon(.threadStatus(threadId: "t2", status: .working)),
                            .daemon(.threadRemoved(id: "t2")), upsert("t3"),
                            .daemon(.threadRemoved(id: "t4")), upsert("t4")])
        XCTAssertNil(store.thread("t2"))
        XCTAssertNotNil(store.thread("t3"))
        XCTAssertNotNil(store.thread("t4"), "an upsert after the delete brings the thread back")
        XCTAssertEqual(Set(store.sidebar.rowIds()), ["thr_1", "t3", "t4"])
        XCTAssertEqual(store.membership.threads, ["thr_1", "t3", "t4"])
    }

    func testBatchRebuildsTheSidebarOnce() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        let before = store.sidebarBuilds
        let created = (0..<200).map { upsert("t\($0)") }
        let removed = (0..<200).map { MacEvent.daemon(.threadRemoved(id: "t\($0)")) }
        store.apply(batch: created + removed + [.daemon(.projectRemoved(id: "prj_1"))])
        XCTAssertEqual(store.sidebarBuilds, before + 1)
        XCTAssertTrue(store.state.threads.isEmpty)
        XCTAssertTrue(store.sidebar.projects.isEmpty)
        XCTAssertTrue(store.membership.threads.isEmpty)
    }

    func testSnapshotInABatchReplacesTheDaemonEventsBeforeIt() {
        let later = try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [Fixtures.threadJSON(id: "t9")])))
        let batch: [MacEvent] = [upsert("t1"), .deviceRevoked("dev_1"), .daemon(.threadRemoved(id: "t9")),
                                 .daemon(.snapshot(later)), upsert("t2")]
        let kept = MacStore.coalesced(batch).map { e -> String in
            switch e {
            case .daemon(.snapshot): "snapshot"
            case .daemon(.threadUpserted(let t)): t.id
            case .deviceRevoked: "revoked"
            default: "other"
            }
        }
        XCTAssertEqual(kept, ["revoked", "snapshot", "t2"])

        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        let devices = store.devicesEpoch
        store.apply(batch: batch)
        XCTAssertEqual(store.state.threads.map(\.id).sorted(), ["t2", "t9"])
        XCTAssertEqual(Set(store.sidebar.rowIds()), ["t2", "t9"])
        XCTAssertEqual(store.devicesEpoch, devices + 1, "Mac-only events before the snapshot still count")
    }

    func testRunAppliesABurstInFewBatches() async {
        let api = FakeAPI()
        api.eventsToSend = (0..<300).map { .threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "t\($0)"))) }
            + (0..<300).map { .threadRemoved(id: "t\($0)") }
            + [.threadStatus(threadId: "thr_1", status: .working)]
        let store = MacStore(api: api, autoReconnect: false)
        await store.run()
        XCTAssertEqual(store.state.threads.map(\.id), ["thr_1"])
        XCTAssertEqual(store.thread("thr_1")?.status, .working)
        XCTAssertEqual(store.sidebar.rowIds(), ["thr_1"])
        XCTAssertLessThan(store.sidebarBuilds, 20, "one rebuild per batch, not per event")
    }

    /// After a change of network the old stream looks open: it is not waited for, and the window shows no loss.
    func testWakingConnectsAfreshAtOnce() async throws {
        let api = FakeAPI()
        api.silent = true
        let store = MacStore(api: api)
        let run = Task { await store.run() }
        func until(_ done: () -> Bool) async throws {
            let end = ContinuousClock.now + .seconds(3)
            while !done(), .now < end { try await Task.sleep(for: .milliseconds(5)) }
        }
        try await until { store.connectionEpoch == 1 }
        store.wake()
        let start = ContinuousClock.now
        var lost = false
        try await until {
            if store.connection != .connected { lost = true }
            return store.connectionEpoch == 2
        }
        XCTAssertEqual(store.connectionEpoch, 2)
        XCTAssertLessThan(ContinuousClock.now - start, .milliseconds(900), "without the wait between two tries")
        XCTAssertFalse(lost)
        XCTAssertEqual(api.calls.filter { ["state", "renew"].contains($0) }, ["state", "renew", "state"])
        store.stop()
        run.cancel()
        await run.value
    }

    /// A VPN that keeps changing the network must not cut every load before it is done.
    func testALoadGetsThroughWhileTheNetworkKeepsChanging() async throws {
        let api = FakeAPI()
        api.silent = true
        api.stateDelay = .milliseconds(300)
        let store = MacStore(api: api)
        let run = Task { await store.run() }
        let end = ContinuousClock.now + .seconds(3)
        while store.connectionEpoch == 0, .now < end {
            try await Task.sleep(for: .milliseconds(50))
            if store.connectionEpoch == 0 { store.wake() }
        }
        XCTAssertEqual(store.connectionEpoch, 1)
        XCTAssertEqual(api.calls.filter { $0 == "state" }.count, 2, "cut once, for a connection that may be dead")
        store.wake()
        while store.connectionEpoch == 1, .now < end { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(store.connectionEpoch, 2, "once it is up, a change connects afresh again")
        store.stop()
        run.cancel()
        await run.value
    }

    func testInboxWakesOnlyWhenEmpty() {
        let inbox = EventInbox()
        XCTAssertTrue(inbox.push(.deviceRevoked("a")))
        XCTAssertFalse(inbox.push(.deviceRevoked("b")))
        XCTAssertEqual(inbox.take().count, 2)
        XCTAssertTrue(inbox.take().isEmpty)
        XCTAssertTrue(inbox.push(.deviceRevoked("c")))
    }

    func testProjectRemovedDropsItsThreads() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        XCTAssertEqual(store.state.threads.count, 1)
        store.apply(.projectRemoved(id: "prj_1"))
        XCTAssertTrue(store.state.projects.isEmpty)
        XCTAssertTrue(store.state.threads.isEmpty)
    }

    func testPlainShellHasNoIndicatorUntilClaudeRuns() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        let shell = Fixtures.thread(Fixtures.threadJSON(id: "t", kind: "terminal"))
        store.apply(.threadUpserted(shell))
        XCTAssertTrue(store.isPlainShell(store.thread("t")!))
        XCTAssertNil(store.indicator(for: store.thread("t")!, now: .now))
        store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "t", status: "working", kind: "terminal",
                                                                         extra: ["claudeRunning": true]))))
        XCTAssertFalse(store.isPlainShell(store.thread("t")!))
        XCTAssertEqual(store.indicator(for: store.thread("t")!, now: .now)?.phase, .working)
    }

    func testDeleteThreadOffersForceOnlyForBranchUnmerged() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        api.error = DaemonClientError.http(status: 409, code: "branch_unmerged", message: "branch ccx/fix is not merged")
        let refusal = await store.deleteThread("thr_1", force: false)
        XCTAssertEqual(refusal, .needsForce("Branch ccx/fix is not merged."))
        XCTAssertNotNil(store.thread("thr_1"))
        api.error = nil
        let ok = await store.deleteThread("thr_1", force: true)
        XCTAssertEqual(ok, .deleted)
        XCTAssertNil(store.thread("thr_1"))
        XCTAssertEqual(api.calls.suffix(2), ["deleteThread thr_1 force=false", "deleteThread thr_1 force=true"])
    }

    /// A transient failure (connection, 500, another 409) must never unlock the forced delete.
    func testDeleteThreadOtherFailuresAreNotForceable() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        for error: any Error in [URLError(.networkConnectionLost),
                                 DaemonClientError.http(status: 500, code: "internal", message: "boom"),
                                 DaemonClientError.http(status: 409, code: "conflict", message: "busy")] {
            api.error = error
            switch await store.deleteThread("thr_1", force: false) {
            case .failed where !(error is URLError), .unanswered where error is URLError: break
            default: return XCTFail("\(error) must not offer force")
            }
        }
        XCTAssertNotNil(store.thread("thr_1"))
        XCTAssertFalse(api.calls.contains { $0.hasSuffix("force=true") })
    }

    func testDeleteSheetSpellsOutWhatForceDiscards() {
        let t = Fixtures.thread(Fixtures.threadJSON(extra: ["worktreePath": "/tmp/wt/fix", "branch": "ccx/fix"]))
        let normal = DeleteThreadSheetText.lines(t, result: nil).joined(separator: " ")
        XCTAssertTrue(normal.contains("The branch is kept unless it is merged"))
        XCTAssertTrue(DeleteThreadSheetText.lines(t, result: .failed("offline")).joined().contains("kept unless it is merged"))
        let forced = DeleteThreadSheetText.lines(t, result: .needsForce("not merged")).joined(separator: " ")
        XCTAssertFalse(forced.contains("kept unless"))
        XCTAssertTrue(forced.contains("uncommitted changes"))
        XCTAssertTrue(forced.contains("deletes the branch ccx/fix"))
    }

    func testDeleteProject409MeansConfirmAgain() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        api.error = DaemonClientError.http(status: 409, code: nil, message: nil)
        let refusal = await store.deleteProject("prj_1", force: false)
        guard case .failure = refusal else { return XCTFail("a 409 is a refusal") }
        XCTAssertNotNil(store.project("prj_1"))
        api.error = nil
        let ok = await store.deleteProject("prj_1", force: true)
        guard case .success = ok else { return XCTFail("deleted") }
        XCTAssertNil(store.project("prj_1"))
    }

    func testNewTerminalOnOldDaemonExplainsInsteadOfRawError() async {
        let api = FakeAPI()
        api.error = DaemonClientError.http(status: 400, code: "bad_request", message: "CreateThreadRequest: /kind must be equal to one of the allowed values")
        let store = MacStore(api: api)
        let t = await store.newThread(projectId: "prj_1", kind: .terminal)
        XCTAssertNil(t)
        XCTAssertTrue(store.toast?.message.contains("can't open plain terminals") == true)
    }

    func testNewTerminal() async {
        let api = FakeAPI()
        api.createdThread = Fixtures.thread(Fixtures.threadJSON(id: "thr_new", kind: "terminal"))
        let store = MacStore(api: api)
        let t = await store.newThread(projectId: "prj_1", kind: .terminal)
        XCTAssertEqual(t?.id, "thr_new")
        XCTAssertTrue(store.isTerminalThread(store.thread("thr_new")!))
        XCTAssertEqual(api.calls.last, "createThread prj_1 terminal")
    }

    func testRenameRejectsBlankAndTakeoverClearsFlag() async throws {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        let blank = await store.renameThread("thr_1", to: "   ")
        XCTAssertFalse(blank)
        XCTAssertTrue(api.calls.isEmpty)
        store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": [
            "pid": 5, "pids": [5], "sessionId": "s", "duplicate": false, "since": 1,
            "processes": [["pid": 5, "started": "Tue Dec 15 01:23:45 2026"]]]]))))
        let shown = try XCTUnwrap(store.openElsewhere("thr_1"))
        XCTAssertEqual(shown.pid, 5)
        api.takeoverResult = Fixtures.thread()
        let refusal = await store.takeover("thr_1", confirmed: shown)
        XCTAssertNil(refusal)
        XCTAssertNil(store.openElsewhere("thr_1"))
        XCTAssertEqual(api.calls.last, "takeover thr_1 5@Tue Dec 15 01:23:45 2026", "only the confirmed process")
    }

    func testSetIconSendsTheKindOrAutomatic() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.setIcon("thr_1", .game)
        await store.setIcon("thr_1", nil)
        XCTAssertEqual(api.calls.suffix(2), ["setIcon thr_1 game", "setIcon thr_1 automatic"])
    }

    func testFailuresBecomeToasts() async {
        let api = FakeAPI()
        api.error = DaemonClientError.http(status: 500, code: "internal", message: "boom")
        let store = MacStore(api: api)
        await store.resume("thr_1")
        XCTAssertEqual(store.toast?.message, "Couldn't resume the thread. Boom.")
    }
}

@MainActor
final class AppModelTests: XCTestCase {
    func testOpenCloseAndPersistTabs() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let api = FakeAPI()
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                             defaults: defaults)
        model.open(.thread("a"))
        model.open(.thread("b"))
        XCTAssertEqual(model.selectedTab, .thread("b"))
        let restored = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                                defaults: defaults)
        XCTAssertEqual(restored.tabs.tabs, [.thread("a"), .thread("b")])
        restored.close(.thread("b"))
        XCTAssertEqual(restored.selectedTab, .thread("a"))
    }

    private func waitingModel(_ ids: [String], extra: [String: Any] = [:]) -> AppModel {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let api = FakeAPI()
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                             defaults: defaults)
        let threads = ids.map { Fixtures.threadJSON(id: $0, status: "needs_input", extra: extra) }
        model.store.load(try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: threads))))
        return model
    }

    func testNextWaitingGoesOnFromThePaneInUse() {
        // Newest id first in the sidebar: c, b, a.
        let model = waitingModel(["a", "b", "c"])
        model.goToNextWaiting()
        XCTAssertEqual(model.selectedTab, .thread("c"), "opens a thread that has no tab yet")
        model.showChat(model.store.thread("b")!)
        model.goToNextWaiting()
        XCTAssertEqual(model.selectedTab, .thread("b"))
        XCTAssertFalse(model.showsChat(model.store.thread("b")!), "the terminal, where the request is")

        // Beside it already: its pane gets the keyboard and the split stays.
        model.setSplit(.thread("a"))
        model.goToNextWaiting()
        XCTAssertEqual(model.split, .thread("a"))
        XCTAssertEqual(model.activeTab, .thread("a"))
        // From the right pane it opens in the left one, which is then the pane in use: the next press goes on.
        model.goToNextWaiting()
        XCTAssertEqual(model.activeTab, .thread("c"))
        XCTAssertEqual(model.split, .thread("a"))
        model.goToNextWaiting()
        XCTAssertEqual(model.activeTab, .thread("b"))
    }

    func testNextWaitingWithNothingWaitingStaysPut() {
        let model = waitingModel(["a"])
        model.store.apply(.threadStatus(threadId: "a", status: .working))
        model.open(.thread("x"))
        model.goToNextWaiting()
        XCTAssertEqual(model.selectedTab, .thread("x"))
    }

    func testNextWaitingOpensASessionOutsideTheAppReadOnly() {
        let model = waitingModel(["a"], extra: ["unmanaged": true])
        XCTAssertEqual(model.store.sidebar.nextWaiting(after: nil)?.unmanaged, true)
        model.goToNextWaiting()
        XCTAssertEqual(model.selectedTab, .thread("a"))
        XCTAssertNil(model.terminals.existing(.thread("a")))
    }
}

@MainActor
final class StoreObservationTests: XCTestCase {
    func model() -> AppModel {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47997"])
        let api = FakeAPI()
        return AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                        defaults: defaults)
    }

    func settle() async {
        for _ in 0..<10 { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(30))
    }

    /// Status / activity / statusline events change `state` but not which threads exist: no reconnect, no prune,
    /// no tab persistence.
    func testOrdinaryEventsDoNotReconnectOrPrune() async {
        let m = model()
        m.store.load(FakeAPI().snapshot)
        m.observeStore()
        for i in 0..<20 {
            m.store.apply(.threadStatus(threadId: "thr_1", status: i.isMultiple(of: 2) ? .working : .idle))
            m.store.apply(.threadActivity(threadId: "thr_1", activity: Fixtures.activity(updatedAt: 20_000 + i)))
        }
        await settle()
        XCTAssertEqual(m.storeReactions, 0)
        m.store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "thr_2"))))
        await settle()
        XCTAssertEqual(m.storeReactions, 1, "a new thread re-checks the tabs once")
        m.store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "thr_2", title: "Renamed"))))
        await settle()
        XCTAssertEqual(m.storeReactions, 1, "an update of an existing thread is not a membership change")
    }

    func testADeletedThreadLeavesNoSelectionMark() async {
        let api = FakeAPI()
        api.snapshot = try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: ["thr_1", "thr_2"].map { Fixtures.threadJSON(id: $0) })))
        let (events, feed) = AsyncStream.makeStream(of: MacEvent.self)
        api.liveEvents = events
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47995"])
        let m = AppModel(config: config, api: api, defaults: scratchDefaults())
        m.store.batchInterval = .zero
        m.observeStore()
        let run = Task { await m.store.run() }
        await settle()
        XCTAssertFalse(m.isSidebarSelection("thr_1"))
        XCTAssertFalse(m.isSidebarSelection("thr_2"))
        m.open(.thread("thr_2"))
        feed.yield(.daemon(.threadRemoved(id: "thr_2")))
        await settle()
        XCTAssertEqual(m.sidebarMarks.keys.sorted(), ["thr_1"])
        feed.finish()
        run.cancel()
    }

    /// The Dock icon follows the Input count, is touched only when it changes, and is cleared while disconnected.
    func testDockBadgeFollowsTheThreadsThatWait() async {
        let api = FakeAPI()
        api.snapshot = try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: [
            Fixtures.threadJSON(id: "thr_1", status: "needs_input"), Fixtures.threadJSON(id: "thr_2"),
        ])))
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47995"])
        let m = AppModel(config: config, api: api, defaults: scratchDefaults())
        var shown: [String?] = []
        m.setDockBadge = { shown.append($0) }
        m.observeDockBadge()
        XCTAssertEqual(shown, [], "nothing to show before the first connection")

        let (events, feed) = AsyncStream.makeStream(of: MacEvent.self)
        api.liveEvents = events
        m.store.batchInterval = .zero
        let run = Task { await m.store.run() }
        await settle()
        XCTAssertEqual(shown, ["1"])
        feed.yield(.daemon(.threadStatus(threadId: "thr_2", status: .working)))
        await settle()
        XCTAssertEqual(shown, ["1"], "another change in the sidebar does not touch the icon")
        // Up and down before the icon is updated: only the last count shows.
        m.store.apply(.threadStatus(threadId: "thr_2", status: .needsInput))
        m.store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        m.store.apply(.threadStatus(threadId: "thr_1", status: .needsInput))
        await settle()
        XCTAssertEqual(shown, ["1", "2"])
        XCTAssertEqual(m.waitingCount, 2)
        m.store.stop()
        feed.finish()
        await run.value
        await settle()
        XCTAssertEqual(shown, ["1", "2", nil], "disconnected: the count would be stale")
        XCTAssertEqual(m.store.sidebar.counts.input, 2)
        XCTAssertEqual(m.waitingCount, 0, "nor do the menu and the palette offer the next one")
    }

    func testOnlyThisMacsOwnAppBadgesTheDock() {
        let own = DaemonConfig.fromEnvironment([:])
        let mac = RemoteMac(id: "mac", name: "Studio",
                            endpoint: DaemonEndpoint(baseURL: URL(string: "http://100.64.0.2:47800")!, token: "t"))
        XCTAssertTrue(AppModel.ownsDockBadge(own, nil))
        XCTAssertFalse(AppModel.ownsDockBadge(own, mac))
        XCTAssertFalse(AppModel.ownsDockBadge(DaemonConfig.fromEnvironment(["CCX_PORT": "47995"]), nil))
    }

    func testTabsPersistOnlyWhenTheyChange() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47996"])
        let api = FakeAPI()
        let m = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults),
                         defaults: defaults)
        m.open(.thread("a"))
        defaults.removeObject(forKey: "ccx.tabs.47996")
        m.open(.thread("a"))  // already open and selected: no change
        XCTAssertNil(defaults.data(forKey: "ccx.tabs.47996"))
        m.open(.thread("b"))
        XCTAssertNotNil(defaults.data(forKey: "ccx.tabs.47996"))
    }
}

final class ThreadPaneContentTests: XCTestCase {
    let elsewhere: [String: Any] = ["pid": 5, "pids": [5], "sessionId": "s", "duplicate": false, "since": 1]

    /// A managed thread open in another terminal never mounts the live terminal (attaching would resume it).
    func testOpenElsewhereIsReadOnlyUntilTakeover() {
        let t = Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": elsewhere]))
        guard case .openElsewhere = ThreadPaneContent.of(t) else { return XCTFail("must not attach") }
        guard case .terminal = ThreadPaneContent.of(Fixtures.thread()) else { return XCTFail() }
        var dup = elsewhere
        dup["duplicate"] = true
        guard case .terminal = ThreadPaneContent.of(Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": dup]))) else {
            return XCTFail("ccx's own window already runs it")
        }
        let shell = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["openElsewhere": elsewhere]))
        guard case .terminal = ThreadPaneContent.of(shell) else { return XCTFail("a shell pane never starts claude") }
        let unmanaged = Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": elsewhere, "unmanaged": true]))
        guard case .unmanaged = ThreadPaneContent.of(unmanaged) else { return XCTFail() }
    }

    /// Forced adoption closes nothing: never offered for the session's own outside process.
    func testUnmanagedForceOnlyForAnotherSession() throws {
        let refusal = "claude is still running in /tmp/x (pid 5): quit it first (/exit). If that is a different session, move with force."
        let open = Fixtures.thread(Fixtures.threadJSON(extra: ["openElsewhere": elsewhere, "unmanaged": true])).openElsewhere
        XCTAssertFalse(UnmanagedMove.offersForce(refusal: refusal, openElsewhere: open))
        XCTAssertTrue(UnmanagedMove.offersForce(refusal: refusal, openElsewhere: nil))
        XCTAssertFalse(UnmanagedMove.offersForce(refusal: "the session is still being written (3s ago)", openElsewhere: nil))
    }
}

@MainActor
final class ThreadNestingTests: XCTestCase {
    func store(_ threads: [[String: Any]]) -> (MacStore, FakeAPI) {
        let api = FakeAPI()
        api.snapshot = try! WireCompat.decodeSnapshot(Fixtures.data(Fixtures.stateJSON(threads: threads)))
        let store = MacStore(api: api)
        store.load(api.snapshot)
        return (store, api)
    }

    let tree: [[String: Any]] = [
        Fixtures.threadJSON(id: "a"),
        Fixtures.threadJSON(id: "b", kind: "fork", extra: ["parentThreadId": "a", "forkedFromThreadId": "a"]),
        Fixtures.threadJSON(id: "c", kind: "fork", extra: ["parentThreadId": "b", "forkedFromThreadId": "b"]),
        Fixtures.threadJSON(id: "d"),
        Fixtures.threadJSON(id: "x", project: "prj_2"),
    ]

    func testRulesMatchTheDaemon() {
        let (s, _) = store(tree)
        XCTAssertTrue(s.canNest("d", under: "c"))
        XCTAssertFalse(s.canNest("a", under: "c"), "not under its own descendant")
        XCTAssertFalse(s.canNest("a", under: "a"))
        XCTAssertFalse(s.canNest("b", under: "a"), "already there")
        XCTAssertFalse(s.canNest("d", under: "x"), "other project")
        let a = s.thread("a")!
        XCTAssertEqual(ThreadNesting.candidates(for: a, in: s.state.threads).map(\.id), ["d"])
    }

    func testMoveAndUnnestSendParentThreadId() async {
        let (s, api) = store(tree)
        api.moveResult = Fixtures.thread(Fixtures.threadJSON(id: "d", extra: ["parentThreadId": "c"]))
        let nested = await s.moveThread("d", under: "c")
        XCTAssertTrue(nested)
        XCTAssertEqual(s.treeRows(projectId: "prj_1").first { $0.id == "d" }?.depth, 3)
        api.moveResult = Fixtures.thread(Fixtures.threadJSON(id: "b", kind: "fork",
                                                             extra: ["forkedFromThreadId": "a", "userDetached": true]))
        let top = await s.moveThread("b", under: nil)
        XCTAssertTrue(top)
        XCTAssertEqual(api.calls.suffix(2), ["move d under c", "move b under top"])
        XCTAssertEqual(s.treeRows(projectId: "prj_1").first { $0.id == "b" }?.depth, 0)
        // A top-level fork says where it came from.
        XCTAssertEqual(s.forkedFromHint(s.thread("b")!), "forked from Fix login")
        XCTAssertNil(s.forkedFromHint(s.thread("c")!), "nested forks show it by their place in the tree")
        // Invalid moves never reach the daemon.
        let bad = await s.moveThread("b", under: "c")
        XCTAssertFalse(bad)
        let already = await s.moveThread("a", under: nil)
        XCTAssertFalse(already)
        XCTAssertEqual(api.calls.count, 2)
    }

    func testDragPayloadIsPrefixed() {
        XCTAssertEqual(ThreadDrag.threadId(ThreadDrag.payload("thr_1")), "thr_1")
        XCTAssertNil(ThreadDrag.threadId("thr_1"), "plain text is not a thread")
    }
}

/// Terminals of no project, and dragging terminals in and out of projects.
@MainActor
final class HomeTerminalTests: XCTestCase {
    private func store(_ threads: [[String: Any]], supported: Bool = true) -> (MacStore, FakeAPI) {
        let api = FakeAPI()
        let s = MacStore(api: api)
        s.supportsHomeTerminals = { supported }
        var home = Fixtures.projectJSON(id: "prj_home", name: "Terminals")
        home["home"] = true
        home["kind"] = "workspace"
        s.apply(.projectUpserted(Fixtures.project(home)))
        s.apply(.projectUpserted(Fixtures.project()))
        s.apply(.projectUpserted(Fixtures.project(Fixtures.projectJSON(id: "prj_2", name: "api"))))
        for t in threads { s.apply(.threadUpserted(Fixtures.thread(t))) }
        s.refreshSidebar()
        return (s, api)
    }

    private func calls(_ api: FakeAPI, _ count: Int) async -> [String] {
        for _ in 0..<200 where api.calls.count < count { try? await Task.sleep(for: .milliseconds(5)) }
        return api.calls
    }

    func testTheSectionIsFirstAndOnlyThereWithTerminals() {
        XCTAssertEqual(store([]).0.sidebar.projects.map(\.id), ["prj_2", "prj_1"])
        let (s, _) = store([Fixtures.threadJSON(id: "t", project: "prj_home", kind: "terminal")])
        XCTAssertEqual(s.sidebar.projects.map(\.id), ["prj_home", "prj_2", "prj_1"])
        XCTAssertEqual(s.sidebar.projects.first?.isHome, true)
        XCTAssertEqual(s.sortedProjects.map(\.id), ["prj_2", "prj_1"], "not a project to pick")
    }

    func testDroppingATerminalMovesItBetweenProjects() async {
        let (s, api) = store([Fixtures.threadJSON(id: "t", kind: "terminal"),
                              Fixtures.threadJSON(id: "h", project: "prj_home", kind: "terminal")])
        XCTAssertTrue(s.dropThread("t", onProject: "prj_2"))
        XCTAssertTrue(s.dropThread("t", onProject: "prj_home"))
        XCTAssertTrue(s.dropThread("h", onGroup: nil, inProject: "prj_2"))
        let made = await calls(api, 3)
        XCTAssertEqual(Set(made), ["moveTerminal t prj_2", "moveTerminal t null", "moveTerminal h prj_2"])
        XCTAssertFalse(s.canMoveTerminal("h", toProject: nil), "already in none")
        XCTAssertFalse(s.dropThread("t", onProject: "prj_1"), "already there")
    }

    func testOnlyPlainTerminalsMove() {
        let (s, api) = store([Fixtures.threadJSON(id: "claude"), Fixtures.threadJSON(id: "parent", kind: "terminal"),
                              Fixtures.threadJSON(id: "child", kind: "fork", extra: ["parentThreadId": "parent"])])
        for id in ["claude", "parent", "child"] {
            XCTAssertFalse(s.dropThread(id, onProject: "prj_2"), id)
            XCTAssertFalse(s.canMoveTerminal(id, toProject: nil), id)
        }
        let old = store([Fixtures.threadJSON(id: "t", kind: "terminal")], supported: false).0
        XCTAssertFalse(old.dropThread("t", onProject: "prj_2"), "an older daemon cannot")
        XCTAssertTrue(api.calls.isEmpty)
    }

    func testDroppingAGroupedThreadOnItsProjectUngroupsIt() async {
        let (s, api) = store([Fixtures.threadJSON(id: "g", extra: ["groupId": "grp_1"])])
        XCTAssertTrue(s.dropThread("g", onProject: "prj_1"))
        let made = await calls(api, 1)
        XCTAssertEqual(made, ["setThreadGroup g null"])
    }
}
