import Foundation

/// Live `DaemonAPI` over HTTP + WebSocket. This Mac's daemon: on loopback, with the token read from `$CCX_HOME/token`
/// and re-read once when the daemon answers 401 (after `ccx token rotate`), so the app never asks the user for it.
/// Another Mac's (`remote`): over Tailscale, with this Mac's device key from pairing (a 401 means it was revoked).
final class MacDaemonClient: DaemonAPI, @unchecked Sendable {
    let config: DaemonConfig
    /// Another Mac's daemon and this Mac's key there; nil: this Mac's own daemon.
    let remote: DaemonEndpoint?
    private var current: URLSession
    private let makeSession: @Sendable () -> URLSession
    private let lock = NSLock()
    private var cachedToken: String?

    static let pingInterval: Duration = .seconds(20)

    init(config: DaemonConfig, remote: DaemonEndpoint? = nil, session: @escaping @autoclosure @Sendable () -> URLSession = MacDaemonClient.makeSession()) {
        self.config = config
        self.remote = remote
        makeSession = session
        current = session()
    }

    var session: URLSession { lock.withLock { current } }

    /// Only over the network; what is under way ends by itself on the old session.
    func renewConnections() {
        guard remote != nil else { return }
        let new = makeSession()
        let old = lock.withLock {
            defer { current = new }
            return current
        }
        if old !== new { old.finishTasksAndInvalidate() }
    }

    static func makeSession() -> URLSession {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 15
        c.waitsForConnectivity = false
        c.httpCookieStorage = nil
        c.urlCache = nil
        return URLSession(configuration: c)
    }

    var label: String {
        if let remote { return remote.baseURL.host().map { "\($0):\(remote.baseURL.port ?? DaemonConfig.defaultPort)" } ?? remote.baseURL.absoluteString }
        return "127.0.0.1:\(config.port)"
    }

    // MARK: Token

    var token: String? {
        if let remote { return remote.token }
        lock.lock()
        defer { lock.unlock() }
        if cachedToken == nil { cachedToken = config.readToken() }
        return cachedToken
    }

    private func reloadToken() {
        guard remote == nil else { return }
        lock.lock()
        cachedToken = config.readToken()
        lock.unlock()
    }

    private var endpoint: DaemonEndpoint {
        remote ?? DaemonEndpoint(baseURL: config.baseURL, token: token ?? "")
    }

    // MARK: DaemonAPI

    func health() async throws -> HealthInfo {
        try JSONDecoder().decode(HealthInfo.self, from: try await send("GET", "v1/health"))
    }

    func fetchState() async throws -> StateSnapshot {
        try WireCompat.decodeSnapshot(try await send("GET", "v1/state"))
    }

    func events() async -> AsyncStream<MacEvent> { events(at: endpoint.eventsURL) }

    func events(since seq: Int) async -> AsyncStream<MacEvent> {
        events(at: endpoint.webSocketURL(path: "v1/events", query: [URLQueryItem(name: "since", value: String(seq))]))
    }

