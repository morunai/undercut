import Foundation
import Darwin

/// The Mac's pairing QR code: `ccx-pair:v1:` + base64url(`PairingPayload` JSON) (api-changes §Q1). Only this app's
/// scanner reads it; it is not a URL scheme.
enum PairingQR {
    static let prefix = "ccx-pair:v1:"

    enum Problem: Error, Equatable, LocalizedError {
        case notCcx
        case unreadable
        case unsupportedVersion(Int)

        var errorDescription: String? {
            switch self {
            case .notCcx: "That isn't a \(Brand.name) pairing code. On your Mac, open \(Brand.name) and choose Pair Device…"
            case .unreadable: "The code couldn't be read. Hold the phone steady, or enter the code by hand."
            case .unsupportedVersion: "This code is from a newer \(Brand.name). Update the \(Brand.name) app on this iPhone."
            }
        }
    }

    static func decode(_ text: String) throws(Problem) -> PairingPayload {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(prefix) else { throw .notCcx }
        var b64 = String(trimmed.dropFirst(prefix.count))
            .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b64.count % 4 != 0 { b64 += "=" }
        guard let data = Data(base64Encoded: b64),
              let payload = try? JSONDecoder().decode(PairingPayload.self, from: data) else { throw .unreadable }
        guard payload.v == 1 else { throw .unsupportedVersion(payload.v) }
        return payload
    }

    /// For tests and the mock: the QR text of a payload.
    static func encode(_ payload: PairingPayload) -> String {
        let json = (try? JSONEncoder().encode(payload)) ?? Data()
        let b64 = json.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return prefix + b64
    }
}

/// The 8-character code shown next to the QR code (`K7Q2-M9XD`, Crockford base32 without I L O U).
enum PairingCode {
    static let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    static let length = 8

    /// Upper case, no separators, O→0, I/L→1 (what the daemon compares).
    static func normalize(_ text: String) -> String {
        String(text.uppercased().filter { !$0.isWhitespace && $0 != "-" }
            .map { c -> Character in
                switch c {
                case "O": "0"
                case "I", "L": "1"
                default: c
                }
            })
    }

    static func isComplete(_ text: String) -> Bool {
        let n = normalize(text)
        return n.count == length && n.allSatisfy(alphabet.contains)
    }

    /// As typed: grouped `XXXX-XXXX`, upper case, at most 8 characters, letters the code never uses dropped.
    static func format(_ text: String) -> String {
        let n = String(normalize(text).filter(alphabet.contains).prefix(length))
        // A dash typed after the first group stays (removing it under the cursor would eat the next keystroke).
        if n.count == 4 && text.trimmingCharacters(in: .whitespaces).hasSuffix("-") { return n + "-" }
        guard n.count > 4 else { return n }
        return "\(n.prefix(4))-\(n.dropFirst(4))"
    }
}

/// Where the phone tries to reach the Mac.
struct PairingTarget: Equatable, Sendable {
    var code: String
    /// Tried in order (MagicDNS name, then Tailscale IPs; or the one address typed by hand).
    var hosts: [String]
    var port: Int
    /// From the QR code: the claim and poll answers must carry the same (we reached the Mac we scanned).
    var fingerprint: String?
    var macName: String?

    static let defaultPort = 47800

    init(code: String, hosts: [String], port: Int = PairingTarget.defaultPort, fingerprint: String? = nil, macName: String? = nil) {
        self.code = code
        self.hosts = hosts
        self.port = port
        self.fingerprint = fingerprint
        self.macName = macName
    }

    init(payload: PairingPayload) {
        self.init(code: payload.code, hosts: payload.hosts, port: payload.port, fingerprint: payload.fingerprint,
                  macName: payload.name)
    }

    /// A host typed by hand: `studio.tail1234.ts.net`, `100.64.0.7:47800` or a full `http://…` URL.
    static func manual(code: String, address: String) -> PairingTarget {
        var text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if let range = text.range(of: "://") { text = String(text[range.upperBound...]) }
        while text.hasSuffix("/") { text.removeLast() }
        var port = defaultPort
        if text.filter({ $0 == ":" }).count == 1, let colon = text.lastIndex(of: ":"),
           let p = Int(text[text.index(after: colon)...]) {
            port = p
            text = String(text[..<colon])
        }
        return PairingTarget(code: code, hosts: text.isEmpty ? [] : [text], port: port)
    }

