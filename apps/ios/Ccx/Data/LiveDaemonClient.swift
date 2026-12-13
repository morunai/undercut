import Foundation

/// Where the daemon lives (Tailscale IP / MagicDNS name) and its bearer token (SPEC §0.9, §4.7).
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
    case http(status: Int)
    case notImplemented(String)
}

/// Real client: `GET /v1/state` + `WS /v1/events` with a bearer token.
///
/// STUB — compiled but unused until the daemon (M2) ships. TODO before M5 sign-off:
/// reconnect with backoff, re-snapshot after reconnect, Keychain-backed token,
/// and a transcript endpoint (not in SPEC §4.7 yet).
final class LiveDaemonClient: DaemonClient {
    let endpoint: DaemonEndpoint
    private let session: URLSession

    init(endpoint: DaemonEndpoint, session: URLSession = .shared) {
        self.endpoint = endpoint
        self.session = session
    }

    var label: String { endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString }

    func fetchState() async throws -> StateSnapshot {
        let data = try await send(request("v1/state"))
        return try JSONDecoder.ccx.decode(StateSnapshot.self, from: data)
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
                guard let envelope = try? JSONDecoder.ccx.decode(EventEnvelope.self, from: data),
                      let event = DaemonEvent(envelope: envelope) else { continue }
                continuation.yield(event)
            }
        }
        continuation.onTermination = { _ in
            pump.cancel()
            socket.cancel(with: .goingAway, reason: nil)
        }
        return stream
    }

    func fetchTranscript(threadId: String, agentId: String?) async throws -> [ChatMessage] {
        // TODO: transcript endpoint is not in SPEC §4.7 yet (proposed: GET /v1/threads/:id/messages?agent=).
        var path = "v1/threads/\(threadId)/messages"
        if let agentId { path += "?agent=\(agentId)" }
        let data = try await send(request(path))
        return try JSONDecoder.ccx.decode([ChatMessage].self, from: data)
    }

    func sendPrompt(threadId: String, text: String) async throws {
        var req = request("v1/threads/\(threadId)/prompt", method: "POST")
        req.httpBody = try JSONEncoder.ccx.encode(["text": text])
        _ = try await send(req)
    }

    func resolvePermission(id: String, decision: PermissionDecision) async throws {
        var req = request("v1/permissions/\(id)", method: "POST")
        req.httpBody = try JSONEncoder.ccx.encode(["decision": decision.rawValue])
        _ = try await send(req)
    }

    // MARK: HTTP

    private func request(_ path: String, method: String = "GET") -> URLRequest {
        let url = URL(string: path, relativeTo: endpoint.baseURL.appending(path: ""))!.absoluteURL
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(endpoint.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if method != "GET" { req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return req
    }

    private func send(_ req: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw DaemonClientError.http(status: status) }
        return data
    }
}
