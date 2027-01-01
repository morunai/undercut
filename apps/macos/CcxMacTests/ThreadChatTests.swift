import AppKit
import XCTest
@testable import Ccx

@MainActor
final class ThreadChatTests: XCTestCase {
    private func makeModel(defaults: UserDefaults? = nil, api: FakeAPI = FakeAPI()) -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        return AppModel(config: config, api: api, defaults: defaults ?? scratchDefaults())
    }

    private func eventually(_ done: () -> Bool, line: UInt = #line) async throws {
        for _ in 0..<100 where !done() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(done(), line: line)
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
        model.store.apply(.threadUpserted(thread))
        model.openAgent(a.id, of: thread.id)
        XCTAssertEqual(model.selectedTab, .thread(thread.id), "from the sidebar: also when another tab is in front")
        XCTAssertEqual(model.chatAgent(for: thread)?.id, a.id)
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

    func testAnAgentOpensInTheTerminalWhenThatIsWhatTheThreadShows() async throws {
        let api = FakeAPI(), thread = Fixtures.thread()
        api.healthResult = HealthInfo(version: "1", capabilities: ["thread.viewAgent"])
        let model = makeModel(api: api), a = agent("tool", thread: thread, claudeId: "agent")
        await model.daemon.refreshHealth()
        model.store.apply(.threadUpserted(thread))
        model.store.apply(.agentUpserted(a))
        func views() -> [String] { api.calls.filter { $0.hasPrefix("view ") } }

        model.openAgent(a.id, of: thread.id)
        XCTAssertFalse(model.showsChat(thread))
        XCTAssertEqual(model.shownAgentId(thread), a.id)
        try await eventually { views() == ["view \(thread.id) tool"] }
        model.openRow(thread.id)
        XCTAssertNil(model.shownAgentId(thread))
        try await eventually { views().last == "view \(thread.id) main" }
        model.openRow(thread.id)

        // In the chat it stays in the chat.
        model.showChat(thread)
        model.openAgent(a.id, of: thread.id)
        XCTAssertEqual(model.chatAgent(for: thread)?.id, a.id)
        model.openRow(thread.id)
        XCTAssertTrue(model.showsChat(thread))
        XCTAssertNil(model.chatAgent(for: thread))
        XCTAssertEqual(views().count, 2)

        // The terminal cannot get there: the chat shows it.
        model.toggleChat(thread)
        api.viewRefusal = DaemonClientError.http(status: 409, code: "conflict", message: nil)
        model.openAgent(a.id, of: thread.id)
        try await eventually { model.chatAgent(for: thread)?.id == a.id }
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

    func testATerminalHasAChatWhileClaudeRunsInIt() {
        let model = makeModel()
        func tab(claude: Bool) -> CcxThread { Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["claudeRunning": claude])) }
        let shell = tab(claude: false), claude = tab(claude: true)
        XCTAssertFalse(shell.canShowChat)
        model.toggleChat(shell)
        XCTAssertFalse(model.showsChat(claude), "nothing to remember from a plain shell")
        model.toggleChat(claude)
        XCTAssertTrue(model.showsChat(claude))
        XCTAssertFalse(model.showsChat(shell), "Claude ended: back to the shell")
    }

    func testReviewReturnsToTerminal() {
        let model = makeModel()
        let thread = Fixtures.thread()
        model.toggleChat(thread)
        model.showTerminal(thread.id)
        XCTAssertFalse(model.showsChat(thread))
    }

    func testOnlyAWaitNoBannerExplainsPointsToTheTerminal() {
        let prompt: [String: Any] = ["kind": "terminal", "text": "Proceed?", "since": 1]
        let question = Fixtures.thread(Fixtures.threadJSON(status: "needs_input", extra: ["pendingInput": prompt]))
        let stale = Fixtures.thread(Fixtures.threadJSON(extra: ["pendingInput": prompt]))
        let trust = Fixtures.thread(Fixtures.threadJSON(extra: ["awaitingTrust": true]))
        let ended = Fixtures.thread(Fixtures.threadJSON(status: "exited", extra: ["awaitingTrust": true]))
        XCTAssertTrue(Fixtures.thread(Fixtures.threadJSON(status: "needs_input")).waitsInTerminal(hasPermission: false))
        for said in [question, stale, trust, ended, Fixtures.thread()] { XCTAssertFalse(said.waitsInTerminal(hasPermission: false)) }
        XCTAssertFalse(Fixtures.thread(Fixtures.threadJSON(status: "needs_input")).waitsInTerminal(hasPermission: true))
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

    func testTypingOnAfterReturnLeavesOnlyWhatIsNew() async {
        let (model, draft) = composer(FakeAPI())
        let task = draft.send(in: model)
        draft.text += "\nand run it"
        await task?.value
        XCTAssertEqual(draft.text, "and run it")
    }

    func testAPromptWithoutAnAnswerIsNotSentTwice() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        model.store.feed(TranscriptKey(threadId: "thr_1", agentId: nil)).load = .loaded
        api.promptRefusal = URLError(.networkConnectionLost)
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.notice, "This may have been sent. Check the chat before sending again.")
        XCTAssertEqual(draft.text, "Dự án mới")
        // It arrived after all.
        let said = Fixtures.decode(TranscriptMessage.self, ["uuid": "u1", "threadId": "thr_1", "sessionId": "s1", "kind": "user",
                                                            "ts": 1, "text": "Dự án mới"])
        model.store.feed(TranscriptKey(threadId: "thr_1", agentId: nil)).append([said])
        XCTAssertEqual(draft.text, "")
        XCTAssertNil(draft.notice)
        // Refused is something else.
        draft.text = "again"
        api.promptRefusal = URLError(.cannotConnectToHost)
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.text, "again")
        XCTAssertNotEqual(draft.notice, "This may have been sent. Check the chat before sending again.")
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

    func testATypedSlashCommandRunsAndAPastedPathDoesNot() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        func type(_ text: String) {
            draft.text = ""
            for end in text.indices { draft.text = String(text[...end]) }
        }
        type("/compact")
        await draft.send(in: model)?.value
        XCTAssertFalse(draft.isCommand)
        draft.text = "/Users/x/a.txt"
        await draft.send(in: model)?.value
        type("/clear")
        draft.text = "clear"
        XCTAssertFalse(draft.isCommand)
        type("/compact")
        await draft.attach([URL(fileURLWithPath: "/tmp/a.png")]) { _ in ["/Users/x/.ccx/uploads/a/1/a.png"] }.value
        await draft.send(in: model)?.value
        XCTAssertEqual(api.calls.count, 3)
        XCTAssertEqual(api.calls.prefix(2), ["prompt thr_1 /compact as command", "prompt thr_1 /Users/x/a.txt"])
        XCTAssertFalse(api.calls[2].contains("as command"), "a picture goes with it: a message")
        // It began to work a moment ago: the second try is still the command.
        type("/compact")
        api.promptRefusal = DaemonClientError.http(status: 409, code: "conflict", message: "thread thr_1 is working; prompts are accepted when idle")
        await draft.send(in: model)?.value
        XCTAssertEqual(api.calls.last, "prompt thr_1 /compact as command (queue)")
        draft.text = "!ls"
        api.promptRefusal = DaemonClientError.http(status: 400, code: "bad_request", message: "prompt starts with '!' (runs a shell command); send it with asCommand")
        await draft.send(in: model)?.value
        XCTAssertEqual(draft.notice, "A line that starts with ! runs a shell command. Type it in the terminal.")
        XCTAssertEqual(draft.text, "!ls")
    }

    func testASavedCommandIsStillOne() {
        let defaults = scratchDefaults()
        func drafts() -> ChatDrafts { ChatDrafts(defaults: defaults, key: "drafts", isRemote: false) }
        let first = drafts()
        first.draft(for: "a").text = "/"
        first.draft(for: "a").text = "/compact"
        first.draft(for: "b").text = "/Users/x/a.txt"
        first.save()
        let second = drafts()
        XCTAssertTrue(second.draft(for: "a").isCommand)
        XCTAssertEqual(second.draft(for: "a").text, "/compact")
        XCTAssertFalse(second.draft(for: "b").isCommand)
        second.retain(only: ["b"])
        XCTAssertFalse(drafts().draft(for: "a").isCommand)
        XCTAssertEqual(defaults.stringArray(forKey: "drafts.commands"), [])
    }

    func testADraftComesBackAsItWasTyped() async {
        let defaults = scratchDefaults()
        func drafts() -> ChatDrafts { ChatDrafts(defaults: defaults, key: "drafts", isRemote: true) }
        let first = drafts()
        first.draft(for: "a").text = "    if cart.isEmpty {\n\n"
        first.draft(for: "b").text = "  look at this\n"
        await first.draft(for: "b").attach([URL(fileURLWithPath: "/tmp/a.png")]) { _ in ["/Users/x/.ccx/uploads/a/1/a.png"] }.value
        first.draft(for: "c").text = " \n"
        first.save()
        let second = drafts()
        XCTAssertEqual(second.draft(for: "a").text, "    if cart.isEmpty {\n\n")
        XCTAssertEqual(second.draft(for: "b").text, "  look at this\n")
        XCTAssertEqual(second.draft(for: "b").pictures.map(\.path), ["/Users/x/.ccx/uploads/a/1/a.png"])
        XCTAssertTrue(second.draft(for: "c").text.isEmpty)
        XCTAssertEqual(second.draft(for: "b").prompt, "look at this\n\n/Users/x/.ccx/uploads/a/1/a.png")
    }

    func testReturnSaysWhyNothingIsSent() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        func permission(_ status: String) {
            model.store.apply(.permission(Fixtures.decode(PermissionRequest.self, ["id": "prm_1", "threadId": "thr_1", "toolName": "Bash",
                "toolInput": [:], "inputDigest": "d", "status": status, "createdAt": 1, "expiresAt": 2])))
        }
        permission("pending")
        XCTAssertNil(draft.send(in: model))
        XCTAssertEqual(draft.notice, "Answer Claude's request first.")
        XCTAssertEqual(draft.text, "Dự án mới")
        permission("allowed")
        XCTAssertNil(draft.blockReason(in: model))
        draft.blockChanged(to: nil)
        XCTAssertNil(draft.notice)
        setStatus("needs_input", model)
        XCTAssertNil(draft.send(in: model))
        XCTAssertEqual(draft.notice, "Claude is waiting for an answer in the terminal.")
        setStatus("idle", model)
        // A picture alone, still on its way.
        draft.text = ""
        let attaching = draft.attach([URL(fileURLWithPath: "/tmp/a.png")]) { $0.map(\.path) }
        XCTAssertNil(draft.send(in: model))
        XCTAssertEqual(draft.notice, "Still attaching. Send again in a moment.")
        await attaching.value
        XCTAssertNil(draft.blockReason(in: model))
        XCTAssertTrue(api.calls.isEmpty)
        // Another notice stays when a block ends.
        api.error = URLError(.timedOut)
        await draft.send(in: model)?.value
        XCTAssertNotNil(draft.notice)
        draft.blockChanged(to: nil)
        XCTAssertNotNil(draft.notice)
    }

    func testOnlyKeysThatWriteGoToTheComposer() {
        XCTAssertTrue(ChatTyping.redirects(characters: "a", modifiers: []))
        XCTAssertTrue(ChatTyping.redirects(characters: "A", modifiers: .shift))
        XCTAssertTrue(ChatTyping.redirects(characters: "/", modifiers: .capsLock))
        XCTAssertTrue(ChatTyping.redirects(characters: "ư", modifiers: []))
        XCTAssertFalse(ChatTyping.redirects(characters: "a", modifiers: .command))
        for other in [" ", "\r", "\t", "\u{1b}", "\u{7f}", "\u{F700}", "\u{F72B}", "", "ab"] {
            XCTAssertFalse(ChatTyping.redirects(characters: other, modifiers: []), other.debugDescription)
        }
    }

    func testAKeyFromTheMessagesIsTypedAtTheEndOfTheDraft() throws {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 60), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        let editor = ChatEditor(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
        let key = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0,
                                                 context: nil, characters: "7", charactersIgnoringModifiers: "7", isARepeat: false, keyCode: 89))
        XCTAssertFalse(editor.type(key), "not on screen")
        window.contentView?.addSubview(editor)
        editor.string = "Room "
        editor.setSelectedRange(NSRange(location: 0, length: 0))
        XCTAssertTrue(editor.type(key))
        XCTAssertTrue(window.firstResponder === editor)
        XCTAssertEqual(editor.string, "Room 7")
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
        api.promptRefusal = DaemonClientError.http(status: 409, code: "conflict", message: "thread thr_1 is working; prompts are accepted when idle")
        api.promptResult = PromptResponse(delivery: .queued, ok: true)
        await draft.send(in: model)?.value
        XCTAssertEqual(api.calls, ["prompt thr_1 Dự án mới", "prompt thr_1 Dự án mới (queue)"])
        XCTAssertEqual(draft.text, "")
        // Another refusal is final.
        draft.text = "Again"
        api.promptRefusal = DaemonClientError.http(status: 409, code: "conflict", message: "thread thr_1 shows a dialog; answer it first")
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

    func testASentMessageLeavesTheEditorOnceTheWordTypedAfterItIsDone() async {
        let api = FakeAPI()
        let (model, draft) = composer(api)
        draft.text = ""
        let editor = ChatEditor()
        editor.edit = { draft.text = $0 }
        editor.insertText("sửa lỗi này", replacementRange: editor.selectedRange())
        let task = draft.send(in: model)
        // Telex holds the next word while the send is on its way.
        editor.setMarkedText("và", selectedRange: NSRange(location: 2, length: 0), replacementRange: editor.selectedRange())
        await task?.value
        XCTAssertEqual(draft.text, "và")
        editor.show(draft.text)
        XCTAssertEqual(editor.string, "sửa lỗi nàyvà", "the word is not broken off")
        XCTAssertTrue(editor.hasMarkedText())
        editor.setMarkedText("vào", selectedRange: NSRange(location: 3, length: 0), replacementRange: editor.markedRange())
        XCTAssertEqual(draft.text, "vào", "the sent message does not come back into the draft")
        editor.show(draft.text)
        editor.insertText("vào ", replacementRange: editor.markedRange())
        XCTAssertEqual(editor.string, "vào ")
        XCTAssertEqual(draft.text, "vào ")
        XCTAssertEqual(editor.selectedRange(), NSRange(location: 4, length: 0))
        XCTAssertEqual(api.calls, ["prompt thr_1 sửa lỗi này"])
    }

    func testReturnWhileTheWordAfterASentMessageIsComposedSendsOnlyTheWord() {
        let editor = ChatEditor()
        var draft = "", prompts: [String] = []
        editor.edit = { draft = $0 }
        editor.send = { _ in prompts.append(draft) }
        editor.insertText("sửa lỗi này", replacementRange: editor.selectedRange())
        editor.setMarkedText("và", selectedRange: NSRange(location: 2, length: 0), replacementRange: editor.selectedRange())
        editor.show("và")
        editor.submit()
        XCTAssertEqual(prompts, ["và"])
        XCTAssertEqual(editor.string, "và")
    }

    func testAFileOnItsWayToAnotherMacHoldsTheMessage() async {
        let editor = ChatEditor(), draft = ChatDraft(threadId: "thr_1")
        var arrive: CheckedContinuation<[String]?, Never>?
        editor.uploader = { _ in await withCheckedContinuation { arrive = $0 } }
        editor.uploading = { draft.uploading($0) }
        editor.edit = { draft.text = $0 }
        editor.insertFiles([URL(fileURLWithPath: "/tmp/plan.pdf")])
        XCTAssertEqual(draft.attaching, 1)
        while arrive == nil { await Task.yield() }
        arrive?.resume(returning: ["/remote/plan.pdf"])
        while draft.attaching > 0 { await Task.yield() }
        XCTAssertEqual(draft.text, "/remote/plan.pdf ", "in the text before the message can go")
    }

    func testDroppedPathsReplaceSelectionInOrder() {
        let editor = ChatEditor()
        editor.string = "Review these please"
        editor.setSelectedRange(NSRange(location: 7, length: 5))
        editor.insertFiles([URL(fileURLWithPath: "/tmp/acme cart"), URL(fileURLWithPath: "/tmp/a&b")])
        XCTAssertEqual(editor.string, "Review /tmp/acme\\ cart /tmp/a\\&b please")
        editor.string = "Compare"
        editor.setSelectedRange(NSRange(location: 7, length: 0))
        editor.insertFiles([URL(fileURLWithPath: "/tmp/a.txt")])
        editor.insertFiles([URL(fileURLWithPath: "/tmp/b.txt")])
        XCTAssertEqual(editor.string, "Compare /tmp/a.txt /tmp/b.txt ", "ready to type on")
    }
}
