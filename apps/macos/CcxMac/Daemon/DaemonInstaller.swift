import Foundation

/// Runs a process and collects its output (installer helper; never used for anything the user types).
struct ProcessRunner: Sendable {
    struct Result: Sendable {
        var status: Int32
        var stdout: String
        var stderr: String
        var ok: Bool { status == 0 }
    }

    func run(_ executable: String, _ args: [String], env: [String: String]? = nil, timeout: TimeInterval = 20) async -> Result {
        await withCheckedContinuation { (c: CheckedContinuation<Result, Never>) in
            let once = Once(c)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: executable)
            p.arguments = args
            if let env { p.environment = env }
            let out = Pipe(), err = Pipe()
            p.standardOutput = out
            p.standardError = err
            p.standardInput = FileHandle.nullDevice
            p.terminationHandler = { proc in
                let o = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
                let e = String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
                once.resume(Result(status: proc.terminationStatus, stdout: o, stderr: e))
            }
            do {
                try p.run()
            } catch {
                once.resume(Result(status: -1, stdout: "", stderr: error.localizedDescription))
                return
            }
            let proc = UncheckedBox(p)
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if proc.value.isRunning { proc.value.terminate() }
            }
        }
    }

    /// Resumes a continuation exactly once.
    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Result, Never>?
        init(_ c: CheckedContinuation<Result, Never>) { continuation = c }
        func resume(_ r: Result) {
            lock.lock()
            let c = continuation
            continuation = nil
            lock.unlock()
            c?.resume(returning: r)
        }
    }

    private struct UncheckedBox<T>: @unchecked Sendable {
        let value: T
        init(_ v: T) { value = v }
    }
}

/// Tools the daemon needs on the machine.
struct Prerequisites: Equatable, Sendable {
    var tmux: String?
    var git: String?
    var claude: String?
    var bun: String?
    /// The user's login-shell PATH (launchd starts agents with a minimal PATH).
    var path: [String]

    var missing: [String] {
        var m: [String] = []
        if tmux == nil { m.append("tmux") }
        if git == nil { m.append("git") }
        if claude == nil { m.append("claude") }
        return m
    }
}

/// Semantic-ish version compare ("0.2.10" > "0.2.9"; non-numeric parts compare as 0).
enum DaemonVersion {
    static func compare(_ a: String, _ b: String) -> ComparisonResult {
        func parts(_ s: String) -> [Int] {
            s.split(whereSeparator: { $0 == "." || $0 == "-" || $0 == "+" }).prefix(3).map { Int($0) ?? 0 }
        }
        let pa = parts(a), pb = parts(b)
        for i in 0..<max(pa.count, pb.count) {
            let x = i < pa.count ? pa[i] : 0, y = i < pb.count ? pb[i] : 0
            if x != y { return x < y ? .orderedAscending : .orderedDescending }
        }
        return .orderedSame
    }

    static func isOlder(_ running: String, than bundled: String) -> Bool {
        compare(running, bundled) == .orderedAscending
    }
}

/// The launchd user agent that keeps the daemon running (SPEC §4.6: KeepAlive, restarts on crash, never kills tmux).
enum LaunchAgentPlist {
    static func render(config: DaemonConfig, executable: URL, path: [String]) -> [String: Any] {
        var env: [String: String] = [
            "HOME": config.userHome.path,
            "CCX_HOME": config.home.path,
            "PATH": path.joined(separator: ":"),
        ]
        if config.port != DaemonConfig.defaultPort { env["CCX_PORT"] = String(config.port) }
        if let socket = config.tmuxSocket { env["CCX_TMUX_SOCKET"] = socket }
        // Developer/test overrides the app itself was started with.
        let own = ProcessInfo.processInfo.environment
        for key in ["CCX_TAILSCALE", "CCX_WORKTREE_ROOT", "CCX_CLAUDE_BIN", "CCX_CLAUDE_PROJECTS_DIR"] {
            if let v = own[key], !v.isEmpty { env[key] = v }
        }
        return [
            "Label": config.label,
            "ProgramArguments": [executable.path, "daemon"],
            "WorkingDirectory": config.home.path,
            "RunAtLoad": true,
            "KeepAlive": true,
            "ThrottleInterval": 10,
            // Restarting the daemon must not kill the tmux server or the claude processes it hosts.
            "AbandonProcessGroup": true,
            "ProcessType": "Interactive",
            "StandardOutPath": config.logsDir.appending(path: "daemon.out.log").path,
            "StandardErrorPath": config.logsDir.appending(path: "daemon.err.log").path,
            "EnvironmentVariables": env,
        ]
    }

