import XCTest
@testable import Ccx

final class TabsModelTests: XCTestCase {
    let a = TabID.thread("a"), b = TabID.thread("b"), c = TabID.thread("c"), l = TabID.lane("l")

    func testOpenInsertsAfterSelectedAndSelects() {
        var t = TabsModel()
        t.open(a)
        t.open(b)
        t.select(a)
        t.open(c)
        XCTAssertEqual(t.tabs, [a, c, b])
        XCTAssertEqual(t.selected, c)
        t.open(b) // already open: focus only
        XCTAssertEqual(t.tabs, [a, c, b])
        XCTAssertEqual(t.selected, b)
    }

    func testCloseSelectsRightNeighbourThenLeft() {
        var t = TabsModel(tabs: [a, b, c], selected: b)
        t.close(b)
        XCTAssertEqual(t.selected, c)
        t.close(c)
        XCTAssertEqual(t.selected, a)
        t.close(a)
        XCTAssertNil(t.selected)
        XCTAssertTrue(t.tabs.isEmpty)
    }

    func testClosingUnselectedKeepsSelection() {
        var t = TabsModel(tabs: [a, b, c], selected: c)
        t.close(a)
        XCTAssertEqual(t.selected, c)
    }

    func testMoveForDragAndDrop() {
        var t = TabsModel(tabs: [a, b, c], selected: a)
        t.move(a, to: 3) // drop after c
        XCTAssertEqual(t.tabs, [b, c, a])
        t.move(a, to: 0)
        XCTAssertEqual(t.tabs, [a, b, c])
        t.move(c, to: 1)
        XCTAssertEqual(t.tabs, [a, c, b])
    }

    func testCycleAndNumbers() {
        var t = TabsModel(tabs: [a, b, c], selected: c)
        t.selectNext()
        XCTAssertEqual(t.selected, a)
        t.selectPrevious()
        XCTAssertEqual(t.selected, c)
        t.select(number: 2)
        XCTAssertEqual(t.selected, b)
        t.select(number: 9)
        XCTAssertEqual(t.selected, c)
        t.select(number: 7)
        XCTAssertEqual(t.selected, c)
    }

    func testPruneAndCloseOthers() {
        var t = TabsModel(tabs: [a, l, b], selected: l)
        t.prune { $0 != l }
        XCTAssertEqual(t.tabs, [a, b])
        XCTAssertEqual(t.selected, b)
        t.closeOthers(a)
        XCTAssertEqual(t.tabs, [a])
    }

    func testCodableRoundTripAndDedup() throws {
        let t = TabsModel(tabs: [a, a, l], selected: l)
        XCTAssertEqual(t.tabs, [a, l])
        let back = try JSONDecoder().decode(TabsModel.self, from: JSONEncoder().encode(t))
        XCTAssertEqual(back, t)
        XCTAssertEqual(TabsModel(tabs: [a], selected: b).selected, a)
    }

    func testTabDragPayload() {
        XCTAssertEqual(TabDrag.decode(TabDrag.encode(l)), l)
        XCTAssertEqual(TabDrag.decode(TabDrag.encode(a)), a)
        XCTAssertNil(TabDrag.decode("hello"))
    }
}

final class WorkingIndicatorTests: XCTestCase {
    func thread(_ status: String, updated: Int = 2_000) -> CcxThread {
        var j = Fixtures.threadJSON(status: status)
        j["updatedAt"] = updated
        return Fixtures.thread(j)
    }

    func testFormatting() {
        XCTAssertEqual(WorkingIndicator.duration(17), "17s")
        XCTAssertEqual(WorkingIndicator(phase: .working, verb: "Composing", elapsed: 17, tokens: 7700).shorterTexts,
                       ["Composing… 17s · ↓ 7.7k tokens", "Composing… 17s", "17s"])
        XCTAssertEqual(WorkingIndicator.duration(125), "2m 05s")
        XCTAssertEqual(WorkingIndicator.duration(3725), "1h 02m")
        XCTAssertEqual(WorkingIndicator.tokens(980), "980")
        XCTAssertEqual(WorkingIndicator.tokens(1532), "1.5k")
        XCTAssertEqual(WorkingIndicator.tokens(123_456), "123k")
        XCTAssertEqual(WorkingIndicator.tokens(1_260_000), "1.3M")
    }

