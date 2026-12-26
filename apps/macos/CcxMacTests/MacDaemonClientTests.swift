import XCTest
@testable import Ccx

/// Captures requests and answers from a handler (no network).
final class StubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data))?
    nonisolated(unsafe) static var requests: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var req = request
        if req.httpBody == nil, let stream = req.httpBodyStream {
            stream.open()
            var data = Data()
            var buf = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buf, maxLength: buf.count)
                if n <= 0 { break }
                data.append(buf, count: n)
            }
            stream.close()
            req.httpBody = data
        }
        Self.requests.append(req)
        let (status, body) = Self.handler?(req) ?? (200, Data("{}".utf8))
        let resp = HTTPURLResponse(url: req.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class MacDaemonClientTests: XCTestCase {
    var home: URL!
    var client: MacDaemonClient!

    override func setUp() {
        home = FileManager.default.temporaryDirectory.appending(path: "ccx-client-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try! "tok-1\n".write(to: home.appending(path: "token"), atomically: true, encoding: .utf8)
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": home.path, "CCX_PORT": "47999"])
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [StubProtocol.self]
        client = MacDaemonClient(config: config, session: URLSession(configuration: c))
        StubProtocol.requests = []
        StubProtocol.handler = nil
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: home)
    }

    private func body(_ r: URLRequest) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: r.httpBody ?? Data())) as? [String: Any] ?? [:]
    }

    /// Making or removing a worktree, or waiting for claude, can take the daemon long.
    func testWhatTakesTheDaemonAWhileMayTakeAWhile() async throws {
        _ = try? await client.createThread(projectId: "p", kind: .claude, title: nil, groupId: nil, agent: nil)
        _ = try? await client.createThread(projectId: "p", kind: .claude, inWorktree: "/w", agent: nil)
        _ = try? await client.createWorktreeThread(projectId: "p", branch: .existing("b"), agent: nil)
        _ = try? await client.forkThread(id: "t")
        _ = try? await client.moveWorktree(threadId: "t", name: nil)
        _ = try? await client.deleteThread(id: "t", choices: .defaults)
        _ = try? await client.deleteProject(id: "p", force: true)
        try? await client.adoptThread(id: "t", force: false)
        _ = try? await client.takeoverThread(id: "t", processes: [])
        XCTAssertEqual(StubProtocol.requests.map(\.timeoutInterval), Array(repeating: LiveDaemonClient.slowTimeout, count: 9))
    }

    func testCreateTerminalThreadPostsKindAndDecodesUnknownKind() async throws {
        StubProtocol.handler = { _ in
            (201, Fixtures.data(["project": Fixtures.projectJSON(), "thread": Fixtures.threadJSON(id: "thr_t", kind: "terminal")]))
        }
        let t = try await client.createThread(projectId: "prj_1", kind: .terminal, title: nil, groupId: nil, agent: nil)
        XCTAssertEqual(t.id, "thr_t")
        let r = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(r.httpMethod, "POST")
        XCTAssertEqual(r.url?.path, "/v1/threads")
        XCTAssertEqual(r.url?.port, 47999)
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer tok-1")
        XCTAssertEqual(body(r)["kind"] as? String, "terminal")
        XCTAssertEqual(body(r)["projectId"] as? String, "prj_1")
    }

    func testATerminalOfNoProjectAndMovingOne() async throws {
        StubProtocol.handler = { _ in
            (201, Fixtures.data(["project": Fixtures.projectJSON(), "thread": Fixtures.threadJSON(id: "thr_t", kind: "terminal")]))
        }
        _ = try await client.createHomeTerminal()
        let created = body(try XCTUnwrap(StubProtocol.requests.last))
        XCTAssertEqual(created["home"] as? Bool, true)
        XCTAssertEqual(created["kind"] as? String, "terminal")
        XCTAssertNil(created["projectId"])

        _ = try await client.moveTerminal(threadId: "thr_t", projectId: nil, groupId: nil)
        let out = body(try XCTUnwrap(StubProtocol.requests.last))
        XCTAssertEqual(StubProtocol.requests.last?.httpMethod, "PATCH")
        XCTAssertTrue(out["projectId"] is NSNull) // Out of every project: an explicit null.
        XCTAssertEqual(out.count, 1)

        _ = try await client.moveTerminal(threadId: "thr_t", projectId: "prj_2", groupId: "grp_1")
        XCTAssertEqual(body(try XCTUnwrap(StubProtocol.requests.last)) as? [String: String], ["projectId": "prj_2", "groupId": "grp_1"])
    }

    func testPromptPostsOnlyTextAndDecodesDelivery() async throws {
        StubProtocol.handler = { _ in (200, Fixtures.data(["ok": true, "delivery": "pending"])) }
        let text = "/tmp/acme\nDự án mới"
        let response = try await client.sendPrompt(threadId: "thr_1", text: text, asCommand: false, whileWorking: nil)
        let request = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/v1/threads/thr_1/prompt")
        XCTAssertEqual(body(request) as? [String: String], ["text": text])
        XCTAssertEqual(response.delivery, .pending)
        _ = try await client.sendPrompt(threadId: "thr_1", text: "/compact", asCommand: true, whileWorking: nil)
        let command = body(try XCTUnwrap(StubProtocol.requests.last))
        XCTAssertEqual(command["asCommand"] as? Bool, true)
        XCTAssertEqual(command["text"] as? String, "/compact")
    }

    func testDeleteProjectUsesForceQuery() async throws {
        _ = try await client.deleteProject(id: "prj 1", force: true)
        let r = try XCTUnwrap(StubProtocol.requests.last)
        XCTAssertEqual(r.httpMethod, "DELETE")
        XCTAssertEqual(r.url?.path, "/v1/projects/prj 1")
        XCTAssertEqual(r.url?.query, "force=true")
    }

    func testRenameProjectAndTakeover() async throws {
        try await client.renameProject(id: "prj_1", name: "Web")
        XCTAssertEqual(StubProtocol.requests.last?.httpMethod, "PATCH")
        XCTAssertEqual(body(StubProtocol.requests.last!)["name"] as? String, "Web")
        StubProtocol.handler = { _ in (200, Fixtures.data(["ok": true, "killedPids": [4], "thread": Fixtures.threadJSON()])) }
        let t = try await client.takeoverThread(id: "thr_1", processes: [ProcessIdentity(pid: 4, sessionID: "ses_a",
                                                                                         started: "Tue Dec 15 01:23:45 2026")])
        XCTAssertEqual(t?.id, "thr_1")
        XCTAssertEqual(StubProtocol.requests.last?.httpMethod, "POST")
        XCTAssertEqual(StubProtocol.requests.last?.url?.path, "/v1/threads/thr_1/takeover")
        let processes = body(StubProtocol.requests.last!)["processes"] as? [[String: Any]]
        XCTAssertEqual(processes?.first?["pid"] as? Int, 4)
        XCTAssertEqual(processes?.first?["started"] as? String, "Tue Dec 15 01:23:45 2026")
        XCTAssertEqual(processes?.first?["sessionId"] as? String, "ses_a", "B5: the session confirmed per process")
    }

    func testUpdateThreadSendsOnlySetFields() async throws {
        StubProtocol.handler = { _ in (200, Fixtures.data(["thread": Fixtures.threadJSON()])) }
        try await client.updateThread(id: "thr_1", patch: ThreadPatch(title: "New name"))
        let b = body(StubProtocol.requests.last!)
        XCTAssertEqual(b["title"] as? String, "New name")
        XCTAssertNil(b["pinned"])
        XCTAssertNil(b["done"])
    }

    func testSetIconSendsNullForAutomatic() async throws {
        StubProtocol.handler = { _ in (200, Fixtures.data(["thread": Fixtures.threadJSON()])) }
        try await client.setIcon(id: "thr_1", kind: "auth")
        XCTAssertEqual(StubProtocol.requests.last?.httpMethod, "PATCH")
        XCTAssertEqual(body(StubProtocol.requests.last!)["icon"] as? String, "auth")
        try await client.setIcon(id: "thr_1", kind: nil)
        XCTAssertTrue(body(StubProtocol.requests.last!)["icon"] is NSNull, "an absent key would mean unchanged")
    }

    func testErrorMessageSurvivesUnknownErrorCode() async {
        StubProtocol.handler = { _ in (409, Fixtures.data(["error": ["code": "brand_new_code", "message": "branch has unmerged work"]])) }
        do {
            _ = try await client.deleteThread(id: "thr_1", choices: .defaults)
            XCTFail("expected an error")
        } catch let DaemonClientError.http(status, code, message) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(code, "brand_new_code")
            XCTAssertEqual(message, "branch has unmerged work")
        } catch {
            XCTFail("unexpected \(error)")
        }
    }

    func testRereadsTokenOn401() async throws {
        var calls = 0
        StubProtocol.handler = { req in
            calls += 1
            if req.value(forHTTPHeaderField: "Authorization") == "Bearer tok-2" {
                return (200, Fixtures.data(["ok": true, "version": "1.2.3", "pid": 1, "startedAt": 1]))
            }
            return (401, Fixtures.data(["error": ["code": "unauthorized", "message": "bad token"]]))
        }
        _ = try? await client.health() // caches tok-1
        try "tok-2".write(to: home.appending(path: "token"), atomically: true, encoding: .utf8)
        let h = try await client.health()
        XCTAssertEqual(h.version, "1.2.3")
    }

    func testHealthIsLenient() throws {
        let h = try JSONDecoder().decode(HealthInfo.self, from: Data(#"{"ok":true}"#.utf8))
        XCTAssertEqual(h.version, "0.0.0")
        XCTAssertNil(h.pid)
    }

    func testPtyRequestCarriesBearerAndSize() throws {
        let req = try XCTUnwrap(client.ptyRequest(.lane("lane_1"), cols: 5000, rows: 40))
        XCTAssertEqual(req.url?.scheme, "ws")
        XCTAssertEqual(req.url?.path, "/v1/lanes/lane_1/pty")
        XCTAssertEqual(req.url?.query, "cols=1000&rows=40&role=primary&lineScroll=true")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer tok-1")
    }
}
