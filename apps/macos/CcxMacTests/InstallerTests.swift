import XCTest
@testable import Ccx

final class InstallerTests: XCTestCase {
    var dir: URL!

    override func setUp() {
        dir = FileManager.default.temporaryDirectory.appending(path: "ccx-inst-\(UUID().uuidString)")
        try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: dir) }

    func config(_ extra: [String: String] = [:]) -> DaemonConfig {
        var env = ["CCX_HOME": dir.appending(path: "home").path, "CCX_LAUNCHD_LABEL": "dev.ccx.daemon.unittest",
                   "CCX_LAUNCH_AGENTS_DIR": dir.appending(path: "agents").path, "CCX_INSTALL_DIR": dir.appending(path: "install").path,
                   "CCX_BIN_DIR": dir.appending(path: "bin").path, "CCX_PORT": "47901"]
        for (k, v) in extra { env[k] = v }
        return DaemonConfig.fromEnvironment(env, userHome: dir)
    }

    func testAProgramNeverHoldsTheAppUp() async {
        let started = Date.now
        let background = await ProcessRunner().run("/bin/sh", ["-c", "sleep 20 & echo out; echo err >&2; exit 3"])
        XCTAssertEqual(background, .init(status: 3, stdout: "out\n", stderr: "err\n"))
        // As an interactive zsh does with a .zshrc that hangs.
        let deaf = await ProcessRunner().run("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 0.1; done"], timeout: 0.2)
        XCTAssertFalse(deaf.ok)
        let long = await ProcessRunner().run("/bin/sh", ["-c", "yes 0123456789 | head -n 50000"], timeout: 5)
        XCTAssertEqual(long.stdout.count, 550_000)
        XCTAssertLessThan(Date.now.timeIntervalSince(started), 10)
    }

    func testThePathIsAskedInTheShellsOwnLanguage() {
        XCTAssertEqual(DaemonInstaller.pathProbe(shell: nil).shell, "/bin/zsh")
        XCTAssertEqual(DaemonInstaller.pathProbe(shell: "/bin/bash").shell, "/bin/bash")
        XCTAssertTrue(DaemonInstaller.pathProbe(shell: "/bin/bash").script.hasSuffix("done"))
        let fish = DaemonInstaller.pathProbe(shell: "/opt/homebrew/bin/fish")
        XCTAssertEqual(fish.shell, "/opt/homebrew/bin/fish")
        XCTAssertTrue(fish.script.hasSuffix("end"))
        // Whether a backend is set is asked without its value ever being written out.
        XCTAssertTrue(DaemonInstaller.pathProbe(shell: "/bin/zsh").script.contains(#"[ -n "${ANTHROPIC_API_KEY:+1}${ANTHROPIC_AUTH_TOKEN:+1}${CLAUDE_CODE_USE_BEDROCK:+1}${CLAUDE_CODE_USE_VERTEX:+1}" ] && echo __CCX_BACKEND__;"#))
        XCTAssertTrue(fish.script.contains("if set -q ANTHROPIC_API_KEY; or set -q ANTHROPIC_AUTH_TOKEN; or set -q CLAUDE_CODE_USE_BEDROCK; or set -q CLAUDE_CODE_USE_VERTEX; echo __CCX_BACKEND__; end;"))
        for script in [fish.script, DaemonInstaller.pathProbe(shell: nil).script] {
            for name in DaemonInstaller.backendVariables { XCTAssertFalse(script.contains("$\(name)"), "never its value") }
        }
        XCTAssertEqual(DaemonInstaller.pathProbe(shell: "/opt/homebrew/bin/nu").shell, "/bin/zsh", "it speaks neither")
    }

    func testConfigDefaultsAndOverrides() {
        let d = DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me"))
        XCTAssertEqual(d.home.path, "/Users/me/.ccx")
        XCTAssertEqual(d.port, 47800)
        XCTAssertEqual(d.label, "dev.ccx.daemon")
        XCTAssertEqual(d.plistURL.path, "/Users/me/Library/LaunchAgents/dev.ccx.daemon.plist")
        XCTAssertEqual(d.installedExecutable.path, "/Users/me/.ccx/bin/ccx")
        XCTAssertNil(d.binDir)
        XCTAssertFalse(d.isIsolated)
        let c = config()
        XCTAssertTrue(c.isIsolated)
        XCTAssertEqual(c.baseURL.absoluteString, "http://127.0.0.1:47901")
        XCTAssertEqual(DaemonConfig.fromEnvironment(["CCX_PORT": "99999"]).port, 47800)
        XCTAssertNil(c.isolationProblem)
        XCTAssertNil(d.isolationProblem)
    }

    /// B3: a port alone (or a home alone) is isolated, and isolation always means its own label, plist, data
    /// folder and setup HOME, derived when not given; leftovers that collide with production are a refusal.
    func testIsolationDerivesItsOwnLabelPlistAndDataFolder() {
        let me = URL(fileURLWithPath: "/Users/me")
        let p = DaemonConfig.fromEnvironment(["CCX_PORT": "47911"], userHome: me)
        let state = "/Users/me/Library/Application Support/ccx/isolated/dev.ccx.daemon.isolated-47911"
        XCTAssertTrue(p.isIsolated)
        XCTAssertEqual(p.label, "dev.ccx.daemon.isolated-47911")
        XCTAssertEqual(p.home.path, state + "/home")
        XCTAssertEqual(p.plistURL.path, state + "/LaunchAgents/dev.ccx.daemon.isolated-47911.plist")
        XCTAssertEqual(p.installDir.path, state + "/install")
        XCTAssertNil(p.isolationProblem)
        // Only a label: own data folder too.
        let l = DaemonConfig.fromEnvironment(["CCX_LAUNCHD_LABEL": "dev.ccx.daemon.preview", "CCX_PORT": "47912"], userHome: me)
        XCTAssertEqual(l.home.path, "/Users/me/Library/Application Support/ccx/isolated/dev.ccx.daemon.preview/home")
        XCTAssertNil(l.isolationProblem)
        // Collisions with production: refused, never silently "fixed".
        XCTAssertNotNil(DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/x"], userHome: me).isolationProblem, "port 47800")
        XCTAssertNotNil(DaemonConfig.fromEnvironment(["CCX_PORT": "47911", "CCX_LAUNCHD_LABEL": "dev.ccx.daemon"], userHome: me)
            .isolationProblem)
        XCTAssertNotNil(DaemonConfig.fromEnvironment(["CCX_PORT": "47911", "CCX_HOME": "/Users/me/.ccx"], userHome: me)
            .isolationProblem)
        XCTAssertNotNil(DaemonConfig.fromEnvironment(["CCX_PORT": "47911", "CCX_INSTALL_DIR": "/Users/me"], userHome: me)
            .isolationProblem, "setup with the real HOME writes ~/Library/LaunchAgents/dev.ccx.daemon.plist")
        // The production config (explicit defaults included) is not isolated.
        let explicit = DaemonConfig.fromEnvironment(["CCX_PORT": "47800", "CCX_LAUNCHD_LABEL": "dev.ccx.daemon",
                                                     "CCX_HOME": "/Users/me/.ccx"], userHome: me)
        XCTAssertFalse(explicit.isIsolated)
        XCTAssertNil(explicit.isolationProblem)
    }

    func testLaunchctlGuard() {
        let uid: uid_t = 501
        let real = DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me"))
        XCTAssertNil(DaemonInstaller.launchctlRefusal(["bootout", "gui/501/dev.ccx.daemon"], config: real, uid: uid))
        let c = config()
        for ok in [["print", "gui/501/dev.ccx.daemon.unittest"], ["kickstart", "-k", "gui/501/dev.ccx.daemon.unittest"],
                   ["bootout", "gui/501/dev.ccx.daemon.unittest"], ["bootstrap", "gui/501", c.plistURL.path]] {
            XCTAssertNil(DaemonInstaller.launchctlRefusal(ok, config: c, uid: uid), "\(ok)")
        }
        for bad in [["bootout", "gui/501/dev.ccx.daemon"], ["print", "gui/501/dev.ccx.daemon"],
                    ["bootstrap", "gui/501", "/Users/me/Library/LaunchAgents/dev.ccx.daemon.plist"],
                    ["bootstrap", "gui/501", dir.appending(path: "Library/LaunchAgents/dev.ccx.daemon.plist").path],
                    ["remove", "dev.ccx.daemon.unittest"]] {
            XCTAssertNotNil(DaemonInstaller.launchctlRefusal(bad, config: c, uid: uid), "\(bad)")
        }
        // Not isolated enough: nothing at all, not even its "own" label.
        let leaky = config(["CCX_LAUNCHD_LABEL": "dev.ccx.daemon"])
        XCTAssertNotNil(leaky.isolationProblem)
        XCTAssertNotNil(DaemonInstaller.launchctlRefusal(["print", "gui/501/dev.ccx.daemon"], config: leaky, uid: uid))
    }

    /// A fake launchctl that logs its arguments.
    func fakeLaunchctl() throws -> (String, URL) {
        let exe = dir.appending(path: "fake-launchctl")
        let log = dir.appending(path: "launchctl.log")
        try "#!/bin/sh\necho \"$*\" >> '\(log.path)'\nexit 0\n".write(to: exe, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        return (exe.path, log)
    }

    func testEveryLaunchctlPathOfALeakyIsolatedConfigIsRefused() async throws {
        let leaky = config(["CCX_LAUNCHD_LABEL": "dev.ccx.daemon"])
        let (bundled, ccxdLog) = try fakeDaemon(modern: false)
        let (tool, log) = try fakeLaunchctl()
        var installer = DaemonInstaller(config: leaky, bundled: bundled)
        installer.launchctlTool = tool
        await installer.start()
        await installer.restart()
        _ = await installer.isLoaded()
        do {
            try await installer.uninstall(removeData: false, prerequisites: LocalTools(path: []))
            XCTFail("expected a refusal")
        } catch {}
        do {
            _ = try await installer.setup(prerequisites: LocalTools(path: []))
            XCTFail("expected a refusal")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("not isolated"), error.localizedDescription)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: log.path), "launchctl never ran")
        XCTAssertFalse((try? String(contentsOf: ccxdLog, encoding: .utf8))?.contains("--uninstall") ?? false)
    }

    func testFilesOnlyFallbackBootsOutOnlyItsOwnLabel() async throws {
        let c = config()
        let (bundled, _) = try fakeDaemon(modern: false)
        let (tool, log) = try fakeLaunchctl()
        var installer = DaemonInstaller(config: c, bundled: bundled)
        installer.launchctlTool = tool
        try await installer.uninstall(removeData: false, prerequisites: LocalTools(path: []))
        let calls = try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map(String.init)
        XCTAssertEqual(calls, ["bootout gui/\(getuid())/dev.ccx.daemon.unittest"])
    }

    func testPlistKeepsTmuxAliveAndPassesEnv() throws {
        let c = config(["CCX_TMUX_SOCKET": "ccx-test"])
        let p = LaunchAgentPlist.render(config: c, executable: URL(fileURLWithPath: "/x/bin/ccx"), path: ["/opt/homebrew/bin", "/usr/bin"])
        XCTAssertEqual(p["Label"] as? String, "dev.ccx.daemon.unittest")
        XCTAssertEqual(p["ProgramArguments"] as? [String], ["/x/bin/ccx", "daemon"])
        XCTAssertEqual(p["KeepAlive"] as? Bool, true)
        XCTAssertEqual(p["AbandonProcessGroup"] as? Bool, true)
        let env = try XCTUnwrap(p["EnvironmentVariables"] as? [String: String])
        XCTAssertEqual(env["CCX_HOME"], c.home.path)
        XCTAssertEqual(env["CCX_PORT"], "47901")
        XCTAssertEqual(env["CCX_TMUX_SOCKET"], "ccx-test")
        XCTAssertEqual(env["PATH"], "/opt/homebrew/bin:/usr/bin")
        // Serializes as a real plist that launchd can read back.
        let data = try LaunchAgentPlist.data(config: c, executable: URL(fileURLWithPath: "/x/bin/ccx"), path: [])
        let url = dir.appending(path: "t.plist")
        try data.write(to: url)
        XCTAssertEqual(LaunchAgentPlist.program(at: url), "/x/bin/ccx")
    }

    func testVersionCompare() {
        XCTAssertTrue(DaemonVersion.isOlder("0.2.9", than: "0.2.10"))
        XCTAssertFalse(DaemonVersion.isOlder("0.3.0", than: "0.2.10"))
        XCTAssertFalse(DaemonVersion.isOlder("0.0.0", than: "0.0.0"))
        XCTAssertTrue(DaemonVersion.isOlder("0.0.0", than: "0.1.0-dev+abc"))
        XCTAssertEqual(DaemonVersion.compare("1.0", "1.0.0"), .orderedSame)
    }

    func testBundledDaemonReadsVersionStamp() throws {
        let exe = dir.appending(path: "ccxd")
        XCTAssertNil(BundledDaemon.read(exe))
        try "#!/bin/sh\n".write(to: exe, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        try #"{"version":"0.2.0","build":"8740614"}"#.write(to: dir.appending(path: "ccxd.version.json"), atomically: true, encoding: .utf8)
        let b = try XCTUnwrap(BundledDaemon.read(exe))
        XCTAssertEqual(b.version, "0.2.0")
        XCTAssertEqual(b.build, "8740614")
        XCTAssertTrue(b.matches(HealthInfo(version: "0.2.0", build: "8740614")))
        XCTAssertFalse(b.matches(HealthInfo(version: "0.2.0", build: "other")))
        XCTAssertFalse(b.matches(HealthInfo(version: "0.1.0", build: "8740614")))
        XCTAssertEqual(BundledDaemon.locate(env: ["CCX_BUNDLED_DAEMON": exe.path])?.build, "8740614")
    }

    /// H8: builds from one dirty revision differ in their content fingerprint (`<git describe>.<fingerprint>`): a
    /// running daemon with another fingerprint is stale, so startup runs setup again.
    func testRunningDaemonWithAnotherFingerprintIsStale() {
        let bundled = BundledDaemon(executable: URL(fileURLWithPath: "/x/ccxd"), version: "0.2.0", build: "bd9e39d-dirty.0123456789ab")
        XCTAssertTrue(bundled.matches(HealthInfo(version: "0.2.0", build: "bd9e39d-dirty.0123456789ab")))
        XCTAssertFalse(bundled.matches(HealthInfo(version: "0.2.0", build: "bd9e39d-dirty.ba9876543210")))
        XCTAssertFalse(bundled.matches(HealthInfo(version: "0.2.0", build: "bd9e39d-dirty")), "a daemon built before fingerprints")
    }

    func testSetupReportParsing() throws {
        let ok = #"{"ok":true,"version":"0.2.0","build":"b1","executable":{"path":"/x","status":"created"},"hooksDir":"/h","cli":{"path":"/l","target":"/x","status":"created","onPath":true},"launchAgent":{"path":"/p","status":"created","action":"bootstrap"},"daemon":{"url":"http://127.0.0.1:47800","healthy":true,"version":"0.2.0","build":"b1","pid":42},"notes":[]}"#
        let r = try XCTUnwrap(DaemonInstaller.parseReport("some log line\n" + ok + "\n"))
        XCTAssertTrue(r.ok)
        XCTAssertEqual(r.launchAgent?.action, "bootstrap")
        XCTAssertNil(r.foreignDaemon)
        XCTAssertEqual(r.cli?.line, "/l")
        let offPath = #"{"ok":true,"cli":{"path":"/Users/me/.local/bin/ccx","target":"/x","status":"created","onPath":false},"notes":["~/.local/bin is not on PATH"]}"#
        XCTAssertEqual(DaemonInstaller.parseReport(offPath)?.cli?.line, "~/.local/bin/ccx · its folder is not on your PATH")
        let none = #"{"ok":true,"cli":{"target":"/x","status":"conflict","onPath":false},"notes":[]}"#
        XCTAssertNil(try XCTUnwrap(DaemonInstaller.parseReport(none)).cli?.line, "no command was linked")
        let foreign = #"{"ok":false,"version":"0.2.0","build":"b1","launchAgent":{"path":"/p","status":"unchanged","action":"none"},"daemon":{"url":"http://127.0.0.1:47800","healthy":true,"version":"0.0.0","pid":4242},"notes":["a daemon not started by launchd is serving http://127.0.0.1:47800 (pid 4242); stop it, then run setup again"]}"#
        let f = try XCTUnwrap(DaemonInstaller.parseReport(foreign))
        XCTAssertEqual(f.foreignDaemon?.pid, 4242)
        let failed = #"{"ok":false,"daemon":{"url":"u","healthy":false},"launchAgent":{"status":"created","action":"bootstrap"},"notes":["the daemon did not answer on u"]}"#
        let x = try XCTUnwrap(DaemonInstaller.parseReport(failed))
        XCTAssertNil(x.foreignDaemon)
        XCTAssertEqual(x.problem, "the daemon did not answer on u")
        XCTAssertNil(DaemonInstaller.parseReport("not json"))
    }

    /// H3: the settings setup persists (network exposure first) reach it from the app's own environment and, on
    /// Switch Over, from the daemon being replaced; Tailscale off stays off.
    func testSetupForwardsPersistedDaemonSettings() throws {
        let c = config(["CCX_TAILSCALE": "off", "CCX_TAILSCALE_LOGINS": "me@example.com", "CCX_TAILSCALE_BIN": "/x/tailscale",
                        "CCX_WORKTREE_ROOT": "/w", "CCX_TOKEN": "secret"])
        let installer = DaemonInstaller(config: c, bundled: nil)
        let env = installer.setupEnvironment(prerequisites: LocalTools(path: []))
        XCTAssertEqual(env["CCX_TAILSCALE"], "off")
        XCTAssertEqual(env["CCX_TAILSCALE_LOGINS"], "me@example.com")
        XCTAssertEqual(env["CCX_TAILSCALE_BIN"], "/x/tailscale")
        XCTAssertEqual(env["CCX_WORKTREE_ROOT"], "/w")
        XCTAssertNil(env["CCX_TOKEN"], "only the non-secret settings")
        // Switch Over: the replaced daemon's settings win, but never re-enable Tailscale.
        let inherited = ForeignDaemonCheck.inheritedSettings(environment: [
            "CCX_TAILSCALE": "on", "CCX_TAILSCALE_LOGINS": "other@example.com", "HOME": "/Users/x", "CCX_CLAUDE_BIN": "/c"])
        XCTAssertEqual(Set(inherited.keys), ["CCX_TAILSCALE", "CCX_TAILSCALE_LOGINS", "CCX_CLAUDE_BIN"])
        let switched = installer.setupEnvironment(prerequisites: LocalTools(path: []), inherited: inherited)
        XCTAssertEqual(switched["CCX_TAILSCALE"], "off")
        XCTAssertEqual(switched["CCX_TAILSCALE_LOGINS"], "other@example.com")
        XCTAssertEqual(switched["CCX_CLAUDE_BIN"], "/c")
        let plain = DaemonInstaller(config: config(), bundled: nil)
        let fromLoopbackOnly = plain.setupEnvironment(prerequisites: LocalTools(path: []),
                                                      inherited: ForeignDaemonCheck.inheritedSettings(environment: ["CCX_TAILSCALE": "off"]))
        XCTAssertEqual(fromLoopbackOnly["CCX_TAILSCALE"], "off", "a loopback-only daemon is replaced by a loopback-only one")
        XCTAssertEqual(ForeignDaemonCheck.inheritedSettings(environment: nil), ["CCX_TAILSCALE": "off"], "unknown: fail closed")
        // The isolated LaunchAgent the app writes itself carries them too.
        let p = LaunchAgentPlist.render(config: c, executable: URL(fileURLWithPath: "/x/ccx"), path: [], settings: c.daemonSettings())
        let penv = try XCTUnwrap(p["EnvironmentVariables"] as? [String: String])
        XCTAssertEqual(penv["CCX_TAILSCALE_LOGINS"], "me@example.com")
        XCTAssertEqual(penv["CCX_TAILSCALE_BIN"], "/x/tailscale")
    }

    func testProcArgsEnvironmentParsing() throws {
        var buf = [UInt8]()
        withUnsafeBytes(of: Int32(2)) { buf += $0 }
        buf += Array("/x/ccx".utf8) + [0, 0, 0]
        for s in ["/x/ccx", "daemon", "CCX_TAILSCALE=off", "A=b=c"] { buf += Array(s.utf8) + [0] }
        buf += [0, 0]
        XCTAssertEqual(KernelProcess.parseEnvironment(procArgs: buf), ["CCX_TAILSCALE": "off", "A": "b=c"])
        XCTAssertNil(KernelProcess.parseEnvironment(procArgs: [1, 0]))
        let mine = try XCTUnwrap(KernelProcess.environment(of: getpid()))
        XCTAssertFalse(mine.isEmpty)
    }

    func testSetupInvocationNeverTouchesTheRealAgentWhenIsolated() {
        let iso = DaemonInstaller(config: config(), bundled: nil)
        XCTAssertEqual(iso.setupArguments(), ["setup", "--json", "--no-start", "--bin-dir", dir.appending(path: "bin").path])
        let env = iso.setupEnvironment(prerequisites: LocalTools(path: ["/opt/homebrew/bin", "/usr/bin"]))
        XCTAssertEqual(env["HOME"], dir.appending(path: "install").path, "setup's plist lands in a scratch HOME")
        XCTAssertEqual(env["CCX_PORT"], "47901")
        XCTAssertEqual(env["PATH"], "/opt/homebrew/bin:/usr/bin")
        let real = DaemonInstaller(config: DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me")), bundled: nil)
        XCTAssertEqual(real.setupArguments(), ["setup", "--json"])
        XCTAssertEqual(real.setupEnvironment(prerequisites: LocalTools(path: [])).keys.contains("CCX_PORT"), false)
        XCTAssertEqual(real.setupEnvironment(prerequisites: LocalTools(path: []))["HOME"], "/Users/me")
    }

    /// A fake `ccxd` that logs its arguments; `setup --help` lists `--label/--plist/--purge` only when `modern`;
    /// `--uninstall` prints `report`.
    func fakeDaemon(modern: Bool, report: String = #"{"ok":true,"launchAgent":"removed","notes":[]}"#) throws -> (BundledDaemon, URL) {
        let exe = dir.appending(path: "fake-ccxd")
        let log = dir.appending(path: "ccxd.log")
        let help = modern ? "--label <label> --plist <path> --purge" : "--bin-dir <dir>"
        try """
        #!/bin/sh
        echo "$*" >> '\(log.path)'
        if [ "$2" = --help ]; then echo 'usage: \(help)'; exit 0; fi
        echo '\(report)'
        """.write(to: exe, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: exe.path)
        return (BundledDaemon(executable: exe, version: "0.2.0", build: "t"), log)
    }

    func testIsolatedUninstallNeverTargetsTheProductionAgent() throws {
        let c = config()
        let installer = DaemonInstaller(config: c, bundled: nil)
        XCTAssertEqual(try installer.uninstallPlan(flags: .none, removeData: false), .filesOnly)
        guard case .setup(let args) = try installer.uninstallPlan(flags: .all, removeData: false) else { return XCTFail() }
        XCTAssertEqual(Array(args.suffix(4)), ["--label", "dev.ccx.daemon.unittest", "--plist", c.plistURL.path])
        XCTAssertTrue(DaemonInstaller.isSafe(.setup(args), for: c))
        XCTAssertFalse(DaemonInstaller.isSafe(.setup(["setup", "--uninstall", "--json"]), for: c))
        XCTAssertFalse(DaemonInstaller.isSafe(.setup(["setup", "--uninstall", "--label", DaemonConfig.defaultLabel]), for: c))
        // An isolated port alone gets its own derived label and plist, never the production ones.
        let portOnlyConfig = DaemonConfig.fromEnvironment(["CCX_PORT": "47903"], userHome: dir)
        let portOnly = DaemonInstaller(config: portOnlyConfig, bundled: nil)
        XCTAssertEqual(try portOnly.uninstallPlan(flags: .all, removeData: false),
                       .setup(["setup", "--uninstall", "--json", "--label", "dev.ccx.daemon.isolated-47903",
                               "--plist", portOnlyConfig.plistURL.path]))
        XCTAssertEqual(try portOnly.uninstallPlan(flags: .none, removeData: false), .filesOnly)
        XCTAssertFalse(DaemonInstaller.isSafe(.setup(Array(args.dropLast(2)) + ["--plist", "/elsewhere.plist"]), for: c))
        // The real app keeps using setup as before.
        let real = DaemonInstaller(config: DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me")), bundled: nil)
        XCTAssertEqual(try real.uninstallPlan(flags: .none, removeData: false), .setup(["setup", "--uninstall", "--json"]))
        // Isolated setup names its own label and plist too.
        XCTAssertEqual(Array(installer.setupArguments(flags: .all).suffix(4)), ["--label", "dev.ccx.daemon.unittest", "--plist", c.plistURL.path])
        XCTAssertFalse(real.setupArguments(flags: .all).contains("--label"))
    }

    /// Data is deleted only by setup (`--purge`: ccx's own files in a folder it can prove is ccx's), never by the app.
    func testDeleteDataGoesThroughSetupPurge() throws {
        let real = DaemonInstaller(config: DaemonConfig.fromEnvironment([:], userHome: URL(fileURLWithPath: "/Users/me")), bundled: nil)
        XCTAssertEqual(try real.uninstallPlan(flags: .all, removeData: true), .setup(["setup", "--uninstall", "--json", "--purge"]))
        XCTAssertThrowsError(try real.uninstallPlan(flags: .none, removeData: true)) {
            XCTAssertEqual($0 as? DaemonInstaller.UninstallRefusal, .cannotPurge)
        }
        let iso = DaemonInstaller(config: config(), bundled: nil)
        guard case .setup(let args) = try iso.uninstallPlan(flags: .all, removeData: true) else { return XCTFail() }
        XCTAssertTrue(args.contains("--purge") && args.contains("--label"))
        XCTAssertThrowsError(try iso.uninstallPlan(flags: .none, removeData: true))
    }

    func testUninstallReportNotesWhatWasLeft() throws {
        let left = #"{"ok":true,"launchAgent":"removed","data":"updated","notes":["kept /x/.ccx/notes.txt (not created by ccx)"]}"#
        XCTAssertEqual(DaemonInstaller.UninstallReport.parse("log\n" + left)?.dataNotes, ["kept /x/.ccx/notes.txt (not created by ccx)"])
        let clean = #"{"ok":true,"data":"removed","notes":["removed /x/.ccx"]}"#
        XCTAssertEqual(DaemonInstaller.UninstallReport.parse(clean)?.dataNotes, [])
    }

    func testIsolatedUninstallWithOldSetupRemovesOnlyItsOwnFiles() async throws {
        let c = config()
        let (bundled, log) = try fakeDaemon(modern: false)
        let fm = FileManager.default
        try fm.createDirectory(at: c.installedExecutable.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "x".write(to: c.installedExecutable, atomically: true, encoding: .utf8)
        try fm.createDirectory(at: c.binDir!, withIntermediateDirectories: true)
        try fm.createSymbolicLink(at: c.binDir!.appending(path: "ccx"), withDestinationURL: c.installedExecutable)
        let other = c.binDir!.appending(path: "other")
        try "keep".write(to: other, atomically: true, encoding: .utf8)
        try await DaemonInstaller(config: c, bundled: bundled).uninstall(removeData: false, prerequisites: LocalTools(path: []))
        let calls = try String(contentsOf: log, encoding: .utf8)
        XCTAssertFalse(calls.contains("--uninstall"), "old setup hard-codes dev.ccx.daemon: \(calls)")
        XCTAssertFalse(fm.fileExists(atPath: c.installedExecutable.path))
        XCTAssertNil(try? fm.destinationOfSymbolicLink(atPath: c.binDir!.appending(path: "ccx").path))
        XCTAssertTrue(fm.fileExists(atPath: other.path))
    }

    func testIsolatedUninstallPassesItsLabelAndPlist() async throws {
        let c = config()
        let (bundled, log) = try fakeDaemon(modern: true)
        try await DaemonInstaller(config: c, bundled: bundled).uninstall(removeData: true, prerequisites: LocalTools(path: []))
        let calls = try String(contentsOf: log, encoding: .utf8).split(separator: "\n")
        let uninstall = try XCTUnwrap(calls.first { $0.contains("--uninstall") })
        XCTAssertTrue(uninstall.contains("--purge"))
        XCTAssertTrue(uninstall.hasSuffix("--label dev.ccx.daemon.unittest --plist \(c.plistURL.path)"), String(uninstall))
    }

    func testFailedUninstallReportIsAnError() async throws {
        let (bundled, _) = try fakeDaemon(modern: true, report: #"{"ok":false,"launchAgent":"conflict","notes":["not this installation"]}"#)
        do {
            try await DaemonInstaller(config: config(), bundled: bundled).uninstall(removeData: false, prerequisites: LocalTools(path: []))
            XCTFail("expected failure")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("not this installation"), error.localizedDescription)
        }
    }

    func testSetupWithoutBundleFailsClearly() async {
        let installer = DaemonInstaller(config: config(), bundled: nil)
        do {
            _ = try await installer.setup(prerequisites: LocalTools(path: []))
            XCTFail("expected failure")
        } catch {
            XCTAssertEqual(error.localizedDescription, InstallError.noBundledDaemon.localizedDescription)
        }
    }

    func testProcessRunnerCapturesOutput() async {
        let r = await ProcessRunner().run("/bin/echo", ["hi"])
        XCTAssertTrue(r.ok)
        XCTAssertEqual(r.stdout, "hi\n")
        let bad = await ProcessRunner().run("/nonexistent", [])
        XCTAssertFalse(bad.ok)
    }

    func testPrerequisitesMissingList() {
        XCTAssertEqual(LocalTools(tmux: nil, git: "/usr/bin/git", claude: nil, bun: nil, path: []).missing, ["tmux", "claude"])
    }
}

final class ForeignDaemonCheckTests: XCTestCase {
    func health(pid: Int?, startedAt: Int? = nil, exe: String? = nil) -> HealthInfo {
        var h = HealthInfo(version: "0.1.0", pid: pid)
        h.startedAt = startedAt
        h.executable = exe
        return h
    }

    func verify(_ pid: Int, retained: KernelProcess?, _ h: HealthInfo?, lookup: (Int32) -> KernelProcess?,
                listening: Bool = true) -> Int32? {
        try? ForeignDaemonCheck.verify(expectedPid: pid, retained: retained, health: h, process: lookup,
                                       ownsListener: { _ in listening }).get()
    }

    func testOnlyTheSameLiveDaemonIsSignalled() {
        let proc = KernelProcess(pid: 4242, startedAt: 1_000, executable: "/opt/homebrew/bin/bun")
        let lookup: (Int32) -> KernelProcess? = { $0 == 4242 ? proc : nil }
        let full = health(pid: 4242, startedAt: 1_000_400, exe: "/opt/homebrew/bin/bun")
        XCTAssertEqual(verify(4242, retained: proc, full, lookup: lookup), 4242)
        // Gone, replaced, reused pid, wrong binary, out-of-range pid: never signalled.
        XCTAssertNil(verify(4242, retained: proc, nil, lookup: lookup))
        XCTAssertNil(verify(4242, retained: proc, health(pid: 5000), lookup: lookup))
        XCTAssertNil(verify(4242, retained: proc, health(pid: 4242, startedAt: 9_000_000), lookup: lookup), "pid reused by a newer process")
        XCTAssertNil(verify(4242, retained: proc, health(pid: 4242, exe: "/usr/bin/other"), lookup: lookup))
        XCTAssertNil(verify(4242, retained: proc, health(pid: 4242), lookup: { _ in nil }))
        XCTAssertNil(verify(Int(Int32.max) + 1, retained: proc, health(pid: Int(Int32.max) + 1), lookup: lookup),
                     "no trap on an out-of-range pid")
        XCTAssertNil(verify(1, retained: proc, health(pid: 1), lookup: lookup))
        // An old daemon without identity fields: only a daemon-looking executable.
        XCTAssertNotNil(verify(4242, retained: proc, health(pid: 4242), lookup: lookup))
        let shell = KernelProcess(pid: 4242, startedAt: 1_000, executable: "/bin/zsh")
        XCTAssertNil(verify(4242, retained: shell, health(pid: 4242), lookup: { _ in shell }))
        XCTAssertNil(verify(4242, retained: shell, health(pid: 4242, startedAt: 1_000_400), lookup: { _ in shell }),
                     "one identity field is not enough to skip the executable check")
    }

    /// #14: whatever health claims, the pid must be the process found earlier and must hold the listening socket.
    func testTheListenerAndTheRetainedIdentityDecide() {
        let proc = KernelProcess(pid: 4242, startedAt: 1_000, executable: "/opt/homebrew/bin/bun")
        let full = health(pid: 4242, startedAt: 1_000_400, exe: "/opt/homebrew/bin/bun")
        XCTAssertNil(verify(4242, retained: proc, full, lookup: { _ in proc }, listening: false),
                     "a health answer naming another process's pid")
        XCTAssertNil(verify(4242, retained: nil, full, lookup: { _ in proc }), "no identity retained")
        let reused = KernelProcess(pid: 4242, startedAt: 1_000.5, executable: "/opt/homebrew/bin/bun")
        XCTAssertNil(verify(4242, retained: proc, full, lookup: { _ in reused }), "the pid now belongs to another process")
    }

    func testListenerOwnership() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        defer { close(fd) }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = 0
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, len) == 0 && Darwin.listen(fd, 1) == 0 && getsockname(fd, $0, &len) == 0 }
        }
        XCTAssertTrue(bound)
        let port = Int(UInt16(bigEndian: addr.sin_port))
        XCTAssertTrue(KernelProcess.listens(getpid(), port: port))
        XCTAssertFalse(KernelProcess.listens(getpid(), port: port == 65535 ? 65534 : port + 1))
        XCTAssertFalse(KernelProcess.listens(-1, port: port))
    }

    func testKernelProcessOfSelf() throws {
        let me = try XCTUnwrap(KernelProcess.of(getpid()))
        XCTAssertLessThan(me.startedAt, Date().timeIntervalSince1970)
        XCTAssertGreaterThan(me.startedAt, Date().timeIntervalSince1970 - 3600)
        XCTAssertNotNil(me.executable)
        XCTAssertNil(KernelProcess.of(-1))
        XCTAssertTrue(me.isSameProcess(as: try XCTUnwrap(KernelProcess.of(getpid()))))
    }
}

@MainActor
final class DaemonManagerTests: XCTestCase {
    func testManagedAndCurrentRule() throws {
        let home = URL(fileURLWithPath: "/tmp/ccx-mgr-home")
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": home.path, "CCX_PORT": "47902"])
        let bundled = BundledDaemon(executable: URL(fileURLWithPath: "/x/ccxd"), version: "0.2.0", build: "b1")
        let m = DaemonManager(config: config, api: FakeAPI(), bundled: bundled,
                              defaults: scratchDefaults())
        var h = HealthInfo(version: "0.2.0", build: "b1")
        h.executable = home.appending(path: "bin/ccx").path
        XCTAssertTrue(m.isManagedAndCurrent(h))
        h.executable = "/opt/homebrew/bin/bun"
        XCTAssertFalse(m.isManagedAndCurrent(h), "a daemon run from a terminal is offered a switch-over")
        h.executable = nil
        XCTAssertTrue(m.isManagedAndCurrent(h), "older daemons do not report it")
        XCTAssertFalse(m.isManagedAndCurrent(HealthInfo(version: "0.1.0", build: "b1")))
    }

    /// An older copy of the app was opened: it uses the newer service and replaces it only when asked.
    func testANewerRunningServiceIsLeftAlone() async {
        let config = DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-mgr-home", "CCX_PORT": "47902"])
        var bundled = BundledDaemon(executable: URL(fileURLWithPath: "/x/ccxd"), version: "0.2.0", build: "b1")
        bundled.builtAt = 2_000
        func running(_ version: String, at: Int?) -> HealthInfo {
            var h = HealthInfo(version: version, build: "b2")
            h.builtAt = at
            return h
        }
        XCTAssertTrue(bundled.isOlder(than: running("0.3.0", at: nil)))
        XCTAssertTrue(bundled.isOlder(than: running("0.2.0", at: 3_000)))
        XCTAssertFalse(bundled.isOlder(than: running("0.2.0", at: 1_000)))
        XCTAssertFalse(bundled.isOlder(than: running("0.2.0", at: nil)), "a build that does not say when counts as older")
        XCTAssertFalse(bundled.isOlder(than: running("0.1.9", at: 9_000)))
        var unstamped = bundled
        unstamped.builtAt = nil
        XCTAssertFalse(unstamped.isOlder(than: running("0.2.0", at: 3_000)), "compared only when both say when")

        for health in [running("0.3.0", at: nil), running("0.2.0", at: 3_000)] {
            let api = FakeAPI()
            api.healthResult = health
            let m = DaemonManager(config: config, api: api, bundled: bundled, defaults: scratchDefaults())
            await m.start()
            XCTAssertEqual(m.phase, .ready)
            XCTAssertTrue(m.newerService)
            XCTAssertNil(m.lastReport, "setup did not run")
            XCTAssertNil(m.installError)
            XCTAssertEqual(m.runningVersion, health.version)
            m.dismissNewerService()
            XCTAssertFalse(m.newerService)
        }

        // A newer daemon that launchd did not start is not ours to keep or replace: setup offers the switch-over.
        var own = running("0.3.0", at: nil)
        let m = DaemonManager(config: config, api: FakeAPI(), bundled: bundled, defaults: scratchDefaults())
        XCTAssertTrue(m.isManaged(own), "older daemons do not say what they run")
        own.executable = "/tmp/ccx-mgr-home/bin/ccx"
        XCTAssertTrue(m.isManaged(own))
        own.executable = "/opt/homebrew/bin/bun"
        XCTAssertFalse(m.isManaged(own))
    }

    private func tools(tmux: Bool, claudeSignedIn: Bool = true) -> PrerequisitesResponse {
        let tmuxJSON = tmux ? #"{"name":"tmux","ok":true,"path":"/opt/local/bin/tmux","version":"3.6a"}"#
            : #"{"name":"tmux","ok":false,"problem":"tmux is not installed."}"#
        let json = #"{"prerequisites":{"tmux":\#(tmuxJSON),"claude":{"name":"claude","ok":true,"path":"/Users/me/.local/bin/claude","signedIn":\#(claudeSignedIn)},"git":{"name":"git","ok":true,"path":"/usr/bin/git"},"checkedAt":1},"ready":{"service":true,"claude":\#(tmux && claudeSignedIn)}}"#
        return try! JSONDecoder().decode(PrerequisitesResponse.self, from: Data(json.utf8))
    }

    /// tmux was installed after setup, where the service's PATH does not look: Recheck asks the login shell again.
    func testRecheckAsksTheLoginShellAgainWhileAToolIsMissing() async {
        let api = FakeAPI()
        let m = DaemonManager(config: DaemonConfig.fromEnvironment(["CCX_HOME": "/tmp/ccx-mgr-home", "CCX_PORT": "47902"]), api: api,
                              bundled: nil, defaults: scratchDefaults())
        await m.start()
        var probes = 0
        let inShell = LocalTools(tmux: "/opt/local/bin/tmux", git: "/usr/bin/git", claude: nil, bun: nil, path: ["/opt/local/bin", "/usr/bin"])
        m.shellProbe = { probes += 1; return inShell }
        api.prerequisitesResult = tools(tmux: true)
        await m.recheckPrerequisites()
        XCTAssertEqual(probes, 0, "nothing is missing")
        api.prerequisitesResult = tools(tmux: false)
        await m.recheckPrerequisites()
        XCTAssertEqual(probes, 1)
        XCTAssertEqual(m.prerequisites, inShell)
        XCTAssertNil(m.lastReport)

        // Signed out as the service sees it, with a key in the shell profile: said as that, not as "isn't signed in".
        XCTAssertFalse(m.backendOnlyInShell)
        var withKey = inShell
        withKey.backendInShell = true
        m.shellProbe = { withKey }
        api.prerequisitesResult = tools(tmux: true, claudeSignedIn: false)
        await m.recheckPrerequisites()
        XCTAssertTrue(m.backendOnlyInShell)
        let claude = tools(tmux: true, claudeSignedIn: false).prerequisites.claude
        XCTAssertEqual(ToolCopy.title(claude), "Claude Code isn't signed in")
        XCTAssertEqual(ToolCopy.title(claude, backendInShell: true), "\(Brand.name) can't see Claude Code's sign-in")
        XCTAssertTrue(ToolCopy.detail(claude, backendInShell: true).contains("~/.claude/settings.json"))
        XCTAssertTrue(ToolCopy.detail(claude).contains("~/.claude/settings.json"))
        api.prerequisitesResult = tools(tmux: true)
        await m.recheckPrerequisites()
        XCTAssertFalse(m.backendOnlyInShell, "signed in now")

        let missing = tools(tmux: false).prerequisites
        XCTAssertTrue(DaemonManager.shellFinds(inShell, missingFrom: missing))
        XCTAssertFalse(DaemonManager.shellFinds(LocalTools(path: ["/usr/bin"]), missingFrom: missing), "still not installed")
        XCTAssertFalse(DaemonManager.shellFinds(inShell, missingFrom: tools(tmux: true).prerequisites))
        XCTAssertFalse(DaemonManager.shellFinds(inShell, missingFrom: nil))
    }
}

@MainActor
final class FolderAccessTests: XCTestCase {
    func folder(_ kind: String, _ status: String, projects: Int = 1) -> JSONValue {
        .object(["path": .string("/Users/me/\(kind.capitalized)"), "kind": .string(kind), "status": .string(status),
                 "projects": .number(Double(projects))])
    }

    func testHealthDecodesFolderAccessLeniently() throws {
        let json = #"{"ok":true,"version":"0.2.0","capabilities":["folderAccess"],"folderAccess":[{"path":"/Users/me/Desktop","kind":"desktop","status":"pending","projects":2},{"path":"/x","kind":"martian","status":"ok","projects":1}]}"#
        let h = try JSONDecoder().decode(HealthInfo.self, from: Data(json.utf8))
        XCTAssertEqual(h.folderAccess.map(\.path), ["/Users/me/Desktop"], "unknown kinds are skipped")
        XCTAssertEqual(try JSONDecoder().decode(HealthInfo.self, from: Data(#"{"version":"0.1.0"}"#.utf8)).folderAccess, [])
    }

    func testFullDiskAccessIsReadFromHealthOnThisMacOnly() async throws {
        let json = #"{"version":"0.2.0","fullDiskAccess":{"status":"denied","sessions":false,"helper":"/Users/me/.ccx/helper/Undercut Helper.app/Contents/MacOS/ccx-helper"}}"#
        let h = try JSONDecoder().decode(HealthInfo.self, from: Data(json.utf8))
        XCTAssertEqual(h.fullDiskAccess?.status, .denied)
        XCTAssertEqual(h.fullDiskAccess?.sessions, false)
        XCTAssertNil(try JSONDecoder().decode(HealthInfo.self, from: Data(#"{"version":"0.1.0"}"#.utf8)).fullDiskAccess)
        var on = h
        on.fullDiskAccess = FullDiskAccess(helper: "/h", sessions: true, status: .granted)
        XCTAssertNotEqual(h, on)
    }

    func testCopyAsksOrSendsToSettings() {
        let pending = FolderAccess.lenientList([folder("desktop", "pending", projects: 2)])
        XCTAssertEqual(FolderAccessCopy.title(pending), "Allow \(Brand.name) to access your Desktop folder")
        XCTAssertFalse(FolderAccessCopy.needsSettings(pending))
        XCTAssertTrue(FolderAccessCopy.detail(pending).contains("2 projects"))
        let mixed = FolderAccess.lenientList([folder("desktop", "pending"), folder("documents", "denied")])
        XCTAssertEqual(FolderAccessCopy.names(mixed), "Desktop and Documents")
        XCTAssertTrue(FolderAccessCopy.needsSettings(mixed))
        XCTAssertTrue(FolderAccessCopy.detail(mixed).contains("System Settings"))
        XCTAssertEqual(DaemonManager.filesAndFoldersSettings.absoluteString,
                       "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders")
    }

    func testAllowAccessProbesThenPollsHealthUntilOk() async throws {
        let api = FakeAPI()
        var h = HealthInfo(version: "0.1.0", capabilities: ["folderAccess"])
        h.folderAccess = FolderAccess.lenientList([folder("desktop", "pending")])
        api.healthResult = h
        let m = DaemonManager(config: DaemonConfig.fromEnvironment(["CCX_PORT": "47904"]), api: api, bundled: nil,
                              defaults: scratchDefaults())
        await m.refreshHealth()
        XCTAssertEqual(m.foldersNeedingAccess.count, 1)
        api.folderAccessAfterRequest = h.folderAccess
        await m.requestFolderAccess()
        XCTAssertTrue(api.calls.contains("folderAccess"))
        // The user clicks Allow: the next health says ok and the step goes away.
        h.folderAccess = FolderAccess.lenientList([folder("desktop", "ok")])
        api.healthResult = h
        m.pollFolderAccess(interval: .milliseconds(10), attempts: 50)
        for _ in 0..<100 where !m.foldersNeedingAccess.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(m.foldersNeedingAccess.isEmpty)
    }
}