    func testWorkingFromDaemonActivityTicksFromStartedAt() {
        let now = Date(epochMs: 20_000)
        let a = Fixtures.activity(elapsed: 15, startedAt: 3_000, tokens: 1532, updatedAt: 18_000)
        let ind = WorkingIndicator.make(thread: thread("working"), activity: a, local: nil, now: now)
        XCTAssertEqual(ind?.phase, .working)
        XCTAssertEqual(ind?.text, "Ideating… 17s · ↓ 1.5k tokens")
    }

    func testWorkingWithoutStartedAtAddsTimeSinceCapture() {
        let a = Fixtures.activity(elapsed: 10, startedAt: nil, updatedAt: 20_000)
        XCTAssertEqual(WorkingIndicator.make(thread: thread("working"), activity: a, local: nil, now: Date(epochMs: 25_000))?.text,
                       "Ideating… 15s")
    }

    func testWorkingFallsBackToLocalTurn() {
        let now = Date(epochMs: 40_000)
        let ind = WorkingIndicator.make(thread: thread("working"), activity: nil,
                                        local: LocalTurn(startedAt: Date(epochMs: 4_000)), now: now)
        XCTAssertEqual(ind?.text, "Working… 36s")
    }

    func testDoneLineFromDaemon() {
        let a = Fixtures.activity(state: "done", verb: "Brewed", elapsed: 36)
        let ind = WorkingIndicator.make(thread: thread("idle"), activity: a, local: nil, now: .now)
        XCTAssertEqual(ind?.phase, .done)
        XCTAssertEqual(ind?.text, "Brewed for 36s")
    }

    func testDoneLineFromLocalTurnAndNoiseFilter() {
        let turn = LocalTurn(startedAt: Date(epochMs: 0), endedAt: Date(epochMs: 12_000))
        XCTAssertEqual(WorkingIndicator.make(thread: thread("idle"), activity: nil, local: turn, now: .now)?.text, "Worked for 12s")
        let blip = LocalTurn(startedAt: Date(epochMs: 0), endedAt: Date(epochMs: 300))
        XCTAssertNil(WorkingIndicator.make(thread: thread("idle"), activity: nil, local: blip, now: .now))
        XCTAssertNil(WorkingIndicator.make(thread: thread("exited"), activity: nil, local: turn, now: .now))
    }

    func testNeedsInputSaysWaiting() {
        let ind = WorkingIndicator.make(thread: thread("needs_input"), activity: nil, local: nil, now: .now)
        XCTAssertEqual(ind?.phase, .waiting)
    }

    func testTrackerTransitions() {
        var t = ActivityTracker()
        let t0 = Date(epochMs: 1_000), t1 = Date(epochMs: 9_000)
        t.observe(threadId: "x", from: .idle, to: .working, at: t0)
        XCTAssertEqual(t.turns["x"], LocalTurn(startedAt: t0))
        t.observe(threadId: "x", from: .working, to: .working, at: t1)
        XCTAssertEqual(t.turns["x"]?.startedAt, t0)
        t.observe(threadId: "x", from: .working, to: .idle, at: t1)
        XCTAssertEqual(t.turns["x"]?.endedAt, t1)
        t.forget("x")
        XCTAssertNil(t.turns["x"])
    }

    func testTrackerSeedsWorkingThreadsFromSnapshot() {
        var t = ActivityTracker()
        t.seed(threads: [thread("working", updated: 5_000)])
        XCTAssertEqual(t.turns["thr_1"]?.startedAt, Date(epochMs: 5_000))
        XCTAssertNil(t.turns["thr_1"]?.endedAt)
        t.seed(threads: [thread("idle", updated: 8_000)])
        XCTAssertEqual(t.turns["thr_1"]?.endedAt, Date(epochMs: 8_000))
    }
}

