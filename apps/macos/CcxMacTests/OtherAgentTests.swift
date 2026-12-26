import AppKit
import SwiftUI
import XCTest
@testable import Ccx

/// Threads of another agent than Claude: how they are named and marked, and starting one.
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

    private func until(_ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done())
    }
}
