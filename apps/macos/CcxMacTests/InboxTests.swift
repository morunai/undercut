import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// The Inbox (⌘I): what waits, failed, finished unread or runs, over all projects; and what counts as read.
@MainActor
final class InboxTests: XCTestCase {
    private let base = 1_700_000_000_000
    private func t(_ id: String, _ status: String, project: String = "prj_1", at: Int = 0, extra: [String: Any] = [:]) -> [String: Any] {
        var j = Fixtures.threadJSON(id: id, project: project, title: id, status: status, extra: extra)
        j["updatedAt"] = base + at
        return j
    }

    private func unread(_ at: Int, _ text: String? = nil) -> [String: Any] {
        var u: [String: Any] = ["at": base + at]
        if let text { u["text"] = text }
        return ["unread": u]
    }

    private func snapshot(_ threads: [[String: Any]], extra: [String: Any] = [:]) -> StateSnapshot {
        var s = Fixtures.stateJSON(projects: [Fixtures.projectJSON(), Fixtures.projectJSON(id: "prj_2", name: "website")], threads: threads)
        for (k, v) in extra { s[k] = v }
        return try! WireCompat.decodeSnapshot(Fixtures.data(s))
    }

    private func inbox(_ threads: [[String: Any]], extra: [String: Any] = [:], hints: [String: String] = [:]) -> Inbox {
        Inbox.build(DaemonState(snapshot: snapshot(threads, extra: extra)), hints: hints)
    }

    private func permission(_ thread: String, at: Int, tool: String = "Bash", input: [String: Any] = ["command": "bun run deploy"]) -> [String: Any] {
        ["id": "prm_\(thread)", "threadId": thread, "status": "pending", "toolName": tool, "toolInput": input, "inputDigest": "d", "summary": "bun run deploy",
         "createdAt": base + at, "expiresAt": 9_999_999_999_999]
    }

    private func activity(_ thread: String, startedAt: Int, verb: String = "Refactoring") -> [String: Any] {
        ["threadId": thread, "state": "working", "verb": verb, "text": "\(verb)…", "updatedAt": base, "startedAt": base + startedAt]
    }

    // MARK: What is in it

    func testQuestionsFailuresAndUnreadRepliesNewestFirst() {
        let i = inbox([
            t("read", "idle"),
            t("done", "done", extra: unread(900, "x")),
            t("replied", "idle", project: "prj_2", extra: unread(100, "Merge it?")),
            t("asks", "needs_input"),
            t("trust", "needs_input", at: 50, extra: ["awaitingTrust": true]),
            t("crashed", "exited", at: 1, extra: unread(300).merging(["exitCode": 1]) { $1 }),
            t("replied-then-quit", "exited", extra: unread(20, "All green.")),
        ], extra: ["permissions": [permission("asks", at: 200)]])
        XCTAssertEqual(i.items.map(\.id), ["crashed", "asks", "replied", "trust", "replied-then-quit"])
        XCTAssertEqual(i.items.map(\.kind), [.failed, .waiting, .finished, .waiting, .finished])
        XCTAssertEqual(i.items.map(\.text), ["Claude stopped by itself (exit code 1)", "Bash · bun run deploy", "Merge it?",
                                             "Trust this folder?", "All green."])
        XCTAssertEqual(i.items[1].permissionId, "prm_asks")
        XCTAssertEqual(i.items[1].at, base + 200)
        XCTAssertEqual(i.items[2].project, "website")
        XCTAssertEqual(i.items.map(\.canMarkRead), [true, false, true, false, true])
        XCTAssertEqual(i.needsYou.map(\.id), ["trust", "asks", "crashed"], "longest waiting first")
        XCTAssertEqual(i.finished.map(\.id), ["replied", "replied-then-quit"])
        XCTAssertTrue(i.running.isEmpty)
    }