final class PaletteSearchTests: XCTestCase {
    func item(_ title: String, _ sub: String = "") -> PaletteItem {
        PaletteItem(id: title, kind: .action(title), title: title, subtitle: sub, symbol: "x")
    }

    func testTheHighlightFollowsItsItemWhenTheListMoves() {
        let items = [item("New Terminal"), item("New Claude Thread"), item("Inbox")]
        XCTAssertEqual(PaletteSearch.index(of: nil, in: items), 0)
        XCTAssertEqual(PaletteSearch.index(of: "New Claude Thread", in: items), 1)
        XCTAssertEqual(PaletteSearch.index(of: "New Claude Thread", in: [item("Go to Next Waiting Thread")] + items), 2,
                       "an item came in ahead of it")
        XCTAssertEqual(PaletteSearch.index(of: "New Claude Thread", in: items.reversed()), 1)
        XCTAssertEqual(PaletteSearch.index(of: "Gone", in: items), 0)
        XCTAssertEqual(PaletteSearch.index(of: "Gone", in: []), 0)
    }

    func testRanking() {
        let items = [item("Fix login redirect", "web"), item("Add rate limiting", "api"), item("Login page polish", "web")]
        XCTAssertEqual(PaletteSearch.rank(items, query: "login").map(\.title), ["Login page polish", "Fix login redirect"])
        XCTAssertEqual(PaletteSearch.rank(items, query: "api").map(\.title), ["Add rate limiting"], "no loose rows beside a real hit")
        XCTAssertEqual(PaletteSearch.rank(items, query: "flr").map(\.title), ["Fix login redirect"])
        XCTAssertEqual(PaletteSearch.rank(items, query: "").count, 3)
        XCTAssertTrue(PaletteSearch.rank(items, query: "zzz").isEmpty)
    }

    func testAccentsDoNotMatterAndWordStartsComeFirst() {
        let items = [item("Sửa lỗi đăng nhập"), item("Đăng nhập".decomposedStringWithCanonicalMapping), item("Support page"), item("Port forwarding"),
                     item("Open a port")]
        XCTAssertEqual(PaletteSearch.rank(items, query: "sua loi").map(\.id), [items[0].id])
        XCTAssertEqual(PaletteSearch.rank(items, query: "ĐĂNG nhap").map(\.id), [items[1].id, items[0].id])
        XCTAssertEqual(PaletteSearch.rank(items, query: "port").map(\.title), ["Port forwarding", "Open a port", "Support page"])
    }

    func testALeadingItemIsFirstUntilSomethingIsTyped() {
        var next = item("Go to Next Waiting Thread")
        next.leads = true
        let items = [item("Fix the next page"), item("Login page polish"), next]
        XCTAssertEqual(PaletteSearch.rank(items, query: " ").map(\.title),
                       ["Go to Next Waiting Thread", "Fix the next page", "Login page polish"])
        XCTAssertEqual(PaletteSearch.rank(items, query: "next").map(\.title), ["Fix the next page", "Go to Next Waiting Thread"])
    }
}

/// The window's tabs with a split (⌘D) and landing pages.
@MainActor
final class TabSelectionTests: XCTestCase {
    private let a = TabID.thread("a"), b = TabID.thread("b"), c = TabID.thread("c")

