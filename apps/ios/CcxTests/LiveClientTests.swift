import Foundation
import Testing
@testable import Ccx

@Suite("Daemon URL policy (ATS is not enough)")
struct DaemonURLPolicyTests {
    @Test(arguments: [
        "http://127.0.0.1:47800", "127.0.0.1:47800", "http://localhost:47800", "http://100.64.0.1:47800",
        "http://100.127.255.254:47800", "http://my-mac.tail1234.ts.net:47800",
        "https://example.com", "  http://100.101.102.103:47800/  ",
    ])
    func accepts(_ input: String) throws {
        _ = try DaemonURLPolicy.parse(input)
    }

    @Test(arguments: [
        "http://100.128.0.1:47800", "http://100.63.255.255:47800", "http://192.168.1.10:47800",
        "http://example.com:47800", "http://10.0.0.1", "http://8.8.8.8", "http://my-mac:47800",
    ])
    func refusesPlainHTTPOutsideLoopbackAndTailscale(_ input: String) {
        #expect(throws: DaemonURLPolicy.Problem.self) { try DaemonURLPolicy.parse(input) }
    }

    @Test func refusesOtherSchemesAndTokensInTheURL() {
        #expect(throws: DaemonURLPolicy.Problem.unsupportedScheme("ftp")) { try DaemonURLPolicy.parse("ftp://127.0.0.1") }
        #expect(throws: DaemonURLPolicy.Problem.hasCredentials) { try DaemonURLPolicy.parse("http://127.0.0.1:47800?token=x") }
        #expect(throws: DaemonURLPolicy.Problem.hasCredentials) { try DaemonURLPolicy.parse("http://u:p@127.0.0.1:47800") }
    }

    @Test func normalisesInput() throws {
        #expect(try DaemonURLPolicy.parse(" 100.101.102.103:47800/ ").absoluteString == "http://100.101.102.103:47800")
    }
}

@Suite("Live client wiring")
struct LiveClientWiringTests {
    private let endpoint = DaemonEndpoint(baseURL: URL(string: "http://127.0.0.1:47800")!, token: "tok123")

    @Test func eventsAndPtyURLsUseWebSocketSchemeAndBearerHeader() throws {
        #expect(endpoint.eventsURL.absoluteString == "ws://127.0.0.1:47800/v1/events")
        let client = LiveDaemonClient(endpoint: endpoint)
        let thread = try #require(client.ptyRequest(.thread("thr_a"), cols: 66, rows: 5000, role: .viewer))
        #expect(thread.url?.absoluteString == "ws://127.0.0.1:47800/v1/threads/thr_a/pty?cols=66&rows=1000&role=viewer&lineScroll=true")
        #expect(thread.value(forHTTPHeaderField: "Authorization") == "Bearer tok123")
        // An ended thread is shown without being started again.
        let only = thread.attachingOnly
        #expect(only.url?.absoluteString == "ws://127.0.0.1:47800/v1/threads/thr_a/pty?cols=66&rows=1000&role=viewer&lineScroll=true&open=false")
        #expect(only.value(forHTTPHeaderField: "Authorization") == "Bearer tok123")
        let lane = try #require(client.ptyRequest(.lane("lane_0123456789abcdef"), cols: 0, rows: 24, role: .primary))
        #expect(lane.url?.absoluteString == "ws://127.0.0.1:47800/v1/lanes/lane_0123456789abcdef/pty?cols=1&rows=24&role=primary&lineScroll=true")
        // Never a token in the URL (ADR 0002 C11).
        #expect(lane.url?.query?.contains("tok123") == false)
    }

    @Test func httpsBaseGivesWss() {
        let secure = DaemonEndpoint(baseURL: URL(string: "https://mac.tail1.ts.net/ccx")!, token: "t")
        #expect(secure.eventsURL.absoluteString == "wss://mac.tail1.ts.net/ccx/v1/events")
        #expect(secure.httpURL(path: "v1/state").absoluteString == "https://mac.tail1.ts.net/ccx/v1/state")
    }

    @Test func errorsCarryTheDaemonMessage() {
        let refused = DaemonClientError.http(status: 409, code: "conflict", message: "thread t is working")
        #expect(refused.localizedDescription == "thread t is working")
        #expect(DaemonClientError.http(status: 401, code: "unauthorized").localizedDescription.contains("token"))
    }