    func testANewRequestGoesBelowTheOnesThatWait() {
        let two = inbox([t("a", "needs_input"), t("b", "needs_input")],
                        extra: ["permissions": [permission("b", at: 2), permission("a", at: 1)]])
        XCTAssertEqual(two.needsYou.map(\.id), ["a", "b"])
        let three = inbox([t("c", "needs_input"), t("a", "needs_input"), t("b", "needs_input")],
                          extra: ["permissions": [permission("c", at: 3), permission("b", at: 2), permission("a", at: 1)]])
        XCTAssertEqual(three.needsYou.map(\.id), ["a", "b", "c"], "the first two stay where they are")
    }

    func testAQuestionAndAPlanSayWhatTheyAre() {
        let question: [String: Any] = ["questions": [["question": "Which database?", "options": [["label": "Postgres"]]]]]
        let i = inbox([t("q", "needs_input"), t("p", "needs_input")], extra: ["permissions": [
            permission("q", at: 2, tool: "AskUserQuestion", input: question), permission("p", at: 1, tool: "ExitPlanMode", input: ["plan": "# A"])]])
        XCTAssertEqual(i.items.map(\.text), ["Which database?", "Plan to approve"])
    }

    func testRunningThreadsLongestFirstWithTheOnesTheyStartedUnderThem() {
        let i = inbox([
            t("short", "working"),
            t("parent", "working"),
            t("child", "working", extra: ["spawnedBy": "parent"]),
            t("orphan", "working", project: "prj_2", extra: ["spawnedBy": "read"]),
            t("read", "idle"),
        ], extra: ["activities": [activity("short", startedAt: -60_000), activity("parent", startedAt: -840_000),
                                  activity("child", startedAt: -900_000)]],
           hints: ["parent": "Edit Login.tsx"])
        XCTAssertEqual(i.running.map(\.id), ["parent", "child", "short", "orphan"], "one with no known start goes last")
        XCTAssertEqual(i.running.map(\.depth), [0, 1, 0, 0])
        XCTAssertEqual(i.running.map(\.from), [nil, nil, nil, "read"])
        XCTAssertEqual(i.running[0].doing, "Refactoring… Edit Login.tsx")
        XCTAssertNil(i.running[3].since)
        XCTAssertEqual(i.summary(now: Date(timeIntervalSince1970: Double(base) / 1000)), "4 working · longest 15m")
    }

    /// Claude ended its turn, but a subagent goes on: it runs, it is not finished.
    func testABackgroundSubagentKeepsAThreadRunning() {
        let agent: [String: Any] = ["id": "a1", "threadId": "bg", "sessionId": "s", "kind": "subagent", "label": "Review the diff",
                                    "status": "running", "startedAt": base - 5_000, "agentId": "a_1"]
        let i = inbox([t("bg", "idle", extra: unread(0, "Waiting for the review."))], extra: ["agents": [agent]])
        XCTAssertTrue(i.items.isEmpty)
        XCTAssertEqual(i.running.map(\.doing), ["Review the diff"])
        XCTAssertEqual(i.running.map(\.since), [base - 5_000])
    }

    func testThreadsThatStartedEachOtherAreListedOnce() {
        let i = inbox([t("a", "working", extra: ["spawnedBy": "b"]), t("b", "working", extra: ["spawnedBy": "a"])])
        XCTAssertEqual(i.running.map(\.id).sorted(), ["a", "b"])
    }

    func testOneProject() {
        let i = inbox([t("a", "idle", extra: unread(1)), t("b", "idle", project: "prj_2", extra: unread(2)), t("c", "working", project: "prj_2")])
        XCTAssertEqual(i.projects.map(\.name), ["app", "website"])
        XCTAssertEqual(i.projects.map(\.count), [1, 2])
        XCTAssertEqual(i.filtered(project: "prj_2").items.map(\.id), ["b"])
        XCTAssertEqual(i.filtered(project: "prj_2").running.map(\.id), ["c"])
        XCTAssertEqual(i.filtered(project: nil), i)
    }