    static func data(config: DaemonConfig, executable: URL, path: [String]) throws -> Data {
        try PropertyListSerialization.data(fromPropertyList: render(config: config, executable: executable, path: path),
                                           format: .xml, options: 0)
    }

    /// `ProgramArguments[0]` of an installed plist.
    static func program(at url: URL) -> String? {
        guard let data = try? Data(contentsOf: url),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let args = plist["ProgramArguments"] as? [String] else { return nil }
        return args.first
    }
}

/// The daemon binary the app ships (`Contents/Resources/daemon/ccxd`, built by scripts/build-daemon-binary.sh and
/// copied in by apps/macos/scripts/bundle-daemon.sh) and its `ccxd version --json`.
struct BundledDaemon: Equatable, Sendable {
    var executable: URL
    var version: String
    var build: String

    struct VersionInfo: Decodable { var version: String; var build: String? }

    static func locate(env: [String: String] = ProcessInfo.processInfo.environment, bundle: Bundle = .main) -> BundledDaemon? {
        let exe: URL
        if let override = env["CCX_BUNDLED_DAEMON"], !override.isEmpty {
            exe = URL(fileURLWithPath: override)
        } else if let res = bundle.resourceURL {
            exe = res.appending(path: "daemon/ccxd")
        } else {
            return nil
        }
        return read(exe)
    }

    /// Reads the version stamp written next to the binary at bundle time (`ccxd.version.json`), else asks the binary.
    static func read(_ exe: URL) -> BundledDaemon? {
        guard FileManager.default.isExecutableFile(atPath: exe.path) else { return nil }
        let stamp = exe.deletingLastPathComponent().appending(path: "ccxd.version.json")
        var data = try? Data(contentsOf: stamp)
        if data == nil {
            let p = Process()
            p.executableURL = exe
            p.arguments = ["version", "--json"]
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            if (try? p.run()) != nil {
                p.waitUntilExit()
                data = out.fileHandleForReading.readDataToEndOfFile()
            }
        }
        guard let data, let v = try? JSONDecoder().decode(VersionInfo.self, from: data) else {
            return BundledDaemon(executable: exe, version: "0.0.0", build: "unknown")
        }
        return BundledDaemon(executable: exe, version: v.version, build: v.build ?? "dev")
    }

    /// A running daemon is this one (the upgrade rule in docs/api-changes-2026-12.md §5).
    func matches(_ health: HealthInfo) -> Bool {
        health.version == version && (health.build ?? "dev") == build
    }
}

/// `ccxd setup --json` (docs/api-changes-2026-12.md §5). Decoded leniently: only what the app shows.
struct SetupReport: Decodable, Equatable, Sendable {
    struct Step: Decodable, Equatable, Sendable { var path: String?; var status: String; var action: String? }
    struct Cli: Decodable, Equatable, Sendable { var path: String?; var status: String; var onPath: Bool? }
    struct Daemon: Decodable, Equatable, Sendable {
        var url: String
        var healthy: Bool
        var version: String?
        var build: String?
        var pid: Int?
    }

    var ok: Bool
    var version: String?
    var build: String?
    var executable: Step?
    var cli: Cli?
    var launchAgent: Step?
    var daemon: Daemon?
    var notes: [String]

    enum CodingKeys: String, CodingKey { case ok, version, build, executable, cli, launchAgent, daemon, notes }

    init(ok: Bool, daemon: Daemon? = nil, launchAgent: Step? = nil, notes: [String] = []) {
        self.ok = ok
        self.daemon = daemon
        self.launchAgent = launchAgent
        self.notes = notes
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
        version = try? c.decode(String.self, forKey: .version)
        build = try? c.decode(String.self, forKey: .build)
        executable = try? c.decode(Step.self, forKey: .executable)
        cli = try? c.decode(Cli.self, forKey: .cli)
        launchAgent = try? c.decode(Step.self, forKey: .launchAgent)
        daemon = try? c.decode(Daemon.self, forKey: .daemon)
        notes = (try? c.decode([String].self, forKey: .notes)) ?? []
    }

