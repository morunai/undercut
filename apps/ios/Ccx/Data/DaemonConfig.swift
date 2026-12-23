import Foundation
import Security

/// Where the daemon lives and its bearer token (SPEC §4.7; ADR 0002 H1 baseline: the one `$CCX_HOME/token`).
/// From pairing (QR code or typed code, a per-device token) or pasted on the token form; kept in the Keychain.
struct DaemonEndpoint: Sendable, Hashable, Codable {
    var baseURL: URL
    var token: String
    /// `dev_…` when the token is this iPhone's own device token (pairing). nil: the Mac's own token, pasted.
    var deviceId: String?
    /// The Mac's name from pairing (`PairingClaimResponse.name`), for labels.
    var macName: String?

    /// What to call the Mac.
    var name: String { macName ?? baseURL.host() ?? baseURL.absoluteString }

    init(baseURL: URL, token: String, deviceId: String? = nil, macName: String? = nil) {
        self.baseURL = baseURL
        self.token = token
        self.deviceId = deviceId
        self.macName = macName
    }

    /// `ws(s)://<host>/<path>`, keeping any path prefix of `baseURL`.
    func webSocketURL(path: String, query: [URLQueryItem] = []) -> URL {
        var c = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        c.scheme = baseURL.scheme == "https" ? "wss" : "ws"
        c.percentEncodedPath = Self.join(c.percentEncodedPath, path)
        c.queryItems = query.isEmpty ? nil : query
        return c.url!
    }

    func httpURL(path: String, query: [URLQueryItem] = []) -> URL {
        var c = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        c.percentEncodedPath = Self.join(c.percentEncodedPath, path)
        c.queryItems = query.isEmpty ? nil : query
        return c.url!
    }

    var eventsURL: URL { webSocketURL(path: "v1/events") }

    private static func join(_ prefix: String, _ path: String) -> String {
        (prefix.hasSuffix("/") ? prefix : prefix + "/") + path
    }
}

/// Which daemon URLs the app accepts (apps/ios/README.md "Plain HTTP").
///
/// The daemon speaks plain HTTP/WS on two listeners: loopback (the simulator on the same Mac) and the Tailscale
/// address (WireGuard already encrypts the hop). ATS cannot name an IP range (Ccx/Support/Info.plist), so the
/// narrow check lives here: plain `http` only to loopback, the Tailscale CGNAT range 100.64.0.0/10 and MagicDNS
/// names (`*.ts.net`). `https` is accepted for any host.
enum DaemonURLPolicy {
    enum Problem: Error, Equatable, LocalizedError {
        case unparsable
        case unsupportedScheme(String)
        case missingHost
        case insecureHost(String)
        case hasCredentials

        var errorDescription: String? {
            switch self {
            case .unparsable: "That is not a URL. Example: http://100.101.102.103:47800"
            case .unsupportedScheme(let s): "Use http:// or https:// (got \(s)://)."
            case .missingHost: "The URL has no host."
            case .insecureHost(let h):
                "Plain http:// is only allowed to 127.0.0.1, localhost or a Tailscale address (100.64.0.0/10, *.ts.net). \(h) is neither."
            case .hasCredentials: "Put the token in the token field, not in the URL."
            }
        }
    }

    /// Normalises user input ("100.1.2.3:47800" → "http://100.1.2.3:47800") and validates it.
    static func parse(_ input: String) throws(Problem) -> URL {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "http://" + text }
        while text.hasSuffix("/") { text.removeLast() }
        guard let url = URL(string: text), let scheme = url.scheme?.lowercased() else { throw .unparsable }
        guard scheme == "http" || scheme == "https" else { throw .unsupportedScheme(scheme) }
        guard let host = url.host(percentEncoded: false)?.lowercased(), !host.isEmpty else { throw .missingHost }
        if url.user != nil || url.password != nil || url.query != nil { throw .hasCredentials }
        if scheme == "http", !allowsPlainHTTP(host: host) { throw .insecureHost(host) }
        return url
    }

    static func allowsPlainHTTP(host rawHost: String) -> Bool {
        let host = rawHost.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]."))
        if host == "localhost" || host == "::1" { return true }
        if let v4 = ipv4(host) {
            if v4.0 == 127 { return true }
            return v4.0 == 100 && (64...127).contains(v4.1) // 100.64.0.0/10
        }
        // MagicDNS full names only. A short name ("my-mac") is refused: with Tailscale off it would resolve through
        // whatever DNS search domain the current network hands out, and the token would go there in clear text.
        return host.hasSuffix(".ts.net")
    }

    private static func ipv4(_ host: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        let bytes = parts.compactMap { p -> UInt8? in
            guard !p.isEmpty, p.count <= 3, p.allSatisfy(\.isNumber) else { return nil }
            return UInt8(p)
        }
        guard bytes.count == 4 else { return nil }
        return (bytes[0], bytes[1], bytes[2], bytes[3])
    }
}

/// The Mac in use and all Macs this iPhone is paired with, as two Keychain generic-password items
/// (`AfterFirstUnlockThisDeviceOnly`: also readable
/// while the iPhone is locked, when iOS may start the app ahead of time; never synced, never in backups restored to another device).
struct DaemonConfigStore: Sendable {
    var service = "dev.ccx.ios.daemon"
    private let account = "default", allAccount = "macs"

    private static var accessible: CFString { kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly }

    init(service: String = "dev.ccx.ios.daemon") { self.service = service }

    /// Keys saved by an earlier version were readable only while the iPhone was unlocked.
    func keepReadable() {
        for name in [account, allAccount] {
            SecItemUpdate(query(name) as CFDictionary, [kSecAttrAccessible as String: Self.accessible] as CFDictionary)
        }
    }

    enum StoreError: Error, Equatable {
        case keychain(OSStatus)
    }

    /// The Mac in use.
    func load() -> DaemonEndpoint? { read(account) ?? macs().first }

    /// Every paired Mac, in the order they were paired. A Mac is known by its address.
    func macs() -> [DaemonEndpoint] {
        var all: [DaemonEndpoint] = read(allAccount) ?? []
        if let current: DaemonEndpoint = read(account) { all.put(current) }
        return all
    }

    /// Use this Mac from now on; the others stay paired.
    func save(_ endpoint: DaemonEndpoint) throws {
        var all = macs()
        all.put(endpoint)
        // The list first: interrupted in between, no Mac is lost.
        try write(all, allAccount)
        try write(endpoint, account)
    }

    /// Forget this Mac. The first of the others is in use then, if there is one.
    func remove(_ endpoint: DaemonEndpoint) {
        let rest = macs().filter { $0.baseURL != endpoint.baseURL }
        guard let next = rest.first else { return delete() }
        try? write(rest, allAccount)
        if load()?.baseURL == endpoint.baseURL { try? write(next, account) }
    }

    func delete() {
        for name in [account, allAccount] { SecItemDelete(query(name) as CFDictionary) }
    }

    private func read<T: Decodable>(_ account: String) -> T? {
        var query = query(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private func write(_ value: some Encodable, _ account: String) throws {
        let data = try JSONEncoder().encode(value)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: Self.accessible,
        ]
        var status = SecItemUpdate(query(account) as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query(account).merging(attributes) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw StoreError.keychain(status) }
    }

    private func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}

private extension [DaemonEndpoint] {
    /// In the place of the same Mac's older key, else at the end.
    mutating func put(_ mac: DaemonEndpoint) {
        if let i = firstIndex(where: { $0.baseURL == mac.baseURL }) { self[i] = mac } else { append(mac) }
    }
}
