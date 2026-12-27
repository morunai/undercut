import AppKit
import SwiftUI
import XCTest
@testable import Ccx

extension ChatPage {
    /// The page over a transcript grouped at once.
    init(messages: [TranscriptMessage], firstShown: String?) {
        self.init(rows: Self.rows(messages), firstShown: firstShown)
    }

    @MainActor static func feed(_ messages: [TranscriptMessage]) -> TranscriptFeed {
        let feed = TranscriptFeed(turnActions: false)
        feed.append(messages)
        return feed
    }

    static func rows(_ messages: [TranscriptMessage]) -> [ChatRowBox] {
        ChatItem.grouped(from: messages).filter { if case .turnActions = $0 { false } else { true } }.map(ChatRowBox.init)
    }
}

/// Which transcripts the Mac keeps, and what its chat shows of them.
@MainActor
final class ChatFeedTests: XCTestCase {
    private let main = TranscriptKey(threadId: "thr_1", agentId: nil)

    private func msg(_ n: Int, _ kind: String = "assistant_text", session: String = "s", text: String? = nil) -> TranscriptMessage {
        Fixtures.decode(TranscriptMessage.self, ["kind": kind, "uuid": "m\(n)", "sessionId": session, "ts": n * 1_000, "text": text ?? "Reply \(n)"])
    }

    /// Short turns, so nothing folds.
    private func msgs(_ r: ClosedRange<Int>) -> [TranscriptMessage] { r.map { msg($0, $0 % 3 == 0 ? "user" : "assistant_text") } }

    private func page(_ r: ClosedRange<Int>, next: String? = nil) -> TranscriptPage {
        TranscriptPage(agentID: nil, messages: msgs(r), nextCursor: next, sessionID: "s", threadID: "thr_1")
    }

    private func append(_ store: MacStore, _ messages: [TranscriptMessage], thread: String = "thr_1") {
        store.apply(.transcriptAppended(threadId: thread, agentId: nil, messages: messages, sessionId: "s"))
    }

    // MARK: Who keeps what

