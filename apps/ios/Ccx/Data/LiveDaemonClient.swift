import Foundation
import os

/// Real client: REST + `WS /v1/events` with `Authorization: Bearer` (also on every WS upgrade, ADR 0002 D10.1;
/// the bearer subprotocol is loopback-only, so remote clients must send the header), decoding the generated
/// protocol types. Reconnecting is the store's job (`AppStore.run`); this type is stateless apart from the
/// endpoint.
final class LiveDaemonClient: DaemonClient {
    let endpoint: DaemonEndpoint
    private let link: OSAllocatedUnfairLock<Link>
    private let makeSession: @Sendable () -> URLSession
    private var session: URLSession { link.withLock { $0.session } }

    private struct Link {
        var session: URLSession
        var patience: TimeInterval = 15
        var heard: ContinuousClock.Instant?
        /// Nil: never said, so the Mac sends everything (the Mac app, which follows more than it shows).
        var watched: String?
        var socket: URLSessionWebSocketTask?
    }

    /// Ping interval on the events socket: a dead socket (Wi-Fi switch, Mac asleep) ends the stream instead of
    /// hanging, and the store reconnects.
    static let pingInterval: Duration = .seconds(20)

    init(endpoint: DaemonEndpoint, session: @escaping @autoclosure @Sendable () -> URLSession = LiveDaemonClient.makeSession()) {
        self.endpoint = endpoint
        makeSession = session
        link = OSAllocatedUnfairLock(initialState: Link(session: session()))
    }

    /// What is under way ends by itself on the old session.
    func renewConnections(patience: TimeInterval) {
        let new = makeSession()
        let old = link.withLock { link in
            defer { link = Link(session: new, patience: patience, watched: link.watched) }
            return link.session
        }
        if old !== new { old.finishTasksAndInvalidate() }
    }

    func watch(_ shown: Set<TranscriptKey>) {
        let list = shown.map { key in ["threadId": key.threadId].merging(key.agentId.map { ["agentId": $0] } ?? [:]) { a, _ in a } }
        guard let data = try? JSONSerialization.data(withJSONObject: ["watch": list]) else { return }
        let text = String(decoding: data, as: UTF8.self)
        let socket = link.withLock { link in
            link.watched = text
            return link.socket
        }
        socket?.send(.string(text)) { _ in } // a dead socket ends the stream, and the next one starts with it
    }

    /// Silence for longer than this is checked before something is sent.
    static let silence: Duration = .seconds(10)

    var heardLately: Bool {
        link.withLock { $0.heard.map { .now - $0 < Self.silence } ?? false }
    }

    private func heard() { link.withLock { $0.heard = .now } }

    func isReachable(within timeout: TimeInterval) async -> Bool {
        do {
            _ = try await send(request("v1/health", timeout: timeout))
            return true
        } catch {
            // An answer, if not the best one.
            return error is DaemonClientError
        }
    }

    func eventsAnswer(within timeout: Duration) async -> Bool {
        guard let socket = link.withLock({ $0.socket }), socket.state == .running,
              await SocketPing.ping(socket, timeout: timeout) else { return false }
        heard()
        return true
    }