    private func model() -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: FakeAPI(), defaults: scratchDefaults())
        for tab in [a, b, c] { model.open(tab) }
        model.select(a)
        return model
    }

    /// A project in Desktop or Documents: macOS asks first, and adding it goes on by itself once that is answered.
    func testAddingAProjectWaitsForTheFolderPrompt() async {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        func waiting(_ what: String) -> any Error {
            DaemonClientError.http(status: 503, code: "unavailable", message: "ccx is \(what) your Desktop folder: answer the macOS prompt and try again")
        }
        let api = FakeAPI()
        api.createProjectErrors = [waiting("waiting for access to"), waiting("waiting for access to")]
        let m = AppModel(config: config, api: api, defaults: scratchDefaults())
        m.store.folderPromptWait = (.milliseconds(5), .seconds(5))
        await m.addProject(path: "/Users/me/Desktop/app")
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("createProject") }.count, 3)
        XCTAssertEqual(m.focusedProjectId, "prj_1")
        XCTAssertEqual(m.projectLanding, "prj_1")
        XCTAssertNil(m.store.toast, "the note that it waits goes when it is added")

        // Denied, or never answered: said as before.
        for (errors, limit) in [([waiting("not allowed to access")], Duration.seconds(5)), (Array(repeating: waiting("waiting for access to"), count: 50), .milliseconds(20))] {
            let api = FakeAPI()
            api.createProjectErrors = errors
            let m = AppModel(config: config, api: api, defaults: scratchDefaults())
            m.store.folderPromptWait = (.milliseconds(5), limit)
            await m.addProject(path: "/Users/me/Desktop/app")
            XCTAssertNil(m.projectLanding)
            XCTAssertEqual(m.store.toast?.kind, .error)
            XCTAssertTrue(m.store.toast?.message.hasPrefix("Couldn't add the project.") == true)
        }
    }

    func testATabIsNeverInBothPanes() {
        let m = model()
        m.toggleSplit()
        XCTAssertEqual(m.split, b)
        // The right neighbour takes over: the tab the split showed.
        m.close(a)
        XCTAssertEqual(m.selectedTab, b)
        XCTAssertNil(m.split)

        let n = model()
        n.toggleSplit()
        n.selectNextTab()
        XCTAssertEqual([n.selectedTab, n.split], [b, a], "the panes swap, as on a click")
        n.selectTab(number: 1)
        XCTAssertEqual([n.selectedTab, n.split], [a, b])
        n.selectTab(number: 9)
        XCTAssertEqual([n.selectedTab, n.split], [c, b])
        n.open(b)
        XCTAssertEqual(n.selectedTab, b)
        XCTAssertNil(n.split)
    }

    func testClosingTheSplitTabEndsTheSplit() {
        let m = model()
        m.toggleSplit()
        m.splitFocused = true
        m.close(b)
        XCTAssertEqual(m.selectedTab, a)
        XCTAssertNil(m.split)
        XCTAssertFalse(m.splitFocused)
        m.toggleSplit()
        XCTAssertEqual(m.split, c)
        m.closeOtherTabs(a)
        XCTAssertNil(m.split)
    }

    func testATabDroppedOnAnotherCanReachEveryPlace() {
        let m = model()
        m.dropTab(a, on: c)
        XCTAssertEqual(m.tabs.tabs, [b, c, a], "from the left: after the tab it is dropped on, so also last")
        m.dropTab(b, on: c)
        XCTAssertEqual(m.tabs.tabs, [c, b, a], "the right neighbour: they swap")
        m.dropTab(a, on: c)
        XCTAssertEqual(m.tabs.tabs, [a, c, b], "from the right: before it")
        XCTAssertTrue(m.dropsAfter(b, dragged: a))
        XCTAssertFalse(m.dropsAfter(a, dragged: b))
        m.dropTab(.thread("x"), on: a)
        XCTAssertEqual(m.tabs.tabs, [a, c, b], "a tab that is not open here")
    }

    /// A drawer terminal nobody can see would stay attached and fed until the app quits.
    func testClosingAThreadsTabLetsGoOfItsDrawerTerminals() {
        let m = model()
        func drawer(_ id: String, of thread: String) -> PtyTarget {
            m.store.apply(.terminalUpserted(Fixtures.decode(AuxTerminal.self, ["id": id, "threadId": thread, "title": "zsh", "cwd": "/tmp",
                                                                                "order": 0, "createdAt": 1, "ports": []])))
            _ = m.terminals.session(for: .terminal(id))
            return .terminal(id)
        }
        let ofA = drawer("trm_a", of: "a"), ofB = drawer("trm_b", of: "b"), ofC = drawer("trm_c", of: "c")
        m.drawerOpen.insert("a")
        m.close(a)
        XCTAssertNil(m.terminals.existing(ofA))
        XCTAssertNotNil(m.terminals.existing(ofB), "another thread's stays")
        XCTAssertTrue(m.drawerOpen.contains("a"), "it is there again when the tab comes back")
        m.open(a)
        XCTAssertNotNil(m.terminalSession(ofA))
        m.closeOtherTabs(b)
        XCTAssertNil(m.terminals.existing(ofA))
        XCTAssertNil(m.terminals.existing(ofC))
        XCTAssertNotNil(m.terminals.existing(ofB))
        m.close(b)
    }

    func testCloseTabClosesThePaneInUse() {
        let m = model()
        m.setSplit(b)
        m.splitFocused = true
        m.closeSelectedTab()
        XCTAssertEqual(m.tabs.tabs, [a, c], "the right pane had the keyboard")
        XCTAssertEqual(m.selectedTab, a)
        XCTAssertNil(m.split)
        XCTAssertFalse(m.splitFocused)
        m.closeSelectedTab()
        XCTAssertEqual(m.tabs.tabs, [c])
    }

    func testCloseTabLeavesALandingPageAndKeepsTheTabUnderIt() {
        let m = model()
        m.worktreeLanding = "/tmp/app/wt"
        XCTAssertNil(m.activeTab, "shortcuts do not act on a tab that is not on screen")
        m.closeSelectedTab()
        XCTAssertNil(m.worktreeLanding)
        XCTAssertEqual(m.tabs.tabs, [a, b, c])
        XCTAssertEqual(m.activeTab, a)
        m.projectLanding = "prj_1"
        m.closeSelectedTab()
        XCTAssertNil(m.projectLanding)
        XCTAssertEqual(m.tabs.tabs, [a, b, c])
    }

    func testOpenSideBySideAddsTheTabAndLeavesTheInbox() {
        let m = model()
        m.toggleInbox()
        XCTAssertNil(m.activeTab)
        m.setSplit(.thread("d"))
        XCTAssertFalse(m.inboxOpen)
        XCTAssertEqual([m.selectedTab, m.split], [a, .thread("d")])
        XCTAssertTrue(m.tabs.tabs.contains(.thread("d")))
        XCTAssertEqual(m.activeTab, a, "typing and shortcuts stay with the pane that had them")
        m.setSplit(nil)
        XCTAssertNil(m.split)
    }

    func testTabShortcutsLeaveALandingPage() {
        let m = model()
        m.worktreeLanding = "/tmp/app/wt"
        m.selectTab(number: 1)
        XCTAssertNil(m.worktreeLanding)
        m.projectLanding = "prj_1"
        m.selectPreviousTab()
        XCTAssertNil(m.projectLanding)
        XCTAssertEqual(m.selectedTab, c)
    }

    func testNotNowHoldsForThatExitOnly() {
        let m = model()
        func ended(_ at: Int, id: String = "a") -> CcxThread {
            Fixtures.thread(Fixtures.threadJSON(id: id, kind: "terminal", extra: ["lastExit": ["what": "claude", "at": at], "resumable": true]))
        }
        XCTAssertNotNil(m.exitToShow(ended(1)))
        m.dismissExit(ended(1))
        m.dismissExit(ended(1, id: "b"))
        XCTAssertNil(m.exitToShow(ended(1)))
        XCTAssertNil(m.exitToShow(ended(1, id: "b")))
        XCTAssertNotNil(m.exitToShow(ended(2)), "claude ended again")
    }
}