    private func events(at url: URL) -> AsyncStream<MacEvent> {
        var req = URLRequest(url: url)
        authorize(&req)
        let socket = session.webSocketTask(with: req)
        socket.maximumMessageSize = 64 * 1024 * 1024
        let (stream, continuation) = AsyncStream.makeStream(of: MacEvent.self)
        let pump = Task {
            socket.resume()
            defer { continuation.finish() }
            while !Task.isCancelled {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch { return }
                let data: Data
                switch message {
                case .string(let s): data = Data(s.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                if let event = WireCompat.decodeMacEvent(data) { continuation.yield(event) }
            }
        }
        let pinger = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.pingInterval)
                if Task.isCancelled { return }
                // Single resume however often URLSession calls back; a ping without answer times out.
                let alive = await SocketPing.ping(socket)
                if !alive {
                    socket.cancel(with: .goingAway, reason: nil)
                    return
                }
            }
        }
        continuation.onTermination = { _ in
            pump.cancel()
            pinger.cancel()
            socket.cancel(with: .goingAway, reason: nil)
        }
        return stream
    }

    func createProject(path: String, name: String?) async throws -> Project {
        let body = CreateProjectRequest(name: name, repoPath: path)
        return try JSONDecoder().decode(CreateProjectResponse.self, from: try await send("POST", "v1/projects", body: body)).project
    }

    func renameProject(id: String, name: String) async throws {
        _ = try await send("PATCH", "v1/projects/\(escape(id))", body: UpdateProjectRequest(name: name, pinned: nil))
    }

    func deleteProject(id: String, force: Bool) async throws -> ProjectDeleteAnswer {
        let (data, status) = try await sendWithStatus("DELETE", "v1/projects/\(escape(id))",
                                                      query: force ? [URLQueryItem(name: "force", value: "true")] : [],
                                                      timeout: LiveDaemonClient.slowTimeout)
        return ProjectDeleteAnswer.decode(status: status, data: data)
    }

    func job(id: String) async throws -> Job {
        try JSONDecoder().decode(Job.self, from: try await send("GET", "v1/jobs/\(escape(id))"))
    }

    func createThread(projectId: String, kind: NewThreadChoice, title: String?, groupId: String?, agent: String?) async throws -> CcxThread {
        let data = try await send("POST", "v1/threads", body: Self.createRequest(projectId: projectId, choice: kind, title: title,
                                                                                  groupId: groupId, agent: agent),
                                  timeout: LiveDaemonClient.slowTimeout)
        return try Self.decodeThread(from: data)
    }

    /// The "+" menu items as `POST /v1/threads` bodies (docs/api-changes-2026-12.md §3).
    /// Built as JSON keys rather than the generated memberwise init, which changes whenever the schema gains a field.
    static func createRequest(projectId: String, choice: NewThreadChoice, title: String?, worktreePath: String? = nil,
                              groupId: String? = nil, agent: String? = nil) -> [String: AnyEncodable] {
        var body: [String: AnyEncodable] = ["projectId": AnyEncodable(projectId)]
        if choice == .terminal { body["kind"] = AnyEncodable("terminal") }
        if choice == .worktree { body["worktree"] = AnyEncodable(true) }
        if let title { body["title"] = AnyEncodable(title) }
        if let worktreePath { body["worktreePath"] = AnyEncodable(worktreePath) }
        if let groupId { body["groupId"] = AnyEncodable(groupId) }
        body["agent"] = Self.agentKey(agent, for: choice)
        return body
    }

    /// Left out for Claude and for shells: older daemons refuse the key.
    static func agentKey(_ agent: String?, for choice: NewThreadChoice) -> AnyEncodable? {
        guard let agent, agent != CodingAgent.claude, choice != .terminal else { return nil }
        return AnyEncodable(agent)
    }

    func updateThread(id: String, patch: ThreadPatch) async throws {
        _ = try await send("PATCH", "v1/threads/\(escape(id))", body: patch)
    }

    func setIcon(id: String, kind: String?) async throws {
        _ = try await send("PATCH", "v1/threads/\(escape(id))", body: ThreadIconBody(icon: kind))
    }

    func moveThread(id: String, parentThreadId: String?) async throws -> CcxThread? {
        let data = try await send("PATCH", "v1/threads/\(escape(id))", body: ThreadMoveBody(parentThreadId: parentThreadId))
        return try? Self.decodeThread(from: data)
    }

    func deleteThread(id: String, choices: DeleteRequestChoices) async throws -> DeleteThreadResponse {
        // Choices go as query parameters (older daemons read those) and, with lanes, as the JSON body.
        let data = try await send("DELETE", "v1/threads/\(escape(id))", query: choices.items,
                                  body: choices.removeLanes.isEmpty ? nil : choices.body, timeout: LiveDaemonClient.slowTimeout)
        return try JSONDecoder().decode(DeleteThreadResponse.self, from: data)
    }

    func forkThread(id: String) async throws -> CcxThread {
        let data = try await send("POST", "v1/threads/\(escape(id))/fork", body: [String: String](), timeout: LiveDaemonClient.slowTimeout)
        return try Self.decodeThread(from: data)
    }

    func openThread(id: String) async throws {
        _ = try await send("POST", "v1/threads/\(escape(id))/open")
    }

    func trustThread(id: String) async throws {
        _ = try await send("POST", "v1/threads/\(escape(id))/trust")
    }

    func adoptCheck(id: String) async throws -> AdoptCheckResponse {
        try JSONDecoder().decode(AdoptCheckResponse.self, from: try await send("GET", "v1/threads/\(escape(id))/adopt"))
    }

    func adoptThread(id: String, force: Bool) async throws {
        _ = try await send("POST", "v1/threads/\(escape(id))/adopt",
                           query: force ? [URLQueryItem(name: "force", value: "true")] : [], timeout: LiveDaemonClient.slowTimeout)
    }

    func takeoverThread(id: String, processes: [ProcessIdentity]) async throws -> CcxThread? {
        let data = try await send("POST", "v1/threads/\(escape(id))/takeover", body: TakeoverRequest(processes: processes),
                                  timeout: LiveDaemonClient.slowTimeout)
        return try? Self.decodeThread(from: data)
    }

    func interruptThread(id: String) async throws {
        _ = try await send("POST", "v1/threads/\(escape(id))/interrupt")
    }

    func viewAgent(threadId: String, agentId: String?) async throws {
        _ = try await send("POST", "v1/threads/\(escape(threadId))/view-agent", body: ViewAgentRequest(agentID: agentId))
    }

    func listModels(threadId: String?) async throws -> [ClaudeModel] {
        let query = threadId.map { [URLQueryItem(name: "threadId", value: $0)] } ?? []
        return try JSONDecoder().decode(ListModelsResponse.self, from: await send("GET", "v1/models", query: query)).models
    }

    func setModel(threadId: String, _ request: SetModelRequest) async throws -> SetModelResponse {
        try JSONDecoder().decode(SetModelResponse.self, from: await send("POST", "v1/threads/\(escape(threadId))/model", body: request))
    }

    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse {
        let body = PromptRequest(asCommand: asCommand ? true : nil, reportBack: nil, submit: nil, text: text, whileWorking: whileWorking)
        let data = try await send("POST", "v1/threads/\(escape(threadId))/prompt", body: body)
        return try JSONDecoder().decode(PromptResponse.self, from: data)
    }

    func fetchTranscript(threadId: String, agentId: String?, cursor: String?, sessionId: String?) async throws -> TranscriptPage {
        let data = try await send("GET", "v1/threads/\(escape(threadId))/transcript",
                                  query: LiveDaemonClient.transcriptQuery(agentId: agentId, cursor: cursor, sessionId: sessionId))
        return try JSONDecoder().decode(TranscriptPage.self, from: data)
    }

    func fetchMedia(_ ref: ChatImageRef) async throws -> Data {
        var query = [URLQueryItem(name: "uuid", value: ref.uuid), URLQueryItem(name: "index", value: String(ref.index)),
                     URLQueryItem(name: "source", value: ref.source.rawValue)]
        if let agentId = ref.key.agentId { query.append(URLQueryItem(name: "agentId", value: agentId)) }
        if let sessionId = ref.key.sessionId { query.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        return try await send("GET", "v1/threads/\(escape(ref.key.threadId))/media", query: query)
    }

    func requestFolderAccess() async throws -> [FolderAccess] {
        let data = try await send("POST", "v1/folder-access")
        let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let list = (root?["folderAccess"]).flatMap { try? JSONSerialization.data(withJSONObject: $0) }
            .flatMap { try? JSONDecoder().decode([JSONValue].self, from: $0) }
        return FolderAccess.lenientList(list)
    }

    func openLaneShell(laneId: String) async throws {
        _ = try await send("POST", "v1/lanes/\(escape(laneId))/shell")
    }

    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int) -> URLRequest? {
        let path = switch target {
        case .thread(let id): "v1/threads/\(escape(id))/pty"
        case .lane(let id): "v1/lanes/\(escape(id))/pty"
        case .terminal(let id): "v1/terminals/\(escape(id))/pty"
        }
        // The desktop is the primary terminal: it sets the window size; a phone attaches as a viewer (Q3).
        let url = endpoint.webSocketURL(path: path, query: [
            URLQueryItem(name: "cols", value: String(LiveDaemonClient.clamp(cols))),
            URLQueryItem(name: "rows", value: String(LiveDaemonClient.clamp(rows))),
            URLQueryItem(name: "role", value: "primary"),
            // One line of history per wheel report; an older daemon ignores it (`ready` says).
            URLQueryItem(name: "lineScroll", value: "true"),
        ])
        var req = URLRequest(url: url)
        authorize(&req)
        return req
    }

    // MARK: HTTP

    /// Thread from `{thread}` / `{thread, project}` responses, through the wire shim (unknown kinds).
    static func decodeThread(from data: Data) throws -> CcxThread {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let thread = root["thread"] as? [String: Any] else {
            throw DaemonClientError.http(status: 200, code: nil, message: "Unexpected answer from the daemon.")
        }
        return try WireCompat.decodeThread(thread)
    }

    func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? segment
    }

    private func authorize(_ req: inout URLRequest) {
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    }

    /// `POST /v1/uploads` with the key, no body yet (the file is streamed by `upload(for:fromFile:)`).
    func makeUploadRequest(query: [URLQueryItem]) throws -> URLRequest {
        var req = URLRequest(url: endpoint.httpURL(path: "v1/uploads", query: query))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        authorize(&req)
        return req
    }

    /// Tests: uploads through a stubbed session.
    nonisolated(unsafe) var uploadSessionOverride: URLSession?

    /// Silence allowed during an upload. macOS takes megabytes into its send buffer at once and reports nothing more
    /// while they trickle out, so a healthy upload over a slow relay looks silent: the limit grows with the file
    /// (25 KB/s at worst), and Cancel is there for the rest.
    static func uploadTimeout(bytes: Int64) -> TimeInterval { max(30, Double(bytes) / 25_000) }

    /// A session of its own for each upload: a kept connection may have died with a network change or sleep, and an
    /// upload sent into it only fails when it times out.
    static func makeUploadSession(bytes: Int64) -> URLSession {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = uploadTimeout(bytes: bytes)
        c.httpCookieStorage = nil
        c.urlCache = nil
        return URLSession(configuration: c)
    }

    /// What can take the daemon a while (it makes or removes a worktree, waits for claude) gets
    /// `LiveDaemonClient.slowTimeout`.
    func makeRequest(_ method: String, _ path: String, query: [URLQueryItem], body: (any Encodable)?,
                     timeout: TimeInterval? = nil) throws -> URLRequest {
        var req = URLRequest(url: endpoint.httpURL(path: path, query: query))
        req.httpMethod = method
        if let timeout { req.timeoutInterval = timeout }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        authorize(&req)
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        return req
    }

    func send(_ method: String, _ path: String, query: [URLQueryItem] = [], body: (any Encodable)? = nil,
              timeout: TimeInterval? = nil, retryOn401: Bool = true) async throws -> Data {
        try await sendWithStatus(method, path, query: query, body: body, timeout: timeout, retryOn401: retryOn401).data
    }

    func sendWithStatus(_ method: String, _ path: String, query: [URLQueryItem] = [], body: (any Encodable)? = nil,
                        timeout: TimeInterval? = nil, retryOn401: Bool = true) async throws -> (data: Data, status: Int) {
        let req = try makeRequest(method, path, query: query, body: body, timeout: timeout)
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401, retryOn401, remote == nil {
            reloadToken()
            return try await sendWithStatus(method, path, query: query, body: body, timeout: timeout, retryOn401: false)
        }
        guard (200..<300).contains(status) else {
            // Lenient: an error code newer than the generated `ErrorCode` must not hide the message.
            let err = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? [String: Any]
            throw DaemonClientError.http(status: status, code: err?["code"] as? String, message: err?["message"] as? String)
        }
        return (data, status)
    }
}