    @Test func ptyControlMessagesMatchTheProtocol() throws {
        let resize = try #require(PtyConnection.encode(PtyClientMessage(cols: 66, rows: 40, threadID: nil, type: .resize)))
        #expect(resize == #"{"cols":66,"rows":40,"type":"resize"}"#)
        let ready = try #require(PtyConnection.decodeServerMessage(
            #"{"type":"ready","threadId":"thr_a","viewSession":"ccx-view-1"}"#))
        #expect(ready.type == .ready)
        #expect(ready.viewSession == "ccx-view-1")
        #expect(PtyConnection.decodeServerMessage(#"{"type":"exit","code":0}"#)?.code == 0)
        #expect(PtyConnection.decodeServerMessage("not json") == nil)
    }
}

@Suite("Keychain config")
struct DaemonConfigStoreTests {
    @Test func savesLoadsAndDeletes() throws {
        let store = DaemonConfigStore(service: "dev.ccx.ios.tests.\(UUID().uuidString)")
        defer { store.delete() }
        #expect(store.load() == nil)
        let a = DaemonEndpoint(baseURL: URL(string: "http://127.0.0.1:47800")!, token: "one")
        try store.save(a)
        #expect(store.load() == a)
        let b = DaemonEndpoint(baseURL: URL(string: "http://100.64.1.2:47800")!, token: "two")
        try store.save(b)
        #expect(store.load() == b)
        store.delete()
        #expect(store.load() == nil)
        #expect(store.macs().isEmpty)
    }

    @Test func remembersEveryMac() throws {
        let store = DaemonConfigStore(service: "dev.ccx.ios.tests.\(UUID().uuidString)")
        defer { store.delete() }
        func mac(_ n: Int, token: String = "t") -> DaemonEndpoint {
            DaemonEndpoint(baseURL: URL(string: "http://100.64.0.\(n):47800")!, token: token, macName: "Mac \(n)")
        }
        for n in 1...3 { try store.save(mac(n)) }
        try store.save(mac(1))
        #expect(store.load() == mac(1))
        #expect(store.macs() == [mac(1), mac(2), mac(3)], "choosing one moves none")
        try store.save(mac(2, token: "new"))
        #expect(store.macs() == [mac(1), mac(2, token: "new"), mac(3)], "paired again: the new key takes the old one's place")
        store.remove(mac(3))
        #expect(store.load() == mac(2, token: "new"), "the one in use stays")
        store.remove(mac(2))
        #expect(store.load() == mac(1))
        store.remove(mac(1))
        #expect(store.load() == nil)
    }
}

