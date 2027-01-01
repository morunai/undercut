import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// The window around the terminal and the chat: menu commands, notifications, notices, header, tabs, palette, sheets.
@MainActor
final class ChromeTests: XCTestCase {
    func testADoubleClickOnTheTabBarDoesWhatTheSystemSettingSays() {
        XCTAssertEqual(WindowDragArea.DoubleClick(setting: "Minimize"), .minimize)
        XCTAssertEqual(WindowDragArea.DoubleClick(setting: "None"), .nothing)
        XCTAssertEqual(WindowDragArea.DoubleClick(setting: "Maximize"), .zoom)
        XCTAssertEqual(WindowDragArea.DoubleClick(setting: "Fill"), .zoom)
        XCTAssertEqual(WindowDragArea.DoubleClick(setting: nil), .zoom, "never set")
    }

    /// The window's least size does not depend on what it shows, and is told without measuring that.
    func testTheWindowsLeastSizeAsksNothingOfItsContent() {
        final class Asked { var times = 0 }
        struct Probe: Layout {
            let asked: Asked
            func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
                asked.times += 1
                return CGSize(width: 1140, height: 100)
            }
            func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {}
        }
        let asked = Asked()
        let window = NSHostingController(rootView: WindowContent(minimum: CGSize(width: 820, height: 480)) { Probe(asked: asked) { Color.red } })
        XCTAssertEqual(window.sizeThatFits(in: .zero), CGSize(width: 820, height: 480))
        XCTAssertEqual(window.sizeThatFits(in: CGSize(width: 900, height: 700)), CGSize(width: 900, height: 700))
        XCTAssertEqual(asked.times, 0)
        window.view.frame = CGRect(x: 0, y: 0, width: 900, height: 700)
        window.view.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(asked.times, 0, "laid out")
    }

    /// The sidebar takes the keyboard when it is clicked: on a row or beside them, not in a row's text field, nor under
    /// something that covers it.
    func testAClickInAScrollViewIsToldBeforeItActs() throws {
        struct Field: NSViewRepresentable {
            func makeNSView(context: Context) -> NSTextField { NSTextField(string: "Name") }
            func updateNSView(_ view: NSTextField, context: Context) {}
        }
        struct List: View {
            let seen: Seen
            var body: some View {
                ScrollView {
                    VStack(spacing: 0) {
                        Color.red.frame(height: 40).onTapGesture {}
                        Field().frame(height: 40)
                    }
                }
                .background(MouseDownWatcher { _ in seen.clicks += 1 })
                .overlay { if seen.covered { Color.blue.onTapGesture {} } }
                .frame(width: 200, height: 200)
            }
        }
        let seen = Seen()
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 200, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: List(seen: seen))
        func settle() {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        settle()
        func watcher(_ view: NSView?) -> MouseDownWatcher.WatcherView? {
            (view as? MouseDownWatcher.WatcherView) ?? view?.subviews.lazy.compactMap(watcher).first
        }
        let found = try XCTUnwrap(watcher(window.contentView))
        func click(fromTop y: CGFloat) throws -> Bool {
            let before = seen.clicks
            found.noteMouseDown(try XCTUnwrap(NSEvent.mouseEvent(
                with: .leftMouseDown, location: NSPoint(x: 100, y: 200 - y), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
            return seen.clicks > before
        }
        XCTAssertTrue(try click(fromTop: 20), "a row")
        XCTAssertFalse(try click(fromTop: 50), "a text field")
        XCTAssertTrue(try click(fromTop: 150), "beside the rows")
        seen.covered = true
        settle()
        XCTAssertFalse(try click(fromTop: 150), "covered")
        window.close()
    }

    func testTabsScrollWhereTheyDoNotFit() {
        XCTAssertFalse(TabBarView.scrolls(tabs: 6, width: 956), "the default window")
        XCTAssertTrue(TabBarView.scrolls(tabs: 6, width: 636), "with the Info panel open")
        XCTAssertFalse(TabBarView.scrolls(tabs: 3, width: 636))
        XCTAssertTrue(TabBarView.scrolls(tabs: 5, width: 600), "the smallest window")
        XCTAssertTrue(TabBarView.scrolls(tabs: 5, width: 700, sidebarHidden: true))
        XCTAssertTrue(TabBarView.scrolls(tabs: 7, width: 3000), "past a handful, as before")
        XCTAssertFalse(TabBarView.scrolls(tabs: 6, width: 0), "not measured yet")
        XCTAssertFalse(TabBarView.scrolls(tabs: 0, width: 100))
        // Before the tabs' own least width (about 103 pt each) could push the window wider.
        for n in 1...6 { XCTAssertTrue(TabBarView.scrolls(tabs: n, width: CGFloat(n) * 103 + 138)) }
    }

    func testTheTerminalDrawerLeavesRoomForTheMainTerminal() {
        // A split pane of the default window, the drawer on the right at its 420 pt.
        XCTAssertEqual(min(420, ThreadTerminalArea.mostDrawer(of: 477, main: 240, upTo: 1200)), 238.5)
        XCTAssertEqual(min(420, ThreadTerminalArea.mostDrawer(of: 1400, main: 240, upTo: 1200)), 420, "as dragged where it fits")
        // Sized on a large display, then shown in a 700 pt high window.
        XCTAssertEqual(min(900, ThreadTerminalArea.mostDrawer(of: 700, main: 160, upTo: 900)), 540)
        XCTAssertEqual(ThreadTerminalArea.mostDrawer(of: 200, main: 160, upTo: 900), 100, "half of a pane too small for both")
        XCTAssertEqual(ThreadTerminalArea.mostDrawer(of: 0, main: 160, upTo: 900), 900, "not measured yet")
    }

    private let base = Int(Date.now.timeIntervalSince1970 * 1000)

    private func model(_ api: FakeAPI) -> AppModel {
        AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: scratchDefaults())
    }

    private func t(_ id: String, _ status: String = "idle", title: String? = nil, kind: String = "task", ago: Int = 60,
                   _ extra: [String: Any] = [:]) -> [String: Any] {
        var j = Fixtures.threadJSON(id: id, title: title ?? id, status: status, kind: kind, extra: extra)
        j["updatedAt"] = base - ago * 1000
        return j
    }

    private func snapshot(_ threads: [[String: Any]], _ extra: [String: Any] = [:]) -> StateSnapshot {
        var s = Fixtures.stateJSON(threads: threads)
        for (k, v) in extra { s[k] = v }
        return try! WireCompat.decodeSnapshot(Fixtures.data(s))
    }

    private func permission(_ thread: String, id: String = "prm_1", tool: String = "Bash", command: String = "bun run deploy") -> [String: Any] {
        ["id": id, "threadId": thread, "status": "pending", "toolName": tool, "toolInput": ["command": command], "inputDigest": "d",
         "summary": "\(tool): \(command)", "createdAt": base, "expiresAt": 9_999_999_999_999]
    }

    private func claim(_ id: String) -> PairingClaim {
        Fixtures.decode(PairingClaim.self, ["id": id, "deviceName": "iPhone", "status": "pending", "createdAt": 1, "expiresAt": 2,
                                            "peer": ["address": "100.64.0.2", "local": false]])
    }

    private func until(_ what: String, _ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done(), what)
    }

    // MARK: Menu commands

    func testCommandDeleteInATextFieldEditsTheTextInsteadOfTheThread() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 60), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
        window.contentView?.addSubview(text)
        text.string = "a prompt"
        window.makeFirstResponder(text)
        text.setSelectedRange(NSRange(location: 8, length: 0))
        XCTAssertTrue(TextEditing.deleteToLineStart(in: window))
        XCTAssertEqual(text.string, "")
        text.isEditable = false
        XCTAssertFalse(TextEditing.deleteToLineStart(in: window), "text that is only selected: the thread is meant")
        window.makeFirstResponder(nil)
        XCTAssertFalse(TextEditing.deleteToLineStart(in: window))
        XCTAssertFalse(TextEditing.deleteToLineStart(in: nil))
    }

    func testFindNeedsAnAttachedTerminal() {
        let m = model(FakeAPI())
        let elsewhere: [String: Any] = ["pid": 5, "pids": [5], "sessionId": "s", "duplicate": false, "since": 1]
        m.store.load(snapshot([t("a"), t("u", "idle", ["unmanaged": true]), t("e", "idle", ["openElsewhere": elsewhere])]))
        for id in ["u", "e"] {
            m.open(.thread(id))
            XCTAssertFalse(m.canFind(m.store.thread(id)!), id)
            m.openFind()
            m.findNext(backwards: false)
            XCTAssertFalse(m.history(id).findOpen, "\(id): no terminal to draw a Find bar in")
        }
        m.open(.thread("a"))
        XCTAssertTrue(m.canFind(m.store.thread("a")!))
        m.findNext(backwards: false)
        XCTAssertTrue(m.history("a").findOpen)
        m.history("a").close()
    }

    func testCommandDeleteInATerminalClearsTheLineInsteadOfDeletingTheThread() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        let terminal = CcxTerminalView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        let sink = TerminalInputTests.Sink()
        terminal.terminalDelegate = sink
        window.contentView?.addSubview(terminal)
        XCTAssertTrue(window.makeFirstResponder(terminal))
        XCTAssertTrue(TextEditing.deleteToLineStart(in: window))
        XCTAssertEqual(sink.sent, [0x15], "⌃U")
        window.makeFirstResponder(nil)
        XCTAssertFalse(TextEditing.deleteToLineStart(in: window))
        XCTAssertEqual(sink.sent, [0x15])
    }

    func testThreadCommandsDoNotReachTheMainWindowBehindSettings() {
        let main = model(FakeAPI()), other = model(FakeAPI())
        let window = NSWindow(), settings = NSWindow()
        for w in [window, settings] { w.isReleasedWhenClosed = false }
        main.window = window
        XCTAssertTrue(AppCommands.target(focused: other, main: main, key: settings) === other)
        XCTAssertTrue(AppCommands.target(focused: nil, main: main, key: window) === main)
        XCTAssertTrue(AppCommands.target(focused: nil, main: main, key: nil) === main)
        XCTAssertNil(AppCommands.target(focused: nil, main: main, key: settings))
    }

    // MARK: Notifications

    private func notifier(_ store: MacStore, key: Bool = false) -> Notifier {
        let n = Notifier()
        n.isWindowKey = { key }
        n.tellsFinished = { true }
        return n
    }

    func testAPermissionOfAThreadThatIsNotOnScreenIsToldInTheKeyWindowToo() {
        let store = MacStore(api: FakeAPI())
        store.load(snapshot([t("thr_1"), t("thr_2")]))
        let n = notifier(store, key: true)
        n.isOnScreen = { $0 == "thr_1" }
        let ask = { (thread: String, id: String) in Fixtures.decode(PermissionRequest.self, self.permission(thread, id: id)) }
        n.handle(.daemon(.permission(ask("thr_1", "prm_1"))), statusBefore: nil, store: store)
        XCTAssertTrue(n.posted.isEmpty, "its banner is in front of the user")
        n.handle(.daemon(.permission(ask("thr_2", "prm_2"))), statusBefore: nil, store: store)
        XCTAssertEqual(n.posted.map(\.kind), [.permission])
    }

    func testAQuestionInTheThreadOnScreenIsToldOnceNobodyIsAtTheMac() {
        let store = MacStore(api: FakeAPI())
        store.load(snapshot([t("thr_1", "working")]))
        let n = notifier(store, key: true)
        n.isOnScreen = { _ in true }
        var away = false
        n.isUserAway = { away }
        n.handle(.daemon(.permission(Fixtures.decode(PermissionRequest.self, permission("thr_1", id: "prm_1")))), statusBefore: nil, store: store)
        XCTAssertTrue(n.posted.isEmpty, "its banner is in front of the user")
        away = true
        n.handle(.daemon(.permission(Fixtures.decode(PermissionRequest.self, permission("thr_1", id: "prm_2")))), statusBefore: nil, store: store)
        XCTAssertEqual(n.posted.map(\.kind), [.permission])
        // A finished turn stays the unread dot's to say.
        n.handle(.daemon(.threadUpserted(Fixtures.thread(t("thr_1", title: "Fix login", ["unread": ["at": 5, "text": "All tests pass."]])))), statusBefore: .working, store: store)
        XCTAssertEqual(n.posted.map(\.kind), [.permission])
    }

    func testDoneIsToldWhenATurnFinishedNotWhenItWasStopped() {
        let store = MacStore(api: FakeAPI())
        store.load(snapshot([t("thr_1", title: "Fix login")]))
        let n = notifier(store)
        n.handle(.daemon(.threadStatus(threadId: "thr_1", status: .idle)), statusBefore: .working, store: store)
        XCTAssertTrue(n.posted.isEmpty, "Esc: idle again, but nothing finished")
        let finished = Fixtures.thread(t("thr_1", title: "Fix login", ["unread": ["at": 5, "text": "All tests pass."]]))
        n.handle(.daemon(.threadUpserted(finished)), statusBefore: .idle, store: store)
        n.handle(.daemon(.threadUpserted(finished)), statusBefore: .idle, store: store)
        XCTAssertEqual(n.posted.map(\.title), ["Fix login is done"])
        XCTAssertEqual(n.posted.map(\.body), ["All tests pass."])
        n.handle(.daemon(.threadUpserted(Fixtures.thread(t("thr_1")))), statusBefore: .idle, store: store)
        XCTAssertEqual(n.withdrawn, ["done-thr_1"], "read: the notification goes too")
    }

    func testATurnThatAUsageLimitEndedIsToldAsStoppedNotDone() {
        let store = MacStore(api: FakeAPI())
        store.load(snapshot([t("thr_1", "working", title: "Fix login")]))
        let n = notifier(store)
        store.onEvent = { n.handle($0, statusBefore: $1, store: store) }
        let limit: [String: Any] = ["unread": ["at": 5, "text": "You've hit your limit · resets 3pm", "failed": true]]
        store.apply(.daemon(.threadUpserted(Fixtures.thread(t("thr_1", "working", title: "Fix login", limit)))))
        store.apply(.daemon(.threadStatus(threadId: "thr_1", status: .idle)))
        store.apply(.daemon(.threadUpserted(Fixtures.thread(t("thr_1", title: "Fix login", limit)))))
        XCTAssertEqual(n.posted.map(\.title), ["Fix login stopped"])
        XCTAssertEqual(n.posted.map(\.body), ["Usage limit reached. Resets 3pm."])
        XCTAssertEqual(Inbox.build(store.state.current).needsYou.map(\.text), ["Usage limit reached. Resets 3pm."])
    }

    func testNothingIsDoneWhileItsAgentsStillRun() {
        for tellsFinished in [true, false] {
            let store = MacStore(api: FakeAPI())
            store.load(snapshot([t("thr_1", "working", title: "Fix login")]))
            let n = notifier(store)
            n.tellsFinished = { tellsFinished }
            store.onEvent = { n.handle($0, statusBefore: $1, store: store) }
            func agent(_ status: String) {
                store.apply(.daemon(.agentUpserted(Fixtures.decode(Agent.self, [
                    "id": "a1", "threadId": "thr_1", "sessionId": "s", "kind": "subagent", "label": "Review", "status": status,
                    "startedAt": base, "agentId": "a_1"]))))
            }
            func turnEnds(at: Int) {
                store.apply(.daemon(.threadStatus(threadId: "thr_1", status: .idle)))
                store.apply(.daemon(.threadUpserted(Fixtures.thread(t("thr_1", title: "Fix login", tellsFinished ? ["unread": ["at": at]] : [:])))))
            }
            agent("running")
            turnEnds(at: 5)
            XCTAssertTrue(n.posted.isEmpty, "it goes on when the agent reports")
            agent("done")
            if tellsFinished { turnEnds(at: 5) } else {
                store.apply(.daemon(.threadStatus(threadId: "thr_1", status: .working)))
                turnEnds(at: 6)
            }
            turnEnds(at: 5)
            XCTAssertEqual(n.posted.map(\.title), ["Fix login is done"])
        }
    }

    func testAFinishNotedBeforeTheStatusIsToldOnceItIsIdle() {
        let store = MacStore(api: FakeAPI())
        store.load(snapshot([t("thr_1", "working", title: "Fix login")]))
        let n = notifier(store)
        store.onEvent = { n.handle($0, statusBefore: $1, store: store) }
        store.apply(.daemon(.threadUpserted(Fixtures.thread(t("thr_1", "working", title: "Fix login", ["unread": ["at": 5]])))))
        XCTAssertTrue(n.posted.isEmpty)
        store.apply(.daemon(.threadStatus(threadId: "thr_1", status: .idle)))
        XCTAssertEqual(n.posted.map(\.title), ["Fix login is done"])
    }

    func testWhatHappenedWhileDisconnectedIsToldOnReconnectButNotAtLaunch() {
        let store = MacStore(api: FakeAPI())
        let n = notifier(store)
        store.onLoad = { n.reloaded(from: $0, store: store) }
        store.load(snapshot([t("thr_1", "working"), t("thr_2", "working"), t("thr_3", "idle", ["unread": ["at": 1]])], ["permissions": [permission("thr_1")]]))
        XCTAssertTrue(n.posted.isEmpty, "what the app finds at launch is not news")
        store.load(snapshot([t("thr_1", "working"), t("thr_2", "idle", ["unread": ["at": 9]]), t("thr_3", "idle", ["unread": ["at": 1]])],
                            ["permissions": [permission("thr_2", id: "prm_2")]]))
        XCTAssertEqual(n.withdrawn.first, "perm-prm_1", "answered meanwhile")
        XCTAssertEqual(n.posted.map(\.kind), [.permission, .finished])
        store.load(snapshot([t("thr_2", "idle", ["unread": ["at": 9]])], ["permissions": [permission("thr_2", id: "prm_2")]]))
        XCTAssertEqual(n.posted.count, 2, "told once")
    }

    // MARK: Pairing

    func testAPhoneThatAskedDuringAnotherSheetIsShownAfterIt() async throws {
        let api = FakeAPI()
        api.pendingClaims = [claim("pcl_1")]
        let m = model(api)
        m.store.onEvent = { [weak m] event, before in m?.handle(event, statusBefore: before) }
        m.store.load(snapshot([t("thr_1")]))
        m.sheet = .renameThread("thr_1")
        await m.store.refreshPairingClaims()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(m.sheet, .renameThread("thr_1"))
        m.sheet = nil
        try await until("the phone's request shows") { m.sheet == .pairPhone }
        m.sheet = nil
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertNil(m.sheet, "closed by hand: it does not come back")
    }

    func testAnExpiredPairingCodeIsReplaced() async {
        let api = FakeAPI()
        api.offer = offer("AAAA-1111", expiresAt: base - 1000)
        let p = PairingModel(api: api)
        await p.start()
        api.offer = nil
        await p.renewWhenExpired()
        XCTAssertEqual(p.offer?.code, "AAAA-1111", "no answer: the old one stays, expired")
        XCTAssertTrue(p.expired(now: .now))
        api.offer = offer("BBBB-2222", expiresAt: base + 300_000)
        await p.renewWhenExpired()
        XCTAssertEqual(p.offer?.code, "BBBB-2222")
    }

    private func offer(_ code: String, expiresAt: Int) -> PairingOffer {
        Fixtures.decode(PairingOffer.self, [
            "code": code, "expiresAt": expiresAt, "pairingId": "p", "qr": "ccx-pair:v1:abc",
            "payload": ["v": 1, "code": code, "fingerprint": "f", "name": "Mac", "hosts": ["mac.example.ts.net"], "port": 47800, "expiresAt": expiresAt],
            "reachability": ["ok": true, "hosts": [], "listening": [], "problems": [], "tailscale": ["installed": true, "running": true, "enabled": true, "ips": [], "listening": true]],
        ])
    }

    // MARK: Never into a running program

    private func preview(_ foreground: Bool?) -> ThreadDeletePreview {
        var process: [String: Any] = ["pid": 7, "what": "program", "command": "vim notes.md"]
        process["foreground"] = foreground
        return Fixtures.decode(ThreadDeletePreview.self, [
            "threadId": "thr_1", "title": "Terminal", "kind": "terminal", "closesTab": true, "conversationKept": false, "mainRepoTouched": false,
            "requiresForce": false, "childrenMovedToTopLevel": [], "processes": [["pid": 6, "what": "shell", "command": "zsh"], process],
        ])
    }

    func testTheProgramThatHasTheTerminalIsNamed() async {
        let api = FakeAPI()
        let store = MacStore(api: api)
        api.threadPreview = preview(true)
        var job = await store.foregroundJob("thr_1")
        XCTAssertEqual(job, "vim notes.md")
        api.threadPreview = preview(nil)
        job = await store.foregroundJob("thr_1")
        XCTAssertNil(job, "in the background: the prompt is free")
        api.threadPreview = nil
        job = await store.foregroundJob("thr_1")
        XCTAssertNil(job, "an older service: as before")
    }

    // MARK: Words and choices

    func testPermissionModesReadAsWords() {
        XCTAssertNil(PermissionModeLabel.of("default"))
        XCTAssertNil(PermissionModeLabel.of(nil))
        XCTAssertEqual(PermissionModeLabel.of("acceptEdits")?.title, "Accept edits")
        XCTAssertEqual(PermissionModeLabel.of("bypassPermissions")?.warns, true)
        XCTAssertEqual(PermissionModeLabel.of("somethingNew")?.title, "somethingNew")
    }

    func testTheMostUrgentNoticeIsFirstAndAPermissionHidesSetup() {
        let all = Set(WindowNotice.allCases)
        XCTAssertEqual(WindowNotice.shown(all, permissionWaits: false).first, .stalled)
        XCTAssertEqual(WindowNotice.shown([.recovery, .readiness, .foreign], permissionWaits: false), [.foreign, .readiness, .recovery])
        XCTAssertEqual(WindowNotice.shown([.reconnecting, .folders, .signIn], permissionWaits: true), [.reconnecting])
        XCTAssertEqual(WindowNotice.shown([.folders], permissionWaits: true), [])
    }

    func testErrorsStayLongEnoughToRead() {
        XCTAssertGreaterThanOrEqual(Toast(message: "Couldn't").seconds, 12)
        XCTAssertLessThan(Toast(message: "Moved", kind: .info).seconds, 12)
    }

    func testTheEmptyPaletteShowsActionsThenRecentThreads() {
        func item(_ id: String, _ kind: PaletteItem.Kind, leads: Bool = false) -> PaletteItem {
            PaletteItem(id: id, kind: kind, title: id, subtitle: "", symbol: "x", leads: leads)
        }
        let items = (0..<20).map { item("t\($0)", .thread("t\($0)")) } + [item("lane", .lane("l"))]
            + (0..<9).map { item("a\($0)", .action("a\($0)")) } + [item("next", .action("next"), leads: true)]
        let start = PaletteSearch.start(items, excluding: "t0")
        XCTAssertEqual(start.actions.map(\.id), ["next", "a0", "a1", "a2", "a3", "a4"])
        XCTAssertEqual(start.threads.count, 12)
        XCTAssertEqual(start.threads.first?.id, "t1", "not the open one")
    }

    func testTheBranchButtonSaysWhatItDoes() {
        func row(_ extra: [String: Any]) -> BranchRow {
            .branch(Fixtures.decode(BranchInfo.self, ["name": "feature/login", "isRemote": false, "commit": "abc"].merging(extra) { $1 }), isDefault: false, isHead: false)
        }
        XCTAssertEqual(row([:]).actionTitle, "Open Branch")
        let taken = row(["checkedOutAt": "/tmp/wt", "threadId": "thr_1"])
        XCTAssertEqual(taken.actionTitle, "Go to Thread")
        XCTAssertTrue(taken.pickable)
        XCTAssertEqual(row(["checkedOutAt": "/tmp/wt", "external": true]).actionTitle, "Open Thread")
        XCTAssertEqual(BranchRow.create("new", problem: nil).actionTitle, "Create Branch…")
        XCTAssertFalse(BranchRow.create("a b", problem: "no").pickable)
        XCTAssertEqual(NewWorktreeSheet.firstFree([taken, row([:])]), 1, "not the branch that is open already")
        XCTAssertEqual(NewWorktreeSheet.firstFree([taken]), 0)
    }

    // MARK: Drawing (set CCX_TEST_RENDER_DIR to look at the pictures)

    @discardableResult
    private func render(_ name: String, _ view: some View, _ m: AppModel, _ width: CGFloat, _ height: CGFloat? = nil) async throws -> NSSize {
        let root = view.environment(m).environment(TerminalSettings(defaults: scratchDefaults())).background(Color.ccxSurfaceBase).environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root.frame(width: width, height: height))
        let size = NSSize(width: width, height: height ?? host.fittingSize.height)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.close() }
        for _ in 0..<14 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(15))
        }
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"] {
            try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
        return size
    }

    private func busyModel() -> AppModel {
        let wt: (String) -> [String: Any] = { ["worktreePath": "/tmp/\($0)", "ownsWorktree": true, "branch": $0] }
        let m = model(FakeAPI())
        m.store.load(snapshot([
            t("w1", "working", title: "Move the importer to streams", wt("feature/streaming-importer")),
            t("w2", "working", title: "Write the importer's tests"),
            t("ask", "needs_input", title: "Ship the new pricing page"),
            t("i1", title: "Fix the login redirect", ago: 480, ["unread": ["at": base]]),
            t("i2", title: "Release plan", ago: 7200, wt("release-plan")),
            t("sh", title: "Dev server", kind: "terminal", ago: 90, ["ports": [5173]]),
            t("bad", "failed", title: "Upgrade the database driver", ago: 9000, ["exitCode": 1]),
            t("d1", "done", title: "Old work", ago: 90_000), t("d2", "done", title: "Older work", ago: 190_000),
        ], [
            "permissions": [permission("ask")],
            "activities": [
                ["threadId": "w1", "state": "working", "verb": "Refactoring", "text": "x", "updatedAt": base, "startedAt": base - 200_000],
                ["threadId": "w2", "state": "working", "verb": "Ideating", "text": "x", "updatedAt": base, "startedAt": base - 20_000],
            ],
            "pullRequests": [["threadId": "w1", "pullRequests": [Fixtures.pullRequestJSON()]]],
        ]))
        return m
    }

    func testChromeDraws() async throws {
        let m = busyModel()
        for (id, thread, kind, label) in [("a1", "w2", "subagent", "Read the old importer"), ("a2", "w2", "subagent", "Write fixtures"),
                                          ("s1", "w2", "shell", "pnpm dev"), ("s2", "w1", "shell", "pnpm dev --port 5174")] {
            m.store.apply(.agentUpserted(Agent(agentID: id, agentType: nil, backgroundTaskID: nil, doing: nil, endedAt: nil, exitCode: nil,
                                               id: id, kind: kind == "shell" ? .shell : .subagent, label: label, outputPath: nil,
                                               parentAgentID: nil, sessionID: "ses_\(thread)", startedAt: Date().epochMs - 60_000, status: .running,
                                               summary: nil, threadID: thread, transcriptPath: nil, turnEndedAt: nil, workflow: nil)))
        }
        try await render("sidebar-284", SidebarView(), m, 284, 560)
        XCTAssertFalse(m.compactBackground, "a line of its own out of the box")
        try await render("sidebar-220", SidebarView(), m, 220, 560)
        m.compactBackground = true
        try await render("sidebar-compact", SidebarView(), m, 284, 560)
        m.compactBackground = false
        // With terminals of no project: their section comes first.
        let h = busyModel()
        h.store.apply(.projectUpserted(Fixtures.project(["id": "prj_home", "name": "Terminals", "repoPath": "/tmp", "kind": "workspace",
                                                         "createdAt": 1, "pinned": false, "home": true])))
        h.store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(id: "home", project: "prj_home", title: "~", kind: "terminal"))))
        h.store.refreshSidebar()
        try await render("sidebar-terminals", SidebarView(), h, 284, 560)
        for id in ["w1", "i2", "sh", "ask"] { m.open(.thread(id)) }
        try await render("tabs", TabBarView(), m, 900, 40)
        for i in 0..<9 { m.open(.file("/tmp/notes-\(i).md")) }
        try await render("tabs-many", TabBarView(), m, 700, 40)
        m.paletteOpen = true
        try await render("palette", CommandPalette(), m, 720, 620)
        try await render("shortcuts", ShortcutsPane(), m, 640, 900)
        m.store.toast = Toast(message: "Couldn't rename the thread. The background service did not answer.", details: "HTTP 503")
        for (name, sheet) in [("rename", SheetRequest.renameThread("w1")), ("nest", .nestThread("w1")), ("delete", .deleteThread("i2"))] {
            try await render("sheet-\(name)", SheetHost(request: sheet), m, 480)
        }
        try await render("window", MainView(), m, 1000, 620)
        let api = FakeAPI()
        api.offer = offer("AAAA-1111", expiresAt: base - 1000)
        let pairing = model(api)
        await pairing.pairing.start()
        try await render("sheet-pair-expired", PairPhoneSheet(), pairing, 480)
        let branch = { (name: String, extra: [String: Any]) in
            ["name": name, "isRemote": false, "commit": "abc", "subject": "Fix the login redirect"].merging(extra) { $1 }
        }
        api.branches = Fixtures.decode(ListBranchesResponse.self, ["projectId": "prj_1", "defaultBranch": "main", "currentHead": "main", "truncated": false, "branches": [
            branch("main", ["checkedOutAt": "/tmp/app", "threadId": "w2"]), branch("feature/login", [:]), branch("release", ["isRemote": true]),
        ]])
        pairing.store.load(snapshot([t("w2")]))
        try await render("sheet-branch", SheetHost(request: .newWorktree("prj_1")), pairing, 560)
    }

    func testBannersShareOneLook() async throws {
        let m = busyModel()
        m.store.apply(.threadUpserted(Fixtures.thread(t("trust", "needs_input", title: "New folder", ["awaitingTrust": true, "cwd": "/Users/me/code/shop"]))))
        let exit: (String, [String: Any]) -> [String: Any] = { what, extra in ["lastExit": ["what": what, "at": 5].merging(extra) { $1 }] }
        m.store.apply(.threadUpserted(Fixtures.thread(t("ended", "exited", title: "Ended", exit("claude", ["code": 0]).merging(["resumable": true]) { $1 }))))
        m.store.apply(.threadUpserted(Fixtures.thread(t("shell", "exited", title: "Shell", kind: "terminal", exit("shell", ["code": 1])))))
        for (id, width) in [("ask", 760.0), ("trust", 760), ("ended", 760), ("shell", 760), ("w1", 900), ("w1", 480)] {
            let thread = try XCTUnwrap(m.store.thread(id))
            try await render("pane-\(id)-\(Int(width))", ThreadPane(thread: thread), m, width, 170)
        }
        // A compact row and a card of two lines keep the same edges and at least the same height.
        let row = try await render("banner-row", Banner(symbol: "hourglass", tint: .orange, title: "Reconnecting…", detail: "Claude keeps running.",
                                                        compact: true) { Button("Retry Now") {}.buttonStyle(SecondaryButtonStyle()) }, m, 700)
        XCTAssertGreaterThanOrEqual(row.height, 36)
        XCTAssertLessThan(row.height, 40)
    }
}

@MainActor
@Observable
private final class Seen {
    var covered = false
    @ObservationIgnored var clicks = 0
}