    /// Setup left the port to a daemon that launchd did not start (`ccx daemon` in a terminal, a dev daemon): it is
    /// healthy and usable, but it is not the app's managed copy.
    var foreignDaemon: Daemon? {
        guard !ok, let d = daemon, d.healthy, launchAgent?.action == "none",
              notes.contains(where: { $0.contains("not started by launchd") }) else { return nil }
        return d
    }

    var problem: String {
        notes.first ?? (daemon?.healthy == false ? "The background service did not start." : "Setup failed.")
    }
}

enum InstallError: LocalizedError {
    case noBundledDaemon
    case setupFailed(String)
    case launchctl(String)

    var errorDescription: String? {
        switch self {
        case .noBundledDaemon: "This copy of ccx has no background service inside it. Download ccx again."
        case .setupFailed(let why): why
        case .launchctl(let why): "macOS refused to start the background service: \(why)"
        }
    }
}

/// Installs, upgrades, restarts and removes the daemon by running the bundled `ccxd setup` — what a user would do
/// with `ccx setup` in a terminal, done by the app so nobody has to.
///
/// Isolated configs (tests, screenshot runs: a non-default port or launchd label) must never touch the user's real
/// `dev.ccx.daemon` agent, whose label `ccx setup` hard-codes. There setup runs with `--no-start` and a scratch HOME
/// (files only), and the app loads its own agent under the isolated label.
struct DaemonInstaller: Sendable {
    var config: DaemonConfig
    var bundled: BundledDaemon?
    var runner = ProcessRunner()

    private var uid: uid_t { getuid() }
    private var domain: String { "gui/\(uid)" }
    private var service: String { "\(domain)/\(config.label)" }

    var isPlistInstalled: Bool {
        FileManager.default.fileExists(atPath: (config.isIsolated ? config.plistURL : config.userHome
            .appending(path: "Library/LaunchAgents/\(DaemonConfig.defaultLabel).plist")).path)
    }

    func isLoaded() async -> Bool {
        await runner.run("/bin/launchctl", ["print", service], timeout: 5).ok
    }

    /// The user's login-shell PATH and where tmux / git / claude / bun live.
    func prerequisites() async -> Prerequisites {
        let shell = ProcessInfo.processInfo.environment["SHELL"].flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
        let script = #"echo "__CCX_PATH__$PATH"; for t in tmux git claude bun; do echo "__CCX_TOOL__$t=$(command -v "$t" 2>/dev/null)"; done"#
        let r = await runner.run(shell, ["-ilc", script], timeout: 8)
        let lines = r.stdout.split(separator: "\n").map(String.init)
        let base = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        let path = lines.first { $0.hasPrefix("__CCX_PATH__") }
            .map { $0.dropFirst("__CCX_PATH__".count).split(separator: ":").map(String.init) } ?? []
        var reported: [String: String] = [:]
        for line in lines where line.hasPrefix("__CCX_TOOL__") {
            let kv = line.dropFirst("__CCX_TOOL__".count).split(separator: "=", maxSplits: 1).map(String.init)
            if kv.count == 2, kv[1].hasPrefix("/") { reported[kv[0]] = kv[1] }
        }
        func tool(_ i: Int, _ name: String) -> String? {
            if let p = reported[name] { return p }
            for dir in path + base + [config.userHome.appending(path: ".local/bin").path,
                                      config.userHome.appending(path: ".bun/bin").path] {
                let p = (dir as NSString).appendingPathComponent(name)
                if FileManager.default.isExecutableFile(atPath: p) { return p }
            }
            return nil
        }
        let found = Prerequisites(tmux: tool(0, "tmux"), git: tool(1, "git"), claude: tool(2, "claude"),
                                  bun: tool(3, "bun"), path: [])
        var dirs: [String] = []
        for p in [found.claude, found.tmux, found.git, found.bun].compactMap({ $0 }) {
            dirs.append((p as NSString).deletingLastPathComponent)
        }
        var seen = Set<String>()
        let merged = (dirs + path + base).filter { !$0.isEmpty && seen.insert($0).inserted }
        var result = found
        result.path = merged
        return result
    }

