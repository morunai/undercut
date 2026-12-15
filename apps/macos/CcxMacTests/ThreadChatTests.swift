import AppKit
import XCTest
@testable import Ccx

@MainActor
final class ThreadChatTests: XCTestCase {
    private func makeModel(defaults: UserDefaults? = nil) -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        return AppModel(config: config, api: FakeAPI(), defaults: defaults ?? scratchDefaults())
    }

    private func agent(_ id: String, thread: CcxThread, claudeId: String? = nil, kind: String = "subagent") -> Agent {
        var json: [String: Any] = ["id": id, "threadId": thread.id, "sessionId": "session", "kind": kind,
                                   "label": "Check checkout", "startedAt": 1000, "status": "running"]
        json["agentId"] = claudeId
        return Fixtures.decode(Agent.self, json)
    }

    func testOnlyAgentsOpensThePanel() {
        let defaults = scratchDefaults()
        defaults.set("transcript", forKey: "ccx.rightPanel")
        let model = makeModel(defaults: defaults)
        XCTAssertFalse(model.agentsPanelOpen)
        model.toggleAgentsPanel()
        XCTAssertTrue(model.agentsPanelOpen)
        model.toggleAgentsPanel()
        XCTAssertFalse(model.agentsPanelOpen)
        #if DEBUG
        Automation.run("panel:agents", model: model)
        XCTAssertTrue(model.agentsPanelOpen)
        Automation.run("panel:transcript", model: model)
        XCTAssertFalse(model.agentsPanelOpen)
        #endif
    }

    func testAgentOpensChatAndBackToMainKeepsPanelAndChatOpen() {
        let model = makeModel(), thread = Fixtures.thread()
        let a = agent("tool", thread: thread, claudeId: "agent")
        model.store.apply(.agentUpserted(a))
        model.toggleAgentsPanel()
        model.showChat(thread, agent: a)
        XCTAssertTrue(model.showsChat(thread))
        XCTAssertTrue(model.agentsPanelOpen)
        XCTAssertEqual(TranscriptKey(thread: thread, agent: model.chatAgent(for: thread)),
                       TranscriptKey(threadId: thread.id, agentId: "agent"))
        model.showChat(thread)
        XCTAssertTrue(model.agentsPanelOpen)
        XCTAssertTrue(model.showsChat(thread))
        XCTAssertEqual(TranscriptKey(thread: thread, agent: model.chatAgent(for: thread)),
                       TranscriptKey(threadId: thread.id, agentId: nil))
    }

    func testPendingAgentWaitsForItsOwnTranscriptId() {
        let model = makeModel(), thread = Fixtures.thread()
        let pending = agent("tool", thread: thread)
        model.store.apply(.agentUpserted(pending))
        model.showChat(thread, agent: pending)
        XCTAssertNil(TranscriptKey(thread: thread, agent: model.chatAgent(for: thread)))
        model.store.apply(.agentUpserted(agent("tool", thread: thread, claudeId: "ready")))
        XCTAssertEqual(TranscriptKey(thread: thread, agent: model.chatAgent(for: thread))?.agentId, "ready")
    }

    func testSelectionsStayWithTheirThreadsAndClearOnReturnToTerminal() {
        let model = makeModel(), a = Fixtures.thread(), b = Fixtures.thread(Fixtures.threadJSON(id: "b"))
        let first = agent("first", thread: a, claudeId: "one")
        let second = agent("second", thread: b, claudeId: "two")
        model.store.apply(.agentUpserted(first))
        model.store.apply(.agentUpserted(second))
        model.showChat(a, agent: second)
        model.showChat(a, agent: agent("job", thread: a, kind: "shell"))
        XCTAssertFalse(model.showsChat(a))
        model.showChat(a, agent: first)
        model.showChat(b, agent: second)
        XCTAssertEqual(model.chatAgent(for: a)?.id, first.id)
        XCTAssertEqual(model.chatAgent(for: b)?.id, second.id)
        model.toggleChat(a)
        model.toggleChat(a)
        XCTAssertNil(model.chatAgent(for: a))
        XCTAssertEqual(model.chatAgent(for: b)?.id, second.id)
    }

    func testAgentLiveMessagesAndPagingStaySeparateFromMain() async {
        let api = FakeAPI(), thread = Fixtures.thread()
        func message(_ id: String) -> TranscriptMessage {
            Fixtures.decode(TranscriptMessage.self, ["kind": "assistant_text", "uuid": id, "sessionId": "s", "ts": 1, "text": id])
        }
        func page(_ id: String, next: String? = nil) -> TranscriptPage {
            TranscriptPage(agentID: "agent", messages: [message(id)], nextCursor: next, sessionID: "s", threadID: thread.id)
        }
        api.transcriptPages = [nil: page("recent", next: "older"), "older": page("early")]
        let store = MacStore(api: api)
        store.apply(.transcriptAppended(threadId: thread.id, agentId: nil, messages: [message("main")]))
        await store.loadTranscript(threadId: thread.id, agentId: "agent")
        XCTAssertTrue(store.hasOlderTranscript(threadId: thread.id, agentId: "agent"))
        XCTAssertFalse(store.hasOlderTranscript(threadId: thread.id, agentId: nil))
        store.apply(.transcriptAppended(threadId: thread.id, agentId: "agent", messages: [message("live")]))
        await store.loadOlderTranscript(threadId: thread.id, agentId: "agent")
        XCTAssertEqual(store.transcript(threadId: thread.id, agentId: "agent").map(\.uuid), ["early", "recent", "live"])
        XCTAssertEqual(store.transcript(threadId: thread.id, agentId: nil).map(\.uuid), ["main"])
    }

    func testViewChoicePersistsPerClaudeThread() {
        let defaults = scratchDefaults()
        func model() -> AppModel { makeModel(defaults: defaults) }
        let a = Fixtures.thread(), b = Fixtures.thread(Fixtures.threadJSON(id: "b", kind: "fork"))
        let first = model()
        XCTAssertFalse(first.showsChat(a))
        first.toggleChat(a)
        let restored = model()
        XCTAssertTrue(restored.showsChat(a))
        XCTAssertFalse(restored.showsChat(b))
        restored.toggleChat(b)
        restored.toggleChat(a)
        XCTAssertFalse(model().showsChat(a))
        XCTAssertTrue(model().showsChat(b))
    }

    func testTerminalThreadsStayInTerminal() {
        let model = makeModel()
        for running in [true, false] {
            let shell = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["claudeRunning": running]))
            XCTAssertFalse(shell.canShowChat)
            model.toggleChat(shell)
            XCTAssertFalse(model.showsChat(shell))
        }
    }

    func testReviewReturnsToTerminal() {
        let model = makeModel()
        let thread = Fixtures.thread()
        model.toggleChat(thread)
        model.showTerminal(thread.id)
        XCTAssertFalse(model.showsChat(thread))
    }

    func testWaitsForTrustPermissionOrTerminalQuestion() {
        let prompt: [String: Any] = ["kind": "terminal", "text": "Proceed?", "since": 1]
        let question = Fixtures.thread(Fixtures.threadJSON(status: "needs_input", extra: ["pendingInput": prompt]))
        let stale = Fixtures.thread(Fixtures.threadJSON(extra: ["pendingInput": prompt]))
        let trust = Fixtures.thread(Fixtures.threadJSON(extra: ["awaitingTrust": true]))
        let ended = Fixtures.thread(Fixtures.threadJSON(status: "exited", extra: ["awaitingTrust": true]))
        XCTAssertNotNil(question.chatWaitingMessage(hasPermission: false))
        XCTAssertNotNil(Fixtures.thread(Fixtures.threadJSON(status: "needs_input")).chatWaitingMessage(hasPermission: false))
        XCTAssertNotNil(trust.chatWaitingMessage(hasPermission: false))
        XCTAssertNotNil(Fixtures.thread().chatWaitingMessage(hasPermission: true))
        XCTAssertNil(Fixtures.thread().chatWaitingMessage(hasPermission: false))
        XCTAssertNil(ended.chatWaitingMessage(hasPermission: false))
        XCTAssertNil(stale.chatWaitingMessage(hasPermission: false))
    }

    func testPageKeepsItsFirstRowAcrossAppendsAndRevealsOlderRows() {
        let messages = (0...150).map { i in
            Fixtures.decode(TranscriptMessage.self, ["kind": "assistant_text", "uuid": "m\(i)", "sessionId": "s",
                                                     "ts": i, "text": "Reply"])
        }
        let page = ChatPage(messages: Array(messages.dropLast()), firstShown: nil)
        let appended = ChatPage(messages: messages, firstShown: page.shown.first?.id)
        XCTAssertEqual(appended.shown.first?.id, page.shown.first?.id)
        XCTAssertEqual(appended.shown.last?.id, "m150")
        let older = ChatPage(messages: messages, firstShown: appended.earlier)
        XCTAssertGreaterThan(older.shown.count, appended.shown.count)
        XCTAssertNil(ChatPage(messages: messages, firstShown: older.earlier).earlier)
    }

    func testFollowOnlyFromBottomWhenMessagesGrowOrBarAppears() {
        func position(_ y: CGFloat, _ height: CGFloat, viewport: CGFloat = 400) -> ChatPosition {
            ChatPosition(content: CGRect(x: 0, y: y, width: 500, height: height), viewport: viewport)
        }
        let bottom = position(-600, 1000), reading = position(-300, 1000)
        XCTAssertTrue(bottom.atBottom)
        XCTAssertFalse(reading.shouldFollow(from: bottom))
        XCTAssertFalse(position(-300, 1500).shouldFollow(from: reading))
        XCTAssertTrue(position(-600, 1500).shouldFollow(from: bottom))
        XCTAssertTrue(position(-600, 1000, viewport: 360).shouldFollow(from: bottom))
    }

    func testCopyReplyUsesOriginalMarkdownPerMessage() {
        let texts = ["**First**\n\n> a draft", "## Second\n\n```sh\necho hello\n```\n"]
        let messages = texts.enumerated().map { i, text in
            Fixtures.decode(TranscriptMessage.self, ["kind": "assistant_text", "uuid": "m\(i)", "sessionId": "s",
                                                     "ts": i, "text": text])
        }
        let copied = ChatItem.grouped(from: messages).compactMap { item -> String? in
            guard case .assistant(let message) = item else { return nil }
            return ChatReply(message: message).markdown
        }
        XCTAssertEqual(copied, texts)
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        for text in copied {
            Ccx.copy(text, to: pasteboard)
            XCTAssertEqual(pasteboard.string(forType: .string), text)
        }
    }
}
