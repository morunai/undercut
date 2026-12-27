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
/// | `CCX_INSTALL_DIR` | scratch HOME for `ccx setup` in isolated mode (keeps its plist away from ~/Library) |
/// | `CCX_BIN_DIR` | where `ccx setup` links the `ccx` command (default: its own choice, ~/.local/bin first) |
/// | `CCX_TMUX_SOCKET` | passed through to the daemon when set (tests use a private tmux server) |
///
/// Isolation: any of `CCX_HOME`, `CCX_PORT`, `CCX_LAUNCHD_LABEL` or `CCX_LAUNCH_AGENTS_DIR` that differs from the
/// production install makes this an isolated (test / preview) instance. An isolated instance always has its own
/// label, plist, data folder and setup HOME: whatever is not given is derived under
/// `~/Library/Application Support/ccx/isolated/<label>/` (label `dev.ccx.daemon.isolated-<port>`). Settings that
/// still collide with production (the production label, port 47800, `~/.ccx`, the real HOME as setup HOME) make
/// `isolationProblem` non-nil, and the installer then refuses every launchctl call and every setup run.
struct DaemonConfig: Sendable, Equatable {
    var home: URL
    var port: Int
    var label: String
    var launchAgentsDir: URL
    var installDir: URL
    /// Explicit `--bin-dir` for `ccx setup` (nil = setup decides).
    var binDir: URL?
    var tmuxSocket: String?
    var userHome: URL
    /// Isolated instances only: HOME for the isolated daemon (`CCX_DAEMON_HOME`), so it never reads the account's
    /// Claude settings or project list (whose folders may sit in Desktop/Documents and raise privacy prompts).
    var daemonHome: URL?
    /// Daemon settings the app was started with (`persistedSettings` keys, non-empty), forwarded to setup and the
    /// isolated LaunchAgent.
    var settings: [String: String] = [:]

    /// Non-secret daemon settings `ccxd setup` writes into the LaunchAgent and keeps across upgrades (the daemon's
    /// PERSISTED_SETTINGS, apps/daemon/src/install/setup.ts): notably its network exposure.
    static let persistedSettings = ["CCX_TAILSCALE", "CCX_TAILSCALE_LOGINS", "CCX_TAILSCALE_BIN", "CCX_TMUX_SOCKET",
                                    "CCX_WORKTREE_ROOT", "CCX_CLAUDE_BIN", "CCX_CODEX_BIN",
                                    "CCX_CLAUDE_PROJECTS_DIR"]

    static let defaultPort = 47800
    static let defaultLabel = "dev.ccx.daemon"

