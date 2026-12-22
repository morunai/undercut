import AppKit
import XCTest
@testable import Ccx

@MainActor
final class ThreadChatTests: XCTestCase {
    private func makeModel(defaults: UserDefaults? = nil, api: FakeAPI = FakeAPI()) -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        return AppModel(config: config, api: api, defaults: defaults ?? scratchDefaults())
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
        store.transcriptShown(TranscriptKey(threadId: thread.id, agentId: nil))
        _ = store.feed(TranscriptKey(threadId: thread.id, agentId: nil))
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

    func testAGlideToTheEndKeepsFollowingUntilTheReaderScrollsUp() {
        func position(_ y: CGFloat, _ height: CGFloat) -> ChatPosition {
            ChatPosition(content: CGRect(x: 0, y: y, width: 500, height: height), viewport: 400)
        }
        let start = position(-600, 1200), halfway = position(-700, 1200)
        XCTAssertFalse(halfway.atBottom)
        // A message in the middle of a glide.
        XCTAssertFalse(position(-700, 1500).shouldFollow(from: halfway))
        XCTAssertTrue(position(-700, 1500).shouldFollow(from: halfway, gliding: true))
        // The glide itself neither starts another one nor reads as the reader's own scrolling.
        XCTAssertFalse(halfway.shouldFollow(from: start, gliding: true))
        XCTAssertFalse(halfway.isScrolledUp(from: start))
        XCTAssertFalse(position(-700, 1500).isScrolledUp(from: halfway))
        XCTAssertTrue(position(-650, 1200).isScrolledUp(from: halfway))
        // A short reply glides, a loaded page jumps.
        XCTAssertTrue(start.isNearEnd)
        XCTAssertFalse(position(-600, 5000).isNearEnd)
    }

    func testOnlyNewContentGlidesNotAResize() {
        func position(_ height: CGFloat, width: CGFloat = 500, viewport: CGFloat = 400, scale: CGFloat = 1) -> ChatPosition {
            ChatPosition(content: CGRect(x: 0, y: -600, width: width, height: height), viewport: viewport, scale: scale)
        }
        let end = position(1000)
        XCTAssertTrue(position(1100).hasNewContent(since: end))
        XCTAssertFalse(position(1000, viewport: 360).hasNewContent(since: end), "the composer grew")
        XCTAssertFalse(position(1100, width: 420).hasNewContent(since: end), "the window is narrower")
        XCTAssertFalse(position(1100, scale: 1.1).hasNewContent(since: end), "larger text")
        XCTAssertFalse(position(900).hasNewContent(since: end))
        // They are still followed.
        XCTAssertTrue(position(1000, viewport: 360).shouldFollow(from: end))
        XCTAssertTrue(position(1100, width: 420).shouldFollow(from: end))
    }

