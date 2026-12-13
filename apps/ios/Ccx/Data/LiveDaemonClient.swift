import Foundation

/// Where the daemon lives (Tailscale IP / MagicDNS name) and its bearer token (SPEC §0.9, §4.7; ADR 0002 H1
/// baseline: the one `$CCX_HOME/token`, delivered by QR pairing).
struct DaemonEndpoint: Sendable, Hashable {
    var baseURL: URL
    var token: String

    var eventsURL: URL {
        var c = URLComponents(url: baseURL.appending(path: "v1/events"), resolvingAgainstBaseURL: false)!
        c.scheme = baseURL.scheme == "https" ? "wss" : "ws"
        return c.url!
    }
}

enum DaemonClientError: Error, Equatable {
    case http(status: Int, code: String?)
    case notImplemented(String)
}

/// Real client: REST + `WS /v1/events` with `Authorization: Bearer` (also on the upgrade, ADR 0002 D10.1),
/// decoding the generated protocol types.
///
/// STUB — compiled but unused until M5. TODO before M5 sign-off: reconnect with backoff and `?since=<seq>`,
/// Keychain-backed token (C30), pairing.
final class LiveDaemonClient: DaemonClient {
    let endpoint: DaemonEndpoint
    private let session: URLSession

    init(endpoint: DaemonEndpoint, session: URLSession = .shared) {
        self.endpoint = endpoint
        self.session = session
    }

    var label: String { endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString }

    func fetchState() async throws -> StateSnapshot {
        try JSONDecoder().decode(StateSnapshot.self, from: try await send(request("v1/state")))
    }

    func events() async -> AsyncStream<DaemonEvent> {
        var req = URLRequest(url: endpoint.eventsURL)
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        let socket = session.webSocketTask(with: req)
        let (stream, continuation) = AsyncStream.makeStream(of: DaemonEvent.self)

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
                guard let wire = try? JSONDecoder().decode(Event.self, from: data),
                      let event = DaemonEvent(event: wire) else { continue }
                continuation.yield(event)
            }
        }
        continuation.onTermination = { _ in
            pump.cancel()
            socket.cancel(with: .goingAway, reason: nil)
        }
        return stream
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [TranscriptMessage] {
        var query: [URLQueryItem] = []
        if let agentId { query.append(URLQueryItem(name: "agentId", value: agentId)) }
        let data = try await send(request("v1/threads/\(escape(threadId))/transcript", query: query))
        return try JSONDecoder().decode(TranscriptPage.self, from: data).messages
    }

    func sendPrompt(threadId: String, text: String) async throws -> PromptResponse {
        let body = PromptRequest(asCommand: nil, submit: nil, text: text)
        let data = try await send(request("v1/threads/\(escape(threadId))/prompt", method: "POST", body: body))
        return try JSONDecoder().decode(PromptResponse.self, from: data)
    }

    func decide(_ request: PermissionRequest, decision: PermissionDecision) async throws {
        let body = PermissionDecisionRequest(decision: decision, inputDigest: request.inputDigest, message: nil,
                                             threadID: request.threadID)
        _ = try await send(self.request("v1/permissions/\(escape(request.id))", method: "POST", body: body))
    }

    func openThread(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/open", method: "POST"))
    }

    func trustThread(threadId: String) async throws {
        _ = try await send(request("v1/threads/\(escape(threadId))/trust", method: "POST"))
    }

    // MARK: HTTP

    private func escape(_ segment: String) -> String {
        segment.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(["/"])) ?? segment
    }

    private func request(_ path: String, method: String = "GET", query: [URLQueryItem] = [],
                         body: (any Encodable)? = nil) throws -> URLRequest {
        var c = URLComponents(url: endpoint.baseURL.appending(path: ""), resolvingAgainstBaseURL: false)!
        c.percentEncodedPath = (c.percentEncodedPath.hasSuffix("/") ? c.percentEncodedPath : c.percentEncodedPath + "/") + path
        if !query.isEmpty { c.queryItems = query }
        var req = URLRequest(url: c.url!)
        req.httpMethod = method
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        return req
    }

    private func send(_ req: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let code = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error.code.rawValue
            throw DaemonClientError.http(status: status, code: code)
        }
        return data
    }
}