    // MARK: Setup

    /// Environment for `ccxd setup`: the login-shell PATH (so the LaunchAgent finds claude/tmux/git), the data dir, port.
    func setupEnvironment(prerequisites: Prerequisites) -> [String: String] {
        var env: [String: String] = [
            "HOME": config.isIsolated ? config.installDir.path : config.userHome.path,
            "PATH": prerequisites.path.joined(separator: ":"),
            "CCX_HOME": config.home.path,
            "USER": NSUserName(),
        ]
        if config.port != DaemonConfig.defaultPort { env["CCX_PORT"] = String(config.port) }
        if let s = config.tmuxSocket { env["CCX_TMUX_SOCKET"] = s }
        return env
    }

    func setupArguments() -> [String] {
        var args = ["setup", "--json"]
        if config.isIsolated { args.append("--no-start") }
        if let bin = config.binDir { args += ["--bin-dir", bin.path] }
        return args
    }

    /// Runs `ccxd setup --json` and returns its report. Throws only when setup could not run at all.
    func setup(prerequisites: Prerequisites) async throws -> SetupReport {
        guard let bundled else { throw InstallError.noBundledDaemon }
        if config.isIsolated {
            try FileManager.default.createDirectory(at: config.installDir, withIntermediateDirectories: true)
        }
        if let bin = config.binDir { try? FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true) }
        let r = await runner.run(bundled.executable.path, setupArguments(), env: setupEnvironment(prerequisites: prerequisites),
                                 timeout: 60)
        guard let report = Self.parseReport(r.stdout) else {
            throw InstallError.setupFailed(
                "The background service could not be set up: \((r.stderr.isEmpty ? r.stdout : r.stderr).trimmingCharacters(in: .whitespacesAndNewlines))")
        }
        guard config.isIsolated, report.ok else { return report }
        // Same rule as setup's own launchd step: a daemon that our agent did not start already holds the port.
        if !(await isLoaded()), let running = await probeHealth() {
            return SetupReport(
                ok: false,
                daemon: .init(url: config.baseURL.absoluteString, healthy: true, version: running.version, build: running.build,
                              pid: running.pid),
                launchAgent: .init(path: config.plistURL.path, status: "unchanged", action: "none"),
                notes: ["a daemon not started by launchd is serving \(config.baseURL.absoluteString) (pid \(running.pid ?? 0))"])
        }
        try await loadIsolatedAgent(prerequisites: prerequisites)
        return report
    }

    /// The last JSON object line of setup's stdout.
    static func parseReport(_ stdout: String) -> SetupReport? {
        for line in stdout.split(separator: "\n").reversed() where line.hasPrefix("{") {
            if let r = try? JSONDecoder().decode(SetupReport.self, from: Data(line.utf8)) { return r }
        }
        return nil
    }

    /// Isolated mode: our own agent (distinct label, plist outside ~/Library) running `$CCX_HOME/bin/ccx daemon`.
    private func loadIsolatedAgent(prerequisites: Prerequisites) async throws {
        try FileManager.default.createDirectory(at: config.launchAgentsDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: config.logsDir, withIntermediateDirectories: true)
        let plist = try LaunchAgentPlist.data(config: config, executable: config.installedExecutable, path: prerequisites.path)
        try plist.write(to: config.plistURL, options: .atomic)
        _ = await runner.run("/bin/launchctl", ["bootout", service], timeout: 15)
        var boot = await runner.run("/bin/launchctl", ["bootstrap", domain, config.plistURL.path], timeout: 15)
        if !boot.ok {
            try? await Task.sleep(for: .seconds(1))
            boot = await runner.run("/bin/launchctl", ["bootstrap", domain, config.plistURL.path], timeout: 15)
        }
        if !boot.ok, !(await isLoaded()) {
            throw InstallError.launchctl(boot.stderr.trimmingCharacters(in: .whitespacesAndNewlines))
        }
    }

    private func probeHealth() async -> HealthInfo? {
        var req = URLRequest(url: config.baseURL.appending(path: "v1/health"), timeoutInterval: 3)
        if let token = config.readToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(HealthInfo.self, from: data)
    }

    /// Start an installed agent that is not running.
    func start() async {
        if await isLoaded() {
            _ = await runner.run("/bin/launchctl", ["kickstart", service], timeout: 10)
        } else if isPlistInstalled {
            let plist = config.isIsolated ? config.plistURL
                : config.userHome.appending(path: "Library/LaunchAgents/\(DaemonConfig.defaultLabel).plist")
            _ = await runner.run("/bin/launchctl", ["bootstrap", domain, plist.path], timeout: 15)
        }
    }

    /// Restart the daemon (Settings → Restart). tmux and claude keep running.
    func restart() async {
        _ = await runner.run("/bin/launchctl", ["kickstart", "-k", service], timeout: 15)
    }

    /// "Switch over": stop a daemon that launchd did not start, so the app's managed copy can take the port. Only
    /// the daemon process is signalled; tmux and the claude sessions in it keep running. `pid` must come from
    /// `ForeignDaemonCheck.verify` right before this call.
    func stopForeignDaemon(pid: Int32) async -> Bool {
        guard pid > 1, pid != getpid(), kill(pid, SIGTERM) == 0 else { return false }
        for _ in 0..<40 {
            if kill(pid, 0) != 0 { return true }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return kill(pid, 0) != 0
    }

    // MARK: Uninstall

    /// How `uninstall` removes the service for this config. The production label `dev.ccx.daemon` is only ever
    /// touched by a non-isolated app: an isolated (test / preview) instance passes its own label to a setup that
    /// understands `--label`, and otherwise never runs `setup --uninstall` at all (older setups hard-code the
    /// production label and would boot out the user's real agent).
    enum UninstallPlan: Equatable {
        /// `ccxd <args>`.
        case setup([String])
        /// Isolated instance, setup without `--label`: the app removes its own agent and files itself.
        case filesOnly
    }

    func uninstallPlan(setupSupportsLabel: Bool) -> UninstallPlan {
        var args = ["setup", "--uninstall", "--json"]
        if let bin = config.binDir { args += ["--bin-dir", bin.path] }
        guard config.isIsolated else { return .setup(args) }
        guard setupSupportsLabel, config.label != DaemonConfig.defaultLabel else { return .filesOnly }
        return .setup(args + ["--label", config.label])
    }

    /// Last line of defence: arguments that would make setup touch the production agent from an isolated instance.
    static func isSafe(_ plan: UninstallPlan, for config: DaemonConfig) -> Bool {
        guard case .setup(let args) = plan, config.isIsolated else { return true }
        guard let i = args.firstIndex(of: "--label"), i + 1 < args.count else { return false }
        return args[i + 1] == config.label && config.label != DaemonConfig.defaultLabel
    }

    /// Whether this `ccxd setup` takes `--label` (its `--help` lists the flag).
    func setupSupportsLabel(_ exe: URL) async -> Bool {
        let r = await runner.run(exe.path, ["setup", "--help"], env: ["HOME": config.installDir.path, "PATH": "/usr/bin:/bin"],
                                 timeout: 10)
        return (r.stdout + r.stderr).contains("--label")
    }

    /// `ccxd setup --uninstall`: removes the agent, the binary copy, the `ccx` link and hook scripts. Keeps
    /// `$CCX_HOME` data unless `removeData` (then only ccx's own files there, see `CcxDataDirectory`); never touches
    /// tmux or running claude sessions.
    func uninstall(removeData: Bool, prerequisites: Prerequisites) async throws {
        // Refuse an unsafe data folder before anything is uninstalled.
        if removeData { _ = try CcxDataDirectory.plan(config.home, userHome: config.userHome) }
        if config.isIsolated {
            _ = await runner.run("/bin/launchctl", ["bootout", service], timeout: 15)
            try? FileManager.default.removeItem(at: config.plistURL)
        }
        let exe = bundled?.executable ?? config.installedExecutable
        let plan = uninstallPlan(setupSupportsLabel: config.isIsolated ? await setupSupportsLabel(exe) : false)
        switch plan {
        case .setup(let args):
            guard Self.isSafe(plan, for: config) else {
                throw InstallError.setupFailed("Refusing to run setup --uninstall for \(config.label): it would remove \(DaemonConfig.defaultLabel).")
            }
            let r = await runner.run(exe.path, args, env: setupEnvironment(prerequisites: prerequisites), timeout: 60)
            if !r.ok, !config.isIsolated {
                throw InstallError.setupFailed(r.stdout.isEmpty ? r.stderr : r.stdout)
            }
        case .filesOnly:
            removeIsolatedFiles()
        }
        if removeData { _ = try CcxDataDirectory.remove(config.home, userHome: config.userHome) }
    }

    /// Isolated uninstall without setup: the binary copy, a `ccx` link pointing at it, and the plist setup wrote
    /// under the scratch HOME (never loaded: isolated setup runs with `--no-start`). No launchctl call.
    func removeIsolatedFiles() {
        guard config.isIsolated else { return }
        let fm = FileManager.default
        let exe = config.installedExecutable
        if let bin = config.binDir {
            let link = bin.appending(path: "ccx")
            if let dest = try? fm.destinationOfSymbolicLink(atPath: link.path),
               (dest.hasPrefix("/") ? URL(fileURLWithPath: dest) : bin.appending(path: dest)).standardizedFileURL.path
                == exe.standardizedFileURL.path {
                try? fm.removeItem(at: link)
            }
        }
        try? fm.removeItem(at: exe)
        try? fm.removeItem(at: config.installDir.appending(path: "Library/LaunchAgents/\(DaemonConfig.defaultLabel).plist"))
    }
}

