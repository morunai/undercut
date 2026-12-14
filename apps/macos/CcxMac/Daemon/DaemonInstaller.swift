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

/// What the app ships in `Contents/Resources/daemon` (apps/macos/scripts/bundle-daemon.sh).
struct BundledDaemon: Equatable, Sendable {
    var dir: URL
    var version: String
    /// "binary" or "dev-shim".
    var kind: String
    var executable: URL { dir.appending(path: "bin/ccx") }

    static func locate(env: [String: String] = ProcessInfo.processInfo.environment, bundle: Bundle = .main) -> BundledDaemon? {
        let dir: URL
        if let override = env["CCX_BUNDLED_DAEMON"], !override.isEmpty {
            dir = URL(fileURLWithPath: override)
        } else if let res = bundle.resourceURL {
            dir = res.appending(path: "daemon")
        } else {
            return nil
        }
        return read(dir)
    }

    static func read(_ dir: URL) -> BundledDaemon? {
        guard FileManager.default.isExecutableFile(atPath: dir.appending(path: "bin/ccx").path) else { return nil }
        func text(_ name: String) -> String? {
            (try? String(contentsOf: dir.appending(path: name), encoding: .utf8))?
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return BundledDaemon(dir: dir, version: text("VERSION") ?? "0.0.0", kind: text("KIND") ?? "binary")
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

enum InstallError: LocalizedError {
    case noBundledDaemon
    case copyFailed(String)
    case launchctl(String)
    case didNotStart(String)

    var errorDescription: String? {
        switch self {
        case .noBundledDaemon: "This copy of ccx has no daemon inside it. Download ccx again."
        case .copyFailed(let why): "Couldn't copy the background service: \(why)"
        case .launchctl(let why): "macOS refused to start the background service: \(why)"
        case .didNotStart(let why): why
        }
    }
}

/// Installs, upgrades, starts and removes the daemon as a launchd user agent — what `scripts/install-launchd.ts`
/// and `ccx daemon` do by hand, done by the app so the user never runs a command.
struct DaemonInstaller: Sendable {
    var config: DaemonConfig
    var bundled: BundledDaemon?
    var runner = ProcessRunner()

    private var uid: uid_t { getuid() }
    private var domain: String { "gui/\(uid)" }
    private var service: String { "\(domain)/\(config.label)" }

    // MARK: State

    var isPlistInstalled: Bool { FileManager.default.fileExists(atPath: config.plistURL.path) }

    /// The plist exists and runs the copy this app installed.
    var isManagedByApp: Bool {
        LaunchAgentPlist.program(at: config.plistURL) == config.installedExecutable.path
    }

    var installedVersion: String? {
        BundledDaemon.read(config.installedDaemonDir)?.version
    }

    func isLoaded() async -> Bool {
        await runner.run("/bin/launchctl", ["print", service], timeout: 5).ok
    }

    // MARK: Prerequisites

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

    // MARK: Install / upgrade

    enum Step: String, CaseIterable, Sendable {
        case copy = "Installing the background service"
        case launch = "Starting it"
        case command = "Adding the ccx command"
    }

    /// Copy the bundled daemon, write the launch agent, (re)start it, link the `ccx` command.
    /// Also the upgrade path: the plist and the copy are replaced and the agent restarted.
    func install(prerequisites: Prerequisites, progress: @Sendable (Step) async -> Void = { _ in }) async throws {
        guard let bundled else { throw InstallError.noBundledDaemon }
        let fm = FileManager.default

        await progress(.copy)
        do {
            try fm.createDirectory(at: config.installDir, withIntermediateDirectories: true)
            try fm.createDirectory(at: config.home, withIntermediateDirectories: true,
                                   attributes: [.posixPermissions: 0o700])
            try fm.createDirectory(at: config.logsDir, withIntermediateDirectories: true)
            let staging = config.installDir.appending(path: "daemon.new")
            try? fm.removeItem(at: staging)
            try fm.copyItem(at: bundled.dir, to: staging)
            if bundled.kind == "dev-shim" { try await cloneDevSources(from: bundled.dir, into: staging) }
            if fm.fileExists(atPath: config.installedDaemonDir.path) {
                _ = try fm.replaceItemAt(config.installedDaemonDir, withItemAt: staging)
            } else {
                try fm.moveItem(at: staging, to: config.installedDaemonDir)
            }
            try fm.createDirectory(at: config.launchAgentsDir, withIntermediateDirectories: true)
            let plist = try LaunchAgentPlist.data(config: config, executable: config.installedExecutable,
                                                  path: [config.installedExecutable.deletingLastPathComponent().path] + prerequisites.path)
            try plist.write(to: config.plistURL, options: .atomic)
        } catch {
            throw InstallError.copyFailed(error.localizedDescription)
        }

        await progress(.launch)
        // bootout is fine to fail (not loaded yet); bootstrap loads the new plist and starts it (RunAtLoad).
        _ = await runner.run("/bin/launchctl", ["bootout", service], timeout: 15)
        var boot = await runner.run("/bin/launchctl", ["bootstrap", domain, config.plistURL.path], timeout: 15)
        if !boot.ok {
            // A bootout that is still in flight answers EIO (5); retry once after a moment.
            try? await Task.sleep(for: .seconds(1))
            boot = await runner.run("/bin/launchctl", ["bootstrap", domain, config.plistURL.path], timeout: 15)
        }
        if !boot.ok, !(await isLoaded()) {
            throw InstallError.launchctl(boot.stderr.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        await progress(.command)
        linkCommand()
    }

    /// Development builds run the daemon sources with bun: clone (APFS copy-on-write, no extra disk) the parts of the
    /// checkout it needs next to the shim, so the agent never reads the checkout itself.
    private func cloneDevSources(from bundledDir: URL, into staging: URL) async throws {
        guard let repo = (try? String(contentsOf: bundledDir.appending(path: "SOURCE"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty else { return }
        let src = staging.appending(path: "src")
        try FileManager.default.createDirectory(at: src.appending(path: "apps"), withIntermediateDirectories: true)
        for item in ["package.json", "bunfig.toml", "tsconfig.base.json", "node_modules", "packages", "apps/daemon"] {
            let from = URL(fileURLWithPath: repo).appending(path: item)
            guard FileManager.default.fileExists(atPath: from.path) else { continue }
            let to = src.appending(path: item)
            let r = await runner.run("/bin/cp", ["-c", "-R", from.path, to.path], timeout: 120)
            if !r.ok { throw InstallError.copyFailed("\(item): \(r.stderr)") }
        }
    }

    /// Start an installed agent that is not running (after a logout, a crash loop, `launchctl bootout`).
    func start() async {
        if await isLoaded() {
            _ = await runner.run("/bin/launchctl", ["kickstart", service], timeout: 10)
        } else if isPlistInstalled {
            _ = await runner.run("/bin/launchctl", ["bootstrap", domain, config.plistURL.path], timeout: 15)
        }
    }

    /// Restart the daemon (Settings → Restart). tmux and claude keep running.
    func restart() async {
        _ = await runner.run("/bin/launchctl", ["kickstart", "-k", service], timeout: 15)
    }

    /// `~/.local/bin/ccx` → the installed copy, unless the user already has their own `ccx` there.
    @discardableResult
    func linkCommand() -> Bool {
        let fm = FileManager.default
        let link = config.cliSymlink
        if let dest = try? fm.destinationOfSymbolicLink(atPath: link.path) {
            if dest == config.installedExecutable.path { return true }
            if !dest.hasPrefix(config.installDir.path) { return false }
            try? fm.removeItem(at: link)
        } else if fm.fileExists(atPath: link.path) {
            return false // a real file: the user's own script, keep it
        }
        do {
            try fm.createDirectory(at: config.binDir, withIntermediateDirectories: true)
            try fm.createSymbolicLink(at: link, withDestinationURL: config.installedExecutable)
            return true
        } catch {
            return false
        }
    }

    // MARK: Uninstall

    /// Stop and remove the agent, the installed copy and the command link. Threads, projects and the token in
    /// `$CCX_HOME` stay unless `removeData`; tmux sessions keep running either way.
    func uninstall(removeData: Bool) async throws {
        let fm = FileManager.default
        _ = await runner.run("/bin/launchctl", ["bootout", service], timeout: 15)
        if isManagedByApp || !isPlistInstalled {
            try? fm.removeItem(at: config.plistURL)
        } else {
            // Someone else's plist under our label (e.g. scripts/install-launchd.ts): stopped, but left in place.
        }
        if let dest = try? fm.destinationOfSymbolicLink(atPath: config.cliSymlink.path), dest.hasPrefix(config.installDir.path) {
            try? fm.removeItem(at: config.cliSymlink)
        }
        try? fm.removeItem(at: config.installedDaemonDir)
        if removeData { try? fm.removeItem(at: config.home) }
    }
}
