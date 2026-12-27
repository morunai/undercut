import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// Threads of another agent than Claude: how they are named and marked, starting one, and handing a thread over.
@MainActor
final class OtherAgentTests: XCTestCase {
    private static let codexFeatures = ["chat", "prompt", "interrupt", "approvals", "questions", "plan", "fork", "handoff", "model"]

    private static func agentJSON(_ id: String, name: String, ready: Bool = true, version: String? = "1.0", reason: String? = nil,
                                  features: [String]) -> [String: Any] {
        var a: [String: Any] = ["id": id, "name": name, "ready": ready, "features": features]
        a["version"] = version
        a["reason"] = reason
        return a
    }

    private static func agentsJSON(codexReady: Bool = true, version: String? = "0.177.4") -> [[String: Any]] {
        [agentJSON("claude", name: "Claude", features: codexFeatures + ["titleSync", "viewAgent", "agents", "takeover", "outsideSessions", "trustButton", "skipPermissions"]),
         agentJSON("codex", name: "Codex", ready: codexReady, version: version, reason: codexReady ? nil : "Update Codex to 0.177 or later.", features: codexFeatures)]
    }

    private static func snapshot(_ threads: [[String: Any]], agents: [[String: Any]]? = agentsJSON(), extra: [String: Any] = [:]) -> StateSnapshot {
        var s = Fixtures.stateJSON(threads: threads)
        s["availableAgents"] = agents
        for (k, v) in extra { s[k] = v }
        return try! WireCompat.decodeSnapshot(Fixtures.data(s))
    }

    private static let codexThread = Fixtures.threadJSON(id: "thr_x", title: "Review the parser", extra: ["agent": "codex", "activeSessionId": "ses_x"])
    private static let claudeThread = Fixtures.threadJSON(extra: ["activeSessionId": "ses_c"])

    private func model(_ threads: [[String: Any]] = [codexThread, claudeThread], agents: [[String: Any]]? = agentsJSON(),
                       capabilities: [String] = ["agents.codex", "thread.handoff", "branches"], api: FakeAPI = FakeAPI(),
                       defaults: UserDefaults? = nil) async -> AppModel {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-test", "CCX_PORT": "47998"])
        let defaults = defaults ?? scratchDefaults()
        api.snapshot = Self.snapshot(threads, agents: agents)
        api.healthResult = HealthInfo(version: "1", capabilities: capabilities)
        let model = AppModel(config: config, api: api, daemon: DaemonManager(config: config, api: api, bundled: nil, defaults: defaults), defaults: defaults)
        await model.daemon.refreshHealth()
        model.store.load(api.snapshot)
        return model
    }

    private static func message(_ id: String, _ kind: String = "user", _ text: String, session: String = "ses_x") -> TranscriptMessage {
        Fixtures.decode(TranscriptMessage.self, ["uuid": id, "kind": kind, "text": text, "sessionId": session, "ts": 1_000])
    }

    private static func preview(digest: String = "d1", warnings: [[String: Any]] = []) -> HandoffPreview {
        Fixtures.decode(HandoffPreview.self, ["threadId": "thr_1", "from": "claude", "to": "codex", "recipient": "OpenAI", "text": "[Undercut handoff from Claude Code]\n\nThe task",
                                              "digest": digest, "removedSecrets": 0, "warnings": warnings])
    }

    // MARK: Name, mark, features

