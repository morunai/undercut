import Foundation

/// Runs a process and collects its output (installer helper; never used for anything the user types).
struct ProcessRunner: Sendable {
    struct Result: Equatable, Sendable {
        var status: Int32
        var stdout: String
        var stderr: String
        var ok: Bool { status == 0 }
    }

    /// Ends at the latest a moment after `timeout`, whatever the program or one it left in the background does.
    func run(_ executable: String, _ args: [String], env: [String: String]? = nil, timeout: TimeInterval = 20) async -> Result {
        await withCheckedContinuation { (c: CheckedContinuation<Result, Never>) in
            let once = Once(c)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: executable)
            p.arguments = args
            if let env { p.environment = env }
            let out = Output(), err = Output()
            p.standardOutput = out.pipe
            p.standardError = err.pipe
            p.standardInput = FileHandle.nullDevice
            p.terminationHandler = { proc in
                // Something it left in the background may hold the pipes open for ever: then what came is the answer.
                let end = DispatchTime.now() + 0.5
                let texts = (out.text(until: end), err.text(until: end))
                once.resume(Result(status: proc.terminationStatus, stdout: texts.0, stderr: texts.1))
            }
            out.read()
            err.read()
            do {
                try p.run()
            } catch {
                once.resume(Result(status: -1, stdout: "", stderr: error.localizedDescription))
                return
            }
            let proc = UncheckedBox(p)
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                guard proc.value.isRunning else { return }
                proc.value.terminate()
                // An interactive shell ignores SIGTERM.
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) {
                    if proc.value.isRunning { kill(proc.value.processIdentifier, SIGKILL) }
                }
            }
        }
    }

    /// One output of the program, read while it runs: a full pipe would stop it.
    private final class Output: @unchecked Sendable {
        let pipe = Pipe()
        private let lock = NSLock()
        private let ended = DispatchSemaphore(value: 0)
        private var data = Data()

        func read() {
            pipe.fileHandleForReading.readabilityHandler = { [self] handle in
                let chunk = handle.availableData
                if chunk.isEmpty {
                    handle.readabilityHandler = nil
                    ended.signal()
                } else {
                    lock.withLock { data.append(chunk) }
                }
            }
        }

        func text(until deadline: DispatchTime) -> String {
            _ = ended.wait(timeout: deadline)
            pipe.fileHandleForReading.readabilityHandler = nil
            return String(decoding: lock.withLock { data }, as: UTF8.self)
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
struct LocalTools: Equatable, Sendable {
    var tmux: String?
    var git: String?
    var claude: String?
    var bun: String?
    /// The user's login-shell PATH (launchd starts agents with a minimal PATH).
    var path: [String]
    /// The shell profile sets a Claude backend (an API key, Bedrock or Vertex). Only that it does: never a value.
    var backendInShell = false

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
    /// `settings`: daemon settings (`DaemonConfig.daemonSettings`; default: the ones the app was started with).
    static func render(config: DaemonConfig, executable: URL, path: [String], settings: [String: String]? = nil) -> [String: Any] {
        var env: [String: String] = [
            "HOME": (config.isIsolated ? config.daemonHome : nil)?.path ?? config.userHome.path,
            "CCX_HOME": config.home.path,
            "PATH": path.joined(separator: ":"),
        ]
        if config.port != DaemonConfig.defaultPort { env["CCX_PORT"] = String(config.port) }
        if let socket = config.tmuxSocket { env["CCX_TMUX_SOCKET"] = socket }
        for (k, v) in settings ?? config.daemonSettings() where DaemonConfig.persistedSettings.contains(k) && !v.isEmpty {
            env[k] = v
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

    static func data(config: DaemonConfig, executable: URL, path: [String], settings: [String: String]? = nil) throws -> Data {
        try PropertyListSerialization.data(fromPropertyList: render(config: config, executable: executable, path: path,
                                                                    settings: settings),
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
    /// When it was built (epoch ms); nil for a build from before that was stamped.
    var builtAt: Int?

    struct VersionInfo: Decodable { var version: String; var build: String?; var builtAt: Int? }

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
        return BundledDaemon(executable: exe, version: v.version, build: v.build ?? "dev", builtAt: v.builtAt)
    }

    /// A running daemon is this one (the upgrade rule in docs/api-changes-2026-12.md §5).
    func matches(_ health: HealthInfo) -> Bool {
        health.version == version && (health.build ?? "dev") == build
    }

    /// A running daemon is newer than this one: a higher version, or the same version built later. Build ids have no
    /// order, so a build whose time is not known (an older daemon, one run from source) counts as older.
    func isOlder(than health: HealthInfo) -> Bool {
        switch DaemonVersion.compare(health.version, version) {
        case .orderedDescending: return true
        case .orderedAscending: return false
        case .orderedSame:
            guard let theirs = health.builtAt, let ours = builtAt else { return false }
            return theirs > ours
        }
    }
}

/// `ccxd setup --json` (docs/api-changes-2026-12.md §5). Decoded leniently: only what the app shows.
struct SetupReport: Decodable, Equatable, Sendable {
    struct Step: Decodable, Equatable, Sendable { var path: String?; var status: String; var action: String? }
    struct Cli: Decodable, Equatable, Sendable {
        var path: String?
        var status: String
        var onPath: Bool?

        /// For Settings: where the `ccx` command is, and whether Terminal finds it there. nil: there is none.
        var line: String? {
            guard let path else { return nil }
            return Format.shortPath(path) + (onPath == false ? " · its folder is not on your PATH" : "")
        }
    }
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
        case .noBundledDaemon: "This copy of \(Brand.name) has no background service inside it. Download \(Brand.name) again."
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
    /// launchctl itself (tests put a recording fake here).
    var launchctlTool = "/bin/launchctl"

    private var uid: uid_t { getuid() }
    private var domain: String { "gui/\(uid)" }
    private var service: String { "\(domain)/\(config.label)" }

    var isPlistInstalled: Bool {
        FileManager.default.fileExists(atPath: config.plistURL.path)
    }

    func isLoaded() async -> Bool {
        await launchctl(["print", service], timeout: 5).ok
    }

    /// Every launchctl call goes through here. An isolated instance may only address its own service and plist
    /// (`launchctlRefusal`); a refused call does not run and fails like launchctl would.
    func launchctl(_ args: [String], timeout: TimeInterval) async -> ProcessRunner.Result {
        if let why = Self.launchctlRefusal(args, config: config, uid: uid) {
            return ProcessRunner.Result(status: -2, stdout: "", stderr: why)
        }
        return await runner.run(launchctlTool, args, timeout: timeout)
    }

    /// Why `launchctl <args>` must not run for `config` (nil: allowed). The production config manages
    /// `dev.ccx.daemon` as before; an isolated one only its own label in the forms the installer uses, and nothing
    /// at all while `isolationProblem` is set.
    static func launchctlRefusal(_ args: [String], config: DaemonConfig, uid: uid_t = getuid()) -> String? {
        guard config.isIsolated else { return nil }
        if let problem = config.isolationProblem { return problem }
        let domain = "gui/\(uid)", own = "\(domain)/\(config.label)"
        let allowed: [[String]] = [
            ["print", own], ["kickstart", own], ["kickstart", "-k", own], ["bootout", own],
            ["bootstrap", domain, config.plistURL.path],
        ]
        guard allowed.contains(args) else {
            return "Refusing launchctl \(args.joined(separator: " ")): this isolated copy of \(Brand.name) only manages \(config.label)."
        }
        return nil
    }

    /// What makes Claude Code use an API key, Bedrock or Vertex in place of a sign-in.
    static let backendVariables = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]

    /// The shell to ask for the PATH, and the question in its language; for one that speaks neither, zsh.
    static func pathProbe(shell: String?) -> (shell: String, script: String) {
        let shell = shell.flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
        // `${X:+1}` is 1 for a variable that is set: its value is never written out.
        let backend = Self.backendVariables.map { "${\($0):+1}" }.joined()
        let posix = #"echo "__CCX_PATH__$PATH"; [ -n "\#(backend)" ] && echo __CCX_BACKEND__; for t in tmux git claude bun; do echo "__CCX_TOOL__$t=$(command -v "$t" 2>/dev/null)"; done"#
        switch (shell as NSString).lastPathComponent {
        case "fish":
            let set = Self.backendVariables.map { "set -q \($0)" }.joined(separator: "; or ")
            return (shell, "echo __CCX_PATH__(string join : $PATH); if \(set); echo __CCX_BACKEND__; end; for t in tmux git claude bun; echo __CCX_TOOL__$t=(command -v $t 2>/dev/null); end")
        case "zsh", "bash", "sh", "dash", "ksh": return (shell, posix)
        default: return ("/bin/zsh", posix)
        }
    }

    /// The user's login-shell PATH and where tmux / git / claude / bun live.
    func prerequisites() async -> LocalTools {
        let probe = Self.pathProbe(shell: ProcessInfo.processInfo.environment["SHELL"])
        let r = await runner.run(probe.shell, ["-ilc", probe.script], timeout: 8)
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
        let found = LocalTools(tmux: tool(0, "tmux"), git: tool(1, "git"), claude: tool(2, "claude"),
                                  bun: tool(3, "bun"), path: [])
        var dirs: [String] = []
        for p in [found.claude, found.tmux, found.git, found.bun].compactMap({ $0 }) {
            dirs.append((p as NSString).deletingLastPathComponent)
        }
        var seen = Set<String>()
        let merged = (dirs + path + base).filter { !$0.isEmpty && seen.insert($0).inserted }
        var result = found
        result.path = merged
        result.backendInShell = lines.contains("__CCX_BACKEND__")
        return result
    }

    // MARK: Setup

    /// Environment for `ccxd setup`: the login-shell PATH (so the LaunchAgent finds claude/tmux/git), the data dir,
    /// port, and the daemon settings setup persists into the LaunchAgent (network exposure included): the app's own
    /// and, on Switch Over, those of the daemon being replaced (`inherited`). A setting given to neither is left as
    /// the installed LaunchAgent has it (setup never drops one that is not passed).
    func setupEnvironment(prerequisites: LocalTools, inherited: [String: String] = [:]) -> [String: String] {
        var env: [String: String] = [
            "HOME": config.isIsolated ? config.installDir.path : config.userHome.path,
            "PATH": prerequisites.path.joined(separator: ":"),
            "CCX_HOME": config.home.path,
            "USER": NSUserName(),
        ]
        if config.port != DaemonConfig.defaultPort { env["CCX_PORT"] = String(config.port) }
        for (k, v) in config.daemonSettings(inherited: inherited) { env[k] = v }
        if let s = config.tmuxSocket { env["CCX_TMUX_SOCKET"] = s }
        return env
    }

    func setupArguments(flags: SetupFlags = .none) -> [String] {
        var args = ["setup", "--json"]
        if config.isIsolated { args.append("--no-start") }
        if let bin = config.binDir { args += ["--bin-dir", bin.path] }
        // Name this installation, so its plist and a later uninstall are this instance's, never dev.ccx.daemon.
        if config.isIsolated, flags.label { args += ["--label", config.label, "--plist", config.plistURL.path] }
        return args
    }

    /// What the bundled `ccxd setup` understands (older builds lack these flags; read from its `--help`).
    struct SetupFlags: Equatable, Sendable {
        var label = false
        var purge = false
        static let none = SetupFlags()
        static let all = SetupFlags(label: true, purge: true)
    }

    func setupFlags(_ exe: URL) async -> SetupFlags {
        let r = await runner.run(exe.path, ["setup", "--help"], env: ["HOME": config.installDir.path, "PATH": "/usr/bin:/bin"],
                                 timeout: 10)
        let help = r.stdout + r.stderr
        return SetupFlags(label: help.contains("--label") && help.contains("--plist"), purge: help.contains("--purge"))
    }

    /// Runs `ccxd setup --json` and returns its report. Throws only when setup could not run at all.
    func setup(prerequisites: LocalTools, inherited: [String: String] = [:]) async throws -> SetupReport {
        guard let bundled else { throw InstallError.noBundledDaemon }
        if let problem = config.isolationProblem { throw InstallError.setupFailed(problem) }
        if config.isIsolated {
            try FileManager.default.createDirectory(at: config.installDir, withIntermediateDirectories: true)
        }
        if let bin = config.binDir { try? FileManager.default.createDirectory(at: bin, withIntermediateDirectories: true) }
        let flags = config.isIsolated ? await setupFlags(bundled.executable) : SetupFlags.none
        let r = await runner.run(bundled.executable.path, setupArguments(flags: flags),
                                 env: setupEnvironment(prerequisites: prerequisites, inherited: inherited), timeout: 60)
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
        try await loadIsolatedAgent(prerequisites: prerequisites, settings: config.daemonSettings(inherited: inherited))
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
    private func loadIsolatedAgent(prerequisites: LocalTools, settings: [String: String]) async throws {
        try FileManager.default.createDirectory(at: config.launchAgentsDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: config.logsDir, withIntermediateDirectories: true)
        let plist = try LaunchAgentPlist.data(config: config, executable: config.installedExecutable, path: prerequisites.path,
                                              settings: settings)
        try plist.write(to: config.plistURL, options: .atomic)
        _ = await launchctl(["bootout", service], timeout: 15)
        var boot = await launchctl(["bootstrap", domain, config.plistURL.path], timeout: 15)
        if !boot.ok {
            try? await Task.sleep(for: .seconds(1))
            boot = await launchctl(["bootstrap", domain, config.plistURL.path], timeout: 15)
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
            _ = await launchctl(["kickstart", service], timeout: 10)
        } else if isPlistInstalled {
            _ = await launchctl(["bootstrap", domain, config.plistURL.path], timeout: 15)
        }
    }

    /// Restart the daemon (Settings → Restart). tmux and claude keep running.
    func restart() async {
        _ = await launchctl(["kickstart", "-k", service], timeout: 15)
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
    /// touched by a non-isolated app: an isolated (test / preview) instance names its own label and plist to a
    /// setup that understands `--label`/`--plist`, and otherwise never runs `setup --uninstall` at all (older
    /// setups hard-code the production label and would boot out the user's real agent). Data is deleted only by
    /// setup itself (`--purge`: just ccx's files, only in a folder it can prove is ccx's).
    enum UninstallPlan: Equatable {
        /// `ccxd <args>`.
        case setup([String])
        /// Isolated instance, setup without `--label`: the app removes its own agent and files itself.
        case filesOnly
    }

    enum UninstallRefusal: LocalizedError, Equatable {
        case cannotPurge
        var errorDescription: String? {
            "This copy of \(Brand.name)'s background service cannot delete its data safely. Nothing was removed; uninstall without deleting data, or update \(Brand.name)."
        }
    }

    func uninstallPlan(flags: SetupFlags, removeData: Bool) throws -> UninstallPlan {
        if let problem = config.isolationProblem { throw InstallError.setupFailed(problem) }
        if removeData, !flags.purge { throw UninstallRefusal.cannotPurge }
        var args = ["setup", "--uninstall", "--json"]
        if let bin = config.binDir { args += ["--bin-dir", bin.path] }
        if removeData { args.append("--purge") }
        guard config.isIsolated else { return .setup(args) }
        guard flags.label, config.label != DaemonConfig.defaultLabel else {
            if removeData { throw UninstallRefusal.cannotPurge }
            return .filesOnly
        }
        return .setup(args + ["--label", config.label, "--plist", config.plistURL.path])
    }

    /// Last line of defence: arguments that would make setup touch the production agent from an isolated instance.
    static func isSafe(_ plan: UninstallPlan, for config: DaemonConfig) -> Bool {
        guard config.isIsolated else { return true }
        guard config.isolationProblem == nil else { return false }
        guard case .setup(let args) = plan else { return true }
        func flag(_ name: String) -> String? {
            guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
            return args[i + 1]
        }
        return flag("--label") == config.label && config.label != DaemonConfig.defaultLabel
            && flag("--plist") == config.plistURL.path
    }

    /// `ccxd setup --uninstall --json` (decoded leniently).
    struct UninstallReport: Decodable, Equatable, Sendable {
        var ok: Bool
        var launchAgent: String?
        /// With `--purge`: `removed`, `updated` (files ccx did not create were left), `conflict` (not ccx's folder).
        var data: String?
        var notes: [String]

        enum CodingKeys: String, CodingKey { case ok, launchAgent, data, notes }

        init(ok: Bool, launchAgent: String? = nil, data: String? = nil, notes: [String] = []) {
            self.ok = ok
            self.launchAgent = launchAgent
            self.data = data
            self.notes = notes
        }

        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            ok = (try? c.decode(Bool.self, forKey: .ok)) ?? false
            launchAgent = try? c.decode(String.self, forKey: .launchAgent)
            data = try? c.decode(String.self, forKey: .data)
            notes = (try? c.decode([String].self, forKey: .notes)) ?? []
        }

        /// What to tell the user after a successful uninstall (data that was left, or not touched).
        var dataNotes: [String] {
            guard let data, data == "updated" || data == "conflict" else { return [] }
            return notes
        }

        static func parse(_ stdout: String) -> UninstallReport? {
            for line in stdout.split(separator: "\n").reversed() where line.hasPrefix("{") {
                if let r = try? JSONDecoder().decode(UninstallReport.self, from: Data(line.utf8)) { return r }
            }
            return nil
        }
    }

    /// Removes this installation (and with `removeData` ccx's data, through `setup --purge`); never touches tmux or
    /// running claude sessions. Returns setup's report (`filesOnly`: a synthetic one).
    @discardableResult
    func uninstall(removeData: Bool, prerequisites: LocalTools) async throws -> UninstallReport {
        let exe = bundled?.executable ?? config.installedExecutable
        let flags = await setupFlags(exe)
        let plan = try uninstallPlan(flags: flags, removeData: removeData)
        guard Self.isSafe(plan, for: config) else {
            throw InstallError.setupFailed(config.isolationProblem ?? "Refusing to uninstall \(config.label): it would remove \(DaemonConfig.defaultLabel).")
        }
        switch plan {
        case .setup(let args):
            let r = await runner.run(exe.path, args, env: setupEnvironment(prerequisites: prerequisites), timeout: 60)
            let report = UninstallReport.parse(r.stdout)
            guard let report, report.ok else {
                let why = report?.notes.joined(separator: "\n") ?? (r.stdout.isEmpty ? r.stderr : r.stdout)
                throw InstallError.setupFailed(why.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            return report
        case .filesOnly:
            _ = await launchctl(["bootout", service], timeout: 15)
            try? FileManager.default.removeItem(at: config.plistURL)
            removeIsolatedFiles()
            return UninstallReport(ok: true, launchAgent: "removed")
        }
    }

    /// Isolated uninstall without setup: the binary copy, a `ccx` link pointing at it, and the plist setup wrote
    /// under the scratch HOME (never loaded: isolated setup runs with `--no-start`). Only this instance's label.
    func removeIsolatedFiles() {
        guard config.isIsolated, config.isolationProblem == nil else { return }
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

/// A running process as the kernel sees it (start time, executable).
struct KernelProcess: Equatable, Sendable {
    var pid: Int32
    /// Start time, Unix seconds.
    var startedAt: TimeInterval
    var executable: String?

    static func of(_ pid: Int32) -> KernelProcess? {
        guard pid > 0 else { return nil }
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0, info.kp_proc.p_pid == pid else { return nil }
        let tv = info.kp_proc.p_starttime
        var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
        let n = proc_pidpath(pid, &buf, UInt32(buf.count))
        let path = n > 0 ? String(cString: buf) : nil
        return KernelProcess(pid: pid, startedAt: TimeInterval(tv.tv_sec) + TimeInterval(tv.tv_usec) / 1_000_000,
                               executable: path)
    }

    /// Same process: pid, kernel start time and executable (a reused pid has another start time).
    func isSameProcess(as other: KernelProcess) -> Bool {
        pid == other.pid && abs(startedAt - other.startedAt) < 0.001 && executable == other.executable
    }

    /// The environment a process was started with (`KERN_PROCARGS2`; only for this user's processes).
    static func environment(of pid: Int32) -> [String: String]? {
        guard pid > 0 else { return nil }
        var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = 0
        guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
        var buf = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0 else { return nil }
        return parseEnvironment(procArgs: Array(buf.prefix(size)))
    }

    /// `KERN_PROCARGS2` layout: argc (int32), the exec path, NUL padding, argc arguments, then `KEY=value` strings
    /// up to an empty one.
    static func parseEnvironment(procArgs buf: [UInt8]) -> [String: String]? {
        guard buf.count > MemoryLayout<Int32>.size else { return nil }
        let argc = Int(buf.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
        var i = MemoryLayout<Int32>.size
        while i < buf.count, buf[i] != 0 { i += 1 }
        while i < buf.count, buf[i] == 0 { i += 1 }
        var strings: [String] = []
        while i < buf.count {
            var j = i
            while j < buf.count, buf[j] != 0 { j += 1 }
            if j == i { break }
            strings.append(String(decoding: buf[i..<j], as: UTF8.self))
            i = j + 1
        }
        guard argc >= 0, strings.count >= argc else { return nil }
        var env: [String: String] = [:]
        for s in strings.dropFirst(argc) {
            guard let eq = s.firstIndex(of: "=") else { continue }
            env[String(s[..<eq])] = String(s[s.index(after: eq)...])
        }
        return env
    }

    /// Whether `pid` holds a TCP socket listening on `port` (libproc; only for this user's processes).
    static func listens(_ pid: Int32, port: Int) -> Bool {
        guard pid > 0 else { return false }
        let bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
        guard bytes > 0 else { return false }
        let stride = MemoryLayout<proc_fdinfo>.stride
        var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(bytes) / stride + 16)
        let got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &fds, Int32(fds.count * stride))
        guard got > 0 else { return false }
        for fd in fds.prefix(Int(got) / stride) where fd.proc_fdtype == UInt32(PROX_FDTYPE_SOCKET) {
            var info = socket_fdinfo()
            let size = Int32(MemoryLayout<socket_fdinfo>.stride)
            guard proc_pidfdinfo(pid, fd.proc_fd, PROC_PIDFDSOCKETINFO, &info, size) == size,
                  info.psi.soi_kind == Int32(SOCKINFO_TCP) else { continue }
            let tcp = info.psi.soi_proto.pri_tcp
            guard tcp.tcpsi_state == TSI_S_LISTEN else { continue }
            if Int(UInt16(bigEndian: UInt16(truncatingIfNeeded: tcp.tcpsi_ini.insi_lport))) == port { return true }
        }
        return false
    }
}

/// "Switch Over" safety: the pid shown in the notice is signalled only if, right now,
/// - the daemon answering on the port still reports that pid,
/// - the kernel's process with that pid is the very process seen when the notice went up (`retained`: same start
///   time and executable, so the pid was not reused meanwhile),
/// - that process itself holds the socket listening on the port (a health answer cannot vouch for another pid),
/// - and, when the daemon reports them, its start time and executable match.
/// Anything else (the daemon exited and the pid was reused, another daemon took the port, a bogus pid) aborts.
enum ForeignDaemonCheck {
    struct Refusal: Error, Equatable { var message: String }

    static func verify(expectedPid: Int, retained: KernelProcess?, health: HealthInfo?,
                       process: (Int32) -> KernelProcess?, ownsListener: (Int32) -> Bool) -> Result<Int32, Refusal> {
        guard let pid = Int32(exactly: expectedPid), pid > 1 else {
            return .failure(Refusal(message: "The other \(Brand.name) service reported an invalid pid (\(expectedPid))."))
        }
        guard let health else { return .failure(Refusal(message: "The other \(Brand.name) service no longer answers; nothing was stopped.")) }
        guard health.pid == expectedPid else {
            return .failure(Refusal(message: "Another service now answers (pid \(health.pid.map(String.init) ?? "unknown")); nothing was stopped. Try again."))
        }
        guard let proc = process(pid) else { return .failure(Refusal(message: "Process \(pid) is gone; nothing was stopped.")) }
        guard let retained, retained.isSameProcess(as: proc) else {
            return .failure(Refusal(message: "Process \(pid) is not the service \(Brand.name) found earlier; nothing was stopped. Try again."))
        }
        guard ownsListener(pid) else {
            return .failure(Refusal(message: "Process \(pid) is not the one listening on the service's port; nothing was stopped."))
        }
        if let started = health.startedAt {
            // Daemon clock (ms) vs kernel start time: the daemon stamps `startedAt` a moment after exec.
            let delta = Double(started) / 1000 - proc.startedAt
            guard delta >= -2, delta <= 120 else {
                return .failure(Refusal(message: "Process \(pid) is not the service that answered (it started at another time); nothing was stopped."))
            }
        }
        if let exe = health.executable, let actual = proc.executable,
           URL(fileURLWithPath: exe).resolvingSymlinksInPath().path != URL(fileURLWithPath: actual).resolvingSymlinksInPath().path {
            return .failure(Refusal(message: "Process \(pid) runs \(actual), not the service \(exe); nothing was stopped."))
        }
        if health.startedAt == nil || health.executable == nil {
            // A daemon that does not report its identity: at least require a daemon-looking executable.
            let name = proc.executable.map { ($0 as NSString).lastPathComponent } ?? ""
            guard ["ccx", "ccxd", "bun"].contains(name) else {
                return .failure(Refusal(message: "Process \(pid) (\(name.isEmpty ? "unknown" : name)) does not look like \(Brand.name)'s service; nothing was stopped."))
            }
        }
        return .success(pid)
    }

    /// Daemon settings of the process being replaced, for the managed copy that takes over (exposure included).
    /// Unreadable: Tailscale stays off, so switching over never opens the daemon to more than before.
    static func inheritedSettings(environment: [String: String]?) -> [String: String] {
        guard let environment else { return ["CCX_TAILSCALE": "off"] }
        return environment.filter { DaemonConfig.persistedSettings.contains($0.key) && !$0.value.isEmpty }
    }
}