    static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment,
                                userHome: URL = FileManager.default.homeDirectoryForCurrentUser) -> DaemonConfig {
        func value(_ key: String) -> String? { env[key].flatMap { $0.isEmpty ? nil : $0 } }
        func dir(_ key: String) -> URL? { value(key).map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) } }
        let port = env["CCX_PORT"].flatMap(Int.init).flatMap { (1...65535).contains($0) ? $0 : nil } ?? defaultPort
        let home = dir("CCX_HOME")
        let label = value("CCX_LAUNCHD_LABEL")
        let agents = dir("CCX_LAUNCH_AGENTS_DIR")
        let production = DaemonConfig(
            home: productionHome(userHome), port: defaultPort, label: defaultLabel,
            launchAgentsDir: productionAgentsDir(userHome),
            installDir: dir("CCX_INSTALL_DIR") ?? userHome.appending(path: "Library/Application Support/ccx"),
            binDir: dir("CCX_BIN_DIR"), tmuxSocket: value("CCX_TMUX_SOCKET"), userHome: userHome,
            settings: Dictionary(uniqueKeysWithValues: persistedSettings.compactMap { k in value(k).map { (k, $0) } }))
        let isolated = port != defaultPort || (label.map { $0 != defaultLabel } ?? false)
            || (home.map { !same($0, production.home) } ?? false) || (agents.map { !same($0, production.launchAgentsDir) } ?? false)
        guard isolated else { return production }
        // Isolated: everything not given gets its own place, never production's.
        let ownLabel = label ?? "dev.ccx.daemon.isolated-\(port)"
        let state = userHome.appending(path: "Library/Application Support/ccx/isolated/\(ownLabel)")
        var c = production
        c.port = port
        c.label = ownLabel
        c.home = home ?? state.appending(path: "home")
        c.launchAgentsDir = agents ?? state.appending(path: "LaunchAgents")
        c.installDir = dir("CCX_INSTALL_DIR") ?? state.appending(path: "install")
        c.daemonHome = dir("CCX_DAEMON_HOME")
        return c
    }

    static func productionHome(_ userHome: URL) -> URL { userHome.appending(path: ".ccx") }
    static func productionAgentsDir(_ userHome: URL) -> URL { userHome.appending(path: "Library/LaunchAgents") }
    static func productionPlist(_ userHome: URL) -> URL { productionAgentsDir(userHome).appending(path: "\(defaultLabel).plist") }

    static func same(_ a: URL, _ b: URL) -> Bool {
        a.standardizedFileURL.resolvingSymlinksInPath().path == b.standardizedFileURL.resolvingSymlinksInPath().path
    }

    /// Settings for a new or upgraded daemon: the app's own, plus those of the daemon it replaces (`inherited`, read
    /// from that process on Switch Over), so the replacement is never more exposed than what ran before.
    /// The running daemon's values win, except that `CCX_TAILSCALE=off` from either side stays off.
    func daemonSettings(inherited: [String: String] = [:]) -> [String: String] {
        var out = settings
        for (k, v) in inherited where Self.persistedSettings.contains(k) && !v.isEmpty { out[k] = v }
        if settings["CCX_TAILSCALE"] == "off" { out["CCX_TAILSCALE"] = "off" }
        return out
    }

    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }
    var tokenURL: URL { home.appending(path: "token") }
    var logsDir: URL { home.appending(path: "logs") }
    var plistURL: URL { launchAgentsDir.appending(path: "\(label).plist") }
    /// Where `ccx setup` copies the daemon binary (`$CCX_HOME/bin/ccx`); the LaunchAgent runs it.
    var installedExecutable: URL { home.appending(path: "bin/ccx") }
    /// Uses a non-default home / port / label / LaunchAgents folder: a test or preview instance.
    var isIsolated: Bool {
        label != Self.defaultLabel || port != Self.defaultPort || !Self.same(home, Self.productionHome(userHome))
            || !Self.same(launchAgentsDir, Self.productionAgentsDir(userHome))
    }

    /// Why this isolated instance would touch the production install (nil: it is safely isolated, or it is the
    /// production config). Nothing reaches launchd or `ccxd setup` while this is set.
    var isolationProblem: String? {
        guard isIsolated else { return nil }
        let why: String?
        if label == Self.defaultLabel {
            why = "it uses the launchd label \(Self.defaultLabel)"
        } else if port == Self.defaultPort {
            why = "it uses port \(Self.defaultPort)"
        } else if Self.same(home, Self.productionHome(userHome)) {
            why = "it uses the data folder \(Self.productionHome(userHome).path)"
        } else if Self.same(plistURL, Self.productionPlist(userHome)) {
            why = "its LaunchAgent is \(Self.productionPlist(userHome).path)"
        } else if Self.same(installDir, userHome) {
            why = "its setup folder (CCX_INSTALL_DIR) is the home folder"
        } else {
            why = nil
        }
        return why.map { "This test copy of \(Brand.name) is not isolated from the real one: \($0). Give it its own CCX_LAUNCHD_LABEL, CCX_PORT and CCX_HOME." }
    }

    /// The bearer token the daemon writes on first start (0600, owned by this user).
    func readToken() -> String? {
        guard let s = try? String(contentsOf: tokenURL, encoding: .utf8) else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
}