    static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config)
    }

    /// For what takes the Mac a while: `git fetch` alone may run 20 s, and a big folder is checked out or deleted after it.
    static let slowTimeout: TimeInterval = 120

    var label: String { endpoint.macName ?? endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString }

    var deviceId: String? { endpoint.deviceId }

    var macHost: String? { endpoint.baseURL.host(percentEncoded: false) }

    /// WebSocket close code the daemon uses when this device's token was revoked (`DELETE /v1/devices/:id`).
    static let revokedCloseCode = 4401

    func fetchState() async throws -> StateSnapshot {
        try JSONDecoder().decode(StateSnapshot.self, from: try await send(request("v1/state", timeout: link.withLock { $0.patience })))
    }

    func events() async -> AsyncStream<DaemonEvent> { await events(since: nil) }

    func events(since seq: Int?) async -> AsyncStream<DaemonEvent> {
        let url = seq.map { endpoint.webSocketURL(path: "v1/events", query: [URLQueryItem(name: "since", value: String($0))]) }
        let socket = session.webSocketTask(with: authorized(URLRequest(url: url ?? endpoint.eventsURL)))
        socket.maximumMessageSize = 64 * 1024 * 1024 // a snapshot of a big state is one message
        let (stream, continuation) = AsyncStream.makeStream(of: DaemonEvent.self)

        let pump = Task {
            socket.resume()
            let watched = link.withLock { link in
                link.socket = socket
                return link.watched
            }
            if let watched { socket.send(.string(watched)) { _ in } }
            defer { continuation.finish() }
            while !Task.isCancelled {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch {
                    // Revoked on the Mac: say so instead of reconnecting forever with a dead token.
                    if socket.closeCode.rawValue == Self.revokedCloseCode {
                        continuation.yield(.deviceRevoked(deviceId: ""))
                    } else if (socket.response as? HTTPURLResponse)?.statusCode == 401, endpoint.deviceId != nil {
                        continuation.yield(.deviceRevoked(deviceId: ""))
                    }
                    return
                }
                heard()
                let data: Data
                switch message {
                case .string(let s): data = Data(s.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                guard let wire = try? JSONDecoder().decode(Event.self, from: data),
                      let event = DaemonEvent(event: wire) else { continue }
                continuation.yield(event)
                if wire.payload.omitted == true, case .transcriptAppended(let threadId, let agentId, _, _) = event {
                    continuation.yield(.transcriptGap(TranscriptKey(threadId: threadId, agentId: agentId)))
                }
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

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] {
        try await fetchTranscriptPage(threadId: threadId, agentId: agentId, cursor: nil).messages
    }

    func fetchTranscriptPage(threadId: String, agentId: String?, cursor: String?) async throws -> TranscriptPage {
        try await fetchTranscriptPage(TranscriptKey(threadId: threadId, agentId: agentId), cursor: cursor)
    }

    func fetchTranscriptPage(_ key: TranscriptKey, cursor: String?) async throws -> TranscriptPage {
        let data = try await send(request("v1/threads/\(escape(key.threadId))/transcript",
                                          query: Self.transcriptQuery(agentId: key.agentId, cursor: cursor, sessionId: key.sessionId)))
        return try JSONDecoder().decode(TranscriptPage.self, from: data)
    }

    static func transcriptQuery(agentId: String?, cursor: String?, sessionId: String? = nil) -> [URLQueryItem] {
        var query: [URLQueryItem] = []
        if let sessionId { query.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        if let agentId { query.append(URLQueryItem(name: "agentId", value: agentId)) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return query
    }

    func fetchMedia(threadId: String, agentId: String?, uuid: String, index: Int, source: MediaSource) async throws -> Data {
        try await fetchMedia(TranscriptKey(threadId: threadId, agentId: agentId), uuid: uuid, index: index, source: source)
    }

    func fetchMedia(_ key: TranscriptKey, uuid: String, index: Int, source: MediaSource) async throws -> Data {
        var query = [URLQueryItem(name: "uuid", value: uuid), URLQueryItem(name: "index", value: String(index)),
                     URLQueryItem(name: "source", value: source.rawValue)]
        if let agentId = key.agentId { query.append(URLQueryItem(name: "agentId", value: agentId)) }
        if let sessionId = key.sessionId { query.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        var req = try request("v1/threads/\(escape(key.threadId))/media", query: query)
        req.setValue("image/*", forHTTPHeaderField: "Accept")
        return try await send(req)
    }

    func statFile(_ path: String) async throws -> PathStatResponse {
        try JSONDecoder().decode(PathStatResponse.self,
                                 from: await send(request("v1/fs/stat", query: [URLQueryItem(name: "path", value: path)])))
    }

    func fetchFile(_ path: String, progress: @escaping @Sendable (Double) -> Void) async throws -> URL {
        let query = [URLQueryItem(name: "path", value: path), URLQueryItem(name: "download", value: "1")]
        return try await MacFile.fetch(request("v1/fs/file", query: query), name: (path as NSString).lastPathComponent, progress: progress)
    }

    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        try await sendPrompt(threadId: threadId, text: text, asCommand: false)
    }

    func sendPrompt(threadId: String, text: String, asCommand: Bool) async throws -> PromptResponse {
        try await sendPrompt(threadId: threadId, text: text, asCommand: asCommand, whileWorking: nil)
    }

    func interruptThread(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/interrupt", method: "POST"))
    }

    func listModels() async throws -> [ClaudeModel] {
        try JSONDecoder().decode(ListModelsResponse.self, from: await send(request("v1/models"))).models
    }

    func listModels(ofThread threadId: String) async throws -> [ClaudeModel] {
        let query = [URLQueryItem(name: "threadId", value: threadId)]
        return try JSONDecoder().decode(ListModelsResponse.self, from: await send(request("v1/models", query: query))).models
    }

    func capabilities() async throws -> Set<String> {
        struct Health: Decodable { var capabilities: [String]? }
        return Set(try JSONDecoder().decode(Health.self, from: await send(request("v1/health"))).capabilities ?? [])
    }

    func listAgents() async throws -> [AgentInfo] {
        try JSONDecoder().decode(ListAgentsResponse.self, from: await send(request("v1/agents"))).agents
    }

    func handoffPreview(threadId: String, to agent: String) async throws -> HandoffPreview {
        try JSONDecoder().decode(HandoffPreview.self, from: await send(request(
            "v1/threads/\(escape(threadId))/handoff", query: [URLQueryItem(name: "to", value: agent)], timeout: Self.slowTimeout)))
    }

    func handOff(threadId: String, _ body: HandoffRequest) async throws -> CcxThread {
        try JSONDecoder().decode(UpdateThreadResponse.self, from: await send(request(
            "v1/threads/\(escape(threadId))/handoff", method: "POST", body: body, timeout: Self.slowTimeout))).thread
    }

    func undoHandoff(threadId: String) async throws -> CcxThread {
        try JSONDecoder().decode(UpdateThreadResponse.self, from: await send(request(
            "v1/threads/\(escape(threadId))/handoff/undo", method: "POST", timeout: Self.slowTimeout))).thread
    }

    func setModel(threadId: String, _ body: SetModelRequest) async throws -> SetModelResponse {
        try JSONDecoder().decode(SetModelResponse.self, from: await send(request("v1/threads/\(escape(threadId))/model", method: "POST", body: body)))
    }

    func sendPrompt(threadId: String, text: String, asCommand: Bool, whileWorking: PromptWhileWorking?) async throws -> PromptResponse {
        let body = PromptRequest(asCommand: asCommand ? true : nil, reportBack: nil, submit: nil, text: text, whileWorking: whileWorking)
        let data = try await send(request("v1/threads/\(escape(threadId))/prompt", method: "POST", body: body))
        return try JSONDecoder().decode(PromptResponse.self, from: data)
    }

    /// A big file leaves the send buffer in silence on a slow line: time for 25 KB a second, as on the Mac.
    static func uploadTimeout(bytes: Int) -> TimeInterval { max(slowTimeout, Double(bytes) / 25_000) }

    func upload(fileAt file: URL, name: String, threadId: String?) async throws -> String {
        var query = [URLQueryItem(name: "name", value: name)]
        if let threadId { query.append(URLQueryItem(name: "threadId", value: threadId)) }
        var req = try request("v1/uploads", method: "POST", query: query)
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        // 50 MB over a phone link takes longer than the 15 s of ordinary requests.
        let bytes = (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        req.timeoutInterval = Self.uploadTimeout(bytes: bytes)
        let (data, response) = try await session.upload(for: req, fromFile: file)
        return try JSONDecoder().decode(UploadResponse.self, from: try check(data, response)).path
    }

    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {
        try await settle(request, decision)
    }

    func answer(_ request: PermissionRequest, _ answers: [String: String]) async throws {
        try await settle(request, .allow, answers: answers)
    }

    private func settle(_ request: PermissionRequest, _ decision: PermissionDecision, answers: [String: String]? = nil) async throws {
        let body = PermissionDecisionRequest(answers: answers, decision: decision, inputDigest: request.inputDigest, message: nil,
                                             threadID: request.threadID)
        _ = try await send(self.request("v1/permissions/\(escape(request.id))", method: "POST", body: body))
    }

    func openThread(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/open", method: "POST"))
    }

    func trustThread(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/trust", method: "POST"))
    }

    func adoptCheck(threadId: String) async throws -> AdoptCheckResponse {
        try JSONDecoder().decode(AdoptCheckResponse.self, from: try await send(request("v1/threads/\(escape(threadId))/adopt")))
    }

    func adoptThread(threadId: String, force: Bool) async throws {
        let query = force ? [URLQueryItem(name: "force", value: "true")] : []
        _ = try await send(request("v1/threads/\(escape(threadId))/adopt", method: "POST", query: query, timeout: Self.slowTimeout))
    }

    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?) async throws -> CcxThread {
        try await createThread(projectId: projectId, kind: kind, worktree: worktree, branch: branch, groupId: groupId, agent: nil)
    }

    func createThread(projectId: String, kind: NewThreadKind, worktree: Bool, branch: BranchChoice?,
                      groupId: String?, agent: String?) async throws -> CcxThread {
        let body = CreateThreadRequest.make(projectId: projectId, kind: kind, worktree: worktree, branch: branch,
                                            groupId: groupId, agent: agent)
        let data = try await send(request("v1/threads", method: "POST", body: body, timeout: Self.slowTimeout))
        return try JSONDecoder().decode(CreateThreadResponse.self, from: data).thread
    }

    func createGroup(projectId: String, name: String, color: ThreadGroupColor?) async throws -> ThreadGroup {
        let data = try await send(request("v1/projects/\(escape(projectId))/groups", method: "POST",
                                          body: CreateGroupRequest(color: color, name: name)))
        return try JSONDecoder().decode(GroupResponse.self, from: data).group
    }

    func updateGroup(groupId: String, _ change: UpdateGroupRequest) async throws -> ThreadGroup {
        let data = try await send(request("v1/groups/\(escape(groupId))", method: "PATCH", body: change))
        return try JSONDecoder().decode(GroupResponse.self, from: data).group
    }

    func deleteGroup(groupId: String) async throws -> DeleteGroupResponse {
        try JSONDecoder().decode(DeleteGroupResponse.self,
                                 from: try await send(request("v1/groups/\(escape(groupId))", method: "DELETE")))
    }

    func setThreadGroup(threadId: String, groupId: String?) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH", body: ThreadGroupBody(groupId: groupId)))
    }

    func listBranches(projectId: String, query: String) async throws -> BranchList {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let items = q.isEmpty ? [] : [URLQueryItem(name: "q", value: q)]
        return try JSONDecoder().decode(ListBranchesResponse.self,
                                        from: try await send(request("v1/projects/\(escape(projectId))/branches", query: items)))
    }

    func forkThread(threadId: String) async throws -> CcxThread {
        let body = ForkThreadRequest(branch: nil, prompt: nil, reportBack: nil, title: nil, worktree: nil)
        let data = try await send(request("v1/threads/\(escape(threadId))/fork", method: "POST", body: body, timeout: Self.slowTimeout))
        return try JSONDecoder().decode(ForkThreadResponse.self, from: data).thread
    }

    func typeIntoTerminal(threadId: String, command: String) async throws {
        guard let req = ptyRequest(.thread(threadId), cols: 80, rows: 24, role: .viewer) else { throw DaemonClientError.unsupported }
        try await PtyConnection.type(command + "\r", request: req)
    }

    func createTerminal(threadId: String) async throws -> AuxTerminal {
        let data = try await send(request("v1/threads/\(escape(threadId))/terminals", method: "POST", body: [String: String]()))
        return try JSONDecoder().decode(TerminalResponse.self, from: data).terminal
    }

    func renameTerminal(terminalId: String, title: String) async throws -> AuxTerminal {
        let data = try await send(request("v1/terminals/\(escape(terminalId))", method: "PATCH", body: ["title": title]))
        return try JSONDecoder().decode(TerminalResponse.self, from: data).terminal
    }

    func deleteTerminal(terminalId: String) async throws {
        _ = try await send(request("v1/terminals/\(escape(terminalId))", method: "DELETE"))
    }

    func sizeControl(threadId: String) async throws -> SizeControlResponse {
        try JSONDecoder().decode(SizeControlResponse.self,
                                 from: try await send(request("v1/threads/\(escape(threadId))/size-control")))
    }

    func giveSizeControl(threadId: String, clientId: String) async throws -> SizeControlResponse {
        let data = try await send(request("v1/threads/\(escape(threadId))/size-control", method: "POST",
                                          body: SizeControlRequest(clientID: clientId)))
        return try JSONDecoder().decode(SizeControlResponse.self, from: data)
    }

    func scrollToLive(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/scroll", method: "POST", body: ["to": "live"]))
    }

    func threadDeletePreview(threadId: String, force: Bool) async throws -> ThreadDeletePreview {
        let query = force ? [URLQueryItem(name: "force", value: "true")] : []
        return try JSONDecoder().decode(ThreadDeletePreview.self,
                                        from: try await send(request("v1/threads/\(escape(threadId))/delete-preview", query: query)))
    }

    func projectDeletePreview(projectId: String) async throws -> ProjectDeletePreview {
        try JSONDecoder().decode(ProjectDeletePreview.self,
                                 from: try await send(request("v1/projects/\(escape(projectId))/delete-preview")))
    }

    func renameThread(threadId: String, title: String) async throws {
        // `UpdateThreadRequest {title}`; a plain object so new optional fields of the generated struct don't matter.
        let body = ["title": title]
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH", body: body))
    }

    func setThreadIcon(threadId: String, kind: String?) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH", body: ThreadIconBody(icon: kind)))
    }

    func markThreadRead(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH", body: ["read": true]))
    }

    func setThreadDone(threadId: String, done: Bool) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH", body: ["done": done]))
    }

    func moveThread(threadId: String, parentThreadId: String?) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))", method: "PATCH",
                                   body: ThreadMoveBody(parentThreadId: parentThreadId)))
    }

    func deleteThread(threadId: String, force: Bool, request body: DeleteThreadRequest?) async throws -> DeleteThreadResponse {
        let query = force ? [URLQueryItem(name: "force", value: "true")] : []
        let data = try await send(request("v1/threads/\(escape(threadId))", method: "DELETE", query: query, body: body,
                                          timeout: Self.slowTimeout))
        return try JSONDecoder().decode(DeleteThreadResponse.self, from: data)
    }

    func takeoverThread(threadId: String, processes: [ProcessIdentity]) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/takeover", method: "POST",
                                   body: TakeoverRequest(processes: processes), timeout: Self.slowTimeout))
    }

    func listFolder(_ path: String) async throws -> DirListResponse {
        try JSONDecoder().decode(DirListResponse.self,
                                 from: await send(request("v1/fs/list", query: [URLQueryItem(name: "path", value: path)])))
    }

    func addProject(path: String) async throws -> Project {
        let data = try await send(request("v1/projects", method: "POST", body: CreateProjectRequest(name: nil, repoPath: path),
                                          timeout: Self.slowTimeout))
        return try JSONDecoder().decode(CreateProjectResponse.self, from: data).project
    }

    func renameProject(projectId: String, name: String) async throws {
        let body = ["name": name] // UpdateProjectRequest {name}
        _ = try await send(request("v1/projects/\(escape(projectId))", method: "PATCH", body: body))
    }

    func deleteProject(projectId: String, force: Bool) async throws -> ProjectDeleteAnswer {
        let query = force ? [URLQueryItem(name: "force", value: "true")] : []
        let data = try await send(request("v1/projects/\(escape(projectId))", method: "DELETE", query: query,
                                          timeout: Self.slowTimeout))
        // 202 JobAccepted carries `jobId`; 200 the receipt.
        return ProjectDeleteAnswer.decode(status: data.isEmpty ? 200 : 0, data: data)
    }

    func job(id: String) async throws -> Job {
        try JSONDecoder().decode(Job.self, from: try await send(request("v1/jobs/\(escape(id))")))
    }

    func openLaneShell(laneId: String) async throws {
        _ = try await send(request("v1/lanes/\(escape(laneId))/shell", method: "POST"))
    }

    func ptyRequest(_ target: PtyTarget, cols: Int, rows: Int, role: PtyRole) -> URLRequest? {
        let path = switch target {
        case .thread(let id): "v1/threads/\(escape(id))/pty"
        case .lane(let id): "v1/lanes/\(escape(id))/pty"
        case .terminal(let id): "v1/terminals/\(escape(id))/pty"
        }
        let url = endpoint.webSocketURL(path: path, query: [
            URLQueryItem(name: "cols", value: String(Self.clamp(cols))),
            URLQueryItem(name: "rows", value: String(Self.clamp(rows))),
            URLQueryItem(name: "role", value: role.rawValue),
            URLQueryItem(name: "lineScroll", value: "true"),
        ])
        return authorized(URLRequest(url: url))
    }

    /// PTY sizes the daemon accepts (PtyClientMessage: 1…1000).
    static func clamp(_ n: Int) -> Int { min(1000, max(1, n)) }

    // MARK: HTTP

    private func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? segment
    }

    private func authorized(_ req: URLRequest) -> URLRequest {
        var req = req
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        return req
    }

    private func request(_ path: String, method: String = "GET", query: [URLQueryItem] = [],
                         body: (any Encodable)? = nil, timeout: TimeInterval? = nil) throws -> URLRequest {
        var req = authorized(URLRequest(url: endpoint.httpURL(path: path, query: query)))
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let timeout { req.timeoutInterval = timeout }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        return req
    }

    private func send(_ req: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: req)
        return try check(data, response)
    }

    private func check(_ data: Data, _ response: URLResponse) throws -> Data {
        heard()
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let body = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error
            throw DaemonClientError.http(status: status, code: body?.code.rawValue, message: body?.message)
        }
        return data
    }
}

