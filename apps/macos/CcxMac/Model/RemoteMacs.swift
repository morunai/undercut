import Foundation
import Observation

/// Another Mac this one is paired with: its daemon over Tailscale, and this Mac's own device key there.
struct RemoteMac: Codable, Hashable, Identifiable, Sendable {
    static let slowHint = "This is taking long. If another VPN runs beside Tailscale, try without it."

    /// The other Mac (`mac-` + its pairing fingerprint, the same at every pairing), so pairing again keeps its window
    /// and tabs. This Mac's own device id there is `endpoint.deviceId`.
    var id: String
    /// The other Mac's name (from pairing), shown on its window.
    var name: String
    var endpoint: DaemonEndpoint

    var host: String { endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString }
}

/// The paired Macs, kept in one file readable only by this user (`~/Library/Application Support/ccx/remotes.json`,
/// 0600 in a 0700 folder), the way the daemon keeps its own token in `~/.ccx/token`. Not the Keychain: this app is
/// ad-hoc signed, and every update would make macOS ask again for access to its own items.
@MainActor
@Observable
final class RemoteMacs {
    static let shared = RemoteMacs()

    private(set) var all: [RemoteMac] = []
    @ObservationIgnored let file: URL

    init(file: URL = RemoteMacs.defaultFile) {
        self.file = file
        all = Self.read(file)
    }

    nonisolated static var defaultFile: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let config = DaemonConfig.fromEnvironment()
        // An isolated test instance keeps its own list.
        let dir = config.isIsolated ? base.appending(path: "ccx/isolated/\(config.label)") : base.appending(path: "ccx")
        return dir.appending(path: "remotes.json")
    }

    func mac(_ id: String) -> RemoteMac? { all.first { $0.id == id } }

    /// Add or replace (pairing again with the same Mac replaces its key; an old entry for that address goes too).
    func save(_ mac: RemoteMac) throws {
        var list = all.filter { $0.id != mac.id && $0.endpoint.baseURL != mac.endpoint.baseURL }
        list.append(mac)
        try write(list)
        all = list
    }

    func remove(_ id: String) {
        let list = all.filter { $0.id != id }
        try? write(list)
        all = list
    }

    private static func read(_ file: URL) -> [RemoteMac] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([RemoteMac].self, from: data)) ?? []
    }

    private func write(_ list: [RemoteMac]) throws {
        let fm = FileManager.default
        let dir = file.deletingLastPathComponent()
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(list)
        let tmp = dir.appending(path: ".remotes-\(UUID().uuidString).json")
        guard fm.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        _ = try fm.replaceItemAt(file, withItemAt: tmp)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}