/// "Also delete ccx's data": removes only what ccx writes into `$CCX_HOME`, and the folder itself only when that
/// leaves it empty. A `CCX_HOME` that is not verifiably ccx's (no token / database), a symlink, or a folder like
/// `~`, `~/Documents` or `/tmp` is refused outright.
enum CcxDataDirectory {
    enum Refusal: LocalizedError, Equatable {
        case unsafeLocation(String)
        case notCcxData(String)

        var errorDescription: String? {
            switch self {
            case .unsafeLocation(let p): "ccx will not delete \(p): it is not a folder of its own."
            case .notCcxData(let p): "\(p) does not look like ccx's data folder (no token or ccx.db), so nothing was deleted."
            }
        }
    }

    /// Top-level names ccx creates in `$CCX_HOME` (daemon config, setup, hooks, audit log).
    static let ownedNames: Set<String> = [
        "ccx.db", "token", "logs", "exports", "audit.jsonl", "launch-settings.json", "mcp.json", "bin", "hooks",
        "shim", "shell",
    ]

    static func isOwned(_ name: String) -> Bool {
        ownedNames.contains(name) || name.hasPrefix("ccx.db-") || name.hasPrefix("token.") || name.hasPrefix("audit.")
    }

    /// The entries `remove` would delete (throws when the folder must not be touched).
    static func plan(_ home: URL, userHome: URL) throws -> [URL] {
        let fm = FileManager.default
        let path = home.standardizedFileURL.path
        if (try? fm.destinationOfSymbolicLink(atPath: path)) != nil { throw Refusal.unsafeLocation(path) }
        let resolved = home.standardizedFileURL.resolvingSymlinksInPath().path
        let user = userHome.standardizedFileURL.resolvingSymlinksInPath().path
        for candidate in [path, resolved] where isUnsafe(candidate, userHome: user) {
            throw Refusal.unsafeLocation(path)
        }
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: path, isDirectory: &isDir) else { return [] }
        guard isDir.boolValue else { throw Refusal.unsafeLocation(path) }
        let names = try fm.contentsOfDirectory(atPath: path)
        let marker = ["token", "ccx.db"].contains { name in
            var d: ObjCBool = false
            return fm.fileExists(atPath: (path as NSString).appendingPathComponent(name), isDirectory: &d) && !d.boolValue
        }
        guard marker else { throw Refusal.notCcxData(path) }
        return names.filter(isOwned).sorted().map { home.appending(path: $0) }
    }

    /// Deletes ccx's entries; returns true when the folder itself was removed (nothing else was in it).
    @discardableResult
    static func remove(_ home: URL, userHome: URL) throws -> Bool {
        let fm = FileManager.default
        for url in try plan(home, userHome: userHome) { try fm.removeItem(at: url) }
        guard let rest = try? fm.contentsOfDirectory(atPath: home.path) else { return false }
        if rest.allSatisfy({ $0 == ".DS_Store" }) {
            try fm.removeItem(at: home)
            return true
        }
        return false
    }

    /// `/`, top-level system folders, the user's home or anything above it, and the usual personal folders.
    static func isUnsafe(_ path: String, userHome: String) -> Bool {
        let p = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        if p.isEmpty || p == "/" { return true }
        if userHome == p || userHome.hasPrefix(p + "/") { return true }
        let comps = p.split(separator: "/")
        if comps.count < 2 { return true }
        let system: Set<String> = ["/tmp", "/private/tmp", "/var", "/private/var", "/private/var/tmp", "/var/tmp", "/Users",
                                   "/Applications", "/System", "/Library", "/Volumes", "/usr", "/opt", "/etc", "/private/etc"]
        if system.contains(p) { return true }
        let personal = ["Desktop", "Documents", "Downloads", "Library", "Library/Application Support", "Movies", "Music",
                        "Pictures", "Public", "Developer", "Projects", "src", "code", ".config", ".local", ".claude", ".codex"]
        return personal.contains { p == (userHome as NSString).appendingPathComponent($0) }
    }
}