    // MARK: Read state

    private func unreadRow(_ m: AppModel, _ id: String) -> Bool? {
        m.store.sidebar.projects.flatMap { ($0.groups.flatMap(\.trees) + $0.ungrouped).flatMap(\.rows) }.first { $0.id == id }?.unread
    }

    private func model(_ api: FakeAPI) -> AppModel {
        AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: scratchDefaults())
    }

    private func patches(_ api: FakeAPI) -> [String] { api.calls.filter { $0.hasPrefix("updateThread") } }

    func testMarkingReadShowsAtOnceAndTellsTheDaemon() async {
        let api = FakeAPI()
        let m = model(api)
        m.store.load(snapshot([t("a", "idle", extra: unread(1, "Done.")), t("b", "idle", extra: unread(2)), t("c", "idle")]))
        XCTAssertEqual(m.store.inbox.items.count, 2)
        XCTAssertEqual(unreadRow(m, "a"), true)
        await m.store.markRead(["a", "b", "c"])
        XCTAssertTrue(m.store.inbox.items.isEmpty)
        XCTAssertEqual(unreadRow(m, "a"), false)
        XCTAssertEqual(patches(api).count, 2, "c had nothing to read")
        XCTAssertTrue(patches(api).allSatisfy { $0.contains("read: Optional(true)") })
    }

    func testAFailedMarkComesBack() async {
        let api = FakeAPI()
        api.snapshot = snapshot([t("a", "idle", extra: unread(1))])
        let m = model(api)
        m.store.load(api.snapshot)
        api.error = URLError(.timedOut)
        await m.store.markRead(["a"])
        XCTAssertNotNil(m.store.toast)
        api.error = nil
        await m.store.reconcile()
        XCTAssertEqual(m.store.inbox.items.map(\.id), ["a"])
    }

    /// Only what is on screen in the window in use: not behind the Inbox, not in another tab, not while away.
    func testTheThreadOnScreenIsRead() async throws {
        let api = FakeAPI()
        api.snapshot = snapshot([t("a", "idle"), t("b", "idle", extra: unread(1))])
        let (stream, feed) = AsyncStream.makeStream(of: MacEvent.self)
        api.liveEvents = stream
        let m = model(api)
        var key = false
        m.notifier.isWindowKey = { key }
        m.store.onEvent = { [weak m] in m?.handle($0, statusBefore: $1) }
        let run = Task { await m.store.run() }
        defer { run.cancel(); m.store.stop(); feed.finish() }
        for _ in 0..<200 where !m.store.isConnected { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(m.store.isConnected)
        func settle() async throws { try await Task.sleep(for: .milliseconds(60)) }

        m.open(.thread("a"))
        m.toggleInbox()
        XCTAssertNil(m.activeTab, "no command reaches the tab under the Inbox")
        feed.yield(.daemon(.threadUpserted(Fixtures.thread(t("a", "idle", extra: unread(5))))))
        try await settle()
        key = true
        m.readShown()
        try await settle()
        XCTAssertEqual(patches(api), [])
        m.toggleInbox()
        try await settle()
        XCTAssertEqual(patches(api).count, 1)
        XCTAssertTrue(patches(api)[0].hasPrefix("updateThread a "), "\(patches(api))")

        key = false
        feed.yield(.daemon(.threadUpserted(Fixtures.thread(t("a", "idle", extra: unread(9))))))
        try await settle()
        XCTAssertEqual(patches(api).count, 1, "nobody is looking")
        XCTAssertNotNil(m.store.thread("b")?.unread)
        key = true
        m.open(.thread("b"))
        try await settle()
        XCTAssertTrue(patches(api).last?.hasPrefix("updateThread b ") == true)
        XCTAssertNotNil(m.store.thread("a")?.unread, "the tab that was left is not read by leaving it")
    }

    /// In front is not enough: with nobody at the Mac a finished turn stays unread, for the phone to show.
    func testTheThreadOnScreenStaysUnreadWhileNobodyIsAtTheMac() async throws {
        let api = FakeAPI()
        api.snapshot = snapshot([t("a", "idle")])
        let (stream, feed) = AsyncStream.makeStream(of: MacEvent.self)
        api.liveEvents = stream
        let m = model(api)
        var present = false
        m.notifier.isWindowKey = { true }
        m.isUserPresent = { present }
        m.store.onEvent = { [weak m] in m?.handle($0, statusBefore: $1) }
        let run = Task { await m.store.run() }
        defer { run.cancel(); m.store.stop(); m.stop(); feed.finish() }
        for _ in 0..<200 where !m.store.isConnected { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(m.store.isConnected)
        m.open(.thread("a"))
        feed.yield(.daemon(.threadUpserted(Fixtures.thread(t("a", "idle", extra: unread(5))))))
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(patches(api), [])
        XCTAssertNotNil(m.store.thread("a")?.unread)
        present = true
        m.readShown()
        try await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(patches(api).count, 1)
        XCTAssertTrue(patches(api)[0].hasPrefix("updateThread a "), "\(patches(api))")
    }

    func testTheInboxGivesWayToWhatIsOpened() {
        let m = model(FakeAPI())
        m.store.load(snapshot([t("a", "needs_input"), t("b", "idle", extra: unread(1))]))
        m.open(.thread("b"))
        m.toggleInbox()
        m.closeSelectedTab()
        XCTAssertFalse(m.inboxOpen, "⌘W closes the Inbox")
        XCTAssertEqual(m.tabs.tabs, [.thread("b")], "not the tab under it")
        m.toggleInbox()
        m.openFromInbox("a")
        XCTAssertFalse(m.inboxOpen)
        XCTAssertEqual(m.selectedTab, .thread("a"))
        XCTAssertFalse(m.showsChat(m.store.thread("a")!), "the terminal, where the question is")
        m.toggleInbox()
        m.projectLanding = "prj_1"
        XCTAssertFalse(m.inboxOpen)
    }

    // MARK: Drawing

    /// Set CCX_TEST_RENDER_DIR to look at the pictures.
    private func render(_ name: String, _ view: some View, _ model: AppModel, size: CGSize) async throws -> NSBitmapImageRep {
        let host = NSHostingView(rootView: view.environment(model).environment(TerminalSettings(defaults: scratchDefaults()))
            .frame(width: size.width, height: size.height).background(Color(white: 0.09)).environment(\.colorScheme, .dark))
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.close() }
        for _ in 0..<12 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(15))
        }
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"] {
            try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
        return rep
    }

    private func colors(_ rep: NSBitmapImageRep) -> Int {
        var seen: Set<String> = []
        for x in stride(from: 0, to: rep.pixelsWide, by: 7) {
            for y in stride(from: 0, to: rep.pixelsHigh, by: 7) { seen.insert("\(rep.colorAt(x: x, y: y)!)") }
        }
        return seen.count
    }

    func testItDraws() async throws {
        let now = Int(Date.now.timeIntervalSince1970 * 1000) - base
        func named(_ title: String, _ j: [String: Any]) -> [String: Any] { j.merging(["title": title]) { $1 } }
        let m = model(FakeAPI())
        m.store.load(snapshot([
            named("Ship the new pricing page", t("asks", "needs_input", project: "prj_2")),
            named("Rename the settings keys", t("trust", "needs_input", at: now - 300_000, extra: ["awaitingTrust": true])),
            named("Upgrade the database driver", t("crashed", "exited", extra: unread(now - 700_000).merging(["exitCode": 1]) { $1 })),
            named("Fix the login redirect", t("r1", "idle", extra: unread(now - 60_000, "All 214 tests pass. Should I open the pull request?"))),
            named("Release plan", t("r2", "idle", project: "prj_2", extra: unread(now - 7_200_000,
                "The plan is in docs/release.md: three steps, the first one can go out today and the other two wait for the new certificates, which come next week."))),
            named("Move the importer to streams", t("w1", "working")),
            named("Write the importer's tests", t("w2", "working", extra: ["spawnedBy": "w1"])),
            named("Dark mode for the docs", t("w3", "working", project: "prj_2", extra: ["spawnedBy": "r2"])),
        ], extra: ["permissions": [permission("asks", at: now - 20_000)],
                   "statuslines": [["threadId": "w1", "raw": [:], "updatedAt": base + now - 60_000, "limit5hPct": 72, "limit7dPct": 31,
                                    "limit5hResetsAt": base + now + 9_600_000, "limit7dResetsAt": base + now + 259_200_000]],
                   "activities": [activity("w1", startedAt: now - 840_000), activity("w2", startedAt: now - 200_000, verb: "Testing"),
                                  activity("w3", startedAt: now - 45_000, verb: "Styling")]]))
        let full = try await render("inbox", InboxView(), m, size: CGSize(width: 860, height: 760))
        let narrow = try await render("inbox-narrow", InboxView(), m, size: CGSize(width: 440, height: 760))
        XCTAssertGreaterThan(colors(full), 40)
        XCTAssertGreaterThan(colors(narrow), 40)
        let request = Fixtures.decode(PermissionRequest.self, permission("asks", at: 0, tool: "AskUserQuestion", input: ["questions": [
            ["question": "Which database should the cart use?", "options": [["label": "Postgres", "description": "The one the shop uses"], ["label": "SQLite"]]],
            ["question": "Move the old carts too?", "multiSelect": true,
             "options": [["label": "The full ones"], ["label": "The empty ones"]]]]]))
        let questions = ClaudeQuestion.all(toolName: request.toolName, input: request.input)
        var picked = QuestionAnswers()
        picked.choose(0, of: 0, in: questions)
        picked.choose(0, of: 1, in: questions)
        picked.write("not those of guests", for: 1, in: questions)
        let asks = try await render("question", VStack(alignment: .leading, spacing: 20) {
            PermissionBanner(request: request)
            QuestionForm(questions: questions, answers: .constant(picked), sending: false, showTerminal: {}, send: {})
            QuestionForm(questions: questions, answers: .constant(QuestionAnswers()), sending: false, showTerminal: {}, send: nil)
        }, m, size: CGSize(width: 620, height: 800))
        XCTAssertGreaterThan(colors(asks), 20)
        _ = try await render("sidebar", SidebarView(), m, size: CGSize(width: 270, height: 520))
        let empty = model(FakeAPI())
        empty.store.load(snapshot([t("a", "idle")]))
        let none = try await render("inbox-empty", InboxView(), empty, size: CGSize(width: 860, height: 400))
        XCTAssertGreaterThan(colors(none), 5)

        let at = Date.now
        func w(_ pct: Double, resetIn: TimeInterval?, age: TimeInterval = 120) -> LimitWindow {
            LimitWindow(pct: pct, resetsAt: resetIn.map { at.addingTimeInterval($0) }, updatedAt: at.addingTimeInterval(-age), rolledOver: (resetIn ?? 1) < 0)
        }
        let panels = VStack(spacing: 12) {
            UsageLimitsView(fiveHour: w(72, resetIn: 9_600), sevenDay: w(31, resetIn: 3 * 86_400), now: at)
            UsageLimitsView(fiveHour: w(100, resetIn: 1_200), sevenDay: w(55, resetIn: 3 * 86_400), now: at)
            UsageLimitsView(fiveHour: w(80, resetIn: -600, age: 7_200), sevenDay: nil, now: at)
            UsageLimitsView(fiveHour: nil, sevenDay: nil, now: at)
        }
        let usage = try await render("usage", panels, m, size: CGSize(width: 340, height: 720))
        XCTAssertGreaterThan(colors(usage), 20)
    }
}