/// `PATCH /v1/threads/:id {parentThreadId}` with an explicit `null` for "top level" (the generated
/// `UpdateThreadRequest` omits nil keys, which would mean "unchanged").
struct ThreadMoveBody: Encodable, Sendable {
    var parentThreadId: String?

    enum CodingKeys: String, CodingKey { case parentThreadId }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(parentThreadId, forKey: .parentThreadId)
    }
}

/// `PATCH /v1/threads/:id {icon}` with an explicit `null` for "automatic" (as in `ThreadMoveBody`).
struct ThreadIconBody: Encodable, Sendable {
    var icon: String?

    enum CodingKeys: String, CodingKey { case icon }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(icon, forKey: .icon)
    }
}

/// `PATCH /v1/threads/:id {groupId}` with an explicit `null` for "ungroup" (the generated `UpdateThreadRequest`
/// omits nil keys, which would mean "unchanged").
struct ThreadGroupBody: Encodable, Sendable {
    var groupId: String?

    enum CodingKeys: String, CodingKey { case groupId }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(groupId, forKey: .groupId)
    }
}

// MARK: - Single-resume continuations (QA crash: `events()` resumed its ping continuation twice)

/// Resumes a continuation at most once, whoever calls first and from any thread. URLSession can call a WebSocket
/// ping's completion more than once (an error, then again when the task is cancelled or the daemon goes away), and a
/// timeout races the real answer: every later call is ignored instead of trapping.
final class ResumeOnce<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Never>?

    init(_ continuation: CheckedContinuation<T, Never>) { self.continuation = continuation }

    /// Returns false when it had already been resumed.
    @discardableResult
    func resume(_ value: T) -> Bool {
        lock.lock()
        let c = continuation
        continuation = nil
        lock.unlock()
        guard let c else { return false }
        c.resume(returning: value)
        return true
    }
}

enum SocketPing {
    /// Whether the daemon answered a ping in time. Never hangs: no answer within `timeout` counts as dead, so a
    /// stalled service is noticed (the caller reconnects) instead of freezing the event stream.
    static func ping(_ socket: URLSessionWebSocketTask, timeout: Duration = .seconds(10)) async -> Bool {
        await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
            let once = ResumeOnce(c)
            socket.sendPing { error in once.resume(error == nil) }
            Task {
                try? await Task.sleep(for: timeout)
                once.resume(false)
            }
        }
    }
}