@Suite("Wire compatibility (ADR 0003 workspaces, lanes, statusline)")
struct WireCompatibilityTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    private let laneJSON = """
    {"id":"lane_0123456789abcdef","projectId":"prj_w","threadId":"thr_w","repo":"/w/api","branch":"fix/x",
     "base":"main","worktreePath":"/w/api/.wt/x","head":"abc123","dirty":true,"updatedAt":1800000000000}
    """

    @Test func workspaceThreadWithoutBranchShowsItsFolder() throws {
        let thread = try decode(CcxThread.self, """
        {"id":"thr_w","projectId":"prj_w","title":"t","kind":"task","status":"idle","createdAt":1,"updatedAt":2,
         "pinned":false,"sessionIds":[],"tmuxWindow":"thr_w","cwd":"/Users/me/work"}
        """)
        #expect(thread.branch == nil)
        #expect(thread.worktreePath == nil)
        #expect(thread.locationLabel == "~/work")
    }

    @Test func olderDaemonThreadFallsBackToWorktree() throws {
        let thread = try decode(CcxThread.self, """
        {"id":"thr_r","projectId":"prj_r","title":"t","kind":"task","status":"idle","createdAt":1,"updatedAt":2,
         "pinned":false,"sessionIds":[],"tmuxWindow":"thr_r","branch":"","worktreePath":"/Users/me/wt/r"}
        """)
        #expect(thread.workingDirectory == "/Users/me/wt/r")
        #expect(thread.locationLabel == "~/wt/r")
    }

    @Test func laneEventsUpsertRemoveAndFlagConflicts() throws {
        var state = DaemonState()
        let updated = try decode(Event.self, #"{"type":"lane.updated","seq":1,"ts":1,"payload":{"lane":\#(laneJSON)}}"#)
        state.apply(try #require(DaemonEvent(event: updated)))
        #expect(state.lanes.map(\.id) == ["lane_0123456789abcdef"])

        let conflict = try decode(Event.self, #"""
        {"type":"lane.conflict","seq":2,"ts":2,"payload":{"lane":\#(laneJSON),"threadIds":["thr_w","thr_v"]}}
        """#)
        state.apply(try #require(DaemonEvent(event: conflict)))
        #expect(state.lanes.count == 1)
        #expect(state.laneConflicts["lane_0123456789abcdef"] == ["thr_w", "thr_v"])

        let removed = try decode(Event.self, #"""
        {"type":"lane.removed","seq":3,"ts":3,"payload":{"laneId":"lane_0123456789abcdef","projectId":"prj_w"}}
        """#)
        state.apply(try #require(DaemonEvent(event: removed)))
        #expect(state.lanes.isEmpty)
        #expect(state.laneConflicts.isEmpty)
    }

    @Test func snapshotWithoutLanesFromAnOlderDaemonDecodes() throws {
        let s = try decode(StateSnapshot.self, """
        {"seq":4,"projects":[{"id":"p","name":"p","repoPath":"/p","pinned":false,"createdAt":1}],"threads":[],
         "sessions":[],"agents":[],"statuslines":[],"permissions":[]}
        """)
        #expect(s.lanes == nil)
        #expect(s.projects.first?.isWorkspace == false)
        #expect(DaemonState(snapshot: s).lanes.isEmpty)
    }

    /// A newer daemon's new enum value costs a plain row, not the state, a chat page or an event.
    @Test func unknownEnumValuesFromANewerDaemonDecode() throws {
        let s = try decode(StateSnapshot.self, """
        {"seq":4,"projects":[],"sessions":[],"agents":[],"statuslines":[],"permissions":[],
         "threads":[{"id":"t1","projectId":"p","title":"t","kind":"some_new_kind","status":"some_new_status","createdAt":1,
          "updatedAt":2,"pinned":false,"sessionIds":[],"tmuxWindow":"t1"}]}
        """)
        #expect(s.threads.first?.status == .idle)
        #expect(s.threads.first?.kind == .task)

        let status = try decode(Event.self, #"""
        {"type":"thread.status","seq":5,"ts":1,"payload":{"threadId":"t1","status":"some_new_status"}}
        """#)
        guard case .threadStatus("t1", .idle)? = DaemonEvent(event: status) else { Issue.record("dropped"); return }

        let page = try decode(TranscriptPage.self, """
        {"threadId":"t1","sessionId":"s","messages":[{"kind":"some_new_kind","uuid":"u1","sessionId":"s","ts":1,"text":"new"}]}
        """)
        #expect(page.messages.first?.kind == .system)
        #expect(page.messages.first?.noteText == "new")
    }

    @Test func lanesOfAThreadComeFirst() {
        let state = MockFixture.standard().state
        let lanes = state.lanes(forThread: MockFixture.IDs.billing)
        #expect(lanes.count == 2)
        #expect(lanes.first?.threadID == MockFixture.IDs.billing)
        #expect(lanes.last?.isDetached == true)
        #expect(state.lanes(forThread: MockFixture.IDs.recovery).isEmpty)
    }

    /// API / Bedrock / GLM statuslines: no rate limits, maybe no cost or context. Meters hide, never show 0.
    @Test func statuslineWithoutMetersHidesThem() throws {
        let bare = try decode(Statusline.self, #"{"threadId":"t","updatedAt":1,"raw":{"model":{}}}"#)
        #expect(!bare.hasAnyMeter)
        #expect(Format.statusline(bare).isEmpty)
        let api = try decode(Statusline.self, #"{"threadId":"t","updatedAt":1,"raw":{},"model":"GLM-4.6","contextPct":12}"#)
        #expect(api.hasAnyMeter)
        #expect(Format.statusline(api) == "GLM-4.6 · ctx 12%")
    }
}
