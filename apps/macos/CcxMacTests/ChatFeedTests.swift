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

    private func msgs(_ r: ClosedRange<Int>) -> [TranscriptMessage] { r.map { msg($0) } }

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

    /// The chat in a window that is never shown.
    private func chat(_ api: FakeAPI) async -> (AppModel, NSWindow, () -> NSScrollView?) {
        let defaults = scratchDefaults()
        let model = AppModel(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"]), api: api, defaults: defaults)
        model.store.load(api.snapshot)
        model.open(.thread("thr_1"))
        model.showChat(model.store.thread("thr_1")!)
        let host = NSHostingView(rootView: ThreadChat(thread: model.store.thread("thr_1")!)
            .environment(model).environment(TerminalSettings(defaults: defaults)).frame(width: 700, height: 500))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 700, height: 500), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        func find(_ view: NSView) -> NSScrollView? {
            if let s = view as? NSScrollView, !(s.documentView is NSTextView) { return s }
            for v in view.subviews { if let s = find(v) { return s } }
            return nil
        }
        await settle(window)
        return (model, window, { find(host) })
    }

    private func settle(_ window: NSWindow) async {
        for _ in 0..<12 {
            window.contentView?.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(15))
        }
    }

    private func distanceToEnd(_ scroll: NSScrollView) -> CGFloat {
        (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.maxY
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

    /// "Load earlier messages": held rows first, then the page before them; what the reader looked at stays where it is.
    func testLoadEarlierKeepsTheReadersPlace() async throws {
        let api = FakeAPI()
        api.transcriptPages = [nil: page(101...200, next: "c100"), "c100": page(1...100)]
        let (model, window, find) = await chat(api)
        defer { window.close() }
        let scroll = try XCTUnwrap(find())
        // SwiftUI builds its accessibility tree (the way to press a button in a window nobody sees) only for who asks for it.
        let enhanced = "accessibilityEnhancedUserInterface", children = Selector(("accessibilityChildren")), press = Selector(("accessibilityPerformPress"))
        NSApp.setValue(true, forKey: enhanced)
        defer { NSApp.setValue(false, forKey: enhanced) }
        func button() -> NSObject? {
            var queue: [NSObject] = [window.contentView!]
            while !queue.isEmpty {
                let e = queue.removeFirst()
                if e.responds(to: press), !(e is NSView), e.value(forKey: "accessibilityLabel") as? String == "Load earlier messages" { return e }
                if e.responds(to: children) { queue += e.perform(children)?.takeUnretainedValue() as? [NSObject] ?? [] }
            }
            return nil
        }
        var shown = [scroll.documentView!.frame.height]
        // 60 rows are shown: the 40 before them are held, then a page of 100 is fetched, 60 rows at a time.
        for step in 1...3 {
            scroll.contentView.scroll(to: .zero)
            scroll.reflectScrolledClipView(scroll.contentView)
            await settle(window)
            let before = distanceToEnd(scroll)
            _ = try XCTUnwrap(button(), "step \(step)").perform(press)
            await settle(window)
            await settle(window)
            XCTAssertEqual(distanceToEnd(scroll), before, accuracy: 60, "step \(step): the first row stays at the top")
            shown.append(scroll.documentView!.frame.height)
            XCTAssertGreaterThan(shown[step], shown[step - 1] + 500, "step \(step): more rows")
        }
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("transcript") }, ["transcript -", "transcript c100"])
        XCTAssertEqual(model.store.transcript(threadId: "thr_1", agentId: nil).count, 200)
        XCTAssertNil(button(), "the start is shown")
    }
}