/// A running process as the kernel sees it (start time, executable).
struct ProcessIdentity: Equatable, Sendable {
    var pid: Int32
    /// Start time, Unix seconds.
    var startedAt: TimeInterval
    var executable: String?

    static func of(_ pid: Int32) -> ProcessIdentity? {
        guard pid > 0 else { return nil }
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0, info.kp_proc.p_pid == pid else { return nil }
        let tv = info.kp_proc.p_starttime
        var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let n = proc_pidpath(pid, &buf, UInt32(buf.count))
        let path = n > 0 ? String(cString: buf) : nil
        return ProcessIdentity(pid: pid, startedAt: TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000,
                               executable: path)
    }
}

/// "Switch Over" safety: the pid shown in the notice is signalled only if, right now, the daemon answering on the
/// port still reports that pid and the kernel's process with that pid is the same daemon (start time and executable
/// match what the daemon reports). Anything else (the daemon exited and the pid was reused, another daemon took the
/// port, a bogus pid) aborts.
enum ForeignDaemonCheck {
    struct Refusal: Error, Equatable { var message: String }

    static func verify(expectedPid: Int, health: HealthInfo?, process: (Int32) -> ProcessIdentity?) -> Result<Int32, Refusal> {
        guard let pid = Int32(exactly: expectedPid), pid > 1 else {
            return .failure(Refusal(message: "The other ccx daemon reported an invalid pid (\(expectedPid))."))
        }
        guard let health else { return .failure(Refusal(message: "The other ccx daemon no longer answers; nothing was stopped.")) }
        guard health.pid == expectedPid else {
            return .failure(Refusal(message: "Another daemon now answers (pid \(health.pid.map(String.init) ?? "unknown")); nothing was stopped. Try again."))
        }
        guard let proc = process(pid) else { return .failure(Refusal(message: "Process \(pid) is gone; nothing was stopped.")) }
        if let started = health.startedAt {
            // Daemon clock (ms) vs kernel start time: the daemon stamps `startedAt` a moment after exec.
            let delta = Double(started) / 1000 - proc.startedAt
            guard delta >= -2, delta <= 120 else {
                return .failure(Refusal(message: "Process \(pid) is not the daemon that answered (it started at another time); nothing was stopped."))
            }
        }
        if let exe = health.executable, let actual = proc.executable,
           URL(fileURLWithPath: exe).resolvingSymlinksInPath().path != URL(fileURLWithPath: actual).resolvingSymlinksInPath().path {
            return .failure(Refusal(message: "Process \(pid) runs \(actual), not the daemon \(exe); nothing was stopped."))
        }
        if health.startedAt == nil && health.executable == nil {
            // Old daemon without identity fields: at least require a daemon-looking executable.
            let name = proc.executable.map { ($0 as NSString).lastPathComponent } ?? ""
            guard ["ccx", "ccxd", "bun"].contains(name) else {
                return .failure(Refusal(message: "Process \(pid) (\(name.isEmpty ? "unknown" : name)) does not look like a ccx daemon; nothing was stopped."))
            }
        }
        return .success(pid)
    }
}