    /// A thread nobody opened keeps no messages; its sidebar row still says what the turn does.
    func testUnopenedTranscriptsAreNotKept() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        store.apply(.threadStatus(threadId: "thr_1", status: .working))
        let use = Fixtures.decode(TranscriptMessage.self, ["kind": "tool_use", "uuid": "u", "sessionId": "s", "ts": 1, "name": "Edit",
                                                           "toolUseId": "t", "input": ["file_path": "/src/LoginStep.tsx"]])
        append(store, [use])
        XCTAssertTrue(store.heldFeeds.isEmpty)
        XCTAssertEqual(store.sidebar.projects[0].ungrouped[0].rows[0].live?.detail, "Edit LoginStep.tsx")
    }

    /// A chat that was opened stays up to date behind another tab.
    func testAHiddenChatKeepsUp() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...5)]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        store.transcriptShown(main)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        store.transcriptHidden(main)
        append(store, [msg(6)])
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (1...6).map { "m\($0)" })
    }

    /// After a reconnect a hidden chat may lack messages of the gap: it takes no streamed ones until it is shown again, or they
    /// would pass for history that connects to the newest page.
    func testAHiddenChatDoesNotBridgeAReconnectGap() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        store.load(api.snapshot)
        append(store, [msg(450)])
        api.transcriptPages[nil] = page(301...500, next: "c300")
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).map(\.uuid), (301...500).map { "m\($0)" })
        XCTAssertTrue(store.hasOlderTranscript(threadId: "thr_1", agentId: nil), "201…300 stay reachable")
    }

    func testOnlyRecentChatsAreHeldAndShownOnesAreNeverDropped() async {
        let store = MacStore(api: FakeAPI())
        store.transcriptShown(main)
        _ = store.feed(main)
        for i in 0..<(MacStore.maxFeeds + 5) { _ = store.feed(TranscriptKey(threadId: "t\(i)", agentId: nil)) }
        XCTAssertEqual(store.heldFeeds.count, MacStore.maxFeeds)
        XCTAssertTrue(store.heldFeeds.contains(main))
        XCTAssertFalse(store.heldFeeds.contains(TranscriptKey(threadId: "t0", agentId: nil)))
        XCTAssertTrue(store.heldFeeds.contains(TranscriptKey(threadId: "t\(MacStore.maxFeeds + 4)", agentId: nil)))
    }

    /// A hidden chat does not grow without end: past the limit it is dropped, and fetched when it is shown again.
    func testAHiddenChatThatGrowsTooLongIsFetchedAgain() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...5)]
        let store = MacStore(api: api)
        store.load(api.snapshot)
        store.transcriptShown(main)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        append(store, msgs(6...(MacStore.maxHiddenMessages + 10)))
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).count, MacStore.maxHiddenMessages + 10, "on screen: kept")
        store.transcriptHidden(main)
        append(store, [msg(99_000)])
        XCTAssertFalse(store.heldFeeds.contains(main))
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).count, 5)
    }

    func testRemovedThreadsDropTheirChats() {
        let store = MacStore(api: FakeAPI())
        store.load(FakeAPI().snapshot)
        _ = store.feed(main)
        store.apply(.threadRemoved(id: "thr_1"))
        XCTAssertTrue(store.heldFeeds.isEmpty)
        store.load(FakeAPI().snapshot)
        _ = store.feed(main)
        store.apply(.projectRemoved(id: "prj_1"))
        XCTAssertTrue(store.heldFeeds.isEmpty)
    }

    // MARK: Rows

    /// Without turn actions the feed gives the rows a full regroup gives, minus theirs, however the messages arrive.
    func testRowsWithoutTurnActionsMatchAFullRegroup() {
        let all = PerformanceTests.messages(0..<400)
        let feed = TranscriptFeed(turnActions: false)
        var i = 0, step = 1
        while i < all.count {
            feed.append(Array(all[i..<min(all.count, i + step)]))
            if i % 31 == 0 { feed.append([all[i]]) }
            i += step
            step = step % 7 + 1
        }
        let full = ChatPage.rows(all)
        XCTAssertEqual(feed.rows.map(\.id), full.map(\.id))
        XCTAssertEqual(String(describing: feed.items), String(describing: full.map(\.item)))
        // The same message twice in one batch: the later one counts.
        feed.append([msg(9_000, text: "first"), msg(9_000, text: "second")])
        XCTAssertEqual(feed.messages.count, 401)
        XCTAssertEqual(feed.messages.last?.text, "second")
    }

    /// At the end rows far above are let go; a reader further up keeps every row.
    func testAFollowedChatStaysBounded() {
        let limit = ChatPage.limit
        let feed = ChatPage.feed(msgs(1...150))
        let opened = ChatPage(rows: feed.rows, firstShown: nil)
        XCTAssertEqual(opened.shown.count, limit)
        let first = opened.shown.first?.id
        feed.append(msgs(151...(150 + ChatPage.slack)))
        XCTAssertEqual(ChatPage(rows: feed.rows, firstShown: first, following: true).shown.first?.id, first, "not on every message")
        feed.append([msg(171)])
        let following = ChatPage(rows: feed.rows, firstShown: first, following: true)
        XCTAssertEqual(following.shown.count, limit)
        XCTAssertEqual(following.shown.last?.id, "m171")
        XCTAssertNotNil(following.earlier, "what was let go is one click away")
        XCTAssertEqual(ChatPage(rows: feed.rows, firstShown: first, following: false).shown.first?.id, first)
        XCTAssertEqual(ChatPage(rows: feed.rows, firstShown: first, wanted: 2 * limit, following: true).shown.first?.id, first,
                       "rows the reader asked for stay")
    }

    // MARK: On screen

    /// A chat opens with what fills its window; the rest of the page comes above it, out of sight.
    func testAChatOpensWithAWindowfulAndFillsItsPageAtTheEnd() async throws {
        let feed = TranscriptFeed(turnActions: false)
        feed.merge(page: TranscriptPage(agentID: nil, messages: PerformanceTests.messages(0..<400), nextCursor: nil, sessionID: "s", threadID: "thr_1"), heldAtStart: [])
        let opened = ChatPage(rows: feed.rows, firstShown: nil, height: 600)
        XCTAssertTrue((8..<40).contains(opened.shown.count), "\(opened.shown.count)")
        XCTAssertEqual(opened.shown.last?.id, feed.rows.last?.id)
        XCTAssertNotNil(opened.earlier)
        XCTAssertEqual(ChatPage(rows: feed.rows, firstShown: nil).shown.count, ChatPage.limit)
        XCTAssertEqual(ChatPage(rows: Array(feed.rows.suffix(3)), firstShown: nil, height: 600).shown.count, 3)
        // Lists, tables and code are as high as their lines.
        let lists = TranscriptFeed(turnActions: false)
        lists.append((1...40).map { msg($0, text: Array(repeating: "- item", count: 20).joined(separator: "\n")) })
        XCTAssertEqual(ChatPage(rows: lists.rows, firstShown: nil, height: 3_000).shown.count, 10)

        // The reader scrolls up before anything is added, or in the middle of it.
        for readerLeaves in [nil, 60, 165, 190, 215, 240, 270] {
            let api = FakeAPI()
            api.snapshot = PerformanceTests.state(threads: 2, agents: 0)
            api.transcriptPages = [nil: TranscriptPage(agentID: nil, messages: PerformanceTests.messages(0..<400), nextCursor: nil, sessionID: "s", threadID: "thr_1")]
            let defaults = scratchDefaults()
            let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: defaults)
            model.store.load(api.snapshot)
            let thread = try XCTUnwrap(model.store.thread("thr_1"))
            await model.store.loadTranscript(threadId: "thr_1", agentId: nil)
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            defer { window.close() }
            window.contentView = NSHostingView(rootView: ThreadChat(thread: thread).environment(model).environment(TerminalSettings(defaults: defaults))
                .frame(width: 900, height: 700))
            window.contentView?.layoutSubtreeIfNeeded()
            func scrollView(in view: NSView?) -> NSScrollView? {
                guard let view else { return nil }
                if let found = view as? NSScrollView, !(found.documentView is NSTextView) { return found }
                return view.subviews.lazy.compactMap(scrollView).first
            }
            let view = try XCTUnwrap(scrollView(in: window.contentView))
            let start = view.documentView!.frame.height
            // What each frame showed: after everything of a turn of the run loop.
            var below: [CGFloat] = []
            let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 3_000_000) { _, _ in
                MainActor.assumeIsolated { below.append(view.documentView!.frame.height - view.contentView.bounds.maxY) }
            }
            CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
            defer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
            var end: CGFloat = 0
            if let readerLeaves {
                try await Task.sleep(for: .milliseconds(readerLeaves))
                view.contentView.scroll(to: NSPoint(x: 0, y: view.contentView.bounds.minY - 200))
                view.reflectScrolledClipView(view.contentView)
                end = view.documentView!.frame.height - view.contentView.bounds.maxY
                XCTAssertGreaterThan(end, 100)
            }
            below.removeAll()
            for _ in 0..<200 where view.documentView!.frame.height < 1.5 * start { try await Task.sleep(for: .milliseconds(20)) }
            try await Task.sleep(for: .milliseconds(600))
            XCTAssertGreaterThan(view.documentView!.frame.height, 1.5 * start, "the page is filled")
            XCTAssertLessThan(below.map { abs($0 - end) }.max() ?? .infinity, 24, "what the reader looks at stays")
        }
    }

    /// The pane gets wider and as narrow as before (the drawer, the sidebar): the same height again is no news of added rows.
    func testAChatStaysAtItsEndWhenItsWidthGoesAndComesBack() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: TranscriptPage(agentID: nil, messages: PerformanceTests.messages(0..<400), nextCursor: nil, sessionID: "s", threadID: "thr_1")]
        let (_, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find()), host = try XCTUnwrap(window.contentView)
        let height = scroll.documentView!.frame.height
        for width in [CGFloat(1_000), 700, 1_000, 700] {
            window.setContentSize(NSSize(width: width, height: 500))
            host.frame.size.width = width
            await settle(window)
            XCTAssertLessThan(abs(distanceToEnd(scroll)), 25, "\(width)")
        }
        XCTAssertEqual(scroll.documentView!.frame.height, height, accuracy: 1)
    }

    /// The chat in a window that is never shown.
    private func chat(_ api: FakeAPI, height: CGFloat = 500) async -> (AppModel, NSWindow, () -> NSScrollView?) {
        let defaults = scratchDefaults()
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: defaults)
        model.store.load(api.snapshot)
        model.open(.thread("thr_1"))
        model.showChat(model.store.thread("thr_1")!)
        let host = NSHostingView(rootView: ThreadChat(thread: model.store.thread("thr_1")!)
            .environment(model).environment(TerminalSettings(defaults: defaults)).frame(minWidth: 700, maxWidth: .infinity).frame(height: height))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: height), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        func find(_ view: NSView) -> NSScrollView? {
            if let s = view as? NSScrollView, !(s.documentView is NSTextView) { return s }
            for v in view.subviews { if let s = find(v) { return s } }
            return nil
        }
        await settle(window)
        if let scroll = find(host) { await filled(scroll) }
        return (model, window, { find(host) })
    }

    private func settle(_ window: NSWindow) async {
        for _ in 0..<12 {
            window.contentView?.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(15))
        }
    }

    /// Until the chat has its whole page (`ChatColumn.fill`).
    private func filled(_ scroll: NSScrollView) async {
        var height: CGFloat = -1
        while scroll.documentView!.frame.height != height {
            height = scroll.documentView!.frame.height
            try? await Task.sleep(for: .milliseconds(300))
        }
    }

    private func loadEarlierButton(_ window: NSWindow) -> NSObject? {
        let children = Selector(("accessibilityChildren")), press = Selector(("accessibilityPerformPress"))
        var queue: [NSObject] = [window.contentView!]
        while !queue.isEmpty {
            let e = queue.removeFirst()
            if e.responds(to: press), !(e is NSView), e.value(forKey: "accessibilityLabel") as? String == "Load earlier messages" { return e }
            if e.responds(to: children) { queue += e.perform(children)?.takeUnretainedValue() as? [NSObject] ?? [] }
        }
        return nil
    }

    private func distanceToEnd(_ scroll: NSScrollView) -> CGFloat {
        (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.maxY
    }

    /// Every kind of row in one chat; `CCX_TEST_RENDER_DIR` keeps a picture.
    func testAFinishedTurnFolds() async throws {
        let api = FakeAPI()
        func m(_ n: Int, _ kind: String, _ more: [String: Any]) -> TranscriptMessage {
            Fixtures.decode(TranscriptMessage.self, ["kind": kind, "uuid": "m\(n)", "sessionId": "s", "ts": n * 1_000].merging(more) { $1 })
        }
        func step(_ n: Int, _ tool: String, _ input: [String: Any], failed: Bool = false) -> [TranscriptMessage] {
            [m(n, "tool_use", ["name": tool, "toolUseId": "c\(n)", "input": input]),
             m(n + 1, "tool_result", ["toolUseId": "c\(n)", "content": "x", "isError": failed])]
        }
        let work = [m(1, "user", ["text": "Fix the cart\n\n/Users/me/.ccx/uploads/thr_1/1-ab/Photo\\ 2.jpg"]), msg(2, text: "Let me look.")]
            + step(3, "Bash", ["command": "bun test"], failed: true) + [msg(5, text: "Now the fix.")] + step(6, "Edit", ["file_path": "/src/Cart.swift"])
        api.transcriptPages = [nil: TranscriptPage(agentID: nil, messages: work + [msg(8, text: "The cart is **fixed**."),
            m(9, "user", ["text": "Plan the next part"])] + step(10, "ExitPlanMode", ["plan": "# Move the cart\n\n1. Read it\n2. Move it"])
            + [m(12, "compact_boundary", ["preTokens": 162_000, "postTokens": 18_000]),
               m(13, "system", ["subtype": "api_error", "text": "5-hour limit reached · resets 3pm"])] + step(14, "Bash", ["command": "bun test"], failed: true),
            nextCursor: nil, sessionID: "s", threadID: "thr_1")]
        let (model, window, _) = await chat(api, height: 900)
        defer { window.close() }
        window.appearance = NSAppearance(named: .darkAqua)
        await settle(window)
        if let dir = ProcessInfo.processInfo.environment["CCX_TEST_RENDER_DIR"] {
            let host = window.contentView!
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            try rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: dir).appending(path: "mac-chat-rows.png"))
        }
        let feed = model.store.feed(main)
        XCTAssertEqual(TurnFold.rows(feed.rows, working: false).filter { $0.role != .other }.map(\.id), ["m1", "m8", "m9", "m13", "activity-m14"])
    }

    /// Return, Command-Return and Esc reach the composer, a queued prompt shows under the working line.
    func testKeysAndQueueInAWorkingChat() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...3)]
        api.promptResult = PromptResponse(delivery: .queued, ok: true)
        let (model, window, scroll) = await chat(api)
        defer { window.close() }
        let draft = model.chatDraft(for: "thr_1")
        func press(_ code: UInt16, _ c: String, _ flags: NSEvent.ModifierFlags = []) throws {
            window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
                windowNumber: window.windowNumber, context: nil, characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: code)))
        }
        model.store.apply(.threadStatus(threadId: "thr_1", status: .working))
        await settle(window)
        XCTAssertTrue(window.firstResponder is ChatEditor)
        let height = try XCTUnwrap(scroll()?.documentView?.frame.height)
        draft.text = "Then run the tests"
        await settle(window)
        try press(36, "\r")
        await settle(window)
        XCTAssertGreaterThan(try XCTUnwrap(scroll()?.documentView?.frame.height), height + 30, "the queued prompt shows")
        draft.text = "Use the other branch"
        await settle(window)
        try press(36, "\r", .command)
        await settle(window)
        try press(53, "\u{1b}")
        await settle(window)
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("prompt") || $0.hasPrefix("interrupt") },
                       ["prompt thr_1 Then run the tests (queue)", "prompt thr_1 Use the other branch (interrupt)", "interrupt thr_1"])
    }

    private func press(_ window: NSWindow, _ code: UInt16, _ c: String, _ flags: NSEvent.ModifierFlags = []) throws {
        window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: code)))
    }

    /// After a click in the messages: some keys scroll, what writes something goes to the composer.
    func testKeysInTheMessages() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let (model, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find())
        try await keysScroll(scroll, in: window)
        await settle(window)
        XCTAssertLessThan(abs(distanceToEnd(scroll)), 1, "End")
        try press(window, 4, "h", .command)
        XCTAssertEqual(model.chatDraft(for: "thr_1").text, "")
        try press(window, 4, "h")
        await settle(window)
        XCTAssertEqual(model.chatDraft(for: "thr_1").text, "h")
        XCTAssertTrue(window.firstResponder is ChatEditor)
    }

    private func keysScroll(_ scroll: NSScrollView, in window: NSWindow) async throws {
        XCTAssertTrue(window.firstResponder is ChatEditor)
        // Beside the text. Straight to what is there: a window that is not in front takes a first click for itself.
        let place = NSPoint(x: 12, y: 300)
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: place, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                     windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        try XCTUnwrap(window.contentView?.hitTest(place)).mouseDown(with: click)
        XCTAssertTrue(window.firstResponder === scroll.documentView, "\(String(describing: window.firstResponder))")
        func moved(_ code: UInt16, _ c: String, _ flags: NSEvent.ModifierFlags = []) async throws -> CGFloat {
            let before = scroll.contentView.bounds.minY
            try press(window, code, c, flags)
            // A page glides, but not under Reduce Motion.
            await settle(window)
            return scroll.contentView.bounds.minY - before
        }
        var by = try await moved(115, "\u{F729}", .function)
        XCTAssertLessThan(by, -1_000, "Home")
        by = try await moved(49, " ")
        XCTAssertGreaterThan(by, 300, "Space")
        by = try await moved(121, "\u{F72D}", .function)
        XCTAssertGreaterThan(by, 300, "Page Down")
        by = try await moved(49, " ", .shift)
        XCTAssertLessThan(by, -300, "Shift-Space")
        by = try await moved(116, "\u{F72C}", .function)
        XCTAssertLessThan(by, -300, "Page Up")
        by = try await moved(125, "\u{F701}", .function)
        XCTAssertGreaterThan(by, 5, "Down")
        by = try await moved(119, "\u{F72B}", .function)
        XCTAssertGreaterThan(by, 1_000, "End")
    }

    /// Home and End count also while a page is still being scrolled, and so does the reader's hand.
    func testAPageOnItsWayGivesWay() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let (_, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find() as? ChatScrollView)
        func go(to y: CGFloat) {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
        scroll.takeKeyboard()
        for gap in [0, 30, 60, 90] {
            go(to: 1_000)
            try press(window, 116, "\u{F72C}", .function)
            try await Task.sleep(for: .milliseconds(gap))
            try press(window, 115, "\u{F729}", .function)
            await settle(window)
            XCTAssertEqual(scroll.contentView.bounds.minY, 0, accuracy: 1, "Home \(gap) ms after Page Up")

            go(to: 1_000)
            try press(window, 116, "\u{F72C}", .function)
            try await Task.sleep(for: .milliseconds(gap))
            try press(window, 119, "\u{F72B}", .function)
            await settle(window)
            XCTAssertLessThan(abs(distanceToEnd(scroll)), 1, "End \(gap) ms after Page Up")
        }
        // Two pages, the second key while the first is on its way.
        let page = scroll.contentView.bounds.height - 40
        go(to: 0)
        try press(window, 121, "\u{F72D}", .function)
        try press(window, 121, "\u{F72D}", .function)
        await settle(window)
        XCTAssertEqual(scroll.contentView.bounds.minY, 2 * page, accuracy: 1)
        try press(window, 116, "\u{F72C}", .function)
        try await Task.sleep(for: .milliseconds(30))
        go(to: 1_200)
        await settle(window)
        XCTAssertEqual(scroll.contentView.bounds.minY, 1_200, accuracy: 1, "the reader scrolled")
    }

    /// An agent's chat has no composer: it takes the keyboard itself.
    func testAChatToReadHasTheKeyboard() async throws {
        let (model, window, _) = await chat(FakeAPI())
        defer { window.close() }
        model.store.apply(.agentUpserted(Fixtures.decode(Agent.self, ["id": "tool", "threadId": "thr_1", "sessionId": "s", "kind": "subagent",
            "label": "Check", "startedAt": 1, "status": "running", "agentId": "agent"])))
        model.showChat(model.store.thread("thr_1")!, agent: model.store.state.agents(forThread: "thr_1").first)
        await settle(window)
        XCTAssertTrue(window.firstResponder is ChatDocumentView)
        try press(window, 4, "h")
        XCTAssertEqual(model.chatDraft(for: "thr_1").text, "", "nothing to write to")
    }

    /// Scrolled, the rows only move; soon after they know their new place (a menu, a tooltip and VoiceOver ask for it).
    func testScrollingLaysNothingOut() async throws {
        let enhanced = "accessibilityEnhancedUserInterface"
        NSApp.setValue(true, forKey: enhanced)
        defer { NSApp.setValue(false, forKey: enhanced) }
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let (_, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find()), rows = try XCTUnwrap(scroll.documentView?.subviews.first)
        func buttonTop() -> CGFloat? {
            (loadEarlierButton(window)?.value(forKey: "accessibilityFrame") as? NSValue)?.rectValue.maxY
        }
        scroll.contentView.scroll(to: .zero)
        for _ in 0..<3 { await settle(window) }
        let before = try XCTUnwrap(buttonTop())
        window.contentView?.layoutSubtreeIfNeeded()
        for y in stride(from: 10.0, through: 200, by: 10) {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            XCTAssertFalse(rows.needsLayout)
        }
        for _ in 0..<3 { await settle(window) }
        XCTAssertEqual(try XCTUnwrap(buttonTop()), before + 200, accuracy: 1)
    }

    /// The turn ended while the connection was away: nothing says so but the snapshot.
    func testASnapshotEndsAQueueWhoseTurnIsOver() async throws {
        let api = FakeAPI(), store = MacStore(api: api)
        store.load(api.snapshot)
        store.feed(main).queue("Next", earlier: [])
        store.load(api.snapshot)
        XCTAssertEqual(store.feed(main).queued.count, 1, "its message may be on the way")
        try await Task.sleep(for: .seconds(3.5))
        XCTAssertTrue(store.feed(main).queued.isEmpty)
    }

    /// Rows above are let go and new ones arrive between two steps of a glide: that is not the reader scrolling up.
    func testAGlideGoesOnWhenTheRowsChangeUnderIt() async throws {
        final class Rows: NSView { override var isFlipped: Bool { true } }
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 300, height: 400))
        let rows = Rows(frame: NSRect(x: 0, y: 0, width: 300, height: 3_000)), glide = ChatGlide()
        scroll.documentView = rows
        glide.view = scroll
        func place(_ y: CGFloat) {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
        place(2_400)
        glide.isHeading = true
        XCTAssertTrue(glide.start())
        try await Task.sleep(for: .milliseconds(60))
        rows.setFrameSize(NSSize(width: 300, height: 1_500))
        place(1_100)
        rows.setFrameSize(NSSize(width: 300, height: 2_000))
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(glide.isRunning)
        XCTAssertEqual(scroll.contentView.bounds.minY, 1_600, accuracy: 1, "at the new end")

        // The reader, over the same rows: the chat is theirs.
        place(1_300)
        glide.isHeading = true
        XCTAssertTrue(glide.start())
        try await Task.sleep(for: .milliseconds(60))
        place(1_000)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(scroll.contentView.bounds.minY, 1_000, accuracy: 1)
        XCTAssertFalse(glide.isRunning || glide.isHeading)
    }

    /// Following the end across many messages (rows above are let go meanwhile); a reader further up is not moved.
    func testTheChatFollowsItsEndAndLeavesAReaderAlone() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let (model, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find())
        XCTAssertGreaterThan(scroll.documentView?.frame.height ?? 0, 1_000)
        XCTAssertLessThan(abs(distanceToEnd(scroll)), 25)
        let opened = scroll.documentView!.frame.height
        for start in stride(from: 201, to: 600, by: 7) {
            append(model.store, msgs(start...(start + 6)))
            window.contentView?.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(10))
        }
        await settle(window)
        XCTAssertLessThan(abs(distanceToEnd(scroll)), 25, "still at the end")
        XCTAssertLessThan(scroll.documentView!.frame.height, opened * 2.2, "400 messages later the chat is not 400 rows longer")

        scroll.contentView.scroll(to: NSPoint(x: 0, y: 300))
        scroll.reflectScrolledClipView(scroll.contentView)
        await settle(window)
        let reading = scroll.contentView.bounds.minY
        append(model.store, msgs(700...760))
        await settle(window)
        XCTAssertEqual(scroll.contentView.bounds.minY, reading, accuracy: 1, "the reader is not moved")
        XCTAssertGreaterThan(distanceToEnd(scroll), 1_000)
    }

    /// Opening a chat puts the cursor in the composer; an own message goes to the end even from further up.
    func testTheComposerHasTheCursorAndSendingGoesToTheEnd() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let (model, window, find) = await chat(api)
        defer { window.close() }
        XCTAssertTrue(window.firstResponder is ChatEditor)
        window.makeFirstResponder(nil)
        model.focusMain("thr_1")
        await settle(window)
        XCTAssertTrue(window.firstResponder is ChatEditor)

        let scroll = try XCTUnwrap(find())
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 300))
        scroll.reflectScrolledClipView(scroll.contentView)
        await settle(window)
        XCTAssertGreaterThan(distanceToEnd(scroll), 1_000)
        let draft = model.chatDraft(for: "thr_1")
        draft.text = "Next"
        await draft.send(in: model)?.value
        await settle(window)
        XCTAssertLessThan(abs(distanceToEnd(scroll)), 25)
    }

    /// A reply on its way grows at the end, and the finished message takes its place without moving anything.
    func testALiveReplyIsReplacedWithoutAJump() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...30)]
        let (model, window, scroll) = await chat(api)
        defer { window.close() }
        let view = try XCTUnwrap(scroll())
        func height() -> CGFloat { view.documentView?.frame.height ?? 0 }
        let lines = ["The **retry** path drops the cart.\n\n", "What I will change:\n\n", "- Keep the cart\n", "- Reuse the `paymentId`\n\n",
                     "```ts\nawait retry(payment);\n```\n\n", "The other callers stay."]
        var last = height()
        let rows = try XCTUnwrap(view.documentView?.subviews.first).frame
        defer { XCTAssertGreaterThan(view.documentView?.subviews.first?.frame.height ?? 0, rows.height) }
        for (n, line) in lines.enumerated() {
            XCTAssertEqual(view.documentView?.subviews.first?.frame, rows, "it grows apart from the rows")
            model.store.apply(part(n, line, final: n == lines.count - 1))
            await settle(window)
            XCTAssertGreaterThan(height(), last, "part \(n) shows")
            XCTAssertLessThan(abs(distanceToEnd(view)), 25, "followed")
            last = height()
        }
        append(model.store, [msg(31, text: lines.joined())])
        await settle(window)
        XCTAssertNil(model.store.feed(main).live)
        XCTAssertEqual(height(), last, accuracy: 1)
    }

    /// Showing, moving and hiding the terminals drawer keeps the chat's view, so the reader's place.
    func testTheDrawerLeavesTheChatWhereItIs() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...200)]
        let defaults = scratchDefaults()
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: defaults)
        model.store.load(api.snapshot)
        model.store.apply(.terminalUpserted(Fixtures.decode(AuxTerminal.self, [
            "id": "trm_1", "threadId": "thr_1", "title": "zsh", "cwd": "/tmp", "order": 0, "createdAt": 1, "ports": []])))
        model.open(.thread("thr_1"))
        model.showChat(model.store.thread("thr_1")!)
        let host = NSHostingView(rootView: ThreadTerminalArea(thread: model.store.thread("thr_1")!)
            .environment(model).environment(TerminalSettings(defaults: defaults)).frame(width: 900, height: 700))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close() }
        func find(_ view: NSView) -> NSScrollView? {
            if let s = view as? NSScrollView, (s.documentView?.frame.height ?? 0) > 1_000 { return s }
            for v in view.subviews { if let s = find(v) { return s } }
            return nil
        }
        await settle(window)
        let scroll = try XCTUnwrap(find(host))
        await filled(scroll)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 300))
        scroll.reflectScrolledClipView(scroll.contentView)
        await settle(window)
        let steps: [(String, () -> Void)] = [
            ("shown", { model.drawerOpen.insert("thr_1") }), ("moved", { model.drawerOnRight.toggle() }), ("hidden", { model.hideDrawer("thr_1") }),
        ]
        for (name, step) in steps {
            let size = scroll.frame.size
            step()
            await settle(window)
            XCTAssertNotEqual(scroll.frame.size, size, "\(name): the drawer takes its room")
            XCTAssertTrue(find(host) === scroll, "\(name): the same chat")
            XCTAssertGreaterThan(distanceToEnd(scroll), 1_000, name)
        }
        XCTAssertTrue(window.firstResponder is ChatEditor, "the keyboard is back in the composer")
    }

    func testAFailedPageSaysSoAndLoadsOnTheNextTry() async {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...3)]
        let store = MacStore(api: api)
        api.error = URLError(.timedOut)
        let failed = await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertFalse(failed)
        api.error = nil
        let loaded = await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertTrue(loaded)
        XCTAssertEqual(store.transcript(threadId: "thr_1", agentId: nil).count, 3)
    }

    /// "Load earlier messages": held rows first, then the page before them; what the reader looked at stays where it is.
    func testLoadEarlierKeepsTheReadersPlace() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(101...200, next: "c100"), "c100": page(1...100)]
        let (model, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find())
        // SwiftUI builds its accessibility tree (the way to press a button in a window nobody sees) only for who asks for it.
        let enhanced = "accessibilityEnhancedUserInterface", press = Selector(("accessibilityPerformPress"))
        NSApp.setValue(true, forKey: enhanced)
        defer { NSApp.setValue(false, forKey: enhanced) }
        var shown = [scroll.documentView!.frame.height]
        // 60 rows are shown: the 40 before them are held, then a page of 100 is fetched, 60 rows at a time.
        for step in 1...3 {
            scroll.contentView.scroll(to: .zero)
            scroll.reflectScrolledClipView(scroll.contentView)
            await settle(window)
            let before = distanceToEnd(scroll)
            _ = try XCTUnwrap(loadEarlierButton(window), "step \(step)").perform(press)
            await settle(window)
            await settle(window)
            XCTAssertEqual(distanceToEnd(scroll), before, accuracy: 60, "step \(step): the first row stays at the top")
            shown.append(scroll.documentView!.frame.height)
            XCTAssertGreaterThan(shown[step], shown[step - 1] + 500, "step \(step): more rows")
        }
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("transcript") }, ["transcript -", "transcript c100"])
        XCTAssertEqual(model.store.transcript(threadId: "thr_1", agentId: nil).count, 200)
        XCTAssertNil(loadEarlierButton(window), "the start is shown")
    }

    /// The pages before a long turn's answer hold only its work: one press goes on to your message.
    func testLoadEarlierPassesPagesThatFoldAway() async throws {
        let api = FakeAPI()
        func work(_ r: ClosedRange<Int>, next: String?) -> TranscriptPage {
            TranscriptPage(agentID: nil, messages: r.map { msg($0) }, nextCursor: next, sessionID: "s", threadID: "thr_1")
        }
        api.transcriptPages = [nil: work(200...300, next: "b"), "b": work(100...199, next: "a"),
                               "a": TranscriptPage(agentID: nil, messages: [msg(1, "user")] + work(2...99, next: nil).messages, nextCursor: "0", sessionID: "s", threadID: "thr_1")]
        let (model, window, _) = await chat(api)
        defer { window.close() }
        let enhanced = "accessibilityEnhancedUserInterface"
        NSApp.setValue(true, forKey: enhanced)
        defer { NSApp.setValue(false, forKey: enhanced) }
        await settle(window)
        _ = try XCTUnwrap(loadEarlierButton(window)).perform(Selector(("accessibilityPerformPress")))
        await settle(window)
        await settle(window)
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("transcript") }, ["transcript -", "transcript b", "transcript a"])
        XCTAssertEqual(TurnFold.rows(model.store.feed(main).rows, working: false).map(\.id), ["time-m1", "m1", "fold-m300", "m300"])
    }

    // MARK: Live replies

    private func part(_ n: Int, _ text: String, final: Bool = false, id: String = "live", session: String = "s") -> DaemonEvent {
        .transcriptPartial(LivePart(threadId: "thr_1", sessionId: session, messageId: id, part: n, text: text, isFinal: final))
    }

    private func liveStore() -> (MacStore, TranscriptFeed) {
        let store = MacStore(api: FakeAPI())
        store.transcriptShown(main)
        return (store, store.feed(main))
    }

    func testALiveReplyGrowsAndGivesWayToItsMessage() {
        let (store, feed) = liveStore()
        append(store, [msg(1, "user", text: "Hi")])
        store.apply(part(0, "First\n"))
        store.apply(part(1, "Second"))
        XCTAssertEqual(feed.live?.text, "First\nSecond")
        // The turn's end can overtake the message: a whole reply waits for it, half a one does not.
        store.apply(part(2, "\n", final: true))
        store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        XCTAssertNotNil(feed.live)
        append(store, [msg(2, text: "First\nSecond")])
        XCTAssertNil(feed.live)
        XCTAssertTrue(feed.isSettledLive(feed.rows.last!), "it was on screen: no second fade")
        XCTAssertFalse(feed.isSettledLive(feed.rows.first!))
    }

    func testAFinishedReplyNeverComesBack() {
        let (store, feed) = liveStore()
        store.apply(part(0, "First", final: true))
        append(store, [msg(1, text: "First")])
        append(store, (2...12).map { msg($0, "tool_use") })
        store.apply(.threadStatus(threadId: "thr_2", status: .idle))
        XCTAssertNil(feed.live)
        store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        XCTAssertNil(feed.live)
        // Its message first, its last part afterwards.
        store.apply(part(0, "Second\n", id: "live2"))
        append(store, [msg(13, text: "Second\nend")])
        store.apply(part(1, "end", final: true, id: "live2"))
        append(store, (14...24).map { msg($0, "tool_use") })
        store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        XCTAssertNil(feed.live)
    }

    func testAChatThatChangedSessionSaysWhenItCannotLoad() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(1...3)]
        let store = MacStore(api: api)
        store.transcriptShown(main)
        let feed = store.feed(main)
        await store.loadTranscript(threadId: "thr_1", agentId: nil)
        XCTAssertEqual(feed.load, .loaded)
        api.error = NSError(domain: "test", code: 1)
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [], sessionId: "s2"))
        for _ in 0..<200 where feed.load != .failed { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(feed.load, .failed)
    }

    func testAMessageBeforeItsLastPartIsNotShownTwice() {
        let (store, feed) = liveStore()
        store.apply(part(0, "First\n"))
        append(store, [msg(1, text: "First\nSecond")])
        XCTAssertNil(feed.live)
        store.apply(part(1, "Second", final: true))
        XCTAssertNil(feed.live)
        store.apply(part(0, "Next\n", id: "live2"))
        XCTAssertEqual(feed.live?.text, "Next\n")
        // The message before it says something else.
        append(store, [msg(2, "tool_use")])
        XCTAssertEqual(feed.live?.text, "Next\n")
    }

    func testALiveReplyEndsWhenItsTextCannotBeWhole() {
        let (store, feed) = liveStore()
        store.apply(part(0, "First\n"))
        store.apply(part(2, "Third\n"))
        XCTAssertNil(feed.live, "a part is missing")
        store.apply(part(3, "Fourth\n"))
        XCTAssertNil(feed.live)
        store.apply(part(0, "Again\n", id: "live2"))
        store.apply(.threadStatus(threadId: "thr_1", status: .needsInput))
        XCTAssertNotNil(feed.live, "Claude still works on it")
        store.apply(.threadStatus(threadId: "thr_1", status: .idle))
        XCTAssertNil(feed.live, "interrupted")
        store.apply(part(0, "More\n", id: "live3"))
        append(store, [msg(9, "user", text: "Stop")])
        XCTAssertNil(feed.live, "the next turn began")
    }

    func testAChatOpenedHalfwayShowsAllOfTheReply() {
        let store = MacStore(api: FakeAPI())
        store.apply(part(0, "First\n"))
        store.apply(part(1, "Second\n"))
        XCTAssertEqual(store.feed(main).live?.text, "First\nSecond\n")
        XCTAssertNil(store.feed(TranscriptKey(threadId: "thr_1", agentId: "ag")).live)
    }

    func testLiveMarkdownEndsAtTheNewestText() async throws {
        let live = LiveMarkdown()
        let paragraph = String(repeating: "word ", count: 80) + "\n\n"
        for n in 1...20 { live.show(String(repeating: paragraph, count: n)) }
        for _ in 0..<200 where live.blocks.count != 20 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(live.blocks.count, 20)
        live.show("Short")
        XCTAssertEqual(live.blocks.count, 1)
    }
}