    func testAThreadIsNamedAfterItsAgentAndOnlyOtherAgentsCarryAMark() {
        let codex = Fixtures.thread(Self.codexThread), claude = Fixtures.thread(Self.claudeThread)
        XCTAssertEqual([codex.agentName, claude.agentName], ["Codex", "Claude"])
        XCTAssertEqual([codex.otherAgent, claude.otherAgent], ["codex", nil])
        XCTAssertNil(Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "claude"])).otherAgent)
        XCTAssertEqual(Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "gemini"])).agentName, "gemini", "one this app does not know, by its id")
        XCTAssertEqual(CodingAgent.resumeCommand("codex", session: "s"), "codex resume s")
        XCTAssertEqual(CodingAgent.resumeCommand(nil, session: "s"), "claude --resume s")

        let rows = SidebarModel.build(state: DaemonState(snapshot: Self.snapshot([Self.codexThread, Self.claudeThread])), groups: []).projects[0].ungrouped.flatMap(\.rows)
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0.agent) }), ["thr_x": "codex", "thr_1": nil])
        XCTAssertEqual(rows.first { $0.id == "thr_x" }.map { SidebarA11y.rowLabel($0, preview: false) }?.contains("Codex"), true)
    }

    func testFeaturesDecideWhatIsOffered() async {
        let model = await model()
        let codex = model.store.thread("thr_x")!, claude = model.store.thread("thr_1")!
        XCTAssertTrue(model.supports(.fork, codex))
        XCTAssertFalse(model.supports(.takeover, codex))
        XCTAssertTrue(model.supports(.takeover, claude))
        // A daemon that knows only Claude lists no agents: its threads can do everything, as before.
        XCTAssertTrue([AgentInfo]().supports(.trustButton, agent: nil))
        XCTAssertFalse([AgentInfo]().supports(.fork, agent: "gemini"))
    }

    func testTextsOfAThreadNameItsAgent() {
        XCTAssertEqual(PermissionModeLabel.of("auto", agent: "Codex")?.help, "Codex decides itself which steps are safe to run without asking.")
        XCTAssertEqual(DeletePreviewText.stopLines([Fixtures.decode(DeleteProcess.self, ["what": "claude", "command": "codex", "pid": 1])], agent: "Codex").first?.text,
                       "Quits Codex. A reply in progress is interrupted.")
        XCTAssertEqual(ChatError.notice(nil, agent: "Codex"), "Codex hit an error.")
        XCTAssertEqual(ChatError.notice("You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM."), "Usage limit reached. Resets at 3:05 PM.")
        XCTAssertEqual(ChatError.notice("Claude usage limit reached. Resets 3pm"), "Usage limit reached. Resets 3pm.")
    }

    // MARK: Starting one

    func testAnotherAgentIsOfferedOnlyWhereItCanStart() async {
        let old = await model(capabilities: ["branches"])
        XCTAssertEqual(old.otherAgents.map(\.id), [], "a daemon without the capability")
        let missing = await model(agents: Self.agentsJSON(codexReady: false, version: nil))
        XCTAssertEqual(missing.otherAgents.map(\.id), [], "never installed")
        let outdated = await model(agents: Self.agentsJSON(codexReady: false))
        XCTAssertEqual(outdated.otherAgents.map(\.reason), ["Update Codex to 0.177 or later."])
        outdated.chooseAgent("codex", projectId: "prj_1")
        XCTAssertEqual(outdated.newThreadAgent("prj_1"), "claude", "not while it is not ready")
    }

    func testTheChoiceIsRememberedPerProject() async throws {
        let api = FakeAPI(), defaults = scratchDefaults()
        let first = await model(api: api, defaults: defaults)
        XCTAssertEqual(first.newThreadAgent("prj_1"), "claude")
        first.newThread(.claude, projectId: "prj_1")
        try await until { api.calls.contains("createThread prj_1 claude") }
        first.newThread(.claude, projectId: "prj_1", agent: "codex")
        try await until { api.calls.contains("createThread prj_1 claude agent=codex") }
        first.newThread(.terminal, projectId: "prj_1")
        try await until { api.calls.contains("createThread prj_1 terminal") }

        let next = await model(api: api, defaults: defaults)
        XCTAssertEqual(next.newThreadAgent("prj_1"), "codex")
        XCTAssertEqual(next.newThreadAgent("prj_2"), "claude")
        next.chooseAgent("claude", projectId: "prj_1")
        XCTAssertEqual(next.newThreadAgent("prj_1"), "claude")
    }

    func testTheRequestNamesOnlyAnotherAgent() {
        func keys(_ choice: NewThreadChoice, _ agent: String?) -> Set<String> {
            Set(MacDaemonClient.createRequest(projectId: "p", choice: choice, title: nil, agent: agent).keys)
        }
        XCTAssertEqual(keys(.claude, "codex"), ["projectId", "agent"])
        XCTAssertEqual(keys(.claude, "claude"), ["projectId"], "older daemons refuse the key")
        XCTAssertEqual(keys(.claude, nil), ["projectId"])
        XCTAssertEqual(keys(.terminal, "codex"), ["projectId", "kind"])
    }

    // MARK: Limits

    func testLimitsOfAnotherAgentAreNeverClaudes() {
        func line(_ thread: String, _ extra: [String: Any]) -> [String: Any] {
            ["threadId": thread, "updatedAt": 1_000, "raw": [String: Any]()].merging(extra) { $1 }
        }
        let resets = 9_000_000
        let state = ObservedState()
        state.load(Self.snapshot([Self.codexThread, Self.claudeThread, Fixtures.threadJSON(id: "thr_y", extra: ["agent": "codex"])], extra: ["statuslines": [
            line("thr_x", ["agentLimits": [["usedPct": 91, "windowMin": 10_080], ["usedPct": 40, "windowMin": 300, "resetsAt": resets]]]),
            line("thr_y", ["agentLimits": [["usedPct": 55, "windowMin": 299 + 1, "resetsAt": resets]]]),
            line("thr_1", ["limit5hPct": 12]),
        ]]))
        let now = Date(timeIntervalSince1970: 2_000)
        XCTAssertEqual(state.accountLimits(now: now).fiveHour?.pct, 12)
        XCTAssertNil(state.accountLimits(now: now).sevenDay)
        let codex = state.agentLimits(now: now)
        XCTAssertEqual(codex.map(\.agent), ["codex"])
        XCTAssertEqual(codex[0].windows.map(\.label), ["5h", "7d"])
        XCTAssertEqual(codex[0].windows.map(\.name), ["5-hour limit", "Weekly limit"])
        XCTAssertEqual(codex[0].windows.map(\.limit.pct), [55, 91], "one account: the highest figure of the window")
    }

    func testAWindowIsNamedByItsLength() {
        func window(_ minutes: Int) -> AgentLimits.Window {
            .init(minutes: minutes, limit: LimitWindow(pct: 1, resetsAt: nil, updatedAt: .now, rolledOver: false))
        }
        XCTAssertEqual([299, 300, 1440, 10_079, 43_200].map { window($0).label }, ["5h", "5h", "1d", "7d", "30d"])
        XCTAssertEqual([300, 1440, 10_080, 43_200].map { window($0).name }, ["5-hour limit", "Daily limit", "Weekly limit", "30-day limit"])
    }

    // MARK: Handoff

    func testWhoCanGoOnWithAThread() async {
        let model = await model()
        XCTAssertEqual(model.handoffTargets(model.store.thread("thr_1")!).map(\.id), ["codex"])
        XCTAssertEqual(model.handoffTargets(model.store.thread("thr_x")!).map(\.id), ["claude"])
        XCTAssertEqual(model.handoffTargets(Fixtures.thread(Fixtures.threadJSON())).map(\.id), [], "no conversation yet")
        XCTAssertEqual(model.handoffTargets(Fixtures.thread(Fixtures.threadJSON(kind: "terminal", extra: ["activeSessionId": "s"]))).map(\.id), [])
        let old = await self.model(capabilities: ["agents.codex"])
        XCTAssertEqual(old.handoffTargets(old.store.thread("thr_1")!).map(\.id), [])
    }

    func testTheSheetSendsWhatWasShown() async {
        let api = FakeAPI()
        api.handoffPreviews = [Self.preview()]
        api.handedOver = Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "codex", "handoff": ["from": "claude", "to": "codex", "at": 1, "state": "starting", "sessionId": "ses_c"]]))
        let model = await model(api: api)
        let draft = HandoffDraft(threadId: "thr_1", to: "codex", store: model.store)
        XCTAssertFalse(draft.canSend, "not before the text is there")
        await draft.load()
        XCTAssertFalse(api.calls.contains { $0.hasPrefix("handoff ") }, "opening it changes nothing")
        draft.note = String(repeating: "ệ", count: 1400)
        XCTAssertTrue(draft.noteIsTooLong, "bytes, not letters")
        draft.note = "  Kiểm tra lại phần giỏ hàng  "
        let sent = await draft.send()
        XCTAssertTrue(sent)
        XCTAssertEqual(api.calls.last { $0.hasPrefix("handoff ") }, "handoff thr_1 codex d1 note=Kiểm tra lại phần giỏ hàng stop=false")
        XCTAssertEqual(model.store.thread("thr_1")?.isHandingOver, true)
    }

    func testARefusalShowsTheNewTextAndAsksAgain() async {
        let api = FakeAPI()
        api.handoffPreviews = [Self.preview(), Self.preview(digest: "d2", warnings: [["kind": "working", "text": "Claude is working."]])]
        api.handoffRefusal = DaemonClientError.http(status: 409, code: "conflict", message: "The conversation has changed.")
        let model = await model(api: api)
        let draft = HandoffDraft(threadId: "thr_1", to: "codex", store: model.store)
        await draft.load()
        let refused = await draft.send()
        XCTAssertFalse(refused)
        XCTAssertEqual(draft.problem, "The conversation has changed.")
        XCTAssertEqual(draft.preview?.digest, "d2")
        XCTAssertEqual(api.calls.filter { $0.hasPrefix("handoff ") }.count, 1, "never by itself")
        let sent = await draft.send()
        XCTAssertTrue(sent)
        XCTAssertEqual(api.calls.last { $0.hasPrefix("handoff ") }, "handoff thr_1 codex d2 note=- stop=true")
    }

    func testTheHandedOverTextIsRecognised() {
        let given = ChatHandoff(Self.message("m", "user", "[Undercut handoff from Claude Code]\n\nThe task: fix the cart"))
        XCTAssertEqual(given?.from, "Claude")
        XCTAssertEqual(given?.text, "The task: fix the cart")
        XCTAssertEqual(ChatHandoff(Self.message("m", "user", "[Undercut handoff from Codex]\nx"))?.from, "Codex")
        XCTAssertNil(ChatHandoff(Self.message("m", "user", "What does [Undercut handoff from Codex] mean?")))
        XCTAssertNil(ChatHandoff(Self.message("m", "assistant_text", "[Undercut handoff from Codex]")))
    }

    func testAHandedOverChatStartsEmptyAndKeepsTheEarlierOneToRead() async throws {
        let api = FakeAPI()
        api.transcriptPages[nil] = Fixtures.decode(TranscriptPage.self, ["threadId": "thr_1", "sessionId": "ses_c", "messages": [
            ["uuid": "c1", "kind": "user", "text": "Fix the cart", "sessionId": "ses_c", "ts": 1]]])
        let model = await model(api: api), store = model.store, key = TranscriptKey(threadId: "thr_1", agentId: nil)
        model.showChat(store.thread("thr_1")!)
        store.transcriptShown(key)
        await store.loadTranscript(key)
        XCTAssertEqual(store.feed(key).messages.map(\.uuid), ["c1"])

        var over: [String: Any] = ["agent": "codex", "handoff": ["from": "claude", "to": "codex", "at": 1, "state": "starting", "sessionId": "ses_c"]]
        store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: over))))
        XCTAssertTrue(store.feed(key).messages.isEmpty, "Codex has said nothing yet")
        // Claude's last line arrives late.
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [Self.message("c2", "assistant_text", "Stopped.", session: "ses_c")], sessionId: "ses_c"))
        XCTAssertTrue(store.feed(key).messages.isEmpty)
        over["activeSessionId"] = "ses_new"
        store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: over))))
        store.apply(.transcriptAppended(threadId: "thr_1", agentId: nil, messages: [Self.message("x1", "user", "[Undercut handoff from Claude Code]\n\nGo on", session: "ses_new")], sessionId: "ses_new"))
        XCTAssertEqual(store.feed(key).messages.last?.uuid, "x1")

        let thread = store.thread("thr_1")!
        model.showEarlier(thread, session: "ses_c")
        XCTAssertEqual(model.earlierSession(for: thread), "ses_c")
        XCTAssertFalse(model.chatDraft(for: "thr_1").canSend(in: model), "only to read")
        await store.loadTranscript(TranscriptKey(threadId: "thr_1", agentId: nil, sessionId: "ses_c"))
        XCTAssertTrue(api.calls.contains("transcript - of ses_c"))
        model.showChat(thread)
        XCTAssertNil(model.earlierSession(for: thread))
    }

    func testBackWithTheFirstAgentItsConversationIsThereAgain() async throws {
        for (opened, state) in [(false, "starting"), (true, "starting"), (true, "failed")] {
            let api = FakeAPI()
            let page = Fixtures.decode(TranscriptPage.self, ["threadId": "thr_1", "sessionId": "ses_c", "messages": [
                ["uuid": "c1", "kind": "user", "text": "Fix the cart", "sessionId": "ses_c", "ts": 1]]])
            api.transcriptPages[nil] = page
            let store = await model(api: api).store, key = TranscriptKey(threadId: "thr_1", agentId: nil)
            store.transcriptShown(key)
            await store.loadTranscript(key)
            let handoff: [String: Any] = ["from": "claude", "to": "codex", "at": 1, "state": state, "sessionId": "ses_c"]
            store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "codex", "handoff": handoff]))))
            XCTAssertTrue(store.feed(key).messages.isEmpty)
            if opened {
                // The chat was opened anew while Codex asked something.
                api.transcriptPages[nil] = Fixtures.decode(TranscriptPage.self, ["threadId": "thr_1", "sessionId": "", "messages": [Any]()])
                await store.loadTranscript(key)
                api.transcriptPages[nil] = page
            }
            store.apply(.threadUpserted(Fixtures.thread(Self.claudeThread)))
            try await until { store.feed(key).messages.map(\.uuid) == ["c1"] }
        }
    }

    func testWhileTheOtherAgentHasNotGotTheWorkThereIsAWayBackAndNothingIsSent() async {
        func thread(_ state: String, to: String = "codex", _ more: [String: Any] = [:]) -> CcxThread {
            let handoff: [String: Any] = ["from": "claude", "to": to, "at": 7, "state": state, "sessionId": "ses_c"]
            return Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "codex", "handoff": handoff].merging(more) { $1 }))
        }
        XCTAssertEqual(["starting", "failed", "done"].map { thread($0).unfinishedHandoff?.from }, ["claude", "claude", nil])
        XCTAssertNil(thread("failed", to: "claude").unfinishedHandoff, "the first agent has it")
        let model = await model()
        for (now, reason) in [
            (thread("starting"), "Codex is taking over. You can send this in a moment."),
            (thread("failed"), "Codex didn't get the work. Try the handoff again or go back to Claude first."),
            (thread("done", ["activeSessionId": "ses_n"]), nil),
        ] {
            model.store.apply(.threadUpserted(now))
            model.showChat(now)
            XCTAssertEqual(model.chatDraft(for: "thr_1").blockReason(in: model), reason)
        }
        let asks = Fixtures.decode(PendingInput.self, ["kind": "terminal", "text": "Usually whether you trust this folder", "since": 1])
        XCTAssertEqual(asks.beforeHandoff(to: "Codex"), "Usually whether you trust this folder. Once it is answered, Codex takes over.")
    }

    func testTheNoteOfAHandoffThatDidNotGetThroughIsThereForTheNextTry() async {
        let api = FakeAPI()
        api.handoffPreviews = [Self.preview(), Self.preview(), Self.preview()]
        let handoff: [String: Any] = ["from": "claude", "to": "codex", "at": 1, "state": "starting", "sessionId": "ses_c"]
        api.handedOver = Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "codex", "handoff": handoff]))
        let store = await model(api: api).store
        let first = HandoffDraft(threadId: "thr_1", to: "codex", store: store)
        await first.load()
        first.note = "Mind the tests"
        _ = await first.send()
        XCTAssertEqual(HandoffDraft(threadId: "thr_1", to: "codex", store: store).note, "Mind the tests")
        store.apply(.threadUpserted(Fixtures.thread(Fixtures.threadJSON(extra: ["agent": "codex", "handoff": handoff.merging(["state": "done"]) { $1 }]))))
        XCTAssertEqual(HandoffDraft(threadId: "thr_1", to: "codex", store: store).note, "")
    }

    func testMoreLevelsOfEffortThanFitBesideEachOtherAreAMenu() {
        XCTAssertTrue(ModelChoice.fitsInARow(["low", "medium", "high", "xhigh", "max"]))
        XCTAssertFalse(ModelChoice.fitsInARow(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]))
    }

    func testAFailedHandoffIsUndoneBeforeItIsTriedAgain() async throws {
        let handoff: [String: Any] = ["from": "claude", "to": "codex", "at": 7, "state": "failed", "sessionId": "ses_c", "error": "Codex ended before it took over."]
        let api = FakeAPI()
        api.undoneHandoff = Fixtures.thread(Self.claudeThread)
        let model = await model([Fixtures.threadJSON(extra: ["agent": "codex", "handoff": handoff])], api: api)
        let thread = model.store.thread("thr_1")!
        XCTAssertEqual(model.failedHandoffToShow(thread)?.error, "Codex ended before it took over.")
        model.retryHandoff(thread)
        try await until { model.sheet == .handoff("thr_1", to: "codex") }
        XCTAssertTrue(api.calls.contains("undoHandoff thr_1"))
        XCTAssertEqual(model.store.thread("thr_1")?.agentName, "Claude")
        model.dismissHandoff(thread)
        XCTAssertNil(model.failedHandoffToShow(thread))
    }

    func testALimitOffersTheOtherAgentInItsNotification() {
        let store = MacStore(api: FakeAPI()), notifier = Notifier()
        notifier.isWindowKey = { false }
        notifier.tellsFinished = { true }
        notifier.handoffTarget = { $0 == "thr_1" ? "codex" : nil }
        store.onEvent = { notifier.handle($0, statusBefore: $1, store: store) }
        store.load(Self.snapshot([Self.claudeThread, Self.codexThread]))
        func stop(_ json: [String: Any], _ text: String) {
            var json = json
            json["unread"] = ["at": 5, "failed": true, "text": text]
            store.apply(MacEvent.daemon(.threadUpserted(Fixtures.thread(json))))
        }
        stop(Self.claudeThread, "Claude usage limit reached. Resets 3pm")
        stop(Self.codexThread, "Something broke")
        XCTAssertEqual(notifier.posted.map(\.category), [Notifier.limitCategory("codex"), nil])
    }

    func testOnlyTheErrorAtTheEndOffersToGoOn() {
        func box(_ item: ChatItem) -> ChatRowBox { ChatRowBox(item) }
        let error = box(.error(Self.message("e", "system", "limit"))), reply = box(.assistant(Self.message("a", "assistant_text", "Done")))
        XCTAssertEqual(ChatPage.endingError([reply, error][...]), "e")
        XCTAssertNil(ChatPage.endingError([error, reply][...]))
    }

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done())
    }
}
