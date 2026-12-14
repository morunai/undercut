import Foundation

/// Where the app finds (and installs) the daemon. Everything is derived from the environment so tests and the
/// screenshot runs use a temp home, a separate port and a separate launchd label, never the user's real daemon.
///
/// | Env | Default |
/// |---|---|
/// | `CCX_HOME` | `~/.ccx` (token, database, logs) |
/// | `CCX_PORT` | 47800 |
/// | `CCX_LAUNCHD_LABEL` | `dev.ccx.daemon` |
/// | `CCX_LAUNCH_AGENTS_DIR` | `~/Library/LaunchAgents` |
/// | `CCX_INSTALL_DIR` | `~/Library/Application Support/ccx` (installed daemon copy) |
/// | `CCX_BIN_DIR` | `~/.local/bin` (the `ccx` command symlink) |
/// | `CCX_TMUX_SOCKET` | passed through to the daemon when set (tests use a private tmux server) |
struct DaemonConfig: Sendable, Equatable {
    var home: URL
    var port: Int
    var label: String
    var launchAgentsDir: URL
    var installDir: URL
    var binDir: URL
    var tmuxSocket: String?
    var userHome: URL

    static let defaultPort = 47800
    static let defaultLabel = "dev.ccx.daemon"

    static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment,
                                userHome: URL = FileManager.default.homeDirectoryForCurrentUser) -> DaemonConfig {
        func dir(_ key: String, _ fallback: URL) -> URL {
            if let v = env[key], !v.isEmpty { return URL(fileURLWithPath: (v as NSString).expandingTildeInPath) }
            return fallback
        }
        let port = env["CCX_PORT"].flatMap(Int.init).flatMap { (1...65535).contains($0) ? $0 : nil } ?? defaultPort
        return DaemonConfig(
            home: dir("CCX_HOME", userHome.appending(path: ".ccx")),
            port: port,
            label: env["CCX_LAUNCHD_LABEL"].flatMap { $0.isEmpty ? nil : $0 } ?? defaultLabel,
            launchAgentsDir: dir("CCX_LAUNCH_AGENTS_DIR", userHome.appending(path: "Library/LaunchAgents")),
            installDir: dir("CCX_INSTALL_DIR", userHome.appending(path: "Library/Application Support/ccx")),
            binDir: dir("CCX_BIN_DIR", userHome.appending(path: ".local/bin")),
            tmuxSocket: env["CCX_TMUX_SOCKET"].flatMap { $0.isEmpty ? nil : $0 },
            userHome: userHome
        )
    }

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }
    var tokenURL: URL { home.appending(path: "token") }
    var logsDir: URL { home.appending(path: "logs") }
    var plistURL: URL { launchAgentsDir.appending(path: "\(label).plist") }
    /// Installed copy of the bundled daemon folder (bin/ccx, VERSION, …).
    var installedDaemonDir: URL { installDir.appending(path: "daemon") }
    var installedExecutable: URL { installedDaemonDir.appending(path: "bin/ccx") }
    var cliSymlink: URL { binDir.appending(path: "ccx") }
    /// Uses a non-default home / port / label: a test or preview instance.
    var isIsolated: Bool { label != Self.defaultLabel || port != Self.defaultPort }

    /// The bearer token the daemon writes on first start (0600, owned by this user).
    func readToken() -> String? {
        guard let s = try? String(contentsOf: tokenURL, encoding: .utf8) else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
}