    func baseURL(host: String) -> URL? {
        let h = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return try? DaemonURLPolicy.parse("http://\(h):\(port)")
    }
}

/// The two unauthenticated pairing calls (the only requests sent without `Authorization`).
protocol PairingAPI: Sendable {
    func claim(baseURL: URL, code: String, deviceName: String) async throws -> PairingClaimResponse
    func poll(baseURL: URL, pollToken: String) async throws -> PairingPollResponse
}

struct LivePairingAPI: PairingAPI {
    var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.waitsForConnectivity = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config)
    }()

    func claim(baseURL: URL, code: String, deviceName: String) async throws -> PairingClaimResponse {
        try await post(baseURL, "v1/pairing/claim", PairingClaimRequest(code: code, deviceName: deviceName))
    }

    func poll(baseURL: URL, pollToken: String) async throws -> PairingPollResponse {
        try await post(baseURL, "v1/pairing/claim/poll", PairingPollRequest(pollToken: pollToken))
    }

    private func post<B: Encodable, R: Decodable>(_ base: URL, _ path: String, _ body: B) async throws -> R {
        var req = URLRequest(url: DaemonEndpoint(baseURL: base, token: "").httpURL(path: path))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let err = (try? JSONDecoder().decode(ErrorResponse.self, from: data))?.error
            throw DaemonClientError.http(status: status, code: err?.code.rawValue, message: err?.message)
        }
        return try JSONDecoder().decode(R.self, from: data)
    }
}

/// UI tests and screenshots (`-ccxMockPairing approve|deny|expire|wait`): accepts the code `K7Q2-M9XD` only and
/// answers the poll `pending` twice before the scripted outcome.
actor MockPairingAPI: PairingAPI {
    enum Outcome: String, Sendable { case approve, deny, expire, wait }
    static let code = "K7Q2-M9XD"
    static let fingerprint = "3fa1-09bc-77de-1204"

    let outcome: Outcome
    private var polls = 0

    init(outcome: Outcome) { self.outcome = outcome }

    func claim(baseURL: URL, code: String, deviceName: String) async throws -> PairingClaimResponse {
        try await Task.sleep(for: .milliseconds(400))
        guard PairingCode.normalize(code) == PairingCode.normalize(Self.code) else {
            throw DaemonClientError.http(status: 403, code: "forbidden", message: "that code is not valid: check it on the Mac")
        }
        return PairingClaimResponse(claimID: "pcl_mock", expiresAt: Date.now.epochMs + 300_000, fingerprint: Self.fingerprint,
                                    name: "Studio", pollToken: "poll_mock", status: .pending)
    }

    func poll(baseURL: URL, pollToken: String) async throws -> PairingPollResponse {
        polls += 1
        let expires = Date.now.epochMs + 290_000
        if outcome == .wait || polls < 3 {
            return PairingPollResponse(deviceID: nil, expiresAt: expires, fingerprint: Self.fingerprint, status: .pending, token: nil)
        }
        switch outcome {
        case .approve:
            return PairingPollResponse(deviceID: "dev_mock", expiresAt: expires, fingerprint: Self.fingerprint,
                                       status: .approved, token: "ccxd_mock.secret")
        case .deny:
            return PairingPollResponse(deviceID: nil, expiresAt: expires, fingerprint: Self.fingerprint, status: .denied, token: nil)
        case .expire, .wait:
            return PairingPollResponse(deviceID: nil, expiresAt: expires, fingerprint: Self.fingerprint, status: .expired, token: nil)
        }
    }
}

/// Whether this iPhone has a Tailscale address (100.64.0.0/10 on a tunnel interface). Used only to explain a failed
/// connection, never to refuse one.
enum TailnetProbe {
    static func hasTailscaleAddress() -> Bool {
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return false }
        defer { freeifaddrs(head) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let ifa = cursor {
            defer { cursor = ifa.pointee.ifa_next }
            guard let addr = ifa.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            let ip = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
            let a = UInt8(ip >> 24), b = UInt8((ip >> 16) & 0xff)
            if a == 100 && (64...127).contains(b) { return true }
        }
        return false
    }

    /// The host is reached over Tailscale (an address in 100.64.0.0/10 or a MagicDNS name).
    static func isTailnetHost(_ host: String) -> Bool {
        let h = host.lowercased()
        return h.hasSuffix(".ts.net") || (DaemonURLPolicy.allowsPlainHTTP(host: h) && h.hasPrefix("100."))
    }
}
