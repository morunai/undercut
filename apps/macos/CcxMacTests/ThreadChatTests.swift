import AppKit
import XCTest
@testable import Ccx

@MainActor
final class ThreadChatTests: XCTestCase {
    func testViewChoicePersistsPerClaudeThread() {
        let defaults = scratchDefaults()
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        func model() -> AppModel {
            AppModel(config: config, api: FakeAPI(), defaults: defaults)
        }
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
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: FakeAPI(), defaults: scratchDefaults())
        for running in [true, false] {
            let shell = Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["claudeRunning": running]))
            XCTAssertFalse(shell.canShowChat)
            model.toggleChat(shell)
            XCTAssertFalse(model.showsChat(shell))
        }
    }

    func testReviewReturnsToTerminal() {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let model = AppModel(config: config, api: FakeAPI(), defaults: scratchDefaults())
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