    func testOnlyRowsBehindTheNewestOneArrive() {
        let messages = (0..<4).map { i in
            Fixtures.decode(TranscriptMessage.self, ["kind": "assistant_text", "uuid": "m\(i)", "sessionId": "s", "ts": i, "text": "\(i)"])
        }
        let feed = TranscriptFeed(turnActions: false)
        feed.append(messages)
        let rows = feed.rows[...], ids = rows.map(\.id)
        XCTAssertGreaterThanOrEqual(ids.count, 4)
        XCTAssertEqual(ChatPage.arrived(rows, after: nil), [])
        XCTAssertEqual(ChatPage.arrived(rows, after: "gone"), [])
        XCTAssertEqual(ChatPage.arrived(rows, after: ids.last), [])
        XCTAssertEqual(ChatPage.arrived(rows, after: ids[ids.count - 3]), Set(ids.suffix(2)))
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

    private func composer(_ api: FakeAPI) -> (AppModel, ChatDraft) {
        let model = makeModel(api: api)
        model.store.load(api.snapshot)
        model.showChat(Fixtures.thread())
        let draft = model.chatDraft(for: "thr_1")
        draft.text = "Dự án mới"
        return (model, draft)
    }

    func testLaunchedClearsTheDraftAndSaysSo() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        api.promptResult = PromptResponse(delivery: .launched, ok: true)
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.text, "")
        XCTAssertEqual(draft.notice, "Claude started with your message.")
    }

    func testOnlyDeliveredClearsTheDraft() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        for delivery: PromptDelivery? in [.pending, nil] {
            api.promptResult = PromptResponse(delivery: delivery, ok: true)
            await draft.send(in: model)?.value
            XCTAssertEqual(draft.text, "Dự án mới")
            XCTAssertNotNil(draft.notice)
            XCTAssertEqual(draft.sent, 0)
            if delivery == .pending { XCTAssertTrue(draft.notice?.contains("waiting in the terminal") == true) }
        }
        api.promptResult = PromptResponse(delivery: .submitted, ok: true)
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.text, "")
        XCTAssertNil(draft.notice)
        XCTAssertEqual(draft.sent, 1)
        XCTAssertFalse(draft.sending)
        XCTAssertEqual(api.calls, Array(repeating: "prompt thr_1 Dự án mới", count: 3))
    }

    func testRefusalAndConnectionFailureKeepDraft() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        api.error = DaemonClientError.http(status: 409, code: "conflict", message: "input pending\nin the terminal")
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.text, "Dự án mới")
        XCTAssertEqual(draft.notice, "Input pending in the terminal.")
        draft.text += "!"
        XCTAssertNil(draft.notice)
        api.error = URLError(.timedOut)
        await draft.send(in: model)?.value
        XCTAssertNotNil(draft.notice)
        XCTAssertEqual(draft.text, "Dự án mới!")
    }

    func testInFlightPromptBlocksDoubleReturnAndKeepsLaterEdits() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        let task = draft.send(in: model)
        XCTAssertTrue(draft.sending)
        XCTAssertNil(draft.send(in: model))
        draft.text = "Next question"
        await task?.value
        XCTAssertEqual(api.calls, ["prompt thr_1 Dự án mới"])
        XCTAssertEqual(draft.text, "Next question")
    }

    func testDraftFollowsMainOnlyAndSurvivesViewChanges() {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        let thread = Fixtures.thread()
        let a = agent("tool", thread: thread, claudeId: "agent")
        model.store.apply(.agentUpserted(a))
        model.showChat(thread, agent: a)
        XCTAssertNil(draft.send(in: model))
        model.toggleChat(thread)
        XCTAssertNil(draft.send(in: model))
        model.showChat(thread)
        XCTAssertTrue(draft.canSend(in: model))
        XCTAssertEqual(model.chatDraft(for: thread.id).text, "Dự án mới")
        XCTAssertEqual(model.chatDraft(for: "other").text, "")
        XCTAssertTrue(api.calls.isEmpty)
    }

    func testCannotSendOrStopWhileWaitingOrSendNothing() {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        model.store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(status: "needs_input"))))
        XCTAssertNil(draft.send(in: model))
        XCTAssertFalse(draft.escape(in: model))
        model.store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: ["awaitingTrust": true]))))
        XCTAssertNil(draft.send(in: model))
        model.store.apply(.threadUpserted(Fixtures.thread()))
        XCTAssertTrue(draft.canSend(in: model))
        draft.text = "  \n"
        XCTAssertNil(draft.send(in: model))
        draft.text = "Next"
        let permission = Fixtures.decode(PermissionRequest.self, ["id": "prm_1", "threadId": "thr_1", "toolName": "Bash",
            "toolInput": [:], "inputDigest": "d", "status": "pending", "createdAt": 1, "expiresAt": 2])
        model.store.apply(.permission(permission))
        XCTAssertNil(draft.send(in: model))
        setStatus("working", model)
        XCTAssertNil(draft.send(in: model, interrupting: true))
        XCTAssertNil(draft.stop(in: model), "Esc would answer the dialog")
        XCTAssertTrue(api.calls.isEmpty)
    }

    private func setStatus(_ status: String, _ model: AppModel) {
        model.store.apply(.threadStatus(threadId: "thr_1", status: ThreadStatus(rawValue: status)!))
    }

    private func said(_ text: String, _ id: String) -> DaemonEvent {
        .transcriptAppended(threadId: "thr_1", agentId: nil, messages: [
            Fixtures.decode(TranscriptMessage.self, ["kind": "user", "uuid": id, "sessionId": "s", "ts": 1, "text": text])])
    }

    func testSendingWhileClaudeWorksQueuesUntilItIsRead() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        let key = TranscriptKey(threadId: "thr_1", agentId: nil)
        model.store.transcriptShown(key)
        model.store.apply(said("Dự án mới", "old"))
        setStatus("working", model)
        api.promptResult = PromptResponse(delivery: .queued, ok: true)
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.text, "")
        XCTAssertNil(draft.notice)
        XCTAssertEqual(draft.sent, 1)
        let feed = model.store.feed(key)
        XCTAssertEqual(feed.queued.map(\.text), ["Dự án mới"], "an earlier message with the same words is not it")
        model.store.apply(said("Dự án mới", "new"))
        XCTAssertTrue(feed.queued.isEmpty)
        // Read at once.
        api.promptResult = PromptResponse(delivery: .submitted, ok: true)
        draft.text = "Stop that"
        await draft.send(in: model, interrupting: true)?.value
        XCTAssertTrue(feed.queued.isEmpty)
        // Only the activity says it works.
        setStatus("idle", model)
        model.store.apply(.threadActivity(threadId: "thr_1", activity: Fixtures.activity()))
        draft.text = "Next"
        await draft.send(in: model)?.value
        model.store.apply(.threadActivity(threadId: "thr_1", activity: nil))
        draft.text = "Idle"
        await draft.send(in: model, interrupting: true)?.value
        XCTAssertEqual(api.calls, ["prompt thr_1 Dự án mới (queue)", "prompt thr_1 Stop that (interrupt)", "prompt thr_1 Next (queue)",
                                   "prompt thr_1 Idle"])
    }

    func testAPromptRefusedBecauseClaudeJustBeganIsQueued() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        api.promptRefusal = .http(status: 409, code: "conflict", message: "thread thr_1 is working; prompts are accepted when idle")
        api.promptResult = PromptResponse(delivery: .queued, ok: true)
        await draft.send(in: model)?.value
        XCTAssertEqual(api.calls, ["prompt thr_1 Dự án mới", "prompt thr_1 Dự án mới (queue)"])
        XCTAssertEqual(draft.text, "")
        // Another refusal is final.
        draft.text = "Again"
        api.promptRefusal = .http(status: 409, code: "conflict", message: "thread thr_1 shows a dialog; answer it first")
        await draft.send(in: model)?.value
        XCTAssertEqual(api.calls.count, 3)
        XCTAssertEqual(draft.text, "Again")
        XCTAssertNotNil(draft.notice)
    }

    func testStopEndsTheTurnAndKeepsTheDraft() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        XCTAssertNil(draft.stop(in: model))
        XCTAssertFalse(draft.escape(in: model), "nothing to stop")
        setStatus("working", model)
        api.onInterrupt = { [self] in setStatus("idle", model) }
        let stop = draft.stop(in: model)
        XCTAssertTrue(draft.stopping)
        XCTAssertNil(draft.stop(in: model))
        XCTAssertTrue(draft.escape(in: model), "a second Esc is not for the editor either")
        await stop?.value
        XCTAssertFalse(draft.stopping)
        XCTAssertFalse(draft.canStop(in: model))
        XCTAssertEqual(api.calls, ["interrupt thr_1"])
        XCTAssertEqual(draft.text, "Dự án mới")
        // Something above the chat takes Esc first.
        setStatus("working", model)
        defer { InputCapture.shared.reset() }
        InputCapture.shared.modelCaptured = { true }
        XCTAssertFalse(draft.escape(in: model))
        XCTAssertEqual(api.calls.count, 1)
    }

    func testAnOlderDaemonIsNamedNotItsError() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        setStatus("working", model)
        api.error = DaemonClientError.http(status: 400, code: "bad_request", message: "PromptRequest: body: unknown property \"whileWorking\"")
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.notice, "Claude is working. Restart Undercut's service in Settings to send meanwhile.")
        XCTAssertEqual(draft.text, "Dự án mới")
        api.error = DaemonClientError.http(status: 404, code: "not_found", message: "no route /v1/threads/thr_1/interrupt")
        await draft.stop(in: model)?.value
        XCTAssertEqual(draft.notice, "Restart Undercut's service in Settings to stop Claude from here.")
        api.error = DaemonClientError.http(status: 409, code: "conflict", message: "thread thr_1 shows a dialog; answer it first")
        await draft.stop(in: model)?.value
        XCTAssertEqual(draft.notice, "Couldn't stop Claude. Thread shows a dialog; answer it first.")
    }

    private func key(_ code: UInt16, _ flags: NSEvent.ModifierFlags = [], repeated: Bool = false) throws -> NSEvent {
        let c = code == 53 ? "\u{1b}" : "\r"
        return try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0,
                                              context: nil, characters: c, charactersIgnoringModifiers: c, isARepeat: repeated, keyCode: code))
    }

    func testCommandReturnSendsNowAndEscStopsUnlessAWordIsComposed() throws {
        let editor = ChatEditor()
        var sends: [Bool] = [], stops = 0
        editor.send = { sends.append($0) }
        editor.escape = { stops += 1; return true }
        editor.keyDown(with: try key(36))
        editor.keyDown(with: try key(36, .command))
        editor.keyDown(with: try key(76, .command))
        editor.keyDown(with: try key(36, .command, repeated: true))
        XCTAssertEqual(sends, [false, true, true])
        editor.keyDown(with: try key(53))
        XCTAssertEqual(stops, 1)
        editor.keyDown(with: try key(53, repeated: true))
        XCTAssertEqual(stops, 1, "held down, it stops one turn")
        editor.setMarkedText("mới", selectedRange: NSRange(location: 3, length: 0), replacementRange: editor.selectedRange())
        editor.keyDown(with: try key(53))
        XCTAssertEqual(stops, 1)
    }

    func testShiftReturnInsertsNewlineAndReturnSendsMarkedWord() throws {
        let editor = ChatEditor()
        var draft = "", prompts: [String] = []
        editor.edit = { draft = $0 }
        editor.send = { _ in prompts.append(draft) }
        func pressReturn(_ flags: NSEvent.ModifierFlags) throws {
            editor.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                timestamp: 0, windowNumber: 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
                isARepeat: false, keyCode: 36)))
        }
        editor.insertText("Check", replacementRange: editor.selectedRange())
        try pressReturn(.shift)
        XCTAssertEqual(draft, "Check\n")
        XCTAssertTrue(prompts.isEmpty)
        editor.setMarkedText("mới", selectedRange: NSRange(location: 3, length: 0), replacementRange: editor.selectedRange())
        XCTAssertTrue(editor.hasMarkedText())
        try pressReturn([])
        XCTAssertEqual(prompts, ["Check\nmới"])
        XCTAssertFalse(editor.hasMarkedText())
    }

    func testSendButtonIncludesEntirelyMarkedDraft() {
        let editor = ChatEditor()
        var draft = "", prompt = ""
        editor.edit = { draft = $0 }
        editor.send = { _ in prompt = draft }
        editor.setMarkedText("mới", selectedRange: NSRange(location: 3, length: 0), replacementRange: editor.selectedRange())
        XCTAssertEqual(draft, "mới")
        editor.submit()
        XCTAssertEqual(prompt, "mới")
        XCTAssertFalse(editor.hasMarkedText())
    }

    func testDroppedPathsReplaceSelectionInOrder() {
        let editor = ChatEditor()
        editor.string = "Review these please"
        editor.setSelectedRange(NSRange(location: 7, length: 5))
        editor.insertFiles([URL(fileURLWithPath: "/tmp/acme cart"), URL(fileURLWithPath: "/tmp/a&b")])
        XCTAssertEqual(editor.string, "Review /tmp/acme\\ cart /tmp/a\\&b please")
    }
}
